'use client'

import { useMemo, useRef, useState } from 'react'
import { isDirtyValue, useGuardedClose, useLeaveAfterSave, useUnsavedGuard } from '@/fresh/components/UnsavedChangesGuard'
import { normalizeProjectKeyInput, validateProjectKey } from '../lib/project-keys'
import { projectPath } from '../lib/project-routes'
import { createRealProject, TestlaneApiError } from '@/lib/testlane/project-client'
import { DialogResizeHandles, useDialog } from './useDialog'

interface CreateProjectModalProps {
  open: boolean
  onClose: () => void
  redirectOnCreate?: boolean
}

// Calls the real POST /api/projects (mvp-backend "wire everything" session —
// replaces the old local-only createProject() dispatch). The Key field here
// doubles as the real project's `slug` (lowercased) and, uppercased, as the
// fresh app's routing key — same value, two representations, per
// project-routes.ts's convention.
const CREATE_PROJECT_GUARD_ID = 'create-project-modal'

export function CreateProjectModal({ open, onClose, redirectOnCreate = true }: CreateProjectModalProps) {
  const initialRef = useRef({ name: '', key: '', description: '' })
  const [name, setName] = useState('')
  const [key, setKey] = useState('')
  const [description, setDescription] = useState('')
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)

  // Server is sole uniqueness authority (DUPLICATE_SLUG on create). Client only checks charset.
  const keyError = useMemo(() => validateProjectKey(key), [key])

  const nameError = !name.trim() ? 'Name is required' : null
  const canSubmit = !nameError && !keyError && !!name.trim() && !!key.trim() && !submitting

  function reset() {
    initialRef.current = { name: '', key: '', description: '' }
    setName('')
    setKey('')
    setDescription('')
    setSubmitError(null)
    setSubmitting(false)
  }

  function handleClose() {
    reset()
    onClose()
  }

  const guardedClose = useGuardedClose(handleClose, CREATE_PROJECT_GUARD_ID)
  const leaveAfterSave = useLeaveAfterSave()

  useUnsavedGuard({
    id: CREATE_PROJECT_GUARD_ID,
    label: 'Create project',
    dirty: open && isDirtyValue({ name, key, description }, initialRef.current),
  })

  const dialog = useDialog({
    open,
    onClose: guardedClose,
    resizable: true,
  })

  if (!open) return null

  async function handleSubmit() {
    if (!canSubmit) return
    const trimmedName = name.trim()
    const trimmedKey = key.trim().toUpperCase()
    const trimmedDescription = description.trim()
    setSubmitError(null)
    setSubmitting(true)
    try {
      await createRealProject({
        slug: trimmedKey.toLowerCase(),
        name: trimmedName,
        description: trimmedDescription || undefined,
      })
      // Full reload (not router.push) so FreshProvider remounts and its
      // REGISTER_REAL_PROJECTS effect re-fetches /api/projects, picking up
      // the project we just created. The form's own guard is released first: the project is
      // saved, so the browser mustn't ask "Leave site?" (BUG-326).
      const target = redirectOnCreate ? projectPath(trimmedKey, 'dashboard') : window.location.pathname
      leaveAfterSave(target, [CREATE_PROJECT_GUARD_ID])
    } catch (err) {
      setSubmitError(err instanceof TestlaneApiError ? err.message : 'Failed to create project.')
      setSubmitting(false)
    }
  }

  return (
    <div className="modal-backdrop" {...dialog.getBackdropProps()}>
      <div className="create-dialog" style={dialog.dialogStyle} {...dialog.getDialogProps()}>
        <div className="shortcuts-hd" {...dialog.getHeaderDragProps()}>
          <div className="shortcuts-title" id={dialog.titleId}>Create project</div>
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
              placeholder="e.g. Web App QA"
              autoFocus
            />
            {nameError && name.trim() === '' ? (
              <span className="form-error">{nameError}</span>
            ) : null}
          </div>
          <div className="form-field">
            <label>Key</label>
            <input
              value={key}
              onChange={(e) => setKey(normalizeProjectKeyInput(e.target.value))}
              placeholder="e.g. WEB"
            />
            {keyError ? <span className="form-error">{keyError}</span> : null}
            <span className="form-hint">Uppercase letters, numbers, and hyphens only</span>
          </div>
          <div className="form-field">
            <label>Description</label>
            <textarea
              rows={3}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Optional workspace description"
            />
          </div>
          {submitError ? <span className="form-error">{submitError}</span> : null}
        </div>
        <div className="create-foot">
          <button type="button" className="btn" onClick={guardedClose}>Cancel</button>
          <button type="button" className="btn btn-p" disabled={!canSubmit} onClick={handleSubmit}>
            <i className="ti ti-plus" style={{ fontSize: 12 }} /> {submitting ? 'Creating…' : 'Create project'}
          </button>
        </div>
        <DialogResizeHandles dialog={dialog} />
      </div>
    </div>
  )
}
