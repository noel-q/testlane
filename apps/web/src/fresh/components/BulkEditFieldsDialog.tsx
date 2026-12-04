'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { useFresh } from '../data/FreshProvider'
import { type AdminCustomField, type CasePriority } from '../data/demo-model'
import { casesNoun, formatCount, skipReasonText } from '../data/bulk-cases'
import { useNotifications } from '../hooks/useNotifications'
import type { BulkJobView } from '@/lib/testlane/bulk-job-client'
import { previewBulkCases, REAL_CASE_TYPES, toLocalCaseType, toRealCaseType, toRealPriority, type CaseBulkScope } from '@/lib/testlane/case-client'
import type { BulkCasesSet } from '@/lib/api/schemas'
import { CustomFieldInput, isValidCustomFieldValue, numericFieldErrorMessage } from './CustomFieldInput'
import { DialogResizeHandles, useDialog } from './useDialog'
import { StyledSelect } from './StyledSelect'
import { useGuardedClose, useUnsavedGuard } from './UnsavedChangesGuard'

/**
 * Edit fields (WI-136): one field per Apply (Priority, Type, Tags, or a custom field active on the project) on
 * picked rows or a Select all scope. The count is the server's (`POST …/cases/bulk/preview`, `set_fields`); Apply is
 * the confirmation. 1,000 or more cases run as a job under the bell.
 */
export interface BulkEditSubject {
  caseIds: string[]
  scope?: CaseBulkScope
  /** How many are selected (the scope's count, or the picked rows). */
  count: number
}

interface BulkEditFieldsDialogProps {
  open: boolean
  subject: BulkEditSubject | null
  /** The project's active custom fields. */
  fields: AdminCustomField[]
  onClose: () => void
  /** After a successful edit, so the caller can clear the selection. */
  onDone?: () => void
}

const PRIORITIES: CasePriority[] = ['Critical', 'High', 'Medium', 'Low']
type TagMode = 'add' | 'remove' | 'replace'
type FieldValue = string | boolean | string[] | undefined

const PREVIEW_DEBOUNCE_MS = 300
const BULK_EDIT_FIELDS_GUARD_ID = 'bulk-edit-fields'

/** BUG-367: a custom field whose value is typed (text, number, date…), not picked like Boolean, Multi-Select or a dropdown Text. */
function isTypedField(field: AdminCustomField): boolean {
  if (field.type === 'Boolean' || field.type === 'Multi-Select') return false
  return !(field.type === 'Text' && field.asDropdown)
}

export function BulkEditFieldsDialog({ open, subject, fields, onClose, onDone }: BulkEditFieldsDialogProps) {
  // BUG-367: typed text (tags, or a typed custom-field value for the field now chosen) asks before it is dropped;
  // picks (a field, Priority, Type, a Boolean, a dropdown or Multi-Select value) close at once.
  const { activeProject, setCaseFields } = useFresh()
  const { refreshJobs, refreshNotifications } = useNotifications()
  const [fieldKey, setFieldKey] = useState('')
  const [priority, setPriority] = useState<CasePriority | ''>('')
  const [type, setType] = useState('')
  const [tagMode, setTagMode] = useState<TagMode>('add')
  const [tags, setTags] = useState<string[]>([])
  const [tagInput, setTagInput] = useState('')
  const [customValue, setCustomValue] = useState<FieldValue>(undefined)
  const [preview, setPreview] = useState<{ count: number; unchanged: number; skipped: Array<{ reason: string; count: number }> } | null>(null)
  const [previewError, setPreviewError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const sequence = useRef(0)
  const guardedClose = useGuardedClose(onClose, BULK_EDIT_FIELDS_GUARD_ID)
  const dialog = useDialog({ open: open && !!subject, onClose: guardedClose, resizable: true })

  // Reopening starts clean: no field, no value, no stale count.
  useEffect(() => {
    if (!open) return
    setFieldKey('')
    setPriority('')
    setType('')
    setTagMode('add')
    setTags([])
    setTagInput('')
    setCustomValue(undefined)
    setPreview(null)
    setPreviewError(null)
    setLoading(false)
    setSubmitting(false)
  }, [open])

  const customField = fieldKey.startsWith('custom:') ? fields.find((f) => f.id === fieldKey.slice('custom:'.length)) : undefined
  const customEmpty =
    customValue === undefined || customValue === '' || (Array.isArray(customValue) && customValue.length === 0)
  const customInvalid = !!customField && !customEmpty && !isValidCustomFieldValue(customField, customValue)
  const dirty =
    open &&
    !!subject &&
    ((fieldKey === 'tags' && (tagInput.trim() !== '' || tags.length > 0)) ||
      (!!customField && isTypedField(customField) && !customEmpty))
  useUnsavedGuard({ id: BULK_EDIT_FIELDS_GUARD_ID, label: 'Edit fields', dirty })

  /** The edit to send, or null while the field or its value isn't chosen (no preview then). */
  const set = useMemo<BulkCasesSet | null>(() => {
    if (fieldKey === 'priority') return priority ? { priority: toRealPriority(priority) } : null
    if (fieldKey === 'type') return type ? { type: toRealCaseType(type) } : null
    if (fieldKey === 'tags') return tagMode === 'replace' || tags.length > 0 ? { tags: { mode: tagMode, values: tags } } : null
    if (customField) {
      if (customEmpty || customInvalid) return null
      return { customField: { fieldId: customField.id, value: customValue as string | boolean | string[] } }
    }
    return null
  }, [fieldKey, priority, type, tagMode, tags, customField, customEmpty, customInvalid, customValue])

  const setKey = set ? JSON.stringify(set) : ''
  useEffect(() => {
    if (!open || !subject || !set) {
      setPreview(null)
      setPreviewError(null)
      setLoading(false)
      return
    }
    const seq = ++sequence.current
    setLoading(true)
    setPreviewError(null)
    const timer = window.setTimeout(() => {
      previewBulkCases(activeProject.id, {
        action: 'set_fields',
        set,
        ...(subject.scope ? { scope: subject.scope } : { caseIds: subject.caseIds }),
      })
        .then((result) => {
          if (seq !== sequence.current) return
          setPreview({ count: result.count, unchanged: result.unchanged ?? 0, skipped: result.skipped })
          setLoading(false)
        })
        .catch((err: unknown) => {
          if (seq !== sequence.current) return
          setPreview(null)
          setPreviewError(err instanceof Error ? err.message : 'The server did not answer.')
          setLoading(false)
        })
    }, PREVIEW_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
    // setKey stands for `set`; the subject is fixed while the dialog is open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, setKey, activeProject.id])

  if (!open || !subject) return null

  const fieldOptions = [
    { value: '', label: 'Choose a field…' },
    { value: 'priority', label: 'Priority' },
    { value: 'type', label: 'Type' },
    { value: 'tags', label: 'Tags' },
    ...[...fields].sort((a, b) => a.name.localeCompare(b.name)).map((f) => ({ value: `custom:${f.id}`, label: f.name })),
  ]

  function addTag(raw: string) {
    const parts = raw.split(',').map((t) => t.trim()).filter(Boolean)
    if (parts.length === 0) return
    setTags((current) => [...current, ...parts.filter((t) => !current.includes(t))])
    setTagInput('')
  }

  function jobNotifier() {
    let jobSeen = false
    return (job: BulkJobView) => {
      if (job.status === 'succeeded' || job.status === 'failed') {
        refreshJobs()
        refreshNotifications({ settle: true })
      } else if (!jobSeen) {
        jobSeen = true
        refreshJobs()
      }
    }
  }

  const changeCount = preview?.count ?? 0
  const requiredMissing = !!customField?.required && customEmpty
  const canApply = !!set && !!preview && !loading && !previewError && !submitting && changeCount > 0

  async function apply() {
    if (!set || !subject || !canApply) return
    setSubmitting(true)
    const done = await setCaseFields(subject.caseIds, set, subject.scope, subject.scope ? jobNotifier() : undefined)
    setSubmitting(false)
    if (done) {
      onDone?.()
      onClose()
    }
  }

  return (
    <div className="modal-backdrop" {...dialog.getBackdropProps()}>
      <div className="create-dialog" style={dialog.dialogStyle} {...dialog.getDialogProps()}>
        <div className="shortcuts-hd" {...dialog.getHeaderDragProps()}>
          <div className="shortcuts-title" id={dialog.titleId}>
            Edit fields on {casesNoun(subject.count)}
          </div>
          <div className="dialog-window-actions">
            <button type="button" className="btn" style={{ padding: '2px 6px' }} aria-label="Close edit fields dialog" onClick={guardedClose}>
              <i className="ti ti-x" style={{ fontSize: 13 }} aria-hidden />
            </button>
          </div>
        </div>
        <div className="create-body" style={{ maxHeight: '64vh', overflowY: 'auto' }}>
          <div className="form-field">
            <label>Field</label>
            <StyledSelect
              ariaLabel="Field to edit"
              value={fieldKey}
              options={fieldOptions}
              onChange={(next) => {
                setFieldKey(next)
                // An optional Boolean's select shows No, so No is its value from the start.
                const picked = next.startsWith('custom:') ? fields.find((f) => f.id === next.slice('custom:'.length)) : undefined
                setCustomValue(picked?.type === 'Boolean' && !picked.required ? false : undefined)
              }}
            />
          </div>

          {fieldKey === 'priority' ? (
            <div className="form-field">
              <label>Priority</label>
              <select aria-label="New priority" value={priority} onChange={(e) => setPriority(e.target.value as CasePriority)}>
                <option value="">Select priority…</option>
                {PRIORITIES.map((p) => <option key={p} value={p}>{p}</option>)}
              </select>
            </div>
          ) : null}

          {fieldKey === 'type' ? (
            <div className="form-field">
              <label>Type</label>
              <select aria-label="New type" value={type} onChange={(e) => setType(e.target.value)}>
                <option value="">Select type…</option>
                {REAL_CASE_TYPES.map((t) => <option key={t} value={t}>{toLocalCaseType(t)}</option>)}
              </select>
            </div>
          ) : null}

          {fieldKey === 'tags' ? (
            <div className="form-field">
              <label>Tags</label>
              <div className="exd-seg" style={{ marginBottom: 6 }}>
                {(['add', 'remove', 'replace'] as const).map((mode) => (
                  <button key={mode} type="button" className={`exd-seg-btn${tagMode === mode ? ' on' : ''}`} onClick={() => setTagMode(mode)}>
                    {mode === 'add' ? 'Add' : mode === 'remove' ? 'Remove' : 'Replace'}
                  </button>
                ))}
              </div>
              <div className="tag-chip-field">
                <input
                  className="dp-edit-area tag-chip-input"
                  aria-label="Tags to apply"
                  value={tagInput}
                  onChange={(e) => {
                    if (e.target.value.includes(',')) addTag(e.target.value)
                    else setTagInput(e.target.value)
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      addTag(tagInput)
                    }
                  }}
                  placeholder="Type a tag and press Enter…"
                />
                {tags.length > 0 ? (
                  <div className="tag-chip-list">
                    {tags.map((t) => (
                      <span key={t} className="tag-chip">
                        {t}
                        <button type="button" className="tag-chip-rm" onClick={() => setTags((c) => c.filter((x) => x !== t))} aria-label={`Remove ${t}`}>
                          <i className="ti ti-x" />
                        </button>
                      </span>
                    ))}
                  </div>
                ) : null}
              </div>
            </div>
          ) : null}

          {customField ? (
            <div className="form-field">
              <label>{customField.name}{customField.required ? ' *' : ''}</label>
              <CustomFieldInput
                field={customField}
                value={customValue}
                onChange={(value) => setCustomValue(value)}
                invalid={customInvalid || requiredMissing}
              />
              {customInvalid ? <div className="admin-form-error">{numericFieldErrorMessage(customField)}</div> : null}
              {requiredMissing ? <div className="admin-form-error">This field is required</div> : null}
            </div>
          ) : null}

          {previewError ? (
            <div className="mcd-warn" role="alert" style={{ color: 'var(--fail)' }}>
              <i className="ti ti-alert-triangle" style={{ fontSize: 12, flexShrink: 0, marginTop: 1 }} />
              <span>{previewError}</span>
            </div>
          ) : null}
          {set ? (
            <div className="mcd-warn" data-testid="bulk-edit-count" aria-live="polite">
              <i className="ti ti-info-circle" style={{ fontSize: 12, flexShrink: 0, marginTop: 1 }} />
              <span>
                {loading || !preview ? (
                  'Counting…'
                ) : (
                  <>
                    {fieldKey === 'tags' && tagMode === 'replace' && tags.length === 0 ? (
                      <>This clears every tag on <strong>{casesNoun(changeCount)}</strong>.</>
                    ) : changeCount === 0 ? (
                      'No selected case changes.'
                    ) : (
                      <><strong>{formatCount(changeCount)}</strong> of {formatCount(subject.count)} selected will change.</>
                    )}
                    {preview.unchanged > 0 ? ` ${formatCount(preview.unchanged)} already ${preview.unchanged === 1 ? 'has' : 'have'} this value.` : ''}
                    {preview.skipped.map((s) => ` ${formatCount(s.count)} ${skipReasonText(s.reason, s.count)}.`).join('')}
                  </>
                )}
              </span>
            </div>
          ) : null}
        </div>
        <div className="create-foot">
          <button type="button" className="btn" onClick={guardedClose}>Cancel</button>
          <button type="button" className="btn btn-p" disabled={!canApply} onClick={() => void apply()}>
            {submitting ? 'Working…' : `Apply to ${casesNoun(changeCount)}`}
          </button>
        </div>
        <DialogResizeHandles dialog={dialog} />
      </div>
    </div>
  )
}
