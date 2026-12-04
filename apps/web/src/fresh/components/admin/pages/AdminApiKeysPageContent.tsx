'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  createRealApiKey,
  fetchMe,
  fetchRealApiKeys,
  revokeRealApiKey,
  type RealApiKey,
  type RealMe,
} from '@/lib/testlane/admin-api-key-client'
import { fetchRealRoles } from '@/lib/testlane/admin-role-client'
import { BUILTIN_ROLE_LEVELS } from '@/fresh/data/rbac'
import { fetchRealProjects, TestlaneApiError, type RealProject } from '@/lib/testlane/project-client'
import { fetchRealUsers, type RealUser } from '@/lib/testlane/user-client'
import { isDirtyValue, useGuardedClose, useUnsavedGuard } from '@/fresh/components/UnsavedChangesGuard'
import { ConfirmDialog } from '../../ConfirmDialog'
import {
  API_KEY_STATUS_CLASS as STATUS_CLASS,
  API_KEY_STATUS_LABEL as STATUS_LABEL,
  ApiKeyRevealDialog,
  formatApiKeyDay as formatDay,
} from '../ApiKeyRevealDialog'
import {
  apiKeyAccessCell,
  apiKeyRevealAccessLine,
  ApiKeyAccessField,
  ApiKeyProjectsField,
  apiKeyScopeBody,
  EMPTY_API_KEY_SCOPE,
  type ApiKeyProjectOption,
} from '../ApiKeyScopeFields'
import { AdminPageShell } from '../AdminPageShell'
import {
  AdminModal,
  AdminRowMenu,
  AdminRowMenuButton,
  AdminSearchInput,
  AdminTable,
  AdminToolbar,
  formatRelativeTimestamp,
  formatTodayKey,
  useAdminRowMenu,
} from '../admin-ui'

const ADMINISTRATOR_LEVEL = BUILTIN_ROLE_LEVELS.Administrator
const CREATE_KEY_GUARD_ID = 'admin-api-key-create'

function errorText(err: unknown, fallback: string): string {
  return err instanceof TestlaneApiError ? err.message : fallback
}

/**
 * WI-98 (R9): API tokens. Org admins create a token that acts as themselves or a user
 * they can manage (a Super Admin: anyone in the org), see it once, and revoke it.
 * WI-188: each key also gets an access level and, optionally, a list of projects the
 * Acts as user can reach; the list shows both. Direct fetches; nothing is kept in
 * FreshProvider or `testlane-demo-v2`.
 */
export function AdminApiKeysPageContent() {
  const [keys, setKeys] = useState<RealApiKey[]>([])
  const [users, setUsers] = useState<RealUser[]>([])
  const [roleLevels, setRoleLevels] = useState<Map<string, number>>(new Map())
  const [me, setMe] = useState<RealMe | null>(null)
  const [projects, setProjects] = useState<RealProject[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [search, setSearch] = useState('')
  const rowMenu = useAdminRowMenu()

  const [createOpen, setCreateOpen] = useState(false)
  const [form, setForm] = useState({ name: '', userId: '', expires: '', scope: EMPTY_API_KEY_SCOPE })
  // WI-147: the values the dialog opened with; an untouched dialog closes without asking.
  const initialFormRef = useRef(form)
  const [formError, setFormError] = useState<string | null>(null)
  const [projectError, setProjectError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [revealed, setRevealed] = useState<{ token: string; actsAs: string; expiresAt: string | null; accessLine: string } | null>(null)
  const [revokeTarget, setRevokeTarget] = useState<RealApiKey | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setLoadError(null)
    try {
      const [apiKeys, realUsers, roles, actor, orgProjects] = await Promise.all([
        fetchRealApiKeys(),
        fetchRealUsers(),
        fetchRealRoles(),
        fetchMe(),
        fetchRealProjects(),
      ])
      setKeys(apiKeys)
      setProjects(orgProjects)
      setUsers(realUsers)
      setRoleLevels(new Map(roles.map((r) => [r.id, r.level])))
      setMe(actor)
    } catch (err) {
      setLoadError(errorText(err, "Couldn't load API keys."))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const userName = useCallback(
    (id: string | null) => (id ? (users.find((u) => u.id === id)?.name ?? 'Unknown user') : '—'),
    [users],
  )

  /**
   * "Acts as": the actor first, then every active user they can manage (level at or below theirs).
   * An administrator or above only for a strictly higher actor (BUG-270: a token acting as a peer).
   */
  const actsAsOptions = useMemo(() => {
    if (!me) return []
    const manageable = users.filter((u) => {
      if (!u.isActive || u.id === me.id) return false
      const level = roleLevels.get(u.roleDefinitionId)
      if (level === undefined || level < me.roleLevel) return false
      return level > ADMINISTRATOR_LEVEL || me.roleLevel < level
    })
    manageable.sort((a, b) => a.name.localeCompare(b.name))
    return [{ id: me.id, label: `${me.name} (you)` }, ...manageable.map((u) => ({ id: u.id, label: u.name }))]
  }, [me, users, roleLevels])

  /** WI-188: every org project the admin sees, by id, for naming a key's projects. */
  const projectKeyById = useMemo(() => new Map(projects.map((p) => [p.id, p.slug.toUpperCase()])), [projects])

  /**
   * WI-188: the projects the Acts as user can reach, for the Projects picker: every active org project for
   * an org admin, their memberships for anyone else. It follows the Acts as select.
   */
  const projectOptions = useMemo((): ApiKeyProjectOption[] => {
    if (!me || !form.userId) return []
    const active = projects.filter((p) => p.status === 'active')
    const target = form.userId === me.id ? null : users.find((u) => u.id === form.userId)
    const level = target ? roleLevels.get(target.roleDefinitionId) : me.roleLevel
    const reachable =
      level !== undefined && level <= ADMINISTRATOR_LEVEL
        ? active
        : active.filter((p) => (target?.projectRoles ?? []).some((r) => r.projectId === p.id))
    return reachable
      .map((p) => ({ id: p.id, key: p.slug.toUpperCase(), name: p.name }))
      .sort((a, b) => a.key.localeCompare(b.key))
  }, [me, form.userId, projects, users, roleLevels])

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return keys
    return keys.filter((k) =>
      [k.name, k.tokenPrefix, userName(k.userId), userName(k.createdBy), STATUS_LABEL[k.status], apiKeyAccessCell(k, projectKeyById).text].some((v) =>
        v.toLowerCase().includes(q),
      ),
    )
  }, [keys, search, userName, projectKeyById])

  useUnsavedGuard({
    id: CREATE_KEY_GUARD_ID,
    label: 'Create API key',
    dirty: createOpen && isDirtyValue(form, initialFormRef.current),
  })
  const closeCreate = useCallback(() => setCreateOpen(false), [])
  const guardedCloseCreate = useGuardedClose(closeCreate, CREATE_KEY_GUARD_ID)

  function openCreate() {
    const opening = { name: `api-key-${formatTodayKey()}`, userId: me?.id ?? '', expires: '', scope: EMPTY_API_KEY_SCOPE }
    initialFormRef.current = opening
    setForm(opening)
    setFormError(null)
    setProjectError(null)
    setCreateOpen(true)
  }

  async function submitCreate() {
    if (!form.name.trim()) {
      setFormError('Give the key a name.')
      return
    }
    if (form.scope.limited && form.scope.projectIds.length === 0) {
      setProjectError('Choose at least one project, or All projects the user can reach.')
      return
    }
    setBusy(true)
    setFormError(null)
    setProjectError(null)
    try {
      // The chosen day, through its end in the viewer's time zone.
      const expiresAt = form.expires ? new Date(`${form.expires}T23:59:59`).toISOString() : null
      const created = await createRealApiKey({ name: form.name.trim(), userId: form.userId, expiresAt, ...apiKeyScopeBody(form.scope) })
      setCreateOpen(false)
      setRevealed({
        token: created.token,
        actsAs: userName(created.userId),
        expiresAt: created.expiresAt,
        accessLine: apiKeyRevealAccessLine(created, projectKeyById),
      })
      const { token: _token, ...summary } = created
      setKeys((prev) => [summary, ...prev])
    } catch (err) {
      if (err instanceof TestlaneApiError && err.code === 'API_KEY_PROJECT_NOT_ACCESSIBLE') setProjectError(err.message)
      else setFormError(errorText(err, "Couldn't create the API key."))
    } finally {
      setBusy(false)
    }
  }

  async function confirmRevoke() {
    const target = revokeTarget
    setRevokeTarget(null)
    if (!target) return
    setActionError(null)
    try {
      const updated = await revokeRealApiKey(target.id)
      setKeys((prev) => prev.map((k) => (k.id === updated.id ? updated : k)))
    } catch (err) {
      setActionError(errorText(err, "Couldn't revoke the API key."))
    }
  }

  const menuKey = rowMenu.menu ? keys.find((k) => k.id === rowMenu.menu?.id) : undefined

  return (
    <AdminPageShell title="API Keys">
      <p className="admin-page-desc">
        API keys call Testlane as the user they act as, with that user&apos;s role. The full key is shown once, when it is created.
      </p>
      {loadError ? <div className="admin-form-error">{loadError}</div> : null}
      {actionError ? <div className="admin-form-error">{actionError}</div> : null}
      <AdminToolbar
        left={
          <button type="button" className="btn btn-p" onClick={openCreate} disabled={loading || !me}>
            + Create API key
          </button>
        }
        right={<AdminSearchInput value={search} onChange={(v) => { setSearch(v); rowMenu.close() }} placeholder="Search keys" />}
      />
      <AdminTable>
        <thead>
          <tr>
            <th>Name</th>
            <th>Key</th>
            <th>Acts as</th>
            <th>Access</th>
            <th>Created by</th>
            <th>Created</th>
            <th>Expires</th>
            <th>Last used</th>
            <th>Status</th>
            <th>Actions</th>
          </tr>
        </thead>
        <tbody>
          {loading ? (
            <tr><td colSpan={10} className="admin-muted">Loading API keys…</td></tr>
          ) : filtered.length === 0 ? (
            <tr><td colSpan={10} className="admin-muted">{keys.length === 0 ? 'No API keys.' : 'No API keys match the search.'}</td></tr>
          ) : (
            filtered.map((k) => {
              const access = apiKeyAccessCell(k, projectKeyById)
              return (
              <tr key={k.id}>
                <td>{k.name}</td>
                <td style={{ fontFamily: 'var(--mono)', fontSize: 11 }}>{k.tokenPrefix}…</td>
                <td>{userName(k.userId)}</td>
                <td title={access.title}>{access.text}</td>
                <td>{userName(k.createdBy)}</td>
                <td>{formatDay(k.createdAt)}</td>
                <td>{formatDay(k.expiresAt)}</td>
                <td>{k.lastUsedAt ? formatRelativeTimestamp(new Date(k.lastUsedAt).getTime()) : '—'}</td>
                <td><span className={STATUS_CLASS[k.status]}>{STATUS_LABEL[k.status]}</span></td>
                <td style={{ width: 28, textAlign: 'center' }} onClick={(e) => e.stopPropagation()}>
                  <AdminRowMenuButton label={`Actions for ${k.name}`} onClick={(e) => rowMenu.toggle(k.id, e)} />
                </td>
              </tr>
              )
            })
          )}
        </tbody>
      </AdminTable>
      {!loading ? <div className="admin-muted" style={{ fontSize: 12, marginTop: 8 }}>{filtered.length} result{filtered.length === 1 ? '' : 's'}</div> : null}

      <AdminRowMenu menu={rowMenu.menu} onClose={rowMenu.close}>
        <button
          type="button"
          className="ctx-item"
          disabled={!menuKey || menuKey.status !== 'active'}
          title={menuKey && menuKey.status !== 'active' ? `This key is already ${STATUS_LABEL[menuKey.status].toLowerCase()}.` : undefined}
          onClick={() => {
            rowMenu.close()
            if (menuKey) setRevokeTarget(menuKey)
          }}
        >
          <i className="ti ti-ban" /> Revoke
        </button>
      </AdminRowMenu>

      <AdminModal
        open={createOpen}
        title="Create API key"
        onClose={guardedCloseCreate}
        footer={
          <>
            <button type="button" className="btn" onClick={guardedCloseCreate}>Cancel</button>
            <button type="button" className="btn btn-p" onClick={() => void submitCreate()} disabled={busy}>Create</button>
          </>
        }
      >
        <div className="admin-select-field">
          <span className="admin-select-lbl">Name</span>
          <input
            className="admin-inp"
            aria-label="Name"
            value={form.name}
            onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
          />
        </div>
        <ApiKeyAccessField value={form.scope} onChange={(scope) => setForm((f) => ({ ...f, scope }))} />
        <div className="admin-select-field">
          <span className="admin-select-lbl">Acts as</span>
          <select
            className="admin-select"
            aria-label="Acts as"
            value={form.userId}
            onChange={(e) => {
              // WI-188: the project list follows the Acts as user, so a change starts it again.
              const userId = e.target.value
              setForm((f) => ({ ...f, userId, scope: { ...f.scope, projectIds: [] } }))
              setProjectError(null)
            }}
          >
            {actsAsOptions.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
          </select>
          <span className="admin-muted" style={{ fontSize: 11.5 }}>
            Requests with this key run as this user, with their role. You can pick yourself or any active user you can manage.
          </span>
        </div>
        <ApiKeyProjectsField
          value={form.scope}
          onChange={(scope) => {
            setForm((f) => ({ ...f, scope }))
            setProjectError(null)
          }}
          projects={projectOptions}
          projectError={projectError}
        />
        <div className="admin-select-field">
          <span className="admin-select-lbl">Expires</span>
          <input
            className="admin-inp"
            type="date"
            aria-label="Expires"
            value={form.expires}
            onChange={(e) => setForm((f) => ({ ...f, expires: e.target.value }))}
          />
          <span className="admin-muted" style={{ fontSize: 11.5 }}>Optional. Leave empty and the key works until it is revoked.</span>
        </div>
        {formError ? <div className="admin-form-error">{formError}</div> : null}
      </AdminModal>

      <ApiKeyRevealDialog
        token={revealed?.token ?? null}
        actsAs={revealed?.actsAs ?? ''}
        expiresAt={revealed?.expiresAt ?? null}
        accessLine={revealed?.accessLine}
        onClose={() => setRevealed(null)}
      />

      <ConfirmDialog
        open={revokeTarget != null}
        title="Revoke API key"
        severity="danger"
        icon="ti-ban"
        message={`Revoke "${revokeTarget?.name ?? ''}"? Requests that use it will fail from now on. This can't be undone; create a new key if one is still needed.`}
        confirmLabel="Revoke"
        onConfirm={() => void confirmRevoke()}
        onCancel={() => setRevokeTarget(null)}
      />
    </AdminPageShell>
  )
}
