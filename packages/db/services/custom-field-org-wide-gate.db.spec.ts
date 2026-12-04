/**
 * Only an actor with Manage custom fields for all projects (`customFields.orgWide`, WI-202) changes a
 * custom field's org-wide settings: "Add automatically in new projects" and "Required on all projects"
 * (required while on every project of the org). A Super Admin always has it; an Administrator only once a
 * Super Admin turns it on for the Administrator role. An Administrator's
 * create, edit or project change that would turn either on or off is refused before anything is
 * written; a save that leaves them as they are still works. Imports never set Add automatically,
 * and the audit rows show both settings (WI-167). "Every project" counts active projects only: an
 * archived one left out doesn't get an Administrator round the gate (Riley, 2026-11-14). WI-202: the same
 * Administrator once the key is on for their role; off again; a Super Admin whose stored map has it off;
 * a Project Administrator-level role holding it (written to the row) still shut out; a custom role refused it.
 * Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts).
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/custom-field-org-wide-gate.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createId } from '../src/utils/id'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

describe('custom-field org-wide settings gate (WI-167)', { skip }, () => {
  let fields: typeof import('./CustomFieldService')
  const stamp = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`
  let orgId = ''
  let adminId = ''
  let superAdminId = ''
  let p1 = ''
  let p2 = ''
  let p3 = ''
  /** The Super Admin's field with both settings on. */
  let orgWideId = ''
  /** A second org with two active projects (a1, a2) and one archived (arch). */
  let org2Id = ''
  let admin2Id = ''
  let superAdmin2Id = ''
  let a1 = ''
  let a2 = ''
  let arch = ''
  /** BUG-558: a third org with one active project (solo), its Administrator and Super Admin. */
  let org3Id = ''
  let admin3Id = ''
  let superAdmin3Id = ''
  let solo = ''

  async function rows<T>(sql: string, params: unknown[]): Promise<T[]> {
    return (await pool!.query(sql, params))[0] as T[]
  }

  async function snapshot(fieldId: string) {
    const [row] = await rows<{ name: string; required: number; in_new_projects: number }>(
      'SELECT name, required, in_new_projects FROM custom_field_definitions WHERE id = ?',
      [fieldId],
    )
    const assigned = await rows<{ project_id: string }>(
      'SELECT project_id FROM custom_field_project_assignments WHERE field_id = ? ORDER BY project_id',
      [fieldId],
    )
    return { ...row, projects: assigned.map((a) => a.project_id) }
  }

  async function auditCount(fieldId: string): Promise<number> {
    const [row] = await rows<{ n: number }>('SELECT COUNT(*) AS n FROM audit_log WHERE entity_id = ?', [fieldId])
    return Number(row.n)
  }

  async function refused(run: () => Promise<unknown>, message: string): Promise<void> {
    await assert.rejects(run, (err: unknown) => {
      const e = err as { code?: string; message?: string }
      assert.equal(e.code, 'INSUFFICIENT_PERMISSIONS')
      assert.equal(e.message, message)
      return true
    })
  }

  const IN_NEW = 'Changing "Add automatically in new projects" needs the Manage custom fields for all projects permission.'
  const REQ_ALL =
    'Making a field required on all active projects, or changing one that is, needs the Manage custom fields for all projects permission.'

  before(async () => {
    fields = await import('./CustomFieldService')
    const orgs = await import('./OrganisationService')
    const projects = await import('./ProjectService')
    orgId = (await orgs.createOrganisation({ actorId: SEED_ADMIN_ID, name: `Spec gate ${stamp}`, slug: `spec-gate-${stamp}` })).id
    const role = async (level: number) =>
      (await rows<{ id: string }>('SELECT id FROM role_definitions WHERE org_id = ? AND level = ? AND is_built_in = 1', [orgId, level]))[0].id
    adminId = createId()
    superAdminId = createId()
    await pool!.query(
      `INSERT INTO users (id, org_id, email, name, role_definition_id, is_active) VALUES
         (?, ?, ?, 'Spec Gate Admin', ?, 1), (?, ?, ?, 'Spec Gate Super Admin', ?, 1)`,
      [
        adminId, orgId, `spec-gate-admin-${stamp}@example.test`, await role(1),
        superAdminId, orgId, `spec-gate-sa-${stamp}@example.test`, await role(0),
      ],
    )
    p1 = (await projects.createProject({ actorId: adminId, slug: 'g1', name: `Spec gate P1 ${stamp}` })).id
    p2 = (await projects.createProject({ actorId: adminId, slug: 'g2', name: `Spec gate P2 ${stamp}` })).id
    p3 = (await projects.createProject({ actorId: adminId, slug: 'g3', name: `Spec gate P3 ${stamp}` })).id

    org2Id = (await orgs.createOrganisation({ actorId: SEED_ADMIN_ID, name: `Spec gate archived ${stamp}`, slug: `spec-gate-arch-${stamp}` })).id
    const role2 = async (level: number) =>
      (await rows<{ id: string }>('SELECT id FROM role_definitions WHERE org_id = ? AND level = ? AND is_built_in = 1', [org2Id, level]))[0].id
    admin2Id = createId()
    superAdmin2Id = createId()
    await pool!.query(
      `INSERT INTO users (id, org_id, email, name, role_definition_id, is_active) VALUES
         (?, ?, ?, 'Spec Gate Admin 2', ?, 1), (?, ?, ?, 'Spec Gate Super Admin 2', ?, 1)`,
      [
        admin2Id, org2Id, `spec-gate-admin2-${stamp}@example.test`, await role2(1),
        superAdmin2Id, org2Id, `spec-gate-sa2-${stamp}@example.test`, await role2(0),
      ],
    )
    a1 = (await projects.createProject({ actorId: admin2Id, slug: 'a1', name: `Spec gate A1 ${stamp}` })).id
    a2 = (await projects.createProject({ actorId: admin2Id, slug: 'a2', name: `Spec gate A2 ${stamp}` })).id
    arch = (await projects.createProject({ actorId: admin2Id, slug: 'a3', name: `Spec gate archived ${stamp}` })).id
    await pool!.query("UPDATE projects SET status = 'archived' WHERE id = ?", [arch])
  })

  after(async () => {
    const { clearOrgData } = await import('../src/seed/clear')
    const { db } = await import('../src/index')
    for (const id of [orgId, org2Id, org3Id]) {
      if (id) await clearOrgData(db as never, id)
    }
    await pool?.end()
  })

  it("refuses an Administrator's create with Add automatically, and writes nothing", async () => {
    const name = `Auto ${stamp}`
    await refused(
      () => fields.createFieldDefinition({ actorId: adminId, name, type: 'Text', inNewProjects: true, projectIds: [p1] }),
      IN_NEW,
    )
    assert.equal((await rows('SELECT id FROM custom_field_definitions WHERE org_id = ? AND name = ?', [orgId, name])).length, 0)
  })

  it("refuses an Administrator's required field on every project, and allows it on chosen ones", async () => {
    await refused(
      () => fields.createFieldDefinition({ actorId: adminId, name: `All ${stamp}`, type: 'Text', required: true, projectIds: 'all' }),
      REQ_ALL,
    )
    await refused(
      () => fields.createFieldDefinition({ actorId: adminId, name: `Listed ${stamp}`, type: 'Text', required: true, projectIds: [p1, p2, p3] }),
      REQ_ALL,
    )
    assert.equal((await rows('SELECT id FROM custom_field_definitions WHERE org_id = ?', [orgId])).length, 0)
    const chosen = await fields.createFieldDefinition({ actorId: adminId, name: `Chosen ${stamp}`, type: 'Text', required: true, projectIds: [p1, p2] })
    assert.equal(chosen.required, true)
    assert.deepEqual([...(chosen.projectIds as string[])].sort(), [p1, p2].sort())
  })

  it("saves a Super Admin's field with both settings, and an Administrator's edit that keeps them", async () => {
    const created = await fields.createFieldDefinition({
      actorId: superAdminId,
      name: `Org wide ${stamp}`,
      type: 'Text',
      required: true,
      inNewProjects: true,
      projectIds: 'all',
    })
    orgWideId = created.id
    assert.equal(created.projectIds, 'all')
    assert.equal(created.inNewProjects, true)
    const saved = await fields.updateFieldDefinition({
      actorId: adminId,
      fieldId: orgWideId,
      patch: { name: `Renamed ${stamp}`, inNewProjects: true, required: true },
      nextProjectIds: 'all',
    })
    assert.equal(saved.name, `Renamed ${stamp}`)
    assert.equal(saved.required, true)
    assert.equal(saved.inNewProjects, true)
    assert.equal(saved.projectIds, 'all')
  })

  it("refuses an Administrator's change to that field either way, and leaves it as it was", async () => {
    const before = await snapshot(orgWideId)
    const audits = await auditCount(orgWideId)
    await refused(() => fields.updateFieldDefinition({ actorId: adminId, fieldId: orgWideId, patch: { inNewProjects: false } }), IN_NEW)
    await refused(() => fields.updateFieldDefinition({ actorId: adminId, fieldId: orgWideId, patch: { required: false } }), REQ_ALL)
    await refused(
      () => fields.updateFieldDefinition({ actorId: adminId, fieldId: orgWideId, patch: { name: 'Narrowed' }, nextProjectIds: [p1] }),
      REQ_ALL,
    )
    await refused(() => fields.setFieldProjectAssignments({ actorId: adminId, fieldId: orgWideId, projectIds: [p1] }), REQ_ALL)
    assert.deepEqual(await snapshot(orgWideId), before)
    assert.equal(await auditCount(orgWideId), audits, 'a refusal writes no audit row')
  })

  it("refuses an Administrator's project change that makes a required field cover every project", async () => {
    const requiredTwo = await fields.createFieldDefinition({ actorId: adminId, name: `Req two ${stamp}`, type: 'Text', required: true, projectIds: [p1, p2] })
    await refused(() => fields.setFieldProjectAssignments({ actorId: adminId, fieldId: requiredTwo.id, projectIds: 'all' }), REQ_ALL)
    assert.deepEqual((await snapshot(requiredTwo.id)).projects, [p1, p2].sort())
    const optional = await fields.createFieldDefinition({ actorId: adminId, name: `Optional ${stamp}`, type: 'Text', projectIds: [p1] })
    const widened = await fields.setFieldProjectAssignments({ actorId: adminId, fieldId: optional.id, projectIds: 'all' })
    assert.equal(widened.projectIds, 'all')
  })

  it('lets an Administrator require a field on chosen projects while narrowing it from all, in one PATCH', async () => {
    const onAll = await fields.createFieldDefinition({ actorId: adminId, name: `Narrow ${stamp}`, type: 'Text', projectIds: 'all' })
    // The PATCH route's two calls, in its order.
    await fields.updateFieldDefinition({ actorId: adminId, fieldId: onAll.id, patch: { required: true }, nextProjectIds: [p1, p2] })
    const saved = await fields.setFieldProjectAssignments({
      actorId: adminId,
      fieldId: onAll.id,
      projectIds: [p1, p2],
      orgWideCheckedByUpdate: true,
    })
    assert.equal(saved.required, true)
    assert.deepEqual([...(saved.projectIds as string[])].sort(), [p1, p2].sort())
  })

  it('creates an imported field with in_new_projects = 0, whatever the input says', async () => {
    const imported = await fields.ensureFieldExists({
      actorId: adminId,
      orgId,
      projectId: p1,
      name: `Imported ${stamp}`,
      type: 'Text',
      inNewProjects: true,
    })
    assert.equal(imported.created, true)
    const [row] = await rows<{ in_new_projects: number }>('SELECT in_new_projects FROM custom_field_definitions WHERE id = ?', [imported.id])
    assert.equal(Number(row.in_new_projects), 0)
  })

  it('records required and inNewProjects on the create and update audit rows', async () => {
    type Audit = { action: string; old_value: unknown; new_value: unknown }
    const parse = (value: unknown) => (typeof value === 'string' ? JSON.parse(value) : value) as Record<string, unknown>
    const audits = await rows<Audit>(
      'SELECT action, old_value, new_value FROM audit_log WHERE entity_id = ? ORDER BY created_at, id',
      [orgWideId],
    )
    const created = audits.find((a) => a.action === 'custom_field.created')!
    assert.equal(parse(created.new_value).required, true)
    assert.equal(parse(created.new_value).inNewProjects, true)
    assert.equal(parse(created.new_value).enabled, true)

    await fields.updateFieldDefinition({ actorId: superAdminId, fieldId: orgWideId, patch: { inNewProjects: false } })
    const updates = await rows<Audit>(
      "SELECT action, old_value, new_value FROM audit_log WHERE entity_id = ? AND action = 'custom_field.updated' ORDER BY created_at DESC, id DESC",
      [orgWideId],
    )
    const latest = updates[0]
    assert.equal(parse(latest.old_value).inNewProjects, true)
    assert.equal(parse(latest.old_value).required, true)
    assert.equal(parse(latest.old_value).enabled, true)
    assert.equal(parse(latest.new_value).inNewProjects, false)
  })

  describe('"every project" counts active projects only (Riley, 2026-11-14)', () => {
    it("refuses an Administrator's required field on every active project, with the archived one left out", async () => {
      const name = `Active all ${stamp}`
      await refused(
        () => fields.createFieldDefinition({ actorId: admin2Id, name, type: 'Text', required: true, projectIds: [a1, a2] }),
        REQ_ALL,
      )
      assert.equal((await rows('SELECT id FROM custom_field_definitions WHERE org_id = ? AND name = ?', [org2Id, name])).length, 0)
    })

    it("refuses an Administrator's PATCH that widens a required field to every active project, and changes nothing", async () => {
      const optional = await fields.createFieldDefinition({ actorId: admin2Id, name: `Widen ${stamp}`, type: 'Text', projectIds: [a1] })
      const before = await snapshot(optional.id)
      const audits = await auditCount(optional.id)
      await refused(
        () =>
          fields.updateFieldDefinition({
            actorId: admin2Id,
            fieldId: optional.id,
            patch: { required: true },
            nextProjectIds: [a1, a2],
          }),
        REQ_ALL,
      )
      assert.deepEqual(await snapshot(optional.id), before)
      assert.equal(await auditCount(optional.id), audits, 'a refusal writes no audit row')

      const requiredOne = await fields.createFieldDefinition({ actorId: admin2Id, name: `Req one ${stamp}`, type: 'Text', required: true, projectIds: [a1] })
      await refused(
        () => fields.setFieldProjectAssignments({ actorId: admin2Id, fieldId: requiredOne.id, projectIds: [a1, a2] }),
        REQ_ALL,
      )
      assert.deepEqual((await snapshot(requiredOne.id)).projects, [a1])
    })

    it('still lets an Administrator require a field on some active projects', async () => {
      const chosen = await fields.createFieldDefinition({ actorId: admin2Id, name: `Some ${stamp}`, type: 'Text', required: true, projectIds: [a2] })
      assert.equal(chosen.required, true)
      assert.deepEqual(chosen.projectIds, [a2])
      const optional = await fields.createFieldDefinition({ actorId: admin2Id, name: `Some later ${stamp}`, type: 'Text', projectIds: [a1, a2] })
      const saved = await fields.updateFieldDefinition({ actorId: admin2Id, fieldId: optional.id, patch: { required: true }, nextProjectIds: [a1] })
      assert.equal(saved.required, true)
    })

    it("saves a Super Admin's required field on every active project", async () => {
      const created = await fields.createFieldDefinition({ actorId: superAdmin2Id, name: `SA active ${stamp}`, type: 'Text', required: true, projectIds: [a1, a2] })
      assert.equal(created.required, true)
      assert.deepEqual([...(created.projectIds as string[])].sort(), [a1, a2].sort())
    })

    it("still assigns 'all' to the archived project too, and reports it as 'all'", async () => {
      const onAll = await fields.createFieldDefinition({ actorId: admin2Id, name: `Optional all ${stamp}`, type: 'Text', projectIds: 'all' })
      assert.equal(onAll.projectIds, 'all')
      assert.deepEqual((await snapshot(onAll.id)).projects, [a1, a2, arch].sort())
      const listed = (await fields.listFieldDefinitions(admin2Id)).find((f) => f.id === onAll.id)
      assert.equal(listed?.projectIds, 'all')
    })
  })

  describe('WI-202: Manage custom fields for all projects (customFields.orgWide) on the role decides', () => {
    type RoleRow = { id: string; permissions: unknown }
    const roleRow = async (level: number): Promise<RoleRow> =>
      (await rows<RoleRow>('SELECT id, permissions FROM role_definitions WHERE org_id = ? AND level = ? AND is_built_in = 1', [orgId, level]))[0]
    const mapOf = (row: RoleRow) => (typeof row.permissions === 'string' ? JSON.parse(row.permissions) : row.permissions) as Record<string, boolean>

    /** The Super Admin switches the key on the org's Administrator role, through the role editor's service. */
    async function setAdminRoleKey(on: boolean): Promise<void> {
      const roles = await import('./AdminSettingsService')
      const row = await roleRow(1)
      await roles.updateRoleDefinition({
        actorId: superAdminId,
        roleId: row.id,
        patch: { permissions: { ...mapOf(row), 'customFields.orgWide': on } },
      })
    }

    it('the new organisation stores the key off for Administrator and on for Super Admin (D3)', async () => {
      assert.equal(mapOf(await roleRow(1))['customFields.orgWide'], false)
      assert.equal(mapOf(await roleRow(0))['customFields.orgWide'], true)
      assert.equal(await fields.canSetOrgWideFieldSettings(adminId), false)
      assert.equal(await fields.canSetOrgWideFieldSettings(superAdminId), true)
    })

    it('with the key on, the Administrator creates with Add automatically, requires on all, and narrows; off again refuses', async () => {
      await setAdminRoleKey(true)
      assert.equal(await fields.canSetOrgWideFieldSettings(adminId), true)
      const auto = await fields.createFieldDefinition({ actorId: adminId, name: `202 auto ${stamp}`, type: 'Text', inNewProjects: true, projectIds: [p1] })
      assert.equal(auto.inNewProjects, true)
      const all = await fields.createFieldDefinition({ actorId: adminId, name: `202 all ${stamp}`, type: 'Text', required: true, projectIds: 'all' })
      assert.equal(all.required, true)
      assert.equal(all.projectIds, 'all')
      const narrowed = await fields.setFieldProjectAssignments({ actorId: adminId, fieldId: all.id, projectIds: [p1] })
      assert.deepEqual(narrowed.projectIds, [p1])

      await setAdminRoleKey(false)
      assert.equal(await fields.canSetOrgWideFieldSettings(adminId), false)
      await refused(() => fields.updateFieldDefinition({ actorId: adminId, fieldId: auto.id, patch: { inNewProjects: false } }), IN_NEW)
      await refused(() => fields.setFieldProjectAssignments({ actorId: adminId, fieldId: all.id, projectIds: 'all' }), REQ_ALL)
    })

    it('a Super Admin whose stored map has the key off still may (D3)', async () => {
      const row = await roleRow(0)
      await pool!.query(`UPDATE role_definitions SET permissions = JSON_SET(permissions, '$."customFields.orgWide"', false) WHERE id = ?`, [row.id])
      try {
        assert.equal(await fields.canSetOrgWideFieldSettings(superAdminId), true)
        const created = await fields.createFieldDefinition({ actorId: superAdminId, name: `202 SA ${stamp}`, type: 'Text', inNewProjects: true, projectIds: [p1] })
        assert.equal(created.inNewProjects, true)
      } finally {
        await pool!.query(`UPDATE role_definitions SET permissions = JSON_SET(permissions, '$."customFields.orgWide"', true) WHERE id = ?`, [row.id])
      }
    })

    it('a Project Administrator-level role holding the key (written to the row) still can\'t open the routes (D2)', async () => {
      const pa = await roleRow(2)
      await pool!.query(`UPDATE role_definitions SET permissions = JSON_SET(permissions, '$."customFields.orgWide"', true) WHERE id = ?`, [pa.id])
      const paUser = createId()
      await pool!.query(
        "INSERT INTO users (id, org_id, email, name, role_definition_id, is_active) VALUES (?, ?, ?, 'Spec Gate PA', ?, 1)",
        [paUser, orgId, `spec-gate-pa-${stamp}@example.test`, pa.id],
      )
      try {
        assert.equal(await fields.canSetOrgWideFieldSettings(paUser), false)
        await assert.rejects(
          () => fields.createFieldDefinition({ actorId: paUser, name: `202 PA ${stamp}`, type: 'Text', inNewProjects: true, projectIds: [p1] }),
          (err: unknown) => (err as { code?: string }).code === 'INSUFFICIENT_PERMISSIONS' && (err as Error).message === 'Insufficient permissions for this action.',
        )
      } finally {
        await pool!.query(`UPDATE role_definitions SET permissions = JSON_SET(permissions, '$."customFields.orgWide"', false) WHERE id = ?`, [pa.id])
      }
    })

    it('a custom role with the key is refused ORG_WIDE_FIELDS_ADMIN_ONLY, even for a Super Admin', async () => {
      const roles = await import('./AdminSettingsService')
      const { allPermissions } = await import('../src/rbac/permissions')
      const base = { ...allPermissions(), 'import.write': false, 'projects.delete': false, 'customFields.orgWide': false }
      const adminOnly = (err: unknown) =>
        err instanceof roles.AdminRoleServiceError &&
        err.code === 'ORG_WIDE_FIELDS_ADMIN_ONLY' &&
        err.message === 'Only Super Admin and Administrator roles can manage custom fields for all projects.'
      await assert.rejects(
        () => roles.createRoleDefinition({ actorId: superAdminId, name: `Spec 202 new ${stamp}`, isProjectLevel: false, permissions: { ...base, 'customFields.orgWide': true } }),
        adminOnly,
      )
      const custom = await roles.createRoleDefinition({ actorId: superAdminId, name: `Spec 202 ok ${stamp}`, isProjectLevel: false, permissions: base })
      assert.equal(custom.permissions?.['customFields.orgWide'], false)
      await assert.rejects(
        () => roles.updateRoleDefinition({ actorId: superAdminId, roleId: custom.id, patch: { permissions: { ...base, 'customFields.orgWide': true } } }),
        adminOnly,
      )
    })
  })
  describe('BUG-558: imports keep the org-wide rule', () => {
    const fieldRows = async (org: string, name: string) =>
      rows<{ id: string; required: number }>('SELECT id, required FROM custom_field_definitions WHERE org_id = ? AND name = ?', [org, name])
    const auditFor = async (org: string, name: string) =>
      Number((await rows<{ n: number }>("SELECT COUNT(*) AS n FROM audit_log WHERE org_id = ? AND JSON_EXTRACT(new_value, '$.name') = ?", [org, name]))[0].n)
    const role3 = async (level: number) =>
      (await rows<{ id: string; permissions: unknown }>('SELECT id, permissions FROM role_definitions WHERE org_id = ? AND level = ? AND is_built_in = 1', [org3Id, level]))[0]
    const importInto = (actorId: string, org: string, projectId: string, name: string, required: boolean) =>
      fields.ensureFieldExists({ actorId, orgId: org, projectId, name, type: 'Text', required })

    before(async () => {
      const orgs = await import('./OrganisationService')
      const projects = await import('./ProjectService')
      org3Id = (await orgs.createOrganisation({ actorId: SEED_ADMIN_ID, name: `Spec gate solo ${stamp}`, slug: `spec-gate-solo-${stamp}` })).id
      admin3Id = createId()
      superAdmin3Id = createId()
      await pool!.query(
        `INSERT INTO users (id, org_id, email, name, role_definition_id, is_active) VALUES
           (?, ?, ?, 'Spec Gate Admin 3', ?, 1), (?, ?, ?, 'Spec Gate Super Admin 3', ?, 1)`,
        [
          admin3Id, org3Id, `spec-gate-admin3-${stamp}@example.test`, (await role3(1)).id,
          superAdmin3Id, org3Id, `spec-gate-sa3-${stamp}@example.test`, (await role3(0)).id,
        ],
      )
      solo = (await projects.createProject({ actorId: admin3Id, slug: 's1', name: `Spec gate solo ${stamp}` })).id
    })

    it("one active project: the Administrator's new required field is refused and writes nothing; not required, or a Super Admin's, is made", async () => {
      const name = `558 solo req ${stamp}`
      await refused(() => importInto(admin3Id, org3Id, solo, name, true), REQ_ALL)
      assert.equal((await fieldRows(org3Id, name)).length, 0, 'no definition row')
      assert.equal(await auditFor(org3Id, name), 0, 'no audit row')
      assert.equal((await rows('SELECT a.id FROM custom_field_project_assignments a WHERE a.project_id = ?', [solo])).length, 0, 'no assignment row')

      const optional = await importInto(admin3Id, org3Id, solo, `558 solo opt ${stamp}`, false)
      assert.equal(optional.created, true)
      assert.equal(optional.required, false)

      const bySuperAdmin = await importInto(superAdmin3Id, org3Id, solo, `558 solo sa ${stamp}`, true)
      assert.equal(bySuperAdmin.created, true)
      assert.equal(bySuperAdmin.required, true)
    })

    it("an organisation field required on A1 only: the Administrator can't put it on A2 (every active project); a Super Admin can; the archived project doesn't count", async () => {
      const name = `558 chosen ${stamp}`
      const chosen = await fields.createFieldDefinition({ actorId: admin2Id, name, type: 'Text', required: true, projectIds: [a1] })
      assert.equal(chosen.required, true, 'required on chosen projects stays an Administrator\'s call')
      const audits = await auditCount(chosen.id)
      await refused(() => importInto(admin2Id, org2Id, a2, name, false), REQ_ALL)
      assert.deepEqual((await snapshot(chosen.id)).projects, [a1], 'no assignment row added')
      assert.equal(await auditCount(chosen.id), audits, 'no audit row')

      const assigned = await importInto(superAdmin2Id, org2Id, a2, name, false)
      assert.equal(assigned.assigned, true)
      assert.equal(assigned.id, chosen.id)
      // A1 and A2 are every active project although the archived one isn't assigned.
      assert.deepEqual((await snapshot(chosen.id)).projects, [a1, a2].sort())
    })

    it("several active projects: the Administrator's new required field is still made required on its one project (WI-167)", async () => {
      const made = await importInto(adminId, orgId, p1, `558 p1 req ${stamp}`, true)
      assert.equal(made.created, true)
      assert.equal(made.required, true)
      assert.deepEqual((await snapshot(made.id)).projects, [p1])
    })

    it('CSV level: the required staged field fails with a message naming it; the other resolves', async () => {
      const { resolveImportCustomFields } = await import('./TestCaseService')
      const reqName = `558 csv req ${stamp}`
      const optName = `558 csv opt ${stamp}`
      const resolved = await resolveImportCustomFields({
        actorId: admin3Id,
        projectId: solo,
        newCustomFields: [
          { mappingKey: 'new:req', name: reqName, type: 'Text', required: true },
          { mappingKey: 'new:opt', name: optName, type: 'Text', required: false },
        ],
      })
      assert.equal(resolved.stagedFieldErrorByKey.get('new:req'), `Custom field "${reqName}" not created: ${REQ_ALL}`)
      assert.ok(resolved.stagedFieldIdByKey.get('new:opt'), 'the optional field resolves')
      assert.equal(resolved.stagedFieldIdByKey.has('new:req'), false)
      assert.equal((await fieldRows(org3Id, reqName)).length, 0)
    })

    it('with Manage custom fields for all projects on the Administrator role, the Administrator may import the required field; off again refuses', async () => {
      const roles = await import('./AdminSettingsService')
      const setKey = async (on: boolean) => {
        const row = await role3(1)
        const map = (typeof row.permissions === 'string' ? JSON.parse(row.permissions) : row.permissions) as Record<string, boolean>
        await roles.updateRoleDefinition({ actorId: superAdmin3Id, roleId: row.id, patch: { permissions: { ...map, 'customFields.orgWide': on } } })
      }
      await setKey(true)
      try {
        const made = await importInto(admin3Id, org3Id, solo, `558 key on ${stamp}`, true)
        assert.equal(made.created, true)
        assert.equal(made.required, true)
      } finally {
        await setKey(false)
      }
      await refused(() => importInto(admin3Id, org3Id, solo, `558 key off ${stamp}`, true), REQ_ALL)
    })
  })
})
