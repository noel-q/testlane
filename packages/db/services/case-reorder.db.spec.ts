/**
 * BUG-188/FU-1: a drag shifts the smaller side of the list (the head may go below 0), cases
 * that tie on the anchor's position end in (createdAt, id) order, and two drags in one
 * project take turns on the project row. Writes data, so it runs only on a disposable
 * database (src/testing/disposable-db.ts). Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/case-reorder.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createId } from '../src/utils/id'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

type Row = { id: string; position: number }

describe('a drag shifts the smaller side and drags take turns (BUG-188/FU-1)', { skip }, () => {
  let cases: typeof import('./TestCaseService')
  let createProject: typeof import('./ProjectService').createProject
  const projectIds: string[] = []
  const stamp = Date.now().toString(36)

  before(async () => {
    cases = await import('./TestCaseService')
    createProject = (await import('./ProjectService')).createProject
  })

  after(async () => {
    if (projectIds.length > 0) {
      await pool!.query('DELETE FROM test_cases WHERE project_id IN (?)', [projectIds])
      await pool!.query('DELETE FROM folders WHERE project_id IN (?)', [projectIds])
      await pool!.query('DELETE FROM audit_log WHERE project_id IN (?)', [projectIds])
      await pool!.query('DELETE FROM projects WHERE id IN (?)', [projectIds])
    }
    await pool?.end()
  })

  async function q<T = Record<string, unknown>>(query: string, params: unknown[] = []): Promise<T[]> {
    const [rows] = await pool!.query(query, params)
    return rows as T[]
  }

  /**
   * A project with `count` cases at positions 0 … count-1, in id order; every seventh case is
   * archived (archived cases share the order). Returns the project and the ids in order.
   */
  async function setup(tag: string, count = 40): Promise<{ projectId: string; folderId: string; ids: string[] }> {
    const slug = `spec-reorder-${tag}-${stamp}`
    const projectId = (await createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug, name: slug })).id
    projectIds.push(projectId)
    const folderId = createId()
    await q('INSERT INTO folders (id, project_id, name) VALUES (?, ?, ?)', [folderId, projectId, 'Reorder'])
    const rows = []
    for (let i = 0; i < count; i += 1) {
      rows.push([createId(), `TC-${i + 1}`, projectId, `Case ${i + 1}`, folderId, i, i % 7 === 3 ? 1 : 0])
    }
    await q(
      'INSERT INTO test_cases (id, case_ref, project_id, title, folder_id, position, is_archived, created_at) VALUES ?',
      [rows.map((r) => [...r, new Date('2026-01-01T00:00:00Z')])],
    )
    return { projectId, folderId, ids: (await order(projectId)).map((r) => r.id) }
  }

  const order = (projectId: string) =>
    q<Row>('SELECT id, position FROM test_cases WHERE project_id = ? ORDER BY position, created_at, id', [projectId])

  /** The ids with `moved` taken out and put back just before `anchor`, in their current order. */
  function expected(ids: string[], moved: string[], anchor: string): string[] {
    const movedInOrder = ids.filter((id) => moved.includes(id))
    const rest = ids.filter((id) => !moved.includes(id))
    const at = rest.indexOf(anchor)
    return [...rest.slice(0, at), ...movedInOrder, ...rest.slice(at)]
  }

  /** Ids, other than the moved ones, whose position changed. */
  function shifted(before: Row[], afterRows: Row[], moved: string[]): string[] {
    const was = new Map(before.map((r) => [r.id, r.position]))
    return afterRows.filter((r) => !moved.includes(r.id) && was.get(r.id) !== r.position).map((r) => r.id)
  }

  const drag = (projectId: string, moved: string[], beforeCaseId: string) =>
    cases.reorderCases({ actorId: SEED_ADMIN_ID, projectId, movedCaseIds: moved, beforeCaseId })

  it('(a, c) a drag near the top shifts only head rows, down past 0, and the order is right', async () => {
    const { projectId, ids } = await setup('top')
    const was = await order(projectId)
    await drag(projectId, [ids[9]!], ids[2]!)
    const now = await order(projectId)
    assert.deepEqual(
      now.map((r) => r.id),
      expected(ids, [ids[9]!], ids[2]!),
    )
    assert.deepEqual(shifted(was, now, [ids[9]!]).sort(), [ids[0]!, ids[1]!].sort(), 'only the two head rows shift')
    assert.equal(now[0]!.position, -1, 'the head moves below 0')
    assert.equal(now.find((r) => r.id === ids[9])!.position, 1, 'the moved case sits just before the anchor')
  })

  it('(b, c) a drag near the end shifts only tail rows, and the order is right', async () => {
    const { projectId, ids } = await setup('end')
    const was = await order(projectId)
    const moved = [ids[5]!, ids[20]!]
    await drag(projectId, moved, ids[37]!)
    const now = await order(projectId)
    assert.deepEqual(
      now.map((r) => r.id),
      expected(ids, moved, ids[37]!),
    )
    assert.deepEqual(shifted(was, now, moved).sort(), [ids[37]!, ids[38]!, ids[39]!].sort(), 'only the tail rows shift')
    assert.ok(now.every((r) => r.position >= 0), 'a tail shift leaves no negative position')
  })

  it('(c) a drag to the end of the list (no anchor) puts the case last and shifts nothing', async () => {
    const { projectId, ids } = await setup('last')
    const was = await order(projectId)
    await cases.reorderCases({ actorId: SEED_ADMIN_ID, projectId, movedCaseIds: [ids[4]!] })
    const now = await order(projectId)
    assert.deepEqual(
      now.map((r) => r.id),
      [...ids.filter((id) => id !== ids[4]), ids[4]!],
    )
    assert.deepEqual(shifted(was, now, [ids[4]!]), [])
  })

  it('(d) cases tied on the anchor end in (createdAt, id) order, on either side', async () => {
    for (const [tag, at] of [
      ['ties-head', 6],
      ['ties-tail', 33],
    ] as const) {
      const { projectId, ids } = await setup(tag)
      // Five cases share position `at`, created in the reverse of their id order, so the
      // (createdAt, id) order differs from id order; the anchor is the third of them.
      const tied = ids.slice(at, at + 5)
      for (let i = 0; i < tied.length; i += 1) {
        await q('UPDATE test_cases SET position = ?, created_at = ? WHERE id = ?', [
          at,
          new Date(Date.UTC(2026, 0, 2, 0, 0, tied.length - i)),
          tied[i],
        ])
      }
      const tieOrder = [...tied].reverse()
      const was = (await order(projectId)).map((r) => r.id)
      assert.deepEqual(was.slice(at, at + 5), tieOrder, 'the tie reads in (createdAt, id) order')
      const anchor = tieOrder[2]!
      const moved = [ids[at === 6 ? 20 : 2]!]
      await drag(projectId, moved, anchor)
      const now = await order(projectId)
      assert.deepEqual(
        now.map((r) => r.id),
        expected(was, moved, anchor),
        `${tag}: ties keep (createdAt, id) order and the moved case lands before the anchor`,
      )
      const positions = now.map((r) => r.position)
      assert.equal(new Set(positions).size, positions.length, `${tag}: no position is shared any more`)
    }
  })

  it('(e) two drags started together both land; the result equals one after the other', async () => {
    for (let round = 0; round < 5; round += 1) {
      const { projectId, ids } = await setup(`concurrent-${round}`)
      // Both tail-side shifts over the same rows: without the project lock the second
      // drag reads positions the first is about to shift and lands in the wrong place.
      const a = { moved: [ids[30]!], anchor: ids[26]! }
      const b = { moved: [ids[33]!], anchor: ids[28]! }
      const results = await Promise.allSettled([drag(projectId, a.moved, a.anchor), drag(projectId, b.moved, b.anchor)])
      for (const r of results) {
        assert.equal(r.status, 'fulfilled', r.status === 'rejected' ? String(r.reason) : '')
      }
      const now = (await order(projectId)).map((r) => r.id)
      const ab = expected(expected(ids, a.moved, a.anchor), b.moved, b.anchor)
      const ba = expected(expected(ids, b.moved, b.anchor), a.moved, a.anchor)
      assert.ok(
        JSON.stringify(now) === JSON.stringify(ab) || JSON.stringify(now) === JSON.stringify(ba),
        `round ${round}: the order equals the two drags applied one after the other`,
      )
    }
  })
})
