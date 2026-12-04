/**
 * BUG-576 — every audit row read through `selectAuditRows` carries `entityLabel`: the entity's current ref and
 * title (or name), looked up per entity type after the page is read, and only when the entity is in the row's
 * own project or organisation. Forged, moved-out, other-organisation and purged ids get null.
 * Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts).
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/audit-entity-labels.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createTwoOrgs, type TwoOrgs } from '../src/testing/two-orgs'
import { createId } from '../src/utils/id'

const skip = skipUnlessDisposable()
// Counts the label lookups (the No N+1 check); `queries` is reset by the test that reads it.
const queries: string[] = []
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb({ logQuery: (query) => void queries.push(query) })

async function rows<T>(query: string, params: unknown[]): Promise<T[]> {
  const [result] = await pool!.query(query, params)
  return result as T[]
}

type Label = { ref: string; title?: string } | null

describe('audit rows carry the entity label, scoped to the row (BUG-576)', { skip }, () => {
  let audit: typeof import('./AuditService')
  let two: TwoOrgs
  const stamp = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`
  // Every row this spec writes sits in its own minute in 2001, so the lists can be filtered to them.
  const from = new Date(Date.UTC(2001, 0, 1, 0, Math.floor(Math.random() * 1000) % 60))
  const to = new Date(from.getTime() + 59_000)
  let seconds = 0
  const at = () => new Date(from.getTime() + 1000 * seconds++)
  const auditIds: string[] = []
  const extraProjects: string[] = []
  const expected = new Map<string, Label>()
  let projectA = ''
  let projectB2 = ''
  let caseB2 = ''
  let stepCase = ''
  let stepRunCase = ''
  let stepSnapshot = ''
  let stepRun = ''
  let scheduleId = ''
  let emailId = ''
  let overrideId = ''
  let purgedCase = ''
  const longSubject = `Spec label subject ${stamp} ${'x'.repeat(130)}`

  async function insertRow(input: {
    orgId: string | null
    projectId: string | null
    entityType: string
    entityId: string
    action: string
    actorId: string
    oldValue?: unknown
    newValue?: unknown
    metadata?: unknown
  }): Promise<string> {
    const id = createId()
    auditIds.push(id)
    await pool!.query(
      'INSERT INTO audit_log (id, org_id, project_id, entity_type, entity_id, action, actor_id, old_value, new_value, metadata, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [
        id,
        input.orgId,
        input.projectId,
        input.entityType,
        input.entityId,
        input.action,
        input.actorId,
        input.oldValue === undefined ? null : JSON.stringify(input.oldValue),
        input.newValue === undefined ? null : JSON.stringify(input.newValue),
        input.metadata === undefined ? null : JSON.stringify(input.metadata),
        at(),
      ],
    )
    return id
  }

  before(async () => {
    audit = await import('./AuditService')
    const projectsSvc = await import('./ProjectService')
    const cases = await import('./TestCaseService')
    const runs = await import('./TestRunService')
    const schedules = await import('./ScheduledRunService')
    const templates = await import('./EmailTemplateOverridesService')
    two = await createTwoOrgs(pool!)

    // Org B: a case with a step, run so it has a step snapshot; a schedule; an email; a template override.
    stepCase = (await cases.createCase({
      actorId: two.adminB,
      projectId: two.projectB,
      folderId: two.folderB,
      title: `Spec label step case ${stamp}`,
      steps: [{ action: 'Open the page', expectedResult: 'It opens' }],
    })).id
    stepRun = (await runs.createRun({ projectId: two.projectB, createdBy: two.adminB, name: `Spec label run ${stamp}`, caseIds: [stepCase] })).id
    ;[{ id: stepRunCase }] = await rows<{ id: string }>('SELECT id FROM test_run_cases WHERE test_run_id = ?', [stepRun])
    ;[{ id: stepSnapshot }] = await rows<{ id: string }>('SELECT id FROM run_case_step_snapshots WHERE test_run_case_id = ? ORDER BY position LIMIT 1', [stepRunCase])
    scheduleId = (await schedules.createScheduledRun({
      actorId: two.adminB,
      projectId: two.projectB,
      testPlanId: two.planB,
      name: `Spec label schedule ${stamp}`,
      cadence: 'weekly',
      nextFireAt: new Date(Date.now() + 7 * 86_400_000),
    })).id
    emailId = createId()
    await pool!.query(
      "INSERT INTO email_messages (id, org_id, to_address, from_address, subject, body_text, template_key, status) VALUES (?, ?, 'spec-label@example.test', 'testlane@example.test', ?, 'body', 'spec.label', 'sent')",
      [emailId, two.orgB, longSubject],
    )
    overrideId = (await templates.updateEmailTemplateOverride({
      actorId: two.adminB,
      templateKey: 'auth.password_reset',
      customSubject: `Spec label ${stamp}`,
      customBody: null,
    })).id!

    // A second project in org B, for the cross-project case.
    projectB2 = (await projectsSvc.createProject({ actorId: two.adminB, slug: `lbl${stamp}`.slice(0, 20), name: `Spec label B2 ${stamp}` })).id
    extraProjects.push(projectB2)
    caseB2 = (await cases.createCase({ actorId: two.adminB, projectId: projectB2, title: `Spec label B2 case ${stamp}` })).id
    // A project in org A, for the forged cross-org rows.
    projectA = (await projectsSvc.createProject({ actorId: SEED_ADMIN_ID, slug: `lba${stamp}`.slice(0, 20), name: `Spec label A ${stamp}` })).id
    extraProjects.push(projectA)
    // A case that will be hard-deleted.
    purgedCase = (await cases.createCase({ actorId: two.adminB, projectId: two.projectB, title: `Spec label purged ${stamp}` })).id
  })

  after(async () => {
    if (!two) return
    if (auditIds.length > 0) await pool!.query('DELETE FROM audit_log WHERE id IN (?)', [auditIds])
    await pool!.query('DELETE FROM scheduled_runs WHERE id = ?', [scheduleId]).catch(() => undefined)
    if (extraProjects.length > 0) {
      const { clearProjectContentData } = await import('../src/seed/clear')
      const { db } = await import('../src/index')
      await clearProjectContentData(db as never, extraProjects)
      await pool!.query('DELETE FROM audit_log WHERE project_id IN (?)', [extraProjects])
      await pool!.query('DELETE FROM project_roles WHERE project_id IN (?)', [extraProjects])
      await pool!.query('DELETE FROM projects WHERE id IN (?)', [extraProjects])
    }
    await two.cleanup()
  })

  const byId = (list: Array<{ id: string; entityLabel: Label }>) => new Map(list.map((row) => [row.id, row.entityLabel]))

  it('names each entity type, through the org list, the project list and My history', async () => {
    const [caseB] = await rows<{ case_ref: string; title: string }>('SELECT case_ref, title FROM test_cases WHERE id = ?', [two.caseB])
    const [runB] = await rows<{ run_ref: string; title: string }>('SELECT run_ref, title FROM test_runs WHERE id = ?', [two.runB])
    const [planB] = await rows<{ plan_ref: string; title: string }>('SELECT plan_ref, title FROM test_plans WHERE id = ?', [two.planB])
    const [runCaseB] = await rows<{ snapshot_case_ref: string; snapshot_title: string }>(
      'SELECT snapshot_case_ref, snapshot_title FROM test_run_cases WHERE id = ?',
      [two.runCaseB],
    )
    const [stepRow] = await rows<{ snapshot_case_ref: string; snapshot_title: string; run_ref: string; position: number }>(
      `SELECT rc.snapshot_case_ref, rc.snapshot_title, r.run_ref, s.position FROM run_case_step_snapshots s
       JOIN test_run_cases rc ON rc.id = s.test_run_case_id JOIN test_runs r ON r.id = rc.test_run_id WHERE s.id = ?`,
      [stepSnapshot],
    )
    const [orgB] = await rows<{ name: string }>('SELECT name FROM organisations WHERE id = ?', [two.orgB])
    assert.equal(stepRow.position, 1)

    // Project rows: org_id left null, so the organisation comes from the project.
    const project = (entityType: string, entityId: string, action: string, label: Label, extra: Record<string, unknown> = {}) =>
      insertRow({ orgId: null, projectId: two.projectB, entityType, entityId, action, actorId: two.adminB, ...extra }).then((id) =>
        expected.set(id, label),
      )
    const org = (entityType: string, entityId: string, action: string, label: Label, extra: Record<string, unknown> = {}) =>
      insertRow({ orgId: two.orgB, projectId: null, entityType, entityId, action, actorId: two.adminB, ...extra }).then((id) =>
        expected.set(id, label),
      )

    await project('test_case', two.caseB, 'attachment.created', { ref: caseB.case_ref, title: caseB.title }, { metadata: { filename: 'a.txt' } })
    await project('test_run', two.runB, 'run.cases_added', { ref: runB.run_ref, title: runB.title })
    await project('test_plan', two.planB, 'plan.cases_set', { ref: planB.plan_ref, title: planB.title })
    await project('test_run_case', two.runCaseB, 'attachment.created', {
      ref: runCaseB.snapshot_case_ref,
      title: `${runB.run_ref} · ${runCaseB.snapshot_title}`,
    })
    await project('run_step_result', stepSnapshot, 'attachment.created', {
      ref: stepRow.snapshot_case_ref,
      title: `${stepRow.run_ref} · step 1 · ${stepRow.snapshot_title}`,
    })
    await project('folder', two.folderB, 'folder.updated', { ref: 'Spec B folder' })
    await project('scheduled_run', scheduleId, 'schedule.fired', { ref: `Spec label schedule ${stamp}` })
    await org('api_key', two.apiKeyB, 'api_key.revoked', { ref: (await rows<{ name: string }>('SELECT name FROM api_keys WHERE id = ?', [two.apiKeyB]))[0].name })
    await org('custom_field_definition', two.fieldB, 'custom_field.assigned', {
      ref: (await rows<{ name: string }>('SELECT name FROM custom_field_definitions WHERE id = ?', [two.fieldB]))[0].name,
    })
    await org('email_message', emailId, 'email.queued', { ref: `${longSubject.slice(0, 119)}…` })
    await org('email_template_override', overrideId, 'email_template_override.updated', { ref: 'Password reset' })
    await org('organisation', two.orgB, 'organisation.settings_updated', { ref: orgB.name })
    await org('automation_settings', two.orgB, 'automation.retention_updated', { ref: orgB.name })
    // Types the pages label, and an unknown one: null.
    await org('user', two.adminB, 'user.updated', null)
    await project('milestone', createId(), 'milestone.deleted', null)

    const filters = { from, to }
    const orgList = byId(await audit.listOrgAuditLog({ actorId: two.adminB, limit: 200, filters }))
    const projectList = byId(await audit.listAuditLog({ actorId: two.adminB, projectId: two.projectB, limit: 200, filters }))
    const mine = byId(await audit.listMyAuditLog({ actorId: two.adminB, limit: 200, filters }))
    for (const [id, label] of expected) {
      assert.deepEqual(orgList.get(id), label, `org list, row ${id}`)
      assert.deepEqual(mine.get(id), label, `My history, row ${id}`)
      if (projectList.has(id)) assert.deepEqual(projectList.get(id), label, `project list, row ${id}`)
    }
    assert.equal([...expected.keys()].filter((id) => projectList.has(id)).length, 8)
    // The row grows by entityLabel only: no organisation ids.
    const [any] = await audit.listOrgAuditLog({ actorId: two.adminB, limit: 1, filters })
    assert.equal('orgId' in any, false)
    assert.equal('rowOrgId' in any, false)
    assert.equal('projectOrgId' in any, false)
  })

  it("never names another organisation's entity (cross-org forged rows)", async () => {
    const forged = [
      await insertRow({ orgId: SEED_ORG_ID, projectId: projectA, entityType: 'test_case', entityId: two.caseB, action: 'attachment.created', actorId: SEED_ADMIN_ID }),
      await insertRow({ orgId: SEED_ORG_ID, projectId: projectA, entityType: 'test_run_case', entityId: two.runCaseB, action: 'attachment.created', actorId: SEED_ADMIN_ID }),
      await insertRow({ orgId: SEED_ORG_ID, projectId: projectA, entityType: 'run_step_result', entityId: stepSnapshot, action: 'attachment.created', actorId: SEED_ADMIN_ID }),
      await insertRow({ orgId: SEED_ORG_ID, projectId: null, entityType: 'api_key', entityId: two.apiKeyB, action: 'api_key.revoked', actorId: SEED_ADMIN_ID }),
      await insertRow({ orgId: SEED_ORG_ID, projectId: null, entityType: 'organisation', entityId: two.orgB, action: 'organisation.settings_updated', actorId: SEED_ADMIN_ID }),
      await insertRow({ orgId: SEED_ORG_ID, projectId: null, entityType: 'email_template_override', entityId: overrideId, action: 'email_template_override.updated', actorId: SEED_ADMIN_ID }),
    ]
    const list = byId(await audit.listOrgAuditLog({ actorId: SEED_ADMIN_ID, limit: 200, filters: { from, to } }))
    for (const id of forged) {
      assert.ok(list.has(id), `forged row ${id} is in org A's list`)
      assert.equal(list.get(id), null, `forged row ${id} has no label`)
    }
    // And org B's own admin doesn't see org A's rows at all.
    const listB = byId(await audit.listOrgAuditLog({ actorId: two.adminB, limit: 200, filters: { from, to } }))
    for (const id of forged) assert.equal(listB.has(id), false)
  })

  it("never names a case in another project of the same organisation, per row on the same page", async () => {
    const [b2] = await rows<{ case_ref: string; title: string }>('SELECT case_ref, title FROM test_cases WHERE id = ?', [caseB2])
    // The same case, from a row in its own project (labelled) and a forged row in project B (not), in one window.
    const own = await insertRow({ orgId: null, projectId: projectB2, entityType: 'test_case', entityId: caseB2, action: 'case.updated', actorId: two.adminB })
    const id = await insertRow({ orgId: null, projectId: two.projectB, entityType: 'test_case', entityId: caseB2, action: 'case.moved_out', actorId: two.adminB })
    const org = byId(await audit.listOrgAuditLog({ actorId: two.adminB, limit: 200, filters: { from, to } }))
    const project = byId(await audit.listAuditLog({ actorId: two.adminB, projectId: two.projectB, limit: 200, filters: { from, to } }))
    const projectB2List = byId(await audit.listAuditLog({ actorId: two.adminB, projectId: projectB2, limit: 200, filters: { from, to } }))
    assert.deepEqual(org.get(own), { ref: b2.case_ref, title: b2.title })
    assert.deepEqual(projectB2List.get(own), { ref: b2.case_ref, title: b2.title })
    assert.equal(org.get(id), null)
    assert.equal(project.get(id), null)
  })

  it("gives no org-level label when the row's organisation and its project's disagree", async () => {
    const [key] = await rows<{ name: string }>('SELECT name FROM api_keys WHERE id = ?', [two.apiKeyB])
    // org_id is org B but the project is org A's: no writer does this; the label is withheld.
    const mixed = await insertRow({ orgId: two.orgB, projectId: projectA, entityType: 'api_key', entityId: two.apiKeyB, action: 'api_key.revoked', actorId: two.adminB })
    // org_id and the project agree: labelled.
    const agreed = await insertRow({ orgId: two.orgB, projectId: two.projectB, entityType: 'api_key', entityId: two.apiKeyB, action: 'api_key.revoked', actorId: two.adminB })
    const org = byId(await audit.listOrgAuditLog({ actorId: two.adminB, limit: 200, filters: { from, to } }))
    assert.ok(org.has(mixed))
    assert.equal(org.get(mixed), null)
    assert.deepEqual(org.get(agreed), { ref: key.name })
  })

  it('a purged case has no label; a reset template override is named from its own row', async () => {
    const purgedRow = await insertRow({ orgId: null, projectId: two.projectB, entityType: 'test_case', entityId: purgedCase, action: 'case_comment.created', actorId: two.adminB })
    await pool!.query('DELETE FROM test_case_versions WHERE test_case_id = ?', [purgedCase]).catch(() => undefined)
    await pool!.query('DELETE FROM test_case_steps WHERE test_case_id = ?', [purgedCase]).catch(() => undefined)
    await pool!.query('DELETE FROM test_cases WHERE id = ?', [purgedCase])
    const goneOverride = createId()
    const resetRow = await insertRow({
      orgId: two.orgB,
      projectId: null,
      entityType: 'email_template_override',
      entityId: goneOverride,
      action: 'email_template_override.reset',
      actorId: two.adminB,
      oldValue: { templateKey: 'report.share', customSubject: 'x', customBody: null },
    })
    const list = byId(await audit.listOrgAuditLog({ actorId: two.adminB, limit: 200, filters: { from, to } }))
    assert.equal(list.get(purgedRow), null)
    assert.deepEqual(list.get(resetRow), { ref: 'Report share' })
  })

  it("the org CSV's Entity ref carries the label's ref for a row with no payload ref", async () => {
    const id = await insertRow({ orgId: null, projectId: two.projectB, entityType: 'test_run_case', entityId: two.runCaseB, action: 'run.case.bulk_assign', actorId: two.adminB })
    const [runCaseB] = await rows<{ snapshot_case_ref: string }>('SELECT snapshot_case_ref FROM test_run_cases WHERE id = ?', [two.runCaseB])
    const { csv } = await audit.exportOrgAuditLogCsv({ actorId: two.adminB, filters: { from, to } })
    const line = csv.split('\r\n').find((l) => l.includes(two.runCaseB) && l.includes('run.case.bulk_assign'))
    assert.ok(line, `CSV has row ${id}`)
    const cells = line!.split(',')
    // When, Actor, Actor status, Action, Entity type, Entity ref, Entity id, …
    assert.equal(cells[5], `"${runCaseB.snapshot_case_ref}"`)
    assert.equal(cells[6], `"${two.runCaseB}"`)
  })

  it('runs one label query per entity type on the page (No N+1)', async () => {
    queries.length = 0
    const page = await audit.listOrgAuditLog({ actorId: two.adminB, limit: 100, filters: { from, to } })
    const types = new Set(page.map((row) => row.entityType))
    const labelTables = [
      'test_cases', 'test_runs', 'test_plans', 'test_run_cases', 'run_case_step_snapshots', 'folders',
      'scheduled_runs', 'api_keys', 'custom_field_definitions', 'email_messages', 'email_template_overrides', 'organisations',
    ]
    // A label lookup selects from one of the label tables by `id in (…)`; the page's own reads don't.
    const lookups = queries.filter((q) => / where `[a-z_]+`\.`id` in \(/i.test(q) && labelTables.some((t) => q.includes(`from \`${t}\``)))
    const labelledTypes = [...types].filter((t) =>
      ['test_case', 'test_run', 'test_plan', 'test_run_case', 'run_step_result', 'folder', 'scheduled_run', 'api_key',
        'custom_field_definition', 'email_message', 'email_template_override', 'organisation', 'automation_settings'].includes(t),
    )
    assert.ok(page.length >= 15, `page has ${page.length} rows`)
    assert.equal(lookups.length, labelledTypes.length, `lookups: ${lookups.length}, types: ${labelledTypes.join(', ')}`)
  })
})

describe('new attachment rows record their owner\'s ref (BUG-576 task-03)', { skip }, () => {
  let attachments: typeof import('./AttachmentService')
  let two: TwoOrgs
  const stamp = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`
  let stepSnapshot = ''
  let otherProject = ''
  let otherCase = ''
  const b64 = Buffer.from(`spec ${stamp}`).toString('base64')

  type Meta = Record<string, unknown>
  const auditFor = async (attachmentId: string, action: string): Promise<Meta> => {
    const [row] = await rows<{ metadata: unknown }>(
      "SELECT metadata FROM audit_log WHERE action = ? AND JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.attachmentId')) = ?",
      [action, attachmentId],
    )
    assert.ok(row, `${action} row for ${attachmentId}`)
    return (typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata) as Meta
  }

  before(async () => {
    attachments = await import('./AttachmentService')
    const cases = await import('./TestCaseService')
    const runs = await import('./TestRunService')
    const projectsSvc = await import('./ProjectService')
    two = await createTwoOrgs(pool!)
    const stepCase = (await cases.createCase({
      actorId: two.adminB,
      projectId: two.projectB,
      title: `Spec attach step case ${stamp}`,
      steps: [{ action: 'Do it', expectedResult: 'Done' }],
    })).id
    const run = (await runs.createRun({ projectId: two.projectB, createdBy: two.adminB, name: `Spec attach run ${stamp}`, caseIds: [stepCase] })).id
    const [rc] = await rows<{ id: string }>('SELECT id FROM test_run_cases WHERE test_run_id = ?', [run])
    ;[{ id: stepSnapshot }] = await rows<{ id: string }>('SELECT id FROM run_case_step_snapshots WHERE test_run_case_id = ?', [rc.id])
    otherProject = (await projectsSvc.createProject({ actorId: two.adminB, slug: `att${stamp}`.slice(0, 20), name: `Spec attach other ${stamp}` })).id
    otherCase = (await cases.createCase({ actorId: two.adminB, projectId: otherProject, title: `Spec attach other case ${stamp}` })).id
  })

  after(async () => {
    if (!two) return
    const projectIds = [two.projectB, otherProject].filter(Boolean)
    await pool!.query('DELETE FROM audit_log WHERE project_id IN (?)', [projectIds])
    if (otherProject) {
      const { clearProjectContentData } = await import('../src/seed/clear')
      const { db } = await import('../src/index')
      await clearProjectContentData(db as never, [otherProject])
      await pool!.query('DELETE FROM project_roles WHERE project_id = ?', [otherProject])
      await pool!.query('DELETE FROM projects WHERE id = ?', [otherProject])
    }
    await two.cleanup()
  })

  it('an upload and a delete on each owner type write its ref', async () => {
    const [caseB] = await rows<{ case_ref: string }>('SELECT case_ref FROM test_cases WHERE id = ?', [two.caseB])
    const [defectB] = await rows<{ defect_ref: string }>('SELECT defect_ref FROM defects WHERE id = ?', [two.defectB])
    const [runCase] = await rows<{ snapshot_case_ref: string; run_ref: string }>(
      'SELECT rc.snapshot_case_ref, r.run_ref FROM test_run_cases rc JOIN test_runs r ON r.id = rc.test_run_id WHERE rc.id = ?',
      [two.runCaseB],
    )
    const [step] = await rows<{ snapshot_case_ref: string; run_ref: string }>(
      `SELECT rc.snapshot_case_ref, r.run_ref FROM run_case_step_snapshots s JOIN test_run_cases rc ON rc.id = s.test_run_case_id
       JOIN test_runs r ON r.id = rc.test_run_id WHERE s.id = ?`,
      [stepSnapshot],
    )
    const owners = [
      { entityType: 'test_case' as const, entityId: two.caseB, ref: { caseRef: caseB.case_ref } },
      { entityType: 'test_run_case' as const, entityId: two.runCaseB, ref: { snapshotCaseRef: runCase.snapshot_case_ref, runRef: runCase.run_ref } },
      { entityType: 'run_step_result' as const, entityId: stepSnapshot, ref: { snapshotCaseRef: step.snapshot_case_ref, runRef: step.run_ref } },
      { entityType: 'defect' as const, entityId: two.defectB, ref: { defectRef: defectB.defect_ref } },
    ]
    for (const owner of owners) {
      const created = await attachments.createAttachment({
        actorId: two.adminB,
        projectId: two.projectB,
        entityType: owner.entityType,
        entityId: owner.entityId,
        filename: `${owner.entityType}-${stamp}.txt`,
        contentType: 'text/plain',
        contentBase64: b64,
      })
      const createdMeta = await auditFor(created.id, 'attachment.created')
      for (const [key, value] of Object.entries(owner.ref)) assert.equal(createdMeta[key], value, `${owner.entityType} created ${key}`)
      assert.equal(createdMeta.filename, `${owner.entityType}-${stamp}.txt`)
      await attachments.deleteAttachment({ actorId: two.adminB, projectId: two.projectB, attachmentId: created.id })
      const deletedMeta = await auditFor(created.id, 'attachment.deleted')
      for (const [key, value] of Object.entries(owner.ref)) assert.equal(deletedMeta[key], value, `${owner.entityType} deleted ${key}`)
    }
  })

  it('an owner missing from the project gives no ref, and never throws', async () => {
    const { db } = await import('../src/index')
    // Another project's case, a forged id, a run case named on the wrong type, and no project.
    assert.deepEqual(await attachments.ownerAuditRef(db, two.projectB, 'test_case', otherCase), {})
    assert.deepEqual(await attachments.ownerAuditRef(db, two.projectB, 'test_case', createId()), {})
    assert.deepEqual(await attachments.ownerAuditRef(db, two.projectB, 'test_case', two.runCaseB), {})
    assert.deepEqual(await attachments.ownerAuditRef(db, null, 'test_case', two.caseB), {})
    assert.deepEqual(await attachments.ownerAuditRef(db, two.projectB, 'requirement', two.caseB), {})
    // The upload path itself refuses an owner outside the project before any audit row (unchanged).
    await assert.rejects(
      attachments.createAttachment({
        actorId: two.adminB, projectId: two.projectB, entityType: 'test_case', entityId: otherCase,
        filename: 'x.txt', contentType: 'text/plain', contentBase64: b64,
      }),
      /not found/i,
    )
  })

  it('an import upload keeps its import metadata alongside the ref', async () => {
    const [caseB] = await rows<{ case_ref: string }>('SELECT case_ref FROM test_cases WHERE id = ?', [two.caseB])
    const created = await attachments.createAttachment({
      actorId: two.adminB,
      projectId: two.projectB,
      entityType: 'test_case',
      entityId: two.caseB,
      filename: `import-${stamp}.txt`,
      contentType: 'text/plain',
      contentBase64: b64,
      import: { externalSource: 'testiny', externalId: `att-${stamp}` },
    })
    const meta = await auditFor(created.id, 'attachment.created')
    assert.equal(meta.caseRef, caseB.case_ref)
    assert.equal(meta.source, 'import')
    assert.equal(meta.externalSource, 'testiny')
    assert.equal(meta.externalId, `att-${stamp}`)
    assert.ok(Array.isArray(meta.importSupplied))
  })
})

describe('teardown', { skip }, () => {
  after(async () => {
    await pool?.end()
  })
  it('closes the pool', () => undefined)
})
