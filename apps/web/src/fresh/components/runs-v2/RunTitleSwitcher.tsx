'use client'

import { useEffect, useRef } from 'react'
import type { RealRunSummaryItem } from '@/lib/testlane/run-client'
import { runStatusLabel, runStatusPill } from './types'
import { RunIngestPill } from './RunIngestNotice'

export function RunTitleSwitcher({
  run,
  open,
  onToggle,
  restoreFocus,
}: {
  run: RealRunSummaryItem | null
  open: boolean
  onToggle: () => void
  restoreFocus: boolean
}) {
  const buttonRef = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!open && restoreFocus) buttonRef.current?.focus()
  }, [open, restoreFocus])

  return (
    <div className="rv2-title-switcher">
      <button
        ref={buttonRef}
        type="button"
        className="rv2-icon-button"
        aria-expanded={open}
        aria-controls="runs-v2-browser"
        aria-label={open ? 'Close run browser' : 'Open run browser'}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={onToggle}
      >
        <i className={`ti ${open ? 'ti-chevron-up' : 'ti-chevron-down'}`} aria-hidden />
      </button>
      <div className="rv2-title-copy">
        <span className="rv2-run-name">{run?.title ?? 'Test Runs'}</span>
        {run ? <span className="rv2-run-key">({run.runRef})</span> : null}
        {run ? <span className={`pill ${runStatusPill(run.status)}`}>{runStatusLabel(run.status)}</span> : null}
        {run?.isAutomated ? <span className="pill p-notrun">Automated</span> : null}
        {run?.isAutomated ? <RunIngestPill ingest={run.ingest} /> : null}
      </div>
    </div>
  )
}
