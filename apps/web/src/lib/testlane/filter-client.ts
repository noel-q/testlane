/**
 * filter-client.ts — saved filters + dashboard layout (mvp-completion task-03).
 */

import type {
  DashboardLayout,
  SavedCaseFilterPayload,
  SavedFilter,
  SavedFilterSurface,
  SavedRunFilterPayload,
} from '@/fresh/data/demo-model'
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

type ViewContext = 'cases' | 'runs' | 'plans' | 'audit'

export function surfaceToViewContext(surface: SavedFilterSurface): ViewContext {
  switch (surface) {
    case 'testcases':
      return 'cases'
    case 'testruns':
      return 'runs'
    default: {
      const _exhaustive: never = surface
      return _exhaustive
    }
  }
}

export function viewContextToSurface(ctx: string): SavedFilterSurface | null {
  if (ctx === 'cases') return 'testcases'
  if (ctx === 'runs') return 'testruns'
  return null
}

export interface RealSavedFilter {
  id: string
  userId: string
  projectId: string | null
  viewContext: ViewContext
  name: string
  filterState: unknown
  /** Present on the API DTO but unused in UI (S2-06 — pin toggle deferred). */
  isPinned: boolean
  createdAt: string
  updatedAt: string
}

export function realFilterToLocal(f: RealSavedFilter): SavedFilter | null {
  const surface = viewContextToSurface(f.viewContext)
  if (!surface) return null
  if (!f.projectId) {
    console.warn(
      '[testlane] Skipping org-wide saved filter (null projectId) — project sync only loads project-scoped filters:',
      f.id,
    )
    return null
  }
  const state = (f.filterState ?? {}) as {
    caseFilter?: SavedCaseFilterPayload
    runFilter?: SavedRunFilterPayload
  }
  return {
    id: f.id,
    projectId: f.projectId,
    surface,
    name: f.name,
    createdAt: f.createdAt,
    ...(state.caseFilter ? { caseFilter: state.caseFilter } : {}),
    ...(state.runFilter ? { runFilter: state.runFilter } : {}),
  }
}

export async function fetchRealSavedFilters(projectId: string): Promise<RealSavedFilter[]> {
  const data = await parseResponse<{ filters: RealSavedFilter[] }>(
    await testlaneFetch(`/api/projects/${projectId}/saved-filters`, { credentials: 'same-origin' }),
  )
  return data.filters
}

export async function createRealSavedFilter(
  projectId: string,
  body: { viewContext: ViewContext; name: string; filterState: unknown },
): Promise<RealSavedFilter> {
  return parseResponse<RealSavedFilter>(
    await testlaneFetch(`/api/projects/${projectId}/saved-filters`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )
}

export async function renameRealSavedFilter(
  projectId: string,
  filterId: string,
  name: string,
): Promise<RealSavedFilter> {
  return parseResponse<RealSavedFilter>(
    await testlaneFetch(`/api/projects/${projectId}/saved-filters/${filterId}`, {
      method: 'PATCH',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    }),
  )
}

export async function deleteRealSavedFilter(projectId: string, filterId: string): Promise<void> {
  await parseResponse<{ ok: boolean }>(
    await testlaneFetch(`/api/projects/${projectId}/saved-filters/${filterId}`, {
      method: 'DELETE',
      credentials: 'same-origin',
    }),
  )
}

export interface RealDashboardLayout {
  id: string
  userId: string
  projectId: string | null
  order: string[]
  hidden: string[]
  grid: DashboardLayout['grid']
}

export async function fetchRealDashboardLayout(
  projectId: string,
): Promise<DashboardLayout | null> {
  const data = await parseResponse<{ layout: RealDashboardLayout | null }>(
    await testlaneFetch(`/api/projects/${projectId}/dashboard-layout`, { credentials: 'same-origin' }),
  )
  if (!data.layout) return null
  return { order: data.layout.order, hidden: data.layout.hidden, grid: data.layout.grid ?? [] }
}

export async function upsertRealDashboardLayout(
  projectId: string,
  layout: DashboardLayout,
): Promise<DashboardLayout> {
  const data = await parseResponse<RealDashboardLayout>(
    await testlaneFetch(`/api/projects/${projectId}/dashboard-layout`, {
      method: 'PUT',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(layout),
    }),
  )
  return { order: data.order, hidden: data.hidden, grid: data.grid ?? [] }
}

export async function updateRealProjectSettings(
  projectId: string,
  settings: Record<string, string>,
): Promise<void> {
  await parseResponse(
    await testlaneFetch(`/api/projects/${projectId}/settings`, {
      method: 'PATCH',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings }),
    }),
  )
}
