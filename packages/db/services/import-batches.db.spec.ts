/**
 * Batched import against a real database (WI-58, WI-50). It writes projects and
 * cases, so it runs only on a disposable database: DATABASE_URL must name a lane
 * database (`testlane_laneN`) or one ending in `_test`; anything else skips.
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/import-batches.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'

const skip = skipUnlessDisposable()
const queries: string[] = []
let failNextBulkCaseInsert = false
let pool: mysql.Pool | undefined

if (!skip) {
  // A logger that counts queries and can fail the next bulk case insert to force the fallback.
  pool = installTestDb({
    logQuery(query: string) {
      queries.push(query)
      if (failNextBulkCaseInsert && query.startsWith('insert into `test_cases`')) {
        failNextBulkCaseInsert = false
        throw new Error('forced bulk write failure (test)')
      }
    },
  })
}

const isFolderList = (q: string) => /^select .*`parent_id`.*`position`.* from `folders`/.test(q)
const isTitleSelect = (q: string) => q.startsWith('select `folder_id`, `title` from `test_cases`')

describe('batched import', { skip }, () => {
  let services: {
    createProject: typeof import('./ProjectService').createProject
    createImportSession: typeof import('./ImportSessionService').createImportSession
    applyImportBatch: typeof import('./ImportSessionService').applyImportBatch
  }

  before(async () => {
    const { createProject } = await import('./ProjectService')
    const { createImportSession, applyImportBatch } = await import('./ImportSessionService')
    services = { createProject, createImportSession, applyImportBatch }
  })

  after(async () => {
    await pool?.end()
  })

  async function newProject(tag: string): Promise<string> {
    const slug = `spec-${tag}-${Date.now().toString(36)}`
    const project = await services.createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug, name: slug })
    return project.id
  }

  it('reads folders and titles once per session, and still catches a repeat from an earlier batch', async () => {
    const projectId = await newProject('lookups')
    const { importId } = await services.createImportSession({ actorId: SEED_ADMIN_ID, projectId, expectedBatchCount: 2 })
    queries.length = 0
    const first = await services.applyImportBatch({
      actorId: SEED_ADMIN_ID,
      projectId,
      importId,
      batchIndex: 0,
      rows: [{ title: 'One', folder: 'A > B' }, { title: 'Two', folder: 'A > B' }],
    })
    const second = await services.applyImportBatch({
      actorId: SEED_ADMIN_ID,
      projectId,
      importId,
      batchIndex: 1,
      rows: [{ title: 'One', folder: 'A > B' }, { title: 'Three', folder: 'A' }],
    })
    assert.equal(queries.filter(isFolderList).length, 1, 'folders read once')
    assert.equal(queries.filter(isTitleSelect).length, 1, 'titles read once')
    assert.equal(first.created, 2)
    assert.equal(second.created, 1)
    assert.deepEqual(
      second.errors.map((error) => error.message),
      ['A test case named "One" already exists in folder "A > B".'],
    )
  })

  it('gives fallback rows the minted refs in order, and the next batch continues after them', async () => {
    const projectId = await newProject('fallback')
    const { importId } = await services.createImportSession({ actorId: SEED_ADMIN_ID, projectId, expectedBatchCount: 3 })
    const batch = (batchIndex: number, titles: string[]) =>
      services.applyImportBatch({
        actorId: SEED_ADMIN_ID,
        projectId,
        importId,
        batchIndex,
        rows: titles.map((title) => ({ title })),
      })
    await batch(0, ['b0-1', 'b0-2'])
    failNextBulkCaseInsert = true
    const forced = await batch(1, ['b1-1', 'b1-2', 'b1-3'])
    assert.equal(failNextBulkCaseInsert, false, 'the bulk write was forced to fail')
    assert.equal(forced.fallbackRowCount, 3)
    await batch(2, ['b2-1'])

    const rows = await pool!.query(
      'SELECT title, case_ref FROM test_cases WHERE project_id = ? ORDER BY CAST(SUBSTRING(case_ref, 4) AS UNSIGNED)',
      [projectId],
    )
    const refs = (rows[0] as Array<{ title: string; case_ref: string }>).map((row) => `${row.case_ref} ${row.title}`)
    const first = Number(refs[0].split(' ')[0].slice(3))
    assert.deepEqual(
      refs,
      ['b0-1', 'b0-2', 'b1-1', 'b1-2', 'b1-3', 'b2-1'].map((title, index) => `TC-${first + index} ${title}`),
    )
    const audits = await pool!.query(
      "SELECT JSON_EXTRACT(new_value, '$.firstCaseRef') AS f, JSON_EXTRACT(new_value, '$.lastCaseRef') AS l FROM audit_log WHERE project_id = ? AND action = 'case.imported' AND JSON_EXTRACT(new_value, '$.fallback') = true",
      [projectId],
    )
    assert.deepEqual(
      (audits[0] as Array<{ f: string; l: string }>).map((row) => [row.f, row.l]),
      [[`TC-${first + 2}`, `TC-${first + 4}`]],
    )
  })
})
