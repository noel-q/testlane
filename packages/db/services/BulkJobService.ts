/**
 * BulkJobService.ts
 *
 * DB-backed queue for mutations that outlive TESTLANE_MUTATION_TIMEOUT_MS (15s).
 * Claim/lease pattern is copied from EmailService.drainOutbox: atomic
 * UPDATE … ORDER BY id LIMIT, then SELECT the rows this worker locked.
 * Jobs inside one drain call run sequentially — these are the same heavy
 * chunked inserts BUG-106/PERF-04 already had to protect the pool from.
 *
 * At-least-once: a crash after the target service commits but before this
 * row is marked succeeded can retry the work (same honesty as email send).
 */

import { hostname } from 'node:os'
import { and, asc, eq, inArray, notInArray, sql, type SQL } from 'drizzle-orm'
import {
  bulkJobChunks,
  bulkJobs,
  folders,
  importCreatedCases,
  importReports,
  testCases,
  type BulkJob,
  type BulkJobStatus,
  type BulkJobType,
} from '../schema'
import { db } from '../src/index'
import { isOutsideTokenProjects, runWithRbacScope, type RbacOrgMode } from '../src/rbac/request-scope'
import { logger } from '../src/logger'
import { chunk, MAX_IN_LIST } from '../src/utils/chunk'
import { cappedCount } from '../src/utils/capped-count'
import { createId } from '../src/utils/id'
import { recordImportCreatedCases } from '../src/import/created-cases'
import { importJobCreatedEntities } from '../src/import/created-entities'
import { applyImportBatch, closeImportSession, captureImportSessionProgress, ensureImportSession, heartbeatImportSession, type ImportSessionSnapshot } from './ImportSessionService'
import { recordImportReportSafe } from './ImportReportService'
import { removeImportCreatedField } from './CustomFieldService'
import {
  assertBulkCasesAccess,
  bulkUpdateCases,
  copyCasesBulk,
  copyCasesToProject,
  emptyTransferProgress,
  moveCasesToProject,
  transferFoldersAlreadyMoved,
  unfileStrandedCases,
  EMPTY_BULK_CHUNK_PROGRESS,
  planFolderRecycleJob,
  planFolderRestoreJob,
  recycleCasesBulk,
  restoreRecycledCasesBulk,
  runFolderRecycleJob,
  setFieldsBulk,
  recycleFolder,
  recycleImportedCases,
  resolveBulkCandidates,
  type BulkCasesResult,
  type BulkCasesSkipped,
  type BulkChunkProgress,
  type BulkChunkResume,
  type ChunkedBulkInput,
  type CaseBulkAction,
  type CaseBulkActionScope,
  type CaseFieldSet,
  type CaseBulkScope,
  type CaseCopyPreset,
  type CaseTransferFolderPlan,
  type CaseTransferResume,
  type CaseTransferResult,
  type CaseTransferSummary,
  type ImportCaseRow,
  type TransferChunkProgress,
  type ImportCasesResult,
} from './TestCaseService'
import { discardBuildingPlan, finishBuildingPlan, persistResolvedPlanCases, recycleImportedPlans, setPlanCases } from './TestPlanService'
import { deleteImportedMilestones } from './MilestoneService'
import { deleteImportedRequirements } from './RequirementService'
import { deleteImportedDefects } from './DefectService'
import { addCasesToRun, createRun, discardPartialRun, isRunGoneError, removeUnresultedRunCasesFrom, runAddBaseline, type CreateRunInput } from './TestRunService'
import type { CaseSelection } from './CaseSelectionService'
import { desc, lt } from 'drizzle-orm'
import { organisations, projects, testPlanCases, testPlans, testRuns, users } from '../schema'
import { jsonNumber, jsonText } from '../src/bulk-jobs/json-fields'
import { appendSpawnedRunRef, recordScheduleFireFailed, type ScheduledRunJobRef } from '../src/scheduler/spawn-bookkeeping'
import { bulkJobLabel } from '../src/bulk-jobs/labels'
import { jobResultTarget } from '../src/bulk-jobs/result-link'

/** BUG-229, BUG-230: a project's active import and rollback jobs (src/bulk-jobs/job-guard.ts). */
export { findActiveImportJobs, type ActiveImportJob } from '../src/bulk-jobs/job-guard'
/** BUG-346: an import's created case ids (import_created_cases); the rollback route reads them. */
export { importJobCreatedCaseIds, listImportCreatedCaseIds } from '../src/import/created-cases'
export { importJobCreatedEntities, listImportCreatedEntityIds } from '../src/import/created-entities'
import { InsufficientPermissionsError, getActorOrgAccess, isOrgAdminLevel } from '../src/rbac/assert-min-role'
import { notifyBulkJobFinished, notifyBulkJobsFinished } from './NotificationService'
import { TerminalJobError } from '../src/bulk-jobs/terminal-error'
import { discardBuiltBy, discardOrphanedBuilds, revealBuiltBy } from '../src/bulk-jobs/building'
import { failProjectClonesOf, retryFailedCloneRemovals, runProjectCloneJob } from './ProjectCloneService'
import { isBulkJobStopping } from '../src/bulk-jobs/stop'
export { isBulkJobStopping, requestBulkJobStop, resetBulkJobStopForTests } from '../src/bulk-jobs/stop'
import {
  recoverStuckProjectDeletes,
  restoreArchivedAfterFailedDeleteOf,
  runProjectDeleteJob,
  type ProjectDeleteProgress,
} from './ProjectDeleteService'
import { recordFailedRunPurgeOf, runRunPurgeJob } from './RunPurgeService'
import { runAutomationIngestJob } from './AutomationIngestJob'
import { failMilestoneReportsOf, runMilestoneReportJob } from './milestone-report/runner'
import { isTestinyImportPayload, recordFailedTestinyImportReport, runTestinyImportJob, wipeTestinyKeyOf } from './TestinyImportService'

/** PERF-04 bulkAssignRunCases cap, reused as the enqueue-vs-sync line. */
export const BULK_JOB_SYNC_THRESHOLD = 1000
/**
 * How long a running job's lease lasts without a heartbeat before a drain takes it back (BUG-339). 10 minutes is
 * 40 missed 15-second beats: longer than any one statement a runner awaits between beats (a big chunked move or
 * delete takes seconds a chunk; a long lock wait, 2-3 minutes), so a live job is never reclaimed and run twice, and
 * short enough that a job whose worker died (a deploy's SIGKILL, a crash) is back in the queue in 10 minutes, not 30.
 * Confirmed by Riley, 2026-11-02.
 */
export const BULK_JOB_LEASE_MINUTES = 10
export const BULK_JOB_MAX_ATTEMPTS = 3
const HEARTBEAT_MS = 15_000
const ERROR_CAP = 1000
/**
 * Finished jobs (and, by cascade, any chunks left) are deleted this many days
 * after `finished_at`: the same 14 days as import history (BUG-190).
 */
export const BULK_JOB_RETENTION_DAYS = 14
/** Jobs one purge deletes at most, so a first purge after a long backlog stays short. */
const PURGE_BATCH = 1000

export type BulkJobServiceErrorCode =
  | 'JOB_NOT_FOUND'
  | 'FORBIDDEN'
  | 'INVALID_INPUT'
  | 'PROJECT_NOT_FOUND'
  /** BUG-324: the job's project (or a transfer's target) is archived or being deleted. */
  | 'PROJECT_NOT_ACTIVE'

export class BulkJobServiceError extends Error {
  constructor(
    message: string,
    public readonly code: BulkJobServiceErrorCode,
  ) {
    super(message)
    this.name = 'BulkJobServiceError'
  }
}

export type RunCreatePayload = Omit<CreateRunInput, 'createdBy'> & {
  /** F1/FU-1: set when a schedule fired this run; stripped before createRun, used for the schedule's bookkeeping. */
  scheduledRun?: ScheduledRunJobRef
}

/**
 * `building` (F1/FU-1): the job builds a plan created hidden (createBuildingPlan); it shows the plan when done
 * (finishBuildingPlan) and a final failure deletes it (discardPartialPlansOf). `importSupplied`: that create's
 * import-only fields, for its `plan.created` audit marker.
 */
export type PlanSetCasesPayload = ({ planId: string; caseIds: string[] } | { planId: string; resolveStoredQuery: true }) & {
  building?: true
  importSupplied?: string[]
}

export type ImportRollbackPayload = {
  importId: string
  scope: 'cases' | 'cases_and_folders'
  createdCaseIds: string[]
  createdFolderIds: string[]
  /** Custom fields the import created; removed in every scope (WI-03). Absent on older jobs. */
  createdFieldIds?: string[]
  /**
   * BUG-466 part 2: the import job, when the route found it. The rollback reads that job's created plans, milestones,
   * requirements and defects at run time (`importJobCreatedEntities`); the ids aren't copied here. Absent on older
   * rollback jobs, which remove nothing more; a CSV import's job has none to read.
   */
  importJobId?: string
}

export type ImportRunPayload = {
  importId: string
  totalRows: number
  estimatedBatches: number
  sessionSnapshot: ImportSessionSnapshot
  /** BUG-548: set by `revealBuiltBy` with the reveal; a revealed import that fails for good ends succeeded. */
  revealed?: boolean
}

/**
 * WI-163: folder jobs that run as bulk_cases jobs, so the job guard holds the folder's subtree (`scope.folderId` with
 * `withFolders: true`) and the jobs panel shows their progress. Never part of the public `PATCH cases/bulk` enum.
 */
export type FolderBulkJobAction = 'recycle_folder' | 'restore_folder'

export type BulkCasesJobPayload = {
  action: CaseBulkAction | FolderBulkJobAction
  caseIds?: string[]
  scope?: CaseBulkActionScope
  assignedTo?: string | null
  folderId?: string | null
  /** copy: Clone (each case's own folder) or Copy (into folderId), and Copy's options. */
  preset?: CaseCopyPreset
  keepTags?: boolean
  keepRequirements?: boolean
  /** set_fields (WI-136): the edit, checked again when the job runs. */
  set?: CaseFieldSet
  /**
   * Chunk-committing actions: the candidates resolved on the job's first run, so a retry
   * continues the same list (a project scope would otherwise pick up its own copies).
   * Kept in the payload, not progressPayload, which the client polls every few seconds.
   */
  resolvedCaseIds?: string[]
  resolvedSkipped?: BulkCasesSkipped[]
  /** SN-17: copy or move to this project (set for every transfer, a same-project folder copy too). */
  targetProjectId?: string
  /** SN-17: the scope's folder subtree comes too. */
  withFolders?: boolean
  /** SN-17: the folders the first run copied, so a retry files cases into the same ones. */
  resolvedFolders?: CaseTransferFolderPlan
  /** SN-17 folder move: cases the folder move left in the source, Unfiled (written with the plan). */
  resolvedUnfiledLeftBehind?: number
  /** WI-163 recycle_folder: binned cases the first run moved to No folder (step 1), for the folder's audit row. */
  resolvedBinnedUnfiled?: number
  /** WI-163 restore_folder: the folders the restore brought back; their binned cases are the job's candidates. */
  restoredFolderIds?: string[]
  /** BUG-562: set by `revealBuiltBy` with a copy's reveal; a revealed copy that fails for good ends succeeded. */
  revealed?: boolean
}

function isFolderBulkJobAction(action: BulkCasesJobPayload['action']): action is FolderBulkJobAction {
  return action === 'recycle_folder' || action === 'restore_folder'
}

export type BulkAddToRunJobPayload = {
  runId: string
  caseIds?: string[]
  scope?: CaseBulkScope
  /** large-project-pickers task-02: the case picker's selection. */
  selection?: CaseSelection
}

export type BulkJobPayload =
  | RunCreatePayload
  | PlanSetCasesPayload
  | ImportRollbackPayload
  | ImportRunPayload
  | BulkCasesJobPayload
  | BulkAddToRunJobPayload

export type BulkJobProgress = {
  phase?: string
  processed?: number
  total?: number
  created?: number
  errorCount?: number
  recycledCaseCount?: number
  recycledFolderCount?: number
  lastCompletedBatchIndex?: number
  /** Only in jobs written before BUG-346's fix; ids now live in import_created_cases. The rollback still reads it. */
  createdCaseIds?: string[]
  createdFolderIds?: string[]
  /** import_run: custom fields the import created (WI-03). */
  createdFieldIds?: string[]
  /** import_rollback: import-created custom fields taken off the project (WI-03); deleted + unassigned (BUG-354). */
  removedFieldCount?: number
  /** import_rollback (BUG-354): fields this import created whose definition was deleted. */
  deletedFieldCount?: number
  /** import_rollback (BUG-354): fields only taken off the project; kept, as other projects or cases use them. */
  unassignedFieldCount?: number
  /** import_rollback (BUG-466 part 2): the import's created test plans sent to the Recycle Bin. */
  recycledPlanCount?: number
  /** import_rollback (BUG-466 part 2): the import's created milestones, requirements and defects deleted. */
  deletedMilestoneCount?: number
  deletedRequirementCount?: number
  deletedDefectCount?: number
  /**
   * import_rollback (BUG-466 part 2): the import's created plans, milestones, requirements and defects kept, in one
   * number: still in use (a run, a case the import didn't create, a run result) or held by another job.
   */
  keptCreatedCount?: number
  folderIdByPath?: Record<string, string>
  nextSourceRow?: number
  errors?: Array<{
    row: number
    message: string
    title?: string
    folder?: string
    externalId?: string
  }>
  foldersCreated?: string[]
  fallbackRowCount?: number
  totalSteps?: number
  message?: string
  /** bulk_cases: cases the action changed, and what it left alone (BUG-166). */
  changedCount?: number
  skipped?: BulkCasesSkipped[]
  /** Chunk-committing bulk_cases jobs: committed chunks and totals, written with each chunk. */
  chunk?: BulkChunkProgress
  /**
   * bulk_add_to_run (large-project-pickers task-02): where the run stood before the job's first attempt, kept
   * across retries. `rowsBefore` makes `addedCount` true across attempts; `startPosition` is where a job that
   * failed for good takes back the cases it added (Q1 (b), Riley 2026-10-15).
   */
  addToRun?: { runId: string; rowsBefore: number; startPosition: number }
  /**
   * F1/FU-1: a plan_set_cases job changing an existing plan records the plan's case ids, in order, on its first
   * attempt (kept across retries); a job that fails for good puts them back (undoFailedPlanCaseChangesOf). Never
   * sent to the browser (`toView` leaves it out) and dropped when the job succeeds.
   */
  planBefore?: { planId: string; caseIds: string[] }
  addedCount?: number
  alreadyPresentCount?: number
  /** project_delete (WI-102): the engine's resume point and what went so far, kept across passes and retries. */
  projectDelete?: ProjectDeleteProgress
  skippedMissingRequired?: { count: number; refs: string[] }
  skippedUnavailable?: number
  stepCount?: number
  /** run_create / run_duplicate: the run being built, recorded before its first write (F1). */
  runId?: string
  /** SN-17 transfers: fields dropped, assignees cleared, attachments and folders. */
  transfer?: CaseTransferSummary
  /** import_run with `source: 'testiny'` (WI-141): `TestinyImportProgress` in TestinyImportService. */
  updated?: number
  existing?: number
  warningCount?: number
  lastDoneId?: number
  richText?: 'full' | 'basic'
  /** WI-174: case versions the Testiny import wrote from Testiny's edit history. */
  historyVersions?: number
  /**
   * WI-116: a CSV import_run builds its folders and cases hidden and shows them when it succeeds (the dialog's note).
   * Never on a Testiny import.
   */
  hiddenUntilDone?: boolean
  /**
   * WI-116: a CSV import_run that failed for good keeps nothing; written with `created: 0` in the write that fails
   * the job, so the dialog never sees the failure without it.
   */
  discarded?: boolean
}

export type EnqueueBulkJobInput = {
  projectId: string
  actorId: string
  jobType: BulkJobType
  payload: Record<string, unknown>
  ready?: boolean
  /** Set at enqueue when the guards must find the job from the start (G7: a run_purge job's run). */
  resultEntityId?: string
}

export type BulkJobView = {
  id: string
  projectId: string
  actorId: string | null
  jobType: BulkJobType
  status: BulkJobStatus
  ready: boolean
  resultEntityId: string | null
  lastError: string | null
  progressPayload: BulkJobProgress | null
  startedAt: Date | null
  finishedAt: Date | null
  createdAt: Date
  updatedAt: Date
  /** Present on import_run / import_rollback payloads. */
  importId: string | null
  totalRows: number | null
  rollbackScope: 'cases' | 'cases_and_folders' | null
  /**
   * BUG-338: a finished import_run's Import history report, set by `getBulkJob` only for a reader who may download
   * it (an org admin, as the report route requires), so the result's Export errors gets the full list. Null otherwise.
   */
  reportId?: string | null
}

export type DrainBulkJobsResult = {
  claimed: number
  succeeded: number
  failed: number
  requeued: number
  reclaimed: number
  /** BUG-318: long jobs that gave the drain back after a slice and are queued again. */
  continued: number
  /** BUG-205: the claim took as many jobs as the drain's limit, so more ready work may be waiting. */
  full: boolean
  /** BUG-205: jobs a failed attempt put back in the queue; the chain leaves them to the next drain. */
  requeuedIds: string[]
}

function defaultWorkerId(): string {
  const raw = `${hostname()}:${process.pid}`
  return raw.length <= 64 ? raw : raw.slice(0, 64)
}

function truncateError(message: string): string {
  return message.length <= 2000 ? message : message.slice(0, 2000)
}

/** IDs matching a sweep's WHERE (sweeps touch few rows: expired leases, abandoned imports). */
async function selectJobIds(where: ReturnType<typeof sql>): Promise<string[]> {
  const rows = await db.select({ id: bulkJobs.id }).from(bulkJobs).where(where)
  return rows.map((r) => r.id)
}

function affectedRows(result: unknown): number {
  if (Array.isArray(result)) {
    const header = result[0] as { affectedRows?: number } | undefined
    return header?.affectedRows ?? 0
  }
  if (typeof result === 'object' && result !== null && 'affectedRows' in result) {
    return (result as { affectedRows: number }).affectedRows ?? 0
  }
  return 0
}

function isDuplicateKeyError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && (err as { code: string }).code === 'ER_DUP_ENTRY'
}

function asProgress(value: unknown): BulkJobProgress {
  if (!value || typeof value !== 'object') return {}
  return value as BulkJobProgress
}

function payloadMeta(row: BulkJob): {
  importId: string | null
  totalRows: number | null
  rollbackScope: 'cases' | 'cases_and_folders' | null
} {
  const payload = row.payload as {
    importId?: unknown
    totalRows?: unknown
    createdCaseIds?: unknown
    scope?: unknown
  } | null
  const importId = typeof payload?.importId === 'string' ? payload.importId : null
  const rollbackScope =
    payload?.scope === 'cases' || payload?.scope === 'cases_and_folders' ? payload.scope : null
  if (typeof payload?.totalRows === 'number') {
    return { importId, totalRows: payload.totalRows, rollbackScope }
  }
  if (Array.isArray(payload?.createdCaseIds)) {
    return { importId, totalRows: payload.createdCaseIds.length, rollbackScope }
  }
  return { importId, totalRows: null, rollbackScope }
}

/** F1/FU-1: a plan job's baseline (up to 125,000 ids) stays on the server; the poll never carries it. */
function withoutPlanBaseline(progress: BulkJobProgress): BulkJobProgress {
  if (!progress.planBefore) return progress
  const { planBefore: _planBefore, ...rest } = progress
  return rest
}

function toView(row: BulkJob): BulkJobView {
  const meta = payloadMeta(row)
  return {
    id: row.id,
    projectId: row.projectId,
    actorId: row.actorId,
    jobType: row.jobType,
    status: row.status,
    ready: Boolean(row.ready),
    resultEntityId: row.resultEntityId,
    lastError: row.lastError,
    progressPayload: row.progressPayload ? withoutPlanBaseline(asProgress(row.progressPayload)) : null,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    importId: meta.importId,
    totalRows: meta.totalRows,
    rollbackScope: meta.rollbackScope,
  }
}

type EnqueueTx = Parameters<Parameters<typeof db.transaction>[0]>[0]

/**
 * BUG-324: lock the job's project rows `FOR SHARE`, in one statement in id order (two enqueues
 * locking a source and a target can't deadlock), and refuse unless each exists and is `active`.
 * Archive locks the row `FOR UPDATE` before it counts jobs, so it either waits for this enqueue
 * and sees its job, or holds the row first and this sees `archived`. A caller that must take
 * other locks (the run_purge enqueue) takes this one first.
 */
export async function lockActiveProjectsForEnqueue(tx: EnqueueTx, projectIds: string[]): Promise<void> {
  const ids = [...new Set(projectIds)].sort()
  const rows = await tx
    .select({ id: projects.id, status: projects.status })
    .from(projects)
    .where(inArray(projects.id, ids))
    .orderBy(asc(projects.id))
    .for('share')
  if (rows.length !== ids.length || rows.some((row) => row.status !== 'active')) {
    throw new BulkJobServiceError('This project is archived or being deleted.', 'PROJECT_NOT_ACTIVE')
  }
}

/**
 * Insert a queued job. `client` (WI-102) is a transaction when the job row must commit
 * together with another write, such as the project delete's `deleting` status; given `db`,
 * the enqueue runs in its own transaction. Either way the job's project, and a transfer's
 * target, are locked and must be active (BUG-324), except for `project_delete`, whose
 * project is `deleting` by design under startProjectDelete's own lock.
 */
export async function enqueueBulkJob(
  input: EnqueueBulkJobInput,
  client: typeof db | EnqueueTx = db,
): Promise<{ id: string; status: 'queued' }> {
  if (!input.projectId || !input.actorId) {
    throw new BulkJobServiceError('projectId and actorId are required.', 'INVALID_INPUT')
  }
  if (client === db) return db.transaction((tx) => enqueueBulkJob(input, tx))
  const tx = client as EnqueueTx
  if (input.jobType !== 'project_delete') {
    const target = input.payload.targetProjectId
    const projectIds =
      input.jobType === 'bulk_cases' && typeof target === 'string' && target !== input.projectId
        ? [input.projectId, target]
        : [input.projectId]
    await lockActiveProjectsForEnqueue(tx, projectIds)
  }
  const id = createId()
  await tx.insert(bulkJobs).values({
    id,
    projectId: input.projectId,
    actorId: input.actorId,
    jobType: input.jobType,
    payload: input.payload,
    status: 'queued',
    ready: input.ready ?? true,
    attempts: 0,
    ...(input.resultEntityId ? { resultEntityId: input.resultEntityId } : {}),
  })
  return { id, status: 'queued' }
}

/**
 * WI-105: a queued or running run_create (or run_duplicate) job in this project whose payload carries this import
 * id, or null. Lets `POST /api/runs` answer a re-send with the job already creating the run, before the job has
 * written the run row. Reads only the two JSON fields (a payload can carry 125,000 case ids). The external id
 * compares case-insensitively, as the run's unique index does; the source too, as its column's collation does.
 */
export async function findActiveRunCreateJob(input: {
  projectId: string
  ref: { externalSource: string; externalId: string }
}): Promise<{ id: string; status: 'queued' | 'running'; actorId: string | null } | null> {
  const [row] = await db
    .select({ id: bulkJobs.id, status: bulkJobs.status, actorId: bulkJobs.actorId })
    .from(bulkJobs)
    .where(
      and(
        eq(bulkJobs.projectId, input.projectId),
        inArray(bulkJobs.jobType, ['run_create', 'run_duplicate']),
        inArray(bulkJobs.status, ['queued', 'running']),
        sql`LOWER(${jsonText(bulkJobs.payload, '$.externalSource')}) = LOWER(${input.ref.externalSource})`,
        sql`LOWER(${jsonText(bulkJobs.payload, '$.externalId')}) = LOWER(${input.ref.externalId})`,
      ),
    )
    .orderBy(asc(bulkJobs.id))
    .limit(1)
  if (!row) return null
  return { id: row.id, status: row.status as 'queued' | 'running', actorId: row.actorId }
}

/**
 * Mark a staged job ready for the drain. The job must be the actor's and belong to `projectId`: another project's
 * job answers 404 JOB_NOT_FOUND, as another user's does, before its type or status shows (BUG-304).
 */
export async function markBulkJobReady(jobId: string, actorId: string, projectId: string): Promise<BulkJobView> {
  const job = await getBulkJob(jobId, actorId)
  if (job.projectId !== projectId) throw new BulkJobServiceError('Job not found.', 'JOB_NOT_FOUND')
  if (job.status !== 'queued') {
    throw new BulkJobServiceError('Only queued jobs can be marked ready.', 'INVALID_INPUT')
  }
  await db.update(bulkJobs).set({ ready: true }).where(eq(bulkJobs.id, jobId))
  return { ...job, ready: true }
}

/**
 * Stage one chunk of rows on a queued import_run job. The job must be the actor's and belong to `projectId`: another
 * project's job answers 404 JOB_NOT_FOUND, as another user's does, before its type or status shows (BUG-304).
 */
export async function appendBulkJobChunk(input: {
  jobId: string
  actorId: string
  projectId: string
  chunkIndex: number
  rows: ImportCaseRow[]
}): Promise<void> {
  const job = await getBulkJob(input.jobId, input.actorId)
  if (job.projectId !== input.projectId) throw new BulkJobServiceError('Job not found.', 'JOB_NOT_FOUND')
  if (job.jobType !== 'import_run') {
    throw new BulkJobServiceError('Chunks are only accepted on import_run jobs.', 'INVALID_INPUT')
  }
  if (job.status !== 'queued') {
    throw new BulkJobServiceError('Cannot stage chunks on a job that has already started.', 'INVALID_INPUT')
  }
  try {
    await db.insert(bulkJobChunks).values({
      id: createId(),
      jobId: input.jobId,
      chunkIndex: input.chunkIndex,
      payload: { rows: input.rows },
    })
  } catch (err) {
    if (isDuplicateKeyError(err)) return
    throw err
  }
}

export async function getBulkJob(jobId: string, actorId: string): Promise<BulkJobView> {
  const [row] = await db.select().from(bulkJobs).where(eq(bulkJobs.id, jobId)).limit(1)
  if (!row) throw new BulkJobServiceError('Job not found.', 'JOB_NOT_FOUND')
  // WI-128: a job whose starter was deleted (actor_id NULL) is no one's, not every org's.
  if (row.actorId !== actorId) {
    throw new BulkJobServiceError('Job not found.', 'JOB_NOT_FOUND')
  }
  // WI-188: a project-limited API key sees only its projects' jobs (same 404 as someone else's job).
  if (row.projectId && isOutsideTokenProjects(actorId, row.projectId)) {
    throw new BulkJobServiceError('Job not found.', 'JOB_NOT_FOUND')
  }
  const view = toView(row)
  if (row.jobType === 'import_run' && (row.status === 'succeeded' || row.status === 'failed')) {
    view.reportId = await readableImportReportId(row.id, view.importId, actorId)
  }
  return view
}

/** BUG-338: the report the import job wrote (found by its session, the indexed column), if this reader may download it. */
async function readableImportReportId(jobId: string, importId: string | null, actorId: string): Promise<string | null> {
  const where = importId
    ? and(eq(importReports.importSessionId, importId), eq(importReports.jobId, jobId))
    : eq(importReports.jobId, jobId)
  const [report] = await db.select({ id: importReports.id }).from(importReports).where(where).limit(1)
  if (!report) return null
  const actor = await getActorOrgAccess(actorId)
  return actor?.isActive && isOrgAdminLevel(actor.level) ? report.id : null
}

/**
 * BUG-310: whole `bulk_jobs` rows for `ids`, in the ids' order (a deferred join's second step). The sort that chose
 * the ids read no JSON column, so a job with a multi-megabyte payload can't overflow MySQL's sort buffer: the same
 * fix as BUG-215's `selectAuditRows` (AuditService.ts). A row gone in between is left out.
 */
async function bulkJobsInOrder(ids: string[]): Promise<BulkJob[]> {
  if (ids.length === 0) return []
  const rows = await db.select().from(bulkJobs).where(inArray(bulkJobs.id, ids))
  return inIdOrder(ids, rows)
}

/** BUG-310: `rows` put back in the order of `ids` (`inArray` returns them in any order). */
function inIdOrder<T extends { id: string }>(ids: string[], rows: T[]): T[] {
  const byId = new Map(rows.map((row) => [row.id, row]))
  return ids.flatMap((id) => {
    const row = byId.get(id)
    return row ? [row] : []
  })
}

export async function findImportRunJobForSession(
  importId: string,
  actorId: string,
): Promise<BulkJobView | null> {
  // BUG-310: the sort reads ids only (a deferred join, as `selectAuditRows`), then the 20 rows by id.
  const page = await db
    .select({ id: bulkJobs.id })
    .from(bulkJobs)
    .where(and(eq(bulkJobs.actorId, actorId), eq(bulkJobs.jobType, 'import_run')))
    .orderBy(sql`${bulkJobs.id} DESC`)
    .limit(20)
  const rows = await bulkJobsInOrder(page.map((row) => row.id))
  const match = rows.find((row) => {
    const payload = row.payload as { importId?: string } | null
    return payload?.importId === importId
  })
  return match ? toView(match) : null
}

export async function findActiveImportJobForActor(
  actorId: string,
): Promise<BulkJobView | null> {
  // BUG-310: the sort reads the id only (a deferred join, as `selectAuditRows`), then the row by id.
  const page = await db
    .select({ id: bulkJobs.id })
    .from(bulkJobs)
    .where(
      and(
        eq(bulkJobs.actorId, actorId),
        inArray(bulkJobs.jobType, ['import_run', 'import_rollback']),
        inArray(bulkJobs.status, ['queued', 'running']),
      ),
    )
    .orderBy(sql`${bulkJobs.id} DESC`)
    .limit(1)
  const [row] = await bulkJobsInOrder(page.map((r) => r.id))
  return row ? toView(row) : null
}

async function writeProgress(jobId: string, progress: BulkJobProgress): Promise<void> {
  await db.update(bulkJobs).set({ progressPayload: progress }).where(eq(bulkJobs.id, jobId))
}

/** A dispatch's beat: when it last renewed, and the drain's worker id, which locked every row of its claim. */
type LastBeat = { at: number; workerId: string }

/**
 * Renew the lease of every job this drain holds, the running one and those waiting their turn in the same claim
 * (BUG-325: they were claimed with one `locked_at` and could pass the lease behind a long job and run twice).
 * Only rows still `running`: a row that finished or went back to the queue gets no new lease.
 */
async function heartbeat(lastBeat: LastBeat): Promise<void> {
  const now = Date.now()
  if (now - lastBeat.at < HEARTBEAT_MS) return
  lastBeat.at = now
  await renewHeldLeases(lastBeat.workerId)
}

/**
 * The heartbeat's write, unthrottled: renew the lease of every `running` job this worker holds (BUG-325). A row
 * another drain has taken back (`locked_by` differs) isn't touched. BUG-364: the Testiny import calls it before each
 * wait for Testiny, so a long run of 429s never lets its lease pass.
 */
async function renewHeldLeases(workerId: string): Promise<void> {
  await db
    .update(bulkJobs)
    .set({ lockedAt: new Date() })
    .where(and(eq(bulkJobs.lockedBy, workerId), eq(bulkJobs.status, 'running')))
}

/** Specs only: one beat, unthrottled. */
export async function heartbeatForTests(workerId: string): Promise<void> {
  await heartbeat({ at: 0, workerId })
}

type ImportChunk = {
  chunkIndex: number
  rows: ImportCaseRow[]
  status: 'pending' | 'done'
  /** Written with the chunk's cases (WI-41); null until the chunk commits. */
  result: ImportCasesResult | null
}

async function loadChunks(jobId: string): Promise<ImportChunk[]> {
  const rows = await db
    .select()
    .from(bulkJobChunks)
    .where(eq(bulkJobChunks.jobId, jobId))
    .orderBy(bulkJobChunks.chunkIndex)
  return rows.map((row) => ({
    chunkIndex: row.chunkIndex,
    rows: ((row.payload as { rows?: ImportCaseRow[] } | null)?.rows ?? []) as ImportCaseRow[],
    status: row.status,
    result: (row.result as ImportCasesResult | null) ?? null,
  }))
}

/** Add one committed chunk's result to the job's live progress (errors capped for the screen). */
function foldChunkResult(progress: BulkJobProgress, chunkIndex: number, rowCount: number, result: ImportCasesResult): void {
  progress.processed = (progress.processed ?? 0) + rowCount
  progress.created = (progress.created ?? 0) + result.created
  progress.errorCount = (progress.errorCount ?? 0) + result.errors.length
  progress.lastCompletedBatchIndex = Math.max(progress.lastCompletedBatchIndex ?? -1, chunkIndex)
  progress.fallbackRowCount = (progress.fallbackRowCount ?? 0) + (result.fallbackRowCount ?? 0)
  progress.totalSteps = (progress.totalSteps ?? 0) + (result.totalSteps ?? 0)
  const folderNames = new Set(progress.foldersCreated ?? [])
  for (const name of result.foldersCreated) folderNames.add(name)
  progress.foldersCreated = Array.from(folderNames)
  // BUG-346: created case ids are not copied here; they live in import_created_cases (written with the chunk).
  const createdFolderIds = result.createdFolderIds ?? []
  progress.createdFolderIds = [...(progress.createdFolderIds ?? []), ...createdFolderIds]
  // foldersCreated and createdFolderIds are pushed together, so they pair up by position.
  const byPath = { ...(progress.folderIdByPath ?? {}) }
  result.foldersCreated.forEach((path, index) => {
    if (createdFolderIds[index]) byPath[path] = createdFolderIds[index]
  })
  progress.folderIdByPath = byPath
  if (result.errors.length > 0 && (progress.errors?.length ?? 0) < ERROR_CAP) {
    progress.errors = [...(progress.errors ?? []), ...result.errors].slice(0, ERROR_CAP)
  }
}

/**
 * The import's totals and full error list, summed from every committed chunk
 * (one select). Right after a restart, and never capped at 1,000 (WI-07).
 */
async function loadImportChunkTotals(jobId: string): Promise<{
  created: number
  errors: ImportCasesResult['errors']
  folderCount: number
  totalSteps: number
  fallbackRowCount: number
}> {
  const rows = await db
    .select({ result: bulkJobChunks.result })
    .from(bulkJobChunks)
    .where(and(eq(bulkJobChunks.jobId, jobId), eq(bulkJobChunks.status, 'done')))
    .orderBy(bulkJobChunks.chunkIndex)
  const totals = { created: 0, errors: [] as ImportCasesResult['errors'], folderCount: 0, totalSteps: 0, fallbackRowCount: 0 }
  const folderPaths = new Set<string>()
  for (const { result } of rows) {
    const chunk = result as ImportCasesResult | null
    if (!chunk) continue
    totals.created += chunk.created
    for (const error of chunk.errors) totals.errors.push(error)
    for (const path of chunk.foldersCreated) folderPaths.add(path)
    totals.totalSteps += chunk.totalSteps ?? 0
    totals.fallbackRowCount += chunk.fallbackRowCount ?? 0
  }
  totals.folderCount = folderPaths.size
  return totals
}

/**
 * One dispatch of a claimed job. `continueLater` (BUG-318): a long job (project_delete,
 * run_purge) did a bounded slice and wants to be queued again with its progress kept.
 */
async function dispatchJob(
  row: BulkJob,
  lastBeat: LastBeat,
): Promise<{ resultEntityId?: string; progress?: BulkJobProgress; continueLater?: boolean }> {
  switch (row.jobType) {
    case 'run_create':
    case 'run_duplicate': {
      // F1/FU-1: a schedule's bookkeeping never reaches createRun (it spreads its input).
      const { scheduledRun, ...payload } = row.payload as RunCreatePayload
      // F1: a large run is built in chunks. The job records the run id first,
      // so a retry continues that run, and a job that fails for good discards it.
      let runId = asProgress(row.progressPayload).runId ?? null
      const created = await createRun(
        {
          ...payload,
          createdBy: row.actorId ?? '',
          projectId: row.projectId,
        },
        {
          resumeRunId: runId,
          onRunStarted: async (id) => {
            runId = id
            await db
              .update(bulkJobs)
              .set({ resultEntityId: id, progressPayload: { phase: 'creating', runId: id } })
              .where(eq(bulkJobs.id, row.id))
          },
          onChunk: async (processed, total) => {
            await heartbeat(lastBeat)
            await db
              .update(bulkJobs)
              .set({
                progressPayload: { phase: 'creating', runId: runId ?? undefined, processed, total },
                lockedAt: new Date(),
              })
              .where(eq(bulkJobs.id, row.id))
          },
        },
      )
      if (scheduledRun) await appendSpawnedRunRef(scheduledRun.scheduleId, created.runRef)
      return {
        resultEntityId: created.id,
        progress: { phase: 'done', runId: created.id, processed: created.caseCount, total: created.caseCount },
      }
    }
    case 'plan_set_cases': {
      const payload = row.payload as PlanSetCasesPayload
      const actorId = row.actorId ?? ''
      // F1/FU-1: a change to an existing plan records its cases, in order, on the first attempt (a retry keeps
      // them), so a final failure can put them back. A building plan has none: a final failure deletes it.
      if (!payload.building && !asProgress(row.progressPayload).planBefore) {
        const planBefore = { planId: payload.planId, caseIds: await planCaseIdsInOrder(payload.planId) }
        await writeProgress(row.id, { phase: 'updating', planBefore })
      }
      // F1/FU-1: the job's own calls pass the plan's building and hold checks.
      let planId: string
      if ('resolveStoredQuery' in payload && payload.resolveStoredQuery) {
        planId = (await persistResolvedPlanCases(actorId, row.projectId, payload.planId, { exceptJobId: row.id })).id
      } else if ('caseIds' in payload) {
        planId = (
          await setPlanCases({
            actorId,
            projectId: row.projectId,
            planId: payload.planId,
            caseIds: payload.caseIds,
            exceptJobId: row.id,
          })
        ).id
      } else {
        throw new Error('plan_set_cases payload is missing caseIds or resolveStoredQuery')
      }
      // A plan built hidden is shown, with its plan.created row, once every case is written.
      if (payload.building) {
        await finishBuildingPlan({ projectId: row.projectId, planId, actorId, importSupplied: payload.importSupplied })
      }
      // The baseline goes with success: only a final failure reads it.
      return { resultEntityId: planId, progress: { phase: 'done' } }
    }
    case 'import_rollback':
      return { progress: await runImportRollback(row, lastBeat) }
    case 'import_run': {
      // WI-141 (D5): the Testiny import is an import_run whose payload says so; it runs in slices.
      if (isTestinyImportPayload(row.payload)) {
        // BUG-364: the job renews its leases before every wait for Testiny.
        const { continueLater, ...progress } = await runTestinyImportJob(row, lastBeat, () => renewHeldLeases(lastBeat.workerId))
        return { progress: progress as BulkJobProgress, continueLater }
      }
      const { continueLater, ...progress } = await runImportJob(row, lastBeat)
      return { progress, continueLater }
    }
    case 'bulk_cases':
      return { progress: await runBulkCasesJob(row, lastBeat) }
    case 'bulk_add_to_run':
      return { progress: await runBulkAddToRunJob(row, lastBeat) }
    case 'project_delete': {
      const { continueLater, ...progress } = await runProjectDeleteJob(row, lastBeat)
      return { progress, continueLater }
    }
    case 'run_purge': {
      const { continueLater, ...progress } = await runRunPurgeJob(row, lastBeat)
      return { progress, continueLater }
    }
    case 'automation_ingest': {
      const { resultEntityId, progress, continueLater } = await runAutomationIngestJob(row, lastBeat)
      return { resultEntityId, progress, continueLater }
    }
    case 'project_clone': {
      // BUG-274: a large project's clone, built in committed chunks and hidden until done.
      const { resultEntityId, progress, continueLater } = await runProjectCloneJob(row, () => heartbeat(lastBeat))
      return { resultEntityId, progress: progress as BulkJobProgress, continueLater }
    }
    case 'milestone_report': {
      // PRJA-4345: one dispatch renders the whole file (services/milestone-report/runner.ts).
      const { progress, continueLater } = await runMilestoneReportJob(row, () => heartbeat(lastBeat))
      return { progress: progress as BulkJobProgress, continueLater }
    }
    default: {
      const neverType: never = row.jobType
      throw new Error(`Unsupported bulk job type: ${String(neverType)}`)
    }
  }
}

async function runImportRollback(row: BulkJob, lastBeat: LastBeat): Promise<BulkJobProgress> {
  const payload = row.payload as ImportRollbackPayload
  const total = payload.createdCaseIds.length
  const progress: BulkJobProgress = {
    phase: 'rolling_back',
    processed: 0,
    total,
    recycledCaseCount: 0,
    recycledFolderCount: 0,
    message: 'Rolling back…',
  }
  await writeProgress(row.id, progress)

  const { recycledCaseCount } = await recycleImportedCases({
    actorId: row.actorId ?? payload.importId,
    projectId: row.projectId,
    caseIds: payload.createdCaseIds,
    // BUG-283: this job holds the import's folders; its own recycle passes the guard.
    exceptJobId: row.id,
    onChunk: async (done, all) => {
      await heartbeat(lastBeat)
      progress.processed = done
      progress.total = all
      progress.recycledCaseCount = done
      await writeProgress(row.id, progress)
    },
  })
  progress.recycledCaseCount = recycledCaseCount

  let recycledFolderCount = 0
  if (payload.scope === 'cases_and_folders' && payload.createdFolderIds.length > 0) {
    const ids = payload.createdFolderIds
    const folderRows = await db
      .select({ id: folders.id, parentId: folders.parentId })
      .from(folders)
      .where(and(eq(folders.projectId, row.projectId), inArray(folders.id, ids)))
    const created = new Set(ids)
    const roots = folderRows.filter((folderRow) => folderRow.parentId == null || !created.has(folderRow.parentId))
    for (const root of roots) {
      await heartbeat(lastBeat)
      try {
        const recycled = await recycleFolder({
          actorId: row.actorId ?? '',
          projectId: row.projectId,
          folderId: root.id,
          // BUG-227: this job holds the import's folders; its own recycle passes the guard.
          exceptJobId: row.id,
        })
        recycledFolderCount += recycled.recycledFolderCount
      } catch {
        // Already recycled or missing — skip so reclaim does not fail the job.
      }
    }
  }

  // Every scope: these fields are on the project because of this import (WI-03). BUG-354: a deleted definition
  // and a field only taken off the project (another project or case still uses it) are counted apart.
  let deletedFieldCount = 0
  let unassignedFieldCount = 0
  for (const fieldId of payload.createdFieldIds ?? []) {
    await heartbeat(lastBeat)
    const removed = await removeImportCreatedField({
      actorId: row.actorId ?? '',
      projectId: row.projectId,
      fieldId,
      excludeCaseIds: payload.createdCaseIds,
    })
    if (removed.deleted) deletedFieldCount += 1
    else if (removed.unassigned) unassignedFieldCount += 1
  }

  // BUG-466 part 2 (D1), every scope: what a Testiny import created besides cases, folders and fields.
  if (payload.importJobId) await rollBackImportCreatedEntities(row, payload, progress, lastBeat)

  progress.phase = 'done'
  progress.processed = total
  progress.recycledFolderCount = recycledFolderCount
  progress.deletedFieldCount = deletedFieldCount
  progress.unassignedFieldCount = unassignedFieldCount
  // Kept as the sum: job rows written before BUG-354 and API readers know only this key.
  progress.removedFieldCount = deletedFieldCount + unassignedFieldCount
  progress.message = 'Rollback complete'
  await writeProgress(row.id, progress)
  return progress
}

/**
 * BUG-466 part 2 (D1): plans to the Recycle Bin, then milestones, defects and requirements deleted, each kept and
 * counted when something outside the import uses it. Only the import job's own created ids (`importJobCreatedEntities`:
 * its table rows, a pre-0091 job's progress lists, a note left when it ended). Each step re-reads what is still there,
 * so a re-run after a crash removes only what is left and never fails on what the first attempt removed.
 */
async function rollBackImportCreatedEntities(
  row: BulkJob,
  payload: ImportRollbackPayload,
  progress: BulkJobProgress,
  lastBeat: LastBeat,
): Promise<void> {
  const [importJob] = await db
    .select({ projectId: bulkJobs.projectId, progressPayload: bulkJobs.progressPayload })
    .from(bulkJobs)
    .where(and(eq(bulkJobs.id, payload.importJobId!), eq(bulkJobs.jobType, 'import_run')))
    .limit(1)
  // Purged (14 days; its table rows went with it) or another project's: nothing to read.
  if (!importJob || importJob.projectId !== row.projectId) return
  const created = await importJobCreatedEntities(payload.importJobId!, importJob.progressPayload, row.projectId)
  const importCaseIds: ReadonlySet<string> = new Set(payload.createdCaseIds)
  const base = { actorId: row.actorId ?? null, projectId: row.projectId, rollbackJobId: row.id }
  progress.recycledPlanCount = 0
  progress.deletedMilestoneCount = 0
  progress.deletedDefectCount = 0
  progress.deletedRequirementCount = 0
  progress.keptCreatedCount = 0
  let keptBefore = 0
  const step = (count: 'recycledPlanCount' | 'deletedMilestoneCount' | 'deletedDefectCount' | 'deletedRequirementCount') =>
    async (done: { removed: number; kept: number }) => {
      await heartbeat(lastBeat)
      progress[count] = done.removed
      progress.keptCreatedCount = keptBefore + done.kept
      await writeProgress(row.id, progress)
    }
  const steps = [
    ['recycledPlanCount', () => recycleImportedPlans({ ...base, ids: created.plan, onChunk: step('recycledPlanCount') })],
    ['deletedMilestoneCount', () => deleteImportedMilestones({ ...base, ids: created.milestone, onChunk: step('deletedMilestoneCount') })],
    ['deletedDefectCount', () => deleteImportedDefects({ ...base, ids: created.defect, importCaseIds, onChunk: step('deletedDefectCount') })],
    ['deletedRequirementCount', () => deleteImportedRequirements({ ...base, ids: created.requirement, importCaseIds, onChunk: step('deletedRequirementCount') })],
  ] as const
  for (const [count, run] of steps) {
    const done = await run()
    progress[count] = done.removed
    keptBefore += done.kept
    progress.keptCreatedCount = keptBefore
  }
}

async function runImportJob(row: BulkJob, lastBeat: LastBeat): Promise<BulkJobProgress & { continueLater?: true }> {
  const payload = row.payload as ImportRunPayload
  const chunks = await loadChunks(row.id)
  const snapshot = payload.sessionSnapshot

  // A chunk marked done committed with its cases: never re-run it. Progress is
  // rebuilt from those results, not from progressPayload, which can lag a
  // commit when the process stops in between (WI-41).
  const progress: BulkJobProgress = {
    phase: 'importing',
    processed: 0,
    total: payload.totalRows,
    created: 0,
    errorCount: 0,
    lastCompletedBatchIndex: -1,
    createdFolderIds: [],
    createdFieldIds: snapshot.resolvedFields.createdFieldIds ?? [],
    folderIdByPath: {},
    nextSourceRow: 1,
    errors: [],
    foldersCreated: [],
    fallbackRowCount: 0,
    totalSteps: 0,
    message: 'Importing test cases…',
    // WI-116: what this job writes stays hidden until it succeeds; a reattached dialog shows its note from this.
    hiddenUntilDone: true,
  }
  const firstSourceRowOf = new Map<number, number>()
  // BUG-346: the done chunks' created ids, for the session rebuild only; never written into the progress.
  const doneCaseIds: string[] = []
  let sourceRow = 1
  for (const chunk of chunks) {
    firstSourceRowOf.set(chunk.chunkIndex, sourceRow)
    sourceRow += chunk.rows.length
    if (chunk.status === 'done' && chunk.result) {
      foldChunkResult(progress, chunk.chunkIndex, chunk.rows.length, chunk.result)
      for (const id of chunk.result.createdCaseIds ?? []) doneCaseIds.push(id)
      progress.nextSourceRow = sourceRow
    }
  }
  // A job that was running at the deploy wrote its ids only into its progress and chunks: move them into the table
  // (duplicates ignored, so this is a no-op once they are there).
  await recordImportCreatedCases(db, row.id, doneCaseIds)
  ensureImportSession(snapshot, {
    createdCaseIds: doneCaseIds,
    createdFolderIds: progress.createdFolderIds,
    folderIdByPath: progress.folderIdByPath,
    nextSourceRow: progress.nextSourceRow,
  })
  await writeProgress(row.id, progress)

  for (const chunk of chunks) {
    if (chunk.status === 'done') continue
    // BUG-339: the server is stopping. Hand the job back before this chunk's writes start; every done chunk is
    // already marked, and the next process rebuilds the session from them (WI-41), so the session stays open.
    if (isBulkJobStopping()) return { ...progress, continueLater: true }
    heartbeatImportSession(payload.importId)
    await heartbeat(lastBeat)
    const result = await applyImportBatch({
      actorId: snapshot.actorId,
      projectId: snapshot.projectId,
      importId: payload.importId,
      batchIndex: chunk.chunkIndex,
      rows: chunk.rows,
      jobId: row.id,
      firstSourceRow: firstSourceRowOf.get(chunk.chunkIndex),
    })
    foldChunkResult(progress, chunk.chunkIndex, chunk.rows.length, result)
    const live = captureImportSessionProgress(payload.importId)
    if (live) progress.nextSourceRow = live.nextSourceRow
    await writeProgress(row.id, progress)
  }

  // WI-116: every chunk is in; show its folders and cases at once. A retry after this point only reveals again (a
  // no-op).
  await db.transaction((tx) => revealBuiltBy(row.id, tx))
  closeImportSession(payload.importId)
  progress.phase = 'done'
  progress.message = csvImportDoneMessage(progress.errorCount)
  await writeProgress(row.id, progress)

  // Written before the terminal update, which deletes the chunks (BUG-190).
  await recordCsvImportReport({
    jobId: row.id,
    projectId: row.projectId,
    actorId: row.actorId,
    importId: payload.importId,
    totalRows: payload.totalRows,
  })
  return progress
}

/** A finished CSV import's message (BUG-548: also a revealed import that failed for good). */
function csvImportDoneMessage(errorCount: number | undefined): string {
  return (errorCount ?? 0) > 0 ? 'Import finished — some rows need attention' : 'Import complete'
}

type CsvImportReportJob = {
  jobId: string
  projectId: string
  actorId: string | null
  importId: string
  totalRows: number
}

/**
 * A CSV import's Import history entry from its chunk totals, outcome from the counts: a finished import's and
 * (BUG-548) a revealed import's that failed for good. Before the chunks go (BUG-190). Upserts by session, so a
 * second write is safe. Reading the chunk totals can throw (the job's attempt fails, as before); the report write
 * itself never does (`recordImportReportSafe`).
 */
async function recordCsvImportReport(job: CsvImportReportJob): Promise<void> {
  const totals = await loadImportChunkTotals(job.jobId)
  await recordImportReportSafe({
    importSessionId: job.importId,
    projectId: job.projectId,
    actorId: job.actorId,
    jobId: job.jobId,
    createdCount: totals.created,
    errors: totals.errors,
    folderCount: totals.folderCount,
    totalSteps: totals.totalSteps,
    fallbackRowCount: totals.fallbackRowCount,
    sourceRowCount: job.totalRows,
  })
}

/**
 * An import that failed for good still gets its Import history entry, with
 * outcome `failed` and what its committed chunks did. Read before the terminal
 * update deletes the chunks. Never throws.
 */
async function recordFailedImportReport(row: BulkJob): Promise<void> {
  // WI-141: a Testiny import's report comes from the progress it wrote. Its chunk rows hold only its case-to-folder
  // map (WI-148), never staged rows, so the chunk totals below don't apply to it.
  if (isTestinyImportPayload(row.payload)) return recordFailedTestinyImportReport(row.id)
  const payload = row.payload as ImportRunPayload
  await recordFailedCsvImportReport({
    jobId: row.id,
    projectId: row.projectId,
    actorId: row.actorId,
    importId: payload.importId,
    totalRows: payload.totalRows,
  })
}

/**
 * WI-116: a CSV import that failed for good keeps nothing (its hidden rows are discarded), so its report says 0
 * created and 0 folders, with every row error from its committed chunks (Export errors). Called by the drain's
 * failure write and by the lease sweep, before the chunks go. Never throws.
 */
async function recordFailedCsvImportReport(job: {
  jobId: string
  projectId: string
  actorId: string | null
  importId: string
  totalRows: number
}): Promise<void> {
  try {
    const totals = await loadImportChunkTotals(job.jobId)
    await recordImportReportSafe({
      importSessionId: job.importId,
      projectId: job.projectId,
      actorId: job.actorId,
      jobId: job.jobId,
      outcome: 'failed',
      createdCount: 0,
      errors: totals.errors,
      folderCount: 0,
      totalSteps: totals.totalSteps,
      fallbackRowCount: totals.fallbackRowCount,
      sourceRowCount: job.totalRows,
    })
  } catch (err) {
    logger.error('bulk-jobs: could not record the failed import report', {
      jobId: job.jobId,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

/**
 * WI-116: what a CSV import's progress says from the write that fails it for good (its rows are hidden already). Only
 * before its reveal: BUG-548, a revealed import that fails for good ends succeeded instead (`revealedJobEnds`).
 */
const FAILED_CSV_IMPORT_MESSAGE = 'Import failed; nothing was imported.'

/**
 * WI-116: `progress_payload` with the failed CSV import's flag, 0 created and its message; the row errors kept. Only
 * for an import that never revealed its rows (BUG-548).
 */
function failedCsvImportProgress(column: unknown): SQL {
  return sql`JSON_SET(COALESCE(${column}, JSON_OBJECT()), '$.discarded', CAST('true' AS JSON), '$.created', 0, '$.message', ${FAILED_CSV_IMPORT_MESSAGE})`
}

type ChunkedBulkRunner = {
  run: (input: ChunkedBulkInput, payload: BulkCasesJobPayload, row: BulkJob) => Promise<BulkCasesResult>
  label: string
  done: (result: BulkCasesResult, payload: BulkCasesJobPayload) => string
  /**
   * The first run's candidates, when the runner doesn't take resolveBulkCandidates' (WI-163's folder jobs). Extra
   * payload fields it returns are stored with them, so a retry sees them.
   */
  resolve?: (row: BulkJob, payload: BulkCasesJobPayload) => Promise<{
    candidateIds: string[]
    skipped: BulkCasesSkipped[]
    extra?: Partial<BulkCasesJobPayload>
  }>
}

const CHUNKED_BULK_RUNNERS: Partial<Record<BulkCasesJobPayload['action'], ChunkedBulkRunner>> = {
  copy: {
    // WI-116: the job's copies are written hidden and appear together when the copy completes.
    run: (input, payload, row) =>
      copyCasesBulk({
        ...input,
        preset: payload.preset ?? 'clone',
        folderId: payload.folderId,
        keepTags: payload.keepTags,
        keepRequirements: payload.keepRequirements,
        buildingJobId: row.id,
      }),
    label: 'Copying test cases… They appear when the copy completes.',
    done: (result, payload) => copyDoneMessage(result.count, payload.preset),
  },
  set_fields: {
    run: (input, payload) => setFieldsBulk({ ...input, set: payload.set! }),
    label: 'Updating test cases…',
    done: (result) => `Updated ${result.count} test cases${result.unchanged ? `, ${result.unchanged} already as set` : ''}`,
  },
  restore_recycled: {
    run: (input) => restoreRecycledCasesBulk(input),
    label: 'Restoring test cases from the recycle bin…',
    done: (result) => `Restored ${result.count} test cases`,
  },
  recycle: {
    run: (input) => recycleCasesBulk(input),
    label: 'Moving test cases to the recycle bin…',
    done: (result) => {
      const kept = result.skipped.find((s) => s.reason === 'has_run_results')?.count ?? 0
      return `${result.count} moved to the case recycle bin${kept > 0 ? `, ${kept} kept: they have run results` : ''}`
    },
  },
  // WI-163: "Delete the test cases too" on a folder at or over BULK_JOB_SYNC_THRESHOLD cases.
  recycle_folder: {
    resolve: async (row, payload) => {
      const plan = await planFolderRecycleJob({
        actorId: row.actorId ?? '',
        projectId: row.projectId,
        folderId: folderIdOfScope(payload),
        exceptJobId: row.id,
      })
      return { candidateIds: plan.candidateIds, skipped: [], extra: { resolvedBinnedUnfiled: plan.binnedUnfiled } }
    },
    run: async (input, payload, row) =>
      runFolderRecycleJob({
        ...input,
        folderId: folderIdOfScope(payload),
        jobId: row.id,
        binnedUnfiled: payload.resolvedBinnedUnfiled ?? 0,
      }),
    label: 'Deleting the folder and its test cases…',
    done: (result) => {
      const kept = result.skipped.find((s) => s.reason === 'has_run_results')?.count ?? 0
      return (
        `Deleted the folder; ${result.count} test case${result.count === 1 ? '' : 's'} moved to the Recycle Bin` +
        (kept > 0 ? `, ${kept} kept in No folder: they have run results` : '')
      )
    },
  },
}

CHUNKED_BULK_RUNNERS.restore_folder = {
  // WI-163: a folder restore with BULK_JOB_SYNC_THRESHOLD or more cases deleted with it. The route restored the
  // folders; this brings their cases back, chunk by chunk, while the job holds the subtree.
  resolve: async (row, payload) => ({
    candidateIds: await planFolderRestoreJob({
      actorId: row.actorId ?? '',
      projectId: row.projectId,
      folderIds: payload.restoredFolderIds ?? [folderIdOfScope(payload)],
    }),
    skipped: [],
  }),
  run: async (input) =>
    (input.resume?.candidateIds.length ?? 0) > 0
      ? restoreRecycledCasesBulk({ ...input, auditSource: 'folder_restore' })
      : { count: 0, skipped: [] },
  label: "Restoring the folder's test cases…",
  done: (result) => `Restored ${result.count} test case${result.count === 1 ? '' : 's'} into their folders`,
}

function folderIdOfScope(payload: BulkCasesJobPayload): string {
  const scope = payload.scope
  if (scope && typeof scope === 'object' && 'folderId' in scope && typeof scope.folderId === 'string') return scope.folderId
  throw new BulkJobServiceError('This folder job has no folder.', 'INVALID_INPUT')
}

/**
 * Chunk-committing bulk_cases actions (BUG-166). First run: resolve the candidates and
 * store them in the payload. Every run: continue after the last committed chunk, whose
 * totals were written inside that chunk's own transaction.
 */
async function runChunkedBulkCasesJob(
  row: BulkJob,
  runner: ChunkedBulkRunner,
): Promise<BulkJobProgress> {
  const payload = row.payload as BulkCasesJobPayload
  const actorId = row.actorId ?? ''
  const existing = asProgress(row.progressPayload)
  let resume: BulkChunkResume
  if (payload.resolvedCaseIds) {
    resume = {
      candidateIds: payload.resolvedCaseIds,
      skipped: payload.resolvedSkipped ?? [],
      progress: existing.chunk ?? { ...EMPTY_BULK_CHUNK_PROGRESS },
    }
  } else if (runner.resolve) {
    const plan = await runner.resolve(row, payload)
    Object.assign(payload, plan.extra ?? {})
    await db
      .update(bulkJobs)
      .set({ payload: { ...payload, resolvedCaseIds: plan.candidateIds, resolvedSkipped: plan.skipped } })
      .where(eq(bulkJobs.id, row.id))
    resume = { candidateIds: plan.candidateIds, skipped: plan.skipped, progress: { ...EMPTY_BULK_CHUNK_PROGRESS } }
  } else {
    if (isFolderBulkJobAction(payload.action)) {
      throw new BulkJobServiceError(`The ${payload.action} job has no candidate resolver.`, 'INVALID_INPUT')
    }
    await assertBulkCasesAccess(actorId, row.projectId, payload.action)
    const plan = await resolveBulkCandidates({
      projectId: row.projectId,
      action: payload.action,
      caseIds: payload.caseIds,
      scope: payload.scope,
    })
    await db
      .update(bulkJobs)
      .set({ payload: { ...payload, resolvedCaseIds: plan.targetIds, resolvedSkipped: plan.skipped } })
      .where(eq(bulkJobs.id, row.id))
    resume = { candidateIds: plan.targetIds, skipped: plan.skipped, progress: { ...EMPTY_BULK_CHUNK_PROGRESS } }
  }

  const total = resume.candidateIds.length
  const processedFor = (chunk: BulkChunkProgress) => Math.min(chunk.committedChunks * MAX_IN_LIST, total)
  const progress: BulkJobProgress = {
    phase: 'updating',
    processed: processedFor(resume.progress),
    total,
    changedCount: resume.progress.changed,
    chunk: resume.progress,
    message: runner.label,
  }
  await writeProgress(row.id, progress)

  const result = await runner.run({
    actorId,
    projectId: row.projectId,
    resume,
    onChunkCommitted: async (tx, chunk) => {
      progress.chunk = chunk
      progress.processed = processedFor(chunk)
      progress.changedCount = chunk.changed
      // Same transaction as the chunk (and the heartbeat with it: another connection would
      // wait on this row's lock until the chunk commits).
      await tx.update(bulkJobs).set({ progressPayload: progress, lockedAt: new Date() }).where(eq(bulkJobs.id, row.id))
    },
  }, payload, row)

  progress.phase = 'done'
  progress.processed = total
  progress.changedCount = result.count
  progress.skipped = result.skipped
  progress.message = runner.done(result, payload)
  await writeProgress(row.id, progress)
  return progress
}

async function runBulkCasesJob(row: BulkJob, lastBeat: LastBeat): Promise<BulkJobProgress> {
  const payload = row.payload as BulkCasesJobPayload
  if (payload.targetProjectId) return runCaseTransferJob(row)
  const chunked = CHUNKED_BULK_RUNNERS[payload.action]
  if (chunked) return runChunkedBulkCasesJob(row, chunked)
  if (isFolderBulkJobAction(payload.action)) {
    throw new BulkJobServiceError(`No runner for the ${payload.action} job.`, 'INVALID_INPUT')
  }
  const progress: BulkJobProgress = {
    phase: 'updating',
    processed: 0,
    total: 0,
    message: `Applying ${payload.action}…`,
  }
  await writeProgress(row.id, progress)
  const result = await bulkUpdateCases({
    actorId: row.actorId ?? '',
    projectId: row.projectId,
    action: payload.action,
    caseIds: payload.caseIds,
    scope: payload.scope,
    assignedTo: payload.assignedTo,
    folderId: payload.folderId,
    onChunk: async (done, total) => {
      await heartbeat(lastBeat)
      progress.processed = done
      progress.total = total
      await writeProgress(row.id, progress)
    },
  })
  progress.phase = 'done'
  progress.processed = result.count
  progress.total = result.count
  progress.changedCount = result.count
  progress.skipped = result.skipped
  progress.message = `Updated ${result.count} test cases`
  await writeProgress(row.id, progress)
  return progress
}

async function runBulkAddToRunJob(row: BulkJob, lastBeat: LastBeat): Promise<BulkJobProgress> {
  const payload = row.payload as BulkAddToRunJobPayload
  const earlier = (row.progressPayload ?? {}) as BulkJobProgress
  // The first attempt records where the run stood; a retry keeps it (large-project-pickers task-02).
  const baseline = earlier.addToRun ?? { runId: payload.runId, ...(await runAddBaseline(payload.runId)) }
  const progress: BulkJobProgress = {
    phase: 'adding',
    processed: 0,
    total: payload.caseIds?.length,
    addToRun: baseline,
    message: 'Adding cases to the run…',
  }
  await writeProgress(row.id, progress)
  await heartbeat(lastBeat)
  const result = await addCasesToRun({
    actorId: row.actorId ?? '',
    projectId: row.projectId,
    runId: payload.runId,
    caseIds: payload.caseIds,
    scope: payload.scope,
    selection: payload.selection,
    // BUG-272: other adds to this run are refused while this job works; its own pass.
    exceptJobId: row.id,
    // Real progress: one write per committed chunk of 1,000.
    onChunk: async (done, total) => {
      progress.processed = done
      progress.total = total
      progress.message = `Adding cases to the run… ${done.toLocaleString('en-US')} of ${total.toLocaleString('en-US')}`
      await writeProgress(row.id, progress)
      await heartbeat(lastBeat)
    },
  }).catch((err: unknown) => {
    // BUG-365: a run deleted or sent to the Recycle Bin (at the start check or a chunk) can't come back by a retry:
    // the job fails for good at once, and the drain's undo takes back what it added to a recycled run.
    if (isRunGoneError(err)) {
      throw new TerminalJobError('The run was moved to the Recycle Bin or deleted before the job finished; no more cases were added.')
    }
    throw err
  })
  // Across attempts: rows in the run now minus rows before the first attempt. Cases an earlier attempt added
  // came back as "already in the run" this time; count them as added, not as already present.
  const now = await runAddBaseline(payload.runId)
  const addedCount = now.rowsBefore - baseline.rowsBefore
  progress.phase = 'done'
  progress.addedCount = addedCount
  progress.alreadyPresentCount = Math.max(0, result.alreadyPresentCount - (addedCount - result.addedCount))
  progress.skippedMissingRequired = result.skippedMissingRequired
  progress.skippedUnavailable = result.skippedUnavailable
  progress.stepCount = result.stepCount
  progress.processed = addedCount
  progress.total = addedCount + progress.alreadyPresentCount + result.skippedMissingRequired.count + result.skippedUnavailable
  progress.message = `Added ${addedCount.toLocaleString('en-US')} cases to the run`
  await writeProgress(row.id, progress)
  return progress
}

/**
 * Q1 (b) (Riley, 2026-10-15; testlane-shared.mdc §1): a bulk_add_to_run job that failed for good takes back
 * the run cases it added that have no result yet, from the start position its first attempt recorded.
 * Never throws: a failure is logged and the drain carries on.
 */
async function undoFailedAddsToRunOf(jobIds: string[]): Promise<void> {
  if (jobIds.length === 0) return
  try {
    const rows = await db
      .select({ projectId: bulkJobs.projectId, actorId: bulkJobs.actorId, progress: bulkJobs.progressPayload })
      .from(bulkJobs)
      .where(and(inArray(bulkJobs.id, jobIds), eq(bulkJobs.jobType, 'bulk_add_to_run')))
    for (const r of rows) {
      const start = (r.progress as BulkJobProgress | null)?.addToRun
      if (!start) continue
      await removeUnresultedRunCasesFrom({ projectId: r.projectId, runId: start.runId, startPosition: start.startPosition, actorId: r.actorId })
    }
  } catch (err) {
    logger.error('bulk-jobs: could not take back a failed add-to-run job\'s cases', {
      jobIds,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

type DbOrTx = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0]

/**
 * A job's staged CSV rows go when it finishes for good (BUG-190). A requeued
 * job keeps them: its retry reads them again through `loadChunks`.
 */
async function deleteJobChunks(jobId: string, tx: DbOrTx = db): Promise<void> {
  await tx.delete(bulkJobChunks).where(eq(bulkJobChunks.jobId, jobId))
}

/**
 * Delete succeeded and failed jobs finished more than `olderThanDays` ago; their
 * chunks cascade. Returns how many jobs went. A late rollback or resume of a
 * purged job answers JOB_NOT_FOUND.
 */
export async function purgeBulkJobs(input?: { olderThanDays?: number }): Promise<number> {
  const days = input?.olderThanDays ?? BULK_JOB_RETENTION_DAYS
  const result = await db.execute(sql`
    DELETE FROM bulk_jobs
     WHERE status IN ('succeeded', 'failed')
       AND finished_at < (NOW() - INTERVAL ${days} DAY)
     LIMIT ${PURGE_BATCH}
  `)
  return affectedRows(result)
}

/**
 * Whether this drain may run a job it claimed but hasn't started yet (BUG-325, BUG-345). `held`: it still holds the
 * running row. `retaken`: another drain's reclaim sweep had put the row back in the queue without claiming it, and
 * this drain took it back (no attempt charged: its own claim already charged one, and the job hasn't run since).
 * `skip`: another drain runs it, it finished, or it isn't ready.
 */
async function holdOrRetake(jobId: string, workerId: string): Promise<'held' | 'retaken' | 'skip'> {
  const [row] = await db.select({ id: bulkJobs.id }).from(bulkJobs).where(heldBy(jobId, workerId)).limit(1)
  if (row) return 'held'
  const retake = await db.execute(sql`
    UPDATE bulk_jobs
       SET status = 'running', locked_by = ${workerId}, locked_at = NOW()
     WHERE id = ${jobId}
       AND status = 'queued'
       AND ready = 1
  `)
  return affectedRows(retake) === 1 ? 'retaken' : 'skip'
}

/** The claim: this drain's worker id holds the job and it is still running (BUG-325, BUG-374). */
function heldBy(jobId: string, workerId: string): SQL {
  return and(eq(bulkJobs.id, jobId), eq(bulkJobs.lockedBy, workerId), eq(bulkJobs.status, 'running')) as SQL
}

/** How a drain ends a job it dispatched. */
export type ClaimEnd =
  | { kind: 'continue' }
  | { kind: 'succeeded'; resultEntityId: string | null; progress: BulkJob['progressPayload'] }
  | { kind: 'failed'; message: string; terminal: boolean }

/**
 * BUG-374: end a job this drain dispatched, only if it still holds the claim. A job whose lease lapsed may have been
 * taken back and claimed by another drain (or failed for good by the lease sweep) while this one ran it: then the
 * write changes no row, and this drain does nothing more for it (no chunk delete, no failed-import report; the
 * caller skips its counters, clean-up hooks and notification). Returns whether the end landed.
 */
async function endClaim(row: BulkJob, workerId: string, end: ClaimEnd): Promise<boolean> {
  const claim = heldBy(row.id, workerId)
  let landed: boolean
  if (end.kind === 'continue') {
    // BUG-318: neither success nor failure. Back in the queue with the claim's attempt given back; the job wrote its
    // own progress (never `row.progressPayload`, the value from the claim), chunks kept.
    const result = await db
      .update(bulkJobs)
      .set({
        status: 'queued',
        lockedAt: null,
        lockedBy: null,
        lastError: null,
        attempts: sql`GREATEST(${bulkJobs.attempts} - 1, 0)`,
      })
      .where(claim)
    landed = affectedRows(result) > 0
  } else if (end.kind === 'succeeded') {
    landed = await db.transaction(async (tx) => {
      const result = await tx
        .update(bulkJobs)
        .set({
          status: 'succeeded',
          resultEntityId: end.resultEntityId,
          progressPayload: end.progress,
          lastError: null,
          lockedAt: null,
          lockedBy: null,
          finishedAt: new Date(),
          // WI-141 (D1): with the job's end, in the same write: a Testiny import's API key goes.
          ...(row.jobType === 'import_run' ? { payload: sql`JSON_REMOVE(${bulkJobs.payload}, '$.apiKeyCiphertext')` } : {}),
        })
        .where(claim)
      // Nothing written: nothing to roll back, and the chunks belong to the drain that holds the job.
      if (affectedRows(result) === 0) return false
      await deleteJobChunks(row.id, tx)
      return true
    })
  } else {
    const result = await db
      .update(bulkJobs)
      .set({
        status: end.terminal ? 'failed' : 'queued',
        lastError: end.message,
        lockedAt: null,
        lockedBy: null,
        ...(end.terminal ? { finishedAt: new Date() } : {}),
        // WI-141 (D1): a Testiny import that failed for good keeps no copy of its API key; a retry needs it.
        ...(end.terminal && row.jobType === 'import_run' ? { payload: sql`JSON_REMOVE(${bulkJobs.payload}, '$.apiKeyCiphertext')` } : {}),
        // WI-116: a CSV import that failed for good says so in the same write: nothing of it is shown, and the
        // dialog reads the progress the moment it sees the failure.
        ...(end.terminal && row.jobType === 'import_run' && !isTestinyImportPayload(row.payload)
          ? { progressPayload: failedCsvImportProgress(bulkJobs.progressPayload) }
          : {}),
      })
      .where(claim)
    landed = affectedRows(result) > 0
    if (landed && end.terminal) {
      // After the write that landed, so a drain that lost the job never records a failed import another drain is
      // still running; it reads the chunks and the progress, so before they go.
      if (row.jobType === 'import_run') await recordFailedImportReport(row)
      await deleteJobChunks(row.id)
    }
  }
  if (!landed) {
    logger.warn('bulk-jobs: lost a claimed job to another drain; its end was not written', {
      jobId: row.id,
      workerId,
      end: end.kind,
      ...(end.kind === 'failed' ? { error: end.message } : {}),
    })
  }
  return landed
}

/** Specs only: `endClaim` on the job as it is now. */
export async function endClaimForTests(jobId: string, workerId: string, end: ClaimEnd): Promise<boolean> {
  const [row] = await db.select().from(bulkJobs).where(eq(bulkJobs.id, jobId)).limit(1)
  if (!row) throw new Error(`no job ${jobId}`)
  return endClaim(row, workerId, end)
}

/** Specs only: `holdOrRetake` as the drain's loop calls it. */
export async function holdOrRetakeForTests(jobId: string, workerId: string): Promise<'held' | 'retaken' | 'skip'> {
  return holdOrRetake(jobId, workerId)
}

let drainChain: Promise<void> = Promise.resolve()

/** BUG-205, BUG-318: whether a drain's result calls for another drain in the same chain. */
function shouldChainDrain(result: DrainBulkJobsResult): boolean {
  const ran = result.succeeded + result.failed + result.requeued + result.continued
  return ran > 0 && (result.continued > 0 || result.full)
}

/**
 * Serialize in-process drain so two enqueue kicks cannot run 50k inserts in parallel.
 * BUG-318: a drain that continued a long job chains one more, so the job resumes at once
 * whether or not the scheduler tick runs (BUG-205).
 * BUG-205: a drain whose claim took its whole limit chains one more too, so a burst of more than 20 jobs (or more
 * reclaimed jobs than one drain takes) all run from one kick. A job a failed attempt put back in the queue is left
 * out of the rest of the chain (`excludeIds`): it waits for the next drain, so a passing error doesn't use up its
 * attempts in seconds. A drain that ran nothing (its claim was all taken back by other drains) ends the chain.
 */
export function kickDrainBulkJobs(options?: { excludeIds?: string[] }): Promise<void> {
  const excluded = new Set(options?.excludeIds ?? [])
  drainChain = drainChain
    .then(async () => {
      const drainOnce = async () => {
        const result = await drainBulkJobs({ limit: 20, excludeIds: [...excluded] })
        for (const id of result.requeuedIds) excluded.add(id)
        return result
      }
      let result = await drainOnce()
      // BUG-339: a stopping server doesn't chain: the next process's drain resumes the job.
      while (shouldChainDrain(result) && !isBulkJobStopping()) result = await drainOnce()
    })
    .catch((err) => {
      logger.error('bulk-jobs: drain kick failed', {
        error: err instanceof Error ? err.message : String(err),
      })
    })
  return drainChain
}

/**
 * F1/FU-1: a run_create job a schedule fired that failed for good records `schedule.fire_failed` with the job's
 * error, as a small fire's failure does. The claim already moved the schedule on, so the slot never fires again.
 * Reads only the payload's `scheduledRun` (a payload can carry 125,000 case ids). Never throws.
 */
async function recordFailedScheduledFiresOf(jobIds: string[]): Promise<void> {
  if (jobIds.length === 0) return
  try {
    const rows = await db
      .select({
        projectId: bulkJobs.projectId,
        actorId: bulkJobs.actorId,
        lastError: bulkJobs.lastError,
        scheduledRun: sql<unknown>`JSON_EXTRACT(${bulkJobs.payload}, '$.scheduledRun')`,
      })
      .from(bulkJobs)
      .where(
        and(
          inArray(bulkJobs.id, jobIds),
          eq(bulkJobs.jobType, 'run_create'),
          sql`JSON_EXTRACT(${bulkJobs.payload}, '$.scheduledRun') IS NOT NULL`,
        ),
      )
    for (const r of rows) {
      const ref = (typeof r.scheduledRun === 'string' ? JSON.parse(r.scheduledRun) : r.scheduledRun) as ScheduledRunJobRef | null
      if (!ref?.scheduleId) continue
      await recordScheduleFireFailed({
        projectId: r.projectId,
        scheduleId: ref.scheduleId,
        actorId: r.actorId,
        reason: (r.lastError ?? 'The background job that builds the run failed.').slice(0, 500),
        slot: ref.slot,
        nextFireAt: ref.nextFireAt ?? null,
        trigger: ref.trigger,
      })
    }
  } catch (err) {
    logger.error('bulk-jobs: could not record a failed scheduled fire', {
      jobIds,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

/** A plan's member case ids in position order (the plan_set_cases baseline). */
async function planCaseIdsInOrder(planId: string): Promise<string[]> {
  const rows = await db
    .select({ testCaseId: testPlanCases.testCaseId })
    .from(testPlanCases)
    .where(eq(testPlanCases.testPlanId, planId))
    .orderBy(asc(testPlanCases.position))
  return rows.map((r) => r.testCaseId)
}

/**
 * F1/FU-1: a plan_set_cases job changing an existing plan that failed for good puts the plan's cases back to the
 * list, in order, its first attempt recorded (`planBefore`), through setPlanCases (chunked, as the job's actor, with
 * the job's id so its own checks pass). A building job is discarded instead (discardPartialPlansOf). Never throws:
 * a failure is logged and the drain carries on.
 */
async function undoFailedPlanCaseChangesOf(jobIds: string[]): Promise<void> {
  if (jobIds.length === 0) return
  try {
    const rows = await db
      .select({ id: bulkJobs.id, projectId: bulkJobs.projectId, actorId: bulkJobs.actorId, progress: bulkJobs.progressPayload })
      .from(bulkJobs)
      .where(
        and(
          inArray(bulkJobs.id, jobIds),
          eq(bulkJobs.jobType, 'plan_set_cases'),
          sql`COALESCE(${jsonText(bulkJobs.payload, '$.building')}, 'false') <> 'true'`,
        ),
      )
    for (const r of rows) {
      const before = asProgress(r.progress).planBefore
      if (!before) continue
      try {
        await setPlanCases({
          actorId: r.actorId ?? '',
          projectId: r.projectId,
          planId: before.planId,
          caseIds: before.caseIds,
          exceptJobId: r.id,
        })
        logger.info('bulk-jobs: put back a failed plan job\'s cases', { jobId: r.id, planId: before.planId, caseCount: before.caseIds.length })
      } catch (err) {
        logger.error('bulk-jobs: could not put back a failed plan job\'s cases', {
          jobId: r.id,
          planId: before.planId,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
  } catch (err) {
    logger.error('bulk-jobs: could not undo failed plan jobs', {
      jobIds,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

/** For specs: the final-failure undo of plan_set_cases jobs (`undoFailedPlanCaseChangesOf`). */
export async function undoFailedPlanCaseChangesForTests(jobIds: string[]): Promise<void> {
  await undoFailedPlanCaseChangesOf(jobIds)
}

/**
 * F1/FU-1: a plan_set_cases job building a plan (`payload.building`) that failed for good leaves no partial plan
 * behind: the plan and its case rows go. Reads two JSON paths only. Never throws.
 */
async function discardPartialPlansOf(jobIds: string[]): Promise<void> {
  if (jobIds.length === 0) return
  try {
    const rows = await db
      .select({ projectId: bulkJobs.projectId, planId: jsonText(bulkJobs.payload, '$.planId') })
      .from(bulkJobs)
      .where(
        and(
          inArray(bulkJobs.id, jobIds),
          eq(bulkJobs.jobType, 'plan_set_cases'),
          sql`${jsonText(bulkJobs.payload, '$.building')} = 'true'`,
        ),
      )
    for (const r of rows) {
      if (r.planId) await discardBuildingPlan(r.projectId, r.planId)
    }
  } catch (err) {
    logger.error('bulk-jobs: could not discard a partly built plan', {
      jobIds,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

/**
 * F1: a run_create / run_duplicate job that failed for good leaves no partial
 * run behind. Never throws: a failure is logged and the drain carries on.
 */
async function discardPartialRunsOf(jobIds: string[]): Promise<void> {
  if (jobIds.length === 0) return
  try {
    const rows = await db
      .select({ projectId: bulkJobs.projectId, runId: bulkJobs.resultEntityId })
      .from(bulkJobs)
      .where(and(inArray(bulkJobs.id, jobIds), inArray(bulkJobs.jobType, ['run_create', 'run_duplicate'])))
    for (const r of rows) {
      if (r.runId) await discardPartialRun(r.projectId, r.runId)
    }
  } catch (err) {
    logger.error('bulk-jobs: could not discard a partly built run', {
      jobIds,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

/**
 * BUG-273: the RBAC org mode a job's dispatch runs in: `org` with its project's org, so a Super Admin who
 * switched org since queuing it is still checked where the job's project is. Undefined (the default
 * `session` mode) when the project row is gone; the dispatch then fails as it did before.
 */
async function jobProjectOrgMode(projectId: string): Promise<RbacOrgMode | undefined> {
  const [project] = await db.select({ orgId: projects.orgId }).from(projects).where(eq(projects.id, projectId)).limit(1)
  return project ? { kind: 'org', orgId: project.orgId } : undefined
}

/**
 * BUG-561: the clean-up after a job's final failure, shared by the drain and the lease sweep so their lists can't
 * drift. Runs each hook in this order (the copy discard before the import discard before the clone hand-over before
 * the delete restore) for the given jobs, inside `runWithRbacScope` in the `org` mode of the jobs' project org, as
 * the dispatch is (BUG-273): a Super Admin who switched org since is checked where the job's project is. Jobs are
 * grouped by org (the sweep's list can hold several); a job whose project is gone runs in the default `session` mode,
 * never skipped. Reads `id` and `project_id` only. Every hook already never throws; a group that does anyway is
 * logged and the next goes on. Notifications stay with the callers, after the hooks.
 */
export async function runFinalFailureHooks(jobIds: string[]): Promise<void> {
  if (jobIds.length === 0) return
  for (const group of await groupJobsByProjectOrg(jobIds)) {
    try {
      await runWithRbacScope(async () => {
        await discardPartialRunsOf(group.jobIds)
        await discardPartialPlansOf(group.jobIds)
        await undoFailedPlanCaseChangesOf(group.jobIds)
        await recordFailedScheduledFiresOf(group.jobIds)
        await undoFailedAddsToRunOf(group.jobIds)
        await repairFailedCaseMovesOf(group.jobIds)
        await discardFailedCopiesOf(group.jobIds)
        await discardFailedImportsOf(group.jobIds)
        await failProjectClonesOf(group.jobIds)
        await restoreArchivedAfterFailedDeleteOf(group.jobIds)
        await recordFailedRunPurgeOf(group.jobIds)
        // PRJA-4345: a milestone report whose job failed for good without its runner ending it.
        await failMilestoneReportsOf(group.jobIds)
      }, group.mode)
    } catch (err) {
      logger.error('bulk-jobs: final-failure clean-up failed', {
        jobIds: group.jobIds,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }
}

type RevealedJobEnd = {
  jobId: string
  /** The progress the job ends with: its stored progress, `phase: 'done'` and its done message. */
  progress: BulkJobProgress
  /** A CSV import's Import history entry, written from its chunks before they go. */
  importReport: CsvImportReportJob | null
}

/**
 * BUG-548, BUG-562 (Riley, 2026-11-16, "Yes, succeeded", BUG-546's rule): a job that has revealed its rows counts as
 * succeeded. Of the given jobs, the ones that end succeeded instead of failed: a CSV import (an `import_run` whose
 * `source` isn't `testiny`) or a copy (`bulk_cases` with `action: 'copy'`: Clone, Copy, copy to a project, folder
 * copy) whose `payload.revealed` is set (`revealBuiltBy`). Each with its done progress, built from the stored
 * `progress_payload` (never the claim's copy): kept as it is when it already says `done`; otherwise the import's
 * per-chunk totals (complete: every chunk committed before the reveal) or the copy's chunk count, with the message the
 * runner writes. Reads JSON paths and the progress, never a whole payload. Never throws: on an error none counts, and
 * the jobs fail as before.
 */
async function revealedJobEnds(jobIds: string[]): Promise<RevealedJobEnd[]> {
  if (jobIds.length === 0) return []
  try {
    const out: RevealedJobEnd[] = []
    for (const part of chunk([...new Set(jobIds)], MAX_IN_LIST)) {
      const rows = await db
        .select({
          id: bulkJobs.id,
          jobType: bulkJobs.jobType,
          projectId: bulkJobs.projectId,
          actorId: bulkJobs.actorId,
          progress: bulkJobs.progressPayload,
          revealed: jsonText(bulkJobs.payload, '$.revealed'),
          source: jsonText(bulkJobs.payload, '$.source'),
          action: jsonText(bulkJobs.payload, '$.action'),
          preset: jsonText(bulkJobs.payload, '$.preset'),
          targetProjectId: jsonText(bulkJobs.payload, '$.targetProjectId'),
          importId: jsonText(bulkJobs.payload, '$.importId'),
          totalRows: jsonNumber(bulkJobs.payload, '$.totalRows'),
          candidates: sql<number | null>`JSON_LENGTH(${bulkJobs.payload}, '$.resolvedCaseIds')`.mapWith((v: unknown) =>
            v === null || v === undefined ? null : Number(v),
          ),
        })
        .from(bulkJobs)
        .where(and(inArray(bulkJobs.id, part), inArray(bulkJobs.jobType, ['import_run', 'bulk_cases'])))
      for (const row of rows) {
        if (row.revealed !== 'true') continue
        const stored = asProgress(row.progress)
        if (row.jobType === 'import_run' && row.source !== 'testiny' && row.importId) {
          const { discarded: _discarded, ...rest } = stored as BulkJobProgress & { discarded?: boolean }
          out.push({
            jobId: row.id,
            progress: stored.phase === 'done' ? rest : { ...rest, phase: 'done', message: csvImportDoneMessage(rest.errorCount) },
            importReport: {
              jobId: row.id,
              projectId: row.projectId,
              actorId: row.actorId,
              importId: row.importId,
              totalRows: row.totalRows ?? 0,
            },
          })
          continue
        }
        if (row.jobType !== 'bulk_cases' || row.action !== 'copy') continue
        if (stored.phase === 'done') {
          out.push({ jobId: row.id, progress: stored, importReport: null })
          continue
        }
        const changed = (stored.chunk as BulkChunkProgress | undefined)?.changed ?? stored.changedCount ?? 0
        let message: string
        if (row.targetProjectId) {
          let targetName: string | null = null
          if (row.targetProjectId !== row.projectId) {
            const [target] = await db.select({ name: projects.name }).from(projects).where(eq(projects.id, row.targetProjectId)).limit(1)
            targetName = target?.name ?? null
          }
          message = transferDoneHead(changed, false, targetName)
        } else {
          message = copyDoneMessage(changed, (row.preset ?? undefined) as BulkCasesJobPayload['preset'])
        }
        out.push({
          jobId: row.id,
          progress: {
            ...stored,
            phase: 'done',
            processed: stored.total ?? row.candidates ?? changed,
            changedCount: changed,
            message,
          },
          importReport: null,
        })
      }
    }
    return out
  } catch (err) {
    logger.error('bulk-jobs: could not read which failed jobs had revealed their rows', {
      jobIds,
      error: err instanceof Error ? err.message : String(err),
    })
    return []
  }
}

/** BUG-548: a revealed CSV import's Import history entry, from its chunks. Never throws (the job ends regardless). */
async function recordRevealedImportReport(end: RevealedJobEnd): Promise<void> {
  if (!end.importReport) return
  try {
    await recordCsvImportReport(end.importReport)
  } catch (err) {
    logger.error('bulk-jobs: could not record a revealed import\'s report', {
      jobId: end.jobId,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

/** BUG-561: the jobs grouped by their project's org mode (`undefined` for a project or job row that is gone). */
async function groupJobsByProjectOrg(jobIds: string[]): Promise<Array<{ mode: RbacOrgMode | undefined; jobIds: string[] }>> {
  const unique = [...new Set(jobIds)]
  const projectOf = new Map<string, string>()
  for (const part of chunk(unique, MAX_IN_LIST)) {
    const rows = await db.select({ id: bulkJobs.id, projectId: bulkJobs.projectId }).from(bulkJobs).where(inArray(bulkJobs.id, part))
    for (const row of rows) projectOf.set(row.id, row.projectId)
  }
  const modeOf = new Map<string, RbacOrgMode | undefined>()
  for (const projectId of new Set(projectOf.values())) modeOf.set(projectId, await jobProjectOrgMode(projectId))
  const groups = new Map<string, { mode: RbacOrgMode | undefined; jobIds: string[] }>()
  for (const jobId of unique) {
    const projectId = projectOf.get(jobId)
    const mode = projectId === undefined ? undefined : modeOf.get(projectId)
    const key = mode?.kind === 'org' ? mode.orgId : ''
    let group = groups.get(key)
    if (!group) {
      group = { mode, jobIds: [] }
      groups.set(key, group)
    }
    group.jobIds.push(jobId)
  }
  return [...groups.values()]
}

export async function drainBulkJobs(input?: {
  limit?: number
  workerId?: string
  /** BUG-205: jobs this drain must not claim (a chain's own re-queued jobs). */
  excludeIds?: string[]
}): Promise<DrainBulkJobsResult> {
  const limit = Math.min(Math.max(input?.limit ?? 5, 1), 20)
  const workerId = (input?.workerId ?? `${defaultWorkerId()}:${createId()}`).slice(0, 64)
  const excludeIds = (input?.excludeIds ?? []).slice(0, MAX_IN_LIST)
  // BUG-339: a tick or kick that arrives during shutdown claims nothing.
  if (isBulkJobStopping()) {
    return { claimed: 0, succeeded: 0, failed: 0, requeued: 0, reclaimed: 0, continued: 0, full: false, requeuedIds: [] }
  }

  try {
    const purged = await purgeBulkJobs()
    if (purged > 0) logger.info('bulk-jobs: purged finished jobs', { purged, olderThanDays: BULK_JOB_RETENTION_DAYS })
  } catch (err) {
    // Housekeeping only: a purge error must never stop the drain.
    logger.error('bulk-jobs: purge failed', { error: err instanceof Error ? err.message : String(err) })
  }
  // BUG-547: hidden rows a failed job's discard left (or a purged job's) go here; never stops the drain.
  try {
    await discardOrphanedBuilds({ olderThanMinutes: BULK_JOB_LEASE_MINUTES })
  } catch (err) {
    logger.error('bulk-jobs: orphaned-build sweep failed', { error: err instanceof Error ? err.message : String(err) })
  }

  const reclaimQueued = await db.execute(sql`
    UPDATE bulk_jobs
       SET status = 'queued', locked_at = NULL, locked_by = NULL
     WHERE status = 'running'
       AND locked_at < (NOW() - INTERVAL ${sql.raw(String(BULK_JOB_LEASE_MINUTES))} MINUTE)
       AND attempts < ${BULK_JOB_MAX_ATTEMPTS}
  `)
  // F8: select the IDs each failing sweep will touch, so each gets its one notification.
  const reclaimFailedWhere = sql`status = 'running'
       AND locked_at < (NOW() - INTERVAL ${sql.raw(String(BULK_JOB_LEASE_MINUTES))} MINUTE)
       AND attempts >= ${BULK_JOB_MAX_ATTEMPTS}`
  const expiredIds = await selectJobIds(reclaimFailedWhere)
  // BUG-548, BUG-562: a CSV import or copy that revealed its rows ends succeeded, not failed: the crash came after the
  // reveal. Same condition plus its id, so a job another drain took back in between is left alone. Its import report
  // is written from its chunks, then the chunks go (the failed jobs' chunk delete below joins on `failed`).
  const sweptRevealed = await revealedJobEnds(expiredIds)
  const sweptRevealedIds = new Set(sweptRevealed.map((end) => end.jobId))
  const reclaimFailedIds = expiredIds.filter((id) => !sweptRevealedIds.has(id))
  const reclaimSucceededIds: string[] = []
  for (const end of sweptRevealed) {
    try {
      const result = await db
        .update(bulkJobs)
        .set({
          status: 'succeeded',
          progressPayload: end.progress,
          lastError: null,
          lockedAt: null,
          lockedBy: null,
          finishedAt: new Date(),
        })
        .where(and(reclaimFailedWhere, eq(bulkJobs.id, end.jobId)))
      if (affectedRows(result) === 0) continue
      reclaimSucceededIds.push(end.jobId)
      await recordRevealedImportReport(end)
      await deleteJobChunks(end.jobId)
      logger.info('bulk-jobs: a swept job that failed after its reveal counts as succeeded', { jobId: end.jobId })
    } catch (err) {
      logger.error('bulk-jobs: could not end a swept revealed job as succeeded', {
        jobId: end.jobId,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }
  const reclaimFailed = reclaimFailedIds.length === 0 ? null : await db.execute(sql`
    UPDATE bulk_jobs
       SET status = 'failed',
           locked_at = NULL,
           locked_by = NULL,
           last_error = 'Lease expired while running',
           finished_at = NOW(),
           progress_payload = CASE
             WHEN job_type = 'import_run'
              AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.source')), '') <> 'testiny'
             THEN ${failedCsvImportProgress(sql.raw('progress_payload'))}
             ELSE progress_payload
           END
     WHERE ${reclaimFailedWhere}
       AND ${inArray(bulkJobs.id, reclaimFailedIds)}
  `)
  // WI-116: a swept CSV import gets its failed report too, from its chunks, so before they go. BUG-564: so does a
  // swept Testiny import, from its stored progress.
  await recordSweptImportReports(reclaimFailedIds)
  // BUG-204: a staging job times out 30 minutes after its newest chunk arrived (its own
  // creation when none has), so a long upload isn't failed while chunks still arrive.
  const staleUnreadyWhere = sql`status = 'queued'
       AND ready = 0
       AND COALESCE(
             (SELECT MAX(ch.created_at) FROM bulk_job_chunks ch WHERE ch.job_id = bulk_jobs.id),
             bulk_jobs.created_at
           ) < (NOW() - INTERVAL 30 MINUTE)`
  const staleUnreadyIds = await selectJobIds(staleUnreadyWhere)
  const staleUnready = staleUnreadyIds.length === 0 ? null : await db.execute(sql`
    UPDATE bulk_jobs
       SET status = 'failed',
           last_error = 'Import staging timed out before chunks were marked ready',
           finished_at = NOW()
     WHERE ${staleUnreadyWhere}
       AND ${inArray(bulkJobs.id, staleUnreadyIds)}
  `)
  // Both sweeps end jobs for good: drop their staged chunks. The join re-checks
  // the status, so a job another worker claimed in between keeps its chunks.
  for (const ids of chunk([...reclaimFailedIds, ...staleUnreadyIds])) {
    await db.execute(sql`
      DELETE ch FROM bulk_job_chunks ch
        JOIN bulk_jobs j ON j.id = ch.job_id
       WHERE j.status = 'failed'
         AND ${inArray(sql.raw('j.id'), ids)}
    `)
  }
  // BUG-561: the final-failure clean-up, in each job's project org.
  await runFinalFailureHooks(reclaimFailedIds)
  // WI-141 (D1): a swept Testiny import keeps no copy of its API key.
  await wipeTestinyKeyOf(reclaimFailedIds)
  await notifyBulkJobsFinished([...reclaimFailedIds, ...staleUnreadyIds, ...reclaimSucceededIds])
  // BUG-319: a project left `deleting` with no live delete job goes back to Archived, before the claim.
  await recoverStuckProjectDeletes()
  // BUG-563: a failed clone whose removal failed a day ago (back to `building`, hidden) is removed again.
  await retryFailedCloneRemovals()
  const reclaimed =
    affectedRows(reclaimQueued) + affectedRows(reclaimFailed) + affectedRows(staleUnready) + reclaimSucceededIds.length

  await db.execute(sql`
    UPDATE bulk_jobs
       SET status = 'running',
           locked_at = NOW(),
           locked_by = ${workerId},
           attempts = attempts + 1,
           started_at = COALESCE(started_at, NOW())
     WHERE status = 'queued'
       AND ready = 1
       ${excludeIds.length > 0 ? sql`AND ${notInArray(bulkJobs.id, excludeIds)}` : sql``}
     ORDER BY id
     LIMIT ${limit}
  `)

  const claimed = await db
    .select()
    .from(bulkJobs)
    .where(and(eq(bulkJobs.lockedBy, workerId), eq(bulkJobs.status, 'running')))

  let succeeded = 0
  let failed = 0
  let requeued = 0
  let continued = 0
  const requeuedIds: string[] = []

  for (const [index, claimedRow] of claimed.entries()) {
    const lastBeat: LastBeat = { at: Date.now(), workerId }
    let finishedForGood = false
    let row = claimedRow
    // BUG-325, BUG-345: a job that waited behind others may have passed its lease while a runner that renews only its
    // own row ran, and another drain's sweep took it back. A row another drain holds is skipped (that drain runs it;
    // this one must not run it a second time). A row back in the queue, unclaimed, is taken back and run now, so it
    // never waits for someone's next bulk action. The first row was just claimed: no check.
    if (index > 0) {
      const hold = await holdOrRetake(claimedRow.id, workerId)
      if (hold === 'skip') {
        logger.warn('bulk-jobs: skipped a claimed job another drain took back', { jobId: claimedRow.id, workerId })
        continue
      }
      if (hold === 'retaken') {
        // Run the row as it is now: its progress_payload is what a resume reads.
        const [fresh] = await db.select().from(bulkJobs).where(eq(bulkJobs.id, claimedRow.id))
        if (!fresh) continue
        row = fresh
        logger.info('bulk-jobs: took back a claimed job another drain had re-queued', { jobId: row.id, workerId })
      }
    }
    try {
      // BUG-339: once the server is stopping, a claimed job that hasn't started goes back untouched, like a slice.
      const currentRow = row
      // BUG-273: a job acts in its own project's org, whatever org its actor (a Super Admin) has switched to since.
      // Read before the dispatch: `project_delete` removes the project row (and this job's, by cascade) at the end.
      const stopping = isBulkJobStopping()
      const jobOrgMode = stopping ? undefined : await jobProjectOrgMode(currentRow.projectId)
      const outcome: Awaited<ReturnType<typeof dispatchJob>> = stopping
        ? { continueLater: true }
        : // BUG-340: each job's permission checks start from an empty request store, so a role removed after the
          // post is seen at the next dispatch (the 5 s process cache at worst), not answered from the posting
          // request's store, which the kick's after() chain would otherwise share for the whole chain.
          // BUG-273: that store takes the `org` mode of the job's project org (a Super Admin's checks run there;
          // everyone else stays in their home org); a project gone since the claim keeps the default mode.
          await runWithRbacScope(() => dispatchJob(currentRow, lastBeat), jobOrgMode)
      // BUG-374: a drain ends only a claim it still holds; a job lost to another drain is left to that drain, with no
      // counter, clean-up hook or notification here.
      if (outcome.continueLater) {
        // BUG-318: nothing ended: no repair hook and no notification.
        if (!(await endClaim(row, workerId, { kind: 'continue' }))) continue
        continued += 1
        continue
      }
      const ended = await endClaim(row, workerId, {
        kind: 'succeeded',
        resultEntityId: outcome.resultEntityId ?? row.resultEntityId,
        progress: outcome.progress ?? row.progressPayload,
      })
      if (!ended) continue
      succeeded += 1
      finishedForGood = true
    } catch (err) {
      const message = truncateError(err instanceof Error ? err.message : 'Unknown bulk-job error')
      // WI-102: a refusal a retry can't change ends the job at once.
      const terminal = row.attempts >= BULK_JOB_MAX_ATTEMPTS || err instanceof TerminalJobError
      // BUG-548, BUG-562: a CSV import or copy that revealed its rows ends succeeded in this write, never failed then
      // flipped (the Import dialog reads the progress the moment it sees a failure). No failure hooks; a success notice.
      const [revealed] = terminal ? await revealedJobEnds([row.id]) : []
      if (revealed) {
        // Before the success write deletes the chunks, as runImportJob writes it.
        await recordRevealedImportReport(revealed)
        const ended = await endClaim(row, workerId, {
          kind: 'succeeded',
          resultEntityId: row.resultEntityId,
          progress: revealed.progress,
        })
        if (!ended) continue
        logger.info('bulk-jobs: a job that failed after its reveal counts as succeeded', {
          jobId: row.id,
          jobType: row.jobType,
          attempts: row.attempts,
          error: message,
        })
        succeeded += 1
        finishedForGood = true
      } else {
        const nextStatus = terminal ? ('failed' as const) : ('queued' as const)
        // BUG-374: a lost claim stops here, before every counter, the requeued list, the log, the hooks and the notice.
        if (!(await endClaim(row, workerId, { kind: 'failed', message, terminal }))) continue
        logger.error('bulk-jobs: job failed', {
          jobId: row.id,
          jobType: row.jobType,
          attempts: row.attempts,
          code: nextStatus,
          error: message,
        })
        if (terminal) {
          failed += 1
          // BUG-561: the final-failure clean-up, in the job's project org (as its dispatch).
          await runFinalFailureHooks([row.id])
        } else {
          requeued += 1
          requeuedIds.push(row.id)
        }
        finishedForGood = terminal
      }
    }
    // Never throws, so the drain carries on exactly as before if the write fails.
    if (finishedForGood) await notifyBulkJobFinished(row.id)
  }

  return {
    claimed: claimed.length,
    succeeded,
    failed,
    requeued,
    reclaimed,
    continued,
    full: claimed.length >= limit,
    requeuedIds,
  }
}

// ---------------------------------------------------------------------------
// Job lists (F8 Background Jobs tab, F12 admin page). Light columns only:
// payload and progress_payload never travel whole, which keeps polling safe.
// ---------------------------------------------------------------------------

export type BulkJobListState = 'active' | 'finished' | 'all'

export type ListBulkJobsInput = (
  | { scope: 'mine'; actorId: string }
  | {
      scope: 'org'
      actorId: string
      projectId?: string
      status?: BulkJobStatus
      jobType?: BulkJobType
    }
) & {
  limit?: number
  before?: string | null
  state?: BulkJobListState
  /** WI-122: add the list's total (every filter, no cursor), capped at 10,000. */
  includeTotal?: boolean
}

export type BulkJobListItem = {
  id: string
  projectId: string
  projectKey: string
  projectName: string
  /** BUG-255: the slug of the project's org; a Super Admin's own jobs can be in any org. */
  orgSlug: string
  jobType: BulkJobType
  action: string | null
  label: string
  status: BulkJobStatus
  processed: number | null
  total: number | null
  errorCount: number | null
  message: string | null
  lastError: string | null
  attempts: number
  /** Run or plan ref for run and plan jobs, when it resolves. */
  entityKey: string | null
  /** BUG-231: copy, move and rollback jobs: the project and folder their Open link goes to. */
  resultProjectKey: string | null
  resultFolderId: string | null
  resultEntityId: string | null
  actorId: string | null
  actorName: string | null
  createdAt: Date
  startedAt: Date | null
  finishedAt: Date | null
}

export type BulkJobList = {
  items: BulkJobListItem[]
  /** Queued and running jobs in the same scope (state and status filters aside). */
  activeCount: number
  /** With `includeTotal`: the filtered list's total (null when the count ran out of time) and whether it is the cap. */
  total?: number | null
  totalCapped?: boolean
}

const ACTIVE_STATUSES: BulkJobStatus[] = ['queued', 'running']
const FINISHED_STATUSES: BulkJobStatus[] = ['succeeded', 'failed']

async function bulkJobsTotal(conditions: SQL[]): Promise<{ total: number | null; totalCapped: boolean }> {
  const count = await cappedCount(
    db.select({ one: sql`1` }).from(bulkJobs).innerJoin(projects, eq(projects.id, bulkJobs.projectId)).where(and(...conditions)),
  )
  return { total: count.total, totalCapped: count.capped }
}

export async function listBulkJobs(input: ListBulkJobsInput): Promise<BulkJobList> {
  const limit = Math.min(Math.max(input.limit ?? 20, 1), 100)
  const state = input.state ?? 'all'

  // Scope: the actor's own jobs, or (org admins only) every job in their org.
  const scopeConds = []
  if (input.scope === 'mine') {
    scopeConds.push(eq(bulkJobs.actorId, input.actorId))
  } else {
    const actor = await getActorOrgAccess(input.actorId)
    if (!actor?.isActive || !isOrgAdminLevel(actor.level)) {
      throw new InsufficientPermissionsError()
    }
    scopeConds.push(eq(projects.orgId, actor.orgId))
    if (input.projectId) {
      const [project] = await db
        .select({ id: projects.id })
        .from(projects)
        .where(and(eq(projects.id, input.projectId), eq(projects.orgId, actor.orgId)))
        .limit(1)
      if (!project) throw new BulkJobServiceError('Project not found.', 'PROJECT_NOT_FOUND')
      scopeConds.push(eq(bulkJobs.projectId, input.projectId))
    }
    if (input.jobType) scopeConds.push(eq(bulkJobs.jobType, input.jobType))
  }

  const listConds = [...scopeConds]
  if (state === 'active') listConds.push(inArray(bulkJobs.status, ACTIVE_STATUSES))
  if (state === 'finished') listConds.push(inArray(bulkJobs.status, FINISHED_STATUSES))
  if (input.scope === 'org' && input.status) listConds.push(eq(bulkJobs.status, input.status))
  // The total counts every filter but not the cursor; it reads no JSON column (cappedCount).
  const totalConds = [...listConds]
  if (input.before) listConds.push(lt(bulkJobs.id, input.before))

  // BUG-310: a deferred join, as `selectAuditRows` (BUG-215). The sort reads ids only, with the same joins (the org
  // scope filters on `projects`), conditions, cursor and limit; the page's rows, with their JSON fields, are then
  // read by id and put back in that order. Sorting the full rows would carry the JSON in the sort buffer.
  const page = await db
    .select({ id: bulkJobs.id })
    .from(bulkJobs)
    .innerJoin(projects, eq(projects.id, bulkJobs.projectId))
    .innerJoin(organisations, eq(organisations.id, projects.orgId))
    .where(and(...listConds))
    .orderBy(desc(bulkJobs.id))
    .limit(limit)
  const pageIds = page.map((row) => row.id)

  const pageRows = pageIds.length === 0 ? [] : await db
    .select({
      id: bulkJobs.id,
      projectId: bulkJobs.projectId,
      projectSlug: projects.slug,
      projectName: projects.name,
      orgSlug: organisations.slug,
      actorId: bulkJobs.actorId,
      actorName: users.name,
      jobType: bulkJobs.jobType,
      status: bulkJobs.status,
      ready: bulkJobs.ready,
      resultEntityId: bulkJobs.resultEntityId,
      lastError: bulkJobs.lastError,
      attempts: bulkJobs.attempts,
      createdAt: bulkJobs.createdAt,
      startedAt: bulkJobs.startedAt,
      finishedAt: bulkJobs.finishedAt,
      action: jsonText(bulkJobs.payload, '$.action'),
      payloadRunId: jsonText(bulkJobs.payload, '$.runId'),
      payloadPlanId: jsonText(bulkJobs.payload, '$.planId'),
      payloadRunRef: jsonText(bulkJobs.payload, '$.runRef'),
      planBuilding: jsonText(bulkJobs.payload, '$.building'),
      totalRows: jsonNumber(bulkJobs.payload, '$.totalRows'),
      processed: jsonNumber(bulkJobs.progressPayload, '$.processed'),
      total: jsonNumber(bulkJobs.progressPayload, '$.total'),
      errorCount: jsonNumber(bulkJobs.progressPayload, '$.errorCount'),
      created: jsonNumber(bulkJobs.progressPayload, '$.created'),
      message: jsonText(bulkJobs.progressPayload, '$.message'),
      targetProjectId: jsonText(bulkJobs.payload, '$.targetProjectId'),
      payloadFolderId: jsonText(bulkJobs.payload, '$.folderId'),
      topFolderId: jsonText(bulkJobs.progressPayload, '$.transfer.topFolderId'),
    })
    .from(bulkJobs)
    .innerJoin(projects, eq(projects.id, bulkJobs.projectId))
    .innerJoin(organisations, eq(organisations.id, projects.orgId))
    .leftJoin(users, eq(users.id, bulkJobs.actorId))
    .where(inArray(bulkJobs.id, pageIds))
  const rows = inIdOrder(pageIds, pageRows)

  const [activeRow] = await db
    .select({ n: sql<number>`COUNT(*)`.mapWith(Number) })
    .from(bulkJobs)
    .innerJoin(projects, eq(projects.id, bulkJobs.projectId))
    .where(and(...scopeConds, inArray(bulkJobs.status, ACTIVE_STATUSES)))

  // Run and plan refs for this page only: one query per table, by ID.
  const runIdFor = (r: (typeof rows)[number]): string | null =>
    r.jobType === 'run_create' || r.jobType === 'run_duplicate' || r.jobType === 'automation_ingest'
      ? r.resultEntityId
      : r.jobType === 'bulk_add_to_run'
        ? r.payloadRunId
        : null
  const planIdFor = (r: (typeof rows)[number]): string | null =>
    r.jobType === 'plan_set_cases' ? r.payloadPlanId : null
  const runIds = [...new Set(rows.map(runIdFor).filter((v): v is string => !!v))]
  const planIds = [...new Set(rows.map(planIdFor).filter((v): v is string => !!v))]
  const runRefs = new Map(
    runIds.length
      ? (await db.select({ id: testRuns.id, ref: testRuns.runRef }).from(testRuns).where(inArray(testRuns.id, runIds))).map(
          (r) => [r.id, r.ref] as const,
        )
      : [],
  )
  const planRefs = new Map(
    planIds.length
      ? (
          await db.select({ id: testPlans.id, ref: testPlans.planRef }).from(testPlans).where(inArray(testPlans.id, planIds))
        ).map((r) => [r.id, r.ref] as const)
      : [],
  )

  // BUG-231: the result project's key, for copy and move jobs into another project (one query, by ID).
  const resultFor = (r: (typeof rows)[number]) => jobResultTarget({ ...r, projectId: r.projectId })
  const otherProjectIds = [
    ...new Set(rows.map((r) => resultFor(r)?.projectId).filter((id): id is string => !!id && !rows.some((x) => x.projectId === id))),
  ]
  const projectKeys = new Map<string, string>(rows.map((r) => [r.projectId, r.projectSlug.toUpperCase()]))
  if (otherProjectIds.length) {
    for (const p of await db.select({ id: projects.id, slug: projects.slug }).from(projects).where(inArray(projects.id, otherProjectIds))) {
      projectKeys.set(p.id, p.slug.toUpperCase())
    }
  }

  return {
    items: rows.map((r) => {
      const runId = runIdFor(r)
      const planId = planIdFor(r)
      const result = resultFor(r)
      return {
        id: r.id,
        projectId: r.projectId,
        projectKey: r.projectSlug.toUpperCase(),
        projectName: r.projectName,
        orgSlug: r.orgSlug,
        jobType: r.jobType,
        action: r.action,
        label: bulkJobLabel(r.jobType, r.action, { building: r.planBuilding === 'true' }),
        status: r.status,
        processed: r.processed,
        total: r.total ?? r.totalRows,
        errorCount: r.errorCount,
        message: r.message,
        lastError: r.lastError,
        attempts: r.attempts,
        // A run_purge job's run is gone once it succeeds: its ref comes from the payload.
        entityKey:
          (r.jobType === 'run_purge' ? r.payloadRunRef : null) ||
          (runId && runRefs.get(runId)) ||
          (planId && planRefs.get(planId)) ||
          null,
        resultProjectKey: result ? (projectKeys.get(result.projectId) ?? null) : null,
        resultFolderId: result?.folderId ?? null,
        resultEntityId: r.resultEntityId,
        actorId: r.actorId,
        actorName: r.actorName,
        createdAt: r.createdAt,
        startedAt: r.startedAt,
        finishedAt: r.finishedAt,
      }
    }),
    activeCount: activeRow?.n ?? 0,
    ...(input.includeTotal ? await bulkJobsTotal(totalConds) : {}),
  }
}

/** A finished copy or Clone job's message (BUG-562: also a revealed copy that failed for good). */
function copyDoneMessage(count: number, preset: BulkCasesJobPayload['preset']): string {
  return `${preset === 'copy' ? 'Copied' : 'Cloned'} ${count} test cases`
}

/** The head of a finished transfer's message, without the extras its result adds (BUG-562 has no result). */
function transferDoneHead(count: number, moved: boolean, targetName: string | null): string {
  return `${moved ? 'Moved' : 'Copied'} ${count} test case${count === 1 ? '' : 's'}${targetName ? ` to ${targetName}` : ''}`
}

function transferDoneMessage(result: CaseTransferResult, moved: boolean, targetName: string | null): string {
  const head = transferDoneHead(result.count, moved, targetName)
  const extras = [
    result.transfer.fieldValuesDropped > 0
      ? `${result.transfer.fieldValuesDropped} field values not ${moved ? 'moved' : 'copied'}`
      : null,
    result.transfer.assigneesCleared > 0 ? `${result.transfer.assigneesCleared} assignees cleared` : null,
  ].filter(Boolean)
  return extras.length ? `${head}; ${extras.join(', ')}` : head
}

/**
 * SN-17: bulk_cases jobs with a targetProjectId (copy or move to another project, or a folder copy).
 * The first run stores its candidates and copied folders in the payload, in the transaction
 * that copies the folders; every run continues after the last committed chunk. The service
 * checks both projects' permissions again on every run.
 */
async function runCaseTransferJob(row: BulkJob): Promise<BulkJobProgress> {
  const payload = row.payload as BulkCasesJobPayload
  const targetProjectId = payload.targetProjectId as string
  const moved = payload.action === 'move'
  const existing = asProgress(row.progressPayload)
  const resume: CaseTransferResume | undefined = payload.resolvedCaseIds
    ? {
        candidateIds: payload.resolvedCaseIds,
        skipped: payload.resolvedSkipped ?? [],
        progress: (existing.chunk as TransferChunkProgress | undefined) ?? {
          ...emptyTransferProgress(),
          unfiledLeftBehind: payload.resolvedUnfiledLeftBehind ?? 0,
        },
        ...(payload.resolvedFolders ? { folders: payload.resolvedFolders } : {}),
      }
    : undefined
  const [target] = await db.select({ name: projects.name }).from(projects).where(eq(projects.id, targetProjectId)).limit(1)
  const targetName = targetProjectId !== row.projectId ? (target?.name ?? null) : null

  // A retried folder move planned before BUG-228's fix moved its folders first: cases filed in
  // them since the plan are stranded, so they're unfiled now. Cases still to move keep their
  // folders for this attempt. A newer job's folders stay in the source until its last chunk.
  if (moved && resume?.folders && (await transferFoldersAlreadyMoved(resume.folders, targetProjectId))) {
    const lateFiled = await unfileStrandedCases({
      actorId: row.actorId ?? '',
      projectId: row.projectId,
      folderIds: Object.keys(resume.folders.folderMap),
      exceptCaseIds: new Set(resume.candidateIds.slice(resume.progress.committedChunks * MAX_IN_LIST)),
      reason: 'retry',
    })
    resume.progress = { ...resume.progress, unfiledLeftBehind: (resume.progress.unfiledLeftBehind ?? 0) + lateFiled }
  }

  let total = resume?.candidateIds.length ?? 0
  const processedFor = (chunk: BulkChunkProgress) => Math.min(chunk.committedChunks * MAX_IN_LIST, total)
  const progress: BulkJobProgress = {
    phase: 'updating',
    processed: resume ? processedFor(resume.progress) : 0,
    total,
    changedCount: resume?.progress.changed ?? 0,
    ...(resume ? { chunk: resume.progress } : {}),
    message: moved
      ? `Moving test cases${targetName ? ` to ${targetName}` : ''}…`
      : `Copying test cases${targetName ? ` to ${targetName}` : ''}… They appear when the copy completes.`,
  }
  await writeProgress(row.id, progress)

  const result = await (moved ? moveCasesToProject : copyCasesToProject)({
    actorId: row.actorId ?? '',
    projectId: row.projectId,
    targetProjectId,
    targetFolderId: payload.folderId ?? null,
    caseIds: payload.caseIds,
    scope: payload.scope as CaseBulkScope | undefined,
    withFolders: payload.withFolders,
    resume,
    // WI-116: a copy's folders and cases are written hidden and appear together when it completes (not moves).
    ...(moved ? {} : { buildingJobId: row.id }),
    onPlanCommitted: async (tx, plan) => {
      total = plan.candidateIds.length
      progress.total = total
      await tx
        .update(bulkJobs)
        .set({
          payload: {
            ...payload,
            resolvedCaseIds: plan.candidateIds,
            resolvedSkipped: plan.skipped,
            ...(plan.folders ? { resolvedFolders: plan.folders } : {}),
            ...(plan.progress.unfiledLeftBehind > 0 ? { resolvedUnfiledLeftBehind: plan.progress.unfiledLeftBehind } : {}),
          },
          progressPayload: progress,
          lockedAt: new Date(),
        })
        .where(eq(bulkJobs.id, row.id))
    },
    onChunkCommitted: async (tx, chunk) => {
      progress.chunk = chunk
      progress.processed = processedFor(chunk)
      progress.changedCount = chunk.changed
      // Same transaction as the chunk, as runChunkedBulkCasesJob does.
      await tx.update(bulkJobs).set({ progressPayload: progress, lockedAt: new Date() }).where(eq(bulkJobs.id, row.id))
    },
  })

  progress.phase = 'done'
  progress.processed = total
  progress.changedCount = result.count
  progress.skipped = result.skipped
  progress.transfer = result.transfer
  progress.message = transferDoneMessage(result, moved, targetName)
  await writeProgress(row.id, progress)
  return progress
}

/**
 * WI-116: copy and Clone jobs that failed for good. What they built was never shown, so it is deleted with its
 * attachment files (discardBuiltBy), and the job's message says nothing was copied, written after the discard (as
 * repairFailedCaseMovesOf does). Reads two JSON paths, never a whole payload. Never throws: the drain carries on.
 * Exported for the DB spec.
 */
export async function discardFailedCopiesOf(jobIds: string[]): Promise<void> {
  if (jobIds.length === 0) return
  try {
    await discardFailedCopies(jobIds)
  } catch (err) {
    logger.error('bulk-jobs: discarding failed copies failed', { jobIds, error: err instanceof Error ? err.message : String(err) })
  }
}

async function discardFailedCopies(jobIds: string[]): Promise<void> {
  const rows = await db
    .select({
      id: bulkJobs.id,
      progressPayload: bulkJobs.progressPayload,
      action: jsonText(bulkJobs.payload, '$.action'),
      preset: jsonText(bulkJobs.payload, '$.preset'),
      targetProjectId: jsonText(bulkJobs.payload, '$.targetProjectId'),
    })
    .from(bulkJobs)
    .where(and(inArray(bulkJobs.id, jobIds), eq(bulkJobs.jobType, 'bulk_cases'), eq(bulkJobs.status, 'failed')))
  const copies = rows.filter((row) => row.action === 'copy')
  if (copies.length === 0) return
  await discardBuiltBy(copies.map((row) => row.id))
  for (const row of copies) {
    try {
      const cloned = !row.targetProjectId && row.preset !== 'copy'
      await writeProgress(row.id, {
        ...asProgress(row.progressPayload),
        message: cloned ? 'Clone failed; nothing was cloned.' : 'Copy failed; nothing was copied.',
      })
    } catch (err) {
      logger.error('bulk-jobs: writing a failed copy\'s message failed', {
        jobId: row.id,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }
}

/**
 * WI-116: CSV import jobs (an `import_run` that isn't Testiny's) that failed for good. What they built was never shown,
 * so it is deleted (discardBuiltBy); then, per job with no hidden row left, the custom fields it created are removed as
 * a rollback removes them (each on its own: one that fails is logged and the next goes on). Rows a failed discard
 * left are deleted by a later drain's sweep; their fields stay. Reads JSON paths, never a whole payload. Never
 * throws: the drain carries on. Exported for the DB spec.
 */
export async function discardFailedImportsOf(jobIds: string[]): Promise<void> {
  if (jobIds.length === 0) return
  try {
    await discardFailedImports(jobIds)
  } catch (err) {
    logger.error('bulk-jobs: discarding failed imports failed', { jobIds, error: err instanceof Error ? err.message : String(err) })
  }
}

async function discardFailedImports(jobIds: string[]): Promise<void> {
  const rows = await db
    .select({
      id: bulkJobs.id,
      projectId: bulkJobs.projectId,
      actorId: bulkJobs.actorId,
      source: jsonText(bulkJobs.payload, '$.source'),
      createdFieldIds: sql<string | null>`JSON_EXTRACT(${bulkJobs.payload}, '$.sessionSnapshot.resolvedFields.createdFieldIds')`,
    })
    .from(bulkJobs)
    .where(and(inArray(bulkJobs.id, jobIds), eq(bulkJobs.jobType, 'import_run'), eq(bulkJobs.status, 'failed')))
  const imports = rows.filter((row) => row.source !== 'testiny')
  if (imports.length === 0) return
  await discardBuiltBy(imports.map((row) => row.id))
  for (const row of imports) {
    const fieldIds = parseIdList(row.createdFieldIds)
    if (fieldIds.length === 0) continue
    if (await importLeftRows(row.id)) {
      logger.warn('bulk-jobs: a failed import still has hidden rows; its new custom fields are kept', { jobId: row.id })
      continue
    }
    // BUG-273: checked in the job's project org, as its dispatch was (a Super Admin may have switched org since).
    const orgMode = await jobProjectOrgMode(row.projectId)
    for (const fieldId of fieldIds) {
      try {
        await runWithRbacScope(
          () => removeImportCreatedField({ actorId: row.actorId ?? '', projectId: row.projectId, fieldId, excludeCaseIds: [] }),
          orgMode,
        )
      } catch (err) {
        logger.error('bulk-jobs: removing a failed import\'s custom field failed', {
          jobId: row.id,
          fieldId,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
  }
}

/**
 * WI-116: whether a failed CSV import still has rows: hidden ones a discard left, or shown ones (the job revealed its
 * rows, then failed before its success was written). Either way its new custom fields are in use and stay.
 */
async function importLeftRows(jobId: string): Promise<boolean> {
  const [hiddenCase] = await db.select({ id: testCases.id }).from(testCases).where(eq(testCases.buildingJobId, jobId)).limit(1)
  if (hiddenCase) return true
  const [hiddenFolder] = await db.select({ id: folders.id }).from(folders).where(eq(folders.buildingJobId, jobId)).limit(1)
  if (hiddenFolder) return true
  const [shown] = await db
    .select({ id: testCases.id })
    .from(importCreatedCases)
    .innerJoin(testCases, eq(testCases.id, importCreatedCases.caseId))
    .where(eq(importCreatedCases.jobId, jobId))
    .limit(1)
  return Boolean(shown)
}

function parseIdList(value: unknown): string[] {
  let parsed: unknown = value
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value)
    } catch {
      return []
    }
  }
  return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : []
}

/**
 * WI-116: the lease sweep's imports get the failed report the drain's failure write records: a CSV import from its
 * chunks, BUG-564 a Testiny import from its stored progress (`recordFailedTestinyImportReport`). Only rows the sweep
 * did fail; reads JSON paths, never a whole payload. Never throws.
 */
async function recordSweptImportReports(jobIds: string[]): Promise<void> {
  if (jobIds.length === 0) return
  try {
    const rows = await db
      .select({
        id: bulkJobs.id,
        projectId: bulkJobs.projectId,
        actorId: bulkJobs.actorId,
        importId: jsonText(bulkJobs.payload, '$.importId'),
        totalRows: jsonNumber(bulkJobs.payload, '$.totalRows'),
        source: jsonText(bulkJobs.payload, '$.source'),
      })
      .from(bulkJobs)
      .where(and(inArray(bulkJobs.id, jobIds), eq(bulkJobs.jobType, 'import_run'), eq(bulkJobs.status, 'failed')))
    for (const row of rows) {
      if (row.source === 'testiny') {
        await recordFailedTestinyImportReport(row.id)
        continue
      }
      if (!row.importId) continue
      await recordFailedCsvImportReport({
        jobId: row.id,
        projectId: row.projectId,
        actorId: row.actorId,
        importId: row.importId,
        totalRows: row.totalRows ?? 0,
      })
    }
  } catch (err) {
    logger.error('bulk-jobs: could not record swept imports\' failed reports', {
      jobIds,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

/**
 * SN-17: a folder move job that failed for good. BUG-228: its folders never left the source,
 * so the cases it had already moved sit in the target filed under source folders: unfile them
 * in the target ("Move stopped after N test cases; they are Unfiled in <target>"). A job
 * planned before that fix moved its folders first: unfile, in the source, the cases it didn't
 * reach and add them to unfiledLeftBehind. Never throws: the drain carries on.
 * Exported for the DB spec.
 */
export async function repairFailedCaseMovesOf(jobIds: string[]): Promise<void> {
  if (jobIds.length === 0) return
  const rows = await db
    .select()
    .from(bulkJobs)
    .where(and(inArray(bulkJobs.id, jobIds), eq(bulkJobs.jobType, 'bulk_cases')))
  for (const row of rows) {
    const payload = row.payload as BulkCasesJobPayload
    if (payload.action !== 'move' || !payload.targetProjectId || !payload.resolvedFolders) continue
    try {
      const progress = asProgress(row.progressPayload)
      const chunk = (progress.chunk as TransferChunkProgress | undefined) ?? {
        ...emptyTransferProgress(),
        unfiledLeftBehind: payload.resolvedUnfiledLeftBehind ?? 0,
      }
      if (!(await transferFoldersAlreadyMoved(payload.resolvedFolders, payload.targetProjectId))) {
        await unfileStrandedCases({
          actorId: row.actorId ?? '',
          projectId: payload.targetProjectId,
          folderIds: Object.keys(payload.resolvedFolders.folderMap),
          reason: 'move_failed',
        })
        const [target] = await db.select({ name: projects.name }).from(projects).where(eq(projects.id, payload.targetProjectId)).limit(1)
        await writeProgress(row.id, {
          ...progress,
          message: `Move stopped after ${chunk.changed} test cases${chunk.changed > 0 ? `; they are in No folder in ${target?.name ?? 'the destination project'}` : ''}`,
        })
        continue
      }
      const unfiled = await unfileStrandedCases({
        actorId: row.actorId ?? '',
        projectId: row.projectId,
        folderIds: Object.keys(payload.resolvedFolders.folderMap),
        reason: 'move_failed',
      })
      const total = (chunk.unfiledLeftBehind ?? 0) + unfiled
      const repaired: TransferChunkProgress = { ...chunk, unfiledLeftBehind: total }
      await writeProgress(row.id, {
        ...progress,
        chunk: repaired,
        message: `Move stopped after ${chunk.changed} test cases${total > 0 ? `; ${total} cases left behind were moved to No folder` : ''}`,
      })
    } catch (err) {
      logger.error('bulk-jobs: failed-move repair failed', {
        jobId: row.id,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }
}
