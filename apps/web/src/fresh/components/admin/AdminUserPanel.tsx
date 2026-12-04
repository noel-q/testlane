'use client'

/**
 * Admin › Users: one user in the shared right-hand `SidePanel` (WI-121), in place of the Edit user
 * popup. Holds its own draft; the page keys it by user id, so switching users starts a new draft.
 * Save sends only what changed (BUG-202), the email included (BUG-235, WI-120).
 */

import { useEffect, useMemo, useState } from 'react'
import type { AdminUser } from '@/fresh/data/demo-model'
import { formatAdminUserName } from '@/fresh/data/admin-initial-settings'
import { diffProjectAccess, type AdminUserEdit, type AdminUserEditResult, type EditedProject, type UserEditPatch } from '@/fresh/data/user-edit'
import { isDirtyValue, useUnsavedGuard } from '@/fresh/components/UnsavedChangesGuard'
import { SidePanel } from '@/fresh/components/SidePanel'
import type { RealUser } from '@/lib/testlane/user-client'
import { setUserSupport, type SetUserSupportBody, type SupportTier } from '@/fresh/components/support/desk-api'
import { errorText } from '@/fresh/components/support/desk-error'
import { useSavedFeedback } from './admin-ui'
import { UserProjectAccessField } from './UserProjectAccessField'

export const USER_PANEL_GUARD_ID = 'admin-users-panel'

const SSO_HELP = "Signs in with enterprise single sign-on. This must match their IAM email exactly, or they can't sign in."
const RESEND_INVITE_NOTE = 'Their earlier invite link no longer works. Use Resend invite to send one to the new address.'

interface Draft {
  firstName: string
  lastName: string
  email: string
  role: string
  allProjects: boolean
  projectAccess: string[]
  /** N-WI-22: the support flag (Super Admins only see and change it); 'none' = no flag. */
  supportTier: SupportTier | 'none'
  supportLead: boolean
}

/** What the draft opened with, from the server's row: the diff's base. */
interface Opened {
  draft: Draft
  name: string
  roleDefinitionId: string
  projectIds: Set<string>
}

function supportFields(realUser: RealUser | undefined): Pick<Draft, 'supportTier' | 'supportLead'> {
  const support = realUser?.support ?? null
  return { supportTier: support?.tier ?? 'none', supportLead: support?.lead ?? false }
}

function emailDomain(email: string): string {
  return email.trim().toLowerCase().split('@')[1] ?? ''
}

function memberKeys(realUser: RealUser | undefined, projectKeyById: ReadonlyMap<string, string>): string[] {
  const keys = (realUser?.projectRoles ?? [])
    .map((m) => projectKeyById.get(m.projectId))
    .filter((k): k is string => !!k)
  return [...new Set(keys)].sort()
}

function openedFrom(
  user: AdminUser,
  realUser: RealUser | undefined,
  projectKeyById: ReadonlyMap<string, string>,
  roleIdByName: ReadonlyMap<string, string>,
): Opened {
  return {
    draft: {
      firstName: user.firstName,
      lastName: user.lastName,
      email: user.email,
      role: user.role,
      allProjects: false,
      projectAccess: memberKeys(realUser, projectKeyById),
      ...supportFields(realUser),
    },
    name: realUser?.name ?? user.name,
    roleDefinitionId: realUser?.roleDefinitionId ?? roleIdByName.get(user.role) ?? '',
    projectIds: new Set((realUser?.projectRoles ?? []).map((m) => m.projectId)),
  }
}

export function AdminUserPanel({
  user,
  realUser,
  maximized,
  onToggleMaximize,
  onClose,
  readOnlyReason,
  emailDisabledReason,
  roleDisabledReason,
  roleOptions,
  rolesStatus,
  roleIdByName,
  roleNameById,
  isAdminLevelRole,
  projectKeys,
  projectNames,
  realProjects,
  projectKeyById,
  sso,
  onSave,
  onSaved,
  supportEditable = false,
}: {
  user: AdminUser
  realUser: RealUser | undefined
  maximized: boolean
  onToggleMaximize: () => void
  /** Guarded by the page: asks first when this draft is dirty. */
  onClose: () => void
  /** Set when the actor can't edit this user: every field is disabled and the footer hidden. */
  readOnlyReason: string | null
  emailDisabledReason: string | null
  /** Set when the actor may edit this user but not change their role (BUG-270: a peer administrator). */
  roleDisabledReason: string | null
  roleOptions: string[]
  rolesStatus: 'pending' | 'ready' | 'error'
  roleIdByName: ReadonlyMap<string, string>
  roleNameById: ReadonlyMap<string, string>
  isAdminLevelRole: (roleName: string) => boolean
  projectKeys: string[]
  /** Project names by key, for the picker (WI-112). */
  projectNames?: ReadonlyMap<string, string>
  realProjects: readonly EditedProject[]
  projectKeyById: ReadonlyMap<string, string>
  sso: { enabled: boolean; domains: string[] }
  onSave: (edit: AdminUserEdit) => Promise<AdminUserEditResult>
  /** Reload the directory; the panel stays open on the saved values. */
  onSaved: () => Promise<void>
  /** N-WI-22: the Support field (tier and lead), shown to Super Admins only. */
  supportEditable?: boolean
}) {
  const [opened, setOpened] = useState<Opened>(() => openedFrom(user, realUser, projectKeyById, roleIdByName))
  const [draft, setDraft] = useState<Draft>(opened.draft)
  const [formError, setFormError] = useState('')
  const [supportError, setSupportError] = useState('')
  const [notice, setNotice] = useState('')
  const [saving, setSaving] = useState(false)
  const { saved, showSaved } = useSavedFeedback()
  const dirty = isDirtyValue(draft, opened.draft)
  const readOnly = readOnlyReason !== null

  useUnsavedGuard({ id: USER_PANEL_GUARD_ID, label: 'Edit user', dirty: dirty && !readOnly })

  // The directory reloads after saves and row-menu actions: a clean draft follows the server's
  // values, a dirty one is kept (only the header's status and role follow).
  useEffect(() => {
    if (dirty) return
    const next = openedFrom(user, realUser, projectKeyById, roleIdByName)
    if (isDirtyValue(next.draft, opened.draft) || isDirtyValue([...next.projectIds].sort(), [...opened.projectIds].sort())
      || next.name !== opened.name || next.roleDefinitionId !== opened.roleDefinitionId) {
      setOpened(next)
      setDraft(next.draft)
    }
    // Only a change in what the server says should rebase the draft.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user, realUser, projectKeyById, roleIdByName])

  const projectRoleByKey = useMemo(() => {
    const map = new Map<string, string>()
    for (const m of realUser?.projectRoles ?? []) {
      const key = projectKeyById.get(m.projectId)
      const roleName = roleNameById.get(m.roleDefinitionId)
      if (key && roleName) map.set(key, roleName)
    }
    return map
  }, [realUser, projectKeyById, roleNameById])

  const shownRoleOptions = roleOptions.includes(draft.role) ? roleOptions : [draft.role, ...roleOptions]
  const adminRole = isAdminLevelRole(draft.role)
  const ssoUser = sso.enabled
    && [opened.draft.email, draft.email].some((e) => sso.domains.includes(emailDomain(e)))
  const fieldsDisabled = readOnly || saving

  function set<K extends keyof Draft>(key: K, value: Draft[K]) {
    setDraft((d) => ({ ...d, [key]: value }))
    setFormError('')
    setSupportError('')
    setNotice('')
  }

  async function handleSave() {
    if (readOnly || !dirty) return
    const projectsTouched = !adminRole
      && (draft.allProjects !== opened.draft.allProjects || isDirtyValue(draft.projectAccess, opened.draft.projectAccess))
    if (!draft.firstName.trim() || !draft.lastName.trim() || !draft.email.trim()) {
      setFormError('First name, last name, and email are required')
      return
    }
    // A user in no project can still be renamed; unticking every project can't be saved.
    if (projectsTouched && !draft.allProjects && draft.projectAccess.length === 0) {
      setFormError('Select at least one project or choose All projects')
      return
    }
    const roleDefinitionId = roleIdByName.get(draft.role)
    if (!roleDefinitionId) {
      setFormError("Couldn't find that role. Reload and try again.")
      return
    }
    const name = `${draft.firstName.trim()} ${draft.lastName.trim()}`.trim()
    const email = draft.email.trim()
    const patch: UserEditPatch = {}
    if (name !== opened.name) patch.name = name
    if (email !== opened.draft.email && !emailDisabledReason) patch.email = email
    if (roleDefinitionId !== opened.roleDefinitionId && !roleDisabledReason) patch.roleDefinitionId = roleDefinitionId
    // Administrators reach every project through their role: their memberships are left alone.
    const { add, remove } = projectsTouched
      ? diffProjectAccess({ shown: realProjects, openedProjectIds: opened.projectIds, allProjects: draft.allProjects, wantedKeys: draft.projectAccess })
      : { add: [], remove: [] }
    setSaving(true)
    setFormError('')
    setNotice('')
    const result = await onSave({
      id: user.id,
      patch,
      addProjects: add,
      removeProjects: remove,
      local: {
        id: user.id,
        firstName: draft.firstName.trim(),
        lastName: draft.lastName.trim(),
        email: patch.email ?? user.email,
        role: draft.role,
        projectAccess: draft.allProjects ? ['__all__'] : draft.projectAccess,
      },
    })
    if (!result.ok) {
      setSaving(false)
      setFormError(result.message)
      return
    }
    // N-WI-22: the support flag saves through its own route, after the user update and only when it
    // changed; a failure shows under the field and leaves the rest saved.
    const supportChanged = supportEditable
      && (draft.supportTier !== opened.draft.supportTier || draft.supportLead !== opened.draft.supportLead)
    let savedSupport = { supportTier: opened.draft.supportTier, supportLead: opened.draft.supportLead }
    let supportFailed = false
    if (supportChanged) {
      // Only what the user changed (!302 review): a Super Admin's row opens as SE + Lead whatever is stored, so
      // sending an untouched field would write it. The server keeps a left-out field as stored.
      const body: SetUserSupportBody = {}
      if (draft.supportTier !== opened.draft.supportTier) body.tier = draft.supportTier === 'none' ? null : draft.supportTier
      if (draft.supportLead !== opened.draft.supportLead) body.lead = draft.supportLead
      try {
        const res = await setUserSupport(user.id, body)
        savedSupport = { supportTier: res.tier ?? 'none', supportLead: res.lead }
      } catch (err) {
        supportFailed = true
        setSupportError(`Support wasn't saved: ${errorText(err)}`)
      }
    }
    setSaving(false)
    // Stay open on the saved values; the reload then brings the server's.
    const savedIds = new Set(opened.projectIds)
    for (const p of add) savedIds.add(p.id)
    for (const p of remove) savedIds.delete(p.id)
    const savedDraft: Draft = {
      ...draft,
      firstName: draft.firstName.trim(),
      lastName: draft.lastName.trim(),
      email: patch.email !== undefined ? patch.email.toLowerCase() : opened.draft.email,
      allProjects: false,
      projectAccess: projectsTouched
        ? realProjects.filter((p) => savedIds.has(p.id)).map((p) => p.key).sort()
        : opened.draft.projectAccess,
      ...savedSupport,
    }
    setOpened({ draft: savedDraft, name, roleDefinitionId, projectIds: savedIds })
    // A support save that failed keeps its choice in the draft, so Save can try it again.
    setDraft(supportFailed ? { ...savedDraft, supportTier: draft.supportTier, supportLead: draft.supportLead } : savedDraft)
    showSaved()
    if (patch.email !== undefined && user.lastLoginAt === 0) setNotice(RESEND_INVITE_NOTE)
    await onSaved()
  }

  function discard() {
    setDraft(opened.draft)
    setFormError('')
    setSupportError('')
  }

  const footer = readOnly ? null : (
    <>
      {saved ? <span className="admin-saved" role="status">Saved</span> : null}
      <button type="button" className="btn" disabled={!dirty || saving} onClick={discard}>
        Discard changes
      </button>
      <button
        type="button"
        className="btn btn-p"
        disabled={!dirty || saving || rolesStatus !== 'ready'}
        onClick={() => void handleSave()}
      >
        {saving ? 'Saving…' : 'Save'}
      </button>
    </>
  )

  return (
    <SidePanel
      open
      maximized={maximized}
      onToggleMaximize={onToggleMaximize}
      onClose={onClose}
      eyebrow={`${user.status} · ${user.role}`}
      title={formatAdminUserName(user)}
      ariaLabel={`User ${formatAdminUserName(user)}`}
      footer={footer}
    >
      <div className="admin-user-panel">
        {readOnlyReason ? <p className="admin-readonly-note">{readOnlyReason}</p> : null}
        <div className="admin-form-grid">
          <div className="form-field">
            <label htmlFor="user-panel-first">First name</label>
            <input id="user-panel-first" className="admin-inp" value={draft.firstName} disabled={fieldsDisabled} onChange={(e) => set('firstName', e.target.value)} />
          </div>
          <div className="form-field">
            <label htmlFor="user-panel-last">Last name</label>
            <input id="user-panel-last" className="admin-inp" value={draft.lastName} disabled={fieldsDisabled} onChange={(e) => set('lastName', e.target.value)} />
          </div>
        </div>
        <div className="form-field">
          <label htmlFor="user-panel-email">Email</label>
          <input
            id="user-panel-email"
            className="admin-inp"
            type="email"
            value={draft.email}
            disabled={fieldsDisabled || !!emailDisabledReason}
            onChange={(e) => set('email', e.target.value)}
          />
          {emailDisabledReason && !readOnly ? <div className="admin-user-panel-hint">{emailDisabledReason}</div> : null}
          {ssoUser ? <div className="admin-user-panel-hint">{SSO_HELP}</div> : null}
        </div>
        <div className="form-field">
          <label htmlFor="user-panel-role">Role</label>
          <select
            id="user-panel-role"
            className="admin-select admin-select-fixed"
            value={draft.role}
            disabled={fieldsDisabled || rolesStatus !== 'ready' || !!roleDisabledReason}
            data-roles-sync={rolesStatus}
            onChange={(e) => set('role', e.target.value)}
          >
            {shownRoleOptions.map((r) => <option key={r} value={r}>{r}</option>)}
          </select>
          {roleDisabledReason && !readOnly ? <div className="admin-user-panel-hint">{roleDisabledReason}</div> : null}
          {rolesStatus === 'error' ? <div className="admin-form-error">Couldn&apos;t load roles. Try again.</div> : null}
        </div>
        {supportEditable ? (
          <div className="form-field" data-field="support">
            <label htmlFor="user-panel-support-tier">Support</label>
            <div className="admin-user-support">
              <select
                id="user-panel-support-tier"
                className="admin-select admin-select-fixed"
                value={draft.supportTier}
                disabled={fieldsDisabled}
                onChange={(e) => {
                  const tier = e.target.value as Draft['supportTier']
                  setDraft((d) => ({ ...d, supportTier: tier, supportLead: tier === 'none' ? false : d.supportLead }))
                  setFormError('')
                  setSupportError('')
                }}
              >
                <option value="none">None</option>
                <option value="sda">SDA</option>
                <option value="se">SE</option>
              </select>
              <label className="admin-user-support-lead">
                <input
                  type="checkbox"
                  checked={draft.supportLead}
                  disabled={fieldsDisabled || draft.supportTier === 'none'}
                  onChange={(e) => set('supportLead', e.target.checked)}
                />
                Support lead
              </label>
            </div>
            <div className="admin-user-panel-hint">Gives access to the support desk (Tickets) for every organisation.</div>
            {supportError ? <div className="admin-form-error" role="alert">{supportError}</div> : null}
          </div>
        ) : null}
        <UserProjectAccessField
          allProjects={draft.allProjects}
          projectAccess={draft.projectAccess}
          projectKeys={projectKeys}
          projectNames={projectNames}
          // Ticks stay underneath All projects, so unticking it gives them back.
          onAllProjects={(v) => set('allProjects', v)}
          onToggleProject={(key) => set(
            'projectAccess',
            draft.projectAccess.includes(key) ? draft.projectAccess.filter((k) => k !== key) : [...draft.projectAccess, key].sort(),
          )}
          projectRoleByKey={projectRoleByKey}
          adminNote={adminRole}
          disabled={fieldsDisabled}
        />
        {formError ? <div className="admin-form-error" role="alert">{formError}</div> : null}
        {notice ? <p className="admin-readonly-note" role="status">{notice}</p> : null}
      </div>
    </SidePanel>
  )
}
