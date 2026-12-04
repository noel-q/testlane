/**
 * Role Management's permission editor (WI-25, WI-38): the five groups the 47 enforced keys are shown
 * in, with one plain sentence each, and the rules for what the signed-in admin may change.
 * Pure: no React, no fetching. The 20 unenforced keys are never listed here, so they are never shown;
 * saves still send the full 67-key map, so they keep their stored values.
 */

import {
  BUILTIN_ROLE_LEVELS,
  ENFORCED_PERMISSION_KEYS,
  type PermissionKey,
  type RolePermissions,
} from './rbac'

export interface PermissionRowDef {
  key: PermissionKey
  label: string
  description: string
}

export interface PermissionGroupDef {
  id: string
  title: string
  rows: readonly PermissionRowDef[]
}

export const PERMISSION_EDITOR_GROUPS: readonly PermissionGroupDef[] = [
  {
    id: 'project',
    title: 'Project',
    rows: [
      { key: 'projects.view', label: 'View project', description: 'Its members, Recycle Bin and Jira connection' },
      { key: 'projects.edit', label: 'Manage project', description: 'Rename it, change settings and the defect intake email, add or remove members' },
      {
        key: 'projects.delete',
        label: 'Delete projects',
        description:
          'Permanently delete an archived project and everything in it, from Admin › Projects. Only Super Admin and Administrator roles can hold it.',
      },
      { key: 'customFields.edit', label: 'Manage project custom fields', description: 'Pick which custom fields this project uses' },
      {
        key: 'customFields.orgWide',
        label: 'Manage custom fields for all projects',
        description:
          'Turn on Add automatically in new projects, and make a custom field required on all active projects (Admin › Custom Fields). Only Super Admin and Administrator roles can hold it; a Super Admin always can.',
      },
      { key: 'auditLog.view', label: 'View Audit Trail', description: 'Every change made in this project' },
      {
        key: 'import.write',
        label: 'Import data through the API',
        description:
          'Send import-only fields (external IDs, original authors and dates) and use the import endpoints. Only Super Admin and Administrator roles can hold it.',
      },
    ],
  },
  {
    id: 'test-design',
    title: 'Test design',
    rows: [
      { key: 'testCases.view', label: 'View test cases', description: "Cases, folders and each case's version history" },
      { key: 'testCases.create', label: 'Create test cases', description: 'Create cases and folders, import cases, move cases into this project' },
      { key: 'testCases.edit', label: 'Edit test cases', description: 'Edit, reorder and comment; set custom field values; restore an old version' },
      { key: 'testCases.delete', label: 'Delete test cases', description: 'Move cases and folders to the Recycle Bin' },
      { key: 'testCases.purge', label: 'Purge test cases', description: 'Permanently delete cases and folders from the Recycle Bin' },
      { key: 'testPlans.view', label: 'View test plans', description: "Plans and a preview of a plan's case query" },
      { key: 'testPlans.create', label: 'Create test plans', description: 'Start a new plan from cases or a query' },
      { key: 'testPlans.edit', label: 'Edit test plans', description: 'Edit plans and their cases, archive or unarchive, restore from the Recycle Bin' },
      { key: 'testPlans.delete', label: 'Delete test plans', description: 'Move plans to the Recycle Bin' },
      { key: 'testPlans.purge', label: 'Purge test plans', description: 'Permanently delete plans from the Recycle Bin' },
      { key: 'requirements.view', label: 'View requirements', description: 'Requirements and the cases linked to them' },
      { key: 'requirements.create', label: 'Create requirements', description: 'Create a requirement as a new Jira issue' },
      { key: 'requirements.edit', label: 'Edit requirements', description: 'Edit, link or unlink cases, link or refresh from Jira' },
      { key: 'customFields.view', label: 'View custom fields', description: 'Custom fields and their values on cases' },
    ],
  },
  {
    id: 'execution',
    title: 'Execution',
    rows: [
      { key: 'testRuns.view', label: 'View test runs', description: 'Runs and their results' },
      { key: 'testRuns.create', label: 'Create test runs', description: 'Also needed to set up a run schedule' },
      { key: 'testRuns.edit', label: 'Edit test runs', description: 'Edit, close, re-open and archive runs, change assignees, restore from the Recycle Bin' },
      { key: 'testRuns.delete', label: 'Delete test runs', description: 'Move runs to the Recycle Bin' },
      { key: 'testRuns.execute', label: 'Execute test runs', description: 'Record case and step results, assign cases within a run' },
      { key: 'testRuns.purge', label: 'Purge test runs', description: 'Permanently delete runs from the Recycle Bin' },
      { key: 'scheduledRuns.view', label: 'View scheduled runs', description: 'Run schedules and when they fire' },
      { key: 'scheduledRuns.edit', label: 'Manage scheduled runs', description: 'Create, change and delete schedules (also needs Create test runs)' },
      { key: 'attachments.view', label: 'View attachments', description: 'View and download attachments' },
      { key: 'attachments.create', label: 'Upload attachments', description: 'Add files as attachments' },
      { key: 'attachments.delete', label: 'Delete attachments', description: 'Remove attachments' },
    ],
  },
  {
    id: 'defects-reports',
    title: 'Defects and reports',
    rows: [
      { key: 'defects.view', label: 'View defects', description: 'Defects, their case links and Jira issues' },
      { key: 'defects.create', label: 'Create defects', description: 'In Testlane or as new Jira issues' },
      { key: 'defects.edit', label: 'Edit defects', description: 'Edit, link or unlink cases, link or refresh from Jira' },
      { key: 'reports.view', label: 'Export reports', description: 'Generate and download report exports, see share links' },
      { key: 'reports.create', label: 'Share reports', description: 'Create and revoke report share links' },
    ],
  },
  {
    id: 'personal',
    title: 'Personal',
    rows: [
      { key: 'dashboard.view', label: 'View dashboard', description: 'Change your own layout, apply a preset' },
      { key: 'dashboard.create', label: 'Create dashboard presets', description: 'Save a dashboard layout as a preset' },
      { key: 'dashboard.edit', label: 'Edit dashboard presets', description: 'Rename saved presets' },
      { key: 'dashboard.delete', label: 'Delete dashboard presets', description: 'Delete saved presets' },
      { key: 'savedFilters.view', label: 'View saved filters', description: 'View and apply saved filters' },
      { key: 'savedFilters.create', label: 'Create saved filters', description: 'Save a filter to use again' },
      { key: 'savedFilters.edit', label: 'Edit saved filters', description: 'Rename saved filters' },
      { key: 'savedFilters.delete', label: 'Delete saved filters', description: 'Delete saved filters' },
      { key: 'myWork.view', label: 'View My Work', description: 'Your own queue of assigned cases' },
      { key: 'myWork.viewOthers', label: "View others' My Work", description: "Open another member's My Work queue" },
      {
        key: 'apiKeys.create',
        label: 'Create own API keys',
        description:
          "Create and revoke their own API keys on My Account. A key acts as its owner, with the owner's role. Read from the organisation role only.",
      },
    ],
  },
]

/** Every key the editor shows, in display order. The same set as ENFORCED_PERMISSION_KEYS (unit-tested). */
export const PERMISSION_EDITOR_KEYS: readonly PermissionKey[] = PERMISSION_EDITOR_GROUPS.flatMap((g) =>
  g.rows.map((r) => r.key),
)

export const PURGE_NOTE = 'Purging also needs the person to be a Super Admin'

/**
 * Padlock tooltips (task-07): a whole role (`stronger`, `holdsMore`, `builtIn`) beside its name in the list
 * and the header; a single switch (`ownRole`, `purge`, `actorLacks`, `importAdminOnly`, `projectDeleteAdminOnly`,
 * `orgWideFieldsAdminOnly`) beside its label.
 */
export const ROLE_LOCK_MESSAGES = {
  stronger: 'Cannot Edit: this role is above yours.',
  holdsMore: "Cannot Edit: it has permissions your role doesn't.",
  builtIn: 'Cannot Edit: built-in roles can only be changed by a Super Admin. Duplicate it to make your own.',
  ownRole: "Cannot Edit: you'd lose this permission yourself.",
  purge: 'Only a Super Admin can change purge permissions',
  actorLacks: "Your role doesn't hold this, so you can't give it",
  importAdminOnly: 'Only Super Admin and Administrator roles can import.',
  projectDeleteAdminOnly: 'Only Super Admin and Administrator roles can delete projects.',
  orgWideFieldsAdminOnly: 'Only Super Admin and Administrator roles can manage custom fields for all projects.',
} as const

/**
 * Task-07 Duplicate: "<name> (copy)", then "(copy 2)", "(copy 3)"… until no existing role has the name
 * (compared case-insensitively, as the database's unique name is).
 */
export function nextCopyName(name: string, existingNames: readonly string[]): string {
  const taken = new Set(existingNames.map((n) => n.trim().toLowerCase()))
  let candidate = `${name} (copy)`
  for (let n = 2; taken.has(candidate.toLowerCase()); n += 1) candidate = `${name} (copy ${n})`
  return candidate
}

/** The padlock tooltip for a whole role, or null when the role isn't locked for a reason the actor can read. */
export function roleLockMessage(reason: RoleViewOnlyReason): string | null {
  return reason === 'stronger' || reason === 'holdsMore' || reason === 'builtIn' ? ROLE_LOCK_MESSAGES[reason] : null
}

const BUILT_IN_DESCRIPTION_PREFIX = /^built-in\s*[—–-]\s*/i

/**
 * A role's description as the editor shows it. Built-in roles' seeded descriptions start with
 * "Built-in — ", which repeats the Built-in tag, so that prefix is dropped; the stored text is unchanged.
 */
export function roleDescriptionForDisplay(description: string, isBuiltIn: boolean): string {
  return isBuiltIn ? description.replace(BUILT_IN_DESCRIPTION_PREFIX, '') : description
}

export function isPurgeKey(key: PermissionKey): boolean {
  return key.endsWith('.purge')
}

/** WI-90: the import permission, which only Super Admin and Administrator roles can hold. */
export function isImportKey(key: PermissionKey): boolean {
  return key === 'import.write'
}

/** WI-140: Delete projects, which only Super Admin and Administrator roles can hold. */
export function isProjectDeleteKey(key: PermissionKey): boolean {
  return key === 'projects.delete'
}

/** WI-202: Manage custom fields for all projects, which only Super Admin and Administrator roles can hold. */
export function isOrgWideFieldsKey(key: PermissionKey): boolean {
  return key === 'customFields.orgWide'
}

/** The signed-in admin, from `useActorRbac`: null while unknown. */
export interface EditorActor {
  level: number | null
  permissions: RolePermissions | null
  /** WI-88: ids of the roles that decide the actor's access (`rolesDecidingAccess`); none known when absent. */
  heldRoleIds?: ReadonlySet<string>
}

/**
 * Why a whole role is view only: stronger than the actor, holding a key the actor lacks, a built-in role
 * and the actor isn't a Super Admin (WI-88), or actor unknown.
 */
export type RoleViewOnlyReason = 'stronger' | 'holdsMore' | 'builtIn' | 'unknown' | null

/**
 * Why one switch is locked. `ownRole` (WI-88): it is on, and turning it off would take it from the actor.
 * `importAdminOnly` (WI-90): the import switch on a role above Administrator, which the server refuses.
 * `projectDeleteAdminOnly` (WI-140): the same for Delete projects. `orgWideFieldsAdminOnly` (WI-202): the same for
 * Manage custom fields for all projects.
 */
export type SwitchLockReason =
  | 'viewOnly'
  | 'ownRole'
  | 'purge'
  | 'actorLacks'
  | 'importAdminOnly'
  | 'projectDeleteAdminOnly'
  | 'orgWideFieldsAdminOnly'
  | null

function isSuperAdmin(actor: EditorActor): boolean {
  return actor.level !== null && actor.level <= BUILTIN_ROLE_LEVELS['Super Admin']
}

/**
 * The roles that decide the actor's access, as the server's `rolesDecidingAccess` (WI-88): the organisation
 * role, plus project roles at or above it (`level <=` its level), compared by level only.
 */
export function rolesDecidingAccess(
  orgRole: { id: string; level: number },
  projectRoles: ReadonlyArray<{ id: string; level: number }> = [],
): Set<string> {
  const ids = new Set<string>([orgRole.id])
  for (const r of projectRoles) if (r.level <= orgRole.level) ids.add(r.id)
  return ids
}

/**
 * Mirrors the server: `assertCanEditRole` refuses a role with a lower level than the actor's,
 * `assertCanGrantPermissions` refuses saving any role that carries an enforced key the actor lacks,
 * even when that key is untouched, and `assertCanEditBuiltInRole` refuses built-in roles to anyone but a
 * Super Admin (checked last, so the stronger reasons win). Super Admins are never refused. `role` is
 * null for a new draft.
 */
export function roleViewOnlyReason(
  actor: EditorActor,
  role: { level: number; permissions: RolePermissions; isBuiltIn?: boolean } | null,
): RoleViewOnlyReason {
  if (actor.level === null || actor.permissions === null) return 'unknown'
  if (isSuperAdmin(actor)) return null
  if (!role) return null
  if (role.level < actor.level) return 'stronger'
  const actorPermissions = actor.permissions
  if (ENFORCED_PERMISSION_KEYS.some((k) => role.permissions[k] === true && actorPermissions[k] !== true)) {
    return 'holdsMore'
  }
  if (role.isBuiltIn) return 'builtIn'
  return null
}

/**
 * Why one switch is locked. `own` is the role being edited and whether this switch is on in it: an on
 * switch on a role the actor holds is locked for everyone, Super Admins included (`assertNoOwnPermissionRemoval`).
 * `role` is the role being edited (absent for a new draft, which is always a custom role): the import
 * switch is locked for everyone, Super Admins included, on any role above Administrator (`IMPORT_ADMIN_ONLY`),
 * and so are the Delete projects switch (`PROJECT_DELETE_ADMIN_ONLY`, WI-140) and the Manage custom fields for all
 * projects switch (`ORG_WIDE_FIELDS_ADMIN_ONLY`, WI-202).
 */
export function switchLockReason(
  actor: EditorActor,
  viewOnly: RoleViewOnlyReason,
  key: PermissionKey,
  own?: { roleId: string | null; on: boolean },
  role?: { level: number },
): SwitchLockReason {
  if (viewOnly) return 'viewOnly'
  if (own?.on && own.roleId !== null && actor.heldRoleIds?.has(own.roleId)) return 'ownRole'
  if (isImportKey(key) && (!role || role.level > BUILTIN_ROLE_LEVELS.Administrator)) return 'importAdminOnly'
  if (isProjectDeleteKey(key) && (!role || role.level > BUILTIN_ROLE_LEVELS.Administrator)) {
    return 'projectDeleteAdminOnly'
  }
  if (isOrgWideFieldsKey(key) && (!role || role.level > BUILTIN_ROLE_LEVELS.Administrator)) {
    return 'orgWideFieldsAdminOnly'
  }
  if (isSuperAdmin(actor)) return null
  if (isPurgeKey(key)) return 'purge'
  if (actor.permissions?.[key] !== true) return 'actorLacks'
  return null
}

export interface RoleEditorDraft {
  name: string
  description: string
  isProjectLevel: boolean
  permissions: RolePermissions
}

/** Switches that differ from the saved role, plus one each for a changed name, description or scope. */
export function countRoleChanges(saved: RoleEditorDraft, draft: RoleEditorDraft): number {
  let n = PERMISSION_EDITOR_KEYS.filter((k) => saved.permissions[k] !== draft.permissions[k]).length
  if (saved.name !== draft.name) n += 1
  if (saved.description !== draft.description) n += 1
  if (saved.isProjectLevel !== draft.isProjectLevel) n += 1
  return n
}

/** Rows whose label or description contains `query` (case-insensitive); all rows for an empty query. */
export function filterPermissionRows(rows: readonly PermissionRowDef[], query: string): PermissionRowDef[] {
  const q = query.trim().toLowerCase()
  if (!q) return [...rows]
  return rows.filter((r) => r.label.toLowerCase().includes(q) || r.description.toLowerCase().includes(q))
}
