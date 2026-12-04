/**
 * N-WI-22 (support tickets in Testlane), task-03: who is emailed about a ticket, through the outbox.
 *
 * | Event                                        | Reporter                         | Support                                   |
 * | Created                                      | support.received                 | support.received (staff) to every support user |
 * | Public staff reply, RCA approved             | support.update                   | —                                         |
 * | To waiting with reason reporter              | support.update                   | —                                         |
 * | To resolved                                  | support.update (confirm/reopen)  | —                                         |
 * | Auto-closed                                  | support.update                   | —                                         |
 * | Reporter reply, reopen, confirm, cancel      | —                                | support.reporter_replied to the assignee, else every support user |
 * | Internal note, triage, assign, link, draft   | none                             | none                                      |
 *
 * Called by SupportTicketService after its transaction commits: an email failure never rolls back a ticket write, so
 * each enqueue's error is logged (template and ticket ref only, never an address or a body) and swallowed. Mail to
 * the reporter is queued under the ticket's org (its SMTP settings); staff copies are queued with no org (Testlane's
 * own SMTP), so another org's address never shows in a customer org's Admin › Email queue (hub, 2026-11-25; the
 * task said the ticket's org for both). Never an internal note, an RCA draft or the context;
 * a reporter's email never names an organisation; no reply-by-email token.
 */

import { and, eq, isNotNull, or } from 'drizzle-orm'
import { organisations, roleDefinitions, supportTickets, users } from '../../schema'
import { enqueueEmail } from '../../services/EmailService'
import { renderSupportEmail, type SupportEmailInput, type SupportReporterAction } from '../../services/email-templates'
import { appBaseUrl } from '../app-url'
import { db } from '../index'
import { logger } from '../logger'
import { effectiveSupport, ticketRef } from './contract'

export type SupportNotifyEvent =
  | { kind: 'created' }
  | { kind: 'staff_reply'; body: string }
  | { kind: 'rca_approved'; body: string | null }
  | { kind: 'waiting_reporter' }
  | { kind: 'resolved' }
  | { kind: 'auto_closed' }
  | { kind: 'reporter_activity'; action: SupportReporterAction; body?: string | null }

/** The reporter's link: Help › My tickets (branch support-tickets-report builds it). */
export function reporterTicketLink(ref: string): string {
  return `${appBaseUrl()}/help?tab=tickets&ticket=${encodeURIComponent(ref)}`
}

/** Staff's link: the Tickets area (branch support-tickets-desk builds it). */
export function staffTicketLink(ref: string): string {
  return `${appBaseUrl()}/support/tickets/${encodeURIComponent(ref)}`
}

type Recipient = { id: string | null; name: string; email: string }

/** Every active user who counts as support (the flag, or an active Super Admin), in every org. */
async function supportStaff(): Promise<Recipient[]> {
  const rows = await db
    .select({
      id: users.id,
      name: users.name,
      email: users.email,
      isActive: users.isActive,
      level: roleDefinitions.level,
      supportTier: users.supportTier,
      supportLead: users.supportLead,
    })
    .from(users)
    .innerJoin(roleDefinitions, eq(roleDefinitions.id, users.roleDefinitionId))
    .where(and(eq(users.isActive, true), or(isNotNull(users.supportTier), eq(roleDefinitions.level, 0))))
  return rows
    .filter((r) => effectiveSupport({ isActive: r.isActive, roleLevel: r.level, supportTier: r.supportTier, supportLead: r.supportLead }))
    .map((r) => ({ id: r.id, name: r.name, email: r.email }))
}

/** The assignee when they still count as support; else every support user. */
async function assigneeOrAllStaff(assigneeUserId: string | null): Promise<Recipient[]> {
  const staff = await supportStaff()
  if (assigneeUserId) {
    const assignee = staff.find((s) => s.id === assigneeUserId)
    if (assignee) return [assignee]
  }
  return staff
}

/** Queues the emails for one ticket event. Never throws. */
export async function notifySupportEvent(event: SupportNotifyEvent, ticketId: string, actorId: string | null = null): Promise<number> {
  try {
    const [t] = await db
      .select({
        id: supportTickets.id,
        number: supportTickets.number,
        summary: supportTickets.summary,
        orgId: supportTickets.orgId,
        orgName: organisations.name,
        reporterName: supportTickets.reporterName,
        reporterEmail: supportTickets.reporterEmail,
        assigneeUserId: supportTickets.assigneeUserId,
      })
      .from(supportTickets)
      .leftJoin(organisations, eq(organisations.id, supportTickets.orgId))
      .where(eq(supportTickets.id, ticketId))
      .limit(1)
    if (!t) return 0
    const ref = ticketRef(t.number)
    const base = { ref, summary: t.summary }
    const toReporter = { id: null, name: t.reporterName, email: t.reporterEmail }
    // `staff`: a copy to support staff, queued with no org (Testlane's own SMTP), never under the ticket's org.
    const mails: Array<{ to: Recipient; input: SupportEmailInput; staff?: true }> = []

    switch (event.kind) {
      case 'created':
        mails.push({ to: toReporter, input: { key: 'support.received', audience: 'reporter', name: t.reporterName, link: reporterTicketLink(ref), ...base } })
        for (const s of await supportStaff()) {
          mails.push({
            staff: true,
            to: s,
            input: { key: 'support.received', audience: 'staff', name: s.name, link: staffTicketLink(ref), orgName: t.orgName, reporterName: t.reporterName, ...base },
          })
        }
        break
      case 'staff_reply':
      case 'rca_approved':
      case 'waiting_reporter':
      case 'resolved':
      case 'auto_closed': {
        const change = { staff_reply: 'reply', rca_approved: 'rca', waiting_reporter: 'waiting', resolved: 'resolved', auto_closed: 'auto_closed' } as const
        const body = event.kind === 'staff_reply' || event.kind === 'rca_approved' ? event.body : null
        mails.push({
          to: toReporter,
          input: { key: 'support.update', change: change[event.kind], name: t.reporterName, link: reporterTicketLink(ref), body, ...base },
        })
        break
      }
      case 'reporter_activity':
        for (const s of await assigneeOrAllStaff(t.assigneeUserId)) {
          mails.push({
            staff: true,
            to: s,
            input: {
              key: 'support.reporter_replied',
              action: event.action,
              name: s.name,
              link: staffTicketLink(ref),
              reporterName: t.reporterName,
              orgName: t.orgName,
              body: event.body ?? null,
              ...base,
            },
          })
        }
        break
    }

    let queued = 0
    for (const m of mails) {
      try {
        const rendered = renderSupportEmail(m.input)
        await enqueueEmail({
          to: m.to.email,
          subject: rendered.subject,
          bodyText: rendered.bodyText,
          bodyHtml: rendered.bodyHtml,
          templateKey: m.input.key,
          // Staff are the platform operator's (Noel and the hub, 2026-11-25): their copies never sit in a customer org's queue or use its SMTP.
          orgId: m.staff ? null : t.orgId,
          relatedEntityType: 'support_ticket',
          relatedEntityId: t.id,
          actorId,
        })
        queued++
      } catch (err) {
        logger.warn(`[support] ${m.input.key} for ${ref} was not queued: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    return queued
  } catch (err) {
    logger.warn(`[support] notification for ticket ${ticketId} failed: ${err instanceof Error ? err.message : String(err)}`)
    return 0
  }
}
