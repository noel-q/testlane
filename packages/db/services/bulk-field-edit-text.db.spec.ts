/**
 * Bulk field edit on a Text case (WI-136 with WI-135): the version a `set_fields` edit writes carries the case's
 * template and both Text blocks, so restoring it gives back a Text case, not a Steps case with no steps. Writes data,
 * so it runs only on a disposable database (src/testing/disposable-db.ts), and removes the project it made. Run from
 * packages/db:
 *   node --env-file=../../.env --import tsx --test services/bulk-field-edit-text.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

describe('bulk field edit on a Text case (WI-136, WI-135)', { skip }, () => {
  let cases: typeof import('./TestCaseService')
  let projectId = ''
  const stamp = Date.now().toString(36)

  before(async () => {
    cases = await import('./TestCaseService')
    const { createProject } = await import('./ProjectService')
    const slug = `spec-bfet-${stamp}`
    projectId = (await createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug, name: slug })).id
  })

  after(async () => {
    if (pool && projectId) {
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

  it('the bulk version snapshot carries template, stepsText and expectedResultText; restoring it keeps a Text case', async () => {
    const created = await cases.createCase({
      actorId: SEED_ADMIN_ID,
      projectId,
      title: 'text bulk',
      priority: 'low',
      template: 'text',
      stepsText: '1. Open\n2. Sign in',
      expectedResultText: '1-2. Signed in',
      creationSource: 'quick_create',
    })
    const result = await cases.setFieldsBulk({ actorId: SEED_ADMIN_ID, projectId, caseIds: [created.id], set: { priority: 'high', tags: { mode: 'add', values: ['bulk'] } } })
    assert.deepEqual(result.changedIds, [created.id])

    const versions = await cases.listCaseVersions(SEED_ADMIN_ID, projectId, created.id)
    assert.equal(versions.length, 1)
    const snapshot = versions[0]!.snapshot
    assert.equal(snapshot?.template, 'text')
    assert.equal(snapshot?.stepsText, '1. Open\n2. Sign in')
    assert.equal(snapshot?.expectedResultText, '1-2. Signed in')
    assert.equal(snapshot?.priority, 'low')
    assert.deepEqual(snapshot?.steps, [])

    const edited = await cases.getCase(SEED_ADMIN_ID, projectId, created.id)
    assert.equal(edited.template, 'text', 'the bulk edit leaves the template alone')
    assert.equal(edited.priority, 'high')
    assert.equal(edited.stepsText, '1. Open\n2. Sign in')

    const restored = await cases.restoreCaseVersion({ actorId: SEED_ADMIN_ID, projectId, caseId: created.id, versionNo: 1 })
    assert.equal(restored.template, 'text')
    assert.equal(restored.priority, 'low')
    assert.equal(restored.stepsText, '1. Open\n2. Sign in')
    assert.equal(restored.expectedResultText, '1-2. Signed in')
    assert.deepEqual(restored.steps, [])
    const [rows] = await pool!.query('SELECT COUNT(*) n FROM test_case_steps WHERE test_case_id = ?', [created.id])
    assert.equal(Number((rows as Array<{ n: number }>)[0]!.n), 0, 'restore writes no step rows')
  })
})
