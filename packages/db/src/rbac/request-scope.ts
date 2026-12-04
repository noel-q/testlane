/**
 * Request-scoped RBAC memo + short-TTL process cache.
 *
 * Cache surface for effective role AND the resolved permission set.
 * Key on the inputs (`actorId`, `projectId`) — do not add a second cache.
 * `listAccessibleProjectIds` lives in `./accessible-projects.ts` (VF-39b).
 *
 * Isolation is AsyncLocalStorage (`node:async_hooks`), never `React.cache`:
 * `@testlane/db` has no React dependency (seed/CLI/drizzle-kit import this
 * package), and the call sites are Route Handlers, not Server Components.
 *
 * Exports the permissions branch should keep using:
 *   - `runWithRbacScope(fn, mode?)` — enter a fresh Map for the duration of `fn`
 *   - `enterRbacScope(mode?)` — bind a store to the rest of the current request
 *     (used by `resolveSessionActor`; one edit, every API route)
 *   - `setRbacOrgMode(mode)` / `readRbacOrgMode()` — the request's org mode
 *     (BUG-271): which org the effective-org rule picks for this request
 *   - `setRbacTokenProjects(limit)` / `readRbacTokenProjects(actorId)` /
 *     `isOutsideTokenProjects(actorId, projectId)` — a project-limited API
 *     key's projects (WI-188), checked before the caches, never part of a key
 *   - `readCachedRole` / `writeCachedRole` — role-valued lookup
 *   - `invalidateRbac(actorId, projectId?)` — clear after role writes
 *   - `readCachedPasswordEpoch` / `writeCachedPasswordEpoch` /
 *     `invalidatePasswordEpoch` — MAIL-2a session-epoch lookup on the
 *     **same** request store and TTL (do not invent a parallel cache)
 *
 * When no store is active (seed scripts, validation CLI, drizzle-kit) we
 * do not cache — every call hits the database. That is load-bearing.
 *
 * Org mode (BUG-271): `session` (a Super Admin works in the org they switched
 * to, `users.active_org_id`), `home` (always `users.org_id`: API tokens) or
 * `org` (a given org for a Super Admin: background jobs). No store = `session`.
 * The role and permission cache keys carry the mode, so a token request and a
 * session request of the same switched Super Admin never read each other's answer.
 *
 * Cross-request TTL: 5 seconds, per-process Map, hard LRU cap. A permission
 * change takes effect immediately after `invalidateRbac`, and no later than
 * the TTL without it. Multi-instance ECS: invalidation on one task does not
 * reach another; the TTL is the backstop. A stale *elevation* is a
 * security-relevant window — 5s was chosen over 10s for that reason
 * (activation completes well under 5s, so 10s buys no extra hit rate).
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import type { RolePermissions } from './permissions'

export const RBAC_TTL_MS = 5_000
const TTL_MAX_ENTRIES = 512

/**
 * Which org the effective-org rule (`effectiveOrgId` in `assert-min-role.ts`) picks for
 * this request (BUG-271). `session`: today's rule, the org a Super Admin switched to.
 * `home`: the user's own org, whatever they switched to (API tokens). `org`: that org for a
 * Super Admin, the home org for anyone else (background jobs).
 */
export type RbacOrgMode = { kind: 'session' } | { kind: 'home' } | { kind: 'org'; orgId: string }

const SESSION_MODE: RbacOrgMode = { kind: 'session' }

/**
 * WI-188: a project-limited API key's projects, for the key's own user only. A request made with
 * that key reaches no other project; checks the request makes for another user aren't narrowed.
 */
export type RbacTokenProjects = { actorId: string; projectIds: ReadonlySet<string> }

type RequestScope = {
  orgMode: RbacOrgMode
  tokenProjects: RbacTokenProjects | null
  roles: Map<string, string | null>
  permissions: Map<string, RolePermissions | null>
  /** actorId → password_epoch (null = user missing) */
  epochs: Map<string, number | null>
}

const scopeAls = new AsyncLocalStorage<RequestScope>()

type RoleTtlEntry = { role: string | null; expiresAt: number }
type PermsTtlEntry = { permissions: RolePermissions | null; expiresAt: number }
type EpochTtlEntry = { epoch: number | null; expiresAt: number }
const roleTtlCache = new Map<string, RoleTtlEntry>()
const permsTtlCache = new Map<string, PermsTtlEntry>()
const epochTtlCache = new Map<string, EpochTtlEntry>()

/**
 * `actorId:projectId` for the `session` mode; other modes add a suffix
 * (`|home`, `|org:<id>`) so their answers are cached apart (BUG-271).
 */
export function rbacCacheKey(
  actorId: string,
  projectId: string,
  mode: RbacOrgMode = readRbacOrgMode(),
): string {
  const base = `${actorId}:${projectId}`
  if (mode.kind === 'session') return base
  if (mode.kind === 'home') return `${base}|home`
  return `${base}|org:${mode.orgId}`
}

/** True for `key` = `actorId:projectId` in any org mode. */
function isPairKey(key: string, base: string): boolean {
  return key === base || key.startsWith(`${base}|`)
}

function emptyScope(orgMode: RbacOrgMode): RequestScope {
  return { orgMode, tokenProjects: null, roles: new Map(), permissions: new Map(), epochs: new Map() }
}

/** Enter a fresh request-scoped Map for the duration of `fn`, in `mode` (default `session`). */
export function runWithRbacScope<T>(fn: () => T, mode: RbacOrgMode = SESSION_MODE): T {
  return scopeAls.run(emptyScope(mode), fn)
}

/**
 * Bind a store to the remainder of the current request if one is not
 * already active. Safe to call more than once. Used by the shared session
 * helper so Route Handlers do not each wrap themselves. The mode only
 * applies to a new store; use `setRbacOrgMode` to change an existing one.
 */
export function enterRbacScope(mode: RbacOrgMode = SESSION_MODE): void {
  if (scopeAls.getStore()) return
  scopeAls.enterWith(emptyScope(mode))
}

/**
 * Set the current request's org mode (BUG-271). Overwrites whatever mode the store
 * holds; no-op without a store (seed, CLI, specs outside a scope stay `session`).
 */
export function setRbacOrgMode(mode: RbacOrgMode): void {
  const store = scopeAls.getStore()
  if (store) store.orgMode = mode
}

/** The current request's org mode; `session` without a store. */
export function readRbacOrgMode(): RbacOrgMode {
  return scopeAls.getStore()?.orgMode ?? SESSION_MODE
}

/**
 * Set the current request's project limit (WI-188): `{ actorId, projectIds }` for a project-limited
 * API key, null for an unlimited key or a browser session. Overwrites whatever the store holds, so a
 * list never carries into another request; no-op without a store.
 */
export function setRbacTokenProjects(limit: { actorId: string; projectIds: readonly string[] } | null): void {
  const store = scopeAls.getStore()
  if (!store) return
  store.tokenProjects = limit ? { actorId: limit.actorId, projectIds: new Set(limit.projectIds) } : null
}

/** The projects `actorId` is limited to in this request, or null (no limit, another user, or no store). */
export function readRbacTokenProjects(actorId: string): ReadonlySet<string> | null {
  const limit = scopeAls.getStore()?.tokenProjects
  return limit && limit.actorId === actorId ? limit.projectIds : null
}

/** True when this request's key limits `actorId` to projects that don't include `projectId`. */
export function isOutsideTokenProjects(actorId: string, projectId: string): boolean {
  const limit = readRbacTokenProjects(actorId)
  return limit !== null && !limit.has(projectId)
}

export function hasRbacScope(): boolean {
  return scopeAls.getStore() !== undefined
}

/**
 * Read a cached effective role.
 * `undefined` = miss (caller must query). `null` = cached inactive/missing user.
 * Returns `undefined` when no store is active — we never serve TTL from
 * outside a request so seed/CLI stay uncached.
 */
export function readCachedRole(
  actorId: string,
  projectId: string,
): string | null | undefined {
  const store = scopeAls.getStore()
  if (!store) return undefined

  const key = rbacCacheKey(actorId, projectId)
  if (store.roles.has(key)) return store.roles.get(key)

  const ttl = roleTtlGet(key)
  if (ttl !== undefined) {
    store.roles.set(key, ttl)
    return ttl
  }
  return undefined
}

/** Write the effective role into the request Map and the TTL cache. No-op without a store. */
export function writeCachedRole(
  actorId: string,
  projectId: string,
  role: string | null,
): void {
  const store = scopeAls.getStore()
  if (!store) return

  const key = rbacCacheKey(actorId, projectId)
  store.roles.set(key, role)
  roleTtlSet(key, role)
}

export function readCachedPermissions(
  actorId: string,
  projectId: string,
): RolePermissions | null | undefined {
  const store = scopeAls.getStore()
  if (!store) return undefined

  const key = rbacCacheKey(actorId, projectId)
  if (store.permissions.has(key)) return store.permissions.get(key)

  const ttl = permsTtlGet(key)
  if (ttl !== undefined) {
    store.permissions.set(key, ttl)
    return ttl
  }
  return undefined
}

export function writeCachedPermissions(
  actorId: string,
  projectId: string,
  permissions: RolePermissions | null,
): void {
  const store = scopeAls.getStore()
  if (!store) return

  const key = rbacCacheKey(actorId, projectId)
  store.permissions.set(key, permissions)
  permsTtlSet(key, permissions)
}

/**
 * Drop cached roles after a write. Pass `projectId` for a project-role
 * assignment; omit it for a global-role / active-flag / user-delete change
 * so every project entry for that actor is cleared. Either way every org
 * mode's entry goes (BUG-271).
 */
export function invalidateRbac(actorId: string, projectId?: string): void {
  if (projectId) {
    const base = `${actorId}:${projectId}`
    const store = scopeAls.getStore()
    for (const map of [store?.roles, store?.permissions, roleTtlCache, permsTtlCache]) {
      if (!map) continue
      for (const key of map.keys()) {
        if (isPairKey(key, base)) map.delete(key)
      }
    }
    return
  }

  // The prefix also covers mode-suffixed keys (`actorId:projectId|home`).
  const prefix = `${actorId}:`
  const store = scopeAls.getStore()
  if (store) {
    for (const key of store.roles.keys()) {
      if (key.startsWith(prefix)) store.roles.delete(key)
    }
    for (const key of store.permissions.keys()) {
      if (key.startsWith(prefix)) store.permissions.delete(key)
    }
  }
  for (const key of roleTtlCache.keys()) {
    if (key.startsWith(prefix)) roleTtlCache.delete(key)
  }
  for (const key of permsTtlCache.keys()) {
    if (key.startsWith(prefix)) permsTtlCache.delete(key)
  }
}

/**
 * Drop every actor's cached role and permissions on one project (WI-102: the project was
 * archived, restored or set deleting, which changes everyone's access at once), in every
 * org mode (BUG-271).
 */
export function invalidateProjectAccess(projectId: string): void {
  const suffix = `:${projectId}`
  const moded = `:${projectId}|`
  const store = scopeAls.getStore()
  for (const map of [store?.roles, store?.permissions, roleTtlCache, permsTtlCache]) {
    if (!map) continue
    for (const key of map.keys()) {
      if (key.endsWith(suffix) || key.includes(moded)) map.delete(key)
    }
  }
}

/** Drop every cached permission set (role-definition matrix changed). */
export function invalidateAllPermissions(): void {
  const store = scopeAls.getStore()
  store?.permissions.clear()
  permsTtlCache.clear()
}

/** Read cached password_epoch for an actor. Same miss semantics as roles. */
export function readCachedPasswordEpoch(actorId: string): number | null | undefined {
  const store = scopeAls.getStore()
  if (!store) return undefined

  if (store.epochs.has(actorId)) return store.epochs.get(actorId)

  const ttl = epochTtlGet(actorId)
  if (ttl !== undefined) {
    store.epochs.set(actorId, ttl)
    return ttl
  }
  return undefined
}

/** Write password_epoch into the request Map and the TTL cache. */
export function writeCachedPasswordEpoch(actorId: string, epoch: number | null): void {
  const store = scopeAls.getStore()
  if (!store) return

  store.epochs.set(actorId, epoch)
  epochTtlSet(actorId, epoch)
}

/** Drop cached password_epoch after a password change. */
export function invalidatePasswordEpoch(actorId: string): void {
  scopeAls.getStore()?.epochs.delete(actorId)
  epochTtlCache.delete(actorId)
}

/** Test/measurement helper — not part of the permissions-branch API. */
export function clearRbacTtlCache(): void {
  roleTtlCache.clear()
  permsTtlCache.clear()
  epochTtlCache.clear()
}

function roleTtlGet(key: string): string | null | undefined {
  const entry = roleTtlCache.get(key)
  if (!entry) return undefined
  if (Date.now() > entry.expiresAt) {
    roleTtlCache.delete(key)
    return undefined
  }
  roleTtlCache.delete(key)
  roleTtlCache.set(key, entry)
  return entry.role
}

function roleTtlSet(key: string, role: string | null): void {
  if (roleTtlCache.size >= TTL_MAX_ENTRIES && !roleTtlCache.has(key)) {
    const oldest = roleTtlCache.keys().next().value
    if (oldest !== undefined) roleTtlCache.delete(oldest)
  }
  roleTtlCache.set(key, { role, expiresAt: Date.now() + RBAC_TTL_MS })
}

function permsTtlGet(key: string): RolePermissions | null | undefined {
  const entry = permsTtlCache.get(key)
  if (!entry) return undefined
  if (Date.now() > entry.expiresAt) {
    permsTtlCache.delete(key)
    return undefined
  }
  permsTtlCache.delete(key)
  permsTtlCache.set(key, entry)
  return entry.permissions
}

function permsTtlSet(key: string, permissions: RolePermissions | null): void {
  if (permsTtlCache.size >= TTL_MAX_ENTRIES && !permsTtlCache.has(key)) {
    const oldest = permsTtlCache.keys().next().value
    if (oldest !== undefined) permsTtlCache.delete(oldest)
  }
  permsTtlCache.set(key, { permissions, expiresAt: Date.now() + RBAC_TTL_MS })
}

function epochTtlGet(key: string): number | null | undefined {
  const entry = epochTtlCache.get(key)
  if (!entry) return undefined
  if (Date.now() > entry.expiresAt) {
    epochTtlCache.delete(key)
    return undefined
  }
  epochTtlCache.delete(key)
  epochTtlCache.set(key, entry)
  return entry.epoch
}

function epochTtlSet(key: string, epoch: number | null): void {
  if (epochTtlCache.size >= TTL_MAX_ENTRIES && !epochTtlCache.has(key)) {
    const oldest = epochTtlCache.keys().next().value
    if (oldest !== undefined) epochTtlCache.delete(oldest)
  }
  epochTtlCache.set(key, { epoch, expiresAt: Date.now() + RBAC_TTL_MS })
}
