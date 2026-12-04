/**
 * ImportBulkService — the import's bulk write endpoints (WI-99, Testiny import R10): cases (create or update by
 * external ID), case comments and results, up to 500 items per call, one outcome per item.
 *
 * Import permission only, checked once per request. Items run one after another, each in its own transaction
 * through the single-item functions (createCase, updateCase, addCaseComment, recordImportedResult), so one
 * failing item never fails the rest and the project's ref counter is never held across the batch.
 */

import { eq } from 'drizzle-orm'
import { projects, testRuns, type CaseTemplate } from '../schema'
import { db } from '../src/index'
import { JobInProgressError } from '../src/bulk-jobs/job-guard'
import { summarize, type BulkItemResult, type BulkSummary } from '../src/import/bulk-result'
import {
  assertImportWrite,
  IMPORT_ROUTE_PERMISSION_MESSAGE,
  ImportFieldError,
  parseImportDate,
  unknownUserError,
  usersInActorOrg,
} from '../src/import/import-fields'
import { logger } from '../src/logger'
import { assertPermission, InsufficientPermissionsError } from '../src/rbac/assert-min-role'
import { runPolicyRefusal } from '../src/runs/run-policy'
import { CustomFieldServiceError, loadAssignedFields, type CustomFieldValueMap } from './CustomFieldService'
import { assertRunWritable, RecycleBinServiceError } from './RecycleBinService'
import {
  recordImportedResult,
  UpdateCaseResultError,
  type CaseResultStatusInput,
} from './ExecutionService'
import {
  addCaseComment,
  createCase,
  findCaseByExternalRef,
  TestCaseServiceError,
  updateCase,
  type CasePriority,
  type CaseStepIO,
  type CaseType,
  type UpdateCaseInput,
} from './TestCaseService'

export type { BulkItemResult, BulkItemStatus, BulkSummary } from '../src/import/bulk-result'

export interface ImportCaseItem {
  externalSource: string
  externalId: string
  /** `TC-<n>`: kept on create; on update it must equal the existing case's ref (else CASE_REF_MISMATCH). */
  caseRef?: string
  title: string
  folderId?: string | null
  priority?: CasePriority
  type?: CaseType
  preconditions?: string
  description?: string
  tags?: string[]
  assignedTo?: string | null
  steps?: CaseStepIO[]
  /**
   * WI-135: Testiny's template (`STEPS` → 'steps', `TEXT` → 'text') and a Text case's `steps_text` /
   * `expected_result_text`. A Text item sends no `steps` (TEMPLATE_MISMATCH item error otherwise).
   */
  template?: CaseTemplate
  stepsText?: string | null
  expectedResultText?: string | null
  customFieldValues?: CustomFieldValueMap
  /** Skips required custom fields on create and on update, as on the single create. */
  creationSource?: 'quick_create' | 'duplicate' | 'copy' | 'import'
  isArchived?: boolean
  /** Applied on create only (they describe creation). */
  createdAt?: string
  createdBy?: string
  /** Applied on create and on update (the case's `updated_at` after this write). */
  updatedAt?: string
  /** WI-141 D16: the built-in automation status (the Testiny import's `cf__isautomated`); the CSV import never sets it. */
  automationStatus?: 'manual' | 'automated' | 'semi_automated'
}

export interface ImportCaseCommentItem {
  caseId: string
  stepId?: string | null
  body: string
  createdAt?: string
  authorId?: string
  externalSource: string
  externalId: string
}

export interface ImportResultItem {
  testRunCaseId: string
  status: CaseResultStatusInput
  comment?: string | null
  executedAt: string
  executedBy: string
  stepResults?: Array<{ stepSnapshotId: string; status: CaseResultStatusInput; executedAt?: string; executedBy?: string }>
}

/** What an INTERNAL item says: the driver's text stays in the server log, never in the response. */
const INTERNAL_ITEM_MESSAGE = 'This item could not be written because of a server error; it is in the server log. Re-send it.'

/**
 * A per-item failure as the item's outcome: the service's code and message, or INTERNAL with a generic message
 * (logged server-side). A service's TRANSACTION_FAILED carries the database's error text, so it is INTERNAL too.
 */
export function itemError(index: number, err: unknown, context: Record<string, unknown>): BulkItemResult {
  const known =
    err instanceof TestCaseServiceError ||
    err instanceof CustomFieldServiceError ||
    err instanceof ImportFieldError ||
    err instanceof UpdateCaseResultError ||
    // RUN_IN_RECYCLE_BIN and RUN_BUILDING when the run went into the bin or back to building mid-batch.
    err instanceof RecycleBinServiceError ||
    // BUG-269: a folder a copy, move or import job still fills (testlane-shared.mdc §1); re-send when it finishes.
    err instanceof JobInProgressError
  if (known && err.code !== 'TRANSACTION_FAILED') {
    return { index, status: 'error', code: err.code, message: err.message }
  }
  if (err instanceof InsufficientPermissionsError) {
    return { index, status: 'error', code: 'INSUFFICIENT_PERMISSIONS', message: err.message }
  }
  const message = err instanceof Error ? err.message : String(err)
  logger.error('[ImportBulkService] item failed', { ...context, index, error: message })
  return { index, status: 'error', code: 'INTERNAL', message: INTERNAL_ITEM_MESSAGE }
}

/** The project, once for the whole request (404 rather than one error per item). */
async function assertProject(projectId: string): Promise<void> {
  const [row] = await db.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId)).limit(1)
  if (!row) throw new TestCaseServiceError('Project not found.', 'PROJECT_NOT_FOUND')
}

/**
 * BUG-470: the case import's checks, in this order (the import permission, 403; the project, 404; create access, 403),
 * shared by `importCasesBulk` and the by-name import, which runs them before it reads anything about the project.
 */
export async function assertCaseImportAccess(actorId: string, projectId: string): Promise<void> {
  await assertImportWrite(actorId, IMPORT_ROUTE_PERMISSION_MESSAGE)
  await assertProject(projectId)
  await assertPermission(actorId, projectId, 'testCases', 'create')
}

/** Drops undefined keys, so a patch only names what the item sent (a named key can write a version row). */
function definedOnly<T extends Record<string, unknown>>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>
}

/**
 * Create or update cases by external ID. Not found → createCase with everything (`created`, or `existing` if a
 * concurrent create won); found → updateCase with updateCase's semantics (tags and custom-field values replaced;
 * steps matched to the case's steps by ID, then by exact text, so a re-sent unchanged batch keeps every step ID,
 * step comment and run link (BUG-199); a version row as for any edit) plus the import-only `updatedAt`
 * (`updated`); found but in the Recycle Bin → error `RECYCLED`, the case untouched.
 */
export async function importCasesBulk(input: {
  actorId: string
  projectId: string
  items: ImportCaseItem[]
  /** WI-141: the import job writing these cases into folders it holds itself; the HTTP route passes none. */
  exceptJobId?: string
}): Promise<BulkSummary> {
  const { actorId, projectId, items, exceptJobId } = input
  await assertCaseImportAccess(actorId, projectId)
  const preloadedFields = await loadAssignedFields(projectId)
  const knownUsers = await usersInActorOrg(actorId, items.flatMap((item) => (item.createdBy ? [item.createdBy] : [])))

  const results: BulkItemResult[] = []
  for (const [index, item] of items.entries()) {
    try {
      if (item.createdBy && !knownUsers.has(item.createdBy)) throw unknownUserError(item.createdBy)
      const ref = { externalSource: item.externalSource, externalId: item.externalId }
      const found = await findCaseByExternalRef(projectId, ref)
      if (!found) {
        const created = await createCase({
          actorId,
          projectId,
          folderId: item.folderId,
          title: item.title,
          priority: item.priority,
          type: item.type,
          preconditions: item.preconditions,
          description: item.description,
          tags: item.tags,
          assignedTo: item.assignedTo,
          steps: item.steps,
          template: item.template,
          stepsText: item.stepsText,
          expectedResultText: item.expectedResultText,
          customFieldValues: item.customFieldValues,
          creationSource: item.creationSource,
          isArchived: item.isArchived,
          importCaseRef: item.caseRef,
          createdAt: item.createdAt,
          createdBy: item.createdBy,
          updatedAt: item.updatedAt,
          automationStatus: item.automationStatus,
          preloadedFields,
          exceptJobId,
          // BUG-300: an import's owner may not be a project member (the source tool's owner), but must be a user of the project's organisation (BUG-556).
          ownerFromImport: true,
          ...ref,
        })
        results.push({
          index,
          status: created.existing ? 'existing' : 'created',
          id: created.id,
          caseRef: created.caseRef,
          externalId: item.externalId,
        })
        continue
      }
      // Review (Riley, 2026-10-13): a case in the Recycle Bin is left alone; re-importing it is WI-108 (parked).
      if (found.recycledAt) {
        results.push({
          index,
          status: 'error',
          code: 'RECYCLED',
          message: `Case ${found.caseRef} with this external ID is in the Recycle Bin; it was not changed. Restore it, or leave it out.`,
          id: found.id,
          caseRef: found.caseRef,
          externalId: item.externalId,
        })
        continue
      }
      if (item.caseRef !== undefined && item.caseRef !== found.caseRef) {
        throw new TestCaseServiceError(
          `caseRef ${item.caseRef} does not match the existing case's ${found.caseRef}.`,
          'CASE_REF_MISMATCH',
        )
      }
      const patch: UpdateCaseInput['patch'] = definedOnly({
        title: item.title,
        folderId: item.folderId,
        priority: item.priority,
        type: item.type,
        preconditions: item.preconditions,
        description: item.description,
        tags: item.tags,
        assignedTo: item.assignedTo,
        steps: item.steps,
        // WI-135: a re-send with another template is the switch (updateCase); absent leaves the case's.
        template: item.template,
        stepsText: item.stepsText,
        expectedResultText: item.expectedResultText,
        customFieldValues: item.customFieldValues,
        isArchived: item.isArchived,
        updatedAt: item.updatedAt,
        automationStatus: item.automationStatus,
      })
      await updateCase({
        actorId,
        projectId,
        caseId: found.id,
        patch,
        exceptJobId,
        skipRequiredCheck: item.creationSource != null,
        preloadedFields,
        // BUG-300: an import's owner may not be a project member (the source tool's owner), but must be a user of the project's organisation (BUG-556).
        ownerFromImport: true,
        importAudit: {
          importSupplied: ['externalSource', 'externalId', ...(item.caseRef !== undefined ? ['caseRef'] : [])],
          ...ref,
        },
      })
      results.push({ index, status: 'updated', id: found.id, caseRef: found.caseRef, externalId: item.externalId })
    } catch (err) {
      results.push({ ...itemError(index, err, { projectId, externalId: item.externalId }), externalId: item.externalId })
    }
  }
  return summarize(results)
}

/** Add case comments with external IDs (`created`, or `existing` on a re-send). */
export async function importCaseCommentsBulk(input: {
  actorId: string
  projectId: string
  items: ImportCaseCommentItem[]
}): Promise<BulkSummary> {
  const { actorId, projectId, items } = input
  await assertImportWrite(actorId, IMPORT_ROUTE_PERMISSION_MESSAGE)
  await assertProject(projectId)
  await assertPermission(actorId, projectId, 'testCases', 'edit')
  const knownUsers = await usersInActorOrg(actorId, items.flatMap((item) => (item.authorId ? [item.authorId] : [])))

  const results: BulkItemResult[] = []
  for (const [index, item] of items.entries()) {
    try {
      if (item.authorId && !knownUsers.has(item.authorId)) throw unknownUserError(item.authorId)
      const comment = await addCaseComment({
        actorId,
        projectId,
        caseId: item.caseId,
        stepId: item.stepId,
        body: item.body,
        createdAt: item.createdAt,
        authorId: item.authorId,
        externalSource: item.externalSource,
        externalId: item.externalId,
      })
      results.push({ index, status: comment.existing ? 'existing' : 'created', id: comment.id, externalId: item.externalId })
    } catch (err) {
      results.push({ ...itemError(index, err, { projectId, externalId: item.externalId }), externalId: item.externalId })
    }
  }
  return summarize(results)
}

/**
 * Record results (with their step results) on one run. The run is checked once: unknown → RUN_NOT_FOUND, not
 * active → RUN_NOT_EXECUTABLE for the whole request, nothing written. Each item is one transaction (`updated`).
 */
export async function importResultsBulk(input: {
  actorId: string
  projectId: string
  testRunId: string
  items: ImportResultItem[]
}): Promise<BulkSummary> {
  const { actorId, projectId, testRunId, items } = input
  await assertImportWrite(actorId, IMPORT_ROUTE_PERMISSION_MESSAGE)
  await assertPermission(actorId, projectId, 'testRuns', 'execute')
  const [run] = await db
    .select({ runRef: testRuns.runRef, status: testRuns.status, projectId: testRuns.projectId, recycledAt: testRuns.recycledAt })
    .from(testRuns)
    .where(eq(testRuns.id, testRunId))
    .limit(1)
  if (!run || run.projectId !== projectId) throw new UpdateCaseResultError(`Test run not found: ${testRunId}`, 'RUN_NOT_FOUND')
  // BUG-203: a run in the bin (or still being built) takes no results, whatever its status.
  await assertRunWritable({ id: testRunId, recycledAt: run.recycledAt })
  if (run.status !== 'active') {
    throw new UpdateCaseResultError(
      `Cannot import results on run with status '${run.status}'. Only active runs accept result changes.`,
      'RUN_NOT_EXECUTABLE',
    )
  }
  // BUG-356: an item onto a recorded result follows "Allow editing test results"; resolved once for the request.
  const recordedRefusal = await runPolicyRefusal(actorId, projectId, 'allowEditingTestResults')
  const knownUsers = await usersInActorOrg(
    actorId,
    items.flatMap((item) => [item.executedBy, ...(item.stepResults ?? []).flatMap((step) => (step.executedBy ? [step.executedBy] : []))]),
  )

  const results: BulkItemResult[] = []
  for (const [index, item] of items.entries()) {
    try {
      for (const userId of [item.executedBy, ...(item.stepResults ?? []).map((step) => step.executedBy)]) {
        if (userId && !knownUsers.has(userId)) throw unknownUserError(userId)
      }
      const executedAt = parseImportDate(item.executedAt, 'executedAt')
      const stepResults = (item.stepResults ?? []).map((step, i) => ({
        stepSnapshotId: step.stepSnapshotId,
        status: step.status,
        executedBy: step.executedBy,
        executedAt: step.executedAt !== undefined ? parseImportDate(step.executedAt, `stepResults[${i}].executedAt`) : undefined,
      }))
      await recordImportedResult({
        projectId,
        testRunId,
        runRef: run.runRef,
        actorId,
        item: { testRunCaseId: item.testRunCaseId, status: item.status, comment: item.comment, executedAt, executedBy: item.executedBy, stepResults },
        recordedRefusal,
      })
      results.push({ index, status: 'updated', id: item.testRunCaseId })
    } catch (err) {
      results.push(itemError(index, err, { testRunId, testRunCaseId: item.testRunCaseId }))
    }
  }
  return summarize(results)
}
