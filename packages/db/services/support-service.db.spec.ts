/**
 * N-WI-22 (support tickets in Testlane), task-02: the support service against a real database — create, scoping,
 * replies, transitions, triage, assign, RCA, queues, the support flag and audit. One `it` per Done-when row.
 * Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts); it removes what it made.
 * Run from packages/db: pnpm test:support-db
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createId } from '../src/utils/id'
import { TRANSITIONS, TICKET_STATES, type TicketState } from '../src/support/contract'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

type Row = Record<string, unknown>
async function rows(q: string, params: unknown[] = []): Promise<Row[]> {
  const [r] = (await pool!.query(q, params)) as unknown as [Row[]]
  return r
}

const code = (c: string) => (err: unknown) => {
  assert.equal((err as { code?: string }).code, c, `expected ${c}, got ${(err as Error).message}`)
  return true
}

// Monday 2026-11-30 10:00 UTC (GMT): inside business hours.
const T0 = new Date('2026-11-30T10:00:00Z')
const at = (iso: string) => new Date(iso)

describe('support service (N-WI-22 task-02)', { skip }, () => {
  let svc: typeof import('./SupportTicketService')
  const stamp = Date.now().toString(36)
  const u = {
    reporter: createId(),
    reporter2: createId(),
    admin: createId(),
    support: createId(),
    lead: createId(),
    plain: createId(),
    inactiveStaff: createId(),
  }
  const orgB = createId()
  const madeTickets: string[] = []

  before(async () => {
    svc = await import('./SupportTicketService')
    const role: Record<string, string> = {}
    for (const r of await rows('SELECT id, name FROM role_definitions WHERE org_id = ? AND is_built_in = 1', [SEED_ORG_ID])) {
      role[r.name as string] = r.id as string
    }
    const add = (id: string, tag: string, roleId: string, extra: { tier?: string; lead?: boolean; active?: boolean } = {}) =>
      pool!.query(
        'INSERT INTO users (id, org_id, email, name, role_definition_id, is_active, support_tier, support_lead) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [id, SEED_ORG_ID, `spec-sup-${tag}-${stamp}@example.test`, `Spec Sup ${tag}`, roleId, extra.active === false ? 0 : 1, extra.tier ?? null, extra.lead ? 1 : 0],
      )
    await add(u.reporter, 'reporter', role.Viewer!)
    await add(u.reporter2, 'reporter2', role.Viewer!)
    await add(u.admin, 'admin', role.Administrator!)
    await add(u.support, 'support', role.Viewer!, { tier: 'sda' })
    await add(u.lead, 'lead', role.Viewer!, { tier: 'se', lead: true })
    await add(u.plain, 'plain', role.Viewer!)
    await add(u.inactiveStaff, 'inactive', role.Viewer!, { tier: 'sda', active: false })
    await pool!.query('INSERT INTO organisations (id, slug, name) VALUES (?, ?, ?)', [orgB, `spec-sup-b-${stamp}`, `Spec Sup B ${stamp}`])
  })

  after(async () => {
    if (!pool) return
    // Task-03: creating and moving tickets queues support emails; they go with the tickets.
    await pool.query(
      "DELETE e FROM email_messages e JOIN support_tickets t ON t.id = e.related_entity_id WHERE e.related_entity_type = 'support_ticket' AND (t.id IN (?) OR t.org_id = ?)",
      [madeTickets.length ? madeTickets : ['-'], orgB],
    )
    if (madeTickets.length) await pool.query('DELETE FROM support_tickets WHERE id IN (?)', [madeTickets])
    await pool.query("DELETE FROM support_tickets WHERE org_id = ?", [orgB])
    const ids = Object.values(u)
    await pool.query("DELETE FROM audit_log WHERE entity_type = 'support_ticket' AND entity_id IN (?)", [madeTickets.length ? madeTickets : ['-']])
    await pool.query('DELETE FROM audit_log WHERE actor_id IN (?) OR entity_id IN (?)', [ids, ids])
    await pool.query('DELETE FROM users WHERE id IN (?)', [ids])
    await pool.query('DELETE FROM organisations WHERE id = ?', [orgB])
    await pool.end()
  })

  async function create(actorId: string, extra: Partial<Parameters<typeof svc.createTicket>[0]> = {}) {
    const t = await svc.createTicket({
      actorId,
      summary: `Spec ${stamp} ${createId().slice(-6)}`,
      description: 'It broke.',
      kind: 'problem',
      urgency: 'slows',
      now: T0,
      ...extra,
    })
    madeTickets.push(t.id)
    return t
  }

  async function setState(id: string, state: TicketState, extra: Record<string, unknown> = {}) {
    const sets = ['state = ?', ...Object.keys(extra).map((k) => `${k} = ?`)]
    await pool!.query(`UPDATE support_tickets SET ${sets.join(', ')} WHERE id = ?`, [state, ...Object.values(extra), id])
  }

  it('create: SUP-<n> rises, blocks → P3, due times from the clock, context scrubbed, unseen project dropped, category and subcategory pre-set', async () => {
    const a = await create(u.reporter, {
      urgency: 'blocks',
      projectId: createId(),
      context: {
        v: 1,
        capturedAt: T0.toISOString(),
        route: { path: '/DP/testruns?token=abc', module: 'testruns' },
        records: { projectKey: 'DP' },
        errors: [{ at: T0.toISOString(), message: 'failed with Bearer xyz' }],
        failedCalls: [{ at: T0.toISOString(), method: 'GET', path: '/api/runs?token=abc', status: 500, code: 'X', requestId: 'r1' }],
      },
    })
    const b = await create(u.reporter)
    assert.match(a.ref, /^SUP-\d+$/)
    assert.equal(Number(b.ref.slice(4)), Number(a.ref.slice(4)) + 1)
    assert.equal(a.priority, 'P3')
    assert.equal(a.impact, 'one_user')
    assert.equal(a.state, 'new')
    // P3: first response 1 business day, resolution 7 business days, at 17:30 London.
    assert.equal(a.sla.firstResponse.dueAt, '2026-12-01T17:30:00.000Z')
    assert.equal(a.sla.resolution.dueAt, '2026-12-09T17:30:00.000Z')
    const [row] = await rows('SELECT first_response_due_at, resolution_due_at, project_id, context, category, subcategory FROM support_tickets WHERE id = ?', [a.id])
    assert.equal((row!.first_response_due_at as Date).toISOString(), '2026-12-01T17:30:00.000Z')
    assert.equal((row!.resolution_due_at as Date).toISOString(), '2026-12-09T17:30:00.000Z')
    assert.equal(row!.project_id, null)
    assert.equal(row!.category, 'test_runs')
    assert.equal(row!.subcategory, 'not_working')
    const stored = JSON.stringify(row!.context)
    assert.ok(!stored.includes('abc') && !stored.includes('xyz') && !stored.includes('?'), stored)
    const got = JSON.stringify(await svc.getTicket({ actorId: u.reporter, ticketId: a.id, now: T0 }))
    assert.ok(!got.includes('token=abc') && !got.includes('Bearer xyz'))
    assert.equal(a.context?.route.path, '/DP/testruns')
  })

  it('create: a project the reporter can see is kept; Super Admins count as support', async () => {
    const t = await create(SEED_ADMIN_ID, { projectId: '01SEED00000000000000000016' })
    assert.equal(t.projectId, '01SEED00000000000000000016')
    const sa = await svc.getSupportActor(SEED_ADMIN_ID)
    assert.deepEqual(sa?.support, { tier: 'se', lead: true })
    const staff = await svc.listStaff({ actorId: u.support })
    assert.ok(staff.some((s) => s.id === SEED_ADMIN_ID && s.tier === 'se' && s.lead))
    assert.ok(staff.some((s) => s.id === u.lead && s.tier === 'se' && s.lead))
    assert.ok(!staff.some((s) => s.id === u.inactiveStaff || s.id === u.plain))
  })

  it("scoping: another reporter 404; org A's Administrator reads A's ticket without internal events and gets 404 for B's; support in A reads and writes B's; staff list 403 to non-support", async () => {
    const t = await create(u.reporter)
    await svc.addReply({ actorId: u.support, ticketId: t.id, body: 'internal thoughts', visibility: 'internal' })
    await svc.draftRca({ actorId: u.support, ticketId: t.id, body: 'draft rca' })
    await assert.rejects(svc.getTicket({ actorId: u.reporter2, ticketId: t.id }), code('SUPPORT_TICKET_NOT_FOUND'))
    await assert.rejects(svc.getTicket({ actorId: u.reporter2, ticketId: t.ref }), code('SUPPORT_TICKET_NOT_FOUND'))
    const asAdmin = await svc.getTicket({ actorId: u.admin, ticketId: t.ref.toLowerCase() })
    assert.equal(asAdmin.id, t.id)
    assert.ok(asAdmin.events.every((e) => e.visibility === 'public'))
    assert.ok(!asAdmin.events.some((e) => e.kind === 'note' || e.kind === 'rca_draft'))
    assert.equal(asAdmin.allowed.reply, false)
    await assert.rejects(svc.addReply({ actorId: u.admin, ticketId: t.id, body: 'x' }), code('SUPPORT_STAFF_REQUIRED'))
    const asSupport = await svc.getTicket({ actorId: u.support, ticketId: t.id })
    assert.ok(asSupport.events.some((e) => e.kind === 'note') && asSupport.events.some((e) => e.kind === 'rca_draft'))

    // Org B's ticket (reported by email-less import: no Testlane reporter).
    const bId = createId()
    await pool!.query(
      `INSERT INTO support_tickets (id, org_id, reporter_name, reporter_email, summary, description, kind, urgency, priority, tags)
       VALUES (?, ?, 'B person', 'b@example.test', 'B ticket', 'B body', 'problem', 'slows', 'P4', '[]')`,
      [bId, orgB],
    )
    await assert.rejects(svc.getTicket({ actorId: u.admin, ticketId: bId }), code('SUPPORT_TICKET_NOT_FOUND'))
    await assert.rejects(svc.updateTriage({ actorId: u.admin, ticketId: bId, patch: { tags: ['x'] } }), code('SUPPORT_TICKET_NOT_FOUND'))
    const adminList = await svc.listTickets({ actorId: u.admin, scope: 'org' })
    assert.ok(!adminList.tickets.some((x) => x.id === bId))
    assert.equal(adminList.counts, undefined)
    const bAsSupport = await svc.getTicket({ actorId: u.support, ticketId: bId })
    assert.equal(bAsSupport.orgId, orgB)
    const reply = await svc.addReply({ actorId: u.support, ticketId: bId, body: 'On it', visibility: 'public' })
    assert.equal(reply.kind, 'reply')
    await assert.rejects(svc.listStaff({ actorId: u.plain }), code('SUPPORT_STAFF_REQUIRED'))
    await assert.rejects(svc.listTickets({ actorId: u.plain, scope: 'all' }), code('SUPPORT_STAFF_REQUIRED'))
    await assert.rejects(svc.listTickets({ actorId: u.plain, queue: 'new' }), code('SUPPORT_STAFF_REQUIRED'))
  })

  it('replies: visibility rules; first public staff reply is the first response and opens; a note does neither; a reporter reply on waiting/reporter reopens', async () => {
    const t = await create(u.reporter)
    await assert.rejects(svc.addReply({ actorId: u.support, ticketId: t.id, body: 'x' }), code('SUPPORT_VISIBILITY_REQUIRED'))
    await assert.rejects(svc.addReply({ actorId: u.reporter, ticketId: t.id, body: 'x', visibility: 'internal' }), code('SUPPORT_VISIBILITY_REQUIRED'))
    await svc.addReply({ actorId: u.support, ticketId: t.id, body: 'a note', visibility: 'internal', now: at('2026-11-30T10:30:00Z') })
    let [r] = await rows('SELECT state, first_responded_at, last_public_by FROM support_tickets WHERE id = ?', [t.id])
    assert.equal(r!.state, 'new')
    assert.equal(r!.first_responded_at, null)
    assert.equal(r!.last_public_by, 'reporter')
    await svc.addReply({ actorId: u.support, ticketId: t.id, body: 'hello', visibility: 'public', now: at('2026-11-30T11:00:00Z') })
    ;[r] = await rows('SELECT state, first_responded_at, last_public_by FROM support_tickets WHERE id = ?', [t.id])
    assert.equal(r!.state, 'open')
    assert.equal((r!.first_responded_at as Date).toISOString(), '2026-11-30T11:00:00.000Z')
    assert.equal(r!.last_public_by, 'staff')
    const asReporter = await svc.getTicket({ actorId: u.reporter, ticketId: t.id, now: at('2026-11-30T11:30:00Z') })
    assert.equal(asReporter.sla.firstResponse.state, 'met')
    assert.equal(asReporter.unreadForReporter, false)

    await svc.transition({ actorId: u.support, ticketId: t.id, to: 'waiting', waitingReason: 'reporter', now: at('2026-11-30T12:00:00Z') })
    let pauses = await rows('SELECT reason, ended_at FROM support_pauses WHERE ticket_id = ?', [t.id])
    assert.deepEqual(pauses.map((p) => [p.reason, p.ended_at]), [['reporter', null]])
    await svc.addReply({ actorId: u.reporter, ticketId: t.id, body: 'here you go', now: at('2026-11-30T13:00:00Z') })
    ;[r] = await rows('SELECT state, waiting_reason, last_public_by FROM support_tickets WHERE id = ?', [t.id])
    assert.equal(r!.state, 'open')
    assert.equal(r!.waiting_reason, null)
    assert.equal(r!.last_public_by, 'reporter')
    pauses = await rows('SELECT reason, ended_at FROM support_pauses WHERE ticket_id = ?', [t.id])
    assert.equal((pauses[0]!.ended_at as Date).toISOString(), '2026-11-30T13:00:00.000Z')
    const sys = await rows("SELECT actor_kind FROM support_events WHERE ticket_id = ? AND kind = 'state_changed' ORDER BY created_at DESC LIMIT 1", [t.id])
    assert.equal(sys[0]!.actor_kind, 'system')
  })

  it('transitions: every refused move in the table is 409 with details; waiting needs a reason; pausing reasons pause; resolve+reopen keeps one clock; confirm closes; writes to closed are 409 FINAL', async () => {
    const t = await create(u.reporter)
    const reasons: Record<string, 'reporter' | null> = { waiting: 'reporter' }
    for (const from of ['new', 'open', 'waiting', 'resolved'] as const) {
      for (const to of TICKET_STATES) {
        const allowedForSupport = TRANSITIONS[from][to]?.some((r) => r.via === 'transition' && r.actors.includes('support'))
        if (allowedForSupport) continue
        await setState(t.id, from, { waiting_reason: reasons[from] ?? null })
        const reason = to === 'waiting' ? 'jira' : null
        await assert.rejects(
          svc.transition({ actorId: u.support, ticketId: t.id, to, waitingReason: reason }),
          (err: unknown) => {
            const e = err as { code?: string; details?: unknown }
            assert.equal(e.code, 'SUPPORT_INVALID_TRANSITION', `${from} → ${to}`)
            assert.deepEqual(e.details, { from, to })
            return true
          },
        )
      }
      // The reporter may only cancel.
      for (const to of ['open', 'waiting', 'resolved'] as const) {
        await setState(t.id, from, { waiting_reason: reasons[from] ?? null })
        await assert.rejects(
          svc.transition({ actorId: u.reporter, ticketId: t.id, to, waitingReason: to === 'waiting' ? 'jira' : null }),
          code('SUPPORT_INVALID_TRANSITION'),
        )
      }
    }

    const w = await create(u.reporter)
    await assert.rejects(svc.transition({ actorId: u.support, ticketId: w.id, to: 'waiting' }), code('SUPPORT_WAITING_REASON_REQUIRED'))
    await svc.transition({ actorId: u.support, ticketId: w.id, to: 'waiting', waitingReason: 'internal', now: at('2026-11-30T10:10:00Z') })
    assert.equal((await rows('SELECT COUNT(*) n FROM support_pauses WHERE ticket_id = ?', [w.id]))[0]!.n, 0)
    await svc.transition({ actorId: u.support, ticketId: w.id, to: 'waiting', waitingReason: 'jira', now: at('2026-11-30T10:20:00Z') })
    assert.deepEqual((await rows('SELECT reason FROM support_pauses WHERE ticket_id = ? AND ended_at IS NULL', [w.id])).map((p) => p.reason), ['jira'])

    // Resolve at 11:00, reopen at 13:00: the resolved interval is a closed pause on the same clock.
    await svc.transition({ actorId: u.support, ticketId: w.id, to: 'resolved', now: at('2026-11-30T11:00:00Z') })
    const resolved = await svc.getTicket({ actorId: u.support, ticketId: w.id, now: at('2026-11-30T12:00:00Z') })
    assert.equal(resolved.sla.resolution.state, 'met')
    const reopened = await svc.reopenTicket({ actorId: u.reporter, ticketId: w.id, body: 'still broken', now: at('2026-11-30T13:00:00Z') })
    assert.equal(reopened.state, 'open')
    assert.equal(reopened.reopenedCount, 1)
    assert.equal(reopened.resolvedAt, null)
    const pauses = await rows('SELECT reason, started_at, ended_at FROM support_pauses WHERE ticket_id = ? ORDER BY started_at', [w.id])
    assert.deepEqual(pauses.map((p) => [p.reason, (p.ended_at as Date | null)?.toISOString() ?? null]), [
      ['jira', '2026-11-30T11:00:00.000Z'],
      ['resolved', '2026-11-30T13:00:00.000Z'],
    ])
    // P4 resolution (15 business days) moved later by the 2.67 paused business hours (10:20 → 13:00).
    assert.equal(reopened.sla.resolution.state, 'running')
    assert.ok(reopened.events.some((e) => e.kind === 'reopened'))

    await svc.transition({ actorId: u.support, ticketId: w.id, to: 'resolved', now: at('2026-11-30T14:00:00Z') })
    await assert.rejects(svc.confirmTicket({ actorId: u.support, ticketId: w.id }), code('SUPPORT_INVALID_TRANSITION'))
    const closed = await svc.confirmTicket({ actorId: u.reporter, ticketId: w.id, now: at('2026-11-30T15:00:00Z') })
    assert.equal(closed.state, 'closed')
    assert.equal(closed.closedAt, '2026-11-30T15:00:00.000Z')
    await assert.rejects(svc.addReply({ actorId: u.reporter, ticketId: w.id, body: 'x' }), code('SUPPORT_TICKET_FINAL'))
    await assert.rejects(svc.transition({ actorId: u.support, ticketId: w.id, to: 'open' }), code('SUPPORT_TICKET_FINAL'))
    await assert.rejects(svc.updateTriage({ actorId: u.support, ticketId: w.id, patch: { tags: ['x'] } }), code('SUPPORT_TICKET_FINAL'))
    await assert.rejects(svc.assignTicket({ actorId: u.support, ticketId: w.id, assigneeUserId: u.support }), code('SUPPORT_TICKET_FINAL'))
    await assert.rejects(svc.reopenTicket({ actorId: u.reporter, ticketId: w.id }), code('SUPPORT_TICKET_FINAL'))

    const c = await create(u.reporter)
    const cancelled = await svc.transition({ actorId: u.reporter, ticketId: c.id, to: 'cancelled', note: 'never mind' })
    assert.equal(cancelled.state, 'cancelled')
  })

  it('pauses: at most one open pause per ticket, and none overlap (hub review)', async () => {
    const t = await create(u.reporter)
    const openCount = async () => Number((await rows('SELECT COUNT(*) n FROM support_pauses WHERE ticket_id = ? AND ended_at IS NULL', [t.id]))[0]!.n)
    const steps: Array<[string, () => Promise<unknown>]> = [
      ['waiting/jira', () => svc.transition({ actorId: u.support, ticketId: t.id, to: 'waiting', waitingReason: 'jira', now: at('2026-11-30T10:10:00Z') })],
      ['waiting/release', () => svc.transition({ actorId: u.support, ticketId: t.id, to: 'waiting', waitingReason: 'release', now: at('2026-11-30T10:20:00Z') })],
      ['resolved', () => svc.transition({ actorId: u.support, ticketId: t.id, to: 'resolved', now: at('2026-11-30T10:30:00Z') })],
      ['reopen', () => svc.reopenTicket({ actorId: u.reporter, ticketId: t.id, now: at('2026-11-30T10:40:00Z') })],
      ['waiting/reporter', () => svc.transition({ actorId: u.support, ticketId: t.id, to: 'waiting', waitingReason: 'reporter', now: at('2026-11-30T10:50:00Z') })],
      ['waiting/internal', () => svc.transition({ actorId: u.support, ticketId: t.id, to: 'waiting', waitingReason: 'internal', now: at('2026-11-30T11:00:00Z') })],
    ]
    const expectOpen = [1, 1, 1, 0, 1, 0]
    for (const [i, [label, step]] of steps.entries()) {
      await step()
      assert.equal(await openCount(), expectOpen[i], label)
    }
    const pauses = await rows('SELECT reason, started_at, ended_at FROM support_pauses WHERE ticket_id = ? ORDER BY started_at', [t.id])
    assert.deepEqual(pauses.map((p) => p.reason), ['jira', 'release', 'resolved', 'reporter'])
    for (let i = 1; i < pauses.length; i++) {
      assert.ok((pauses[i - 1]!.ended_at as Date).getTime() <= (pauses[i]!.started_at as Date).getTime(), 'no overlap')
    }
  })

  it('triage: impact org on blocks → P1 (calendar clock) and both due times move; an override survives impact; priority null recomputes; one field_changed per change', async () => {
    const t = await create(u.reporter, { urgency: 'blocks' })
    assert.equal(t.priority, 'P3')
    const p1 = await svc.updateTriage({ actorId: u.support, ticketId: t.id, patch: { impact: 'org' }, now: at('2026-11-30T10:05:00Z') })
    assert.equal(p1.priority, 'P1')
    // P1 on the calendar clock: 4 and 24 hours from creation.
    assert.equal(p1.sla.firstResponse.dueAt, '2026-11-30T14:00:00.000Z')
    assert.equal(p1.sla.resolution.dueAt, '2026-12-01T10:00:00.000Z')
    const [r] = await rows('SELECT first_response_due_at, resolution_due_at, resolution_target_minutes FROM support_tickets WHERE id = ?', [t.id])
    assert.equal((r!.first_response_due_at as Date).toISOString(), '2026-11-30T14:00:00.000Z')
    assert.equal((r!.resolution_due_at as Date).toISOString(), '2026-12-01T10:00:00.000Z')
    assert.equal(r!.resolution_target_minutes, 24 * 60)
    const fieldEvents = async () => (await rows("SELECT field FROM support_events WHERE ticket_id = ? AND kind = 'field_changed' ORDER BY created_at, id", [t.id])).map((e) => e.field)
    assert.deepEqual((await fieldEvents()).sort(), ['impact', 'priority'])

    const over = await svc.updateTriage({ actorId: u.support, ticketId: t.id, patch: { priority: 'P4' } })
    assert.equal(over.priority, 'P4')
    assert.equal(over.priorityOverridden, true)
    const still = await svc.updateTriage({ actorId: u.support, ticketId: t.id, patch: { impact: 'team' } })
    assert.equal(still.priority, 'P4')
    const back = await svc.updateTriage({ actorId: u.support, ticketId: t.id, patch: { priority: null } })
    assert.equal(back.priority, 'P2')
    assert.equal(back.priorityOverridden, false)
    const cats = await svc.updateTriage({ actorId: u.support, ticketId: t.id, patch: { category: 'reports', subcategory: 'data', tags: ['a', 'a', ' b '], tier: 'se' } })
    assert.deepEqual([cats.category, cats.subcategory, cats.tags, cats.tier], ['reports', 'data', ['a', 'b'], 'se'])
    const events = await fieldEvents()
    // impact+priority, priority+override, impact, priority+override, category+subcategory+tags+tier.
    assert.equal(events.length, 2 + 2 + 1 + 2 + 4)
    const all = await svc.getTicket({ actorId: u.reporter, ticketId: t.id })
    assert.ok(!all.events.some((e) => e.kind === 'field_changed'), 'field changes are internal')
    await assert.rejects(svc.updateTriage({ actorId: u.reporter, ticketId: t.id, patch: { tags: ['x'] } }), code('SUPPORT_STAFF_REQUIRED'))
  })

  it('assign: a user without the flag → 400; pick-up on a new ticket moves it to open', async () => {
    const t = await create(u.reporter)
    await assert.rejects(svc.assignTicket({ actorId: u.support, ticketId: t.id, assigneeUserId: u.plain }), code('SUPPORT_ASSIGNEE_NOT_STAFF'))
    await assert.rejects(svc.assignTicket({ actorId: u.support, ticketId: t.id, assigneeUserId: u.inactiveStaff }), code('SUPPORT_ASSIGNEE_NOT_STAFF'))
    const picked = await svc.assignTicket({ actorId: u.support, ticketId: t.id, assigneeUserId: u.support })
    assert.equal(picked.state, 'open')
    assert.equal(picked.assignee?.userId, u.support)
    const toSa = await svc.assignTicket({ actorId: u.support, ticketId: t.id, assigneeUserId: SEED_ADMIN_ID })
    assert.equal(toSa.assignee?.userId, SEED_ADMIN_ID)
    const none = await svc.assignTicket({ actorId: u.support, ticketId: t.id, assigneeUserId: null })
    assert.equal(none.assignee, null)
  })

  it('links: testlane, jira and ticket links; a missing ticket ref 404; remove; unknown link 404', async () => {
    const t = await create(u.reporter)
    const other = await create(u.reporter)
    const jira = await svc.addLink({ actorId: u.support, ticketId: t.id, kind: 'jira', targetType: 'jira_issue', targetKey: 'TESTLANE-123' })
    const again = await svc.addLink({ actorId: u.support, ticketId: t.id, kind: 'jira', targetType: 'jira_issue', targetKey: 'TESTLANE-123' })
    assert.equal(again.id, jira.id)
    const rel = await svc.addLink({ actorId: u.support, ticketId: t.id, kind: 'testlane', targetType: 'test_run', targetKey: 'TR-12', projectId: '01SEED00000000000000000016' })
    assert.equal(rel.projectId, '01SEED00000000000000000016')
    const tk = await svc.addLink({ actorId: u.support, ticketId: t.id, kind: 'ticket', targetType: 'ticket', targetKey: other.ref.toLowerCase(), relation: 'duplicate_of' })
    assert.equal(tk.targetKey, other.ref)
    assert.equal(tk.targetId, other.id)
    await assert.rejects(svc.addLink({ actorId: u.support, ticketId: t.id, kind: 'ticket', targetType: 'ticket', targetKey: 'SUP-999999999' }), code('SUPPORT_TICKET_NOT_FOUND'))
    await svc.removeLink({ actorId: u.support, ticketId: t.id, linkId: jira.id })
    await assert.rejects(svc.removeLink({ actorId: u.support, ticketId: t.id, linkId: jira.id }), code('SUPPORT_LINK_NOT_FOUND'))
    const got = await svc.getTicket({ actorId: u.support, ticketId: t.id })
    assert.deepEqual(got.links.map((l) => l.targetKey).sort(), [other.ref, 'TR-12'].sort())
  })

  it('links are hidden from reporters and org Administrators (hub review)', async () => {
    const t = await create(u.reporter)
    const other = await create(u.reporter2)
    await svc.addLink({ actorId: u.support, ticketId: t.id, kind: 'jira', targetType: 'jira_issue', targetKey: 'TESTLANE-9' })
    await svc.addLink({ actorId: u.support, ticketId: t.id, kind: 'ticket', targetType: 'ticket', targetKey: other.ref, relation: 'duplicate_of' })
    for (const actorId of [u.reporter, u.admin]) {
      const seen = await svc.getTicket({ actorId, ticketId: t.id })
      assert.deepEqual(seen.links, [], actorId)
      const text = JSON.stringify(seen)
      assert.ok(!text.includes('TESTLANE-9') && !text.includes(other.id), 'no link key or id anywhere in the answer')
    }
    assert.equal((await svc.getTicket({ actorId: u.support, ticketId: t.id })).links.length, 2)
  })

  it('reopen and confirm close a ticket resolved 7 days ago first, instead of reopening it (hub review)', async () => {
    for (const move of ['reopen', 'confirm'] as const) {
      const t = await create(u.reporter)
      await svc.transition({ actorId: u.support, ticketId: t.id, to: 'resolved' })
      await pool!.query('UPDATE support_tickets SET resolved_at = ? WHERE id = ?', [new Date(Date.now() - 8 * 24 * 60 * 60 * 1000), t.id])
      const call = move === 'reopen'
        ? svc.reopenTicket({ actorId: u.reporter, ticketId: t.id, body: 'still broken' })
        : svc.confirmTicket({ actorId: u.reporter, ticketId: t.id })
      await assert.rejects(call, code('SUPPORT_TICKET_FINAL'))
      const [r] = await rows('SELECT state, reopened_count FROM support_tickets WHERE id = ?', [t.id])
      assert.deepEqual([r!.state, r!.reopened_count], ['closed', 0], move)
      const ev = await rows("SELECT kind FROM support_events WHERE ticket_id = ? AND kind IN ('auto_closed', 'reopened', 'reply')", [t.id])
      assert.deepEqual(ev.map((e) => e.kind), ['auto_closed'], move)
    }
    // A ticket resolved less than 7 days ago still reopens.
    const fresh = await create(u.reporter)
    await svc.transition({ actorId: u.support, ticketId: fresh.id, to: 'resolved' })
    assert.equal((await svc.reopenTicket({ actorId: u.reporter, ticketId: fresh.id })).state, 'open')
  })

  it('create: followUpOf adds a follow_up_of link', async () => {
    const first = await create(u.reporter)
    const follow = await create(u.reporter, { followUpOf: first.ref })
    // Links are support's to read (hub review): the reporter's own answer has none.
    assert.deepEqual(follow.links, [])
    const asSupport = await svc.getTicket({ actorId: u.support, ticketId: follow.id })
    assert.deepEqual(asSupport.links.map((l) => [l.kind, l.relation, l.targetKey]), [['ticket', 'follow_up_of', first.ref]])
    await assert.rejects(create(u.reporter2, { followUpOf: first.ref }), code('SUPPORT_TICKET_NOT_FOUND'))
  })

  it('RCA: a draft is invisible to the reporter; non-lead approve 403; lead approve writes one public rca; second approve 409', async () => {
    const t = await create(u.reporter)
    const draft = await svc.draftRca({ actorId: u.support, ticketId: t.id, body: 'Root cause: a typo' })
    assert.equal(draft.kind, 'rca_draft')
    assert.equal(draft.visibility, 'internal')
    let seen = await svc.getTicket({ actorId: u.reporter, ticketId: t.id })
    assert.ok(!seen.events.some((e) => e.kind === 'rca_draft' || e.body === 'Root cause: a typo'))
    await assert.rejects(svc.approveRca({ actorId: u.support, ticketId: t.id, eventId: draft.id }), code('SUPPORT_LEAD_REQUIRED'))
    const rca = await svc.approveRca({ actorId: u.lead, ticketId: t.id, eventId: draft.id })
    assert.deepEqual([rca.kind, rca.visibility, rca.body], ['rca', 'public', 'Root cause: a typo'])
    await assert.rejects(svc.approveRca({ actorId: u.lead, ticketId: t.id, eventId: draft.id }), code('SUPPORT_RCA_NOT_PENDING'))
    await assert.rejects(svc.approveRca({ actorId: u.lead, ticketId: t.id, eventId: rca.id }), code('SUPPORT_RCA_NOT_PENDING'))
    seen = await svc.getTicket({ actorId: u.reporter, ticketId: t.id })
    assert.equal(seen.events.filter((e) => e.kind === 'rca').length, 1)
    const [{ n }] = (await rows("SELECT COUNT(*) n FROM support_events WHERE ticket_id = ? AND kind = 'rca' AND approved_event_id = ?", [t.id, draft.id])) as [{ n: number }]
    assert.equal(Number(n), 1)
  })

  it('queues: eight seeded tickets land in the right queues for an SDA support user, and counts match the lists', async () => {
    // t1 new P5; t2 new, created Thursday (first response breached); t3 open, mine; t4 open, SE tier, someone else's;
    // t5 waiting/jira, mine; t6 resolved; t7 closed; t8 cancelled. Listed at Monday 11:00.
    const listNow = at('2026-11-30T11:00:00Z')
    const t1 = await create(u.reporter, { urgency: 'minor' })
    const t2 = await create(u.reporter, { urgency: 'blocks', now: at('2026-11-26T10:00:00Z') })
    const t3 = await create(u.reporter)
    const t4 = await create(u.reporter)
    const t5 = await create(u.reporter)
    const t6 = await create(u.reporter)
    const t7 = await create(u.reporter)
    const t8 = await create(u.reporter)
    await svc.assignTicket({ actorId: u.support, ticketId: t3.id, assigneeUserId: u.support, now: T0 })
    await svc.updateTriage({ actorId: u.support, ticketId: t4.id, patch: { tier: 'se' }, now: T0 })
    await svc.assignTicket({ actorId: u.support, ticketId: t4.id, assigneeUserId: u.lead, now: T0 })
    await svc.assignTicket({ actorId: u.support, ticketId: t5.id, assigneeUserId: u.support, now: T0 })
    await svc.transition({ actorId: u.support, ticketId: t5.id, to: 'waiting', waitingReason: 'jira', now: T0 })
    await svc.transition({ actorId: u.support, ticketId: t6.id, to: 'resolved', now: T0 })
    await svc.transition({ actorId: u.support, ticketId: t7.id, to: 'resolved', now: T0 })
    await svc.confirmTicket({ actorId: u.reporter, ticketId: t7.id, now: T0 })
    await svc.transition({ actorId: u.reporter, ticketId: t8.id, to: 'cancelled', now: T0 })
    const mineIds = [t1, t2, t3, t4, t5, t6, t7, t8].map((t) => t.id)
    const label = new Map(mineIds.map((id, i) => [id, `t${i + 1}`]))

    const expected: Record<string, string[]> = {
      new: ['t1', 't2'],
      mine: ['t3', 't5'],
      my_tier: ['t1', 't2', 't3', 't5'],
      waiting: ['t5'],
      breaching_soon: ['t2'],
      resolved: ['t6'],
    }
    let counts: Record<string, number> | undefined
    for (const queue of svc.SUPPORT_QUEUES) {
      const listed: string[] = []
      let cursor: string | null = null
      do {
        const page: Awaited<ReturnType<typeof svc.listTickets>> = await svc.listTickets({ actorId: u.support, queue, cursor, limit: 3, now: listNow })
        counts = page.counts
        listed.push(...page.tickets.map((t) => t.id))
        cursor = page.nextCursor
      } while (cursor)
      assert.equal(new Set(listed).size, listed.length, `${queue}: no repeats across pages`)
      assert.deepEqual(listed.filter((id) => label.has(id)).map((id) => label.get(id)).sort(), expected[queue], queue)
      assert.equal(counts?.[queue], listed.length, `${queue}: counts match the list`)
    }
  })

  it('flag: Administrator 403; lead without tier 400; /api/me profile and GET /api/users show support; audited user.support_changed', async () => {
    const users = await import('./UserService')
    await assert.rejects(svc.setUserSupport({ actorId: u.admin, userId: u.plain, tier: 'sda', lead: false }), code('SUPPORT_SUPER_ADMIN_REQUIRED'))
    await assert.rejects(svc.setUserSupport({ actorId: SEED_ADMIN_ID, userId: u.plain, tier: null, lead: true }), code('SUPPORT_LEAD_NEEDS_TIER'))
    assert.equal((await users.getUserProfile(u.plain))?.support, null)
    const set = await svc.setUserSupport({ actorId: SEED_ADMIN_ID, userId: u.plain, tier: 'se', lead: true })
    assert.deepEqual(set, { userId: u.plain, tier: 'se', lead: true })
    assert.deepEqual((await users.getUserProfile(u.plain))?.support, { tier: 'se', lead: true })
    assert.equal((await users.getUserProfile(u.reporter))?.support, null)
    const list = await users.listUsers(SEED_ADMIN_ID)
    assert.deepEqual(list.find((x) => x.id === u.plain)?.support, { tier: 'se', lead: true })
    assert.equal(list.find((x) => x.id === u.reporter)?.support, null)
    assert.deepEqual(list.find((x) => x.id === SEED_ADMIN_ID)?.support, { tier: 'se', lead: true })
    const audit = await rows("SELECT old_value, new_value FROM audit_log WHERE entity_id = ? AND action = 'user.support_changed'", [u.plain])
    assert.equal(audit.length, 1)
    assert.deepEqual(audit[0]!.new_value, { tier: 'se', lead: true })
    await svc.setUserSupport({ actorId: SEED_ADMIN_ID, userId: u.plain, tier: null, lead: false })
    assert.equal((await users.getUserProfile(u.plain))?.support, null)
  })

  it('flag (!302 review): GET /api/users carries support only for a Super Admin; a left-out field keeps its stored value', async () => {
    const users = await import('./UserService')
    await svc.setUserSupport({ actorId: SEED_ADMIN_ID, userId: u.plain, tier: 'sda', lead: false })
    // An org Administrator's list (and a user summary answered to them) has no support field at all.
    const asAdmin = await users.listUsers(u.admin)
    assert.ok(asAdmin.length > 0)
    assert.ok(asAdmin.every((row) => !('support' in row)), 'an Administrator sees no support field')
    const summary = await users.getUserSummary(u.plain)
    assert.ok(summary && !('support' in (await users.withSupportFor(u.admin, summary))))
    assert.deepEqual((await users.withSupportFor(SEED_ADMIN_ID, summary!)).support, { tier: 'sda', lead: false })
    const asSuperAdmin = await users.listUsers(SEED_ADMIN_ID)
    assert.deepEqual(asSuperAdmin.find((x) => x.id === u.plain)?.support, { tier: 'sda', lead: false })
    // Only what changed: tier alone keeps the stored lead; lead alone keeps the stored tier.
    assert.deepEqual(await svc.setUserSupport({ actorId: SEED_ADMIN_ID, userId: u.plain, tier: 'se' }), { userId: u.plain, tier: 'se', lead: false })
    assert.deepEqual(await svc.setUserSupport({ actorId: SEED_ADMIN_ID, userId: u.plain, lead: true }), { userId: u.plain, tier: 'se', lead: true })
    assert.deepEqual(await svc.setUserSupport({ actorId: SEED_ADMIN_ID, userId: u.plain, tier: 'sda' }), { userId: u.plain, tier: 'sda', lead: true })
    // A Super Admin with nothing stored: changing only the tier stores no lead marker.
    assert.deepEqual(await svc.setUserSupport({ actorId: SEED_ADMIN_ID, userId: SEED_ADMIN_ID, tier: 'sda' }), { userId: SEED_ADMIN_ID, tier: 'sda', lead: false })
    // Clearing the tier clears the lead; lead without any tier is refused.
    assert.deepEqual(await svc.setUserSupport({ actorId: SEED_ADMIN_ID, userId: u.plain, tier: null }), { userId: u.plain, tier: null, lead: false })
    await assert.rejects(svc.setUserSupport({ actorId: SEED_ADMIN_ID, userId: u.plain, lead: true }), code('SUPPORT_LEAD_NEEDS_TIER'))
    await svc.setUserSupport({ actorId: SEED_ADMIN_ID, userId: SEED_ADMIN_ID, tier: null })
  })

  it('flag (N-BUG-78): a password reset answers an org Administrator with no support field, a Super Admin with it', async () => {
    const users = await import('./UserService')
    await svc.setUserSupport({ actorId: SEED_ADMIN_ID, userId: u.plain, tier: 'sda', lead: false })
    // What POST /api/users/[userId]/password answers: setUserPassword's user, passed through withSupportFor.
    const byAdmin = await users.setUserPassword({ actorId: u.admin, userId: u.plain })
    assert.deepEqual(byAdmin.user.support, { tier: 'sda', lead: false }, 'the service itself keeps the full summary')
    assert.ok(!('support' in (await users.withSupportFor(u.admin, byAdmin.user))), 'an Administrator sees no support field')
    const bySuperAdmin = await users.setUserPassword({ actorId: SEED_ADMIN_ID, userId: u.plain })
    assert.deepEqual((await users.withSupportFor(SEED_ADMIN_ID, bySuperAdmin.user)).support, { tier: 'sda', lead: false })
    await svc.setUserSupport({ actorId: SEED_ADMIN_ID, userId: u.plain, tier: null })
  })

  it('audit: every write leaves one support_ticket row and no reply body', async () => {
    const secret = `body-${stamp}-never-in-audit`
    const t = await create(u.reporter, { description: secret })
    const writes: Array<[string, () => Promise<unknown>]> = [
      ['support.replied', () => svc.addReply({ actorId: u.support, ticketId: t.id, body: secret, visibility: 'public' })],
      ['support.noted', () => svc.addReply({ actorId: u.support, ticketId: t.id, body: secret, visibility: 'internal' })],
      ['support.updated', () => svc.updateTriage({ actorId: u.support, ticketId: t.id, patch: { tags: ['x'] } })],
      ['support.assigned', () => svc.assignTicket({ actorId: u.support, ticketId: t.id, assigneeUserId: u.support })],
      ['support.link_added', () => svc.addLink({ actorId: u.support, ticketId: t.id, kind: 'jira', targetType: 'jira_issue', targetKey: 'X-1' })],
      ['support.rca_drafted', () => svc.draftRca({ actorId: u.support, ticketId: t.id, body: secret })],
      ['support.state_changed', () => svc.transition({ actorId: u.support, ticketId: t.id, to: 'resolved' })],
      ['support.state_changed', () => svc.reopenTicket({ actorId: u.reporter, ticketId: t.id, body: secret })],
    ]
    for (const [, w] of writes) await w()
    const link = (await svc.getTicket({ actorId: u.support, ticketId: t.id })).links[0]!
    await svc.removeLink({ actorId: u.support, ticketId: t.id, linkId: link.id })
    const draft = (await rows("SELECT id FROM support_events WHERE ticket_id = ? AND kind = 'rca_draft'", [t.id]))[0]!.id as string
    await svc.approveRca({ actorId: u.lead, ticketId: t.id, eventId: draft })
    const audit = await rows("SELECT action, entity_type, project_id, org_id, old_value, new_value, metadata FROM audit_log WHERE entity_id = ? ORDER BY created_at, id", [t.id])
    const actions = audit.map((a) => a.action as string).sort()
    const expectedActions = ['support.created', ...writes.map(([a]) => a), 'support.link_removed', 'support.rca_approved'].sort()
    assert.deepEqual(actions, expectedActions)
    for (const a of audit) {
      assert.equal(a.entity_type, 'support_ticket')
      assert.equal(a.project_id, null)
      assert.equal(a.org_id, SEED_ORG_ID)
      assert.ok(!JSON.stringify(a).includes(secret), `${a.action} holds a body`)
      assert.equal((a.metadata as { ref?: string }).ref, t.ref)
    }
  })
})
