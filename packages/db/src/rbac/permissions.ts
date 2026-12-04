/**
 * Permission taxonomy (Epic 12 / GAP-02).
 *
 * Option A: flat `${entity}.${action}` keys stored as Record<string, boolean>.
 * Pure module — no DB imports — so seed, enforcement, and (via a mirrored
 * copy) the Admin UI share one key set.
 *
 * The four-level hierarchy (viewer < contributor < admin < super_admin)
 * survives only as default seeding for built-in permission maps. Authorization
 * reads `role_definitions.level` / `.permissions` (roleDefinitionId is NOT NULL
 * since migration 0049); there is no null-FK fallback onto this module.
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
} as const satisfies Record<PermissionEntity, readonly PermissionAction[]>

export type PermissionKey = {
  [E in PermissionEntity]: `${E}.${(typeof ENTITY_ACTIONS)[E][number]}`
}[PermissionEntity]

export const PERMISSION_KEYS = PERMISSION_ENTITIES.flatMap((entity) =>
  ENTITY_ACTIONS[entity].map((action) => `${entity}.${action}` as PermissionKey),
) as PermissionKey[]

export type RolePermissions = Record<PermissionKey, boolean>

/**
 * Keys no service checks (WI-38). They stay in every stored map, but the role editor hides them
 * and the role ceiling (`assertCanGrantPermissions`) doesn't compare them.
 */
export const UNENFORCED_PERMISSION_KEYS: readonly PermissionKey[] = [
  // Decided by the org role level, not by a permission key.
  'projects.create',
  // projects.delete is enforced: project delete checks it on the org role (WI-140).
  'customFields.create',
  'customFields.delete',
  'users.view',
  'users.create',
  'users.edit',
  'users.delete',
  'roles.view',
  'roles.create',
  'roles.edit',
  'roles.delete',
  // apiKeys.create is enforced: the own-key endpoints check it on the org role (WI-110).
  'apiKeys.view',
  'apiKeys.edit',
  'apiKeys.delete',
  // Checked under another key (testRuns.create, scheduledRuns.edit).
  'scheduledRuns.create',
  'scheduledRuns.delete',
  // Gate nothing that exists.
  'defects.delete',
  'requirements.delete',
  'settings.view',
  'settings.edit',
]

/**
 * Keys a service checks with assertPermission or hasPermission (WI-38). A key moves out of
 * UNENFORCED_PERMISSION_KEYS the day a service checks it (assertPermission or hasPermission); the
 * role editor shows it and the role ceiling compares it from then on.
 */
export const ENFORCED_PERMISSION_KEYS: readonly PermissionKey[] = PERMISSION_KEYS.filter(
  (key) => !UNENFORCED_PERMISSION_KEYS.includes(key),
)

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
] as const satisfies readonly PermissionEntity[]

const CONTRIBUTOR_MUTATE_ENTITIES = [
  'testCases',
  'testPlans',
  'defects',
  'requirements',
  'savedFilters',
  'scheduledRuns',
  'dashboard',
] as const satisfies readonly PermissionEntity[]

/** viewer: every project-scoped *.view, no mutations. */
export function viewerPermissions(): RolePermissions {
  const overrides: Partial<RolePermissions> = {}
  for (const entity of PROJECT_VIEW_ENTITIES) {
    overrides[permissionKey(entity, 'view')] = true
  }
  return withPermissions(overrides)
}

/**
 * contributor: viewer + create/edit/delete on library entities, execute runs,
 * generate reports, attach files. Does NOT include testRuns.create/edit/delete
 * (those call sites are admin-gated today) or project/settings/custom-field writes.
 */
export function contributorPermissions(): RolePermissions {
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

/**
 * Project-level admin: contributor + project/settings/custom-field writes and
 * run lifecycle (spawn / seal / assignees). Org-level users/roles stay false —
 * those stay org-admin gated via role_definitions.level. apiKeys.create is on:
 * a Project Administrator may create their own API keys on My Account (WI-110).
 * projects.delete is off: only Super Admin and Administrator roles hold it (WI-140).
 */
export function projectAdminPermissions(): RolePermissions {
  return withPermissions({
    ...contributorPermissions(),
    'projects.create': true,
    'projects.edit': true,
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
export function runManagerPermissions(): RolePermissions {
  return withPermissions({
    ...contributorPermissions(),
    'myWork.viewOthers': true,
  })
}

export type AdminUserRole =
  | 'Super Admin'
  | 'Administrator'
  | 'Project Administrator'
  | 'Editor'
  | 'Run Manager'
  | 'Run Executor'
  | 'Viewer'

/**
 * Built-in Admin-panel roles. Contributor-compressed names (Editor / Run
 * Manager / Run Executor) share the contributor seed so a new assignment is
 * behaviour-identical to today's hierarchy until someone edits the matrix.
 * Super Admin / Administrator are all-true. Project Administrator is the project
 * admin seed (not org user-management).
 */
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

export const ADMIN_USER_ROLES: AdminUserRole[] = [
  'Super Admin',
  'Administrator',
  'Project Administrator',
  'Editor',
  'Run Manager',
  'Run Executor',
  'Viewer',
]

/**
 * Hierarchy rank for the 7 built-ins. Lowest number = highest access.
 * Custom role_definitions rows use CUSTOM_ROLE_LEVEL_PLACEHOLDER (3) until
 * GAP-02 reads custom permissions for real authorization.
 */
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

/**
 * The highest role an API token may give or re-invite, as an org role or a project role (Riley, 2026-10-13):
 * Project Administrator; Administrator and Super Admin need a signed-in browser session.
 */
export const TOKEN_ROLE_CEILING_LEVEL = BUILTIN_ROLE_LEVELS['Project Administrator']

/** Old 16-key PermissionKey union → new `${entity}.${action}` keys. */
export const LEGACY_PERMISSION_MAP: Record<string, readonly PermissionKey[]> = {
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

const NEW_ENTITY_VIEW_KEYS = [
  'requirements.view',
  'customFields.view',
  'dashboard.view',
  'savedFilters.view',
  'scheduledRuns.view',
  'attachments.view',
  'apiKeys.view',
] as const satisfies readonly PermissionKey[]

const NEW_ENTITY_CONTRIBUTOR_KEYS = [
  'requirements.create',
  'requirements.edit',
  'requirements.delete',
  'dashboard.create',
  'dashboard.edit',
  'dashboard.delete',
  'savedFilters.create',
  'savedFilters.edit',
  'savedFilters.delete',
  'scheduledRuns.create',
  'scheduledRuns.edit',
  'scheduledRuns.delete',
  'attachments.create',
  'attachments.delete',
  'reports.create',
] as const satisfies readonly PermissionKey[]

const NEW_ENTITY_ADMIN_KEYS = [
  'customFields.create',
  'customFields.edit',
  'customFields.delete',
  'apiKeys.create',
  'apiKeys.edit',
  'apiKeys.delete',
] as const satisfies readonly PermissionKey[]

function isPermissionKey(key: string): key is PermissionKey {
  return (PERMISSION_KEYS as readonly string[]).includes(key)
}

function isLegacyKey(key: string): boolean {
  return Object.prototype.hasOwnProperty.call(LEGACY_PERMISSION_MAP, key)
}

/**
 * Remap a 16-key (or mixed) permissions blob to the new taxonomy.
 * `manage*` expands to create+edit+delete. Entities that had no old key
 * inherit view/contributor/admin extras from the old map's overall power
 * so a custom role does not silently lose access on remap.
 */
export function remapLegacyPermissions(
  input: Record<string, boolean> | null | undefined,
): RolePermissions {
  const src = input ?? {}
  const next = emptyPermissions()

  for (const [legacy, targets] of Object.entries(LEGACY_PERMISSION_MAP)) {
    if (!src[legacy]) continue
    for (const key of targets) next[key] = true
  }

  const hadAnyView =
    src.viewProjects ||
    src.viewTestCases ||
    src.viewTestPlans ||
    src.viewTestRuns ||
    src.viewDefects ||
    src.viewReports ||
    src.viewAuditLog
  const hadProjectManage =
    src.manageTestCases || src.manageTestPlans || src.manageTestRuns || src.manageDefects
  const hadAdminManage = src.manageProjects || src.manageUsers || src.manageRoles || src.manageSettings

  if (hadAnyView) {
    for (const key of NEW_ENTITY_VIEW_KEYS) next[key] = true
  }
  if (hadProjectManage) {
    for (const key of NEW_ENTITY_CONTRIBUTOR_KEYS) next[key] = true
  }
  if (hadAdminManage) {
    for (const key of NEW_ENTITY_ADMIN_KEYS) next[key] = true
  }

  return next
}

/**
 * Coerce any stored JSON map to a full new-shape RolePermissions.
 * Legacy 16-key blobs are remapped; already-new maps are filled with false
 * for missing keys. Safe to run on every read.
 */
export function normalizeRolePermissions(
  input: Record<string, boolean> | null | undefined,
): RolePermissions {
  const src = input ?? {}
  const keys = Object.keys(src)
  const hasLegacy = keys.some(isLegacyKey)
  const hasNew = keys.some(isPermissionKey)

  if (hasLegacy && !hasNew) return remapLegacyPermissions(src)

  const next = hasLegacy ? remapLegacyPermissions(src) : emptyPermissions()
  for (const [key, value] of Object.entries(src)) {
    if (isPermissionKey(key) && value) next[key] = true
  }
  return next
}

export function hasPermission(
  permissions: RolePermissions,
  entity: PermissionEntity,
  action: PermissionAction,
): boolean {
  const key = permissionKey(entity, action)
  if (!isPermissionKey(key)) return false
  return permissions[key] === true
}

