'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { useEffect, useMemo, useState } from 'react'
import { useFresh } from '@/fresh/data/FreshProvider'
import { useMe } from '@/fresh/hooks/useMe'
import { buildSupportContext, withoutLines, type SupportContextSnapshot } from '@/fresh/lib/support-context-recorder'
import { TestlaneApiError } from '@/lib/testlane/project-client'
import { useDialog } from '../useDialog'
import { createTicket, type TicketKind, type Urgency } from './support-api'
import { DESCRIPTION_MAX, KIND_OPTIONS, SUMMARY_MAX, URGENCY_OPTIONS } from './support-labels'
import { REPORT_ISSUE_EVENT, takePendingReportIssue, ticketHref, type ReportIssueRequest } from './report-issue-events'

/** The message and request ID of a failed call, for the dialog and My tickets. */
export function supportErrorText(err: unknown): { message: string; requestId: string | null } {
  if (err instanceof TestlaneApiError) return { message: err.message, requestId: err.requestId ?? null }
  return { message: err instanceof Error ? err.message : 'Something went wrong.', requestId: null }
}

/**
 * Listens for `openReportIssue()` and shows the dialog. Mounted once per layout with a FreshProvider: `(app)`, /admin,
 * /account and /support (N-BUG-76); each is its own tree, so a page has one host.
 */
export function ReportIssueHost() {
  const [request, setRequest] = useState<ReportIssueRequest | null>(null)
  const [openCount, setOpenCount] = useState(0)

  useEffect(() => {
    const show = (next: ReportIssueRequest) => {
      setRequest(next)
      setOpenCount((n) => n + 1)
    }
    const onOpen = () => {
      const next = takePendingReportIssue()
      if (next) show(next)
    }
    window.addEventListener(REPORT_ISSUE_EVENT, onOpen)
    onOpen()
    return () => window.removeEventListener(REPORT_ISSUE_EVENT, onOpen)
  }, [])

  if (!request) return null
  return <ReportIssueDialog key={openCount} request={request} onClose={() => setRequest(null)} />
}

function ReportIssueDialog({ request, onClose }: { request: ReportIssueRequest; onClose: () => void }) {
  const dialog = useDialog({ open: true, onClose, resizable: false })
  const { activeProject } = useFresh()
  const { me } = useMe()
  // N-BUG-76: /support and /account can have no project (activeProject undefined); My tickets needs a project key.
  const ticketsProjectKey = activeProject?.source === 'real' ? activeProject.key : null
  const pathname = usePathname()

  // The snapshot is taken once, when the dialog opens: what the user saw, not what happens while they type.
  const [snapshot] = useState<SupportContextSnapshot>(() =>
    buildSupportContext({
      pathname,
      me,
      activeProject: activeProject?.source === 'real' ? { id: activeProject.id } : null,
    }),
  )
  const [removed, setRemoved] = useState<Set<string>>(() => new Set())
  const [summary, setSummary] = useState(() => (request.summary ?? '').slice(0, SUMMARY_MAX))
  const [description, setDescription] = useState('')
  const [kind, setKind] = useState<TicketKind>('problem')
  const [urgency, setUrgency] = useState<Urgency | null>(null)
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<{ message: string; requestId: string | null } | null>(null)
  const [sentRef, setSentRef] = useState<string | null>(null)

  const lines = useMemo(() => snapshot.lines.filter((l) => !removed.has(l.id)), [snapshot, removed])
  const canSend = !!summary.trim() && !!description.trim() && urgency !== null && !sending

  async function send() {
    if (!canSend || !urgency) return
    setSending(true)
    setError(null)
    try {
      const context = withoutLines(snapshot.context, removed)
      const projectId = context.records.projectId
      const ticket = await createTicket({
        summary: summary.trim(),
        description: description.trim(),
        kind,
        urgency,
        context,
        ...(projectId ? { projectId } : {}),
        ...(request.followUpOf ? { followUpOf: request.followUpOf } : {}),
      })
      setSentRef(ticket.ref)
    } catch (err) {
      setError(supportErrorText(err))
    } finally {
      setSending(false)
    }
  }

  return (
    <div className="confirm-dialog-backdrop" {...dialog.getBackdropProps()}>
      <div className="confirm-dialog report-dialog" {...dialog.getDialogProps()}>
        <div className="confirm-dialog-hd" id={dialog.titleId}>
          <i className="ti ti-lifebuoy confirm-dialog-icon confirm-dialog-icon--neutral" aria-hidden />
          <span>{request.followUpOf ? `Report a follow-up to ${request.followUpOf}` : 'Report an issue'}</span>
        </div>
        {sentRef ? (
          <>
            <div className="confirm-dialog-body report-sent" role="status">
              <i className="ti ti-circle-check" aria-hidden />
              <div>
                Sent as <strong>{sentRef}</strong>.{' '}
                {ticketsProjectKey ? (
                  <>
                    You&apos;ll get an email, and you can follow it in{' '}
                    <Link href={ticketHref(ticketsProjectKey, sentRef)} onClick={onClose}>
                      Help › My tickets
                    </Link>
                    .
                  </>
                ) : (
                  <>You&apos;ll get an email about it.</>
                )}
              </div>
            </div>
            <div className="confirm-dialog-foot">
              <button type="button" className="btn btn-p" onClick={onClose}>
                Close
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="confirm-dialog-body report-body">
              <label className="report-field">
                <span>
                  Summary <span className="report-req">(required)</span>
                </span>
                <input
                  className="confirm-dialog-input"
                  value={summary}
                  maxLength={SUMMARY_MAX}
                  autoFocus
                  placeholder="One line: what went wrong?"
                  onChange={(e) => setSummary(e.target.value)}
                />
              </label>
              <label className="report-field">
                <span>
                  What happened (and what you expected) <span className="report-req">(required)</span>
                </span>
                <textarea
                  className="confirm-dialog-input report-textarea"
                  value={description}
                  maxLength={DESCRIPTION_MAX}
                  rows={5}
                  onChange={(e) => setDescription(e.target.value)}
                />
              </label>
              <div className="report-row">
                <label className="report-field">
                  <span>Kind</span>
                  <select className="confirm-dialog-input" value={kind} onChange={(e) => setKind(e.target.value as TicketKind)}>
                    {KIND_OPTIONS.map((o) => (
                      <option key={o.value} value={o.value}>
                        {o.label}
                      </option>
                    ))}
                  </select>
                </label>
                <fieldset className="report-field report-urgency">
                  <legend>
                    How bad <span className="report-req">(required)</span>
                  </legend>
                  <div className="report-urgency-options">
                    {URGENCY_OPTIONS.map((o) => (
                      <label key={o.value} className={`report-chip${urgency === o.value ? ' on' : ''}`}>
                        <input
                          type="radio"
                          name="report-urgency"
                          value={o.value}
                          checked={urgency === o.value}
                          onChange={() => setUrgency(o.value)}
                        />
                        {o.label}
                      </label>
                    ))}
                  </div>
                </fieldset>
              </div>
              <div className="report-context">
                <div className="report-context-title">Sent with your report</div>
                {lines.length === 0 ? (
                  <div className="report-muted">Nothing: you removed every line.</div>
                ) : (
                  <ul className="report-context-list" aria-label="Sent with your report">
                    {lines.map((line) => (
                      <li key={line.id} data-line={line.id}>
                        <span className="report-context-label">{line.label}</span>
                        <span className="report-context-value">{line.value}</span>
                        <button
                          type="button"
                          className="report-context-remove"
                          aria-label={`Don't send ${line.label}: ${line.value}`}
                          title="Don't send this"
                          onClick={() => setRemoved((prev) => new Set(prev).add(line.id))}
                        >
                          <i className="ti ti-x" aria-hidden />
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
                <div className="report-muted">Testlane never sends passwords, cookies or tokens.</div>
              </div>
              {error ? (
                <div className="admin-form-error" role="alert">
                  {error.message}
                  {error.requestId ? <span className="report-request-id"> (request {error.requestId})</span> : null}
                </div>
              ) : null}
            </div>
            <div className="confirm-dialog-foot">
              <button type="button" className="btn" onClick={onClose}>
                Cancel
              </button>
              <button type="button" className="btn btn-p" disabled={!canSend} onClick={() => void send()}>
                {sending ? 'Sending…' : 'Send'}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}
