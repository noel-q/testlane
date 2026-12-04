'use client'

import { useEffect, useState } from 'react'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { GuardedLink } from '@/fresh/components/UnsavedChangesGuard'
import { listTickets, type SupportQueue, type TicketListItem } from './desk-api'
import { errorText } from './desk-error'
import { formatAgo, isQueue, QUEUES, STATE_LABELS, TIER_LABELS, waitingReasonLabel } from './desk-rules'
import { SlaChip } from './SlaChip'

/** N-WI-22: one queue's tickets, with a search by summary or ref (`q`). `?queue=` keeps the queue on reload. */
export function SupportTicketList() {
  const params = useSearchParams()
  const router = useRouter()
  const pathname = usePathname()
  const rawQueue = params.get('queue')
  const queue: SupportQueue = isQueue(rawQueue) ? rawQueue : 'new'
  const q = params.get('q') ?? ''
  const [draft, setDraft] = useState(q)
  const [rows, setRows] = useState<TicketListItem[] | null>(null)
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [total, setTotal] = useState<number | null>(null)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // One clock per load, so every chip and "last" time on the page is read against the same instant.
  const [now, setNow] = useState(() => new Date())

  useEffect(() => setDraft(q), [q])

  useEffect(() => {
    let alive = true
    setRows(null)
    setNextCursor(null)
    setError(null)
    listTickets({ queue, q: q || undefined }).then(
      (res) => {
        if (!alive) return
        setNow(new Date())
        setRows(res.tickets)
        setNextCursor(res.nextCursor)
        setTotal(res.counts ? res.counts[queue] : null)
      },
      (err) => alive && setError(errorText(err)),
    )
    return () => {
      alive = false
    }
  }, [queue, q])

  /** Lists stop at 50; the next page follows the server's cursor (!302 review). */
  async function loadMore() {
    if (!nextCursor || loadingMore) return
    setLoadingMore(true)
    try {
      const res = await listTickets({ queue, q: q || undefined, cursor: nextCursor })
      setRows((prev) => [...(prev ?? []), ...res.tickets.filter((t) => !(prev ?? []).some((p) => p.id === t.id))])
      setNextCursor(res.nextCursor)
    } catch (err) {
      setError(errorText(err))
    } finally {
      setLoadingMore(false)
    }
  }

  function applySearch(value: string) {
    const next = new URLSearchParams({ queue })
    if (value.trim()) next.set('q', value.trim())
    router.replace(`${pathname}?${next.toString()}`)
  }

  const label = QUEUES.find((x) => x.id === queue)?.label ?? 'Tickets'

  return (
    <div className="support-list-page">
      <div className="support-list-hd">
        <h1 className="support-h1">{label}</h1>
        <form
          className="support-search"
          role="search"
          onSubmit={(e) => {
            e.preventDefault()
            applySearch(draft)
          }}
        >
          <i className="ti ti-search" aria-hidden />
          <input
            type="search"
            aria-label="Search tickets by summary or ref"
            placeholder="Search summary or SUP-…"
            value={draft}
            onChange={(e) => {
              setDraft(e.target.value)
              if (!e.target.value) applySearch('')
            }}
          />
        </form>
      </div>
      {error ? <div className="support-error" role="alert">{error}</div> : null}
      <div className="admin-table-wrap support-table-wrap">
        <table className="admin-table support-table">
          <thead>
            <tr>
              <th>Ref</th>
              <th>Summary</th>
              <th>Org</th>
              <th>Reporter</th>
              <th>Priority</th>
              <th>State</th>
              <th>Tier</th>
              <th>Assignee</th>
              <th>Last</th>
              <th>SLA</th>
            </tr>
          </thead>
          <tbody>
            {rows === null && !error ? (
              <tr>
                <td colSpan={10} className="support-empty">Loading…</td>
              </tr>
            ) : rows && rows.length === 0 ? (
              <tr>
                <td colSpan={10} className="support-empty">{q ? 'No tickets match.' : 'No tickets in this queue.'}</td>
              </tr>
            ) : (
              rows?.map((t) => (
                <tr
                  key={t.id}
                  className="support-row"
                  data-ref={t.ref}
                  onClick={() => router.push(`/support/tickets/${t.ref}`)}
                >
                  <td className="support-ref">
                    <GuardedLink href={`/support/tickets/${t.ref}`} onClick={(e) => e.stopPropagation()}>
                      {t.ref}
                    </GuardedLink>
                  </td>
                  <td className="support-summary">{t.summary}</td>
                  <td>{t.orgName ?? '—'}</td>
                  <td>{t.reporter.name}</td>
                  <td>{t.priority}</td>
                  <td>
                    <span className={`support-state st-${t.state}`}>{STATE_LABELS[t.state]}</span>
                    {t.waitingReason ? <span className="support-sub"> · {waitingReasonLabel(t.waitingReason)}</span> : null}
                  </td>
                  <td>{TIER_LABELS[t.tier]}</td>
                  <td>{t.assignee?.name ?? <span className="support-sub">Unassigned</span>}</td>
                  <td className="support-last">
                    {t.lastPublicBy ? `${t.lastPublicBy === 'reporter' ? 'Reporter' : 'Support'} · ${formatAgo(t.lastPublicAt, now)}` : '—'}
                  </td>
                  <td>
                    <SlaChip sla={t.sla} priority={t.priority} now={now} ticketState={t.state} />
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
      {rows && (nextCursor || (total !== null && !q && total > rows.length)) ? (
        <div className="support-more">
          <span className="support-sub">
            Showing {rows.length}{total !== null && !q ? ` of ${total}` : ''}
          </span>
          {nextCursor ? (
            <button type="button" className="btn" disabled={loadingMore} onClick={() => void loadMore()}>
              {loadingMore ? 'Loading…' : 'Load more'}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
