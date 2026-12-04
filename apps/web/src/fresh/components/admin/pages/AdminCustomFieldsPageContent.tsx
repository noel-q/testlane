'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AdminCustomField } from '@/fresh/data/demo-model'
import { isDirtyValue, useGuardedClose, useUnsavedGuard } from '@/fresh/components/UnsavedChangesGuard'
import { useFresh } from '@/fresh/data/FreshProvider'
import { useMe } from '@/fresh/hooks/useMe'
import { ConfirmDialog } from '@/fresh/components/ConfirmDialog'
import { DialogResizeHandles, useDialog } from '@/fresh/components/useDialog'
import { fetchCustomFieldImpact, fetchRealCustomFields } from '@/lib/testlane/custom-field-client'
import { AdminPageShell } from '../AdminPageShell'
import { AdminCheck, AdminDragHandle, AdminSearchInput, AdminTable, AdminToolbar } from '../admin-ui'
import {
  customFieldFiltersActive,
  filterCustomFields,
  type CustomFieldNewProjectsFilter,
  type CustomFieldRequiredFilter,
} from '@/fresh/lib/custom-field-filters'
import { Pencil, Trash2, X } from 'lucide-react'

const FIELD_TYPES: AdminCustomField['type'][] = [
  'Text',
  'Multi-Line Text',
  'Number (integer)',
  'Number (float)',
  'URL',
  'Boolean',
  'Multi-Select',
  'Date',
  'Date & Time',
  'Duration',
]

type ModalTab = 'details' | 'projects'
type ImpactCounts = Pick<AdminCustomField, 'storedCaseCount' | 'missingRequiredCaseCount'>

const CUSTOM_FIELD_GUARD_ID = 'admin-custom-field-dialog'

function customFieldDraftSnapshot(
  name: string,
  type: AdminCustomField['type'],
  required: boolean,
  enabled: boolean,
  inNewProjects: boolean,
  asDropdown: boolean,
  values: string[],
  projectMode: 'all' | 'specific',
  projectIds: string[],
) {
  return { name, type, required, enabled, inNewProjects, asDropdown, values, projectMode, projectIds }
}

/** WI-167, WI-202: the reason lines an Administrator without the permission sees under the org-wide settings. */
const IN_NEW_PROJECTS_NEEDS_PERMISSION =
  'Needs the Manage custom fields for all projects permission. A Super Admin can give it to your role.'
const REQUIRED_ON_ALL_NEEDS_PERMISSION =
  'Requiring it on all active projects needs the Manage custom fields for all projects permission. To require it on some projects, choose them on the Projects tab.'
const ALL_PROJECTS_WHEN_REQUIRED_NEEDS_PERMISSION =
  'Putting a required field on all active projects needs the Manage custom fields for all projects permission.'

/** WI-168: the hint under each setting (a WI-167 reason line shows instead when the box is disabled). */
const REQUIRED_HINT = 'A test case needs a value for it before it can be added to a run.'
const ENABLED_HINT = 'Turn off to stop using the field in every project, without deleting it or its values.'
const IN_NEW_PROJECTS_HINT = 'Projects created or copied from now on get this field.'
const ALL_PROJECTS_HINT = 'New projects get this field only if Add automatically in new projects is on (Details tab).'

/** BUG-352: a Cases cell whose count couldn't load (U+2014). */
const CASES_UNKNOWN = '\u2014'

export function AdminCustomFieldsPageContent() {
  // WI-167, WI-202: only a holder of Manage custom fields for all projects (a Super Admin always) changes
  // Add automatically in new projects or makes a field required on all projects. The server says who
  // (`canSetOrgWideFieldSettings` on /api/me, the same check as `maySetOrgWideFieldSettings` in
  // CustomFieldService.ts). Until `me` loads, treat the user as not allowed, so the boxes never flash
  // enabled (the BUG-286 rule).
  const { me } = useMe()
  const maySetOrgWide = me?.canSetOrgWideFieldSettings === true
  const {
    adminSettings,
    projects,
    addAdminCustomField,
    updateAdminCustomField,
    deleteAdminCustomField,
    dispatch,
  } = useFresh()
  const [open, setOpen] = useState(false)
  const [editing, setEditing] = useState<AdminCustomField | null>(null)
  const [tab, setTab] = useState<ModalTab>('details')
  const [name, setName] = useState('')
  const [type, setType] = useState<AdminCustomField['type']>('Text')
  const [required, setRequired] = useState(false)
  const [enabled, setEnabled] = useState(true)
  const [inNewProjects, setInNewProjects] = useState(false)
  const [asDropdown, setAsDropdown] = useState(false)
  const [values, setValues] = useState<string[]>([])
  const [newValue, setNewValue] = useState('')
  const [projectMode, setProjectMode] = useState<'all' | 'specific'>('all')
  const [projectIds, setProjectIds] = useState<string[]>([])
  const [projectSearch, setProjectSearch] = useState('')
  const [nameError, setNameError] = useState('')
  const [saveError, setSaveError] = useState('')
  const [saving, setSaving] = useState(false)
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const [confirm, setConfirm] = useState<{
    title: string
    message: string
    confirmLabel: string
    severity: 'danger' | 'warning'
    onConfirm: () => void
  } | null>(null)
  const dialogInitialRef = useRef<ReturnType<typeof customFieldDraftSnapshot> | null>(null)
  // WI-171: page state only (not in the URL, not saved); kept across create, edit and delete.
  const [search, setSearch] = useState('')
  const [requiredFilter, setRequiredFilter] = useState<CustomFieldRequiredFilter>('any')
  const [newProjectsFilter, setNewProjectsFilter] = useState<CustomFieldNewProjectsFilter>('any')
  const listFilters = useMemo(
    () => ({ search, required: requiredFilter, newProjects: newProjectsFilter }),
    [search, requiredFilter, newProjectsFilter],
  )
  // "Required on all projects" is every active project (the server's rule): the store's project list,
  // which gives an admin every active project of the organisation.
  const activeProjectIds = useMemo(() => projects.map((project) => project.id), [projects])
  const visibleFields = useMemo(
    () => filterCustomFields(adminSettings.customFields, listFilters, activeProjectIds),
    [adminSettings.customFields, listFilters, activeProjectIds],
  )
  const filtersActive = customFieldFiltersActive(listFilters)
  // The every-page catalog sync carries no counts (BUG-336): this page asks for them on open and after
  // each change made here. Kept by id too, so a later count-less sync can't blank them. Null until loaded.
  const [impactCounts, setImpactCounts] = useState<Map<string, ImpactCounts> | null>(null)
  // BUG-352: a failed counts fetch keeps the counts already known and marks the rest unknown (—), with a Retry.
  const [countsFailed, setCountsFailed] = useState(false)
  const [countsLoading, setCountsLoading] = useState(false)

  const refreshImpactCounts = useCallback(async () => {
    setCountsLoading(true)
    try {
      const fields = await fetchRealCustomFields({ counts: true })
      dispatch({ type: 'admin/syncCustomFields', payload: { fields } })
      setImpactCounts(new Map(fields.map((field) => [field.id, field])))
      setCountsFailed(false)
    } catch {
      setCountsFailed(true)
    } finally {
      setCountsLoading(false)
    }
  }, [dispatch])

  useEffect(() => {
    void refreshImpactCounts()
  }, [refreshImpactCounts])

  /** "N with values · N missing"; blank until the counts first load; — when they couldn't load (BUG-352). */
  function casesLabel(row: AdminCustomField): string {
    const known = impactCounts?.get(row.id) ?? (row.storedCaseCount !== undefined ? row : undefined)
    if (!known && countsFailed) return CASES_UNKNOWN
    if (!known && impactCounts === null) return ''
    const counts = known ?? row
    const missing = row.required ? (counts.missingRequiredCaseCount ?? 0) : 0
    return `${counts.storedCaseCount ?? 0} with values${missing > 0 ? ` · ${missing} missing` : ''}`
  }

  function usesValues(nextType = type, nextAsDropdown = asDropdown) {
    return nextType === 'Multi-Select' || (nextType === 'Text' && nextAsDropdown)
  }

  function resetDraft(field?: AdminCustomField) {
    setEditing(field ?? null)
    setTab('details')
    const nextName = field?.name ?? ''
    const nextType = field?.type ?? 'Text'
    const nextRequired = field?.required ?? false
    const nextEnabled = field?.enabled ?? true
    const nextInNewProjects = field?.inNewProjects ?? false
    const nextAsDropdown = field?.asDropdown ?? false
    const nextValues = field?.values ?? []
    const nextProjectMode = field?.projectIds === 'all' || !field ? 'all' : 'specific'
    const nextProjectIds = field?.projectIds === 'all' || !field ? projects.map((project) => project.id) : field.projectIds
    dialogInitialRef.current = customFieldDraftSnapshot(
      nextName,
      nextType,
      nextRequired,
      nextEnabled,
      nextInNewProjects,
      nextAsDropdown,
      nextValues,
      nextProjectMode,
      nextProjectIds,
    )
    setName(nextName)
    setType(nextType)
    setRequired(nextRequired)
    setEnabled(nextEnabled)
    setInNewProjects(nextInNewProjects)
    setAsDropdown(nextAsDropdown)
    setValues(nextValues)
    setNewValue('')
    setProjectMode(nextProjectMode)
    setProjectIds(nextProjectIds)
    setProjectSearch('')
    setNameError('')
    setSaveError('')
    setOpen(true)
  }

  const customFieldDirty = open && !!dialogInitialRef.current && isDirtyValue(
    customFieldDraftSnapshot(name, type, required, enabled, inNewProjects, asDropdown, values, projectMode, projectIds),
    dialogInitialRef.current,
  )
  useUnsavedGuard({
    id: CUSTOM_FIELD_GUARD_ID,
    label: editing ? 'Edit custom field' : 'Create custom field',
    dirty: customFieldDirty,
  })

  const closeDialog = useCallback(() => {
    if (!saving) setOpen(false)
  }, [saving])
  const guardedCloseDialog = useGuardedClose(closeDialog, CUSTOM_FIELD_GUARD_ID)
  // WI-168: the newer popups' frame (as Create test case): Escape and the backdrop close through the guard.
  const dialog = useDialog({ open, onClose: guardedCloseDialog, resizable: true })

  async function handleSave(options?: { confirmClearValues?: boolean }) {
    if (!name.trim()) {
      setNameError('Name is required')
      setTab('details')
      return
    }
    setSaveError('')
    const field = {
      name: name.trim(),
      type,
      required,
      enabled,
      inNewProjects,
      projectIds: projectMode === 'all' ? ('all' as const) : projectIds,
      ...(usesValues() ? { values } : {}),
      ...(type === 'Text' && asDropdown ? { asDropdown: true } : {}),
    }
    if (editing && !options?.confirmClearValues) {
      try {
        const impact = await fetchCustomFieldImpact(editing.id, {
          type,
          required,
          asDropdown,
          values: usesValues() ? values : [],
        })
        const typeChanging = type !== editing.type
        if (typeChanging && impact.storedCaseCount > 0) {
          setConfirm({
            title: 'Change field type',
            message: `${impact.storedCaseCount} test case${impact.storedCaseCount === 1 ? '' : 's'} have a value for "${editing.name}". Changing the type will clear ${impact.storedCaseCount === 1 ? 'that value' : 'those values'}.`,
            confirmLabel: 'Clear values and change type',
            severity: 'danger',
            onConfirm: () => {
              setConfirm(null)
              void handleSave({ confirmClearValues: true })
            },
          })
          return
        }
        if (!typeChanging && impact.invalidOptionCaseCount > 0) {
          setConfirm({
            title: 'Remove options',
            message: `${impact.invalidOptionCaseCount} test case${impact.invalidOptionCaseCount === 1 ? '' : 's'} have a value that is no longer a valid option. Those values will be cleared.`,
            confirmLabel: 'Clear invalid values and save',
            severity: 'warning',
            onConfirm: () => {
              setConfirm(null)
              void handleSave({ confirmClearValues: true })
            },
          })
          return
        }
        if (required && !editing.required && impact.missingRequiredCaseCount > 0) {
          setConfirm({
            title: 'Make field required',
            message: `${impact.missingRequiredCaseCount} test case${impact.missingRequiredCaseCount === 1 ? '' : 's'} have no value for this field. Once required, they cannot be added to a run until filled in.`,
            confirmLabel: 'Make required',
            severity: 'warning',
            onConfirm: () => {
              setConfirm(null)
              void handleSave({ confirmClearValues: true })
            },
          })
          return
        }
      } catch (error) {
        setSaveError(error instanceof Error ? error.message : 'Could not check field impact.')
        return
      }
    }
    setSaving(true)
    try {
      if (editing) {
        await updateAdminCustomField(
          { ...field, id: editing.id },
          { confirmClearValues: options?.confirmClearValues },
        )
      } else {
        await addAdminCustomField(field)
      }
      setOpen(false)
      void refreshImpactCounts()
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : 'Custom field could not be saved.')
    } finally {
      setSaving(false)
    }
  }

  function handleTypeChange(nextType: AdminCustomField['type']) {
    setType(nextType)
    if (nextType !== 'Text') setAsDropdown(false)
    if (nextType !== 'Text' && nextType !== 'Multi-Select') {
      setValues([])
      setNewValue('')
    }
  }

  function addValue() {
    const value = newValue.trim()
    if (!value || values.includes(value)) return
    setValues((previous) => [...previous, value])
    setNewValue('')
  }

  function toggleProject(projectId: string) {
    setProjectIds((previous) =>
      previous.includes(projectId)
        ? previous.filter((id) => id !== projectId)
        : [...previous, projectId],
    )
  }

  const visibleProjects = useMemo(() => {
    const q = projectSearch.trim().toLowerCase()
    if (!q) return projects
    return projects.filter(
      (p) => p.name.toLowerCase().includes(q) || p.key.toLowerCase().includes(q),
    )
  }, [projects, projectSearch])

  const allVisibleSelected =
    visibleProjects.length > 0 && visibleProjects.every((p) => projectIds.includes(p.id))
  const noVisibleSelected = visibleProjects.every((p) => !projectIds.includes(p.id))

  /** Select-all applies to the current search result, not the whole catalogue. */
  function selectAllVisible() {
    setProjectIds((previous) => {
      const next = new Set(previous)
      for (const p of visibleProjects) next.add(p.id)
      return [...next]
    })
  }

  function deselectAllVisible() {
    setProjectIds((previous) => {
      const drop = new Set(visibleProjects.map((p) => p.id))
      return previous.filter((id) => !drop.has(id))
    })
  }

  function projectLabel(field: AdminCustomField) {
    if (!field.projectIds || field.projectIds === 'all') return 'All projects'
    if (field.projectIds.length === 0) return 'No projects'
    const names = field.projectIds
      .map((id) => projects.find((project) => project.id === id)?.name)
      .filter(Boolean)
    return names.length === field.projectIds.length
      ? names.join(', ')
      : `${field.projectIds.length} project${field.projectIds.length === 1 ? '' : 's'}`
  }

  async function handleDelete(id: string, fieldName: string) {
    let storedCaseCount = 0
    try {
      const impact = await fetchCustomFieldImpact(id)
      storedCaseCount = impact.storedCaseCount
    } catch {
      storedCaseCount = 0
    }
    setConfirm({
      title: 'Delete custom field',
      message:
        storedCaseCount > 0
          ? `${storedCaseCount} test case${storedCaseCount === 1 ? '' : 's'} have a value stored for "${fieldName}". Deleting it will permanently remove ${storedCaseCount === 1 ? 'that value' : 'all of them'}.`
          : `Delete custom field "${fieldName}"? No cases currently store a value for it.`,
      confirmLabel: 'Delete field',
      severity: 'danger',
      onConfirm: () => {
        setConfirm(null)
        setDeletingId(id)
        void deleteAdminCustomField(id)
          .then(() => refreshImpactCounts())
          .finally(() => setDeletingId(null))
      },
    })
  }

  return (
    <AdminPageShell title="Custom Fields">
      <AdminToolbar
        left={
          <button type="button" className="btn btn-p admin-btn-fit" onClick={() => resetDraft()}>
            + Create custom field
          </button>
        }
        right={
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <select
              className="admin-select admin-select-fixed"
              aria-label="Filter by required"
              value={requiredFilter}
              onChange={(e) => setRequiredFilter(e.target.value as CustomFieldRequiredFilter)}
            >
              <option value="any">Any required setting</option>
              <option value="all">Required on all projects</option>
              <option value="some">Required on some projects</option>
              <option value="none">Not required</option>
            </select>
            <select
              className="admin-select admin-select-fixed"
              aria-label="Filter by new projects"
              value={newProjectsFilter}
              onChange={(e) => setNewProjectsFilter(e.target.value as CustomFieldNewProjectsFilter)}
            >
              <option value="any">Any</option>
              <option value="auto">Added automatically</option>
              <option value="manual">Not added automatically</option>
            </select>
            <AdminSearchInput value={search} onChange={setSearch} placeholder="Search fields" />
          </div>
        }
      />
      {countsFailed ? (
        <div className="admin-form-error" style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 14 }}>
          Case counts couldn&apos;t load.
          <button
            type="button"
            className="btn admin-btn-sm"
            disabled={countsLoading}
            onClick={() => void refreshImpactCounts()}
          >
            Retry
          </button>
        </div>
      ) : null}

      <AdminTable>
        <thead>
          <tr>
            <th style={{ width: 32 }} />
            <th>Name</th>
            <th>Type</th>
            <th>Required</th>
            <th>Enabled</th>
            <th>In new projects</th>
            <th>Projects</th>
            <th>Cases</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {filtersActive && visibleFields.length === 0 && adminSettings.customFields.length > 0 ? (
            <tr>
              <td colSpan={9} className="admin-muted" style={{ textAlign: 'center', padding: '18px 0' }}>
                No custom fields match the current filters.
              </td>
            </tr>
          ) : null}
          {visibleFields.map((row) => (
            <tr key={row.id}>
              <td><AdminDragHandle /></td>
              <td>{row.name}</td>
              <td>{row.type}</td>
              <td><AdminCheck value={row.required} /></td>
              <td><AdminCheck value={row.enabled} /></td>
              <td><AdminCheck value={row.inNewProjects} /></td>
              <td>{projectLabel(row)}</td>
              {(() => {
                const label = casesLabel(row)
                return (
                  <td
                    style={{ fontSize: 12, color: 'var(--text2)' }}
                    title={label === CASES_UNKNOWN ? "Couldn't load the case count" : undefined}
                  >
                    {label}
                  </td>
                )
              })()}
              <td>
                <span className="admin-cf-row-actions">
                  <button
                    type="button"
                    className="admin-icon-btn"
                    title={`Edit ${row.name}`}
                    onClick={() => resetDraft(row)}
                  >
                    <Pencil size={13} />
                  </button>
                  <button
                    type="button"
                    className="admin-icon-btn"
                    title={`Delete ${row.name}`}
                    disabled={deletingId === row.id}
                    onClick={() => void handleDelete(row.id, row.name)}
                  >
                    <Trash2 size={13} />
                  </button>
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </AdminTable>
      {filtersActive ? (
        <div className="admin-muted" style={{ fontSize: 12, marginTop: 8 }}>
          {visibleFields.length} of {adminSettings.customFields.length} fields
        </div>
      ) : null}

      {open ? (
      <div className="modal-backdrop" {...dialog.getBackdropProps()}>
      <div className="create-dialog" style={dialog.dialogStyle} {...dialog.getDialogProps()}>
        <div className="shortcuts-hd" {...dialog.getHeaderDragProps()}>
          <div className="shortcuts-title" id={dialog.titleId}>{editing ? 'Edit custom field' : 'Create custom field'}</div>
          <div className="dialog-window-actions">
            <button type="button" className="btn" onClick={dialog.toggleMaximize} aria-label={dialog.isMaximized ? 'Restore dialog' : 'Maximize dialog'}>
              <i className={`ti ${dialog.isMaximized ? 'ti-minimize' : 'ti-maximize'}`} aria-hidden />
            </button>
            <button type="button" className="btn" style={{ padding: '2px 6px' }} onClick={guardedCloseDialog} aria-label="Close">
              <i className="ti ti-x" style={{ fontSize: 13 }} aria-hidden />
            </button>
          </div>
        </div>
        <div className="create-body">
        {saveError ? <div className="admin-form-error admin-cf-save-error">{saveError}</div> : null}
        <div className="nav-tab-bar admin-cf-tabs" role="tablist">
          {(['details', 'projects'] as const).map((nextTab) => (
            <button
              key={nextTab}
              type="button"
              role="tab"
              className={`nav-tab${tab === nextTab ? ' on' : ''}`}
              aria-selected={tab === nextTab}
              onClick={() => setTab(nextTab)}
            >
              {nextTab === 'details' ? 'Details' : 'Projects'}
            </button>
          ))}
        </div>
        {tab === 'details' ? (
          <div className="admin-cf-tab-panel">
            <div className="dp-edit-grid create-case-grid">
            <div className="form-field">
              <label>Name</label>
              <input
                value={name}
                onChange={(event) => {
                  setName(event.target.value)
                  setNameError('')
                }}
              />
              {nameError ? <div className="admin-form-error">{nameError}</div> : null}
            </div>
            <div className="form-field">
              <label>Type</label>
              <select
                value={type}
                onChange={(event) =>
                  handleTypeChange(event.target.value as AdminCustomField['type'])
                }
              >
                {FIELD_TYPES.map((fieldType) => (
                  <option key={fieldType}>{fieldType}</option>
                ))}
              </select>
            </div>
            </div>
            {type === 'Text' ? (
              <label className="admin-cf-setting">
                <input
                  type="checkbox"
                  checked={asDropdown}
                  onChange={(event) => {
                    setAsDropdown(event.target.checked)
                    if (!event.target.checked) {
                      setValues([])
                      setNewValue('')
                    }
                  }}
                />
                <span>As dropdown</span>
              </label>
            ) : null}
            {usesValues() ? (
              <div className="form-field admin-cf-values">
                <label>Values</label>
                <div className="admin-cf-add-value">
                  <input
                    value={newValue}
                    onChange={(event) => setNewValue(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') {
                        event.preventDefault()
                        addValue()
                      }
                    }}
                    placeholder="Add an option"
                  />
                  <button type="button" className="btn" onClick={addValue}>
                    + Add value
                  </button>
                </div>
                {values.length === 0 ? (
                  <div className="admin-muted">No values configured yet.</div>
                ) : (
                  <div className="admin-cf-value-list">
                    {values.map((value, index) => (
                      <span key={index} className="admin-cf-value">
                        <input
                          value={value}
                          aria-label={`Edit option ${value}`}
                          onChange={(event) =>
                            setValues((previous) =>
                              previous.map((item, itemIndex) =>
                                itemIndex === index ? event.target.value : item,
                              ),
                            )
                          }
                        />
                        <button
                          type="button"
                          onClick={() =>
                            setValues((previous) =>
                              previous.filter((_item, itemIndex) => itemIndex !== index),
                            )
                          }
                          aria-label={`Remove ${value}`}
                        >
                          <X size={11} />
                        </button>
                      </span>
                    ))}
                  </div>
                )}
              </div>
            ) : null}
            <div className="admin-cf-settings" role="group" aria-label="Settings">
              <label className="admin-cf-setting">
                <input
                  type="checkbox"
                  checked={required}
                  disabled={!maySetOrgWide && projectMode === 'all'}
                  onChange={(e) => setRequired(e.target.checked)}
                />
                <span>
                  Required
                  <span className="admin-cf-hint">
                    {!maySetOrgWide && projectMode === 'all' ? REQUIRED_ON_ALL_NEEDS_PERMISSION : REQUIRED_HINT}
                  </span>
                </span>
              </label>
              <label className="admin-cf-setting">
                <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
                <span>
                  Enabled
                  <span className="admin-cf-hint">{ENABLED_HINT}</span>
                </span>
              </label>
              <label className="admin-cf-setting">
                <input
                  type="checkbox"
                  checked={inNewProjects}
                  disabled={!maySetOrgWide}
                  onChange={(e) => setInNewProjects(e.target.checked)}
                />
                <span>
                  Add automatically in new projects
                  <span className="admin-cf-hint">
                    {!maySetOrgWide ? IN_NEW_PROJECTS_NEEDS_PERMISSION : IN_NEW_PROJECTS_HINT}
                  </span>
                </span>
              </label>
            </div>
          </div>
        ) : (
          <div className="admin-cf-tab-panel">
            <label className="admin-cf-setting">
              <input
                type="checkbox"
                checked={projectMode === 'all'}
                disabled={!maySetOrgWide && required}
                onChange={(event) => {
                  if (event.target.checked) setProjectMode('all')
                  else {
                    setProjectMode('specific')
                    setProjectIds([])
                  }
                }}
              />
              <span>
                All current projects
                <span className="admin-cf-hint">
                  {!maySetOrgWide && required ? ALL_PROJECTS_WHEN_REQUIRED_NEEDS_PERMISSION : ALL_PROJECTS_HINT}
                </span>
              </span>
            </label>
            {/* VF-12: a flat checkbox list of every project does not scale past a handful of
                projects. Reference implementation is Testiny's `eFeasibility Tags` field — a
                checkbox dropdown with a "Select all" row pinned above a bounded scrolling
                list; see internal notes §8. */}
            <div className="admin-cf-project-picker">
              <input
                className="admin-inp admin-cf-project-search"
                type="search"
                value={projectSearch}
                placeholder="Search projects…"
                aria-label="Search projects"
                disabled={projectMode === 'all'}
                onChange={(event) => setProjectSearch(event.target.value)}
              />

              <div className="admin-cf-project-bulk">
                <button
                  type="button"
                  className="btn admin-btn-sm"
                  disabled={projectMode === 'all' || visibleProjects.length === 0 || allVisibleSelected}
                  onClick={selectAllVisible}
                >
                  {projectSearch.trim() ? 'Select all matching' : 'Select all'}
                </button>
                <button
                  type="button"
                  className="btn admin-btn-sm"
                  disabled={projectMode === 'all' || visibleProjects.length === 0 || noVisibleSelected}
                  onClick={deselectAllVisible}
                >
                  {projectSearch.trim() ? 'Deselect all matching' : 'Deselect all'}
                </button>
                <span className="admin-muted admin-cf-project-count">
                  {projectMode === 'all'
                    ? 'All projects'
                    : `${projectIds.length} of ${projects.length} selected`}
                </span>
              </div>

              <div className="admin-cf-project-list" role="group" aria-label="Assigned projects">
                {visibleProjects.length === 0 ? (
                  <div className="admin-muted" style={{ padding: '8px 2px' }}>
                    No projects match “{projectSearch.trim()}”.
                  </div>
                ) : (
                  visibleProjects.map((project) => (
                    <label key={project.id} className="admin-checkbox-row">
                      <input
                        type="checkbox"
                        checked={projectMode === 'all' || projectIds.includes(project.id)}
                        disabled={projectMode === 'all'}
                        onChange={() => toggleProject(project.id)}
                      />
                      <span>
                        {project.name} <span className="mono-muted">{project.key}</span>
                      </span>
                    </label>
                  ))
                )}
              </div>
            </div>
          </div>
        )}
        </div>
        <div className="create-foot">
          <button type="button" className="btn" disabled={saving} onClick={guardedCloseDialog}>Cancel</button>
          <button type="button" className="btn btn-p" disabled={saving} onClick={() => void handleSave()}>
            {editing ? (
              saving ? 'Saving…' : 'Save changes'
            ) : (
              <>
                <i className="ti ti-plus" style={{ fontSize: 12 }} /> {saving ? 'Creating…' : 'Create field'}
              </>
            )}
          </button>
        </div>
        <DialogResizeHandles dialog={dialog} />
      </div>
      </div>
      ) : null}
      <ConfirmDialog
        open={confirm != null}
        title={confirm?.title ?? ''}
        message={confirm?.message ?? ''}
        confirmLabel={confirm?.confirmLabel ?? 'Continue'}
        severity={confirm?.severity ?? 'warning'}
        onConfirm={() => confirm?.onConfirm()}
        onCancel={() => setConfirm(null)}
      />
    </AdminPageShell>
  )
}
