'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import { useFresh } from '../../data/FreshProvider'
import { DEFAULT_RUN_REPORT_OPTIONS, viewerTimeZone, type RunReportOptions } from '../../data/report-options'
import { buildReportOptions, useReportFilterSources } from '../CreateReportDialog'
import { isConditionValid } from '../ReportFilterRows'
import { useDialog } from '../useDialog'
import {
  MilestoneReportApiError,
  startMilestoneReport,
  type MilestoneReportConfig as ApiConfig,
  type MilestoneReportView,
} from '@/lib/testlane/milestone-report-client'
import {
  fetchMilestoneOptions,
  fetchMilestoneRunOptions,
  MILESTONE_REPORT_RUNS_MAX,
  type MilestoneOption,
  type MilestoneRunOption,
} from '@/lib/testlane/milestone-report-sources'
import { MilestoneReportConfig, type MilestoneReportConfigState } from './MilestoneReportConfig'
import { MilestoneReportPreviewPane } from './MilestoneReportPreview'
import { MilestoneReportProgress } from './MilestoneReportProgress'
import { useMilestoneReportPoll } from './useMilestoneReportPoll'
import { useMilestoneReportPreview } from './useMilestoneReportPreview'

const RUN_NOT_IN_MILESTONE = 'RUN_NOT_IN_MILESTONE'

export const MILESTONE_REPORT_FORBIDDEN_MESSAGE = 'You need Project Administrator access to generate milestone reports.'

export interface MilestoneReportDialogProps {
  open: boolean
  /** The active project's id (never one read from a URL). */
  projectId: string
  projectKey: string
  /** Chosen on open when it names a milestone of this project that has runs; otherwise ignored. */
  initialMilestoneId?: string
  onClose: () => void
  /** Called with the new report after a 202; the dialog then shows its progress. */
  onStarted?: (report: MilestoneReportView) => void
}

function freshOptions(): RunReportOptions {
  return { ...DEFAULT_RUN_REPORT_OPTIONS, filter: [], details: { ...DEFAULT_RUN_REPORT_OPTIONS.details, additionalFields: [] } }
}

function freshState(milestoneId = ''): MilestoneReportConfigState {
  return {
    milestoneId,
    runIds: new Set(),
    options: freshOptions(),
    filtered: false,
    conditions: [],
    additionalOn: false,
    additionalText: '',
    fieldsOn: false,
    format: 'pdf',
  }
}

function message(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback
}

/**
 * PRJA-4345 (milestone report generation): choose a milestone, its runs, what to include and a format, watch the
 * preview, then Generate. Opened from Reports › Milestone report… or `/<KEY>/reports?milestoneReport=<id>`.
 */
export function MilestoneReportDialog({ open, projectId, projectKey, initialMilestoneId, onClose, onStarted }: MilestoneReportDialogProps) {
  const { notifyError } = useFresh()
  const sources = useReportFilterSources(open)
  const [milestones, setMilestones] = useState<MilestoneOption[]>([])
  const [milestonesLoading, setMilestonesLoading] = useState(false)
  const [milestonesError, setMilestonesError] = useState<string | null>(null)
  const [runs, setRuns] = useState<MilestoneRunOption[]>([])
  const [runsLoading, setRunsLoading] = useState(false)
  const [runsError, setRunsError] = useState<string | null>(null)
  const [state, setState] = useState<MilestoneReportConfigState>(() => freshState())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /** RUN_NOT_IN_MILESTONE from Generate: shown on the run picker, not the dialog's error line. */
  const [runsFieldError, setRunsFieldError] = useState<string | null>(null)
  // After a 202 the dialog shows the report's progress (polled every 2 s while queued or running).
  const [started, setStarted] = useState<MilestoneReportView | null>(null)
  // Polling stops when the dialog closes (task-02): a closed dialog passes no report.
  const poll = useMilestoneReportPoll(projectId, open ? started : null)

  const patch = useCallback((p: Partial<MilestoneReportConfigState>) => setState((s) => ({ ...s, ...p })), [])

  const forbidden = useCallback(() => {
    notifyError(MILESTONE_REPORT_FORBIDDEN_MESSAGE)
    onClose()
  }, [notifyError, onClose])

  // Milestones: fetched on every open (never kept in client state).
  useEffect(() => {
    if (!open) return
    let live = true
    setState(freshState())
    setError(null)
    setRunsFieldError(null)
    setBusy(false)
    setStarted(null)
    setRuns([])
    setMilestones([])
    setMilestonesError(null)
    setMilestonesLoading(true)
    fetchMilestoneOptions(projectId)
      .then((list) => {
        if (!live) return
        setMilestones(list)
        const wanted = initialMilestoneId ? list.find((m) => m.id === initialMilestoneId && m.runCount > 0) : undefined
        if (wanted) setState(freshState(wanted.id))
      })
      .catch((err: unknown) => {
        if (!live) return
        if (err instanceof MilestoneReportApiError && err.status === 403) return forbidden()
        setMilestonesError(message(err, "Couldn't load the milestones."))
      })
      .finally(() => {
        if (live) setMilestonesLoading(false)
      })
    return () => {
      live = false
    }
    // Read once per open; the parent passes a fresh initialMilestoneId with each open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, projectId])

  // Runs: the chosen milestone's, all ticked; changing milestone resets them.
  useEffect(() => {
    if (!open || !state.milestoneId) {
      setRuns([])
      return
    }
    let live = true
    setRunsLoading(true)
    setRunsError(null)
    setRuns([])
    fetchMilestoneRunOptions(projectId, state.milestoneId)
      .then((list) => {
        if (!live) return
        setRuns(list)
        setState((s) => ({ ...s, runIds: new Set(list.slice(0, MILESTONE_REPORT_RUNS_MAX).map((r) => r.id)) }))
      })
      .catch((err: unknown) => {
        if (!live) return
        if (err instanceof MilestoneReportApiError && err.status === 403) return forbidden()
        setRunsError(message(err, "Couldn't load the milestone's runs."))
      })
      .finally(() => {
        if (live) setRunsLoading(false)
      })
    return () => {
      live = false
    }
  }, [open, projectId, state.milestoneId, forbidden])

  const filterInvalid = state.filtered && state.conditions.some((c) => !isConditionValid(c))
  const runIds = useMemo(() => runs.filter((r) => state.runIds.has(r.id)).map((r) => r.id), [runs, state.runIds])
  const tooManyRuns = runIds.length > MILESTONE_REPORT_RUNS_MAX

  const config: ApiConfig | null = useMemo(() => {
    if (!open || !state.milestoneId || runIds.length === 0 || tooManyRuns || filterInvalid || runsLoading) return null
    return {
      milestoneId: state.milestoneId,
      runIds,
      format: state.format,
      options: buildReportOptions({
        options: state.options,
        filtered: state.filtered,
        conditions: state.conditions,
        additionalOn: state.additionalOn,
        additionalText: state.additionalText,
        fieldsOn: state.fieldsOn,
      }),
      timeZone: viewerTimeZone(),
    }
  }, [open, state, runIds, tooManyRuns, filterInvalid, runsLoading])

  const preview = useMilestoneReportPreview(projectId, state.milestoneId, config)
  // The engine answers 400 RUN_NOT_IN_MILESTONE when a chosen run left the milestone (or was archived) meanwhile.
  const previewRunError = preview.errorCode === RUN_NOT_IN_MILESTONE ? preview.error : null
  const runPickerError = previewRunError ?? runsFieldError

  // A new choice of runs clears Generate's field error.
  useEffect(() => {
    setRunsFieldError(null)
  }, [state.milestoneId, state.runIds])

  useEffect(() => {
    if (preview.forbidden) forbidden()
  }, [preview.forbidden, forbidden])

  const dialog = useDialog({ open, onClose })
  if (!open) return null

  const milestone = milestones.find((m) => m.id === state.milestoneId)

  if (poll.report) {
    return (
      <div className="modal-backdrop" {...dialog.getBackdropProps()}>
        <div className="create-dialog mr-dialog mr-dialog-progress" {...dialog.getDialogProps()}>
          <div className="shortcuts-hd">
            <div className="shortcuts-title" id={dialog.titleId}>
              Milestone report — {poll.report.milestone.ref}
            </div>
            <div className="dialog-window-actions">
              <button type="button" className="btn" style={{ padding: '2px 6px' }} onClick={onClose} aria-label="Close">
                <i className="ti ti-x" style={{ fontSize: 13 }} aria-hidden />
              </button>
            </div>
          </div>
          <MilestoneReportProgress
            report={poll.report}
            pollError={poll.error}
            onChange={poll.setReport}
            onBack={() => setStarted(null)}
            onClose={onClose}
          />
        </div>
      </div>
    )
  }
  const capExceeded = Boolean(preview.preview?.capExceeded)
  const canGenerate =
    config !== null && !busy && !capExceeded && !preview.loading && preview.preview !== null && !runPickerError
  const footNote = filterInvalid
    ? 'Valid input is required'
    : state.milestoneId && !runsLoading && runs.length > 0 && runIds.length === 0
      ? 'Choose at least one test run'
      : tooManyRuns
        ? `Choose at most ${MILESTONE_REPORT_RUNS_MAX} test runs`
        : null

  async function generate() {
    if (!config) return
    setBusy(true)
    setError(null)
    setRunsFieldError(null)
    try {
      const report = await startMilestoneReport(projectId, config)
      onStarted?.(report)
      setStarted(report)
    } catch (err) {
      if (err instanceof MilestoneReportApiError && err.status === 403) return forbidden()
      if (err instanceof MilestoneReportApiError && err.code === RUN_NOT_IN_MILESTONE) {
        setRunsFieldError(err.message)
        return
      }
      setError(message(err, "Couldn't start the report."))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="modal-backdrop" {...dialog.getBackdropProps()}>
      <div className="create-dialog mr-dialog" {...dialog.getDialogProps()}>
        <div className="shortcuts-hd">
          <div className="shortcuts-title" id={dialog.titleId}>
            Milestone report{milestone ? ` — ${milestone.ref}` : ''}
          </div>
          <div className="dialog-window-actions">
            <button type="button" className="btn" style={{ padding: '2px 6px' }} onClick={onClose} aria-label="Close">
              <i className="ti ti-x" style={{ fontSize: 13 }} aria-hidden />
            </button>
          </div>
        </div>
        <div className="mr-body" data-project-key={projectKey}>
          <MilestoneReportConfig
            milestones={milestones}
            milestonesLoading={milestonesLoading}
            milestonesError={milestonesError}
            runs={runs}
            runsLoading={runsLoading}
            runsError={runsError}
            state={state}
            onMilestoneChange={(id) => setState((s) => ({ ...s, milestoneId: id, runIds: new Set() }))}
            patch={patch}
            sources={sources}
            runsFieldError={runPickerError}
          />
          <MilestoneReportPreviewPane
            preview={preview.preview}
            loading={preview.loading}
            error={previewRunError ? null : preview.error}
            onRetry={preview.retry}
            hasMilestone={Boolean(state.milestoneId)}
            hasRuns={runIds.length > 0 && !runsLoading}
          />
        </div>
        {error ? (
          <div className="exd-error crd-error" role="alert">
            {error}
          </div>
        ) : null}
        <div className="create-foot">
          {footNote ? <span className="crd-valid">{footNote}</span> : null}
          <button type="button" className="btn" onClick={onClose}>
            Close
          </button>
          <button type="button" className="btn btn-p" disabled={!canGenerate} onClick={() => void generate()}>
            <i className="ti ti-report-analytics" style={{ fontSize: 12 }} aria-hidden /> {busy ? 'Starting…' : 'Generate'}
          </button>
        </div>
      </div>
    </div>
  )
}
