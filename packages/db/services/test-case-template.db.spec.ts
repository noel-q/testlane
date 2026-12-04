/**
 * WI-135: a case's template. A Text case has no step rows and a Steps case has no Text bodies
 * (TEMPLATE_MISMATCH); a PATCH that changes the template is the switch; versions record and restore it.
 * Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts), and removes
 * the project it made. Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/test-case-template.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

describe('a case template: Steps or Text (WI-135)', { skip }, () => {
  let cases: typeof import('./TestCaseService')
  let projectId = ''
  const stamp = Date.now().toString(36)

  before(async () => {
    cases = await import('./TestCaseService')
    const { createProject } = await import('./ProjectService')
    const slug = `spec-tmpl-${stamp}`
    projectId = (await createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug, name: slug })).id
  })

  after(async () => {
    if (pool && projectId) {
      const [rows] = await pool.query('SELECT id FROM test_cases WHERE project_id = ?', [projectId])
      const caseIds = (rows as Array<{ id: string }>).map((r) => r.id)
      if (caseIds.length > 0) {
        await pool.query('DELETE FROM case_comments WHERE test_case_id IN (?)', [caseIds])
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

  async function stepCount(caseId: string): Promise<number> {
    const [rows] = await pool!.query('SELECT COUNT(*) n FROM test_case_steps WHERE test_case_id = ?', [caseId])
    return Number((rows as Array<{ n: number }>)[0]!.n)
  }
  async function commentStep(commentId: string): Promise<string | null> {
    const [rows] = await pool!.query('SELECT test_case_step_id s FROM case_comments WHERE id = ?', [commentId])
    return (rows as Array<{ s: string | null }>)[0]!.s
  }
  const create = (input: Omit<Parameters<typeof cases.createCase>[0], 'actorId' | 'projectId'>) =>
    cases.createCase({ actorId: SEED_ADMIN_ID, projectId, ...input })
  const update = (caseId: string, patch: Parameters<typeof cases.updateCase>[0]['patch']) =>
    cases.updateCase({ actorId: SEED_ADMIN_ID, projectId, caseId, patch })
  const mismatch = (err: unknown) => err instanceof cases.TestCaseServiceError && err.code === 'TEMPLATE_MISMATCH'

  it('creates a Text case with its two bodies and no step rows; reads return them', async () => {
    const created = await create({ title: 'text', template: 'text', stepsText: '1. Open\n2. Sign in', expectedResultText: '1-2. Signed in' })
    assert.equal(created.template, 'text')
    assert.equal(created.stepsText, '1. Open\n2. Sign in')
    assert.equal(created.expectedResultText, '1-2. Signed in')
    assert.deepEqual(created.steps, [])
    assert.equal(created.stepCount, 0)
    const read = await cases.getCase(SEED_ADMIN_ID, projectId, created.id)
    assert.equal(read.template, 'text')
    assert.equal(read.stepsText, '1. Open\n2. Sign in')
    const listed = (await cases.listCases({ actorId: SEED_ADMIN_ID, projectId })).cases.find((c) => c.id === created.id)
    assert.equal(listed?.template, 'text')
    assert.equal(listed?.expectedResultText, '1-2. Signed in')
  })

  it('a case created without a template is a Steps case with NULL bodies', async () => {
    const created = await create({ title: 'steps', steps: [{ action: 'a' }] })
    assert.equal(created.template, 'steps')
    assert.equal(created.stepsText, null)
    assert.equal(created.expectedResultText, null)
    assert.equal(created.stepCount, 1)
  })

  it('refuses the other template content on create and on PATCH (TEMPLATE_MISMATCH)', async () => {
    await assert.rejects(create({ title: 'x', template: 'text', steps: [{ action: 'a' }] }), mismatch)
    await assert.rejects(create({ title: 'x', stepsText: 'body' }), mismatch)
    await assert.rejects(create({ title: 'x', template: 'steps', expectedResultText: 'body' }), mismatch)
    const text = await create({ title: 'text patch', template: 'text', stepsText: 's' })
    await assert.rejects(update(text.id, { steps: [{ action: 'a' }] }), mismatch)
    const steps = await create({ title: 'steps patch', steps: [{ action: 'a' }] })
    await assert.rejects(update(steps.id, { stepsText: 'body' }), mismatch)
  })

  it('switches Steps -> Text -> Steps, detaching step comments, versioning each switch, and restores', async () => {
    const created = await create({ title: 'switch', steps: [{ action: 'A', expectedResult: 'a' }, { action: 'B' }] })
    const stepId = created.steps[1]!.id
    const comment = await cases.addCaseComment({ actorId: SEED_ADMIN_ID, projectId, caseId: created.id, stepId, body: 'on B' })

    const asText = await update(created.id, { template: 'text', stepsText: '1. A\n2. B', expectedResultText: '1. a' })
    assert.equal(asText.template, 'text')
    assert.equal(asText.stepsText, '1. A\n2. B')
    assert.equal(await stepCount(created.id), 0)
    assert.equal(await commentStep(comment.id), null, 'the step comment is now a general comment')

    const asSteps = await update(created.id, { template: 'steps', steps: [{ action: 'a' }] })
    assert.equal(asSteps.template, 'steps')
    assert.equal(asSteps.stepsText, null)
    assert.equal(asSteps.expectedResultText, null)
    assert.equal(await stepCount(created.id), 1)

    const versions = await cases.listCaseVersions(SEED_ADMIN_ID, projectId, created.id)
    const byNo = new Map(versions.map((v) => [v.versionNo, v]))
    assert.ok(byNo.get(1)?.changes.some((c) => c.field === 'template' && c.from === 'steps' && c.to === 'text'))
    assert.ok(byNo.get(2)?.changes.some((c) => c.field === 'template' && c.from === 'text' && c.to === 'steps'))
    assert.equal(byNo.get(2)?.snapshot?.template, 'text')
    assert.equal(byNo.get(2)?.snapshot?.stepsText, '1. A\n2. B')

    // Back to Text from version 2's snapshot, then version 1 (the original Steps case) onto the Text case.
    const restoredText = await cases.restoreCaseVersion({ actorId: SEED_ADMIN_ID, projectId, caseId: created.id, versionNo: 2 })
    assert.equal(restoredText.template, 'text')
    assert.equal(restoredText.expectedResultText, '1. a')
    assert.equal(await stepCount(created.id), 0)
    const restoredSteps = await cases.restoreCaseVersion({ actorId: SEED_ADMIN_ID, projectId, caseId: created.id, versionNo: 1 })
    assert.equal(restoredSteps.template, 'steps')
    assert.equal(restoredSteps.stepsText, null)
    assert.deepEqual(restoredSteps.steps.map((s) => s.action), ['A', 'B'])
  })

  it('a snapshot without a template (written before the column) restores as a Steps case', async () => {
    const created = await create({ title: 'old snapshot', steps: [{ action: 'old' }] })
    await update(created.id, { title: 'renamed' })
    await pool!.query(
      "UPDATE case_versions SET snapshot = JSON_REMOVE(snapshot, '$.template', '$.stepsText', '$.expectedResultText') WHERE case_id = ?",
      [created.id],
    )
    await update(created.id, { template: 'text', stepsText: 'now text' })
    const restored = await cases.restoreCaseVersion({ actorId: SEED_ADMIN_ID, projectId, caseId: created.id, versionNo: 1 })
    assert.equal(restored.template, 'steps')
    assert.equal(restored.stepsText, null)
    assert.deepEqual(restored.steps.map((s) => s.action), ['old'])
  })
})
