'use client'

import { useEffect, useRef, useState } from 'react'
import { useFresh } from '../data/FreshProvider'
import { useNotifications } from '../hooks/useNotifications'
import { BlockedCasesWarning } from './BlockedCasesWarning'
import { CasePicker } from './CasePicker'
import { DialogResizeHandles, useDialog } from './useDialog'
import {
  CASE_SELECTION_CAPS,
  EMPTY_CASE_SELECTION,
  deselectCases,
  isEmptySelection,
  type CaseSelection,
} from '../lib/case-selection'
import { previewAddSelectionToRun, type AddSelectionPreview } from '@/lib/testlane/run-client'
import type { BulkJobView } from '@/lib/testlane/bulk-job-client'

const PREVIEW_DEBOUNCE_MS = 300
const TOO_MANY_TO_DESELECT = 'More than 5,000 of these: untick their folders instead.'

interface AddCasesToRunModalProps {
  open: boolean
  /** The run summary's id: a run outside the newest 25 is a stub in the store, so nothing else is read from it. */
  runId: string | undefined
  /** The active project (the run summary has no project id). The legacy RunsScreen omits it. */
  projectId?: string
  onClose: () => void
  onAdded?: () => void
}

/**
 * Add Cases (large-project-pickers task-04): the shared CasePicker over the whole project, without the run's
 * cases (`excludeRunId`), counted and added by the server. The selection is the action and is discarded on
 * close (VF-02).
 */
export function AddCasesToRunModal(props: AddCasesToRunModalProps) {
  if (!props.open) return null
  // Mounted only while open, so a fresh open starts clean: no selection, no loaded pages.
  return <AddCasesToRunDialog {...props} />
}

function AddCasesToRunDialog({ runId, projectId: projectIdProp, onClose, onAdded }: AddCasesToRunModalProps) {
  const { activeProject, addCasesToRun } = useFresh()
  const { refreshJobs, refreshNotifications } = useNotifications()
  const projectId = projectIdProp ?? activeProject.id
  const [selection, setSelection] = useState<CaseSelection>(EMPTY_CASE_SELECTION)
  const [preview, setPreview] = useState<AddSelectionPreview | null>(null)
  const [counting, setCounting] = useState(false)
  const [previewError, setPreviewError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [progress, setProgress] = useState<{ processed: number; total?: number } | null>(null)
  const [deselecting, setDeselecting] = useState(false)
  const [deselectError, setDeselectError] = useState<string | null>(null)
  const previewToken = useRef(0)
  // BUG-423: Deselect them answers for the selection it was asked about; a newer one drops its answer.
  const selectionRef = useRef(selection)
  selectionRef.current = selection
  const live = useRef(true)
  useEffect(() => () => {
    live.current = false
  }, [])

  // The server counts the selection (debounced); a stale answer is dropped.
  useEffect(() => {
    const token = ++previewToken.current
    setDeselectError(null)
    if (!runId || isEmptySelection(selection)) {
      setPreview(null)
      setCounting(false)
      setPreviewError(null)
      return
    }
    setCounting(true)
    const handle = window.setTimeout(() => {
      previewAddSelectionToRun(runId, projectId, selection)
        .then((next) => {
          if (previewToken.current !== token) return
          setPreview(next)
          setPreviewError(null)
        })
        .catch((err: unknown) => {
          if (previewToken.current !== token) return
          setPreview(null)
          setPreviewError(err instanceof Error ? err.message : String(err))
        })
        .finally(() => {
          if (previewToken.current === token) setCounting(false)
        })
    }, PREVIEW_DEBOUNCE_MS)
    return () => window.clearTimeout(handle)
  }, [runId, projectId, selection])

  // BUG-423: the blocked ids come from the same preview, asked for them; the preview then recounts by itself.
  function handleDeselectBlocked() {
    if (!runId || deselecting) return
    const asked = selection
    setDeselecting(true)
    setDeselectError(null)
    previewAddSelectionToRun(runId, projectId, asked, { blockedIds: true })
      .then((result) => {
        if (!live.current || selectionRef.current !== asked) return
        const ids = result.missingRequired.ids ?? []
        if (ids.length > CASE_SELECTION_CAPS.excludeIds) {
          setDeselectError(TOO_MANY_TO_DESELECT)
          return
        }
        const change = deselectCases(asked, ids)
        if (change.error) setDeselectError(change.error)
        else setSelection(change.selection)
      })
      .catch((err: unknown) => {
        if (!live.current || selectionRef.current !== asked) return
        setDeselectError(err instanceof Error ? err.message : String(err))
      })
      .finally(() => {
        if (live.current) setDeselecting(false)
      })
  }

  function handleAdd() {
    if (!runId || isEmptySelection(selection) || saving) return
    setSaving(true)
    let started = false
    // Sends the selection, not the previewed number: the server's result is what the toast reports.
    void addCasesToRun(
      runId,
      [],
      undefined,
      (job: BulkJobView) => {
        if (job.status === 'succeeded' || job.status === 'failed') {
          refreshJobs()
          refreshNotifications({ settle: true })
        } else {
          if (!started) {
            started = true
            refreshJobs()
          }
          if (live.current) setProgress({ processed: job.progressPayload?.processed ?? 0, total: job.progressPayload?.total })
        }
      },
      'this run',
      selection,
    ).then((result) => {
      // A backgrounded add still refreshes the run page when it ends.
      if (result) onAdded?.()
      if (!live.current) return
      setSaving(false)
      setProgress(null)
      if (result) onClose()
    })
  }

  const dialog = useDialog({
    open: true,
    onClose,
    resizable: true,
    initialMaximized: true,
  })

  const addable = preview?.addable ?? 0
  const notes: string[] = []
  if (preview && preview.alreadyInRun > 0) notes.push(`${preview.alreadyInRun.toLocaleString('en-US')} already in this run.`)
  // BUG-423: shown from the last answer while the next one counts, so the footer doesn't jump.
  const blocked = !previewError && preview && preview.missingRequired.count > 0 ? preview.missingRequired : null
  const empty = isEmptySelection(selection)
  const ready = !!preview && !counting
  const addDisabled = empty || saving || !ready || !!previewError || addable === 0
  const addTitle = addDisabled && ready && addable === 0 && blocked ? 'Fill the required fields, or select other cases' : undefined
  const status = empty || previewError ? '' : ready ? `${preview.selected.toLocaleString('en-US')} selected` : 'Counting…'

  return (
    <div className="modal-backdrop" {...dialog.getBackdropProps()}>
      <div className="create-dialog" style={{ ...dialog.dialogStyle, display: 'flex', flexDirection: 'column' }} {...dialog.getDialogProps()}>
        <div className="shortcuts-hd" {...dialog.getHeaderDragProps()}>
          <div className="shortcuts-title" id={dialog.titleId}>Add cases to run</div>
          <div className="dialog-window-actions">
            <button type="button" className="btn" onClick={dialog.toggleMaximize} aria-label={dialog.isMaximized ? 'Restore dialog' : 'Maximize dialog'}>
              <i className={`ti ${dialog.isMaximized ? 'ti-minimize' : 'ti-maximize'}`} aria-hidden />
            </button>
            <button type="button" className="btn" onClick={onClose} aria-label="Close">
              <i className="ti ti-x" aria-hidden />
            </button>
          </div>
        </div>

        <div className="create-body" style={{ padding: 0, display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
          {runId ? (
            <CasePicker
              projectId={projectId}
              excludeRunId={runId}
              value={selection}
              onChange={setSelection}
              autoFocus
              emptyText="Every case in this project is already in this run."
            />
          ) : null}
        </div>

        {blocked && preview ? (
          <BlockedCasesWarning
            count={blocked.count}
            total={preview.selected - preview.alreadyInRun}
            cases={blocked.cases}
            busy={counting || deselecting}
            onDeselect={handleDeselectBlocked}
            error={deselectError}
          />
        ) : null}

        <div className="create-foot" style={{ justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0, fontSize: 11.5 }}>
            <span style={{ color: 'var(--text3)' }} aria-live="polite">
              {progress
                ? `Adding… ${progress.processed.toLocaleString('en-US')}${progress.total ? ` of ${progress.total.toLocaleString('en-US')}` : ''}`
                : status}
            </span>
            {previewError ? <span style={{ color: 'var(--fail)' }} role="alert">{previewError}</span> : null}
            {!previewError && ready && notes.length > 0 ? <span style={{ color: 'var(--text2)' }}>{notes.join(' ')}</span> : null}
          </div>
          <div style={{ display: 'flex', gap: 8, flexShrink: 0 }}>
            {progress ? (
              <button type="button" className="btn" onClick={onClose} title="The add carries on; its progress is under the bell's Background Jobs tab">
                Run in background
              </button>
            ) : (
              <button type="button" className="btn" onClick={onClose}>Cancel</button>
            )}
            <button
              type="button"
              className="btn btn-p"
              disabled={addDisabled}
              title={addTitle}
              onClick={handleAdd}
            >
              <i className={`ti ${saving ? 'ti-loader-2' : 'ti-plus'}`} style={{ fontSize: 12 }} />
              {saving ? 'Adding…' : ready ? `Add ${addable.toLocaleString('en-US')} case${addable === 1 ? '' : 's'}` : 'Add cases'}
            </button>
          </div>
        </div>
        <DialogResizeHandles dialog={dialog} />
      </div>
    </div>
  )
}
