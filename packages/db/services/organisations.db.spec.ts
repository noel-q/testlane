/**
 * Organisations (WI-109 task-02): create with the built-in roles, rename, deactivate and reactivate.
 * Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts).
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/organisations.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { normalizeRolePermissions } from '../src/rbac/permissions'
import { createId } from '../src/utils/id'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

// Seed users: SEED_ADMIN_ID is a Super Admin (level 0); this one is an Administrator.
const SEED_ADMINISTRATOR_ID = '01SEED00000000000000000003'

describe('organisations', { skip }, () => {
  let orgs: typeof import('./OrganisationService')
  let rbac: typeof import('../src/rbac/assert-min-role')
  const stamp = Date.now().toString(36)
  const slug = `spec-org-${stamp}`
  let orgId = ''
  const memberId = createId()

  async function rows<T>(query: string, params: unknown[]): Promise<T[]> {
    const [result] = await pool!.query(query, params)
    return result as T[]
  }
  async function rejects(fn: () => Promise<unknown>, code: string) {
    await assert.rejects(fn, (err: unknown) => (err as { code?: string }).code === code)
  }

  before(async () => {
    orgs = await import('./OrganisationService')
    rbac = await import('../src/rbac/assert-min-role')
  })

  after(async () => {
    if (orgId) {
      await pool!.query('UPDATE users SET active_org_id = NULL WHERE active_org_id = ?', [orgId])
      await pool!.query('DELETE FROM audit_log WHERE org_id = ?', [orgId])
      await pool!.query('DELETE FROM users WHERE id = ?', [memberId])
      await pool!.query('DELETE FROM role_definitions WHERE org_id = ?', [orgId])
      await pool!.query('DELETE FROM organisations WHERE id = ?', [orgId])
    }
    await pool?.end()
  })

  it('a Super Admin creates an org with the seven built-in roles, matching the seed org', async () => {
    const created = await orgs.createOrganisation({ actorId: SEED_ADMIN_ID, name: 'Spec Org', slug })
    orgId = created.id
    assert.equal(created.slug, slug)
    const shape = (orgIdArg: string) =>
      rows<{ name: string; level: number; is_project_level: number; is_built_in: number; permissions: Record<string, boolean> | null }>(
        'SELECT name, level, is_project_level, is_built_in, permissions FROM role_definitions WHERE org_id = ? AND is_built_in = 1 ORDER BY level, name',
        [orgIdArg],
      )
    // Compared as the app reads them: a key an older row lacks reads as false (migration 0056 backfilled only some).
    const normalise = (list: Awaited<ReturnType<typeof shape>>) =>
      list.map((r) => ({ ...r, permissions: normalizeRolePermissions(r.permissions) }))
    const mine = normalise(await shape(orgId))
    const seed = normalise(await shape(SEED_ORG_ID))
    assert.equal(mine.length, 7)
    assert.deepEqual(mine, seed)
    const audit = await rows<{ action: string }>('SELECT action FROM audit_log WHERE org_id = ? AND entity_type = ?', [orgId, 'organisation'])
    assert.deepEqual(audit.map((r) => r.action), ['organisation.created'])
  })

  it('a duplicate slug is refused and creates nothing', async () => {
    const before = await rows<{ n: number }>('SELECT COUNT(*) n FROM organisations', [])
    await rejects(() => orgs.createOrganisation({ actorId: SEED_ADMIN_ID, name: 'Again', slug }), 'ORG_SLUG_TAKEN')
    await rejects(() => orgs.createOrganisation({ actorId: SEED_ADMIN_ID, name: 'Bad', slug: 'Global Link!' }), 'INVALID_INPUT')
    const afterCount = await rows<{ n: number }>('SELECT COUNT(*) n FROM organisations', [])
    assert.equal(Number(afterCount[0].n), Number(before[0].n))
  })

  it('an Administrator sees and renames only their own org, and cannot create or deactivate', async () => {
    const list = await orgs.listOrganisations(SEED_ADMINISTRATOR_ID)
    assert.deepEqual(list.map((o) => o.id), [SEED_ORG_ID])
    const [counts] = await rows<{ users: number; projects: number }>(
      'SELECT (SELECT COUNT(*) FROM users WHERE org_id = ?) users, (SELECT COUNT(*) FROM projects WHERE org_id = ?) projects',
      [SEED_ORG_ID, SEED_ORG_ID],
    )
    assert.equal(list[0].userCount, Number(counts.users))
    assert.equal(list[0].projectCount, Number(counts.projects))
    await rejects(() => orgs.createOrganisation({ actorId: SEED_ADMINISTRATOR_ID, name: 'X', slug: `x-${stamp}` }), 'INSUFFICIENT_PERMISSIONS')
    await rejects(() => orgs.setOrganisationActive({ actorId: SEED_ADMINISTRATOR_ID, orgId, isActive: false }), 'INSUFFICIENT_PERMISSIONS')
    await rejects(() => orgs.renameOrganisation({ actorId: SEED_ADMINISTRATOR_ID, orgId, name: 'Nope' }), 'INSUFFICIENT_PERMISSIONS')
    const renamed = await orgs.renameOrganisation({ actorId: SEED_ADMIN_ID, orgId, name: 'Spec Org Renamed' })
    assert.equal(renamed.name, 'Spec Org Renamed')
    assert.equal(renamed.slug, slug)
  })

  it("deactivating blocks the org's users; a Super Admin's home org can't be deactivated; reactivating restores", async () => {
    const [admin] = await rows<{ id: string }>("SELECT id FROM role_definitions WHERE org_id = ? AND name = 'Administrator'", [orgId])
    await pool!.query(
      "INSERT INTO users (id, org_id, email, name, role_definition_id, is_active) VALUES (?, ?, ?, 'Spec member', ?, 1)",
      [memberId, orgId, `spec-member-${stamp}@example.test`, admin.id],
    )
    assert.equal((await rbac.getActorOrgAccess(memberId))?.isActive, true)

    await rejects(() => orgs.setOrganisationActive({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, isActive: false }), 'ORG_HAS_SUPER_ADMIN')

    await orgs.setOrganisationActive({ actorId: SEED_ADMIN_ID, orgId, isActive: false })
    assert.equal((await rbac.getActorOrgAccess(memberId))?.isActive, false)
    // A Super Admin can't be switched into it, and one already in it falls back home.
    await rejects(() => orgs.setActiveOrg({ actorId: SEED_ADMIN_ID, orgId }), 'ORG_NOT_FOUND')
    await pool!.query('UPDATE users SET active_org_id = ? WHERE id = ?', [orgId, SEED_ADMIN_ID])
    assert.equal((await rbac.getActorOrgAccess(SEED_ADMIN_ID))?.orgId, SEED_ORG_ID)
    await pool!.query('UPDATE users SET active_org_id = NULL WHERE id = ?', [SEED_ADMIN_ID])

    await orgs.setOrganisationActive({ actorId: SEED_ADMIN_ID, orgId, isActive: true })
    assert.equal((await rbac.getActorOrgAccess(memberId))?.isActive, true)
    const audit = await rows<{ action: string }>(
      'SELECT action FROM audit_log WHERE org_id = ? AND entity_type = ? ORDER BY created_at, id',
      [orgId, 'organisation'],
    )
    assert.deepEqual(
      audit.map((r) => r.action).sort(),
      ['organisation.created', 'organisation.deactivated', 'organisation.reactivated', 'organisation.renamed'],
    )
  })
  it('a name and isActive together are both checked before either is written', async () => {
    const [seedBefore] = await rows<{ name: string }>('SELECT name FROM organisations WHERE id = ?', [SEED_ORG_ID])
    // A refused deactivate (the Super Admin's home org) leaves the rename unwritten too.
    await rejects(
      () => orgs.updateOrganisation({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, name: `Never ${stamp}`, isActive: false }),
      'ORG_HAS_SUPER_ADMIN',
    )
    // An Administrator may rename their own org but not deactivate it: neither is written.
    await rejects(
      () => orgs.updateOrganisation({ actorId: SEED_ADMINISTRATOR_ID, orgId: SEED_ORG_ID, name: `Never ${stamp}`, isActive: false }),
      'INSUFFICIENT_PERMISSIONS',
    )
    const [seedAfter] = await rows<{ name: string }>('SELECT name FROM organisations WHERE id = ?', [SEED_ORG_ID])
    assert.equal(seedAfter.name, seedBefore.name)
    const renamedRows = await rows<{ n: number }>(
      "SELECT COUNT(*) n FROM audit_log WHERE entity_type = 'organisation' AND entity_id = ? AND new_value LIKE ?",
      [SEED_ORG_ID, `%Never ${stamp}%`],
    )
    assert.equal(Number(renamedRows[0].n), 0)

    // Allowed together, both apply.
    const both = await orgs.updateOrganisation({ actorId: SEED_ADMIN_ID, orgId, name: 'Spec Org Both', isActive: false })
    assert.equal(both.name, 'Spec Org Both')
    assert.equal(both.isActive, false)
    await orgs.setOrganisationActive({ actorId: SEED_ADMIN_ID, orgId, isActive: true })
  })
})
