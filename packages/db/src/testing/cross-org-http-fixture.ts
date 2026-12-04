/**
 * The fixture for the cross-org HTTP spec (WI-128). On top of the two-org fixture (`createTwoOrgs`, unchanged)
 * it adds what the route catalogue needs: users of org A (the seed org) with known passwords, a password for
 * B's Administrator and Super Admin, and one row in B of every kind an `org` route takes an id for (a custom
 * role, a requirement, a milestone, a saved filter, a schedule, a report share, a saved report, a dashboard preset, a run
 * comment and defect link, a step snapshot, a bulk job, an import report, a notification, a Jira integration,
 * an email template override, an automated run, a spare project). `cleanup()` removes all of it.
 *
 * Only for disposable databases (the spec calls `skipUnlessDisposable` first).
 */

import bcryptjs from 'bcryptjs'
import type mysql from 'mysql2/promise'
import { SEED_ORG_ID } from './disposable-db'
import { createTwoOrgs, type TwoOrgs } from './two-orgs'
import type { CrossOrgIds } from './cross-org-routes'
import { createId } from '../utils/id'

/** Org A's Demo Project (seed). */
export const DEMO_PROJECT_ID = '01SEED00000000000000000016'
const SEED_ROLE = { superAdmin: '01SEED00000000000000000700', administrator: '01SEED00000000000000000701', editor: '01SEED00000000000000000703' }

export interface SpecUser {
  id: string
  email: string
  password: string
}

export interface CrossOrgHttpFixture {
  b: TwoOrgs
  /** B's ids except the two the spec adds over HTTP (`artifactB`, `sessionB`). */
  ids: Omit<CrossOrgIds, 'artifactB' | 'sessionB'>
  /** The same kinds of object in org A, in the same shape (the fields named `…B` hold A's ids); `projectA` is A's spare project. */
  idsA: Omit<CrossOrgIds, 'artifactB' | 'sessionB'>
  /** A bulk job of B's whose starter was deleted (`actor_id` NULL). */
  orphanJobB: string
  aAdmin: SpecUser
  aEditor: SpecUser
  /** A Super Admin whose home org is A (task-02). */
  aSuperAdmin: SpecUser
  bAdmin: SpecUser
  bSuperAdmin: SpecUser
  /** Strings that only org B's data holds: ids, emails, names. */
  bMarkers: string[]
  /** The same for the spec's own objects in org A. */
  aMarkers: string[]
  cleanup: () => Promise<void>
}

async function one<T>(pool: mysql.Pool, sql: string, params: unknown[] = []): Promise<T> {
  const [rows] = await pool.query(sql, params)
  return (rows as T[])[0]
}

export async function createCrossOrgHttpFixture(pool: mysql.Pool): Promise<CrossOrgHttpFixture> {
  const b = await createTwoOrgs(pool)
  const stamp = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`
  const password = `Spec-${stamp}-Pw9!`
  const hash = await bcryptjs.hash(password, 10)
  const aUsers: string[] = []

  async function aUser(label: string, roleId: string): Promise<SpecUser> {
    const id = createId()
    const email = `spec-xorg-a-${label}-${stamp}@example.test`
    await pool.query(
      `INSERT INTO users (id, org_id, email, name, role_definition_id, is_active, password_hash, password_changed_at)
       VALUES (?, ?, ?, ?, ?, 1, ?, NOW())`,
      [id, SEED_ORG_ID, email, `Spec A ${label} ${stamp}`, roleId, hash],
    )
    aUsers.push(id)
    return { id, email, password }
  }
  async function withPassword(id: string): Promise<SpecUser> {
    await pool.query('UPDATE users SET password_hash = ?, password_changed_at = NOW() WHERE id = ?', [hash, id])
    const { email } = await one<{ email: string }>(pool, 'SELECT email FROM users WHERE id = ?', [id])
    return { id, email, password }
  }

  const aAdmin = await aUser('admin', SEED_ROLE.administrator)
  const aEditor = await aUser('editor', SEED_ROLE.editor)
  const aSuperAdmin = await aUser('sa', SEED_ROLE.superAdmin)
  const bAdmin = await withPassword(b.adminB)
  const bSuperAdmin = await withPassword(b.superAdminB)

  const svc = await services()
  const forB = await addOrgObjects(pool, svc, stamp, {
    tag: 'B', orgId: b.orgB, adminId: b.adminB, editorId: b.editorB, projectId: b.projectB, folderId: b.folderB, caseId: b.caseB,
    attachmentId: b.attachmentB, planId: b.planB, runId: b.runB, runCaseId: b.runCaseB, defectId: b.defectB, apiKeyId: b.apiKeyB,
    fieldId: b.fieldB, otherIds: [b.superAdminB, b.roleBAdministrator, b.roleBEditor],
  })
  const ids: CrossOrgHttpFixture['ids'] = { ...forB.ids, projectA: DEMO_PROJECT_ID }
  const bMarkers = forB.markers

  // Org A's own objects of every kind (task-02: a Super Admin switched into B must be refused each of them).
  const aProject = (await svc.projects.createProject({ actorId: aAdmin.id, slug: `speca-${stamp}`, name: `Spec A2 ${stamp}` })).id
  const aFolder = (await svc.cases.createFolder({ actorId: aAdmin.id, projectId: aProject, name: 'Spec A folder' })).id
  const aCase = (await svc.cases.createCase({ actorId: aAdmin.id, projectId: aProject, folderId: aFolder, title: 'Spec A case' })).id
  const aAttachment = createId()
  await pool.query(
    `INSERT INTO attachments_metadata (id, org_id, project_id, entity_type, entity_id, filename, content_type, size_bytes, uploaded_by, uploaded_at, is_deleted, content_base64)
     VALUES (?, ?, ?, 'test_case', ?, 'spec-a.txt', 'text/plain', 6, ?, NOW(), 0, ?)`,
    [aAttachment, SEED_ORG_ID, aProject, aCase, aAdmin.id, Buffer.from('spec a').toString('base64')],
  )
  const aPlan = (await svc.plans.createPlan({ actorId: aAdmin.id, projectId: aProject, title: 'Spec A plan', caseIds: [aCase] })).id
  const aRun = (await svc.runs.createRun({ projectId: aProject, createdBy: aAdmin.id, name: 'Spec A run', caseIds: [aCase] })).id
  const aRunCase = (await one<{ id: string }>(pool, 'SELECT id FROM test_run_cases WHERE test_run_id = ?', [aRun])).id
  const aDefect = (await svc.defects.createDefect({ actorId: aAdmin.id, projectId: aProject, title: 'Spec A defect' })).id
  const aKey = (await svc.admin.createApiKey({ actorId: aAdmin.id, name: `Spec A key ${stamp}`, userId: aEditor.id })).id
  const aField = (await svc.fields.createFieldDefinition({ actorId: aAdmin.id, name: `Spec A field ${stamp}`, type: 'Text' })).id
  const forA = await addOrgObjects(pool, svc, stamp, {
    tag: 'A', orgId: SEED_ORG_ID, adminId: aAdmin.id, editorId: aEditor.id, projectId: aProject, folderId: aFolder, caseId: aCase,
    attachmentId: aAttachment, planId: aPlan, runId: aRun, runCaseId: aRunCase, defectId: aDefect, apiKeyId: aKey, fieldId: aField,
    otherIds: [aAdmin.email, aEditor.email],
  })
  const idsA: CrossOrgHttpFixture['idsA'] = { ...forA.ids, projectA: aProject }

  async function cleanup() {
    for (const id of aUsers) {
      await pool.query('DELETE FROM api_keys WHERE user_id = ?', [id])
      await pool.query('DELETE FROM notifications WHERE user_id = ?', [id])
      await pool.query('DELETE FROM dashboard_layouts WHERE user_id = ?', [id])
      await pool.query('DELETE FROM saved_filters WHERE user_id = ?', [id])
      await pool.query('DELETE FROM recent_views WHERE user_id = ?', [id])
      await pool.query('DELETE FROM project_roles WHERE user_id = ?', [id])
    }
    await forA.cleanup()
    const { clearProjectContentData } = await import('../seed/clear')
    const { db } = await import('../index')
    const aProjects = [aProject, idsA.projectB2]
    {
      await clearProjectContentData(db as never, aProjects)
      await pool.query('DELETE FROM attachments_metadata WHERE project_id IN (?)', [aProjects])
      await pool.query('DELETE FROM projects WHERE id IN (?)', [aProjects])
    }
    for (const id of aUsers) {
      // Sign-ins leave audit rows (actor_id) in A; a user referenced elsewhere is deactivated instead.
      await pool.query('DELETE FROM users WHERE id = ?', [id]).catch(async () => {
        await pool.query("UPDATE users SET is_active = 0, password_hash = NULL, email = CONCAT('deleted-', id, '@example.test') WHERE id = ?", [id])
      })
    }
    await forB.cleanup()
    await b.cleanup()
  }

  return { b, ids, idsA, orphanJobB: forB.orphanJob, aAdmin, aEditor, aSuperAdmin, bAdmin, bSuperAdmin, bMarkers, aMarkers: forA.markers, cleanup }
}

async function services() {
  return {
    projects: await import('../../services/ProjectService'),
    cases: await import('../../services/TestCaseService'),
    plans: await import('../../services/TestPlanService'),
    runs: await import('../../services/TestRunService'),
    admin: await import('../../services/AdminSettingsService'),
    fields: await import('../../services/CustomFieldService'),
    milestones: await import('../../services/MilestoneService'),
    filters: await import('../../services/SavedFilterService'),
    schedules: await import('../../services/ScheduledRunService'),
    shares: await import('../../services/ReportShareService'),
    savedReports: await import('../../services/SavedReportService'),
    presets: await import('../../services/DashboardPresetService'),
    comments: await import('../../services/RunCommentService'),
    defects: await import('../../services/DefectService'),
    jira: await import('../../services/AdminJiraIntegrationService'),
    templates: await import('../../services/EmailTemplateOverridesService'),
    support: await import('../../services/SupportTicketService'),
  }
}

interface OrgBase {
  tag: 'A' | 'B'
  orgId: string
  adminId: string
  editorId: string
  projectId: string
  folderId: string
  caseId: string
  attachmentId: string
  planId: string
  runId: string
  runCaseId: string
  defectId: string
  apiKeyId: string
  fieldId: string
  /** More strings only this org's data holds. */
  otherIds: string[]
}

/**
 * One object of every kind an `org` route takes an id for, in one org's project, made by its Administrator, with
 * names unique to this run (so an answer holding the org's data, not only an id the request sent, is caught).
 */
async function addOrgObjects(pool: mysql.Pool, svc: Awaited<ReturnType<typeof services>>, stamp: string, o: OrgBase) {
  const actorId = o.adminId
  const projectId = o.projectId
  const t = o.tag
  const { slug, name } = await one<{ slug: string; name: string }>(pool, 'SELECT slug, name FROM projects WHERE id = ?', [projectId])
  const slug2 = `spec${t.toLowerCase()}2-${stamp}`
  const project2 = (await svc.projects.createProject({ actorId, slug: slug2, name: `Spec ${t}2b ${stamp}` })).id
  const roleName = `Spec ${t} role ${stamp}`
  const role = (await svc.admin.createRoleDefinition({ actorId, name: roleName, isProjectLevel: false, permissions: {} as never })).id

  // One edit, so the case has version 1 (version restore and the versions list).
  const caseTitle = `Spec ${t} case ${stamp}`
  await svc.cases.updateCase({ actorId, projectId, caseId: o.caseId, patch: { title: caseTitle } })
  const names = { folder: `Spec ${t} folder ${stamp}`, run: `Spec ${t} run ${stamp}`, plan: `Spec ${t} plan ${stamp}`, defect: `Spec ${t} defect ${stamp}`, value: `Spec ${t} value ${stamp}` }
  await pool.query('UPDATE folders SET name = ? WHERE id = ?', [names.folder, o.folderId])
  await pool.query('UPDATE test_runs SET title = ? WHERE id = ?', [names.run, o.runId])
  await pool.query('UPDATE test_plans SET title = ? WHERE id = ?', [names.plan, o.planId])
  await pool.query('UPDATE defects SET title = ? WHERE id = ?', [names.defect, o.defectId])
  await pool.query('INSERT INTO custom_field_project_assignments (id, field_id, project_id, active) VALUES (?, ?, ?, 1)', [createId(), o.fieldId, projectId])
  await pool.query('INSERT INTO case_custom_field_values (id, case_id, field_id, value_text) VALUES (?, ?, ?, ?)', [createId(), o.caseId, o.fieldId, names.value])
  const { case_ref: caseKey } = await one<{ case_ref: string }>(pool, 'SELECT case_ref FROM test_cases WHERE id = ?', [o.caseId])
  const versionNo = Number((await one<{ v: number }>(pool, 'SELECT MAX(version_no) v FROM case_versions WHERE case_id = ?', [o.caseId])).v ?? 1)

  const runAuto = (await svc.runs.createRun({ projectId, createdBy: actorId, name: `Spec ${t} automated run`, caseIds: [o.caseId] })).id
  await pool.query("UPDATE test_runs SET is_automated = 1, automation_source = 'ci' WHERE id = ?", [runAuto])

  const requirement = createId()
  await pool.query('INSERT INTO requirements (id, requirement_ref, project_id, title) VALUES (?, ?, ?, ?)', [requirement, `REQ-SPEC${t}`, projectId, `Spec ${t} requirement`])
  const milestone = (await svc.milestones.createMilestone({ actorId, projectId, title: `Spec ${t} milestone` })).id
  // PRJA-4345: a CSV milestone report that finished and expired (no file), straight to the database: no job, no S3.
  const milestoneReport = createId()
  await pool.query(
    `INSERT INTO milestone_reports (id, org_id, project_id, milestone_id, milestone_ref, milestone_title, actor_id, format, status, config, run_count, file_name, finished_at, expires_at)
     SELECT ?, ?, ?, m.id, m.milestone_ref, LEFT(m.title, 255), ?, 'csv', 'succeeded', '{}', 1, ?, NOW() - INTERVAL 8 DAY, NOW() - INTERVAL 1 DAY FROM milestones m WHERE m.id = ?`,
    [milestoneReport, o.orgId, projectId, actorId, `SPEC${t}-MS-1-milestone-report-2026-11-01.csv`, milestone],
  )
  const filter = (await svc.filters.createSavedFilter({ actorId, projectId, viewContext: 'cases' as never, name: `Spec ${t} filter`, filterState: {} })).id
  const schedule = (await svc.schedules.createScheduledRun({
    actorId, projectId, testPlanId: o.planId, name: `Spec ${t} schedule`, cadence: 'daily' as never, nextFireAt: new Date('2099-01-01T09:00:00Z'), active: false,
  })).id
  const share = (await svc.shares.createReportShare({ actorId, projectId, title: `Spec ${t} share`, scopeType: 'project', rangeRuns: 5, compare: false })).id
  // A shared saved report (N-BUG-30); not `report`, which is an import report.
  const savedReport = (await svc.savedReports.createSavedReport({ actorId, projectId, name: `Spec ${t} saved report ${stamp}`, scopeType: 'project', rangeRuns: 5, compare: false, isShared: true })).id
  const preset = (await svc.presets.createPreset({ actorId, projectId, name: `Spec ${t} preset`, order: ['summary'], hidden: [], grid: [] })).id
  const comment = (await svc.comments.addRunCaseComment({ actorId, projectId, testRunId: o.runId, testRunCaseId: o.runCaseId, content: `Spec ${t} comment` })).id
  const { defect_ref: defectRef } = await one<{ defect_ref: string }>(pool, 'SELECT defect_ref FROM defects WHERE id = ?', [o.defectId])
  const link = (await svc.defects.linkDefect({ actorId, projectId, testRunId: o.runId, testRunCaseId: o.runCaseId, defectRef, defectId: o.defectId })).id
  const stepSnapshot = createId()
  await pool.query('INSERT INTO run_case_step_snapshots (id, test_run_case_id, position, action) VALUES (?, ?, 1, ?)', [stepSnapshot, o.runCaseId, `Spec ${t} step`])
  // Finished jobs, so no drain ever claims them.
  const job = createId()
  const orphanJob = createId()
  await pool.query(
    `INSERT INTO bulk_jobs (id, project_id, actor_id, job_type, payload, status, finished_at) VALUES
       (?, ?, ?, 'bulk_cases', '{}', 'succeeded', NOW()), (?, ?, NULL, 'bulk_cases', '{}', 'succeeded', NOW())`,
    [job, projectId, actorId, orphanJob, projectId],
  )
  const report = createId()
  await pool.query("INSERT INTO import_reports (id, import_session_id, project_id, actor_id, outcome) VALUES (?, ?, ?, ?, 'success')", [report, createId(), projectId, actorId])
  const notification = createId()
  await pool.query("INSERT INTO notifications (id, user_id, project_id, type, title, payload) VALUES (?, ?, ?, 'job_succeeded', ?, '{}')", [notification, actorId, projectId, `Spec ${t} notification`])
  const jira = (await svc.jira.upsertAdminJiraIntegration({
    actorId, name: `Spec ${t} Jira ${stamp}`, active: false, readOnly: true, jiraSiteUrl: `https://spec-${t.toLowerCase()}.example.invalid`,
    authMethod: 'api_token' as never, jiraEmail: `spec-${t.toLowerCase()}@example.test`, apiToken: `spec-${t.toLowerCase()}-token`, projectScopes: [],
  })).id
  // An org's override of one template; made only where the org has none of its own for that key (A's stays as it was).
  const templateKey = 'auth.account_disabled'
  const templateSubject = `Spec ${t} subject ${stamp}`
  const hadTemplate = await one<{ id: string } | undefined>(pool, 'SELECT id FROM email_template_overrides WHERE org_id = ? AND template_key = ?', [o.orgId, templateKey])
  if (!hadTemplate) await svc.templates.updateEmailTemplateOverride({ actorId, templateKey, customSubject: templateSubject, customBody: null })
  // N-WI-22: a support ticket the org's Editor reported (its Administrator reads it as an org viewer), with one link.
  const ticketSummary = `Spec ${t} ticket ${stamp}`
  const supportTicket = (await svc.support.createTicket({
    actorId: o.editorId, summary: ticketSummary, description: `Spec ${t} ticket body`, kind: 'problem', urgency: 'slows',
  })).id
  // Its create queued support emails (N-WI-22 task-03). Drop them now: any request that kicks the mail drain (A's
  // included) would otherwise send B's mail mid-run and move B's fingerprint. (The staff copies also go to every
  // Super Admin of every org; that exposure is raised in the support-tickets-model QA report, not hidden by this.)
  await pool.query("DELETE FROM email_messages WHERE related_entity_type = 'support_ticket' AND related_entity_id = ?", [supportTicket])
  const supportLink = createId()
  await pool.query(
    "INSERT INTO support_links (id, ticket_id, kind, target_type, target_key, relation) VALUES (?, ?, 'jira', 'jira_issue', ?, 'related')",
    [supportLink, supportTicket, `SPEC${t}-1`],
  )

  const ids = {
    orgB: o.orgId, adminB: o.adminId, editorB: o.editorId, projectB: projectId, slugB: slug, nameB: name, projectB2: project2, slugB2: slug2,
    folderB: o.folderId, caseB: o.caseId, caseKeyB: caseKey, attachmentB: o.attachmentId, planB: o.planId, runB: o.runId, runCaseB: o.runCaseId,
    runAutoB: runAuto, defectB: o.defectId, apiKeyB: o.apiKeyId, fieldB: o.fieldId, roleB: role, roleNameB: roleName, requirementB: requirement,
    milestoneB: milestone, milestoneReportB: milestoneReport, filterB: filter, scheduleB: schedule, shareB: share, savedReportB: savedReport, presetB: preset, commentB: comment, linkB: link,
    stepSnapshotB: stepSnapshot, jobB: job, reportB: report, notificationB: notification, jiraB: jira, templateKeyB: templateKey,
    templateSubjectB: templateSubject, versionNoB: versionNo, supportTicketB: supportTicket, supportLinkB: supportLink, stamp,
  }

  const orgRow = await one<{ name: string }>(pool, 'SELECT name FROM organisations WHERE id = ?', [o.orgId])
  const emails = t === 'B' ? ((await pool.query('SELECT email FROM users WHERE org_id = ?', [o.orgId]))[0] as Array<{ email: string }>).map((r) => r.email) : []
  const markers = [
    ...new Set([
      ...(t === 'B' ? [o.orgId, orgRow.name, name, 'b.smtp.test'] : []),
      o.adminId, o.editorId, projectId, project2, o.folderId, o.caseId, o.attachmentId, o.planId, o.runId, o.runCaseId, runAuto, o.defectId,
      o.apiKeyId, o.fieldId, role, requirement, milestone, milestoneReport, filter, schedule, share, savedReport, preset, comment, link, stepSnapshot, job, orphanJob,
      report, notification, jira, roleName, slug2, caseTitle, supportTicket, supportLink, ticketSummary, ...Object.values(names), ...(hadTemplate ? [] : [templateSubject]),
      ...o.otherIds, ...emails,
    ]),
  ]

  async function cleanup() {
    // The ticket's create queued support emails (N-WI-22); they go with it.
    await pool.query("DELETE FROM email_messages WHERE related_entity_type = 'support_ticket' AND related_entity_id = ?", [supportTicket])
    await pool.query('DELETE FROM support_tickets WHERE id = ?', [supportTicket])
    for (const p of [projectId, project2]) {
      await pool.query('DELETE FROM scheduled_runs WHERE project_id = ?', [p])
      await pool.query('DELETE FROM jira_integration_project_scopes WHERE project_id = ?', [p]).catch(() => undefined)
      await pool.query('DELETE FROM import_reports WHERE project_id = ?', [p])
      await pool.query('DELETE FROM bulk_jobs WHERE project_id = ?', [p])
      await pool.query('DELETE FROM notifications WHERE project_id = ?', [p])
      await pool.query('DELETE FROM report_shares WHERE project_id = ?', [p])
      await pool.query('DELETE FROM saved_reports WHERE project_id = ?', [p])
    }
    if (t === 'A') {
      // Org A keeps its own data: remove only what this fixture made there.
      await pool.query('DELETE FROM jira_integrations WHERE id = ?', [jira])
      if (!hadTemplate) await pool.query('DELETE FROM email_template_overrides WHERE org_id = ? AND template_key = ?', [o.orgId, templateKey])
      await pool.query('DELETE FROM case_custom_field_values WHERE field_id = ?', [o.fieldId])
      await pool.query('DELETE FROM custom_field_project_assignments WHERE field_id = ?', [o.fieldId])
      await pool.query('DELETE FROM custom_field_definitions WHERE id = ?', [o.fieldId])
      await pool.query('DELETE FROM api_keys WHERE id = ?', [o.apiKeyId])
      await pool.query('DELETE FROM role_definitions WHERE id = ?', [role])
    }
  }

  return { ids, orphanJob, markers, cleanup }
}
