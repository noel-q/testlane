/**
 * WI-135: a run snapshots a Text case's template and two blocks onto its test_run_cases row and
 * writes no step snapshots for it; a Steps case keeps its step snapshots; editing the case afterwards
 * leaves the run as it was. Covers createRun (ad hoc) and addCasesToRun, which share the snapshot path.
 * Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts), and removes
 * the project it made. Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/run-text-template.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

type RunCaseRow = {
  id: string
  test_case_id: string
  snapshot_template: string
  snapshot_steps_text: string | null
  snapshot_expected_result_text: string | null
  step_snapshots: number
}

describe('a run snapshots a Text case (WI-135)', { skip }, () => {
  let cases: typeof import('./TestCaseService')
  let runs: typeof import('./TestRunService')
  let projectId = ''
  let stepsCaseId = ''
  let textCaseId = ''
  const stamp = Date.now().toString(36)

  before(async () => {
    cases = await import('./TestCaseService')
    runs = await import('./TestRunService')
    const { createProject } = await import('./ProjectService')
    const slug = `spec-runtext-${stamp}`
    projectId = (await createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug, name: slug })).id
    stepsCaseId = (await cases.createCase({ actorId: SEED_ADMIN_ID, projectId, title: 'steps', steps: [{ action: 'a' }, { action: 'b' }] })).id
    textCaseId = (
      await cases.createCase({ actorId: SEED_ADMIN_ID, projectId, title: 'text', template: 'text', stepsText: '1. Open', expectedResultText: '1. Opens' })
    ).id
  })

  after(async () => {
    if (pool && projectId) {
      await pool.query('DELETE FROM test_runs WHERE project_id = ?', [projectId])
      const [rows] = await pool.query('SELECT id FROM test_cases WHERE project_id = ?', [projectId])
      const caseIds = (rows as Array<{ id: string }>).map((r) => r.id)
      if (caseIds.length > 0) {
        await pool.query('DELETE FROM case_versions WHERE case_id IN (?)', [caseIds])
        await pool.query('DELETE FROM test_case_steps WHERE test_case_id IN (?)', [caseIds])
        await pool.query('DELETE FROM test_cases WHERE id IN (?)', [caseIds])
      }
      await pool.query('DELETE FROM audit_log WHERE project_id = ?', [projectId])
      await pool.query('DELETE FROM ref_counters WHERE project_id = ?', [projectId])
      await pool.query('DELETE FROM project_roles WHERE project_id = ?', [projectId])
      await pool.query('DELETE FROM projects WHERE id = ?', [projectId])
    }
    await pool?.end()
  })

  async function runCases(runId: string): Promise<Map<string, RunCaseRow>> {
    const [rows] = await pool!.query(
      `SELECT trc.id, trc.test_case_id, trc.snapshot_template, trc.snapshot_steps_text, trc.snapshot_expected_result_text,
              (SELECT COUNT(*) FROM run_case_step_snapshots s WHERE s.test_run_case_id = trc.id) step_snapshots
         FROM test_run_cases trc WHERE trc.test_run_id = ?`,
      [runId],
    )
    return new Map((rows as RunCaseRow[]).map((r) => [r.test_case_id, { ...r, step_snapshots: Number(r.step_snapshots) }]))
  }

  it('createRun: step snapshots for the Steps case only; the Text row carries the case text', async () => {
    const run = await runs.createRun({ projectId, createdBy: SEED_ADMIN_ID, caseIds: [stepsCaseId, textCaseId] })
    const rows = await runCases(run.id)
    assert.equal(rows.size, 2)
    const steps = rows.get(stepsCaseId)!
    assert.equal(steps.snapshot_template, 'steps')
    assert.equal(steps.snapshot_steps_text, null)
    assert.equal(steps.step_snapshots, 2)
    const text = rows.get(textCaseId)!
    assert.equal(text.snapshot_template, 'text')
    assert.equal(text.snapshot_steps_text, '1. Open')
    assert.equal(text.snapshot_expected_result_text, '1. Opens')
    assert.equal(text.step_snapshots, 0)

    // The membership detail returns the blocks; the paged list carries only the template.
    const detail = await (await import('../src/runs/read')).getRunMembershipDetail({ actorId: SEED_ADMIN_ID, projectId, runId: run.id, testRunCaseId: text.id })
    assert.equal(detail.template, 'text')
    assert.equal(detail.stepsText, '1. Open')
    assert.deepEqual(detail.steps, [])

    // Editing the case afterwards changes nothing in the run (an immutable snapshot).
    await cases.updateCase({ actorId: SEED_ADMIN_ID, projectId, caseId: textCaseId, patch: { stepsText: '1. Changed', expectedResultText: '1. Changed too' } })
    const again = (await runCases(run.id)).get(textCaseId)!
    assert.equal(again.snapshot_steps_text, '1. Open')
    assert.equal(again.snapshot_expected_result_text, '1. Opens')
  })

  it('addCasesToRun snapshots a Text case the same way', async () => {
    const run = await runs.createRun({ projectId, createdBy: SEED_ADMIN_ID, caseIds: [stepsCaseId] })
    await runs.addCasesToRun({ actorId: SEED_ADMIN_ID, projectId, runId: run.id, caseIds: [textCaseId] })
    const text = (await runCases(run.id)).get(textCaseId)!
    assert.equal(text.snapshot_template, 'text')
    assert.equal(text.snapshot_steps_text, '1. Changed')
    assert.equal(text.step_snapshots, 0)
  })
})
