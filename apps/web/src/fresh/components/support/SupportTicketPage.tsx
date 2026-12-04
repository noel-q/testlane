'use client'

import { useCallback, useEffect, useState } from 'react'
import { ConfirmDialog } from '@/fresh/components/ConfirmDialog'
import { GuardedLink } from '@/fresh/components/UnsavedChangesGuard'
import { useMe } from '@/fresh/hooks/useMe'
import {
  addTicketLink,
  approveRca,
  assignTicket,
  draftRca,
  getTicket,
  listSupportStaff,
  removeTicketLink,
  reopenTicket,
  replyToTicket,
  transitionTicket,
  updateTicket,
  type AddTicketLinkBody,
  type SupportStaffMember,
  type Ticket,
  type UpdateTicketBody,
  type WaitingReason,
} from './desk-api'
import { errorCode, errorText } from './desk-error'
import { deskActions, isFinal, STATE_LABELS, WAITING_REASONS, waitingClockNote, waitingReasonLabel, type ComposerMode } from './desk-rules'
import { SlaChip } from './SlaChip'
import { TicketComposer } from './TicketComposer'
import { TicketProperties } from './TicketProperties'
import { TicketTimeline } from './TicketTimeline'
import { refreshSupportCounts } from './useSupportCounts'

const ACTION_LABELS = { open: 'Open', wait: 'Wait…', resolve: 'Resolve', cancel: 'Cancel ticket…', reopen: 'Reopen' } as const

/** N-WI-22: one ticket, worked on one page (header with state actions, timeline and composer, properties). */
export function SupportTicketPage({ ticketRef }: { ticketRef: string }) {
  const { me } = useMe()
  const support = me?.support ?? null
  const [ticket, setTicket] = useState<Ticket | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [staff, setStaff] = useState<SupportStaffMember[]>([])
  const [waitOpen, setWaitOpen] = useState(false)
  const [waitReason, setWaitReason] = useState<WaitingReason | null>(null)
  const [cancelOpen, setCancelOpen] = useState(false)
  const [duplicateOf, setDuplicateOf] = useState('')

  const reload = useCallback(async () => {
    try {
      const t = await getTicket(ticketRef)
      setTicket(t)
      setLoadError(null)
    } catch (err) {
      setLoadError(errorText(err))
    }
  }, [ticketRef])

  useEffect(() => {
    void reload()
    listSupportStaff().then(
      (list) => setStaff(list),
      () => setStaff([]),
    )
  }, [reload])

  /** Runs one write, shows the API's message (and request ID) on failure, and reloads the ticket. */
  async function run(write: () => Promise<unknown>): Promise<boolean> {
    setBusy(true)
    setError(null)
    try {
      await write()
      await reload()
      refreshSupportCounts()
      return true
    } catch (err) {
      setError(errorText(err))
      // A move the server refused: the ticket changed under us, so show what it is now.
      if (errorCode(err) === 'SUPPORT_INVALID_TRANSITION' || errorCode(err) === 'SUPPORT_TICKET_FINAL') await reload()
      return false
    } finally {
      setBusy(false)
    }
  }

  if (loadError && !ticket) {
    return (
      <div className="support-ticket-page">
        <GuardedLink href="/support/tickets?queue=new" className="admin-back">← Tickets</GuardedLink>
        <div className="support-error" role="alert">{loadError}</div>
      </div>
    )
  }
  if (!ticket) return <div className="support-ticket-page support-empty">Loading…</div>

  const t = ticket
  const actions = deskActions(t.state, t.allowed)
  const final = isFinal(t.state)

  function send(mode: ComposerMode, body: string): Promise<boolean> {
    if (mode === 'rca') return run(() => draftRca(t.id, { body }))
    // The visibility is always sent explicitly: internal unless Reply to reporter was chosen.
    return run(() => replyToTicket(t.id, { body, visibility: mode === 'reply' ? 'public' : 'internal' }))
  }

  function onAction(a: (typeof actions)[number]) {
    if (a === 'wait') {
      setWaitReason(null)
      setWaitOpen(true)
    } else if (a === 'cancel') {
      setDuplicateOf('')
      setCancelOpen(true)
    } else if (a === 'reopen') {
      void run(() => reopenTicket(t.id))
    } else {
      void run(() => transitionTicket(t.id, { to: a === 'open' ? 'open' : 'resolved' }))
    }
  }

  async function confirmCancel() {
    const dup = duplicateOf.trim().toUpperCase()
    setCancelOpen(false)
    await run(async () => {
      // The duplicate link goes on first: a cancelled ticket takes no more writes.
      if (dup) await addTicketLink(t.id, { kind: 'ticket', targetType: 'ticket', targetKey: dup, relation: 'duplicate_of' })
      await transitionTicket(t.id, { to: 'cancelled', ...(dup ? { note: `Duplicate of ${dup}` } : {}) })
    })
  }

  return (
    <div className="support-ticket-page">
      <div className="sd-hd">
        <GuardedLink href="/support/tickets?queue=new" className="admin-back">
          <i className="ti ti-arrow-left" aria-hidden /> Tickets
        </GuardedLink>
        <div className="sd-title-row">
          <span className="sd-ref">{t.ref}</span>
          <h1 className="sd-title">{t.summary}</h1>
        </div>
        <div className="sd-meta">
          <SlaChip sla={t.sla} priority={t.priority} ticketState={t.state} />
          <span className={`support-state st-${t.state}`} data-testid="ticket-state">
            {STATE_LABELS[t.state]}
            {t.waitingReason ? ` · ${waitingReasonLabel(t.waitingReason)}` : ''}
          </span>
          {t.state === 'waiting' && t.waitingReason ? <span className="tp-muted">{waitingClockNote(t.waitingReason)}</span> : null}
          <div className="sd-actions">
            {actions.map((a) => (
              <button
                key={a}
                type="button"
                className={`btn${a === 'resolve' ? ' btn-p' : ''}${a === 'cancel' ? ' btn-danger' : ''}`}
                disabled={busy}
                onClick={() => onAction(a)}
                data-action={a}
              >
                {ACTION_LABELS[a]}
              </button>
            ))}
          </div>
        </div>
        {error ? <div className="support-error" role="alert">{error}</div> : null}
      </div>
      <div className="sd-body">
        <section className="sd-main" aria-label="Conversation">
          <TicketTimeline
            ticket={t}
            canApprove={Boolean(support?.lead) && t.allowed.approveRca}
            busy={busy}
            onApprove={(eventId) => void run(() => approveRca(t.id, eventId))}
          />
          {final ? (
            <div className="sd-final tp-muted">This ticket is {STATE_LABELS[t.state].toLowerCase()}. It takes no more replies or notes.</div>
          ) : (
            <TicketComposer canReply={t.allowed.reply} canNote={t.allowed.note} busy={busy} onSend={send} />
          )}
        </section>
        <TicketProperties
          ticket={t}
          staff={staff}
          meId={me?.id ?? null}
          busy={busy}
          onUpdate={(body: UpdateTicketBody) => void run(() => updateTicket(t.id, body))}
          onAssign={(userId) => void run(() => assignTicket(t.id, userId))}
          onAddLink={(body: AddTicketLinkBody) => run(() => addTicketLink(t.id, body))}
          onRemoveLink={(linkId) => void run(() => removeTicketLink(t.id, linkId))}
        />
      </div>

      <ConfirmDialog
        open={waitOpen}
        title={`Wait on… (${t.ref})`}
        severity="neutral"
        icon="ti-clock-pause"
        confirmLabel="Wait"
        confirmDisabled={!waitReason}
        onCancel={() => setWaitOpen(false)}
        onConfirm={() => {
          const reason = waitReason
          setWaitOpen(false)
          if (reason) void run(() => transitionTicket(t.id, { to: 'waiting', waitingReason: reason }))
        }}
        message={
          <div className="sd-wait" role="radiogroup" aria-label="Waiting reason">
            {WAITING_REASONS.filter((r) => !(t.state === 'waiting' && r.id === t.waitingReason)).map((r) => (
              <label key={r.id} className="sd-wait-opt">
                <input type="radio" name="wait-reason" checked={waitReason === r.id} onChange={() => setWaitReason(r.id)} />
                <span>
                  <span className="sd-wait-label">{r.label}</span>
                  <span className={`sd-wait-note${r.pauses ? ' paused' : ''}`}>{waitingClockNote(r.id)}</span>
                </span>
              </label>
            ))}
          </div>
        }
      />
      <ConfirmDialog
        open={cancelOpen}
        title={`Cancel ${t.ref}?`}
        severity="danger"
        icon="ti-circle-x"
        confirmLabel="Cancel ticket"
        cancelLabel="Keep it"
        onCancel={() => setCancelOpen(false)}
        onConfirm={() => void confirmCancel()}
        message={
          <div className="sd-cancel">
            <p>A cancelled ticket is final: no more replies or notes.</p>
            <label className="sd-cancel-dup">
              Duplicate of (optional)
              <input className="admin-inp" placeholder="SUP-4" value={duplicateOf} onChange={(e) => setDuplicateOf(e.target.value)} />
            </label>
          </div>
        }
      />
    </div>
  )
}
