'use client'

import { useEffect, useRef, useState } from 'react'
import { isDirtyValue, useGuardedClose, useGuardedRouter, useUnsavedGuard } from '@/fresh/components/UnsavedChangesGuard'
import { useFresh } from '../data/FreshProvider'
import { testRunPath } from '../lib/project-routes'
import { DialogResizeHandles, useDialog } from './useDialog'

/**
 * WI-47: a run built from a fixed case source (Test Cases' "Create test run" menu). With it the modal shows the
 * source line, hides Start empty and the plan picker, and takes its count from the source.
 */
export type CreateRunCaseSource =
  | { kind: 'folder'; folderId: string | null; count: number; label: string }
  | { kind: 'all'; count: number }

interface CreateRunModalProps {
  open: boolean
  onClose: () => void
  caseSource?: CreateRunCaseSource
  /** One unsaved-changes guard id per mounted instance (WI-47); Test Runs keeps the default. */
  guardId?: string
}

const CREATE_RUN_GUARD_ID = 'create-run-modal'

export function CreateRunModal({ open, onClose, caseSource, guardId = CREATE_RUN_GUARD_ID }: CreateRunModalProps) {
  const router = useGuardedRouter()
  const { activeProject, createRun, spawnRunFromPlan, activePlans, projectCaseCount, folderCountProjectId, refreshFolderCounts } = useFresh()
  const initialRef = useRef({ name: '', description: '', startEmpty: true, planId: '' })
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [startEmpty, setStartEmpty] = useState(true)
  const [planId, setPlanId] = useState('')

  const nameError = !name.trim() ? 'Name is required' : null
  // F3 (large-project-pickers task-06): the count is the server's, fetched when a populated run is asked for.
  // Never the loaded cases: if the count can't be fetched, Create stays enabled and the server decides.
  const [counting, setCounting] = useState(false)
  const wantsCount = open && !caseSource && !planId && !startEmpty
  useEffect(() => {
    if (!wantsCount) return
    let live = true
    setCounting(true)
    // Ends however it ends: refreshFolderCounts may return without a snapshot (another project, not real).
    refreshFolderCounts()
      .catch(() => undefined)
      .finally(() => {
        if (live) setCounting(false)
      })
    return () => {
      live = false
    }
  }, [wantsCount, refreshFolderCounts])
  // 0 means "no cases" only when the snapshot is this project's.
  const countKnown = folderCountProjectId === activeProject.id && !counting
  const projectEmpty = countKnown && projectCaseCount === 0
  const selectablePlans = activePlans.filter((plan) => plan.status !== 'archived')
  const canSubmit = caseSource
    ? !nameError && !!name.trim() && caseSource.count > 0
    : !nameError && !!name.trim() && (!!planId || startEmpty || !projectEmpty)

  function reset() {
    initialRef.current = { name: '', description: '', startEmpty: true, planId: '' }
    setName('')
    setDescription('')
    setStartEmpty(true)
    setPlanId('')
  }

  function handleClose() {
    reset()
    onClose()
  }

  const guardedClose = useGuardedClose(handleClose, guardId)

  useUnsavedGuard({
    id: guardId,
    label: 'Create test run',
    dirty: open && isDirtyValue({ name, description, startEmpty, planId }, initialRef.current),
  })

  const dialog = useDialog({
    open,
    onClose: guardedClose,
    resizable: true,
  })

  if (!open) return null

  function handleSubmit() {
    if (!canSubmit) return
    const trimmedName = name.trim()
    const trimmedDescription = description.trim() || undefined
    const createPromise = caseSource
      ? createRun({
          name: trimmedName,
          description: trimmedDescription,
          // No caseIds: the server snapshots the folder's subtree ('__unfiled__' for Unfiled) or the whole project.
          ...(caseSource.kind === 'folder' ? { folderId: caseSource.folderId ?? '__unfiled__' } : {}),
        })
      : planId
      ? spawnRunFromPlan(planId, trimmedName, trimmedDescription)
      : createRun({
          name: trimmedName,
          description: trimmedDescription,
          ...(startEmpty ? { caseIds: [] } : {}),
        })
    void createPromise.then((result) => {
      if (result) router.push(testRunPath(activeProject.key, result.runKey))
    })
    handleClose()
  }

  return (
    <div className="modal-backdrop" {...dialog.getBackdropProps()}>
      <div className="create-dialog" style={dialog.dialogStyle} {...dialog.getDialogProps()}>
        <div className="shortcuts-hd" {...dialog.getHeaderDragProps()}>
          <div className="shortcuts-title" id={dialog.titleId}>Create test run</div>
          <div className="dialog-window-actions">
            <button type="button" className="btn" onClick={dialog.toggleMaximize} aria-label={dialog.isMaximized ? 'Restore dialog' : 'Maximize dialog'}>
              <i className={`ti ${dialog.isMaximized ? 'ti-minimize' : 'ti-maximize'}`} aria-hidden />
            </button>
            <button type="button" className="btn" style={{ padding: '2px 6px' }} onClick={guardedClose} aria-label="Close">
              <i className="ti ti-x" style={{ fontSize: 13 }} aria-hidden />
            </button>
          </div>
        </div>
        <div className="create-body">
          {caseSource ? (
            <div style={{ fontSize: 12, color: 'var(--text2)' }}>
              {caseSource.kind === 'folder'
                ? `${caseSource.count} cases from "${caseSource.label}"`
                : `${caseSource.count} cases (all project cases)`}
            </div>
          ) : null}
          <div className="form-field">
            <label htmlFor="create-run-name">Name</label>
            <input
              id="create-run-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Sprint 45 regression"
              autoFocus
            />
            {nameError && name.trim() === '' ? (
              <span className="form-error">{nameError}</span>
            ) : null}
          </div>
          <div className="form-field">
            <label htmlFor="create-run-desc">Description</label>
            <textarea
              id="create-run-desc"
              rows={3}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Optional run description"
            />
          </div>
          {caseSource ? null : (
            <div className="form-field">
              <label htmlFor="create-run-plan">Test plan (optional)</label>
              <select
                id="create-run-plan"
                value={planId}
                onChange={(e) => setPlanId(e.target.value)}
              >
                <option value="">Ad-hoc (no plan)</option>
                {selectablePlans.map((plan) => (
                  <option key={plan.id} value={plan.id}>
                    {plan.planKey ? `${plan.planKey} · ${plan.title}` : plan.title}
                  </option>
                ))}
              </select>
            </div>
          )}
          {!caseSource && !planId ? (
            <label className="form-field" style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
              <input
                type="checkbox"
                checked={startEmpty}
                onChange={(e) => setStartEmpty(e.target.checked)}
                style={{ marginTop: 2 }}
              />
              <span>
                Start empty (no cases)
                <span style={{ display: 'block', fontSize: 11, color: 'var(--text3)' }}>
                  Uncheck to snapshot every non-archived case in this project.
                </span>
              </span>
            </label>
          ) : null}
          {!caseSource && !planId && !startEmpty ? (
            projectEmpty ? (
              <div style={{ fontSize: 11.5, color: 'var(--text3)', background: 'var(--hover)', borderRadius: 4, padding: '6px 10px' }}>
                This project has no test cases yet. Add test cases before creating a populated run, or start empty.
              </div>
            ) : (
              <div style={{ fontSize: 11.5, color: 'var(--text3)' }} aria-live="polite">
                {counting ? 'Counting cases…' : countKnown ? `Snapshots ${projectCaseCount.toLocaleString('en-US')} active case${projectCaseCount === 1 ? '' : 's'}.` : ''}
              </div>
            )
          ) : null}
        </div>
        <div className="create-foot">
          <button type="button" className="btn" onClick={guardedClose}>Cancel</button>
          <button type="button" className="btn btn-p" disabled={!canSubmit} onClick={handleSubmit}>
            <i className="ti ti-plus" style={{ fontSize: 12 }} aria-hidden /> Create run
          </button>
        </div>
        <DialogResizeHandles dialog={dialog} />
      </div>
    </div>
  )
}
