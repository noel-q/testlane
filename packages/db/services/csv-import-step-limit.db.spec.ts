/**
 * WI-51 (review of !237): a CSV row whose Steps cell holds more [N] markers than a case can have fails with a row
 * error and writes nothing; a row at the limit imports with every step, and the other rows import as usual.
 * Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts). Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/csv-import-step-limit.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { MAX_CASE_STEPS, MAX_CASE_STEPS_MESSAGE } from '../src/import/limits'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

describe('the CSV import holds marked steps to MAX_CASE_STEPS (WI-51)', { skip }, () => {
  let cases: typeof import('./TestCaseService')
  let projectId = ''
  const stamp = Date.now().toString(36)

  before(async () => {
    cases = await import('./TestCaseService')
    const { createProject } = await import('./ProjectService')
    const slug = `spec-csv-steps-${stamp}`
    projectId = (await createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug, name: slug })).id
  })

  after(async () => {
    if (projectId) {
      await pool!.query('DELETE FROM test_cases WHERE project_id = ?', [projectId])
      await pool!.query('DELETE FROM folders WHERE project_id = ?', [projectId])
      await pool!.query('DELETE FROM audit_log WHERE project_id = ?', [projectId])
      await pool!.query('DELETE FROM projects WHERE id = ?', [projectId])
    }
    await pool?.end()
  })

  const marked = (n: number, word: string) => Array.from({ length: n }, (_, i) => `[${i + 1}] ${word} ${i + 1}`).join('\n')

  it(`${MAX_CASE_STEPS + 1} marked steps fail the row; ${MAX_CASE_STEPS} import whole; a plain row imports`, async () => {
    const result = await cases.importCases({
      actorId: SEED_ADMIN_ID,
      projectId,
      rows: [
        { title: `Over the limit ${stamp}`, steps: marked(MAX_CASE_STEPS + 1, 'Step') },
        { title: `At the limit ${stamp}`, steps: marked(MAX_CASE_STEPS, 'Step'), expectedResult: marked(MAX_CASE_STEPS, 'Result') },
        { title: `Plain ${stamp}`, steps: 'Open the page', expectedResult: 'It opens' },
      ],
    })
    assert.equal(result.created, 2)
    assert.deepEqual(
      result.errors.map((e) => [e.row, e.message]),
      [[1, MAX_CASE_STEPS_MESSAGE]],
    )

    const [rows] = await pool!.query(
      'SELECT c.title, COUNT(s.id) AS n, MIN(s.position) AS lo, MAX(s.position) AS hi FROM test_cases c LEFT JOIN test_case_steps s ON s.test_case_id = c.id WHERE c.project_id = ? GROUP BY c.id, c.title ORDER BY c.title',
      [projectId],
    )
    const byTitle = Object.fromEntries(
      (rows as Array<{ title: string; n: number; lo: number | null; hi: number | null }>).map((r) => [r.title, [Number(r.n), r.lo, r.hi]]),
    )
    assert.deepEqual(byTitle, {
      [`At the limit ${stamp}`]: [MAX_CASE_STEPS, 1, MAX_CASE_STEPS],
      [`Plain ${stamp}`]: [1, 1, 1],
    })
  })
})
