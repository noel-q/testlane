'use client'

import { useState } from 'react'
import type { Defect } from '../../data/demo-model'
import type { RealRunSummary } from '@/lib/testlane/run-client'
import { setRunPinned } from '@/lib/testlane/automation-settings-client'
import { TestlaneApiError } from '@/lib/testlane/project-client'
import { useRealProjectRole } from '../../hooks/useRealProjectRole'
import { RunStatusInfographic } from '../RunStatusInfographic'
import { UserNameDisplay } from '../UserNameDisplay'
import { formatAuditTimestamp, formatAuditTimestampTitle } from '../../data/format-timestamp'
import { LinkedJiraIssuesTable } from '../LinkedJiraIssuesTable'
import { testRunCasePath } from '../../lib/project-routes'
import { EXEC_TO_QUICK, QUICK_TO_EXEC, type QuickResult, type RunsV2Filters } from './types'
import { runDefectToLinkedRow } from './run-defect-rows'
import { RunIngestNotice } from './RunIngestNotice'

/** Team/Defects/Details card height. */
const SUMMARY_PANEL_HEIGHT = 210
/** VF-40: an automation field's name as a label (`env_host` → "Env host"), when Admin › Automation gives it none (WI-158b). */
function automationFieldLabel(name: string): string {
  const words = name.replace(/_/g, ' ')
  return words.charAt(0).toUpperCase() + words.slice(1)
}

/** VF-40: a field value (up to 255 characters) stays on one line; its title holds the full text. */
const ONE_LINE = { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } as const

/** V2 summary donut diameter — between the shared 122px and the 210px card. */
const SUMMARY_DONUT_SIZE = 150

function initials(name: string) {
  return name.split(' ').map((part) => part[0]).join('').slice(0, 2).toUpperCase()
}

export function RunSummarySection({
  summary,
  loading,
  activeStatus,
  assignedTo,
  projectKey,
  getDefect,
  onFilter,
  projectId,
  canOpenJobs,
  onSettled,
}: {
  summary: RealRunSummary | null
  loading: boolean
  activeStatus: QuickResult
  assignedTo: string
  projectKey: string
  getDefect: (id: string) => Defect | undefined
  onFilter: (patch: Partial<RunsV2Filters>) => void
  /** VF-40 task-05: the filling notice polls the run's ingest state in this project. */
  projectId: string
  /** D15: an organisation administrator sees the link to Admin › Background jobs. */
  canOpenJobs: boolean
  /** The ingest job stopped running: refetch the summary and the case list. */
  onSettled: () => void
}) {
  const [expanded, setExpanded] = useState(true)
  // WI-158b (B5): the Pin switch is for automated runs, and for people with testRuns.edit (the server checks too).
  // My role is read only for an automated run, so a manual run's page makes no extra request.
  const pinRole = useRealProjectRole(summary?.details.isAutomated ? projectId : undefined)
  const canPin = pinRole.loaded && pinRole.canEditRuns
  /** The pin the switch shows while the summary refetches after a change (keyed by run). */
  const [pinOverride, setPinOverride] = useState<{ runId: string; pinned: boolean } | null>(null)
  const [pinBusy, setPinBusy] = useState(false)
  const [pinError, setPinError] = useState<string | null>(null)
  const serverPinned = Boolean(summary?.details.pinnedAt)
  const pinned = pinOverride && pinOverride.runId === summary?.id ? pinOverride.pinned : serverPinned

  async function togglePin(next: boolean) {
    if (!summary) return
    setPinBusy(true)
    setPinError(null)
    setPinOverride({ runId: summary.id, pinned: next })
    try {
      await setRunPinned(projectId, summary.id, next)
      onSettled()
    } catch (err) {
      setPinOverride(null)
      setPinError(err instanceof TestlaneApiError ? err.message : 'Could not change the pin.')
    } finally {
      setPinBusy(false)
    }
  }
  const [tab, setTab] = useState<'team' | 'defects' | 'details'>('team')
  const infographicStatus = activeStatus === 'all' ? undefined : QUICK_TO_EXEC[activeStatus]

  return (
    <section className="rv2-summary">
      {summary ? (
        <RunIngestNotice
          key={summary.id}
          summary={summary}
          projectId={projectId}
          canOpenJobs={canOpenJobs}
          onSettled={onSettled}
        />
      ) : null}
      <button
        type="button"
        className="rv2-summary-toggle"
        aria-expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
      >
        <i className={`ti ${expanded ? 'ti-chevron-down' : 'ti-chevron-right'}`} aria-hidden />
        Summary
      </button>
      {expanded ? (
        <div className="rv2-summary-body" style={{ ['--rv2-summary-height' as string]: `${SUMMARY_PANEL_HEIGHT}px` }}>
          {loading && !summary ? <div className="rv2-state">Loading summary…</div> : null}
          {summary ? (
            <>
              <div className="rv2-run-summary">
                <RunStatusInfographic
                  pass={summary.caseCounts.passed}
                  fail={summary.caseCounts.failed}
                  blocked={summary.caseCounts.blocked}
                  notrun={summary.caseCounts.notRun}
                  skipped={summary.caseCounts.skipped}
                  size={SUMMARY_DONUT_SIZE}
                  compact
                  showCompleteLabel
                  showDoneCount
                  interactive
                  activeStatus={infographicStatus}
                  onStatusClick={(status) => {
                    const next = EXEC_TO_QUICK[status]
                    onFilter({ quickStatus: activeStatus === next ? 'all' : next })
                  }}
                />
              </div>
              <div className="rv2-summary-card">
                <div className="rv2-summary-tab-bar" role="tablist" aria-label="Run summary">
                  {(['team', 'defects', 'details'] as const).map((item) => (
                    <button
                      key={item}
                      type="button"
                      role="tab"
                      aria-selected={tab === item}
                      className={`rv2-summary-tab${tab === item ? ' on' : ''}`}
                      onClick={() => setTab(item)}
                    >
                      {item.charAt(0).toUpperCase() + item.slice(1)}
                    </button>
                  ))}
                </div>
                <div className="rv2-summary-tab-panel">
                  {tab === 'team' ? (
                    <div className="rv2-team-panel">
                      <div className="rv2-team-scroll">
                        {summary.team.length ? (
                          <div className="rv2-team-list">
                            {summary.team.map((member) => {
                              const isActive = assignedTo === member.userId
                              return (
                                <button
                                  type="button"
                                  key={member.userId}
                                  className={`rv2-team-row${isActive ? ' on' : ''}`}
                                  aria-pressed={isActive}
                                  onClick={() => onFilter({ assignedTo: isActive ? '' : member.userId })}
                                >
                                  <span className="rv2-team-av">{initials(member.name)}</span>
                                  <span className="rv2-team-name">{member.name}</span>
                                  <span className="rv2-team-count">
                                    {member.count} {member.count === 1 ? 'case' : 'cases'} assigned
                                  </span>
                                </button>
                              )
                            })}
                          </div>
                        ) : <div className="rv2-empty">No assigned team members.</div>}
                      </div>
                      <div className="rv2-team-total">
                        {summary.team.length === 1 ? '1 user' : `${summary.team.length} users`}
                      </div>
                    </div>
                  ) : null}
                  {tab === 'defects' ? (
                    <LinkedJiraIssuesTable
                      showLinkedTo
                      catalogHref={`/${projectKey}/defects`}
                      catalogLabel="All defects"
                      rows={summary.defects.refs.map((defect) =>
                        runDefectToLinkedRow(
                          defect,
                          projectKey,
                          defect.defectId ? getDefect(defect.defectId) : undefined,
                          defect.caseRef
                            ? { linkedToHref: testRunCasePath(projectKey, summary.runRef, defect.caseRef) }
                            : undefined,
                        ),
                      )}
                      empty="No linked defects."
                    />
                  ) : null}
                  {tab === 'details' ? (
                    <div className="rv2-details-list">
                      {summary.details.description ? (
                        <div><span>Description</span><span>{summary.details.description}</span></div>
                      ) : null}
                      <div><span>Owner</span><span><UserNameDisplay name={summary.details.ownerName ?? '—'} /></span></div>
                      <div><span>Plan</span><span>{summary.details.testPlanTitle ?? 'Ad hoc'}</span></div>
                      <div><span>Environment</span><span>{summary.details.environment ?? '—'}</span></div>
                      {summary.details.isAutomated ? (
                        <>
                          <div>
                            <span>Source</span>
                            <span>
                              {summary.details.automationSource && summary.details.automationSourceLabel
                                ? `${summary.details.automationSourceLabel} (${summary.details.automationSource})`
                                : (summary.details.automationSource ?? '—')}
                            </span>
                          </div>
                          {Object.entries(summary.details.automationFields ?? {}).map(([name, value]) => (
                            <div key={name}>
                              <span title={name}>{summary.details.automationFieldLabels?.[name] ?? automationFieldLabel(name)}</span>
                              <span title={value} style={ONE_LINE}>{value}</span>
                            </div>
                          ))}
                          <div className="rv2-pin-row">
                            <span>Pinned</span>
                            <span>
                              {canPin ? (
                                <label className="rv2-pin-switch">
                                  <input
                                    type="checkbox"
                                    role="switch"
                                    checked={pinned}
                                    disabled={pinBusy}
                                    aria-describedby="rv2-pin-hint"
                                    aria-label="Pinned"
                                    onChange={(e) => void togglePin(e.target.checked)}
                                  />
                                  <span className="rv2-pin-track" aria-hidden />
                                </label>
                              ) : (
                                <span className="rv2-pin-text">{pinned ? 'Yes' : 'No'}</span>
                              )}
                              <span id="rv2-pin-hint" className="rv2-pin-hint">
                                Kept when automated runs older than the retention period go to the Recycle Bin
                              </span>
                              {pinError ? <span role="alert" className="rv2-pin-error">{pinError}</span> : null}
                            </span>
                          </div>
                        </>
                      ) : null}
                      <div><span>Due</span><span>{summary.details.dueDate ?? '—'}</span></div>
                      <div>
                        <span>Created</span>
                        <span title={formatAuditTimestampTitle(summary.details.createdAt)}>
                          {formatAuditTimestamp(summary.details.createdAt)}
                        </span>
                      </div>
                    </div>
                  ) : null}
                </div>
              </div>
            </>
          ) : null}
        </div>
      ) : null}
    </section>
  )
}
