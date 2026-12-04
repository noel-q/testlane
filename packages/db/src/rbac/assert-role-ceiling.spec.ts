/**
 * Unit tests for the role ceiling's role-edit and permission rules (WI-43, BUG-161/FU-2) and the
 * administrator-target rank rule (BUG-270).
 * Run: node --import tsx --test src/rbac/assert-role-ceiling.spec.ts (from packages/db)
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  assertCanEditBuiltInRole,
  assertCanEditRole,
  assertCanGrantPermissions,
  assertNoOwnPermissionRemoval,
  assertOutranksAdminTarget,
  RoleAboveActorError,
  RoleEditRefusedError,
  rolesDecidingAccess,
} from './assert-role-ceiling'
import {
  BUILTIN_ROLE_LEVELS,
  BUILTIN_ROLE_PERMISSIONS,
  ENFORCED_PERMISSION_KEYS,
  normalizeRolePermissions,
  PERMISSION_KEYS,
  UNENFORCED_PERMISSION_KEYS,
} from './permissions'

const SUPER_ADMIN = BUILTIN_ROLE_LEVELS['Super Admin']
const ADMINISTRATOR = BUILTIN_ROLE_LEVELS.Administrator
const PROJECT_ADMIN = BUILTIN_ROLE_LEVELS['Project Administrator']
const EDITOR = BUILTIN_ROLE_LEVELS.Editor

const perms = (keys: string[]) => normalizeRolePermissions(Object.fromEntries(keys.map((k) => [k, true])))
const isRoleAboveActor = (message: string) => (err: unknown) =>
  err instanceof RoleAboveActorError && err.code === 'ROLE_ABOVE_ACTOR' && err.message === message

describe('assertCanEditRole', () => {
  it('allows equal power', () => {
    assert.doesNotThrow(() => assertCanEditRole(ADMINISTRATOR, ADMINISTRATOR))
  })

  it('allows lower power (a higher level number)', () => {
    assert.doesNotThrow(() => assertCanEditRole(ADMINISTRATOR, EDITOR))
    assert.doesNotThrow(() => assertCanEditRole(SUPER_ADMIN, SUPER_ADMIN))
  })

  it('refuses a more powerful role', () => {
    assert.throws(
      () => assertCanEditRole(ADMINISTRATOR, SUPER_ADMIN),
      isRoleAboveActor('Cannot edit a role more powerful than your own.'),
    )
  })
})

describe('assertCanGrantPermissions', () => {
  const actor = perms(['testCases.view', 'testCases.edit', 'testRuns.execute'])

  it('allows a subset', () => {
    assert.doesNotThrow(() => assertCanGrantPermissions(PROJECT_ADMIN, actor, perms(['testCases.view'])))
  })

  it('allows an equal set', () => {
    assert.doesNotThrow(() => assertCanGrantPermissions(PROJECT_ADMIN, actor, actor))
  })

  it('refuses one extra key', () => {
    assert.throws(
      () => assertCanGrantPermissions(PROJECT_ADMIN, actor, perms(['testCases.view', 'requirements.create'])),
      isRoleAboveActor("Cannot grant permissions you don't hold."),
    )
  })

  it('ignores keys the role leaves false', () => {
    const role = normalizeRolePermissions({ 'testCases.view': true, 'users.edit': false })
    assert.doesNotThrow(() => assertCanGrantPermissions(PROJECT_ADMIN, actor, role))
  })

  it('lets a Super Admin (level 0) through with empty permissions', () => {
    assert.doesNotThrow(() => assertCanGrantPermissions(SUPER_ADMIN, perms([]), perms(['users.edit', 'testRuns.purge'])))
  })

  it('compares normalised maps, so a legacy blob is not refused for keys it does not set', () => {
    const legacy = normalizeRolePermissions({ 'testCases.view': true } as Record<string, boolean>)
    assert.doesNotThrow(() => assertCanGrantPermissions(EDITOR, actor, legacy))
  })

  // WI-25, WI-38: only enforced keys are compared.
  const allBut = (key: string) => normalizeRolePermissions(Object.fromEntries(PERMISSION_KEYS.map((k) => [k, k !== key])))

  it('lets an actor lacking only an unenforced key save a role that carries it', () => {
    assert.doesNotThrow(() => assertCanGrantPermissions(ADMINISTRATOR, allBut('projects.create'), perms(['projects.create', 'testCases.view'])))
  })

  it('still refuses an actor lacking an enforced key for a role that carries it', () => {
    assert.throws(
      () => assertCanGrantPermissions(ADMINISTRATOR, allBut('requirements.create'), perms(['requirements.create'])),
      isRoleAboveActor("Cannot grant permissions you don't hold."),
    )
  })

  it('compares Delete projects now it is enforced: an Administrator whose role has it off cannot give it (WI-140)', () => {
    assert.throws(
      () => assertCanGrantPermissions(ADMINISTRATOR, allBut('projects.delete'), perms(['projects.delete'])),
      isRoleAboveActor("Cannot grant permissions you don't hold."),
    )
  })

  it("an Administrator can't grant Manage custom fields for all projects: the built-in Administrator role has it off (WI-202)", () => {
    assert.throws(
      () => assertCanGrantPermissions(ADMINISTRATOR, BUILTIN_ROLE_PERMISSIONS.Administrator, perms(['customFields.orgWide'])),
      isRoleAboveActor("Cannot grant permissions you don't hold."),
    )
    assert.doesNotThrow(() => assertCanGrantPermissions(SUPER_ADMIN, BUILTIN_ROLE_PERMISSIONS['Super Admin'], perms(['customFields.orgWide'])))
  })
})

describe('enforced and unenforced permission keys', () => {
  it('has 48 enforced and 20 unenforced keys', () => {
    assert.equal(ENFORCED_PERMISSION_KEYS.length, 48)
    assert.equal(UNENFORCED_PERMISSION_KEYS.length, 20)
  })

  it('gives Manage custom fields for all projects to Super Admin only by default (WI-202, D3)', () => {
    assert.equal(BUILTIN_ROLE_PERMISSIONS['Super Admin']['customFields.orgWide'], true)
    for (const role of ['Administrator', 'Project Administrator', 'Editor', 'Run Manager', 'Run Executor', 'Viewer'] as const) {
      assert.equal(BUILTIN_ROLE_PERMISSIONS[role]['customFields.orgWide'], false, role)
    }
  })

  it('gives Delete projects to Super Admin and Administrator only (WI-140)', () => {
    for (const role of ['Super Admin', 'Administrator'] as const) {
      assert.equal(BUILTIN_ROLE_PERMISSIONS[role]['projects.delete'], true, role)
    }
    for (const role of ['Project Administrator', 'Editor', 'Run Manager', 'Run Executor', 'Viewer'] as const) {
      assert.equal(BUILTIN_ROLE_PERMISSIONS[role]['projects.delete'], false, role)
    }
  })

  it('gives Create own API keys to Project Administrator and above only (WI-110)', () => {
    for (const role of ['Super Admin', 'Administrator', 'Project Administrator'] as const) {
      assert.equal(BUILTIN_ROLE_PERMISSIONS[role]['apiKeys.create'], true, role)
    }
    for (const role of ['Editor', 'Run Manager', 'Run Executor', 'Viewer'] as const) {
      assert.equal(BUILTIN_ROLE_PERMISSIONS[role]['apiKeys.create'], false, role)
    }
  })

  it('keeps the two lists disjoint', () => {
    assert.deepEqual(ENFORCED_PERMISSION_KEYS.filter((k) => UNENFORCED_PERMISSION_KEYS.includes(k)), [])
  })

  it('covers every permission key between them, with no unknown keys', () => {
    assert.deepEqual([...ENFORCED_PERMISSION_KEYS, ...UNENFORCED_PERMISSION_KEYS].sort(), [...PERMISSION_KEYS].sort())
  })
})

const isRefused = (code: string, message: string) => (err: unknown) =>
  err instanceof RoleEditRefusedError && err.code === code && err.message === message

describe('assertCanEditBuiltInRole (WI-88)', () => {
  it('lets a Super Admin change a built-in role', () => {
    assert.doesNotThrow(() => assertCanEditBuiltInRole(SUPER_ADMIN, true))
  })

  it('refuses anyone else on a built-in role', () => {
    for (const level of [ADMINISTRATOR, PROJECT_ADMIN, EDITOR]) {
      assert.throws(
        () => assertCanEditBuiltInRole(level, true),
        isRefused('BUILT_IN_ROLE_LOCKED', 'Built-in roles can only be changed by a Super Admin.'),
      )
    }
  })

  it('leaves custom roles to the other rules', () => {
    assert.doesNotThrow(() => assertCanEditBuiltInRole(ADMINISTRATOR, false))
  })
})

describe('assertNoOwnPermissionRemoval (WI-88)', () => {
  const held = new Set(['role-org', 'role-qa-lead'])
  const before = perms(['testCases.view', 'testCases.edit', 'users.edit'])
  const ownRemoval = isRefused('OWN_ROLE_PERMISSION_REMOVAL', "You can't remove a permission from a role you hold.")

  it('refuses turning off an enforced key on a role the actor holds (organisation or project)', () => {
    const after = perms(['testCases.view', 'users.edit'])
    assert.throws(() => assertNoOwnPermissionRemoval(held, 'role-org', before, after), ownRemoval)
    assert.throws(() => assertNoOwnPermissionRemoval(held, 'role-qa-lead', before, after), ownRemoval)
  })

  it('allows turning keys on and leaving them as they are', () => {
    const after = perms(['testCases.view', 'testCases.edit', 'users.edit', 'defects.view'])
    assert.doesNotThrow(() => assertNoOwnPermissionRemoval(held, 'role-org', before, after))
    assert.doesNotThrow(() => assertNoOwnPermissionRemoval(held, 'role-org', before, before))
  })

  it('ignores unenforced keys', () => {
    const after = perms(['testCases.view', 'testCases.edit'])
    assert.doesNotThrow(() => assertNoOwnPermissionRemoval(held, 'role-org', before, after))
  })

  it('allows removing permissions from a role the actor does not hold', () => {
    assert.doesNotThrow(() => assertNoOwnPermissionRemoval(held, 'role-other', before, perms([])))
  })
})

describe('rolesDecidingAccess (WI-88, amended at the task-06 review)', () => {
  const superAdminRole = { id: 'role-super-admin', level: SUPER_ADMIN }
  const administratorRole = { id: 'role-administrator', level: ADMINISTRATOR }
  const all = perms([...ENFORCED_PERMISSION_KEYS])
  const minusOne = perms(ENFORCED_PERMISSION_KEYS.filter((k) => k !== 'requirements.create'))
  const ownRemoval = (err: unknown) => err instanceof RoleEditRefusedError && err.code === 'OWN_ROLE_PERMISSION_REMOVAL'

  it('counts the organisation role and project roles at or above it, by level only', () => {
    const qaLeadLevel1 = { id: 'role-qa-lead', level: ADMINISTRATOR }
    const qaLeadLevel3 = { id: 'role-qa-lead', level: EDITOR }
    assert.deepEqual([...rolesDecidingAccess(administratorRole, [administratorRole, qaLeadLevel1])].sort(), ['role-administrator', 'role-qa-lead'])
    assert.deepEqual([...rolesDecidingAccess(administratorRole, [qaLeadLevel3])], ['role-administrator'])
    assert.deepEqual([...rolesDecidingAccess(administratorRole, [superAdminRole])].sort(), ['role-administrator', 'role-super-admin'])
  })

  it('lets a Super Admin who holds Administrator in a project turn off an Administrator permission', () => {
    const held = rolesDecidingAccess(superAdminRole, [administratorRole, administratorRole])
    assert.doesNotThrow(() => assertNoOwnPermissionRemoval(held, administratorRole.id, all, minusOne))
  })

  it('refuses a Super Admin turning off a permission on the Super Admin role', () => {
    const held = rolesDecidingAccess(superAdminRole, [administratorRole])
    assert.throws(() => assertNoOwnPermissionRemoval(held, superAdminRole.id, all, minusOne), ownRemoval)
  })
})

describe('assertOutranksAdminTarget (BUG-270)', () => {
  const messages = {
    admin: "Only a Super Admin can change an administrator's email.",
    superAdmin: "A Super Admin's email can't be changed here.",
  }

  it('refuses an Administrator acting on a peer Administrator', () => {
    assert.throws(() => assertOutranksAdminTarget(ADMINISTRATOR, ADMINISTRATOR, messages), isRoleAboveActor(messages.admin))
  })

  it('allows a Super Admin acting on an Administrator', () => {
    assert.doesNotThrow(() => assertOutranksAdminTarget(SUPER_ADMIN, ADMINISTRATOR, messages))
  })

  it('refuses a Super Admin acting on another Super Admin, with the Super Admin message', () => {
    assert.throws(() => assertOutranksAdminTarget(SUPER_ADMIN, SUPER_ADMIN, messages), isRoleAboveActor(messages.superAdmin))
  })

  it('allows an Administrator acting on a Project Administrator or an Editor', () => {
    assert.doesNotThrow(() => assertOutranksAdminTarget(ADMINISTRATOR, PROJECT_ADMIN, messages))
    assert.doesNotThrow(() => assertOutranksAdminTarget(ADMINISTRATOR, EDITOR, messages))
  })
})
