/**
 * Admin / settings RBAC types and built-in role templates.
 *
 * Key shape is owned by packages/db/src/rbac/permissions.ts (Epic 12).
 * This file mirrors it so client components do not import @testlane/db.
 * Keep PERMISSION_KEYS / BUILTIN_ROLE_PERMISSIONS aligned with that module.
 */

export const PERMISSION_ENTITIES = [
  'projects',
  'testCases',
  'testPlans',
  'testRuns',
  'defects',
  'requirements',
  'customFields',
  'users',
  'roles',
  'apiKeys',
  'auditLog',
  'reports',
  'dashboard',
  'savedFilters',
  'scheduledRuns',
  'attachments',
  'settings',
  'myWork',
  'import',
] as const

export type PermissionEntity = (typeof PERMISSION_ENTITIES)[number]

export const PERMISSION_ACTIONS = ['view', 'create', 'edit', 'delete', 'execute', 'viewOthers', 'purge', 'write', 'orgWide'] as const
export type PermissionAction = (typeof PERMISSION_ACTIONS)[number]

export const ENTITY_ACTIONS = {
  projects: ['view', 'create', 'edit', 'delete'],
  testCases: ['view', 'create', 'edit', 'delete', 'purge'],
  testPlans: ['view', 'create', 'edit', 'delete', 'purge'],
  testRuns: ['view', 'create', 'edit', 'delete', 'execute', 'purge'],
  defects: ['view', 'create', 'edit', 'delete'],
  requirements: ['view', 'create', 'edit', 'delete'],
  customFields: ['view', 'create', 'edit', 'delete', 'orgWide'],
  users: ['view', 'create', 'edit', 'delete'],
  roles: ['view', 'create', 'edit', 'delete'],
  apiKeys: ['view', 'create', 'edit', 'delete'],
  auditLog: ['view'],
  reports: ['view', 'create'],
  dashboard: ['view', 'create', 'edit', 'delete'],
  savedFilters: ['view', 'create', 'edit', 'delete'],
  scheduledRuns: ['view', 'create', 'edit', 'delete'],
  attachments: ['view', 'create', 'delete'],
  settings: ['view', 'edit'],
  myWork: ['view', 'viewOthers'],
  import: ['write'],
} as const

export type PermissionKey = {
  [E in PermissionEntity]: `${E}.${(typeof ENTITY_ACTIONS)[E][number]}`
}[PermissionEntity]

export const PERMISSION_KEYS = PERMISSION_ENTITIES.flatMap((entity) =>
  ENTITY_ACTIONS[entity].map((action) => `${entity}.${action}` as PermissionKey),
) as PermissionKey[]

export type RolePermissions = Record<PermissionKey, boolean>

/**
 * Which keys a service checks (46) and which it doesn't (21, hidden by the role editor), from the
 * server's own lists (WI-25, WI-38). Re-exported, never mirrored: the module is pure.
 */
export { ENFORCED_PERMISSION_KEYS, UNENFORCED_PERMISSION_KEYS } from '@testlane/db/rbac/permissions'

export const ENTITY_LABELS: Record<PermissionEntity, string> = {
  projects: 'Projects',
  testCases: 'Test cases',
  testPlans: 'Test plans',
  testRuns: 'Test runs',
  defects: 'Defects',
  requirements: 'Requirements',
  customFields: 'Custom fields',
  users: 'Users',
  roles: 'Roles',
  apiKeys: 'API keys',
  auditLog: 'Audit Trail',
  reports: 'Reports',
  dashboard: 'Dashboard',
  savedFilters: 'Saved filters',
  scheduledRuns: 'Scheduled runs',
  attachments: 'Attachments',
  settings: 'Settings',
  myWork: 'My Work',
  import: 'Import',
}

export const ACTION_LABELS: Record<PermissionAction, string> = {
  view: 'View',
  create: 'Create',
  edit: 'Edit',
  delete: 'Delete',
  execute: 'Execute',
  viewOthers: "View others' work",
  purge: 'Purge',
  write: 'Write',
  orgWide: 'Manage org-wide',
}

export const PERMISSION_LABELS = Object.fromEntries(
  PERMISSION_KEYS.map((key) => {
    const [entity, action] = key.split('.') as [PermissionEntity, PermissionAction]
    return [key, `${ACTION_LABELS[action]} ${ENTITY_LABELS[entity].toLowerCase()}`]
  }),
) as Record<PermissionKey, string>

export function permissionKey(entity: PermissionEntity, action: PermissionAction): PermissionKey {
  return `${entity}.${action}` as PermissionKey
}

export type AdminUserRole =
  | 'Super Admin'
  | 'Administrator'
  | 'Project Administrator'
  | 'Editor'
  | 'Run Manager'
  | 'Run Executor'
  | 'Viewer'

export const ADMIN_USER_ROLES: AdminUserRole[] = [
  'Super Admin',
  'Administrator',
  'Project Administrator',
  'Editor',
  'Run Manager',
  'Run Executor',
  'Viewer',
]

/** Lowest number = highest access. Mirrors packages/db/src/rbac/permissions.ts. */
export const BUILTIN_ROLE_LEVELS: Record<AdminUserRole, number> = {
  'Super Admin': 0,
  Administrator: 1,
  'Project Administrator': 2,
  Editor: 3,
  'Run Manager': 4,
  'Run Executor': 5,
  Viewer: 6,
}

export const CUSTOM_ROLE_LEVEL_PLACEHOLDER = 3

export function levelForRoleName(
  roleName: string,
  knownLevels?: ReadonlyMap<string, number>,
): number {
  const known = knownLevels?.get(roleName)
  if (typeof known === 'number') return known
  return BUILTIN_ROLE_LEVELS[roleName as AdminUserRole] ?? CUSTOM_ROLE_LEVEL_PLACEHOLDER
}

/** The fields of a fetched org role that the session gate needs (`RealRole` has them all). */
export interface SessionRoleRef {
  id: string
  level: number
  /** The role's normalised map; only pages that lock what the actor can't give pass it (WI-25). */
  permissions?: RolePermissions
}

export type RoleListStatus = 'pending' | 'ready' | 'error'

/**
 * Level of the signed-in user's org role, found by `session.user.roleDefinitionId`.
 * Looked up by id because ids survive a rename and names don't (BUG-171: Owner → Super Admin).
 * Null when there is no id or the role isn't in the list.
 */
export function sessionRoleLevel(
  roleDefinitionId: string | null | undefined,
  roles: readonly SessionRoleRef[],
): number | null {
  if (!roleDefinitionId) return null
  return roles.find((r) => r.id === roleDefinitionId)?.level ?? null
}

/**
 * Permissions of the signed-in user's org role, by the same lookup as `sessionRoleLevel`, so the
 * two can't disagree. The server's role ceiling reads the same normalised map. Null when there is
 * no id, the role isn't in the list, or the list was passed without permissions.
 */
export function sessionRolePermissions(
  roleDefinitionId: string | null | undefined,
  roles: readonly SessionRoleRef[],
): RolePermissions | null {
  if (!roleDefinitionId) return null
  return roles.find((r) => r.id === roleDefinitionId)?.permissions ?? null
}

/**
 * True when a failed admin load was a permission refusal (a real non-admin's 403 or 401), not a
 * network or server failure (BUG-209). Duck-typed on the error's `code`, so this file imports no
 * client code.
 */
export function isPermissionRefusal(err: unknown): boolean {
  const code = (err as { code?: unknown } | null | undefined)?.code
  return typeof code === 'string' && /PERMISSION|FORBIDDEN|UNAUTH/.test(code)
}

export interface SessionAdminRbac {
  canManageUsers: boolean
  canManageRoles: boolean
  canViewUserManagement: boolean
  /** True until the session and the role list have answered; callers show no denial meanwhile. */
  loading: boolean
}

/**
 * Admin Users/Roles gate from the signed-in user's real role, never the "Preview UI as" demo
 * actor. Manage is allowed at Administrator level or better, the same rule as the server's
 * `isOrgAdminLevel`. Unknown or unfetchable (a non-admin gets 403) means no.
 */
export function resolveSessionAdminRbac(
  roleDefinitionId: string | null | undefined,
  roles: readonly SessionRoleRef[],
  status: RoleListStatus,
): SessionAdminRbac {
  const level = sessionRoleLevel(roleDefinitionId, roles)
  const loading = level === null && status === 'pending'
  const canManage = level !== null && level <= BUILTIN_ROLE_LEVELS.Administrator
  return {
    canManageUsers: canManage,
    canManageRoles: canManage,
    canViewUserManagement: loading || (level !== null && level < BUILTIN_ROLE_LEVELS.Viewer),
    loading,
  }
}

/** Grant/manage ceiling: subject is allowed when its level is >= the actor's. */
export function isRoleAtOrBelowActor(actorLevel: number, subjectLevel: number): boolean {
  return subjectLevel >= actorLevel
}

export function emptyPermissions(): RolePermissions {
  return Object.fromEntries(PERMISSION_KEYS.map((k) => [k, false])) as RolePermissions
}

export function allPermissions(): RolePermissions {
  return Object.fromEntries(PERMISSION_KEYS.map((k) => [k, true])) as RolePermissions
}

function withPermissions(overrides: Partial<RolePermissions>): RolePermissions {
  return { ...emptyPermissions(), ...overrides }
}

const PROJECT_VIEW_ENTITIES = [
  'projects',
  'testCases',
  'testPlans',
  'testRuns',
  'defects',
  'requirements',
  'customFields',
  'auditLog',
  'reports',
  'dashboard',
  'savedFilters',
  'scheduledRuns',
  'attachments',
  'settings',
  'myWork',
] as const

const CONTRIBUTOR_MUTATE_ENTITIES = [
  'testCases',
  'testPlans',
  'defects',
  'requirements',
  'savedFilters',
  'scheduledRuns',
  'dashboard',
] as const

function viewerPermissions(): RolePermissions {
  const overrides: Partial<RolePermissions> = {}
  for (const entity of PROJECT_VIEW_ENTITIES) {
    overrides[permissionKey(entity, 'view')] = true
  }
  return withPermissions(overrides)
}

function contributorPermissions(): RolePermissions {
  const overrides: Partial<RolePermissions> = { ...viewerPermissions() }
  for (const entity of CONTRIBUTOR_MUTATE_ENTITIES) {
    overrides[permissionKey(entity, 'create')] = true
    overrides[permissionKey(entity, 'edit')] = true
    overrides[permissionKey(entity, 'delete')] = true
  }
  overrides['testRuns.execute'] = true
  overrides['attachments.create'] = true
  overrides['attachments.delete'] = true
  overrides['reports.create'] = true
  return withPermissions(overrides)
}

function projectAdminPermissions(): RolePermissions {
  return withPermissions({
    ...contributorPermissions(),
    'projects.create': true,
    'projects.edit': true,
    // WI-140: only Super Admin and Administrator roles hold Delete projects.
    'projects.delete': false,
    'testRuns.create': true,
    'testRuns.edit': true,
    'testRuns.delete': true,
    'testCases.purge': true,
    'testPlans.purge': true,
    'testRuns.purge': true,
    'customFields.create': true,
    'customFields.edit': true,
    'customFields.delete': true,
    'settings.edit': true,
    'myWork.viewOthers': true,
    'apiKeys.create': true,
  })
}

/**
 * Run Manager: contributor + the ability to see other people's My Work
 * queues (needed to triage who's behind on a run). First split of Run
 * Manager off the shared contributor blob (NEW-08).
 */
function runManagerPermissions(): RolePermissions {
  return withPermissions({
    ...contributorPermissions(),
    'myWork.viewOthers': true,
  })
}

/** Built-in role permission templates — hierarchy-equivalent defaults. */
export const BUILTIN_ROLE_PERMISSIONS: Record<AdminUserRole, RolePermissions> = {
  'Super Admin': allPermissions(),
  // WI-202 (D3): customFields.orgWide is off for Administrators until a Super Admin turns it on.
  Administrator: { ...allPermissions(), 'customFields.orgWide': false },
  'Project Administrator': projectAdminPermissions(),
  Editor: contributorPermissions(),
  'Run Manager': runManagerPermissions(),
  'Run Executor': contributorPermissions(),
  Viewer: viewerPermissions(),
}

export const BUILTIN_ROLE_META: Record<
  AdminUserRole,
  { description: string; isProjectLevel: boolean }
> = {
  'Super Admin': { description: 'Built-in — Full organisation control.', isProjectLevel: false },
  Administrator: { description: 'Built-in — Includes all organisation permissions.', isProjectLevel: false },
  'Project Administrator': {
    description: 'Built-in — Administrator for a specific project.',
    isProjectLevel: true,
  },
  Editor: { description: 'Built-in — Can manage test case folders and cases.', isProjectLevel: true },
  'Run Manager': { description: 'Built-in — Can manage and execute test runs.', isProjectLevel: true },
  'Run Executor': { description: 'Built-in — Can execute test runs.', isProjectLevel: true },
  Viewer: { description: 'Built-in — Can view project data.', isProjectLevel: true },
}

export const PERMISSION_DENIED_MESSAGE =
  'You do not have permission to perform this action.'

export const FINAL_ADMIN_DISABLE_MESSAGE =
  'You cannot disable the final Super Admin or Administrator.'

export const FINAL_ADMIN_REMOVE_MESSAGE =
  'You cannot remove the final Super Admin or Administrator.'

type AdminUserLike = {
  id: string
  role: string
  status: string
}

/** Role name → org level: the Users page's fetched levels, or BUILTIN_ROLE_LEVELS. */
export type RoleLevelLookup = ReadonlyMap<string, number> | Readonly<Record<string, number>>

function roleLevelFrom(roleName: string, levels: RoleLevelLookup): number {
  const known = levels instanceof Map ? levels.get(roleName) : (levels as Readonly<Record<string, number>>)[roleName]
  return typeof known === 'number' ? known : levelForRoleName(roleName)
}

/**
 * WI-13: an admin is anyone whose role's level is Administrator (1) or better, the server's
 * `isOrgAdminLevel` rule, so renaming a built-in role can't change who counts.
 */
export function isEffectiveAdmin(user: Pick<AdminUserLike, 'role' | 'status'>, levels: RoleLevelLookup): boolean {
  return roleLevelFrom(user.role, levels) <= BUILTIN_ROLE_LEVELS.Administrator && user.status !== 'Disabled'
}

export function countEffectiveAdmins(users: readonly Pick<AdminUserLike, 'role' | 'status'>[], levels: RoleLevelLookup): number {
  return users.filter((u) => isEffectiveAdmin(u, levels)).length
}

/** True when disabling this user would remove the last active Super Admin/Administrator. */
export function isFinalEffectiveAdmin(users: readonly AdminUserLike[], userId: string, levels: RoleLevelLookup): boolean {
  const target = users.find((u) => u.id === userId)
  if (!target || !isEffectiveAdmin(target, levels)) return false
  return countEffectiveAdmins(users, levels) === 1
}

export function canDisableAdminUser(users: readonly AdminUserLike[], userId: string, levels: RoleLevelLookup): boolean {
  return !isFinalEffectiveAdmin(users, userId, levels)
}

export function isViewerRole(role: string): boolean {
  return role === 'Viewer'
}

export function permissionsForRoleName(
  roleName: string,
  customPermissions?: RolePermissions,
): RolePermissions {
  if (customPermissions) return customPermissions
  const builtIn = BUILTIN_ROLE_PERMISSIONS[roleName as AdminUserRole]
  return builtIn ?? emptyPermissions()
}

export function formatProjectAccess(keys: string[]): string {
  if (keys.length === 0) return 'None'
  if (keys.includes('__all__')) return 'All projects'
  return keys.join(', ')
}

const LEGACY_PERMISSION_MAP: Record<string, readonly PermissionKey[]> = {
  viewProjects: ['projects.view'],
  manageProjects: ['projects.create', 'projects.edit', 'projects.delete'],
  viewTestCases: ['testCases.view'],
  manageTestCases: ['testCases.create', 'testCases.edit', 'testCases.delete'],
  viewTestPlans: ['testPlans.view'],
  manageTestPlans: ['testPlans.create', 'testPlans.edit', 'testPlans.delete'],
  viewTestRuns: ['testRuns.view'],
  manageTestRuns: ['testRuns.create', 'testRuns.edit', 'testRuns.delete'],
  executeTestRuns: ['testRuns.execute'],
  viewDefects: ['defects.view'],
  manageDefects: ['defects.create', 'defects.edit', 'defects.delete'],
  viewReports: ['reports.view'],
  manageUsers: ['users.view', 'users.create', 'users.edit', 'users.delete'],
  manageRoles: ['roles.view', 'roles.create', 'roles.edit', 'roles.delete'],
  manageSettings: ['settings.view', 'settings.edit'],
  viewAuditLog: ['auditLog.view'],
}

function isPermissionKey(key: string): key is PermissionKey {
  return (PERMISSION_KEYS as readonly string[]).includes(key)
}

export function normalizeRolePermissions(
  input: Record<string, boolean> | null | undefined,
): RolePermissions {
  const src = input ?? {}
  const keys = Object.keys(src)
  const hasLegacy = keys.some((k) => Object.prototype.hasOwnProperty.call(LEGACY_PERMISSION_MAP, k))
  const next = emptyPermissions()

  if (hasLegacy) {
    for (const [legacy, targets] of Object.entries(LEGACY_PERMISSION_MAP)) {
      if (!src[legacy]) continue
      for (const key of targets) next[key] = true
    }
    if (src.viewProjects || src.viewTestCases || src.viewTestPlans || src.viewTestRuns || src.viewDefects || src.viewReports || src.viewAuditLog) {
      next['requirements.view'] = true
      next['customFields.view'] = true
      next['dashboard.view'] = true
      next['savedFilters.view'] = true
      next['scheduledRuns.view'] = true
      next['attachments.view'] = true
      next['apiKeys.view'] = true
    }
    if (src.manageTestCases || src.manageTestPlans || src.manageTestRuns || src.manageDefects) {
      next['requirements.create'] = true
      next['requirements.edit'] = true
      next['requirements.delete'] = true
      next['dashboard.create'] = true
      next['dashboard.edit'] = true
      next['dashboard.delete'] = true
      next['savedFilters.create'] = true
      next['savedFilters.edit'] = true
      next['savedFilters.delete'] = true
      next['scheduledRuns.create'] = true
      next['scheduledRuns.edit'] = true
      next['scheduledRuns.delete'] = true
      next['attachments.create'] = true
      next['attachments.delete'] = true
      next['reports.create'] = true
    }
    if (src.manageProjects || src.manageUsers || src.manageRoles || src.manageSettings) {
      next['customFields.create'] = true
      next['customFields.edit'] = true
      next['customFields.delete'] = true
      next['apiKeys.create'] = true
      next['apiKeys.edit'] = true
      next['apiKeys.delete'] = true
    }
  }

  for (const [key, value] of Object.entries(src)) {
    if (isPermissionKey(key) && value) next[key] = true
  }
  return next
}
