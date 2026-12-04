import { and, asc, desc, eq, inArray, isNull, lt, lte, max, or, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/mysql-core'
import {
  automationFields,
  automationSources,
  defects,
  folders,
  runAssignees,
  runCaseAttempts,
  type RunCaseAttemptStep,
  runCaseEvents,
  runCaseStepSnapshots,
  runDefectLinks,
  runExecutionComments,
  runStepResults,
  testCases,
  projects,
  testPlans,
  testRunCases,
  testRuns,
  users,
  bulkJobs,
  type CaseTemplate,
  type TestRun,
} from '../../schema'
import { jsonNumber, jsonText } from '../bulk-jobs/json-fields'
import {
  assertPermission,
  InsufficientPermissionsError,
} from '../rbac/assert-min-role'
import { db } from '../index'
import { chunk as chunkArray } from '../utils/chunk'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type RunStatus = TestRun['status']

export interface CaseCountSummary {
  total: number
  passed: number
  failed: number
  blocked: number
  skipped: number
  notRun: number
}

export interface ListProjectRunsInput {
  actorId: string
  projectId: string
  status?: RunStatus
  limit?: number
  /** RUNS-26: page backward by createdAt — mirrors AuditService.listAuditLog's cursor. */
  before?: Date
  /** WI-49: the last row's id; with `before`, the cursor is strict on (createdAt, id). */
  beforeId?: string
  /**
   * WI-90: only the run with this import id. ANDed to the project and the recycled exclusion only: the
   * status filter and the cursor are ignored.
   */
  externalRef?: { externalSource: string; externalId: string }
  /**
   * WI-158a (A12): only runs with exactly this title (trimmed; the column's collation, so case-insensitive), with the
   * status filter and the cursor as usual. Runs in the bin and runs a job is still building are never listed.
   */
  title?: string
}

/**
 * Per-case result row included in run list responses (Phase 4 screen-wiring).
 * Mirrors what the fresh RunsScreen needs to build its local `executions`
 * map plus enough snapshot display fields to render the case list without
 * fetching every live case (cases are server-paged; a 5k-case run must not
 * N+1 GET /cases/:id).
 */
/**
 * Per-step layer for a run case (new-tables candidate, Phase A). One entry per
 * run_case_step_snapshots row, ordered by position, with the step's current
 * run_step_results status (defaulting to 'not_run' when no result row exists).
 * originalStepId is the live test_case_steps id the fresh screen keys
 * CaseExecution.stepResults by; stepSnapshotId is what result writes address.
 */
export interface RunCaseStepItem {
  stepSnapshotId: string
  originalStepId: string | null
  position: number
  status: (typeof runStepResults.$inferSelect)['status']
}

/**
 * One append-only execution event for a run (new-tables candidate, Phase B).
 * Resolved from run_case_events joined to test_run_cases so the client can
 * reconstruct DemoRun.executionLog keyed by live test case id. actorName is
 * resolved server-side via left join to users (survives deactivation).
 */
export interface RunCaseEventItem {
  testCaseId: string
  at: Date
  actorId: string | null
  actorName: string | null
  actorIsActive: boolean | null
  event: (typeof runCaseEvents.$inferSelect)['event']
  fromStatus: (typeof runCaseEvents.$inferSelect)['fromStatus']
  toStatus: (typeof runCaseEvents.$inferSelect)['toStatus']
}

export interface RunCaseResultItem {
  testRunCaseId: string
  testCaseId: string
  caseRef: string
  title: string
  priority: (typeof testRunCases.$inferSelect)['snapshotPriority']
  type: (typeof testRunCases.$inferSelect)['snapshotType']
  status: (typeof testRunCases.$inferSelect)['status']
  comment: string | null
  assignedTo: string | null
  assignedToName: string | null
  executedBy: string | null
  executedByName: string | null
  executedAt: Date | null
  /** WI-158a: the current result's duration in ms (automation ingest only), else null. */
  durationMs: number | null
  /** WI-158b: how many automated tries the run case has (run_case_attempts); 0 for a manual-only run case. */
  attemptCount: number
  position: number
  /** Active (not-unlinked) external defect refs, e.g. "JIRA-4471". */
  defectRefs: string[]
  /** Ordered step layer (snapshot id ↔ live step id ↔ step status). */
  steps: RunCaseStepItem[]
}

/** Run-level team member (Task 9 extension) — distinct from per-case `assignedTo`. */
export interface RunAssigneeItem {
  userId: string
  name: string
}

export interface RunListItem {
  id: string
  runRef: string
  title: string
  description: string | null
  status: RunStatus
  environment: string | null
  testPlanId: string | null
  /** WI-100: the run's milestone, or null. */
  milestoneId: string | null
  /** Re-run lineage (mvp-completion task-02). */
  parentRunId: string | null
  dueDate: Date | null
  createdBy: string | null
  createdByName: string | null
  createdAt: Date
  updatedAt: Date
  recycledAt: Date | null
  caseCounts: CaseCountSummary
  /**
   * BUG-217: false when the run is over the list's bound (`RUN_LIST_CASES_PER_RUN`, `RUN_LIST_CASES_PER_PAGE`); then
   * `cases` and `events` are empty and the run's cases are paged with `GET /api/runs/<id>/cases`. `caseCounts` stay exact.
   */
  casesIncluded: boolean
  /** Ordered by position. Added Phase 4 (additive — pre-existing /runs/api consumers ignore it). */
  cases: RunCaseResultItem[]
  /** Chronological execution events (new-tables candidate, Phase B). Feeds the client's executionLog. */
  events: RunCaseEventItem[]
  /** Run-level team members (Task 9 extension — additive, from run_assignees). */
  assignees: RunAssigneeItem[]
  /** WI-90: the importer's source id; null when the run wasn't imported. */
  externalSource: string | null
  externalId: string | null
  /** VF-40 (AUT-03): a run made by the automation ingest, its pipeline and environment fields (as sent). */
  isAutomated: boolean
  automationSource: string | null
  automationFields: Record<string, string> | null
}

export interface RunDetailCaseItem {
  testRunCaseId: string
  originalTestCaseId: string
  caseRef: string
  title: string
  priority: (typeof testRunCases.$inferSelect)['snapshotPriority']
  type: (typeof testRunCases.$inferSelect)['snapshotType']
  module: string | null
  assignedTo: string | null
  assignedToName: string | null
  status: (typeof testRunCases.$inferSelect)['status']
  comment: string | null
  executedBy: string | null
  executedByName: string | null
  executedAt: Date | null
  /** WI-158a: the current result's duration in ms (automation ingest only), else null. */
  durationMs: number | null
  /** WI-158b: how many automated tries the run case has (run_case_attempts); 0 for a manual-only run case. */
  attemptCount: number
  updatedAt: Date
  position: number
  /** Ordered step layer (same shape as listProjectRuns cases[].steps). */
  steps: RunCaseStepItem[]
}

export interface GetRunDetailInput {
  actorId: string
  projectId: string
  runId: string
}

export interface RunDetail {
  id: string
  runRef: string
  title: string
  status: RunStatus
  environment: string | null
  createdBy: string | null
  createdByName: string | null
  createdAt: Date
  testPlanId: string | null
  /** WI-100: the run's milestone, or null. */
  milestoneId: string | null
  projectId: string
  recycledAt: Date | null
  caseCounts: CaseCountSummary
  testRunCases: RunDetailCaseItem[]
  /** Run-level team members (Task 9 extension — additive, from run_assignees). */
  assignees: RunAssigneeItem[]
  /** WI-90: the importer's source id; null when the run wasn't imported. */
  externalSource: string | null
  externalId: string | null
  /** VF-40 (AUT-03): a run made by the automation ingest, its pipeline and environment fields (as sent). */
  isAutomated: boolean
  automationSource: string | null
  automationFields: Record<string, string> | null
}

export interface RunSummaryItem {
  id: string
  runRef: string
  title: string
  description: string | null
  status: RunStatus
  environment: string | null
  testPlanId: string | null
  /** WI-100: the run's milestone, or null. */
  milestoneId: string | null
  testPlanRef: string | null
  testPlanTitle: string | null
  parentRunId: string | null
  parentRunRef: string | null
  parentRunTitle: string | null
  dueDate: Date | null
  ownerId: string | null
  ownerName: string | null
  createdAt: Date
  updatedAt: Date
  recycledAt: Date | null
  caseCounts: CaseCountSummary
  /** WI-90: the importer's source id; null when the run wasn't imported. */
  externalSource: string | null
  externalId: string | null
  /** VF-40 (AUT-03): a run made by the automation ingest, its pipeline and environment fields (as sent). */
  isAutomated: boolean
  automationSource: string | null
  automationFields: Record<string, string> | null
  /** VF-40 task-05 (D14): the latest automation_ingest job still filling this run, or one that failed; else null. */
  ingest: RunIngestState | null
}

/**
 * VF-40 task-05 (D14, D16): what a run's newest `automation_ingest` job says about it. `running` covers `queued`
 * (also between dispatches, BUG-318) and `running`; `failed` is a job that failed for good. A succeeded job, or none,
 * is no state at all.
 */
export interface RunIngestState {
  jobId: string
  status: 'running' | 'failed'
  /** Tests recorded so far (the job's own progress); 0 when it has written none. */
  processed: number
  total: number | null
  message: string | null
}

export interface RunTeamAggregateItem {
  userId: string
  name: string
  count: number
}

export interface RunDefectRefItem {
  id: string
  testRunCaseId: string
  caseRef: string | null
  defectId: string | null
  /** User-facing key: Jira `external_key` when present, else the link's stored ref. */
  defectRef: string
  defectUrl: string | null
  title: string | null
  status: string | null
  issueType: string | null
}

export interface RunSummary extends RunSummaryItem {
  team: RunTeamAggregateItem[]
  unassignedCount: number
  defects: {
    count: number
    refs: RunDefectRefItem[]
  }
  details: {
    description: string | null
    environment: string | null
    dueDate: Date | null
    testPlanId: string | null
    /** WI-100: the run's milestone, or null. */
    milestoneId: string | null
    testPlanRef: string | null
    testPlanTitle: string | null
    parentRunId: string | null
    parentRunRef: string | null
    /** VF-40 (AUT-03): the Details tab's Source and automation field rows. */
    isAutomated: boolean
    automationSource: string | null
    automationFields: Record<string, string> | null
    /** WI-158b (B5): when an automated run was pinned (kept from the retention job), and by whom; null when not pinned. */
    pinnedAt: Date | null
    pinnedBy: string | null
    /** WI-158b (B3): the org's display names for this run's field keys (Admin › Automation); a key without one is absent. */
    automationFieldLabels: Record<string, string>
    /** WI-158b (B3): the source's display name in this project, or null. */
    automationSourceLabel: string | null
    parentRunTitle: string | null
    ownerId: string | null
    ownerName: string | null
    createdAt: Date
    updatedAt: Date
  }
}

export type RunMembershipStatus = (typeof testRunCases.$inferSelect)['status']
export type RunMembershipPriority = (typeof testRunCases.$inferSelect)['snapshotPriority']
export type RunMembershipType = (typeof testRunCases.$inferSelect)['snapshotType']

export interface RunMembershipFilters {
  quickStatus?: RunMembershipStatus
  /** One status, or any of several (large-project-pickers task-05: the Re-run popup's Custom list). */
  result?: RunMembershipStatus | RunMembershipStatus[]
  assignedTo?: string | '__unassigned__'
  priority?: RunMembershipPriority
  type?: RunMembershipType
  q?: string
}

export interface RunMembershipListItem {
  testRunCaseId: string
  testCaseId: string
  caseRef: string
  title: string
  priority: RunMembershipPriority
  type: RunMembershipType
  preconditions: string | null
  description: string | null
  /** WI-135: the case's template when the run was made. A Text case's two blocks are on the detail only. */
  template: CaseTemplate
  tags: string[]
  folderId: string | null
  folderName: string | null
  status: RunMembershipStatus
  comment: string | null
  assignedTo: string | null
  assignedToName: string | null
  executedBy: string | null
  executedByName: string | null
  executedAt: Date | null
  /** WI-158a: the current result's duration in ms (automation ingest only), else null. */
  durationMs: number | null
  /** WI-158b: how many automated tries the run case has (run_case_attempts); 0 for a manual-only run case. */
  attemptCount: number
  updatedAt: Date
  position: number
  defects: RunDefectRefItem[]
  /** large-project-pickers task-05: the case today. Unavailable (archived or in the recycle bin) cases are never carried into a re-run. */
  caseAvailable: boolean
  caseArchived: boolean
  caseRecycled: boolean
  /** BUG-116: the case's own created and last-modified times, for the case ID hover card. */
  caseCreatedAt: Date
  caseUpdatedAt: Date
}

export interface RunMembershipStepItem {
  stepSnapshotId: string
  originalStepId: string | null
  position: number
  action: string
  expectedResult: string | null
  status: RunMembershipStatus
}

/** WI-97: one comment in a run case's list (`run_execution_comments`); not the single `comment` note. */
export interface RunCaseCommentIO {
  id: string
  testRunCaseId: string
  authorId: string | null
  authorName: string | null
  authorIsActive: boolean | null
  content: string
  createdAt: Date
  updatedAt: Date
  isDeleted: boolean
  externalSource: string | null
  externalId: string | null
}

export interface RunMembershipDetail extends RunMembershipListItem {
  /** WI-135: a Text case's snapshotted blocks; null on a Steps case (whose content is `steps`). */
  stepsText: string | null
  expectedResultText: string | null
  steps: RunMembershipStepItem[]
  /** WI-97: the run case's comments, oldest first, deleted ones left out. */
  comments: RunCaseCommentIO[]
}

export interface RunMembershipsPage {
  memberships: RunMembershipListItem[]
  total: number
  hasMore: boolean
  /** WI-190: the next page's query parameters, or null on the last. */
  next: { offset: number } | null
  folderCounts: Record<string, number>
  unfiledCount: number
}

export type RunReadErrorCode =
  | 'INSUFFICIENT_PERMISSIONS'
  | 'RUN_NOT_FOUND'
  | 'MEMBERSHIP_NOT_FOUND'
  | 'CASE_NOT_IN_RUN'

export class RunReadError extends Error {
  constructor(
    message: string,
    public readonly code: RunReadErrorCode,
  ) {
    super(message)
    this.name = 'RunReadError'
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const EMPTY_COUNTS: CaseCountSummary = {
  total: 0,
  passed: 0,
  failed: 0,
  blocked: 0,
  skipped: 0,
  notRun: 0,
}

async function assertViewerAccess(actorId: string, projectId: string): Promise<void> {
  try {
    await assertPermission(actorId, projectId, 'testRuns', 'view')
  } catch (err) {
    if (err instanceof InsufficientPermissionsError) {
      throw new RunReadError(err.message, 'INSUFFICIENT_PERMISSIONS')
    }
    throw err
  }
}

function countsFromCaseRows(
  cases: Array<{ status: (typeof testRunCases.$inferSelect)['status'] }>,
): CaseCountSummary {
  const counts = { ...EMPTY_COUNTS, total: cases.length }
  for (const c of cases) {
    switch (c.status) {
      case 'pass':
        counts.passed++
        break
      case 'fail':
        counts.failed++
        break
      case 'blocked':
        counts.blocked++
        break
      case 'skip':
        counts.skipped++
        break
      case 'not_run':
        counts.notRun++
        break
    }
  }
  return counts
}

function countSummaryFromRow(row: {
  total: number
  passed: number
  failed: number
  blocked: number
  skipped: number
  notRun: number
} | undefined): CaseCountSummary {
  if (!row) return { ...EMPTY_COUNTS }
  return {
    total: Number(row.total) || 0,
    passed: Number(row.passed) || 0,
    failed: Number(row.failed) || 0,
    blocked: Number(row.blocked) || 0,
    skipped: Number(row.skipped) || 0,
    notRun: Number(row.notRun) || 0,
  }
}

async function assertRunInProject(projectId: string, runId: string): Promise<void> {
  const [run] = await db
    .select({ id: testRuns.id })
    .from(testRuns)
    .where(and(eq(testRuns.id, runId), eq(testRuns.projectId, projectId)))
    .limit(1)
  if (!run) {
    throw new RunReadError(`Test run not found: ${runId}`, 'RUN_NOT_FOUND')
  }
}

function runMembershipConditions(
  runId: string,
  filters: RunMembershipFilters,
) {
  const conditions = [eq(testRunCases.testRunId, runId)]
  if (filters.quickStatus) conditions.push(eq(testRunCases.status, filters.quickStatus))
  if (Array.isArray(filters.result)) {
    if (filters.result.length > 0) conditions.push(inArray(testRunCases.status, filters.result))
  } else if (filters.result) conditions.push(eq(testRunCases.status, filters.result))
  if (filters.assignedTo === '__unassigned__') {
    conditions.push(isNull(testRunCases.assignedTo))
  } else if (filters.assignedTo) {
    conditions.push(eq(testRunCases.assignedTo, filters.assignedTo))
  }
  if (filters.priority) conditions.push(eq(testRunCases.snapshotPriority, filters.priority))
  if (filters.type) conditions.push(eq(testRunCases.snapshotType, filters.type))
  const q = filters.q?.trim().toLocaleLowerCase()
  if (q) {
    conditions.push(sql<boolean>`(
      instr(lower(${testRunCases.snapshotCaseRef}), ${q}) > 0
      or instr(lower(${testRunCases.snapshotTitle}), ${q}) > 0
    )`)
  }
  return conditions
}

const membershipAssignedToUser = alias(users, 'membership_assigned_to')
const membershipExecutedByUser = alias(users, 'membership_executed_by')

const membershipSelection = {
  testRunCaseId: testRunCases.id,
  testCaseId: testRunCases.testCaseId,
  caseRef: testRunCases.snapshotCaseRef,
  title: testRunCases.snapshotTitle,
  priority: testRunCases.snapshotPriority,
  type: testRunCases.snapshotType,
  preconditions: testRunCases.snapshotPreconditions,
  description: testRunCases.snapshotDescription,
  // WI-135: the enum only; the TEXT bodies stay off the paged list (getRunMembershipDetail reads them).
  template: testRunCases.snapshotTemplate,
  tags: testRunCases.snapshotTags,
  folderId: testCases.folderId,
  liveFolderName: folders.name,
  snapshotFolderName: testRunCases.snapshotFolderName,
  status: testRunCases.status,
  comment: testRunCases.comment,
  assignedTo: testRunCases.assignedTo,
  assignedToName: membershipAssignedToUser.name,
  executedBy: testRunCases.executedBy,
  executedByName: membershipExecutedByUser.name,
  executedAt: testRunCases.executedAt,
  durationMs: testRunCases.durationMs,
  updatedAt: testRunCases.updatedAt,
  position: testRunCases.position,
  caseIsArchived: testCases.isArchived,
  caseRecycledAt: testCases.recycledAt,
  caseCreatedAt: testCases.createdAt,
  caseUpdatedAt: testCases.updatedAt,
}

// ---------------------------------------------------------------------------
// listProjectRuns
// ---------------------------------------------------------------------------

/**
 * BUG-217: how many run-cases one `GET /api/runs` page carries. Newest first, a run carries its cases (with their
 * steps, defect links and events) when its own count is at most `RUN_LIST_CASES_PER_RUN` and the page's total stays
 * at most `RUN_LIST_CASES_PER_PAGE`; any other run comes back with `casesIncluded: false` and no cases or events, and
 * its own screen pages its cases. Every run's `caseCounts` are exact, from one GROUP BY.
 */
export const RUN_LIST_CASES_PER_RUN = 5_000
export const RUN_LIST_CASES_PER_PAGE = 20_000

/**
 * WI-49: the run lists' keyset cursor on (createdAt DESC, id DESC). `before` with `beforeId` is
 * strict, so runs sharing one created_at second page cleanly; `before` alone stays inclusive.
 */
function runsBeforeCondition(before: Date, beforeId?: string) {
  if (!beforeId) return lte(testRuns.createdAt, before)
  return or(
    lt(testRuns.createdAt, before),
    and(eq(testRuns.createdAt, before), lt(testRuns.id, beforeId)),
  )!
}

/**
 * The run list's filters, shared by listProjectRuns and hasRunsBefore (WI-190) so `hasMore` never counts a run the
 * list itself would leave out.
 */
function runListConditions(input: Pick<ListProjectRunsInput, 'projectId' | 'status' | 'before' | 'beforeId' | 'externalRef' | 'title'>) {
  const { projectId, status, before, beforeId, externalRef, title } = input
  const conditions = [eq(testRuns.projectId, projectId), isNull(testRuns.recycledAt)]
  if (externalRef) {
    conditions.push(eq(testRuns.externalSource, externalRef.externalSource), eq(testRuns.externalId, externalRef.externalId))
  } else {
    if (status) {
      conditions.push(eq(testRuns.status, status))
    }
    if (title !== undefined) {
      conditions.push(eq(testRuns.title, title.trim()))
    }
    if (before) {
      conditions.push(runsBeforeCondition(before, beforeId))
    }
  }
  return conditions
}

/**
 * WI-190: whether the run list has a run after the row at (`before`, `beforeId`), with the list's filters. One id-only
 * query, never one more full run (a run in the page can carry up to RUN_LIST_CASES_PER_RUN cases).
 */
export async function hasRunsBefore(
  input: Pick<ListProjectRunsInput, 'actorId' | 'projectId' | 'status' | 'title'> & { before: Date; beforeId: string },
): Promise<boolean> {
  await assertViewerAccess(input.actorId, input.projectId)
  const rows = await db
    .select({ id: testRuns.id })
    .from(testRuns)
    .where(and(...runListConditions(input)))
    .limit(1)
  return rows.length > 0
}

/** WI-190: the next page's query parameters, exactly as a client sends them. */
export type RunListNext = { before: string; beforeId: string }

/**
 * WI-190: one page of the run list with `hasMore` and `next` (GET /api/runs). Lookup by external ref is one run:
 * never more.
 */
export async function listProjectRunsPage(
  input: ListProjectRunsInput,
): Promise<{ runs: RunListItem[]; hasMore: boolean; next: RunListNext | null }> {
  const runs = await listProjectRuns(input)
  const limit = input.limit ?? 20
  const last = runs.at(-1)
  if (input.externalRef || !last || runs.length < limit) return { runs, hasMore: false, next: null }
  const hasMore = await hasRunsBefore({
    actorId: input.actorId,
    projectId: input.projectId,
    status: input.status,
    title: input.title,
    before: last.createdAt,
    beforeId: last.id,
  })
  return { runs, hasMore, next: hasMore ? { before: last.createdAt.toISOString(), beforeId: last.id } : null }
}

export async function listProjectRuns(
  input: ListProjectRunsInput,
): Promise<RunListItem[]> {
  const { actorId, projectId } = input
  const limit = input.limit ?? 20

  await assertViewerAccess(actorId, projectId)

  const conditions = runListConditions(input)

  const createdByUser = alias(users, 'run_created_by')

  const runs = await db
    .select({
      id: testRuns.id,
      runRef: testRuns.runRef,
      title: testRuns.title,
      description: testRuns.description,
      status: testRuns.status,
      environment: testRuns.environment,
      testPlanId: testRuns.testPlanId,
      milestoneId: testRuns.milestoneId,
      parentRunId: testRuns.parentRunId,
      dueDate: testRuns.dueDate,
      createdBy: testRuns.createdBy,
      createdByName: createdByUser.name,
      createdAt: testRuns.createdAt,
      updatedAt: testRuns.updatedAt,
      recycledAt: testRuns.recycledAt,
      externalSource: testRuns.externalSource,
      externalId: testRuns.externalId,
      isAutomated: testRuns.isAutomated,
      automationSource: testRuns.automationSource,
      automationFields: testRuns.automationFields,
    })
    .from(testRuns)
    .leftJoin(createdByUser, eq(createdByUser.id, testRuns.createdBy))
    .where(and(...conditions))
    .orderBy(desc(testRuns.createdAt), desc(testRuns.id))
    .limit(limit)

  const runIds = runs.map((r) => r.id)

  // BUG-217: exact counts for every listed run from one GROUP BY; then only the runs within the bound carry cases.
  const countRows =
    runIds.length === 0
      ? []
      : await db
          .select({ testRunId: testRunCases.testRunId, ...countSelection })
          .from(testRunCases)
          .where(inArray(testRunCases.testRunId, runIds))
          .groupBy(testRunCases.testRunId)
  const countsByRunId = new Map(countRows.map((row) => [row.testRunId, countSummaryFromRow(row)]))

  const carriedRunIds: string[] = []
  let carriedTotal = 0
  for (const run of runs) {
    const total = countsByRunId.get(run.id)?.total ?? 0
    if (total > RUN_LIST_CASES_PER_RUN || carriedTotal + total > RUN_LIST_CASES_PER_PAGE) continue
    carriedRunIds.push(run.id)
    carriedTotal += total
  }
  const carried = new Set(carriedRunIds)

  // Phase 4: one batch query for the carried runs' case results (no N+1),
  // plus one for active defect links. Child rows are selected by run id
  // through test_run_cases, never by a list of run-case ids (utils/chunk.ts).
  const assignedToUser = alias(users, 'run_case_assigned_to')
  const executedByUser = alias(users, 'run_case_executed_by')

  const caseRows =
    carriedRunIds.length === 0
      ? []
      : await db
          .select({
            testRunCaseId: testRunCases.id,
            testRunId: testRunCases.testRunId,
            testCaseId: testRunCases.testCaseId,
            caseRef: testRunCases.snapshotCaseRef,
            title: testRunCases.snapshotTitle,
            priority: testRunCases.snapshotPriority,
            type: testRunCases.snapshotType,
            status: testRunCases.status,
            comment: testRunCases.comment,
            assignedTo: testRunCases.assignedTo,
            assignedToName: assignedToUser.name,
            executedBy: testRunCases.executedBy,
            executedByName: executedByUser.name,
            executedAt: testRunCases.executedAt,
            durationMs: testRunCases.durationMs,
            position: testRunCases.position,
          })
          .from(testRunCases)
          .leftJoin(assignedToUser, eq(assignedToUser.id, testRunCases.assignedTo))
          .leftJoin(executedByUser, eq(executedByUser.id, testRunCases.executedBy))
          .where(inArray(testRunCases.testRunId, carriedRunIds))
          .orderBy(testRunCases.testRunId, testRunCases.position)

  const defectRefsByRunCaseId = new Map<string, string[]>()
  if (caseRows.length > 0) {
    const defectRows = await db
      .select({
        testRunCaseId: runDefectLinks.testRunCaseId,
        defectRef: runDefectLinks.defectRef,
      })
      .from(runDefectLinks)
      .innerJoin(testRunCases, eq(testRunCases.id, runDefectLinks.testRunCaseId))
      .where(
        and(
          inArray(testRunCases.testRunId, carriedRunIds),
          isNull(runDefectLinks.unlinkedAt),
        ),
      )
    for (const d of defectRows) {
      const existing = defectRefsByRunCaseId.get(d.testRunCaseId)
      if (existing) existing.push(d.defectRef)
      else defectRefsByRunCaseId.set(d.testRunCaseId, [d.defectRef])
    }
  }

  // Phase A (new-tables candidate): two more batch queries build the per-step
  // layer — snapshots (ordered) and their results — for the carried run cases.
  // Kept batched (no N+1): one query for all snapshots, one for all results.
  const stepsByRunCaseId = new Map<string, RunCaseStepItem[]>()
  if (caseRows.length > 0) {
    const snapshotRows = await db
      .select({
        id: runCaseStepSnapshots.id,
        testRunCaseId: runCaseStepSnapshots.testRunCaseId,
        originalStepId: runCaseStepSnapshots.originalStepId,
        position: runCaseStepSnapshots.position,
      })
      .from(runCaseStepSnapshots)
      .innerJoin(testRunCases, eq(testRunCases.id, runCaseStepSnapshots.testRunCaseId))
      .where(inArray(testRunCases.testRunId, carriedRunIds))
      .orderBy(runCaseStepSnapshots.testRunCaseId, runCaseStepSnapshots.position)

    const resultRows = await db
      .select({
        testRunCaseId: runStepResults.testRunCaseId,
        stepSnapshotId: runStepResults.stepSnapshotId,
        status: runStepResults.status,
      })
      .from(runStepResults)
      .innerJoin(testRunCases, eq(testRunCases.id, runStepResults.testRunCaseId))
      .where(inArray(testRunCases.testRunId, carriedRunIds))

    const statusBySnapshotId = new Map<
      string,
      (typeof runStepResults.$inferSelect)['status']
    >()
    for (const r of resultRows) {
      statusBySnapshotId.set(r.stepSnapshotId, r.status)
    }

    for (const s of snapshotRows) {
      const item: RunCaseStepItem = {
        stepSnapshotId: s.id,
        originalStepId: s.originalStepId,
        position: s.position,
        status: statusBySnapshotId.get(s.id) ?? 'not_run',
      }
      const existing = stepsByRunCaseId.get(s.testRunCaseId)
      if (existing) existing.push(item)
      else stepsByRunCaseId.set(s.testRunCaseId, [item])
    }
  }

  // Phase B (new-tables candidate): one batch query for every carried run's
  // execution events, joined to test_run_cases to resolve the live test case
  // id, grouped per run and returned chronologically.
  const eventsByRunId = new Map<string, RunCaseEventItem[]>()
  if (carriedRunIds.length > 0) {
    const eventRows = await db
      .select({
        testRunId: testRunCases.testRunId,
        testCaseId: testRunCases.testCaseId,
        at: runCaseEvents.at,
        actorId: runCaseEvents.actorId,
        actorName: users.name,
        actorIsActive: users.isActive,
        event: runCaseEvents.event,
        fromStatus: runCaseEvents.fromStatus,
        toStatus: runCaseEvents.toStatus,
      })
      .from(runCaseEvents)
      .innerJoin(testRunCases, eq(runCaseEvents.testRunCaseId, testRunCases.id))
      .leftJoin(users, eq(users.id, runCaseEvents.actorId))
      .where(inArray(testRunCases.testRunId, carriedRunIds))
      .orderBy(runCaseEvents.at)

    for (const e of eventRows) {
      const item: RunCaseEventItem = {
        testCaseId: e.testCaseId,
        at: e.at,
        actorId: e.actorId,
        actorName: e.actorName,
        actorIsActive: e.actorIsActive,
        event: e.event,
        fromStatus: e.fromStatus,
        toStatus: e.toStatus,
      }
      const existing = eventsByRunId.get(e.testRunId)
      if (existing) existing.push(item)
      else eventsByRunId.set(e.testRunId, [item])
    }
  }

  // Run-level team members (Task 9 extension): one batch query joining
  // run_assignees to users, grouped per run — mirrors the events batch above.
  const assigneesByRunId = new Map<string, RunAssigneeItem[]>()
  if (runIds.length > 0) {
    const assigneeRows = await db
      .select({
        testRunId: runAssignees.testRunId,
        userId: runAssignees.userId,
        name: users.name,
      })
      .from(runAssignees)
      .innerJoin(users, eq(users.id, runAssignees.userId))
      .where(inArray(runAssignees.testRunId, runIds))

    for (const a of assigneeRows) {
      const item: RunAssigneeItem = { userId: a.userId, name: a.name }
      const existing = assigneesByRunId.get(a.testRunId)
      if (existing) existing.push(item)
      else assigneesByRunId.set(a.testRunId, [item])
    }
  }

  const attemptCounts = caseRows.length === 0 ? new Map<string, number>() : await loadAttemptCountsForRuns(carriedRunIds)
  const casesByRunId = new Map<string, RunCaseResultItem[]>()
  for (const c of caseRows) {
    const item: RunCaseResultItem = {
      testRunCaseId: c.testRunCaseId,
      testCaseId: c.testCaseId,
      caseRef: c.caseRef,
      title: c.title,
      priority: c.priority,
      type: c.type,
      status: c.status,
      comment: c.comment,
      assignedTo: c.assignedTo,
      assignedToName: c.assignedToName,
      executedBy: c.executedBy,
      executedByName: c.executedByName,
      executedAt: c.executedAt,
      durationMs: c.durationMs,
      attemptCount: attemptCounts.get(c.testRunCaseId) ?? 0,
      position: c.position,
      defectRefs: defectRefsByRunCaseId.get(c.testRunCaseId) ?? [],
      steps: stepsByRunCaseId.get(c.testRunCaseId) ?? [],
    }
    const existing = casesByRunId.get(c.testRunId)
    if (existing) existing.push(item)
    else casesByRunId.set(c.testRunId, [item])
  }

  return runs.map((run) => ({
    ...run,
    caseCounts: countsByRunId.get(run.id) ?? { ...EMPTY_COUNTS },
    casesIncluded: carried.has(run.id),
    cases: casesByRunId.get(run.id) ?? [],
    events: eventsByRunId.get(run.id) ?? [],
    assignees: assigneesByRunId.get(run.id) ?? [],
  }))
}

// ---------------------------------------------------------------------------
// getRunDetail
// ---------------------------------------------------------------------------

export async function getRunDetail(input: GetRunDetailInput): Promise<RunDetail> {
  const { actorId, projectId, runId } = input

  await assertViewerAccess(actorId, projectId)

  const createdByUser = alias(users, 'run_detail_created_by')

  const [run] = await db
    .select({
      id: testRuns.id,
      runRef: testRuns.runRef,
      title: testRuns.title,
      status: testRuns.status,
      environment: testRuns.environment,
      createdBy: testRuns.createdBy,
      createdByName: createdByUser.name,
      createdAt: testRuns.createdAt,
      testPlanId: testRuns.testPlanId,
      milestoneId: testRuns.milestoneId,
      projectId: testRuns.projectId,
      recycledAt: testRuns.recycledAt,
      externalSource: testRuns.externalSource,
      externalId: testRuns.externalId,
      isAutomated: testRuns.isAutomated,
      automationSource: testRuns.automationSource,
      automationFields: testRuns.automationFields,
    })
    .from(testRuns)
    .leftJoin(createdByUser, eq(createdByUser.id, testRuns.createdBy))
    .where(and(eq(testRuns.id, runId), eq(testRuns.projectId, projectId)))
    .limit(1)

  if (!run) {
    throw new RunReadError(`Test run not found: ${runId}`, 'RUN_NOT_FOUND')
  }

  const caseRows = await db
    .select({
      testRunCaseId: testRunCases.id,
      originalTestCaseId: testRunCases.testCaseId,
      caseRef: testRunCases.snapshotCaseRef,
      title: testRunCases.snapshotTitle,
      priority: testRunCases.snapshotPriority,
      type: testRunCases.snapshotType,
      module: testRunCases.snapshotFolderName,
      assignedTo: testRunCases.assignedTo,
      status: testRunCases.status,
      comment: testRunCases.comment,
      executedBy: testRunCases.executedBy,
      executedAt: testRunCases.executedAt,
      durationMs: testRunCases.durationMs,
      updatedAt: testRunCases.updatedAt,
      position: testRunCases.position,
    })
    .from(testRunCases)
    .where(eq(testRunCases.testRunId, runId))
    .orderBy(testRunCases.position)

  const userIds = [
    ...new Set(
      caseRows.flatMap((c) =>
        [c.assignedTo, c.executedBy].filter((id): id is string => !!id),
      ),
    ),
  ]

  const nameById = new Map<string, string>()
  if (userIds.length > 0) {
    const userRows = await db
      .select({ id: users.id, name: users.name })
      .from(users)
      .where(inArray(users.id, userIds))
    for (const u of userRows) {
      nameById.set(u.id, u.name)
    }
  }

  // Same batched step-snapshot + step-result load as listProjectRuns — create/
  // duplicate/re-run/spawn paths call getRunDetail immediately and need these
  // ids to populate runStepSnapshotIdsRef (S2-08 / BUG-04).
  const stepsByRunCaseId = new Map<string, RunCaseStepItem[]>()
  if (caseRows.length > 0) {
    const runCaseIds = caseRows.map((c) => c.testRunCaseId)

    const snapshotRows = await db
      .select({
        id: runCaseStepSnapshots.id,
        testRunCaseId: runCaseStepSnapshots.testRunCaseId,
        originalStepId: runCaseStepSnapshots.originalStepId,
        position: runCaseStepSnapshots.position,
      })
      .from(runCaseStepSnapshots)
      .where(inArray(runCaseStepSnapshots.testRunCaseId, runCaseIds))
      .orderBy(runCaseStepSnapshots.testRunCaseId, runCaseStepSnapshots.position)

    const resultRows = await db
      .select({
        testRunCaseId: runStepResults.testRunCaseId,
        stepSnapshotId: runStepResults.stepSnapshotId,
        status: runStepResults.status,
      })
      .from(runStepResults)
      .where(inArray(runStepResults.testRunCaseId, runCaseIds))

    const statusBySnapshotId = new Map<
      string,
      (typeof runStepResults.$inferSelect)['status']
    >()
    for (const r of resultRows) {
      statusBySnapshotId.set(r.stepSnapshotId, r.status)
    }

    for (const s of snapshotRows) {
      const item: RunCaseStepItem = {
        stepSnapshotId: s.id,
        originalStepId: s.originalStepId,
        position: s.position,
        status: statusBySnapshotId.get(s.id) ?? 'not_run',
      }
      const existing = stepsByRunCaseId.get(s.testRunCaseId)
      if (existing) existing.push(item)
      else stepsByRunCaseId.set(s.testRunCaseId, [item])
    }
  }

  const attemptCounts = await loadAttemptCountsForRuns([runId])
  const cases: RunDetailCaseItem[] = caseRows.map((c) => ({
    ...c,
    attemptCount: attemptCounts.get(c.testRunCaseId) ?? 0,
    assignedToName: c.assignedTo ? (nameById.get(c.assignedTo) ?? null) : null,
    executedByName: c.executedBy ? (nameById.get(c.executedBy) ?? null) : null,
    steps: stepsByRunCaseId.get(c.testRunCaseId) ?? [],
  }))

  // Run-level team members (Task 9 extension).
  const assigneeRows = await db
    .select({ userId: runAssignees.userId, name: users.name })
    .from(runAssignees)
    .innerJoin(users, eq(users.id, runAssignees.userId))
    .where(eq(runAssignees.testRunId, runId))

  return {
    ...run,
    caseCounts: countsFromCaseRows(cases),
    testRunCases: cases,
    assignees: assigneeRows,
  }
}

// ---------------------------------------------------------------------------
// RUN-02 slim summaries and paged memberships
// ---------------------------------------------------------------------------

const countSelection = {
  total: sql<number>`cast(count(${testRunCases.id}) as unsigned)`,
  passed: sql<number>`cast(sum(case when ${testRunCases.status} = 'pass' then 1 else 0 end) as unsigned)`,
  failed: sql<number>`cast(sum(case when ${testRunCases.status} = 'fail' then 1 else 0 end) as unsigned)`,
  blocked: sql<number>`cast(sum(case when ${testRunCases.status} = 'blocked' then 1 else 0 end) as unsigned)`,
  skipped: sql<number>`cast(sum(case when ${testRunCases.status} = 'skip' then 1 else 0 end) as unsigned)`,
  notRun: sql<number>`cast(sum(case when ${testRunCases.status} = 'not_run' then 1 else 0 end) as unsigned)`,
}

const summaryOwner = alias(users, 'run_summary_owner')
const summaryPlan = alias(testPlans, 'run_summary_plan')
const summaryParent = alias(testRuns, 'run_summary_parent')

const summarySelection = {
  id: testRuns.id,
  runRef: testRuns.runRef,
  title: testRuns.title,
  description: testRuns.description,
  status: testRuns.status,
  environment: testRuns.environment,
  testPlanId: testRuns.testPlanId,
  milestoneId: testRuns.milestoneId,
  testPlanRef: summaryPlan.planRef,
  testPlanTitle: summaryPlan.title,
  parentRunId: testRuns.parentRunId,
  parentRunRef: summaryParent.runRef,
  parentRunTitle: summaryParent.title,
  dueDate: testRuns.dueDate,
  ownerId: testRuns.createdBy,
  ownerName: summaryOwner.name,
  createdAt: testRuns.createdAt,
  updatedAt: testRuns.updatedAt,
  recycledAt: testRuns.recycledAt,
  externalSource: testRuns.externalSource,
  externalId: testRuns.externalId,
  isAutomated: testRuns.isAutomated,
  automationSource: testRuns.automationSource,
  automationFields: testRuns.automationFields,
}

/**
 * VF-40 task-05 (D14): the ingest state of each automated run in `runIds`, from one `bulk_jobs` query (by
 * `bj_project_id_idx`). The newest job per run decides (D16), so a reused run's older succeeded job never hides
 * a new running one, and a later success clears an earlier failure. Runs with no state are absent.
 */
export async function loadRunIngestStates(projectId: string, runIds: string[]): Promise<Map<string, RunIngestState>> {
  const states = new Map<string, RunIngestState>()
  if (runIds.length === 0) return states
  const rows = await db
    .select({
      id: bulkJobs.id,
      runId: bulkJobs.resultEntityId,
      status: bulkJobs.status,
      processed: jsonNumber(bulkJobs.progressPayload, '$.processed'),
      total: jsonNumber(bulkJobs.progressPayload, '$.total'),
      message: jsonText(bulkJobs.progressPayload, '$.message'),
    })
    .from(bulkJobs)
    .where(
      and(
        eq(bulkJobs.projectId, projectId),
        eq(bulkJobs.jobType, 'automation_ingest'),
        inArray(bulkJobs.resultEntityId, runIds),
      ),
    )
    .orderBy(desc(bulkJobs.id))
  const decided = new Set<string>()
  for (const row of rows) {
    if (!row.runId || decided.has(row.runId)) continue
    decided.add(row.runId)
    if (row.status === 'succeeded') continue
    states.set(row.runId, {
      jobId: row.id,
      status: row.status === 'failed' ? 'failed' : 'running',
      processed: row.processed ?? 0,
      total: row.total,
      message: row.message,
    })
  }
  return states
}

/** VF-40 task-05: the light read a viewer polls while a run fills (`GET /api/runs/{runId}/ingest`). */
export async function getRunIngestState(input: {
  actorId: string
  projectId: string
  runId: string
}): Promise<RunIngestState | null> {
  const { actorId, projectId, runId } = input
  await assertViewerAccess(actorId, projectId)
  const [run] = await db
    .select({ id: testRuns.id, isAutomated: testRuns.isAutomated })
    .from(testRuns)
    .where(and(eq(testRuns.id, runId), eq(testRuns.projectId, projectId)))
    .limit(1)
  if (!run) {
    throw new RunReadError(`Test run not found: ${runId}`, 'RUN_NOT_FOUND')
  }
  if (!run.isAutomated) return null
  return (await loadRunIngestStates(projectId, [runId])).get(runId) ?? null
}

export async function listProjectRunSummaries(input: {
  actorId: string
  projectId: string
  status?: RunStatus
  q?: string
  limit?: number
  before?: Date
  /** WI-49: see `runsBeforeCondition`. */
  beforeId?: string
  /** WI-158b (P17): only automated runs (true) or only manual ones (false). */
  automated?: boolean
  /** WI-158b (P17): only automated runs of this source (implies automated). */
  source?: string
  /** N-WI-21 task-03: only the runs of this milestone (one of another project matches nothing). */
  milestoneId?: string
}): Promise<RunSummaryItem[]> {
  const { actorId, projectId, status, before, beforeId, automated, source, milestoneId } = input
  const limit = input.limit ?? 20
  await assertViewerAccess(actorId, projectId)

  const conditions = [eq(testRuns.projectId, projectId), isNull(testRuns.recycledAt)]
  if (status) conditions.push(eq(testRuns.status, status))
  if (before) conditions.push(runsBeforeCondition(before, beforeId))
  if (automated !== undefined) conditions.push(eq(testRuns.isAutomated, automated))
  if (source) conditions.push(eq(testRuns.isAutomated, true), eq(testRuns.automationSource, source))
  if (milestoneId) conditions.push(eq(testRuns.milestoneId, milestoneId))
  const q = input.q?.trim().toLocaleLowerCase()
  if (q) {
    conditions.push(sql<boolean>`(
      instr(lower(${testRuns.runRef}), ${q}) > 0
      or instr(lower(${testRuns.title}), ${q}) > 0
    )`)
  }

  const runs = await db
    .select(summarySelection)
    .from(testRuns)
    .leftJoin(summaryOwner, eq(summaryOwner.id, testRuns.createdBy))
    .leftJoin(summaryPlan, eq(summaryPlan.id, testRuns.testPlanId))
    .leftJoin(summaryParent, eq(summaryParent.id, testRuns.parentRunId))
    .where(and(...conditions))
    .orderBy(desc(testRuns.createdAt), desc(testRuns.id))
    .limit(limit)

  const counts =
    runs.length === 0
      ? []
      : await db
          .select({ testRunId: testRunCases.testRunId, ...countSelection })
          .from(testRunCases)
          .where(inArray(testRunCases.testRunId, runs.map((run) => run.id)))
          .groupBy(testRunCases.testRunId)
  const countByRunId = new Map(counts.map((row) => [row.testRunId, countSummaryFromRow(row)]))
  // VF-40 task-05: one bulk_jobs query for the page's automated runs, none when it has none.
  const ingestByRunId = await loadRunIngestStates(
    projectId,
    runs.filter((run) => run.isAutomated).map((run) => run.id),
  )

  return runs.map((run) => ({
    ...run,
    caseCounts: countByRunId.get(run.id) ?? { ...EMPTY_COUNTS },
    ingest: ingestByRunId.get(run.id) ?? null,
  }))
}

/**
 * WI-158b (B3): the Details tab's labels from Admin › Automation: the org's display names for the run's own field
 * keys (one query on `automation_fields`' unique `(org_id, name)`, the org through the project) and the source's
 * display name in its project. Nothing is read for a manual run.
 */
async function loadAutomationLabels(
  projectId: string,
  isAutomated: boolean,
  source: string | null,
  fields: Record<string, string> | null,
): Promise<{ automationFieldLabels: Record<string, string>; automationSourceLabel: string | null }> {
  const automationFieldLabels: Record<string, string> = {}
  if (!isAutomated) return { automationFieldLabels, automationSourceLabel: null }
  const keys = Object.keys(fields ?? {}).filter((key) => key.length > 0 && key.length <= 32)
  if (keys.length > 0) {
    const rows = await db
      .select({ name: automationFields.name, displayName: automationFields.displayName })
      .from(automationFields)
      .innerJoin(projects, eq(projects.orgId, automationFields.orgId))
      .where(and(eq(projects.id, projectId), inArray(automationFields.name, keys)))
    for (const row of rows) automationFieldLabels[row.name] = row.displayName
  }
  let automationSourceLabel: string | null = null
  if (source) {
    const [row] = await db
      .select({ displayName: automationSources.displayName })
      .from(automationSources)
      .where(and(eq(automationSources.projectId, projectId), eq(automationSources.name, source)))
      .limit(1)
    automationSourceLabel = row?.displayName ?? null
  }
  return { automationFieldLabels, automationSourceLabel }
}

export async function getRunSummary(input: {
  actorId: string
  projectId: string
  runId: string
}): Promise<RunSummary> {
  const { actorId, projectId, runId } = input
  await assertViewerAccess(actorId, projectId)

  // WI-158b (B5): the pin is read here only, so the run list's items keep their shape.
  const [row] = await db
    .select({ ...summarySelection, pinnedAt: testRuns.pinnedAt, pinnedBy: testRuns.pinnedBy })
    .from(testRuns)
    .leftJoin(summaryOwner, eq(summaryOwner.id, testRuns.createdBy))
    .leftJoin(summaryPlan, eq(summaryPlan.id, testRuns.testPlanId))
    .leftJoin(summaryParent, eq(summaryParent.id, testRuns.parentRunId))
    .where(and(eq(testRuns.id, runId), eq(testRuns.projectId, projectId)))
    .limit(1)
  if (!row) {
    throw new RunReadError(`Test run not found: ${runId}`, 'RUN_NOT_FOUND')
  }
  const { pinnedAt, pinnedBy, ...run } = row

  const [counts] = await db
    .select(countSelection)
    .from(testRunCases)
    .where(eq(testRunCases.testRunId, runId))

  const teamRows = await db
    .select({
      userId: testRunCases.assignedTo,
      name: users.name,
      count: sql<number>`cast(count(${testRunCases.id}) as unsigned)`,
    })
    .from(testRunCases)
    .leftJoin(users, eq(users.id, testRunCases.assignedTo))
    .where(eq(testRunCases.testRunId, runId))
    .groupBy(testRunCases.assignedTo, users.name)

  const defectRows = (await db
    .select({
      id: runDefectLinks.id,
      testRunCaseId: runDefectLinks.testRunCaseId,
      caseRef: testRunCases.snapshotCaseRef,
      defectId: runDefectLinks.defectId,
      defectRef: runDefectLinks.defectRef,
      defectUrl: runDefectLinks.defectUrl,
      jiraKey: defects.externalKey,
      jiraUrl: defects.externalUrl,
      jiraSummary: defects.externalSummary,
      localTitle: defects.title,
      jiraStatus: defects.externalStatus,
      localStatus: defects.status,
      issueType: defects.externalType,
    })
    .from(runDefectLinks)
    .innerJoin(testRunCases, eq(testRunCases.id, runDefectLinks.testRunCaseId))
    .leftJoin(defects, eq(defects.id, runDefectLinks.defectId))
    .where(
      and(
        eq(testRunCases.testRunId, runId),
        isNull(runDefectLinks.unlinkedAt),
      ),
    )
    .orderBy(asc(runDefectLinks.defectRef), asc(runDefectLinks.id)))
    .map(mapDefectRefRow)

  const details = {
    description: run.description,
    environment: run.environment,
    dueDate: run.dueDate,
    testPlanId: run.testPlanId,
    milestoneId: run.milestoneId,
    testPlanRef: run.testPlanRef,
    testPlanTitle: run.testPlanTitle,
    parentRunId: run.parentRunId,
    parentRunRef: run.parentRunRef,
    parentRunTitle: run.parentRunTitle,
    isAutomated: run.isAutomated,
    automationSource: run.automationSource,
    automationFields: run.automationFields,
    pinnedAt,
    pinnedBy,
    ...(await loadAutomationLabels(projectId, run.isAutomated, run.automationSource, run.automationFields)),
    ownerId: run.ownerId,
    ownerName: run.ownerName,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
  }
  const ingest = run.isAutomated ? ((await loadRunIngestStates(projectId, [run.id])).get(run.id) ?? null) : null
  return {
    ...run,
    caseCounts: countSummaryFromRow(counts),
    ingest,
    team: teamRows
      .filter((row): row is typeof row & { userId: string; name: string } =>
        row.userId != null && row.name != null,
      )
      .map((row) => ({ userId: row.userId, name: row.name, count: Number(row.count) || 0 })),
    unassignedCount:
      Number(teamRows.find((row) => row.userId == null)?.count) || 0,
    defects: { count: defectRows.length, refs: defectRows },
    details,
  }
}

function mapDefectRefRow(row: {
  id: string
  testRunCaseId: string
  caseRef?: string | null
  defectId: string | null
  defectRef: string
  defectUrl: string | null
  jiraKey?: string | null
  jiraUrl?: string | null
  jiraSummary?: string | null
  localTitle?: string | null
  jiraStatus?: string | null
  localStatus?: string | null
  issueType?: string | null
}): RunDefectRefItem {
  return {
    id: row.id,
    testRunCaseId: row.testRunCaseId,
    caseRef: row.caseRef ?? null,
    defectId: row.defectId,
    defectRef: row.jiraKey?.trim() || row.defectRef,
    defectUrl: row.jiraUrl || row.defectUrl,
    title: row.jiraSummary?.trim() || row.localTitle || null,
    status: row.jiraStatus?.trim() || row.localStatus || null,
    issueType: row.issueType ?? null,
  }
}

async function loadMembershipDefects(
  testRunCaseIds: string[],
): Promise<Map<string, RunDefectRefItem[]>> {
  const byRunCaseId = new Map<string, RunDefectRefItem[]>()
  if (testRunCaseIds.length === 0) return byRunCaseId
  const rows = (await db
    .select({
      id: runDefectLinks.id,
      testRunCaseId: runDefectLinks.testRunCaseId,
      caseRef: testRunCases.snapshotCaseRef,
      defectId: runDefectLinks.defectId,
      defectRef: runDefectLinks.defectRef,
      defectUrl: runDefectLinks.defectUrl,
      jiraKey: defects.externalKey,
      jiraUrl: defects.externalUrl,
      jiraSummary: defects.externalSummary,
      localTitle: defects.title,
      jiraStatus: defects.externalStatus,
      localStatus: defects.status,
      issueType: defects.externalType,
    })
    .from(runDefectLinks)
    .innerJoin(testRunCases, eq(testRunCases.id, runDefectLinks.testRunCaseId))
    .leftJoin(defects, eq(defects.id, runDefectLinks.defectId))
    .where(
      and(
        inArray(runDefectLinks.testRunCaseId, testRunCaseIds),
        isNull(runDefectLinks.unlinkedAt),
      ),
    )
    .orderBy(asc(runDefectLinks.defectRef), asc(runDefectLinks.id)))
    .map(mapDefectRefRow)
  for (const row of rows) {
    const existing = byRunCaseId.get(row.testRunCaseId)
    if (existing) existing.push(row)
    else byRunCaseId.set(row.testRunCaseId, [row])
  }
  return byRunCaseId
}

/**
 * WI-158b: each run case's number of automated tries, in one GROUP BY per page of run cases (as caseCounts). A run case
 * with none is absent from the map.
 */
export async function loadAttemptCounts(runCaseIds: string[]): Promise<Map<string, number>> {
  const counts = new Map<string, number>()
  for (const ids of chunkArray([...new Set(runCaseIds)])) {
    const rows = await db
      .select({ testRunCaseId: runCaseAttempts.testRunCaseId, n: sql<number>`COUNT(*)` })
      .from(runCaseAttempts)
      .where(inArray(runCaseAttempts.testRunCaseId, ids))
      .groupBy(runCaseAttempts.testRunCaseId)
    for (const row of rows) counts.set(row.testRunCaseId, Number(row.n))
  }
  return counts
}

/** WI-158b: the same counts for every run case of the given runs, selected by run id (utils/chunk.ts). */
export async function loadAttemptCountsForRuns(runIds: string[]): Promise<Map<string, number>> {
  const counts = new Map<string, number>()
  for (const ids of chunkArray([...new Set(runIds)])) {
    const rows = await db
      .select({ testRunCaseId: runCaseAttempts.testRunCaseId, n: sql<number>`COUNT(*)` })
      .from(runCaseAttempts)
      .innerJoin(testRunCases, eq(testRunCases.id, runCaseAttempts.testRunCaseId))
      .where(inArray(testRunCases.testRunId, ids))
      .groupBy(runCaseAttempts.testRunCaseId)
    for (const row of rows) counts.set(row.testRunCaseId, Number(row.n))
  }
  return counts
}

function membershipRowToItem(
  row: {
    testRunCaseId: string
    testCaseId: string
    caseRef: string
    title: string
    priority: RunMembershipPriority
    type: RunMembershipType
    preconditions: string | null
    description: string | null
    template: CaseTemplate
    tags: string[] | null
    folderId: string | null
    liveFolderName: string | null
    snapshotFolderName: string | null
    status: RunMembershipStatus
    comment: string | null
    assignedTo: string | null
    assignedToName: string | null
    executedBy: string | null
    executedByName: string | null
    executedAt: Date | null
  /** WI-158a: the current result's duration in ms (automation ingest only), else null. */
  durationMs: number | null
    updatedAt: Date
    position: number
    caseIsArchived: boolean
    caseRecycledAt: Date | null
    caseCreatedAt: Date
    caseUpdatedAt: Date
  },
  defects: RunDefectRefItem[],
  attemptCount = 0,
): RunMembershipListItem {
  return {
    testRunCaseId: row.testRunCaseId,
    testCaseId: row.testCaseId,
    caseRef: row.caseRef,
    title: row.title,
    priority: row.priority,
    type: row.type,
    preconditions: row.preconditions,
    description: row.description,
    template: row.template,
    tags: row.tags ?? [],
    folderId: row.folderId,
    folderName: row.liveFolderName ?? row.snapshotFolderName,
    status: row.status,
    comment: row.comment,
    assignedTo: row.assignedTo,
    assignedToName: row.assignedToName,
    executedBy: row.executedBy,
    executedByName: row.executedByName,
    executedAt: row.executedAt,
    durationMs: row.durationMs,
    attemptCount,
    updatedAt: row.updatedAt,
    position: row.position,
    defects,
    caseAvailable: !row.caseIsArchived && row.caseRecycledAt === null,
    caseArchived: row.caseIsArchived && row.caseRecycledAt === null,
    caseRecycled: row.caseRecycledAt !== null,
    caseCreatedAt: row.caseCreatedAt,
    caseUpdatedAt: row.caseUpdatedAt,
  }
}

/** What a re-run of this run can carry (large-project-pickers task-05, `GET /api/runs/:runId/rerun-preview`). */
export interface RerunPreview {
  /** Members whose case is available today, by their status in this run. */
  byStatus: Record<RunMembershipStatus, number>
  /** Members whose case is archived or in the recycle bin now: never carried. Up to 10 refs, in run order. */
  unavailable: { archived: number; recycled: number; sampleRefs: string[] }
  /** Every member. */
  total: number
}

/** One GROUP BY over the run's members joined to their cases; no id lists. */
export async function getRerunPreview(input: { actorId: string; projectId: string; runId: string }): Promise<RerunPreview> {
  const { actorId, projectId, runId } = input
  await assertViewerAccess(actorId, projectId)
  await assertRunInProject(projectId, runId)
  const state = sql<'available' | 'archived' | 'recycled'>`CASE
    WHEN ${testCases.recycledAt} IS NOT NULL THEN 'recycled'
    WHEN ${testCases.isArchived} THEN 'archived'
    ELSE 'available' END`
  const rows = await db
    .select({ status: testRunCases.status, state, n: sql<number>`COUNT(*)` })
    .from(testRunCases)
    .innerJoin(testCases, eq(testCases.id, testRunCases.testCaseId))
    .where(eq(testRunCases.testRunId, runId))
    .groupBy(testRunCases.status, state)
  const byStatus: Record<RunMembershipStatus, number> = { not_run: 0, pass: 0, fail: 0, blocked: 0, skip: 0 }
  const unavailable = { archived: 0, recycled: 0, sampleRefs: [] as string[] }
  let total = 0
  for (const row of rows) {
    const n = Number(row.n) || 0
    total += n
    if (row.state === 'available') byStatus[row.status] += n
    else unavailable[row.state] += n
  }
  if (unavailable.archived + unavailable.recycled > 0) {
    const sample = await db
      .select({ ref: testRunCases.snapshotCaseRef })
      .from(testRunCases)
      .innerJoin(testCases, eq(testCases.id, testRunCases.testCaseId))
      .where(and(eq(testRunCases.testRunId, runId), sql`(${testCases.isArchived} OR ${testCases.recycledAt} IS NOT NULL)`))
      .orderBy(asc(testRunCases.position), asc(testRunCases.id))
      .limit(10)
    unavailable.sampleRefs = sample.map((row) => row.ref)
  }
  return { byStatus, unavailable, total }
}

export async function listRunMembershipsPage(input: {
  actorId: string
  projectId: string
  runId: string
  limit?: number
  offset?: number
} & RunMembershipFilters): Promise<RunMembershipsPage> {
  const { actorId, projectId, runId } = input
  const limit = input.limit ?? 250
  const offset = input.offset ?? 0
  await assertViewerAccess(actorId, projectId)
  await assertRunInProject(projectId, runId)
  const conditions = runMembershipConditions(runId, input)

  const rows = await db
    .select(membershipSelection)
    .from(testRunCases)
    .innerJoin(testCases, eq(testCases.id, testRunCases.testCaseId))
    .leftJoin(folders, eq(folders.id, testCases.folderId))
    .leftJoin(membershipAssignedToUser, eq(membershipAssignedToUser.id, testRunCases.assignedTo))
    .leftJoin(membershipExecutedByUser, eq(membershipExecutedByUser.id, testRunCases.executedBy))
    .where(and(...conditions))
    .orderBy(asc(testRunCases.position), asc(testRunCases.id))
    .limit(limit)
    .offset(offset)

  const countRows = await db
    .select({
      folderId: testCases.folderId,
      count: sql<number>`cast(count(${testRunCases.id}) as unsigned)`,
    })
    .from(testRunCases)
    .innerJoin(testCases, eq(testCases.id, testRunCases.testCaseId))
    .where(and(...conditions))
    .groupBy(testCases.folderId)

  const folderCounts: Record<string, number> = {}
  let unfiledCount = 0
  let total = 0
  for (const row of countRows) {
    const count = Number(row.count) || 0
    total += count
    if (row.folderId == null) unfiledCount = count
    else folderCounts[row.folderId] = count
  }

  const defects = await loadMembershipDefects(rows.map((row) => row.testRunCaseId))
  const attemptCounts = await loadAttemptCounts(rows.map((row) => row.testRunCaseId))
  return {
    memberships: rows.map((row) =>
      membershipRowToItem(row, defects.get(row.testRunCaseId) ?? [], attemptCounts.get(row.testRunCaseId) ?? 0),
    ),
    total,
    hasMore: offset + rows.length < total,
    next: offset + rows.length < total ? { offset: offset + rows.length } : null,
    folderCounts,
    unfiledCount,
  }
}

const runCaseCommentSelection = {
  id: runExecutionComments.id,
  testRunCaseId: runExecutionComments.testRunCaseId,
  authorId: runExecutionComments.userId,
  authorName: users.name,
  authorIsActive: users.isActive,
  content: runExecutionComments.content,
  createdAt: runExecutionComments.createdAt,
  updatedAt: runExecutionComments.updatedAt,
  isDeleted: runExecutionComments.isDeleted,
  externalSource: runExecutionComments.externalSource,
  externalId: runExecutionComments.externalId,
}

/**
 * WI-97: a run case's comments, oldest first (`created_at`, then id), without the deleted ones. One select on
 * the `(test_run_case_id, is_deleted)` index. No access check: callers check it.
 */
export async function loadRunCaseComments(testRunCaseId: string): Promise<RunCaseCommentIO[]> {
  return db
    .select(runCaseCommentSelection)
    .from(runExecutionComments)
    .leftJoin(users, eq(users.id, runExecutionComments.userId))
    .where(and(eq(runExecutionComments.testRunCaseId, testRunCaseId), eq(runExecutionComments.isDeleted, false)))
    .orderBy(asc(runExecutionComments.createdAt), asc(runExecutionComments.id))
}

/** WI-97: one comment of a run case by id or by its import id, deleted ones included. No access check. */
export async function findRunCaseComment(
  testRunCaseId: string,
  by: { id: string } | { externalSource: string; externalId: string },
): Promise<RunCaseCommentIO | null> {
  const match =
    'id' in by
      ? eq(runExecutionComments.id, by.id)
      : and(eq(runExecutionComments.externalSource, by.externalSource), eq(runExecutionComments.externalId, by.externalId))
  const [row] = await db
    .select(runCaseCommentSelection)
    .from(runExecutionComments)
    .leftJoin(users, eq(users.id, runExecutionComments.userId))
    .where(and(eq(runExecutionComments.testRunCaseId, testRunCaseId), match))
    .limit(1)
  return row ?? null
}

export async function getRunMembershipDetail(input: {
  actorId: string
  projectId: string
  runId: string
  testRunCaseId: string
}): Promise<RunMembershipDetail> {
  const { actorId, projectId, runId, testRunCaseId } = input
  await assertViewerAccess(actorId, projectId)
  await assertRunInProject(projectId, runId)

  const [row] = await db
    .select({
      ...membershipSelection,
      stepsText: testRunCases.snapshotStepsText,
      expectedResultText: testRunCases.snapshotExpectedResultText,
    })
    .from(testRunCases)
    .innerJoin(testCases, eq(testCases.id, testRunCases.testCaseId))
    .leftJoin(folders, eq(folders.id, testCases.folderId))
    .leftJoin(membershipAssignedToUser, eq(membershipAssignedToUser.id, testRunCases.assignedTo))
    .leftJoin(membershipExecutedByUser, eq(membershipExecutedByUser.id, testRunCases.executedBy))
    .where(and(eq(testRunCases.id, testRunCaseId), eq(testRunCases.testRunId, runId)))
    .limit(1)
  if (!row) {
    throw new RunReadError(
      `Run membership not found: ${testRunCaseId}`,
      'MEMBERSHIP_NOT_FOUND',
    )
  }

  const stepRows = await db
    .select({
      stepSnapshotId: runCaseStepSnapshots.id,
      originalStepId: runCaseStepSnapshots.originalStepId,
      position: runCaseStepSnapshots.position,
      action: runCaseStepSnapshots.action,
      expectedResult: runCaseStepSnapshots.expectedResult,
      status: runStepResults.status,
    })
    .from(runCaseStepSnapshots)
    .leftJoin(
      runStepResults,
      and(
        eq(runStepResults.testRunCaseId, testRunCaseId),
        eq(runStepResults.stepSnapshotId, runCaseStepSnapshots.id),
      ),
    )
    .where(eq(runCaseStepSnapshots.testRunCaseId, testRunCaseId))
    .orderBy(asc(runCaseStepSnapshots.position), asc(runCaseStepSnapshots.id))
  const defects = await loadMembershipDefects([testRunCaseId])
  const attemptCounts = await loadAttemptCounts([testRunCaseId])
  const comments = await loadRunCaseComments(testRunCaseId)

  return {
    ...membershipRowToItem(row, defects.get(testRunCaseId) ?? [], attemptCounts.get(testRunCaseId) ?? 0),
    stepsText: row.stepsText,
    expectedResultText: row.expectedResultText,
    steps: stepRows.map((step) => ({
      ...step,
      status: step.status ?? 'not_run',
    })),
    comments,
  }
}

export async function locateRunMembership(input: {
  actorId: string
  projectId: string
  runId: string
  caseKey: string
  limit?: number
} & RunMembershipFilters): Promise<{
  testRunCaseId: string
  testCaseId: string
  offset: number
  index: number
  total: number
}> {
  const { actorId, projectId, runId } = input
  const limit = input.limit ?? 250
  await assertViewerAccess(actorId, projectId)
  await assertRunInProject(projectId, runId)
  const caseRefMatch = sql<boolean>`lower(${testRunCases.snapshotCaseRef}) = ${input.caseKey.trim().toLocaleLowerCase()}`
  const conditions = runMembershipConditions(runId, input)
  conditions.push(caseRefMatch)

  const [target] = await db
    .select({
      testRunCaseId: testRunCases.id,
      testCaseId: testRunCases.testCaseId,
      position: testRunCases.position,
    })
    .from(testRunCases)
    .where(and(...conditions))
    .orderBy(asc(testRunCases.position), asc(testRunCases.id))
    .limit(1)
  if (!target) {
    // BUG-249: tell "the filters hide it" apart from "the run doesn't have it" by looking the key
    // up once more without the filters.
    const [unfiltered] = await db
      .select({ id: testRunCases.id })
      .from(testRunCases)
      .where(and(...runMembershipConditions(runId, {}), caseRefMatch))
      .limit(1)
    if (!unfiltered) {
      throw new RunReadError(`Case ${input.caseKey} is not in this run.`, 'CASE_NOT_IN_RUN')
    }
    throw new RunReadError(
      `Run membership not found for case key: ${input.caseKey}`,
      'MEMBERSHIP_NOT_FOUND',
    )
  }

  const filteredConditions = runMembershipConditions(runId, input)
  const [totals] = await db
    .select({
      total: sql<number>`cast(count(${testRunCases.id}) as unsigned)`,
      preceding: sql<number>`cast(sum(case when (
        ${testRunCases.position} < ${target.position}
        or (${testRunCases.position} = ${target.position} and ${testRunCases.id} < ${target.testRunCaseId})
      ) then 1 else 0 end) as unsigned)`,
    })
    .from(testRunCases)
    .where(and(...filteredConditions))
  const globalIndex = Number(totals?.preceding) || 0
  const offset = Math.floor(globalIndex / limit) * limit
  return {
    testRunCaseId: target.testRunCaseId,
    testCaseId: target.testCaseId,
    offset,
    index: globalIndex - offset,
    total: Number(totals?.total) || 0,
  }
}

export interface PlanRunStats {
  planId: string
  openRunCount: number
  lastRunAt: string | null
}

/**
 * Per-plan open-run counts and last-run timestamp. Replaces client-side
 * `openRunCount(activeRuns, planId)` now that runs are page-cached
 * (PERF-3a / RUNS-26): a paged `state.runs` would undercount past the
 * first page.
 */
export async function listPlanRunStats(input: {
  actorId: string
  projectId: string
}): Promise<PlanRunStats[]> {
  const { actorId, projectId } = input
  await assertViewerAccess(actorId, projectId)

  const rows = await db
    .select({
      planId: testRuns.testPlanId,
      // A run in the Recycle Bin never counts as open (BUG-203); lastRunAt may still include it.
      openRunCount: sql<number>`cast(sum(case when ${testRuns.status} = 'active' and ${testRuns.recycledAt} is null then 1 else 0 end) as unsigned)`,
      lastRunAt: max(testRuns.createdAt),
    })
    .from(testRuns)
    .where(eq(testRuns.projectId, projectId))
    .groupBy(testRuns.testPlanId)

  return rows
    .filter((row): row is typeof row & { planId: string } => row.planId != null)
    .map((row) => ({
      planId: row.planId,
      openRunCount: Number(row.openRunCount) || 0,
      lastRunAt: row.lastRunAt ? new Date(row.lastRunAt).toISOString() : null,
    }))
}

// ---------------------------------------------------------------------------
// listRunCaseAttempts — WI-158b (C1): a run case's automated tries
// ---------------------------------------------------------------------------

export const RUN_CASE_ATTEMPTS_PAGE = 100

export interface RunCaseAttemptItem {
  attemptNo: number
  status: (typeof runCaseAttempts.$inferSelect)['status']
  durationMs: number | null
  comment: string | null
  steps: RunCaseAttemptStep[]
  executedAt: Date
  executedBy: { id: string; name: string } | null
  postId: string
}

/**
 * A run case's attempts, newest first, at most 100 a page; `before` (an attempt number) pages back. `testRuns.view`
 * on the project; the run must be the project's and the run case the run's (else 404).
 */
export async function listRunCaseAttempts(input: {
  actorId: string
  projectId: string
  runId: string
  testRunCaseId: string
  before?: number
  limit?: number
}): Promise<{ attempts: RunCaseAttemptItem[]; next: { before: number } | null }> {
  const { actorId, projectId, runId, testRunCaseId } = input
  const limit = Math.min(Math.max(input.limit ?? RUN_CASE_ATTEMPTS_PAGE, 1), RUN_CASE_ATTEMPTS_PAGE)
  await assertViewerAccess(actorId, projectId)
  await assertRunInProject(projectId, runId)
  const [member] = await db
    .select({ id: testRunCases.id })
    .from(testRunCases)
    .where(and(eq(testRunCases.id, testRunCaseId), eq(testRunCases.testRunId, runId)))
    .limit(1)
  if (!member) throw new RunReadError(`Run membership not found: ${testRunCaseId}`, 'MEMBERSHIP_NOT_FOUND')

  const rows = await db
    .select({
      attemptNo: runCaseAttempts.attemptNo,
      status: runCaseAttempts.status,
      durationMs: runCaseAttempts.durationMs,
      comment: runCaseAttempts.comment,
      steps: runCaseAttempts.steps,
      executedAt: runCaseAttempts.executedAt,
      executedById: runCaseAttempts.executedBy,
      executedByName: users.name,
      postId: runCaseAttempts.postId,
    })
    .from(runCaseAttempts)
    .leftJoin(users, eq(users.id, runCaseAttempts.executedBy))
    .where(
      and(
        eq(runCaseAttempts.testRunCaseId, testRunCaseId),
        input.before !== undefined ? lt(runCaseAttempts.attemptNo, input.before) : undefined,
      ),
    )
    .orderBy(desc(runCaseAttempts.attemptNo))
    .limit(limit + 1)
  const page = rows.slice(0, limit)
  return {
    attempts: page.map((row) => ({
      attemptNo: row.attemptNo,
      status: row.status,
      durationMs: row.durationMs,
      comment: row.comment,
      steps: row.steps ?? [],
      executedAt: row.executedAt,
      executedBy: row.executedById && row.executedByName !== null ? { id: row.executedById, name: row.executedByName } : null,
      postId: row.postId,
    })),
    next: rows.length > limit ? { before: page[page.length - 1].attemptNo } : null,
  }
}

// ---------------------------------------------------------------------------
// listAutomationSources — WI-158b (P17): the run browser's Source filter
// ---------------------------------------------------------------------------

/** The distinct sources of the project's automated runs (not in the Recycle Bin), by name, with their run counts. */
export async function listAutomationSources(input: {
  actorId: string
  projectId: string
}): Promise<{ sources: Array<{ name: string; runCount: number }> }> {
  await assertViewerAccess(input.actorId, input.projectId)
  const rows = await db
    .select({ name: testRuns.automationSource, runCount: sql<number>`COUNT(*)` })
    .from(testRuns)
    .where(
      and(
        eq(testRuns.projectId, input.projectId),
        eq(testRuns.isAutomated, true),
        isNull(testRuns.recycledAt),
        sql`${testRuns.automationSource} IS NOT NULL`,
      ),
    )
    .groupBy(testRuns.automationSource)
    .orderBy(asc(testRuns.automationSource))
  return { sources: rows.filter((row) => row.name).map((row) => ({ name: row.name as string, runCount: Number(row.runCount) })) }
}
