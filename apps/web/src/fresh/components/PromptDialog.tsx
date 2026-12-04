'use client'

import { useEffect, useState } from 'react'
import { useDialog } from './useDialog'

export interface PromptDialogProps {
  open: boolean
  title: string
  label?: string
  initialValue?: string
  placeholder?: string
  confirmLabel?: string
  onConfirm: (value: string) => void
  onCancel: () => void
  validate?: (value: string) => string | null
}

export function PromptDialog({
  open,
  title,
  label,
  initialValue = '',
  placeholder,
  confirmLabel = 'Save',
  onConfirm,
  onCancel,
  validate,
}: PromptDialogProps) {
  const dialog = useDialog({ open, onClose: onCancel, resizable: false })
  const [value, setValue] = useState(initialValue)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (open) {
      setValue(initialValue)
      setError(null)
    }
  }, [open, initialValue])

  if (!open) return null

  function submit() {
    const next = value.trim()
    const validationError = validate?.(next) ?? (next ? null : 'A value is required.')
    if (validationError) {
      setError(validationError)
      return
    }
    onConfirm(next)
  }

  return (
    <div className="confirm-dialog-backdrop" {...dialog.getBackdropProps()}>
      <div className="confirm-dialog" {...dialog.getDialogProps()}>
        <div className="confirm-dialog-hd" id={dialog.titleId}>
          <i className="ti ti-edit confirm-dialog-icon confirm-dialog-icon--neutral" aria-hidden />
          <span>{title}</span>
        </div>
        <div className="confirm-dialog-body">
          <label className="confirm-dialog-phrase">
            {label ? <span>{label}</span> : null}
            <input
              className="confirm-dialog-input"
              value={value}
              placeholder={placeholder}
              autoFocus
              onFocus={(event) => event.currentTarget.select()}
              onChange={(event) => {
                setValue(event.target.value)
                setError(null)
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  submit()
                }
              }}
            />
          </label>
          {error ? <div className="admin-form-error">{error}</div> : null}
        </div>
        <div className="confirm-dialog-foot">
          <button type="button" className="btn" onClick={onCancel}>
            Cancel
          </button>
          <button type="button" className="btn btn-p" onClick={submit}>
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  )
}
