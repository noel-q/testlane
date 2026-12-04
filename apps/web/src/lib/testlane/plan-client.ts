/**
 * plan-client.ts
 *
 * Real-backend test plan CRUD for the Plans screen-wiring pass (mvp-backend).
 * Same pattern as case-client.ts: nested /api/projects/[projectId]/plans/*
 * routes, real session-cookie auth.
 *
 * GAP-01: authored query DEFINITIONS persist on test_plans.query_definition.
 * Resolution is server-authoritative via `@testlane/db/predicates` (plan-parity,
 * emptyMeans: 'none'). create/update with queryDefinition rewrite
 * test_plan_cases; spawn calls POST .../plans/:planId/resolve first so
 * TestRunService.createRun() snapshots a freshly resolved list. Preview
 * (POST .../plans/resolve) answers per-group and total counts without writing.
 * A server plan with NO stored definition still falls back to a synthesized
 * `static` query group from its server case list.
 *
 * planKey: the server's `PLAN-<nnn>` ref is used directly (slugToPlanKey in
 * demo-model.ts was taught to recognise it) — not reformatted to the local
 * `TP-<nnnnn>` convention, same principle as case refs.
 */

import type { TestPlan, TestQuery } from '@/fresh/data/demo-model'
import type { ApiErrorBody, ApiSuccessBody } from '@/lib/api/types'
import { TestlaneApiError } from './project-client'
import { isQueuedBulkJob, pollBulkJob, type QueuedBulkJob } from './bulk-job-client'
import { testlaneFetch } from './fetch'

async function parseResponse<T>(res: Response): Promise<T> {
  const json = (await res.json()) as ApiSuccessBody<T> | ApiErrorBody
  if (!res.ok) {
    const err = 'error' in json ? json.error : { code: 'UNKNOWN', message: res.statusText }
    throw new TestlaneApiError(err.code, err.message)
  }
  return (json as ApiSuccessBody<T>).data
}

// ---------------------------------------------------------------------------
// Server DTO shapes (JSON-serialised PlanListItem / PlanDetail from
// packages/db/services/TestPlanService.ts)
// ---------------------------------------------------------------------------

export type RealPlanStatus = 'draft' | 'active' | 'archived'

export interface RealPlanSummary {
  id: string
  planRef: string
  projectId: string
  title: string
  description: string | null
  status: RealPlanStatus
  environment: string | null
  ownerId: string | null
  assigneeIds: string[]
  createdBy: string | null
  /** WI-106: the creator's name and whether they're active, looked up by id (not through membership). */
  createdByName?: string | null
  createdByIsActive?: boolean | null
  /**
   * The authored TestQuery[] definition (GAP-01 Option a), or null when the
   * plan has no stored definition (fall back to a synthesized static group).
   * Structurally identical to the frontend TestQuery, so typed as such.
   */
  queryDefinition: TestQuery[] | null
  caseCount: number
  createdAt: string
  updatedAt: string
}

/** BUG-301: a list row is the summary with `caseCount`; the list carries no case ids. */
export type RealPlanListItem = RealPlanSummary

export interface RealPlanDetail extends RealPlanSummary {
  cases: Array<{ testCaseId: string; caseRef: string; title: string; position: number }>
}

// ---------------------------------------------------------------------------
// Fetch functions
// ---------------------------------------------------------------------------

/** Recycled (archived) plans are excluded server-side — matches the local
 * model, where deletePlan() removes the plan from state (the server recycles). */
export async function fetchRealPlans(projectId: string): Promise<RealPlanListItem[]> {
  const data = await parseResponse<{ plans: RealPlanListItem[]; hasMore: boolean }>(
    await testlaneFetch(`/api/projects/${projectId}/plans`, { credentials: 'same-origin' }),
  )
  return data.plans
}

export async function fetchRealPlansPage(
  projectId: string,
  { limit, offset, archived }: { limit: number; offset: number; archived?: boolean },
): Promise<{ plans: RealPlanListItem[]; hasMore: boolean }> {
  const params = new URLSearchParams({
    limit: String(limit),
    offset: String(offset),
  })
  if (archived) params.set('archived', 'true')
  return parseResponse<{ plans: RealPlanListItem[]; hasMore: boolean }>(
    await testlaneFetch(`/api/projects/${projectId}/plans?${params.toString()}`, {
      credentials: 'same-origin',
    }),
  )
}

/**
 * BUG-301: a plan's member case ids in position order, ids only. Read for a plan with no stored query (made
 * through the API or an importer with case ids alone), whose ids the list no longer carries.
 */
export async function fetchRealPlanCaseIds(projectId: string, planId: string): Promise<string[]> {
  const data = await parseResponse<{ caseIds: string[] }>(
    await testlaneFetch(`/api/projects/${projectId}/plans/${planId}/cases`, { credentials: 'same-origin' }),
  )
  return data.caseIds
}

/** WI-21: one plan by its key (`plan_ref`), active or archived; null when the key is missing or in the Recycle Bin. */
export async function fetchRealPlanByRef(projectId: string, planRef: string): Promise<RealPlanListItem | null> {
  const params = new URLSearchParams({ planRef })
  const data = await parseResponse<{ plans: RealPlanListItem[]; hasMore: boolean }>(
    await testlaneFetch(`/api/projects/${projectId}/plans?${params.toString()}`, {
      credentials: 'same-origin',
    }),
  )
  return data.plans[0] ?? null
}

export interface RealPlanRunStats {
  planId: string
  openRunCount: number
  lastRunAt: string | null
}

/** Server-side open-run counts per plan (PERF-3a / RUNS-26). */
export async function fetchRealPlanRunStats(projectId: string): Promise<RealPlanRunStats[]> {
  const data = await parseResponse<{ stats: RealPlanRunStats[] }>(
    await testlaneFetch(`/api/projects/${projectId}/plan-run-stats`, { credentials: 'same-origin' }),
  )
  return data.stats
}

/** F1/FU-1: a create of 1,000 cases or more answers 202 with the job building the plan (hidden until it finishes). */
type QueuedPlanCreate = QueuedBulkJob & { planId: string; planRef: string }

export async function createRealPlan(
  projectId: string,
  body: { title: string; description?: string; caseIds?: string[]; queryDefinition?: TestQuery[] | null },
): Promise<RealPlanSummary> {
  // BUG-216: plan writes answer with the summary (`caseCount`, no `cases`).
  const data = await parseResponse<RealPlanSummary | QueuedPlanCreate>(
    await testlaneFetch(`/api/projects/${projectId}/plans`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )
  if (!isQueuedBulkJob(data)) return data
  // Wait for the job, then read the finished plan's summary by its key (the plan can't be read while it builds).
  const queued = data as QueuedPlanCreate
  const job = await pollBulkJob(queued.jobId)
  if (job.status !== 'succeeded') {
    throw new TestlaneApiError('JOB_FAILED', job.lastError ?? 'Could not create the plan.')
  }
  const plan = await fetchRealPlanByRef(projectId, queued.planRef)
  if (!plan) throw new TestlaneApiError('PLAN_NOT_FOUND', 'The new plan could not be found.')
  return plan
}

/**
 * F1/FU-1: new queries that resolve to 1,000 cases or more answer 202 with the plan_set_cases job that writes them
 * (the plan refuses other changes meanwhile); this waits for the job, as persistRealPlanResolution does, then reads
 * the plan's summary (by `planRef` when the caller has it, else the plan itself).
 */
export async function updateRealPlan(
  projectId: string,
  planId: string,
  body: { title?: string; description?: string | null; queryDefinition?: TestQuery[] | null },
  opts: { planRef?: string } = {},
): Promise<RealPlanSummary> {
  const data = await parseResponse<RealPlanSummary | QueuedBulkJob>(
    await testlaneFetch(`/api/projects/${projectId}/plans/${planId}`, {
      method: 'PATCH',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )
  if (!isQueuedBulkJob(data)) return data
  const job = await pollBulkJob(data.jobId)
  if (job.status !== 'succeeded') {
    throw new TestlaneApiError('JOB_FAILED', job.lastError ?? 'Could not update plan cases.')
  }
  const byRef = opts.planRef ? await fetchRealPlanByRef(projectId, opts.planRef) : null
  if (byRef) return byRef
  const { cases: _cases, ...summary } = await fetchRealPlan(projectId, planId)
  return summary
}

export interface RealPlanQueryResolution {
  /** At most 1,000 ids (BUG-301); `total` is the full distinct count. */
  caseIds: string[]
  /** Each group's ids, at most 1,000; `countsByQueryId` has the full counts. */
  byQueryId: Record<string, string[]>
  /** BUG-301: optional, so an older server's answer still parses. */
  total?: number
  countsByQueryId?: Record<string, number>
  truncated?: boolean
}

/** Preview resolution without writing test_plan_cases. */
export async function previewRealPlanQueries(
  projectId: string,
  queryDefinition: TestQuery[],
): Promise<RealPlanQueryResolution> {
  return parseResponse<RealPlanQueryResolution>(
    await testlaneFetch(`/api/projects/${projectId}/plans/resolve`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ queryDefinition }),
    }),
  )
}

/**
 * Re-resolve the stored definition and rewrite test_plan_cases. Resolves when the server has finished, with nothing:
 * its callers only wait for it (BUG-216: no full detail fetched after a job).
 */
export async function persistRealPlanResolution(
  projectId: string,
  planId: string,
): Promise<void> {
  const data = await parseResponse<RealPlanSummary | QueuedBulkJob>(
    await testlaneFetch(`/api/projects/${projectId}/plans/${planId}/resolve`, {
      method: 'POST',
      credentials: 'same-origin',
    }),
  )
  if (isQueuedBulkJob(data)) {
    const job = await pollBulkJob(data.jobId)
    if (job.status !== 'succeeded' || !job.resultEntityId) {
      throw new TestlaneApiError('JOB_FAILED', job.lastError ?? 'Could not update plan cases.')
    }
  }
}

/** Server-side this recycles (status = 'archived' + recycledAt). */
export async function recycleRealPlan(projectId: string, planId: string): Promise<void> {
  await parseResponse<{ ok: boolean }>(
    await testlaneFetch(`/api/projects/${projectId}/plans/${planId}`, {
      method: 'DELETE',
      credentials: 'same-origin',
    }),
  )
}

export async function archiveRealPlan(projectId: string, planId: string): Promise<void> {
  await parseResponse<{ ok: boolean }>(
    await testlaneFetch(`/api/projects/${projectId}/plans/${planId}/archive`, {
      method: 'POST',
      credentials: 'same-origin',
    }),
  )
}

export async function unarchiveRealPlan(projectId: string, planId: string): Promise<void> {
  await parseResponse<{ ok: boolean }>(
    await testlaneFetch(`/api/projects/${projectId}/plans/${planId}/unarchive`, {
      method: 'POST',
      credentials: 'same-origin',
    }),
  )
}

export async function restoreRealPlan(projectId: string, planId: string): Promise<void> {
  await parseResponse<{ ok: boolean }>(
    await testlaneFetch(`/api/projects/${projectId}/plans/${planId}/restore`, {
      method: 'POST',
      credentials: 'same-origin',
    }),
  )
}

export async function fetchRealPlan(projectId: string, planId: string): Promise<RealPlanDetail> {
  return parseResponse<RealPlanDetail>(
    await testlaneFetch(`/api/projects/${projectId}/plans/${planId}`, {
      credentials: 'same-origin',
    }),
  )
}

// ---------------------------------------------------------------------------
// Adapters
// ---------------------------------------------------------------------------

/**
 * Server plan -> frontend TestPlan. GAP-01 Option (a): when the server has a
 * stored `queryDefinition`, it IS the plan's queries (authored dynamic queries
 * survive a fresh browser/reseed — the whole point). Only when it's null (a
 * legacy plan with no stored definition) do we fall back to the synthesized
 * static query group built from the server's resolved case list, so the Plans
 * UI still works on it unchanged.
 */
function asPlanStatus(status: string | undefined): TestPlan['status'] | undefined {
  if (status === 'draft' || status === 'active' || status === 'archived') return status
  if (!status) return undefined
  return 'active'
}

/**
 * A plan with no stored query (null or empty), as the list, the merge and N-BUG-15 read it.
 */
export function hasNoStoredQuery(p: Pick<RealPlanSummary, 'queryDefinition'>): boolean {
  return !p.queryDefinition || p.queryDefinition.length === 0
}

/**
 * The adapter for a list row (BUG-301: no case ids). A plan with a stored query is complete. A plan with no stored
 * query gets its synthesised static group, empty until `ensurePlanCaseIds` fills it; while it has cases to load it is
 * marked `caseIdsPending`, so nothing saves the empty group over the plan's real cases.
 */
export function realPlanToLocal(p: RealPlanListItem): TestPlan {
  return planToLocal(p, null)
}

function planToLocal(p: RealPlanSummary, caseIds: string[] | null): TestPlan {
  const noStoredQuery = hasNoStoredQuery(p)
  const pending = noStoredQuery && caseIds === null && p.caseCount > 0
  const queries: TestQuery[] = noStoredQuery
    ? [
        {
          id: `q-server-${p.id}`,
          title: 'Cases',
          type: 'static',
          caseIds: caseIds ?? [],
        },
      ]
    : p.queryDefinition!
  const status = asPlanStatus(p.status)
  return {
    id: p.id,
    planKey: p.planRef,
    projectId: p.projectId,
    title: p.title,
    description: p.description ?? undefined,
    createdBy: p.createdBy,
    createdByName: p.createdByName ?? null,
    createdByIsActive: p.createdByIsActive ?? null,
    createdAt: p.createdAt,
    queries,
    ...(caseIds !== null ? { resolvedCaseIds: caseIds } : {}),
    resolvedCaseCount: p.caseCount,
    ...(pending ? { caseIdsPending: true } : {}),
    ...(status ? { status } : {}),
  }
}

/**
 * BUG-216: a plan write's answer (no case list). Queries come from the stored definition when it has entries, else
 * from the plan as the client already had it (a title-only edit of an old static plan keeps its group). A plan with no
 * definition and no cases (a new, empty plan) gets the same empty static group a list item would. The count is the
 * server's `caseCount`; `resolvedCaseIds` is left out, since the client no longer has the list.
 */
export function realPlanSummaryToLocal(p: RealPlanSummary, previous?: TestPlan): TestPlan {
  const local = planToLocal(p, null)
  if (!hasNoStoredQuery(p)) return local
  // No stored query: keep the plan's group as the client had it (and whether its ids are still loading); with no
  // previous copy, the list adapter's group (pending when the plan has cases).
  if (previous) {
    const { caseIdsPending: _pending, ...rest } = local
    return { ...rest, queries: previous.queries, ...(previous.caseIdsPending ? { caseIdsPending: true } : {}) }
  }
  return local
}

/** Same adapter for PlanDetail responses (create/update/setPlanCases). */
export function realPlanDetailToLocal(p: RealPlanDetail): TestPlan {
  return planToLocal(p, p.cases.map((c) => c.testCaseId))
}
