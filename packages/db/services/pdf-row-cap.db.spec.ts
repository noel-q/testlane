/**
 * WI-219: the organisation's PDF export row limit is stored, audited and set only by a Super Admin; unset reads
 * as the default, and a Super Admin working in another organisation reads that organisation's limit. Writes data,
 * so it runs only on a disposable database (src/testing/disposable-db.ts).
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/pdf-row-cap.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { PDF_ROW_CAP_DEFAULT } from '../src/export/pdf-row-cap'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

// Seed users: SEED_ADMIN_ID is a Super Admin (level 0); this one (grace.holloway) is the seed org's Administrator.
const SEED_ADMINISTRATOR_ID = '01SEED00000000000000000020'

describe('PDF export row limit', { skip }, () => {
  let orgs: typeof import('./OrganisationService')
  const stamp = Date.now().toString(36)
  let otherOrgId = ''
  let seedSettingsBefore: unknown = null
  let activeOrgBefore: string | null = null
  const startedAt = new Date(Date.now() - 1000)

  async function rows<T>(query: string, params: unknown[]): Promise<T[]> {
    const [result] = await pool!.query(query, params)
    return result as T[]
  }
  async function rejects(fn: () => Promise<unknown>, code: string) {
    await assert.rejects(fn, (err: unknown) => (err as { code?: string }).code === code)
  }
  async function settingsOf(orgId: string): Promise<Record<string, string> | null> {
    const [row] = await rows<{ settings: Record<string, string> | null }>('SELECT settings FROM organisations WHERE id = ?', [orgId])
    return row?.settings ?? null
  }
  async function auditCount(orgId: string): Promise<number> {
    const [row] = await rows<{ n: number }>(
      "SELECT COUNT(*) n FROM audit_log WHERE org_id = ? AND action = 'organisation.settings_updated' AND created_at >= ?",
      [orgId, startedAt],
    )
    return Number(row.n)
  }

  before(async () => {
    orgs = await import('./OrganisationService')
    seedSettingsBefore = await settingsOf(SEED_ORG_ID)
    const [sa] = await rows<{ active_org_id: string | null }>('SELECT active_org_id FROM users WHERE id = ?', [SEED_ADMIN_ID])
    activeOrgBefore = sa?.active_org_id ?? null
    otherOrgId = (await orgs.createOrganisation({ actorId: SEED_ADMIN_ID, name: 'Spec PDF Cap Org', slug: `spec-pdf-${stamp}` })).id
  })

  after(async () => {
    await pool!.query('UPDATE users SET active_org_id = ? WHERE id = ?', [activeOrgBefore, SEED_ADMIN_ID])
    await pool!.query('UPDATE organisations SET settings = ? WHERE id = ?', [
      seedSettingsBefore === null ? null : JSON.stringify(seedSettingsBefore),
      SEED_ORG_ID,
    ])
    await pool!.query(
      "DELETE FROM audit_log WHERE org_id = ? AND action = 'organisation.settings_updated' AND created_at >= ?",
      [SEED_ORG_ID, startedAt],
    )
    if (otherOrgId) {
      await pool!.query('DELETE FROM audit_log WHERE org_id = ?', [otherOrgId])
      await pool!.query('DELETE FROM role_definitions WHERE org_id = ?', [otherOrgId])
      await pool!.query('DELETE FROM organisations WHERE id = ?', [otherOrgId])
    }
    await pool!.end()
  })

  it('reads the default with no key, and lists it on the org', async () => {
    await pool!.query('UPDATE organisations SET settings = NULL WHERE id = ?', [SEED_ORG_ID])
    assert.equal(await orgs.pdfRowCapForActor(SEED_ADMINISTRATOR_ID), PDF_ROW_CAP_DEFAULT)
    const listed = (await orgs.listOrganisations(SEED_ADMIN_ID)).find((o) => o.id === otherOrgId)
    assert.equal(listed?.pdfRowCap, PDF_ROW_CAP_DEFAULT)
    assert.equal('settings' in (listed ?? {}), false, 'raw settings never leave the service')
  })

  it('a Super Admin sets their own org: stored, other keys kept, one audit row', async () => {
    await pool!.query('UPDATE organisations SET settings = ? WHERE id = ?', [
      JSON.stringify({ allowReopeningTestRuns: 'never', keepMe: 'yes' }),
      SEED_ORG_ID,
    ])
    const item = await orgs.setOrgPdfRowCap({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, pdfRowCap: 3000 })
    assert.equal(item.pdfRowCap, 3000)
    assert.equal(item.runPolicies.allowReopeningTestRuns, 'never')
    assert.deepEqual(await settingsOf(SEED_ORG_ID), { allowReopeningTestRuns: 'never', keepMe: 'yes', pdfExportRowCap: '3000' })
    const audit = await rows<{ actor_id: string; entity_type: string; old_value: unknown; new_value: unknown }>(
      "SELECT actor_id, entity_type, old_value, new_value FROM audit_log WHERE org_id = ? AND action = 'organisation.settings_updated' AND created_at >= ?",
      [SEED_ORG_ID, startedAt],
    )
    assert.equal(audit.length, 1)
    assert.equal(audit[0].actor_id, SEED_ADMIN_ID)
    assert.equal(audit[0].entity_type, 'organisation')
    assert.deepEqual(audit[0].old_value, { settings: { allowReopeningTestRuns: 'never', keepMe: 'yes' } })
    assert.deepEqual(audit[0].new_value, { settings: { allowReopeningTestRuns: 'never', keepMe: 'yes', pdfExportRowCap: '3000' } })
    assert.equal(await orgs.pdfRowCapForActor(SEED_ADMINISTRATOR_ID), 3000)
  })

  it('the same value again writes nothing and records nothing', async () => {
    await orgs.setOrgPdfRowCap({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, pdfRowCap: 3000 })
    assert.equal(await auditCount(SEED_ORG_ID), 1)
  })

  it('a Super Admin sets another org: stored there, one audit row there', async () => {
    await orgs.updateOrganisation({ actorId: SEED_ADMIN_ID, orgId: otherOrgId, runPolicies: { allowEditingTestResults: 'admins_only' } })
    const before = await auditCount(otherOrgId)
    const item = await orgs.setOrgPdfRowCap({ actorId: SEED_ADMIN_ID, orgId: otherOrgId, pdfRowCap: 3000 })
    assert.equal(item.pdfRowCap, 3000)
    assert.deepEqual(await settingsOf(otherOrgId), { allowEditingTestResults: 'admins_only', pdfExportRowCap: '3000' })
    assert.equal(await auditCount(otherOrgId), before + 1)
  })

  it('refuses 99, 10,001 and 2.5 and writes nothing', async () => {
    const before = await settingsOf(otherOrgId)
    for (const pdfRowCap of [99, 10_001, 2.5, Number.NaN]) {
      await rejects(() => orgs.setOrgPdfRowCap({ actorId: SEED_ADMIN_ID, orgId: otherOrgId, pdfRowCap }), 'INVALID_INPUT')
    }
    assert.deepEqual(await settingsOf(otherOrgId), before)
  })

  it('accepts the bounds, 100 and 10,000', async () => {
    assert.equal((await orgs.setOrgPdfRowCap({ actorId: SEED_ADMIN_ID, orgId: otherOrgId, pdfRowCap: 100 })).pdfRowCap, 100)
    assert.equal((await orgs.setOrgPdfRowCap({ actorId: SEED_ADMIN_ID, orgId: otherOrgId, pdfRowCap: 10_000 })).pdfRowCap, 10_000)
  })

  it('refuses an Administrator, even on their own org, and an unknown org', async () => {
    const before = await auditCount(SEED_ORG_ID)
    await rejects(
      () => orgs.setOrgPdfRowCap({ actorId: SEED_ADMINISTRATOR_ID, orgId: SEED_ORG_ID, pdfRowCap: 4000 }),
      'INSUFFICIENT_PERMISSIONS',
    )
    await rejects(
      () => orgs.setOrgPdfRowCap({ actorId: SEED_ADMINISTRATOR_ID, orgId: otherOrgId, pdfRowCap: 4000 }),
      'INSUFFICIENT_PERMISSIONS',
    )
    await rejects(
      () => orgs.setOrgPdfRowCap({ actorId: SEED_ADMIN_ID, orgId: '01NOSUCHORG000000000000000', pdfRowCap: 4000 }),
      'ORG_NOT_FOUND',
    )
    assert.equal(await auditCount(SEED_ORG_ID), before)
    assert.equal((await settingsOf(SEED_ORG_ID))?.pdfExportRowCap, '3000')
  })

  it("a Super Admin working in org B reads B's limit; a missing actor reads the default", async () => {
    await orgs.setOrgPdfRowCap({ actorId: SEED_ADMIN_ID, orgId: otherOrgId, pdfRowCap: 750 })
    await pool!.query('UPDATE users SET active_org_id = ? WHERE id = ?', [otherOrgId, SEED_ADMIN_ID])
    assert.equal(await orgs.pdfRowCapForActor(SEED_ADMIN_ID), 750)
    await pool!.query('UPDATE users SET active_org_id = NULL WHERE id = ?', [SEED_ADMIN_ID])
    assert.equal(await orgs.pdfRowCapForActor(SEED_ADMIN_ID), 3000)
    assert.equal(await orgs.pdfRowCapForActor('01NOSUCHUSER00000000000000'), PDF_ROW_CAP_DEFAULT)
  })
})
