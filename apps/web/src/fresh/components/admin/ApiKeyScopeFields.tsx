'use client'

import { useState } from 'react'
import type { RealApiKey, RealApiKeyAccess } from '@/lib/testlane/admin-api-key-client'

/**
 * WI-188: what an API key may do and which projects it reaches, in the same words on Admin › API Keys and My Account.
 * The stored values are `write`, `read` and `results`; Full is preselected (today's behaviour, what the Testiny
 * importer needs).
 */
export const API_KEY_ACCESS_OPTIONS: ReadonlyArray<{ value: RealApiKeyAccess; label: string; hint: string }> = [
  { value: 'write', label: 'Full', hint: 'Everything the user can do, except managing keys, passwords and roles.' },
  { value: 'read', label: 'Read only', hint: "Can look, can't change anything." },
  {
    value: 'results',
    label: 'Run results',
    hint: "For CI: can read the project's cases and runs, create runs, add cases to them, record results with comments, files and Jira links, and close runs; nothing else.",
  },
]

export const DEFAULT_API_KEY_ACCESS: RealApiKeyAccess = 'write'

/** A limited key names at most this many projects (the server's limit too). */
export const API_KEY_MAX_PROJECTS = 50

export const API_KEY_ACCESS_LABEL: Record<RealApiKeyAccess, string> = {
  write: 'Full',
  read: 'Read only',
  results: 'Run results',
}

/** A project the key's user can reach, for the picker and for naming a key's projects. */
export type ApiKeyProjectOption = { id: string; key: string; name: string }

function projectKeys(ids: readonly string[], keyById: ReadonlyMap<string, string>): string[] {
  return ids.map((id) => keyById.get(id) ?? 'Removed project').sort((a, b) => a.localeCompare(b))
}

/** The Access cell of a key list: "Run results · 1 project", with the project keys as its title. */
export function apiKeyAccessCell(
  key: Pick<RealApiKey, 'access' | 'projectIds'>,
  keyById: ReadonlyMap<string, string>,
): { text: string; title: string | undefined } {
  const label = API_KEY_ACCESS_LABEL[key.access] ?? API_KEY_ACCESS_LABEL.write
  if (key.projectIds === null) return { text: label, title: undefined }
  const n = key.projectIds.length
  return {
    text: `${label} · ${n} project${n === 1 ? '' : 's'}`,
    title: n === 0 ? 'Its projects were deleted: this key reaches nothing.' : projectKeys(key.projectIds, keyById).join(', '),
  }
}

/** The reveal dialog's line: "Access: Run results; projects: DP" or "…; projects: all". */
export function apiKeyRevealAccessLine(
  key: Pick<RealApiKey, 'access' | 'projectIds'>,
  keyById: ReadonlyMap<string, string>,
): string {
  const projects = key.projectIds === null ? 'all' : projectKeys(key.projectIds, keyById).join(', ') || 'none'
  return `Access: ${API_KEY_ACCESS_LABEL[key.access] ?? API_KEY_ACCESS_LABEL.write}; projects: ${projects}`
}

export type ApiKeyScopeValue = { access: RealApiKeyAccess; limited: boolean; projectIds: string[] }

export const EMPTY_API_KEY_SCOPE: ApiKeyScopeValue = { access: DEFAULT_API_KEY_ACCESS, limited: false, projectIds: [] }

/** What a create call sends: `projectIds` only for a limited key. A limited key with none chosen is the caller's to refuse. */
export function apiKeyScopeBody(value: ApiKeyScopeValue): { access: RealApiKeyAccess; projectIds?: string[] } {
  return value.limited ? { access: value.access, projectIds: value.projectIds } : { access: value.access }
}

/** The Access select of a create-key form, first after Name, with the chosen level's hint under it. */
export function ApiKeyAccessField({
  value,
  onChange,
}: {
  value: ApiKeyScopeValue
  onChange: (next: ApiKeyScopeValue) => void
}) {
  const hint = API_KEY_ACCESS_OPTIONS.find((o) => o.value === value.access)?.hint
  return (
    <div className="admin-select-field">
      <span className="admin-select-lbl">Access</span>
      <select
        className="admin-select"
        aria-label="Access"
        value={value.access}
        onChange={(e) => onChange({ ...value, access: e.target.value as RealApiKeyAccess })}
      >
        {API_KEY_ACCESS_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
      {hint ? <span className="admin-muted" style={{ fontSize: 11.5 }}>{hint}</span> : null}
    </div>
  )
}

/**
 * The Projects choice of a create-key form: all, or only the ticked ones. `projects` are the ones the key's user
 * can reach; `projectError` shows under it (a refused project, or none chosen).
 */
export function ApiKeyProjectsField({
  value,
  onChange,
  projects,
  projectsLoading,
  projectError,
}: {
  value: ApiKeyScopeValue
  onChange: (next: ApiKeyScopeValue) => void
  projects: readonly ApiKeyProjectOption[]
  projectsLoading?: boolean
  projectError?: string | null
}) {
  const [query, setQuery] = useState('')
  const needle = query.trim().toLowerCase()
  const shown = needle
    ? projects.filter((p) => p.name.toLowerCase().includes(needle) || p.key.toLowerCase().includes(needle))
    : projects
  const full = value.projectIds.length >= API_KEY_MAX_PROJECTS

  function toggle(id: string) {
    const ticked = value.projectIds.includes(id)
    onChange({ ...value, projectIds: ticked ? value.projectIds.filter((p) => p !== id) : [...value.projectIds, id] })
  }

  return (
    <>
      <div className="admin-select-field">
        <span className="admin-select-lbl">Projects</span>
        <label className="admin-check-row">
          <input
            type="radio"
            name="api-key-projects"
            aria-label="All projects the user can reach"
            checked={!value.limited}
            onChange={() => onChange({ ...value, limited: false })}
          />
          All projects the user can reach
        </label>
        <label className="admin-check-row">
          <input
            type="radio"
            name="api-key-projects"
            aria-label="Only these projects"
            checked={value.limited}
            onChange={() => onChange({ ...value, limited: true })}
          />
          Only these projects
        </label>
        {value.limited ? (
          <div className="admin-project-picker">
            <input
              className="admin-inp"
              type="search"
              aria-label="Search projects"
              placeholder="Search projects by name or key"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <div className="admin-project-picker-list" role="group" aria-label="Projects">
              {projectsLoading ? (
                <div className="admin-muted" style={{ fontSize: 12, padding: '6px 8px' }}>Loading projects…</div>
              ) : shown.length === 0 ? (
                <div className="admin-muted" style={{ fontSize: 12, padding: '6px 8px' }}>
                  {projects.length === 0 ? "This user can't reach any project." : 'No projects match.'}
                </div>
              ) : (
                shown.map((p) => {
                  const ticked = value.projectIds.includes(p.id)
                  return (
                    <label key={p.id} className="admin-check-row">
                      <input type="checkbox" checked={ticked} disabled={!ticked && full} onChange={() => toggle(p.id)} />
                      {p.name === p.key ? p.key : `${p.name} (${p.key})`}
                    </label>
                  )
                })
              )}
            </div>
            <div className="admin-muted" style={{ fontSize: 12 }}>
              {value.projectIds.length} selected{full ? ` (at most ${API_KEY_MAX_PROJECTS})` : ''}
            </div>
          </div>
        ) : null}
        {projectError ? <div className="admin-form-error" data-field-error="projects">{projectError}</div> : null}
      </div>
    </>
  )
}
