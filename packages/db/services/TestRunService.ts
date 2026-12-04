/**
 * TestRunService.ts
 * Testlane — Service layer
 *
 * Responsible for:
 *   - Spawning test runs from test plans (createRun)
 *   - Run sealing / reopen / permanent archive + metadata updates (updateRun)
 *   - Recycle to the Recycle Bin (recycleRun) and restore from it (restoreRun)
 *
 * Dependencies (monorepo @testlane/db package):
 *   db             — packages/db/src/index.ts
 *   opensearch     — packages/db/src/opensearch/client.ts (stub locally)
 *   createId       — packages/db/src/utils/id.ts
 *   logger         — packages/db/src/logger.ts
 */

import { and, asc, desc, eq, inArray, isNull, ne, notInArray, or, sql } from 'drizzle-orm'
import {
  countActiveCases,
  listActiveCaseIds,
  resolveCaseBulkScope,
  type CaseBulkScope,
} from './TestCaseService'
import {
  findCaseIdsMissingRequiredFields,
  findMissingRequiredFieldsByCase,
  requiredFieldMissingCondition,
  validateRequiredFieldsForCases,
} from './CustomFieldService'
import { countCaseSelection, resolveCaseSelectionIds, type CaseSelection } from './CaseSelectionService'
import {
  auditLog,
  bulkJobs,
  folders,
  projectRoles,
  recentViews,
  reportShares,
  runAssignees,
  runCaseEvents,
  runCaseStepSnapshots,
  runExecutionComments,
  testCaseSteps,
  testCases,
  testPlanCases,
  testPlans,
  testRunCases,
  testRuns,
  users,
  type NewAuditLog,
  type NewRunAssignee,
  type NewRunCaseEvent,
  type NewRunCaseStepSnapshot,
  type NewTestRunCase,
  type CaseTemplate,
} from '../schema'
import { db } from '../src/index'
import { ACTIVE_JOB_STATUSES, JobInProgressError } from '../src/bulk-jobs/job-guard'
import { jsonText } from '../src/bulk-jobs/json-fields'
import { logger } from '../src/logger'
import { opensearchClient } from '../src/opensearch/client'
import { assertPermission, assertSuperAdminForPurge, getEffectivePermissions, InsufficientPermissionsError } from '../src/rbac/assert-min-role'
import { hasPermission } from '../src/rbac/permissions'
import { projectOrgUsers } from '../src/rbac/project-org-users'
import { chunk as chunkArray, drainInPages, forEachChunk, INSERT_CHUNK, MAX_IN_LIST, selectInChunks } from '../src/utils/chunk'
import { createId } from '../src/utils/id'
import { assertPlanWritable } from '../src/plans/plan-guard'
import { deleteAttachmentObjectsForRows } from '../src/storage/attachment-objects'
import {
  assertImportWrite,
  assertUsersInActorOrg,
  ImportFieldError,
  importAuditMetadata,
  isDuplicateKeyOn,
  parseImportDate,
  readExternalRef,
  readImportDates,
  suppliedImportFields,
  type ExistingFlag,
  type ExternalRef,
} from '../src/import/import-fields'
import type { RunStatus } from '../src/runs/read'
import { runPolicyRefusal } from '../src/runs/run-policy'
import { recordAudit } from './AuditService'
import {
  assertRunNotBuilding,
  assertRunWritable,
  collectAndDeleteAttachmentRows,
  isTruePurgeEnabled,
  RecycleBinServiceError,
  RECYCLE_BIN_LISTERS,
  RUN_IN_RECYCLE_BIN_MESSAGE,
  type RecycleBinRow,
  type PurgeResult,
} from './RecycleBinService'
import { recomputeLastResults } from './LastResultService'
import {
  closedMilestonesForShare,
  isMilestoneClosed,
  MILESTONE_CLOSED_MESSAGE,
  milestoneInProject,
  RUN_MILESTONE_CLOSED_MESSAGE,
} from './MilestoneService'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface CreateRunInput {
  /** ULID of the target project. */
  projectId: string
  /** ULID of the source test plan. Optional since the ad-hoc-runs change:
   * when omitted, the run snapshots live cases — from `caseIds`, `folderId`,
   * or every non-archived case in the project. */
  testPlanId?: string | null
  /** ULID of the user triggering the spawn. */
  createdBy: string
  /** Optional run title. Defaults to '{plan title} — {formatted date}'. */
  name?: string
  /** Optional environment override. Defaults to plan.environment. */
  environment?: string
  /** Optional free-text run description (new-tables candidate, Phase A). */
  description?: string | null
  /** Run-level assignee user IDs. Defaults to []. */
  assigneeIds?: string[]
  /**
   * Subset of plan case IDs to include.
   * If omitted or empty on a plan-backed run, all cases in the plan are included.
   * If omitted on an ad-hoc run, the server resolves every non-archived
   * project case (or the `folderId` subtree when that is set).
   * An explicit empty array on an ad-hoc run creates a genuinely empty run.
   */
  caseIds?: string[]
  /**
   * Ad-hoc scope when `caseIds` is omitted: a folder ULID (plus descendants)
   * or `__unfiled__`. Ignored when `testPlanId` or a non-empty `caseIds` is set.
   */
  folderId?: string | null
  /** Re-run lineage — ULID of the source run (mvp-completion task-02). */
  parentRunId?: string | null
  /** WI-90: import-only; needs the import permission. Carried in a run_create job's payload. */
  externalSource?: string
  externalId?: string
  /**
   * WI-94: import-only original author (a user of the org, active or not): `test_runs.created_by` and the
   * 'created' events' actor. RBAC, assignees' `assigned_by`, the audit actor and recent views stay `createdBy`.
   */
  authorId?: string
  /** WI-94: import-only original dates (ISO 8601 strings; the job payload is JSON). `createdAt` is the spawn time. */
  createdAt?: string
  updatedAt?: string
  /** WI-100: a milestone of this project (not import-only). Carried in a run_create job's payload. */
  milestoneId?: string | null
  /**
   * large-project-pickers task-05: a re-run built on the server from a source run's members, never from a
   * client id list. Exclusive with caseIds, testPlanId, folderId and parentRunId (sets parentRunId itself).
   * Carried in a run_create job's payload, so a retry resolves the same cases.
   */
  rerun?: RerunInput
  /**
   * VF-40, internal: set by `AutomationIngestService` only, never read from a request body or carried in a
   * run_create job (the ingest never sends 1,000 cases at once). Marks the run automated and skips the
   * required-custom-field check (D4).
   */
  automation?: { source: string; fields: Record<string, string> | null }
  /**
   * WI-158a (A8), internal: set by `AutomationIngestService` only, never read from a request body. A results post's
   * run key (`external_source = 'automation'`): written as the run's external ref without the import permission
   * (not an import field), so a re-send or a racing shard gets the same run back. Not carried in a run_create job
   * (the ingest creates at most 500 cases at once, the one-transaction path).
   */
  automationRef?: ExternalRef
}

export interface RerunInput {
  sourceRunId: string
  /** Members with these statuses in the source run. */
  statuses?: Array<'not_run' | 'pass' | 'fail' | 'blocked' | 'skip'>
  /** Plus these members (`test_run_cases.id`), whatever their status. */
  includeTestRunCaseIds?: string[]
  /** Minus these members. */
  excludeTestRunCaseIds?: string[]
  /** BUG-192: each new run case takes its source member's assignee. */
  keepAssignees: boolean
}

/** Count the cases createRun would snapshot, without loading their rows. */
export async function countCreateRunCases(
  input: Pick<CreateRunInput, 'projectId' | 'testPlanId' | 'caseIds' | 'folderId' | 'rerun'>,
): Promise<number> {
  const { projectId, testPlanId, caseIds, folderId } = input
  // A re-run's source is checked here too, so a refused re-run never queues a job.
  if (input.rerun) return (await resolveRerun(projectId, input.rerun)).caseIds.length
  if (testPlanId) {
    // F1/FU-1: a run from a plan still being built, or held by a plan job, is refused before anything is counted or queued.
    const [planRow] = await db
      .select({ id: testPlans.id, status: testPlans.status, recycledAt: testPlans.recycledAt, recycledBy: testPlans.recycledBy })
      .from(testPlans)
      .where(and(eq(testPlans.id, testPlanId), eq(testPlans.projectId, projectId)))
      .limit(1)
    if (planRow) await assertPlanWritable(planRow)
    if (caseIds && caseIds.length > 0) return caseIds.length
    // BUG-181: only a plan of this project is counted, so another project's count never leaks.
    const [row] = await db
      .select({ n: sql<number>`COUNT(*)` })
      .from(testPlanCases)
      .innerJoin(testPlans, eq(testPlans.id, testPlanCases.testPlanId))
      .where(and(eq(testPlanCases.testPlanId, testPlanId), eq(testPlans.projectId, projectId)))
    return Number(row?.n ?? 0)
  }
  if (caseIds) return caseIds.length
  return countActiveCases(projectId, folderId)
}

const RERUN_PAGE = 5000

/**
 * large-project-pickers task-05: the cases a re-run carries. The source run must be in this project, not still
 * being built (409 RUN_BUILDING) and not in the Recycle Bin (409 RUN_IN_RECYCLE_BIN, Q3, Riley 2026-10-15).
 * Its members are read in position order, a page at a time; only members whose case is available today
 * (not archived, not in the recycle bin) are kept, then the status set, the includes and the excludes apply.
 */
export async function resolveRerun(
  projectId: string,
  rerun: RerunInput,
): Promise<{ caseIds: string[]; assigneeByCase: Map<string, string | null> }> {
  const [source] = await db
    .select({ id: testRuns.id, status: testRuns.status, recycledAt: testRuns.recycledAt })
    .from(testRuns)
    .where(and(eq(testRuns.id, rerun.sourceRunId), eq(testRuns.projectId, projectId)))
    .limit(1)
  if (!source) throw new RunCreationError('Source run not found.', 'RUN_NOT_FOUND')
  await assertRunWritable(source)

  const statuses = new Set<string>(rerun.statuses ?? [])
  const include = new Set(rerun.includeTestRunCaseIds ?? [])
  const exclude = new Set(rerun.excludeTestRunCaseIds ?? [])
  const caseIds: string[] = []
  const assigneeByCase = new Map<string, string | null>()
  let after: { position: number; id: string } | null = null
  for (;;) {
    const page: Array<{ id: string; testCaseId: string; status: string; assignedTo: string | null; position: number }> = await db
      .select({
        id: testRunCases.id,
        testCaseId: testRunCases.testCaseId,
        status: testRunCases.status,
        assignedTo: testRunCases.assignedTo,
        position: testRunCases.position,
      })
      .from(testRunCases)
      .innerJoin(testCases, eq(testCases.id, testRunCases.testCaseId))
      .where(
        and(
          eq(testRunCases.testRunId, source.id),
          eq(testCases.isArchived, false),
          isNull(testCases.recycledAt),
          after
            ? sql`(${testRunCases.position}, ${testRunCases.id}) > (${after.position}, ${after.id})`
            : undefined,
        ),
      )
      .orderBy(asc(testRunCases.position), asc(testRunCases.id))
      .limit(RERUN_PAGE)
    for (const member of page) {
      if (exclude.has(member.id)) continue
      if (!statuses.has(member.status) && !include.has(member.id)) continue
      caseIds.push(member.testCaseId)
      assigneeByCase.set(member.testCaseId, member.assignedTo)
    }
    if (page.length < RERUN_PAGE) break
    const last = page[page.length - 1]!
    after = { position: last.position, id: last.id }
  }
  return { caseIds, assigneeByCase }
}

export interface CreateRunResult {
  id: string
  runRef: string
  title: string
  /** 'active' for a new run; a run found by its import id is returned as stored (WI-90). */
  status: RunStatus
  caseCount: number
  stepCount: number
  environment: string | null
  createdAt: Date
  testPlanId: string | null
  projectId: string
  parentRunId: string | null
  /** WI-90: the importer's source id; null when the run wasn't imported. */
  externalSource: string | null
  externalId: string | null
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export class RunCreationError extends Error {
  constructor(
    message: string,
    public readonly code: RunCreationErrorCode,
  ) {
    super(message)
    this.name = 'RunCreationError'
  }
}

export type RunCreationErrorCode =
  | 'INSUFFICIENT_PERMISSIONS'
  | 'PLAN_NOT_FOUND'
  | 'PLAN_ARCHIVED'
  | 'PLAN_EMPTY'
  | 'CASES_NOT_IN_PLAN'
  | 'CASES_UNAVAILABLE'
  | 'INVALID_ASSIGNEES'
  | 'DUPLICATE_RUN_REF'
  | 'REF_COUNTER_TIMEOUT'
  | 'TRANSACTION_FAILED'
  /** RUNS-14 (addCasesToRun) */
  | 'RUN_NOT_FOUND'
  | 'RUN_NOT_EXECUTABLE'
  /** WI-100: `milestoneId` is not a milestone of the run's project. */
  | 'MILESTONE_NOT_FOUND'
  /** N-WI-21 task-02: `milestoneId` names a closed milestone (a person's create; the automation ingest drops it). */
  | 'MILESTONE_CLOSED'

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------


/**
 * Format a Date as a short human-readable label for default run titles.
 * e.g. "21 May 2026"
 */
function formatRunDate(d: Date): string {
  return d.toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  })
}

// ---------------------------------------------------------------------------
// Phase 1 helpers (outside transaction)
// ---------------------------------------------------------------------------

/**
 * Spawn / create a run — `testRuns.create` (admin-only in default seeding,
 * matching the previous hierarchy gate).
 */
async function assertSpawnAccess(
  actorId: string,
  projectId: string,
): Promise<void> {
  try {
    await assertPermission(actorId, projectId, 'testRuns', 'create')
  } catch (err) {
    if (err instanceof InsufficientPermissionsError) {
      throw new RunCreationError(err.message, 'INSUFFICIENT_PERMISSIONS')
    }
    throw err
  }
}

/**
 * WI-109 (task-08): the given ids that may be assigned in this project's runs: active users of the
 * project's org, or Super Admins (who work in any org). Every assignee path refuses the rest with its
 * own INVALID_ASSIGNEES error. The query lives in `projectOrgUsers` (shared with schedules, plans and
 * case owners).
 */
async function activeAssignableUsers(projectId: string, userIds: string[]): Promise<Array<{ id: string; name: string }>> {
  return projectOrgUsers(projectId, userIds, { activeOnly: true })
}

/**
 * BUG-181: the run routes' own check, run before they count cases or queue a
 * job, so a refused request learns no case count and leaves no job row. The
 * services check again when the work runs.
 */
export async function assertCanCreateRun(actorId: string, projectId: string): Promise<void> {
  await assertSpawnAccess(actorId, projectId)
}

/** BUG-181: the run must belong to the project the request names (404 otherwise, as addCasesToRun does). */
export async function assertRunInProject(runId: string, projectId: string): Promise<void> {
  const [run] = await db
    .select({ id: testRuns.id })
    .from(testRuns)
    .where(and(eq(testRuns.id, runId), eq(testRuns.projectId, projectId)))
    .limit(1)
  if (!run) {
    throw new RunCreationError('Run not found.', 'RUN_NOT_FOUND')
  }
}

/**
 * large-project-pickers task-01: may this actor add cases to this run now? Run creation access, the run in
 * this project (404), the run writable (409 RUN_BUILDING, then RUN_IN_RECYCLE_BIN) and active
 * (RUN_NOT_EXECUTABLE), in addCasesToRun's order. The add-to-run route, both previews and addCasesToRun
 * (again when its job runs) call it.
 *
 * BUG-272: then no other add-to-run job may be queued or running on the run (409 JOB_IN_PROGRESS), so a job
 * that fails for good removes only what it added. The job's own adds pass its id as `exceptJobId`.
 */
export async function assertCanAddToRun(
  actorId: string,
  projectId: string,
  runId: string,
  options?: { exceptJobId?: string },
): Promise<{ isAutomated: boolean }> {
  await assertSpawnAccess(actorId, projectId)
  const [run] = await db
    .select({ id: testRuns.id, status: testRuns.status, recycledAt: testRuns.recycledAt, isAutomated: testRuns.isAutomated })
    .from(testRuns)
    .where(and(eq(testRuns.id, runId), eq(testRuns.projectId, projectId)))
    .limit(1)
  if (!run) {
    throw new RunCreationError('Run not found.', 'RUN_NOT_FOUND')
  }
  // BUG-203: also the queued add-to-run job, which calls this through addCasesToRun.
  await assertRunWritable(run)
  if (run.status !== 'active') {
    throw new RunCreationError(
      'Cannot add cases to a run that is not active (closed or archived).',
      'RUN_NOT_EXECUTABLE',
    )
  }
  if (await findLiveAddToRunJob(projectId, runId, { exceptJobId: options?.exceptJobId })) throw new JobInProgressError()
  return { isAutomated: run.isAutomated }
}

/** BUG-365: Delete and Purge of a run while an Add cases job works on it. */
export const RUN_ADDING_CASES_MESSAGE = 'Cases are still being added to this run. Try again when that job finishes.'

/** BUG-496: a results post (`automation_ingest`) is still filling the run. */
const RUN_FILLING_MESSAGE = 'A job is still filling this run. Try again when that job finishes.'

type RunTx = Parameters<Parameters<typeof db.transaction>[0]>[0]

/**
 * BUG-272, BUG-365: the id of a `bulk_add_to_run` job queued or running on the run (other than `exceptJobId`), or
 * null. Adds (assertCanAddToRun), Delete (recycleRun) and Purge (purgeRunNow, enqueueRunPurge) all ask this one
 * question, so they can't drift. Pass `client` to read inside a transaction.
 */
export async function findLiveAddToRunJob(
  projectId: string,
  runId: string,
  options?: { exceptJobId?: string; client?: typeof db | RunTx },
): Promise<string | null> {
  const client = options?.client ?? db
  // Only the runId path of each payload: a job's payload can carry up to 125,000 case ids.
  const [job] = await client
    .select({ id: bulkJobs.id })
    .from(bulkJobs)
    .where(
      and(
        eq(bulkJobs.projectId, projectId),
        eq(bulkJobs.jobType, 'bulk_add_to_run'),
        inArray(bulkJobs.status, [...ACTIVE_JOB_STATUSES]),
        eq(jsonText(bulkJobs.payload, '$.runId'), runId),
        ...(options?.exceptJobId ? [ne(bulkJobs.id, options.exceptJobId)] : []),
      ),
    )
    .limit(1)
  return job?.id ?? null
}

// ---------------------------------------------------------------------------
// Phase 2 helpers (inside transaction)
// ---------------------------------------------------------------------------

/**
 * Atomically generate and reserve the next run_ref for a project.
 * Uses a SELECT FOR UPDATE on the ref_counters helper table.
 *
 * Returns the ref string, e.g. 'RUN-0042'.
 *
 * IMPORTANT: Must be called inside a db.transaction() callback.
 * The ref_counters table must exist (added in first migration, not in the
 * main 20-table schema).
 *
 * Concurrency: the FOR UPDATE lock ensures serially-unique refs under
 * concurrent transactions. The lock is released on COMMIT or ROLLBACK.
 */
async function generateRunRef(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  projectId: string,
): Promise<string> {
  // 1. Ensure the counter row exists for this project.
  //    ON DUPLICATE KEY UPDATE next_value = next_value + 0 is a no-op if the
  //    row already exists — it just ensures the row is present without changing
  //    it, so the subsequent FOR UPDATE can lock it.
  await tx.execute(sql`
    INSERT INTO ref_counters (project_id, entity_type, next_value)
    VALUES (${projectId}, 'run', 1)
    ON DUPLICATE KEY UPDATE next_value = next_value + 0
  `)

  // 2. Acquire an exclusive lock on the counter row and read the current value.
  //    Any concurrent transaction hitting this step will block here until
  //    this transaction commits or rolls back.
  const counterResult = await tx.execute(sql`
    SELECT next_value
    FROM ref_counters
    WHERE project_id = ${projectId} AND entity_type = 'run'
    FOR UPDATE
  `)

  const rows = counterResult[0] as unknown as Array<{ next_value: number }>
  const counterRow = rows[0]

  if (!counterRow) {
    // Should be impossible after the IODKU above, but guard anyway.
    throw new RunCreationError(
      'Failed to initialise ref counter — counter row missing.',
      'REF_COUNTER_TIMEOUT',
    )
  }

  const currentRef = counterRow.next_value

  // 3. Increment the counter for the next caller.
  await tx.execute(sql`
    UPDATE ref_counters
    SET next_value = next_value + 1
    WHERE project_id = ${projectId} AND entity_type = 'run'
  `)

  return `RUN-${String(currentRef).padStart(4, '0')}`
}

/**
 * Build the test_run_cases row array from the ordered case list.
 * All snapshot fields are copied from the live case data.
 * Result fields are pre-populated as 'not_run'.
 */
function buildRunCaseRows(
  newRunId: string,
  orderedCases: CaseWithFolder[],
  /** large-project-pickers task-05 (BUG-192): a re-run's Keep assignees, by case id. */
  assigneeByCase?: Map<string, string | null>,
): NewTestRunCase[] {
  return orderedCases.map((c, index) => ({
    id: createId(),
    testRunId: newRunId,
    testCaseId: c.id,

    // ── SNAPSHOT (immutable after this point) ──────────────────────────
    snapshotCaseRef: c.caseRef,
    snapshotTitle: c.title,
    snapshotPreconditions: c.preconditions ?? null,
    snapshotDescription: c.description ?? null,
    // WI-135: a Text case's template and its two blocks, snapshotted once like the rest.
    snapshotTemplate: c.template,
    snapshotStepsText: c.template === 'text' ? (c.stepsText ?? null) : null,
    snapshotExpectedResultText: c.template === 'text' ? (c.expectedResultText ?? null) : null,
    snapshotPriority: c.priority,
    snapshotType: c.type,
    snapshotFolderName: c.folderName ?? null,
    snapshotTags: (c.tags as string[]) ?? [],

    // ── ASSIGNMENT ──────────────────────────────────────────────────────
    assignedTo: assigneeByCase?.has(c.id) ? (assigneeByCase.get(c.id) ?? null) : (c.assignedTo ?? null),

    // ── RESULT (pre-populated; updated by ExecutionService later) ───────
    status: 'not_run' as const,
    comment: null,
    executedBy: null,
    executedAt: null,

    // ── ORDERING ────────────────────────────────────────────────────────
    // Plan position is preserved as the initial run ordering.
    // The execution case list further sorts by snapshot_priority at query time.
    position: index,
  }))
}

/**
 * Build the run_case_step_snapshots row array from the steps grouped by case.
 * Steps are never mutated. originalStepId links back to the live step row
 * (ON DELETE SET NULL — the snapshot remains even if the live step is deleted).
 */
function buildStepSnapshotRows(
  orderedCases: CaseWithFolder[],
  runCaseIdMap: Map<string, string>,
  stepsByCase: Map<string, StepRow[]>,
): NewRunCaseStepSnapshot[] {
  const rows: NewRunCaseStepSnapshot[] = []

  for (const c of orderedCases) {
    const runCaseId = runCaseIdMap.get(c.id)
    if (!runCaseId) continue // should never happen

    // WI-135: a Text case has no step rows (TestCaseService's template rule, TEMPLATE_MISMATCH), so it
    // gets no step snapshots, even if a stray step row existed: its content is the run case's text.
    const steps = c.template === 'text' ? [] : (stepsByCase.get(c.id) ?? [])
    for (const step of steps) {
      rows.push({
        id: createId(),
        testRunCaseId: runCaseId,
        originalStepId: step.id,
        position: step.position,
        action: step.action,
        expectedResult: step.expectedResult ?? null,
        // No updatedAt — this table is intentionally immutable.
      })
    }
  }

  return rows
}

/**
 * Build the audit_log row for run creation.
 * This row is inserted inside the transaction — it rolls back if the
 * run creation fails.
 */
/**
 * Most case refs one `run.created` row keeps in `metadata.selectedCaseRefs`
 * (BUG-215): every ref of a 125,000-case run was about 1.5 MB and broke the
 * audit queries' sort. `newValue.caseCount` carries the total.
 */
const RUN_CREATED_MAX_CASE_REFS = 200

function buildAuditRow(
  newRunId: string,
  runRef: string,
  projectId: string,
  actorId: string,
  plan: PlanRow | null,
  resolvedTitle: string,
  resolvedEnvironment: string | null,
  selectedCaseRefs: string[],
  totalStepCount: number,
  assigneeIds: string[],
  isPartialSelection: boolean,
  importMarker: { importSupplied: string[]; externalSource?: string; externalId?: string } | null = null,
): NewAuditLog {
  const metadata = {
    planRef: plan?.planRef ?? null,
    planTitle: plan?.title ?? null,
    isPartialSelection,
    selectedCaseRefs: selectedCaseRefs.slice(0, RUN_CREATED_MAX_CASE_REFS),
    ...(selectedCaseRefs.length > RUN_CREATED_MAX_CASE_REFS ? { selectedCaseRefsTruncated: true } : {}),
  }
  return {
    id: createId(),
    projectId,
    entityType: 'test_run',
    entityId: newRunId,
    action: 'run.created',
    actorId,
    oldValue: null,
    newValue: {
      runRef,
      title: resolvedTitle,
      testPlanId: plan?.id ?? null,
      environment: resolvedEnvironment,
      caseCount: selectedCaseRefs.length,
      stepCount: totalStepCount,
      assigneeIds,
      status: 'active',
    },
    metadata: importMarker ? importAuditMetadata(metadata, importMarker) : metadata,
  }
}

// ---------------------------------------------------------------------------
// Phase 3 helpers (post-commit, fire-and-forget)
// ---------------------------------------------------------------------------

/**
 * Fetch denormalised fields and write the run document to OpenSearch.
 * Updates test_runs.indexed_at on success.
 * Does NOT throw — failures are logged and the run remains unindexed
 * (indexed_at stays NULL, which flags it for the sync job in Phase 2).
 */
async function indexRunDocument(
  runId: string,
  runRef: string,
  title: string,
  environment: string | null,
  projectId: string,
  testPlanId: string | null,
  planTitle: string | null,
  planRef: string | null,
  createdBy: string,
): Promise<void> {
  // Resolve denormalised names for the document.
  const [projectRow] = testPlanId
    ? await db
        .select({ name: testPlans.title })
        .from(testPlans)
        .where(eq(testPlans.id, testPlanId))
        .limit(1)
    : [undefined]

  const [projectMeta] = await db
    .select({ name: users.name })
    .from(users)
    .where(eq(users.id, createdBy))
    .limit(1)

  const doc = {
    id: runId,
    run_ref: runRef,
    title,
    status: 'active',
    environment: environment ?? null,
    project_id: projectId,
    plan_title: planTitle ?? '',
    plan_ref: planRef ?? '',
    created_by_name: projectMeta?.name ?? '',
    updated_at: new Date().toISOString(),
  }

  await opensearchClient.index({
    index: 'testlane_test_runs',
    id: runId,
    body: doc,
    refresh: false, // eventual consistency is fine for search
  })

  // Mark the run as indexed. Bookkeeping, not an edit: `updated_at` stays as it is (WI-94).
  await db
    .update(testRuns)
    .set({ indexedAt: new Date(), updatedAt: sql`${testRuns.updatedAt}` })
    .where(eq(testRuns.id, runId))
}

/**
 * Upsert a recent_views entry for the creating user.
 * Enforces a maximum of 15 rows per user by deleting the oldest entries.
 */
async function upsertRecentView(
  userId: string,
  entityId: string,
  projectId: string,
  displayTitle: string,
): Promise<void> {
  await db
    .insert(recentViews)
    .values({
      id: createId(),
      userId,
      entityType: 'test_run',
      entityId,
      projectId,
      displayTitle,
    })
    .onDuplicateKeyUpdate({
      set: {
        displayTitle,
        viewedAt: new Date(),
      },
    })

  // Enforce 15-row maximum per user.
  const stale = await db
    .select({ id: recentViews.id })
    .from(recentViews)
    .where(eq(recentViews.userId, userId))
    .orderBy(desc(recentViews.viewedAt))
    .offset(15)
    .limit(100) // reasonable upper bound on stale rows to delete

  if (stale.length > 0) {
    await db
      .delete(recentViews)
      .where(
        inArray(
          recentViews.id,
          stale.map((r) => r.id),
        ),
      )
  }
}

// ---------------------------------------------------------------------------
// Local type aliases (not exported — internal to this service)
// ---------------------------------------------------------------------------

type PlanRow = {
  id: string
  planRef: string
  title: string
  status: 'draft' | 'active' | 'archived'
  environment: string | null
  projectId: string
}

type CaseWithFolder = {
  id: string
  caseRef: string
  title: string
  priority: 'critical' | 'high' | 'medium' | 'low'
  type: 'functional' | 'smoke' | 'regression' | 'integration' | 'security'
  preconditions: string | null
  description: string | null
  template: CaseTemplate
  stepsText: string | null
  expectedResultText: string | null
  automationStatus: 'manual' | 'automated' | 'semi_automated'
  tags: unknown // JSON — typed as string[] in practice
  assignedTo: string | null
  folderId: string | null
  folderName: string | null
}

type StepRow = {
  id: string
  testCaseId: string
  position: number
  action: string
  expectedResult: string | null
}

// ---------------------------------------------------------------------------
// Large runs (F1): built in bounded chunks, hidden until the last one commits
// ---------------------------------------------------------------------------

/**
 * Hooks a `run_create` / `run_duplicate` job passes to createRun so a large run
 * survives a retry: the job records the run id before anything is written,
 * and a retry continues that run instead of creating a second one.
 */
export interface CreateRunJobHooks {
  /** The run a previous attempt of this job started (from its progressPayload). */
  resumeRunId?: string | null
  /** Called with the new run's id before its row is written. */
  onRunStarted?: (runId: string) => Promise<void>
  /** Called after each committed chunk of cases. */
  onChunk?: (done: number, total: number) => Promise<void>
}

/**
 * Throws CASES_UNAVAILABLE unless every id is a live (non-archived) case of
 * the project. Chunked, so it binds at most MAX_IN_LIST ids per statement.
 */
async function assertCasesAvailable(projectId: string, caseIds: string[]): Promise<void> {
  const found = new Set(
    (
      await selectInChunks(caseIds, (part) =>
        db
          .select({ id: testCases.id })
          .from(testCases)
          .where(
            and(
              inArray(testCases.id, part),
              eq(testCases.projectId, projectId),
              eq(testCases.isArchived, false),
            ),
          ),
      )
    ).map((row) => row.id),
  )
  if (found.size === caseIds.length) return
  const missingRefs = caseIds.filter((id) => !found.has(id))
  throw new RunCreationError(
    `${missingRefs.length} case(s) are archived or not found: ${missingRefs.join(', ')}`,
    'CASES_UNAVAILABLE',
  )
}

/**
 * Load at most MAX_IN_LIST cases (with folder names) and their steps, the
 * cases in the order of `caseIds`.
 */
async function loadRunCaseChunk(
  projectId: string,
  caseIds: string[],
): Promise<{ cases: CaseWithFolder[]; stepsByCase: Map<string, StepRow[]> }> {
  if (caseIds.length === 0) return { cases: [], stepsByCase: new Map() }
  const rows = await db
    .select({
      id: testCases.id,
      caseRef: testCases.caseRef,
      title: testCases.title,
      priority: testCases.priority,
      type: testCases.type,
      preconditions: testCases.preconditions,
      description: testCases.description,
      template: testCases.template,
      stepsText: testCases.stepsText,
      expectedResultText: testCases.expectedResultText,
      automationStatus: testCases.automationStatus,
      tags: testCases.tags,
      assignedTo: testCases.assignedTo,
      folderId: testCases.folderId,
      folderName: folders.name,
    })
    .from(testCases)
    .leftJoin(folders, eq(testCases.folderId, folders.id))
    .where(
      and(
        inArray(testCases.id, caseIds),
        eq(testCases.projectId, projectId),
        eq(testCases.isArchived, false),
      ),
    )
  const order = new Map(caseIds.map((id, i) => [id, i]))
  const cases = (rows as CaseWithFolder[]).sort(
    (a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0),
  )

  const steps: StepRow[] = await db
    .select({
      id: testCaseSteps.id,
      testCaseId: testCaseSteps.testCaseId,
      position: testCaseSteps.position,
      action: testCaseSteps.action,
      expectedResult: testCaseSteps.expectedResult,
    })
    .from(testCaseSteps)
    .where(inArray(testCaseSteps.testCaseId, caseIds))
    .orderBy(testCaseSteps.testCaseId, testCaseSteps.position)
  const stepsByCase = new Map<string, StepRow[]>()
  for (const step of steps) {
    const existing = stepsByCase.get(step.testCaseId)
    if (existing) existing.push(step)
    else stepsByCase.set(step.testCaseId, [step])
  }
  return { cases, stepsByCase }
}

/**
 * Insert one ordered slice of a run's cases: run-cases from `startPosition`,
 * their 'created' events and step snapshots, then refresh last results.
 * Returns how many step snapshots it wrote.
 */
async function insertRunCaseSlice(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  runId: string,
  orderedCases: CaseWithFolder[],
  stepsByCase: Map<string, StepRow[]>,
  startPosition: number,
  createdBy: string,
  spawnedAt: Date,
  assigneeByCase?: Map<string, string | null>,
): Promise<number> {
  const runCaseRows = buildRunCaseRows(runId, orderedCases, assigneeByCase).map((row, i) => ({
    ...row,
    position: startPosition + i,
  }))

  // Insert in chunks of 100 to avoid max_allowed_packet limits.
  // Each chunk is a single multi-row INSERT.
  for (const chunk of chunkArray(runCaseRows, INSERT_CHUNK)) {
    await tx.insert(testRunCases).values(chunk)
  }

  // Build the testCaseId → testRunCaseId map for step snapshot inserts.
  const runCaseIdMap = new Map<string, string>(
    runCaseRows.map((r) => [r.testCaseId as string, r.id as string]),
  )

  // Append-only transition log (new-tables candidate, Phase B). One
  // 'created' event per run case at spawn, mirroring the local prototype's
  // ADD_CASES_TO_RUN log entries (from/to = 'not_run'). Result transitions
  // are appended later by ExecutionService.updateCaseResult().
  const runCaseEventRows: NewRunCaseEvent[] = runCaseRows.map((rc) => ({
    id: createId(),
    testRunCaseId: rc.id as string,
    actorId: createdBy,
    event: 'created' as const,
    fromStatus: 'not_run' as const,
    toStatus: 'not_run' as const,
    at: spawnedAt,
  }))
  for (const chunk of chunkArray(runCaseEventRows, INSERT_CHUNK)) {
    await tx.insert(runCaseEvents).values(chunk)
  }

  // NOTE: run_step_results are NOT created here. They are created lazily
  // by ExecutionService.updateStepResult() on first interaction.
  const stepSnapshotRows = buildStepSnapshotRows(orderedCases, runCaseIdMap, stepsByCase)
  for (const chunk of chunkArray(stepSnapshotRows, INSERT_CHUNK)) {
    await tx.insert(runCaseStepSnapshots).values(chunk)
  }

  await recomputeLastResults(
    tx,
    runCaseRows.map((row) => row.testCaseId as string),
  )
  return stepSnapshotRows.length
}

/**
 * A large run while it is being built: archived and in the recycle bin, so
 * the run list, Archived view, dashboard and reports leave it out, and the
 * Recycle Bin leaves it out while its job is unfinished (listRunsInRecycleBin).
 * The marker is the three fields together: status `archived`, `recycledAt` set
 * (written beside this constant) and `recycledBy` null. A person's recycle
 * always sets `recycledBy`, so a run someone archived and recycled is never
 * taken for one still being built (F1/FU-1).
 */
const BUILDING_RUN = { status: 'archived' as const, recycledBy: null }

function isBuildingRun(row: { status: string; recycledAt: Date | null; recycledBy: string | null }): boolean {
  return row.status === 'archived' && row.recycledAt !== null && row.recycledBy === null
}

/**
 * Delete a large run that never finished building (a job that failed for
 * good). A no-op unless the run is still in its building state.
 */
export async function discardPartialRun(projectId: string, runId: string): Promise<boolean> {
  const [run] = await db
    .select({ id: testRuns.id, status: testRuns.status, recycledAt: testRuns.recycledAt, recycledBy: testRuns.recycledBy })
    .from(testRuns)
    .where(and(eq(testRuns.id, runId), eq(testRuns.projectId, projectId)))
    .limit(1)
  if (!run || !isBuildingRun(run)) return false
  // Snapshots, events and step results cascade with their run-case.
  await drainInPages(
    async (size) =>
      (
        await db
          .select({ id: testRunCases.id })
          .from(testRunCases)
          .where(eq(testRunCases.testRunId, runId))
          .limit(size)
      ).map((row) => row.id),
    async (page) => {
      await db.delete(testRunCases).where(inArray(testRunCases.id, page))
    },
  )
  await db.delete(runAssignees).where(eq(runAssignees.testRunId, runId))
  await db.delete(testRuns).where(eq(testRuns.id, runId))
  logger.info('[TestRunService] discarded a partly built run', { projectId, runId })
  return true
}

// ---------------------------------------------------------------------------
// WI-90: runs found by their import id
// ---------------------------------------------------------------------------

/**
 * The project's run with this import id as a CreateRunResult, or null. Recycled and still-building runs
 * included (the unique index covers them): a re-send before a run_create job finishes gets the run as it stands.
 */
async function loadRunByExternalRef(projectId: string, ref: ExternalRef): Promise<CreateRunResult | null> {
  const [run] = await db
    .select({
      id: testRuns.id,
      runRef: testRuns.runRef,
      title: testRuns.title,
      status: testRuns.status,
      environment: testRuns.environment,
      createdAt: testRuns.createdAt,
      testPlanId: testRuns.testPlanId,
      projectId: testRuns.projectId,
      parentRunId: testRuns.parentRunId,
      externalSource: testRuns.externalSource,
      externalId: testRuns.externalId,
    })
    .from(testRuns)
    .where(and(eq(testRuns.projectId, projectId), eq(testRuns.externalSource, ref.externalSource), eq(testRuns.externalId, ref.externalId)))
    .limit(1)
  if (!run) return null
  const [cases] = await db
    .select({ n: sql<number>`COUNT(*)` })
    .from(testRunCases)
    .where(eq(testRunCases.testRunId, run.id))
  const [steps] = await db
    .select({ n: sql<number>`COUNT(*)` })
    .from(runCaseStepSnapshots)
    .innerJoin(testRunCases, eq(testRunCases.id, runCaseStepSnapshots.testRunCaseId))
    .where(eq(testRunCases.testRunId, run.id))
  return { ...run, caseCount: Number(cases?.n ?? 0), stepCount: Number(steps?.n ?? 0) }
}

/**
 * For `POST /api/runs` before it decides between a sync create and a run_create job: the run already made
 * with this import id, or null. Checks the spawn and import permissions first.
 */
export async function findRunByExternalRef(input: {
  actorId: string
  projectId: string
  ref: ExternalRef
}): Promise<CreateRunResult | null> {
  await assertSpawnAccess(input.actorId, input.projectId)
  await assertImportWrite(input.actorId)
  return loadRunByExternalRef(input.projectId, input.ref)
}

/**
 * WI-94: a run create's import-only fields (author, dates, external IDs), checked: the import permission when any
 * is sent, the 5-minute date rule, the author in the org. The one check createRun makes, and the one
 * `POST /api/runs` makes before its external-ID lookup and before queuing a run_create job (the drain checks
 * again). Returns what createRun writes.
 */
export async function assertRunImportFields(
  actorId: string,
  input: Pick<CreateRunInput, 'authorId' | 'createdAt' | 'updatedAt' | 'externalSource' | 'externalId'>,
): Promise<{ importSupplied: string[]; importDates: { createdAt?: Date; updatedAt?: Date } }> {
  const importSupplied = suppliedImportFields(input, ['authorId', 'createdAt', 'updatedAt', 'externalSource', 'externalId'])
  if (importSupplied.length > 0) await assertImportWrite(actorId)
  const importDates = readImportDates(input)
  if (input.authorId !== undefined) await assertUsersInActorOrg(actorId, [input.authorId])
  return { importSupplied, importDates }
}

/**
 * WI-100: a run's milestone must be one of its project's (an id from elsewhere is 404, never a silent null).
 * N-WI-21 task-02: and open (409 MILESTONE_CLOSED), unless `allowClosed` (the automation ingest, which drops a closed
 * milestone instead of refusing the post). createRun checks it, and `POST /api/runs` before queuing a run_create job;
 * createRun checks the closed state again under a shared lock where it writes the run.
 */
export async function assertRunMilestone(
  projectId: string,
  milestoneId: string | null | undefined,
  options: { allowClosed?: boolean } = {},
): Promise<void> {
  if (!(await milestoneInProject(projectId, milestoneId))) {
    throw new RunCreationError(`Milestone not found: ${milestoneId}`, 'MILESTONE_NOT_FOUND')
  }
  if (!options.allowClosed && (await isMilestoneClosed(milestoneId))) {
    throw new RunCreationError(MILESTONE_CLOSED_MESSAGE, 'MILESTONE_CLOSED')
  }
}

/** N-WI-21 task-02: inside the transaction that writes a new run, its milestone must still be open. */
async function assertNewRunMilestoneOpen(tx: RunTx, milestoneId: string | null | undefined): Promise<void> {
  if (!milestoneId) return
  if ((await closedMilestonesForShare(tx, [milestoneId])).size > 0) {
    throw new RunCreationError(MILESTONE_CLOSED_MESSAGE, 'MILESTONE_CLOSED')
  }
}

// ---------------------------------------------------------------------------
// createRun — main exported function
// ---------------------------------------------------------------------------

/**
 * Spawn a new test run from a test plan.
 *
 * This is the most complex write operation in Testlane. It runs in three phases:
 *
 * PHASE 1 — Pre-validation (reads only, no transaction):
 *   RBAC check, plan load, case resolution, case + step load, assignee check.
 *   Fails fast with a typed RunCreationError before touching any write path.
 *
 * PHASE 2 — Writes (all-or-nothing as far as anyone can see):
 *   ref_counter → test_runs → test_run_cases → run_case_step_snapshots
 *   → run_assignees → audit_log
 *   Up to MAX_IN_LIST cases: one transaction. Larger runs (F1): bounded
 *   transactions on a run that stays hidden until the last one commits; a
 *   job retry continues it and a job that fails for good discards it.
 *
 * PHASE 3 — Post-commit (non-atomic, fire-and-forget):
 *   OpenSearch indexing + recent_views upsert.
 *   Failures are logged. The run is committed to MySQL regardless.
 */
export async function createRun(
  input: CreateRunInput,
  hooks?: CreateRunJobHooks,
): Promise<CreateRunResult & ExistingFlag> {
  const {
    projectId,
    testPlanId,
    createdBy,
    assigneeIds = [],
    caseIds,
    folderId,
  } = input
  // large-project-pickers task-05: a re-run's lineage is its source run.
  const parentRunId = input.rerun?.sourceRunId ?? input.parentRunId

  // ══════════════════════════════════════════════════════════════════════════
  // PHASE 1 — PRE-VALIDATION
  // All reads. No DB writes. No transaction.
  // Failures throw RunCreationError with no side effects.
  // ══════════════════════════════════════════════════════════════════════════

  // ── 1a. RBAC ──────────────────────────────────────────────────────────────

  await assertSpawnAccess(createdBy, projectId)

  const externalRef = readExternalRef(input) ?? input.automationRef ?? null
  // WI-94: an import's original author and dates. Checked again on a job retry (the payload carries them).
  const { importSupplied, importDates } = await assertRunImportFields(createdBy, input)
  const author = input.authorId ?? createdBy
  const spawnedAt = importDates.createdAt ?? new Date()
  const importMarker = importSupplied.length > 0 ? { importSupplied, ...(externalRef ?? {}) } : null

  // WI-90: a re-sent create with the same import id returns the run it made. Not on a job retry
  // (resumeRunId): that continues its own run and must not find it as existing.
  if (externalRef) {
    if (!hooks?.resumeRunId) {
      const found = await loadRunByExternalRef(projectId, externalRef)
      if (found) return { ...found, existing: true }
    }
  }

  if (parentRunId) {
    const [parent] = await db
      .select({ id: testRuns.id })
      .from(testRuns)
      .where(and(eq(testRuns.id, parentRunId), eq(testRuns.projectId, projectId)))
      .limit(1)
    if (!parent) {
      throw new RunCreationError('Parent run not found.', 'CASES_UNAVAILABLE')
    }
  }

  await assertRunMilestone(projectId, input.milestoneId)

  // ── 1b. Load and validate test plan (skipped for ad-hoc runs) ────────────
  // Ad-hoc runs: `testPlanId` is optional. Without a plan the run snapshots
  // live cases — from explicit `caseIds`, or a `folderId` subtree, or every
  // non-archived case in the project when both are omitted.

  let plan: PlanRow | null = null
  let selectedCaseIds: string[]
  let wasPartialSelection = false
  let rerunAssignees: Map<string, string | null> | undefined

  if (testPlanId) {
    const [planRow] = await db
      .select({
        id: testPlans.id,
        planRef: testPlans.planRef,
        title: testPlans.title,
        status: testPlans.status,
        environment: testPlans.environment,
        projectId: testPlans.projectId,
        recycledAt: testPlans.recycledAt,
        recycledBy: testPlans.recycledBy,
      })
      .from(testPlans)
      .where(
        and(eq(testPlans.id, testPlanId), eq(testPlans.projectId, projectId)),
      )
      .limit(1)

    if (!planRow) {
      throw new RunCreationError(
        `Test plan not found: ${testPlanId}`,
        'PLAN_NOT_FOUND',
      )
    }

    // F1/FU-1: a plan still being built answers PLAN_BUILDING, before PLAN_ARCHIVED (it is archived while hidden);
    // then a plan a plan_set_cases job is changing answers JOB_IN_PROGRESS.
    await assertPlanWritable(planRow)

    if (planRow.status === 'archived') {
      throw new RunCreationError(
        `Cannot spawn a run from an archived plan: ${planRow.planRef}`,
        'PLAN_ARCHIVED',
      )
    }

    // Note: 'draft' plans CAN spawn runs. The plan status is not
    // automatically promoted by this operation.
    plan = planRow

    // ── 1c. Load plan case list and resolve selected cases ─────────────────

    const planCaseRows = await db
      .select({
        testCaseId: testPlanCases.testCaseId,
        position: testPlanCases.position,
      })
      .from(testPlanCases)
      .where(eq(testPlanCases.testPlanId, testPlanId))
      .orderBy(testPlanCases.position)

    if (planCaseRows.length === 0) {
      throw new RunCreationError(
        `Test plan has no cases linked: ${planRow.planRef}`,
        'PLAN_EMPTY',
      )
    }

    const allPlanCaseIds = planCaseRows.map((r) => r.testCaseId)

    if (caseIds && caseIds.length > 0) {
      wasPartialSelection = caseIds.length < allPlanCaseIds.length
      // Validate every requested case ID is actually in the plan.
      const planCaseSet = new Set(allPlanCaseIds)
      const invalidIds = caseIds.filter((id) => !planCaseSet.has(id))
      if (invalidIds.length > 0) {
        throw new RunCreationError(
          `Case IDs not in plan ${planRow.planRef}: ${invalidIds.join(', ')}`,
          'CASES_NOT_IN_PLAN',
        )
      }
      selectedCaseIds = caseIds
    } else {
      // Include all plan cases.
      selectedCaseIds = allPlanCaseIds
    }
  } else if (input.rerun) {
    // large-project-pickers task-05: the source run's members, resolved here (and again on a job retry).
    const resolved = await resolveRerun(projectId, input.rerun)
    if (resolved.caseIds.length === 0) {
      throw new RunCreationError('No available cases in the source run match this re-run.', 'PLAN_EMPTY')
    }
    selectedCaseIds = resolved.caseIds
    if (input.rerun.keepAssignees) rerunAssignees = resolved.assigneeByCase
  } else {
    // Ad-hoc run — explicit ids (including `[]` for a genuinely empty run),
    // else the folder subtree, else the whole project. Omitting `caseIds` is
    // what resolves "all cases"; an empty array must not be treated as omit.
    if (caseIds) {
      selectedCaseIds = caseIds
    } else {
      selectedCaseIds = await listActiveCaseIds(projectId, folderId)
      if (selectedCaseIds.length === 0) {
        throw new RunCreationError(
          folderId
            ? 'No test cases in the selected folder.'
            : 'An ad-hoc run requires at least one test case in the project.',
          'PLAN_EMPTY',
        )
      }
    }
  }

  // Required custom fields must be filled before a case enters a run.
  // Quick Create spec (Riley, 2026-09-17 / BUG-52): a case may sit unfilled in
  // the project or a plan, but createRun (both spawning from a plan and
  // ad-hoc/direct creation) must refuse to include any case with unfilled
  // required custom fields. Read-only; safe to run before the transaction.
  // VF-40 (D4): an automated run takes its machine-created cases without it.
  if (!input.automation) await validateRequiredFieldsForCases(projectId, selectedCaseIds)

  // ── 1d. Check every selected case is live ───────────────────────────────
  // Chunked: a whole project can be 125,000 ids (F1). Rows and steps are
  // loaded per chunk below, so memory stays bounded.

  if (selectedCaseIds.length > 0) {
    await assertCasesAvailable(projectId, selectedCaseIds)
  }

  // ── 1e. Validate assignees ────────────────────────────────────────────────

  if (assigneeIds.length > 0) {
    const validUsers = await activeAssignableUsers(projectId, assigneeIds)

    if (validUsers.length !== assigneeIds.length) {
      const foundIds = new Set(validUsers.map((u) => u.id))
      const invalidIds = assigneeIds.filter((id) => !foundIds.has(id))
      throw new RunCreationError(
        `Invalid or inactive assignees: ${invalidIds.join(', ')}`,
        'INVALID_ASSIGNEES',
      )
    }
  }

  // ── Resolve run title and environment ─────────────────────────────────────

  const resolvedTitle =
    input.name?.trim() ||
    (plan
      ? `${plan.title} — ${formatRunDate(spawnedAt)}`
      : `Ad-hoc run — ${formatRunDate(spawnedAt)}`)

  const resolvedEnvironment: string | null =
    input.environment?.trim() || plan?.environment || null

  const resolvedDescription: string | null = input.description?.trim() || null

  const runRow = (id: string, runRef: string) => ({
    id,
    runRef,
    projectId,
    testPlanId: testPlanId ?? null,
    milestoneId: input.milestoneId ?? null,
    title: resolvedTitle,
    description: resolvedDescription,
    status: 'active' as const,
    environment: resolvedEnvironment,
    createdBy: author,
    parentRunId: parentRunId ?? null,
    ...(input.automation
      ? { isAutomated: true, automationSource: input.automation.source, automationFields: input.automation.fields }
      : {}),
    ...importDates,
    ...(externalRef ?? {}),
    // sealedAt, sealedBy: null (not sealed)
    // indexedAt: null (set after OpenSearch write in Phase 3)
  })
  const assigneeRows = (runId: string): NewRunAssignee[] =>
    assigneeIds.map((userId) => ({
      id: createId(),
      testRunId: runId,
      userId,
      assignedBy: createdBy,
      // assignedAt: defaultNow() via schema
    }))

  // ══════════════════════════════════════════════════════════════════════════
  // PHASE 2 — WRITES
  // Up to MAX_IN_LIST cases (and no job hooks): one transaction, all or
  // nothing, as before. Larger runs (F1): bounded transactions. The run is
  // written hidden (BUILDING_RUN), each chunk of cases commits on its own, and
  // the last transaction shows it and writes the audit row. A job retry
  // continues the same run; a job that fails for good discards it
  // (discardPartialRun), so no partial run is ever visible.
  // ══════════════════════════════════════════════════════════════════════════

  let newRunId: string
  let transactionResult: {
    runRef: string
    caseCount: number
    stepCount: number
  }

  try {
    if (selectedCaseIds.length <= MAX_IN_LIST && !hooks) {
      newRunId = createId()
      const runId = newRunId
      const { cases: orderedCases, stepsByCase } = await loadRunCaseChunk(projectId, selectedCaseIds)
      if (orderedCases.length !== selectedCaseIds.length) {
        throw new RunCreationError(
          `${selectedCaseIds.length - orderedCases.length} case(s) were archived or removed while the run was being created.`,
          'CASES_UNAVAILABLE',
        )
      }
      transactionResult = await db.transaction(async (tx) => {
        await assertNewRunMilestoneOpen(tx, input.milestoneId)
        const runRef = await generateRunRef(tx, projectId)
        await tx.insert(testRuns).values(runRow(runId, runRef))
        const stepCount = await insertRunCaseSlice(tx, runId, orderedCases, stepsByCase, 0, author, spawnedAt, rerunAssignees)
        if (assigneeIds.length > 0) await tx.insert(runAssignees).values(assigneeRows(runId))
        // This row is part of the transaction. If the run creation fails,
        // this audit event also rolls back.
        await tx.insert(auditLog).values(
          buildAuditRow(
            runId,
            runRef,
            projectId,
            createdBy,
            plan,
            resolvedTitle,
            resolvedEnvironment,
            orderedCases.map((c) => c.caseRef),
            stepCount,
            assigneeIds,
            wasPartialSelection,
            importMarker,
          ),
        )
        return { runRef, caseCount: orderedCases.length, stepCount }
      })
    } else {
      // Continue the run a previous attempt started: still building, or
      // already shown (the attempt died after its last commit).
      let runRef: string | null = null
      let resumed = false
      let finished = false
      if (hooks?.resumeRunId) {
        const [existing] = await db
          .select({
            id: testRuns.id,
            runRef: testRuns.runRef,
            status: testRuns.status,
            recycledAt: testRuns.recycledAt,
            recycledBy: testRuns.recycledBy,
          })
          .from(testRuns)
          .where(and(eq(testRuns.id, hooks.resumeRunId), eq(testRuns.projectId, projectId)))
          .limit(1)
        if (existing) {
          runRef = existing.runRef
          resumed = true
          finished = !isBuildingRun(existing)
        }
      }
      newRunId = hooks?.resumeRunId ?? createId()
      const runId = newRunId
      if (!resumed) {
        // Recorded before anything is written, so a retry finds this run.
        await hooks?.onRunStarted?.(runId)
        runRef = await db.transaction(async (tx) => {
          await assertNewRunMilestoneOpen(tx, input.milestoneId)
          const ref = await generateRunRef(tx, projectId)
          // Now, not an imported createdAt: the building row's recycle date is only a marker (isBuildingRun).
          await tx.insert(testRuns).values({ ...runRow(runId, ref), ...BUILDING_RUN, recycledAt: new Date() })
          if (assigneeIds.length > 0) await tx.insert(runAssignees).values(assigneeRows(runId))
          return ref
        })
      }

      try {
        // Cases already in the run (a retry) are skipped; positions continue.
        const done = new Set(
          (
            await db
              .select({ testCaseId: testRunCases.testCaseId })
              .from(testRunCases)
              .where(eq(testRunCases.testRunId, runId))
          ).map((row) => row.testCaseId),
        )
        const remaining = finished
          ? []
          : done.size === 0
            ? selectedCaseIds
            : selectedCaseIds.filter((id) => !done.has(id))
        let position = done.size
        await forEachChunk(remaining, async (part) => {
          const { cases: orderedCases, stepsByCase } = await loadRunCaseChunk(projectId, part)
          if (orderedCases.length !== part.length) {
            throw new RunCreationError(
              `${part.length - orderedCases.length} case(s) were archived or removed while the run was being created.`,
              'CASES_UNAVAILABLE',
            )
          }
          await db.transaction((tx) =>
            insertRunCaseSlice(tx, runId, orderedCases, stepsByCase, position, author, spawnedAt, rerunAssignees),
          )
          position += orderedCases.length
          await hooks?.onChunk?.(position, selectedCaseIds.length)
        })

        // Show the run, and write its audit row, in one last transaction.
        const [counts] = await db
          .select({ n: sql<number>`COUNT(*)` })
          .from(testRunCases)
          .where(eq(testRunCases.testRunId, runId))
        const [stepCounts] = await db
          .select({ n: sql<number>`COUNT(*)` })
          .from(runCaseStepSnapshots)
          .innerJoin(testRunCases, eq(testRunCases.id, runCaseStepSnapshots.testRunCaseId))
          .where(eq(testRunCases.testRunId, runId))
        const selectedCaseRefs = (
          await db
            .select({ ref: testRunCases.snapshotCaseRef })
            .from(testRunCases)
            .where(eq(testRunCases.testRunId, runId))
            .orderBy(asc(testRunCases.position))
        ).map((row) => row.ref)
        const caseCount = Number(counts?.n ?? 0)
        const stepCount = Number(stepCounts?.n ?? 0)
        const ref = runRef as string
        if (!finished) {
          await db.transaction(async (tx) => {
            await tx
              .update(testRuns)
              // WI-94: an imported run keeps its updatedAt through this write.
              .set({ status: 'active', recycledAt: null, recycledBy: null, ...(importDates.updatedAt ? { updatedAt: importDates.updatedAt } : {}) })
              .where(eq(testRuns.id, runId))
            await tx.insert(auditLog).values(
              buildAuditRow(
                runId,
                ref,
                projectId,
                createdBy,
                plan,
                resolvedTitle,
                resolvedEnvironment,
                selectedCaseRefs,
                stepCount,
                assigneeIds,
                wasPartialSelection,
                importMarker,
              ),
            )
          })
        }
        transactionResult = { runRef: ref, caseCount, stepCount }
      } catch (err) {
        // Without a job there is no retry to continue the run: remove it now.
        if (!hooks) {
          await discardPartialRun(projectId, runId).catch((discardErr: unknown) =>
            logger.error('[TestRunService] could not discard a partly built run', {
              runId,
              error: discardErr instanceof Error ? discardErr.message : String(discardErr),
            }),
          )
        }
        throw err
      }
    }
  } catch (err: unknown) {
    if (err instanceof RunCreationError) throw err
    // Distinguish known MySQL error codes from unexpected failures.
    if (isLockTimeoutError(err)) {
      throw new RunCreationError(
        'Timed out acquiring the run reference counter lock. Try again.',
        'REF_COUNTER_TIMEOUT',
      )
    }

    // WI-90: a concurrent create with the same import id won the race; return its run, not a ref conflict.
    if (externalRef && isDuplicateKeyOn(err, 'run_project_external_unique')) {
      const found = await loadRunByExternalRef(projectId, externalRef)
      if (found) return { ...found, existing: true }
    }

    if (isDuplicateKeyError(err)) {
      // Extremely unlikely with correct FOR UPDATE locking, but handle it.
      throw new RunCreationError(
        'Duplicate run reference conflict. Try again.',
        'DUPLICATE_RUN_REF',
      )
    }

    // Re-throw unknown errors as TRANSACTION_FAILED so the caller can
    // distinguish DB failures from business logic errors.
    const message = err instanceof Error ? err.message : String(err)
    logger.error('[TestRunService] Transaction failed', {
      projectId,
      testPlanId,
      createdBy,
      error: message,
    })

    throw new RunCreationError(
      `Run creation transaction failed: ${message}`,
      'TRANSACTION_FAILED',
    )
  }

  const { runRef, caseCount, stepCount } = transactionResult

  // ══════════════════════════════════════════════════════════════════════════
  // PHASE 3 — POST-COMMIT SIDE EFFECTS
  // Not part of the transaction. Failures are logged but do not affect
  // the committed run. The run is available in MySQL immediately.
  // ══════════════════════════════════════════════════════════════════════════

  // ── 3a. Index run document in OpenSearch ────────────────────────────────
  //
  // Fire-and-forget: if this fails, indexed_at stays NULL on the run row.
  // A background sync job (Phase 2) picks up unindexed runs via:
  //   WHERE indexed_at IS NULL OR updated_at > indexed_at

  indexRunDocument(
    newRunId,
    runRef,
    resolvedTitle,
    resolvedEnvironment,
    projectId,
    testPlanId ?? null,
    plan?.title ?? null,
    plan?.planRef ?? null,
    author,
  ).catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err)
    logger.error('[TestRunService] OpenSearch index failed — run will be retried by sync job', {
      runId: newRunId,
      runRef,
      error: message,
    })
  })

  // ── 3b. Upsert recent_views ────────────────────────────────────────────

  upsertRecentView(
    createdBy,
    newRunId,
    projectId,
    `${runRef} · ${resolvedTitle}`,
  ).catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err)
    logger.error('[TestRunService] recent_views upsert failed', {
      userId: createdBy,
      runId: newRunId,
      error: message,
    })
  })

  // ══════════════════════════════════════════════════════════════════════════
  // Return
  // ══════════════════════════════════════════════════════════════════════════

  return {
    id: newRunId,
    runRef,
    title: resolvedTitle,
    status: 'active',
    caseCount,
    stepCount,
    environment: resolvedEnvironment,
    createdAt: spawnedAt,
    testPlanId: testPlanId ?? null,
    projectId,
    parentRunId: parentRunId ?? null,
    externalSource: externalRef?.externalSource ?? null,
    externalId: externalRef?.externalId ?? null,
  }
}

// ---------------------------------------------------------------------------
// addCasesToRun — RUNS-14: real server-side append to an existing run.
// Reuses createRun's snapshot-expansion helpers (buildRunCaseRows/
// buildStepSnapshotRows) rather than duplicating the case→step-snapshot
// logic inline, so a case added mid-run snapshots identically to one
// included at spawn time.
// ---------------------------------------------------------------------------

export interface AddCasesToRunInput {
  actorId: string
  projectId: string
  runId: string
  caseIds?: string[]
  scope?: CaseBulkScope
  /** large-project-pickers task-02: the case picker's selection (exactly one of caseIds, scope, selection). */
  selection?: CaseSelection
  /** After each committed chunk: cases handled so far (added or skipped) of the total not yet in the run. */
  onChunk?: (done: number, total: number) => Promise<void>
  /** BUG-272: the add-to-run job's own id, so its adds pass the check that refuses other adds while it works. */
  exceptJobId?: string
}

export interface AddCasesToRunResult {
  addedCount: number
  stepCount: number
  /** Case ids that were already in the run — skipped, not an error (idempotent). */
  alreadyPresentCount: number
  /** Cases with an unfilled required custom field: skipped, never added (Riley, 2026-10-02; BUG-52's rule). */
  skippedMissingRequired: { count: number; refs: string[] }
  /** Cases archived or removed between choosing and adding: skipped and counted. */
  skippedUnavailable: number
}

/**
 * WI-12: what Add to run would add, for its confirmation. Same permission, run checks and
 * case resolver as addCasesToRun; cases already in the run are reported as skipped.
 */
export async function previewAddCasesToRun(input: AddCasesToRunInput): Promise<{
  count: number
  skipped: Array<{ reason: string; count: number; sampleCaseRefs: string[] }>
}> {
  const { actorId, projectId, runId } = input
  // large-project-pickers task-01: the shared check, so a run in the bin or still being built is refused too.
  await assertCanAddToRun(actorId, projectId, runId)
  const hasIds = Array.isArray(input.caseIds) && input.caseIds.length > 0
  if (hasIds === (input.scope !== undefined)) {
    throw new RunCreationError('Exactly one of caseIds or scope is required.', 'PLAN_EMPTY')
  }
  const caseIds = input.scope
    ? await resolveCaseBulkScope(projectId, input.scope)
    : [...new Set(input.caseIds as string[])]
  const existing = await db
    .select({ testCaseId: testRunCases.testCaseId, caseRef: testRunCases.snapshotCaseRef })
    .from(testRunCases)
    .where(eq(testRunCases.testRunId, runId))
  const inRun = new Map(existing.map((row) => [row.testCaseId, row.caseRef]))
  const already = caseIds.filter((id) => inRun.has(id))
  const notInRun = caseIds.filter((id) => !inRun.has(id))
  // large-project-pickers task-02: Add skips cases with unfilled required fields, so the confirmation leaves
  // them out and names them; the count is what Add adds. The ids are already resolved here, so this reads
  // their stored values in chunks of 1,000 (findCaseIdsMissingRequiredFields).
  const missing = await findCaseIdsMissingRequiredFields(projectId, notInRun)
  const missingSample = missing.slice(0, 10)
  const missingRefs = missingSample.length
    ? await db.select({ id: testCases.id, caseRef: testCases.caseRef }).from(testCases).where(inArray(testCases.id, missingSample))
    : []
  const refById = new Map(missingRefs.map((row) => [row.id, row.caseRef]))
  const skipped: Array<{ reason: string; count: number; sampleCaseRefs: string[] }> = []
  if (already.length) skipped.push({ reason: 'already_in_run', count: already.length, sampleCaseRefs: already.slice(0, 10).map((id) => inRun.get(id)!) })
  if (missing.length) skipped.push({ reason: 'missing_required', count: missing.length, sampleCaseRefs: missingSample.map((id) => refById.get(id) ?? id) })
  return { count: notInRun.length - missing.length, skipped }
}

/** One case Add would skip for an empty required field (BUG-423): the fields it lacks, in field order. */
export interface AddSelectionBlockedCase {
  id: string
  caseRef: string
  title: string
  fields: string[]
}

/** The every-change preview names up to this many blocked cases (BUG-423). */
export const ADD_PREVIEW_BLOCKED_CASES = 50
/** `blockedIds: true` resolves up to this many: one over the 5,000 `excludeIds` cap, so the client can tell "too many". */
export const ADD_PREVIEW_BLOCKED_IDS = 5001

/** What the picker's Add would do (large-project-pickers task-01, `POST /api/runs/:runId/cases/preview`). */
export interface AddSelectionPreview {
  /** The selection's cases, without the run exclusion. */
  selected: number
  /** Of those, already in the run. */
  alreadyInRun: number
  /**
   * Of the rest, with an unfilled required custom field: skipped by Add. `refs`: up to 10 refs (the job's
   * final progress and the Test Cases confirmation use the same words); `cases`: up to 50 in run order, with
   * the empty fields' names (BUG-423); `ids`: every blocked id up to 5,001, only when asked (`blockedIds`).
   * Always zero on an automated run, which Add doesn't skip (VF-40 D4, BUG-483).
   */
  missingRequired: { count: number; refs: string[]; cases: AddSelectionBlockedCase[]; ids?: string[] }
  /** What Add adds. */
  addable: number
}

/**
 * The picker's preview. Counts plus up to 50 named blocked cases, set-based: the selection is never resolved
 * to a whole id list, so it runs on every selection change of a 50,000-case project. The same count
 * functions resolve the selection when Add runs, so the numbers agree. `blockedIds: true` (the popup's
 * Deselect them, BUG-423) also resolves the blocked ids, up to 5,001. An automated run applies no
 * required-field rule, as Add doesn't (BUG-483).
 */
export async function previewAddSelectionToRun(input: {
  actorId: string
  projectId: string
  runId: string
  selection: CaseSelection
  blockedIds?: boolean
}): Promise<AddSelectionPreview> {
  const { actorId, projectId, runId, selection } = input
  const { isAutomated } = await assertCanAddToRun(actorId, projectId, runId)
  const missingCondition = isAutomated ? null : await requiredFieldMissingCondition(projectId)
  const [selected, notInRun, missingCount, missingIds, allMissingIds] = await Promise.all([
    countCaseSelection(projectId, selection),
    countCaseSelection(projectId, selection, { excludeRunId: runId }),
    missingCondition ? countCaseSelection(projectId, selection, { excludeRunId: runId, extra: missingCondition }) : 0,
    missingCondition
      ? resolveCaseSelectionIds(projectId, selection, { excludeRunId: runId, extra: missingCondition, limit: ADD_PREVIEW_BLOCKED_CASES })
      : [],
    missingCondition && input.blockedIds
      ? resolveCaseSelectionIds(projectId, selection, { excludeRunId: runId, extra: missingCondition, limit: ADD_PREVIEW_BLOCKED_IDS })
      : undefined,
  ])
  const [rows, fieldsByCase] = missingIds.length
    ? await Promise.all([
        db
          .select({ id: testCases.id, caseRef: testCases.caseRef, title: testCases.title })
          .from(testCases)
          .where(inArray(testCases.id, missingIds)),
        findMissingRequiredFieldsByCase(projectId, missingIds),
      ])
    : [[], new Map<string, Array<{ id: string; name: string }>>()]
  const rowById = new Map(rows.map((row) => [row.id, row]))
  const cases = missingIds.map((id) => ({
    id,
    caseRef: rowById.get(id)?.caseRef ?? id,
    title: rowById.get(id)?.title ?? '',
    fields: (fieldsByCase.get(id) ?? []).map((field) => field.name),
  }))
  return {
    selected,
    alreadyInRun: selected - notInRun,
    missingRequired: {
      count: missingCount,
      refs: cases.slice(0, 10).map((row) => row.caseRef),
      cases,
      ...(input.blockedIds ? { ids: allMissingIds ?? [] } : {}),
    },
    addable: notInRun - missingCount,
  }
}

export async function addCasesToRun(
  input: AddCasesToRunInput,
): Promise<AddCasesToRunResult> {
  const { actorId, projectId, runId } = input
  const hasIds = Array.isArray(input.caseIds) && input.caseIds.length > 0
  const hasScope = input.scope !== undefined
  const hasSelection = input.selection !== undefined
  if ([hasIds, hasScope, hasSelection].filter(Boolean).length !== 1) {
    throw new RunCreationError('Exactly one of caseIds, scope or selection is required.', 'PLAN_EMPTY')
  }

  // large-project-pickers task-01: run create access, the run in this project, writable and active. Checked
  // again here because a queued job runs later, when the run may have closed, gone to the bin or be building.
  const { isAutomated } = await assertCanAddToRun(actorId, projectId, runId, { exceptJobId: input.exceptJobId })

  const caseIds = hasSelection
    ? await resolveCaseSelectionIds(projectId, input.selection as CaseSelection)
    : hasScope
      ? await resolveCaseBulkScope(projectId, input.scope as CaseBulkScope)
      : [...new Set(input.caseIds as string[])]

  if (!caseIds || (caseIds.length === 0 && !hasSelection)) {
    throw new RunCreationError('caseIds must be a non-empty list.', 'PLAN_EMPTY')
  }

  // Explicit ids keep failing loudly on an archived or missing id, up front (RUNS-25's counterpart).
  if (hasIds) {
    const found = new Set<string>()
    for (const chunk of chunkArray(caseIds, MAX_IN_LIST)) {
      const rows = await db
        .select({ id: testCases.id })
        .from(testCases)
        .where(and(inArray(testCases.id, chunk), eq(testCases.projectId, projectId), eq(testCases.isArchived, false)))
      for (const row of rows) found.add(row.id)
    }
    const missing = caseIds.filter((id) => !found.has(id))
    if (missing.length > 0) {
      throw new RunCreationError(
        `${missing.length} case(s) are archived or not found: ${missing.join(', ')}`,
        'CASES_UNAVAILABLE',
      )
    }
  }

  // Idempotent: cases already in the run are silently skipped, not an error —
  // an add-cases retry (e.g. after a network blip, or a requeued job) doesn't duplicate rows.
  const existing = await db
    .select({ testCaseId: testRunCases.testCaseId })
    .from(testRunCases)
    .where(eq(testRunCases.testRunId, runId))
  const alreadyPresent = new Set(existing.map((r) => r.testCaseId))
  const newCaseIds = caseIds.filter((id) => !alreadyPresent.has(id))
  const alreadyPresentCount = caseIds.length - newCaseIds.length
  const result: AddCasesToRunResult = {
    addedCount: 0,
    stepCount: 0,
    alreadyPresentCount,
    skippedMissingRequired: { count: 0, refs: [] },
    skippedUnavailable: 0,
  }
  if (newCaseIds.length === 0) return result

  // BUG-194: new cases go after the run's last position, in resolve order, across every chunk.
  const [maxRow] = await db
    .select({ max: sql<number | null>`MAX(${testRunCases.position})` })
    .from(testRunCases)
    .where(eq(testRunCases.testRunId, runId))
  let nextPosition = maxRow?.max === null || maxRow?.max === undefined ? 0 : Number(maxRow.max) + 1

  const caseSelect = {
    id: testCases.id,
    caseRef: testCases.caseRef,
    title: testCases.title,
    priority: testCases.priority,
    type: testCases.type,
    preconditions: testCases.preconditions,
    description: testCases.description,
    template: testCases.template,
    stepsText: testCases.stepsText,
    expectedResultText: testCases.expectedResultText,
    automationStatus: testCases.automationStatus,
    tags: testCases.tags,
    assignedTo: testCases.assignedTo,
    folderId: testCases.folderId,
    folderName: folders.name,
  }
  const missingIds: string[] = []
  let done = 0
  // One transaction per chunk of 1,000: a large add commits as it goes and reports real progress; a
  // retry drops what an earlier attempt committed (above), so nothing is redone.
  for (const chunk of chunkArray(newCaseIds, MAX_IN_LIST)) {
    // Riley, 2026-10-02: a case with unfilled required fields is skipped, the rest added (never a whole failure).
    // VF-40 (D4): not for an automated run.
    const missing = new Set(isAutomated ? [] : await findCaseIdsMissingRequiredFields(projectId, chunk))
    missingIds.push(...chunk.filter((id) => missing.has(id)))
    const wanted = chunk.filter((id) => !missing.has(id))
    const loaded = wanted.length
      ? ((await db
          .select(caseSelect)
          .from(testCases)
          .leftJoin(folders, eq(testCases.folderId, folders.id))
          .where(and(inArray(testCases.id, wanted), eq(testCases.projectId, projectId), eq(testCases.isArchived, false)))) as CaseWithFolder[])
      : []
    const byId = new Map(loaded.map((c) => [c.id, c]))
    // A case archived since it was chosen is skipped and counted, not a failure of the whole add.
    const ordered = wanted.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : []))
    result.skippedUnavailable += wanted.length - ordered.length

    if (ordered.length > 0) {
      const steps = await db
        .select({
          id: testCaseSteps.id,
          testCaseId: testCaseSteps.testCaseId,
          position: testCaseSteps.position,
          action: testCaseSteps.action,
          expectedResult: testCaseSteps.expectedResult,
        })
        .from(testCaseSteps)
        .where(inArray(testCaseSteps.testCaseId, ordered.map((c) => c.id)))
        .orderBy(testCaseSteps.testCaseId, testCaseSteps.position)
      const stepsByCase = new Map<string, StepRow[]>()
      for (const step of steps) {
        const list = stepsByCase.get(step.testCaseId)
        if (list) list.push(step)
        else stepsByCase.set(step.testCaseId, [step])
      }
      const addedIds = ordered.map((c) => c.id)
      try {
        await db.transaction(async (tx) => {
          // BUG-365: the run again, in every chunk: a run deleted, or sent to the Recycle Bin, since the add began
          // gains nothing more. FOR SHARE is the lock the insert's foreign key takes on the run row anyway.
          const [current] = await tx
            .select({ recycledAt: testRuns.recycledAt })
            .from(testRuns)
            .where(eq(testRuns.id, runId))
            .for('share')
          if (!current) throw new RunCreationError('Run not found.', 'RUN_NOT_FOUND')
          if (current.recycledAt) throw new RecycleBinServiceError(RUN_IN_RECYCLE_BIN_MESSAGE, 'RUN_IN_RECYCLE_BIN')
          result.stepCount += await insertRunCaseSlice(tx, runId, ordered, stepsByCase, nextPosition, actorId, new Date())
          await recordAudit(
            {
              projectId,
              entityType: 'test_run',
              entityId: runId,
              action: 'run.cases_added',
              actorId,
              newValue: { caseCount: addedIds.length, addedCaseIds: addedIds.slice(0, RUN_CASES_ADDED_AUDIT_IDS) },
            },
            tx,
          )
        })
      } catch (err: unknown) {
        // BUG-365: the run's own refusals pass through as they are (the job ends for good on them).
        if (isRunGoneError(err)) throw err
        const message = err instanceof Error ? err.message : String(err)
        logger.error('[TestRunService] addCasesToRun chunk failed', { runId, projectId, added: result.addedCount, error: message })
        throw new RunCreationError(`Adding cases to run failed after ${result.addedCount} cases: ${message}`, 'TRANSACTION_FAILED')
      }
      nextPosition += ordered.length
      result.addedCount += ordered.length
    }
    done += chunk.length
    if (input.onChunk) await input.onChunk(done, newCaseIds.length)
  }

  result.skippedMissingRequired.count = missingIds.length
  if (missingIds.length > 0) {
    const sample = missingIds.slice(0, 10)
    const refs = await db.select({ id: testCases.id, caseRef: testCases.caseRef }).from(testCases).where(inArray(testCases.id, sample))
    const refById = new Map(refs.map((r) => [r.id, r.caseRef]))
    result.skippedMissingRequired.refs = sample.map((id) => refById.get(id) ?? id)
  }
  return result
}

/** `run.cases_added` keeps at most this many ids per chunk's audit row (the count is always exact). */
const RUN_CASES_ADDED_AUDIT_IDS = 100

/**
 * large-project-pickers task-02, Q1 (b) (Riley, 2026-10-15): an add-to-run job that failed for good takes back
 * the run cases it added, so the run is as it was (testlane-shared.mdc §1). Removes the run's cases at or after
 * `startPosition` (where the job's first attempt began) that have no result yet: still Not run, never
 * executed, no notes, and no step result, comment, defect link or attachment. Anything someone has worked on stays.
 * Snapshots and events cascade with their run case. Returns how many went.
 */
export async function removeUnresultedRunCasesFrom(input: {
  projectId: string
  runId: string
  startPosition: number
  actorId: string | null
}): Promise<number> {
  const { projectId, runId, startPosition, actorId } = input
  const untouched = and(
    eq(testRunCases.testRunId, runId),
    sql`${testRunCases.position} >= ${startPosition}`,
    eq(testRunCases.status, 'not_run'),
    isNull(testRunCases.executedAt),
    // Notes saved on a case are work too (review of !120): such a case stays.
    isNull(testRunCases.comment),
    sql`NOT EXISTS (SELECT 1 FROM run_step_results r WHERE r.test_run_case_id = ${testRunCases.id})`,
    sql`NOT EXISTS (SELECT 1 FROM run_execution_comments c WHERE c.test_run_case_id = ${testRunCases.id})`,
    sql`NOT EXISTS (SELECT 1 FROM run_defect_links l WHERE l.test_run_case_id = ${testRunCases.id})`,
    sql`NOT EXISTS (SELECT 1 FROM attachments_metadata a WHERE a.entity_type = 'test_run_case' AND a.entity_id = ${testRunCases.id})`,
  )
  let removed = 0
  const removedCaseIds: string[] = []
  await drainInPages(
    async (size) =>
      (await db.select({ id: testRunCases.id, testCaseId: testRunCases.testCaseId }).from(testRunCases).where(untouched).limit(size)).map((row) => {
        removedCaseIds.push(row.testCaseId)
        return row.id
      }),
    async (page) => {
      await db.delete(testRunCases).where(inArray(testRunCases.id, page))
      removed += page.length
    },
  )
  if (removed > 0) {
    await recordAudit({
      projectId,
      entityType: 'test_run',
      entityId: runId,
      action: 'run.cases_add_undone',
      actorId,
      newValue: { caseCount: removed, removedCaseIds: removedCaseIds.slice(0, RUN_CASES_ADDED_AUDIT_IDS) },
      metadata: { reason: 'The add-to-run job failed for good; the cases it added without results were taken back.' },
    })
    logger.info('[TestRunService] undid a failed add-to-run job', { projectId, runId, removed })
  }
  return removed
}

/** BUG-365: an add's run was deleted (RUN_NOT_FOUND) or sent to the Recycle Bin (RUN_IN_RECYCLE_BIN). */
export function isRunGoneError(err: unknown): boolean {
  return (
    (err instanceof RunCreationError && err.code === 'RUN_NOT_FOUND') ||
    (err instanceof RecycleBinServiceError && err.code === 'RUN_IN_RECYCLE_BIN')
  )
}

/** Where a run stands before an add-to-run job's first attempt: its row count and next free position. */
export async function runAddBaseline(runId: string): Promise<{ rowsBefore: number; startPosition: number }> {
  const [row] = await db
    .select({ n: sql<number>`COUNT(*)`, max: sql<number | null>`MAX(${testRunCases.position})` })
    .from(testRunCases)
    .where(eq(testRunCases.testRunId, runId))
  return { rowsBefore: Number(row?.n ?? 0), startPosition: row?.max === null || row?.max === undefined ? 0 : Number(row.max) + 1 }
}

// ---------------------------------------------------------------------------
// N-WI-21 task-02: runs locked by a closed milestone
// ---------------------------------------------------------------------------

/** Whether one milestone is closed, under a shared lock (a run that moved between its read and its lock). */
async function isClosedUnder(tx: RunTx, milestoneId: string): Promise<boolean> {
  return (await closedMilestonesForShare(tx, [milestoneId])).has(milestoneId)
}

/**
 * Delete and Restore of a run linked to a closed milestone: 409 MILESTONE_CLOSED. `closed` was read under the shared
 * lock for the milestone seen before the run's lock (`seen`); `current` is the run's milestone under its lock.
 */
async function assertRunMilestoneUnlocked(tx: RunTx, current: string | null, seen: string | null, closed: Set<string>): Promise<void> {
  if (!current) return
  const isClosed = current === seen ? closed.has(current) : await isClosedUnder(tx, current)
  if (isClosed) throw new RecycleBinServiceError(RUN_MILESTONE_CLOSED_MESSAGE, 'MILESTONE_CLOSED')
}

// ---------------------------------------------------------------------------
// updateRun — run lifecycle (seal / reopen / archive) + small metadata patch
// ---------------------------------------------------------------------------

export type RunUpdateErrorCode =
  | 'RUN_NOT_FOUND'
  | 'RUN_NOT_CLOSED'
  | 'RUN_ARCHIVED'
  | 'TRANSACTION_FAILED'
  | 'MILESTONE_NOT_FOUND'
  /** WI-134: the project's run policy doesn't let this actor re-open a closed run. */
  | 'RUN_REOPEN_FORBIDDEN'
  /** N-WI-21 task-02: the run's milestone (or the one it would move to) is closed. */
  | 'MILESTONE_CLOSED'

export class RunUpdateError extends Error {
  constructor(
    message: string,
    public readonly code: RunUpdateErrorCode,
  ) {
    super(message)
    this.name = 'RunUpdateError'
  }
}

export interface UpdateRunInput {
  projectId: string
  runId: string
  actorId: string
  /**
   * Lifecycle transition. 'sealed' stamps sealedAt/sealedBy; 'active'
   * clears them (reopen) and is allowed from Closed, never from
   * Archived: an archived run leaves Archive only through Unarchive ('sealed',
   * BUG-174/FU-1). 'archived' is a permanent archive (status archived,
   * recycledAt stays NULL) and is allowed only from sealed. Recycle (Recycle
   * Bin) is recycleRun(), not this field.
   */
  status?: 'active' | 'sealed' | 'archived'
  title?: string
  description?: string | null
  dueDate?: Date | null
  /**
   * WI-94: import-only original seal, with `status: 'sealed'` only: when and by whom (a user of the org,
   * active or not), and the run's `updated_at`. ISO 8601 strings. A run already sealed keeps its values.
   */
  sealedAt?: string
  sealedBy?: string
  updatedAt?: string
  /** WI-100: link to a milestone of the run's project, or null to unlink. */
  milestoneId?: string | null
  /**
   * WI-192: the caller's own check of the run's current status, after the permission and run checks and before
   * anything is written; it throws to refuse (the PATCH route refuses a Run results key's Unarchive).
   */
  beforeWrite?: (run: { status: 'active' | 'sealed' | 'archived' }) => void
}

export interface UpdateRunResult {
  id: string
  runRef: string
  projectId: string
  status: 'active' | 'sealed' | 'archived'
  title: string
  description: string | null
  dueDate: Date | null
  sealedAt: Date | null
  sealedBy: string | null
  milestoneId: string | null
}

/**
 * Patch a run's lifecycle status and/or small metadata fields.
 *
 * RBAC: `testRuns.edit` (assertPermission; InsufficientPermissionsError is
 * handled generically by the route error mapper). N-WI-21 task-02: a run whose
 * milestone is closed can't be reopened or moved out, and no run can move into
 * a closed milestone (409 MILESTONE_CLOSED, checked under the milestone's
 * shared lock in the writing transaction). Audit action is
 * 'run.sealed' / 'run.reopened' / 'run.archived' / 'run.unarchived' for
 * transitions, 'run.updated' for metadata-only patches — recorded in the same
 * transaction as the update. Recycle (run.recycled) is recycleRun() and
 * restore (run.restored) is restoreRun(), not this patch: any PATCH on a run
 * in the bin is 409 RUN_IN_RECYCLE_BIN (BUG-174, BUG-203).
 */
export async function updateRun(input: UpdateRunInput): Promise<UpdateRunResult> {
  const { projectId, runId, actorId } = input

  await assertPermission(actorId, projectId, 'testRuns', 'edit')
  const importSupplied = suppliedImportFields(input, ['sealedAt', 'sealedBy', 'updatedAt'])
  if (importSupplied.length > 0) {
    if (input.status !== 'sealed') {
      throw new ImportFieldError('VALIDATION_ERROR', 'sealedAt, sealedBy and updatedAt are only allowed with status sealed.')
    }
    await assertImportWrite(actorId)
  }
  const importSealedAt = input.sealedAt !== undefined ? parseImportDate(input.sealedAt, 'sealedAt') : undefined
  const importUpdatedAt = input.updatedAt !== undefined ? parseImportDate(input.updatedAt, 'updatedAt') : undefined
  if (input.sealedBy !== undefined) await assertUsersInActorOrg(actorId, [input.sealedBy])

  const [run] = await db
    .select({
      id: testRuns.id,
      runRef: testRuns.runRef,
      status: testRuns.status,
      title: testRuns.title,
      description: testRuns.description,
      dueDate: testRuns.dueDate,
      sealedAt: testRuns.sealedAt,
      sealedBy: testRuns.sealedBy,
      recycledAt: testRuns.recycledAt,
      recycledBy: testRuns.recycledBy,
      milestoneId: testRuns.milestoneId,
    })
    .from(testRuns)
    .where(and(eq(testRuns.id, runId), eq(testRuns.projectId, projectId)))
    .limit(1)

  if (!run) {
    throw new RunUpdateError(`Test run not found: ${runId}`, 'RUN_NOT_FOUND')
  }
  // BUG-174/BUG-203: a run in the bin is read-only (status and every field) until restoreRun() takes it out.
  await assertRunWritable(run)
  input.beforeWrite?.({ status: run.status as 'active' | 'sealed' | 'archived' })

  const set: Partial<{
    status: 'active' | 'sealed' | 'archived'
    title: string
    description: string | null
    dueDate: Date | null
    sealedAt: Date | null
    sealedBy: string | null
    updatedAt: Date
    milestoneId: string | null
  }> = {}

  if (input.title !== undefined && input.title !== run.title) set.title = input.title
  if (input.description !== undefined && input.description !== run.description)
    set.description = input.description
  if (input.dueDate !== undefined) set.dueDate = input.dueDate
  if (input.milestoneId !== undefined && input.milestoneId !== run.milestoneId) set.milestoneId = input.milestoneId

  let auditAction = 'run.updated'
  if (input.status !== undefined && input.status !== run.status) {
    set.status = input.status
    // Unarchive (archived → sealed): back to the sealed picker without
    // re-stamping sealedAt/sealedBy or logging a fresh run.sealed (S2-09).
    // Unarchive only: a run in the bin was refused above (restoreRun).
    if (run.status === 'archived' && input.status === 'sealed') {
      auditAction = 'run.unarchived'
    } else if (input.status === 'sealed') {
      // WI-94: an import seals with the original time and person, and may keep the run's updated_at.
      set.sealedAt = importSealedAt ?? new Date()
      set.sealedBy = input.sealedBy ?? actorId
      if (importUpdatedAt) set.updatedAt = importUpdatedAt
      auditAction = 'run.sealed'
    } else if (input.status === 'active') {
      // BUG-174/FU-1: a stale tab's Re-open would skip Closed and drop the seal stamp.
      if (run.status === 'archived') {
        throw new RunUpdateError(
          "Archived runs can't be reopened. Unarchive the run first; it returns to Closed.",
          'RUN_ARCHIVED',
        )
      }
      // WI-134: re-opening a closed run follows the project's run policy (after the run-state checks above).
      if (run.status === 'sealed') {
        const refusal = await runPolicyRefusal(actorId, projectId, 'allowReopeningTestRuns')
        if (refusal) throw new RunUpdateError(refusal, 'RUN_REOPEN_FORBIDDEN')
      }
      set.sealedAt = null
      set.sealedBy = null
      auditAction = run.status === 'sealed' ? 'run.reopened' : 'run.updated'
    } else if (input.status === 'archived') {
      if (run.status !== 'sealed') {
        throw new RunUpdateError(
          'Only closed runs can be archived. Delete the run to move it to the Recycle Bin.',
          'RUN_NOT_CLOSED',
        )
      }
      // Permanent archive: do not set recycledAt. Recycle is recycleRun().
      auditAction = 'run.archived'
    }
  }

  if (Object.keys(set).length === 0) {
    // Nothing to change — return current state, no write, no audit noise.
    return {
      id: run.id,
      runRef: run.runRef,
      projectId,
      status: run.status,
      title: run.title,
      description: run.description ?? null,
      dueDate: run.dueDate ?? null,
      sealedAt: run.sealedAt ?? null,
      sealedBy: run.sealedBy ?? null,
      milestoneId: run.milestoneId ?? null,
    }
  }

  const milestoneChange = set.milestoneId !== undefined
  const reopening = set.status === 'active' && run.status === 'sealed'
  try {
    await db.transaction(async (tx) => {
      // WI-100: the new milestone is one of the project's, checked in the transaction (N-WI-21 task-02).
      if (milestoneChange && !(await milestoneInProject(projectId, set.milestoneId, tx))) {
        throw new RunUpdateError(`Milestone not found: ${input.milestoneId}`, 'MILESTONE_NOT_FOUND')
      }
      // N-WI-21 task-02: the milestone first (shared lock), then the run, so a close can't slip in between.
      if (milestoneChange || reopening) {
        const closed = await closedMilestonesForShare(tx, [run.milestoneId, milestoneChange ? set.milestoneId : null])
        const [locked] = await tx
          .select({ milestoneId: testRuns.milestoneId })
          .from(testRuns)
          .where(eq(testRuns.id, runId))
          .for('update')
        const current = locked?.milestoneId ?? null
        const currentClosed = current !== null && (closed.has(current) || (current !== run.milestoneId && (await isClosedUnder(tx, current))))
        if (currentClosed) throw new RunUpdateError(RUN_MILESTONE_CLOSED_MESSAGE, 'MILESTONE_CLOSED')
        if (milestoneChange && set.milestoneId && closed.has(set.milestoneId)) {
          throw new RunUpdateError(MILESTONE_CLOSED_MESSAGE, 'MILESTONE_CLOSED')
        }
      }
      await tx.update(testRuns).set(set).where(eq(testRuns.id, runId))

      await recordAudit(
        {
          projectId,
          entityType: 'test_run',
          entityId: runId,
          action: auditAction,
          actorId,
          oldValue: {
            status: run.status,
            title: run.title,
            dueDate: run.dueDate ?? null,
            ...(set.milestoneId !== undefined ? { milestoneId: run.milestoneId ?? null } : {}),
          },
          newValue: {
            status: set.status ?? run.status,
            title: set.title ?? run.title,
            dueDate: set.dueDate !== undefined ? set.dueDate : (run.dueDate ?? null),
            ...(set.milestoneId !== undefined ? { milestoneId: set.milestoneId } : {}),
          },
          metadata: importSupplied.length > 0 ? importAuditMetadata({ runRef: run.runRef }, { importSupplied }) : { runRef: run.runRef },
        },
        tx,
      )
    })
  } catch (err: unknown) {
    if (err instanceof RunUpdateError) throw err
    const message = err instanceof Error ? err.message : String(err)
    logger.error('[TestRunService] updateRun transaction failed', {
      projectId,
      runId,
      actorId,
      error: message,
    })
    throw new RunUpdateError(`Run update transaction failed: ${message}`, 'TRANSACTION_FAILED')
  }

  return {
    id: run.id,
    runRef: run.runRef,
    projectId,
    status: set.status ?? run.status,
    title: set.title ?? run.title,
    description:
      set.description !== undefined ? set.description : (run.description ?? null),
    dueDate: set.dueDate !== undefined ? set.dueDate : (run.dueDate ?? null),
    sealedAt: set.sealedAt !== undefined ? set.sealedAt : (run.sealedAt ?? null),
    sealedBy: set.sealedBy !== undefined ? set.sealedBy : (run.sealedBy ?? null),
    milestoneId: set.milestoneId !== undefined ? set.milestoneId : (run.milestoneId ?? null),
  }
}

export interface RecycleRunInput {
  actorId: string
  projectId: string
  runId: string
}

/**
 * Move a run to the Recycle Bin from any status. Stores the status in
 * statusBeforeRecycle, sets status `archived` plus recycledAt/recycledBy and
 * audits `run.recycled`. restoreRun() puts the stored status back (BUG-174).
 * Checks `testRuns.delete`, like every other Delete (BUG-133/FU-1).
 */
export async function recycleRun(input: RecycleRunInput): Promise<UpdateRunResult> {
  await assertPermission(input.actorId, input.projectId, 'testRuns', 'delete')
  return recycleRunBody({ projectId: input.projectId, runId: input.runId, actorId: input.actorId })
}

/**
 * WI-158b (B4): the automation retention job's Delete. The same move to the Recycle Bin as `recycleRun` (the stored
 * status, the building and add-to-run checks, the `run.recycled` audit row), without a person's permission check: the
 * actor is the system (`recycledBy` and the audit actor null), and `reason` goes into the audit metadata.
 */
export async function recycleRunAsSystem(input: {
  projectId: string
  runId: string
  reason: Record<string, unknown>
}): Promise<UpdateRunResult> {
  return recycleRunBody({ projectId: input.projectId, runId: input.runId, actorId: null, reason: input.reason })
}

/** The body `recycleRun` and `recycleRunAsSystem` share: the caller has checked who may do it. */
async function recycleRunBody(input: {
  projectId: string
  runId: string
  actorId: string | null
  reason?: Record<string, unknown>
}): Promise<UpdateRunResult> {
  const { projectId, runId, actorId } = input

  const [run] = await db
    .select({
      id: testRuns.id,
      runRef: testRuns.runRef,
      status: testRuns.status,
      title: testRuns.title,
      description: testRuns.description,
      dueDate: testRuns.dueDate,
      sealedAt: testRuns.sealedAt,
      sealedBy: testRuns.sealedBy,
      milestoneId: testRuns.milestoneId,
      recycledAt: testRuns.recycledAt,
    })
    .from(testRuns)
    .where(and(eq(testRuns.id, runId), eq(testRuns.projectId, projectId)))
    .limit(1)

  if (!run) {
    throw new RunUpdateError(`Test run not found: ${runId}`, 'RUN_NOT_FOUND')
  }
  await assertRunNotBuilding(run)
  // A second Delete would overwrite the stored status with 'archived'.
  if (run.recycledAt) {
    throw new RecycleBinServiceError('This run is already in the Recycle Bin.', 'ALREADY_RECYCLED')
  }

  const recycledAt = new Date()
  try {
    await db.transaction(async (tx) => {
      // BUG-365: the run row locked first, then no Add cases job may be queued or running on it (testlane-shared.mdc
      // §1: work a job is still doing refuses every action). The add's own chunks re-check the run, so one that
      // started before this lock adds nothing after the run reaches the bin.
      // N-WI-21 task-02: a run whose milestone is closed is locked (the milestone's shared lock first, then the run).
      const closed = await closedMilestonesForShare(tx, [run.milestoneId])
      const [locked] = await tx
        .select({ id: testRuns.id, pinnedAt: testRuns.pinnedAt, milestoneId: testRuns.milestoneId })
        .from(testRuns)
        .where(eq(testRuns.id, runId))
        .for('update')
      await assertRunMilestoneUnlocked(tx, locked?.milestoneId ?? null, run.milestoneId, closed)
      if (await findLiveAddToRunJob(projectId, runId, { client: tx })) throw new JobInProgressError(RUN_ADDING_CASES_MESSAGE)
      // BUG-496: the retention job (the system path) re-checks under the lock what its candidate read filtered: a pin
      // set since keeps the run, and so does a results post now filling it. A person's Delete is unchanged.
      if (actorId === null) {
        if (locked?.pinnedAt) throw new RecycleBinServiceError('This run is pinned.', 'RUN_PINNED')
        const [ingestJob] = await tx
          .select({ id: bulkJobs.id })
          .from(bulkJobs)
          .where(
            and(
              eq(bulkJobs.jobType, 'automation_ingest'),
              eq(bulkJobs.resultEntityId, runId),
              inArray(bulkJobs.status, [...ACTIVE_JOB_STATUSES]),
            ),
          )
          .limit(1)
        if (ingestJob) throw new JobInProgressError(RUN_FILLING_MESSAGE)
      }
      const result = await tx
        .update(testRuns)
        .set({
          status: 'archived',
          recycledAt,
          recycledBy: actorId,
          statusBeforeRecycle: run.status,
        })
        .where(and(eq(testRuns.id, runId), isNull(testRuns.recycledAt)))
      if (affectedRows(result) === 0) {
        throw new RecycleBinServiceError('This run is already in the Recycle Bin.', 'ALREADY_RECYCLED')
      }

      await recordAudit(
        {
          projectId,
          entityType: 'test_run',
          entityId: runId,
          action: 'run.recycled',
          actorId,
          oldValue: { status: run.status },
          newValue: { status: 'archived' },
          metadata: { runRef: run.runRef, ...(input.reason ?? {}) },
        },
        tx,
      )
    })
  } catch (err: unknown) {
    if (err instanceof RecycleBinServiceError || err instanceof JobInProgressError) throw err
    const message = err instanceof Error ? err.message : String(err)
    logger.error('[TestRunService] recycleRun transaction failed', {
      projectId,
      runId,
      actorId,
      error: message,
    })
    throw new RunUpdateError(`Run recycle transaction failed: ${message}`, 'TRANSACTION_FAILED')
  }

  return {
    id: run.id,
    runRef: run.runRef,
    projectId,
    status: 'archived',
    title: run.title,
    description: run.description ?? null,
    dueDate: run.dueDate ?? null,
    sealedAt: run.sealedAt ?? null,
    sealedBy: run.sealedBy ?? null,
    milestoneId: run.milestoneId ?? null,
  }
}

export type RestoreRunInput = RecycleRunInput

/**
 * Restore a run from the Recycle Bin to the status it had when it was deleted
 * (statusBeforeRecycle): Active stays Active, Closed stays Closed with its
 * seal stamp, Archived goes back to Archive (BUG-174).
 * A run recycled before that column existed restores to Closed if it has a
 * seal stamp, otherwise Active. sealedAt/sealedBy are never touched. Separate
 * from Unarchive (updateRun archived → sealed). No retention check
 * (auto-expiry is being retired, G7). Audits `run.restored`.
 *
 * BUG-495: an automated run the automation retention job moved (`recycled_by` null and its newest `run.recycled`
 * audit row has `reason: 'automation_retention'`) is pinned by the restoring person in the same transaction, audited
 * `run.pinned` with `reason: 'restored_after_retention'`, so the next pass doesn't move it again. A run a person
 * binned is restored unpinned. `pinnedOnRestore` says which.
 */
export async function restoreRun(input: RestoreRunInput): Promise<UpdateRunResult & { pinnedOnRestore: boolean }> {
  const { projectId, runId, actorId } = input

  await assertPermission(actorId, projectId, 'testRuns', 'edit')

  const [run] = await db
    .select({
      id: testRuns.id,
      runRef: testRuns.runRef,
      status: testRuns.status,
      title: testRuns.title,
      description: testRuns.description,
      dueDate: testRuns.dueDate,
      sealedAt: testRuns.sealedAt,
      sealedBy: testRuns.sealedBy,
      milestoneId: testRuns.milestoneId,
      recycledAt: testRuns.recycledAt,
      recycledBy: testRuns.recycledBy,
      statusBeforeRecycle: testRuns.statusBeforeRecycle,
      isAutomated: testRuns.isAutomated,
      pinnedAt: testRuns.pinnedAt,
    })
    .from(testRuns)
    .where(and(eq(testRuns.id, runId), eq(testRuns.projectId, projectId)))
    .limit(1)

  if (!run) {
    throw new RunUpdateError(`Test run not found: ${runId}`, 'RUN_NOT_FOUND')
  }
  await assertRunNotBuilding(run)
  if (!run.recycledAt) {
    throw new RecycleBinServiceError('This run is not in the recycle bin.', 'NOT_RECYCLED')
  }

  const status = run.statusBeforeRecycle ?? (run.sealedAt ? 'sealed' : 'active')
  let pinnedOnRestore = false
  try {
    await db.transaction(async (tx) => {
      // N-WI-21 task-02: a run linked to a closed milestone stays in the bin until the milestone is reopened.
      const closed = await closedMilestonesForShare(tx, [run.milestoneId])
      const [locked] = await tx
        .select({ milestoneId: testRuns.milestoneId })
        .from(testRuns)
        .where(eq(testRuns.id, runId))
        .for('update')
      await assertRunMilestoneUnlocked(tx, locked?.milestoneId ?? null, run.milestoneId, closed)
      const result = await tx
        .update(testRuns)
        .set({ status, recycledAt: null, recycledBy: null, statusBeforeRecycle: null })
        .where(and(eq(testRuns.id, runId), sql`${testRuns.recycledAt} IS NOT NULL`))
      if (affectedRows(result) === 0) {
        throw new RecycleBinServiceError('This run is not in the recycle bin.', 'NOT_RECYCLED')
      }

      await recordAudit(
        {
          projectId,
          entityType: 'test_run',
          entityId: runId,
          action: 'run.restored',
          actorId,
          oldValue: { status: run.status },
          newValue: { status },
          metadata: { runRef: run.runRef },
        },
        tx,
      )

      // BUG-495: only an automated, unpinned run the system binned can have been moved by retention; the newest
      // run.recycled row says whether it was (a person may have binned and restored it before).
      if (run.isAutomated && run.recycledBy === null && !run.pinnedAt) {
        const [recycled] = await tx
          .select({ reason: sql<string | null>`JSON_UNQUOTE(JSON_EXTRACT(${auditLog.metadata}, '$.reason'))` })
          .from(auditLog)
          .where(and(eq(auditLog.entityType, 'test_run'), eq(auditLog.entityId, runId), eq(auditLog.action, 'run.recycled')))
          .orderBy(desc(auditLog.createdAt), desc(auditLog.id))
          .limit(1)
        if (recycled?.reason === 'automation_retention') {
          const pinnedAt = new Date(Math.floor(Date.now() / 1000) * 1000)
          await tx
            .update(testRuns)
            .set({ pinnedAt, pinnedBy: actorId })
            .where(and(eq(testRuns.id, runId), isNull(testRuns.pinnedAt)))
          await recordAudit(
            {
              projectId,
              entityType: 'test_run',
              entityId: runId,
              action: 'run.pinned',
              actorId,
              oldValue: { pinnedAt: null },
              newValue: { pinnedAt },
              metadata: { runRef: run.runRef, reason: 'restored_after_retention' },
            },
            tx,
          )
          pinnedOnRestore = true
        }
      }
    })
  } catch (err: unknown) {
    if (err instanceof RecycleBinServiceError) throw err
    const message = err instanceof Error ? err.message : String(err)
    logger.error('[TestRunService] restoreRun transaction failed', {
      projectId,
      runId,
      actorId,
      error: message,
    })
    throw new RunUpdateError(`Run restore transaction failed: ${message}`, 'TRANSACTION_FAILED')
  }

  return {
    id: run.id,
    runRef: run.runRef,
    projectId,
    status,
    title: run.title,
    description: run.description ?? null,
    dueDate: run.dueDate ?? null,
    sealedAt: run.sealedAt ?? null,
    sealedBy: run.sealedBy ?? null,
    milestoneId: run.milestoneId ?? null,
    pinnedOnRestore,
  }
}

/** Rows changed by a single UPDATE (mysql2's ResultSetHeader). */
function affectedRows(result: unknown): number {
  const header = (Array.isArray(result) ? result[0] : result) as { affectedRows?: number } | undefined
  return Number(header?.affectedRows ?? 0)
}

// ---------------------------------------------------------------------------
// setRunAssignees (Task 9 extension) — run-level team members, distinct from
// the per-case assignedTo overridable at snapshot time (test_run_cases).
// Full replace of the run_assignees set, same "assign at creation" validation
// createRun already does for its own assigneeIds.
// ---------------------------------------------------------------------------

export interface SetRunAssigneesInput {
  actorId: string
  projectId: string
  runId: string
  assigneeIds: string[]
  /**
   * BUG-332: validate only the ids not already on the run's team (they must be active users of the project's org,
   * or Super Admins); members kept from the current team are written as they are, active or not. The team-save
   * route (`POST /api/runs/:runId/assignees`, BUG-404) and the Reassign of a removed user (BUG-332) pass true.
   * Default false: every id is validated, which is what a direct service caller gets.
   */
  validateOnlyAdded?: boolean
}

export interface SetRunAssigneesResult {
  assignees: { userId: string; name: string }[]
}

/**
 * RBAC: admin or above — same level as updateRun (run metadata management),
 * via the shared assertMinProjectRole() (InsufficientPermissionsError is
 * handled generically by the route error mapper).
 */
export async function setRunAssignees(
  input: SetRunAssigneesInput,
): Promise<SetRunAssigneesResult> {
  const { actorId, projectId, runId, assigneeIds } = input

  await assertPermission(actorId, projectId, 'testRuns', 'edit')

  const [run] = await db
    .select({ id: testRuns.id, recycledAt: testRuns.recycledAt })
    .from(testRuns)
    .where(and(eq(testRuns.id, runId), eq(testRuns.projectId, projectId)))
    .limit(1)
  if (!run) {
    throw new RunCreationError('Run not found.', 'RUN_NOT_FOUND')
  }
  await assertRunWritable(run)

  const dedupedIds = [...new Set(assigneeIds)]
  const before = await db
    .select({ userId: runAssignees.userId })
    .from(runAssignees)
    .where(eq(runAssignees.testRunId, runId))

  // BUG-332: with validateOnlyAdded, members already on the team are kept as they are; only new ids are checked.
  const current = new Set(before.map((b) => b.userId))
  const toValidate = input.validateOnlyAdded ? dedupedIds.filter((id) => !current.has(id)) : dedupedIds
  const kept = input.validateOnlyAdded ? dedupedIds.filter((id) => current.has(id)) : []
  const nameById = new Map<string, string>()
  if (toValidate.length > 0) {
    const validUsers = await activeAssignableUsers(projectId, toValidate)

    if (validUsers.length !== toValidate.length) {
      const foundIds = new Set(validUsers.map((u) => u.id))
      const invalidIds = toValidate.filter((id) => !foundIds.has(id))
      throw new RunCreationError(
        `Invalid or inactive assignees: ${invalidIds.join(', ')}`,
        'INVALID_ASSIGNEES',
      )
    }
    for (const u of validUsers) nameById.set(u.id, u.name)
  }
  if (kept.length > 0) {
    // Kept members' names for the result: inactive users still have one.
    for (const u of await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, kept))) {
      nameById.set(u.id, u.name)
    }
  }

  await db.transaction(async (tx) => {
    await tx.delete(runAssignees).where(eq(runAssignees.testRunId, runId))
    if (dedupedIds.length > 0) {
      const rows: NewRunAssignee[] = dedupedIds.map((userId) => ({
        id: createId(),
        testRunId: runId,
        userId,
        assignedBy: actorId,
      }))
      await tx.insert(runAssignees).values(rows)
    }
    await recordAudit(
      {
        projectId,
        entityType: 'test_run',
        entityId: runId,
        action: 'run.assignees_changed',
        actorId,
        oldValue: { assigneeIds: before.map((b) => b.userId) },
        newValue: { assigneeIds: dedupedIds },
      },
      tx,
    )
  })

  return {
    assignees: dedupedIds.map((userId) => ({ userId, name: nameById.get(userId)! })),
  }
}

// ---------------------------------------------------------------------------
// bulkAssignRunCases — per-case assigned_to on test_run_cases (BUG-29 + bulk UI).
// Distinct from setRunAssignees (run_assignees team). Supports unassign (null).
// ---------------------------------------------------------------------------

export interface BulkAssignRunCasesInput {
  actorId: string
  projectId: string
  runId: string
  testRunCaseIds: string[]
  /** User id to assign, or null to unassign. */
  assignedTo: string | null
}

export interface BulkAssignRunCasesResult {
  updatedCount: number
  assignedTo: string | null
  assigneeName: string | null
}

/**
 * RBAC: contributor or above — same bar as library-case bulk assign
 * (bulkUpdateCases), not admin like setRunAssignees. Sealed runs are immutable.
 */
export async function bulkAssignRunCases(
  input: BulkAssignRunCasesInput,
): Promise<BulkAssignRunCasesResult> {
  const { actorId, projectId, runId, testRunCaseIds, assignedTo } = input

  await assertPermission(actorId, projectId, 'testRuns', 'execute')

  if (testRunCaseIds.length === 0) {
    throw new RunCreationError('testRunCaseIds must not be empty.', 'PLAN_EMPTY')
  }

  const dedupedCaseIds = [...new Set(testRunCaseIds)]

  const [run] = await db
    .select({ id: testRuns.id, status: testRuns.status, recycledAt: testRuns.recycledAt })
    .from(testRuns)
    .where(and(eq(testRuns.id, runId), eq(testRuns.projectId, projectId)))
    .limit(1)
  if (!run) {
    throw new RunCreationError('Run not found.', 'RUN_NOT_FOUND')
  }
  await assertRunWritable(run)
  if (run.status === 'sealed') {
    throw new RunCreationError(
      'Cannot assign cases in a closed run.',
      'RUN_NOT_EXECUTABLE',
    )
  }

  const ownedRows = await db
    .select({ id: testRunCases.id })
    .from(testRunCases)
    .where(and(eq(testRunCases.testRunId, runId), inArray(testRunCases.id, dedupedCaseIds)))
  if (ownedRows.length !== dedupedCaseIds.length) {
    throw new RunCreationError(
      'One or more test run cases were not found in this run.',
      'CASES_UNAVAILABLE',
    )
  }

  let assigneeName: string | null = null
  if (assignedTo !== null) {
    // Same active-user lookup as setRunAssignees (the project's org, WI-109), plus project membership.
    const validUsers = await activeAssignableUsers(projectId, [assignedTo])
    if (validUsers.length !== 1) {
      throw new RunCreationError(
        `Invalid or inactive assignee: ${assignedTo}`,
        'INVALID_ASSIGNEES',
      )
    }
    const [membership] = await db
      .select({ userId: projectRoles.userId })
      .from(projectRoles)
      .where(and(eq(projectRoles.projectId, projectId), eq(projectRoles.userId, assignedTo)))
      .limit(1)
    if (!membership) {
      throw new RunCreationError(
        `Assignee is not a member of this project: ${assignedTo}`,
        'INVALID_ASSIGNEES',
      )
    }
    assigneeName = validUsers[0]!.name
  }

  try {
    await db.transaction(async (tx) => {
      await tx
        .update(testRunCases)
        .set({ assignedTo })
        .where(and(eq(testRunCases.testRunId, runId), inArray(testRunCases.id, dedupedCaseIds)))

      await recordAudit(
        {
          projectId,
          entityType: 'test_run',
          entityId: runId,
          action: 'run.case.bulk_assign',
          actorId,
          newValue: {
            testRunCaseIds: dedupedCaseIds,
            assignedTo,
          },
        },
        tx,
      )
    })
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err)
    logger.error('[TestRunService] bulkAssignRunCases failed', {
      projectId,
      runId,
      error: message,
    })
    throw new RunCreationError(`Bulk run-case assign failed: ${message}`, 'TRANSACTION_FAILED')
  }

  logger.info('[TestRunService] run cases assigned', {
    projectId,
    runId,
    count: dedupedCaseIds.length,
    assignedTo,
  })

  return {
    updatedCount: dedupedCaseIds.length,
    assignedTo,
    assigneeName,
  }
}

// ---------------------------------------------------------------------------
// MySQL error helpers
// ---------------------------------------------------------------------------

/**
 * MySQL error number for lock wait timeout.
 * Thrown when a FOR UPDATE cannot acquire the lock within innodb_lock_wait_timeout.
 */
function isLockTimeoutError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'errno' in err &&
    (err as { errno: number }).errno === 1205
  )
}

/**
 * MySQL error number for duplicate entry (unique constraint violation).
 * Used to detect race conditions on run_ref generation.
 */
function isDuplicateKeyError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'errno' in err &&
    (err as { errno: number }).errno === 1062
  )
}

/** Purge with ALLOW_TRUE_PURGE off (G7, D-b): the run stays archived and only
 * the recycle bin's restore offer ends. On, purgeRunNow deletes it instead. */
async function clearRunRecycleOffer(
  row: { id: string; projectId: string; runRef: string },
  actorId: string | null,
): Promise<void> {
  await db
    .update(testRuns)
    // BUG-203: status too, so a row made Active in the bin before the fix ends archived like the rest.
    .set({ status: 'archived', recycledAt: null, recycledBy: null, statusBeforeRecycle: null })
    .where(eq(testRuns.id, row.id))
  await recordAudit({
    projectId: row.projectId,
    entityType: 'test_run',
    entityId: row.id,
    action: 'run.purged',
    actorId,
    metadata: { runRef: row.runRef },
  })
}

type PurgeTx = Parameters<Parameters<typeof db.transaction>[0]>[0]

export interface WipedRunCases {
  /** The deleted attachment rows' objects, for deleteAttachmentObjectsForRows after the commit. */
  objects: { bucket: string | null; key: string | null }[]
  caseIds: string[]
  runCaseCount: number
  attachmentRowCount: number
}

/**
 * G7: deletes these run cases of a purged run with their attachment rows (the
 * snapshots, step results, events, defect links and comments cascade), then
 * recomputes the cases' last results in the same transaction. The inline purge
 * calls it once on all the run's run cases; the run_purge job once per page.
 */
export async function wipeRunCases(tx: PurgeTx, runCaseIds: string[]): Promise<WipedRunCases> {
  const caseIds: string[] = []
  const snapshotIds: string[] = []
  const commentIds: string[] = []
  // Attachment rows first: their owner ids go with the cascade.
  for (const ids of chunkArray(runCaseIds, MAX_IN_LIST)) {
    const rcs = await tx
      .select({ testCaseId: testRunCases.testCaseId })
      .from(testRunCases)
      .where(inArray(testRunCases.id, ids))
    caseIds.push(...rcs.map((r) => r.testCaseId as string))
    const snaps = await tx
      .select({ id: runCaseStepSnapshots.id })
      .from(runCaseStepSnapshots)
      .where(inArray(runCaseStepSnapshots.testRunCaseId, ids))
    snapshotIds.push(...snaps.map((r) => r.id))
    const comments = await tx
      .select({ id: runExecutionComments.id })
      .from(runExecutionComments)
      .where(inArray(runExecutionComments.testRunCaseId, ids))
    commentIds.push(...comments.map((r) => r.id))
  }
  const attachments = await collectAndDeleteAttachmentRows(tx, [
    { entityType: 'test_run_case', ids: runCaseIds },
    { entityType: 'run_step_result', ids: snapshotIds },
    { entityType: 'run_execution_comment', ids: commentIds },
  ])
  for (const ids of chunkArray(runCaseIds, MAX_IN_LIST)) {
    await tx.delete(testRunCases).where(inArray(testRunCases.id, ids))
  }
  // After the delete, so the purged results no longer count.
  await recomputeLastResults(tx, caseIds)
  return { objects: attachments.objects, caseIds, runCaseCount: runCaseIds.length, attachmentRowCount: attachments.rowCount }
}

/**
 * G7: the last step of a run purge: its run-scoped report shares and recent
 * views, `parent_run_id` on its re-runs, the run row (assignees and any run
 * case left cascade) and the `run.purged` audit row.
 */
export async function deleteRunRow(
  tx: PurgeTx,
  run: { id: string; projectId: string; runRef: string; title: string },
  meta: { actorId: string | null; caseCount: number; attachmentCount: number; jobId?: string },
): Promise<void> {
  await tx.delete(reportShares).where(and(eq(reportShares.scopeType, 'run'), eq(reportShares.scopeId, run.id)))
  await tx.delete(recentViews).where(and(eq(recentViews.entityType, 'test_run'), eq(recentViews.entityId, run.id)))
  await tx.update(testRuns).set({ parentRunId: null }).where(eq(testRuns.parentRunId, run.id))
  await tx.delete(testRuns).where(eq(testRuns.id, run.id))
  await recordAudit(
    {
      projectId: run.projectId,
      entityType: 'test_run',
      entityId: run.id,
      action: 'run.purged',
      actorId: meta.actorId,
      metadata: {
        runRef: run.runRef,
        title: run.title,
        caseCount: meta.caseCount,
        attachmentCount: meta.attachmentCount,
        ...(meta.jobId ? { jobId: meta.jobId } : {}),
      },
    },
    tx,
  )
}

/**
 * Manual purge (Super Admin, any time while the run is in the bin). With
 * ALLOW_TRUE_PURGE the run is deleted with all its results, comments,
 * assignees and attachment files, and its cases' last results are
 * recomputed; a run of 1,000 or more run cases is queued as a run_purge job
 * (D-a) and answers `jobId`. Off, the restore offer ends (G7, D-b).
 */
export async function purgeRunNow(actorId: string, projectId: string, runId: string): Promise<PurgeResult> {
  await assertPermission(actorId, projectId, 'testRuns', 'purge')
  await assertSuperAdminForPurge(actorId)
  const [row] = await db
    .select({ id: testRuns.id, projectId: testRuns.projectId, runRef: testRuns.runRef, recycledAt: testRuns.recycledAt })
    .from(testRuns)
    .where(and(eq(testRuns.id, runId), eq(testRuns.projectId, projectId)))
    .limit(1)
  if (row) await assertRunNotBuilding(row)
  if (!row?.recycledAt) {
    throw new RecycleBinServiceError('This run is not in the recycle bin.', 'NOT_IN_RECYCLE_BIN')
  }
  if (!isTruePurgeEnabled()) {
    await clearRunRecycleOffer(row, actorId)
    return { entityType: 'test_run', purgedCount: 1, deleted: false }
  }
  // BUG-365: never purge a run an Add cases job still works on (deleted before this guard shipped, or the race).
  if (await findLiveAddToRunJob(projectId, runId)) throw new JobInProgressError(RUN_ADDING_CASES_MESSAGE)

  const [countRow] = await db
    .select({ n: sql<number>`COUNT(*)`.mapWith(Number) })
    .from(testRunCases)
    .where(eq(testRunCases.testRunId, runId))
  const caseCount = countRow?.n ?? 0
  // Loaded lazily: RunPurgeService imports this module (and BulkJobService, which does too).
  const runPurge = await import('./RunPurgeService')
  if (runPurge.isLargeRunPurge(caseCount)) {
    const { jobId } = await runPurge.enqueueRunPurge({ actorId, projectId, runId, caseCount })
    return { entityType: 'test_run', purgedCount: 1, deleted: true, jobId }
  }

  const objects = await db.transaction(async (tx) => {
    const [locked] = await tx
      .select({ id: testRuns.id, projectId: testRuns.projectId, runRef: testRuns.runRef, title: testRuns.title, recycledAt: testRuns.recycledAt })
      .from(testRuns)
      .where(and(eq(testRuns.id, runId), eq(testRuns.projectId, projectId)))
      .for('update')
    if (!locked?.recycledAt) {
      throw new RecycleBinServiceError('This run is not in the recycle bin.', 'NOT_IN_RECYCLE_BIN')
    }
    const runCases = await tx.select({ id: testRunCases.id }).from(testRunCases).where(eq(testRunCases.testRunId, runId))
    const wiped = await wipeRunCases(tx, runCases.map((rc) => rc.id))
    await deleteRunRow(tx, locked, { actorId, caseCount: wiped.runCaseCount, attachmentCount: wiped.attachmentRowCount })
    return wiped.objects
  })
  // After the commit: a rolled-back purge never loses a file.
  await deleteAttachmentObjectsForRows(objects)
  return { entityType: 'test_run', purgedCount: 1, deleted: true }
}

export async function listRunsInRecycleBin(projectId: string): Promise<RecycleBinRow[]> {
  const rows = await db
    .select({
      id: testRuns.id,
      runRef: testRuns.runRef,
      title: testRuns.title,
      recycledAt: testRuns.recycledAt,
      recycledBy: testRuns.recycledBy,
    })
    .from(testRuns)
    .where(
      and(
        eq(testRuns.projectId, projectId),
        sql`${testRuns.recycledAt} IS NOT NULL`,
        // F1 / G7: not a large run its unfinished create job is still building, nor one its purge job is deleting.
        sql`NOT EXISTS (
          SELECT 1 FROM bulk_jobs bj
           WHERE bj.result_entity_id = ${testRuns.id}
             AND bj.job_type IN ('run_create', 'run_duplicate', 'run_purge')
             AND bj.status IN ('queued', 'running')
        )`,
      ),
    )
  return rows
    .filter((r): r is typeof r & { recycledAt: Date } => r.recycledAt !== null)
    .map((r) => ({
      entityType: 'test_run' as const,
      entityId: r.id,
      projectId,
      name: `${r.runRef} — ${r.title}`,
      recycledAt: r.recycledAt,
      recycledBy: r.recycledBy,
    }))
}

RECYCLE_BIN_LISTERS.push(listRunsInRecycleBin)

export interface MyWorkCaseRow {
  testRunCaseId: string
  caseKey: string
  title: string
  status: 'not_run' | 'pass' | 'fail' | 'blocked' | 'skip'
  position: number
  /** BUG-116: the case's own created and last-modified times, for the case ID hover card. */
  caseCreatedAt: Date
  caseUpdatedAt: Date
}

export interface MyWorkCaseCounts {
  passed: number
  failed: number
  blocked: number
  skipped: number
  notRun: number
  total: number
}

export interface MyWorkRunSummary {
  runId: string
  runKey: string
  runTitle: string
  runStatus: 'active' | 'sealed' | 'archived'
  counts: MyWorkCaseCounts
}

export type MyWorkCaseSortBy = 'caseKey' | 'title' | 'status'

export interface MyWorkFilters {
  /** "Status all" filter -- a single case status; omitted means all statuses. */
  status?: MyWorkCaseRow['status']
  /** "Run all" filter -- a single run id; omitted means all runs. */
  runId?: string
  /**
   * "My assignments" (false) vs "Completed" (true) tab. Completeness is run-level:
   * a run is completed only when every assigned case for this user is pass or skip.
   * No third "show everything" state -- always pass one.
   */
  completed?: boolean
  /** "Include closed runs" checkbox. Default false excludes sealed runs (archived runs are always excluded). */
  includeClosed?: boolean
  /** Search box -- matches case key/title or run key/title, case-insensitive substring. */
  q?: string
}

export interface ListMyWorkInput {
  actorId: string
  projectId: string
  /** Whose queue to return. Defaults to the caller. Cross-user requires myWork.viewOthers. */
  assigneeUserId?: string
  filters?: MyWorkFilters
}

export interface ListMyWorkRunCasesInput extends ListMyWorkInput {
  runId: string
  limit?: number
  offset?: number
  sortBy?: MyWorkCaseSortBy
  sortDir?: 'asc' | 'desc'
}

function asMyWorkCount(value: unknown): number {
  if (typeof value === 'bigint') return Number(value)
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value !== '') {
    const n = Number(value)
    return Number.isFinite(n) ? n : 0
  }
  return 0
}

function countForStatus(counts: MyWorkCaseCounts, status: MyWorkCaseRow['status']): number {
  if (status === 'pass') return counts.passed
  if (status === 'fail') return counts.failed
  if (status === 'blocked') return counts.blocked
  if (status === 'skip') return counts.skipped
  return counts.notRun
}

function isRunFullyDone(counts: MyWorkCaseCounts): boolean {
  return counts.total > 0 && counts.failed === 0 && counts.blocked === 0 && counts.notRun === 0
}

async function resolveMyWorkTargetUser(
  actorId: string,
  projectId: string,
  assigneeUserId?: string,
): Promise<string> {
  await assertPermission(actorId, projectId, 'myWork', 'view')
  const targetUserId = assigneeUserId ?? actorId
  if (targetUserId !== actorId) {
    const permissions = await getEffectivePermissions(actorId, projectId)
    if (!permissions || !hasPermission(permissions, 'myWork', 'viewOthers')) {
      throw new InsufficientPermissionsError(
        "You do not have permission to view another user's work queue.",
      )
    }
  }
  return targetUserId
}

function myWorkRunConditions(
  projectId: string,
  targetUserId: string,
  filters: MyWorkFilters,
) {
  const conditions = [
    eq(testRuns.projectId, projectId),
    eq(testRunCases.assignedTo, targetUserId),
    isNull(testRuns.recycledAt),
    ne(testRuns.status, 'archived'),
  ]
  if (!filters.includeClosed) conditions.push(ne(testRuns.status, 'sealed'))
  if (filters.runId) conditions.push(eq(testRuns.id, filters.runId))
  return conditions
}

function myWorkCaseSearchCondition(q: string | undefined) {
  const needle = q?.trim().toLocaleLowerCase()
  if (!needle) return null
  return sql<boolean>`(
    instr(lower(${testRunCases.snapshotCaseRef}), ${needle}) > 0
    or instr(lower(${testRunCases.snapshotTitle}), ${needle}) > 0
    or instr(lower(${testRuns.runRef}), ${needle}) > 0
    or instr(lower(${testRuns.title}), ${needle}) > 0
  )`
}

function myWorkRunSearchCondition(q: string | undefined, targetUserId: string) {
  const needle = q?.trim().toLocaleLowerCase()
  if (!needle) return null
  return sql<boolean>`(
    instr(lower(${testRuns.runRef}), ${needle}) > 0
    or instr(lower(${testRuns.title}), ${needle}) > 0
    or exists (
      select 1 from test_run_cases mw_q
      where mw_q.test_run_id = ${testRuns.id}
        and mw_q.assigned_to = ${targetUserId}
        and (
          instr(lower(mw_q.snapshot_case_ref), ${needle}) > 0
          or instr(lower(mw_q.snapshot_title), ${needle}) > 0
        )
    )
  )`
}

function myWorkCaseRowConditions(filters: MyWorkFilters) {
  const conditions = []
  if (filters.status) conditions.push(eq(testRunCases.status, filters.status))
  if (filters.completed === true) {
    conditions.push(inArray(testRunCases.status, ['pass', 'skip']))
  } else if (filters.completed === false) {
    conditions.push(notInArray(testRunCases.status, ['pass', 'skip']))
  }
  const search = myWorkCaseSearchCondition(filters.q)
  if (search) conditions.push(search)
  return conditions
}

export async function listMyWork(input: ListMyWorkInput): Promise<MyWorkRunSummary[]> {
  const { actorId, projectId } = input
  const targetUserId = await resolveMyWorkTargetUser(actorId, projectId, input.assigneeUserId)
  const filters = input.filters ?? {}

  const conditions = myWorkRunConditions(projectId, targetUserId, filters)
  const search = myWorkRunSearchCondition(filters.q, targetUserId)
  if (search) conditions.push(search)

  const rows = await db
    .select({
      runId: testRuns.id,
      runKey: testRuns.runRef,
      runTitle: testRuns.title,
      runStatus: testRuns.status,
      passed: sql<number>`sum(case when ${testRunCases.status} = 'pass' then 1 else 0 end)`,
      failed: sql<number>`sum(case when ${testRunCases.status} = 'fail' then 1 else 0 end)`,
      blocked: sql<number>`sum(case when ${testRunCases.status} = 'blocked' then 1 else 0 end)`,
      skipped: sql<number>`sum(case when ${testRunCases.status} = 'skip' then 1 else 0 end)`,
      notRun: sql<number>`sum(case when ${testRunCases.status} not in ('pass', 'fail', 'blocked', 'skip') then 1 else 0 end)`,
      total: sql<number>`count(*)`,
    })
    .from(testRunCases)
    .innerJoin(testRuns, eq(testRuns.id, testRunCases.testRunId))
    .where(and(...conditions))
    .groupBy(testRuns.id, testRuns.runRef, testRuns.title, testRuns.status)
    .orderBy(testRuns.runRef)

  return rows
    .map((row) => ({
      runId: row.runId,
      runKey: row.runKey,
      runTitle: row.runTitle,
      runStatus: row.runStatus,
      counts: {
        passed: asMyWorkCount(row.passed),
        failed: asMyWorkCount(row.failed),
        blocked: asMyWorkCount(row.blocked),
        skipped: asMyWorkCount(row.skipped),
        notRun: asMyWorkCount(row.notRun),
        total: asMyWorkCount(row.total),
      },
    }))
    .filter((group) => {
      if (group.counts.total === 0) return false
      if (filters.completed === true && !isRunFullyDone(group.counts)) return false
      if (filters.completed === false && isRunFullyDone(group.counts)) return false
      if (filters.status && countForStatus(group.counts, filters.status) === 0) return false
      return true
    })
}

export async function listMyWorkRunCases(
  input: ListMyWorkRunCasesInput,
): Promise<{ cases: MyWorkCaseRow[]; hasMore: boolean; total: number }> {
  const { actorId, projectId, runId } = input
  const targetUserId = await resolveMyWorkTargetUser(actorId, projectId, input.assigneeUserId)
  const filters = input.filters ?? {}
  const limit = Math.min(Math.max(input.limit ?? 25, 1), 100)
  const offset = Math.max(input.offset ?? 0, 0)

  const conditions = [
    ...myWorkRunConditions(projectId, targetUserId, { ...filters, runId }),
    ...myWorkCaseRowConditions(filters),
  ]
  const where = and(...conditions)

  const [countRow] = await db
    .select({ n: sql<number>`count(*)` })
    .from(testRunCases)
    .innerJoin(testRuns, eq(testRuns.id, testRunCases.testRunId))
    .where(where)
  const total = asMyWorkCount(countRow?.n)

  const dir = input.sortDir === 'desc' ? desc : asc
  const orderByClauses =
    input.sortBy === 'caseKey'
      ? [dir(testRunCases.snapshotCaseRef), asc(testRunCases.id)]
      : input.sortBy === 'title'
        ? [dir(testRunCases.snapshotTitle), asc(testRunCases.id)]
        : input.sortBy === 'status'
          ? [dir(testRunCases.status), asc(testRunCases.position), asc(testRunCases.id)]
          : [asc(testRunCases.position), asc(testRunCases.id)]

  const rows = await db
    .select({
      testRunCaseId: testRunCases.id,
      caseKey: testRunCases.snapshotCaseRef,
      title: testRunCases.snapshotTitle,
      status: testRunCases.status,
      position: testRunCases.position,
      caseCreatedAt: testCases.createdAt,
      caseUpdatedAt: testCases.updatedAt,
    })
    .from(testRunCases)
    .innerJoin(testRuns, eq(testRuns.id, testRunCases.testRunId))
    .innerJoin(testCases, eq(testCases.id, testRunCases.testCaseId))
    .where(where)
    .orderBy(...orderByClauses)
    .limit(limit)
    .offset(offset)

  return {
    cases: rows,
    hasMore: offset + rows.length < total,
    total,
  }
}

