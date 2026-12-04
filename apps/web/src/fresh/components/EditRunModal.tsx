'use client'

import { useCallback, useEffect, useState } from 'react'
import { isDirtyValue, useGuardedClose, useUnsavedGuard } from '@/fresh/components/UnsavedChangesGuard'
import type { DemoRun } from '../data/demo-model'
import { useFresh } from '../data/FreshProvider'
import { DialogResizeHandles, useDialog } from './useDialog'

interface EditRunModalProps {
  open: boolean
  run: DemoRun | undefined
  onClose: () => void
}

function parseDueForInput(due: string | undefined): string {
  if (!due) return ''
  if (/^\d{4}-\d{2}-\d{2}$/.test(due)) return due
  return ''
}

const EDIT_RUN_GUARD_ID = 'edit-run-modal'

export function EditRunModal({ open, run, onClose }: EditRunModalProps) {
  const { editRun } = useFresh()
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [due, setDue] = useState('')

  useEffect(() => {
    if (!open || !run) return
    setName(run.name)
    setDescription(run.description ?? '')
    setDue(parseDueForInput(run.due))
  }, [open, run])

  const nameError = !name.trim() ? 'Name is required' : null
  const canSubmit = !nameError && !!name.trim()

  const handleClose = useCallback(() => {
    onClose()
  }, [onClose])

  const guardedClose = useGuardedClose(handleClose, EDIT_RUN_GUARD_ID)

  useUnsavedGuard({
    id: EDIT_RUN_GUARD_ID,
    label: 'Edit test run',
    dirty: open && !!run && isDirtyValue(
      { name, description, due },
      { name: run.name, description: run.description ?? '', due: parseDueForInput(run.due) },
    ),
  })

  const handleSubmit = useCallback(() => {
    if (!canSubmit || !run) return
    editRun(run.id, {
      name: name.trim(),
      description: description.trim() || undefined,
      due: due || undefined,
    })
    handleClose()
  }, [canSubmit, run, editRun, name, description, due, handleClose])

  useEffect(() => {
    if (!open) return
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Enter' && !(e.target instanceof HTMLTextAreaElement)) {
        e.preventDefault()
        handleSubmit()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, handleSubmit])

  const dialog = useDialog({
    open: open && !!run,
    onClose: guardedClose,
    resizable: true,
  })

  if (!open || !run) return null

  return (
    <div className="modal-backdrop" {...dialog.getBackdropProps()}>
      <div className="create-dialog" style={dialog.dialogStyle} {...dialog.getDialogProps()}>
        <div className="shortcuts-hd" {...dialog.getHeaderDragProps()}>
          <div className="shortcuts-title" id={dialog.titleId}>Edit test run</div>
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
            <label>Name</label>
            <input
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
            <label>Description</label>
            <textarea
              rows={3}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Optional run description"
            />
          </div>
          <div className="form-field">
            <label>Due date</label>
            <input
              type="date"
              value={due}
              onChange={(e) => setDue(e.target.value)}
            />
          </div>
        </div>
        <div className="create-foot">
          <button type="button" className="btn" onClick={guardedClose}>Cancel</button>
          <button type="button" className="btn btn-p" disabled={!canSubmit} onClick={handleSubmit}>
            Save changes
          </button>
        </div>
        <DialogResizeHandles dialog={dialog} />
      </div>
    </div>
  )
}
