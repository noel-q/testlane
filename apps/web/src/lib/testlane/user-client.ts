/**
 * user-client.ts
 *
 * Real-backend user list/create/update for the Admin panel wiring pass
 * (mvp-backend Phase 7). Targets Phase 1's /api/users/* routes (real session
 * auth, global-admin-gated server-side).
 *
 * Role model: Admin-panel roles persist via `users.roleDefinitionId`.
 *
 * Invitation email is queued server-side unless `silentInvite` is true. The
 * invite response carries a one-time password only when no email was queued
 * (silent invite, suppressed address, failed enqueue; never for SSO), plus
 * `inviteEmail`. Never send a password from this client module.
 */

import type { AdminUser } from '@/fresh/data/demo-model'
import { BUILTIN_ROLE_LEVELS } from '@/fresh/data/rbac'
import type { ApiErrorBody, ApiSuccessBody } from '@/lib/api/types'
import { TestlaneApiError } from './project-client'
import { testlaneFetch } from './fetch'

async function parseResponse<T>(res: Response): Promise<T> {
  const json = (await res.json()) as ApiSuccessBody<T> | ApiErrorBody
  if (!res.ok) {
    const err = 'error' in json ? json.error : { code: 'UNKNOWN', message: res.statusText }
    throw new TestlaneApiError(err.code, err.message)
  }
  return (json as ApiSuccessBody<T>).data
}

/** One project membership on a `GET /api/users` row (BUG-202). */
export interface RealUserProjectRole {
  projectId: string
  roleDefinitionId: string
}

/** JSON-serialised UserSummary from packages/db/services/UserService.ts. */
export interface RealUser {
  id: string
  name: string
  email: string
  roleDefinitionId: string
  roleName: string
  isActive: boolean
  lastLoginAt: string | null
  /** WI-119: where to fetch the user's profile photo; null = initials. Optional for older responses. */
  avatarUrl?: string | null
  /** `GET /api/users` only: memberships on active projects (BUG-202). Optional for older responses. */
  projectRoles?: RealUserProjectRole[]
  /** N-WI-22: support standing; null = not support staff. Optional for older responses. */
  support?: { tier: 'sda' | 'se'; lead: boolean } | null
}

/**
 * Map a /api/users row onto the Admin panel's local user shape. With `access`, `projectAccess`
 * is the real one (BUG-202): `['__all__']` for an Administrator-level role, else the member
 * projects' keys, sorted. Without it (Role Management), every user stays `['__all__']`.
 */
export function realUserToLocal(
  user: RealUser,
  roles: ReadonlyArray<{ id: string; name: string }>,
  access?: {
    projectKeyById: ReadonlyMap<string, string>
    roleLevelById: ReadonlyMap<string, number>
  },
): AdminUser {
  const roleName =
    roles.find((r) => r.id === user.roleDefinitionId)?.name ?? user.roleName ?? 'Editor'
  const [firstName, ...restName] = user.name.trim().split(/\s+/)
  return {
    id: user.id,
    firstName: firstName || user.name,
    lastName: restName.join(' '),
    name: user.name,
    email: user.email,
    role: roleName,
    status: user.isActive ? 'Active' : 'Disabled',
    lastLoginAt: user.lastLoginAt ? new Date(user.lastLoginAt).getTime() : 0,
    projectAccess: access ? realProjectAccessKeys(user, access) : ['__all__'],
    avatarUrl: user.avatarUrl ?? null,
  }
}

function realProjectAccessKeys(
  user: RealUser,
  access: { projectKeyById: ReadonlyMap<string, string>; roleLevelById: ReadonlyMap<string, number> },
): string[] {
  const level = access.roleLevelById.get(user.roleDefinitionId)
  // Administrator level or better reaches every project through the org role (isOrgAdminLevel).
  if (level !== undefined && level <= BUILTIN_ROLE_LEVELS.Administrator) return ['__all__']
  const keys = (user.projectRoles ?? [])
    .map((m) => access.projectKeyById.get(m.projectId))
    .filter((k): k is string => !!k)
  return [...new Set(keys)].sort()
}

export async function fetchRealUsers(): Promise<RealUser[]> {
  const data = await parseResponse<{ users: RealUser[] }>(
    await testlaneFetch('/api/users', { credentials: 'same-origin' }),
  )
  return data.users
}

/**
 * WI-219: Admin › Users as a PDF. The page posts its filtered rows (the six CSV strings) and the filter line; the
 * server renders the print HTML up to the organisation's PDF export row limit. Errors come back as JSON.
 */
export async function printRealUsers(body: { filtersText: string; rows: string[][] }): Promise<string> {
  const res = await testlaneFetch('/api/admin/users/print', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!res.ok) await parseResponse<never>(res)
  return res.text()
}

/** What happened to the invite email (N-BUG-1). `not_sent`: silent invite or a failed enqueue. */
export type InviteEmailStatus = 'queued' | 'suppressed' | 'not_sent'

/**
 * WI-130: a project the server couldn't give or take away. Pinned field names: must match
 * packages/db/services/UserProjectAccessService.ts UserProjectAccessError. `key` is null for an ID
 * that isn't an active project of the organisation.
 */
export interface UserProjectAccessError {
  projectId: string
  key: string | null
  code: string
  message: string
}

export async function createRealUser(input: {
  email: string
  name: string
  role: string
  roleDefinitionId: string
  /** When true, server creates the user but does not queue an invite email. */
  silentInvite?: boolean
  /** WI-109: a Super Admin inviting another org's Administrator; omitted = the caller's org. */
  orgId?: string
  /** WI-130: project access granted on the server with the invite (the user's org role). */
  projectIds?: string[]
  allProjects?: boolean
}): Promise<RealUser & { temporaryPassword?: string; inviteEmail: InviteEmailStatus; projectErrors: UserProjectAccessError[] }> {
  return parseResponse<RealUser & { temporaryPassword?: string; inviteEmail: InviteEmailStatus; projectErrors: UserProjectAccessError[] }>(
    await testlaneFetch('/api/users', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: input.email,
        name: input.name,
        roleDefinitionId: input.roleDefinitionId,
        silentInvite: input.silentInvite === true,
        ...(input.orgId ? { orgId: input.orgId } : {}),
        ...(input.allProjects ? { allProjects: true } : {}),
        ...(!input.allProjects && input.projectIds?.length ? { projectIds: input.projectIds } : {}),
      }),
    }),
  )
}

/** WI-111: one row of an Invite from CSV upload, `index` = its row number in the file. */
export interface BulkInviteRowInput {
  index: number
  email: string
  firstName: string
  lastName: string
  role?: string
  projects?: string[]
}

export interface BulkInviteBody {
  validateOnly?: boolean
  silentInvite?: boolean
  rows: BulkInviteRowInput[]
}

/** One row's outcome from `POST /api/users/bulk` (`UserBulkInviteService.ts`). */
export interface BulkInviteItem {
  index: number
  status: 'ok' | 'created' | 'error'
  email: string
  name: string
  roleName: string
  projectKeys: string[]
  projectsIgnored?: boolean
  code?: string
  message?: string
  id?: string
  inviteEmail?: InviteEmailStatus
  /** Shown once, in the results download only. */
  temporaryPassword?: string
  projectErrors?: Array<{ key: string; code: string; message: string }>
}

export interface BulkInviteResult {
  mode: 'validate' | 'commit'
  total: number
  ok: number
  created: number
  errors: number
  items: BulkInviteItem[]
}

/** WI-111: validate up to 500 rows (`validateOnly`) or invite up to 50 in one request. */
export async function bulkInviteRealUsers(body: BulkInviteBody): Promise<BulkInviteResult> {
  return parseResponse<BulkInviteResult>(
    await testlaneFetch('/api/users/bulk', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )
}

export async function setRealUserPassword(
  userId: string,
  password?: string,
): Promise<RealUser & { temporaryPassword: string; mode: 'generated' | 'admin-supplied' }> {
  return parseResponse<RealUser & { temporaryPassword: string; mode: 'generated' | 'admin-supplied' }>(
    await testlaneFetch(`/api/users/${userId}/password`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(password === undefined ? {} : { password }),
    }),
  )
}

/** N-WI-2: send the invite again to an active user who has never signed in. */
export async function resendRealUserInvite(
  userId: string,
): Promise<{ inviteEmail: 'queued' | 'suppressed' }> {
  return parseResponse<{ inviteEmail: 'queued' | 'suppressed' }>(
    await testlaneFetch(`/api/users/${userId}/resend-invite`, {
      method: 'POST',
      credentials: 'same-origin',
    }),
  )
}

export async function updateRealUser(
  userId: string,
  patch: {
    name?: string
    isActive?: boolean
    roleDefinitionId?: string
    /** WI-120: browser sessions only; the server lowercases it. */
    email?: string
    /** WI-130: given (with the org role after this save) and taken away on the server, after the fields. */
    addProjectIds?: string[]
    removeProjectIds?: string[]
  },
): Promise<RealUser & { projectErrors: UserProjectAccessError[] }> {
  return parseResponse<RealUser & { projectErrors: UserProjectAccessError[] }>(
    await testlaneFetch(`/api/users/${userId}`, {
      method: 'PATCH',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    }),
  )
}

/** Pinned field names — must match packages/db/services/UserService.ts ReassignmentResult. */
export interface ReassignmentResult {
  libraryCasesReassigned: number
  /** BUG-408: library cases that stay with the user (archived or deleting projects, or the case Recycle Bin). */
  libraryCasesKept: number
  runCasesReassigned: number
  runMembershipsReassigned: number
  /** BUG-418: run cases that stay with the user, every kept reason (as the preview's `runCaseKeptCount`). */
  runCasesKept: number
  /** BUG-418: team memberships that stay with the user, every kept reason (as the preview's `runMembershipKeptCount`). */
  runMembershipsKept: number
  /** BUG-333: Closed (`sealed`) and Archived (`archived`) runs where the user keeps their run cases. */
  skippedSealedRuns: Array<{ runId: string; caseCount: number; status: 'sealed' | 'archived' }>
}

export interface UserHoldingsSummary {
  /** BUG-334, BUG-408: what the reassign moves. */
  libraryCaseCount: number
  runCaseCount: number
  runMembershipCount: number
  /**
   * BUG-334, BUG-408: what stays with the user (Closed, Archived, Recycle Bin or still building runs; anything in an
   * archived or deleting project; library cases in the case Recycle Bin).
   */
  libraryCaseKeptCount: number
  runCaseKeptCount: number
  runMembershipKeptCount: number
}

export async function fetchUserHoldings(userId: string): Promise<UserHoldingsSummary> {
  return parseResponse<UserHoldingsSummary>(
    await testlaneFetch(`/api/users/${userId}/holdings`, { credentials: 'same-origin' }),
  )
}

export async function reassignRealUserHoldings(
  fromUserId: string,
  toUserId: string,
): Promise<ReassignmentResult> {
  return parseResponse<ReassignmentResult>(
    await testlaneFetch(`/api/users/${fromUserId}/reassign`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toUserId }),
    }),
  )
}

/** Permanent removal (close-out Area M) — distinct from disable. */
export async function deleteRealUser(userId: string): Promise<void> {
  await parseResponse<{ deleted: boolean }>(
    await testlaneFetch(`/api/users/${userId}`, {
      method: 'DELETE',
      credentials: 'same-origin',
    }),
  )
}
