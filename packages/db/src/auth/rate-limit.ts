/**
 * Per-instance in-memory fixed-window rate limiter (MAIL-2 Part E).
 *
 * Two stores (BUG-278): password-failure counters (sign-in, change password, API token lookups)
 * and per-request limits (forgot password, reset or accept, invite details). Token and email
 * traffic only ever adds keys to the request store, so no amount of it can push an account's
 * failure counter out. Each store holds up to RATE_LIMIT_MAX_KEYS; a full store drops its
 * least-used entry, and only when a new key arrives.
 *
 * Intentionally not shared across ECS tasks — effective limit multiplies by
 * task count. Same caveat style as OPS-02. Do not replace with a DB-backed
 * store in this phase.
 */

export const AUTH_RATE_LIMIT_MAX = 5
export const AUTH_RATE_LIMIT_WINDOW_MS = 1000 * 60 * 15 // 15 minutes
/** Keys per store (BUG-278). */
export const RATE_LIMIT_MAX_KEYS = 10_000
/** Accept invitation page lookups per address and token per window; each load looks up once (BUG-278). */
export const INVITE_DETAILS_LIMIT = 30

/** Failed password checks per account (sign-in, and current-password on change) per window (BUG-184). */
export const ACCOUNT_FAILURE_LIMIT = 10
/** Failed sign-ins per client address per window, against spraying across accounts (BUG-184). */
export const ADDRESS_FAILURE_LIMIT = 50
/**
 * Count-and-log only until Dev confirms the last X-Forwarded-For entry is the real client
 * address: behind a shared proxy or CDN edge one key would lock out every account.
 */
export const SIGNIN_IP_LIMIT_ENFORCED = false

type WindowEntry = { count: number; resetAt: number }

/** One Map of fixed windows, capped at RATE_LIMIT_MAX_KEYS (BUG-278). */
class WindowStore {
  private readonly entries = new Map<string, WindowEntry>()

  get size(): number {
    return this.entries.size
  }

  /** The live entry for `key`, or undefined when none or expired. */
  live(key: string, now: number): WindowEntry | undefined {
    const entry = this.entries.get(key)
    return entry && entry.resetAt > now ? entry : undefined
  }

  /** Start a new window of one for `key`, making room first only if `key` isn't stored yet. */
  start(key: string, now: number): void {
    if (!this.entries.has(key)) this.makeRoom(now)
    this.entries.set(key, { count: 1, resetAt: now + AUTH_RATE_LIMIT_WINDOW_MS })
  }

  delete(key: string): void {
    this.entries.delete(key)
  }

  clear(): void {
    this.entries.clear()
  }

  /**
   * When full: drop expired entries; if still full, drop the lowest-count entry, the oldest
   * (Map insertion order) among equals. Junk keys have count 1, so a real counter outlives them.
   */
  private makeRoom(now: number): void {
    if (this.entries.size < RATE_LIMIT_MAX_KEYS) return
    for (const [key, entry] of this.entries) {
      if (entry.resetAt <= now) this.entries.delete(key)
    }
    if (this.entries.size < RATE_LIMIT_MAX_KEYS) return
    let victim: string | undefined
    let lowest = Infinity
    for (const [key, entry] of this.entries) {
      if (entry.count < lowest) {
        victim = key
        lowest = entry.count
        if (lowest <= 1) break
      }
    }
    if (victim !== undefined) this.entries.delete(victim)
  }
}

/** recordFailure, assertNotLimited, failureCount, clearLimit: sign-in, pwchange, apikey keys. */
const failureWindows = new WindowStore()
/** assertWithinRateLimit: forgot, consume, invite-details keys. */
const requestWindows = new WindowStore()

export class RateLimitError extends Error {
  constructor(message = 'Too many attempts. Try again later.') {
    super(message)
    this.name = 'RateLimitError'
  }
}

/**
 * Increment the counter for `key` (request store). Throws RateLimitError when the window
 * already holds `max` calls. Returns remaining attempts after this call.
 */
export function assertWithinRateLimit(key: string, max: number = AUTH_RATE_LIMIT_MAX): { remaining: number } {
  const now = Date.now()
  const existing = requestWindows.live(key, now)
  if (!existing) {
    requestWindows.start(key, now)
    return { remaining: max - 1 }
  }
  if (existing.count >= max) {
    throw new RateLimitError()
  }
  existing.count += 1
  return { remaining: max - existing.count }
}

/** Failures recorded for `key` in its live window (0 when none or expired). */
export function failureCount(key: string): number {
  return failureWindows.live(key, Date.now())?.count ?? 0
}

/** Throws RateLimitError when `key` already has `max` failures in its window. Doesn't count. */
export function assertNotLimited(key: string, max: number): void {
  if (failureCount(key) >= max) throw new RateLimitError()
}

/** Count one failure against `key`; the window starts at the first failure. */
export function recordFailure(key: string): number {
  const now = Date.now()
  const existing = failureWindows.live(key, now)
  if (!existing) {
    failureWindows.start(key, now)
    return 1
  }
  existing.count += 1
  return existing.count
}

export function clearLimit(key: string): void {
  failureWindows.delete(key)
}

function signinKeys(email: string, ip: string): { account: string; address: string | null } {
  return {
    account: `signin:acct:${email.trim().toLowerCase()}`,
    address: ip === 'unknown' ? null : `signin:ip:${ip}`,
  }
}

/**
 * Before a sign-in password check (NextAuth authorize and the login probe share this, so a
 * wrong guess counts once whichever path it hits). Throws RateLimitError when the account is
 * limited; the address limit only logs while SIGNIN_IP_LIMIT_ENFORCED is false.
 */
export function assertSigninAllowed(email: string, ip: string): void {
  const keys = signinKeys(email, ip)
  assertNotLimited(keys.account, ACCOUNT_FAILURE_LIMIT)
  if (!keys.address) return
  const count = failureCount(keys.address)
  if (count < ADDRESS_FAILURE_LIMIT) return
  if (SIGNIN_IP_LIMIT_ENFORCED) throw new RateLimitError()
  console.warn('[testlane] signin address limit would refuse', { key: keys.address, count })
}

/** A failed sign-in (wrong password, unknown or inactive user): count it on both keys. */
export function recordSigninFailure(email: string, ip: string): void {
  const keys = signinKeys(email, ip)
  recordFailure(keys.account)
  if (!keys.address) return
  const count = recordFailure(keys.address)
  // For the after-release check on Dev: the address key carries no email.
  console.debug('[testlane] signin failure', { key: keys.address, count })
}

/** A successful sign-in clears that account's failures (not the address's). */
export function clearSigninFailures(email: string): void {
  clearLimit(signinKeys(email, 'unknown').account)
}

/** Test helper — clears all windows in both stores. */
export function clearAuthRateLimits(): void {
  failureWindows.clear()
  requestWindows.clear()
}

/** Test helper — keys held in each store. */
export function rateLimitStoreSizes(): { failures: number; requests: number } {
  return { failures: failureWindows.size, requests: requestWindows.size }
}

/** BUG-254: the longest client address kept (a full IPv6 address with a zone fits). */
export const CLIENT_IP_MAX = 64

const IPV4_OCTET = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/
const IPV6_BODY = /^[0-9a-fA-F:.]+$/
const IPV6_ZONE = /^[A-Za-z0-9_.-]+$/

function isIpv4(value: string): boolean {
  const parts = value.split('.')
  return parts.length === 4 && parts.every((part) => IPV4_OCTET.test(part))
}

function isIpv6(value: string): boolean {
  const zoneAt = value.indexOf('%')
  const body = zoneAt === -1 ? value : value.slice(0, zoneAt)
  const zone = zoneAt === -1 ? null : value.slice(zoneAt + 1)
  if (zone !== null && !IPV6_ZONE.test(zone)) return false
  return IPV6_BODY.test(body) && (body.match(/:/g)?.length ?? 0) >= 2
}

/**
 * BUG-254: a client address as Testlane keeps it, or null. The value comes from a header the caller
 * can set, so only an IPv4 address (four decimal octets, 0-255) or an IPv6-shaped one (hex digits,
 * `:` and `.`, at least two `:`, an optional `%zone`) of at most CLIENT_IP_MAX characters is kept.
 * A port, brackets, a hostname or any other text counts as no address. Pure, no Node built-ins:
 * this file is also imported by apps/web/src/lib/api/errors.ts.
 */
export function normaliseClientIp(raw: string | null | undefined): string | null {
  const value = raw?.trim()
  if (!value || value.length > CLIENT_IP_MAX) return null
  return isIpv4(value) || isIpv6(value) ? value : null
}

/**
 * The client address for rate-limit keys: the LAST X-Forwarded-For entry. Dev's AWS ALB appends
 * the address it saw and keeps whatever the client sent before it, so earlier entries are
 * client-chosen and only the last can't be forged (BUG-184). Then X-Real-IP, then 'unknown'.
 * BUG-254: the chosen value must pass normaliseClientIp, else 'unknown'; an invalid last entry
 * doesn't promote X-Real-IP, which the client chooses too.
 */
function clientIpFromHeaderValues(forwarded: string | null | undefined, realIp: string | null | undefined): string {
  if (forwarded) {
    const last = forwarded.split(',').map((part) => part.trim()).filter(Boolean).pop()
    if (last) return normaliseClientIp(last) ?? 'unknown'
  }
  return normaliseClientIp(realIp) ?? 'unknown'
}

export function clientIpFromRequest(request: Request): string {
  return clientIpFromHeaderValues(request.headers.get('x-forwarded-for'), request.headers.get('x-real-ip'))
}

/** Same as clientIpFromRequest, for a plain header record (NextAuth's `req.headers` in authorize). */
export function clientIpFromHeaders(
  headers: Record<string, string | string[] | undefined> | undefined,
): string {
  const pick = (name: string): string | undefined => {
    const value = headers?.[name] ?? headers?.[name.toLowerCase()]
    return Array.isArray(value) ? value.join(', ') : value
  }
  return clientIpFromHeaderValues(pick('x-forwarded-for'), pick('x-real-ip'))
}
