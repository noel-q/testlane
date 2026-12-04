/**
 * ExecutionService — case-level result recording within test runs.
 *
 * Mutates only result columns on test_run_cases. Snapshot columns are never updated.
 */

import { and, eq, inArray, sql } from 'drizzle-orm'
import {
  runCaseEvents,
  runCaseStepSnapshots,
  runStepResults,
  testRunCases,
  testRuns,
  runCaseAttempts,
  type RunCaseAttemptStep,
} from '../schema'
import {
  assertPermission,
  InsufficientPermissionsError,
} from '../src/rbac/assert-min-role'
import { recordAudit } from './AuditService'
import { recomputeLastResults } from './LastResultService'
import { assertRunWritable, RecycleBinServiceError } from './RecycleBinService'
import { db } from '../src/index'
import {
  assertImportWrite,
  IMPORT_ROUTE_PERMISSION_MESSAGE,
  assertUsersInActorOrg,
  ImportFieldError,
  importAuditMetadata,
  parseImportDate,
  suppliedImportFields,
} from '../src/import/import-fields'
import { buildResultHistory, ResultHistoryOrderError, type ResultHistoryItem } from '../src/import/result-history'
import { runPolicyRefusal } from '../src/runs/run-policy'
import { chunk as chunkArray, INSERT_CHUNK } from '../src/utils/chunk'
import { createId } from '../src/utils/id'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Canonical DB status values (schema enum). */
export type CaseResultStatus = 'not_run' | 'pass' | 'fail' | 'blocked' | 'skip'

/** Input status accepts `skipped` as alias for `skip`. */
export type CaseResultStatusInput = CaseResultStatus | 'skipped'

export interface UpdateCaseResultInput {
  projectId: string
  testRunId: string
  testRunCaseId: string
  actorId: string
  /**
   * BUG-468: omitted for a comment-only write (a note): only `comment` changes; the status, executor, time and duration
   * stay. `comment` is then required, and the import fields are refused.
   */
  status?: CaseResultStatusInput
  /** When omitted, existing comment is left unchanged. Pass null to clear. */
  comment?: string | null
  /** WI-94: import-only original executor and time (ISO 8601), both or neither, never with `not_run`. */
  executedAt?: string
  executedBy?: string
}

export interface UpdateCaseResultResult {
  testRunCaseId: string
  testRunId: string
  projectId: string
  status: CaseResultStatus
  comment: string | null
  executedBy: string | null
  executedAt: Date | null
  updatedAt: Date
}

export type UpdateCaseResultErrorCode =
  | 'INSUFFICIENT_PERMISSIONS'
  | 'RUN_NOT_FOUND'
  | 'CASE_NOT_FOUND'
  | 'STEP_NOT_FOUND'
  | 'RUN_NOT_EXECUTABLE'
  | 'INVALID_STATUS'
  | 'TRANSACTION_FAILED'
  /** WI-95: the run case already has result history; an import never appends to it. */
  | 'RESULT_HISTORY_EXISTS'
  /** WI-134: the project's run policy doesn't let this actor change a result already recorded. */
  | 'RESULT_EDIT_FORBIDDEN'

export class UpdateCaseResultError extends Error {
  constructor(
    message: string,
    public readonly code: UpdateCaseResultErrorCode,
  ) {
    super(message)
    this.name = 'UpdateCaseResultError'
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const VALID_STATUSES: CaseResultStatus[] = [
  'not_run',
  'pass',
  'fail',
  'blocked',
  'skip',
]

function normalizeStatus(status: CaseResultStatusInput): CaseResultStatus {
  if (status === 'skipped') return 'skip'
  if (!VALID_STATUSES.includes(status as CaseResultStatus)) {
    throw new UpdateCaseResultError(
      `Invalid status: ${status}`,
      'INVALID_STATUS',
    )
  }
  return status as CaseResultStatus
}

/** The audit metadata, with the import marker when the write used import-only fields. */
function withImportMarker(metadata: Record<string, unknown>, importSupplied: string[]): Record<string, unknown> {
  return importSupplied.length > 0 ? importAuditMetadata(metadata, { importSupplied }) : metadata
}

/**
 * WI-94: an import's original executor and time on a result, checked: the import permission, both or
 * neither, never with `not_run`, a user of the org (active or not), the 5-minute date rule.
 */
/** WI-134: 403 RESULT_EDIT_FORBIDDEN when the project's run policy doesn't let this actor change a recorded result. */
async function assertResultEditAllowed(actorId: string, projectId: string): Promise<void> {
  const refusal = await runPolicyRefusal(actorId, projectId, 'allowEditingTestResults')
  if (refusal) throw new UpdateCaseResultError(refusal, 'RESULT_EDIT_FORBIDDEN')
}

async function readImportExecution(
  actorId: string,
  status: CaseResultStatus,
  input: { executedAt?: string; executedBy?: string },
): Promise<{ importSupplied: string[]; executedAt?: Date; executedBy?: string }> {
  const importSupplied = suppliedImportFields(input, ['executedAt', 'executedBy'])
  if (importSupplied.length === 0) return { importSupplied }
  if (importSupplied.length !== 2) {
    throw new ImportFieldError('VALIDATION_ERROR', 'executedAt and executedBy must be sent together.')
  }
  if (status === 'not_run') {
    throw new ImportFieldError('VALIDATION_ERROR', 'A not_run result has no executedAt or executedBy.')
  }
  await assertImportWrite(actorId)
  const executedAt = parseImportDate(input.executedAt!, 'executedAt')
  await assertUsersInActorOrg(actorId, [input.executedBy!])
  return { importSupplied, executedAt, executedBy: input.executedBy }
}

// ---------------------------------------------------------------------------
// updateCaseResult
// ---------------------------------------------------------------------------

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

/** An imported executor and time, already checked (readImportExecution, or the bulk loop's own checks). */
type ImportedExecution = { importSupplied: string[]; executedAt?: Date; executedBy?: string }

/**
 * Update the execution result on a test_run_cases row.
 *
 * Preconditions (Phase 1 — outside transaction):
 *   - Actor has contributor, admin, or super_admin effective role
 *   - Run exists in project and status is `active`
 *   - Run case belongs to the run
 *
 * Transaction (Phase 2):
 *   - UPDATE result fields only (status, comment, executed_by, executed_at, updated_at)
 *   - INSERT audit_log (`result.updated`)
 */
export async function updateCaseResult(
  input: UpdateCaseResultInput,
): Promise<UpdateCaseResultResult> {
  const { projectId, testRunId, testRunCaseId, actorId, comment } = input
  // BUG-468: no status means a comment-only write (a note), which keeps the result as it was.
  const commentOnly = input.status === undefined
  if (commentOnly && comment === undefined) {
    throw new UpdateCaseResultError('Send a status, or a comment to change only the note.', 'INVALID_STATUS')
  }
  if (commentOnly && (input.executedAt !== undefined || input.executedBy !== undefined)) {
    throw new ImportFieldError('VALIDATION_ERROR', 'executedAt and executedBy need a status: a comment-only write keeps the result.')
  }
  const status = commentOnly ? undefined : normalizeStatus(input.status!)

  // ── RBAC: contributor or above ───────────────────────────────────────────
  try {
    await assertPermission(actorId, projectId, 'testRuns', 'execute')
  } catch (err) {
    if (err instanceof InsufficientPermissionsError) {
      throw new UpdateCaseResultError(
        'Insufficient permissions: contributor or above required to update results.',
        'INSUFFICIENT_PERMISSIONS',
      )
    }
    throw err
  }
  const imported: ImportedExecution = status === undefined ? { importSupplied: [] } : await readImportExecution(actorId, status, input)

  // ── Load run + run case in one pass ───────────────────────────────────────
  // LEFT JOIN from test_runs so a missing run is still RUN_NOT_FOUND (checked
  // first today) and a present run with a missing case is CASE_NOT_FOUND.
  // Status is checked before case existence so a sealed run with a bad case
  // id still throws RUN_NOT_EXECUTABLE.
  const [preflight] = await db
    .select({
      runId: testRuns.id,
      runStatus: testRuns.status,
      runRecycledAt: testRuns.recycledAt,
      runRef: testRuns.runRef,
      caseId: testRunCases.id,
      testCaseId: testRunCases.testCaseId,
      snapshotCaseRef: testRunCases.snapshotCaseRef,
      snapshotTitle: testRunCases.snapshotTitle,
      snapshotPriority: testRunCases.snapshotPriority,
      caseStatus: testRunCases.status,
      caseComment: testRunCases.comment,
      caseExecutedBy: testRunCases.executedBy,
      caseExecutedAt: testRunCases.executedAt,
    })
    .from(testRuns)
    .leftJoin(
      testRunCases,
      and(eq(testRunCases.id, testRunCaseId), eq(testRunCases.testRunId, testRuns.id)),
    )
    .where(and(eq(testRuns.id, testRunId), eq(testRuns.projectId, projectId)))
    .limit(1)

  if (!preflight) {
    throw new UpdateCaseResultError(
      `Test run not found: ${testRunId}`,
      'RUN_NOT_FOUND',
    )
  }

  // BUG-203: a run in the bin (or still being built) refuses results, even if a stale write made it Active.
  await assertRunWritable({ id: testRunId, recycledAt: preflight.runRecycledAt })

  if (preflight.runStatus !== 'active') {
    throw new UpdateCaseResultError(
      `Cannot update results on run with status '${preflight.runStatus}'. Only active runs accept result changes.`,
      'RUN_NOT_EXECUTABLE',
    )
  }

  if (!preflight.caseId) {
    throw new UpdateCaseResultError(
      `Test run case not found: ${testRunCaseId}`,
      'CASE_NOT_FOUND',
    )
  }

  // WI-134: changing a recorded result follows the project's run policy; a first result never does. BUG-356: import
  // writes (executedAt/executedBy, WI-94) follow it too, as the bulk results import does.
  if (preflight.caseStatus !== 'not_run') {
    await assertResultEditAllowed(actorId, projectId)
  }

  const target: CaseResultTarget = {
    projectId,
    testRunId,
    runRef: preflight.runRef,
    testRunCaseId,
    testCaseId: preflight.testCaseId,
    snapshotCaseRef: preflight.snapshotCaseRef!,
    snapshotTitle: preflight.snapshotTitle!,
    current: {
      status: preflight.caseStatus!,
      comment: preflight.caseComment,
      executedBy: preflight.caseExecutedBy,
      executedAt: preflight.caseExecutedAt,
    },
  }

  try {
    return await db.transaction((tx) =>
      status === undefined
        ? applyCaseComment(tx, target, { actorId, comment: comment! })
        : applyCaseResult(tx, target, { actorId, status, comment, imported }),
    )
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    throw new UpdateCaseResultError(
      `Failed to update case result: ${message}`,
      'TRANSACTION_FAILED',
    )
  }
}

/** The run case a result is written to, loaded and checked by the caller. */
interface CaseResultTarget {
  projectId: string
  testRunId: string
  runRef: string
  testRunCaseId: string
  testCaseId: string | null
  snapshotCaseRef: string
  snapshotTitle: string
  current: { status: CaseResultStatus; comment: string | null; executedBy: string | null; executedAt: Date | null }
}

/**
 * BUG-468: a comment-only write (a note on the result): only `comment` and `updated_at` change; the status, executor,
 * time and duration stay. The `result.updated` audit row as a result write builds it (status, executor and time the
 * same on both sides); no `'result'` event and no `last_result` recompute, as neither the status nor `executed_at`
 * changed.
 */
async function applyCaseComment(
  tx: Tx,
  target: CaseResultTarget,
  write: { actorId: string; comment: string | null },
): Promise<UpdateCaseResultResult> {
  const { projectId, testRunId, testRunCaseId, current } = target
  const updatedAt = new Date()
  await tx.update(testRunCases).set({ comment: write.comment, updatedAt }).where(eq(testRunCases.id, testRunCaseId))
  const oldValue = { status: current.status, comment: current.comment, executedBy: current.executedBy, executedAt: current.executedAt }
  const newValue = { ...oldValue, comment: write.comment }
  await recordAudit(
    {
      projectId,
      entityType: 'test_run_case',
      entityId: testRunCaseId,
      action: 'result.updated',
      actorId: write.actorId,
      oldValue,
      newValue,
      metadata: { testRunId, runRef: target.runRef, snapshotCaseRef: target.snapshotCaseRef, snapshotTitle: target.snapshotTitle },
    },
    tx,
  )
  return {
    testRunCaseId,
    testRunId,
    projectId,
    status: current.status,
    comment: write.comment,
    executedBy: current.executedBy,
    executedAt: current.executedAt,
    updatedAt,
  }
}

/**
 * The writes of one case result, on the caller's transaction (WI-99: shared by updateCaseResult and the bulk
 * results import): the run case's result fields, a `'result'` event on a status change, the `result.updated`
 * audit row, and `last_result` (an imported write keeps the case's `updated_at`).
 */
async function applyCaseResult(
  tx: Tx,
  target: CaseResultTarget,
  write: {
    actorId: string
    status: CaseResultStatus
    comment?: string | null
    imported: ImportedExecution
    /** WI-158a (A4): the automation ingest's duration; any other write leaves it out (stored as null). */
    durationMs?: number | null
  },
): Promise<UpdateCaseResultResult> {
  const { projectId, testRunId, testRunCaseId, current } = target
  const { actorId, status, comment, imported } = write
  const updatedAt = new Date()
  const executedAt = status === 'not_run' ? null : (imported.executedAt ?? updatedAt)
  const executedBy = status === 'not_run' ? null : (imported.executedBy ?? actorId)

  const resultFields: {
    status: CaseResultStatus
    executedBy: string | null
    executedAt: Date | null
    durationMs: number | null
    comment?: string | null
  } = {
    status,
    executedBy,
    executedAt,
    // WI-158a (A4): every result write sets it: the duration belonged to the result being replaced. Not in the
    // History or audit values.
    durationMs: status === 'not_run' ? null : (write.durationMs ?? null),
  }

  if (comment !== undefined) {
    resultFields.comment = comment
  }

  const oldValue = {
    status: current.status,
    comment: current.comment,
    executedBy: current.executedBy,
    executedAt: current.executedAt,
  }

  const newValue = {
    status,
    comment: comment !== undefined ? comment : current.comment,
    executedBy,
    executedAt,
  }

  await tx
    .update(testRunCases)
    .set({ ...resultFields, updatedAt })
    .where(eq(testRunCases.id, testRunCaseId))

  // Append-only transition log (new-tables candidate, Phase B). Only a
  // genuine status change is a transition — comment-only edits don't log.
  // Feeds DemoRun.executionLog (via listProjectRuns.events) and the
  // dashboard trend counts.
  if (status !== current.status) {
    await tx.insert(runCaseEvents).values({
      id: createId(),
      testRunCaseId,
      // WI-94: an imported result's event is the original executor's, at the original time.
      actorId: imported.executedBy ?? actorId,
      event: 'result',
      fromStatus: current.status,
      toStatus: status,
      at: imported.executedAt ?? new Date(),
    })
  }

  await recordAudit(
    {
      projectId,
      entityType: 'test_run_case',
      entityId: testRunCaseId,
      action: 'result.updated',
      actorId,
      oldValue,
      newValue,
      metadata: withImportMarker(
        {
          testRunId,
          runRef: target.runRef,
          snapshotCaseRef: target.snapshotCaseRef,
          snapshotTitle: target.snapshotTitle,
        },
        imported.importSupplied,
      ),
    },
    tx,
  )

  if (target.testCaseId) {
    // WI-94: an imported result leaves the case's updated_at as it was.
    await recomputeLastResults(tx, [target.testCaseId], { preserveUpdatedAt: imported.importSupplied.length > 0 })
  }

  return {
    testRunCaseId,
    testRunId,
    projectId,
    status,
    comment: newValue.comment,
    executedBy,
    executedAt,
    updatedAt,
  }
}

// ---------------------------------------------------------------------------
// updateStepResult — per-step result recording (new-tables candidate, Phase A)
// ---------------------------------------------------------------------------

export interface UpdateStepResultInput {
  projectId: string
  testRunId: string
  testRunCaseId: string
  /** run_case_step_snapshots.id — the immutable per-step snapshot row. */
  stepSnapshotId: string
  actorId: string
  status: CaseResultStatusInput
  /** When omitted, existing comment is left unchanged. Pass null to clear. */
  comment?: string | null
  /** WI-94: import-only original executor and time (ISO 8601), both or neither, never with `not_run`. */
  executedAt?: string
  executedBy?: string
}

export interface UpdateStepResultResult {
  id: string
  testRunCaseId: string
  stepSnapshotId: string
  status: CaseResultStatus
  comment: string | null
  executedBy: string | null
  executedAt: Date | null
  updatedAt: Date
}

/**
 * Upsert a per-step execution result on a run_step_results row.
 *
 * Mirrors updateCaseResult's structure: contributor+ RBAC, load run (assert
 * active), load run case, validate the step snapshot belongs to that run case,
 * then a transaction that UPSERTs the step result (via the unique
 * (test_run_case_id, step_snapshot_id) constraint) and inserts an audit_log
 * row (`step_result.updated`).
 *
 * Step results are informational — they do not auto-aggregate into the
 * case-level status (see run_step_results notes in schema.ts).
 */
export async function updateStepResult(
  input: UpdateStepResultInput,
): Promise<UpdateStepResultResult> {
  const { projectId, testRunId, testRunCaseId, stepSnapshotId, actorId, comment } =
    input
  const status = normalizeStatus(input.status)

  // ── RBAC: contributor or above ───────────────────────────────────────────
  try {
    await assertPermission(actorId, projectId, 'testRuns', 'execute')
  } catch (err) {
    if (err instanceof InsufficientPermissionsError) {
      throw new UpdateCaseResultError(
        'Insufficient permissions: contributor or above required to update results.',
        'INSUFFICIENT_PERMISSIONS',
      )
    }
    throw err
  }
  const imported = await readImportExecution(actorId, status, input)

  // ── Load run + case + step snapshot in one pass ───────────────────────────
  // LEFT JOIN from test_runs so the four error codes stay distinct and in
  // the same check order as before (run → executable → case → step).
  const [preflight] = await db
    .select({
      runId: testRuns.id,
      runStatus: testRuns.status,
      runRecycledAt: testRuns.recycledAt,
      runRef: testRuns.runRef,
      caseId: testRunCases.id,
      snapshotCaseRef: testRunCases.snapshotCaseRef,
      snapshotTitle: testRunCases.snapshotTitle,
      stepId: runCaseStepSnapshots.id,
      stepPosition: runCaseStepSnapshots.position,
    })
    .from(testRuns)
    .leftJoin(
      testRunCases,
      and(eq(testRunCases.id, testRunCaseId), eq(testRunCases.testRunId, testRuns.id)),
    )
    .leftJoin(
      runCaseStepSnapshots,
      and(
        eq(runCaseStepSnapshots.id, stepSnapshotId),
        eq(runCaseStepSnapshots.testRunCaseId, testRunCases.id),
      ),
    )
    .where(and(eq(testRuns.id, testRunId), eq(testRuns.projectId, projectId)))
    .limit(1)

  if (!preflight) {
    throw new UpdateCaseResultError(
      `Test run not found: ${testRunId}`,
      'RUN_NOT_FOUND',
    )
  }

  // BUG-203: a run in the bin (or still being built) refuses results, even if a stale write made it Active.
  await assertRunWritable({ id: testRunId, recycledAt: preflight.runRecycledAt })

  if (preflight.runStatus !== 'active') {
    throw new UpdateCaseResultError(
      `Cannot update results on run with status '${preflight.runStatus}'. Only active runs accept result changes.`,
      'RUN_NOT_EXECUTABLE',
    )
  }

  if (!preflight.caseId) {
    throw new UpdateCaseResultError(
      `Test run case not found: ${testRunCaseId}`,
      'CASE_NOT_FOUND',
    )
  }

  if (!preflight.stepId) {
    throw new UpdateCaseResultError(
      `Step snapshot not found on run case: ${stepSnapshotId}`,
      'STEP_NOT_FOUND',
    )
  }

  // ── Existing step result (for the audit oldValue + the upsert id) ─────────
  const [existing] = await db
    .select({
      id: runStepResults.id,
      status: runStepResults.status,
      comment: runStepResults.comment,
      executedBy: runStepResults.executedBy,
      executedAt: runStepResults.executedAt,
    })
    .from(runStepResults)
    .where(
      and(
        eq(runStepResults.testRunCaseId, testRunCaseId),
        eq(runStepResults.stepSnapshotId, stepSnapshotId),
      ),
    )
    .limit(1)

  // WI-134: as for a case result (updateCaseResult): only a recorded step result is a policy matter, import writes
  // included (BUG-356).
  if (existing && existing.status !== 'not_run') {
    await assertResultEditAllowed(actorId, projectId)
  }

  const target: StepResultTarget = {
    projectId,
    testRunId,
    runRef: preflight.runRef,
    testRunCaseId,
    stepSnapshotId,
    snapshotCaseRef: preflight.snapshotCaseRef!,
    position: preflight.stepPosition!,
    existing: existing ?? null,
  }

  try {
    return await db.transaction((tx) => applyStepResult(tx, target, { actorId, status, comment, imported }))
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    throw new UpdateCaseResultError(
      `Failed to update step result: ${message}`,
      'TRANSACTION_FAILED',
    )
  }
}

/** The step a result is written to, loaded and checked by the caller, with its current result if any. */
interface StepResultTarget {
  projectId: string
  testRunId: string
  runRef: string
  testRunCaseId: string
  stepSnapshotId: string
  snapshotCaseRef: string
  position: number
  existing: {
    id: string
    status: CaseResultStatus
    comment: string | null
    executedBy: string | null
    executedAt: Date | null
  } | null
}

/**
 * The writes of one step result, on the caller's transaction (WI-99: shared by updateStepResult and the bulk
 * results import): the upsert on `(test_run_case_id, step_snapshot_id)` and the `step_result.updated` audit row.
 * No event: step results don't feed the History or `last_result`.
 */
async function applyStepResult(
  tx: Tx,
  target: StepResultTarget,
  write: { actorId: string; status: CaseResultStatus; comment?: string | null; imported: ImportedExecution },
): Promise<UpdateStepResultResult> {
  const { projectId, testRunId, testRunCaseId, stepSnapshotId, existing } = target
  const { actorId, status, comment, imported } = write
  const updatedAt = new Date()
  const executedAt = status === 'not_run' ? null : (imported.executedAt ?? updatedAt)
  const executedBy = status === 'not_run' ? null : (imported.executedBy ?? actorId)
  const stepResultId = existing?.id ?? createId()

  const updateSet: {
    status: CaseResultStatus
    executedBy: string | null
    executedAt: Date | null
    comment?: string | null
  } = {
    status,
    executedBy,
    executedAt,
  }
  if (comment !== undefined) {
    updateSet.comment = comment
  }

  const oldValue = existing
    ? {
        status: existing.status,
        comment: existing.comment,
        executedBy: existing.executedBy,
        executedAt: existing.executedAt,
      }
    : null

  const newValue = {
    status,
    comment: comment !== undefined ? comment : (existing?.comment ?? null),
    executedBy,
    executedAt,
  }

  await tx
    .insert(runStepResults)
    .values({
      id: stepResultId,
      testRunCaseId,
      stepSnapshotId,
      status,
      comment: comment !== undefined ? comment : null,
      executedBy,
      executedAt,
      updatedAt,
    })
    .onDuplicateKeyUpdate({ set: { ...updateSet, updatedAt } })

  await recordAudit(
    {
      projectId,
      entityType: 'run_step_result',
      entityId: stepSnapshotId,
      action: 'step_result.updated',
      actorId,
      oldValue,
      newValue,
      metadata: withImportMarker(
        {
          testRunId,
          runRef: target.runRef,
          testRunCaseId,
          stepSnapshotId,
          snapshotCaseRef: target.snapshotCaseRef,
          position: target.position,
        },
        imported.importSupplied,
      ),
    },
    tx,
  )

  return {
    id: stepResultId,
    testRunCaseId,
    stepSnapshotId,
    status,
    comment: newValue.comment,
    executedBy,
    executedAt,
    updatedAt,
  }
}

// ---------------------------------------------------------------------------
// importRunCaseHistory — a run case's imported status history (WI-95, Testiny R6)
// ---------------------------------------------------------------------------

export interface ImportRunCaseHistoryInput {
  projectId: string
  testRunId: string
  testRunCaseId: string
  actorId: string
  /** Oldest first (equal times keep list order); `at` ISO 8601 with offset; each actor a user of the org. */
  items: Array<{ status: CaseResultStatusInput; actorId: string; at: string }>
}

export interface ImportRunCaseHistoryResult {
  testRunCaseId: string
  testRunId: string
  projectId: string
  status: CaseResultStatus
  executedBy: string | null
  executedAt: Date | null
  eventCount: number
}

const RESULT_HISTORY_EXISTS_MESSAGE =
  'This run case already has result history. Delete the failed import (R2) to start over.'

/**
 * Write an imported status history as chained `'result'` events, set the run case's result from the last
 * item and recompute the case's `last_result` (keeping its `updated_at`). Import permission only. Refused when
 * the run case already has any result event, since events are append-only: a retry never doubles the history.
 */
export async function importRunCaseHistory(input: ImportRunCaseHistoryInput): Promise<ImportRunCaseHistoryResult> {
  const { projectId, testRunId, testRunCaseId, actorId } = input
  await assertImportWrite(actorId, IMPORT_ROUTE_PERMISSION_MESSAGE)
  // The run's project: the import permission is org-wide, the run must still be one the actor can execute.
  await assertPermission(actorId, projectId, 'testRuns', 'execute')

  if (input.items.length === 0) {
    throw new ImportFieldError('VALIDATION_ERROR', 'A result history needs at least one item.')
  }
  const items: ResultHistoryItem[] = input.items.map((item, i) => ({
    status: normalizeStatus(item.status),
    actorId: item.actorId,
    at: parseImportDate(item.at, `items[${i}].at`),
  }))
  let history: ReturnType<typeof buildResultHistory>
  try {
    history = buildResultHistory(items)
  } catch (err) {
    if (err instanceof ResultHistoryOrderError) throw new ImportFieldError('VALIDATION_ERROR', err.message)
    throw err
  }

  // Same preflight as updateCaseResult: run in project → active → run case in run.
  const [preflight] = await db
    .select({
      runStatus: testRuns.status,
      runRecycledAt: testRuns.recycledAt,
      runRef: testRuns.runRef,
      caseId: testRunCases.id,
      testCaseId: testRunCases.testCaseId,
      snapshotCaseRef: testRunCases.snapshotCaseRef,
      snapshotTitle: testRunCases.snapshotTitle,
    })
    .from(testRuns)
    .leftJoin(testRunCases, and(eq(testRunCases.id, testRunCaseId), eq(testRunCases.testRunId, testRuns.id)))
    .where(and(eq(testRuns.id, testRunId), eq(testRuns.projectId, projectId)))
    .limit(1)
  if (!preflight) throw new UpdateCaseResultError(`Test run not found: ${testRunId}`, 'RUN_NOT_FOUND')
  await assertRunWritable({ id: testRunId, recycledAt: preflight.runRecycledAt })
  if (preflight.runStatus !== 'active') {
    throw new UpdateCaseResultError(
      `Cannot import result history on run with status '${preflight.runStatus}'. Only active runs accept result changes.`,
      'RUN_NOT_EXECUTABLE',
    )
  }
  if (!preflight.caseId) throw new UpdateCaseResultError(`Test run case not found: ${testRunCaseId}`, 'CASE_NOT_FOUND')

  /** Any result event, or a status set outside the service, means there is history already. */
  const assertNoHistory = async (client: Pick<typeof db, 'select'>, lock: boolean): Promise<void> => {
    const caseRows = client
      .select({ status: testRunCases.status })
      .from(testRunCases)
      .where(eq(testRunCases.id, testRunCaseId))
    const [row] = lock ? await caseRows.for('update') : await caseRows
    const [events] = await client
      .select({ n: sql<number>`COUNT(*)` })
      .from(runCaseEvents)
      .where(and(eq(runCaseEvents.testRunCaseId, testRunCaseId), eq(runCaseEvents.event, 'result')))
    if (Number(events?.n ?? 0) > 0 || (row && row.status !== 'not_run')) {
      throw new UpdateCaseResultError(RESULT_HISTORY_EXISTS_MESSAGE, 'RESULT_HISTORY_EXISTS')
    }
  }
  await assertNoHistory(db, false)
  await assertUsersInActorOrg(actorId, items.map((item) => item.actorId))

  const { events, final } = history
  try {
    await db.transaction(async (tx) => {
      // Again under the run case's row lock: two imports at once must not both write a history.
      await assertNoHistory(tx, true)
      for (const part of chunkArray(events, INSERT_CHUNK)) {
        await tx.insert(runCaseEvents).values(
          part.map((event) => ({
            id: createId(),
            testRunCaseId,
            actorId: event.actorId,
            event: 'result' as const,
            fromStatus: event.fromStatus,
            toStatus: event.toStatus,
            at: event.at,
          })),
        )
      }
      // The comment stays as it is; updated_at is now (the last_result tiebreak), not an imported value.
      await tx
        .update(testRunCases)
        // WI-158a (A4): a result write other than the automation ingest's clears the duration.
        .set({ status: final.status, executedBy: final.executedBy, executedAt: final.executedAt, durationMs: null, updatedAt: new Date() })
        .where(eq(testRunCases.id, testRunCaseId))
      if (preflight.testCaseId) {
        await recomputeLastResults(tx, [preflight.testCaseId], { preserveUpdatedAt: true })
      }
      await recordAudit(
        {
          projectId,
          entityType: 'test_run_case',
          entityId: testRunCaseId,
          action: 'result.history_imported',
          actorId,
          newValue: { status: final.status, executedBy: final.executedBy, executedAt: final.executedAt },
          metadata: importAuditMetadata(
            {
              testRunId,
              runRef: preflight.runRef,
              snapshotCaseRef: preflight.snapshotCaseRef,
              snapshotTitle: preflight.snapshotTitle,
              eventCount: events.length,
              firstAt: events[0]!.at,
              lastAt: events[events.length - 1]!.at,
            },
            { importSupplied: ['items'] },
          ),
        },
        tx,
      )
    })
  } catch (err) {
    if (err instanceof UpdateCaseResultError) throw err
    const message = err instanceof Error ? err.message : String(err)
    throw new UpdateCaseResultError(`Failed to import result history: ${message}`, 'TRANSACTION_FAILED')
  }

  return { testRunCaseId, testRunId, projectId, ...final, eventCount: events.length }
}

// ---------------------------------------------------------------------------
// recordImportedResult — one item of the bulk results import (WI-99, Testiny R10)
// ---------------------------------------------------------------------------

export interface ImportedResultItem {
  testRunCaseId: string
  /** Not `not_run`: an imported result always has an executor (a clear goes through the single route). */
  status: CaseResultStatusInput
  comment?: string | null
  executedAt: Date
  executedBy: string
  /** WI-158a (A4): the result's duration in ms (the automation ingest only); null or absent stores null. */
  durationMs?: number | null
  /**
   * WI-158b (C1): the automation ingest's tries for this result, the earlier ones then the final one, stored as the run
   * case's next attempts under `postId`. Absent or empty (every other caller) writes none.
   */
  attempts?: AttemptInput[]
  /** WI-158b (C1): one id per post (the job's id for a queued one); required with `attempts`. */
  postId?: string
  /** Each step's executor and time default to the item's. */
  stepResults?: Array<{ stepSnapshotId: string; status: CaseResultStatusInput; executedAt?: Date; executedBy?: string }>
}

/** WI-158b (C1): one automated try of a result. */
export interface AttemptInput {
  status: 'pass' | 'fail' | 'blocked' | 'skip'
  durationMs: number | null
  comment: string | null
  executedAt: Date
  steps?: RunCaseAttemptStep[] | null
}

/**
 * One bulk-import result in one transaction: the case result, then its step results. A step that isn't on the
 * run case (STEP_NOT_FOUND) rolls the case result back with it. The caller has checked the import permission,
 * that the run is active, and the users, once for the batch; this checks the run case belongs to the run.
 *
 * BUG-356: `recordedRefusal` is the run policy's answer for this actor and project, resolved once per request by the
 * caller (`runPolicyRefusal(..., 'allowEditingTestResults')`), or null when the actor may change a recorded result or
 * the caller is exempt (a CI post into its own pipeline's run). When it is set, an item whose case or any of whose steps already has a result
 * other than not_run is refused whole with RESULT_EDIT_FORBIDDEN; a first write is never refused. Required, with no
 * default, so every caller chooses.
 */
export async function recordImportedResult(input: {
  projectId: string
  testRunId: string
  runRef: string
  actorId: string
  item: ImportedResultItem
  recordedRefusal: string | null
}): Promise<UpdateCaseResultResult> {
  const { projectId, testRunId, runRef, actorId, item, recordedRefusal } = input
  const status = normalizeStatus(item.status)
  const steps = (item.stepResults ?? []).map((step) => ({ ...step, status: normalizeStatus(step.status) }))
  if (status === 'not_run' || steps.some((step) => step.status === 'not_run')) {
    throw new ImportFieldError('VALIDATION_ERROR', 'An imported result has an executor, so it cannot be not_run.')
  }
  const importSupplied = ['executedAt', 'executedBy']
  const attempts = item.attempts ?? []
  if (attempts.length > 0 && !item.postId) throw new Error('recordImportedResult: attempts need a postId.')
  try {
    return await db.transaction(async (tx) => {
      // The batch checked the run once; it may have been sealed since. A shared lock keeps it active until commit.
      const [run] = await tx
        .select({ status: testRuns.status, recycledAt: testRuns.recycledAt })
        .from(testRuns)
        .where(eq(testRuns.id, testRunId))
        .for('share')
      if (run) await assertRunWritable({ id: testRunId, recycledAt: run.recycledAt })
      if (!run || run.status !== 'active') {
        throw new UpdateCaseResultError(
          `Cannot import results on run with status '${run?.status ?? 'missing'}'. Only active runs accept result changes.`,
          'RUN_NOT_EXECUTABLE',
        )
      }
      const runCaseQuery = tx
        .select({
          testCaseId: testRunCases.testCaseId,
          snapshotCaseRef: testRunCases.snapshotCaseRef,
          snapshotTitle: testRunCases.snapshotTitle,
          status: testRunCases.status,
          comment: testRunCases.comment,
          executedBy: testRunCases.executedBy,
          executedAt: testRunCases.executedAt,
        })
        .from(testRunCases)
        .where(and(eq(testRunCases.id, item.testRunCaseId), eq(testRunCases.testRunId, testRunId)))
        .limit(1)
      // WI-158b (C1): with attempts, the run case row is locked until commit, so two posts on the same run case number
      // their attempts one after the other (no gaps, no repeats). Only this result's transaction holds it.
      // BUG-465: the lock also makes "this post already wrote its tries here" safe to check. A queued post's chunk cut
      // part-way by a crash or deploy runs again whole under the same post id (a chunk is not one transaction, D6), so
      // the tests it had written come back; their tries are already stored and are not written a second time.
      const [runCase] = attempts.length > 0 ? await runCaseQuery.for('update') : await runCaseQuery
      if (!runCase) throw new UpdateCaseResultError(`Test run case not found: ${item.testRunCaseId}`, 'CASE_NOT_FOUND')
      // BUG-356: a recorded case result follows the run policy; checked before anything of this item is written.
      if (recordedRefusal && runCase.status !== 'not_run') {
        throw new UpdateCaseResultError(recordedRefusal, 'RESULT_EDIT_FORBIDDEN')
      }
      if (attempts.length > 0) {
        const [written] = await tx
          .select({ id: runCaseAttempts.id })
          .from(runCaseAttempts)
          .where(and(eq(runCaseAttempts.testRunCaseId, item.testRunCaseId), eq(runCaseAttempts.postId, item.postId!)))
          .limit(1)
        if (!written) {
          const [{ maxNo }] = await tx
            .select({ maxNo: sql<number | null>`MAX(${runCaseAttempts.attemptNo})` })
            .from(runCaseAttempts)
            .where(eq(runCaseAttempts.testRunCaseId, item.testRunCaseId))
          const first = Number(maxNo ?? 0) + 1
          await tx.insert(runCaseAttempts).values(
            attempts.map((attempt, i) => ({
              id: createId(),
              testRunCaseId: item.testRunCaseId,
              attemptNo: first + i,
              status: attempt.status,
              durationMs: attempt.durationMs,
              comment: attempt.comment,
              steps: attempt.steps && attempt.steps.length > 0 ? attempt.steps : null,
              executedAt: attempt.executedAt,
              executedBy: item.executedBy,
              postId: item.postId!,
            })),
          )
        }
      }
      const result = await applyCaseResult(
        tx,
        {
          projectId,
          testRunId,
          runRef,
          testRunCaseId: item.testRunCaseId,
          testCaseId: runCase.testCaseId,
          snapshotCaseRef: runCase.snapshotCaseRef,
          snapshotTitle: runCase.snapshotTitle,
          current: { status: runCase.status, comment: runCase.comment, executedBy: runCase.executedBy, executedAt: runCase.executedAt },
        },
        {
          actorId,
          status,
          comment: item.comment,
          imported: { importSupplied, executedAt: item.executedAt, executedBy: item.executedBy },
          durationMs: item.durationMs ?? null,
        },
      )
      for (const step of steps) {
        const [snapshot] = await tx
          .select({ position: runCaseStepSnapshots.position })
          .from(runCaseStepSnapshots)
          .where(and(eq(runCaseStepSnapshots.id, step.stepSnapshotId), eq(runCaseStepSnapshots.testRunCaseId, item.testRunCaseId)))
          .limit(1)
        if (!snapshot) {
          throw new UpdateCaseResultError(`Step snapshot not found on run case: ${step.stepSnapshotId}`, 'STEP_NOT_FOUND')
        }
        const [existing] = await tx
          .select({
            id: runStepResults.id,
            status: runStepResults.status,
            comment: runStepResults.comment,
            executedBy: runStepResults.executedBy,
            executedAt: runStepResults.executedAt,
          })
          .from(runStepResults)
          .where(and(eq(runStepResults.testRunCaseId, item.testRunCaseId), eq(runStepResults.stepSnapshotId, step.stepSnapshotId)))
          .limit(1)
        // BUG-356: so does a recorded step result; throwing rolls the whole item back, the case result included.
        if (recordedRefusal && existing && existing.status !== 'not_run') {
          throw new UpdateCaseResultError(recordedRefusal, 'RESULT_EDIT_FORBIDDEN')
        }
        await applyStepResult(
          tx,
          {
            projectId,
            testRunId,
            runRef,
            testRunCaseId: item.testRunCaseId,
            stepSnapshotId: step.stepSnapshotId,
            snapshotCaseRef: runCase.snapshotCaseRef,
            position: snapshot.position,
            existing: existing ?? null,
          },
          {
            actorId,
            status: step.status,
            imported: { importSupplied, executedAt: step.executedAt ?? item.executedAt, executedBy: step.executedBy ?? item.executedBy },
          },
        )
      }
      return result
    })
  } catch (err) {
    if (err instanceof UpdateCaseResultError || err instanceof RecycleBinServiceError) throw err
    const message = err instanceof Error ? err.message : String(err)
    throw new UpdateCaseResultError(`Failed to import result: ${message}`, 'TRANSACTION_FAILED')
  }
}
