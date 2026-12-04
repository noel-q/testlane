/**
 * N-WI-22 (support tickets in Testlane), task-03: support emails through the outbox, and the 7-day auto-close (by the
 * scheduler job and on read). Asserts on `email_messages` rows. One `it` per Done-when row.
 * Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts); it removes what it made.
 * Run from packages/db: pnpm test:support-db
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createId } from '../src/utils/id'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

type Mail = { to_address: string; template_key: string; subject: string; body_text: string; body_html: string; org_id: string | null }

async function rows<T = Record<string, unknown>>(q: string, params: unknown[] = []): Promise<T[]> {
  const [r] = (await pool!.query(q, params)) as unknown as [T[]]
  return r
}

const DAY = 24 * 60 * 60 * 1000

describe('support emails and auto-close (N-WI-22 task-03)', { skip }, () => {
  let svc: typeof import('./SupportTicketService')
  const stamp = Date.now().toString(36)
  const email = (tag: string) => `spec-supn-${tag}-${stamp}@example.test`
  const u = { reporter: createId(), support1: createId(), support2: createId(), plain: createId() }
  const made: string[] = []

  before(async () => {
    svc = await import('./SupportTicketService')
    const [viewer] = await rows<{ id: string }>("SELECT id FROM role_definitions WHERE org_id = ? AND is_built_in = 1 AND name = 'Viewer'", [SEED_ORG_ID])
    const add = (id: string, tag: string, tier: string | null) =>
      pool!.query('INSERT INTO users (id, org_id, email, name, role_definition_id, is_active, support_tier) VALUES (?, ?, ?, ?, ?, 1, ?)', [
        id, SEED_ORG_ID, email(tag), `Spec Supn ${tag}`, viewer!.id, tier,
      ])
    await add(u.reporter, 'reporter', null)
    await add(u.support1, 'support1', 'sda')
    await add(u.support2, 'support2', 'se')
    await add(u.plain, 'plain', null)
  })

  after(async () => {
    if (!pool) return
    if (made.length) {
      await pool.query("DELETE FROM email_messages WHERE related_entity_type = 'support_ticket' AND related_entity_id IN (?)", [made])
      await pool.query("DELETE FROM audit_log WHERE entity_id IN (?)", [made])
      await pool.query('DELETE FROM support_tickets WHERE id IN (?)', [made])
    }
    const ids = Object.values(u)
    await pool.query('DELETE FROM audit_log WHERE actor_id IN (?)', [ids])
    await pool.query('DELETE FROM users WHERE id IN (?)', [ids])
    await pool.end()
  })

  const mails = (ticketId: string) =>
    rows<Mail>("SELECT to_address, template_key, subject, body_text, body_html, org_id FROM email_messages WHERE related_entity_type = 'support_ticket' AND related_entity_id = ? ORDER BY created_at, id", [ticketId])

  async function create(summary = `Spec supn ${stamp} ${createId().slice(-6)}`, context?: unknown) {
    const t = await svc.createTicket({ actorId: u.reporter, summary, description: 'It broke.', kind: 'problem', urgency: 'slows', context })
    made.push(t.id)
    return t
  }

  /** Active support staff right now (the flag, or an active Super Admin): every one gets a staff email. */
  async function staffEmails(): Promise<string[]> {
    return (await svc.listStaff({ actorId: u.support1 })).map((s) => s.email.toLowerCase())
  }

  it('create: one support.received to the reporter and one to each active support user; none to a user without the flag', async () => {
    const t = await create()
    const m = await mails(t.id)
    const staff = await staffEmails()
    assert.ok(staff.includes(email('support1')) && staff.includes(email('support2')), 'two seeded support users')
    const received = m.filter((x) => x.template_key === 'support.received')
    assert.equal(received.length, 1 + staff.length)
    assert.equal(received.filter((x) => x.to_address === email('reporter')).length, 1)
    for (const s of staff) assert.equal(received.filter((x) => x.to_address === s).length, 1, s)
    assert.equal(m.filter((x) => x.to_address === email('plain')).length, 0)
    const toReporter = received.find((x) => x.to_address === email('reporter'))!
    assert.equal(toReporter.subject, `We received your ticket ${t.ref}`)
    assert.ok(toReporter.body_text.includes(`/help?tab=tickets&ticket=${t.ref}`))
    const toStaff = received.find((x) => x.to_address === email('support1'))!
    assert.ok(toStaff.body_text.includes(`/support/tickets/${t.ref}`))
    // Staff copies are queued with no org (Testlane's own SMTP); the reporter's under the ticket's org.
    assert.equal(toStaff.org_id, null)
    assert.equal(toReporter.org_id, SEED_ORG_ID)
    assert.ok(received.filter((x) => x.to_address !== email('reporter')).every((x) => x.org_id === null))
    // So the org's Admin › Email queue (what GET /api/admin/email/queue returns to an org Administrator) shows the
    // reporter's mail and no staff copy.
    const { getEmailQueueSummary } = await import('./EmailService')
    const queue = await getEmailQueueSummary({ orgId: SEED_ORG_ID, includeSystem: false })
    const shown = JSON.stringify(queue.recent)
    for (const s of staff) assert.ok(!shown.includes(s), `staff address ${s} in the org's queue`)
    // A reporter's email never names an organisation; staff's does.
    const [{ name: orgName }] = await rows<{ name: string }>('SELECT name FROM organisations WHERE id = ?', [SEED_ORG_ID])
    assert.ok(!toReporter.body_text.includes(orgName!) && !toReporter.body_html.includes(orgName!))
    assert.ok(toStaff.body_text.includes(orgName!))
  })

  it('a public staff reply mails the reporter with its text; a note mails nothing; an RCA draft nothing, its approval one', async () => {
    const t = await create()
    const before = (await mails(t.id)).length
    await svc.addReply({ actorId: u.support1, ticketId: t.id, body: `secret note ${stamp}`, visibility: 'internal' })
    assert.equal((await mails(t.id)).length, before)
    await svc.addReply({ actorId: u.support1, ticketId: t.id, body: `Try clearing the filter ${stamp}`, visibility: 'public' })
    let m = await mails(t.id)
    assert.equal(m.length, before + 1)
    const reply = m.at(-1)!
    assert.deepEqual([reply.to_address, reply.template_key], [email('reporter'), 'support.update'])
    assert.ok(reply.body_text.includes(`Try clearing the filter ${stamp}`))
    const draft = await svc.draftRca({ actorId: u.support1, ticketId: t.id, body: `draft cause ${stamp}` })
    assert.equal((await mails(t.id)).length, before + 1)
    await svc.setUserSupport({ actorId: '01SEED00000000000000000002', userId: u.support2, tier: 'se', lead: true })
    await svc.approveRca({ actorId: u.support2, ticketId: t.id, eventId: draft.id })
    m = await mails(t.id)
    assert.equal(m.length, before + 2)
    assert.equal(m.at(-1)!.subject, `Root cause for ${t.ref}`)
    assert.equal(m.at(-1)!.to_address, email('reporter'))
    await svc.setUserSupport({ actorId: '01SEED00000000000000000002', userId: u.support2, tier: 'se', lead: false })
  })

  it('waiting on the reporter and resolved mail the reporter; other moves and triage mail nobody', async () => {
    const t = await create()
    const before = (await mails(t.id)).length
    await svc.updateTriage({ actorId: u.support1, ticketId: t.id, patch: { tags: ['x'] } })
    await svc.assignTicket({ actorId: u.support1, ticketId: t.id, assigneeUserId: u.support1 })
    await svc.addLink({ actorId: u.support1, ticketId: t.id, kind: 'jira', targetType: 'jira_issue', targetKey: 'X-9' })
    await svc.transition({ actorId: u.support1, ticketId: t.id, to: 'waiting', waitingReason: 'jira' })
    assert.equal((await mails(t.id)).length, before)
    await svc.transition({ actorId: u.support1, ticketId: t.id, to: 'waiting', waitingReason: 'reporter' })
    await svc.transition({ actorId: u.support1, ticketId: t.id, to: 'resolved' })
    const m = (await mails(t.id)).slice(before)
    assert.deepEqual(m.map((x) => [x.to_address, x.subject]), [
      [email('reporter'), `${t.ref} is waiting for you`],
      [email('reporter'), `${t.ref} is resolved`],
    ])
    assert.ok(m[1]!.body_text.includes('Confirm the fix, or reopen'))
  })

  it('a reporter reply mails the assignee only; on an unassigned ticket every support user', async () => {
    const assigned = await create()
    await svc.assignTicket({ actorId: u.support1, ticketId: assigned.id, assigneeUserId: u.support2 })
    let before = (await mails(assigned.id)).length
    await svc.addReply({ actorId: u.reporter, ticketId: assigned.id, body: `still broken ${stamp}` })
    let m = (await mails(assigned.id)).slice(before)
    assert.deepEqual(m.map((x) => [x.to_address, x.template_key]), [[email('support2'), 'support.reporter_replied']])
    assert.equal(m[0]!.org_id, null)
    assert.ok(m[0]!.body_text.includes(`still broken ${stamp}`))

    const open = await create()
    before = (await mails(open.id)).length
    await svc.addReply({ actorId: u.reporter, ticketId: open.id, body: 'hello?' })
    m = (await mails(open.id)).slice(before)
    const staff = await staffEmails()
    assert.equal(m.length, staff.length)
    assert.deepEqual(m.map((x) => x.to_address).sort(), [...staff].sort())
    assert.ok(m.every((x) => x.template_key === 'support.reporter_replied'))

    // Reopen, confirm and cancel by the reporter tell the assignee too.
    await svc.transition({ actorId: u.support1, ticketId: assigned.id, to: 'resolved' })
    before = (await mails(assigned.id)).length
    await svc.reopenTicket({ actorId: u.reporter, ticketId: assigned.id, body: 'nope' })
    await svc.transition({ actorId: u.support1, ticketId: assigned.id, to: 'resolved' })
    await svc.confirmTicket({ actorId: u.reporter, ticketId: assigned.id })
    m = (await mails(assigned.id)).slice(before).filter((x) => x.template_key === 'support.reporter_replied')
    assert.deepEqual(m.map((x) => x.to_address), [email('support2'), email('support2')])
    const c = await create()
    before = (await mails(c.id)).length
    await svc.transition({ actorId: u.reporter, ticketId: c.id, to: 'cancelled' })
    assert.equal((await mails(c.id)).slice(before).length, staff.length)
  })

  it('no queued support email holds a note, a draft or any context field', async () => {
    const ctx = {
      v: 1,
      capturedAt: new Date().toISOString(),
      route: { path: `/DP/testruns/ctx-route-${stamp}`, module: 'testruns' },
      records: { projectKey: `CTXKEY${stamp}` },
      build: `ctx-build-${stamp}`,
      browser: `ctx-browser-${stamp}`,
      viewport: '1x1',
      role: `ctx-role-${stamp}`,
      errors: [{ at: new Date().toISOString(), message: `ctx-error-${stamp}` }],
      failedCalls: [{ at: new Date().toISOString(), method: 'GET', path: `/api/ctx-call-${stamp}`, status: 500, code: 'X', requestId: `ctx-req-${stamp}` }],
    }
    const t = await create(undefined, ctx)
    await svc.addReply({ actorId: u.support1, ticketId: t.id, body: `NOTE-${stamp}`, visibility: 'internal' })
    await svc.draftRca({ actorId: u.support1, ticketId: t.id, body: `DRAFT-${stamp}` })
    await svc.addReply({ actorId: u.support1, ticketId: t.id, body: 'public answer', visibility: 'public' })
    await svc.addReply({ actorId: u.reporter, ticketId: t.id, body: 'thanks' })
    await svc.transition({ actorId: u.support1, ticketId: t.id, to: 'resolved' })
    const all = await rows<Mail>("SELECT body_text, body_html FROM email_messages WHERE related_entity_type = 'support_ticket' AND related_entity_id IN (?)", [made])
    assert.ok(all.length > 0)
    const forbidden = [`NOTE-${stamp}`, `DRAFT-${stamp}`, `ctx-route-${stamp}`, `CTXKEY${stamp}`, `ctx-build-${stamp}`, `ctx-browser-${stamp}`, `ctx-role-${stamp}`, `ctx-error-${stamp}`, `ctx-call-${stamp}`, `ctx-req-${stamp}`, `secret note ${stamp}`]
    // (`draft cause` is the RCA the earlier test approved: once approved it is public and mailed, as it should be.)
    for (const mail of all) for (const f of forbidden) assert.ok(!mail.body_text.includes(f) && !mail.body_html.includes(f), f)
  })

  it('auto-close: 7 days after Resolved the job closes it (event, email, audit); 6 days 23 hours stays; by read too; the limit holds', async () => {
    const now = new Date()
    const due = await create()
    const notYet = await create()
    const byRead = await create()
    for (const t of [due, notYet, byRead]) await svc.transition({ actorId: u.support1, ticketId: t.id, to: 'resolved' })
    const setResolved = (id: string, ms: number) => pool!.query('UPDATE support_tickets SET resolved_at = ? WHERE id = ?', [new Date(now.getTime() - ms), id])
    await setResolved(due.id, 7 * DAY + 60_000)
    await setResolved(notYet.id, 7 * DAY - 60 * 60 * 1000)
    await setResolved(byRead.id, 8 * DAY)

    // The job, through the registry (what POST /api/scheduler/tick runs), narrowed by the limit first.
    const before = (await mails(due.id)).length
    const limited = await svc.closeDueResolvedTickets({ limit: 1, now, ticketIds: [due.id, byRead.id] })
    assert.equal(limited.closed, 1, 'the limit holds')
    // The oldest (8 days) closed first: put it back to resolved for the read test.
    await pool!.query("UPDATE support_tickets SET state = 'resolved', closed_at = NULL WHERE id = ?", [byRead.id])
    await pool!.query("DELETE FROM support_events WHERE ticket_id = ? AND kind = 'auto_closed'", [byRead.id])
    await pool!.query("DELETE FROM audit_log WHERE entity_id = ? AND action = 'support.auto_closed'", [byRead.id])
    await pool!.query("DELETE FROM email_messages WHERE related_entity_id = ? AND subject LIKE '% is closed'", [byRead.id])
    const { SCHEDULER_JOBS } = await import('../src/scheduler/jobs')
    const job = SCHEDULER_JOBS.find((j) => j.key === 'support.auto-close')!
    assert.ok(job.leaseMinutes < job.everyMinutes)
    // The job runs over every due ticket; protect byRead from it so the read test has one left.
    await setResolved(byRead.id, 6 * DAY)
    const outcome = await job.run()
    assert.equal(outcome.status, 'ok')
    const [d] = await rows<{ state: string; closed_at: Date | null }>('SELECT state, closed_at FROM support_tickets WHERE id = ?', [due.id])
    assert.equal(d!.state, 'closed')
    const ev = await rows<{ kind: string; visibility: string; actor_kind: string }>("SELECT kind, visibility, actor_kind FROM support_events WHERE ticket_id = ? AND kind = 'auto_closed'", [due.id])
    assert.deepEqual(ev, [{ kind: 'auto_closed', visibility: 'public', actor_kind: 'system' }])
    const closedMail = (await mails(due.id)).slice(before)
    assert.deepEqual(closedMail.map((x) => [x.to_address, x.subject]), [[email('reporter'), `${due.ref} is closed`]])
    const au = await rows<{ actor_id: string | null }>("SELECT actor_id FROM audit_log WHERE entity_id = ? AND action = 'support.auto_closed'", [due.id])
    assert.deepEqual(au, [{ actor_id: null }])
    const [n] = await rows<{ state: string }>('SELECT state FROM support_tickets WHERE id = ?', [notYet.id])
    assert.equal(n!.state, 'resolved', '6 days 23 hours stays resolved')

    // By read: GET as the reporter closes it first.
    await setResolved(byRead.id, 8 * DAY)
    const read = await svc.getTicket({ actorId: u.reporter, ticketId: byRead.id })
    assert.equal(read.state, 'closed')
    assert.equal(read.events.filter((e) => e.kind === 'auto_closed').length, 1)
    assert.equal((await mails(byRead.id)).filter((x) => x.subject === `${byRead.ref} is closed`).length, 1)
    assert.equal((await rows("SELECT id FROM audit_log WHERE entity_id = ? AND action = 'support.auto_closed'", [byRead.id])).length, 1)
    // Read again: nothing more.
    await svc.getTicket({ actorId: u.reporter, ticketId: byRead.id })
    assert.equal(read.events.filter((e) => e.kind === 'auto_closed').length, 1)
    assert.equal((await mails(byRead.id)).filter((x) => x.subject === `${byRead.ref} is closed`).length, 1)
  })

  it('a list also closes due tickets before it answers', async () => {
    const t = await create()
    await svc.transition({ actorId: u.support1, ticketId: t.id, to: 'resolved' })
    await pool!.query('UPDATE support_tickets SET resolved_at = ? WHERE id = ?', [new Date(Date.now() - 7 * DAY - 60_000), t.id])
    const list = await svc.listTickets({ actorId: u.reporter })
    assert.equal(list.tickets.find((x) => x.id === t.id)?.state, 'closed')
  })
})
