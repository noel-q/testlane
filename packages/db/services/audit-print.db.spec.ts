/**
 * The Audit Trail export's row functions (WI-219, PDF export alongside CSV): each returns the newest rows up to the
 * cap with `truncated`, behind the same gate as its CSV function; a Super Admin working in org B reads only B's rows.
 * Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts).
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/audit-print.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createTwoOrgs, type TwoOrgs } from '../src/testing/two-orgs'
import { createId } from '../src/utils/id'
import { InsufficientPermissionsError } from '../src/rbac/assert-min-role'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

const DP = '01SEED00000000000000000016'
const SEED_EDITOR_ID = '01SEED00000000000000000006' // Owen, Editor on DP

describe('Audit Trail export rows (WI-219)', { skip }, () => {
  let audit: typeof import('./AuditService')
  let two: TwoOrgs
  const entityId = createId()
  const rowIds: string[] = []
  const noAuditRole = createId()
  const noAuditUser = createId()
  const noAuditMembership = createId()
  let activeOrgBefore: string | null = null
  const filters = { entityType: 'test_case', entityId }

  async function rows<T>(query: string, params: unknown[]): Promise<T[]> {
    const [result] = await pool!.query(query, params)
    return result as T[]
  }

  before(async () => {
    audit = await import('./AuditService')
    two = await createTwoOrgs(pool!)
    const [sa] = await rows<{ active_org_id: string | null }>('SELECT active_org_id FROM users WHERE id = ?', [SEED_ADMIN_ID])
    activeOrgBefore = sa?.active_org_id ?? null
    // Five rows on one entity of DP, by the Editor, one second apart (oldest first).
    const base = Date.now() - 60_000
    for (let i = 0; i < 5; i++) {
      const id = createId()
      rowIds.push(id)
      await pool!.query(
        `INSERT INTO audit_log (id, org_id, project_id, entity_type, entity_id, action, actor_id, new_value, created_at)
         VALUES (?, NULL, ?, 'test_case', ?, 'case.updated', ?, ?, ?)`,
        [id, DP, entityId, SEED_EDITOR_ID, JSON.stringify({ title: `Spec print ${i}`, secret: 'NEWVALUE-MARKER' }), new Date(base + i * 1000)],
      )
    }
    // A custom role (level 6) whose permissions are the Viewer's minus Audit Trail view, on DP.
    const [viewer] = await rows<{ permissions: unknown }>(
      "SELECT permissions FROM role_definitions WHERE org_id = ? AND name = 'Viewer' AND is_built_in = 1",
      [SEED_ORG_ID],
    )
    const perms = typeof viewer.permissions === 'string' ? JSON.parse(viewer.permissions) : (viewer.permissions as Record<string, boolean>)
    perms['auditLog.view'] = false
    await pool!.query(
      'INSERT INTO role_definitions (id, org_id, name, level, is_built_in, permissions) VALUES (?, ?, ?, 6, 0, ?)',
      [noAuditRole, SEED_ORG_ID, `Spec no audit ${entityId.slice(-6)}`, JSON.stringify(perms)],
    )
    await pool!.query(
      'INSERT INTO users (id, org_id, email, name, role_definition_id, is_active) VALUES (?, ?, ?, ?, ?, 1)',
      [noAuditUser, SEED_ORG_ID, `spec-noaudit-${entityId.slice(-8).toLowerCase()}@example.test`, 'Spec No Audit', noAuditRole],
    )
    await pool!.query('INSERT INTO project_roles (id, project_id, user_id, role_definition_id) VALUES (?, ?, ?, ?)', [
      noAuditMembership, DP, noAuditUser, noAuditRole,
    ])
  })

  after(async () => {
    await pool!.query('UPDATE users SET active_org_id = ? WHERE id = ?', [activeOrgBefore, SEED_ADMIN_ID])
    if (rowIds.length) await pool!.query('DELETE FROM audit_log WHERE id IN (?)', [rowIds])
    await pool!.query('DELETE FROM project_roles WHERE id = ?', [noAuditMembership])
    await pool!.query('DELETE FROM users WHERE id = ?', [noAuditUser])
    await pool!.query('DELETE FROM role_definitions WHERE id = ?', [noAuditRole])
    await two.cleanup()
    await pool!.end()
  })

  it('the project rows: the newest three of five with a cap of 3, truncated; all five under the cap', async () => {
    const capped = await audit.exportAuditLogRows({ actorId: SEED_ADMIN_ID, projectId: DP, filters, maxRows: 3 })
    assert.deepEqual(capped.rows.map((r) => r.id), [rowIds[4], rowIds[3], rowIds[2]])
    assert.equal(capped.truncated, true)
    assert.equal(capped.projectSlug, 'dp')
    assert.ok(capped.projectName)
    const all = await audit.exportAuditLogRows({ actorId: SEED_ADMIN_ID, projectId: DP, filters, maxRows: 5 })
    assert.equal(all.rows.length, 5)
    assert.equal(all.truncated, false)
  })

  it('maxRows is clamped to 1..10,000', async () => {
    const zero = await audit.exportAuditLogRows({ actorId: SEED_ADMIN_ID, projectId: DP, filters, maxRows: 0 })
    assert.equal(zero.rows.length, 1)
    assert.equal(zero.truncated, true)
    const huge = await audit.exportAuditLogRows({ actorId: SEED_ADMIN_ID, projectId: DP, filters, maxRows: 1e9 })
    assert.equal(huge.rows.length, 5)
  })

  it('My history rows: the newest three of the Editor’s five, truncated', async () => {
    const mine = await audit.exportMyAuditLogRows({ actorId: SEED_EDITOR_ID, filters, maxRows: 3 })
    assert.deepEqual(mine.rows.map((r) => r.id), [rowIds[4], rowIds[3], rowIds[2]])
    assert.equal(mine.truncated, true)
  })

  it('the org rows: the newest three, truncated, with the project filter', async () => {
    const org = await audit.exportOrgAuditLogRows({ actorId: SEED_ADMIN_ID, filters, projectId: DP, maxRows: 3 })
    assert.deepEqual(org.rows.map((r) => r.id), [rowIds[4], rowIds[3], rowIds[2]])
    assert.equal(org.truncated, true)
    assert.equal(org.rows[0].projectKey, 'DP')
  })

  it('a user without Audit Trail view is refused by the rows function exactly as by the CSV', async () => {
    const codeOf = async (fn: () => Promise<unknown>) => {
      try {
        await fn()
        return 'resolved'
      } catch (err) {
        return `${(err as Error).name}:${(err as { code?: string }).code ?? ''}`
      }
    }
    const fromRows = await codeOf(() => audit.exportAuditLogRows({ actorId: noAuditUser, projectId: DP, filters, maxRows: 3 }))
    const fromCsv = await codeOf(() => audit.exportAuditLogCsv({ actorId: noAuditUser, projectId: DP, filters }))
    assert.notEqual(fromRows, 'resolved')
    assert.equal(fromRows, fromCsv)
  })

  it('a non-admin is refused by the org rows function exactly as by the CSV', async () => {
    await assert.rejects(() => audit.exportOrgAuditLogRows({ actorId: SEED_EDITOR_ID, filters, maxRows: 3 }), InsufficientPermissionsError)
    await assert.rejects(() => audit.exportOrgAuditLogCsv({ actorId: SEED_EDITOR_ID, filters }), InsufficientPermissionsError)
  })

  it("an org B project is refused on the project rows; A's Super Admin working in B reads only B's rows", async () => {
    await assert.rejects(() => audit.exportAuditLogRows({ actorId: SEED_EDITOR_ID, projectId: two.projectB, maxRows: 3 }))
    await pool!.query('UPDATE users SET active_org_id = ? WHERE id = ?', [two.orgB, SEED_ADMIN_ID])
    const inB = await audit.exportOrgAuditLogRows({ actorId: SEED_ADMIN_ID, maxRows: 10_000 })
    assert.ok(inB.rows.length > 0, 'org B has rows from its fixture')
    const [bProjects] = await pool!.query('SELECT id FROM projects WHERE org_id = ?', [two.orgB])
    const bProjectIds = new Set((bProjects as Array<{ id: string }>).map((p) => p.id))
    for (const row of inB.rows) assert.ok(row.projectId === null || bProjectIds.has(row.projectId), `row ${row.id} is B's`)
    assert.equal(inB.rows.some((r) => rowIds.includes(r.id)), false)
    // A's project as the filter holds none of A's rows while working in B.
    const aFilter = await audit.exportOrgAuditLogRows({ actorId: SEED_ADMIN_ID, filters, projectId: DP, maxRows: 10 })
    assert.equal(aFilter.rows.length, 0)
    await pool!.query('UPDATE users SET active_org_id = ? WHERE id = ?', [activeOrgBefore, SEED_ADMIN_ID])
  })

  it('the CSV functions keep their header and rows over the row functions', async () => {
    const csv = await audit.exportAuditLogCsv({ actorId: SEED_ADMIN_ID, projectId: DP, filters })
    assert.equal(csv.rowCount, 5)
    assert.equal(csv.truncated, false)
    assert.equal(csv.projectSlug, 'dp')
    const lines = csv.csv.replace(/^﻿/, '').trimEnd().split('\r\n')
    assert.equal(lines[0], '"When (UTC)","Actor","Actor status","Action","Entity type","Entity ref","Entity id","Project","Old value","New value"')
    assert.equal(lines.length, 6)
    assert.ok(csv.csv.startsWith('﻿'))
    const all = await audit.exportAuditLogRows({ actorId: SEED_ADMIN_ID, projectId: DP, filters, maxRows: audit.AUDIT_EXPORT_MAX_ROWS })
    assert.equal(csv.csv, audit.auditRowsToCsv(all.rows))
    const mine = await audit.exportMyAuditLogCsv({ actorId: SEED_EDITOR_ID, filters })
    assert.equal(mine.rowCount, 5)
    const org = await audit.exportOrgAuditLogCsv({ actorId: SEED_ADMIN_ID, filters, projectId: DP })
    assert.equal(org.rowCount, 5)
  })
})
