'use client'

import Link from 'next/link'
import { useEffect, useRef, useState } from 'react'
import { fetchRealRunIngest, type RealRunIngestState, type RealRunSummary } from '@/lib/testlane/run-client'

/** How often a viewer asks whether the job is still filling the run. */
const POLL_MS = 5000

/** The failed notice uses the Failed pill's own tokens, so every theme already has them. */
const FAILED_STYLE = { background: 'var(--fail-bg)', color: 'var(--fail)' } as const

function count(n: number): string {
  return n.toLocaleString('en-GB')
}

function progress(ingest: RealRunIngestState): string {
  return ingest.total !== null ? `${count(ingest.processed)} of ${count(ingest.total)}` : count(ingest.processed)
}

/** The run's ingest pill (D13), shown after "Automated" in the run browser row and the run header. */
export function RunIngestPill({ ingest }: { ingest: RealRunIngestState | null }) {
  if (!ingest) return null
  return ingest.status === 'failed' ? (
    <span className="pill p-fail">Results incomplete</span>
  ) : (
    <span className="pill p-block">Receiving results</span>
  )
}

/**
 * VF-40 task-05 (D13-D16): a run an `automation_ingest` job is still filling says so, and one whose job failed says how
 * it is completed. Polls the light ingest route while the job runs and calls `onSettled` once when it stops running,
 * so the screen can refetch the summary and the case list. Key it by run id: a run change starts it afresh.
 */
export function RunIngestNotice({
  summary,
  projectId,
  canOpenJobs,
  onSettled,
}: {
  summary: RealRunSummary
  projectId: string
  /** D15: an organisation administrator, who can open Admin › Background jobs. */
  canOpenJobs: boolean
  onSettled: () => void
}) {
  const [ingest, setIngest] = useState<RealRunIngestState | null>(summary.ingest)
  useEffect(() => setIngest(summary.ingest), [summary.ingest])
  const onSettledRef = useRef(onSettled)
  onSettledRef.current = onSettled

  const running = ingest?.status === 'running'
  useEffect(() => {
    if (!running) return
    let cancelled = false
    let inFlight = false
    const timer = setInterval(async () => {
      if (inFlight) return
      inFlight = true
      try {
        const next = await fetchRealRunIngest(summary.id, projectId)
        if (cancelled) return
        setIngest(next)
        if (next?.status !== 'running') {
          clearInterval(timer)
          onSettledRef.current()
        }
      } catch {
        // A failed poll is tried again on the next tick; nothing is shown.
      } finally {
        inFlight = false
      }
    }, POLL_MS)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [running, summary.id, projectId])

  if (!ingest) return null
  const jobsLink = canOpenJobs ? (
    <>
      {' '}
      <Link href="/admin/background-jobs">Open Background jobs</Link>
    </>
  ) : null
  if (ingest.status === 'failed') {
    return (
      <div className="source-banner" style={FAILED_STYLE} role="status">
        <span>
          Recording stopped: {progress(ingest)} tests recorded. Ask the pipeline&apos;s owner to post the same report again
          with <code>run={summary.title}</code> to complete it.{jobsLink}
        </span>
      </div>
    )
  }
  return (
    <div className="source-banner source-banner-mock" role="status">
      <span>
        Results from CI are still arriving. {progress(ingest)} tests recorded so far; come back later.{jobsLink}
      </span>
    </div>
  )
}
