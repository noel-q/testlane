/**
 * Run policies (WI-134): the organisation's two policies are stored, audited and set only by its admins;
 * unset reads as Unlimited. Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts).
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/run-policies.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { readOrgRunPolicies } from '../src/runs/run-policy'
import { createId } from '../src/utils/id'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

// Seed users: SEED_ADMIN_ID is a Super Admin (level 0); this one (grace.holloway) is the seed org's Administrator.
const SEED_ADMINISTRATOR_ID = '01SEED00000000000000000020'

describe('run policies', { skip }, () => {
  let orgs: typeof import('./OrganisationService')
  const stamp = Date.now().toString(36)
  let otherOrgId = ''
  let seedSettingsBefore: unknown = null
  const startedAt = new Date(Date.now() - 1000)

  async function rows<T>(query: string, params: unknown[]): Promise<T[]> {
    const [result] = await pool!.query(query, params)
    return result as T[]
  }
  async function rejects(fn: () => Promise<unknown>, code: string) {
    await assert.rejects(fn, (err: unknown) => (err as { code?: string }).code === code)
  }

  before(async () => {
    orgs = await import('./OrganisationService')
    const [seed] = await rows<{ settings: unknown }>('SELECT settings FROM organisations WHERE id = ?', [SEED_ORG_ID])
    seedSettingsBefore = seed?.settings ?? null
    otherOrgId = (await orgs.createOrganisation({ actorId: SEED_ADMIN_ID, name: 'Spec Policy Org', slug: `spec-pol-${stamp}` })).id
  })

  after(async () => {
    await pool!.query('UPDATE organisations SET settings = ? WHERE id = ?', [
      seedSettingsBefore === null ? null : JSON.stringify(seedSettingsBefore),
      SEED_ORG_ID,
    ])
    await pool!.query(
      "DELETE FROM audit_log WHERE org_id = ? AND action = 'organisation.settings_updated' AND created_at >= ?",
      [SEED_ORG_ID, startedAt],
    )
    if (otherOrgId) {
      await pool!.query('DELETE FROM audit_log WHERE org_id = ?', [otherOrgId])
      await pool!.query('DELETE FROM role_definitions WHERE org_id = ?', [otherOrgId])
      await pool!.query('DELETE FROM organisations WHERE id = ?', [otherOrgId])
    }
    // The pool is shared with the next suite, which closes it.
  })

  it('unset settings read as Unlimited for every policy', () => {
    const unlimited = { allowReopeningTestRuns: 'unlimited', allowEditingTestResults: 'unlimited', allowReopeningMilestones: 'unlimited' }
    assert.deepEqual(readOrgRunPolicies(null), unlimited)
    assert.deepEqual(readOrgRunPolicies({ allowReopeningTestRuns: 'sometimes' }), unlimited)
  })

  it('a new org lists every policy as Unlimited (settings NULL)', async () => {
    const [row] = await rows<{ settings: unknown }>('SELECT settings FROM organisations WHERE id = ?', [otherOrgId])
    assert.equal(row.settings, null)
    const listed = (await orgs.listOrganisations(SEED_ADMIN_ID)).find((o) => o.id === otherOrgId)
    assert.deepEqual(listed?.runPolicies, {
      allowReopeningTestRuns: 'unlimited',
      allowEditingTestResults: 'unlimited',
      allowReopeningMilestones: 'unlimited',
    })
  })

  it('an Administrator sets their own org policies: row written, other keys kept, one audit row', async () => {
    await pool!.query('UPDATE organisations SET settings = ? WHERE id = ?', [JSON.stringify({ keepMe: 'yes' }), SEED_ORG_ID])
    const updated = await orgs.updateOrganisation({
      actorId: SEED_ADMINISTRATOR_ID,
      orgId: SEED_ORG_ID,
      runPolicies: { allowReopeningTestRuns: 'never' },
    })
    assert.deepEqual(updated.runPolicies, {
      allowReopeningTestRuns: 'never',
      allowEditingTestResults: 'unlimited',
      allowReopeningMilestones: 'unlimited',
    })
    const [row] = await rows<{ settings: Record<string, string> }>('SELECT settings FROM organisations WHERE id = ?', [SEED_ORG_ID])
    assert.deepEqual(row.settings, { keepMe: 'yes', allowReopeningTestRuns: 'never' })
    const audit = await rows<{ actor_id: string; old_value: unknown; new_value: unknown }>(
      "SELECT actor_id, old_value, new_value FROM audit_log WHERE org_id = ? AND action = 'organisation.settings_updated' AND created_at >= ?",
      [SEED_ORG_ID, startedAt],
    )
    assert.equal(audit.length, 1)
    assert.equal(audit[0].actor_id, SEED_ADMINISTRATOR_ID)
    assert.deepEqual(audit[0].old_value, { settings: { keepMe: 'yes' } })
    assert.deepEqual(audit[0].new_value, { settings: { keepMe: 'yes', allowReopeningTestRuns: 'never' } })
    // The same value again changes nothing and records nothing.
    await orgs.updateOrganisation({ actorId: SEED_ADMINISTRATOR_ID, orgId: SEED_ORG_ID, runPolicies: { allowReopeningTestRuns: 'never' } })
    const again = await rows<{ n: number }>(
      "SELECT COUNT(*) n FROM audit_log WHERE org_id = ? AND action = 'organisation.settings_updated' AND created_at >= ?",
      [SEED_ORG_ID, startedAt],
    )
    assert.equal(Number(again[0].n), 1)
  })

  it("an Administrator can't set another org's policies; a Super Admin can", async () => {
    await rejects(
      () => orgs.updateOrganisation({ actorId: SEED_ADMINISTRATOR_ID, orgId: otherOrgId, runPolicies: { allowEditingTestResults: 'never' } }),
      'INSUFFICIENT_PERMISSIONS',
    )
    const bySuper = await orgs.updateOrganisation({
      actorId: SEED_ADMIN_ID,
      orgId: otherOrgId,
      runPolicies: { allowEditingTestResults: 'admins_only' },
    })
    assert.equal(bySuper.runPolicies.allowEditingTestResults, 'admins_only')
  })

  it('a bad value or key is refused and writes nothing', async () => {
    const [before] = await rows<{ settings: unknown }>('SELECT settings FROM organisations WHERE id = ?', [otherOrgId])
    await rejects(
      () =>
        orgs.updateOrganisation({
          actorId: SEED_ADMIN_ID,
          orgId: otherOrgId,
          runPolicies: { allowEditingTestResults: 'sometimes' as never },
        }),
      'INVALID_INPUT',
    )
    await rejects(
      () =>
        orgs.updateOrganisation({
          actorId: SEED_ADMIN_ID,
          orgId: otherOrgId,
          runPolicies: { allowReopeningSomething: 'never' } as never,
        }),
      'INVALID_INPUT',
    )
    const [afterRow] = await rows<{ settings: unknown }>('SELECT settings FROM organisations WHERE id = ?', [otherOrgId])
    assert.deepEqual(afterRow.settings, before.settings)
  })

  it('N-WI-21 task-02: the org update accepts allowReopeningMilestones', async () => {
    const updated = await orgs.updateOrganisation({ actorId: SEED_ADMIN_ID, orgId: otherOrgId, runPolicies: { allowReopeningMilestones: 'never' } })
    assert.equal(updated.runPolicies.allowReopeningMilestones, 'never')
  })
})

// Task-02: resolving a project's policies and enforcing them on re-open and on recorded results.
const DP = '01SEED00000000000000000016'
const SEED_EDITOR_ID = '01SEED00000000000000000006' // Owen, Editor on DP

describe('run policies enforced', { skip }, () => {
  let runs: typeof import('./TestRunService')
  let exec: typeof import('./ExecutionService')
  let bulk: typeof import('./ImportBulkService')
  let policy: typeof import('../src/runs/run-policy')
  const stamp = Date.now().toString(36)
  const projectAdminId = createId()
  const projectAdminRole = createId()
  // A built-in Editor lacks Edit test runs, so it never reaches the re-open policy; this custom role (level 3, Editor's
  // permissions plus testRuns.edit) is the non-admin who can re-open where the policy allows.
  const runEditorRoleDef = createId()
  const runEditorId = createId()
  const runEditorMembership = createId()
  let orgSettingsBefore: unknown = null
  let dpSettingsBefore: unknown = null
  let runId = ''
  let caseA = ''
  let caseB = ''
  let stepOfB = ''
  // BUG-356: a second run of the same two cases, for the import tests.
  let importRunId = ''
  let impA = ''
  let impB = ''
  let stepOfImpB = ''

  async function rows<T>(query: string, params: unknown[]): Promise<T[]> {
    const [result] = await pool!.query(query, params)
    return result as T[]
  }
  async function rejects(fn: () => Promise<unknown>, code: string) {
    await assert.rejects(fn, (err: unknown) => (err as { code?: string }).code === code)
  }
  const json = (v: unknown) => (v === null ? null : JSON.stringify(v))
  async function setOrg(settings: Record<string, string> | null) {
    await pool!.query('UPDATE organisations SET settings = ? WHERE id = ?', [json(settings), SEED_ORG_ID])
  }
  async function setDp(settings: Record<string, string> | null) {
    await pool!.query('UPDATE projects SET settings = ? WHERE id = ?', [json(settings), DP])
  }
  async function runStatus() {
    return (await rows<{ status: string }>('SELECT status FROM test_runs WHERE id = ?', [runId]))[0].status
  }
  const seal = () => runs.updateRun({ projectId: DP, runId, actorId: SEED_ADMIN_ID, status: 'sealed' })
  const reopen = (actorId: string) => runs.updateRun({ projectId: DP, runId, actorId, status: 'active' })
  const caseResult = (actorId: string, testRunCaseId: string, status: string, comment?: string) =>
    exec.updateCaseResult({ projectId: DP, testRunId: runId, testRunCaseId, actorId, status: status as never, comment })
  const stepResult = (actorId: string, status: string) =>
    exec.updateStepResult({ projectId: DP, testRunId: runId, testRunCaseId: caseB, stepSnapshotId: stepOfB, actorId, status: status as never })

  before(async () => {
    runs = await import('./TestRunService')
    exec = await import('./ExecutionService')
    bulk = await import('./ImportBulkService')
    policy = await import('../src/runs/run-policy')
    orgSettingsBefore = (await rows<{ settings: unknown }>('SELECT settings FROM organisations WHERE id = ?', [SEED_ORG_ID]))[0].settings
    dpSettingsBefore = (await rows<{ settings: unknown }>('SELECT settings FROM projects WHERE id = ?', [DP]))[0].settings
    // A Project Administrator by project role only (org role Editor).
    const role = async (name: string) =>
      (await rows<{ id: string }>('SELECT id FROM role_definitions WHERE org_id = ? AND name = ?', [SEED_ORG_ID, name]))[0].id
    await pool!.query(
      "INSERT INTO users (id, org_id, email, name, role_definition_id, is_active) VALUES (?, ?, ?, 'Spec policy PA', ?, 1)",
      [projectAdminId, SEED_ORG_ID, `spec-policy-pa-${stamp}@example.test`, await role('Editor')],
    )
    await pool!.query('INSERT INTO project_roles (id, project_id, user_id, role_definition_id) VALUES (?, ?, ?, ?)', [
      projectAdminRole, DP, projectAdminId, await role('Project Administrator'),
    ])
    const [editor] = await rows<{ permissions: Record<string, boolean> }>(
      "SELECT permissions FROM role_definitions WHERE org_id = ? AND name = 'Editor'",
      [SEED_ORG_ID],
    )
    await pool!.query(
      'INSERT INTO role_definitions (id, org_id, name, description, is_project_level, is_built_in, permissions, level) VALUES (?, ?, ?, NULL, 1, 0, ?, 3)',
      [runEditorRoleDef, SEED_ORG_ID, `Spec Run Editor ${stamp}`, JSON.stringify({ ...editor.permissions, 'testRuns.edit': true })],
    )
    await pool!.query(
      "INSERT INTO users (id, org_id, email, name, role_definition_id, is_active) VALUES (?, ?, ?, 'Spec policy run editor', ?, 1)",
      [runEditorId, SEED_ORG_ID, `spec-policy-re-${stamp}@example.test`, await role('Editor')],
    )
    await pool!.query('INSERT INTO project_roles (id, project_id, user_id, role_definition_id) VALUES (?, ?, ?, ?)', [
      runEditorMembership, DP, runEditorId, runEditorRoleDef,
    ])
    const [withSteps] = await rows<{ id: string }>(
      'SELECT tc.id FROM test_cases tc WHERE tc.project_id = ? AND tc.is_archived = 0 AND tc.recycled_at IS NULL AND EXISTS (SELECT 1 FROM test_case_steps s WHERE s.test_case_id = tc.id) LIMIT 1',
      [DP],
    )
    const [other] = await rows<{ id: string }>(
      'SELECT tc.id FROM test_cases tc WHERE tc.project_id = ? AND tc.is_archived = 0 AND tc.recycled_at IS NULL AND tc.id <> ? LIMIT 1',
      [DP, withSteps.id],
    )
    runId = (await runs.createRun({ projectId: DP, createdBy: SEED_ADMIN_ID, name: `Spec run policies ${stamp}`, caseIds: [other.id, withSteps.id] })).id
    caseA = (await rows<{ id: string }>('SELECT id FROM test_run_cases WHERE test_run_id = ? AND test_case_id = ?', [runId, other.id]))[0].id
    caseB = (await rows<{ id: string }>('SELECT id FROM test_run_cases WHERE test_run_id = ? AND test_case_id = ?', [runId, withSteps.id]))[0].id
    stepOfB = (await rows<{ id: string }>('SELECT id FROM run_case_step_snapshots WHERE test_run_case_id = ? ORDER BY position LIMIT 1', [caseB]))[0].id
    importRunId = (await runs.createRun({ projectId: DP, createdBy: SEED_ADMIN_ID, name: `Spec import policies ${stamp}`, caseIds: [other.id, withSteps.id] })).id
    impA = (await rows<{ id: string }>('SELECT id FROM test_run_cases WHERE test_run_id = ? AND test_case_id = ?', [importRunId, other.id]))[0].id
    impB = (await rows<{ id: string }>('SELECT id FROM test_run_cases WHERE test_run_id = ? AND test_case_id = ?', [importRunId, withSteps.id]))[0].id
    stepOfImpB = (await rows<{ id: string }>('SELECT id FROM run_case_step_snapshots WHERE test_run_case_id = ? ORDER BY position LIMIT 1', [impB]))[0].id
  })

  after(async () => {
    try {
      await setOrg(orgSettingsBefore as Record<string, string> | null)
      await setDp(dpSettingsBefore as Record<string, string> | null)
      if (runId) {
        await pool!.query('DELETE FROM audit_log WHERE entity_id = ? OR (entity_type = ? AND JSON_EXTRACT(new_value, "$.runId") = ?)', [runId, 'run_case', runId])
        await pool!.query('DELETE FROM test_runs WHERE id = ?', [runId])
      }
      if (importRunId) {
        await pool!.query('DELETE FROM audit_log WHERE entity_id = ? OR (entity_type = ? AND JSON_EXTRACT(new_value, "$.runId") = ?)', [importRunId, 'run_case', importRunId])
        await pool!.query('DELETE FROM test_runs WHERE id = ?', [importRunId])
      }
    } finally {
      await pool!.query('DELETE FROM project_roles WHERE id IN (?)', [[projectAdminRole, runEditorMembership]])
      await pool!.query('DELETE FROM users WHERE id IN (?)', [[projectAdminId, runEditorId]])
      await pool!.query('DELETE FROM role_definitions WHERE id = ?', [runEditorRoleDef])
      await pool?.end()
    }
  })

  it('N-WI-21 task-02: reopening a milestone follows allowReopeningMilestones (admins only, never, inherit)', async () => {
    const ms = await import('./MilestoneService')
    const milestoneId = (await ms.createMilestone({ actorId: SEED_ADMIN_ID, projectId: DP, title: `Spec policy milestone ${stamp}` })).id
    const close = () => ms.closeMilestone({ actorId: SEED_ADMIN_ID, projectId: DP, milestoneId })
    const reopenAs = (actorId: string) => ms.reopenMilestone({ actorId, projectId: DP, milestoneId })
    try {
      await close()
      await setOrg(null)
      await setDp({ allowReopeningMilestones: 'admins_only' })
      // runEditorId: a non-admin (level 3) with Edit test runs; a built-in Editor lacks it and is refused before the policy.
      await rejects(() => reopenAs(runEditorId), 'MILESTONE_REOPEN_FORBIDDEN')
      assert.equal((await reopenAs(projectAdminId)).status, 'active')
      await close()
      await setDp({ allowReopeningMilestones: 'never' })
      await rejects(() => reopenAs(projectAdminId), 'MILESTONE_REOPEN_FORBIDDEN')
      await rejects(() => reopenAs(runEditorId), 'MILESTONE_REOPEN_FORBIDDEN')
      assert.equal((await reopenAs(SEED_ADMIN_ID)).status, 'active', 'a Super Admin is never bound')
      await close()
      await setDp({ allowReopeningMilestones: 'inherit' })
      assert.equal((await reopenAs(runEditorId)).status, 'active', 'inherit with no org value is Unlimited')
    } finally {
      await pool!.query('DELETE FROM audit_log WHERE entity_id = ?', [milestoneId])
      await pool!.query('DELETE FROM milestones WHERE id = ?', [milestoneId])
    }
  })

  it('a project resolves to its org value when it inherits, and to its own override otherwise', async () => {
    await setOrg({ allowReopeningTestRuns: 'never', allowEditingTestResults: 'admins_only' })
    await setDp({ allowReopeningTestRuns: 'inherit', allowEditingTestResults: 'unlimited' })
    const resolved = await policy.resolveRunPolicies(DP)
    assert.deepEqual(resolved.allowReopeningTestRuns, { effective: 'never', orgDefault: 'never', projectOverride: null })
    assert.deepEqual(resolved.allowEditingTestResults, { effective: 'unlimited', orgDefault: 'admins_only', projectOverride: 'unlimited' })
  })

  it('runPolicyAllows: Never only for a Super Admin, Admins only for level 2 and above', () => {
    const at = (value: 'unlimited' | 'never' | 'admins_only') => [0, 2, 3, null].map((lvl) => policy.runPolicyAllows(value, lvl))
    assert.deepEqual(at('unlimited'), [true, true, true, true])
    assert.deepEqual(at('never'), [true, false, false, false])
    assert.deepEqual(at('admins_only'), [true, true, false, false])
  })

  it('re-open: Never refuses an Administrator (nothing written) and lets a Super Admin through', async () => {
    await setDp(null)
    await setOrg({ allowReopeningTestRuns: 'never' })
    await seal()
    const [{ n: reopenedBefore }] = await rows<{ n: number }>("SELECT COUNT(*) n FROM audit_log WHERE entity_id = ? AND action = 'run.reopened'", [runId])
    await rejects(() => reopen(SEED_ADMINISTRATOR_ID), 'RUN_REOPEN_FORBIDDEN')
    assert.equal(await runStatus(), 'sealed')
    const [{ n: reopenedAfter }] = await rows<{ n: number }>("SELECT COUNT(*) n FROM audit_log WHERE entity_id = ? AND action = 'run.reopened'", [runId])
    assert.equal(Number(reopenedAfter), Number(reopenedBefore))
    await reopen(SEED_ADMIN_ID)
    assert.equal(await runStatus(), 'active')
  })

  it('re-open: a built-in Editor is refused by the permission before any policy', async () => {
    await setOrg(null)
    await seal()
    await assert.rejects(() => reopen(SEED_EDITOR_ID), (err: unknown) => (err as Error).name === 'InsufficientPermissionsError')
    await reopen(SEED_ADMIN_ID)
  })

  it('re-open: Admins only refuses a level-3 role with Edit test runs and lets a Project Administrator through', async () => {
    await setOrg({ allowReopeningTestRuns: 'admins_only' })
    await seal()
    await rejects(() => reopen(runEditorId), 'RUN_REOPEN_FORBIDDEN')
    await reopen(projectAdminId)
    assert.equal(await runStatus(), 'active')
  })

  it('re-open: a project override wins over the org value, both ways', async () => {
    await setOrg({ allowReopeningTestRuns: 'never' })
    await setDp({ allowReopeningTestRuns: 'unlimited' })
    await seal()
    await reopen(runEditorId)
    await setOrg({ allowReopeningTestRuns: 'unlimited' })
    await setDp({ allowReopeningTestRuns: 'never' })
    await seal()
    await rejects(() => reopen(runEditorId), 'RUN_REOPEN_FORBIDDEN')
    await setDp(null)
    await reopen(runEditorId)
    assert.equal(await runStatus(), 'active')
  })

  it('results under Never: a first result passes, changing it (or only its note) is refused', async () => {
    await setOrg({ allowEditingTestResults: 'never' })
    await caseResult(SEED_EDITOR_ID, caseA, 'pass')
    await rejects(() => caseResult(SEED_EDITOR_ID, caseA, 'fail'), 'RESULT_EDIT_FORBIDDEN')
    await rejects(() => caseResult(SEED_EDITOR_ID, caseA, 'pass', 'a new note'), 'RESULT_EDIT_FORBIDDEN')
    // BUG-468: a comment-only write (a note alone, no status) on a recorded result is refused the same way.
    await rejects(
      () => exec.updateCaseResult({ projectId: DP, testRunId: runId, testRunCaseId: caseA, actorId: SEED_EDITOR_ID, comment: 'only a note' }),
      'RESULT_EDIT_FORBIDDEN',
    )
    await stepResult(SEED_EDITOR_ID, 'pass')
    await rejects(() => stepResult(SEED_EDITOR_ID, 'fail'), 'RESULT_EDIT_FORBIDDEN')
  })

  it('results under Admins only: an Editor is refused, a Project Administrator changes it (audited)', async () => {
    await setOrg({ allowEditingTestResults: 'admins_only' })
    await rejects(() => caseResult(SEED_EDITOR_ID, caseA, 'fail'), 'RESULT_EDIT_FORBIDDEN')
    await caseResult(projectAdminId, caseA, 'fail')
    const [{ status }] = await rows<{ status: string }>('SELECT status FROM test_run_cases WHERE id = ?', [caseA])
    assert.equal(status, 'fail')
    await stepResult(projectAdminId, 'fail')
  })

  it('a closed run still refuses results with RUN_NOT_EXECUTABLE, whatever the policy', async () => {
    await setOrg({ allowEditingTestResults: 'unlimited' })
    await seal()
    await rejects(() => caseResult(SEED_EDITOR_ID, caseA, 'pass'), 'RUN_NOT_EXECUTABLE')
  })

  // BUG-356: import-supplied writes (executor and time) follow "Allow editing test results" on a recorded result.
  const NEVER_MESSAGE = "This project's run policy doesn't allow changing a recorded result."
  const importedAt = () => new Date(Date.now() - 60_000).toISOString()
  const importItem = (testRunCaseId: string, status: string, extra: Record<string, unknown> = {}) => ({
    testRunCaseId,
    status: status as never,
    executedAt: importedAt(),
    executedBy: SEED_EDITOR_ID,
    ...extra,
  })
  const importResults = (actorId: string, items: ReturnType<typeof importItem>[]) =>
    bulk.importResultsBulk({ actorId, projectId: DP, testRunId: importRunId, items })
  async function runCaseRow(id: string) {
    return (await rows<Record<string, unknown>>(
      'SELECT status, comment, executed_by, executed_at, duration_ms FROM test_run_cases WHERE id = ?',
      [id],
    ))[0]
  }
  async function stepRow() {
    return (await rows<Record<string, unknown>>(
      'SELECT status, executed_by, executed_at FROM run_step_results WHERE test_run_case_id = ? AND step_snapshot_id = ?',
      [impB, stepOfImpB],
    ))[0]
  }

  it("imports under Never: a first import passes; an Administrator's re-import onto it is refused per item, row unchanged", async () => {
    await setDp(null)
    await setOrg({ allowEditingTestResults: 'never' })
    const first = await importResults(SEED_ADMINISTRATOR_ID, [importItem(impA, 'pass', { comment: 'first import' })])
    assert.equal(first.items[0].status, 'updated')
    const recorded = await runCaseRow(impA)
    assert.equal(recorded.status, 'pass')
    const second = await importResults(SEED_ADMINISTRATOR_ID, [importItem(impA, 'fail', { comment: 'second import' })])
    assert.deepEqual(
      { status: second.items[0].status, code: second.items[0].code, message: second.items[0].message },
      { status: 'error', code: 'RESULT_EDIT_FORBIDDEN', message: NEVER_MESSAGE },
    )
    assert.equal(second.errors, 1)
    assert.deepEqual(await runCaseRow(impA), recorded)
  })

  it('imports under Never: an item whose case is Not run but whose step is recorded is refused whole', async () => {
    await setOrg({ allowEditingTestResults: 'never' })
    // A first step result is never a policy matter.
    await exec.updateStepResult({ projectId: DP, testRunId: importRunId, testRunCaseId: impB, stepSnapshotId: stepOfImpB, actorId: SEED_EDITOR_ID, status: 'pass' })
    const caseBefore = await runCaseRow(impB)
    const stepBefore = await stepRow()
    assert.equal(caseBefore.status, 'not_run')
    assert.equal(stepBefore.status, 'pass')
    const out = await importResults(SEED_ADMINISTRATOR_ID, [
      importItem(impB, 'fail', { stepResults: [{ stepSnapshotId: stepOfImpB, status: 'fail' }] }),
    ])
    assert.equal(out.items[0].status, 'error')
    assert.equal(out.items[0].code, 'RESULT_EDIT_FORBIDDEN')
    assert.deepEqual(await runCaseRow(impB), caseBefore)
    assert.deepEqual(await stepRow(), stepBefore)
  })

  it("imports under Never: a Super Admin's import onto a recorded result passes", async () => {
    await setOrg({ allowEditingTestResults: 'never' })
    const out = await importResults(SEED_ADMIN_ID, [importItem(impA, 'fail', { comment: 'super admin import' })])
    assert.equal(out.items[0].status, 'updated')
    assert.equal((await runCaseRow(impA)).status, 'fail')
  })

  it("imports under Admins only: an Administrator's import changes a recorded result", async () => {
    await setOrg({ allowEditingTestResults: 'admins_only' })
    const out = await importResults(SEED_ADMINISTRATOR_ID, [importItem(impA, 'blocked')])
    assert.equal(out.items[0].status, 'updated')
    assert.equal((await runCaseRow(impA)).status, 'blocked')
  })

  it('the single result routes with executedAt/executedBy follow the policy on a recorded result', async () => {
    await setOrg({ allowEditingTestResults: 'never' })
    const imported = { executedAt: importedAt(), executedBy: SEED_EDITOR_ID }
    const caseCall = (actorId: string, testRunCaseId: string, status: string) =>
      exec.updateCaseResult({ projectId: DP, testRunId: importRunId, testRunCaseId, actorId, status: status as never, ...imported })
    const stepCall = (actorId: string, status: string) =>
      exec.updateStepResult({ projectId: DP, testRunId: importRunId, testRunCaseId: impB, stepSnapshotId: stepOfImpB, actorId, status: status as never, ...imported })
    const before = await runCaseRow(impA)
    await rejects(() => caseCall(SEED_ADMINISTRATOR_ID, impA, 'pass'), 'RESULT_EDIT_FORBIDDEN')
    assert.deepEqual(await runCaseRow(impA), before)
    await caseCall(SEED_ADMIN_ID, impA, 'pass')
    assert.equal((await runCaseRow(impA)).status, 'pass')
    await rejects(() => stepCall(SEED_ADMINISTRATOR_ID, 'fail'), 'RESULT_EDIT_FORBIDDEN')
    assert.equal((await stepRow()).status, 'pass')
    await stepCall(SEED_ADMIN_ID, 'fail')
    assert.equal((await stepRow()).status, 'fail')
    // A first result (the case is still Not run) never asks.
    await caseCall(SEED_ADMINISTRATOR_ID, impB, 'pass')
    assert.equal((await runCaseRow(impB)).status, 'pass')
  })

  it('imports under Unlimited (and unset settings) answer as before', async () => {
    for (const settings of [{ allowEditingTestResults: 'unlimited' }, null]) {
      await setOrg(settings)
      const out = await importResults(SEED_ADMINISTRATOR_ID, [
        importItem(impA, 'fail'),
        importItem(impB, 'pass', { stepResults: [{ stepSnapshotId: stepOfImpB, status: 'pass' }] }),
      ])
      assert.deepEqual(out.items.map((item) => item.status), ['updated', 'updated'])
      await exec.updateCaseResult({
        projectId: DP, testRunId: importRunId, testRunCaseId: impA, actorId: SEED_ADMINISTRATOR_ID, status: 'pass', executedAt: importedAt(), executedBy: SEED_EDITOR_ID,
      })
      assert.equal((await runCaseRow(impA)).status, 'pass')
    }
  })
})
