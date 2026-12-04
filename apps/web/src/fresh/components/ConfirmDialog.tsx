'use client'

/**
 * Shared Testlane-styled confirm dialog (VF-dialog-sweep).
 *
 * Visual/interaction pattern is deliberately the same as the app-wide
 * "Keep editing / Discard changes" prompt in UnsavedChangesGuard.tsx (same
 * `useDialog` a11y — Escape, focus trap, backdrop click — same button
 * conventions). Use this instead of `window.confirm`/`window.alert` for any
 * destructive or consequential action, and instead of inventing a one-off
 * inline-styled dialog per call site.
 */

import { useEffect, useState, type ReactNode } from 'react'
import { useDialog } from './useDialog'

export type ConfirmDialogSeverity = 'danger' | 'warning' | 'neutral'

const SEVERITY_ICON: Record<ConfirmDialogSeverity, string> = {
  danger: 'ti-trash',
  warning: 'ti-alert-triangle',
  neutral: 'ti-help-circle',
}

const SEVERITY_CONFIRM_CLASS: Record<ConfirmDialogSeverity, string> = {
  danger: 'btn btn-danger',
  warning: 'btn btn-warn',
  neutral: 'btn btn-p',
}

export interface ConfirmDialogProps {
  open: boolean
  title: string
  message: ReactNode
  confirmLabel: string
  cancelLabel?: string
  /** danger = red (destructive, e.g. permanent-ish delete). warning = amber (milder, reversible). */
  severity?: ConfirmDialogSeverity
  /** Overrides the default per-severity icon (a `ti-*` suffix, e.g. 'ti-archive'). */
  icon?: string
  onConfirm: () => void
  onCancel: () => void
  confirmDisabled?: boolean
  /** When set, the confirm button stays disabled until this phrase is typed. */
  confirmPhrase?: string
  /** No confirm button at all (nothing to confirm); Cancel stays. */
  hideConfirm?: boolean
}

export function ConfirmDialog({
  open,
  title,
  message,
  confirmLabel,
  cancelLabel = 'Cancel',
  severity = 'neutral',
  icon,
  onConfirm,
  onCancel,
  confirmDisabled = false,
  confirmPhrase,
  hideConfirm = false,
}: ConfirmDialogProps) {
  const dialog = useDialog({ open, onClose: onCancel, resizable: false })
  const [typed, setTyped] = useState('')
  useEffect(() => {
    if (open) setTyped('')
  }, [open, confirmPhrase])
  if (!open) return null
  const iconClass = icon ?? SEVERITY_ICON[severity]
  const phraseBlocked = Boolean(confirmPhrase && typed.trim() !== confirmPhrase)
  return (
    <div className="confirm-dialog-backdrop" {...dialog.getBackdropProps()}>
      <div className="confirm-dialog" {...dialog.getDialogProps()}>
        <div className="confirm-dialog-hd" id={dialog.titleId}>
          <i className={`ti ${iconClass} confirm-dialog-icon confirm-dialog-icon--${severity}`} aria-hidden />
          <span>{title}</span>
        </div>
        <div className="confirm-dialog-body">
          {message}
          {confirmPhrase ? (
            <label className="confirm-dialog-phrase">
              <span>Type {confirmPhrase} to confirm</span>
              <input
                className="confirm-dialog-input"
                value={typed}
                onChange={(event) => setTyped(event.target.value)}
                autoFocus
              />
            </label>
          ) : null}
        </div>
        <div className="confirm-dialog-foot">
          <button type="button" className="btn" autoFocus={!confirmPhrase} onClick={onCancel}>
            {cancelLabel}
          </button>
          {hideConfirm ? null : (
            <button
              type="button"
              className={SEVERITY_CONFIRM_CLASS[severity]}
              onClick={onConfirm}
              disabled={confirmDisabled || phraseBlocked}
            >
              {confirmLabel}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
