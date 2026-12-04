/**
 * N-WI-22 (support tickets in Testlane): the typed client for `/api/support/**` and the support flag route.
 *
 * Branches `support-tickets-report` (Report an issue, Help › My tickets) and `support-tickets-desk` (the Tickets
 * area) import this. Each function takes the body in the contract (packages/db/src/support/contract.ts, task-01's
 * "API contract") and returns the `data` shape; a refusal throws `TestlaneApiError` with the contract's `code` and,
 * where the route sends them, `details` (SUPPORT_INVALID_TRANSITION: `{ from, to }`). Browser session only.
 */

import type { ApiErrorBody, ApiSuccessBody } from '@/lib/api/types'
import type {
  AddTicketLinkBody,
  AssignBody,
  CreateTicketBody,
  ListTicketsQuery,
  RcaBody,
  ReopenBody,
  ReplyBody,
  SetUserSupportBody,
  SetUserSupportResult,
  SupportStaffList,
  SupportStaffMember,
  Ticket,
  TicketEvent,
  TicketLink,
  TicketList,
  TransitionBody,
  UpdateTicketBody,
} from '@testlane/db/support/contract'
import { testlaneFetch } from './fetch'
import { TestlaneApiError } from './project-client'

export * from '@testlane/db/support/contract'
export { TestlaneApiError }

async function call<T>(path: string, init: Omit<RequestInit, 'body'> & { body?: unknown } = {}): Promise<T> {
  const { body, ...rest } = init
  const res = await testlaneFetch(path, {
    credentials: 'same-origin',
    ...rest,
    ...(body !== undefined ? { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } } : {}),
  })
  if (res.status === 204) return undefined as T
  let json: ApiSuccessBody<T> | ApiErrorBody | null = null
  try {
    json = (await res.json()) as ApiSuccessBody<T> | ApiErrorBody
  } catch {
    json = null
  }
  if (!res.ok) {
    const err = json && 'error' in json ? json.error : { code: 'UNKNOWN', message: res.statusText }
    // N-WI-22: keep the request ID, so the UI can show it with the error.
    throw new TestlaneApiError(
      err.code,
      err.message,
      'details' in err ? err.details : undefined,
      ('requestId' in err ? err.requestId : undefined) ?? res.headers.get('X-Request-Id') ?? undefined,
    )
  }
  return (json as ApiSuccessBody<T>).data
}

const ticketPath = (ticketId: string) => `/api/support/tickets/${encodeURIComponent(ticketId)}`

export function createTicket(body: CreateTicketBody): Promise<Ticket> {
  return call('/api/support/tickets', { method: 'POST', body })
}

export function listTickets(query: ListTicketsQuery = {}): Promise<TicketList> {
  const p = new URLSearchParams()
  if (query.scope) p.set('scope', query.scope)
  if (query.queue) p.set('queue', query.queue)
  if (query.state?.length) p.set('state', query.state.join(','))
  if (query.q) p.set('q', query.q)
  if (query.cursor) p.set('cursor', query.cursor)
  if (query.limit) p.set('limit', String(query.limit))
  const qs = p.toString()
  return call(`/api/support/tickets${qs ? `?${qs}` : ''}`)
}

/** A ticket by ULID or ref (`SUP-12`). Opening it as its reporter marks staff replies as seen. */
export function getTicket(ticketId: string): Promise<Ticket> {
  return call(ticketPath(ticketId))
}

/** `visibility` is required for support (`public` or `internal`) and must be `public` or left out for the reporter. */
export function replyToTicket(ticketId: string, body: ReplyBody): Promise<TicketEvent> {
  return call(`${ticketPath(ticketId)}/replies`, { method: 'POST', body })
}

export function transitionTicket(ticketId: string, body: TransitionBody): Promise<Ticket> {
  return call(`${ticketPath(ticketId)}/transition`, { method: 'POST', body })
}

export function confirmTicket(ticketId: string): Promise<Ticket> {
  return call(`${ticketPath(ticketId)}/confirm`, { method: 'POST' })
}

export function reopenTicket(ticketId: string, body: ReopenBody = {}): Promise<Ticket> {
  return call(`${ticketPath(ticketId)}/reopen`, { method: 'POST', body })
}

export function updateTicket(ticketId: string, body: UpdateTicketBody): Promise<Ticket> {
  return call(ticketPath(ticketId), { method: 'PATCH', body })
}

/** Pick up = your own id; null unassigns. */
export function assignTicket(ticketId: string, assigneeUserId: string | null): Promise<Ticket> {
  const body: AssignBody = { assigneeUserId }
  return call(`${ticketPath(ticketId)}/assign`, { method: 'POST', body })
}

export function addTicketLink(ticketId: string, body: AddTicketLinkBody): Promise<TicketLink> {
  return call(`${ticketPath(ticketId)}/links`, { method: 'POST', body })
}

export function removeTicketLink(ticketId: string, linkId: string): Promise<void> {
  return call(`${ticketPath(ticketId)}/links/${encodeURIComponent(linkId)}`, { method: 'DELETE' })
}

export function draftRca(ticketId: string, body: RcaBody): Promise<TicketEvent> {
  return call(`${ticketPath(ticketId)}/rca`, { method: 'POST', body })
}

export function approveRca(ticketId: string, eventId: string): Promise<TicketEvent> {
  return call(`${ticketPath(ticketId)}/rca/${encodeURIComponent(eventId)}/approve`, { method: 'POST' })
}

export async function listSupportStaff(): Promise<SupportStaffMember[]> {
  return (await call<SupportStaffList>('/api/support/staff')).staff
}

/** Super Admin only. `lead: true` needs a tier. */
export function setUserSupport(userId: string, body: SetUserSupportBody): Promise<SetUserSupportResult> {
  return call(`/api/admin/users/${encodeURIComponent(userId)}/support`, { method: 'PATCH', body })
}
