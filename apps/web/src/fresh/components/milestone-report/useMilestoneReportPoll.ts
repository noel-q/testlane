'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { getMilestoneReport, type MilestoneReportView } from '@/lib/testlane/milestone-report-client'

export const REPORT_POLL_MS = 2000

export function isReportActive(r: MilestoneReportView | null | undefined): boolean {
  return !!r && (r.status === 'queued' || r.status === 'running')
}

/**
 * PRJA-4345: keep one report's view fresh while it is queued or running: `GET …/milestone-reports/[id]` every 2 s,
 * one timer, cleared on unmount, when the report finishes, and while the tab is hidden.
 */
export function useMilestoneReportPoll(
  projectId: string,
  initial: MilestoneReportView | null,
): { report: MilestoneReportView | null; setReport: (r: MilestoneReportView | null) => void; error: string | null } {
  const [report, setReport] = useState<MilestoneReportView | null>(initial)
  const [error, setError] = useState<string | null>(null)
  const [visible, setVisible] = useState(() => typeof document === 'undefined' || document.visibilityState === 'visible')
  const reportRef = useRef(report)
  reportRef.current = report

  useEffect(() => {
    setReport(initial)
    setError(null)
  }, [initial])

  useEffect(() => {
    const onChange = () => setVisible(document.visibilityState === 'visible')
    document.addEventListener('visibilitychange', onChange)
    return () => document.removeEventListener('visibilitychange', onChange)
  }, [])

  const id = report?.id ?? null
  const active = isReportActive(report)
  useEffect(() => {
    if (!id || !active || !visible) return
    let live = true
    const timer = window.setTimeout(() => {
      getMilestoneReport(projectId, id)
        .then((next) => {
          if (live && reportRef.current?.id === id) {
            setReport(next)
            setError(null)
          }
        })
        .catch((err: unknown) => {
          if (live) setError(err instanceof Error && err.message ? err.message : "Couldn't refresh the report.")
          // Try again on the next tick: bump the view so the effect re-arms.
          if (live && reportRef.current?.id === id) setReport({ ...reportRef.current })
        })
    }, REPORT_POLL_MS)
    return () => {
      live = false
      window.clearTimeout(timer)
    }
  }, [projectId, id, active, visible, report])

  const set = useCallback((r: MilestoneReportView | null) => setReport(r), [])
  return { report, setReport: set, error }
}
