/**
 * The effective org (WI-109): a Super Admin works in the org they picked; everyone else in their own.
 * Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts).
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/organisation-effective-org.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createId } from '../src/utils/id'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

// Seed users: SEED_ADMIN_ID is a Super Admin (level 0); these two are an Administrator and an Editor.
const SEED_ADMINISTRATOR_ID = '01SEED00000000000000000003'
const SEED_EDITOR_ID = '01SEED00000000000000000006'
const SEED_DEMO_PROJECT_ID = '01SEED00000000000000000016'

describe('effective org', { skip }, () => {
  let rbac: typeof import('../src/rbac/assert-min-role')
  let orgs: typeof import('./OrganisationService')
  const stamp = Date.now().toString(36)
  const otherOrgId = createId()
  const goneOrgId = createId()
  const otherRoleId = createId()
  const otherAdminId = createId()
  const otherProjectId = createId()

  const activeOrgOf = async (userId: string) => {
    const [rows] = await pool!.query('SELECT active_org_id FROM users WHERE id = ?', [userId])
    return (rows as Array<{ active_org_id: string | null }>)[0].active_org_id
  }
  async function rejects(fn: () => Promise<unknown>, code: string) {
    await assert.rejects(fn, (err: unknown) => (err as { code?: string }).code === code)
  }

  before(async () => {
    rbac = await import('../src/rbac/assert-min-role')
    orgs = await import('./OrganisationService')
    for (const [id, slug] of [[otherOrgId, `spec-org-${stamp}`], [goneOrgId, `spec-gone-${stamp}`]]) {
      await pool!.query('INSERT INTO organisations (id, slug, name) VALUES (?, ?, ?)', [id, slug, `Spec ${slug}`])
    }
    await pool!.query(
      "INSERT INTO role_definitions (id, org_id, name, is_project_level, is_built_in, permissions, level) VALUES (?, ?, 'Administrator', 0, 1, '{}', 1)",
      [otherRoleId, otherOrgId],
    )
    await pool!.query(
      "INSERT INTO users (id, org_id, email, name, role_definition_id, is_active) VALUES (?, ?, ?, 'Spec other-org admin', ?, 1)",
      [otherAdminId, otherOrgId, `spec-org-admin-${stamp}@example.test`, otherRoleId],
    )
    await pool!.query(
      "INSERT INTO projects (id, org_id, slug, name, status, created_by) VALUES (?, ?, ?, 'Spec other-org project', 'active', ?)",
      [otherProjectId, otherOrgId, `spec-${stamp}`, otherAdminId],
    )
  })

  after(async () => {
    await pool!.query('UPDATE users SET active_org_id = NULL WHERE id IN (?)', [[SEED_ADMIN_ID, SEED_ADMINISTRATOR_ID]])
    await pool!.query('DELETE FROM projects WHERE id = ?', [otherProjectId])
    await pool!.query('DELETE FROM users WHERE id = ?', [otherAdminId])
    await pool!.query('DELETE FROM role_definitions WHERE id = ?', [otherRoleId])
    await pool!.query('DELETE FROM organisations WHERE id IN (?)', [[otherOrgId, goneOrgId]])
    await pool?.end()
  })

  it('a Super Admin who has not switched works in their home org', async () => {
    const access = await rbac.getActorOrgAccess(SEED_ADMIN_ID)
    assert.equal(access?.orgId, SEED_ORG_ID)
    assert.equal(access?.homeOrgId, SEED_ORG_ID)
    assert.equal(access?.isSuperAdmin, true)
    assert.notEqual(await rbac.getEffectivePermissions(SEED_ADMIN_ID, SEED_DEMO_PROJECT_ID), null)
    assert.equal(await rbac.getEffectivePermissions(SEED_ADMIN_ID, otherProjectId), null)
  })

  it('a switched Super Admin works in the other org only, and switching home stores null', async () => {
    await orgs.setActiveOrg({ actorId: SEED_ADMIN_ID, orgId: otherOrgId })
    assert.equal(await activeOrgOf(SEED_ADMIN_ID), otherOrgId)
    const access = await rbac.getActorOrgAccess(SEED_ADMIN_ID)
    assert.equal(access?.orgId, otherOrgId)
    assert.equal(access?.homeOrgId, SEED_ORG_ID)
    assert.notEqual(await rbac.getEffectivePermissions(SEED_ADMIN_ID, otherProjectId), null)
    assert.equal(await rbac.getEffectivePermissions(SEED_ADMIN_ID, SEED_DEMO_PROJECT_ID), null)

    await orgs.setActiveOrg({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID })
    assert.equal(await activeOrgOf(SEED_ADMIN_ID), null)
    assert.equal((await rbac.getActorOrgAccess(SEED_ADMIN_ID))?.orgId, SEED_ORG_ID)
  })

  it('a Super Admin switched to an org that is then deleted falls back to their home org', async () => {
    await orgs.setActiveOrg({ actorId: SEED_ADMIN_ID, orgId: goneOrgId })
    assert.equal((await rbac.getActorOrgAccess(SEED_ADMIN_ID))?.orgId, goneOrgId)
    await pool!.query('DELETE FROM organisations WHERE id = ?', [goneOrgId])
    assert.equal(await activeOrgOf(SEED_ADMIN_ID), null)
    assert.equal((await rbac.getActorOrgAccess(SEED_ADMIN_ID))?.orgId, SEED_ORG_ID)
  })

  it('setActiveOrg refuses an unknown org', async () => {
    await rejects(() => orgs.setActiveOrg({ actorId: SEED_ADMIN_ID, orgId: createId() }), 'ORG_NOT_FOUND')
    assert.equal(await activeOrgOf(SEED_ADMIN_ID), null)
  })

  it('an Administrator with active_org_id set by SQL is ignored, and cannot switch', async () => {
    await pool!.query('UPDATE users SET active_org_id = ? WHERE id = ?', [otherOrgId, SEED_ADMINISTRATOR_ID])
    const access = await rbac.getActorOrgAccess(SEED_ADMINISTRATOR_ID)
    assert.equal(access?.orgId, SEED_ORG_ID)
    assert.equal(access?.isSuperAdmin, false)
    assert.equal(await rbac.getEffectivePermissions(SEED_ADMINISTRATOR_ID, otherProjectId), null)
    await rejects(() => orgs.setActiveOrg({ actorId: SEED_ADMINISTRATOR_ID, orgId: SEED_ORG_ID }), 'INSUFFICIENT_PERMISSIONS')
    assert.equal(await activeOrgOf(SEED_ADMINISTRATOR_ID), otherOrgId)
    await pool!.query('UPDATE users SET active_org_id = NULL WHERE id = ?', [SEED_ADMINISTRATOR_ID])
  })

  it('an Editor works in their own org and cannot switch', async () => {
    const access = await rbac.getActorOrgAccess(SEED_EDITOR_ID)
    assert.equal(access?.orgId, SEED_ORG_ID)
    assert.equal(access?.isSuperAdmin, false)
    await rejects(() => orgs.setActiveOrg({ actorId: SEED_EDITOR_ID, orgId: otherOrgId }), 'INSUFFICIENT_PERMISSIONS')
    assert.equal(await activeOrgOf(SEED_EDITOR_ID), null)
  })
})
