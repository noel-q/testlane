'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import type { CaseStep, ExecStatus } from '../../data/demo-model'
import type { RealRunMembershipDetail } from '@/lib/testlane/run-client'
import { EXEC_PILL_MAP, srbModifier } from '../../data/ui-utils'
import { ExecResultGlyph } from '../ExecResultGlyph'
import { RichTextView } from '../RichTextField'
import { EntityAttachmentsPanel } from '../EntityAttachmentsPanel'

const choices: ExecStatus[] = ['Passed', 'Failed', 'Blocked', 'Skipped', 'Not run']

export function stepCardDomId(stepId: string) {
  return `rv2-step-${stepId}`
}

export function ExecutionStepCard({
  projectId,
  step,
  liveStep,
  result,
  canMutate,
  canEditRecorded = true,
  recordedBlockedTitle,
  expanded,
  onToggleExpanded,
  onResult,
  onComment,
  commentDraft,
  onCommentDraftChange,
}: {
  projectId: string
  step: RealRunMembershipDetail['steps'][number]
  liveStep?: CaseStep
  result: ExecStatus
  canMutate: boolean
  /** WI-134: the project's run policy lets this user change a recorded result. Defaults to true. */
  canEditRecorded?: boolean
  /** WI-134: why a recorded step result's buttons are disabled. */
  recordedBlockedTitle?: string
  expanded: boolean
  onToggleExpanded: () => void
  onResult: (result: ExecStatus) => void
  onComment: (body: string) => void
  /** WI-70: the step's unsent comment, kept by the panel so closing the popover or a refetch never loses it. */
  commentDraft: string
  onCommentDraftChange: (draft: string) => void
}) {
  const commentBtnRef = useRef<HTMLButtonElement>(null)
  const popRef = useRef<HTMLDivElement>(null)
  const openPickerRef = useRef<(() => void) | null>(null)
  const [commentOpen, setCommentOpen] = useState(false)
  const [popPos, setPopPos] = useState<{ top: number; left: number } | null>(null)
  const [attachCount, setAttachCount] = useState(0)
  const hasResult = result !== 'Not run'
  // WI-134: a recorded step result the project's policy doesn't let this user change (comments are not results).
  const recordedLocked = hasResult && !canEditRecorded
  const statusClass = result.toLowerCase().replace(' ', '-')
  const stepId = step.originalStepId ?? step.stepSnapshotId
  const hasDraft = commentDraft.trim() !== ''
  const onCountChange = useCallback((count: number) => setAttachCount(count), [])

  useEffect(() => {
    if (!commentOpen) return
    function onDoc(event: MouseEvent) {
      const target = event.target as Node
      if (popRef.current?.contains(target) || commentBtnRef.current?.contains(target)) return
      setCommentOpen(false)
    }
    // WI-70: Escape closes only the popover (keeping the draft); captured so the screen's Escape doesn't also close the case.
    function onKey(event: KeyboardEvent) {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      setCommentOpen(false)
    }
    document.addEventListener('mousedown', onDoc)
    window.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('mousedown', onDoc)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [commentOpen])

  function openComment() {
    const rect = commentBtnRef.current?.getBoundingClientRect()
    setPopPos(rect ? { top: rect.bottom + 6, left: Math.max(8, rect.right - 260) } : { top: 80, left: 80 })
    setCommentOpen(true)
  }

  function submitComment() {
    const body = commentDraft.trim()
    if (!body) return
    onComment(body)
    onCommentDraftChange('')
    setCommentOpen(false)
  }

  return (
    <article id={stepCardDomId(stepId)} className={`rv2-step-card rv2-step-${statusClass}${expanded ? ' open' : ''}`}>
      <div
        className="rv2-step-head"
        role="button"
        tabIndex={0}
        aria-expanded={expanded}
        onClick={() => onToggleExpanded()}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            onToggleExpanded()
          }
        }}
      >
        <span className="rv2-step-number">{step.position}</span>
        <span className="rv2-step-summary">
          <RichTextView source={step.action} />
        </span>
      </div>
      {step.expectedResult ? (
        <div className="rv2-step-expected">
          <RichTextView source={step.expectedResult} />
        </div>
      ) : null}
      {expanded ? (
        <div
          className="rv2-step-controls"
          role="group"
          aria-label={`Step ${step.position} result`}
          onClick={(event) => event.stopPropagation()}
        >
          {(hasResult ? ['Not run'] as ExecStatus[] : choices.filter((choice) => choice !== 'Not run')).map((choice) => (
            <button
              key={choice}
              type="button"
              className={`srb srb-${srbModifier(choice)}${result === choice ? ' on' : ''}`}
              aria-pressed={result === choice}
              disabled={!canMutate || recordedLocked}
              title={recordedLocked ? recordedBlockedTitle : undefined}
              onClick={() => onResult(choice)}
            >
              <ExecResultGlyph status={choice} /> {choice === 'Not run' ? 'Clear' : choice}
            </button>
          ))}
        </div>
      ) : null}
      {expanded ? liveStep?.comments.map((comment) => (
        <div key={comment.id} className="rv2-step-comment"><strong>{comment.author}</strong> {comment.body}</div>
      )) : null}
      <div className={expanded ? undefined : 'rv2-step-attach-collapsed'}>
        <EntityAttachmentsPanel
          compact
          hideCompactAdd
          readOnly={!canMutate}
          projectId={projectId}
          entityType="run_step_result"
          entityId={step.stepSnapshotId}
          openPickerRef={openPickerRef}
          onCountChange={onCountChange}
        />
      </div>
      <div className="rv2-step-foot" onClick={(event) => event.stopPropagation()}>
        {hasResult ? (
          <div className={`rv2-step-status pill ${EXEC_PILL_MAP[result]}`}>
            <ExecResultGlyph status={result} /> {result}
          </div>
        ) : <span />}
        <div className="rv2-step-foot-actions">
          {canMutate ? (
            <button
              ref={commentBtnRef}
              type="button"
              className="rv2-step-icon-btn"
              title={hasDraft ? 'Unsent comment' : 'Add comment'}
              aria-label="Add step comment"
              aria-expanded={commentOpen}
              onClick={() => (commentOpen ? setCommentOpen(false) : openComment())}
            >
              <i className="ti ti-message-plus" aria-hidden />
              {hasDraft ? <span className="rv2-step-draft-dot" aria-hidden /> : null}
            </button>
          ) : null}
          {canMutate ? (
            <button
              type="button"
              className="rv2-step-icon-btn"
              title="Add attachment"
              aria-label="Add step attachment"
              onClick={() => openPickerRef.current?.()}
            >
              <i className="ti ti-paperclip" aria-hidden />
              {attachCount > 0 ? <span className="rv2-step-icon-count">{attachCount}</span> : null}
            </button>
          ) : null}
        </div>
      </div>
      {commentOpen && popPos ? (
        <div
          ref={popRef}
          className="rv2-step-comment-pop"
          style={{ top: popPos.top, left: popPos.left }}
        >
          <textarea
            autoFocus
            rows={3}
            value={commentDraft}
            onChange={(event) => onCommentDraftChange(event.target.value)}
            placeholder="Add a step comment…"
            onKeyDown={(event) => {
              if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                event.preventDefault()
                submitComment()
              }
            }}
          />
          <div className="rv2-step-comment-pop-actions">
            <button type="button" className="btn btn-sm" onClick={() => { onCommentDraftChange(''); setCommentOpen(false) }}>Cancel</button>
            <button type="button" className="btn btn-p btn-sm" disabled={!commentDraft.trim()} onClick={submitComment}>
              Add comment
            </button>
          </div>
        </div>
      ) : null}
    </article>
  )
}
