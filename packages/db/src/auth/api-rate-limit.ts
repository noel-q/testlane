/**
 * Request budgets for valid API tokens (WI-189).
 *
 * Each token gets API_TOKEN_REQUESTS_PER_MINUTE requests a minute, of which at most
 * API_TOKEN_WRITES_PER_MINUTE writes (any method but GET, HEAD and OPTIONS), and each client
 * address API_ADDRESS_REQUESTS_PER_MINUTE token requests a minute across all tokens. Over a
 * budget the request is refused with ApiRateLimitError (429 RATE_LIMITED with Retry-After).
 * Browser sessions are never counted here.
 *
 * Per server instance, like every Testlane limiter (rate-limit.ts, BUG-184): the counters live in
 * process memory, so with N ECS tasks the effective budget is up to N times as large. Its own
 * store, not rate-limit.ts's 15-minute WindowStore: one-minute windows, the same key cap and
 * eviction rule.
 */
import { RATE_LIMIT_MAX_KEYS, RateLimitError } from './rate-limit'

export const API_RATE_LIMIT_WINDOW_MS = 60_000
export const API_RATE_LIMIT_MAX_KEYS = RATE_LIMIT_MAX_KEYS

export const DEFAULT_API_TOKEN_REQUESTS_PER_MINUTE = 1_200
export const DEFAULT_API_TOKEN_WRITES_PER_MINUTE = 600
export const DEFAULT_API_ADDRESS_REQUESTS_PER_MINUTE = 3_000

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

export type ApiRateLimitKind = 'address' | 'token' | 'token-writes'

/** A valid token's request refused for being over a budget; still a RateLimitError (429 RATE_LIMITED). */
export class ApiRateLimitError extends RateLimitError {
  readonly retryAfterSeconds: number
  readonly kind: ApiRateLimitKind

  constructor(kind: ApiRateLimitKind, retryAfterSeconds: number) {
    super(
      kind === 'address'
        ? `Too many requests from this address. Try again in ${retryAfterSeconds} seconds.`
        : `Too many requests for this API key. Try again in ${retryAfterSeconds} seconds.`,
    )
    this.name = 'ApiRateLimitError'
    this.kind = kind
    this.retryAfterSeconds = retryAfterSeconds
  }
}

type Budgets = { tokenRequests: number; tokenWrites: number; addressRequests: number }

let budgets: Budgets | null = null

function readBudget(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw.trim() === '') return fallback
  const value = Number(raw.trim())
  if (Number.isSafeInteger(value) && value > 0) return value
  console.warn(`[testlane] ${name} is not a positive integer; using the default`, { default: fallback })
  return fallback
}

/** The three budgets, read from the environment once, at first use. */
export function apiRateLimitBudgets(): Budgets {
  budgets ??= {
    tokenRequests: readBudget('API_TOKEN_REQUESTS_PER_MINUTE', DEFAULT_API_TOKEN_REQUESTS_PER_MINUTE),
    tokenWrites: readBudget('API_TOKEN_WRITES_PER_MINUTE', DEFAULT_API_TOKEN_WRITES_PER_MINUTE),
    addressRequests: readBudget('API_ADDRESS_REQUESTS_PER_MINUTE', DEFAULT_API_ADDRESS_REQUESTS_PER_MINUTE),
  }
  return budgets
}

/** `refusedLogged`: the window's refusal was already logged (one line per window and key). */
type Entry = { count: number; resetAt: number; refusedLogged: boolean }

const entries = new Map<string, Entry>()

function live(key: string, now: number): Entry | undefined {
  const entry = entries.get(key)
  return entry && entry.resetAt > now ? entry : undefined
}

/**
 * When full: drop expired entries; if still full, drop the lowest-count entry, the oldest
 * (Map insertion order) among equals. Same rule as rate-limit.ts's WindowStore (BUG-278).
 */
function makeRoom(now: number): void {
  if (entries.size < API_RATE_LIMIT_MAX_KEYS) return
  for (const [key, entry] of entries) {
    if (entry.resetAt <= now) entries.delete(key)
  }
  if (entries.size < API_RATE_LIMIT_MAX_KEYS) return
  let victim: string | undefined
  let lowest = Infinity
  for (const [key, entry] of entries) {
    if (entry.count < lowest) {
      victim = key
      lowest = entry.count
      if (lowest <= 1) break
    }
  }
  if (victim !== undefined) entries.delete(victim)
}

function count(key: string, now: number): void {
  const entry = live(key, now)
  if (entry) {
    entry.count += 1
    return
  }
  if (!entries.has(key)) makeRoom(now)
  entries.set(key, { count: 1, resetAt: now + API_RATE_LIMIT_WINDOW_MS, refusedLogged: false })
}

/**
 * Before any route work, once the token has resolved: throws ApiRateLimitError when the
 * address (unless 'unknown'), the token's total or, for a write, the token's writes are at
 * their budget. A passing request counts on every key that applies; a refused one on none.
 */
export function assertApiRequestAllowed(input: {
  tokenId: string
  ip: string
  method: string
  now?: number
}): void {
  const now = input.now ?? Date.now()
  const limits = apiRateLimitBudgets()
  const isWrite = !READ_METHODS.has(input.method.toUpperCase())
  const checks: { kind: ApiRateLimitKind; key: string; max: number }[] = []
  if (input.ip !== 'unknown') {
    checks.push({ kind: 'address', key: `api:ip:${input.ip}`, max: limits.addressRequests })
  }
  checks.push({ kind: 'token', key: `api:token:${input.tokenId}`, max: limits.tokenRequests })
  if (isWrite) {
    checks.push({ kind: 'token-writes', key: `api:token-w:${input.tokenId}`, max: limits.tokenWrites })
  }

  for (const check of checks) {
    const entry = live(check.key, now)
    if (!entry || entry.count < check.max) continue
    if (!entry.refusedLogged) {
      entry.refusedLogged = true
      // The token id identifies the key; the address is never logged beside it.
      console.warn('[testlane] api rate limit refused', {
        kind: check.kind,
        tokenId: input.tokenId,
        count: entry.count,
      })
    }
    throw new ApiRateLimitError(check.kind, Math.max(1, Math.ceil((entry.resetAt - now) / 1000)))
  }

  for (const check of checks) count(check.key, now)
}

/** Test helper: clears every window and re-reads the budgets at next use. */
export function resetApiRateLimits(): void {
  entries.clear()
  budgets = null
}

/** Test helper: keys held in the store. */
export function apiRateLimitStoreSize(): number {
  return entries.size
}
