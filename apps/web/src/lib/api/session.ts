import {
  enterRbacScope,
  readCachedPasswordEpoch,
  setRbacOrgMode,
  setRbacTokenProjects,
  writeCachedPasswordEpoch,
} from '@testlane/db/rbac/request-scope'
import { getActorOrgAccess } from '@testlane/db/rbac/assert-min-role'
import { getUserPasswordEpoch } from '@testlane/db/services/user'
import {
  assertApiTokenAddressAllowed,
  readBearer,
  recordApiTokenFailure,
  resolveApiTokenActor,
} from '@testlane/db/auth/api-token'
import { assertApiRequestAllowed } from '@testlane/db/auth/api-rate-limit'
import { clientIpFromRequest } from '@testlane/db/auth/rate-limit'
import { getToken } from 'next-auth/jwt'
import { assertTokenScopeAllows, type TokenAccess } from './token-scope'

/** WI-188: 403 TOKEN_SCOPE, an API key used beyond its access level or project limit. */
export { TokenScopeError } from './token-scope'

/** How the request authenticated: the browser's session cookie, or an API token (WI-98). */
export type SessionAuth = 'session' | 'token'

/** A route that only a signed-in browser may use was called with an API token (403 SESSION_REQUIRED). */
export class SessionRequiredError extends Error {
  readonly code = 'SESSION_REQUIRED'
  constructor(message = 'API keys can only be managed from a signed-in browser session.') {
    super(message)
    this.name = 'SessionRequiredError'
  }
}

/**
 * Refuses an API-token caller; call it first, before any other work. Tokens can't
 * manage tokens, set or reset passwords, or change roles and permissions (Riley,
 * 2026-10-13): a leaked token must not be able to take over accounts or raise access.
 */
export function requireCookieSession(actor: { auth: SessionAuth }, message?: string): void {
  if (actor.auth !== 'session') throw new SessionRequiredError(message)
}

/**
 * Resolve the acting user from the real NextAuth session (JWT cookie).
 * As of GLOB-21 (Task 2, audit-sweep) this is also the sole auth path for
 * `/api/runs/*` — the legacy `resolveActor()` header fallback in `./auth.ts`
 * has been retired; `scripts/validate-api.ts` now signs in for a real
 * session cookie instead.
 * Throws Error('UNAUTHORIZED') when there is no valid session, or when the
 * JWT's passwordEpoch no longer matches the DB (MAIL-2a — password change
 * invalidates other sessions within the request-scope TTL window).
 *
 * `roleDefinitionId`, `roleName`, and `level` are loaded from the DB on
 * every request (not trusted stale from the JWT).
 *
 * WI-98: a request with `Authorization: Bearer …` is resolved only as an API
 * token. Order: RBAC scope → bearer → JWT cookie. The bearer branch comes before
 * getToken because next-auth would otherwise try to decode the opaque token as a
 * JWT; a bearer header never falls through to the cookie. A token skips the
 * password epoch (a password change doesn't revoke tokens) but keeps the shared
 * `isActive` tail, so deactivating the user stops the token at once.
 * WI-189: once the token resolves, its request budgets (per token, per address) are
 * checked before anything else; over a budget it's 429 RATE_LIMITED with Retry-After.
 *
 * BUG-271: a token acts in the user's home org (`users.org_id`); a Super Admin's
 * org switch (`users.active_org_id`) applies to browser sessions only. Each branch
 * sets the request's RBAC org mode before anything reads the org (`activeActor`
 * calls `getActorOrgAccess`): `home` for a token, `session` for the cookie.
 *
 * WI-188: after the rate limit, the key's access level and project limit are checked
 * against the method and path (`assertTokenScopeAllows`, 403 TOKEN_SCOPE), then the
 * key's project list goes into the RBAC scope for its user; the cookie branch clears it.
 * Order on the bearer branch: rate limit, scope check, org mode, project list, `activeActor`.
 */
export async function resolveSessionActor(request: Request): Promise<{
  id: string
  roleDefinitionId: string
  roleName: string
  level: number
  auth: SessionAuth
  /** WI-188: the key's access level and projects (null = all); absent for a browser session. */
  tokenAccess?: { access: TokenAccess; projectIds: string[] | null }
}> {
  // Bind the RBAC + password-epoch memo to the rest of this request (PERF-2b /
  // MAIL-2a). enterWith is called synchronously so the Route Handler's
  // continuation inherits the store — wrapping each of the 70+ handlers is
  // not required.
  enterRbacScope()

  const bearer = readBearer(request)
  if (bearer !== null) {
    const ip = clientIpFromRequest(request)
    assertApiTokenAddressAllowed(ip)
    const resolved = bearer ? await resolveApiTokenActor(bearer) : null
    if (!resolved) {
      recordApiTokenFailure(ip)
      throw new Error('UNAUTHORIZED')
    }
    assertApiRequestAllowed({ tokenId: resolved.tokenId, ip, method: request.method })
    assertTokenScopeAllows(resolved, request.method, new URL(request.url).pathname)
    setRbacOrgMode({ kind: 'home' })
    setRbacTokenProjects(resolved.projectIds ? { actorId: resolved.userId, projectIds: resolved.projectIds } : null)
    const actor = await activeActor(resolved.userId, 'token')
    return { ...actor, tokenAccess: { access: resolved.access, projectIds: resolved.projectIds } }
  }

  // Set explicitly, never inherited: a store left over from another call must not keep `home`
  // or a key's project list.
  setRbacOrgMode({ kind: 'session' })
  setRbacTokenProjects(null)

  const token = await getToken({ req: request as never, secret: process.env.NEXTAUTH_SECRET })
  if (!token?.id) {
    throw new Error('UNAUTHORIZED')
  }

  const actorId = token.id as string
  const claimedEpoch =
    typeof token.passwordEpoch === 'number' ? token.passwordEpoch : undefined

  // Pre-MAIL-2a JWTs have no epoch claim — treat as mismatch so they re-auth.
  if (claimedEpoch === undefined) {
    throw new Error('UNAUTHORIZED')
  }

  let currentEpoch = readCachedPasswordEpoch(actorId)
  if (currentEpoch === undefined) {
    currentEpoch = await getUserPasswordEpoch(actorId)
    writeCachedPasswordEpoch(actorId, currentEpoch)
  }

  if (currentEpoch === null || currentEpoch !== claimedEpoch) {
    throw new Error('UNAUTHORIZED')
  }

  return activeActor(actorId, 'session')
}

/** The shared tail of both paths: the user must still be active (read fresh, not cached). */
async function activeActor(actorId: string, auth: SessionAuth) {
  const access = await getActorOrgAccess(actorId)
  if (!access?.isActive) {
    throw new Error('UNAUTHORIZED')
  }

  return {
    id: actorId,
    roleDefinitionId: access.roleDefinitionId,
    roleName: access.roleName,
    level: access.level,
    auth,
  }
}
