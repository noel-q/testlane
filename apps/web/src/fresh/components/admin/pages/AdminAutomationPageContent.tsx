'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import { Bot, Database, List, Pencil } from 'lucide-react'
import {
  AUTOMATION_RETENTION_OPTIONS,
  automationRetentionLabel,
  fetchAutomationAdminView,
  saveAutomationField,
  saveAutomationRetention,
  saveAutomationSource,
  type AutomationAdminViewClient,
  type AutomationFieldClient,
  type AutomationRetention,
  type AutomationSourceClient,
  type AutomationSourceRetention,
} from '@/lib/testlane/automation-settings-client'
import { TestlaneApiError } from '@/lib/testlane/project-client'
import { formatAuditTimestamp, formatAuditTimestampTitle } from '@/fresh/data/format-timestamp'
import { ListPager } from '../../ListPager'
import { AdminPageShell } from '../AdminPageShell'
import { AdminSearchInput, AdminSection, AdminTable, AdminToolbar, useAdminSearch, useSavedFeedback } from '../admin-ui'

/** WI-122: the admin lists' default page size. */
const DEFAULT_PAGE_SIZE = 25
/** A field's Projects cell names this many keys, then "+N more" (the title lists them all). */
const PROJECT_KEYS_SHOWN = 3

const EMPTY_TEXT = 'No automated runs yet. Sources appear here when a pipeline posts results.'
const EMPTY_FIELDS_TEXT = 'No automated runs yet. Fields appear here when a pipeline posts results.'

function errorText(err: unknown, fallback: string): string {
  return err instanceof TestlaneApiError ? err.message : fallback
}

function sourceRowKey(row: { projectId: string; name: string }): string {
  return `${row.projectId}:${row.name}`
}

/** Client-side paging over an already-filtered list, the page clamped when the filter shrinks it. */
function usePaged<T>(items: T[]) {
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(DEFAULT_PAGE_SIZE)
  const pages = Math.max(1, Math.ceil(items.length / pageSize))
  const safePage = Math.min(page, pages)
  const pageItems = useMemo(
    () => items.slice((safePage - 1) * pageSize, safePage * pageSize),
    [items, safePage, pageSize],
  )
  const pager = (
    <ListPager
      page={safePage}
      pageSize={pageSize}
      rowCount={pageItems.length}
      total={items.length}
      hasNext={safePage * pageSize < items.length}
      onPage={setPage}
      onPageSize={(size) => {
        setPageSize(size)
        setPage(1)
      }}
    />
  )
  return { pageItems, pager, resetPage: () => setPage(1) }
}

/**
 * WI-158b (P14, P15): Admin › Automation, Super Admin only (B1; the page and the sidebar check it). The org's
 * retention period for automated runs, every source its pipelines have posted (per project) and every environment
 * field, from `GET /api/admin/automation`. Display names label the run's Details tab; retention is applied once a
 * day by the `automation.retention` job.
 */
export function AdminAutomationPageContent() {
  const [view, setView] = useState<AutomationAdminViewClient | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setLoadError(null)
    try {
      setView(await fetchAutomationAdminView())
    } catch (err) {
      setLoadError(errorText(err, 'Could not load the automation settings.'))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  return (
    <AdminPageShell title="Automation">
      {loadError ? (
        <div className="admin-form-error" role="alert" style={{ marginBottom: 12 }}>
          {loadError}{' '}
          <button type="button" className="btn admin-btn-fit" onClick={() => void load()}>
            Retry
          </button>
        </div>
      ) : null}
      <GeneralSection
        value={view?.settings.retentionDays ?? null}
        loading={loading && !view}
        onSaved={(retentionDays) => setView((v) => (v ? { ...v, settings: { retentionDays } } : v))}
      />
      <SourcesSection
        sources={view?.sources ?? []}
        orgRetention={view?.settings.retentionDays ?? 'off'}
        loading={loading && !view}
        onSaved={(row) =>
          setView((v) =>
            v
              ? {
                  ...v,
                  sources: v.sources.map((s) => (sourceRowKey(s) === sourceRowKey(row) ? row : s)),
                }
              : v,
          )
        }
      />
      <FieldsSection
        fields={view?.fields ?? []}
        loading={loading && !view}
        onSaved={(row) =>
          setView((v) => (v ? { ...v, fields: v.fields.map((f) => (f.name === row.name ? row : f)) } : v))
        }
      />
    </AdminPageShell>
  )
}

function GeneralSection({
  value,
  loading,
  onSaved,
}: {
  value: AutomationRetention | null
  loading: boolean
  onSaved: (value: AutomationRetention) => void
}) {
  const [draft, setDraft] = useState<AutomationRetention | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const { saved, showSaved } = useSavedFeedback()
  const current = draft ?? value ?? 'off'
  const dirty = draft !== null && draft !== value

  async function save() {
    if (!dirty || !draft) return
    setSaving(true)
    setError(null)
    try {
      const next = await saveAutomationRetention(draft)
      onSaved(next)
      setDraft(null)
      showSaved()
    } catch (err) {
      setError(errorText(err, 'Could not save the retention period.'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <AdminSection icon={<Bot size={16} />} title="General">
      <p className="admin-desc">
        Automated runs older than this go to the Recycle Bin once a day. Pinned runs are kept. A source can override it.
      </p>
      <label className="admin-select-field">
        <span className="admin-select-lbl">Retention period</span>
        <select
          className="admin-select admin-select-fixed"
          value={current}
          disabled={loading || saving || value === null}
          onChange={(e) => setDraft(e.target.value as AutomationRetention)}
        >
          {AUTOMATION_RETENTION_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </label>
      <div className="admin-inline-actions">
        <button type="button" className="btn btn-p admin-btn-fit" disabled={!dirty || saving} onClick={() => void save()}>
          {saving ? 'Saving…' : 'Save'}
        </button>
        <button
          type="button"
          className="btn admin-btn-fit"
          disabled={!dirty || saving}
          onClick={() => {
            setDraft(null)
            setError(null)
          }}
        >
          Cancel
        </button>
        {saved ? <span className="admin-saved" role="status">Saved</span> : null}
      </div>
      {error ? <div className="admin-form-error" role="alert">{error}</div> : null}
    </AdminSection>
  )
}

function SourcesSection({
  sources,
  orgRetention,
  loading,
  onSaved,
}: {
  sources: AutomationSourceClient[]
  orgRetention: AutomationRetention
  loading: boolean
  onSaved: (row: AutomationSourceClient) => void
}) {
  const [query, setQuery] = useState('')
  const filtered = useAdminSearch(
    sources,
    query,
    useCallback((s: AutomationSourceClient) => [s.name, s.displayName ?? '', s.projectKey, s.projectName], []),
  )
  const { pageItems, pager, resetPage } = usePaged(filtered)
  const [editing, setEditing] = useState<string | null>(null)
  const [draft, setDraft] = useState<{ displayName: string; retention: AutomationSourceRetention }>({
    displayName: '',
    retention: 'inherit',
  })
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  function startEdit(row: AutomationSourceClient) {
    setEditing(sourceRowKey(row))
    setDraft({ displayName: row.displayName ?? '', retention: row.retention })
    setError(null)
  }

  async function save(row: AutomationSourceClient) {
    setSaving(true)
    setError(null)
    try {
      const displayName = draft.displayName.trim()
      onSaved(
        await saveAutomationSource({
          projectId: row.projectId,
          name: row.name,
          displayName: displayName || null,
          retention: draft.retention,
        }),
      )
      setEditing(null)
    } catch (err) {
      setError(errorText(err, 'Could not save the source.'))
    } finally {
      setSaving(false)
    }
  }

  const inheritLabel = `Inherit (${automationRetentionLabel(orgRetention)})`

  return (
    <AdminSection icon={<Database size={16} />} title="Sources">
      <AdminToolbar
        left={null}
        right={
          <AdminSearchInput
            value={query}
            onChange={(v) => {
              setQuery(v)
              resetPage()
            }}
            placeholder="Search name, display name or project"
          />
        }
      />
      {error ? <div className="admin-form-error" role="alert" style={{ marginBottom: 8 }}>{error}</div> : null}
      <AdminTable>
        <thead>
          <tr>
            <th>Name</th>
            <th>Display name</th>
            <th>Project</th>
            <th>Runs</th>
            <th>Last run</th>
            <th>Retention</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {loading ? (
            <tr>
              <td colSpan={7} className="admin-muted">Loading sources…</td>
            </tr>
          ) : sources.length === 0 ? (
            <tr>
              <td colSpan={7} className="admin-muted">{EMPTY_TEXT}</td>
            </tr>
          ) : filtered.length === 0 ? (
            <tr>
              <td colSpan={7} className="admin-muted">No sources match the search.</td>
            </tr>
          ) : (
            pageItems.map((row) => {
              const key = sourceRowKey(row)
              const isEditing = editing === key
              return (
                <tr key={key}>
                  <td><code>{row.name}</code></td>
                  <td>
                    {isEditing ? (
                      <input
                        className="admin-inp"
                        aria-label={`Display name for ${row.name}`}
                        value={draft.displayName}
                        maxLength={100}
                        autoFocus
                        placeholder={row.name}
                        onChange={(e) => setDraft((d) => ({ ...d, displayName: e.target.value }))}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') void save(row)
                          if (e.key === 'Escape') setEditing(null)
                        }}
                      />
                    ) : (
                      row.displayName ?? <span className="admin-muted">—</span>
                    )}
                  </td>
                  <td title={row.projectName}>
                    {row.projectKey} <span className="admin-muted">{row.projectName}</span>
                  </td>
                  <td>{row.runCount}</td>
                  <td title={row.lastRunAt ? formatAuditTimestampTitle(row.lastRunAt) : undefined}>
                    {row.lastRunAt ? formatAuditTimestamp(row.lastRunAt) : '—'}
                  </td>
                  <td>
                    {isEditing ? (
                      <select
                        className="admin-select"
                        aria-label={`Retention for ${row.name}`}
                        value={draft.retention}
                        onChange={(e) => setDraft((d) => ({ ...d, retention: e.target.value as AutomationSourceRetention }))}
                      >
                        <option value="inherit">{inheritLabel}</option>
                        {AUTOMATION_RETENTION_OPTIONS.map((option) => (
                          <option key={option.value} value={option.value}>
                            {option.value === 'off' ? 'Off (keep)' : option.label}
                          </option>
                        ))}
                      </select>
                    ) : row.retention === 'inherit' ? (
                      inheritLabel
                    ) : (
                      automationRetentionLabel(row.retention)
                    )}
                  </td>
                  <td>
                    {isEditing ? (
                      <span className="admin-inline-actions" style={{ marginTop: 0 }}>
                        <button type="button" className="btn btn-p admin-btn-fit" disabled={saving} onClick={() => void save(row)}>
                          {saving ? 'Saving…' : 'Save'}
                        </button>
                        <button type="button" className="btn admin-btn-fit" disabled={saving} onClick={() => setEditing(null)}>
                          Cancel
                        </button>
                      </span>
                    ) : (
                      <span className="admin-row-actions">
                        <button
                          type="button"
                          className="admin-icon-btn"
                          title="Edit"
                          aria-label={`Edit ${row.name} in ${row.projectKey}`}
                          disabled={saving}
                          onClick={() => startEdit(row)}
                        >
                          <Pencil size={13} />
                        </button>
                      </span>
                    )}
                  </td>
                </tr>
              )
            })
          )}
        </tbody>
      </AdminTable>
      {pager}
    </AdminSection>
  )
}

function FieldsSection({
  fields,
  loading,
  onSaved,
}: {
  fields: AutomationFieldClient[]
  loading: boolean
  onSaved: (row: AutomationFieldClient) => void
}) {
  const [query, setQuery] = useState('')
  const filtered = useAdminSearch(
    fields,
    query,
    useCallback((f: AutomationFieldClient) => [f.name, f.displayName ?? '', ...f.projects.map((p) => p.key)], []),
  )
  const { pageItems, pager, resetPage } = usePaged(filtered)
  const [editing, setEditing] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function save(row: AutomationFieldClient) {
    setSaving(true)
    setError(null)
    try {
      onSaved(await saveAutomationField({ name: row.name, displayName: draft.trim() || null }))
      setEditing(null)
    } catch (err) {
      setError(errorText(err, 'Could not save the field.'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <AdminSection icon={<List size={16} />} title="Fields">
      <AdminToolbar
        left={null}
        right={
          <AdminSearchInput
            value={query}
            onChange={(v) => {
              setQuery(v)
              resetPage()
            }}
            placeholder="Search name, display name or project"
          />
        }
      />
      {error ? <div className="admin-form-error" role="alert" style={{ marginBottom: 8 }}>{error}</div> : null}
      <AdminTable>
        <thead>
          <tr>
            <th>Name</th>
            <th>Display name</th>
            <th>Projects</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {loading ? (
            <tr>
              <td colSpan={4} className="admin-muted">Loading fields…</td>
            </tr>
          ) : fields.length === 0 ? (
            <tr>
              <td colSpan={4} className="admin-muted">{EMPTY_FIELDS_TEXT}</td>
            </tr>
          ) : filtered.length === 0 ? (
            <tr>
              <td colSpan={4} className="admin-muted">No fields match the search.</td>
            </tr>
          ) : (
            pageItems.map((row) => {
              const isEditing = editing === row.name
              const keys = row.projects.map((p) => p.key)
              const more = keys.length - PROJECT_KEYS_SHOWN
              return (
                <tr key={row.name}>
                  <td><code>{row.name}</code></td>
                  <td>
                    {isEditing ? (
                      <input
                        className="admin-inp"
                        aria-label={`Display name for ${row.name}`}
                        value={draft}
                        maxLength={100}
                        autoFocus
                        placeholder={row.name}
                        onChange={(e) => setDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') void save(row)
                          if (e.key === 'Escape') setEditing(null)
                        }}
                      />
                    ) : (
                      row.displayName ?? <span className="admin-muted">—</span>
                    )}
                  </td>
                  <td title={keys.join(', ')}>
                    {keys.length === 0 ? (
                      <span className="admin-muted">—</span>
                    ) : (
                      <>
                        {keys.slice(0, PROJECT_KEYS_SHOWN).join(', ')}
                        {more > 0 ? <span className="admin-muted"> +{more} more</span> : null}
                      </>
                    )}
                  </td>
                  <td>
                    {isEditing ? (
                      <span className="admin-inline-actions" style={{ marginTop: 0 }}>
                        <button type="button" className="btn btn-p admin-btn-fit" disabled={saving} onClick={() => void save(row)}>
                          {saving ? 'Saving…' : 'Save'}
                        </button>
                        <button type="button" className="btn admin-btn-fit" disabled={saving} onClick={() => setEditing(null)}>
                          Cancel
                        </button>
                      </span>
                    ) : (
                      <span className="admin-row-actions">
                        <button
                          type="button"
                          className="admin-icon-btn"
                          title="Edit"
                          aria-label={`Edit ${row.name}`}
                          disabled={saving}
                          onClick={() => {
                            setEditing(row.name)
                            setDraft(row.displayName ?? '')
                            setError(null)
                          }}
                        >
                          <Pencil size={13} />
                        </button>
                      </span>
                    )}
                  </td>
                </tr>
              )
            })
          )}
        </tbody>
      </AdminTable>
      {pager}
    </AdminSection>
  )
}
