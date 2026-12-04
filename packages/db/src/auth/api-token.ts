/**
 * API tokens (WI-98, R9): `Authorization: Bearer rly_…` resolves to the user the
 * token acts as. Only the sha256 hash is stored; the raw token is shown once at
 * creation and never logged. Header only: a token in a query string or a cookie
 * is never read (URLs end up in logs, history and referrers).
 */

import { createHash, randomBytes } from 'node:crypto'
import { and, eq, gt, isNull, or } from 'drizzle-orm'
import { apiKeyProjects, apiKeys } from '../../schema'
import { db } from '../index'
import {
  ADDRESS_FAILURE_LIMIT,
  failureCount,
  RateLimitError,
  recordFailure,
  SIGNIN_IP_LIMIT_ENFORCED,
} from './rate-limit'

export const API_TOKEN_PREFIX = 'rly_'
/** Characters of the token kept for display: `rly_` + 8. */
export const API_TOKEN_DISPLAY_LENGTH = 12
/** `last_used_at` is written at most this often per token. */
export const LAST_USED_WRITE_INTERVAL_MS = 60_000

export function hashApiToken(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex')
}

/** A new token: `rly_` + 32 random bytes (base64url), its hash and its display prefix. */
export function mintApiToken(): { raw: string; hash: string; prefix: string } {
  const raw = `${API_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`
  return { raw, hash: hashApiToken(raw), prefix: raw.slice(0, API_TOKEN_DISPLAY_LENGTH) }
}

/**
 * The value of an `Authorization: Bearer …` header, trimmed ('' when the scheme is
 * there with nothing after it); null when there is no Bearer header. Never reads a
 * query string or a cookie.
 */
export function readBearer(request: { headers: { get(name: string): string | null } }): string | null {
  const header = request.headers.get('authorization')
  if (!header) return null
  const match = /^\s*Bearer(?:\s+(.*))?$/i.exec(header)
  if (!match) return null
  return (match[1] ?? '').trim()
}

/** True when `last_used_at` should be written now (at most once per interval per token). */
export function shouldWriteLastUsed(
  writes: Map<string, number>,
  tokenId: string,
  now: number,
  intervalMs = LAST_USED_WRITE_INTERVAL_MS,
): boolean {
  const last = writes.get(tokenId)
  if (last !== undefined && now - last < intervalMs) return false
  writes.set(tokenId, now)
  return true
}

/** The rate-limit key of failed token lookups from an address; none for an unknown address. */
export function apiTokenFailureKey(ip: string): string | null {
  return ip === 'unknown' ? null : `apikey:ip:${ip}`
}

/**
 * Before a lookup: an address over the failure limit is refused only while sign-in's
 * address limit is enforced (today it isn't: count and warn), so both behave alike.
 */
export function assertApiTokenAddressAllowed(ip: string): void {
  const key = apiTokenFailureKey(ip)
  if (!key) return
  const count = failureCount(key)
  if (count < ADDRESS_FAILURE_LIMIT) return
  if (SIGNIN_IP_LIMIT_ENFORCED) throw new RateLimitError()
  console.warn('[testlane] api token address limit would refuse', { key, count })
}

/** A failed lookup (unknown, revoked or expired token) from an address. */
export function recordApiTokenFailure(ip: string): void {
  const key = apiTokenFailureKey(ip)
  if (key) recordFailure(key)
}

const lastUsedWrites = new Map<string, number>()

/** WI-188: what a key may do; anything unknown in the column reads as `write` (the default). */
export type ApiTokenAccess = 'write' | 'read' | 'results'

/** The user a token acts as and, WI-188, its access level and project limit (`projectIds` null = all). */
export type ResolvedApiToken = {
  userId: string
  tokenId: string
  access: ApiTokenAccess
  projectLimited: boolean
  projectIds: string[] | null
}

/**
 * The user a raw token acts as, or null when the token is unknown, revoked or
 * expired (server time). Also records `last_used_at`, at most once a minute per
 * token, without waiting for it or failing the request. WI-188: also the key's
 * access level and, for a project-limited key only, its projects (one indexed read).
 */
export async function resolveApiTokenActor(raw: string): Promise<ResolvedApiToken | null> {
  if (!raw.startsWith(API_TOKEN_PREFIX)) return null
  const now = new Date()
  const [row] = await db
    .select({ id: apiKeys.id, userId: apiKeys.userId, access: apiKeys.access, projectLimited: apiKeys.projectLimited })
    .from(apiKeys)
    .where(
      and(
        eq(apiKeys.tokenHash, hashApiToken(raw)),
        isNull(apiKeys.revokedAt),
        or(isNull(apiKeys.expiresAt), gt(apiKeys.expiresAt, now)),
      ),
    )
    .limit(1)
  if (!row) return null
  if (shouldWriteLastUsed(lastUsedWrites, row.id, now.getTime())) {
    void db
      .update(apiKeys)
      .set({ lastUsedAt: now })
      .where(eq(apiKeys.id, row.id))
      .catch((err: unknown) => {
        console.warn('[testlane] api token last_used_at write failed', {
          tokenId: row.id,
          error: err instanceof Error ? err.message : String(err),
        })
      })
  }
  const access: ApiTokenAccess = row.access === 'read' || row.access === 'results' ? row.access : 'write'
  let projectIds: string[] | null = null
  if (row.projectLimited) {
    const links = await db
      .select({ projectId: apiKeyProjects.projectId })
      .from(apiKeyProjects)
      .where(eq(apiKeyProjects.apiKeyId, row.id))
    projectIds = links.map((link) => link.projectId)
  }
  return { userId: row.userId, tokenId: row.id, access, projectLimited: row.projectLimited, projectIds }
}
