'use client'

import type { Ticket, TicketEvent } from './desk-api'
import { categoryLabel, IMPACT_LABELS, rcaPending, STATE_LABELS, subcategoryLabel, waitingReasonLabel } from './desk-rules'

function when(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
}

function valueText(v: unknown): string {
  if (v === null || v === undefined || v === '') return 'none'
  if (Array.isArray(v)) return v.length ? v.join(', ') : 'none'
  if (typeof v === 'boolean') return v ? 'yes' : 'no'
  if (typeof v === 'object') {
    // The server's objects: an assignee `{ userId, name }`, a link `{ kind, targetType, targetKey, relation }`.
    const o = v as Record<string, unknown>
    if (typeof o.name === 'string') return o.name
    if (typeof o.targetKey === 'string') return o.targetKey
    return JSON.stringify(v)
  }
  if (typeof v === 'string' && v in IMPACT_LABELS) return IMPACT_LABELS[v as keyof typeof IMPACT_LABELS]
  return String(v)
}

/** A state value: the server sends `{ state, waitingReason }`. */
function stateText(v: unknown): string {
  const o = v && typeof v === 'object' ? (v as { state?: string; waitingReason?: string | null }) : null
  const state = o?.state ?? (typeof v === 'string' ? v : null)
  if (!state) return valueText(v)
  const label = STATE_LABELS[state as keyof typeof STATE_LABELS] ?? state
  const reason = o?.waitingReason
  return reason ? `${label} (${waitingReasonLabel(reason as never) || reason})` : label
}

/** One-line rows for field changes, assignments, links and state changes. */
function systemText(e: TicketEvent): string {
  const who = e.actor.name
  switch (e.kind) {
    case 'state_changed':
      return `${who} moved it from ${stateText(e.oldValue)} to ${stateText(e.newValue)}${e.body ? `: ${e.body}` : ''}`
    case 'field_changed':
      if (e.field === 'priorityOverridden') {
        return e.newValue ? `${who} overrode the priority` : `${who} set the priority back to urgency × impact`
      }
      if (e.field === 'category' || e.field === 'subcategory') {
        const label = e.field === 'category' ? categoryLabel : subcategoryLabel
        return `${who} changed ${e.field} from ${label(e.oldValue as string | null)} to ${label(e.newValue as string | null)}`
      }
      return `${who} changed ${e.field ?? 'a field'} from ${valueText(e.oldValue)} to ${valueText(e.newValue)}`
    case 'assigned':
      return e.newValue ? `${who} assigned it to ${valueText(e.newValue)}` : `${who} unassigned it`
    case 'link_added':
      return `${who} linked ${valueText(e.newValue)}`
    case 'link_removed':
      return `${who} removed the link to ${valueText(e.oldValue)}`
    case 'auto_closed':
      return 'Closed automatically 7 days after it was resolved'
    case 'reopened':
      return `${who} reopened it${e.body ? `: ${e.body}` : ''}`
    default:
      return who
  }
}

function Body({ text }: { text: string | null }) {
  // Plain text only: never HTML (the stored text is whatever the author typed).
  return <div className="tl-body">{text ?? ''}</div>
}

/**
 * N-WI-22: the ticket's timeline, oldest first. Public replies are plain ("Reply to reporter");
 * internal notes have the warning tint, a lock and "Internal note · only support sees this"; RCA
 * drafts show as notes awaiting a lead; everything else is a one-line system row.
 */
export function TicketTimeline({
  ticket,
  canApprove,
  busy,
  onApprove,
}: {
  ticket: Ticket
  canApprove: boolean
  busy: boolean
  onApprove: (eventId: string) => void
}) {
  return (
    <ol className="tl" aria-label="Timeline">
      <li className="tl-item tl-reply tl-from-reporter" data-kind="created">
        <div className="tl-hd">
          <span className="tl-who">{ticket.reporter.name}</span>
          <span className="tl-tag">Reported</span>
          <span className="tl-when">{when(ticket.createdAt)}</span>
        </div>
        <Body text={ticket.description} />
      </li>
      {ticket.events.map((e) => {
        if (e.kind === 'created') return null
        if (e.kind === 'note') {
          return (
            <li key={e.id} className="tl-item tl-note" data-kind="note">
              <div className="tl-hd">
                <i className="ti ti-lock" aria-hidden />
                <span className="tl-who">{e.actor.name}</span>
                <span className="tl-tag">Internal note · only support sees this</span>
                <span className="tl-when">{when(e.createdAt)}</span>
              </div>
              <Body text={e.body} />
            </li>
          )
        }
        if (e.kind === 'rca_draft') {
          const pending = rcaPending(ticket.events, e.id)
          return (
            <li key={e.id} className="tl-item tl-note tl-rca-draft" data-kind="rca_draft">
              <div className="tl-hd">
                <i className="ti ti-lock" aria-hidden />
                <span className="tl-who">{e.actor.name}</span>
                <span className="tl-tag">{pending ? 'RCA draft · awaiting lead review' : 'RCA draft · approved and sent'}</span>
                <span className="tl-when">{when(e.createdAt)}</span>
              </div>
              <Body text={e.body} />
              {pending && canApprove ? (
                <div className="tl-actions">
                  <button type="button" className="btn btn-p" disabled={busy} onClick={() => onApprove(e.id)}>
                    Approve and send
                  </button>
                </div>
              ) : null}
            </li>
          )
        }
        if (e.kind === 'reply' || e.kind === 'rca') {
          const fromReporter = e.actor.kind === 'reporter'
          return (
            <li key={e.id} className={`tl-item tl-reply${fromReporter ? ' tl-from-reporter' : ''}`} data-kind={e.kind}>
              <div className="tl-hd">
                <span className="tl-who">{e.actor.name}</span>
                <span className="tl-tag">
                  {e.kind === 'rca' ? 'RCA · sent to reporter' : fromReporter ? 'From reporter' : 'Reply to reporter'}
                </span>
                <span className="tl-when">{when(e.createdAt)}</span>
              </div>
              <Body text={e.body} />
            </li>
          )
        }
        return (
          <li key={e.id} className="tl-sys" data-kind={e.kind}>
            <i className="ti ti-point" aria-hidden />
            <span>{systemText(e)}</span>
            <span className="tl-when">{when(e.createdAt)}</span>
          </li>
        )
      })}
    </ol>
  )
}
