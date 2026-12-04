'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { isDirtyValue, useGuardedClose, useUnsavedGuard } from '@/fresh/components/UnsavedChangesGuard'
import { useFresh } from '../data/FreshProvider'
import type { AdminCustomField, CasePriority } from '../data/demo-model'
import { newId } from '../data/demo-model'
import { useFreshUI } from '../hooks/useFreshUI'
import { REAL_CASE_TYPES, toLocalCaseType } from '@/lib/testlane/case-client'
import { fetchProjectCustomFieldsWithVersion } from '@/lib/testlane/custom-field-client'
import { useSessionUser } from '@/lib/testlane/user-directory'
import { CustomFieldFormRow, isValidCustomFieldValue } from './CustomFieldInput'
import { MAX_CASE_STEPS, MAX_CASE_STEPS_MESSAGE } from '@testlane/db/import/limits'
import { missingRequiredFieldIds } from '../lib/required-fields'
import { useProjectMemberOptions } from './runs-v2/useProjectMemberOptions'
import { RichTextField } from './RichTextField'
import { moveStep, useStepReorder } from './StepReorder'
import { StepsTableEditor } from './StepsTable'
import { DialogResizeHandles, useDialog } from './useDialog'

/** BUG-337: a new case's Type, the stored `functional` as `toLocalCaseType` labels it (the select's option values). */
const DEFAULT_TYPE = toLocalCaseType('functional')

interface StepDraft {
  /** Client-only row key (SN-14), so text boxes keep their state when steps move. Never sent. */
  key: string
  action: string
  expected: string
}

function blankStep(): StepDraft {
  return { key: newId('step'), action: '', expected: '' }
}

const CREATE_CASE_GUARD_ID = 'create-case-modal'

function caseFormSnapshot(
  title: string,
  folderId: string,
  pri: CasePriority,
  type: string,
  summary: string,
  precond: string,
  tags: string[],
  ownerId: string,
  steps: Array<Pick<StepDraft, 'action' | 'expected'>>,
  customFieldValues: Record<string, string | boolean | string[]>,
) {
  // Row keys stay out of the snapshot, so an untouched popup is never dirty.
  const stepText = steps.map(({ action, expected }) => ({ action, expected }))
  return { title, folderId, pri, type, summary, precond, tags, ownerId, steps: stepText, customFieldValues }
}

function visibleProjectFields(fields: AdminCustomField[]): AdminCustomField[] {
  return fields.filter((field) => field.enabled && field.active === true)
}

export function CreateCaseModal() {
  const { createCaseOpen, createCaseFolderId, closeCreateCase } = useFreshUI()
  const { activeProject, activeFolders, addCase } = useFresh()
  const { members } = useProjectMemberOptions(activeProject.id)
  const sessionUserId = useSessionUser()?.id ?? null
  // SN-07: Owner defaults to the signed-in user when they are an active
  // project member, matched by user ID (two members can share a name).
  const defaultOwnerId = useMemo(
    () => (sessionUserId ? members.find((member) => member.userId === sessionUserId)?.userId ?? '' : ''),
    [members, sessionUserId],
  )
  const [title, setTitle] = useState('')
  const [folderId, setFolderId] = useState<string>('')
  const [pri, setPri] = useState<CasePriority>('Medium')
  const [type, setType] = useState<string>(DEFAULT_TYPE)
  const [summary, setSummary] = useState('')
  const [precond, setPrecond] = useState('')
  const [tags, setTags] = useState<string[]>([])
  const [tagInput, setTagInput] = useState('')
  // WI-72: the Owner is a user id ('' = Unassigned), never a display name.
  const [ownerId, setOwnerId] = useState<string>('')
  const [steps, setSteps] = useState<StepDraft[]>(() => [blankStep()])
  const [assignmentSetVersion, setAssignmentSetVersion] = useState<string | null>(null)
  const [fieldsStale, setFieldsStale] = useState(false)
  const [projectFields, setProjectFields] = useState<AdminCustomField[]>([])
  const [customFieldValues, setCustomFieldValues] = useState<Record<string, string | boolean | string[]>>({})
  const [fieldErrors, setFieldErrors] = useState<Set<string>>(new Set())
  const [saveError, setSaveError] = useState('')
  const [creating, setCreating] = useState(false)
  // Bumped by resetForm so the Owner default is applied again on every open.
  const [formEpoch, setFormEpoch] = useState(0)
  const ownerTouchedRef = useRef(false)
  const initialRef = useRef(caseFormSnapshot(
    '',
    '',
    'Medium',
    DEFAULT_TYPE,
    '',
    '',
    [],
    '',
    [{ action: '', expected: '' }],
    {},
  ))

  const ASSIGNMENT_POLL_MS = 15_000
  const visibleFields = useMemo(() => visibleProjectFields(projectFields), [projectFields])
  // IMPORT-adjacent numeric safeguard (2026-09-17): same check the server
  // enforces in CustomFieldService.toValueRow, surfaced here before submit
  // instead of only after a failed save.
  const invalidNumberFieldIds = useMemo(
    () =>
      new Set(
        visibleFields
          .filter((field) => !isValidCustomFieldValue(field, customFieldValues[field.id]))
          .map((field) => field.id),
      ),
    [visibleFields, customFieldValues],
  )

  const resetForm = useCallback((nextFolderId: string) => {
    initialRef.current = caseFormSnapshot(
      '',
      nextFolderId,
      'Medium',
      DEFAULT_TYPE,
      '',
      '',
      [],
      '',
      [{ action: '', expected: '' }],
      {},
    )
    setTitle('')
    setFolderId(nextFolderId)
    setPri('Medium')
    setType(DEFAULT_TYPE)
    setSummary('')
    setPrecond('')
    setTags([])
    setTagInput('')
    setOwnerId('')
    setSteps([blankStep()])
    setCustomFieldValues({})
    setFieldsStale(false)
    setFieldErrors(new Set())
    setSaveError('')
    setCreating(false)
    ownerTouchedRef.current = false
    setFormEpoch((n) => n + 1)
  }, [])

  useEffect(() => {
    if (createCaseOpen) {
      resetForm(createCaseFolderId ?? '')
    }
  }, [createCaseOpen, createCaseFolderId, resetForm])

  // Apply the Owner default on open, or when the member list arrives later,
  // until the user picks an Owner themselves (Unassigned included). Written
  // into initialRef too, so an untouched popup isn't dirty.
  useEffect(() => {
    if (!createCaseOpen || ownerTouchedRef.current || !defaultOwnerId) return
    setOwnerId(defaultOwnerId)
    initialRef.current = { ...initialRef.current, ownerId: defaultOwnerId }
  }, [createCaseOpen, defaultOwnerId, formEpoch])

  useEffect(() => {
    if (!createCaseOpen) return
    let cancelled = false

    const readFields = async () => {
      const response = await fetchProjectCustomFieldsWithVersion(activeProject.id)
      if (cancelled) return null
      setProjectFields(response.customFields)
      return response.assignmentSetVersion
    }

    void readFields().then((version) => {
      if (!version || cancelled) return
      setAssignmentSetVersion(version)
    })

    const interval = window.setInterval(() => {
      if (!assignmentSetVersion) return
      void readFields().then((version) => {
        if (!version || cancelled) return
        if (version !== assignmentSetVersion) {
          setFieldsStale(true)
        }
      })
    }, ASSIGNMENT_POLL_MS)

    return () => {
      cancelled = true
      window.clearInterval(interval)
    }
  }, [createCaseOpen, activeProject.id, assignmentSetVersion])

  async function refreshFieldSet() {
    const response = await fetchProjectCustomFieldsWithVersion(activeProject.id)
    setProjectFields(response.customFields)
    setAssignmentSetVersion(response.assignmentSetVersion)
    setFieldsStale(false)
    setFieldErrors(new Set())
    setSaveError('')
  }

  const closeAndReset = useCallback(() => {
    resetForm('')
    closeCreateCase()
  }, [resetForm, closeCreateCase])

  const guardedCloseCreateCase = useGuardedClose(closeAndReset, CREATE_CASE_GUARD_ID)

  useUnsavedGuard({
    id: CREATE_CASE_GUARD_ID,
    label: 'Create test case',
    dirty: createCaseOpen && isDirtyValue(
      caseFormSnapshot(title, folderId, pri, type, summary, precond, tags, ownerId, steps, customFieldValues),
      initialRef.current,
    ),
  })

  const dialog = useDialog({
    open: createCaseOpen,
    onClose: guardedCloseCreateCase,
    resizable: true,
  })

  const moveDraftStep = useCallback((from: number, to: number) => setSteps((prev) => moveStep(prev, from, to)), [])
  const stepReorder = useStepReorder(steps.length, moveDraftStep)

  if (!createCaseOpen) return null

  function addStep() {
    setSteps((prev) => (prev.length >= MAX_CASE_STEPS ? prev : [...prev, blankStep()]))
  }

  /** Alt+Enter in a row (WI-143): a blank step below it; the table focuses its Action. */
  function insertStepAfter(idx: number) {
    setSteps((prev) => [...prev.slice(0, idx + 1), blankStep(), ...prev.slice(idx + 1)])
  }

  function updateStep(idx: number, field: 'action' | 'expected', value: string) {
    setSteps((prev) => prev.map((s, i) => (i === idx ? { ...s, [field]: value } : s)))
  }

  function removeStep(idx: number) {
    if (steps.length <= 1) return
    setSteps((prev) => prev.filter((_, i) => i !== idx))
  }

  function setCustomFieldValue(fieldId: string, value: string | boolean | string[]) {
    setCustomFieldValues((current) => ({ ...current, [fieldId]: value }))
    setFieldErrors((previous) => {
      if (!previous.has(fieldId)) return previous
      const next = new Set(previous)
      next.delete(fieldId)
      return next
    })
  }

  async function submit() {
    const latest = await fetchProjectCustomFieldsWithVersion(activeProject.id)
    if (fieldsStale || (assignmentSetVersion && latest.assignmentSetVersion !== assignmentSetVersion)) {
      setProjectFields(latest.customFields)
      setFieldsStale(true)
      setSaveError('Custom fields were updated while this dialog was open. Refresh fields before creating.')
      return
    }
    if (fieldsStale) {
      setSaveError('Custom fields were updated while this dialog was open. Refresh fields before creating.')
      return
    }
    const trimmed = title.trim()
    if (!trimmed) {
      setSaveError('Title is required.')
      return
    }
    const missing = missingRequiredFieldIds(visibleFields, customFieldValues)
    if (missing.length > 0) {
      setFieldErrors(new Set(missing))
      setSaveError('Complete the required fields before creating this case.')
      return
    }
    if (invalidNumberFieldIds.size > 0) {
      setSaveError('Fix the invalid numeric field values before creating this case.')
      return
    }
    setFieldErrors(new Set())
    setSaveError('')
    setCreating(true)
    const stepData = steps
      .filter((s) => s.action.trim())
      .map((s) => ({
        id: newId('step'),
        action: s.action.trim(),
        expected: s.expected.trim() || 'Expected result documented',
        comments: [],
      }))
    const createdId = await addCase({
      title: trimmed,
      folderId: folderId || null,
      priority: pri,
      type,
      summary,
      preconditions: precond || '—',
      steps: stepData.length > 0 ? stepData : [{ id: newId('step'), action: 'Execute test steps', expected: 'Expected result documented', comments: [] }],
      generalComments: [],
      tags,
      assigneeId: ownerId,
      assignee: members.find((member) => member.userId === ownerId)?.displayName ?? '',
      customFieldValues,
    })
    setCreating(false)
    if (!createdId) {
      setSaveError('The case was not created. Review the error and try again.')
      return
    }
    resetForm('')
    closeCreateCase()
  }

  const folderOptions = activeFolders

  return (
    <div className="modal-backdrop" {...dialog.getBackdropProps()}>
      <div className="create-dialog" style={dialog.dialogStyle} {...dialog.getDialogProps()}>
        <div className="shortcuts-hd" {...dialog.getHeaderDragProps()}>
          <div className="shortcuts-title" id={dialog.titleId}>Create test case</div>
          <div className="dialog-window-actions">
            <button type="button" className="btn" onClick={dialog.toggleMaximize} aria-label={dialog.isMaximized ? 'Restore dialog' : 'Maximize dialog'}>
              <i className={`ti ${dialog.isMaximized ? 'ti-minimize' : 'ti-maximize'}`} aria-hidden />
            </button>
            <button type="button" className="btn" style={{ padding: '2px 6px' }} onClick={guardedCloseCreateCase} aria-label="Close">
              <i className="ti ti-x" style={{ fontSize: 13 }} aria-hidden />
            </button>
          </div>
        </div>
        <div className="create-body">
          {fieldsStale ? (
            <div
              role="alert"
              style={{
                marginBottom: 10,
                border: '1px solid var(--warn, #d99b00)',
                background: 'var(--surface2)',
                borderRadius: 6,
                padding: '8px 10px',
                fontSize: 12,
              }}
            >
              Custom fields were updated while this dialog was open. Refresh fields before creating.
              <div style={{ marginTop: 6 }}>
                <button type="button" className="btn btn-sm" onClick={() => void refreshFieldSet()}>
                  Refresh fields
                </button>
              </div>
            </div>
          ) : null}
          {saveError ? <div className="admin-form-error" style={{ marginBottom: 8 }}>{saveError}</div> : null}
          <div className="form-field">
            <label>Title</label>
            <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Describe the behavior to validate" />
          </div>
          <div className="dp-edit-grid create-case-grid">
            <div className="form-field">
              <label>Owner</label>
              <select
                value={ownerId}
                onChange={(e) => {
                  ownerTouchedRef.current = true
                  setOwnerId(e.target.value)
                }}
              >
                <option value="">Unassigned</option>
                {members.map((member) => (
                  <option key={member.userId} value={member.userId}>{member.displayName}</option>
                ))}
              </select>
            </div>
            <div className="form-field">
              <label>Priority</label>
              <select value={pri} onChange={(e) => setPri(e.target.value as CasePriority)}>
                <option value="Critical">Critical</option>
                <option value="High">High</option>
                <option value="Medium">Medium</option>
                <option value="Low">Low</option>
              </select>
            </div>
            <div className="form-field">
              <label>Type</label>
              <select value={type} onChange={(e) => setType(e.target.value)}>
                {REAL_CASE_TYPES.map(toLocalCaseType).map((t) => (
                  <option key={t} value={t}>{t}</option>
                ))}
              </select>
            </div>
            <div className="form-field">
              <label>Folder</label>
              <select value={folderId} onChange={(e) => setFolderId(e.target.value)}>
                <option value="">No folder</option>
                {folderOptions.map((f) => (
                  <option key={f.id} value={f.id}>{f.name}</option>
                ))}
              </select>
            </div>
            <div className="form-field" style={{ gridColumn: 'span 2' }}>
              <label>Summary</label>
              <RichTextField
                rows={2}
                value={summary}
                onChange={setSummary}
                placeholder="Short summary… (supports **bold**, *italic*, <u>underline</u>, lists, `code`, links, tables, headings)"
              />
            </div>
            {visibleFields.map((field) => (
              <CustomFieldFormRow
                key={field.id}
                field={field}
                value={customFieldValues[field.id]}
                onChange={(value) => setCustomFieldValue(field.id, value)}
                showRequired
                requiredError={fieldErrors.has(field.id)}
                invalidNumber={invalidNumberFieldIds.has(field.id)}
              />
            ))}
          </div>
          <div className="form-field">
            <label>Preconditions</label>
            <RichTextField rows={3} value={precond} onChange={setPrecond} placeholder="Data, role, tenant, or module setup required" />
          </div>
          <div className="form-field">
            <label>Tags</label>
            <div className="tag-chip-field">
              <input
                className="tag-chip-input"
                value={tagInput}
                onChange={(e) => setTagInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    const trimmed = tagInput.trim()
                    if (!trimmed || tags.includes(trimmed)) return
                    setTags((prev) => [...prev, trimmed])
                    setTagInput('')
                  }
                }}
                placeholder="Type a tag and press Enter…"
              />
              {tags.length > 0 ? (
                <div className="tag-chip-list">
                  {tags.map((t) => (
                    <span key={t} className="tag-chip">
                      {t}
                      <button
                        type="button"
                        className="tag-chip-rm"
                        onClick={() => setTags((prev) => prev.filter((x) => x !== t))}
                        aria-label={`Remove ${t}`}
                      >
                        <i className="ti ti-x" />
                      </button>
                    </span>
                  ))}
                </div>
              ) : null}
            </div>
          </div>
          <div className="form-field">
            <label>Steps</label>
            <StepsTableEditor
              rows={steps}
              onChange={updateStep}
              onInsertAfter={insertStepAfter}
              onRemove={removeStep}
              reorder={stepReorder}
              canReorder={steps.length > 1}
              maxSteps={MAX_CASE_STEPS}
              ariaLabel="Steps"
            />
          </div>
          <button
            type="button"
            className="add-step-btn"
            onClick={addStep}
            disabled={steps.length >= MAX_CASE_STEPS}
            title={steps.length >= MAX_CASE_STEPS ? MAX_CASE_STEPS_MESSAGE : undefined}
          >
            <i className="ti ti-plus" style={{ fontSize: 12 }} /> Add Step
          </button>
        </div>
        <div className="create-foot">
          <button type="button" className="btn" onClick={guardedCloseCreateCase}>Cancel</button>
          <button type="button" className="btn btn-p" onClick={() => void submit()} disabled={fieldsStale || creating || invalidNumberFieldIds.size > 0}>
            <i className="ti ti-plus" style={{ fontSize: 12 }} /> {creating ? 'Creating…' : 'Create case'}
          </button>
        </div>
        <DialogResizeHandles dialog={dialog} />
      </div>
    </div>
  )
}
