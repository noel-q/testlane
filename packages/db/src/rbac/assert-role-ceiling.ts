/**
 * Role-level ceiling (BUG-161).
 *
 * Lower `role_definitions.level` = more power (Super Admin 0 … Viewer 6).
 * An actor may grant a role only if `role.level >= actor.level`, and may
 * manage a user only if `target.currentLevel >= actor.level`. Equal level
 * is allowed; strictly more powerful (lower number) is refused.
 *
 * The comparison lives here only — services call these helpers instead of
 * reimplementing `subjectLevel < actorLevel`.
 *
 * WI-43 / BUG-161/FU-2: the ceiling also covers role definitions (nobody edits a role more
 * powerful than their own) and permissions (nobody grants a permission they don't hold;
 * Super Admins are exempt so a trimmed matrix can always be repaired). Pure: no database.
 */

import { BUILTIN_ROLE_LEVELS, ENFORCED_PERMISSION_KEYS, type RolePermissions } from './permissions'

export const ROLE_ABOVE_ACTOR = 'ROLE_ABOVE_ACTOR' as const

export class RoleAboveActorError extends Error {
  readonly code = ROLE_ABOVE_ACTOR

  constructor(message = 'Cannot grant a role or manage a user more powerful than your own.') {
    super(message)
    this.name = 'RoleAboveActorError'
  }
}

export const BUILT_IN_ROLE_LOCKED = 'BUILT_IN_ROLE_LOCKED' as const
export const OWN_ROLE_PERMISSION_REMOVAL = 'OWN_ROLE_PERMISSION_REMOVAL' as const

/** A role edit refused by WI-88's rules (403): built-in roles for Super Admins only; nobody strips a role they hold. */
export class RoleEditRefusedError extends Error {
  constructor(
    readonly code: typeof BUILT_IN_ROLE_LOCKED | typeof OWN_ROLE_PERMISSION_REMOVAL,
    message: string,
  ) {
    super(message)
    this.name = 'RoleEditRefusedError'
  }
}

function assertLevelAtOrBelowActor(actorLevel: number, subjectLevel: number, message: string): void {
  if (subjectLevel < actorLevel) {
    throw new RoleAboveActorError(message)
  }
}

/** Grant: actor may assign a role only if `role.level >= actor.level`. */
export function assertCanGrantRole(actorLevel: number, roleLevel: number): void {
  assertLevelAtOrBelowActor(
    actorLevel,
    roleLevel,
    'Cannot grant a role more powerful than your own.',
  )
}

/** Manage: actor may change, reset, deactivate or delete a user only if `target.level >= actor.level`. */
export function assertCanManageUser(actorLevel: number, targetLevel: number): void {
  assertLevelAtOrBelowActor(
    actorLevel,
    targetLevel,
    'Cannot manage a user more powerful than yourself.',
  )
}

/**
 * BUG-270: changing the email, password or role of a user at Administrator level or above, or
 * making an API token acting as them, needs a strictly more powerful actor. Equal level would let
 * an administrator take a peer over (email + Forgot password, a set password, demote → change
 * email → promote, or a token acting as them). Checked against the target's **current** level.
 * Targets below Administrator, and every other action, stay under `assertCanManageUser`.
 */
export function assertOutranksAdminTarget(
  actorLevel: number,
  targetLevel: number,
  messages: { admin: string; superAdmin: string },
): void {
  if (targetLevel > BUILTIN_ROLE_LEVELS.Administrator) return
  if (actorLevel < targetLevel) return
  throw new RoleAboveActorError(
    targetLevel <= BUILTIN_ROLE_LEVELS['Super Admin'] ? messages.superAdmin : messages.admin,
  )
}

/** Edit, create or delete a role definition: allowed only if `role.level >= actor.level` (WI-43). */
export function assertCanEditRole(actorLevel: number, roleLevel: number): void {
  assertLevelAtOrBelowActor(actorLevel, roleLevel, 'Cannot edit a role more powerful than your own.')
}

/**
 * Every enforced permission true in the role must be true for the actor (BUG-161/FU-2). Super
 * Admins (level 0, the same rule as `isSuperAdminLevel`) are exempt. Both maps must be normalised
 * (`normalizeRolePermissions`); only keys set to true in the role count. Only
 * `ENFORCED_PERMISSION_KEYS` are compared (WI-25, WI-38): the unenforced keys gate nothing and the
 * role editor hides them, so refusing a save over one would be an error the admin can't see or fix.
 */
export function assertCanGrantPermissions(
  actorLevel: number,
  actorPermissions: RolePermissions,
  rolePermissions: RolePermissions,
): void {
  if (actorLevel <= BUILTIN_ROLE_LEVELS['Super Admin']) return
  const extra = ENFORCED_PERMISSION_KEYS.some((key) => rolePermissions[key] === true && actorPermissions[key] !== true)
  if (extra) throw new RoleAboveActorError("Cannot grant permissions you don't hold.")
}

/** WI-88: only Super Admins change a built-in role (as in Testiny). */
export function assertCanEditBuiltInRole(actorLevel: number, isBuiltIn: boolean): void {
  if (isBuiltIn && actorLevel > BUILTIN_ROLE_LEVELS['Super Admin']) {
    throw new RoleEditRefusedError(BUILT_IN_ROLE_LOCKED, 'Built-in roles can only be changed by a Super Admin.')
  }
}

/**
 * WI-88: the roles that decide a user's access, for `assertNoOwnPermissionRemoval`: the organisation role,
 * plus project roles at or above it (`level <=` the organisation role's level). A weaker project role never
 * decides access (the winning role's map is used whole). Compared by level, not built-in or custom.
 */
export function rolesDecidingAccess(
  orgRole: { id: string; level: number },
  projectRoles: ReadonlyArray<{ id: string; level: number }>,
): Set<string> {
  const ids = new Set<string>([orgRole.id])
  for (const r of projectRoles) if (r.level <= orgRole.level) ids.add(r.id)
  return ids
}

/**
 * WI-88: a user has one organisation role and one role per project, so turning a permission off on a
 * role that decides the actor's access (`rolesDecidingAccess`) takes it from the actor. Refuses turning off any enforced key on a held role;
 * turning keys on is left to `assertCanGrantPermissions`. Applies to Super Admins too.
 */
export function assertNoOwnPermissionRemoval(
  heldRoleIds: ReadonlySet<string>,
  roleId: string,
  before: RolePermissions,
  after: RolePermissions,
): void {
  if (!heldRoleIds.has(roleId)) return
  if (ENFORCED_PERMISSION_KEYS.some((key) => before[key] === true && after[key] !== true)) {
    throw new RoleEditRefusedError(OWN_ROLE_PERMISSION_REMOVAL, "You can't remove a permission from a role you hold.")
  }
}

