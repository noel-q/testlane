/**
 * Unit tests for the permission editor's groups and lock rules (WI-25, WI-38).
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  countRoleChanges,
  filterPermissionRows,
  nextCopyName,
  PERMISSION_EDITOR_GROUPS,
  PERMISSION_EDITOR_KEYS,
  roleDescriptionForDisplay,
  roleLockMessage,
  rolesDecidingAccess,
  roleViewOnlyReason,
  switchLockReason,
  type EditorActor,
} from './permission-editor'
import {
  allPermissions,
  BUILTIN_ROLE_LEVELS,
  BUILTIN_ROLE_PERMISSIONS,
  emptyPermissions,
  ENFORCED_PERMISSION_KEYS,
  UNENFORCED_PERMISSION_KEYS,
  type RolePermissions,
} from './rbac'
import { filterRoleMembers, roleMembers, syncRoleUserCounts } from './admin-initial-settings'
import type { AdminRole, AdminUser } from './demo-model'

const without = (map: RolePermissions, key: keyof RolePermissions): RolePermissions => ({ ...map, [key]: false })

const SUPER_ADMIN: EditorActor = { level: BUILTIN_ROLE_LEVELS['Super Admin'], permissions: allPermissions() }
const ADMIN: EditorActor = { level: BUILTIN_ROLE_LEVELS.Administrator, permissions: allPermissions() }
const TRIMMED_ADMIN: EditorActor = { ...ADMIN, permissions: without(allPermissions(), 'requirements.create') }

describe('permission editor groups', () => {
  it('lists exactly the enforced keys, once each, with no hidden key', () => {
    assert.deepEqual([...PERMISSION_EDITOR_KEYS].sort(), [...ENFORCED_PERMISSION_KEYS].sort())
    assert.equal(new Set(PERMISSION_EDITOR_KEYS).size, 48)
    for (const k of UNENFORCED_PERMISSION_KEYS) assert.ok(!PERMISSION_EDITOR_KEYS.includes(k), k)
  })

  it('keeps the order of the task table', () => {
    assert.deepEqual(PERMISSION_EDITOR_KEYS.slice(0, 8), ['projects.view', 'projects.edit', 'projects.delete', 'customFields.edit', 'customFields.orgWide', 'auditLog.view', 'import.write', 'testCases.view'])
    assert.equal(PERMISSION_EDITOR_KEYS[PERMISSION_EDITOR_KEYS.length - 1], 'apiKeys.create')
  })

  it('names permissions with one verb set, never "See" (WI-25, task-07)', () => {
    const rows = PERMISSION_EDITOR_GROUPS.flatMap((g) => g.rows)
    assert.ok(rows.every((r) => !r.label.startsWith('See')))
    const label = (key: string) => rows.find((r) => r.key === key)!.label
    assert.equal(label('projects.view'), 'View project')
    assert.equal(label('auditLog.view'), 'View Audit Trail')
    assert.equal(label('testRuns.create'), 'Create test runs')
    assert.equal(label('defects.create'), 'Create defects')
    assert.equal(label('myWork.viewOthers'), "View others' My Work")
  })

  it('has the five groups with 7, 14, 11, 5 and 11 rows', () => {
    assert.deepEqual(
      PERMISSION_EDITOR_GROUPS.map((g) => [g.title, g.rows.length]),
      [['Project', 7], ['Test design', 14], ['Execution', 11], ['Defects and reports', 5], ['Personal', 11]],
    )
  })

  it('shows Delete test runs in Execution, right after Edit test runs (BUG-240)', () => {
    const keys = PERMISSION_EDITOR_GROUPS.find((g) => g.id === 'execution')!.rows.map((r) => r.key)
    assert.equal(keys.indexOf('testRuns.delete'), keys.indexOf('testRuns.edit') + 1)
  })

  it('searches labels and descriptions, case-insensitively', () => {
    const rows = PERMISSION_EDITOR_GROUPS.flatMap((g) => g.rows)
    const hits = filterPermissionRows(rows, 'RECYCLE').map((r) => r.key)
    assert.ok(hits.includes('projects.view') && hits.includes('testCases.purge'))
    assert.ok(hits.every((k) => rows.find((r) => r.key === k)!.description.toLowerCase().includes('recycle')))
    assert.equal(filterPermissionRows(rows, 'zzz').length, 0)
    assert.equal(filterPermissionRows(rows, '  ').length, 48)
  })
})

describe('roleViewOnlyReason', () => {
  const editor = { level: BUILTIN_ROLE_LEVELS.Editor, permissions: BUILTIN_ROLE_PERMISSIONS.Editor }

  it('makes a stronger role view only', () => {
    assert.equal(roleViewOnlyReason(ADMIN, { level: 0, permissions: allPermissions() }), 'stronger')
  })

  it('makes a role holding an enforced key the actor lacks view only', () => {
    assert.equal(roleViewOnlyReason(TRIMMED_ADMIN, editor), 'holdsMore')
    assert.equal(roleViewOnlyReason(ADMIN, editor), null)
  })

  it('ignores hidden keys the actor lacks', () => {
    const actor = { ...ADMIN, permissions: without(allPermissions(), 'users.edit') }
    assert.equal(roleViewOnlyReason(actor, { level: 3, permissions: allPermissions() }), null)
  })

  it('never makes a role view only for a Super Admin, and never a new draft', () => {
    assert.equal(roleViewOnlyReason(SUPER_ADMIN, { level: 0, permissions: allPermissions() }), null)
    assert.equal(roleViewOnlyReason({ ...SUPER_ADMIN, permissions: emptyPermissions() }, editor), null)
    assert.equal(roleViewOnlyReason(TRIMMED_ADMIN, null), null)
  })

  it('is view only while the actor is unknown', () => {
    assert.equal(roleViewOnlyReason({ level: null, permissions: null }, editor), 'unknown')
  })
})

describe('switchLockReason', () => {
  it('locks every switch on a view-only role', () => {
    assert.equal(switchLockReason(ADMIN, 'stronger', 'testCases.view'), 'viewOnly')
    assert.equal(switchLockReason(ADMIN, 'holdsMore', 'testCases.view'), 'viewOnly')
  })

  it('locks purge switches for an Administrator, not for a Super Admin', () => {
    assert.equal(switchLockReason(ADMIN, null, 'testCases.purge'), 'purge')
    assert.equal(switchLockReason(SUPER_ADMIN, null, 'testCases.purge'), null)
  })

  it('locks the import switch on any role above Administrator, for a Super Admin too (WI-90)', () => {
    const custom = { level: 3 }
    assert.equal(switchLockReason(ADMIN, null, 'import.write', undefined, custom), 'importAdminOnly')
    assert.equal(switchLockReason(SUPER_ADMIN, null, 'import.write', undefined, custom), 'importAdminOnly')
    assert.equal(switchLockReason(SUPER_ADMIN, null, 'import.write', undefined, { level: BUILTIN_ROLE_LEVELS['Project Administrator'] }), 'importAdminOnly')
    assert.equal(switchLockReason(SUPER_ADMIN, null, 'import.write', undefined, { level: BUILTIN_ROLE_LEVELS.Administrator }), null)
    // A new draft (no role yet) is always a custom role.
    assert.equal(switchLockReason(SUPER_ADMIN, null, 'import.write'), 'importAdminOnly')
    assert.equal(switchLockReason(ADMIN, null, 'import.write'), 'importAdminOnly')
    // Only the import key: other switches on a custom role are as before.
    assert.equal(switchLockReason(ADMIN, null, 'testCases.view', undefined, custom), null)
    // An on switch on a role the actor holds stays `ownRole` (the Super Admin role, WI-88).
    const held = { ...SUPER_ADMIN, heldRoleIds: new Set(['role-super-admin']) }
    assert.equal(
      switchLockReason(held, null, 'import.write', { roleId: 'role-super-admin', on: true }, { level: BUILTIN_ROLE_LEVELS['Super Admin'] }),
      'ownRole',
    )
  })

  it('locks the Delete projects switch on any role above Administrator, for a Super Admin too (WI-140)', () => {
    const custom = { level: 3 }
    assert.equal(switchLockReason(ADMIN, null, 'projects.delete', undefined, custom), 'projectDeleteAdminOnly')
    assert.equal(switchLockReason(SUPER_ADMIN, null, 'projects.delete', undefined, custom), 'projectDeleteAdminOnly')
    assert.equal(
      switchLockReason(SUPER_ADMIN, null, 'projects.delete', undefined, { level: BUILTIN_ROLE_LEVELS['Project Administrator'] }),
      'projectDeleteAdminOnly',
    )
    assert.equal(switchLockReason(SUPER_ADMIN, null, 'projects.delete', undefined, { level: BUILTIN_ROLE_LEVELS.Administrator }), null)
    // A new draft (no role yet) is always a custom role.
    assert.equal(switchLockReason(SUPER_ADMIN, null, 'projects.delete'), 'projectDeleteAdminOnly')
  })

  it('locks the Manage custom fields for all projects switch on any role above Administrator, for a Super Admin too (WI-202)', () => {
    const custom = { level: 3 }
    assert.equal(switchLockReason(ADMIN, null, 'customFields.orgWide', undefined, custom), 'orgWideFieldsAdminOnly')
    assert.equal(switchLockReason(SUPER_ADMIN, null, 'customFields.orgWide', undefined, custom), 'orgWideFieldsAdminOnly')
    assert.equal(
      switchLockReason(SUPER_ADMIN, null, 'customFields.orgWide', undefined, { level: BUILTIN_ROLE_LEVELS['Project Administrator'] }),
      'orgWideFieldsAdminOnly',
    )
    // The Administrator role: a Super Admin may switch it on; the Super Admin role too.
    assert.equal(switchLockReason(SUPER_ADMIN, null, 'customFields.orgWide', undefined, { level: BUILTIN_ROLE_LEVELS.Administrator }), null)
    assert.equal(switchLockReason(SUPER_ADMIN, null, 'customFields.orgWide', undefined, { level: BUILTIN_ROLE_LEVELS['Super Admin'] }), null)
    // A new draft (no role yet) is always a custom role.
    assert.equal(switchLockReason(SUPER_ADMIN, null, 'customFields.orgWide'), 'orgWideFieldsAdminOnly')
    assert.equal(switchLockReason(ADMIN, null, 'customFields.orgWide'), 'orgWideFieldsAdminOnly')
  })

  it('locks a key the actor lacks, never for a Super Admin', () => {
    assert.equal(switchLockReason(TRIMMED_ADMIN, null, 'requirements.create'), 'actorLacks')
    assert.equal(switchLockReason(TRIMMED_ADMIN, null, 'requirements.view'), null)
    assert.equal(switchLockReason({ ...SUPER_ADMIN, permissions: emptyPermissions() }, null, 'requirements.create'), null)
  })
})

describe('countRoleChanges', () => {
  const saved = { name: 'QA Lead', description: '', isProjectLevel: true, permissions: emptyPermissions() }

  it('counts changed switches and fields', () => {
    assert.equal(countRoleChanges(saved, saved), 0)
    const draft = {
      ...saved,
      name: 'QA Leads',
      isProjectLevel: false,
      permissions: { ...saved.permissions, 'testCases.view': true, 'testRuns.view': true },
    }
    assert.equal(countRoleChanges(saved, draft), 4)
  })

  it('does not count hidden keys', () => {
    assert.equal(countRoleChanges(saved, { ...saved, permissions: { ...saved.permissions, 'users.edit': true } }), 0)
  })
})

describe('roleDescriptionForDisplay', () => {
  it('drops the "Built-in" prefix with an em dash, en dash or hyphen, any case', () => {
    assert.equal(roleDescriptionForDisplay('Built-in — Can view project data.', true), 'Can view project data.')
    assert.equal(roleDescriptionForDisplay('Built-in – Can execute test runs.', true), 'Can execute test runs.')
    assert.equal(roleDescriptionForDisplay('built-in-Full organisation control.', true), 'Full organisation control.')
    assert.equal(roleDescriptionForDisplay('BUILT-IN  -  Can manage test runs.', true), 'Can manage test runs.')
  })

  it('leaves a description with no prefix, and any custom role, unchanged', () => {
    assert.equal(roleDescriptionForDisplay('Can view project data.', true), 'Can view project data.')
    assert.equal(roleDescriptionForDisplay('Built-in roles are fixed', true), 'Built-in roles are fixed')
    assert.equal(roleDescriptionForDisplay('Built-in — copied from Viewer', false), 'Built-in — copied from Viewer')
  })
})

describe('role edit rules, client mirror (WI-88)', () => {
  const editorBuiltIn = { level: BUILTIN_ROLE_LEVELS.Editor, permissions: BUILTIN_ROLE_PERMISSIONS.Editor, isBuiltIn: true }

  it('makes a built-in role view only for an Administrator, not for a Super Admin', () => {
    assert.equal(roleViewOnlyReason(ADMIN, editorBuiltIn), 'builtIn')
    assert.equal(roleViewOnlyReason(SUPER_ADMIN, editorBuiltIn), null)
    assert.equal(roleViewOnlyReason(ADMIN, { ...editorBuiltIn, isBuiltIn: false }), null)
  })

  it('lets the stronger reasons win over builtIn', () => {
    assert.equal(roleViewOnlyReason(ADMIN, { level: 0, permissions: allPermissions(), isBuiltIn: true }), 'stronger')
    assert.equal(roleViewOnlyReason(TRIMMED_ADMIN, editorBuiltIn), 'holdsMore')
  })

  it('locks an on switch on a role the actor holds, Super Admins included', () => {
    const held = new Set(['role-qa-lead'])
    for (const actor of [{ ...ADMIN, heldRoleIds: held }, { ...SUPER_ADMIN, heldRoleIds: held }]) {
      assert.equal(switchLockReason(actor, null, 'testCases.view', { roleId: 'role-qa-lead', on: true }), 'ownRole')
      assert.equal(switchLockReason(actor, null, 'testCases.view', { roleId: 'role-qa-lead', on: false }), null)
      assert.equal(switchLockReason(actor, null, 'testCases.view', { roleId: 'role-other', on: true }), null)
    }
  })

  it('counts the organisation role and project roles at or above it, by level only (amended at the task-06 review)', () => {
    const superAdmin = { id: 'role-super-admin', level: BUILTIN_ROLE_LEVELS['Super Admin'] }
    const administrator = { id: 'role-administrator', level: BUILTIN_ROLE_LEVELS.Administrator }
    const qaLead = { id: 'role-qa-lead', level: BUILTIN_ROLE_LEVELS.Editor }
    assert.deepEqual([...rolesDecidingAccess(superAdmin, [administrator, qaLead])], ['role-super-admin'])
    assert.deepEqual([...rolesDecidingAccess(administrator, [administrator, { ...qaLead, level: 1 }])].sort(), ['role-administrator', 'role-qa-lead'])
    assert.deepEqual([...rolesDecidingAccess(administrator)], ['role-administrator'])
    const actor = { ...SUPER_ADMIN, heldRoleIds: rolesDecidingAccess(superAdmin, [administrator]) }
    assert.equal(switchLockReason(actor, null, 'testCases.view', { roleId: 'role-administrator', on: true }), null)
    assert.equal(switchLockReason(actor, null, 'testCases.view', { roleId: 'role-super-admin', on: true }), 'ownRole')
  })

  it('needs the held roles: no ownRole without them, and the view-only reason comes first', () => {
    assert.equal(switchLockReason(ADMIN, null, 'testCases.view', { roleId: 'role-qa-lead', on: true }), null)
    const actor = { ...ADMIN, heldRoleIds: new Set(['role-qa-lead']) }
    assert.equal(switchLockReason(actor, 'builtIn', 'testCases.view', { roleId: 'role-qa-lead', on: true }), 'viewOnly')
  })
})

describe('padlock tooltips (task-07)', () => {
  it('reads "Cannot Edit: <reason>" for a locked role, nothing otherwise', () => {
    assert.equal(roleLockMessage('stronger'), 'Cannot Edit: this role is above yours.')
    assert.equal(roleLockMessage('holdsMore'), "Cannot Edit: it has permissions your role doesn't.")
    assert.equal(
      roleLockMessage('builtIn'),
      'Cannot Edit: built-in roles can only be changed by a Super Admin. Duplicate it to make your own.',
    )
    assert.equal(roleLockMessage('unknown'), null)
    assert.equal(roleLockMessage(null), null)
  })
})

describe('nextCopyName (task-07 Duplicate)', () => {
  it('adds "(copy)", then counts up past taken names, ignoring case', () => {
    assert.equal(nextCopyName('Editor', ['Editor', 'Viewer']), 'Editor (copy)')
    assert.equal(nextCopyName('Editor', ['Editor', 'Editor (copy)']), 'Editor (copy 2)')
    assert.equal(nextCopyName('Editor', ['Editor', 'editor (COPY)', 'Editor (copy 2)']), 'Editor (copy 3)')
  })
})

describe('role members (WI-86)', () => {
  const member = (id: string, firstName: string, email: string, role: string, status: AdminUser['status']): AdminUser => ({
    id, firstName, lastName: 'Tester', name: `${firstName} Tester`, email, role, status, lastLoginAt: 0, projectAccess: [],
  })
  const users = [
    member('1', 'Elena', 'elena.voss@example.test', 'Editor', 'Active'),
    member('2', 'Sam', 'sam.okafor@example.test', 'Editor', 'Pending invite'),
    member('3', 'Dana', 'dana@example.test', 'Editor', 'Disabled'),
    member('4', 'Hana', 'hana.lindqvist@example.test', 'Viewer', 'Active'),
  ]
  const editor = { id: 'r-editor', name: 'Editor', userCount: 0 } as AdminRole

  it('lists every user with the role, Disabled included, and counts all but Disabled', () => {
    assert.deepEqual(roleMembers(users, 'Editor').map((u) => u.id), ['1', '2', '3'])
    assert.equal(syncRoleUserCounts(users, [editor])[0].userCount, 2)
    assert.equal(roleMembers(users, 'Run Manager').length, 0)
  })

  it('searches names and emails, case-insensitively', () => {
    const editors = roleMembers(users, 'Editor')
    assert.deepEqual(filterRoleMembers(editors, 'ELE').map((u) => u.id), ['1'])
    assert.deepEqual(filterRoleMembers(editors, 'sam.okafor@').map((u) => u.id), ['2'])
    assert.equal(filterRoleMembers(editors, 'zzzz').length, 0)
    assert.equal(filterRoleMembers(editors, '  ').length, 3)
  })
})
