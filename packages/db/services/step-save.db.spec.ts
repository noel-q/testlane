/**
 * BUG-199: saving a case's steps keeps the rows of the steps still there (matched by ID, then by
 * exact text, never by position), so step comments stay on their steps.
 * Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts).
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/step-save.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

describe('a case save keeps its step rows (BUG-199)', { skip }, () => {
  let cases: typeof import('./TestCaseService')
  let projectId = ''
  const stamp = Date.now().toString(36)

  before(async () => {
    cases = await import('./TestCaseService')
    const { createProject } = await import('./ProjectService')
    const slug = `spec-steps-${stamp}`
    projectId = (await createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug, name: slug })).id
  })

  after(async () => {
    await pool?.end()
  })

  const ABC = [
    { action: 'A', expectedResult: 'a' },
    { action: 'B', expectedResult: 'b' },
    { action: 'C', expectedResult: null },
  ]

  async function stepRows(caseId: string) {
    const [rows] = await pool!.query('SELECT id, position, action, expected_result e FROM test_case_steps WHERE test_case_id = ? ORDER BY position', [caseId])
    return rows as Array<{ id: string; position: number; action: string; e: string | null }>
  }
  async function commentStep(commentId: string): Promise<string | null> {
    const [rows] = await pool!.query('SELECT test_case_step_id s FROM case_comments WHERE id = ?', [commentId])
    return (rows as Array<{ s: string | null }>)[0]!.s
  }
  async function newCase(title: string, steps = ABC) {
    const created = await cases.createCase({ actorId: SEED_ADMIN_ID, projectId, title, steps })
    const rows = await stepRows(created.id)
    const comment = await cases.addCaseComment({ actorId: SEED_ADMIN_ID, projectId, caseId: created.id, stepId: rows[1]!.id, body: 'on B' })
    return { caseId: created.id, ids: rows.map((r) => r.id), commentId: comment.id }
  }
  const update = (caseId: string, patch: Parameters<typeof cases.updateCase>[0]['patch']) =>
    cases.updateCase({ actorId: SEED_ADMIN_ID, projectId, caseId, patch })

  it('a title-only save that sends the steps with their IDs keeps every step and the comment', async () => {
    const k = await newCase('title only')
    await update(k.caseId, { title: 'renamed', steps: ABC.map((s, i) => ({ ...s, id: k.ids[i] })) })
    assert.deepEqual((await stepRows(k.caseId)).map((r) => r.id), k.ids)
    assert.equal(await commentStep(k.commentId), k.ids[1])
  })

  it('reordering by ID keeps the IDs in the new order; editing B keeps B', async () => {
    const k = await newCase('reorder')
    await update(k.caseId, { steps: [2, 1, 0].map((i) => ({ ...ABC[i]!, id: k.ids[i] })) })
    const rows = await stepRows(k.caseId)
    assert.deepEqual(rows.map((r) => r.id), [k.ids[2], k.ids[1], k.ids[0]])
    assert.deepEqual(rows.map((r) => r.position), [1, 2, 3])
    await update(k.caseId, { steps: [{ ...ABC[2]!, id: k.ids[2] }, { id: k.ids[1], action: 'B edited', expectedResult: 'b' }, { ...ABC[0]!, id: k.ids[0] }] })
    assert.equal((await stepRows(k.caseId))[1]!.action, 'B edited')
    assert.equal(await commentStep(k.commentId), k.ids[1])
  })

  it('steps without IDs match by exact text; an inserted step is new; positions run 1..4', async () => {
    const k = await newCase('text pass')
    await update(k.caseId, { steps: ABC })
    assert.deepEqual((await stepRows(k.caseId)).map((r) => r.id), k.ids, 'unchanged re-send keeps every ID')
    await update(k.caseId, { steps: [ABC[0]!, { action: 'New', expectedResult: null }, ABC[1]!, ABC[2]!] })
    const rows = await stepRows(k.caseId)
    assert.deepEqual([rows[0]!.id, rows[2]!.id, rows[3]!.id], k.ids)
    assert.ok(!k.ids.includes(rows[1]!.id))
    assert.deepEqual(rows.map((r) => r.position), [1, 2, 3, 4])
    assert.equal(await commentStep(k.commentId), k.ids[1])
  })

  it("a step whose text changed without its ID is new, and the old step's comment becomes general", async () => {
    const k = await newCase('changed text')
    await update(k.caseId, { steps: [ABC[0]!, { action: 'B changed', expectedResult: 'b' }, ABC[2]!] })
    const rows = await stepRows(k.caseId)
    assert.equal(rows[0]!.id, k.ids[0])
    assert.equal(rows[2]!.id, k.ids[2])
    assert.notEqual(rows[1]!.id, k.ids[1])
    assert.equal(await commentStep(k.commentId), null)
  })

  it('NULL and empty expected results count as equal; duplicate texts pair up in order', async () => {
    const dup = [
      { action: 'Same', expectedResult: '' },
      { action: 'Other', expectedResult: 'x' },
      { action: 'Same', expectedResult: null },
    ]
    const k = await newCase('duplicates', dup)
    await update(k.caseId, { steps: [{ action: 'Same', expectedResult: null }, dup[1]!, { action: 'Same', expectedResult: '' }] })
    assert.deepEqual((await stepRows(k.caseId)).map((r) => r.id), k.ids)
  })

  it("a step ID from another case is not reused, and the other case's steps are untouched", async () => {
    const k = await newCase('foreign A')
    const other = await newCase('foreign B')
    await update(k.caseId, { steps: [...ABC.map((s, i) => ({ ...s, id: k.ids[i] })), { id: other.ids[0], action: 'Foreign', expectedResult: null }] })
    const rows = await stepRows(k.caseId)
    assert.equal(rows.length, 4)
    assert.ok(!other.ids.includes(rows[3]!.id))
    assert.deepEqual((await stepRows(other.caseId)).map((r) => [r.id, r.action]), other.ids.map((id, i) => [id, ABC[i]!.action]))
  })

  it('a repeated ID keeps only its first occurrence', async () => {
    const k = await newCase('repeated id')
    await update(k.caseId, { steps: [{ ...ABC[0]!, id: k.ids[0] }, { id: k.ids[0], action: 'Copy of A', expectedResult: null }] })
    const rows = await stepRows(k.caseId)
    assert.equal(rows[0]!.id, k.ids[0])
    assert.notEqual(rows[1]!.id, k.ids[0])
  })

  it('steps: [] deletes every step; a patch without steps leaves them', async () => {
    const k = await newCase('empty')
    await update(k.caseId, { title: 'no steps key' })
    assert.deepEqual((await stepRows(k.caseId)).map((r) => r.id), k.ids)
    await update(k.caseId, { steps: [] })
    assert.equal((await stepRows(k.caseId)).length, 0)
    assert.equal(await commentStep(k.commentId), null)
  })
})
