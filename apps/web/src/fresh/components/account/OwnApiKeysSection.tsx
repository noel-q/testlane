'use client'

import { KeyRound } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { isDirtyValue, useGuardedClose, useUnsavedGuard } from '@/fresh/components/UnsavedChangesGuard'
import { useMe } from '@/fresh/hooks/useMe'
import type { RealApiKey } from '@/lib/testlane/admin-api-key-client'
import { createOwnApiKey, fetchOwnApiKeys, revokeOwnApiKey } from '@/lib/testlane/own-api-key-client'
import { fetchRealProjects, TestlaneApiError, type RealProject } from '@/lib/testlane/project-client'
import { ConfirmDialog } from '../ConfirmDialog'
import {
  API_KEY_STATUS_CLASS,
  API_KEY_STATUS_LABEL,
  ApiKeyRevealDialog,
  formatApiKeyDay,
} from '../admin/ApiKeyRevealDialog'
import { AdminModal, AdminSection, AdminTable, formatTodayKey } from '../admin/admin-ui'
import {
  apiKeyAccessCell,
  apiKeyRevealAccessLine,
  ApiKeyAccessField,
  ApiKeyProjectsField,
  apiKeyScopeBody,
  EMPTY_API_KEY_SCOPE,
} from '../admin/ApiKeyScopeFields'

const CREATE_KEY_GUARD_ID = 'own-api-key-create'

function errorText(err: unknown, fallback: string): string {
  return err instanceof TestlaneApiError ? err.message : fallback
}

/**
 * WI-110: My Account › API keys. A user whose org role holds Create own API keys makes keys that
 * act as them, sees each once, and revokes them. Anyone with a key acting as them (an admin may
 * have made one) sees and revokes it too. Hidden until both `/api/me` and the list have answered,
 * so it never flashes for someone who has neither. WI-188: a key also gets an access level and,
 * optionally, a list of the caller's projects; the list shows both.
 */
export function OwnApiKeysSection() {
  const { me } = useMe()
  const [list, setList] = useState<{ rows: RealApiKey[] | null; error: string }>({ rows: null, error: '' })
  const [createOpen, setCreateOpen] = useState(false)
  const [form, setForm] = useState({ name: '', expires: '', scope: EMPTY_API_KEY_SCOPE })
  // WI-147: the values the dialog opened with; an untouched dialog closes without asking.
  const initialFormRef = useRef(form)
  const [formError, setFormError] = useState<string | null>(null)
  const [projectError, setProjectError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [revealed, setRevealed] = useState<{ token: string; expiresAt: string | null; accessLine: string } | null>(null)
  // WI-188: the projects the caller reaches (GET /api/projects), for the picker and for naming a key's projects.
  const [projects, setProjects] = useState<{ rows: RealProject[]; loading: boolean }>({ rows: [], loading: true })
  const [revokeTarget, setRevokeTarget] = useState<RealApiKey | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    fetchOwnApiKeys().then(
      (rows) => alive && setList({ rows, error: '' }),
      (err: unknown) => alive && setList({ rows: [], error: errorText(err, 'Your API keys could not be loaded.') }),
    )
    fetchRealProjects().then(
      (rows) => alive && setProjects({ rows, loading: false }),
      () => alive && setProjects({ rows: [], loading: false }),
    )
    return () => {
      alive = false
    }
  }, [])

  const projectKeyById = useMemo(() => new Map(projects.rows.map((p) => [p.id, p.slug.toUpperCase()])), [projects.rows])
  const projectOptions = useMemo(
    () =>
      projects.rows
        .filter((p) => p.status === 'active')
        .map((p) => ({ id: p.id, key: p.slug.toUpperCase(), name: p.name }))
        .sort((a, b) => a.key.localeCompare(b.key)),
    [projects.rows],
  )

  // Above the early returns: these hooks run on every render.
  useUnsavedGuard({
    id: CREATE_KEY_GUARD_ID,
    label: 'Create API key',
    dirty: createOpen && isDirtyValue(form, initialFormRef.current),
  })
  const closeCreate = useCallback(() => setCreateOpen(false), [])
  const guardedCloseCreate = useGuardedClose(closeCreate, CREATE_KEY_GUARD_ID)

  if (me === null || list.rows === null) return null
  const canCreate = me.canCreateApiTokens
  // Without the permission, show the section only for keys that exist; a failed list shows nothing.
  if (!canCreate && (list.error || list.rows.length === 0)) return null
  const rows = list.rows

  function openCreate() {
    const opening = { name: `api-key-${formatTodayKey()}`, expires: '', scope: EMPTY_API_KEY_SCOPE }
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
      const created = await createOwnApiKey({ name: form.name.trim(), expiresAt, ...apiKeyScopeBody(form.scope) })
      setCreateOpen(false)
      setRevealed({ token: created.token, expiresAt: created.expiresAt, accessLine: apiKeyRevealAccessLine(created, projectKeyById) })
      const { token: _token, ...summary } = created
      setList((prev) => ({ rows: [summary, ...(prev.rows ?? [])], error: '' }))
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
      const updated = await revokeOwnApiKey(target.id)
      setList((prev) => ({ ...prev, rows: (prev.rows ?? []).map((k) => (k.id === updated.id ? updated : k)) }))
    } catch (err) {
      setActionError(errorText(err, "Couldn't revoke the API key."))
    }
  }

  return (
    <AdminSection icon={<KeyRound size={16} />} title="API keys">
      <p className="admin-desc">
        API keys let a script call Testlane as you, with your role, by sending <code>Authorization: Bearer rly_…</code>. The
        full key is shown once, when you create it.
      </p>
      {canCreate ? (
        <button type="button" className="btn btn-p admin-btn-fit" onClick={openCreate}>
          + Create API key
        </button>
      ) : (
        <p className="admin-field-desc">Your role can&apos;t create API keys. You can still revoke these.</p>
      )}
      {list.error ? <p className="form-error" role="alert">{list.error}</p> : null}
      {actionError ? <p className="form-error" role="alert">{actionError}</p> : null}
      {!list.error && rows.length === 0 ? (
        <p className="admin-field-desc" style={{ marginTop: 8 }}>You have no API keys.</p>
      ) : null}
      {rows.length > 0 ? (
        <div style={{ marginTop: 10 }}>
          <AdminTable>
            <thead>
              <tr>
                <th>Name</th>
                <th>Key prefix</th>
                <th>Access</th>
                <th>Created</th>
                <th>Created by</th>
                <th>Expires</th>
                <th>Last used</th>
                <th>Status</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {rows.map((k) => (
                <tr key={k.id}>
                  <td>{k.name}</td>
                  <td style={{ fontFamily: 'var(--mono)', fontSize: 11 }}>{k.tokenPrefix}…</td>
                  <td title={apiKeyAccessCell(k, projectKeyById).title}>{apiKeyAccessCell(k, projectKeyById).text}</td>
                  <td>{formatApiKeyDay(k.createdAt)}</td>
                  <td>{k.createdBy === me.id ? 'You' : 'An administrator'}</td>
                  <td>{k.expiresAt ? formatApiKeyDay(k.expiresAt) : 'Never'}</td>
                  <td>{k.lastUsedAt ? formatApiKeyDay(k.lastUsedAt) : 'Never'}</td>
                  <td><span className={API_KEY_STATUS_CLASS[k.status]}>{API_KEY_STATUS_LABEL[k.status]}</span></td>
                  <td>
                    <button
                      type="button"
                      className="btn admin-btn-fit"
                      aria-label={`Revoke ${k.name}`}
                      disabled={k.status !== 'active'}
                      onClick={() => setRevokeTarget(k)}
                    >
                      Revoke
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </AdminTable>
        </div>
      ) : null}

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
        <ApiKeyProjectsField
          value={form.scope}
          onChange={(scope) => {
            setForm((f) => ({ ...f, scope }))
            setProjectError(null)
          }}
          projects={projectOptions}
          projectsLoading={projects.loading}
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
        <p className="admin-muted" style={{ fontSize: 11.5 }}>The key acts as you, with your role.</p>
        {formError ? <div className="admin-form-error">{formError}</div> : null}
      </AdminModal>

      <ApiKeyRevealDialog
        token={revealed?.token ?? null}
        actsAs="you"
        expiresAt={revealed?.expiresAt ?? null}
        accessLine={revealed?.accessLine}
        onClose={() => setRevealed(null)}
      />

      <ConfirmDialog
        open={revokeTarget != null}
        title="Revoke API key"
        severity="danger"
        icon="ti-ban"
        message={`Revoke "${revokeTarget?.name ?? ''}"? Scripts that use it will stop working at once. This can't be undone.`}
        confirmLabel="Revoke"
        onConfirm={() => void confirmRevoke()}
        onCancel={() => setRevokeTarget(null)}
      />
    </AdminSection>
  )
}
