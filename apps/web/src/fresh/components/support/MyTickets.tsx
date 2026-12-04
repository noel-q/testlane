'use client'

import { useEffect, useState } from 'react'
import { ConfirmDialog } from '../ConfirmDialog'
import {
  confirmTicket,
  getTicket,
  isOwnTicket,
  listTickets,
  reopenTicket,
  replyToTicket,
  transitionTicket,
  type Ticket,
  type TicketListItem,
} from './support-api'
import {
  FILTER_OPTIONS,
  describeEvent,
  filterStates,
  isFinal,
  kindLabel,
  ticketStateLabel,
  urgencyLabel,
  type TicketFilter,
} from './support-labels'
import { contextLines } from '@/fresh/lib/support-context-recorder'
import { openReportIssue } from './report-issue-events'
import { supportErrorText } from './ReportIssueDialog'

/**
 * N-WI-22: Help › My tickets. The list sits in Help's left column, the thread in its main panel. An org Administrator
 * can switch the list to their organisation's tickets, read-only; the API decides what anyone may see or do.
 */

export type TicketScope = 'mine' | 'org'

function when(iso: string | null): string {
  if (!iso) return ''
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

function ErrorLine({ error }: { error: { message: string; requestId: string | null } }) {
  return (
    <div className="admin-form-error report-error" role="alert">
      {error.message}
      {error.requestId ? <span className="report-request-id"> (request {error.requestId})</span> : null}
    </div>
  )
}

export function MyTicketsList({
  selectedRef,
  canSeeOrg,
  scope,
  onScopeChange,
  reloadKey,
  onOpen,
}: {
  selectedRef: string | null
  canSeeOrg: boolean
  scope: TicketScope
  onScopeChange: (scope: TicketScope) => void
  reloadKey: number
  onOpen: (ref: string) => void
}) {
  const [filter, setFilter] = useState<TicketFilter>('open')
  const [tickets, setTickets] = useState<TicketListItem[] | null>(null)
  const [error, setError] = useState<{ message: string; requestId: string | null } | null>(null)
  const effectiveScope: TicketScope = canSeeOrg ? scope : 'mine'

  useEffect(() => {
    let live = true
    setError(null)
    listTickets({ scope: effectiveScope, state: filterStates(filter) ?? undefined })
      .then((data) => live && setTickets(data.tickets))
      .catch((err: unknown) => {
        if (!live) return
        setTickets([])
        setError(supportErrorText(err))
      })
    return () => {
      live = false
    }
  }, [effectiveScope, filter, reloadKey])

  return (
    <div className="report-list">
      {canSeeOrg ? (
        <div className="report-scope" role="radiogroup" aria-label="Whose tickets">
          {(
            [
              ['mine', 'My tickets'],
              ['org', "My organisation's tickets"],
            ] as const
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              role="radio"
              aria-checked={effectiveScope === value}
              className={`report-scope-btn${effectiveScope === value ? ' on' : ''}`}
              onClick={() => onScopeChange(value)}
            >
              {label}
            </button>
          ))}
        </div>
      ) : null}
      <div className="report-filter" role="radiogroup" aria-label="Filter tickets">
        {FILTER_OPTIONS.map((o) => (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={filter === o.value}
            className={`report-filter-btn${filter === o.value ? ' on' : ''}`}
            onClick={() => setFilter(o.value)}
          >
            {o.label}
          </button>
        ))}
      </div>
      {error ? <ErrorLine error={error} /> : null}
      {tickets === null ? (
        <div className="help-muted">Loading…</div>
      ) : tickets.length === 0 && !error ? (
        <div className="help-muted">
          {filter === 'all' && effectiveScope === 'mine' ? "You haven't reported anything yet." : 'No tickets here.'}
        </div>
      ) : (
        <ul className="report-tickets" aria-label={effectiveScope === 'org' ? "My organisation's tickets" : 'My tickets'}>
          {tickets.map((t) => (
            <li key={t.id}>
              <button
                type="button"
                className={`report-ticket-row${selectedRef?.toLowerCase() === t.ref.toLowerCase() ? ' on' : ''}`}
                aria-current={selectedRef?.toLowerCase() === t.ref.toLowerCase() ? 'true' : undefined}
                onClick={() => onOpen(t.ref)}
              >
                <span className="report-ticket-top">
                  <span className="report-ref">{t.ref}</span>
                  <span className={`report-state report-state--${t.state}${t.waitingReason === 'reporter' && t.state === 'waiting' ? ' report-state--you' : ''}`}>
                    {ticketStateLabel(t)}
                  </span>
                  {t.unreadForReporter ? <span className="report-unread" title="New reply" aria-label="New reply" /> : null}
                </span>
                <span className="report-ticket-summary">{t.summary}</span>
                <span className="report-ticket-meta">
                  {t.priority} · updated {when(t.updatedAt)}
                  {effectiveScope === 'org' ? ` · ${t.reporter.name}` : ''}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

export function MyTicketsEmpty({ hasSelection }: { hasSelection: boolean }) {
  return (
    <div className="help-empty">
      <i className="ti ti-lifebuoy" aria-hidden />
      <div className="help-empty-title">{hasSelection ? 'Ticket not found' : 'Your tickets'}</div>
      <div className="help-muted">
        Choose a ticket on the left to read its replies, or report something new. You get an email when support replies.
      </div>
      <button type="button" className="btn btn-p" onClick={() => openReportIssue()}>
        <i className="ti ti-message-report" aria-hidden /> Report an issue
      </button>
    </div>
  )
}

export function MyTicketThread({
  ticketRef,
  meId,
  onChanged,
}: {
  ticketRef: string
  meId: string | null
  onChanged: () => void
}) {
  const [ticket, setTicket] = useState<Ticket | null>(null)
  const [loadError, setLoadError] = useState<{ message: string; requestId: string | null } | null>(null)
  const [reply, setReply] = useState('')
  const [busy, setBusy] = useState(false)
  const [actionError, setActionError] = useState<{ message: string; requestId: string | null } | null>(null)
  const [reopening, setReopening] = useState(false)
  const [withdrawOpen, setWithdrawOpen] = useState(false)

  useEffect(() => {
    let live = true
    setTicket(null)
    setLoadError(null)
    setActionError(null)
    setReply('')
    setReopening(false)
    getTicket(ticketRef)
      .then((t) => live && setTicket(t))
      .catch((err: unknown) => live && setLoadError(supportErrorText(err)))
    return () => {
      live = false
    }
  }, [ticketRef])

  async function act(run: () => Promise<Ticket | null>) {
    setBusy(true)
    setActionError(null)
    try {
      const next = await run()
      setTicket(next ?? (await getTicket(ticketRef)))
      setReply('')
      setReopening(false)
      onChanged()
    } catch (err) {
      setActionError(supportErrorText(err))
    } finally {
      setBusy(false)
    }
  }

  if (loadError) {
    return (
      <div className="help-article">
        <ErrorLine error={loadError} />
      </div>
    )
  }
  if (!ticket) return <div className="help-muted">Loading…</div>

  const allowed = ticket.allowed
  const own = isOwnTicket(ticket, meId)
  // Help is the reporter's view: a support user or Super Admin reading someone else's ticket here only reads it
  // (the API would let them reply; they do that from the desk).
  const can = {
    reply: own && allowed.reply,
    confirm: own && allowed.confirm,
    reopen: own && allowed.reopen,
    cancel: own && allowed.cancel,
  }
  const contextRows = ticket.context ? contextLines(ticket.context) : []
  const events = ticket.events
    .filter((e) => e.visibility === 'public')
    .map((e) => ({ e, line: describeEvent(e) }))
    .filter((x): x is { e: typeof x.e; line: string } => x.line !== null)

  return (
    <article className="help-article report-thread" aria-label={`${ticket.ref}: ${ticket.summary}`}>
      <div className="help-crumb">
        {ticket.ref} · {ticketStateLabel(ticket)}
        {own ? '' : ' · read-only'}
      </div>
      <h2 className="help-title">{ticket.summary}</h2>
      <dl className="report-facts">
        <div>
          <dt>Kind</dt>
          <dd>{kindLabel(ticket.kind)}</dd>
        </div>
        <div>
          <dt>How bad</dt>
          <dd>{urgencyLabel(ticket.urgency)}</dd>
        </div>
        <div>
          <dt>Priority</dt>
          <dd>{ticket.priority}</dd>
        </div>
        <div>
          <dt>Reported</dt>
          <dd>
            {when(ticket.createdAt)} by {ticket.reporter.name}
          </dd>
        </div>
      </dl>
      <div className="report-section-title">What happened</div>
      <div className="report-description">{ticket.description}</div>
      {contextRows.length ? (
        <>
          <div className="report-section-title">Sent with the report</div>
          <ul className="report-context-list report-context-list--read">
            {contextRows.map((l) => (
              <li key={l.id}>
                <span className="report-context-label">{l.label}</span>
                <span className="report-context-value">{l.value}</span>
              </li>
            ))}
          </ul>
        </>
      ) : null}

      <div className="report-section-title">Timeline</div>
      <ol className="report-timeline">
        {events.map(({ e, line }) => (
          <li key={e.id} className={`report-event report-event--${e.actor.kind}`}>
            <div className="report-event-head">
              <span>{line}</span>
              <time dateTime={e.createdAt}>{when(e.createdAt)}</time>
            </div>
            {e.body ? <div className="report-event-body">{e.body}</div> : null}
          </li>
        ))}
      </ol>

      {actionError ? <ErrorLine error={actionError} /> : null}

      {ticket.state === 'resolved' && (can.confirm || can.reopen) ? (
        <div className="report-resolved">
          <div className="report-resolved-q">Did this fix it?</div>
          {reopening ? (
            <>
              <textarea
                className="confirm-dialog-input report-textarea"
                rows={3}
                value={reply}
                placeholder="What's still wrong? (optional)"
                aria-label="Reopen with a reply (optional)"
                onChange={(e) => setReply(e.target.value)}
              />
              <div className="report-actions">
                <button type="button" className="btn" disabled={busy} onClick={() => setReopening(false)}>
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn btn-p"
                  disabled={busy}
                  onClick={() => void act(() => reopenTicket(ticket.id, reply.trim() ? { body: reply.trim() } : {}))}
                >
                  Reopen
                </button>
              </div>
            </>
          ) : (
            <div className="report-actions">
              {can.confirm ? (
                <button type="button" className="btn btn-p" disabled={busy} onClick={() => void act(() => confirmTicket(ticket.id))}>
                  <i className="ti ti-check" aria-hidden /> Confirm
                </button>
              ) : null}
              {can.reopen ? (
                <button type="button" className="btn" disabled={busy} onClick={() => setReopening(true)}>
                  <i className="ti ti-rotate" aria-hidden /> Reopen
                </button>
              ) : null}
            </div>
          )}
        </div>
      ) : null}

      {isFinal(ticket.state) ? (
        <div className="report-closed">
          {ticket.state === 'closed' ? 'This ticket is closed.' : 'This ticket was withdrawn.'}{' '}
          {own ? (
            <button type="button" className="report-link" onClick={() => openReportIssue({ followUpOf: ticket.ref })}>
              Report a follow-up
            </button>
          ) : null}
        </div>
      ) : can.reply && ticket.state !== 'resolved' ? (
        <div className="report-reply">
          <textarea
            className="confirm-dialog-input report-textarea"
            rows={4}
            value={reply}
            placeholder="Write a reply"
            aria-label="Reply"
            maxLength={20_000}
            onChange={(e) => setReply(e.target.value)}
          />
          <div className="report-actions">
            {can.cancel ? (
              <button type="button" className="btn btn-neutral" disabled={busy} onClick={() => setWithdrawOpen(true)}>
                Withdraw
              </button>
            ) : null}
            <span className="report-spacer" />
            <button
              type="button"
              className="btn btn-p"
              disabled={busy || !reply.trim()}
              onClick={() =>
                void act(async () => {
                  // Always public: a support user or Super Admin replying on their own ticket must say so (400 otherwise).
                  await replyToTicket(ticket.id, { body: reply.trim(), visibility: 'public' })
                  return null
                })
              }
            >
              Send reply
            </button>
          </div>
        </div>
      ) : null}

      <ConfirmDialog
        open={withdrawOpen}
        title={`Withdraw ${ticket.ref}?`}
        message="Support stops working on it and it can't be reopened. Report a new issue if you need help again."
        confirmLabel="Withdraw"
        severity="warning"
        onCancel={() => setWithdrawOpen(false)}
        onConfirm={() => {
          setWithdrawOpen(false)
          void act(() => transitionTicket(ticket.id, { to: 'cancelled' }))
        }}
      />
    </article>
  )
}
