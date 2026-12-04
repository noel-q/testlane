/**
 * BUG-591 (the seed dropped 'milestone' from ref_counters): after the seed's ref-counter steps, a milestone can be
 * created and is MS-1. Runs the seed's own steps (`ensureRefCountersTable`, which used to narrow the column back to
 * five values, and `seedRefCounters`) on the disposable database, then creates a milestone in one of the seed's empty
 * projects. The app's database user can't create a database, so the whole seed on a brand-new database is proven by
 * hand instead (drop and recreate the lane database, migrate, seed, create a milestone: MS-1). The seed projects'
 * counters and the column are put back afterwards.
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test src/seed/ref-counters.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, skipUnlessDisposable } from '../testing/disposable-db'
import { ids } from './ids'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

describe('Seed ref counters keep milestone (BUG-591)', { skip }, () => {
  const projectId = ids.projects.billing
  const seedProjects = Object.values(ids.projects)
  let saved: { project_id: string; entity_type: string; next_value: number }[] = []
  let milestoneId = ''
  const q = async (sql: string, params: unknown[] = []) => (await pool!.query(sql, params))[0]

  before(async () => {
    const [project] = (await q('SELECT id FROM projects WHERE id = ?', [projectId])) as { id: string }[]
    assert.ok(project, 'the seed project Billing exists (seed the lane database first)')
    saved = (await q('SELECT project_id, entity_type, next_value FROM ref_counters WHERE project_id IN (?)', [seedProjects])) as typeof saved
    // A fresh seed's Billing has no milestone: none to clash with MS-1.
    const [{ n }] = (await q('SELECT COUNT(*) AS n FROM milestones WHERE project_id = ?', [projectId])) as { n: number }[]
    assert.equal(Number(n), 0, 'Billing has no milestones')
  })

  after(async () => {
    if (milestoneId) await q('DELETE FROM milestones WHERE id = ?', [milestoneId])
    await q('DELETE FROM ref_counters WHERE project_id IN (?)', [seedProjects])
    for (const r of saved) {
      await q('INSERT INTO ref_counters (project_id, entity_type, next_value) VALUES (?, ?, ?)', [r.project_id, r.entity_type, r.next_value])
    }
    await pool?.end()
  })

  it("the seed's ref-counter steps keep 'milestone', and a milestone created after them is MS-1", async () => {
    const { db } = await import('../index')
    const { ensureRefCountersTable, seedRefCounters } = await import('./insert')
    const typed = db as unknown as Parameters<typeof seedRefCounters>[0]
    await ensureRefCountersTable(typed)
    await seedRefCounters(typed)
    const [col] = (await q(
      "SELECT COLUMN_TYPE AS t FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'ref_counters' AND COLUMN_NAME = 'entity_type'",
    )) as { t: string }[]
    assert.match(col!.t, /'milestone'/)
    const [counter] = (await q("SELECT next_value FROM ref_counters WHERE project_id = ? AND entity_type = 'milestone'", [projectId])) as { next_value: number }[]
    assert.equal(Number(counter!.next_value), 1)

    const { createMilestone } = await import('../../services/MilestoneService')
    const created = await createMilestone({ actorId: SEED_ADMIN_ID, projectId, title: 'BUG-591 spec milestone' })
    milestoneId = created.id
    assert.equal(created.ref, 'MS-1')
  })
})
