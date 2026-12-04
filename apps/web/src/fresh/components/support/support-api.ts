/**
 * N-WI-22: the ticket API as the reporter side uses it. The UI imports nothing else for tickets.
 *
 * Re-exports the client written by `support-tickets-model` (`@/lib/testlane/support-client`, typed by
 * `@testlane/db/support/contract`). Task-02 built the UI against an in-memory stub here; task-03 removed it.
 */
import type { TicketListItem } from '@/lib/testlane/support-client'

export {
  confirmTicket,
  createTicket,
  getTicket,
  listTickets,
  reopenTicket,
  replyToTicket,
  transitionTicket,
} from '@/lib/testlane/support-client'
export type {
  CreateTicketBody,
  ListTicketsQuery,
  Ticket,
  TicketEvent,
  TicketKind,
  TicketLink,
  TicketListItem,
  TicketState,
  Urgency,
  WaitingReason,
} from '@/lib/testlane/support-client'

/** True when the signed-in user reported this ticket. */
export function isOwnTicket(t: Pick<TicketListItem, 'reporter'>, meId: string | null): boolean {
  return !!meId && t.reporter.userId === meId
}
