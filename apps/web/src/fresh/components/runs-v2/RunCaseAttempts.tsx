'use client'

import { useEffect, useState } from 'react'
import { fetchRunCaseAttempts, toExecStatus, type RealRunCaseAttempt } from '@/lib/testlane/run-client'
import { EXEC_PILL_MAP } from '../../data/ui-utils'
import { ExecResultGlyph } from '../ExecResultGlyph'

/** An automated error shows this many lines until "Show all". */
const ERROR_PREVIEW_LINES = 40

/**
 * WI-158b: a duration in ms as `850 ms`, `1.2 s`, `2 min 3 s` or `1 h 4 min`. Null for a missing or negative value.
 */
export function formatDurationMs(ms: number | null | undefined): string | null {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return null
  if (ms < 1000) return `${Math.round(ms)} ms`
  if (ms < 60_000) {
    const seconds = Math.round(ms / 100) / 10
    return seconds >= 60 ? '1 min 0 s' : `${seconds} s`
  }
  const totalSeconds = Math.round(ms / 1000)
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  return hours > 0 ? `${hours} h ${minutes} min` : `${minutes} min ${seconds} s`
}

/** The panel's time format (as its result comments): `13 Nov 2026, 09:41`. */
function formatAttemptTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })
}

function AttemptError({ text }: { text: string }) {
  const [all, setAll] = useState(false)
  const lines = text.split('\n')
  const cut = !all && lines.length > ERROR_PREVIEW_LINES
  return (
    <div className="rv2-attempt-error">
      <pre>{cut ? lines.slice(0, ERROR_PREVIEW_LINES).join('\n') : text}</pre>
      {cut ? (
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => setAll(true)}>
          Show all ({lines.length.toLocaleString()} lines)
        </button>
      ) : null}
    </div>
  )
}

function AttemptRow({ attempt }: { attempt: RealRunCaseAttempt }) {
  const [open, setOpen] = useState(false)
  const status = toExecStatus(attempt.status)
  const duration = formatDurationMs(attempt.durationMs)
  const hasDetail = !!attempt.comment || attempt.steps.length > 0
  return (
    <li className="rv2-attempt">
      <button
        type="button"
        className="rv2-attempt-row"
        aria-expanded={hasDetail ? open : undefined}
        disabled={!hasDetail}
        onClick={() => setOpen((value) => !value)}
      >
        <i className={`ti ${hasDetail ? (open ? 'ti-chevron-down' : 'ti-chevron-right') : 'ti-point'}`} aria-hidden />
        <span className="rv2-attempt-no">#{attempt.attemptNo}</span>
        <span className={`pill ${EXEC_PILL_MAP[status]}`}><span className="pill-dot" /><ExecResultGlyph status={status} /> {status}</span>
        {duration ? <span className="rv2-attempt-dur">{duration}</span> : null}
        <time dateTime={attempt.executedAt}>{formatAttemptTime(attempt.executedAt)}</time>
        <span className="rv2-attempt-by">{attempt.executedBy?.name ?? 'Unknown user'}</span>
      </button>
      {open ? (
        <div className="rv2-attempt-detail">
          {attempt.comment ? <AttemptError text={attempt.comment} /> : null}
          {attempt.steps.length ? (
            <ol className="rv2-attempt-steps" aria-label={`Steps of attempt ${attempt.attemptNo}`}>
              {attempt.steps.map((step, index) => {
                const stepDuration = formatDurationMs(step.durationMs)
                return (
                  <li key={index}>
                    {step.status ? <ExecResultGlyph status={step.status} className={`rv2-attempt-step-${step.status}`} /> : <span className="exec-result-glyph" aria-hidden>·</span>}
                    <span className="rv2-attempt-step-title">{step.title}</span>
                    {stepDuration ? <span className="rv2-attempt-dur">{stepDuration}</span> : null}
                    {step.error ? <pre className="rv2-attempt-step-error">{step.error}</pre> : null}
                  </li>
                )
              })}
            </ol>
          ) : null}
        </div>
      ) : null}
    </li>
  )
}

/**
 * WI-158b (C4): a run case's automated tries in the execution side panel, newest first. Read-only; shown only when
 * the run case has at least one attempt, so a manual run case's panel is unchanged.
 */
export function RunCaseAttempts({
  projectId,
  runId,
  runCaseId,
  attemptCount,
}: {
  projectId: string
  runId: string
  runCaseId: string
  attemptCount: number
}) {
  const [state, setState] = useState<{
    key: string
    attempts: RealRunCaseAttempt[]
    next: { before: number } | null
    error: string | null
    loading: boolean
  } | null>(null)
  const key = `${runCaseId}:${attemptCount}`

  // Keyed on the run case and its count, so a re-render never refetches; a new post (a higher count) does.
  useEffect(() => {
    if (attemptCount < 1) return
    let cancelled = false
    setState({ key, attempts: [], next: null, error: null, loading: true })
    fetchRunCaseAttempts(runId, runCaseId, projectId)
      .then((page) => {
        if (!cancelled) setState({ key, attempts: page.attempts, next: page.next, error: null, loading: false })
      })
      .catch((err: unknown) => {
        if (!cancelled) setState({ key, attempts: [], next: null, error: err instanceof Error && err.message ? err.message : 'Attempts could not be loaded.', loading: false })
      })
    return () => {
      cancelled = true
    }
  }, [key, attemptCount, projectId, runId, runCaseId])

  if (attemptCount < 1) return null
  const current = state?.key === key ? state : null

  async function loadOlder() {
    if (!current?.next) return
    const before = current.next.before
    // BUG-457: the page (or its error) lands only if the state still holds the key it started with; a re-read with a
    // new attempt count in the meantime has its own first page.
    const startedKey = key
    setState({ ...current, loading: true })
    try {
      const page = await fetchRunCaseAttempts(runId, runCaseId, projectId, before)
      setState((prev) =>
        prev?.key === startedKey
          ? { key: startedKey, attempts: [...prev.attempts, ...page.attempts], next: page.next, error: null, loading: false }
          : prev,
      )
    } catch (err) {
      const message = err instanceof Error && err.message ? err.message : 'Attempts could not be loaded.'
      setState((prev) => (prev?.key === startedKey ? { ...prev, loading: false, error: message } : prev))
    }
  }

  return (
    <section className="dp-sec rv2-attempts" aria-label="Attempts">
      <div className="dp-sl">Attempts ({attemptCount.toLocaleString()})</div>
      {!current || (current.loading && current.attempts.length === 0) ? <p className="rv2-empty">Loading attempts…</p> : null}
      {current?.attempts.length ? (
        <ul className="rv2-attempt-list">
          {current.attempts.map((attempt) => <AttemptRow key={attempt.attemptNo} attempt={attempt} />)}
        </ul>
      ) : null}
      {current?.error ? <p className="rv2-comment-error" role="alert">{current.error}</p> : null}
      {current?.next ? (
        <button type="button" className="btn btn-ghost btn-sm" disabled={current.loading} onClick={() => void loadOlder()}>
          Show older attempts
        </button>
      ) : null}
    </section>
  )
}
