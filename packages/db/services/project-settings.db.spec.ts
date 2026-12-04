/**
 * BUG-351: `PATCH /api/projects/:id/settings` merges the keys sent over the stored ones. `{}` and an unchanged
 * value write nothing and record no audit row; two saves of different keys at once both land.
 * Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts).
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/project-settings.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

describe('project settings merge (BUG-351)', { skip }, () => {
  let svc: typeof import('./ProjectService')
  let projectId = ''
  const stamp = Date.now().toString(36)

  async function stored(): Promise<Record<string, string>> {
    const [rows] = await pool!.query('SELECT settings FROM projects WHERE id = ?', [projectId])
    return (rows as Array<{ settings: Record<string, string> }>)[0].settings
  }
  async function audits(): Promise<Array<{ old_value: { settings: unknown }; new_value: { settings: unknown } }>> {
    const [rows] = await pool!.query(
      "SELECT old_value, new_value FROM audit_log WHERE entity_type = 'project' AND entity_id = ? AND action = 'project.updated' ORDER BY created_at, id",
      [projectId],
    )
    return rows as Array<{ old_value: { settings: unknown }; new_value: { settings: unknown } }>
  }
  const save = (settings: Record<string, string>) => svc.updateProjectSettings({ actorId: SEED_ADMIN_ID, projectId, settings })

  before(async () => {
    svc = await import('./ProjectService')
    projectId = (await svc.createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug: `spec-settings-${stamp}`, name: `Spec settings ${stamp}` })).id
    // A stored map with two overrides and a key from before WI-134's strict schema.
    await pool!.query('UPDATE projects SET settings = ? WHERE id = ?', [
      JSON.stringify({ allowReopeningTestRuns: 'never', allowEditingTestResults: 'admins_only', legacyKey: 'x' }),
      projectId,
    ])
  })

  after(async () => {
    await pool!.query('DELETE FROM audit_log WHERE project_id = ?', [projectId])
    await pool!.query('DELETE FROM projects WHERE id = ?', [projectId])
    await pool?.end()
  })

  it('merges one sent key over the stored ones and audits both maps', async () => {
    await save({ allowEditingTestResults: 'never' })
    const expected = { allowReopeningTestRuns: 'never', allowEditingTestResults: 'never', legacyKey: 'x' }
    assert.deepEqual(await stored(), expected)
    const rows = await audits()
    assert.equal(rows.length, 1)
    assert.deepEqual(rows[0].old_value.settings, { allowReopeningTestRuns: 'never', allowEditingTestResults: 'admins_only', legacyKey: 'x' })
    assert.deepEqual(rows[0].new_value.settings, expected)
  })

  it('an empty map changes nothing and records no audit row', async () => {
    const before = await stored()
    await save({})
    assert.deepEqual(await stored(), before)
    assert.equal((await audits()).length, 1)
  })

  it('the same value again records no audit row', async () => {
    await save({ allowEditingTestResults: 'never' })
    assert.equal((await audits()).length, 1)
  })

  it('two saves of different keys at once both land', async () => {
    await Promise.all([save({ allowReopeningTestRuns: 'inherit' }), save({ allowEditingTestResults: 'admins_only' })])
    assert.deepEqual(await stored(), { allowReopeningTestRuns: 'inherit', allowEditingTestResults: 'admins_only', legacyKey: 'x' })
    assert.equal((await audits()).length, 3)
  })
})
