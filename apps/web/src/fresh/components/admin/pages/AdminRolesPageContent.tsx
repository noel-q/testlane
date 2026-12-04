'use client'

import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import type { AdminRole, AdminUser } from '@/fresh/data/demo-model'
import { GuardedLink, useConfirmUnsaved, useUnsavedGuard } from '@/fresh/components/UnsavedChangesGuard'
import { useFresh } from '@/fresh/data/FreshProvider'
import { fetchRealRoles, realRoleToLocal } from '@/lib/testlane/admin-role-client'
import { fetchRealUsers, realUserToLocal } from '@/lib/testlane/user-client'
import {
  countsTowardRoleUsers,
  filterRoleMembers,
  formatAdminUserName,
  roleMembers,
  syncRoleUserCounts,
} from '@/fresh/data/admin-initial-settings'
import {
  CUSTOM_ROLE_LEVEL_PLACEHOLDER,
  emptyPermissions,
  isPermissionRefusal,
  type PermissionKey,
  type RoleListStatus,
  type SessionRoleRef,
} from '@/fresh/data/rbac'
import {
  countRoleChanges,
  filterPermissionRows,
  isPurgeKey,
  nextCopyName,
  PERMISSION_EDITOR_GROUPS,
  PERMISSION_EDITOR_KEYS,
  PURGE_NOTE,
  ROLE_LOCK_MESSAGES,
  roleDescriptionForDisplay,
  roleLockMessage,
  rolesDecidingAccess,
  roleViewOnlyReason,
  switchLockReason,
  type EditorActor,
  type PermissionRowDef,
  type RoleEditorDraft,
  type RoleViewOnlyReason,
} from '@/fresh/data/permission-editor'
import { ConfirmDialog } from '@/fresh/components/ConfirmDialog'
import { StyledSelect, type StyledSelectOption } from '@/fresh/components/StyledSelect'
import { AdminPageShell } from '../AdminPageShell'
import { PermissionButton } from '../PermissionGate'
import { useActorRbac } from '../useActorRbac'
import {
  AdminBadge,
  AdminFormRow,
  AdminLockTip,
  AdminPageFooter,
  AdminRowMenu,
  AdminRowMenuButton,
  AdminSearchInput,
  AdminSegmented,
  AdminToggle,
  adminUserStatusClass,
  useAdminRowMenu,
} from '../admin-ui'

const EDITOR_GUARD_ID = 'admin-roles-editor'
/** Selection id of the unsaved "New role" draft (WI-25: create is a draft entry, not a dialog). */
const NEW_ROLE_ID = 'new-role-draft'

type ListedRole = AdminRole & { level: number }
type Scope = 'project' | 'organisation'
/** The editor's tabs (WI-86); kept in the URL as `&tab=members`. */
type EditorTab = 'permissions' | 'members'
const EDITOR_TABS: readonly EditorTab[] = ['permissions', 'members']

const SCOPE_OPTIONS: { value: Scope; label: string }[] = [
  { value: 'project', label: 'Project role' },
  { value: 'organisation', label: 'Organisation role' },
]

function draftFromRole(r: AdminRole): RoleEditorDraft {
  return { name: r.name, description: r.description, isProjectLevel: r.isProjectLevel, permissions: { ...r.permissions } }
}

function emptyDraft(): RoleEditorDraft {
  return { name: '', description: '', isProjectLevel: true, permissions: emptyPermissions() }
}

/** Most powerful first: built-ins by level, then custom roles by name. */
function sortRoles(roles: ListedRole[]): ListedRole[] {
  const builtIn = roles.filter((r) => r.isBuiltIn).sort((a, b) => a.level - b.level)
  const custom = roles.filter((r) => !r.isBuiltIn).sort((a, b) => a.name.localeCompare(b.name))
  return [...builtIn, ...custom]
}

function scopeLabel(isProjectLevel: boolean): string {
  return isProjectLevel ? 'Project role' : 'Organisation role'
}

/** "1 user", "6 users": the count in a role's list caption. */
function userCountLabel(n: number): string {
  return `${n} ${n === 1 ? 'user' : 'users'}`
}

function rolesUrl(roleId: string, tab: EditorTab, perm: PermissionKey | ''): string {
  return `/admin/roles?role=${encodeURIComponent(roleId)}${tab === 'members' ? '&tab=members' : ''}${
    perm ? `&perm=${encodeURIComponent(perm)}` : ''
  }`
}

/** The role-list filter's choices (task-07): "Any permission", then the editor's labels in its groups. */
const PERMISSION_FILTER_OPTIONS: StyledSelectOption[] = [
  { value: '', label: 'Any permission' },
  ...PERMISSION_EDITOR_GROUPS.flatMap((g) => g.rows.map((r) => ({ value: r.key, label: r.label, group: g.title }))),
]

function permFromUrl(raw: string | null): PermissionKey | '' {
  return raw && (PERMISSION_EDITOR_KEYS as readonly string[]).includes(raw) ? (raw as PermissionKey) : ''
}

/** "3 roles · 7 active users have it" under the permission filter. */
function permFilterSummary(roles: readonly ListedRole[]): string {
  const users = roles.reduce((sum, r) => sum + r.userCount, 0)
  return `${roles.length} ${roles.length === 1 ? 'role' : 'roles'} · ${users} active ${
    users === 1 ? 'user has' : 'users have'
  } it`
}

/** User Management with its Role filter set to this role (WI-86). */
function usersWithRoleUrl(roleName: string): string {
  return `/admin/users?role=${encodeURIComponent(roleName)}`
}

/** Members in the order the tab lists them: counted members first, then Disabled ones, each by name. */
function sortMembers(members: AdminUser[]): AdminUser[] {
  return [...members].sort(
    (a, b) =>
      Number(countsTowardRoleUsers(b)) - Number(countsTowardRoleUsers(a)) ||
      formatAdminUserName(a).localeCompare(formatAdminUserName(b)),
  )
}

function rowDomId(key: PermissionKey, part: string): string {
  return `perm-${key.replace('.', '-')}-${part}`
}

/** `.admin-page`'s bottom padding: the list card stops this far above the viewport bottom or the save footer. */
const PAGE_BOTTOM_PADDING = 32
/** `.admin-roles-list`'s sticky `top`. */
const LIST_STICKY_TOP = 16

/**
 * Keeps the sticky role list running from its top to the bottom of the viewport (less the page padding and
 * the save footer when shown), so no blank area sits under it; its items scroll inside it. When the layout
 * stacks the list is no longer sticky and takes its natural height.
 */
function useListFillsColumn(list: HTMLElement | null, footerShown: boolean) {
  useEffect(() => {
    if (!list) return
    const scroller = list.closest('.admin-main')
    let frame = 0
    const fit = () => {
      frame = 0
      if (getComputedStyle(list).position !== 'sticky') {
        list.style.height = ''
        return
      }
      const footer = document.querySelector('.admin-page-footer')
      const bottom = (footer ? footer.getBoundingClientRect().top : window.innerHeight) - PAGE_BOTTOM_PADDING
      // Never above the sticky line: at the end of the page the layout pushes the list up, and measuring
      // from there would grow it on every scroll.
      const stuckTop = scroller ? scroller.getBoundingClientRect().top + LIST_STICKY_TOP : 0
      const top = Math.max(list.getBoundingClientRect().top, stuckTop)
      list.style.height = `${Math.max(160, Math.floor(bottom - top))}px`
    }
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(fit)
    }
    fit()
    scroller?.addEventListener('scroll', schedule, { passive: true })
    window.addEventListener('resize', schedule)
    // The sidebar collapsing or expanding resizes the page without a window resize, and can unstack the layout.
    const resized = new ResizeObserver(schedule)
    if (scroller) resized.observe(scroller)
    return () => {
      if (frame) cancelAnimationFrame(frame)
      scroller?.removeEventListener('scroll', schedule)
      window.removeEventListener('resize', schedule)
      resized.disconnect()
      list.style.height = ''
    }
  }, [list, footerShown])
}

export function AdminRolesPageContent() {
  const router = useRouter()
  const searchParams = useSearchParams()
  const confirmUnsaved = useConfirmUnsaved()
  const { createAdminRole, updateAdminRole, deleteAdminRole } = useFresh()
  const [roles, setRoles] = useState<ListedRole[]>([])
  /** Every user, kept after counting so the Members tab lists the same people the counts count (WI-86). */
  const [users, setUsers] = useState<AdminUser[]>([])
  const [roleRefs, setRoleRefs] = useState<SessionRoleRef[]>([])
  const [rolesStatus, setRolesStatus] = useState<RoleListStatus>('pending')
  const [loadFailed, setLoadFailed] = useState(false)
  const {
    canManageRoles,
    canViewUserManagement,
    permissionDeniedMessage,
    actorLevel,
    actorPermissions,
    actorRoleDefinitionId,
  } = useActorRbac(roleRefs, rolesStatus)

  const [selectedId, setSelectedId] = useState<string | null>(null)
  /** The selected role as saved (empty for a new draft); the editor's changes are counted against it. */
  const [saved, setSaved] = useState<RoleEditorDraft | null>(null)
  /** The editor's working copy: the role's full 67-key map, so hidden keys go back unchanged on save. */
  const [draft, setDraft] = useState<RoleEditorDraft | null>(null)
  const [search, setSearch] = useState('')
  const [tab, setTab] = useState<EditorTab>(searchParams.get('tab') === 'members' ? 'members' : 'permissions')
  /** The tab for openRole, which must keep a stable identity (the first load depends on it); set by selectTab. */
  const tabRef = useRef(tab)
  const [memberSearch, setMemberSearch] = useState('')
  const tabRefs = useRef<Record<EditorTab, HTMLButtonElement | null>>({ permissions: null, members: null })
  /** Task-07: show only roles with this permission on; kept in the URL as `&perm=<key>`. */
  const [permFilter, setPermFilter] = useState<PermissionKey | ''>(permFromUrl(searchParams.get('perm')))
  /** Read by openRole, like tabRef. */
  const permRef = useRef(permFilter)
  const [nameError, setNameError] = useState('')
  const [saving, setSaving] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<ListedRole | null>(null)
  const initialRoleIdRef = useRef(searchParams.get('role'))
  /** The role to go back to when a new draft is reset. */
  const beforeDraftIdRef = useRef<string | null>(null)
  const nameInputRef = useRef<HTMLInputElement>(null)
  const [listEl, setListEl] = useState<HTMLElement | null>(null)
  const headerMenu = useAdminRowMenu()
  const closeHeaderMenu = headerMenu.close

  const loadRoles = useCallback(async (): Promise<ListedRole[] | null> => {
    try {
      const [realRoles, realUsers] = await Promise.all([fetchRealRoles(), fetchRealUsers()])
      const localRoles = realRoles.map(realRoleToLocal)
      const localUsers = realUsers.map((u) => realUserToLocal(u, localRoles))
      const levelById = new Map(realRoles.map((r) => [r.id, r.level]))
      const listed = sortRoles(
        syncRoleUserCounts(localUsers, localRoles).map((r) => ({
          ...r,
          level: levelById.get(r.id) ?? CUSTOM_ROLE_LEVEL_PLACEHOLDER,
        })),
      )
      setRoles(listed)
      setUsers(localUsers)
      // WI-25: the normalised maps too, so useActorRbac can return the actor's own permissions.
      setRoleRefs(realRoles.map((r, i) => ({ id: r.id, level: r.level, permissions: localRoles[i].permissions })))
      setRolesStatus('ready')
      setLoadFailed(false)
      return listed
    } catch (err) {
      setRoles([])
      setRolesStatus('error')
      setLoadFailed(!isPermissionRefusal(err))
      return null
    }
  }, [])

  /** Select a role (or the first one when `id` is missing or unknown) and put its id in the URL. */
  const openRole = useCallback(
    (id: string | null, list: ListedRole[]) => {
      const role = list.find((r) => r.id === id) ?? list[0]
      closeHeaderMenu()
      setNameError('')
      setMemberSearch('')
      if (!role) {
        setSelectedId(null)
        setSaved(null)
        setDraft(null)
        return
      }
      setSelectedId(role.id)
      setSaved(draftFromRole(role))
      setDraft(draftFromRole(role))
      // The selected tab stays as it is when the role changes.
      const url = rolesUrl(role.id, tabRef.current, permRef.current)
      if (`${window.location.pathname}${window.location.search}` !== url) router.replace(url, { scroll: false })
    },
    [router, closeHeaderMenu],
  )

  useEffect(() => {
    let cancelled = false
    void loadRoles().then((list) => {
      if (!cancelled && list) openRole(initialRoleIdRef.current, list)
    })
    return () => {
      cancelled = true
    }
  }, [loadRoles, openRole])

  const isNewDraft = selectedId === NEW_ROLE_ID
  const selectedRole = isNewDraft ? null : roles.find((r) => r.id === selectedId) ?? null
  const actor: EditorActor = {
    level: actorLevel,
    permissions: actorPermissions,
    // WI-88: only the organisation role is known here. A project role that could decide an org admin's access
    // (level <= theirs) is a built-in at their level or above, which opens view only for them or is the same role.
    heldRoleIds:
      actorRoleDefinitionId && actorLevel !== null
        ? rolesDecidingAccess({ id: actorRoleDefinitionId, level: actorLevel })
        : undefined,
  }
  const viewOnlyReason: RoleViewOnlyReason = draft ? roleViewOnlyReason(actor, selectedRole) : null
  const readOnly = !canManageRoles || viewOnlyReason !== null
  /** Why a switch is locked; an on switch (as saved) on a role that decides the actor's access is `ownRole`. */
  const lockFor = (key: PermissionKey, viewOnly: RoleViewOnlyReason) =>
    switchLockReason(
      actor,
      viewOnly,
      key,
      { roleId: selectedRole?.id ?? null, on: saved?.permissions[key] === true },
      selectedRole ? { level: selectedRole.level } : undefined,
    )
  const isCustom = isNewDraft || (selectedRole !== null && !selectedRole.isBuiltIn)
  const changeCount = draft && saved ? countRoleChanges(saved, draft) : 0
  const dirty = isNewDraft || changeCount > 0

  useUnsavedGuard({
    id: EDITOR_GUARD_ID,
    label: isNewDraft ? 'the new role' : `the ${saved?.name ?? ''} role`,
    dirty,
  })
  useListFillsColumn(listEl, dirty)

  useEffect(() => {
    if (isNewDraft) nameInputRef.current?.focus()
  }, [isNewDraft])

  function selectRole(id: string) {
    if (id === selectedId) return
    const proceed = () => openRole(id, roles)
    if (confirmUnsaved(proceed, { scopeId: EDITOR_GUARD_ID })) proceed()
  }

  function selectTab(next: EditorTab) {
    tabRef.current = next
    setTab(next)
    // A new draft has no id in the URL yet; its tab bar isn't shown.
    if (selectedId && selectedId !== NEW_ROLE_ID) {
      router.replace(rolesUrl(selectedId, next, permRef.current), { scroll: false })
    }
  }

  function selectPermFilter(next: PermissionKey | '') {
    permRef.current = next
    setPermFilter(next)
    // The selected role stays open even when the filter hides it from the list.
    const roleId = selectedId && selectedId !== NEW_ROLE_ID ? selectedId : new URLSearchParams(window.location.search).get('role')
    if (roleId) router.replace(rolesUrl(roleId, tabRef.current, next), { scroll: false })
  }

  /** Left/Right (and Home/End) move focus between the tabs; Enter or Space selects the focused one. */
  function onTabKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    const current = EDITOR_TABS.findIndex((t) => tabRefs.current[t] === document.activeElement)
    if (current < 0) return
    let next = current
    if (e.key === 'ArrowRight') next = (current + 1) % EDITOR_TABS.length
    else if (e.key === 'ArrowLeft') next = (current - 1 + EDITOR_TABS.length) % EDITOR_TABS.length
    else if (e.key === 'Home') next = 0
    else if (e.key === 'End') next = EDITOR_TABS.length - 1
    else return
    e.preventDefault()
    tabRefs.current[EDITOR_TABS[next]]?.focus()
  }

  function startCreate() {
    if (isNewDraft) {
      nameInputRef.current?.focus()
      return
    }
    const proceed = () => {
      beforeDraftIdRef.current = selectedId
      closeHeaderMenu()
      setNameError('')
      setSelectedId(NEW_ROLE_ID)
      setSaved(emptyDraft())
      setDraft(emptyDraft())
    }
    if (confirmUnsaved(proceed, { scopeId: EDITOR_GUARD_ID })) proceed()
  }

  function reset() {
    if (isNewDraft) {
      openRole(beforeDraftIdRef.current, roles)
      return
    }
    if (saved) setDraft({ ...saved, permissions: { ...saved.permissions } })
    setNameError('')
  }

  function patchDraft(patch: Partial<RoleEditorDraft>) {
    setDraft((d) => (d ? { ...d, ...patch } : d))
  }

  function setPermissions(keys: readonly PermissionKey[], value: boolean) {
    setDraft((d) => {
      if (!d) return d
      const permissions = { ...d.permissions }
      for (const k of keys) permissions[k] = value
      return { ...d, permissions }
    })
  }

  async function save() {
    if (!draft || saving || readOnly) return
    if (isCustom && !draft.name.trim()) {
      setNameError('Name is required')
      nameInputRef.current?.focus()
      return
    }
    setSaving(true)
    try {
      if (isNewDraft) {
        const name = draft.name.trim()
        const ok = await createAdminRole({
          name,
          description: draft.description.trim(),
          isProjectLevel: draft.isProjectLevel,
          permissions: draft.permissions,
        })
        if (!ok) return
        const list = await loadRoles()
        if (list) openRole(list.find((r) => !r.isBuiltIn && r.name === name)?.id ?? null, list)
      } else if (selectedRole) {
        // The full map: only the enforced keys are shown (permission-editor.ts), so the hidden, unenforced ones keep their values.
        const ok = await updateAdminRole({
          id: selectedRole.id,
          name: draft.name.trim(),
          description: draft.description.trim(),
          isProjectLevel: draft.isProjectLevel,
          permissions: draft.permissions,
          isBuiltIn: selectedRole.isBuiltIn,
        })
        if (!ok) return
        const list = await loadRoles()
        if (list) openRole(selectedRole.id, list)
      }
    } finally {
      setSaving(false)
    }
  }

  /**
   * Task-07: copy a role as a new custom role ("<name> (copy)"), with its description (no built-in prefix),
   * scope and saved permissions, then open the copy. The server's ceiling still applies; a refusal shows its
   * message and creates nothing.
   */
  async function duplicateRole(source: ListedRole) {
    const proceed = async () => {
      const name = nextCopyName(source.name, roles.map((r) => r.name))
      setSaving(true)
      try {
        const ok = await createAdminRole({
          name,
          description: roleDescriptionForDisplay(source.description, source.isBuiltIn),
          isProjectLevel: source.isProjectLevel,
          // A duplicate is always a custom role, which can't hold the import permission (WI-90), Delete
          // projects (WI-140) or Manage custom fields for all projects (WI-202).
          permissions: {
            ...source.permissions,
            'import.write': false,
            'projects.delete': false,
            'customFields.orgWide': false,
          },
        })
        if (!ok) return
        const list = await loadRoles()
        if (list) openRole(list.find((r) => !r.isBuiltIn && r.name === name)?.id ?? null, list)
      } finally {
        setSaving(false)
      }
    }
    if (confirmUnsaved(() => void proceed(), { scopeId: EDITOR_GUARD_ID })) await proceed()
  }

  async function confirmDelete() {
    const target = deleteTarget
    setDeleteTarget(null)
    if (!target) return
    const ok = await deleteAdminRole(target.id)
    if (!ok) return
    const list = await loadRoles()
    if (list) openRole(null, list)
  }

  function retry() {
    setRolesStatus('pending')
    setLoadFailed(false)
    void loadRoles().then((list) => {
      if (list) openRole(selectedId ?? initialRoleIdRef.current, list)
    })
  }

  if (loadFailed) {
    return (
      <AdminPageShell title="Role Management">
        <div className="admin-readonly-note admin-roles-load-error">
          <span>Couldn&apos;t load roles.</span>
          <button type="button" className="btn admin-btn-fit" onClick={retry}>Try again</button>
        </div>
      </AdminPageShell>
    )
  }

  if (!canViewUserManagement) {
    return (
      <AdminPageShell title="Role Management">
        <p className="admin-readonly-note">{permissionDeniedMessage}</p>
      </AdminPageShell>
    )
  }

  /** Task-07: with a permission picked, only the roles that have it on. */
  const filteredRoles = permFilter ? roles.filter((r) => r.permissions[permFilter] === true) : roles
  const builtInRoles = filteredRoles.filter((r) => r.isBuiltIn)
  const customRoles = filteredRoles.filter((r) => !r.isBuiltIn)
  const canDelete = canManageRoles && selectedRole !== null && !selectedRole.isBuiltIn
    && viewOnlyReason !== 'stronger' && viewOnlyReason !== 'unknown'
  /** The header padlock's tooltip (task-07: a padlock with a tooltip replaces the banner). */
  const headerLock = roleLockMessage(viewOnlyReason)
  /** Duplicate is refused only for a role above you or holding what you lack; a locked built-in can be copied. */
  const duplicateLock =
    viewOnlyReason === 'stronger' || viewOnlyReason === 'holdsMore' ? roleLockMessage(viewOnlyReason) : null
  const visibleGroups = PERMISSION_EDITOR_GROUPS.map((g) => ({ ...g, shown: filterPermissionRows(g.rows, search) }))
    .filter((g) => g.shown.length > 0)
  /** The saved role the tabs belong to; a new draft has no members and no tab bar. */
  const membersRole = isNewDraft ? null : selectedRole
  const activeTab: EditorTab = membersRole ? tab : 'permissions'

  function renderRoleItem(r: ListedRole) {
    const lockText = roleLockMessage(roleViewOnlyReason(actor, r))
    const selected = r.id === selectedId
    const capId = `role-item-${r.id}-cap`
    const lockId = `role-item-${r.id}-lock`
    // The whole entry selects the role (the button's ::after covers it); the padlock and "N users" sit above
    // that layer, so neither is nested inside the button.
    return (
      <li key={r.id} className={`admin-role-item${selected ? ' sel' : ''}`}>
        <span className="admin-role-item-row">
          {lockText ? <AdminLockTip id={lockId} text={lockText} /> : null}
          <button
            type="button"
            className="admin-role-item-btn"
            aria-current={selected ? 'true' : undefined}
            aria-describedby={lockText ? `${capId} ${lockId}` : capId}
            onClick={() => selectRole(r.id)}
          >
            <span className="admin-role-item-name">{r.name}</span>
          </button>
        </span>
        <span className="admin-role-item-cap" id={capId}>
          {scopeLabel(r.isProjectLevel)} · {r.isBuiltIn ? 'Built-in' : 'Custom'} ·{' '}
          <GuardedLink
            href={usersWithRoleUrl(r.name)}
            className="admin-role-item-users"
            aria-label={`${userCountLabel(r.userCount)} with the ${r.name} role, in User Management`}
          >
            {userCountLabel(r.userCount)}
          </GuardedLink>
        </span>
      </li>
    )
  }

  function renderMembers(role: ListedRole) {
    const members = sortMembers(roleMembers(users, role.name))
    const shown = filterRoleMembers(members, memberSearch)
    return (
      <section
        className="admin-section admin-role-members"
        role="tabpanel"
        id="role-panel-members"
        aria-labelledby="role-tab-members"
      >
        <div className="admin-role-members-hd">
          <span className="admin-role-members-count">{role.userCount} active</span>
          <AdminSearchInput value={memberSearch} onChange={setMemberSearch} placeholder="Search members" />
          <GuardedLink href={usersWithRoleUrl(role.name)} className="btn admin-btn-fit admin-role-members-open">
            Open in User Management
          </GuardedLink>
        </div>
        {members.length === 0 ? (
          <p className="admin-muted admin-role-members-empty">No one has this role yet.</p>
        ) : shown.length === 0 ? (
          <p className="admin-muted admin-role-members-empty">No members match.</p>
        ) : (
          <ul className="admin-role-member-list">
            {shown.map((u) => {
              const name = formatAdminUserName(u)
              return (
                <li key={u.id} className={`admin-role-member${countsTowardRoleUsers(u) ? '' : ' is-disabled'}`}>
                  <span className="admin-role-member-who">
                    <span className="admin-role-member-name">{name}</span>
                    <span className="admin-role-member-email">{u.email}</span>
                  </span>
                  <span className={`admin-role-member-status ${adminUserStatusClass(u.status)}`}>{u.status}</span>
                  <GuardedLink
                    href={`/admin/users?q=${encodeURIComponent(u.email)}`}
                    className="admin-role-member-manage"
                    aria-label={`Manage ${name} in User Management`}
                  >
                    Manage
                  </GuardedLink>
                </li>
              )
            })}
          </ul>
        )}
        <p className="admin-muted admin-role-members-note">Project-level roles are set per project in Projects.</p>
      </section>
    )
  }

  function renderSwitchRow(row: PermissionRowDef) {
    if (!draft) return null
    const lock = lockFor(row.key, readOnly ? viewOnlyReason ?? 'unknown' : null)
    // A whole-role lock shows once, on the header padlock; a single switch's reason shows on its own padlock.
    const lockMessage =
      lock === 'purge' ||
      lock === 'actorLacks' ||
      lock === 'ownRole' ||
      lock === 'importAdminOnly' ||
      lock === 'projectDeleteAdminOnly' ||
      lock === 'orgWideFieldsAdminOnly'
        ? ROLE_LOCK_MESSAGES[lock]
        : ''
    const purge = isPurgeKey(row.key)
    const describedBy = [
      rowDomId(row.key, 'desc'),
      purge ? rowDomId(row.key, 'purge') : '',
      lockMessage ? rowDomId(row.key, 'lock') : '',
    ].filter(Boolean).join(' ')
    return (
      <div key={row.key} className="admin-perm-switch-row" data-permission-key={row.key}>
        {/* Label and description together, so the switch centres on the two lines. */}
        <div className="admin-perm-switch-main">
          <div className="admin-perm-switch-label-row">
            <AdminToggle
              checked={draft.permissions[row.key]}
              disabled={lock !== null || saving}
              label={row.label}
              describedBy={describedBy}
              onChange={(v) => setPermissions([row.key], v)}
            />
            {lockMessage ? <AdminLockTip id={rowDomId(row.key, 'lock')} text={lockMessage} size={11} /> : null}
          </div>
          <div className="admin-perm-switch-desc" id={rowDomId(row.key, 'desc')}>{row.description}</div>
        </div>
        {purge ? <div className="admin-perm-switch-note" id={rowDomId(row.key, 'purge')}>{PURGE_NOTE}</div> : null}
      </div>
    )
  }

  return (
    <AdminPageShell title="Role Management">
      <div className={dirty ? 'admin-page-with-footer' : undefined}>
        <p className="admin-page-desc">
          Choose a role to see what it allows. Changes apply to everyone who has the role.
        </p>

        <div className="admin-roles-layout">
          <section ref={setListEl} className="admin-section admin-roles-list" aria-label="Roles">
            <div className="admin-roles-list-hd">
              <PermissionButton
                allowed={canManageRoles}
                message={permissionDeniedMessage}
                className="btn btn-p admin-btn-fit"
                onClick={startCreate}
              >
                + Create role
              </PermissionButton>
            </div>
            <div className="admin-roles-filter">
              <StyledSelect
                value={permFilter}
                options={PERMISSION_FILTER_OPTIONS}
                onChange={(v) => selectPermFilter(permFromUrl(v))}
                ariaLabel="Filter by permission"
                searchable
                searchPlaceholder="Search permissions"
              />
              {permFilter ? (
                <p className="admin-roles-filter-summary" role="status">{permFilterSummary(filteredRoles)}</p>
              ) : null}
            </div>
            {rolesStatus === 'pending' && roles.length === 0 ? (
              <p className="admin-muted admin-roles-loading">Loading roles…</p>
            ) : (
              <ul className="admin-roles-items">
                {builtInRoles.map(renderRoleItem)}
                {isNewDraft && draft ? (
                  <li className="admin-role-item sel">
                    <button type="button" className="admin-role-item-btn" aria-current="true" aria-describedby="role-item-draft-cap">
                      <span className="admin-role-item-name">{draft.name.trim() || 'New role'}</span>
                    </button>
                    <span className="admin-role-item-cap" id="role-item-draft-cap">
                      {scopeLabel(draft.isProjectLevel)} · Custom · Not saved yet
                    </span>
                  </li>
                ) : null}
                {customRoles.map(renderRoleItem)}
                {permFilter && filteredRoles.length === 0 ? (
                  <li className="admin-muted admin-roles-filter-empty">No role has this permission.</li>
                ) : null}
              </ul>
            )}
          </section>

          <div className="admin-roles-editor">
            {draft ? (
              <>
                <section className="admin-section admin-role-header">
                  <div className="admin-role-header-row">
                    <div className="admin-role-header-main">
                      <div className="admin-role-header-top">
                        <h2 className="admin-role-title">{isNewDraft ? draft.name.trim() || 'New role' : saved?.name}</h2>
                        {headerLock ? <AdminLockTip id="role-header-lock" text={headerLock} size={14} /> : null}
                        <AdminBadge>{isCustom ? 'Custom' : 'Built-in'}</AdminBadge>
                        <AdminBadge>{scopeLabel(isCustom ? draft.isProjectLevel : saved?.isProjectLevel ?? true)}</AdminBadge>
                        {selectedRole ? (
                          <span className="admin-role-header-menu">
                            <AdminRowMenuButton
                              label={`More actions for ${selectedRole.name}`}
                              onClick={(e) => headerMenu.toggle(selectedRole.id, e)}
                            />
                          </span>
                        ) : null}
                      </div>

                      {isCustom ? (
                        <div className="admin-role-fields">
                          <AdminFormRow label="Name">
                            <input
                              ref={nameInputRef}
                              className="admin-inp"
                              value={draft.name}
                              disabled={readOnly || saving}
                              aria-invalid={nameError ? true : undefined}
                              onChange={(e) => {
                                patchDraft({ name: e.target.value })
                                if (nameError) setNameError('')
                              }}
                            />
                            {nameError ? <div className="admin-form-error">{nameError}</div> : null}
                          </AdminFormRow>
                          <AdminFormRow label="Description">
                            <textarea
                              className="admin-inp"
                              rows={2}
                              value={draft.description}
                              disabled={readOnly || saving}
                              onChange={(e) => patchDraft({ description: e.target.value })}
                            />
                          </AdminFormRow>
                          <AdminFormRow label="Scope">
                            <fieldset className="admin-role-scope" disabled={readOnly || saving}>
                              <AdminSegmented<Scope>
                                label="Scope"
                                value={draft.isProjectLevel ? 'project' : 'organisation'}
                                options={SCOPE_OPTIONS}
                                onChange={(v) => patchDraft({ isProjectLevel: v === 'project' })}
                              />
                            </fieldset>
                          </AdminFormRow>
                        </div>
                      ) : saved?.description ? (
                        <p className="admin-desc admin-role-desc">
                          {roleDescriptionForDisplay(saved.description, selectedRole?.isBuiltIn ?? false)}
                        </p>
                      ) : null}
                    </div>

                    {activeTab === 'permissions' ? (
                      <div className="admin-roles-search">
                        <AdminSearchInput value={search} onChange={setSearch} placeholder="Search permissions" />
                      </div>
                    ) : null}
                  </div>
                  {/* Reachable when the session's role is stale (promoted since sign-in): the roles load, but this
                      page still sees the old level, so every switch is off-limits without a padlock. */}
                  {!canManageRoles && rolesStatus === 'ready' ? (
                    <p className="admin-readonly-note admin-role-readonly" role="note">{permissionDeniedMessage}</p>
                  ) : null}
                </section>

                {membersRole ? (
                  <div className="admin-role-tabs" role="tablist" aria-label="Role" onKeyDown={onTabKeyDown}>
                    {EDITOR_TABS.map((t) => (
                      <button
                        key={t}
                        ref={(el) => {
                          tabRefs.current[t] = el
                        }}
                        type="button"
                        role="tab"
                        id={`role-tab-${t}`}
                        className={`admin-role-tab${activeTab === t ? ' on' : ''}`}
                        aria-selected={activeTab === t}
                        aria-controls={`role-panel-${t}`}
                        tabIndex={activeTab === t ? 0 : -1}
                        onClick={() => selectTab(t)}
                      >
                        {t === 'permissions' ? 'Permissions' : `Members (${membersRole.userCount})`}
                      </button>
                    ))}
                  </div>
                ) : null}

                {membersRole && activeTab === 'members' ? renderMembers(membersRole) : (
                  <div
                    {...(membersRole
                      ? { role: 'tabpanel', id: 'role-panel-permissions', 'aria-labelledby': 'role-tab-permissions' }
                      : {})}
                  >
                    {visibleGroups.length === 0 ? (
                      <p className="admin-readonly-note">No permissions match &quot;{search.trim()}&quot;.</p>
                    ) : (
                      visibleGroups.map((g) => {
                        const onCount = g.rows.filter((r) => draft.permissions[r.key]).length
                        const unlocked = readOnly
                          ? []
                          : g.shown.filter((r) => lockFor(r.key, null) === null)
                        const allOn = unlocked.length > 0 && unlocked.every((r) => draft.permissions[r.key])
                        return (
                          <section key={g.id} className="admin-section admin-perm-group" aria-labelledby={`perm-group-${g.id}`}>
                            <div className="admin-perm-group-hd">
                              <h2 className="admin-section-title" id={`perm-group-${g.id}`}>{g.title}</h2>
                              <span className="admin-perm-group-count">{onCount} of {g.rows.length} on</span>
                              <button
                                type="button"
                                className="btn admin-btn-fit"
                                disabled={unlocked.length === 0 || saving}
                                onClick={() => setPermissions(unlocked.map((r) => r.key), !allOn)}
                              >
                                {allOn ? 'Turn all off' : 'Turn all on'}
                              </button>
                            </div>
                            {g.shown.map(renderSwitchRow)}
                          </section>
                        )
                      })
                    )}

                    <p className="admin-muted admin-perm-hidden-note">
                      Some older permissions that Testlane doesn&apos;t check are hidden. Saving keeps their current values.
                    </p>
                  </div>
                )}
              </>
            ) : null}
          </div>
        </div>

        {dirty ? (
          <AdminPageFooter>
            <span className="admin-page-footer-count" role="status">
              {changeCount === 0
                ? 'New role, not saved yet'
                : `${changeCount} unsaved ${changeCount === 1 ? 'change' : 'changes'}`}
            </span>
            <button type="button" className="btn" disabled={saving} onClick={reset}>Reset</button>
            <button type="button" className="btn btn-p" disabled={saving || readOnly} onClick={() => void save()}>
              Save changes
            </button>
          </AdminPageFooter>
        ) : null}
      </div>

      {headerMenu.menu && selectedRole ? (
        <AdminRowMenu menu={headerMenu.menu} onClose={headerMenu.close}>
          {duplicateLock ? (
            <span className="admin-ctx-locked">
              <button type="button" className="ctx-item" disabled>
                <i className="ti ti-copy" /> Duplicate
              </button>
              <AdminLockTip id="role-duplicate-lock" text={duplicateLock} />
            </span>
          ) : (
            <button
              type="button"
              className="ctx-item"
              disabled={!canManageRoles || saving}
              onClick={() => {
                headerMenu.close()
                void duplicateRole(selectedRole)
              }}
            >
              <i className="ti ti-copy" /> Duplicate
            </button>
          )}
          {!selectedRole.isBuiltIn ? (
            <PermissionButton
              allowed={canDelete}
              message={canManageRoles ? ROLE_LOCK_MESSAGES.stronger : permissionDeniedMessage}
              className="ctx-item ctx-item-danger"
              onClick={() => {
                headerMenu.close()
                setDeleteTarget(selectedRole)
              }}
            >
              <i className="ti ti-trash" /> Delete
            </PermissionButton>
          ) : null}
        </AdminRowMenu>
      ) : null}

      <ConfirmDialog
        open={deleteTarget != null}
        title="Delete custom role"
        message={`Delete custom role "${deleteTarget?.name ?? ''}"?`}
        confirmLabel="Delete role"
        severity="danger"
        onConfirm={() => void confirmDelete()}
        onCancel={() => setDeleteTarget(null)}
      />
    </AdminPageShell>
  )
}
