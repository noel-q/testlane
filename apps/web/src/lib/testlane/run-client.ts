/**
 * run-client.ts
 *
 * Real-backend test run fetch/create/update + case-result recording for the
 * Runs screen-wiring pass (mvp-backend Phase 4 — the LAST screen). Same
 * pattern as case-/plan-client, with one difference: these routes are the
 * pre-existing, flat /api/runs/* family (projectId as query/body param, not a
 * route segment), whose auth is real-session-only as of GLOB-21 (Task 2,
 * audit-sweep) — see apps/web/src/lib/api/session.ts resolveSessionActor().
 *
 * Adapter decisions (Phase 4):
 *   - runKey: the server's runRef ('RUN-0042') is used directly — run URLs
 *     (/tr/<runKey>) pass the key through verbatim with no prefix mangling,
 *     so no route-parsing change is needed (unlike plans' slugToPlanKey fix).
 *   - executions are keyed by the LIVE test case id (RunCaseResultItem's
 *     testCaseId), matching the local DemoRun model. The testRunCaseId needed
 *     for result-recording writes is tracked separately by FreshProvider
 *     (runCaseIdsRef) — it is deliberately not stored in DemoRun, which
 *     screens treat as a purely-local shape.
 *   - stepResults: now backed by run_step_results (new-tables candidate, Phase
 *     A). The server list response carries a `steps` layer per run case (each
 *     step snapshot's id, live originalStepId, position, and status), which
 *     realRunToLocal folds into CaseExecution.stepResults keyed by the live
 *     step id. Writes go through recordRealStepResult, addressed by step
 *     snapshot id (runStepSnapshotMap bridges live step id → snapshot id).
 *   - executionLog: now server-backed by run_case_events (new-tables candidate,
 *     Phase B). The list response carries an `events` array (one 'created' per
 *     case at spawn, one 'result' per status transition), which realRunToLocal
 *     reconstructs into ExecutionLogEntry[] keyed by live test case id — so the
 *     dashboard's week-over-week trend counts and per-case history work for
 *     synced real runs, not just local ones. actorId → display name via the
 *     same seed-user map as executedBy; a stable id is synthesized per event.
 *   - defects: active run_defect_links come back as external defect refs
 *     (strings) and map onto CaseExecution.defects, which the UI already
 *     renders as "legacy external keys".
 */

import type { CaseExecution, CaseTemplate, DemoRun, ExecStatus, ExecutionLogEntry } from '@/fresh/data/demo-model'
import { EXEC_TO_LEGACY, LEGACY_TO_EXEC, type ResultStatus } from '@/fresh/data/demo-model'
import type { ApiErrorBody, ApiSuccessBody } from '@/lib/api/types'
import type { CaseBulkScope, CaseSelectionBody } from '@/lib/api/schemas'
import { TestlaneApiError } from './project-client'
import { toLocalCaseType, toLocalPriority } from './case-client'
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
// Server DTO shapes (JSON-serialised from packages/db/src/runs/read.ts and
// packages/db/services/TestRunService.ts)
// ---------------------------------------------------------------------------

export type RealRunStatus = 'active' | 'sealed' | 'archived'
export type RealCaseResultStatus = 'not_run' | 'pass' | 'fail' | 'blocked' | 'skip' | 'skipped'

export interface RealRunStepResult {
  stepSnapshotId: string
  originalStepId: string | null
  position: number
  status: RealCaseResultStatus
}

export interface RealRunCaseResult {
  testRunCaseId: string
  testCaseId: string
  caseRef?: string
  title?: string
  priority?: 'critical' | 'high' | 'medium' | 'low'
  type?: 'functional' | 'smoke' | 'regression' | 'integration' | 'security'
  status: RealCaseResultStatus
  comment: string | null
  assignedTo: string | null
  assignedToName: string | null
  executedBy: string | null
  executedByName: string | null
  executedAt: string | null
  /** WI-158a: the current result's duration in ms (automation ingest only); WI-158b shows it in the side panel. */
  durationMs?: number | null
  /** WI-158b: how many automated tries the run case has (0 for a manual-only run case). */
  attemptCount?: number
  position: number
  defectRefs: string[]
  steps: RealRunStepResult[]
}

/**
 * One append-only execution event (new-tables candidate, Phase B), from
 * packages/db/src/runs/read.ts RunCaseEventItem. `at` is JSON-serialised to an
 * ISO string; from/to are the server's lowercase result enums (null for
 * 'created' events, which carry no transition). testCaseId is the LIVE case id
 * (resolved server-side from the run case), matching the local executionLog.
 */
export interface RealRunCaseEvent {
  testCaseId: string
  at: string
  actorId: string | null
  actorName: string | null
  actorIsActive: boolean | null
  event: 'created' | 'result'
  fromStatus: RealCaseResultStatus | null
  toStatus: RealCaseResultStatus | null
}

export interface RealRunListItem {
  id: string
  runRef: string
  title: string
  description: string | null
  status: RealRunStatus
  environment: string | null
  testPlanId: string | null
  parentRunId?: string | null
  dueDate: string | null
  createdBy: string | null
  createdByName: string | null
  createdAt: string
  updatedAt: string
  recycledAt?: string | null
  caseCounts: {
    total: number
    passed: number
    failed: number
    blocked: number
    skipped: number
    notRun: number
  }
  /** BUG-217: false when the run is over the list's bound; then `cases` and `events` are empty (counts stay exact). */
  casesIncluded: boolean
  cases: RealRunCaseResult[]
  /** Chronological run_case_events (new-tables candidate, Phase B). Feeds executionLog. */
  events: RealRunCaseEvent[]
  /** Run-level team members (Task 9 extension) — distinct from per-case assignment. */
  assignees: RealRunAssignee[]
}

/** Run-level team member (Task 9 extension). */
export interface RealRunAssignee {
  userId: string
  name: string
}

export interface RealRunDetailCase {
  testRunCaseId: string
  originalTestCaseId: string
  caseRef: string
  title: string
  priority: 'critical' | 'high' | 'medium' | 'low'
  type: 'functional' | 'smoke' | 'regression' | 'integration' | 'security'
  status: RealCaseResultStatus
  position: number
  /** Present after S2-08 — same step layer as list-runs cases[].steps. */
  steps?: RealRunStepResult[]
}

export interface RealRunDetail {
  id: string
  runRef: string
  title: string
  status: RealRunStatus
  createdBy?: string | null
  createdByName?: string | null
  recycledAt?: string | null
  testRunCases: RealRunDetailCase[]
}

export interface RealCreateRunResult {
  id: string
  runRef: string
  title: string
  status: 'active'
  caseCount: number
  testPlanId: string | null
  projectId: string
  createdAt: string
  parentRunId?: string | null
}

export interface RealRunSummaryItem {
  id: string
  runRef: string
  title: string
  description: string | null
  status: RealRunStatus
  environment: string | null
  testPlanId: string | null
  testPlanRef: string | null
  testPlanTitle: string | null
  parentRunId: string | null
  parentRunRef: string | null
  parentRunTitle: string | null
  dueDate: string | null
  ownerId: string | null
  ownerName: string | null
  createdAt: string
  updatedAt: string
  recycledAt: string | null
  caseCounts: RealRunListItem['caseCounts']
  /** VF-40 (AUT-03): set by the automation ingest only; false and null on every other run. */
  isAutomated: boolean
  automationSource: string | null
  automationFields: Record<string, string> | null
  /** VF-40 task-05: a job still filling the run (`running`), or one that failed; null otherwise. */
  ingest: RealRunIngestState | null
}

export interface RealRunIngestState {
  jobId: string
  status: 'running' | 'failed'
  processed: number
  total: number | null
  message: string | null
}

export interface RealRunDefectRef {
  id: string
  testRunCaseId: string
  caseRef: string | null
  defectId: string | null
  defectRef: string
  defectUrl: string | null
  title: string | null
  status: string | null
  issueType: string | null
}

export interface RealRunSummary extends RealRunSummaryItem {
  team: Array<{ userId: string; name: string; count: number }>
  unassignedCount: number
  defects: { count: number; refs: RealRunDefectRef[] }
  details: {
    description: string | null
    environment: string | null
    dueDate: string | null
    testPlanId: string | null
    testPlanRef: string | null
    testPlanTitle: string | null
    parentRunId: string | null
    parentRunRef: string | null
    parentRunTitle: string | null
    isAutomated: boolean
    automationSource: string | null
    automationFields: Record<string, string> | null
    /** WI-158b (B5): set while an automated run is pinned (kept from the retention job). */
    pinnedAt?: string | null
    pinnedBy?: string | null
    /** WI-158b (B3): Admin › Automation's display names for this run's field keys. */
    automationFieldLabels?: Record<string, string>
    /** WI-158b (B3): the source's display name, or null. */
    automationSourceLabel?: string | null
    ownerId: string | null
    ownerName: string | null
    createdAt: string
    updatedAt: string
  }
}

export interface RealRunMembershipListItem {
  testRunCaseId: string
  testCaseId: string
  caseRef: string
  title: string
  priority: 'critical' | 'high' | 'medium' | 'low'
  type: 'functional' | 'smoke' | 'regression' | 'integration' | 'security'
  preconditions: string | null
  description: string | null
  /** WI-135: the case's template when the run was made (absent from a server before migration 0074). */
  template?: CaseTemplate
  tags: string[]
  folderId: string | null
  folderName: string | null
  status: Exclude<RealCaseResultStatus, 'skipped'>
  comment: string | null
  assignedTo: string | null
  assignedToName: string | null
  executedBy: string | null
  executedByName: string | null
  executedAt: string | null
  /** WI-158a: the current result's duration in ms (automation ingest only); WI-158b shows it in the side panel. */
  durationMs?: number | null
  /** WI-158b: how many automated tries the run case has (0 for a manual-only run case). */
  attemptCount?: number
  updatedAt: string
  position: number
  defects: RealRunDefectRef[]
  /** large-project-pickers task-05: the case today; an unavailable one is never carried into a re-run. */
  caseAvailable: boolean
  caseArchived: boolean
  caseRecycled: boolean
  /** BUG-116: the case's own created and last-modified times (ISO), for the case ID hover card. */
  caseCreatedAt: string
  caseUpdatedAt: string
}

/** WI-97: one comment on a run case's result (`run_execution_comments`); not the single `comment` note. */
export interface RealRunCaseComment {
  id: string
  testRunCaseId: string
  authorId: string | null
  authorName: string | null
  /** False for a deactivated author (imported former staff); null when the user row is gone. */
  authorIsActive: boolean | null
  content: string
  createdAt: string
}

export interface RealRunMembershipDetail extends RealRunMembershipListItem {
  /** WI-135: a Text case's snapshotted blocks; null on a Steps case. */
  stepsText?: string | null
  expectedResultText?: string | null
  steps: Array<{
    stepSnapshotId: string
    originalStepId: string | null
    position: number
    action: string
    expectedResult: string | null
    status: Exclude<RealCaseResultStatus, 'skipped'>
  }>
  /** WI-97: the result's comments, oldest first, deleted ones left out. */
  comments: RealRunCaseComment[]
}

export interface RealRunMembershipsPage {
  memberships: RealRunMembershipListItem[]
  total: number
  hasMore: boolean
  folderCounts: Record<string, number>
  unfiledCount: number
}

export interface RunMembershipFilters {
  quickStatus?: RealCaseResultStatus
  /** One status, or any of several (sent comma-separated). */
  result?: RealCaseResultStatus | RealCaseResultStatus[]
  assignedTo?: string | '__unassigned__'
  priority?: RealRunMembershipListItem['priority']
  type?: RealRunMembershipListItem['type']
  q?: string
}

// ---------------------------------------------------------------------------
// Fetch functions
// ---------------------------------------------------------------------------

export const RUNS_PAGE_SIZE = 25

export async function fetchRealRunsPage(
  projectId: string,
  { limit = RUNS_PAGE_SIZE, before, beforeId }: { limit?: number; before?: string; beforeId?: string } = {},
): Promise<{ runs: RealRunListItem[]; hasMore: boolean }> {
  const params = new URLSearchParams({ projectId, limit: String(limit) })
  if (before) params.set('before', before)
  // WI-49: with the last row's id the cursor is strict, so runs sharing one second page cleanly.
  if (before && beforeId) params.set('beforeId', beforeId)
  const data = await parseResponse<{ runs: RealRunListItem[] }>(
    await testlaneFetch(`/api/runs?${params.toString()}`, { credentials: 'same-origin' }),
  )
  const seen = new Set<string>()
  const runs: RealRunListItem[] = []
  for (const run of data.runs) {
    if (seen.has(run.id)) continue
    seen.add(run.id)
    runs.push(run)
  }
  return { runs, hasMore: data.runs.length >= limit && runs.length > 0 }
}

/**
 * Drains every `createdAt` cursor page. Kept for the PERF-3a comparison
 * harness and any caller that still needs the complete id set. Production
 * sync uses `fetchRealRunsPage` so we do not re-download every run's
 * execution state on project activation (finding 13).
 */
export async function fetchAllRealRuns(projectId: string): Promise<RealRunListItem[]> {
  const seen = new Set<string>()
  const all: RealRunListItem[] = []
  let before: string | undefined
  let beforeId: string | undefined

  for (;;) {
    const page = await fetchRealRunsPage(projectId, { limit: 100, before, beforeId })
    let addedNew = false
    for (const run of page.runs) {
      if (seen.has(run.id)) continue
      seen.add(run.id)
      all.push(run)
      addedNew = true
    }
    if (!page.hasMore || !addedNew) break
    const last = page.runs[page.runs.length - 1]!
    before = last.createdAt
    beforeId = last.id
  }

  return all
}

export async function fetchRealRunDetail(
  runId: string,
  projectId: string,
): Promise<RealRunDetail> {
  return parseResponse<RealRunDetail>(
    await testlaneFetch(`/api/runs/${runId}?projectId=${projectId}`, { credentials: 'same-origin' }),
  )
}

export async function fetchRealRunSummaries(
  projectId: string,
  options: {
    status?: RealRunStatus
    q?: string
    limit?: number
    before?: string
    /** WI-49: the last row's id, sent with `before`. */
    beforeId?: string
    /** WI-158b: only automated (true) or only manual (false) runs. */
    automated?: boolean
    /** WI-158b: only this source's automated runs. */
    source?: string
  } = {},
): Promise<RealRunSummaryItem[]> {
  const params = new URLSearchParams({ projectId })
  if (options.status) params.set('status', options.status)
  if (options.automated !== undefined) params.set('automated', String(options.automated))
  if (options.source) params.set('source', options.source)
  if (options.q) params.set('q', options.q)
  if (options.limit !== undefined) params.set('limit', String(options.limit))
  if (options.before) params.set('before', options.before)
  if (options.before && options.beforeId) params.set('beforeId', options.beforeId)
  const data = await parseResponse<{ runs: RealRunSummaryItem[] }>(
    await testlaneFetch(`/api/runs/summaries?${params.toString()}`, {
      credentials: 'same-origin',
    }),
  )
  return data.runs
}

/** WI-158b: the project's automation sources (`GET /api/projects/:projectId/automation/sources`), for the run browser. */
export async function fetchAutomationSources(projectId: string): Promise<Array<{ name: string; runCount: number }>> {
  const data = await parseResponse<{ sources: Array<{ name: string; runCount: number }> }>(
    await testlaneFetch(`/api/projects/${projectId}/automation/sources`, { credentials: 'same-origin' }),
  )
  return data.sources
}

export async function fetchRealRunSummary(
  runId: string,
  projectId: string,
): Promise<RealRunSummary> {
  const params = new URLSearchParams({ projectId })
  return parseResponse<RealRunSummary>(
    await testlaneFetch(`/api/runs/${runId}/summary?${params.toString()}`, {
      credentials: 'same-origin',
    }),
  )
}

/** VF-40 task-05: the light read the filling notice polls. */
export async function fetchRealRunIngest(runId: string, projectId: string): Promise<RealRunIngestState | null> {
  const params = new URLSearchParams({ projectId })
  const data = await parseResponse<{ ingest: RealRunIngestState | null }>(
    await testlaneFetch(`/api/runs/${runId}/ingest?${params.toString()}`, { credentials: 'same-origin' }),
  )
  return data.ingest
}

function appendRunMembershipFilters(
  params: URLSearchParams,
  filters: RunMembershipFilters,
): void {
  if (filters.quickStatus) params.set('quickStatus', filters.quickStatus)
  if (Array.isArray(filters.result)) {
    if (filters.result.length > 0) params.set('result', filters.result.join(','))
  } else if (filters.result) params.set('result', filters.result)
  if (filters.assignedTo) params.set('assignedTo', filters.assignedTo)
  if (filters.priority) params.set('priority', filters.priority)
  if (filters.type) params.set('type', filters.type)
  if (filters.q) params.set('q', filters.q)
}

export async function fetchRealRunMembershipsPage(
  runId: string,
  projectId: string,
  options: {
    limit?: 50 | 100 | 250
    offset?: number
    filters?: RunMembershipFilters
  } = {},
): Promise<RealRunMembershipsPage> {
  const params = new URLSearchParams({ projectId })
  if (options.limit !== undefined) params.set('limit', String(options.limit))
  if (options.offset !== undefined) params.set('offset', String(options.offset))
  appendRunMembershipFilters(params, options.filters ?? {})
  return parseResponse<RealRunMembershipsPage>(
    await testlaneFetch(`/api/runs/${runId}/cases?${params.toString()}`, {
      credentials: 'same-origin',
    }),
  )
}

/** WI-158b: one automated try of a run case's result (`GET /api/runs/:runId/cases/:runCaseId/attempts`). */
export interface RealRunCaseAttemptStep {
  title: string
  status: 'pass' | 'fail' | 'skip' | 'blocked' | null
  durationMs: number | null
  error: string | null
}

export interface RealRunCaseAttempt {
  attemptNo: number
  status: 'pass' | 'fail' | 'blocked' | 'skip'
  durationMs: number | null
  comment: string | null
  steps: RealRunCaseAttemptStep[]
  executedAt: string
  executedBy: { id: string; name: string } | null
  postId: string
}

/** WI-158b: a run case's automated tries, newest first (at most 100 a page; `next.before` pages back). */
export async function fetchRunCaseAttempts(
  runId: string,
  testRunCaseId: string,
  projectId: string,
  before?: number,
): Promise<{ attempts: RealRunCaseAttempt[]; next: { before: number } | null }> {
  const params = new URLSearchParams({ projectId })
  if (before !== undefined) params.set('before', String(before))
  return parseResponse<{ attempts: RealRunCaseAttempt[]; next: { before: number } | null }>(
    await testlaneFetch(`/api/runs/${runId}/cases/${testRunCaseId}/attempts?${params.toString()}`, {
      credentials: 'same-origin',
    }),
  )
}

export async function fetchRealRunMembershipDetail(
  runId: string,
  testRunCaseId: string,
  projectId: string,
): Promise<RealRunMembershipDetail> {
  const params = new URLSearchParams({ projectId })
  return parseResponse<RealRunMembershipDetail>(
    await testlaneFetch(`/api/runs/${runId}/cases/${testRunCaseId}?${params.toString()}`, {
      credentials: 'same-origin',
    }),
  )
}

/** WI-97: add a comment to a run case's result (`testRuns.execute`; 409 RUN_NOT_EXECUTABLE on a closed run). */
export async function addRunCaseComment(runId: string, testRunCaseId: string, content: string): Promise<RealRunCaseComment> {
  return parseResponse<RealRunCaseComment>(
    await testlaneFetch(`/api/runs/${runId}/cases/${testRunCaseId}/comments`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content }),
    }),
  )
}

/** WI-97: soft-delete a result comment (its author, or `testRuns.edit`). */
export async function deleteRunCaseComment(runId: string, testRunCaseId: string, commentId: string): Promise<void> {
  await parseResponse<{ id: string; isDeleted: true }>(
    await testlaneFetch(`/api/runs/${runId}/cases/${testRunCaseId}/comments/${commentId}`, {
      method: 'DELETE',
      credentials: 'same-origin',
    }),
  )
}

export async function locateRealRunMembership(
  runId: string,
  projectId: string,
  caseKey: string,
  options: {
    limit?: 50 | 100 | 250
    filters?: RunMembershipFilters
  } = {},
): Promise<{
  testRunCaseId: string
  testCaseId: string
  offset: number
  index: number
  total: number
}> {
  const params = new URLSearchParams({ projectId, caseKey })
  if (options.limit !== undefined) params.set('limit', String(options.limit))
  appendRunMembershipFilters(params, options.filters ?? {})
  return parseResponse(
    await testlaneFetch(`/api/runs/${runId}/cases/locate?${params.toString()}`, {
      credentials: 'same-origin',
    }),
  )
}

/** Create a run from a plan (testPlanId) or ad-hoc. Omit caseIds to snapshot
 * every non-archived project case, or pass folderId for a folder subtree. */
/** large-project-pickers task-05: a re-run built on the server from its source run's members. */
export interface RerunBody {
  sourceRunId: string
  statuses?: Array<Exclude<RealCaseResultStatus, 'skipped'>>
  includeTestRunCaseIds?: string[]
  excludeTestRunCaseIds?: string[]
  keepAssignees: boolean
}

/** What a re-run of a run can carry (`GET /api/runs/:runId/rerun-preview`). */
export interface RerunPreview {
  byStatus: Record<Exclude<RealCaseResultStatus, 'skipped'>, number>
  unavailable: { archived: number; recycled: number; sampleRefs: string[] }
  total: number
}

export async function fetchRerunPreview(runId: string, projectId: string): Promise<RerunPreview> {
  const params = new URLSearchParams({ projectId })
  return parseResponse<RerunPreview>(
    await testlaneFetch(`/api/runs/${runId}/rerun-preview?${params.toString()}`, { credentials: 'same-origin' }),
  )
}

export async function createRealRun(body: {
  projectId: string
  testPlanId?: string
  name?: string
  description?: string | null
  caseIds?: string[]
  folderId?: string | null
  parentRunId?: string | null
  duplicateOf?: string
  rerun?: RerunBody
}): Promise<RealCreateRunResult> {
  const data = await parseResponse<RealCreateRunResult | QueuedBulkJob>(
    await testlaneFetch('/api/runs', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )
  if (isQueuedBulkJob(data)) {
    const job = await pollBulkJob(data.jobId)
    if (job.status !== 'succeeded' || !job.resultEntityId) {
      throw new TestlaneApiError('JOB_FAILED', job.lastError ?? 'Could not create the test run.')
    }
    const detail = await fetchRealRunDetail(job.resultEntityId, body.projectId)
    return {
      id: detail.id,
      runRef: detail.runRef,
      title: detail.title,
      status: 'active',
      caseCount: detail.testRunCases.length,
      testPlanId: body.testPlanId ?? null,
      projectId: body.projectId,
      createdAt: new Date().toISOString(),
      parentRunId: body.parentRunId,
    }
  }
  return data
}

/** Seal / reopen / permanently archive / retitle a run. Delete is recycleRealRun. */
export async function updateRealRun(
  runId: string,
  body: {
    projectId: string
    status?: 'active' | 'sealed' | 'archived'
    title?: string
    description?: string | null
    dueDate?: string | null
  },
): Promise<{ id: string; runRef: string; status: RealRunStatus }> {
  return parseResponse(
    await testlaneFetch(`/api/runs/${runId}`, {
      method: 'PATCH',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )
}

/** Move a run to the Recycle Bin from any status. */
export async function recycleRealRun(
  runId: string,
  projectId: string,
): Promise<{ id: string; runRef: string; status: RealRunStatus }> {
  return parseResponse(
    await testlaneFetch(`/api/runs/${runId}/recycle`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId }),
    }),
  )
}

/** BUG-423: one case Add would skip, with the required fields it lacks (in field order). */
export interface AddSelectionBlockedCase {
  id: string
  caseRef: string
  title: string
  fields: string[]
}

/**
 * large-project-pickers task-01: what the case picker's Add would add, counted on the server. BUG-423:
 * `missingRequired.cases` names up to 50 blocked cases; `ids` (every blocked id, up to 5,001) only with
 * `{ blockedIds: true }`. An automated run reports none blocked (BUG-483).
 */
export interface AddSelectionPreview {
  selected: number
  alreadyInRun: number
  missingRequired: { count: number; refs: string[]; cases: AddSelectionBlockedCase[]; ids?: string[] }
  addable: number
}

export async function previewAddSelectionToRun(
  runId: string,
  projectId: string,
  selection: CaseSelectionBody,
  options?: { blockedIds?: boolean },
): Promise<AddSelectionPreview> {
  return parseResponse<AddSelectionPreview>(
    await testlaneFetch(`/api/runs/${runId}/cases/preview`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId, selection, ...(options?.blockedIds ? { blockedIds: true } : {}) }),
    }),
  )
}

/** What an add to a run did (large-project-pickers task-02): the sync result, or a finished job's progress. */
export type AddCasesToRunCounts = {
  addedCount: number
  alreadyPresentCount: number
  /** Skipped: an unfilled required custom field (up to 10 refs). */
  skippedMissingRequired: { count: number; refs: string[] }
  /** Skipped: archived after it was chosen. */
  skippedUnavailable: number
}

/** RUNS-14: real server-side append — previously refused for real runs entirely. */
export async function addRealCasesToRun(
  runId: string,
  body: { projectId: string; caseIds?: string[]; scope?: CaseBulkScope; selection?: CaseSelectionBody },
): Promise<(AddCasesToRunCounts & { stepCount: number }) | QueuedBulkJob> {
  return parseResponse(
    await testlaneFetch(`/api/runs/${runId}/cases`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )
}

/** Run-level assignment (Task 9 extension) — full replace of the run's assignee set. */
export async function setRealRunAssignees(
  runId: string,
  projectId: string,
  assigneeIds: string[],
): Promise<{ assignees: RealRunAssignee[] }> {
  return parseResponse(
    await testlaneFetch(`/api/runs/${runId}/assignees`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId, assigneeIds }),
    }),
  )
}

/** Per-case assignment on test_run_cases (BUG-29 + bulk). assignedTo null = unassign. */
export async function bulkAssignRealRunCases(
  runId: string,
  body: {
    projectId: string
    testRunCaseIds: string[]
    assignedTo: string | null
  },
): Promise<{ updatedCount: number; assignedTo: string | null; assigneeName: string | null }> {
  return parseResponse(
    await testlaneFetch(`/api/runs/${runId}/cases/bulk`, {
      method: 'PATCH',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )
}

export async function recordRealCaseResult(
  runId: string,
  testRunCaseId: string,
  // BUG-468: `{ comment }` alone is a comment-only write (a note): the result, its executor, time and duration stay.
  body: { status: RealCaseResultStatus; comment?: string | null } | { comment: string | null },
): Promise<void> {
  await parseResponse(
    await testlaneFetch(`/api/runs/${runId}/cases/${testRunCaseId}/result`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )
}

/** Record a per-step result (new-tables candidate, Phase A). Addressed by the
 * step snapshot id — the caller resolves it from the live step id via
 * runStepSnapshotMap / FreshProvider's runStepSnapshotIdsRef. */
export async function recordRealStepResult(
  runId: string,
  testRunCaseId: string,
  stepSnapshotId: string,
  body: { status: RealCaseResultStatus; comment?: string | null },
): Promise<void> {
  await parseResponse(
    await testlaneFetch(
      `/api/runs/${runId}/cases/${testRunCaseId}/steps/${stepSnapshotId}/result`,
      {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
    ),
  )
}

// ---------------------------------------------------------------------------
// Adapters
// ---------------------------------------------------------------------------

export function toExecStatus(status: RealCaseResultStatus): ExecStatus {
  if (status === 'skipped') return 'Skipped'
  return LEGACY_TO_EXEC[status as ResultStatus] ?? 'Not run'
}

export function toRealResultStatus(status: ExecStatus): RealCaseResultStatus {
  return EXEC_TO_LEGACY[status] ?? 'not_run'
}

/** testCaseId -> testRunCaseId for a fetched run (needed by result writes). */
export function runCaseIdMap(cases: RealRunCaseResult[]): Record<string, string> {
  return Object.fromEntries(cases.map((c) => [c.testCaseId, c.testRunCaseId]))
}

/**
 * testCaseId -> (live originalStepId -> stepSnapshotId) for a fetched run
 * (new-tables candidate, Phase A). The step-result endpoint is addressed by
 * step snapshot id, but CaseExecution.stepResults is keyed by live step id —
 * FreshProvider caches this map (runStepSnapshotIdsRef) to bridge step writes.
 * Steps whose originalStepId is null (the live step was deleted after snapshot)
 * are omitted — they can't be matched to a fresh-screen step id.
 */
export function runStepSnapshotMap(
  cases: RealRunCaseResult[],
): Record<string, Record<string, string>> {
  const result: Record<string, Record<string, string>> = {}
  for (const c of cases) {
    const stepMap: Record<string, string> = {}
    for (const s of c.steps) {
      if (s.originalStepId) stepMap[s.originalStepId] = s.stepSnapshotId
    }
    result[c.testCaseId] = stepMap
  }
  return result
}

/** Same map as runStepSnapshotMap, keyed by getRunDetail's originalTestCaseId. */
export function runStepSnapshotMapFromDetail(
  cases: RealRunDetailCase[],
): Record<string, Record<string, string>> {
  const result: Record<string, Record<string, string>> = {}
  for (const c of cases) {
    const stepMap: Record<string, string> = {}
    for (const s of c.steps ?? []) {
      if (s.originalStepId) stepMap[s.originalStepId] = s.stepSnapshotId
    }
    result[c.originalTestCaseId] = stepMap
  }
  return result
}

/**
 * Server run -> frontend DemoRun. `planTitleById` fills planName from the
 * already-synced plans. description, per-step results, and the executionLog are
 * all server-backed now (new-tables candidate, Phases A + B): executionLog is
 * rebuilt from the run's `events` (run_case_events), so the dashboard's
 * week-over-week trend counts and per-case history work for synced real runs.
 *
 * `defectIdByRef` (new-tables candidate, Phase E) maps a defect_ref back to its
 * internal defect entity id. Active defect refs on a run-case are INTERNAL when
 * present in this map (rendered/linked by entity id, matching the local
 * CREATE_DEFECT_AND_LINK model) and EXTERNAL otherwise (kept as the free-text
 * ref string, exactly as before — unchanged behaviour).
 */
export function realRunToLocal(
  r: RealRunListItem,
  projectId: string,
  planTitleById: Map<string, string>,
  defectIdByRef?: Map<string, string>,
): DemoRun {
  const ordered = [...r.cases].sort((a, b) => a.position - b.position)
  const executions: Record<string, CaseExecution> = {}
  for (const c of ordered) {
    // Step results keyed by the live step id (originalStepId). Steps with no
    // result yet (not_run) or a deleted live step (null originalStepId) are
    // omitted from the map.
    const stepResults: Record<string, ExecStatus> = {}
    for (const s of c.steps) {
      if (!s.originalStepId || s.status === 'not_run') continue
      stepResults[s.originalStepId] = toExecStatus(s.status)
    }
    const hasStepResults = Object.keys(stepResults).length > 0
    const hasAnything =
      c.status !== 'not_run' ||
      c.comment ||
      c.defectRefs.length > 0 ||
      c.assignedTo ||
      hasStepResults
    if (!hasAnything) continue
    executions[c.testCaseId] = {
      status: toExecStatus(c.status),
      stepResults,
      ...(c.assignedToName ? { assignee: c.assignedToName } : {}),
      ...(c.comment ? { resultNotes: c.comment } : {}),
      ...(c.defectRefs.length > 0
        ? { defects: c.defectRefs.map((ref) => defectIdByRef?.get(ref) ?? ref) }
        : {}),
      ...(c.executedAt ? { testedAt: c.executedAt } : {}),
      ...(c.executedByName ? { testedBy: c.executedByName } : {}),
    }
  }
  // executionLog from run_case_events (new-tables candidate, Phase B). The
  // server orders events chronologically; from/to are null for 'created'
  // events (which project-selectors skips) — default them to 'Not run' so the
  // ExecutionLogEntry.from/to shape (non-null ExecStatus) always holds. The id
  // is synthesized stably (server order + index) so collectHistoryEvents'
  // dedup key `${run.id}:${entry.id}` stays unique across fetches.
  const caseIndex: NonNullable<DemoRun['caseIndex']> = {}
  for (const c of ordered) {
    if (!c.caseRef && !c.title) continue
    caseIndex[c.testCaseId] = {
      caseKey: c.caseRef ?? '',
      title: c.title ?? '',
      priority: c.priority ? toLocalPriority(c.priority) : 'Medium',
      type: c.type ? toLocalCaseType(c.type) : 'Functional',
    }
  }
  const executionLog: ExecutionLogEntry[] = (r.events ?? []).map((e, i) => ({
    id: `evt-${e.event}-${e.testCaseId}-${new Date(e.at).getTime()}-${i}`,
    caseId: e.testCaseId,
    at: new Date(e.at).toISOString(),
    by: e.actorName ?? 'Unknown user',
    byInactive: e.actorId != null && e.actorIsActive === false,
    from: e.fromStatus ? toExecStatus(e.fromStatus) : 'Not run',
    to: e.toStatus ? toExecStatus(e.toStatus) : 'Not run',
    ...(e.event === 'created' ? { event: 'created' as const } : {}),
  }))
  return {
    id: r.id,
    projectId,
    runKey: r.runRef,
    name: r.title,
    description: r.description ?? undefined,
    planId: r.testPlanId ?? undefined,
    planName: r.testPlanId ? planTitleById.get(r.testPlanId) : undefined,
    due: r.dueDate ?? undefined,
    createdBy: r.createdBy ?? undefined,
    createdByName: r.createdByName ?? undefined,
    createdAt: r.createdAt,
    sealed: r.status === 'sealed',
    ...(r.status === 'archived' ? { archivedAt: r.updatedAt } : {}),
    ...(r.recycledAt ? { recycledAt: r.recycledAt } : {}),
    ...(r.parentRunId ? { rerunOf: r.parentRunId } : {}),
    caseOrder: ordered.map((c) => c.testCaseId),
    ...(Object.keys(caseIndex).length > 0 ? { caseIndex } : {}),
    executions,
    executionLog,
    assignees: r.assignees ?? [],
  }
}

/** Freshly-created run (create + detail fetch) -> DemoRun. Nothing executed yet. */
export function realCreatedRunToLocal(
  created: RealCreateRunResult,
  detail: RealRunDetail,
  planTitle: string | undefined,
): DemoRun {
  const ordered = [...detail.testRunCases].sort((a, b) => a.position - b.position)
  const caseIndex: NonNullable<DemoRun['caseIndex']> = {}
  for (const c of ordered) {
    caseIndex[c.originalTestCaseId] = {
      caseKey: c.caseRef,
      title: c.title,
      priority: toLocalPriority(c.priority),
      type: toLocalCaseType(c.type),
    }
  }
  return {
    id: created.id,
    projectId: created.projectId,
    runKey: created.runRef,
    name: created.title,
    planId: created.testPlanId ?? undefined,
    planName: planTitle,
    createdBy: detail.createdBy ?? undefined,
    createdByName: detail.createdByName ?? undefined,
    createdAt: created.createdAt,
    sealed: false,
    caseOrder: ordered.map((c) => c.originalTestCaseId),
    ...(Object.keys(caseIndex).length > 0 ? { caseIndex } : {}),
    executions: {},
    executionLog: [],
  }
}
