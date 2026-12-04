import { and, eq } from 'drizzle-orm'
import { alias } from 'drizzle-orm/mysql-core'
import { organisations, projectRoles, projects, roleDefinitions, users } from '../../schema'
import { db } from '../index'
import {
  readCachedPermissions,
  readCachedRole,
  isOutsideTokenProjects,
  readRbacOrgMode,
  writeCachedPermissions,
  writeCachedRole,
  type RbacOrgMode,
} from './request-scope'
import {
  BUILTIN_ROLE_LEVELS,
  hasPermission,
  normalizeRolePermissions,
  type PermissionAction,
  type PermissionEntity,
  type RolePermissions,
} from './permissions'

/**
 * Lowest-number-wins hierarchy (Super Admin = 0). Replaces the old
 * ROLE_LEVEL map that ranked super_admin highest (4).
 */
export const ADMIN_MAX_LEVEL = BUILTIN_ROLE_LEVELS.Administrator
export const SUPER_ADMIN_LEVEL = BUILTIN_ROLE_LEVELS['Super Admin']
export const EDITOR_MAX_LEVEL = BUILTIN_ROLE_LEVELS.Editor

export function isOrgAdminLevel(level: number): boolean {
  return level <= ADMIN_MAX_LEVEL
}

export function isSuperAdminLevel(level: number): boolean {
  return level <= SUPER_ADMIN_LEVEL
}

/**
 * Coarse leftover gate names, re-expressed as maximum allowed
 * `role_definitions.level` values (actor.level <= threshold).
 * `admin` = Administrator (1), `contributor` = Editor (3), `viewer` = Viewer (6).
 */
export const MIN_LEVEL = {
  admin: BUILTIN_ROLE_LEVELS.Administrator,
  contributor: BUILTIN_ROLE_LEVELS.Editor,
  viewer: BUILTIN_ROLE_LEVELS.Viewer,
} as const

export type MinRole = keyof typeof MIN_LEVEL

const COARSE_PERMISSION: Record<MinRole, { entity: PermissionEntity; action: PermissionAction }> = {
  viewer: { entity: 'projects', action: 'view' },
  contributor: { entity: 'testCases', action: 'edit' },
  admin: { entity: 'projects', action: 'edit' },
}

export class InsufficientPermissionsError extends Error {
  constructor(message = 'Insufficient permissions for this action.') {
    super(message)
    this.name = 'InsufficientPermissionsError'
  }
}

export type ActorOrgAccess = {
  /** The effective org (WI-109): where the actor is working. Every org-scoped check reads this. */
  orgId: string
  /** The user's own org (`users.org_id`). */
  homeOrgId: string
  isSuperAdmin: boolean
  isActive: boolean
  roleDefinitionId: string
  level: number
  roleName: string
}

/** The org a Super Admin picked (`users.active_org_id`), joined only while it exists and is active. */
const activeOrg = alias(organisations, 'active_org')
/** The user's own org, for its active flag (task-02: an inactive org's users are blocked). */
const homeOrg = alias(organisations, 'home_org')
const activeOrgJoin = and(eq(activeOrg.id, users.activeOrgId), eq(activeOrg.isActive, true))

/**
 * WI-109: the effective org, by the request's org mode (BUG-271, `readRbacOrgMode`).
 * `session` (browser sessions, and no scope): a Super Admin (org role level 0) works in the org
 * they picked (`active_org_id`) while it exists and is active; everyone else, and a Super Admin
 * who hasn't picked one, works in their own org. `home` (API tokens): always the user's own org,
 * so a switch in the browser never moves a token. `org` (background jobs): that org for a Super
 * Admin, the home org for anyone else. Everyone below Super Admin is in their own org in every mode.
 * The one place the effective org is computed: `getActorOrgAccess` and `queryActorAccess` call it.
 */
function effectiveOrgId(
  row: { homeOrgId: string; level: number; activeOrgId: string | null },
  mode: RbacOrgMode,
): string {
  if (!isSuperAdminLevel(row.level)) return row.homeOrgId
  if (mode.kind === 'home') return row.homeOrgId
  if (mode.kind === 'org') return mode.orgId
  return row.activeOrgId ?? row.homeOrgId
}

/**
 * Org-level role for an actor, joined through `role_definitions`. `orgId` is the
 * effective org (WI-109); `homeOrgId` is the user's own. `isActive` is false for a
 * deactivated user, and for anyone below Super Admin whose org is deactivated.
 * Returns null when the user (or their definition) is missing.
 */
export async function getActorOrgAccess(actorId: string): Promise<ActorOrgAccess | null> {
  const [row] = await db
    .select({
      homeOrgId: users.orgId,
      homeOrgActive: homeOrg.isActive,
      activeOrgId: activeOrg.id,
      isActive: users.isActive,
      roleDefinitionId: users.roleDefinitionId,
      level: roleDefinitions.level,
      roleName: roleDefinitions.name,
    })
    .from(users)
    .innerJoin(roleDefinitions, eq(roleDefinitions.id, users.roleDefinitionId))
    .innerJoin(homeOrg, eq(homeOrg.id, users.orgId))
    .leftJoin(activeOrg, activeOrgJoin)
    .where(eq(users.id, actorId))
    .limit(1)

  if (!row) return null
  const isSuperAdmin = isSuperAdminLevel(row.level)
  return {
    orgId: effectiveOrgId(row, readRbacOrgMode()),
    homeOrgId: row.homeOrgId,
    isSuperAdmin,
    isActive: row.isActive && (row.homeOrgActive || isSuperAdmin),
    roleDefinitionId: row.roleDefinitionId,
    level: row.level,
    roleName: row.roleName,
  }
}

/**
 * Effective role = min(org role_definitions.level, project role_definitions.level)
 * in hierarchy. Lowest number wins: Super Admin (0) > Administrator (1) >
 * Project Administrator (2) > Editor (3) > Run Manager (4) > Run Executor (5) >
 * Viewer (6). Only members and org admins reach a project (BUG-179): with no
 * project role, an org admin's org role stands and anyone else has no access.
 * Returns null for no access, or an inactive/missing user (caller decides how
 * to treat that).
 *
 * Returns the winning `role_definitions.name` for display (GET my-role).
 * Authorization decisions should call `assertPermission` /
 * `getEffectivePermissions`, or compare `effectiveLevel`.
 */
export async function getEffectiveProjectRole(
  actorId: string,
  projectId: string,
): Promise<string | null> {
  // WI-188: a project-limited API key reaches nothing outside its list; checked before the cache.
  if (isOutsideTokenProjects(actorId, projectId)) return null
  const cached = readCachedRole(actorId, projectId)
  if (cached !== undefined) return cached

  const resolved = await queryActorAccess(actorId, projectId)
  const role = resolved?.effectiveRoleName ?? null
  writeCachedRole(actorId, projectId, role)
  return role
}

export async function getEffectiveProjectLevel(
  actorId: string,
  projectId: string,
): Promise<number | null> {
  if (isOutsideTokenProjects(actorId, projectId)) return null
  const resolved = await queryActorAccess(actorId, projectId)
  return resolved?.effectiveLevel ?? null
}

export async function getEffectivePermissions(
  actorId: string,
  projectId: string,
): Promise<RolePermissions | null> {
  if (isOutsideTokenProjects(actorId, projectId)) return null
  const cached = readCachedPermissions(actorId, projectId)
  if (cached !== undefined) return cached

  const resolved = await queryActorAccess(actorId, projectId)
  const permissions = resolved?.permissions ?? null
  writeCachedPermissions(actorId, projectId, permissions)
  if (resolved) writeCachedRole(actorId, projectId, resolved.effectiveRoleName)
  return permissions
}

/**
 * Org-scoped permissions (Admin panel, user invite). Requires the user's
 * role_definitions FK (NOT NULL since migration 0049).
 */
export async function getEffectiveOrgPermissions(
  actorId: string,
): Promise<RolePermissions | null> {
  const cached = readCachedPermissions(actorId, ORG_SCOPE)
  if (cached !== undefined) return cached

  const [row] = await db
    .select({
      isActive: users.isActive,
      roleDefinitionId: users.roleDefinitionId,
    })
    .from(users)
    .where(eq(users.id, actorId))
    .limit(1)

  if (!row?.isActive) {
    writeCachedPermissions(actorId, ORG_SCOPE, null)
    return null
  }

  const permissions = await resolvePermissions(row.roleDefinitionId)
  writeCachedPermissions(actorId, ORG_SCOPE, permissions)
  return permissions
}

export async function assertPermission(
  actorId: string,
  projectId: string,
  entity: PermissionEntity,
  action: PermissionAction,
): Promise<void> {
  const permissions = await getEffectivePermissions(actorId, projectId)
  if (permissions === null) {
    throw new InsufficientPermissionsError('You do not have access to this project.')
  }
  if (!hasPermission(permissions, entity, action)) {
    throw new InsufficientPermissionsError()
  }
}

export async function assertOrgPermission(
  actorId: string,
  entity: PermissionEntity,
  action: PermissionAction,
): Promise<void> {
  const permissions = await getEffectiveOrgPermissions(actorId)
  if (permissions === null) {
    throw new InsufficientPermissionsError('User not found or inactive.')
  }
  if (!hasPermission(permissions, entity, action)) {
    throw new InsufficientPermissionsError()
  }
}

/**
 * Extra gate for manual Recycle Bin purge. Super Admin is org role level 0
 * (`getActorOrgAccess`); a project-level role does not count. Call this in
 * addition to `assertPermission(..., 'purge')` so a custom role or a stored
 * `*.purge` grant cannot bypass it. The scheduled sweep path (actor null)
 * does not go through this helper.
 */
export async function assertSuperAdminForPurge(actorId: string): Promise<void> {
  const actor = await getActorOrgAccess(actorId)
  if (!actor?.isActive || !isSuperAdminLevel(actor.level)) {
    throw new InsufficientPermissionsError('Purge is Super Admin only.')
  }
}

/**
 * Coarse leftover gate. New call sites should use `assertPermission`.
 * Mapped onto the permission set so a matrix denial is not bypassed.
 */
export async function assertMinProjectRole(
  actorId: string,
  projectId: string,
  minRole: MinRole,
): Promise<void> {
  const { entity, action } = COARSE_PERMISSION[minRole]
  await assertPermission(actorId, projectId, entity, action)
}

const ORG_SCOPE = '__org__'

type ActorAccess = {
  effectiveRoleName: string
  effectiveLevel: number
  permissions: RolePermissions
}

const userRoleDef = alias(roleDefinitions, 'user_role_def')
const projectRoleDef = alias(roleDefinitions, 'project_role_def')

/**
 * Which of a member's two roles decides their permissions on a project: the one with the lower
 * level, the project role on a tie. No project role: the org role. Shared by `queryActorAccess`
 * and the last-manager count (BUG-267), so both read access the same way.
 */
export function projectRoleWins(orgLevel: number, projectLevel: number | null): boolean {
  return projectLevel !== null && projectLevel <= orgLevel
}

/**
 * The one project access rule (BUG-179): the actor reaches a project only if
 * it is in their effective org (WI-109; for this request's org mode, BUG-271), it is active (WI-102: an archived or
 * deleting project refuses everyone, reads included), and they hold a
 * `project_roles` row on it or are an org admin (`isOrgAdminLevel`). Null means
 * no access: missing project, another org, not active, not a member, or an
 * inactive/missing user.
 */
async function queryActorAccess(
  actorId: string,
  projectId: string,
): Promise<ActorAccess | null> {
  const [row] = await db
    .select({
      isActive: users.isActive,
      homeOrgId: users.orgId,
      homeOrgActive: homeOrg.isActive,
      activeOrgId: activeOrg.id,
      projectOrgId: projects.orgId,
      projectStatus: projects.status,
      userRoleDefinitionId: users.roleDefinitionId,
      userLevel: userRoleDef.level,
      userRoleName: userRoleDef.name,
      projectRoleDefinitionId: projectRoles.roleDefinitionId,
      projectLevel: projectRoleDef.level,
      projectRoleName: projectRoleDef.name,
    })
    .from(users)
    .innerJoin(userRoleDef, eq(userRoleDef.id, users.roleDefinitionId))
    .leftJoin(
      projectRoles,
      and(eq(projectRoles.userId, users.id), eq(projectRoles.projectId, projectId)),
    )
    .leftJoin(projectRoleDef, eq(projectRoleDef.id, projectRoles.roleDefinitionId))
    .leftJoin(projects, eq(projects.id, projectId))
    .innerJoin(homeOrg, eq(homeOrg.id, users.orgId))
    .leftJoin(activeOrg, activeOrgJoin)
    .where(eq(users.id, actorId))
    .limit(1)

  if (!row?.isActive) return null
  if (!row.homeOrgActive && !isSuperAdminLevel(row.userLevel)) return null
  // Same-org check in one place, against the effective org (WI-109).
  const actorOrgId = effectiveOrgId(
    { homeOrgId: row.homeOrgId, level: row.userLevel, activeOrgId: row.activeOrgId },
    readRbacOrgMode(),
  )
  if (row.projectOrgId === null || row.projectOrgId !== actorOrgId) return null
  // `status = 'active'`, never "not archived": a `deleting` project is refused the same way.
  if (row.projectStatus !== 'active') return null
  if (row.projectLevel === null && !isOrgAdminLevel(row.userLevel)) return null

  const globalLevel = row.userLevel
  const projectLevel = row.projectLevel ?? Number.POSITIVE_INFINITY
  const effectiveLevel = Math.min(globalLevel, projectLevel)
  const projectWins = projectRoleWins(globalLevel, row.projectLevel)
  const winningName = projectWins
    ? (row.projectRoleName ?? row.userRoleName)
    : row.userRoleName
  const roleDefinitionId = projectWins
    ? (row.projectRoleDefinitionId ?? row.userRoleDefinitionId)
    : row.userRoleDefinitionId

  const permissions = await resolvePermissions(roleDefinitionId)
  return {
    effectiveRoleName: winningName,
    effectiveLevel,
    permissions,
  }
}

async function resolvePermissions(roleDefinitionId: string): Promise<RolePermissions> {
  const [def] = await db
    .select({ permissions: roleDefinitions.permissions })
    .from(roleDefinitions)
    .where(eq(roleDefinitions.id, roleDefinitionId))
    .limit(1)

  if (!def) {
    throw new InsufficientPermissionsError('Role definition not found.')
  }
  return normalizeRolePermissions(def.permissions)
}

export type { PermissionAction, PermissionEntity, RolePermissions }
