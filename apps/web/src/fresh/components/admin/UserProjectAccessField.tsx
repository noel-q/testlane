'use client'

import { useMemo, useState } from 'react'

/**
 * The project-access checkboxes of Admin › Users, shared by Invite and Edit (BUG-202) so the
 * picker can be swapped in one place (WI-112).
 *
 * WI-112: with All projects off, a search box (name or key, case-insensitive) above a scrolling
 * list of "<name> (<KEY>)" sorted by name, and "<n> selected" under it. Ticks are kept by key,
 * so they survive filtering.
 */

export const ADMIN_PROJECT_ACCESS_NOTE =
  "Administrators can open every project in the organisation; project memberships don't apply."

export function UserProjectAccessField({
  allProjects,
  projectAccess,
  projectKeys,
  projectNames,
  onAllProjects,
  onToggleProject,
  projectRoleByKey,
  adminNote = false,
  disabled = false,
}: {
  allProjects: boolean
  /** Ticked project keys (ignored while `allProjects`). */
  projectAccess: string[]
  projectKeys: string[]
  /** Project names by key (WI-112); a key without one shows the key alone. */
  projectNames?: ReadonlyMap<string, string>
  onAllProjects: (v: boolean) => void
  onToggleProject: (key: string) => void
  /** Edit only: each current membership's project role, shown muted beside a ticked project. */
  projectRoleByKey?: ReadonlyMap<string, string>
  /** The role is Administrator or above: a note replaces the checkboxes. */
  adminNote?: boolean
  disabled?: boolean
}) {
  const [query, setQuery] = useState('')
  const rows = useMemo(
    () =>
      projectKeys
        .map((key) => ({ key, name: projectNames?.get(key) ?? key }))
        .sort((a, b) => a.name.localeCompare(b.name) || a.key.localeCompare(b.key)),
    [projectKeys, projectNames],
  )
  const needle = query.trim().toLowerCase()
  const shown = needle
    ? rows.filter((r) => r.name.toLowerCase().includes(needle) || r.key.toLowerCase().includes(needle))
    : rows
  const selectedCount = projectAccess.filter((key) => projectKeys.includes(key)).length

  return (
    <div className="form-field">
      <label>Project access</label>
      {adminNote ? (
        <p className="admin-muted" style={{ fontSize: 12, lineHeight: 1.5, margin: 0 }}>
          {ADMIN_PROJECT_ACCESS_NOTE}
        </p>
      ) : (
        <>
          <label className="admin-check-row">
            <input
              type="checkbox"
              checked={allProjects}
              disabled={disabled}
              onChange={(e) => onAllProjects(e.target.checked)}
            />
            All projects
          </label>
          {!allProjects ? (
            <div className="admin-project-picker">
              <input
                className="admin-inp"
                type="search"
                aria-label="Search projects"
                placeholder="Search projects by name or key"
                value={query}
                disabled={disabled}
                onChange={(e) => setQuery(e.target.value)}
              />
              <div className="admin-project-picker-list" role="group" aria-label="Projects">
                {shown.length === 0 ? (
                  <div className="admin-muted" style={{ fontSize: 12, padding: '6px 8px' }}>No projects match.</div>
                ) : (
                  shown.map(({ key, name }) => {
                    const ticked = projectAccess.includes(key)
                    const projectRole = ticked ? projectRoleByKey?.get(key) : undefined
                    return (
                      <label key={key} className="admin-check-row">
                        <input
                          type="checkbox"
                          checked={ticked}
                          disabled={disabled}
                          onChange={() => onToggleProject(key)}
                        />
                        {name === key ? key : `${name} (${key})`}
                        {projectRole ? <span className="admin-muted" style={{ fontSize: 'inherit', textTransform: 'none' }}>· {projectRole}</span> : null}
                      </label>
                    )
                  })
                )}
              </div>
              <div className="admin-muted" style={{ fontSize: 12 }}>{selectedCount} selected</div>
            </div>
          ) : null}
        </>
      )}
    </div>
  )
}
