/**
 * project-client.ts
 *
 * Real-backend project list/create, used to replace the fresh app's single
 * client-only "Demo Project" (DP) with the actual DB projects (Web App, Mobile App,
 * Viewer, Auth, Reporting, API Gateway — see packages/db/src/seed/ids.ts).
 *
 * Unlike api-client.ts (which targets the legacy /api/runs/* dev-header
 * auth), these calls hit the nested /api/projects/* routes, which use the
 * real NextAuth session cookie (resolveSessionActor) — no x-testlane-user-id
 * header needed. The browser sends the session cookie automatically on
 * same-origin fetches, so no extra headers are required here.
 */

import type { ApiErrorBody, ApiSuccessBody } from '@/lib/api/types'
import type { QueuedBulkJob } from './bulk-job-client'
import { testlaneFetch } from './fetch'

export class TestlaneApiError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    /** The error body's `details`, when the route sends them (BUG-169: the fresh reset counts). */
    public readonly details?: unknown,
    /** The error's request ID (`error.requestId`, also the `X-Request-Id` header; N-WI-22). */
    public readonly requestId?: string,
  ) {
    super(message)
    this.name = 'TestlaneApiError'
  }
}

async function parseResponse<T>(res: Response): Promise<T> {
  const json = (await res.json()) as ApiSuccessBody<T> | ApiErrorBody
  if (!res.ok) {
    const err = 'error' in json ? json.error : { code: 'UNKNOWN', message: res.statusText }
    throw new TestlaneApiError(
      err.code,
      err.message,
      'details' in err ? err.details : undefined,
      ('requestId' in err ? err.requestId : undefined) ?? res.headers.get('X-Request-Id') ?? undefined,
    )
  }
  return (json as ApiSuccessBody<T>).data
}

export interface RealProject {
  id: string
  slug: string
  name: string
  description: string | null
  status: string
  settings?: Record<string, string> | null
}

export async function fetchRealProjects(): Promise<RealProject[]> {
  const data = await parseResponse<{ projects: RealProject[] }>(
    await testlaneFetch('/api/projects', { credentials: 'same-origin' }),
  )
  return data.projects
}

/** SN-17: the active projects where the caller holds one permission (e.g. `testCases.create`). */
export async function fetchRealProjectsWithPermission(permission: string): Promise<RealProject[]> {
  const data = await parseResponse<{ projects: RealProject[] }>(
    await testlaneFetch(`/api/projects?permission=${encodeURIComponent(permission)}`, { credentials: 'same-origin' }),
  )
  return data.projects
}

export interface CreateRealProjectInput {
  slug: string
  name: string
  description?: string
}

export async function createRealProject(input: CreateRealProjectInput): Promise<RealProject> {
  return parseResponse<RealProject>(
    await testlaneFetch('/api/projects', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        slug: input.slug,
        name: input.name,
        description: input.description,
      }),
    }),
  )
}

export interface UpdateRealProjectInput {
  slug: string
  name: string
  description?: string | null
}

export async function updateRealProject(
  projectId: string,
  input: UpdateRealProjectInput,
): Promise<RealProject> {
  return parseResponse<RealProject>(
    await testlaneFetch(`/api/projects/${projectId}`, {
      method: 'PATCH',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    }),
  )
}

/** WI-102: archive a project (org admin, browser session); it disappears for everyone until restored. */
export async function archiveRealProject(projectId: string): Promise<RealProject> {
  return parseResponse<RealProject>(
    await testlaneFetch(`/api/projects/${projectId}/archive`, { method: 'POST', credentials: 'same-origin' }),
  )
}

/** WI-102: restore an archived project as it was. */
export async function restoreRealProject(projectId: string): Promise<RealProject> {
  return parseResponse<RealProject>(
    await testlaneFetch(`/api/projects/${projectId}/restore`, { method: 'POST', credentials: 'same-origin' }),
  )
}

export interface ArchivedRealProject extends RealProject {
  archivedAt: string | null
  archivedBy: { id: string; name: string } | null
}

/** WI-102: the effective org's archived projects (Admin › Projects, Archived view). */
export async function fetchArchivedProjects(): Promise<ArchivedRealProject[]> {
  const data = await parseResponse<{ projects: ArchivedRealProject[] }>(
    await testlaneFetch('/api/admin/projects/archived', { credentials: 'same-origin' }),
  )
  return data.projects
}

/** WI-102: whether this caller may delete a project here (ALLOW_PROJECT_DELETE and Delete projects, WI-140). */
export async function fetchProjectDeleteAvailability(): Promise<boolean> {
  const data = await parseResponse<{ allowed: boolean }>(
    await testlaneFetch('/api/admin/project-delete', { credentials: 'same-origin' }),
  )
  return data.allowed
}

/** WI-102: start the delete of an archived project (Delete projects, WI-140); the job id to follow. */
export async function deleteRealProject(projectId: string, confirmKey: string): Promise<{ jobId: string }> {
  return parseResponse<{ jobId: string }>(
    await testlaneFetch(`/api/projects/${projectId}`, {
      method: 'DELETE',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirmKey }),
    }),
  )
}

/** Mail Phase 4c — lazily mints the project's defect+ intake address (admin+). */
export async function fetchProjectDefectIntakeAddress(
  projectId: string,
): Promise<{ defectIntakeAddress: string; minted: boolean }> {
  return parseResponse<{ defectIntakeAddress: string; minted: boolean }>(
    await testlaneFetch(`/api/projects/${projectId}/settings`, {
      credentials: 'same-origin',
    }),
  )
}

export interface RealProjectMember {
  id: string
  name: string
  email: string
  role: string
  isActive: boolean
}

/** Users with access to this project — candidate pool for run-level assignment (Task 9 extension). */
export async function fetchRealProjectMembers(
  projectId: string,
  options?: { includeInactive?: boolean },
): Promise<RealProjectMember[]> {
  const params = options?.includeInactive ? '?includeInactive=true' : ''
  const data = await parseResponse<{ members: RealProjectMember[] }>(
    await testlaneFetch(`/api/projects/${projectId}/roles${params}`, { credentials: 'same-origin' }),
  )
  return data.members
}

/** WI-126: a member row for the Members tab on Project settings. */
export interface ManagedProjectMember {
  id: string
  name: string
  email: string
  isActive: boolean
  roleDefinitionId: string
  roleName: string
  orgRoleName: string
  /** WI-119: where to fetch the member's profile photo; null = initials. */
  avatarUrl?: string | null
  isSelf: boolean
  /** At or below the caller's level: the caller may change or remove them. */
  manageable: boolean
}

export interface AssignableProjectRole {
  id: string
  name: string
  level: number
  isBuiltIn: boolean
  /** The role can edit the project (manage its settings and members). */
  canManageProject: boolean
  /** The caller keeps Edit projects with this as their own project role (their org role may give it). */
  keepsActorManaging: boolean
}

export interface ProjectMembersForManagement {
  members: ManagedProjectMember[]
  assignableRoles: AssignableProjectRole[]
  actorIsLastManager: boolean
}

/** GET /api/projects/:id/members — WI-126, Edit projects on the project. */
export async function fetchProjectMembersForManagement(projectId: string): Promise<ProjectMembersForManagement> {
  return parseResponse<ProjectMembersForManagement>(
    await testlaneFetch(`/api/projects/${projectId}/members`, { credentials: 'same-origin' }),
  )
}

export interface ProjectMemberCandidate {
  id: string
  name: string
  email: string
}

/** GET /api/projects/:id/members/candidates — WI-126: org users the caller could add (server-side search). */
export async function searchProjectMemberCandidates(projectId: string, q: string): Promise<ProjectMemberCandidate[]> {
  const params = new URLSearchParams({ q })
  const data = await parseResponse<{ users: ProjectMemberCandidate[] }>(
    await testlaneFetch(`/api/projects/${projectId}/members/candidates?${params.toString()}`, { credentials: 'same-origin' }),
  )
  return data.users
}

/** POST /api/projects/:id/roles — grant or upsert one user's project role. */
export async function assignRealProjectRole(
  projectId: string,
  input: { userId: string; roleDefinitionId: string },
): Promise<void> {
  await parseResponse<{ ok: boolean }>(
    await testlaneFetch(`/api/projects/${projectId}/roles`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    }),
  )
}

/** DELETE /api/projects/:id/roles — drop one user's project_roles row. */
export async function unassignRealProjectRole(projectId: string, userId: string): Promise<void> {
  await parseResponse<{ ok: boolean }>(
    await testlaneFetch(`/api/projects/${projectId}/roles`, {
      method: 'DELETE',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId }),
    }),
  )
}

/** The seeded Demo Project's slug — see packages/db/src/seed/demo-project-seed.ts. */
export const DEMO_PROJECT_SLUG = 'dp'

/** Stable seed id for Demo Project — prefer this over key when renaming is allowed. */
export const DEMO_PROJECT_ID = '01SEED00000000000000000016'

/**
 * "Create Demo Project" — deep-clones the seeded Demo Project (folders,
 * cases, plans, runs, everything) into a brand new real project. Any active
 * user can call this (see the route/service file headers for why it's not
 * admin-gated like createRealProject above). BUG-274: a project of 1,000
 * cases or more is cloned by a background job: the answer is then the queued
 * job (`isQueuedBulkJob` tells them apart).
 */
export async function cloneRealProject(sourceProjectId: string): Promise<RealProject | QueuedBulkJob> {
  return parseResponse<RealProject | QueuedBulkJob>(
    await testlaneFetch(`/api/projects/${sourceProjectId}/clone`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    }),
  )
}

/** VF-28 — is the reset capability enabled in this environment? */
export async function fetchWorkspaceResetAvailability(): Promise<boolean> {
  try {
    const data = await parseResponse<{ allowed: boolean }>(
      await testlaneFetch('/api/admin/reset', { credentials: 'same-origin' }),
    )
    return data.allowed === true
  } catch {
    return false
  }
}

/** BUG-169: what a reset would delete, counted on the server. */
export interface WorkspaceResetCounts {
  projects: number
  testCases: number
  testRuns: number
  testPlans: number
  folders: number
  users: number
}

export type WorkspaceResetScope = 'full' | 'test-data' | { projectId: string }

/** BUG-169: the counts a reset would delete, shown before its confirmation (same gates and refusals as the reset). */
export async function fetchResetPreview(scope: WorkspaceResetScope): Promise<WorkspaceResetCounts> {
  const params = new URLSearchParams(
    typeof scope === 'string' ? { scope } : { scope: 'project', projectId: scope.projectId },
  )
  const data = await parseResponse<{ counts: WorkspaceResetCounts }>(
    await testlaneFetch(`/api/admin/reset/preview?${params.toString()}`, { credentials: 'same-origin' }),
  )
  return data.counts
}

async function postReset(url: string, confirmedCounts: WorkspaceResetCounts): Promise<void> {
  await parseResponse<{ ok: boolean }>(
    await testlaneFetch(url, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirmedCounts }),
    }),
  )
}

/**
 * "Reset workspace" — wipes ALL projects/data and re-inserts the default
 * seed baseline (Demo Project fully seeded + Web App/Mobile App/Admin Portal/Payments API/Billing
 * empty). Super Admin only (server-enforced). Local-dev/demo tool. BUG-169:
 * refused (RESET_COUNTS_CHANGED) unless `confirmedCounts` still match.
 */
export async function resetRealWorkspace(confirmedCounts: WorkspaceResetCounts): Promise<void> {
  await postReset('/api/admin/reset', confirmedCounts)
}

/** Clear one project's test content while preserving the project and access configuration. */
export async function resetRealProjectData(projectId: string, confirmedCounts: WorkspaceResetCounts): Promise<void> {
  await postReset(`/api/admin/reset/project/${projectId}`, confirmedCounts)
}

/** Clear test content across the organisation's active projects while preserving users, roles, and custom fields. */
export async function resetRealTestData(confirmedCounts: WorkspaceResetCounts): Promise<void> {
  await postReset('/api/admin/reset/test-data', confirmedCounts)
}
