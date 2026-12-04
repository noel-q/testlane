/**
 * Run assignees come from the project's org (WI-109 task-08): another org's user is refused on
 * all three paths (create run, set run assignees, bulk assign run cases); a member of the org and
 * a Super Admin from another home org are accepted.
 * Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts).
 * Uses DP's first active run with cases (restored afterwards).
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/run-assignees-org.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createId } from '../src/utils/id'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

const DP = '01SEED00000000000000000016'
const SEED_EDITOR_ID = '01SEED00000000000000000006' // Owen, a DP member

describe('run assignees in the project org', { skip }, () => {
  let runs: typeof import('./TestRunService')
  let orgs: typeof import('./OrganisationService')
  const stamp = Date.now().toString(36)
  let otherOrg = ''
  const otherUser = createId()
  const otherSuperAdmin = createId()
  const superAdminMembership = createId()
  let runId = ''
  let runCaseId = ''
  let assigneesBefore: string[] = []
  let caseAssigneeBefore: string | null = null

  async function rows<T>(query: string, params: unknown[]): Promise<T[]> {
    const [result] = await pool!.query(query, params)
    return result as T[]
  }
  const invalid = (err: unknown) => (err as { code?: string }).code === 'INVALID_ASSIGNEES'

  before(async () => {
    runs = await import('./TestRunService')
    orgs = await import('./OrganisationService')
    otherOrg = (await orgs.createOrganisation({ actorId: SEED_ADMIN_ID, name: 'Spec Assignee Org', slug: `spec-assign-${stamp}` })).id
    const role = async (name: string) =>
      (await rows<{ id: string }>('SELECT id FROM role_definitions WHERE org_id = ? AND name = ?', [otherOrg, name]))[0].id
    await pool!.query(
      "INSERT INTO users (id, org_id, email, name, role_definition_id, is_active) VALUES (?, ?, ?, 'Spec other-org user', ?, 1), (?, ?, ?, 'Spec other-org Super Admin', ?, 1)",
      [otherUser, otherOrg, `spec-assign-user-${stamp}@example.test`, await role('Editor'),
        otherSuperAdmin, otherOrg, `spec-assign-sa-${stamp}@example.test`, await role('Super Admin')],
    )
    // The bulk path also requires project membership.
    const [viewer] = await rows<{ id: string }>("SELECT id FROM role_definitions WHERE org_id = '01SEED00000000000000000001' AND name = 'Viewer'", [])
    await pool!.query('INSERT INTO project_roles (id, project_id, user_id, role_definition_id) VALUES (?, ?, ?, ?)', [superAdminMembership, DP, otherSuperAdmin, viewer.id])
    const [run] = await rows<{ id: string }>(
      "SELECT tr.id FROM test_runs tr WHERE tr.project_id = ? AND tr.status = 'active' AND EXISTS (SELECT 1 FROM test_run_cases trc WHERE trc.test_run_id = tr.id) ORDER BY tr.run_ref LIMIT 1",
      [DP],
    )
    runId = run.id
    assigneesBefore = (await rows<{ user_id: string }>('SELECT user_id FROM run_assignees WHERE test_run_id = ?', [runId])).map((r) => r.user_id)
    const [rc] = await rows<{ id: string; assigned_to: string | null }>('SELECT id, assigned_to FROM test_run_cases WHERE test_run_id = ? LIMIT 1', [runId])
    runCaseId = rc.id
    caseAssigneeBefore = rc.assigned_to
  })

  after(async () => {
    try {
      if (runId) {
        await runs.setRunAssignees({ actorId: SEED_ADMIN_ID, projectId: DP, runId, assigneeIds: assigneesBefore })
        await pool!.query('UPDATE test_run_cases SET assigned_to = ? WHERE id = ?', [caseAssigneeBefore, runCaseId])
      }
    } finally {
      // Always runs, so a failed setup never leaves the org behind or the pool open.
      await pool!.query('DELETE FROM project_roles WHERE id = ?', [superAdminMembership])
      await pool!.query('DELETE FROM users WHERE id IN (?)', [[otherUser, otherSuperAdmin]])
      await pool!.query('DELETE FROM audit_log WHERE org_id = ?', [otherOrg])
      await pool!.query('DELETE FROM role_definitions WHERE org_id = ?', [otherOrg])
      await pool!.query('DELETE FROM organisations WHERE id = ?', [otherOrg])
      await pool?.end()
    }
  })

  it("refuses another org's user on all three paths and writes nothing", async () => {
    const [{ n: runsBefore }] = await rows<{ n: number }>('SELECT COUNT(*) n FROM test_runs WHERE project_id = ?', [DP])
    const [someCase] = await rows<{ id: string }>('SELECT id FROM test_cases WHERE project_id = ? AND is_archived = 0 AND recycled_at IS NULL LIMIT 1', [DP])
    await assert.rejects(
      () => runs.createRun({ projectId: DP, createdBy: SEED_ADMIN_ID, name: 'Spec cross-org', caseIds: [someCase.id], assigneeIds: [otherUser] }),
      invalid,
    )
    const [{ n: runsAfter }] = await rows<{ n: number }>('SELECT COUNT(*) n FROM test_runs WHERE project_id = ?', [DP])
    assert.equal(Number(runsAfter), Number(runsBefore))

    await assert.rejects(() => runs.setRunAssignees({ actorId: SEED_ADMIN_ID, projectId: DP, runId, assigneeIds: [otherUser] }), invalid)
    const after = (await rows<{ user_id: string }>('SELECT user_id FROM run_assignees WHERE test_run_id = ?', [runId])).map((r) => r.user_id)
    assert.deepEqual(after.sort(), [...assigneesBefore].sort())

    await assert.rejects(
      () => runs.bulkAssignRunCases({ actorId: SEED_ADMIN_ID, projectId: DP, runId, testRunCaseIds: [runCaseId], assignedTo: otherUser }),
      invalid,
    )
    const [rc] = await rows<{ assigned_to: string | null }>('SELECT assigned_to FROM test_run_cases WHERE id = ?', [runCaseId])
    assert.equal(rc.assigned_to, caseAssigneeBefore)
  })

  it("accepts the org's member and a Super Admin from another home org", async () => {
    const set = await runs.setRunAssignees({ actorId: SEED_ADMIN_ID, projectId: DP, runId, assigneeIds: [SEED_EDITOR_ID, otherSuperAdmin] })
    assert.deepEqual(set.assignees.map((a) => a.userId).sort(), [SEED_EDITOR_ID, otherSuperAdmin].sort())
    await runs.bulkAssignRunCases({ actorId: SEED_ADMIN_ID, projectId: DP, runId, testRunCaseIds: [runCaseId], assignedTo: otherSuperAdmin })
    const [rc] = await rows<{ assigned_to: string | null }>('SELECT assigned_to FROM test_run_cases WHERE id = ?', [runCaseId])
    assert.equal(rc.assigned_to, otherSuperAdmin)
    await runs.bulkAssignRunCases({ actorId: SEED_ADMIN_ID, projectId: DP, runId, testRunCaseIds: [runCaseId], assignedTo: SEED_EDITOR_ID })
  })
})
