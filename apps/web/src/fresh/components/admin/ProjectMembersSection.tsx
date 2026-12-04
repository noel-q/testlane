'use client'

import Link from 'next/link'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { ConfirmDialog } from '@/fresh/components/ConfirmDialog'
import { UserNameDisplay } from '@/fresh/components/UserNameDisplay'
import { UserAvatar } from '@/fresh/components/UserAvatar'
import {
  assignRealProjectRole,
  fetchProjectMembersForManagement,
  TestlaneApiError,
  searchProjectMemberCandidates,
  unassignRealProjectRole,
  type AssignableProjectRole,
  type ManagedProjectMember,
  type ProjectMemberCandidate,
  type ProjectMembersForManagement,
} from '@/lib/testlane/project-client'
import { invalidateUserDirectory } from '@/lib/testlane/user-directory'
import { AdminSearchInput, AdminTable, useSavedFeedback } from './admin-ui'

const ABOVE_YOUR_ROLE = 'Above your role: an Administrator changes this in User Management'
/** BUG-510: why Add member is greyed out when the server offers no role this user may give. */
const NO_GRANTABLE_ROLE = "Your role can't give any project role here. An Administrator adds members in User Management."
const LAST_MANAGER =
  "You're the only member who can manage this project. Give someone else a role that can edit the project first."
const SEARCH_DEBOUNCE_MS = 250

type LoadState = 'loading' | 'ready' | 'forbidden' | 'error'

/** A change that needs a yes first: removing someone, or giving up your own access. */
type PendingConfirm =
  | { kind: 'remove'; member: ManagedProjectMember }
  | { kind: 'self-role'; member: ManagedProjectMember; role: AssignableProjectRole }

function errorMessage(err: unknown): string {
  return err instanceof TestlaneApiError ? err.message : "Couldn't save the change. Try again."
}

/**
 * WI-126: the Members tab on Project settings (`/:projectKey/settings`), for anyone with Edit
 * projects on the project. Everything goes through the project endpoints; the page only hides or
 * disables what the server would refuse, and shows the server's message when it refuses anyway.
 * Nothing here goes into FreshProvider state or localStorage.
 */
export function ProjectMembersSection({
  projectId,
  projectName,
  isOrgAdmin,
}: {
  projectId: string
  projectName: string
  /** Administrators and Super Admins reach every project without a role, so stepping down costs them nothing. */
  isOrgAdmin: boolean
}) {
  const [data, setData] = useState<ProjectMembersForManagement | null>(null)
  const [loadState, setLoadState] = useState<LoadState>('loading')
  const [error, setError] = useState<string | null>(null)
  const [search, setSearch] = useState('')
  const [busy, setBusy] = useState(false)
  const [adding, setAdding] = useState(false)
  const [confirm, setConfirm] = useState<PendingConfirm | null>(null)
  const { saved, showSaved } = useSavedFeedback()

  const load = useCallback(async () => {
    try {
      const next = await fetchProjectMembersForManagement(projectId)
      setData(next)
      setLoadState('ready')
    } catch (err) {
      if (err instanceof TestlaneApiError && err.code === 'INSUFFICIENT_PERMISSIONS') setLoadState('forbidden')
      else {
        setLoadState('error')
        setError(errorMessage(err))
      }
    }
  }, [projectId])

  useEffect(() => {
    setLoadState('loading')
    setData(null)
    void load()
  }, [load])

  /** Run one write; on success the roster caches drop and, when you gave up your own access, the app reloads. */
  async function write(run: () => Promise<void>, options: { leavesProject?: boolean } = {}): Promise<boolean> {
    setBusy(true)
    setError(null)
    try {
      await run()
      invalidateUserDirectory(projectId)
      if (options.leavesProject) {
        // The project or its settings are no longer yours: start again from the project list.
        window.location.assign('/')
        return true
      }
      showSaved()
      return true
    } catch (err) {
      setError(errorMessage(err))
      return false
    } finally {
      // The list never shows a change that didn't happen.
      await load()
      setBusy(false)
    }
  }

  const members = data?.members ?? []
  const assignableById = useMemo(
    () => new Map((data?.assignableRoles ?? []).map((r) => [r.id, r])),
    [data],
  )
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return members
    return members.filter((m) => m.name.toLowerCase().includes(q) || m.email.toLowerCase().includes(q))
  }, [members, search])

  if (loadState === 'loading') {
    return <p className="admin-muted">Loading members…</p>
  }
  if (loadState === 'forbidden') {
    return (
      <div className="empty-state on">
        <div className="empty-card">
          <i className="ti ti-lock" />
          <div className="empty-title">You don&apos;t have access to this project&apos;s settings.</div>
        </div>
      </div>
    )
  }
  if (!data) {
    return error ? <div className="admin-form-error" role="alert">{error}</div> : null
  }

  const lastManager = data.actorIsLastManager

  function changeRole(member: ManagedProjectMember, roleId: string) {
    const role = assignableById.get(roleId)
    if (!role || roleId === member.roleDefinitionId) return
    if (member.isSelf && !isOrgAdmin && !role.keepsActorManaging) {
      setConfirm({ kind: 'self-role', member, role })
      return
    }
    void write(() => assignRealProjectRole(projectId, { userId: member.id, roleDefinitionId: roleId }))
  }

  async function confirmPending() {
    const pending = confirm
    setConfirm(null)
    if (!pending) return
    const leavesProject = pending.member.isSelf && !isOrgAdmin
    if (pending.kind === 'remove') {
      await write(() => unassignRealProjectRole(projectId, pending.member.id), { leavesProject })
    } else {
      await write(
        () => assignRealProjectRole(projectId, { userId: pending.member.id, roleDefinitionId: pending.role.id }),
        { leavesProject },
      )
    }
  }

  return (
    <div className="pm-section">
      {isOrgAdmin ? (
        <p className="admin-muted pm-org-note">
          Organisation roles and access to several projects at once are set in{' '}
          <Link href="/admin/users">Admin › User Management</Link>.
        </p>
      ) : null}
      {error ? <div className="admin-form-error pm-error" role="alert">{error}</div> : null}

      <div className="pm-toolbar">
        <AdminSearchInput value={search} onChange={setSearch} placeholder="Search members" />
        {saved ? <span className="admin-saved">Saved</span> : null}
        <button
          type="button"
          className="btn btn-p pm-add-btn"
          onClick={() => setAdding(true)}
          disabled={adding || data.assignableRoles.length === 0}
          title={!adding && data.assignableRoles.length === 0 ? NO_GRANTABLE_ROLE : undefined}
        >
          Add member
        </button>
      </div>

      {adding ? (
        <AddMemberForm
          projectId={projectId}
          roles={data.assignableRoles}
          busy={busy}
          onCancel={() => setAdding(false)}
          onAdd={async (userId, roleDefinitionId) => {
            const ok = await write(() => assignRealProjectRole(projectId, { userId, roleDefinitionId }))
            if (ok) setAdding(false)
          }}
        />
      ) : null}

      <AdminTable>
        <thead>
          <tr>
            <th>Name</th>
            <th>Email</th>
            <th style={{ width: 220 }}>Project role</th>
            <th style={{ width: 96 }} aria-label="Actions" />
          </tr>
        </thead>
        <tbody>
          {filtered.length === 0 ? (
            <tr>
              <td colSpan={4} className="admin-muted" style={{ textAlign: 'center', padding: '18px 0' }}>
                {members.length === 0 ? 'No members yet.' : 'No members match.'}
              </td>
            </tr>
          ) : filtered.map((member) => {
            const editable = member.manageable && assignableById.has(member.roleDefinitionId)
            const ownLastManager = member.isSelf && lastManager
            const roleOptions = data.assignableRoles.filter(
              (r) => !ownLastManager || r.keepsActorManaging || r.id === member.roleDefinitionId,
            )
            return (
              <tr key={member.id} className={member.isActive ? undefined : 'pm-row-disabled'} data-member-id={member.id}>
                <td>
                  <UserAvatar name={member.name} avatarUrl={member.avatarUrl} size={24} className="user-avatar-list" />
                  <UserNameDisplay name={member.name} inactive={!member.isActive} />
                  {member.isSelf ? <span className="admin-badge admin-badge-default pm-you">You</span> : null}
                  {!member.isActive ? <span className="admin-status-disabled pm-disabled">Disabled</span> : null}
                </td>
                <td>{member.email}</td>
                <td>
                  {editable ? (
                    <select
                      className="admin-select pm-role-select"
                      value={member.roleDefinitionId}
                      disabled={busy}
                      aria-label={`Project role for ${member.name}`}
                      title={ownLastManager ? LAST_MANAGER : undefined}
                      onChange={(e) => changeRole(member, e.target.value)}
                    >
                      {roleOptions.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
                    </select>
                  ) : (
                    <span title={ABOVE_YOUR_ROLE}>{member.roleName}</span>
                  )}
                </td>
                <td style={{ textAlign: 'right' }}>
                  {editable ? (
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={busy || ownLastManager}
                      title={ownLastManager ? LAST_MANAGER : undefined}
                      onClick={() => setConfirm({ kind: 'remove', member })}
                    >
                      Remove
                    </button>
                  ) : null}
                </td>
              </tr>
            )
          })}
        </tbody>
      </AdminTable>

      <ConfirmDialog
        open={confirm !== null}
        title={
          confirm?.kind === 'self-role'
            ? `Change your role to ${confirm.role.name}?`
            : confirm?.member.isSelf
              ? `Leave ${projectName}?`
              : 'Remove member'
        }
        message={
          confirm === null ? null : confirm.kind === 'self-role' ? (
            <p>You&apos;ll lose access to this project&apos;s settings.</p>
          ) : confirm.member.isSelf && !isOrgAdmin ? (
            <p>Remove yourself from {projectName}? You&apos;ll lose access to this project.</p>
          ) : (
            <p>
              Remove {confirm.member.name} from {projectName}? They lose access to this project unless they&apos;re an
              Administrator.
            </p>
          )
        }
        confirmLabel={confirm?.kind === 'self-role' ? 'Change role' : 'Remove'}
        severity={confirm?.kind === 'self-role' ? 'warning' : 'danger'}
        onConfirm={() => void confirmPending()}
        onCancel={() => setConfirm(null)}
      />
    </div>
  )
}

/** Add member: a server-side user search (an accessible combobox), a role and Add. */
function AddMemberForm({
  projectId,
  roles,
  busy,
  onAdd,
  onCancel,
}: {
  projectId: string
  roles: AssignableProjectRole[]
  busy: boolean
  onAdd: (userId: string, roleDefinitionId: string) => Promise<void>
  onCancel: () => void
}) {
  const listId = useId()
  const [query, setQuery] = useState('')
  const [open, setOpen] = useState(true)
  const [results, setResults] = useState<ProjectMemberCandidate[]>([])
  const [searching, setSearching] = useState(false)
  const [searchError, setSearchError] = useState<string | null>(null)
  const [highlight, setHighlight] = useState(0)
  const [picked, setPicked] = useState<ProjectMemberCandidate | null>(null)
  const [roleId, setRoleId] = useState(() => (roles.find((r) => r.name === 'Editor') ?? roles[0])?.id ?? '')
  const inputRef = useRef<HTMLInputElement>(null)
  const requestSeq = useRef(0)

  useEffect(() => {
    inputRef.current?.focus()
  }, [])

  useEffect(() => {
    if (picked) return
    const seq = ++requestSeq.current
    setSearching(true)
    const timer = window.setTimeout(() => {
      void searchProjectMemberCandidates(projectId, query.trim())
        .then((users) => {
          if (seq !== requestSeq.current) return
          setResults(users)
          setHighlight(0)
          setSearchError(null)
        })
        .catch((err) => {
          if (seq !== requestSeq.current) return
          setResults([])
          setSearchError(errorMessage(err))
        })
        .finally(() => {
          if (seq === requestSeq.current) setSearching(false)
        })
    }, SEARCH_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [projectId, query, picked])

  function pick(user: ProjectMemberCandidate) {
    setPicked(user)
    setQuery(`${user.name} (${user.email})`)
    setOpen(false)
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      if (!open) setOpen(true)
      else setHighlight((h) => Math.min(h + 1, Math.max(results.length - 1, 0)))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setHighlight((h) => Math.max(h - 1, 0))
    } else if (e.key === 'Enter') {
      e.preventDefault()
      const user = open ? results[highlight] : undefined
      if (user) pick(user)
    } else if (e.key === 'Escape') {
      if (open) {
        e.preventDefault()
        setOpen(false)
      }
    }
  }

  const showList = open && !picked
  const activeId = showList && results[highlight] ? `${listId}-opt-${results[highlight].id}` : undefined

  return (
    <div className="pm-add-form">
      <div className="pm-add-fields">
        <div className="pm-combobox">
          <label className="admin-field-lbl" htmlFor={`${listId}-input`}>User</label>
          <input
            ref={inputRef}
            id={`${listId}-input`}
            className="admin-inp"
            role="combobox"
            aria-expanded={showList}
            aria-controls={`${listId}-list`}
            aria-autocomplete="list"
            aria-activedescendant={activeId}
            autoComplete="off"
            placeholder="Search by name or email"
            value={query}
            onChange={(e) => {
              setPicked(null)
              setQuery(e.target.value)
              setOpen(true)
            }}
            onFocus={() => {
              if (!picked) setOpen(true)
            }}
            onKeyDown={onKeyDown}
          />
          {showList ? (
            <ul className="pm-options" role="listbox" id={`${listId}-list`} aria-label="Matching users">
              {results.map((u, i) => (
                <li
                  key={u.id}
                  id={`${listId}-opt-${u.id}`}
                  role="option"
                  aria-selected={i === highlight}
                  className={`pm-option${i === highlight ? ' on' : ''}`}
                  onMouseDown={(e) => e.preventDefault()}
                  onMouseEnter={() => setHighlight(i)}
                  onClick={() => pick(u)}
                >
                  <span className="pm-option-name">{u.name}</span>
                  <span className="pm-option-email">{u.email}</span>
                </li>
              ))}
              {!searching && results.length === 0 ? (
                <li className="pm-option-empty" role="presentation">
                  {searchError ?? 'No matching users in this organisation.'}
                </li>
              ) : null}
            </ul>
          ) : null}
        </div>
        <div className="pm-add-role">
          <label className="admin-field-lbl" htmlFor={`${listId}-role`}>Project role</label>
          <select
            id={`${listId}-role`}
            className="admin-select"
            value={roleId}
            onChange={(e) => setRoleId(e.target.value)}
          >
            {roles.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
          </select>
        </div>
      </div>
      <div className="pm-add-actions">
        <button type="button" className="btn" onClick={onCancel} disabled={busy}>Cancel</button>
        <button
          type="button"
          className="btn btn-p"
          disabled={busy || !picked || !roleId}
          onClick={() => {
            if (picked && roleId) void onAdd(picked.id, roleId)
          }}
        >
          Add
        </button>
      </div>
    </div>
  )
}
