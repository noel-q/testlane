'use client'

/**
 * SavedReportDialog — WI-212 (Edit report) and WI-213 (Create similar): one dialog for a saved report's name,
 * description, scope, range, Compare and Share with project. `mode: 'edit'` changes the open report; `mode: 'copy'`
 * reviews a copy before it is saved as a new report. The screen decides what to send; the dialog only collects the
 * values and shows the server's error, staying open with them.
 */

import { useCallback, useEffect, useMemo, useState } from 'react'
import { isDirtyValue, useGuardedClose, useUnsavedGuard } from '@/fresh/components/UnsavedChangesGuard'
import type { ReportScopeType } from '../data/demo-model'
import {
  RANGE_OPTIONS,
  SAVED_REPORT_DESCRIPTION_COUNTER_FROM,
  SAVED_REPORT_DESCRIPTION_MAX,
} from '../data/saved-report-options'
import { DialogResizeHandles, useDialog } from './useDialog'

export interface SavedReportDialogValues {
  name: string
  description: string
  scopeType: ReportScopeType
  /** Plan or run id; unset for `project`. */
  scopeId?: string
  rangeRuns: number
  compare: boolean
  isShared: boolean
}

export interface SavedReportDialogScopeOption {
  id: string
  label: string
}

interface SavedReportDialogProps {
  open: boolean
  mode: 'edit' | 'copy'
  title: string
  submitLabel: string
  initial: SavedReportDialogValues
  projectName: string
  /** The control bar's lists: test plans, and non-archived runs newest first. */
  plans: SavedReportDialogScopeOption[]
  runs: SavedReportDialogScopeOption[]
  /** Names the initial scope when the lists don't hold it (an archived or deleted run or plan). */
  unavailableScopeLabel: string
  /** Share with project exists on real projects only (the demo project has no one to share with). */
  showShare: boolean
  /**
   * Saves the values. `scopeChanged` says whether the user picked another scope, so an edit sends no scope pair the
   * user didn't change. Resolves with null on success, or the error to show in the dialog.
   */
  onSubmit: (values: SavedReportDialogValues, scopeChanged: boolean) => Promise<string | null>
  onClose: () => void
}

const GUARD_ID: Record<SavedReportDialogProps['mode'], string> = {
  edit: 'saved-report-edit',
  copy: 'saved-report-copy',
}

function scopeKey(scopeType: ReportScopeType, scopeId: string | undefined): string {
  return scopeType === 'project' ? 'project' : `${scopeType}:${scopeId ?? ''}`
}

export function SavedReportDialog({
  open,
  mode,
  title,
  submitLabel,
  initial,
  projectName,
  plans,
  runs,
  unavailableScopeLabel,
  showShare,
  onSubmit,
  onClose,
}: SavedReportDialogProps) {
  const [name, setName] = useState(initial.name)
  const [description, setDescription] = useState(initial.description)
  const [scope, setScope] = useState(scopeKey(initial.scopeType, initial.scopeId))
  const [rangeRuns, setRangeRuns] = useState(initial.rangeRuns)
  const [compare, setCompare] = useState(initial.compare)
  const [isShared, setIsShared] = useState(initial.isShared)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const initialScope = scopeKey(initial.scopeType, initial.scopeId)

  useEffect(() => {
    if (!open) return
    setName(initial.name)
    setDescription(initial.description)
    setScope(scopeKey(initial.scopeType, initial.scopeId))
    setRangeRuns(initial.rangeRuns)
    setCompare(initial.compare)
    setIsShared(initial.isShared)
    setError(null)
    setBusy(false)
  }, [open, initial])

  // The saved scope may be a run or plan the control bar no longer lists: keep it selectable, never swap it silently.
  const initialScopeListed = useMemo(() => {
    if (initial.scopeType === 'project') return true
    const list = initial.scopeType === 'plan' ? plans : runs
    return list.some((o) => o.id === initial.scopeId)
  }, [initial.scopeType, initial.scopeId, plans, runs])

  const draft = { name, description, scope, rangeRuns, compare, isShared }
  const original = {
    name: initial.name,
    description: initial.description,
    scope: initialScope,
    rangeRuns: initial.rangeRuns,
    compare: initial.compare,
    isShared: initial.isShared,
  }
  const guardId = GUARD_ID[mode]
  useUnsavedGuard({ id: guardId, label: title, dirty: open && isDirtyValue(draft, original) })
  const guardedClose = useGuardedClose(onClose, guardId)

  const nameError = !name.trim() ? 'Name is required' : null
  const descriptionLength = description.trim().length
  const descriptionTooLong = descriptionLength > SAVED_REPORT_DESCRIPTION_MAX
  const canSubmit = !nameError && !descriptionTooLong && !busy

  const handleSubmit = useCallback(async () => {
    if (!canSubmit) return
    const [type, id] = scope === 'project' ? ['project', undefined] : scope.split(':')
    setBusy(true)
    setError(null)
    try {
      const failure = await onSubmit(
        {
          name: name.trim(),
          description: description.trim(),
          scopeType: type as ReportScopeType,
          ...(type === 'project' ? {} : { scopeId: id }),
          rangeRuns,
          compare,
          isShared,
        },
        scope !== initialScope,
      )
      if (failure) setError(failure)
    } finally {
      setBusy(false)
    }
  }, [canSubmit, scope, onSubmit, name, description, rangeRuns, compare, isShared, initialScope])

  const dialog = useDialog({ open, onClose: guardedClose, resizable: true })

  if (!open) return null

  return (
    <div className="modal-backdrop" {...dialog.getBackdropProps()}>
      <div className="create-dialog" style={dialog.dialogStyle} {...dialog.getDialogProps()}>
        <div className="shortcuts-hd" {...dialog.getHeaderDragProps()}>
          <div className="shortcuts-title" id={dialog.titleId}>{title}</div>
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
          <div className="form-field">
            <label htmlFor="saved-report-name">Name</label>
            <input
              id="saved-report-name"
              value={name}
              maxLength={255}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  void handleSubmit()
                }
              }}
              placeholder="e.g. Sprint regression overview"
              autoFocus
            />
            {nameError ? <span className="form-error">{nameError}</span> : null}
          </div>
          <div className="form-field">
            <label htmlFor="saved-report-description">Description</label>
            <textarea
              id="saved-report-description"
              rows={3}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Optional: what this report is for"
            />
            {descriptionTooLong ? (
              <span className="form-error">
                {descriptionLength.toLocaleString()} / {SAVED_REPORT_DESCRIPTION_MAX.toLocaleString()} characters: shorten it to save
              </span>
            ) : descriptionLength >= SAVED_REPORT_DESCRIPTION_COUNTER_FROM ? (
              <span className="form-hint">
                {descriptionLength.toLocaleString()} / {SAVED_REPORT_DESCRIPTION_MAX.toLocaleString()} characters
              </span>
            ) : null}
          </div>
          <div className="form-field">
            <label htmlFor="saved-report-scope">Scope</label>
            <select id="saved-report-scope" value={scope} onChange={(e) => setScope(e.target.value)}>
              {!initialScopeListed ? (
                <option value={initialScope}>{unavailableScopeLabel} (no longer available)</option>
              ) : null}
              <option value="project">Whole project — {projectName}</option>
              {plans.length > 0 ? (
                <optgroup label="Test plans">
                  {plans.map((p) => (
                    <option key={p.id} value={`plan:${p.id}`}>{p.label}</option>
                  ))}
                </optgroup>
              ) : null}
              {runs.length > 0 ? (
                <optgroup label="Single run">
                  {runs.map((r) => (
                    <option key={r.id} value={`run:${r.id}`}>{r.label}</option>
                  ))}
                </optgroup>
              ) : null}
            </select>
          </div>
          <div className="form-field">
            <label htmlFor="saved-report-range">Range</label>
            <select id="saved-report-range" value={rangeRuns} onChange={(e) => setRangeRuns(Number(e.target.value))}>
              {RANGE_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>{o.label}</option>
              ))}
              {!RANGE_OPTIONS.some((o) => o.value === initial.rangeRuns) ? (
                <option value={initial.rangeRuns}>Last {initial.rangeRuns} runs</option>
              ) : null}
            </select>
          </div>
          <label className="rp-dialog-check">
            <input type="checkbox" checked={compare} onChange={(e) => setCompare(e.target.checked)} />
            Compare vs previous run
          </label>
          {showShare ? (
            <label className="rp-dialog-check">
              <input type="checkbox" checked={isShared} onChange={(e) => setIsShared(e.target.checked)} />
              Share with project
            </label>
          ) : null}
          {mode === 'copy' ? (
            <div className="form-hint">Saved as a new report of yours. The original is not changed.</div>
          ) : null}
          {error ? (
            <div className="form-error" role="alert" style={{ marginTop: 8 }}>
              {error}
            </div>
          ) : null}
        </div>
        <div className="create-foot">
          <button type="button" className="btn" onClick={guardedClose}>Cancel</button>
          <button type="button" className="btn btn-p" disabled={!canSubmit} onClick={() => void handleSubmit()}>
            {busy ? 'Saving…' : submitLabel}
          </button>
        </div>
        <DialogResizeHandles dialog={dialog} />
      </div>
    </div>
  )
}
