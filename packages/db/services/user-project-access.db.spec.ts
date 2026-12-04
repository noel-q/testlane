/**
 * The single invite and the user-edit panel give and take project access on the server (WI-130): per-project outcomes,
 * grants with the user's org role, `allProjects`, the whole-call checks, and an audit row per change.
 * Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts).
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/user-project-access.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createTwoOrgs, type TwoOrgs } from '../src/testing/two-orgs'
import { createId } from '../src/utils/id'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

describe('user project access on the server (WI-130)', { skip }, () => {
  let svc: typeof import('./UserProjectAccessService')
  let orgs: TwoOrgs
  const stamp = Date.now().toString(36)
  const p = { one: createId(), two: createId(), three: createId(), archived: createId() }
  const ids = { admin: createId(), editor: createId(), target: createId(), manager: createId() }
  const role: Record<string, string> = {}

  async function rows<T>(query: string, params: unknown[]): Promise<T[]> {
    const [result] = await pool!.query(query, params)
    return result as T[]
  }
  const memberships = async (userId: string) =>
    (await rows<{ project_id: string; role_definition_id: string }>(
      'SELECT project_id, role_definition_id FROM project_roles WHERE user_id = ?',
      [userId],
    )).reduce((map, r) => map.set(r.project_id, r.role_definition_id), new Map<string, string>())
  const auditActions = async (userId: string, projectId: string) =>
    (await rows<{ action: string }>(
      "SELECT action FROM audit_log WHERE entity_type = 'project_member' AND entity_id = ? AND project_id = ? ORDER BY created_at, id",
      [userId, projectId],
    )).map((r) => r.action)
  const freshScope = async () => {
    const scope = await import('../src/rbac/request-scope')
    for (const id of Object.values(ids)) scope.invalidateRbac(id)
  }

  before(async () => {
    svc = await import('./UserProjectAccessService')
    orgs = await createTwoOrgs(pool!)
    for (const r of await rows<{ id: string; name: string }>(
      'SELECT id, name FROM role_definitions WHERE org_id = ? AND is_built_in = 1',
      [SEED_ORG_ID],
    )) role[r.name] = r.id
    await pool!.query(
      "INSERT INTO projects (id, org_id, slug, name, status) VALUES (?, ?, ?, ?, 'active'), (?, ?, ?, ?, 'active'), (?, ?, ?, ?, 'active'), (?, ?, ?, ?, 'archived')",
      [
        p.one, SEED_ORG_ID, `upa1-${stamp}`, `UPA one ${stamp}`,
        p.two, SEED_ORG_ID, `upa2-${stamp}`, `UPA two ${stamp}`,
        p.three, SEED_ORG_ID, `upa3-${stamp}`, `UPA three ${stamp}`,
        p.archived, SEED_ORG_ID, `upa4-${stamp}`, `UPA archived ${stamp}`,
      ],
    )
    const user = (id: string, tag: string, roleName: string) =>
      pool!.query(
        'INSERT INTO users (id, org_id, email, name, role_definition_id, is_active) VALUES (?, ?, ?, ?, ?, 1)',
        [id, SEED_ORG_ID, `spec-upa-${tag}-${stamp}@example.test`, `Spec UPA ${tag}`, role[roleName]],
      )
    await user(ids.admin, 'admin', 'Administrator')
    await user(ids.editor, 'editor', 'Editor')
    await user(ids.target, 'target', 'Editor')
    await user(ids.manager, 'manager', 'Viewer')
    // The target is already in the archived project; the manager is the only non-admin manager of project three.
    await pool!.query('INSERT INTO project_roles (id, project_id, user_id, role_definition_id) VALUES (?, ?, ?, ?), (?, ?, ?, ?)', [
      createId(), p.archived, ids.target, role.Editor,
      createId(), p.three, ids.manager, role['Project Administrator'],
    ])
  })

  after(async () => {
    const userIds = Object.values(ids)
    await pool!.query('DELETE FROM project_roles WHERE user_id IN (?)', [userIds])
    await pool!.query("DELETE FROM audit_log WHERE entity_type = 'project_member' AND entity_id IN (?)", [userIds])
    await pool!.query('DELETE FROM audit_log WHERE project_id IN (?)', [Object.values(p)])
    await pool!.query('DELETE FROM projects WHERE id IN (?)', [Object.values(p)])
    await pool!.query('DELETE FROM users WHERE id IN (?)', [userIds])
    await orgs?.cleanup()
    await pool?.end()
  })

  it("grants two projects with the user's org role; a project of another org is one PROJECT_NOT_FOUND entry", async () => {
    const errors = await svc.applyUserProjectAccess({
      actorId: ids.admin,
      userId: ids.target,
      grantProjectIds: [p.one, p.two, orgs.projectB],
    })
    assert.deepEqual(errors.map((e) => [e.projectId, e.key, e.code]), [[orgs.projectB, null, 'PROJECT_NOT_FOUND']])
    const now = await memberships(ids.target)
    assert.equal(now.get(p.one), role.Editor)
    assert.equal(now.get(p.two), role.Editor)
    assert.equal(now.has(orgs.projectB), false)
    assert.deepEqual(await auditActions(ids.target, p.one), ['project_member.added'])
    assert.deepEqual(await auditActions(ids.target, p.two), ['project_member.added'])
  })

  it('a revoke that fails is one entry, and the other revokes still go through', async () => {
    await freshScope()
    // The archived project isn't an active project of the org: an entry, and the membership stays.
    const errors = await svc.applyUserProjectAccess({
      actorId: ids.admin,
      userId: ids.target,
      revokeProjectIds: [p.one, p.archived],
    })
    assert.deepEqual(errors.map((e) => [e.projectId, e.code]), [[p.archived, 'PROJECT_NOT_FOUND']])
    const now = await memberships(ids.target)
    assert.equal(now.has(p.one), false)
    assert.equal(now.has(p.two), true)
    assert.equal(now.has(p.archived), true)
    assert.deepEqual(await auditActions(ids.target, p.one), ['project_member.added', 'project_member.removed'])
  })

  it("an org admin's revoke of a project's last non-admin manager goes through (WI-126 guards non-admins only)", async () => {
    await freshScope()
    const errors = await svc.applyUserProjectAccess({ actorId: ids.admin, userId: ids.manager, revokeProjectIds: [p.three] })
    assert.deepEqual(errors, [])
    assert.equal((await memberships(ids.manager)).has(p.three), false)
  })

  it('allProjects grants every active project of the organisation', async () => {
    await freshScope()
    const errors = await svc.applyUserProjectAccess({ actorId: ids.admin, userId: ids.target, allProjects: true })
    assert.deepEqual(errors, [])
    const active = await rows<{ id: string }>("SELECT id FROM projects WHERE org_id = ? AND status = 'active'", [SEED_ORG_ID])
    const now = await memberships(ids.target)
    assert.ok(active.length > 0)
    assert.ok(active.every((project) => now.has(project.id)), 'a member of every active project')
    assert.equal(now.has(orgs.projectB), false)
  })

  it('an Editor is refused the whole call, with no entries and no grants', async () => {
    await assert.rejects(
      svc.applyUserProjectAccess({ actorId: ids.editor, userId: ids.manager, grantProjectIds: [p.one] }),
      (err: Error & { code?: string }) => err.code === 'INSUFFICIENT_PERMISSIONS',
    )
    assert.equal((await memberships(ids.manager)).size, 0)
  })

  it("another organisation's admin is refused the whole call for this org's user", async () => {
    await assert.rejects(
      svc.applyUserProjectAccess({ actorId: orgs.adminB, userId: ids.manager, grantProjectIds: [p.one] }),
      (err: Error & { code?: string }) => err.code === 'USER_NOT_FOUND',
    )
    assert.equal((await memberships(ids.manager)).size, 0)
  })
})
