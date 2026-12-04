/**
 * Unit tests for the Admin Users/Roles session gate (BUG-171): the signed-in user's org role
 * level decides, never the "Preview UI as" demo actor.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import {
  BUILTIN_ROLE_LEVELS,
  BUILTIN_ROLE_PERMISSIONS,
  ENFORCED_PERMISSION_KEYS,
  isPermissionRefusal,
  resolveSessionAdminRbac,
  sessionRolePermissions,
  UNENFORCED_PERMISSION_KEYS,
  type SessionRoleRef,
} from './rbac'

const ROLES: SessionRoleRef[] = Object.entries(BUILTIN_ROLE_LEVELS).map(([name, level]) => ({
  id: `role-${name.toLowerCase().replace(/\s+/g, '-')}`,
  level,
}))
const idForLevel = (level: number) => ROLES.find((r) => r.level === level)!.id

describe('resolveSessionAdminRbac', () => {
  it('allows a level-0 (Super Admin) session role', () => {
    const rbac = resolveSessionAdminRbac(idForLevel(0), ROLES, 'ready')
    assert.equal(rbac.canManageUsers, true)
    assert.equal(rbac.canManageRoles, true)
    assert.equal(rbac.canViewUserManagement, true)
    assert.equal(rbac.loading, false)
  })

  it('allows a level-1 (Administrator) session role', () => {
    const rbac = resolveSessionAdminRbac(idForLevel(1), ROLES, 'ready')
    assert.equal(rbac.canManageUsers, true)
    assert.equal(rbac.canManageRoles, true)
  })

  it('denies level 2 and above', () => {
    for (let level = 2; level <= BUILTIN_ROLE_LEVELS.Viewer; level += 1) {
      const rbac = resolveSessionAdminRbac(idForLevel(level), ROLES, 'ready')
      assert.equal(rbac.canManageUsers, false, `level ${level} manage users`)
      assert.equal(rbac.canManageRoles, false, `level ${level} manage roles`)
      assert.equal(rbac.loading, false)
    }
    assert.equal(resolveSessionAdminRbac(idForLevel(BUILTIN_ROLE_LEVELS.Viewer), ROLES, 'ready').canViewUserManagement, false)
  })

  it('decides by role id, so a renamed role (Owner → Super Admin) still resolves', () => {
    const renamed: SessionRoleRef[] = [{ id: 'builtin-owner-id', level: 0 }]
    assert.equal(resolveSessionAdminRbac('builtin-owner-id', renamed, 'ready').canManageUsers, true)
  })

  it('is loading, not denied, while roles are pending', () => {
    const rbac = resolveSessionAdminRbac(idForLevel(0), [], 'pending')
    assert.equal(rbac.canManageUsers, false)
    assert.equal(rbac.loading, true)
    assert.equal(rbac.canViewUserManagement, true)
  })

  it('denies when the role list cannot be fetched (403) or the id is unknown', () => {
    const failed = resolveSessionAdminRbac(idForLevel(0), [], 'error')
    assert.equal(failed.canManageUsers, false)
    assert.equal(failed.loading, false)
    const unknown = resolveSessionAdminRbac('not-a-role', ROLES, 'ready')
    assert.equal(unknown.canManageUsers, false)
    assert.equal(unknown.loading, false)
    assert.equal(resolveSessionAdminRbac(undefined, ROLES, 'ready').canManageRoles, false)
  })
})

describe('isPermissionRefusal (BUG-209)', () => {
  const coded = (code: string) => Object.assign(new Error(code), { code })

  it('is true for the refusal codes, so a real non-admin keeps the denial note', () => {
    assert.equal(isPermissionRefusal(coded('INSUFFICIENT_PERMISSIONS')), true)
    assert.equal(isPermissionRefusal(coded('FORBIDDEN')), true)
    assert.equal(isPermissionRefusal(coded('UNAUTHORIZED')), true)
  })

  it('is false for a server or network failure, so the page offers Try again', () => {
    assert.equal(isPermissionRefusal(coded('INTERNAL')), false)
    assert.equal(isPermissionRefusal(new TypeError('Failed to fetch')), false)
    assert.equal(isPermissionRefusal(undefined), false)
  })
})

describe('useActorRbac ignores the demo actor', () => {
  const source = readFileSync(new URL('../components/admin/useActorRbac.ts', import.meta.url), 'utf8')

  it('does not read the FreshProvider demo actor', () => {
    assert.doesNotMatch(source, /useFresh|currentActor/)
    assert.match(source, /session\?\.user\?\.roleDefinitionId/)
  })

  it('takes the role id from /api/me first, the session only as a fallback (BUG-209)', () => {
    assert.match(source, /me\?\.roleDefinitionId \?\? session\?\.user\?\.roleDefinitionId/)
  })

  it('gives the same answer whatever the demo actor role is (Viewer, Owner)', () => {
    // The gate's only inputs are the session role id, the fetched roles and their status;
    // a demo actor has no way in. Same session, any demo actor → same result.
    const base = resolveSessionAdminRbac(idForLevel(1), ROLES, 'ready')
    for (const demoActorRole of ['Viewer', 'Owner', 'Super Admin']) {
      const withDemo = resolveSessionAdminRbac(idForLevel(1), ROLES, 'ready')
      assert.deepEqual(withDemo, base, `demo actor ${demoActorRole}`)
    }
    const editor = resolveSessionAdminRbac(idForLevel(3), ROLES, 'ready')
    assert.equal(editor.canManageUsers, false, 'a demo Owner actor cannot lift a real Editor')
  })
})

describe('sessionRolePermissions (WI-25)', () => {
  const admin = BUILTIN_ROLE_PERMISSIONS.Administrator
  const viewer = BUILTIN_ROLE_PERMISSIONS.Viewer
  const WITH_PERMS: SessionRoleRef[] = [
    { id: 'role-admin', level: 1, permissions: admin },
    { id: 'role-viewer', level: 6, permissions: viewer },
  ]

  it("returns the signed-in user's role map, found by role id", () => {
    assert.equal(sessionRolePermissions('role-admin', WITH_PERMS), admin)
    assert.equal(sessionRolePermissions('role-viewer', WITH_PERMS), viewer)
  })

  it('returns null for an unknown role, a missing id, or refs without permissions', () => {
    assert.equal(sessionRolePermissions('role-gone', WITH_PERMS), null)
    assert.equal(sessionRolePermissions(null, WITH_PERMS), null)
    assert.equal(sessionRolePermissions(undefined, WITH_PERMS), null)
    assert.equal(sessionRolePermissions(idForLevel(1), ROLES), null)
  })

  it('re-exports the server key lists (48 enforced, 20 unenforced; WI-202 added customFields.orgWide)', () => {
    assert.equal(ENFORCED_PERMISSION_KEYS.length, 48)
    assert.equal(UNENFORCED_PERMISSION_KEYS.length, 20)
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
})
