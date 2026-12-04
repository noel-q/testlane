'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Case, CaseExecution, Defect, ExecStatus, ExecutionLogEntry, Requirement } from '../../data/demo-model'
import { commentCount } from '../../data/demo-model'
import type { RealRunCaseComment, RealRunMembershipDetail } from '@/lib/testlane/run-client'
import { addRunCaseComment, deleteRunCaseComment, toExecStatus } from '@/lib/testlane/run-client'
import { TestlaneApiError } from '@/lib/testlane/project-client'
import { realDefectToLocal } from '@/lib/testlane/defect-client'
import { isRealId } from '@/lib/testlane/case-client'
import { unlinkDefectFromRun } from '@/lib/testlane/jira-client'
import { resolveActorName, useSessionUser, useUserDirectory } from '@/lib/testlane/user-directory'
import { EXEC_PILL_MAP, PRI_MAP, srbModifier } from '../../data/ui-utils'
import { testCasePath, testRunCasePath } from '../../lib/project-routes'
import { useOpenHelp } from '../../hooks/useOpenHelp'
import { RichTextView } from '../RichTextField'
import { ExecResultGlyph } from '../ExecResultGlyph'
import { EntityAttachmentsPanel } from '../EntityAttachmentsPanel'
import { UserNameDisplay } from '../UserNameDisplay'
import { JiraLinkCreatePanel } from '../jira/JiraLinkCreatePanel'
import { jiraStepsText } from '../jira/jira-create-draft'
import { LinkedJiraIssuesTable, REQUIREMENTS_READONLY_DURING_EXECUTION_EMPTY, REQUIREMENTS_READONLY_DURING_EXECUTION_HINT, requirementToLinkedRow } from '../LinkedJiraIssuesTable'
import { ExecutionStepCard, stepCardDomId } from './ExecutionStepCard'
import { InlineAssigneeSelect } from './InlineAssigneeSelect'
import { CaseIdHoverLink } from './CaseIdHoverLink'
import { formatDurationMs, RunCaseAttempts } from './RunCaseAttempts'
import { runDefectToLinkedRow } from './run-defect-rows'
import type { ProjectMemberOption } from './useProjectMemberOptions'
import { useUnsavedGuard } from '../UnsavedChangesGuard'

type ExecutionTab = 'details' | 'comments' | 'defects' | 'requirements' | 'history'
const tabs: Array<{ id: ExecutionTab; label: string }> = [
  { id: 'details', label: 'Details' },
  { id: 'comments', label: 'Comments' },
  { id: 'defects', label: 'Defects' },
  { id: 'requirements', label: 'Requirements' },
  { id: 'history', label: 'History' },
]
const overallResults: Array<Exclude<ExecStatus, 'Not run'>> = ['Passed', 'Failed', 'Blocked', 'Skipped']

/** WI-97: a result comment's time, `12 Oct 2026, 09:41`. */
function formatResultCommentTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })
}

export function ExecutionSidePanel({
  projectId,
  projectKey,
  runId,
  runRef,
  detail,
  liveCase,
  execution,
  history,
  requirements,
  customFields,
  members,
  canMutate,
  canEditRecorded = true,
  notesDraftRef,
  recordedBlockedTitle,
  position,
  total,
  canPrevious,
  canNext,
  maximized,
  currentActorId,
  canDeleteAnyResultComment = false,
  runWritable,
  getDefect,
  onToggleMaximize,
  onClose,
  onNavigate,
  onOverallResult,
  onStepResult,
  onAssign,
  onAddGeneralComment,
  onAddStepComment,
  onSaveNotes,
  onJiraDefectLinked,
  onJiraDefectUnlinked,
  autoAdvance,
  onAutoAdvanceChange,
  stepAutoAdvance,
  onStepAutoAdvanceChange,
  autoPassOnAllStepsPassed,
  onAutoPassOnAllStepsPassedChange,
  expandedStepId,
  onExpandedStepChange,
}: {
  projectId: string
  projectKey: string
  runId: string
  /** SN-06: the run's key (RUN-0004), for the link back to this run case in a Jira defect's prefill. */
  runRef?: string
  detail: RealRunMembershipDetail
  liveCase?: Case
  execution?: CaseExecution
  history: ExecutionLogEntry[]
  requirements: Requirement[]
  customFields: Array<{ id: string; name: string; value: string }>
  members: ProjectMemberOption[]
  canMutate: boolean
  /** WI-134: the project's run policy lets this user change a recorded result. Defaults to true. */
  canEditRecorded?: boolean
  /** BUG-350: where the panel keeps its unsaved result note, for the screen to send with the next result on this case. */
  notesDraftRef?: { current: { testRunCaseId: string; notes: string } | null }
  /** WI-134: why a recorded result's buttons, Clear and note are disabled. */
  recordedBlockedTitle?: string
  position: number
  total: number
  canPrevious: boolean
  canNext: boolean
  maximized: boolean
  currentActorId?: string | null
  /** WI-97: `testRuns.edit` on the project, which deletes anyone's result comment. */
  canDeleteAnyResultComment?: boolean
  /** The run takes writes (active, not recycled); `canMutate` also excludes viewers. Defaults to `canMutate`. */
  runWritable?: boolean
  getDefect: (id: string) => Defect | undefined
  onToggleMaximize: () => void
  onClose: () => void
  onNavigate: (direction: -1 | 1) => void
  onOverallResult: (result: ExecStatus) => void
  onStepResult: (originalStepId: string, result: ExecStatus) => void
  onAssign: (member: ProjectMemberOption | null) => void
  onAddGeneralComment: (body: string) => void
  onAddStepComment: (stepId: string, body: string) => void
  onSaveNotes: (notes: string) => void
  onJiraDefectLinked: (defectId: string, defect?: Defect) => void
  onJiraDefectUnlinked: () => void
  autoAdvance: boolean
  onAutoAdvanceChange: (value: boolean) => void
  stepAutoAdvance: boolean
  onStepAutoAdvanceChange: (value: boolean) => void
  autoPassOnAllStepsPassed: boolean
  onAutoPassOnAllStepsPassedChange: (value: boolean) => void
  expandedStepId: string | null
  onExpandedStepChange: (stepId: string | null) => void
}) {
  const openHelp = useOpenHelp()
  const directory = useUserDirectory(projectId)
  const [tab, setTab] = useState<ExecutionTab>('details')
  const [customOpen, setCustomOpen] = useState(false)
  const [resultInfoOpen, setResultInfoOpen] = useState(false)
  const [notes, setNotes] = useState(execution?.resultNotes ?? '')
  // WI-70: unsent step comments by step id (originalStepId, else the snapshot id, as the cards key them).
  const [stepCommentDrafts, setStepCommentDrafts] = useState<Record<string, string>>({})
  const [focusNonce, setFocusNonce] = useState(0)
  const scrolledFocusNonce = useRef(0)
  const [unlinkError, setUnlinkError] = useState<string | null>(null)
  const resultPickerRef = useRef<(() => void) | null>(null)
  const [resultAttachCount, setResultAttachCount] = useState(0)
  const onResultAttachCount = useCallback((count: number) => setResultAttachCount(count), [])
  const sessionUser = useSessionUser()
  // WI-97: the result's comments come with the detail; adds and deletes update a local copy of that list,
  // which is dropped whenever a new detail (another case, or a re-read) arrives.
  const [resultCommentEdits, setResultCommentEdits] = useState<{
    source: RealRunCaseComment[] | undefined
    comments: RealRunCaseComment[]
  } | null>(null)
  const resultComments = resultCommentEdits && resultCommentEdits.source === detail.comments
    ? resultCommentEdits.comments
    : detail.comments ?? []
  const [resultCommentError, setResultCommentError] = useState<string | null>(null)
  const [resultCommentBusy, setResultCommentBusy] = useState(false)
  const caseCommentCount = liveCase ? commentCount(liveCase) : 0
  const commentBadge = caseCommentCount + resultComments.length
  const status = execution?.status ?? toExecStatus(detail.status)
  // WI-134: a recorded result the project's policy doesn't let this user change; a Not run case keeps its controls.
  const recordedLocked = status !== 'Not run' && !canEditRecorded
  const caseHref = testCasePath(projectKey, detail.caseRef)
  // WI-158b: the duration belongs to the detail as read from the server (the baseline). A result set by hand patches
  // the detail's status in place (the server then clears the duration), so a copy with another status never shows it.
  const [durationDetail, setDurationDetail] = useState(detail)
  useEffect(() => {
    setDurationDetail((current) =>
      current.testRunCaseId !== detail.testRunCaseId || current.durationMs !== detail.durationMs ? detail : current,
    )
  }, [detail])
  // BUG-454: a re-read or patch that keeps the run case and its status (a Jira link, a step result, a reassignment)
  // keeps the duration; a new status (a result set by hand) hides it.
  const durationLabel =
    durationDetail.testRunCaseId === detail.testRunCaseId && durationDetail.status === detail.status
      ? formatDurationMs(detail.durationMs)
      : null
  const comments = useMemo(() => {
    if (!liveCase) return []
    return [
      ...liveCase.generalComments.map((comment) => ({ ...comment, context: 'General', stepId: null as string | null })),
      ...liveCase.steps.flatMap((step, index) => {
        const snapshot = detail.steps.find((candidate) => candidate.originalStepId === step.id)
        const context = snapshot ? `Step ${snapshot.position}` : `Step ${index + 1}`
        return step.comments.map((comment) => ({ ...comment, context, stepId: step.id }))
      }),
    ].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
  }, [detail.steps, liveCase])
  const defectRows = useMemo(
    () => detail.defects.map((link) => {
      const defect = link.defectId ? getDefect(link.defectId) : undefined
      return runDefectToLinkedRow(link, projectKey, defect, {
        linkedBy: defect?.createdBy ? resolveActorName(directory.byId, defect.createdBy) : null,
      })
    }),
    [detail.defects, directory.byId, getDefect, projectKey],
  )

  useEffect(() => {
    setNotes(execution?.resultNotes ?? '')
  }, [detail.testRunCaseId, execution?.resultNotes])

  // BUG-350: a note the run policy has locked can't be saved any more: show the saved one again.
  useEffect(() => {
    if (recordedLocked) setNotes(execution?.resultNotes ?? '')
  }, [recordedLocked, execution?.resultNotes])

  // BUG-350: the unsaved note, kept where the screen sends it with the next result set on this case.
  useEffect(() => {
    if (!notesDraftRef) return
    const unsaved = canMutate && !recordedLocked && notes !== (execution?.resultNotes ?? '')
    notesDraftRef.current = unsaved ? { testRunCaseId: detail.testRunCaseId, notes } : null
    return () => {
      notesDraftRef.current = null
    }
  }, [notesDraftRef, canMutate, recordedLocked, notes, execution?.resultNotes, detail.testRunCaseId])

  useEffect(() => {
    setCustomOpen(false)
    setResultCommentError(null)
    setStepCommentDrafts({})
  }, [detail.testRunCaseId])

  function resultCommentErrorText(err: unknown, action: 'added' | 'deleted'): string {
    if (err instanceof TestlaneApiError && err.code === 'RUN_NOT_EXECUTABLE') return `This run is closed, so comments can't be ${action}.`
    return err instanceof Error && err.message ? err.message : `The comment could not be ${action}.`
  }

  async function submitResultComment(form: HTMLFormElement, content: string) {
    const source = detail.comments
    const base = resultComments
    setResultCommentBusy(true)
    setResultCommentError(null)
    try {
      const created = await addRunCaseComment(runId, detail.testRunCaseId, content)
      setResultCommentEdits({ source, comments: [...base, created] })
      form.reset()
    } catch (err) {
      setResultCommentError(resultCommentErrorText(err, 'added'))
    } finally {
      setResultCommentBusy(false)
    }
  }

  async function removeResultComment(commentId: string) {
    const source = detail.comments
    const base = resultComments
    setResultCommentBusy(true)
    setResultCommentError(null)
    try {
      await deleteRunCaseComment(runId, detail.testRunCaseId, commentId)
      setResultCommentEdits({ source, comments: base.filter((comment) => comment.id !== commentId) })
    } catch (err) {
      setResultCommentError(resultCommentErrorText(err, 'deleted'))
    } finally {
      setResultCommentBusy(false)
    }
  }

  useEffect(() => {
    if (tab !== 'details' || !expandedStepId || focusNonce === 0) return
    if (focusNonce === scrolledFocusNonce.current) return
    scrolledFocusNonce.current = focusNonce
    const id = stepCardDomId(expandedStepId)
    const timer = window.setTimeout(() => {
      document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }, 50)
    return () => window.clearTimeout(timer)
  }, [tab, expandedStepId, focusNonce])

  function goToStep(stepId: string) {
    setTab('details')
    onExpandedStepChange(stepId)
    setFocusNonce((value) => value + 1)
  }

  useUnsavedGuard({
    id: `run-execution-${detail.testRunCaseId}`,
    label: `${detail.caseRef} result`,
    // BUG-350: a note the run policy locks can't be saved, so it doesn't count; step comment drafts still do.
    dirty: canMutate && (
      (!recordedLocked && notes !== (execution?.resultNotes ?? '')) || Object.values(stepCommentDrafts).some((draft) => draft.trim() !== '')
    ),
  })

  return (
    <div className="rv2-execution" aria-label={`Run test case ${detail.caseRef}`}>
      <header className="dp-hd">
        <button
          type="button"
          className="dp-max-btn"
          title={maximized ? 'Restore panel width' : 'Maximize panel'}
          aria-label={maximized ? 'Restore panel width' : 'Maximize panel'}
          onClick={onToggleMaximize}
        >
          <i className={`ti ${maximized ? 'ti-arrows-minimize' : 'ti-arrows-maximize'}`} aria-hidden />
        </button>
        <div style={{ display: 'flex', alignItems: 'center', gap: 2, flexShrink: 0 }}>
          <button
            type="button"
            className="dp-max-btn"
            disabled={!canPrevious}
            onClick={() => onNavigate(-1)}
            title="Previous case"
            aria-label="Previous case"
          >
            <i className="ti ti-chevron-up" style={{ fontSize: 12 }} aria-hidden />
          </button>
          <span className="rv2-exec-pos">
            {position > 0 ? `${position.toLocaleString()} / ${total.toLocaleString()}` : ''}
          </span>
          <button
            type="button"
            className="dp-max-btn"
            disabled={!canNext}
            onClick={() => onNavigate(1)}
            title="Next case"
            aria-label="Next case"
          >
            <i className="ti ti-chevron-down" style={{ fontSize: 12 }} aria-hidden />
          </button>
        </div>
        <div className="rv2-exec-title">
          <CaseIdHoverLink
            caseKey={detail.caseRef}
            href={caseHref}
            createdAt={detail.caseCreatedAt}
            updatedAt={detail.caseUpdatedAt}
          />
          <span className="dp-ttl">{detail.title}</span>
        </div>
        <button
          type="button"
          className="rv2-icon-button rv2-has-tip"
          data-tip="Copy link"
          aria-label="Copy link"
          onClick={() => void navigator.clipboard.writeText(window.location.href)}
        >
          <i className="ti ti-link" aria-hidden />
        </button>
        <button type="button" className="dp-max-btn" style={{ flexShrink: 0 }} onClick={onClose} aria-label="Close detail panel">
          <i className="ti ti-x" style={{ fontSize: 13 }} aria-hidden />
        </button>
      </header>
      <div className="rv2-execution-meta">
        <span className={`pri ${PRI_MAP[detail.priority]}`}>{detail.priority}</span>
        {detail.tags.slice(0, 2).map((tag) => <span key={tag} className="tag">{tag}</span>)}
        <span className={`pill ${EXEC_PILL_MAP[status]}`}><span className="pill-dot" /><ExecResultGlyph status={status} /> {status}</span>
        {/* WI-158b: the automated result's duration, while the shown result is still the one it belongs to. */}
        {durationLabel && status === toExecStatus(detail.status) ? <span className="rv2-exec-duration" title="Duration">{durationLabel}</span> : null}
      </div>
      <div className="nav-tab-bar" role="tablist" aria-label="Execution information">
        {tabs.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            className={`nav-tab${tab === item.id ? ' on' : ''}`}
            aria-selected={tab === item.id}
            onClick={() => setTab(item.id)}
          >
            {item.label}
            {item.id === 'comments' && commentBadge ? (
              <span className="ed-tab-badge">{commentBadge}</span>
            ) : null}
          </button>
        ))}
      </div>
      <div className="rv2-execution-scroll">
        {tab === 'details' ? (
          <>
            <section className="dp-sec">
              <div className="dp-sl">Assigned To</div>
              <InlineAssigneeSelect
                userId={detail.assignedTo}
                displayName={detail.assignedToName}
                members={members}
                disabled={!canMutate}
                boxed
                onChange={onAssign}
              />
            </section>
            <section className="dp-sec">
              <button type="button" className="rv2-section-toggle" aria-expanded={customOpen} onClick={() => setCustomOpen((value) => !value)}>
                <i className={`ti ${customOpen ? 'ti-chevron-down' : 'ti-chevron-right'}`} aria-hidden /> Custom Fields
              </button>
              {customOpen ? (
                <dl className="rv2-custom-grid">
                  <div><dt>Priority</dt><dd><span className={`pri ${PRI_MAP[detail.priority]}`}>{detail.priority}</span></dd></div>
                  <div><dt>Type</dt><dd>{detail.type}</dd></div>
                  {customFields.map((field) => <div key={field.id}><dt>{field.name}</dt><dd>{field.value || '—'}</dd></div>)}
                </dl>
              ) : null}
            </section>
            <section className="dp-sec">
              <div className="dp-sl">Preconditions</div>
              {detail.preconditions ? <RichTextView source={detail.preconditions} /> : <p className="rv2-empty">No preconditions provided.</p>}
            </section>
            <section className="dp-sec">
              <div className="dp-sl">Steps</div>
              {detail.template === 'text' ? (
                // WI-135 (D8): a Text case is its two snapshotted blocks and one case-level result; no step cards.
                <div className="step-split">
                  <div>
                    <div className="step-split-lbl">Steps</div>
                    {detail.stepsText?.trim() ? <RichTextView source={detail.stepsText} /> : <p className="rv2-empty">No steps provided.</p>}
                  </div>
                  <div>
                    <div className="step-split-lbl">Expected result</div>
                    {detail.expectedResultText?.trim() ? <RichTextView source={detail.expectedResultText} /> : <p className="rv2-empty">No expected result provided.</p>}
                  </div>
                </div>
              ) : (
              <div className="rv2-step-list">
                {detail.steps.length ? detail.steps.map((step) => {
                  const liveStep = liveCase?.steps.find((candidate) => candidate.id === step.originalStepId)
                  const resultKey = step.originalStepId ?? step.stepSnapshotId
                  const result = execution?.stepResults[resultKey]
                    ?? (step.originalStepId ? execution?.stepResults[step.originalStepId] : undefined)
                    ?? execution?.stepResults[step.stepSnapshotId]
                    ?? toExecStatus(step.status)
                  return (
                    <ExecutionStepCard
                      key={step.stepSnapshotId}
                      projectId={projectId}
                      step={step}
                      liveStep={liveStep}
                      result={result}
                      canMutate={canMutate}
                      canEditRecorded={canEditRecorded}
                      recordedBlockedTitle={recordedBlockedTitle}
                      expanded={expandedStepId === (step.originalStepId ?? step.stepSnapshotId)}
                      onToggleExpanded={() => {
                        const id = step.originalStepId ?? step.stepSnapshotId
                        onExpandedStepChange(expandedStepId === id ? null : id)
                      }}
                      onResult={(next) => onStepResult(step.originalStepId ?? step.stepSnapshotId, next)}
                      onComment={(body) => step.originalStepId && onAddStepComment(step.originalStepId, body)}
                      commentDraft={stepCommentDrafts[resultKey] ?? ''}
                      onCommentDraftChange={(draft) => setStepCommentDrafts((current) => ({ ...current, [resultKey]: draft }))}
                    />
                  )
                }) : <p className="rv2-empty">This case has no steps.</p>}
              </div>
              )}
            </section>
            {/* WI-158b (C4): the automated tries, before the result's notes and evidence; nothing for a manual-only case. */}
            <RunCaseAttempts projectId={projectId} runId={runId} runCaseId={detail.testRunCaseId} attemptCount={detail.attemptCount ?? 0} />
            <section className="dp-sec">
              <button type="button" className="rv2-section-toggle" aria-expanded={resultInfoOpen} onClick={() => setResultInfoOpen((value) => !value)}>
                <i className={`ti ${resultInfoOpen ? 'ti-chevron-down' : 'ti-chevron-right'}`} aria-hidden /> Add Result Information
              </button>
              {resultInfoOpen ? (
                <div className="rv2-result-info">
                  <textarea value={notes} readOnly={!canMutate || recordedLocked} title={recordedLocked ? recordedBlockedTitle : undefined} rows={3} onChange={(event) => setNotes(event.target.value)} placeholder="Execution notes and observations…" />
                  {canMutate ? <button type="button" className="btn btn-sm" disabled={recordedLocked || notes === (execution?.resultNotes ?? '')} title={recordedLocked ? recordedBlockedTitle : undefined} onClick={() => onSaveNotes(notes)}>Save notes</button> : null}
                  {/* WI-96: files on the whole result (owner test_run_case), the step strip's component and paperclip. */}
                  <div className="rv2-result-attach">
                    <strong>Attachments:</strong>
                    <EntityAttachmentsPanel
                      key={detail.testRunCaseId}
                      compact
                      hideCompactAdd
                      inlineRow
                      readOnly={!canMutate}
                      projectId={projectId}
                      entityType="test_run_case"
                      entityId={detail.testRunCaseId}
                      openPickerRef={resultPickerRef}
                      onCountChange={onResultAttachCount}
                    />
                    {canMutate ? (
                      <button
                        type="button"
                        className="rv2-step-icon-btn"
                        title="Add attachment"
                        aria-label="Add result attachment"
                        onClick={() => resultPickerRef.current?.()}
                      >
                        <i className="ti ti-paperclip" aria-hidden />
                        {resultAttachCount > 0 ? <span className="rv2-step-icon-count">{resultAttachCount}</span> : null}
                      </button>
                    ) : null}
                  </div>
                  <div><strong>Linked defects:</strong> {detail.defects.map((defect) => defect.defectRef).join(', ') || 'None'}</div>
                </div>
              ) : null}
            </section>
          </>
        ) : null}
        {tab === 'comments' ? (
          <>
          {/* WI-97: this run's result comments first (mockup 2, option A); the test case's comments below, unchanged. */}
          <section className="dp-sec">
            <div className="dp-sl">Result comments</div>
            {resultComments.length ? resultComments.map((comment) => (
              <div key={comment.id} className="rv2-comment">
                <div className="rv2-comment-meta">
                  <strong>
                    <UserNameDisplay name={comment.authorName ?? 'Unknown user'} inactive={comment.authorIsActive === false} />
                  </strong>
                  <time dateTime={comment.createdAt}>{formatResultCommentTime(comment.createdAt)}</time>
                  {/* The server's rule: the author on a writable run, or testRuns.edit. */}
                  {((runWritable ?? canMutate) && !!sessionUser && comment.authorId === sessionUser.id)
                    || (canMutate && canDeleteAnyResultComment) ? (
                    <button
                      type="button"
                      className="rv2-comment-del"
                      disabled={resultCommentBusy}
                      aria-label={`Delete comment by ${comment.authorName ?? 'Unknown user'}`}
                      onClick={() => void removeResultComment(comment.id)}
                    >
                      Delete
                    </button>
                  ) : null}
                </div>
                <p>{comment.content}</p>
              </div>
            )) : <p className="rv2-empty">No result comments yet.</p>}
            {resultCommentError ? <div className="rv2-comment-error" role="alert">{resultCommentError}</div> : null}
            {canMutate ? (
              <form className="rv2-comment-form" onSubmit={(event) => {
                event.preventDefault()
                const form = event.currentTarget
                const content = String(new FormData(form).get('content') ?? '').trim()
                if (!content) return
                void submitResultComment(form, content)
              }}>
                <textarea name="content" rows={2} placeholder="Add a comment on this result…" />
                <button type="submit" className="btn btn-sm" disabled={resultCommentBusy}>Add comment</button>
              </form>
            ) : null}
          </section>
          <section className="dp-sec">
            <div className="dp-sl">Test case comments</div>
            {comments.length ? comments.map((comment) => {
              const stepId = comment.stepId
              return (
                <div key={comment.id} className="rv2-comment">
                  <small>
                    {stepId ? (
                      <button
                        type="button"
                        className="rv2-comment-step"
                        aria-label={`Go to ${comment.context}`}
                        onClick={() => goToStep(stepId)}
                      >
                        {comment.context}
                      </button>
                    ) : comment.context}
                  </small>
                  <strong>{comment.author}</strong>
                  <p>{comment.body}</p>
                </div>
              )
            }) : <p className="rv2-empty">No comments yet.</p>}
            {canMutate ? (
              <form className="rv2-comment-form" onSubmit={(event) => {
                event.preventDefault()
                const form = new FormData(event.currentTarget)
                const body = String(form.get('body') ?? '').trim()
                if (!body) return
                onAddGeneralComment(body)
                event.currentTarget.reset()
              }}>
                <textarea name="body" rows={2} placeholder="Add a general comment…" />
                <button type="submit" className="btn btn-sm">Add comment</button>
              </form>
            ) : null}
          </section>
          </>
        ) : null}
        {tab === 'defects' ? (
          <section className="dp-sec rv2-issue-tab">
            <div className="rv2-empty" style={{ marginBottom: 8 }}>
              {canMutate
                ? 'Create or link a Jira defect for this execution. Listed keys are the Jira IDs.'
                : 'This run is read-only.'}
            </div>
            {canMutate && isRealId(runId) && isRealId(detail.testCaseId) ? (
              <JiraLinkCreatePanel
                projectId={projectId}
                itemType="defects"
                runContext={{
                  testRunId: runId,
                  testCaseId: detail.testCaseId,
                  caseRef: detail.caseRef,
                  title: detail.title,
                  backLink: runRef ? testRunCasePath(projectKey, runRef, detail.caseRef) : undefined,
                  stepsText: jiraStepsText({
                    template: detail.template,
                    steps: [...detail.steps]
                      .sort((a, b) => a.position - b.position)
                      .map((s) => ({ action: s.action, expected: s.expectedResult ?? '' })),
                    stepsText: detail.stepsText,
                    expectedResultText: detail.expectedResultText,
                  }),
                }}
                onLinked={({ defectId, defect }) => {
                  if (defectId) onJiraDefectLinked(defectId, defect ? realDefectToLocal(defect) : undefined)
                }}
              />
            ) : null}
            <div className="proj-divider" />
            {unlinkError ? (
              <div style={{ fontSize: 12, color: 'var(--fail)', marginBottom: 8 }}>{unlinkError}</div>
            ) : null}
            <LinkedJiraIssuesTable
              userId={currentActorId}
              catalogHref={`/${projectKey}/defects`}
              catalogLabel="All defects"
              rows={defectRows}
              empty="No defects linked to this execution yet."
              onUnlink={canMutate ? (linkId) => {
                void (async () => {
                  setUnlinkError(null)
                  try {
                    await unlinkDefectFromRun(projectId, runId, detail.testRunCaseId, linkId)
                    onJiraDefectUnlinked()
                  } catch (err) {
                    setUnlinkError(err instanceof Error ? err.message : 'Unlink failed')
                  }
                })()
              } : undefined}
            />
          </section>
        ) : null}
        {tab === 'requirements' ? (
          <section className="dp-sec rv2-issue-tab">
            <div className="rv2-empty" style={{ marginBottom: 8 }}>
              {REQUIREMENTS_READONLY_DURING_EXECUTION_HINT}
            </div>
            <LinkedJiraIssuesTable
              userId={currentActorId}
              catalogHref={`/${projectKey}/requirements`}
              catalogLabel="All requirements"
              rows={requirements.map((req) =>
                requirementToLinkedRow(req, projectKey, {
                  linkedBy: req.createdBy ? resolveActorName(directory.byId, req.createdBy) : null,
                }),
              )}
              empty={REQUIREMENTS_READONLY_DURING_EXECUTION_EMPTY}
            />
          </section>
        ) : null}
        {tab === 'history' ? (
          <section className="dp-sec">
            {history.length ? history.map((entry) => (
              <div key={entry.id} className="hist-item">
                <div className="hist-dot" style={{
                  background:
                    entry.to === 'Passed' ? 'var(--pass)' :
                    entry.to === 'Failed' ? 'var(--fail)' :
                    entry.to === 'Blocked' ? 'var(--block)' :
                    'var(--text3)',
                }} />
                <div>
                  <div className="hist-label">{entry.from} → {entry.to}</div>
                  <div className="hist-meta"><UserNameDisplay name={entry.by} inactive={entry.byInactive} /> · {new Date(entry.at).toLocaleString()}</div>
                </div>
              </div>
            )) : <p className="rv2-empty">No execution history yet.</p>}
          </section>
        ) : null}
      </div>
      <div className="ed-foot">
        <span className="ed-rl">Overall Result</span>
        <div className="ed-rbs" role="group" aria-label="Overall Result">
          {overallResults.map((result) => (
            <button
              key={result}
              type="button"
              disabled={!canMutate || recordedLocked}
              title={recordedLocked ? recordedBlockedTitle : undefined}
              aria-pressed={status === result}
              className={`srb srb-${srbModifier(result)}${status === result ? ' on' : ''}${canMutate && !recordedLocked ? '' : ' disabled'}`}
              onClick={() => onOverallResult(result)}
            >
              <ExecResultGlyph status={result} /> {result}
            </button>
          ))}
        </div>
        {canMutate ? (
          <button type="button" className="btn btn-ghost btn-sm ed-clear-btn" disabled={recordedLocked} title={recordedLocked ? recordedBlockedTitle : 'Reset to Not run'} onClick={() => onOverallResult('Not run')}>
            Clear
          </button>
        ) : null}
      </div>
      <div className="sc-bar">
        <div className="sc-h"><span className="kbd">P</span>Pass</div>
        <div className="sc-h"><span className="kbd">F</span>Fail</div>
        <div className="sc-h"><span className="kbd">B</span>Blocked</div>
        <div className="sc-h"><span className="kbd">S</span>Skipped</div>
        <div className="sc-h"><span className="kbd">0</span>Clear</div>
        <div className="sc-h"><span className="kbd">↑/↓</span>Navigate</div>
        <label className="sc-h" style={{ marginLeft: 'auto', cursor: 'pointer' }} title="Move to the next case after setting the overall result">
          <input
            type="checkbox"
            checked={autoAdvance}
            onChange={(event) => onAutoAdvanceChange(event.target.checked)}
            style={{ marginRight: 4 }}
          />
          Case auto-advance
        </label>
        <label className="sc-h" style={{ cursor: 'pointer' }} title="Collapse the step you just resulted and open the next unresolved one">
          <input
            type="checkbox"
            checked={stepAutoAdvance}
            onChange={(event) => onStepAutoAdvanceChange(event.target.checked)}
            style={{ marginRight: 4 }}
          />
          Step auto-advance
        </label>
        <label className="sc-h" style={{ cursor: 'pointer' }} title="When every step is Passed, set the case result to Passed">
          <input
            type="checkbox"
            checked={autoPassOnAllStepsPassed}
            onChange={(event) => onAutoPassOnAllStepsPassedChange(event.target.checked)}
            style={{ marginRight: 4 }}
          />
          Auto-pass case
        </label>
        <div className="sc-h">
          <button type="button" className="kbd sc-kbd-btn" onClick={openHelp} aria-label="Keyboard shortcuts in Help">?</button>
          &nbsp;Shortcuts
        </div>
      </div>
    </div>
  )
}
