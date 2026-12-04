/**
 * N-WI-22 (support tickets in Testlane), task-01: the support tables as MySQL builds them. A ticket gets its global
 * `number` (SUP-<n>) from AUTO_INCREMENT and starts with empty tags; deleting it cascades its events, links and
 * pauses; deleting its reporter keeps the ticket with `reporter_user_id` null (name and email stay). The user
 * support columns default to no flag. Tasks 02 and 03 extend this file.
 * Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts).
 * Run from packages/db: pnpm test:support-db
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { eq } from 'drizzle-orm'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createId } from '../src/utils/id'
import { ticketRef } from '../src/support/contract'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

after(async () => {
  await pool?.end()
})

type Row = Record<string, unknown>
async function rows(sql: string, params: unknown[] = []): Promise<Row[]> {
  const [r] = (await pool!.query(sql, params)) as unknown as [Row[]]
  return r
}

describe('support tables (N-WI-22 task-01)', { skip }, () => {
  const stamp = Date.now().toString(36)
  const reporterId = createId()
  let schema: typeof import('../schema')
  let db: typeof import('../src/index').db

  before(async () => {
    schema = await import('../schema')
    ;({ db } = await import('../src/index'))
    const [role] = await rows('SELECT id FROM role_definitions WHERE org_id = ? AND is_built_in = 1 AND name = ?', [
      SEED_ORG_ID,
      'Viewer',
    ])
    await pool!.query(
      'INSERT INTO users (id, org_id, email, name, role_definition_id, is_active) VALUES (?, ?, ?, ?, ?, 1)',
      [reporterId, SEED_ORG_ID, `spec-sup-${stamp}@example.test`, `Spec Support ${stamp}`, role!.id],
    )
  })

  async function insertTicket(summary: string): Promise<string> {
    const id = createId()
    await db.insert(schema.supportTickets).values({
      id,
      orgId: SEED_ORG_ID,
      reporterUserId: reporterId,
      reporterName: `Spec Support ${stamp}`,
      reporterEmail: `spec-sup-${stamp}@example.test`,
      summary,
      description: 'It broke.',
      kind: 'problem',
      urgency: 'blocks',
      priority: 'P3',
      tags: [],
    })
    return id
  }

  it('a new user has no support flag', async () => {
    const [u] = await rows('SELECT support_tier, support_lead FROM users WHERE id = ?', [reporterId])
    assert.equal(u!.support_tier, null)
    assert.equal(Number(u!.support_lead), 0)
  })

  it('a ticket row inserts with number assigned, empty tags and the column defaults', async () => {
    const a = await insertTicket(`Spec A ${stamp}`)
    const b = await insertTicket(`Spec B ${stamp}`)
    const [ra] = await db.select().from(schema.supportTickets).where(eq(schema.supportTickets.id, a))
    const [rb] = await db.select().from(schema.supportTickets).where(eq(schema.supportTickets.id, b))
    assert.ok(Number.isInteger(ra!.number) && ra!.number > 0)
    assert.ok(rb!.number > ra!.number, 'numbers rise')
    assert.match(ticketRef(ra!.number), /^SUP-\d+$/)
    assert.deepEqual(ra!.tags, [])
    assert.equal(ra!.state, 'new')
    assert.equal(ra!.impact, 'one_user')
    assert.equal(ra!.tier, 'sda')
    assert.equal(ra!.source, 'testlane')
    assert.equal(ra!.priorityOverridden, false)
    assert.equal(ra!.reopenedCount, 0)
    await pool!.query('DELETE FROM support_tickets WHERE id IN (?, ?)', [a, b])
  })

  it('deleting a ticket cascades its events, links and pauses', async () => {
    const t = await insertTicket(`Spec cascade ${stamp}`)
    await db.insert(schema.supportEvents).values({
      ticketId: t,
      kind: 'created',
      visibility: 'public',
      actorKind: 'reporter',
      actorUserId: reporterId,
      actorName: 'Spec',
    })
    await db.insert(schema.supportLinks).values({
      ticketId: t,
      kind: 'jira',
      targetType: 'jira_issue',
      targetKey: 'TESTLANE-123',
      createdBy: reporterId,
    })
    await db.insert(schema.supportPauses).values({ ticketId: t, reason: 'jira', startedAt: new Date() })
    const count = async () =>
      Promise.all(
        ['support_events', 'support_links', 'support_pauses'].map(async (table) => {
          const [r] = await rows(`SELECT COUNT(*) AS n FROM ${table} WHERE ticket_id = ?`, [t])
          return Number(r!.n)
        }),
      )
    assert.deepEqual(await count(), [1, 1, 1])
    await pool!.query('DELETE FROM support_tickets WHERE id = ?', [t])
    assert.deepEqual(await count(), [0, 0, 0])
  })

  it('a duplicate link (same ticket, kind, target type and key) is refused', async () => {
    const t = await insertTicket(`Spec link ${stamp}`)
    const link = { ticketId: t, kind: 'testlane' as const, targetType: 'test_run' as const, targetKey: 'TR-1' }
    await db.insert(schema.supportLinks).values(link)
    await assert.rejects(db.insert(schema.supportLinks).values(link), /Duplicate entry/)
    await pool!.query('DELETE FROM support_tickets WHERE id = ?', [t])
  })

  it('deleting the reporter keeps the ticket, with reporter_user_id null and the copied name and email', async () => {
    const t = await insertTicket(`Spec reporter ${stamp}`)
    await db.insert(schema.supportEvents).values({
      ticketId: t,
      kind: 'reply',
      visibility: 'public',
      actorKind: 'reporter',
      actorUserId: reporterId,
      actorName: 'Spec',
      body: 'hello',
    })
    await pool!.query('DELETE FROM users WHERE id = ?', [reporterId])
    const [r] = await rows('SELECT reporter_user_id, reporter_email FROM support_tickets WHERE id = ?', [t])
    assert.equal(r!.reporter_user_id, null)
    assert.equal(r!.reporter_email, `spec-sup-${stamp}@example.test`)
    const [e] = await rows('SELECT actor_user_id, actor_name FROM support_events WHERE ticket_id = ?', [t])
    assert.equal(e!.actor_user_id, null)
    assert.equal(e!.actor_name, 'Spec')
    await pool!.query('DELETE FROM support_tickets WHERE id = ?', [t])
  })
})
