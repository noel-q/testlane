/**
 * Nothing in one org can be read or changed from another (WI-109 task-09). Org B (the two-org
 * fixture) acts on org A's ids (the seed org, Testlane Development Organisation): each read returns nothing of A or is
 * refused, each write is refused and changes nothing. The positive control does the same on B's own
 * data. A Super Admin switched into B is refused A's projects the same way.
 * Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts).
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/cross-org.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createTwoOrgs, type TwoOrgs } from '../src/testing/two-orgs'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

// Org A: the seed org's Demo Project and people.
const DP = '01SEED00000000000000000016'
const A_ADMIN = '01SEED00000000000000000003' // Riley, Administrator
const A_EDITOR = '01SEED00000000000000000006' // Owen, Editor
const A_EDITOR_ROLE = '01SEED00000000000000000703'

describe('cross-org isolation', { skip }, () => {
  let b: TwoOrgs
  let projectB2 = ''
  let svc: {
    users: typeof import('./UserService')
    admin: typeof import('./AdminSettingsService')
    fields: typeof import('./CustomFieldService')
    mail: typeof import('./AdminMailSettingsService')
    templates: typeof import('./EmailTemplateOverridesService')
    jira: typeof import('./AdminJiraIntegrationService')
    audit: typeof import('./AuditService')
    imports: typeof import('./ImportReportService')
    jobs: typeof import('./BulkJobService')
    orgs: typeof import('./OrganisationService')
    email: typeof import('./EmailService')
    replies: typeof import('./ReplyService')
    cases: typeof import('./TestCaseService')
    plans: typeof import('./TestPlanService')
    runs: typeof import('./TestRunService')
    runRead: typeof import('../src/runs/read')
    execution: typeof import('./ExecutionService')
    defects: typeof import('./DefectService')
    requirements: typeof import('./RequirementService')
    attachments: typeof import('./AttachmentService')
    shares: typeof import('./ReportShareService')
    clone: typeof import('./ProjectCloneService')
    projects: typeof import('./ProjectService')
    rbac: typeof import('../src/rbac/assert-min-role')
  }
  const a: Record<string, string> = {}
  let aApiKey = ''

  async function one<T>(query: string, params: unknown[] = []): Promise<T> {
    const [rows] = await pool!.query(query, params)
    return (rows as T[])[0]
  }
  /** Refused, and the row the write would change reads the same afterwards. */
  async function refusedUnchanged(fn: () => Promise<unknown>, query: string, params: unknown[]) {
    const before = JSON.stringify(await one(query, params))
    await assert.rejects(fn)
    assert.equal(JSON.stringify(await one(query, params)), before)
  }

  before(async () => {
    svc = {
      users: await import('./UserService'),
      admin: await import('./AdminSettingsService'),
      fields: await import('./CustomFieldService'),
      mail: await import('./AdminMailSettingsService'),
      templates: await import('./EmailTemplateOverridesService'),
      jira: await import('./AdminJiraIntegrationService'),
      audit: await import('./AuditService'),
      imports: await import('./ImportReportService'),
      jobs: await import('./BulkJobService'),
      orgs: await import('./OrganisationService'),
      email: await import('./EmailService'),
      replies: await import('./ReplyService'),
      cases: await import('./TestCaseService'),
      plans: await import('./TestPlanService'),
      runs: await import('./TestRunService'),
      runRead: await import('../src/runs/read'),
      execution: await import('./ExecutionService'),
      defects: await import('./DefectService'),
      requirements: await import('./RequirementService'),
      attachments: await import('./AttachmentService'),
      shares: await import('./ReportShareService'),
      clone: await import('./ProjectCloneService'),
      projects: await import('./ProjectService'),
      rbac: await import('../src/rbac/assert-min-role'),
    }
    b = await createTwoOrgs(pool!)
    projectB2 = (await svc.projects.createProject({ actorId: b.adminB, slug: 'b2', name: 'Spec B2' })).id
    const q = async (sql: string) => (await one<{ id: string }>(sql))?.id
    a.case = (await q(`SELECT id FROM test_cases WHERE project_id = '${DP}' AND is_archived = 0 AND recycled_at IS NULL ORDER BY id LIMIT 1`))!
    a.folder = (await q(`SELECT id FROM folders WHERE project_id = '${DP}' LIMIT 1`))!
    a.plan = (await q(`SELECT id FROM test_plans WHERE project_id = '${DP}' LIMIT 1`))!
    a.run = (await q(`SELECT id FROM test_runs WHERE project_id = '${DP}' AND status = 'active' LIMIT 1`))!
    a.runCase = (await q(`SELECT id FROM test_run_cases WHERE test_run_id = '${a.run}' LIMIT 1`))!
    a.attachment = (await q(`SELECT id FROM attachments_metadata WHERE project_id = '${DP}' AND is_deleted = 0 LIMIT 1`))!
    a.field = (await q(`SELECT id FROM custom_field_definitions WHERE org_id = '${SEED_ORG_ID}' LIMIT 1`))!
    a.customRole = (await q(`SELECT id FROM role_definitions WHERE org_id = '${SEED_ORG_ID}' AND is_built_in = 0 LIMIT 1`)) ?? A_EDITOR_ROLE
    a.job = (await q(`SELECT id FROM bulk_jobs WHERE project_id = '${DP}' LIMIT 1`)) ?? ''
    aApiKey = (await svc.admin.createApiKey({ actorId: A_ADMIN, name: `Spec A key ${Date.now()}`, userId: A_ADMIN })).id
  })

  after(async () => {
    await pool!.query('UPDATE users SET active_org_id = NULL WHERE id = ?', [SEED_ADMIN_ID])
    await pool!.query('DELETE FROM api_keys WHERE id = ?', [aApiKey])
    await b?.cleanup()
    await pool?.end()
  })

  it('users: list, update, password, holdings, delete', async () => {
    const list = await svc.users.listUsers(b.adminB)
    assert.ok(!list.some((u) => u.id === A_EDITOR))
    assert.ok(list.some((u) => u.id === b.editorB))
    const row = 'SELECT name, is_active, password_hash, role_definition_id FROM users WHERE id = ?'
    await refusedUnchanged(() => svc.users.updateUser({ actorId: b.adminB, userId: A_EDITOR, patch: { name: 'Hijacked' } }), row, [A_EDITOR])
    await refusedUnchanged(() => svc.users.setUserPassword({ actorId: b.adminB, userId: A_EDITOR }), row, [A_EDITOR])
    await assert.rejects(() => svc.users.getUserHoldings({ actorId: b.adminB, userId: A_EDITOR }))
    await refusedUnchanged(() => svc.users.deleteUser({ actorId: b.adminB, userId: A_EDITOR }), row, [A_EDITOR])
    await svc.users.getUserHoldings({ actorId: b.adminB, userId: b.editorB })
  })

  it('roles: list, update, delete', async () => {
    const roles = await svc.admin.listRoleDefinitions(b.adminB)
    assert.ok(roles.every((r) => r.id !== A_EDITOR_ROLE && r.id !== a.customRole))
    assert.ok(roles.some((r) => r.id === b.roleBEditor))
    const row = 'SELECT name, permissions FROM role_definitions WHERE id = ?'
    await refusedUnchanged(() => svc.admin.updateRoleDefinition({ actorId: b.adminB, roleId: a.customRole, patch: { name: 'Hijacked' } }), row, [a.customRole])
    await refusedUnchanged(() => svc.admin.deleteRoleDefinition({ actorId: b.adminB, roleId: a.customRole }), row, [a.customRole])
  })

  it('API keys: list, create for an A user, revoke', async () => {
    const keys = await svc.admin.listApiKeys(b.adminB)
    assert.ok(!keys.some((k) => k.id === aApiKey))
    assert.ok(keys.some((k) => k.id === b.apiKeyB))
    const [{ n: before }] = (await pool!.query('SELECT COUNT(*) n FROM api_keys WHERE user_id = ?', [A_EDITOR]))[0] as Array<{ n: number }>
    await assert.rejects(() => svc.admin.createApiKey({ actorId: b.adminB, name: 'Spec cross', userId: A_EDITOR }))
    const [{ n: afterCount }] = (await pool!.query('SELECT COUNT(*) n FROM api_keys WHERE user_id = ?', [A_EDITOR]))[0] as Array<{ n: number }>
    assert.equal(Number(afterCount), Number(before))
    await refusedUnchanged(() => svc.admin.revokeApiKey({ actorId: b.adminB, keyId: aApiKey }), 'SELECT revoked_at FROM api_keys WHERE id = ?', [aApiKey])
  })

  it('custom fields: list, update', async () => {
    const list = await svc.fields.listFieldDefinitions(b.adminB)
    assert.ok(!list.some((f) => f.id === a.field))
    assert.ok(list.some((f) => f.id === b.fieldB))
    await refusedUnchanged(() => svc.fields.updateFieldDefinition({ actorId: b.adminB, fieldId: a.field, patch: { name: 'Hijacked' } }), 'SELECT name FROM custom_field_definitions WHERE id = ?', [a.field])
  })

  it('mail settings and email templates: read and save stay in the org', async () => {
    const settings = await svc.mail.getAdminMailSettings(b.adminB)
    assert.equal(settings.host, 'b.smtp.test')
    const aRowsBefore = await one<{ n: number }>('SELECT COUNT(*) n FROM mail_settings WHERE org_id = ?', [SEED_ORG_ID])
    // BUG-286: only a Super Admin saves mail settings, so the save is by B's Super Admin.
    await assert.rejects(
      () => svc.mail.updateAdminMailSettings({ actorId: b.adminB, patch: { port: 26 } }),
      (err: unknown) => (err as { code?: string }).code === 'INSUFFICIENT_PERMISSIONS',
    )
    await svc.mail.updateAdminMailSettings({ actorId: b.superAdminB, patch: { port: 26 } })
    assert.deepEqual(await one('SELECT port FROM mail_settings WHERE org_id = ?', [b.orgB]), { port: 26 })
    assert.deepEqual(await one('SELECT COUNT(*) n FROM mail_settings WHERE org_id = ?', [SEED_ORG_ID]), aRowsBefore)
    await svc.templates.updateEmailTemplateOverride({ actorId: b.adminB, templateKey: 'auth.password_reset', customSubject: 'B subject', customBody: null })
    const tpl = await one<{ org_id: string }>("SELECT org_id FROM email_template_overrides WHERE custom_subject = 'B subject'")
    assert.equal(tpl.org_id, b.orgB)
    const aOverrides = await svc.templates.getAllEmailTemplateOverrides(A_ADMIN)
    assert.ok(!aOverrides.some((o) => (o as { customSubject?: string | null }).customSubject === 'B subject'))
  })

  it('Jira integration: read', async () => {
    assert.equal(await svc.jira.getAdminJiraIntegration(b.adminB), null)
  })

  it('Audit Trail: list, actors, export', async () => {
    const rows = await svc.audit.listOrgAuditLog({ actorId: b.adminB, limit: 200 })
    assert.ok(rows.length > 0)
    // The org's rows, or rows of its own projects (some project rows carry no org_id).
    for (const r of rows) {
      const row = await one<{ org_id: string | null; project_org: string | null }>(
        'SELECT a.org_id, p.org_id project_org FROM audit_log a LEFT JOIN projects p ON p.id = a.project_id WHERE a.id = ?',
        [r.id],
      )
      assert.ok(row.org_id === b.orgB || row.project_org === b.orgB, `audit row ${r.id} is not B's`)
    }
    const actors = await svc.audit.listOrgAuditActors({ actorId: b.adminB })
    assert.ok(!actors.some((x) => x.id === A_EDITOR))
    const csv = await svc.audit.exportOrgAuditLogCsv({ actorId: b.adminB })
    assert.ok(!JSON.stringify(csv).includes('owen.marsh@example.com'))
  })

  it('import history and bulk jobs', async () => {
    const reports = await svc.imports.listImportReports({ actorId: b.adminB, limit: 100 })
    assert.equal(reports.length, 0)
    const jobs = await svc.jobs.listBulkJobs({ scope: 'org', actorId: b.adminB })
    assert.ok(JSON.stringify(jobs).indexOf(DP) === -1)
    if (a.job) await assert.rejects(() => svc.jobs.getBulkJob(a.job, b.adminB))
  })

  it('organisations, email queue and replies', async () => {
    assert.deepEqual((await svc.orgs.listOrganisations(b.adminB)).map((o) => o.id), [b.orgB])
    const access = await svc.rbac.getActorOrgAccess(b.adminB)
    const summary = await svc.email.getEmailQueueSummary({ orgId: access!.orgId, includeSystem: access!.isSuperAdmin })
    for (const m of summary.recent) {
      assert.equal((await one<{ org_id: string }>('SELECT org_id FROM email_messages WHERE id = ?', [m.id])).org_id, b.orgB)
    }
    const list = await svc.replies.listEmailReplies(b.adminB, { limit: 100 })
    for (const r of list.items) {
      assert.equal((await one<{ org_id: string }>('SELECT org_id FROM email_messages WHERE id = ?', [r.emailMessageId])).org_id, b.orgB)
    }
  })

  for (const who of ['admin', 'editor'] as const) {
    it(`project level, as B's ${who}: A's project is refused and unchanged`, async () => {
      const actor = who === 'admin' ? b.adminB : b.editorB
      assert.equal(await svc.rbac.getEffectivePermissions(actor, DP), null)
      await assert.rejects(() => svc.cases.listCases({ actorId: actor, projectId: DP }))
      await assert.rejects(() => svc.cases.getCase(actor, DP, a.case))
      const caseRow = 'SELECT title, is_archived, assigned_to, project_id FROM test_cases WHERE id = ?'
      await refusedUnchanged(() => svc.cases.updateCase({ actorId: actor, projectId: DP, caseId: a.case, patch: { title: 'Hijacked' } }), caseRow, [a.case])
      await refusedUnchanged(() => svc.cases.bulkUpdateCases({ actorId: actor, projectId: DP, caseIds: [a.case], action: 'archive' }), caseRow, [a.case])
      await assert.rejects(() => svc.cases.listFolders(actor, DP))
      await assert.rejects(() => svc.plans.listPlans(actor, DP))
      await assert.rejects(() => svc.plans.getPlan(actor, DP, a.plan))
      await assert.rejects(() => svc.runRead.getRunDetail({ actorId: actor, projectId: DP, runId: a.run }))
      await refusedUnchanged(
        () => svc.execution.updateCaseResult({ projectId: DP, testRunId: a.run, testRunCaseId: a.runCase, actorId: actor, status: 'fail' }),
        'SELECT status, comment, executed_by, executed_at FROM test_run_cases WHERE id = ?',
        [a.runCase],
      )
      await assert.rejects(() => svc.defects.listDefects({ actorId: actor, projectId: DP }))
      await assert.rejects(() => svc.requirements.listRequirements({ actorId: actor, projectId: DP }))
      await assert.rejects(() => svc.attachments.getAttachmentContent({ actorId: actor, attachmentId: a.attachment, inline: false }))
      const shares = 'SELECT COUNT(*) n FROM report_shares WHERE project_id = ?'
      await refusedUnchanged(
        () => svc.shares.createReportShare({ actorId: actor, projectId: DP, title: 'x', scopeType: 'project', rangeRuns: 5, compare: false } as never),
        shares,
        [DP],
      )
      const projectCount = 'SELECT COUNT(*) n FROM projects'
      await refusedUnchanged(() => svc.clone.cloneProject({ actorId: actor, sourceProjectId: DP }), projectCount, [])
      await refusedUnchanged(
        () => svc.cases.copyCasesToProject({ actorId: actor, projectId: DP, targetProjectId: b.projectB, targetFolderId: null, caseIds: [a.case], inline: true }),
        'SELECT COUNT(*) n FROM test_cases WHERE project_id = ?',
        [b.projectB],
      )
      await refusedUnchanged(
        () => svc.cases.moveCasesToProject({ actorId: actor, projectId: b.projectB, targetProjectId: DP, targetFolderId: null, caseIds: [b.caseB], inline: true }),
        caseRow,
        [b.caseB],
      )
      await assert.rejects(
        () => svc.runs.setRunAssignees({ actorId: actor, projectId: b.projectB, runId: b.runB, assigneeIds: [A_EDITOR] }),
        (err: unknown) => ['INVALID_ASSIGNEES', 'INSUFFICIENT_PERMISSIONS'].includes((err as { code?: string }).code ?? '') || err instanceof svc.rbac.InsufficientPermissionsError,
      )
    })
  }

  it('a Super Admin switched into B: A refused at project level, B at org level', async () => {
    await svc.orgs.setActiveOrg({ actorId: SEED_ADMIN_ID, orgId: b.orgB })
    try {
      assert.equal(await svc.rbac.getEffectivePermissions(SEED_ADMIN_ID, DP), null)
      await assert.rejects(() => svc.cases.listCases({ actorId: SEED_ADMIN_ID, projectId: DP }))
      await assert.rejects(() => svc.cases.getCase(SEED_ADMIN_ID, DP, a.case))
      const users = await svc.users.listUsers(SEED_ADMIN_ID)
      assert.ok(users.every((u) => u.id !== A_EDITOR))
      assert.ok(users.some((u) => u.id === b.adminB))
      assert.ok((await svc.cases.listCases({ actorId: SEED_ADMIN_ID, projectId: b.projectB })).cases?.length !== undefined)
    } finally {
      await svc.orgs.setActiveOrg({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID })
    }
  })

  it('project lifecycle: archive, restore, the archived list and delete refuse another org (WI-102)', async () => {
    const lifecycle = await import('./ProjectArchiveService')
    const deletes = await import('./ProjectDeleteService')
    const stamp = Date.now().toString(36)
    const aActive = await svc.projects.createProject({ actorId: A_ADMIN, slug: `spec-lc-act-${stamp}`, name: 'Spec lifecycle active' })
    const aArchived = await svc.projects.createProject({ actorId: A_ADMIN, slug: `spec-lc-arch-${stamp}`, name: 'Spec lifecycle archived' })
    const flag = process.env.ALLOW_PROJECT_DELETE
    try {
      await lifecycle.archiveProject({ actorId: A_ADMIN, projectId: aArchived.id })
      const status = 'SELECT status FROM projects WHERE id = ?'
      await refusedUnchanged(() => lifecycle.archiveProject({ actorId: b.adminB, projectId: aActive.id }), status, [aActive.id])
      await refusedUnchanged(() => lifecycle.restoreProject({ actorId: b.adminB, projectId: aArchived.id }), status, [aArchived.id])
      assert.ok((await lifecycle.listArchivedProjects(b.adminB)).every((p) => p.id !== aArchived.id))
      process.env.ALLOW_PROJECT_DELETE = 'true'
      const notFound = (err: unknown) => (err as { code?: string }).code === 'PROJECT_NOT_FOUND'
      await svc.orgs.setActiveOrg({ actorId: SEED_ADMIN_ID, orgId: b.orgB })
      try {
        await assert.rejects(() => deletes.startProjectDelete({ actorId: SEED_ADMIN_ID, projectId: aArchived.id, confirmKey: aArchived.slug }), notFound)
      } finally {
        await svc.orgs.setActiveOrg({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID })
      }
      await assert.rejects(() => deletes.startProjectDelete({ actorId: b.adminB, projectId: aArchived.id, confirmKey: aArchived.slug }), notFound)
      assert.deepEqual(await one(status, [aArchived.id]), { status: 'archived' })
    } finally {
      if (flag === undefined) delete process.env.ALLOW_PROJECT_DELETE
      else process.env.ALLOW_PROJECT_DELETE = flag
      await pool!.query('DELETE FROM projects WHERE id IN (?, ?)', [aActive.id, aArchived.id])
    }
  })

  it("positive control: B's Administrator does each of these on B's own data", async () => {
    const actor = b.adminB
    assert.notEqual(await svc.rbac.getEffectivePermissions(actor, b.projectB), null)
    await svc.cases.listCases({ actorId: actor, projectId: b.projectB })
    await svc.cases.getCase(actor, b.projectB, b.caseB)
    await svc.cases.updateCase({ actorId: actor, projectId: b.projectB, caseId: b.caseB, patch: { title: 'Spec B case (edited)' } })
    await svc.cases.listFolders(actor, b.projectB)
    await svc.plans.listPlans(actor, b.projectB)
    await svc.plans.getPlan(actor, b.projectB, b.planB)
    await svc.runRead.getRunDetail({ actorId: actor, projectId: b.projectB, runId: b.runB })
    await svc.execution.updateCaseResult({ projectId: b.projectB, testRunId: b.runB, testRunCaseId: b.runCaseB, actorId: actor, status: 'fail' })
    await svc.defects.listDefects({ actorId: actor, projectId: b.projectB })
    await svc.requirements.listRequirements({ actorId: actor, projectId: b.projectB })
    await svc.attachments.getAttachmentContent({ actorId: actor, attachmentId: b.attachmentB, inline: false })
    await svc.shares.createReportShare({ actorId: actor, projectId: b.projectB, title: 'Spec B share', scopeType: 'project', rangeRuns: 5, compare: false } as never)
    // A case without an attachment (the lane has no attachment storage for copying files).
    const plain = await svc.cases.createCase({ actorId: actor, projectId: b.projectB, title: 'Spec B plain case' })
    await svc.cases.copyCasesToProject({ actorId: actor, projectId: b.projectB, targetProjectId: projectB2, targetFolderId: null, caseIds: [plain.id], inline: true })
    await svc.runs.setRunAssignees({ actorId: actor, projectId: b.projectB, runId: b.runB, assigneeIds: [b.editorB] })
    const clone = await svc.clone.cloneProject({ actorId: actor, sourceProjectId: b.projectB })
    assert.equal((await one<{ org_id: string }>('SELECT org_id FROM projects WHERE id = ?', [clone.id])).org_id, b.orgB)
  })
})
