/**
 * A second organisation for cross-org specs (WI-109 task-09). On top of the seed org (A, Testlane Development Organisation) it creates org B through `createOrganisation`, with an Administrator, an Editor, one
 * project holding a folder, a case with an attachment, a plan, a run with a result, a defect, one
 * API key, one custom field and a `mail_settings` row, and returns every id. `cleanup()` removes all
 * of it, so the disposable database is left as it was.
 *
 * Only for disposable databases (the specs that use it call `skipUnlessDisposable` first).
 */

import type mysql from 'mysql2/promise'
import { SEED_ADMIN_ID } from './disposable-db'
import { createId } from '../utils/id'

export interface TwoOrgs {
  orgB: string
  adminB: string
  editorB: string
  superAdminB: string
  projectB: string
  folderB: string
  caseB: string
  attachmentB: string
  planB: string
  runB: string
  runCaseB: string
  defectB: string
  apiKeyB: string
  fieldB: string
  roleBAdministrator: string
  roleBEditor: string
  cleanup: () => Promise<void>
}

export async function createTwoOrgs(pool: mysql.Pool): Promise<TwoOrgs> {
  const stamp = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`
  const orgs = await import('../../services/OrganisationService')
  const projectsSvc = await import('../../services/ProjectService')
  const cases = await import('../../services/TestCaseService')
  const plans = await import('../../services/TestPlanService')
  const runs = await import('../../services/TestRunService')
  const execution = await import('../../services/ExecutionService')
  const defects = await import('../../services/DefectService')
  const admin = await import('../../services/AdminSettingsService')
  const fields = await import('../../services/CustomFieldService')
  const mail = await import('../../services/AdminMailSettingsService')

  const orgB = (await orgs.createOrganisation({ actorId: SEED_ADMIN_ID, name: `Spec Org B ${stamp}`, slug: `spec-b-${stamp}` })).id
  const role = async (name: string) =>
    ((await pool.query('SELECT id FROM role_definitions WHERE org_id = ? AND name = ? AND is_built_in = 1', [orgB, name]))[0] as Array<{ id: string }>)[0].id
  const roleBAdministrator = await role('Administrator')
  const roleBEditor = await role('Editor')
  const adminB = createId()
  const editorB = createId()
  const superAdminB = createId()
  await pool.query(
    `INSERT INTO users (id, org_id, email, name, role_definition_id, is_active) VALUES
       (?, ?, ?, 'Spec B Admin', ?, 1), (?, ?, ?, 'Spec B Editor', ?, 1), (?, ?, ?, 'Spec B Super Admin', ?, 1)`,
    [
      adminB, orgB, `spec-b-admin-${stamp}@example.test`, roleBAdministrator,
      editorB, orgB, `spec-b-editor-${stamp}@example.test`, roleBEditor,
      superAdminB, orgB, `spec-b-sa-${stamp}@example.test`, await role('Super Admin'),
    ],
  )

  const projectB = (await projectsSvc.createProject({ actorId: adminB, slug: 'dp', name: `Spec B DP ${stamp}` })).id
  await pool.query('INSERT INTO project_roles (id, project_id, user_id, role_definition_id) VALUES (?, ?, ?, ?)', [createId(), projectB, editorB, roleBEditor])
  const folderB = (await cases.createFolder({ actorId: adminB, projectId: projectB, name: 'Spec B folder' })).id
  const caseB = (await cases.createCase({ actorId: adminB, projectId: projectB, folderId: folderB, title: 'Spec B case' })).id
  const attachmentB = createId()
  await pool.query(
    `INSERT INTO attachments_metadata (id, org_id, project_id, entity_type, entity_id, filename, content_type, size_bytes, uploaded_by, uploaded_at, is_deleted, content_base64)
     VALUES (?, ?, ?, 'test_case', ?, 'spec-b.txt', 'text/plain', 6, ?, NOW(), 0, ?)`,
    [attachmentB, orgB, projectB, caseB, adminB, Buffer.from('spec b').toString('base64')],
  )
  const planB = (await plans.createPlan({ actorId: adminB, projectId: projectB, title: 'Spec B plan', caseIds: [caseB] })).id
  const created = await runs.createRun({ projectId: projectB, createdBy: adminB, name: 'Spec B run', caseIds: [caseB] })
  const runB = created.id
  const runCaseB = ((await pool.query('SELECT id FROM test_run_cases WHERE test_run_id = ?', [runB]))[0] as Array<{ id: string }>)[0].id
  await execution.updateCaseResult({ projectId: projectB, testRunId: runB, testRunCaseId: runCaseB, actorId: adminB, status: 'pass' })
  const defectB = (await defects.createDefect({ actorId: adminB, projectId: projectB, title: 'Spec B defect' })).id
  const apiKeyB = (await admin.createApiKey({ actorId: adminB, name: `Spec B key ${stamp}`, userId: adminB })).id
  const fieldB = (await fields.createFieldDefinition({ actorId: adminB, name: `Spec B field ${stamp}`, type: 'Text' })).id
  // Only a Super Admin saves mail settings (BUG-286).
  await mail.updateAdminMailSettings({ actorId: superAdminB, patch: { host: 'b.smtp.test', port: 25, enabled: true } })

  async function cleanup() {
    const { clearOrgData } = await import('../seed/clear')
    const { db } = await import('../index')
    await pool.query('UPDATE users SET active_org_id = NULL WHERE active_org_id = ?', [orgB])
    for (const table of ['mail_settings', 'email_template_overrides', 'jira_integrations', 'email_messages']) {
      await pool.query(`DELETE FROM ${table} WHERE org_id = ?`, [orgB]).catch(() => undefined)
    }
    await pool.query('DELETE FROM attachments_metadata WHERE org_id = ?', [orgB])
    await pool.query('DELETE FROM bulk_jobs WHERE project_id = ?', [projectB])
    await pool.query('DELETE FROM report_shares WHERE project_id = ?', [projectB])
    await pool.query('DELETE FROM saved_reports WHERE project_id = ?', [projectB])
    await clearOrgData(db as never, orgB)
  }

  return {
    orgB, adminB, editorB, superAdminB, projectB, folderB, caseB, attachmentB, planB, runB, runCaseB,
    defectB, apiKeyB, fieldB, roleBAdministrator, roleBEditor, cleanup,
  }
}
