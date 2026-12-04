/**
 * N-WI-22 (support desk): pure rules the desk screens share. The server decides; these only label
 * and choose which controls to show. The transition table is the contract's ("States and
 * transitions"); a button shows only when the ticket's `allowed` also says so.
 */
import {
  SUPPORT_CATEGORIES,
  SUPPORT_SUBCATEGORIES,
  type Impact,
  type Priority,
  type SupportQueue,
  type Ticket,
  type TicketEvent,
  type TicketLinkTargetType,
  type TicketState,
  type Urgency,
  type WaitingReason,
} from '@testlane/db/support/contract'

type TicketAllowed = Ticket['allowed']

export const QUEUES: readonly { id: SupportQueue; label: string; icon: string }[] = [
  { id: 'new', label: 'New', icon: 'ti-inbox' },
  { id: 'mine', label: 'Mine', icon: 'ti-user' },
  { id: 'my_tier', label: 'My tier', icon: 'ti-users' },
  { id: 'waiting', label: 'Waiting', icon: 'ti-clock-pause' },
  { id: 'breaching_soon', label: 'Breaching soon', icon: 'ti-alarm' },
  { id: 'resolved', label: 'Resolved (awaiting confirmation)', icon: 'ti-circle-check' },
]

export function isQueue(value: string | null | undefined): value is SupportQueue {
  return QUEUES.some((q) => q.id === value)
}

/** The contract's 3 × 3 matrix: urgency (the reporter's "how bad") × impact (set at triage). */
const MATRIX: Record<Urgency, Record<Impact, Priority>> = {
  blocks: { org: 'P1', team: 'P2', one_user: 'P3' },
  slows: { org: 'P2', team: 'P3', one_user: 'P4' },
  minor: { org: 'P3', team: 'P4', one_user: 'P5' },
}

export function priorityFor(urgency: Urgency, impact: Impact): Priority {
  return MATRIX[urgency][impact]
}

export const STATE_LABELS: Record<TicketState, string> = {
  new: 'New',
  open: 'Open',
  waiting: 'Waiting',
  resolved: 'Resolved',
  closed: 'Closed',
  cancelled: 'Cancelled',
}

export const WAITING_REASONS: readonly { id: WaitingReason; label: string; pauses: boolean }[] = [
  { id: 'reporter', label: 'On reporter', pauses: true },
  { id: 'internal', label: 'Internal team', pauses: false },
  { id: 'jira', label: 'Jira issue', pauses: true },
  { id: 'release', label: 'A release', pauses: true },
  { id: 'rca_capa', label: 'RCA/CAPA', pauses: false },
]

export function waitingReasonLabel(reason: WaitingReason | null): string {
  return WAITING_REASONS.find((r) => r.id === reason)?.label ?? ''
}

/** "SLA paused" for reporter, Jira and release; "SLA keeps running" for internal and RCA/CAPA (call 3). */
export function waitingClockNote(reason: WaitingReason): string {
  return WAITING_REASONS.find((r) => r.id === reason)?.pauses ? 'SLA paused' : 'SLA keeps running'
}

export const KIND_LABELS = { problem: 'Problem', question: 'Question', request: 'Request', feedback: 'Feedback' } as const
export const URGENCY_LABELS: Record<Urgency, string> = {
  blocks: 'Blocks my work',
  slows: 'Slows me down',
  minor: 'Minor',
}
export const IMPACT_LABELS: Record<Impact, string> = { org: 'The whole org', team: 'A team', one_user: 'One user' }
export const TIER_LABELS = { sda: 'SDA', se: 'SE' } as const

export type DeskAction = 'open' | 'wait' | 'resolve' | 'cancel' | 'reopen'

/**
 * The state buttons a support user sees, from the contract's transition table and the ticket's
 * `allowed`. Closed and cancelled tickets are final: no buttons.
 */
export function deskActions(state: TicketState, allowed: TicketAllowed): DeskAction[] {
  const out: DeskAction[] = []
  const triage = allowed.triage
  switch (state) {
    case 'new':
      if (triage) out.push('open', 'wait', 'resolve')
      if (allowed.cancel) out.push('cancel')
      break
    case 'open':
      if (triage) out.push('wait', 'resolve')
      if (allowed.cancel) out.push('cancel')
      break
    case 'waiting':
      // Waiting → waiting with another reason is allowed, so Wait stays.
      if (triage) out.push('open', 'wait', 'resolve')
      if (allowed.cancel) out.push('cancel')
      break
    case 'resolved':
      if (allowed.reopen) out.push('reopen')
      break
    case 'closed':
    case 'cancelled':
      break
  }
  return out
}

export function isFinal(state: TicketState): boolean {
  return state === 'closed' || state === 'cancelled'
}

/** The composer's modes. Note is the default, every time (the draft's safety rule). */
export type ComposerMode = 'note' | 'reply' | 'rca'
export const DEFAULT_COMPOSER_MODE: ComposerMode = 'note'

/** After any send the composer goes back to Note: no remembered mode. */
export function composerModeAfterSend(_sent: ComposerMode): ComposerMode {
  return DEFAULT_COMPOSER_MODE
}

export function composerSendLabel(mode: ComposerMode): string {
  if (mode === 'reply') return 'Send to reporter'
  if (mode === 'rca') return 'Save RCA draft'
  return 'Add note'
}

/** "3h", "2d", "just now": how long ago, in calendar time. */
export function formatAgo(iso: string | null, now: Date): string {
  if (!iso) return ''
  const ms = now.getTime() - new Date(iso).getTime()
  const min = Math.floor(ms / 60_000)
  if (min < 1) return 'just now'
  if (min < 60) return `${min}m`
  const h = Math.floor(min / 60)
  if (h < 24) return `${h}h`
  return `${Math.floor(h / 24)}d`
}

/**
 * An RCA draft is awaiting review until an `rca` event approves it. The contract's event shape has no
 * `approved_event_id`, so a later `rca` event that names the draft (`oldValue`) or repeats its text
 * counts as its approval.
 */
export function rcaPending(events: readonly TicketEvent[], draftId: string): boolean {
  const i = events.findIndex((e) => e.id === draftId)
  if (i < 0 || events[i].kind !== 'rca_draft') return false
  const draft = events[i]
  return !events.slice(i + 1).some((e) => e.kind === 'rca' && (e.oldValue === draftId || e.body === draft.body))
}

/** What a typed Testlane key points at, by its prefix (TR-12 a run, TC-4 a case); a bare key is a project. */
export function testlaneTargetType(key: string): TicketLinkTargetType {
  const k = key.trim().toUpperCase()
  if (/^TR-\d+$/.test(k)) return 'test_run'
  if (/^TC-\d+$/.test(k)) return 'test_case'
  if (/^TP-\d+$/.test(k)) return 'test_plan'
  if (/^(DEF|D)-\d+$/.test(k)) return 'defect'
  if (/^(REQ|R)-\d+$/.test(k)) return 'requirement'
  return 'project'
}

export const TAG_MAX = 10
export const TAG_MAX_LENGTH = 40

/** The label for a stored category key (the contract's fixed list); an unknown key shows as itself. */
export function categoryLabel(key: string | null): string {
  if (!key) return 'None'
  return Object.prototype.hasOwnProperty.call(SUPPORT_CATEGORIES, key)
    ? SUPPORT_CATEGORIES[key as keyof typeof SUPPORT_CATEGORIES].label
    : key
}

export function subcategoryLabel(key: string | null): string {
  if (!key) return 'None'
  return Object.prototype.hasOwnProperty.call(SUPPORT_SUBCATEGORIES, key)
    ? SUPPORT_SUBCATEGORIES[key as keyof typeof SUPPORT_SUBCATEGORIES].label
    : key
}
