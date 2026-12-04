/**
 * N-WI-22: the reporter's words for ticket states, fields and timeline events. Pure, so the unit tests cover them.
 */
import type { TicketEvent, TicketKind, TicketListItem, TicketState, Urgency } from './support-api'

export const KIND_OPTIONS: Array<{ value: TicketKind; label: string }> = [
  { value: 'problem', label: 'Problem' },
  { value: 'question', label: 'Question' },
  { value: 'request', label: 'Request' },
  { value: 'feedback', label: 'Feedback' },
]

export const URGENCY_OPTIONS: Array<{ value: Urgency; label: string }> = [
  { value: 'blocks', label: 'Blocks my work' },
  { value: 'slows', label: 'Slows me down' },
  { value: 'minor', label: 'Minor' },
]

export const SUMMARY_MAX = 200
export const DESCRIPTION_MAX = 10_000

const STATE_WORDS: Record<TicketState, string> = {
  new: 'New',
  open: 'Open',
  waiting: 'Waiting on support',
  resolved: 'Resolved',
  closed: 'Closed',
  cancelled: 'Withdrawn',
}

/** The state as the reporter reads it: "Waiting on you" when support is waiting for the reporter. */
export function ticketStateLabel(t: Pick<TicketListItem, 'state' | 'waitingReason'>): string {
  if (t.state === 'waiting' && t.waitingReason === 'reporter') return 'Waiting on you'
  return STATE_WORDS[t.state]
}

/**
 * A plain state word, for the timeline ("changed the state from Open to Resolved"). The API's `state_changed` values
 * are `{ state, waitingReason }`; a bare state string is read too.
 */
export function stateWord(value: unknown): string {
  const v = value && typeof value === 'object' ? (value as { state?: unknown; waitingReason?: unknown }) : { state: value }
  if (typeof v.state !== 'string' || !(v.state in STATE_WORDS)) return 'another state'
  const waitingReason = typeof v.waitingReason === 'string' ? (v.waitingReason as TicketListItem['waitingReason']) : null
  return ticketStateLabel({ state: v.state as TicketState, waitingReason })
}

export type TicketFilter = 'open' | 'resolved' | 'all'

export const FILTER_OPTIONS: Array<{ value: TicketFilter; label: string }> = [
  { value: 'open', label: 'Open' },
  { value: 'resolved', label: 'Resolved' },
  { value: 'all', label: 'All' },
]

/** The `state` list a filter asks the API for; null for every state. */
export function filterStates(filter: TicketFilter): TicketState[] | null {
  if (filter === 'open') return ['new', 'open', 'waiting']
  if (filter === 'resolved') return ['resolved', 'closed']
  return null
}

export function kindLabel(kind: TicketKind): string {
  return KIND_OPTIONS.find((o) => o.value === kind)?.label ?? kind
}

export function urgencyLabel(urgency: Urgency): string {
  return URGENCY_OPTIONS.find((o) => o.value === urgency)?.label ?? urgency
}

/** One timeline line in plain words; the body (a reply's text) is shown under it. Null hides the event. */
export function describeEvent(e: TicketEvent): string | null {
  const who = e.actor.kind === 'system' ? 'Testlane' : e.actor.name
  switch (e.kind) {
    case 'created':
      return `${who} reported this`
    case 'reply':
      return `${who} replied`
    case 'state_changed':
      return `${who} changed the state from ${stateWord(e.oldValue)} to ${stateWord(e.newValue)}`
    case 'reopened':
      return `${who} reopened the ticket`
    case 'auto_closed':
      return 'Closed automatically 7 days after it was resolved'
    case 'assigned':
      return `${who} picked this up`
    case 'field_changed':
      return `${who} changed ${e.field ?? 'a field'}`
    case 'link_added':
      return `${who} linked a related item`
    case 'link_removed':
      return `${who} removed a link`
    case 'rca':
      return 'Root cause analysis'
    default:
      // Internal kinds (notes, RCA drafts) never reach the reporter; hide them if they do.
      return null
  }
}

/** True when the ticket can still take a reply from the reporter's side. */
export function isFinal(state: TicketState): boolean {
  return state === 'closed' || state === 'cancelled'
}
