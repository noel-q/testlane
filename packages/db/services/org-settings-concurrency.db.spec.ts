/**
 * BUG-500: two saves to one organisation's `settings` at the same moment both stick. The run-policy save reads and
 * merges `settings` under the row lock in its own transaction, as the retention save does. The race is made
 * deterministic: a held connection locks the row, the save starts and blocks on it (seen in PROCESSLIST), the held
 * connection commits its own change, then the save goes on. Writes data, so it runs only on a disposable database
 * (src/testing/disposable-db.ts). Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/org-settings-concurrency.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { AUTOMATION_RETENTION_SETTING, isRetentionValue } from './AutomationSettingsService'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

describe('organisation settings saved at the same moment (BUG-500)', { skip }, () => {
  let orgs: typeof import('./OrganisationService')
  const stamp = Date.now().toString(36)
  let orgId = ''
  const RETENTION = '30'

  async function rows<T>(query: string, params: unknown[]): Promise<T[]> {
    const [result] = await pool!.query(query, params)
    return result as T[]
  }
  async function settings(): Promise<Record<string, unknown> | null> {
    const [row] = await rows<{ settings: Record<string, unknown> | null }>('SELECT settings FROM organisations WHERE id = ?', [orgId])
    return row?.settings ?? null
  }
  async function auditRows() {
    return rows<{ old_value: { settings: Record<string, unknown> | null }; new_value: { settings: Record<string, unknown> } }>(
      "SELECT old_value, new_value FROM audit_log WHERE org_id = ? AND action = 'organisation.settings_updated' ORDER BY created_at, id",
      [orgId],
    )
  }

  /**
   * Waits until `count` statements other than the held connection's are running against `organisations` while the
   * held connection keeps the row locked: such a statement can only be waiting on that lock. Polls a few ms apart,
   * a bounded number of times; fails rather than passing by timing.
   */
  async function waitForBlocked(heldId: number, count: number) {
    for (let i = 0; i < 400; i++) {
      const blocked = await rows<{ id: number }>(
        `SELECT ID AS id FROM information_schema.PROCESSLIST
          WHERE ID <> ? AND DB = DATABASE() AND COMMAND = 'Query'
            AND INFO LIKE '%organisations%' AND INFO NOT LIKE '%PROCESSLIST%'
            AND (LOWER(INFO) LIKE '%for update%' OR LOWER(INFO) LIKE 'update%')`,
        [heldId],
      )
      if (blocked.length >= count) return
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    assert.fail(`no ${count} statement(s) waiting on the organisation row's lock`)
  }

  /** Locks the org row on its own connection, runs `start` (not awaited), waits until it blocks, then runs `whileHeld` and commits. */
  async function withHeldLock<T>(start: () => Promise<T>[], whileHeld: (conn: mysql.PoolConnection) => Promise<void>): Promise<T[]> {
    const conn = await pool!.getConnection()
    let saves: Promise<T>[] = []
    try {
      await conn.query('START TRANSACTION')
      await conn.query('SELECT settings FROM organisations WHERE id = ? FOR UPDATE', [orgId])
      const [[{ id }]] = (await conn.query('SELECT CONNECTION_ID() AS id')) as unknown as [[{ id: number }]]
      saves = start()
      // Surface a save's failure only once awaited below; until then it is expected to be waiting.
      for (const save of saves) save.catch(() => undefined)
      await waitForBlocked(id, saves.length)
      await whileHeld(conn)
      await conn.query('COMMIT')
    } catch (err) {
      await conn.query('ROLLBACK').catch(() => undefined)
      throw err
    } finally {
      conn.release()
    }
    return Promise.all(saves)
  }

  before(async () => {
    orgs = await import('./OrganisationService')
    assert.ok(isRetentionValue(RETENTION))
    orgId = (await orgs.createOrganisation({ actorId: SEED_ADMIN_ID, name: 'Spec Settings Race Org', slug: `spec-race-${stamp}` })).id
  })

  after(async () => {
    if (orgId) {
      await pool!.query('DELETE FROM audit_log WHERE org_id = ?', [orgId])
      await pool!.query('DELETE FROM role_definitions WHERE org_id = ?', [orgId])
      await pool!.query('DELETE FROM organisations WHERE id = ?', [orgId])
    }
    await pool!.end()
  })

  it('a retention key committed while a run-policy save waits is kept, with the new policy', async () => {
    await pool!.query('UPDATE organisations SET settings = NULL WHERE id = ?', [orgId])
    await pool!.query('DELETE FROM audit_log WHERE org_id = ?', [orgId])
    await withHeldLock(
      () => [orgs.updateOrganisation({ actorId: SEED_ADMIN_ID, orgId, runPolicies: { allowReopeningTestRuns: 'never' } })],
      async (conn) => {
        await conn.query(
          `UPDATE organisations SET settings = JSON_SET(COALESCE(settings, JSON_OBJECT()), '$.${AUTOMATION_RETENTION_SETTING}', ?) WHERE id = ?`,
          [RETENTION, orgId],
        )
      },
    )
    assert.deepEqual(await settings(), { [AUTOMATION_RETENTION_SETTING]: RETENTION, allowReopeningTestRuns: 'never' })
    // The audit row's old value is what the save really replaced: the locked row, retention key included.
    const audit = await auditRows()
    assert.equal(audit.length, 1)
    assert.deepEqual(audit[0].old_value, { settings: { [AUTOMATION_RETENTION_SETTING]: RETENTION } })
    assert.deepEqual(audit[0].new_value, { settings: { [AUTOMATION_RETENTION_SETTING]: RETENTION, allowReopeningTestRuns: 'never' } })
  })

  it('two run-policy saves of different keys at the same moment both persist', async () => {
    await pool!.query('UPDATE organisations SET settings = ? WHERE id = ?', [JSON.stringify({ [AUTOMATION_RETENTION_SETTING]: RETENTION }), orgId])
    await pool!.query('DELETE FROM audit_log WHERE org_id = ?', [orgId])
    await withHeldLock(
      () => [
        orgs.updateOrganisation({ actorId: SEED_ADMIN_ID, orgId, runPolicies: { allowReopeningTestRuns: 'admins_only' } }),
        orgs.updateOrganisation({ actorId: SEED_ADMIN_ID, orgId, runPolicies: { allowEditingTestResults: 'never' } }),
      ],
      async () => undefined,
    )
    assert.deepEqual(await settings(), {
      [AUTOMATION_RETENTION_SETTING]: RETENTION,
      allowReopeningTestRuns: 'admins_only',
      allowEditingTestResults: 'never',
    })
    assert.equal((await auditRows()).length, 2)
  })

  it('a save whose policies already hold their values writes nothing and adds no audit row', async () => {
    const stored = { [AUTOMATION_RETENTION_SETTING]: RETENTION, allowReopeningTestRuns: 'never' }
    await pool!.query('UPDATE organisations SET settings = ? WHERE id = ?', [JSON.stringify(stored), orgId])
    await pool!.query('DELETE FROM audit_log WHERE org_id = ?', [orgId])
    const updated = await orgs.updateOrganisation({ actorId: SEED_ADMIN_ID, orgId, runPolicies: { allowReopeningTestRuns: 'never' } })
    assert.deepEqual(updated.runPolicies, { allowReopeningTestRuns: 'never', allowEditingTestResults: 'unlimited' })
    assert.deepEqual(await settings(), stored)
    assert.equal((await auditRows()).length, 0)
  })
})
