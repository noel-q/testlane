/**
 * Audit Trail gaps (BUG-182/FU-1): a project's creator and cloner get a `project_member.added` row, and a custom
 * role's creation and deletion are recorded with its permissions, each in its change's transaction. Unknown-token
 * defect-intake rejections belong to an organisation when one can be named (WI-89), and intake mail for an archived or
 * deleting project is held rather than rejected (BUG-317).
 * Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts).
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/audit-trail-gaps.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createTwoOrgs, type TwoOrgs } from '../src/testing/two-orgs'
import { createId } from '../src/utils/id'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

type AuditRow = { action: string; entity_id: string; old_value: unknown; new_value: unknown; metadata: unknown }

async function rows<T>(query: string, params: unknown[]): Promise<T[]> {
  const [result] = await pool!.query(query, params)
  return result as T[]
}

const json = (value: unknown) => (typeof value === 'string' ? JSON.parse(value) : value) as Record<string, unknown>

describe('project create and clone record the creator as a member (BUG-182/FU-1)', { skip }, () => {
  let projects: typeof import('./ProjectService')
  let clones: typeof import('./ProjectCloneService')
  const stamp = Date.now().toString(36)
  const created: string[] = []

  before(async () => {
    projects = await import('./ProjectService')
    clones = await import('./ProjectCloneService')
  })

  after(async () => {
    if (created.length === 0) return
    const { clearProjectContentData } = await import('../src/seed/clear')
    const { db } = await import('../src/index')
    await clearProjectContentData(db as never, created)
    await pool!.query('DELETE FROM audit_log WHERE project_id IN (?)', [created])
    await pool!.query('DELETE FROM project_roles WHERE project_id IN (?)', [created])
    await pool!.query('DELETE FROM projects WHERE id IN (?)', [created])
  })

  const memberRows = (projectId: string) =>
    rows<AuditRow & { created_at: Date }>(
      "SELECT action, entity_id, old_value, new_value, metadata FROM audit_log WHERE project_id = ? AND action IN ('project.created', 'project.cloned', 'project_member.added') ORDER BY created_at, id",
      [projectId],
    )

  it('createProject writes one project_member.added for the creator, as Administrator', async () => {
    const project = await projects.createProject({ actorId: SEED_ADMIN_ID, slug: `atg-${stamp}`, name: `ATG ${stamp}` })
    created.push(project.id)
    const trail = await memberRows(project.id)
    const added = trail.filter((r) => r.action === 'project_member.added')
    assert.equal(added.length, 1)
    assert.equal(added[0].entity_id, SEED_ADMIN_ID)
    assert.equal(added[0].old_value, null)
    assert.equal(json(added[0].new_value).roleName, 'Administrator')
    const [admin] = await rows<{ id: string }>(
      "SELECT id FROM role_definitions WHERE org_id = ? AND name = 'Administrator' AND is_built_in = 1",
      [SEED_ORG_ID],
    )
    assert.equal(json(added[0].new_value).roleDefinitionId, admin.id)
    const [me] = await rows<{ name: string; email: string }>('SELECT name, email FROM users WHERE id = ?', [SEED_ADMIN_ID])
    assert.deepEqual(json(added[0].metadata), { userName: me.name, userEmail: me.email })
    assert.ok(trail.some((r) => r.action === 'project.created'))
  })

  it('cloneProject writes one project_member.added for the cloner on the clone', async () => {
    const clone = await clones.cloneProject({
      actorId: SEED_ADMIN_ID,
      sourceProjectId: created[0],
      slug: `atg-c-${stamp}`,
      name: `ATG clone ${stamp}`,
    })
    created.push(clone.id)
    const trail = await memberRows(clone.id)
    const added = trail.filter((r) => r.action === 'project_member.added')
    assert.equal(added.length, 1)
    assert.equal(added[0].entity_id, SEED_ADMIN_ID)
    assert.equal(json(added[0].new_value).roleName, 'Administrator')
    assert.ok(trail.some((r) => r.action === 'project.cloned'))
  })
})

describe('custom role create and delete record the permissions (BUG-182/FU-1)', { skip }, () => {
  let roles: typeof import('./AdminSettingsService')
  const stamp = Date.now().toString(36)
  const roleIds: string[] = []
  const holder = createId()

  before(async () => {
    roles = await import('./AdminSettingsService')
  })

  after(async () => {
    await pool!.query('DELETE FROM users WHERE id = ?', [holder])
    if (roleIds.length > 0) {
      await pool!.query("DELETE FROM audit_log WHERE entity_type = 'role_definition' AND entity_id IN (?)", [roleIds])
      await pool!.query('DELETE FROM role_definitions WHERE id IN (?)', [roleIds])
    }
  })

  const roleRows = (roleId: string) =>
    rows<AuditRow>(
      "SELECT action, entity_id, old_value, new_value, metadata FROM audit_log WHERE entity_type = 'role_definition' AND entity_id = ? ORDER BY created_at, id",
      [roleId],
    )

  it('role.created carries the stored permissions, and role.deleted carries them as old value', async () => {
    const role = await roles.createRoleDefinition({
      actorId: SEED_ADMIN_ID,
      name: `ATG role ${stamp}`,
      isProjectLevel: true,
      permissions: { 'testCases.view': true, 'testCases.edit': true },
    })
    roleIds.push(role.id)
    const [createdRow] = await roleRows(role.id)
    assert.equal(createdRow.action, 'role.created')
    const createdValue = json(createdRow.new_value)
    assert.equal(createdValue.name, `ATG role ${stamp}`)
    assert.equal(createdValue.isProjectLevel, true)
    assert.deepEqual(createdValue.permissions, role.permissions)
    assert.equal((createdValue.permissions as Record<string, boolean>)['testCases.edit'], true)

    await roles.deleteRoleDefinition({ actorId: SEED_ADMIN_ID, roleId: role.id })
    const trail = await roleRows(role.id)
    assert.equal(trail.length, 2)
    assert.equal(trail[1].action, 'role.deleted')
    assert.deepEqual(json(trail[1].old_value), {
      name: `ATG role ${stamp}`,
      isProjectLevel: true,
      permissions: role.permissions,
    })
  })

  it('a role delete refused because the role is in use writes no row', async () => {
    const role = await roles.createRoleDefinition({
      actorId: SEED_ADMIN_ID,
      name: `ATG held ${stamp}`,
      isProjectLevel: false,
      permissions: { 'testCases.view': true },
    })
    roleIds.push(role.id)
    await pool!.query(
      'INSERT INTO users (id, org_id, email, name, role_definition_id, is_active) VALUES (?, ?, ?, ?, ?, 1)',
      [holder, SEED_ORG_ID, `atg-holder-${stamp}@example.test`, 'ATG holder', role.id],
    )
    await assert.rejects(roles.deleteRoleDefinition({ actorId: SEED_ADMIN_ID, roleId: role.id }))
    const trail = await roleRows(role.id)
    assert.deepEqual(trail.map((r) => r.action), ['role.created'])
    const [still] = await rows<{ n: number }>('SELECT COUNT(*) n FROM role_definitions WHERE id = ?', [role.id])
    assert.equal(still.n, 1)
  })
})

describe('unknown-token intake rejections get an organisation (WI-89)', { skip }, () => {
  let intake: typeof import('./DefectIntakeService')
  let audit: typeof import('./AuditService')
  let orgs: TwoOrgs | undefined
  let deactivated: string[] = []
  const rejectionIds: string[] = []
  const savedSlug = process.env.MAIL_BOUNCE_ORG_SLUG

  before(async () => {
    intake = await import('./DefectIntakeService')
    audit = await import('./AuditService')
    // "The only active organisation" needs one: park any other active org for this suite (restored in after).
    deactivated = (
      await rows<{ id: string }>('SELECT id FROM organisations WHERE is_active = 1 AND id <> ?', [SEED_ORG_ID])
    ).map((r) => r.id)
    if (deactivated.length > 0) await pool!.query('UPDATE organisations SET is_active = 0 WHERE id IN (?)', [deactivated])
    delete process.env.MAIL_BOUNCE_ORG_SLUG
  })

  after(async () => {
    if (savedSlug === undefined) delete process.env.MAIL_BOUNCE_ORG_SLUG
    else process.env.MAIL_BOUNCE_ORG_SLUG = savedSlug
    if (rejectionIds.length > 0) await pool!.query('DELETE FROM audit_log WHERE id IN (?)', [rejectionIds])
    await orgs?.cleanup()
    if (deactivated.length > 0) await pool!.query('UPDATE organisations SET is_active = 1 WHERE id IN (?)', [deactivated])
  })

  it('names the only active organisation', async () => {
    assert.equal(await intake.resolveIntakeOrgId(), SEED_ORG_ID)
  })

  it('names none when two are active, the slug when set, and none for an unknown slug', async () => {
    orgs = await createTwoOrgs(pool!)
    assert.equal(await intake.resolveIntakeOrgId(), null)
    const [b] = await rows<{ slug: string }>('SELECT slug FROM organisations WHERE id = ?', [orgs.orgB])
    process.env.MAIL_BOUNCE_ORG_SLUG = b.slug
    assert.equal(await intake.resolveIntakeOrgId(), orgs.orgB)
    process.env.MAIL_BOUNCE_ORG_SLUG = `no-such-org-${Date.now().toString(36)}`
    assert.equal(await intake.resolveIntakeOrgId(), null)
    delete process.env.MAIL_BOUNCE_ORG_SLUG
  })

  it("the rejection is in the named org's Audit Trail and not in another org's", async () => {
    const since = new Date(Date.now() - 1000)
    await intake.auditDefectIntakeRejected({ reason: 'unknown_token', projectId: null, orgId: SEED_ORG_ID, hasToken: true })
    const [row] = await rows<{ id: string }>(
      "SELECT id FROM audit_log WHERE action = 'email.defect_intake_rejected' AND org_id = ? AND project_id IS NULL AND created_at >= ? ORDER BY created_at DESC LIMIT 1",
      [SEED_ORG_ID, since],
    )
    assert.ok(row, 'the rejection row was written in the seed org')
    rejectionIds.push(row.id)
    const seen = await audit.listOrgAuditLog({ actorId: SEED_ADMIN_ID, limit: 200 })
    assert.ok(seen.some((r) => r.id === row.id), "the seed org's admin sees it")
    const seenByB = await audit.listOrgAuditLog({ actorId: orgs!.adminB, limit: 200 })
    assert.ok(!seenByB.some((r) => r.id === row.id), "org B's Administrator doesn't")
  })
})

describe('intake mail for an archived or deleting project is held (BUG-317)', { skip }, () => {
  let intake: typeof import('./DefectIntakeService')
  let archive: typeof import('./ProjectArchiveService')
  const stamp = Date.now().toString(36)
  const projectId = createId()
  const token = `atgtoken${stamp}`

  before(async () => {
    intake = await import('./DefectIntakeService')
    archive = await import('./ProjectArchiveService')
    await pool!.query(
      "INSERT INTO projects (id, org_id, slug, name, status, defect_intake_token) VALUES (?, ?, ?, ?, 'active', ?)",
      [projectId, SEED_ORG_ID, `atg-in-${stamp}`, `ATG intake ${stamp}`, token],
    )
  })

  after(async () => {
    await pool!.query('DELETE FROM audit_log WHERE project_id = ?', [projectId])
    await pool!.query('DELETE FROM projects WHERE id = ?', [projectId])
  })

  it('routes by the project status: active takes it, archived and deleting hold it, restored takes it again', async () => {
    assert.deepEqual(await intake.intakeTarget(token), { kind: 'project', project: { id: projectId, orgId: SEED_ORG_ID } })
    await archive.archiveProject({ actorId: SEED_ADMIN_ID, projectId })
    assert.deepEqual(await intake.intakeTarget(token), { kind: 'held' })
    await archive.restoreProject({ actorId: SEED_ADMIN_ID, projectId })
    assert.deepEqual(await intake.intakeTarget(token), { kind: 'project', project: { id: projectId, orgId: SEED_ORG_ID } })
    await pool!.query("UPDATE projects SET status = 'deleting' WHERE id = ?", [projectId])
    assert.deepEqual(await intake.intakeTarget(token), { kind: 'held' })
  })

  it('a token of no project is unknown', async () => {
    assert.deepEqual(await intake.intakeTarget(`atg-none-${stamp}`), { kind: 'unknown' })
  })
})

describe('teardown', { skip }, () => {
  after(async () => {
    await pool?.end()
  })
  it('closes the pool', () => undefined)
})
