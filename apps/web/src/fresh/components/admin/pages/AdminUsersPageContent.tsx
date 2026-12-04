'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useSession } from 'next-auth/react'
import type { AdminUser } from '@/fresh/data/demo-model'
import { isDirtyValue, useConfirmUnsaved, useGuardedClose, useUnsavedGuard } from '@/fresh/components/UnsavedChangesGuard'
import { UserNameDisplay } from '@/fresh/components/UserNameDisplay'
import { UserAvatar } from '@/fresh/components/UserAvatar'
import { isRealId } from '@/lib/testlane/case-client'
import { DEMO_ADMIN_USER_ID } from '@/lib/testlane/break-glass'
import { TestlaneApiError } from '@/lib/testlane/project-client'
import {
  fetchRealUsers,
  fetchUserHoldings,
  printRealUsers,
  realUserToLocal,
  resendRealUserInvite,
  type RealUser,
  type ReassignmentResult,
  type UserHoldingsSummary,
} from '@/lib/testlane/user-client'
import { fetchRealRoles, realRoleToLocal, type RealRole } from '@/lib/testlane/admin-role-client'
import { getCasConfig } from '@/lib/auth/cas/cas-client'
import { AdminUserPanel, USER_PANEL_GUARD_ID } from '../AdminUserPanel'
import { SupportBadge } from '@/fresh/components/support/SupportBadge'
import { BulkInviteUsersModal } from '../BulkInviteUsersModal'
import { invalidateUserDirectory } from '@/lib/testlane/user-directory'
import { UserProjectAccessField } from '../UserProjectAccessField'
import { formatAdminUserName } from '@/fresh/data/admin-initial-settings'
import { useFresh } from '@/fresh/data/FreshProvider'
import { useMe } from '@/fresh/hooks/useMe'
import { csvCell } from '@testlane/db/utils/csv'
import { PDF_ROW_CAP_MAX } from '@testlane/db/export/pdf-row-cap'
import { printReport } from '@/fresh/data/export-utils'
import { fetchOrganisations, type RealOrganisation } from '@/lib/testlane/organisation-client'
import { ADMIN_USER_ROLES, BUILTIN_ROLE_LEVELS, formatProjectAccess, FINAL_ADMIN_DISABLE_MESSAGE, FINAL_ADMIN_REMOVE_MESSAGE, isFinalEffectiveAdmin, isPermissionRefusal, isRoleAtOrBelowActor, levelForRoleName, type SessionRoleRef } from '@/fresh/data/rbac'
import { AdminPageShell } from '../AdminPageShell'
import { PermissionButton } from '../PermissionGate'
import { useActorRbac } from '../useActorRbac'
import {
  AdminModal,
  AdminRowMenu,
  AdminRowMenuButton,
  AdminSearchInput,
  AdminTable,
  AdminToolbar,
  adminUserStatusClass,
  formatTodayKey,
  formatUserLastLogin,
  useAdminRowMenu,
  type AdminRowMenuState,
} from '../admin-ui'
import { ListPager } from '../../ListPager'

/** WI-122: Test Cases' default. */
const DEFAULT_PAGE_SIZE = 25

const STATUS_FILTER_OPTIONS: AdminUser['status'][] = [
  'Active',
  'Pending invite',
  'Silent created',
  'Disabled',
]

/** WI-219: the toolbar's Export menu width, in pixels. */
const EXPORT_MENU_WIDTH = 170

/** WI-219: one user's six export cells, shared by the CSV and the PDF so the two can't drift. */
function userExportCells(u: AdminUser): string[] {
  return [
    formatAdminUserName(u),
    u.email,
    u.role,
    u.status,
    u.lastLoginAt ? new Date(u.lastLoginAt).toISOString() : '',
    formatProjectAccess(u.projectAccess),
  ]
}

function exportScopeSlug(
  statusFilter: 'all' | AdminUser['status'],
  roleFilter: string,
  search: string,
): string {
  if (statusFilter === 'all' && roleFilter === 'all' && !search.trim()) return 'all'
  const parts: string[] = []
  if (statusFilter !== 'all') parts.push(`status-${statusFilter.toLowerCase().replace(/\s+/g, '-')}`)
  if (roleFilter !== 'all') parts.push(`role-${roleFilter.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`)
  const q = search.trim().toLowerCase()
  if (q) parts.push(`search-${q.replace(/[^a-z0-9]+/g, '-')}`)
  return parts.join('-') || 'filtered'
}

function UserFormFields({
  firstName,
  lastName,
  email,
  role,
  roleOptions,
  rolesReady,
  rolesSyncStatus,
  projectAccess,
  allProjects,
  projectKeys,
  projectNames,
  orgChoice,
  silentInvite,
  showSilentInvite,
  onFirstName,
  onLastName,
  onEmail,
  onRole,
  onToggleProject,
  onAllProjects,
  onSilentInvite,
}: {
  firstName: string
  lastName: string
  email: string
  role: AdminUser['role']
  /** Real Role Management role names (built-in + custom) — ADMN-09/Role Management unification. */
  roleOptions: string[]
  rolesReady: boolean
  rolesSyncStatus: 'pending' | 'ready' | 'error'
  projectAccess: string[]
  allProjects: boolean
  projectKeys: string[]
  /** Project names by key, for the picker (WI-112). */
  projectNames?: ReadonlyMap<string, string>
  /**
   * WI-109: Super Admins pick the organisation. Another org than the one they're in: the role is
   * Administrator only and project access is hidden (that org's Admin assigns projects).
   */
  orgChoice?: { orgs: RealOrganisation[]; orgId: string; currentOrgId: string; onOrg: (orgId: string) => void }
  silentInvite: boolean
  showSilentInvite?: boolean
  onFirstName: (v: string) => void
  onLastName: (v: string) => void
  onEmail: (v: string) => void
  onRole: (v: AdminUser['role']) => void
  onToggleProject: (key: string) => void
  onAllProjects: (v: boolean) => void
  onSilentInvite: (v: boolean) => void
}) {
  const otherOrg = orgChoice !== undefined && orgChoice.orgId !== orgChoice.currentOrgId
  return (
    <>
      {orgChoice ? (
        <div className="form-field">
          <label htmlFor="invite-org">Organisation</label>
          <select
            id="invite-org"
            className="admin-select admin-select-fixed"
            value={orgChoice.orgId}
            onChange={(e) => orgChoice.onOrg(e.target.value)}
          >
            {orgChoice.orgs.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
          </select>
          {otherOrg ? (
            <div style={{ fontSize: 11, marginTop: 4, color: 'var(--text2)' }}>
              Invites this organisation&apos;s Administrator; they assign its projects.
            </div>
          ) : null}
        </div>
      ) : null}
      <div className="admin-form-grid">
        <div className="form-field">
          <label>First name</label>
          <input className="admin-inp" value={firstName} onChange={(e) => onFirstName(e.target.value)} />
        </div>
        <div className="form-field">
          <label>Last name</label>
          <input className="admin-inp" value={lastName} onChange={(e) => onLastName(e.target.value)} />
        </div>
      </div>
      <div className="form-field">
        <label>Email</label>
        <input className="admin-inp" type="email" value={email} onChange={(e) => onEmail(e.target.value)} />
      </div>
      <div className="form-field">
        <label>Role</label>
        <select
          className="admin-select admin-select-fixed"
          value={role}
          disabled={!rolesReady}
          data-roles-sync={rolesSyncStatus}
          onChange={(e) => onRole(e.target.value as AdminUser['role'])}
        >
          {!otherOrg && !role ? <option value="" disabled>Select a role</option> : null}
          {(otherOrg ? ['Administrator'] : roleOptions).map((r) => <option key={r} value={r}>{r}</option>)}
        </select>
        {rolesSyncStatus === 'pending' ? (
          <div style={{ fontSize: 11, marginTop: 4, color: 'var(--text2)' }}>Loading roles…</div>
        ) : null}
        {rolesSyncStatus === 'error' ? (
          <div className="admin-form-error">Couldn&apos;t load roles. Try again.</div>
        ) : null}
      </div>
      {otherOrg ? null : (
        <UserProjectAccessField
          allProjects={allProjects}
          projectAccess={projectAccess}
          projectKeys={projectKeys}
          projectNames={projectNames}
          onAllProjects={onAllProjects}
          onToggleProject={onToggleProject}
        />
      )}
      {showSilentInvite ? (
        <div className="form-field">
          <label className="admin-check-row">
            <input type="checkbox" checked={silentInvite} onChange={(e) => onSilentInvite(e.target.checked)} />
            Silent invite (no email — creates dummy/internal account immediately)
          </label>
        </div>
      ) : null}
    </>
  )
}

const INVITE_GUARD_ID = 'admin-users-invite'
/** BUG-201: below Super Admin, the break-glass Testlane Admin is read-only (the server says the same). */
const BREAK_GLASS_EDIT_MESSAGE = 'Only a Super Admin can edit this break-glass account.'
const ABOVE_ACTOR_MESSAGE = 'You cannot manage a user more powerful than yourself.'

/** BUG-270: the server's refusals (403 ROLE_ABOVE_ACTOR) for actions on an administrator, shown as hints. */
type AdminTargetMessages = { admin: string; superAdmin: string }
const ADMIN_EMAIL_MESSAGES: AdminTargetMessages = {
  admin: "Only a Super Admin can change an administrator's email.",
  superAdmin: "A Super Admin's email can't be changed here.",
}
const ADMIN_PASSWORD_MESSAGES: AdminTargetMessages = {
  admin: "Only a Super Admin can set an administrator's password.",
  superAdmin: "A Super Admin's password can't be set here. They can use Forgot password.",
}
const ADMIN_ROLE_MESSAGES: AdminTargetMessages = {
  admin: "Only a Super Admin can change an administrator's role.",
  superAdmin: "A Super Admin's role can't be changed here.",
}

function inviteFormSnapshot(
  firstName: string,
  lastName: string,
  email: string,
  role: AdminUser['role'],
  allProjects: boolean,
  projectAccess: string[],
  silentInvite: boolean,
) {
  return { firstName, lastName, email, role, allProjects, projectAccess, silentInvite }
}


export function AdminUsersPageContent() {
  const {
    projects,
    inviteAdminUser,
    setAdminUserPassword,
    updateAdminUser,
    disableAdminUser,
    removeAdminUser,
    reassignAdminUserHoldings,
    reactivateAdminUser,
    notifyError,
  } = useFresh()
  const { data: session } = useSession()
  const sessionUserId = (session?.user as { id?: string } | undefined)?.id

  const [realUsers, setRealUsers] = useState<RealUser[]>([])
  const [printing, setPrinting] = useState(false)
  // WI-219: CSV and PDF sit behind one Export menu, so the toolbar keeps the filters on its row.
  const [exportMenu, setExportMenu] = useState<AdminRowMenuState>(null)
  const [realRoles, setRealRoles] = useState<RealRole[]>([])
  const [roleOptions, setRoleOptions] = useState<string[]>([...ADMIN_USER_ROLES])
  const [roleLevels, setRoleLevels] = useState<Map<string, number>>(() => new Map())
  const [roleRefs, setRoleRefs] = useState<SessionRoleRef[]>([])
  const [rolesStatus, setRolesStatus] = useState<'pending' | 'ready' | 'error'>('pending')
  /** BUG-209: the load failed for a reason other than a permission refusal. */
  const [loadFailed, setLoadFailed] = useState(false)
  // WI-83: the actor's level comes from the hook alone (the role id from /api/me, WI-109 mapped);
  // null means unknown, and an unknown actor gets no admin controls.
  const { canManageUsers, canViewUserManagement, permissionDeniedMessage, actorLevel } = useActorRbac(roleRefs, rolesStatus)
  const isSuperAdmin = actorLevel === BUILTIN_ROLE_LEVELS['Super Admin']
  const grantableRoleOptions = useMemo(
    () => actorLevel === null
      ? []
      : roleOptions.filter((name) => isRoleAtOrBelowActor(actorLevel, levelForRoleName(name, roleLevels))),
    [roleOptions, actorLevel, roleLevels],
  )

  function canManageTargetUser(target: AdminUser): boolean {
    return actorLevel !== null && isRoleAtOrBelowActor(actorLevel, levelForRoleName(target.role, roleLevels))
  }

  /**
   * BUG-270: an administrator's (or Super Admin's) email, password and role, and API tokens acting as
   * them, need a strictly higher role. The refusal message for `target`, or null when allowed. The
   * server checks the same rule (`assertOutranksAdminTarget`); this is the hint only.
   */
  function outrankRefusal(target: AdminUser, messages: AdminTargetMessages): string | null {
    if (sessionUserId && target.id === sessionUserId) return null
    const level = levelForRoleName(target.role, roleLevels)
    if (level > BUILTIN_ROLE_LEVELS.Administrator || (actorLevel !== null && actorLevel < level)) return null
    return level <= BUILTIN_ROLE_LEVELS['Super Admin'] ? messages.superAdmin : messages.admin
  }

  const loadDirectory = useCallback(async () => {
    setRolesStatus('pending')
    try {
      const [nextUsers, nextRoles] = await Promise.all([fetchRealUsers(), fetchRealRoles()])
      setRealUsers(nextUsers)
      setRealRoles(nextRoles)
      setRoleOptions(nextRoles.length > 0 ? nextRoles.map((r) => r.name) : [...ADMIN_USER_ROLES])
      setRoleLevels(new Map(nextRoles.map((r) => [r.name, r.level])))
      setRoleRefs(nextRoles.map((r) => ({ id: r.id, level: r.level })))
      setRolesStatus('ready')
      setLoadFailed(false)
    } catch (err) {
      setRolesStatus('error')
      setLoadFailed(!isPermissionRefusal(err))
    }
  }, [])

  // BUG-202: project access is real. Memberships are mapped to project keys through the projects
  // this admin sees (every active project in the org); only those can be ticked or unticked.
  const realProjects = useMemo(
    () => projects.filter((p) => p.source === 'real').map((p) => ({ id: p.id, key: p.key })),
    [projects],
  )
  const projectKeyById = useMemo(() => new Map(realProjects.map((p) => [p.id, p.key])), [realProjects])
  const roleNameById = useMemo(() => new Map(realRoles.map((r) => [r.id, r.name])), [realRoles])
  const roleIdByName = useMemo(() => new Map(realRoles.map((r) => [r.name, r.id])), [realRoles])
  const users = useMemo(() => {
    const localRoles = realRoles.map(realRoleToLocal)
    const roleLevelById = new Map(realRoles.map((r) => [r.id, r.level]))
    return realUsers.map((u) => realUserToLocal(u, localRoles, { projectKeyById, roleLevelById }))
  }, [realUsers, realRoles, projectKeyById])
  const realUserById = useMemo(() => new Map(realUsers.map((u) => [u.id, u])), [realUsers])

  const isAdminLevelRole = useCallback(
    (roleName: string) => levelForRoleName(roleName, roleLevels) <= BUILTIN_ROLE_LEVELS.Administrator,
    [roleLevels],
  )

  // WI-121: the user open in the side panel, in the URL as `?user=<id>`.
  const [selectedUserId, setSelectedUserId] = useState<string | null>(null)
  const [panelMaximized, setPanelMaximized] = useState(false)
  /** `?user=` from the address, until the list has loaded and it is opened or dropped. */
  const [urlUserId, setUrlUserId] = useState<string | null>(null)
  const confirmUnsaved = useConfirmUnsaved()
  /** Every way out of a dirty panel asks first (BUG-219's lesson). */
  const selectUser = useCallback((id: string | null) => {
    const go = () => {
      setSelectedUserId(id)
      if (!id) setPanelMaximized(false)
    }
    if (confirmUnsaved(go, { scopeId: USER_PANEL_GUARD_ID })) go()
  }, [confirmUnsaved])
  const [sso, setSso] = useState<{ enabled: boolean; domains: string[] }>({ enabled: false, domains: [] })
  useEffect(() => {
    void getCasConfig().then((c) => setSso({ enabled: c.enabled, domains: c.ssoDomains.map((d) => d.toLowerCase()) }))
  }, [])

  useEffect(() => {
    void loadDirectory()
  }, [loadDirectory])

  const [search, setSearch] = useState('')
  const [statusFilter, setStatusFilter] = useState<'all' | AdminUser['status']>('all')
  const [roleFilter, setRoleFilter] = useState<string>('all')
  // WI-86: `?role=<role name>` presets the Role filter and `?q=` the search (Role Management links here);
  // read once on mount, then kept in step with the filters (replace, not push).
  const [filtersFromUrl, setFiltersFromUrl] = useState(false)
  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    const urlRole = params.get('role')
    const urlQuery = params.get('q')
    if (urlRole) setRoleFilter(urlRole)
    if (urlQuery) setSearch(urlQuery)
    setUrlUserId(params.get('user'))
    setFiltersFromUrl(true)
  }, [])
  useEffect(() => {
    if (!filtersFromUrl) return
    const params = new URLSearchParams(window.location.search)
    if (roleFilter === 'all') params.delete('role')
    else params.set('role', roleFilter)
    if (search.trim()) params.set('q', search)
    else params.delete('q')
    const userParam = selectedUserId ?? urlUserId
    if (userParam) params.set('user', userParam)
    else params.delete('user')
    const next = params.toString()
    if (next !== window.location.search.replace(/^\?/, '')) {
      // The History API, not router.replace: no navigation (and no server request) per search keystroke;
      // Next keeps useSearchParams in step with replaceState.
      window.history.replaceState(window.history.state, '', next ? `/admin/users?${next}` : '/admin/users')
    }
  }, [filtersFromUrl, roleFilter, search, selectedUserId, urlUserId])
  useEffect(() => {
    // `?user=<id>` opens that user once the list is in; an id not in it is dropped.
    if (!urlUserId || rolesStatus === 'pending') return
    if (realUsers.some((u) => u.id === urlUserId)) setSelectedUserId(urlUserId)
    setUrlUserId(null)
  }, [urlUserId, rolesStatus, realUsers])
  useEffect(() => {
    // A `?role=` that names no role falls back to All roles once the real list is in.
    if (rolesStatus === 'ready' && roleFilter !== 'all' && !roleOptions.includes(roleFilter)) setRoleFilter('all')
  }, [rolesStatus, roleFilter, roleOptions])
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(DEFAULT_PAGE_SIZE)
  const [inviteOpen, setInviteOpen] = useState(false)
  // WI-111: Invite from CSV.
  const [bulkInviteOpen, setBulkInviteOpen] = useState(false)
  const [removeUser, setRemoveUser] = useState<AdminUser | null>(null)
  const [removing, setRemoving] = useState(false)
  const [reassignUser, setReassignUser] = useState<AdminUser | null>(null)
  const [reassignTargetId, setReassignTargetId] = useState('')
  const [reassignHoldings, setReassignHoldings] = useState<UserHoldingsSummary | null>(null)
  const [reassignBusy, setReassignBusy] = useState(false)
  const [reassignResult, setReassignResult] = useState<ReassignmentResult | null>(null)
  /** BUG-331: a refused or stopped Reassign's message (the server's words); nothing else showed it. */
  const [reassignError, setReassignError] = useState<string | null>(null)
  const [formError, setFormError] = useState('')
  const [pageNotice, setPageNotice] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null)
  const pageNoticeRef = useRef<HTMLParagraphElement>(null)
  useEffect(() => {
    // The row menu can be far down the table; bring the result line into view.
    if (pageNotice) pageNoticeRef.current?.scrollIntoView({ block: 'nearest' })
  }, [pageNotice])

  const [firstName, setFirstName] = useState('')
  const [lastName, setLastName] = useState('')
  const [email, setEmail] = useState('')
  const [role, setRole] = useState<AdminUser['role']>('')
  const [allProjects, setAllProjects] = useState(false)
  const [projectAccess, setProjectAccess] = useState<string[]>([])
  const [silentInvite, setSilentInvite] = useState(false)
  const [revealedPassword, setRevealedPassword] = useState<string | null>(null)
  const [revealTitle, setRevealTitle] = useState('Password')
  const [revealNote, setRevealNote] = useState('')
  const [passwordUser, setPasswordUser] = useState<AdminUser | null>(null)
  const [passwordMode, setPasswordMode] = useState<'generate' | 'set'>('generate')
  const [setPasswordValue, setSetPasswordValue] = useState('')
  const [passwordBusy, setPasswordBusy] = useState(false)
  const [copied, setCopied] = useState(false)
  const rowMenu = useAdminRowMenu()
  const inviteInitialRef = useRef(inviteFormSnapshot('', '', '', '', false, [], false))

  const projectKeys = useMemo(() => projects.map((p) => p.key).sort(), [projects])
  const projectNames = useMemo(() => new Map(projects.map((p) => [p.key, p.name])), [projects])
  // WI-109: a Super Admin's invite picks the organisation (active orgs, loaded with the form).
  const { me } = useMe()
  const [inviteOrgs, setInviteOrgs] = useState<RealOrganisation[]>([])
  const [inviteOrgId, setInviteOrgId] = useState<string>('')
  const inviteOtherOrg = Boolean(me?.isSuperAdmin && inviteOrgId && inviteOrgId !== me.orgId)

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    return users.filter((u) => {
      if (statusFilter !== 'all' && u.status !== statusFilter) return false
      if (roleFilter !== 'all' && u.role !== roleFilter) return false
      if (!q) return true
      return (
        formatAdminUserName(u).toLowerCase().includes(q) ||
        u.email.toLowerCase().includes(q) ||
        u.role.toLowerCase().includes(q)
      )
    })
  }, [users, search, statusFilter, roleFilter])

  // A page past the end (the filtered list shrank) falls back to the last page.
  const safePage = Math.min(page, Math.max(1, Math.ceil(filtered.length / pageSize)))
  const pageItems = useMemo(() => {
    const start = (safePage - 1) * pageSize
    return filtered.slice(start, start + pageSize)
  }, [filtered, safePage, pageSize])

  function resetForm() {
    setFirstName('')
    setLastName('')
    setEmail('')
    setRole('')
    setAllProjects(false)
    setProjectAccess([])
    setSilentInvite(false)
    setFormError('')
  }

  const currentFormSnapshot = inviteFormSnapshot(
    firstName,
    lastName,
    email,
    role,
    allProjects,
    projectAccess,
    silentInvite,
  )

  useUnsavedGuard({
    id: INVITE_GUARD_ID,
    label: 'Invite user',
    dirty: inviteOpen && isDirtyValue(currentFormSnapshot, inviteInitialRef.current),
  })


  const closeInvite = useCallback(() => {
    setInviteOpen(false)
    resetForm()
  }, [])
  const guardedCloseInvite = useGuardedClose(closeInvite, INVITE_GUARD_ID)


  function handleExport() {
    // VF-07: export the filtered set, not the full table or current page slice.
    const header = ['Name', 'Email', 'Role', 'Status', 'Last login', 'Project access'].map(csvCell).join(',')
    const rows = filtered.map((u) => userExportCells(u).map(csvCell).join(','))
    const csv = [header, ...rows].join('\r\n')
    // WI-219: a UTF-8 byte order mark, so Excel reads accented names correctly.
    const blob = new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `testlane-users-${exportScopeSlug(statusFilter, roleFilter, search)}-${formatTodayKey()}.csv`
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
    URL.revokeObjectURL(url)
  }

  // WI-219: the filtered list as a PDF; the server renders the rows the page sends (no second filter to drift).
  async function handlePrint() {
    if (printing || filtered.length === 0) return
    setPrinting(true)
    try {
      const parts = [`Status: ${statusFilter === 'all' ? 'All' : statusFilter}`, `Role: ${roleFilter === 'all' ? 'All' : roleFilter}`]
      if (search.trim()) parts.push(`Search: "${search.trim()}"`)
      const html = await printRealUsers({
        filtersText: parts.join(' · ').slice(0, 300),
        rows: filtered.slice(0, PDF_ROW_CAP_MAX + 1).map(userExportCells),
      })
      await printReport(html)
    } catch (err) {
      notifyError(
        err instanceof TestlaneApiError && err.code !== 'INTERNAL_ERROR' && err.code !== 'UNKNOWN' && err.message
          ? err.message
          : 'The PDF could not be created. Try again.',
      )
    } finally {
      setPrinting(false)
    }
  }

  function openInvite() {
    resetForm()
    inviteInitialRef.current = inviteFormSnapshot('', '', '', '', false, [], false)
    setInviteOpen(true)
    if (me?.isSuperAdmin) {
      setInviteOrgId(me.orgId)
      fetchOrganisations()
        .then((orgs) => setInviteOrgs(orgs.filter((o) => o.isActive).sort((a, b) => a.name.localeCompare(b.name))))
        .catch(() => setInviteOrgs([]))
    }
  }

  function openPassword(u: AdminUser) {
    setPasswordUser(u)
    setPasswordMode('generate')
    setSetPasswordValue('')
    setFormError('')
  }

  function openEdit(u: AdminUser) {
    rowMenu.close()
    if (u.id !== selectedUserId) selectUser(u.id)
  }

  const activeReassignTargets = useMemo(
    () => users.filter((u) => u.status === 'Active' || u.status === 'Silent created'),
    [users],
  )

  async function openReassign(u: AdminUser) {
    rowMenu.close()
    setReassignUser(u)
    setReassignTargetId('')
    setReassignResult(null)
    setReassignError(null)
    setReassignHoldings(null)
    if (isRealId(u.id)) {
      try {
        setReassignHoldings(await fetchUserHoldings(u.id))
      } catch {
        setReassignHoldings({ libraryCaseCount: 0, libraryCaseKeptCount: 0, runCaseCount: 0, runMembershipCount: 0, runCaseKeptCount: 0, runMembershipKeptCount: 0 })
      }
    } else {
      setReassignHoldings({ libraryCaseCount: 0, libraryCaseKeptCount: 0, runCaseCount: 0, runMembershipCount: 0, runCaseKeptCount: 0, runMembershipKeptCount: 0 })
    }
  }

  function resolveProjectAccess(): string[] {
    return allProjects ? ['__all__'] : projectAccess
  }

  function validateForm(): boolean {
    if (!firstName.trim() || !lastName.trim() || !email.trim()) {
      setFormError('First name, last name, and email are required')
      return false
    }
    if (!inviteOtherOrg && !role) {
      setFormError('Select a role')
      return false
    }
    setFormError('')
    return true
  }

  async function handleInvite() {
    if (!validateForm()) return
    if (rolesStatus === 'pending') {
      setFormError('Roles are still loading. Try again in a moment.')
      return
    }
    const invitedEmail = email.trim()
    const wasSilent = silentInvite
    setPageNotice(null)
    const otherOrgRoleId = inviteOtherOrg
      ? inviteOrgs.find((o) => o.id === inviteOrgId)?.administratorRoleDefinitionId ?? null
      : null
    if (inviteOtherOrg && !otherOrgRoleId) {
      setFormError("Couldn't find that organisation's Administrator role.")
      return
    }
    const result = await inviteAdminUser({
      firstName: firstName.trim(),
      lastName: lastName.trim(),
      email: invitedEmail,
      role: inviteOtherOrg ? 'Administrator' : role,
      projectAccess: inviteOtherOrg ? [] : resolveProjectAccess(),
      silentInvite,
      ...(inviteOtherOrg && otherOrgRoleId ? { otherOrg: { orgId: inviteOrgId, roleDefinitionId: otherOrgRoleId } } : {}),
    })
    await loadDirectory()
    setInviteOpen(false)
    resetForm()
    if (!result) return
    // N-BUG-1: the password comes back only when no invite email went out.
    if (result.inviteEmail === 'queued') {
      setPageNotice({
        tone: 'ok',
        text: `Invitation email sent to ${invitedEmail}. They set their own password from the link.`,
      })
      return
    }
    const suppressedNote =
      'That address is on the suppression list (an earlier email bounced), so no invitation email was sent.'
    if (!result.temporaryPassword) {
      // SSO accounts have no password; still say when the welcome email couldn't go out.
      if (result.inviteEmail === 'suppressed') setPageNotice({ tone: 'error', text: suppressedNote })
      else if (!wasSilent) {
        setPageNotice({
          tone: 'error',
          text: `The invitation email to ${invitedEmail} couldn't be queued. Use Resend invite from their row to try again.`,
        })
      }
      return
    }
    setRevealTitle('Invited user password')
    setRevealNote(
      result.inviteEmail === 'suppressed'
        ? `${suppressedNote} Give them this password yourself.`
        : wasSilent
          ? 'No email was sent to this user (silent invite). Give them this password yourself.'
          : "The invitation email couldn't be queued. Give them this password yourself, or use Resend invite later.",
    )
    setCopied(false)
    setRevealedPassword(result.temporaryPassword)
  }

  async function handleResendInvite(target: AdminUser) {
    setPageNotice(null)
    try {
      const { inviteEmail } = await resendRealUserInvite(target.id)
      setPageNotice(
        inviteEmail === 'suppressed'
          ? {
              tone: 'error',
              text: 'That address is on the suppression list (it bounced before), so no email was sent.',
            }
          : { tone: 'ok', text: `Invite sent again to ${target.email}.` },
      )
    } catch (err) {
      setPageNotice({
        tone: 'error',
        text: err instanceof Error ? err.message : 'Could not resend the invite.',
      })
    }
  }

  async function handlePasswordConfirm() {
    if (!passwordUser) return
    if (passwordMode === 'set' && setPasswordValue.trim().length < 12) {
      setFormError('Password must be at least 12 characters')
      return
    }
    setFormError('')
    setPasswordBusy(true)
    try {
      const plaintext = await setAdminUserPassword(
        passwordUser.id,
        passwordMode === 'set' ? setPasswordValue : undefined,
      )
      setPasswordUser(null)
      setSetPasswordValue('')
      setRevealTitle(passwordMode === 'set' ? 'Password set' : 'Regenerated password')
      setRevealNote("Testlane doesn't email this password.")
      setCopied(false)
      setRevealedPassword(plaintext)
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Could not update password')
    } finally {
      setPasswordBusy(false)
    }
  }

  const selectedUser = selectedUserId ? users.find((u) => u.id === selectedUserId) ?? null : null
  const panelReadOnlyReason = !selectedUser
    ? null
    : selectedUser.id === DEMO_ADMIN_USER_ID && !isSuperAdmin
      ? BREAK_GLASS_EDIT_MESSAGE
      : !canManageUsers
        ? permissionDeniedMessage
        : !canManageTargetUser(selectedUser)
          ? ABOVE_ACTOR_MESSAGE
          : null
  const panelEmailDisabledReason = !selectedUser
    ? null
    : selectedUser.id === DEMO_ADMIN_USER_ID
      ? "The break-glass account's email can't be changed."
      : sessionUserId && selectedUser.id === sessionUserId
        ? 'Change your own email on My Account.'
        : outrankRefusal(selectedUser, ADMIN_EMAIL_MESSAGES)
  const panelRoleDisabledReason = selectedUser ? outrankRefusal(selectedUser, ADMIN_ROLE_MESSAGES) : null

  if (loadFailed) {
    return (
      <AdminPageShell title="User Management">
        <div className="admin-readonly-note admin-roles-load-error">
          <span>Couldn&apos;t load users and roles.</span>
          <button
            type="button"
            className="btn admin-btn-fit"
            onClick={() => {
              setLoadFailed(false)
              void loadDirectory()
            }}
          >
            Try again
          </button>
        </div>
      </AdminPageShell>
    )
  }

  if (!canViewUserManagement) {
    return (
      <AdminPageShell title="User Management">
        <p className="admin-readonly-note">{permissionDeniedMessage}</p>
      </AdminPageShell>
    )
  }

  return (
    <AdminPageShell title="User Management">
      <p className="admin-page-desc">
        Invite colleagues, create silent dummy accounts, and manage project access. Invited users get an email with a link to set their password; silent accounts get no email.
      </p>

      {pageNotice ? (
        <p ref={pageNoticeRef} className={pageNotice.tone === 'ok' ? 'admin-saved' : 'admin-form-error'} role="status">
          {pageNotice.text}
        </p>
      ) : null}

      <AdminToolbar
        left={
          <>
            <PermissionButton
              allowed={canManageUsers}
              message={permissionDeniedMessage}
              className="btn btn-p admin-btn-fit"
              onClick={openInvite}
            >
              + Invite user
            </PermissionButton>
            <PermissionButton
              allowed={canManageUsers}
              message={permissionDeniedMessage}
              className="btn admin-btn-fit"
              onClick={() => {
                setPageNotice(null)
                setBulkInviteOpen(true)
              }}
            >
              Invite from CSV
            </PermissionButton>
            <button
              type="button"
              className="btn admin-btn-fit"
              aria-haspopup="menu"
              aria-expanded={exportMenu !== null}
              disabled={filtered.length === 0 || printing}
              onClick={(e) => {
                const rect = e.currentTarget.getBoundingClientRect()
                setExportMenu((m) => (m ? null : { id: 'export', x: rect.left + EXPORT_MENU_WIDTH, y: rect.bottom + 4 }))
              }}
            >
              {printing ? 'Preparing…' : 'Export'} <i className="ti ti-chevron-down" aria-hidden style={{ fontSize: 12 }} />
            </button>
            <AdminRowMenu menu={exportMenu} onClose={() => setExportMenu(null)} width={EXPORT_MENU_WIDTH}>
              <button
                type="button"
                role="menuitem"
                className="ctx-item"
                onClick={() => {
                  setExportMenu(null)
                  handleExport()
                }}
              >
                <i className="ti ti-file-spreadsheet" /> Export CSV
              </button>
              <button
                type="button"
                role="menuitem"
                className="ctx-item"
                onClick={() => {
                  setExportMenu(null)
                  void handlePrint()
                }}
              >
                <i className="ti ti-report-analytics" /> Export PDF
              </button>
            </AdminRowMenu>
          </>
        }
        right={
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <select
              className="admin-select admin-select-fixed"
              aria-label="Filter by status"
              value={statusFilter}
              onChange={(e) => {
                setStatusFilter(e.target.value as typeof statusFilter)
                setPage(1)
                rowMenu.close()
              }}
            >
              <option value="all">All statuses</option>
              {STATUS_FILTER_OPTIONS.map((s) => (
                <option key={s} value={s}>{s}</option>
              ))}
            </select>
            <select
              className="admin-select admin-select-fixed"
              aria-label="Filter by role"
              value={roleFilter}
              onChange={(e) => {
                setRoleFilter(e.target.value)
                setPage(1)
                rowMenu.close()
              }}
            >
              <option value="all">All roles</option>
              {roleOptions.map((r) => <option key={r} value={r}>{r}</option>)}
            </select>
            <AdminSearchInput
              value={search}
              onChange={(v) => { setSearch(v); setPage(1); rowMenu.close() }}
              placeholder="Search users"
            />
          </div>
        }
      />

      <div className={`admin-users-lay${selectedUser ? ' panel-open' : ''}${selectedUser && panelMaximized ? ' dp-maximized' : ''}`}>
      <div className="admin-users-main">
      <AdminTable>
        <thead>
          <tr>
            <th>User</th>
            <th>Email address</th>
            <th>Role</th>
            <th>Status</th>
            <th>Last login</th>
            <th className="admin-users-col-access">Project access</th>
            <th className="admin-users-col-actions">Actions</th>
          </tr>
        </thead>
        <tbody>
          {filtered.length === 0 ? (
            <tr>
              <td colSpan={7} className="admin-muted" style={{ textAlign: 'center', padding: '18px 0' }}>
                No users match the current filters.
              </td>
            </tr>
          ) : pageItems.map((u) => (
            <tr
              key={u.id}
              className={u.id === selectedUserId ? 'sel' : ''}
              style={{ cursor: 'pointer' }}
              onClick={() => selectUser(u.id === selectedUserId ? null : u.id)}
            >
              <td>
                <UserAvatar name={u.name} avatarUrl={u.avatarUrl} size={24} className="user-avatar-list" />
                <UserNameDisplay name={formatAdminUserName(u)} inactive={u.status === 'Disabled'} />
              </td>
              <td>{u.email}</td>
              <td>
                {u.role}
                {/* N-WI-22: who is support is a Super Admin's business (the API sends it only to them too). */}
                {isSuperAdmin ? <SupportBadge support={realUserById.get(u.id)?.support} /> : null}
              </td>
              <td className={adminUserStatusClass(u.status)}>{u.status}</td>
              <td>{u.lastLoginAt ? formatUserLastLogin(u.lastLoginAt) : '—'}</td>
              <td className="admin-users-col-access">{formatProjectAccess(u.projectAccess)}</td>
              <td className="admin-users-col-actions" style={{ width: 28, textAlign: 'center' }} onClick={(e) => e.stopPropagation()}>
                <AdminRowMenuButton
                  label={`Actions for ${formatAdminUserName(u)}`}
                  onClick={(e) => rowMenu.toggle(u.id, e)}
                />
              </td>
            </tr>
          ))}
        </tbody>
      </AdminTable>

      <ListPager
        page={safePage}
        pageSize={pageSize}
        rowCount={pageItems.length}
        total={filtered.length}
        hasNext={safePage * pageSize < filtered.length}
        onPage={(p) => { rowMenu.close(); setPage(p) }}
        onPageSize={(size) => { rowMenu.close(); setPageSize(size); setPage(1) }}
      />
      </div>
      {selectedUser ? (
        <AdminUserPanel
          key={selectedUser.id}
          user={selectedUser}
          realUser={realUserById.get(selectedUser.id)}
          maximized={panelMaximized}
          onToggleMaximize={() => setPanelMaximized((m) => !m)}
          onClose={() => selectUser(null)}
          readOnlyReason={panelReadOnlyReason}
          emailDisabledReason={panelEmailDisabledReason}
          roleDisabledReason={panelRoleDisabledReason}
          roleOptions={grantableRoleOptions}
          rolesStatus={rolesStatus}
          roleIdByName={roleIdByName}
          roleNameById={roleNameById}
          isAdminLevelRole={isAdminLevelRole}
          projectKeys={projectKeys}
          projectNames={projectNames}
          realProjects={realProjects}
          projectKeyById={projectKeyById}
          sso={sso}
          onSave={updateAdminUser}
          onSaved={loadDirectory}
          supportEditable={isSuperAdmin}
        />
      ) : null}
      </div>

      {rowMenu.menu ? (() => {
        const u = users.find((x) => x.id === rowMenu.menu?.id)
        if (!u) return null
        const canManageTarget = canManageUsers && canManageTargetUser(u)
        const aboveActorMessage = ABOVE_ACTOR_MESSAGE
        const passwordRefusal = canManageTarget ? outrankRefusal(u, ADMIN_PASSWORD_MESSAGES) : null
        return (
          <AdminRowMenu menu={rowMenu.menu} onClose={rowMenu.close}>
            {u.id === DEMO_ADMIN_USER_ID && !isSuperAdmin ? (
              <button
                type="button"
                className="ctx-item"
                disabled
                title={BREAK_GLASS_EDIT_MESSAGE}
              >
                <i className="ti ti-edit" /> Edit
              </button>
            ) : (
              <PermissionButton
                allowed={canManageTarget}
                message={canManageUsers ? aboveActorMessage : permissionDeniedMessage}
                className="ctx-item"
                onClick={() => openEdit(u)}
              >
                <i className="ti ti-edit" /> Edit
              </PermissionButton>
            )}
            {u.id === DEMO_ADMIN_USER_ID ? (
              isSuperAdmin ? (
                <button
                  type="button"
                  className="ctx-item"
                  onClick={() => { rowMenu.close(); openPassword(u) }}
                >
                  <i className="ti ti-key" /> Password
                </button>
              ) : (
                <button
                  type="button"
                  className="ctx-item"
                  disabled
                  title="Only Super Admin can reset this break-glass account's password."
                >
                  <i className="ti ti-key" /> Password
                </button>
              )
            ) : (
              <PermissionButton
                allowed={canManageTarget && passwordRefusal === null}
                message={passwordRefusal ?? (canManageUsers ? aboveActorMessage : permissionDeniedMessage)}
                className="ctx-item"
                onClick={() => { rowMenu.close(); openPassword(u) }}
              >
                <i className="ti ti-key" /> Password
              </PermissionButton>
            )}
            {u.status === 'Active' && u.id !== DEMO_ADMIN_USER_ID && u.lastLoginAt === 0 ? (
              <PermissionButton
                allowed={canManageTarget}
                message={canManageUsers ? aboveActorMessage : permissionDeniedMessage}
                className="ctx-item"
                onClick={() => { rowMenu.close(); void handleResendInvite(u) }}
              >
                <i className="ti ti-mail-forward" /> Resend invite
              </PermissionButton>
            ) : null}
            <div className="ctx-sep" />
            {u.status === 'Disabled' ? (
              <PermissionButton
                allowed={canManageTarget}
                message={canManageUsers ? aboveActorMessage : permissionDeniedMessage}
                className="ctx-item"
                onClick={() => { rowMenu.close(); void reactivateAdminUser(u.id).then(() => loadDirectory()) }}
              >
                <i className="ti ti-user-check" /> Reactivate
              </PermissionButton>
            ) : u.id === DEMO_ADMIN_USER_ID ? (
              <button
                type="button"
                className="ctx-item"
                disabled
                title="This break-glass account cannot be disabled."
              >
                <i className="ti ti-user-off" /> Disable
              </button>
            ) : isFinalEffectiveAdmin(users, u.id, roleLevels) ? (
              <button
                type="button"
                className="ctx-item"
                disabled
                title={FINAL_ADMIN_DISABLE_MESSAGE}
              >
                <i className="ti ti-user-off" /> Disable
              </button>
            ) : (
              <PermissionButton
                allowed={canManageTarget}
                message={canManageUsers ? aboveActorMessage : permissionDeniedMessage}
                className="ctx-item"
                onClick={() => { rowMenu.close(); void disableAdminUser(u.id).then(() => loadDirectory()) }}
              >
                <i className="ti ti-user-off" /> Disable
              </PermissionButton>
            )}
            <PermissionButton
              allowed={canManageTarget}
              message={canManageUsers ? aboveActorMessage : permissionDeniedMessage}
              className="ctx-item"
              onClick={() => void openReassign(u)}
            >
              <i className="ti ti-transfer" /> Reassign…
            </PermissionButton>
            <div className="ctx-sep" />
            {u.id === DEMO_ADMIN_USER_ID ? (
              <button
                type="button"
                className="ctx-item ctx-item-danger"
                disabled
                title="This break-glass account cannot be removed."
              >
                <i className="ti ti-trash" /> Remove
              </button>
            ) : isFinalEffectiveAdmin(users, u.id, roleLevels) ? (
              <button
                type="button"
                className="ctx-item ctx-item-danger"
                disabled
                title={FINAL_ADMIN_REMOVE_MESSAGE}
              >
                <i className="ti ti-trash" /> Remove
              </button>
            ) : sessionUserId && u.id === sessionUserId ? (
              <button
                type="button"
                className="ctx-item ctx-item-danger"
                disabled
                title="You can't remove your own account"
              >
                <i className="ti ti-trash" /> Remove
              </button>
            ) : (
              <PermissionButton
                allowed={canManageTarget}
                message={canManageUsers ? aboveActorMessage : permissionDeniedMessage}
                className="ctx-item ctx-item-danger"
                onClick={() => { rowMenu.close(); setRemoveUser(u) }}
              >
                <i className="ti ti-trash" /> Remove
              </PermissionButton>
            )}
          </AdminRowMenu>
        )
      })() : null}

      <BulkInviteUsersModal
        open={bulkInviteOpen}
        onClose={() => setBulkInviteOpen(false)}
        onInvited={({ invited, failed }) => {
          invalidateUserDirectory()
          void loadDirectory()
          setPageNotice(
            failed === 0
              ? { tone: 'ok', text: `Invited ${invited} ${invited === 1 ? 'user' : 'users'} from the file.` }
              : { tone: 'error', text: `${invited} invited, ${failed} failed; see the download.` },
          )
        }}
      />

      <AdminModal
        open={inviteOpen}
        title="Invite user"
        onClose={guardedCloseInvite}
        footer={
          <>
            <button type="button" className="btn" onClick={guardedCloseInvite}>Cancel</button>
            <button
              type="button"
              className="btn btn-p"
              disabled={rolesStatus === 'pending'}
              onClick={() => void handleInvite()}
            >
              Invite
            </button>
          </>
        }
      >
        <UserFormFields
          firstName={firstName}
          lastName={lastName}
          email={email}
          role={role}
          roleOptions={grantableRoleOptions}
          rolesReady={rolesStatus === 'ready'}
          rolesSyncStatus={rolesStatus}
          projectAccess={projectAccess}
          allProjects={allProjects}
          projectKeys={projectKeys}
          projectNames={projectNames}
          orgChoice={
            me?.isSuperAdmin && inviteOrgs.length > 1
              ? {
                  orgs: inviteOrgs,
                  orgId: inviteOrgId,
                  currentOrgId: me.orgId,
                  onOrg: (id) => {
                    setInviteOrgId(id)
                    setRole(id !== me.orgId ? 'Administrator' : '')
                  },
                }
              : undefined
          }
          silentInvite={silentInvite}
          showSilentInvite
          onFirstName={setFirstName}
          onLastName={setLastName}
          onEmail={setEmail}
          onRole={setRole}
          onAllProjects={(v) => { setAllProjects(v); if (v) setProjectAccess([]) }}
          onToggleProject={(key) => {
            setProjectAccess((prev) =>
              prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key].sort(),
            )
          }}
          onSilentInvite={setSilentInvite}
        />
        {formError ? <div className="admin-form-error">{formError}</div> : null}
      </AdminModal>

      <AdminModal
        open={!!reassignUser}
        title={reassignUser ? `Reassign holdings — ${formatAdminUserName(reassignUser)}` : 'Reassign holdings'}
        onClose={() => { if (!reassignBusy) { setReassignUser(null); setReassignResult(null) } }}
        footer={
          <>
            <button type="button" className="btn" onClick={() => setReassignUser(null)} disabled={reassignBusy}>Cancel</button>
            <button
              type="button"
              className="btn btn-p"
              disabled={reassignBusy || !reassignTargetId || !reassignUser || !isRealId(reassignUser.id)}
              onClick={() => {
                if (!reassignUser || !reassignTargetId) return
                const fromUserId = reassignUser.id
                setReassignBusy(true)
                setReassignError(null)
                void reassignAdminUserHoldings(fromUserId, reassignTargetId)
                  .then((result) => setReassignResult(result))
                  .catch((err: unknown) => {
                    // BUG-331: say why in the dialog (ASSIGNEE_NOT_MEMBER, REASSIGN_INCOMPLETE …), then the preview
                    // reads what is left; the dialog stays open.
                    setReassignResult(null)
                    setReassignError(err instanceof Error ? err.message : 'Reassign failed.')
                    if (isRealId(fromUserId)) {
                      void fetchUserHoldings(fromUserId).then(setReassignHoldings).catch(() => undefined)
                    }
                  })
                  .finally(() => setReassignBusy(false))
              }}
            >
              {reassignBusy ? 'Reassigning…' : 'Reassign'}
            </button>
          </>
        }
      >
        {reassignHoldings ? (
          <ul style={{ fontSize: 12.5, color: 'var(--text2)', lineHeight: 1.55, marginBottom: 12, paddingLeft: 18 }}>
            <li>{reassignHoldings.libraryCaseCount} library test case{reassignHoldings.libraryCaseCount === 1 ? '' : 's'}</li>
            <li>{reassignHoldings.runCaseCount} run case assignment{reassignHoldings.runCaseCount === 1 ? '' : 's'}</li>
            <li>{reassignHoldings.runMembershipCount} run team membership{reassignHoldings.runMembershipCount === 1 ? '' : 's'}</li>
          </ul>
        ) : (
          <p style={{ fontSize: 12.5, color: 'var(--text3)', marginBottom: 12 }}>Loading holdings…</p>
        )}
        {reassignHoldings &&
        (reassignHoldings.libraryCaseKeptCount > 0 || reassignHoldings.runCaseKeptCount > 0 || reassignHoldings.runMembershipKeptCount > 0) ? (
          // BUG-334, BUG-408: what the reassign leaves where it is, said rather than hidden.
          <p style={{ fontSize: 12, color: 'var(--text3)', lineHeight: 1.55, marginTop: -6, marginBottom: 12 }}>
            Staying where they are (closed, archived or Recycle Bin runs; anything in an archived project; cases in the
            Recycle Bin):{' '}
            {reassignHoldings.libraryCaseKeptCount} library test case{reassignHoldings.libraryCaseKeptCount === 1 ? '' : 's'},{' '}
            {reassignHoldings.runCaseKeptCount} run case assignment{reassignHoldings.runCaseKeptCount === 1 ? '' : 's'},{' '}
            {reassignHoldings.runMembershipKeptCount} team membership{reassignHoldings.runMembershipKeptCount === 1 ? '' : 's'}
          </p>
        ) : null}
        <p style={{ fontSize: 12, color: 'var(--text2)', lineHeight: 1.55, marginBottom: 10 }}>
          Reassignment moves forward-looking work only. It does <strong>not</strong> rewrite execution history,
          audit rows, or who originally created plans and runs.
        </p>
        <div className="form-field">
          <label>Reassign to</label>
          <select
            className="admin-select admin-select-fixed"
            value={reassignTargetId}
            onChange={(e) => setReassignTargetId(e.target.value)}
          >
            <option value="">Select an active user…</option>
            {activeReassignTargets
              .filter((u) => u.id !== reassignUser?.id)
              .map((u) => (
                <option key={u.id} value={u.id}>{formatAdminUserName(u)}</option>
              ))}
          </select>
        </div>
        {reassignError ? <div className="admin-form-error" role="alert" style={{ marginTop: 10 }}>{reassignError}</div> : null}
        {reassignResult ? (
          <div style={{ fontSize: 12, color: 'var(--text2)', lineHeight: 1.55, marginTop: 10, background: 'var(--surface2)', border: '1px solid var(--border)', borderRadius: 5, padding: '8px 10px' }}>
            Reassigned {reassignResult.libraryCasesReassigned} library case{reassignResult.libraryCasesReassigned === 1 ? '' : 's'},{' '}
            {reassignResult.runCasesReassigned} run case{reassignResult.runCasesReassigned === 1 ? '' : 's'},{' '}
            {reassignResult.runMembershipsReassigned} run membership{reassignResult.runMembershipsReassigned === 1 ? '' : 's'}.
            {reassignResult.skippedSealedRuns.length > 0 ? (
              <div style={{ marginTop: 6 }}>
                Kept on this user (closed or archived runs): {reassignResult.skippedSealedRuns.map((r) => `${r.runId.slice(-6)} (${r.caseCount})`).join(', ')}
              </div>
            ) : null}
            {reassignResult.libraryCasesKept > 0 ? (
              // BUG-408: library cases left where they are (an archived or deleting project, or the case Recycle Bin).
              <div style={{ marginTop: 6 }}>
                Kept on this user: {reassignResult.libraryCasesKept} library case{reassignResult.libraryCasesKept === 1 ? '' : 's'} (archived projects or the Recycle Bin)
              </div>
            ) : null}
            {reassignResult.runCasesKept > 0 || reassignResult.runMembershipsKept > 0 ? (
              // BUG-418: run work left where it is, every reason, in the preview's terms.
              <div style={{ marginTop: 6 }}>
                Kept on this user: {reassignResult.runCasesKept} run case assignment{reassignResult.runCasesKept === 1 ? '' : 's'} and{' '}
                {reassignResult.runMembershipsKept} team membership{reassignResult.runMembershipsKept === 1 ? '' : 's'} (closed, archived,
                Recycle Bin or still-building runs, or archived projects)
              </div>
            ) : null}
          </div>
        ) : null}
      </AdminModal>

      <AdminModal
        open={!!removeUser}
        title={`Remove ${removeUser ? formatAdminUserName(removeUser) : 'user'}?`}
        onClose={() => setRemoveUser(null)}
        footer={
          <>
            <button type="button" className="btn" onClick={() => setRemoveUser(null)} disabled={removing}>Cancel</button>
            <button
              type="button"
              className="btn"
              style={{ background: 'var(--fail)', color: 'var(--on-accent)', border: 'none' }}
              disabled={removing}
              onClick={() => {
                if (!removeUser) return
                setRemoving(true)
                void Promise.resolve(removeAdminUser(removeUser.id))
                  .then(() => loadDirectory())
                  .then(() => setRemoveUser(null))
                  .catch(() => {
                    /* toast already shown; keep modal open */
                  })
                  .finally(() => setRemoving(false))
              }}
            >
              {removing ? 'Removing…' : 'Remove account'}
            </button>
          </>
        }
      >
        <p style={{ fontSize: 12.5, color: 'var(--text2)', lineHeight: 1.55, marginBottom: 10 }}>
          This deactivates the account — the user can no longer sign in. Unlike Disable, Remove is recorded as a
          more final administrative action, but the account can still be reactivated later if needed.
        </p>
        <p style={{ fontSize: 12, color: 'var(--text2)', lineHeight: 1.55, background: 'var(--surface2)', border: '1px solid var(--border)', borderRadius: 5, padding: '8px 10px' }}>
          Audit Trail entries, assigned cases, and recorded results are <strong>retained</strong> and continue to show this
          user&apos;s name in strikethrough. Use <strong>Reassign…</strong> first if their open assignments should move
          to someone else — reassignment does not rewrite past execution or audit records.
        </p>
      </AdminModal>

      <AdminModal
        open={!!passwordUser}
        title={passwordUser ? `Password for ${formatAdminUserName(passwordUser)}` : 'Password'}
        onClose={() => { if (!passwordBusy) { setPasswordUser(null); setFormError('') } }}
        footer={
          <>
            <button type="button" className="btn" onClick={() => setPasswordUser(null)} disabled={passwordBusy}>Cancel</button>
            <button type="button" className="btn btn-p" onClick={() => void handlePasswordConfirm()} disabled={passwordBusy}>
              {passwordBusy ? 'Saving…' : passwordMode === 'set' ? 'Set password' : 'Regenerate password'}
            </button>
          </>
        }
      >
        <p style={{ fontSize: 12.5, color: 'var(--text2)', lineHeight: 1.55, marginBottom: 10 }}>
          This does <strong>not</strong> sign the user out. Sessions use a JWT that stays valid until it expires.
          To lock someone out, also <strong>Disable</strong> the account.
        </p>
        {passwordUser && sessionUserId && passwordUser.id === sessionUserId ? (
          <p style={{ fontSize: 12.5, color: 'var(--text2)', lineHeight: 1.55, marginBottom: 10 }}>
            You are changing <strong>your own</strong> password. This session will keep working; you will need the new
            value the next time you sign in.
          </p>
        ) : null}
        <div className="form-field" style={{ marginBottom: 10 }}>
          <label className="admin-check-row">
            <input type="radio" name="pw-mode" checked={passwordMode === 'generate'} onChange={() => setPasswordMode('generate')} />
            Generate a new random password
          </label>
          <label className="admin-check-row">
            <input type="radio" name="pw-mode" checked={passwordMode === 'set'} onChange={() => setPasswordMode('set')} />
            Set a specific password (min 12 characters)
          </label>
        </div>
        {passwordMode === 'set' ? (
          <div className="form-field">
            <label>New password</label>
            <input
              className="admin-inp"
              type="password"
              value={setPasswordValue}
              onChange={(e) => setSetPasswordValue(e.target.value)}
              autoComplete="new-password"
            />
          </div>
        ) : null}
        {formError ? <div className="admin-form-error">{formError}</div> : null}
      </AdminModal>

      <AdminModal
        open={!!revealedPassword}
        title={revealTitle}
        onClose={() => setRevealedPassword(null)}
        footer={
          <button type="button" className="btn btn-p" onClick={() => setRevealedPassword(null)}>Done</button>
        }
      >
        <p style={{ fontSize: 12.5, color: 'var(--text2)', lineHeight: 1.55, marginBottom: 10 }}>
          Shown once, copy it now. {revealNote}
        </p>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <code style={{ flex: 1, padding: '8px 10px', background: 'var(--surface2)', borderRadius: 5, wordBreak: 'break-all' }}>
            {revealedPassword}
          </code>
          <button
            type="button"
            className="btn"
            onClick={() => {
              if (!revealedPassword) return
              void navigator.clipboard.writeText(revealedPassword).then(() => setCopied(true))
            }}
          >
            {copied ? 'Copied' : 'Copy'}
          </button>
        </div>
      </AdminModal>
    </AdminPageShell>
  )
}
