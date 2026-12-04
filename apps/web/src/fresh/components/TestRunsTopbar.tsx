'use client'

import { useEffect, useRef, useState } from 'react'
import type { DemoRun, ExportFormatChoice } from '../data/demo-model'

interface TestRunsTopbarProps {
  currentRun: DemoRun | undefined
  onSealToggle: () => void
  onDuplicate: () => void
  onDelete: () => void
  onCreateRun: () => void
  onEdit?: () => void
  onExport?: (format?: ExportFormatChoice) => void
  onCreateRerun?: () => void
  onArchive?: () => void
  onShowHistory?: () => void
  /** Threaded from the server summary. Archived runs are filtered out of
   * `activeRuns`, so `currentRun.archivedAt` is often unset on the routed V2
   * screen even while the user is looking at an archived run. */
  isArchived?: boolean
  /** Hide Create new run… on Recycle Bin (BUG-132). Defaults to shown. */
  hideCreate?: boolean
  /** BUG-240: `testRuns.edit`, for Edit, Close, Re-open, Archive and Unarchive. Defaults to false (fail closed). */
  canEdit?: boolean
  /** BUG-240: `testRuns.delete`, for Delete. Defaults to false. */
  canDelete?: boolean
  /** BUG-240: `testRuns.create`, for Duplicate and Create re-run. Defaults to false. */
  canCreate?: boolean
  /** BUG-275: a status change is saving; Close/Re-open and Archive/Unarchive wait for it. Defaults to false. */
  statusPending?: boolean
  /** WI-134: the project's run policy lets this user re-open a closed run. Defaults to true (only `canEdit` decides). */
  canReopen?: boolean
  /** WI-134: why Re-open is disabled when `canReopen` is false (the policy's reason). */
  reopenBlockedTitle?: string
}

const STATUS_PENDING_TITLE = "Saving the run's status…"

export function TestRunsTopbar({
  currentRun,
  onSealToggle,
  onDuplicate,
  onDelete,
  onCreateRun,
  onEdit,
  onExport,
  onCreateRerun,
  onArchive,
  onShowHistory,
  isArchived = false,
  hideCreate = false,
  canEdit = false,
  canDelete = false,
  canCreate = false,
  statusPending = false,
  canReopen = true,
  reopenBlockedTitle,
}: TestRunsTopbarProps) {
  const [moreOpen, setMoreOpen] = useState(false)
  const moreRef = useRef<HTMLDivElement>(null)
  const hasRun = !!currentRun
  const sealed = currentRun?.sealed ?? false
  const archived = isArchived || !!currentRun?.archivedAt
  // WI-134: a closed run whose project policy doesn't let this user re-open it; `canEdit`'s own title keeps priority.
  const reopenBlocked = sealed && canEdit && !canReopen
  // BUG-240: a run action shows only to a role with its key; the separator above a group only when it has an item.
  const showRunActions = canEdit || canCreate || !!onShowHistory
  const showArchiveOrDelete = canEdit || canDelete

  useEffect(() => {
    function onDoc(e: MouseEvent) {
      if (moreRef.current && !moreRef.current.contains(e.target as Node)) {
        setMoreOpen(false)
      }
    }
    document.addEventListener('mousedown', onDoc)
    return () => document.removeEventListener('mousedown', onDoc)
  }, [])

  function closeMore() {
    setMoreOpen(false)
  }

  function handleDuplicate() {
    closeMore()
    onDuplicate()
  }

  function handleDelete() {
    closeMore()
    onDelete()
  }

  function handleSealFromMenu() {
    closeMore()
    onSealToggle()
  }

  function handleEdit() {
    closeMore()
    onEdit?.()
  }

  function handleExport(format?: ExportFormatChoice) {
    closeMore()
    onExport?.(format)
  }

  return (
    <div className="tr-topbar-actions">
      <button
        type="button"
        className="btn btn-neutral btn-sm tr-seal-btn"
        disabled={!hasRun || !canEdit || statusPending || reopenBlocked}
        title={
          hasRun && !canEdit
            ? "Your role can't close or re-open test runs."
            : statusPending
              ? STATUS_PENDING_TITLE
              : reopenBlocked
                ? reopenBlockedTitle
                : undefined
        }
        onClick={onSealToggle}
      >
        <i className={`ti ${sealed ? 'ti-lock-open' : 'ti-lock'}`} style={{ fontSize: 14 }} />
        {sealed ? 'Re-open test run' : 'Close test run'}
      </button>
      <button
        type="button"
        className="btn btn-neutral btn-sm tr-icon-btn"
        disabled={!hasRun || !canEdit}
        title={hasRun && !canEdit ? "Your role can't edit test runs." : 'Edit test run'}
        aria-label="Edit test run"
        onClick={handleEdit}
      >
        <i className="ti ti-pencil" style={{ fontSize: 14 }} />
        Edit
      </button>
      <button
        type="button"
        className="btn btn-neutral btn-sm tr-icon-btn"
        disabled={!hasRun}
        title="Create report"
        aria-label="Create report"
        onClick={() => handleExport('pdf')}
      >
        <i className="ti ti-report-analytics" style={{ fontSize: 14 }} />
      </button>
      <div className="tr-more-wrap" ref={moreRef}>
        <button
          type="button"
          className="btn btn-neutral btn-sm"
          onClick={() => setMoreOpen((v) => !v)}
        >
          More…
          <i className="ti ti-chevron-down" style={{ fontSize: 10, opacity: 0.6 }} />
        </button>
        {moreOpen ? (
          <div className="tr-more-dd open">
            {canEdit ? (
              <>
                <button type="button" className="tr-more-item" disabled={!hasRun} onClick={handleEdit}>Edit test run</button>
                <button
                  type="button"
                  className="tr-more-item"
                  disabled={!hasRun || statusPending || reopenBlocked}
                  title={statusPending ? STATUS_PENDING_TITLE : reopenBlocked ? reopenBlockedTitle : undefined}
                  onClick={handleSealFromMenu}
                >
                  {sealed ? 'Re-open test run' : 'Close test run'}
                </button>
              </>
            ) : null}
            {canCreate ? (
              <button type="button" className="tr-more-item" disabled={!hasRun} onClick={handleDuplicate}>
                Duplicate test run
              </button>
            ) : null}
            {onCreateRerun && canCreate ? (
              <button type="button" className="tr-more-item" disabled={!hasRun} onClick={() => { closeMore(); onCreateRerun() }}>
                Create re-run…
              </button>
            ) : null}
            {onShowHistory ? (
              <button
                type="button"
                className="tr-more-item"
                disabled={!hasRun}
                onClick={() => { closeMore(); onShowHistory() }}
              >
                Show history
              </button>
            ) : null}
            {/*
              VF-27 / NEW-06 — "Reset all results" is gone on purpose. A one-click
              bulk erase of a formal run's recorded results is an audit-integrity
              defect: if someone did that for a formal run, it is not easy to get
              all the status back — they might have attachments, they might have
              comments written against those executions. You are resetting your
              complete execution. We should never have this functionality.
              Per-result Clear stays (VF-29): it sets a single case back to Not
              run and is recorded in execution history. Clear is safe: execution
              history correctly attributes the acting user, fixed in BUG-44.
            */}
            {showRunActions ? <div className="tr-more-sep" /> : null}
            <button type="button" className="tr-more-item" disabled={!hasRun} onClick={() => handleExport('pdf')}>Create report</button>
            <button type="button" className="tr-more-item" disabled={!hasRun} onClick={() => handleExport('csv')}>Export test run as CSV</button>
            {showArchiveOrDelete ? <div className="tr-more-sep" /> : null}
            {canEdit ? (
              <button
                type="button"
                className="tr-more-item"
                disabled={statusPending || (archived ? false : (!hasRun || !sealed))}
                title={
                  statusPending
                    ? STATUS_PENDING_TITLE
                    : archived
                    ? 'Return this run to Closed. It stays in the run list after unarchive.'
                    : !sealed
                      ? 'Close this run before archiving it.'
                      : 'Hide this run permanently. You can unarchive it later from Archived.'
                }
                onClick={() => { closeMore(); onArchive?.() }}
              >
                {archived ? 'Unarchive test run' : 'Archive test run'}
              </button>
            ) : null}
            {canDelete ? (
              <button type="button" className="tr-more-item tr-more-danger" disabled={!hasRun} onClick={handleDelete}>
                Delete test run
              </button>
            ) : null}
            {hideCreate || !canCreate ? null : (
              <>
            <div className="tr-more-sep" />
            <button type="button" className="tr-more-item tr-more-create" onClick={() => { closeMore(); onCreateRun() }}>
              Create new run…
            </button>
              </>
            )}
          </div>
        ) : null}
      </div>
    </div>
  )
}
