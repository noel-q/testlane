/**
 * RunCommentService — a run case's list of comments (WI-97, Testiny import R8, server part), over the
 * `run_execution_comments` table. Separate from the run case's single `comment` (the execution note written by
 * the result POST) and from case comments on the case definition.
 *
 * Writes need a writable run: `active`, not recycled (Decision 18, what the execution UI allows).
 */

import { and, eq } from 'drizzle-orm'
import { runExecutionComments, testRunCases, testRuns } from '../schema'
import { db } from '../src/index'
import {
  assertImportWrite,
  assertUsersInActorOrg,
  importAuditMetadata,
  isDuplicateKeyOn,
  readExternalRef,
  readImportDates,
  suppliedImportFields,
  type ExistingFlag,
} from '../src/import/import-fields'
import { assertPermission, getEffectivePermissions } from '../src/rbac/assert-min-role'
import { hasPermission } from '../src/rbac/permissions'
import { findRunCaseComment, loadRunCaseComments, type RunCaseCommentIO } from '../src/runs/read'
import { createId } from '../src/utils/id'
import { recordAudit } from './AuditService'
import { assertRunNotBuilding } from './RecycleBinService'

export type { RunCaseCommentIO } from '../src/runs/read'

export type RunCommentServiceErrorCode =
  | 'RUN_NOT_FOUND'
  | 'CASE_NOT_FOUND'
  | 'COMMENT_NOT_FOUND'
  | 'RUN_NOT_EXECUTABLE'
  | 'INSUFFICIENT_PERMISSIONS'
  | 'TRANSACTION_FAILED'

export class RunCommentServiceError extends Error {
  constructor(
    message: string,
    public readonly code: RunCommentServiceErrorCode,
  ) {
    super(message)
    this.name = 'RunCommentServiceError'
  }
}

interface RunCaseTarget {
  projectId: string
  testRunId: string
  testRunCaseId: string
  actorId: string
}

export interface AddRunCaseCommentInput extends RunCaseTarget {
  content: string
  /** Import-only (the import permission): the original author, a user of the org, active or not. */
  authorId?: string
  /** Import-only: the original time (ISO 8601 with offset); `updated_at` is written as the same. */
  createdAt?: string
  /** Import-only, set together: re-sending the same pair on the same run case returns that comment. */
  externalSource?: string
  externalId?: string
}

export interface DeleteRunCaseCommentInput extends RunCaseTarget {
  commentId: string
}

/** The rows an UPDATE changed (mysql2's result header). */
function affectedRowCount(result: unknown): number {
  const header = Array.isArray(result) ? result[0] : result
  return Number((header as { affectedRows?: number } | undefined)?.affectedRows ?? 0)
}

/**
 * The run (in the project) and the run case (in the run), checked in that order, with the run's writability
 * for writes in between: run → status/recycled → run case, as updateCaseResult does.
 */
async function loadRunCase(target: RunCaseTarget, write: boolean): Promise<{ runRef: string; snapshotCaseRef: string }> {
  const [row] = await db
    .select({
      runId: testRuns.id,
      runRef: testRuns.runRef,
      runStatus: testRuns.status,
      recycledAt: testRuns.recycledAt,
      caseId: testRunCases.id,
      snapshotCaseRef: testRunCases.snapshotCaseRef,
    })
    .from(testRuns)
    .leftJoin(testRunCases, and(eq(testRunCases.id, target.testRunCaseId), eq(testRunCases.testRunId, testRuns.id)))
    .where(and(eq(testRuns.id, target.testRunId), eq(testRuns.projectId, target.projectId)))
    .limit(1)
  if (!row) throw new RunCommentServiceError(`Test run not found: ${target.testRunId}`, 'RUN_NOT_FOUND')
  // A run still being built answers RUN_BUILDING; one in the bin keeps RUN_NOT_EXECUTABLE (Riley, 2026-10-14).
  if (write) await assertRunNotBuilding({ id: row.runId, recycledAt: row.recycledAt })
  if (write && (row.runStatus === 'sealed' || row.runStatus === 'archived' || row.recycledAt !== null)) {
    throw new RunCommentServiceError(
      `Cannot change comments on a run that is ${row.recycledAt ? 'in the Recycle Bin' : row.runStatus}.`,
      'RUN_NOT_EXECUTABLE',
    )
  }
  if (!row.caseId) throw new RunCommentServiceError(`Test run case not found: ${target.testRunCaseId}`, 'CASE_NOT_FOUND')
  return { runRef: row.runRef, snapshotCaseRef: row.snapshotCaseRef ?? '' }
}

/** A run case's comments, oldest first, without deleted ones. `testRuns.view`. */
export async function listRunCaseComments(target: RunCaseTarget): Promise<{ comments: RunCaseCommentIO[] }> {
  await assertPermission(target.actorId, target.projectId, 'testRuns', 'view')
  await loadRunCase(target, false)
  return { comments: await loadRunCaseComments(target.testRunCaseId) }
}

/**
 * Add a comment to a run case. `testRuns.execute`. The author is the actor unless an import supplies
 * `authorId`; an import may also set `createdAt` and the external ID pair (re-send → the existing comment,
 * `existing: true`, deleted ones included since the unique index doesn't know about `is_deleted`).
 */
export async function addRunCaseComment(input: AddRunCaseCommentInput): Promise<RunCaseCommentIO & ExistingFlag> {
  const { actorId, projectId, testRunId, testRunCaseId, content } = input
  await assertPermission(actorId, projectId, 'testRuns', 'execute')
  const ref = readExternalRef(input)
  const importSupplied = suppliedImportFields(input, ['createdAt', 'authorId', 'externalSource', 'externalId'])
  if (importSupplied.length > 0) await assertImportWrite(actorId)
  const { createdAt } = readImportDates({ createdAt: input.createdAt })
  if (input.authorId !== undefined) await assertUsersInActorOrg(actorId, [input.authorId])

  // A re-send is answered before the writability check (read-only), so it still gets 200 after sealing.
  if (ref) {
    await loadRunCase(input, false)
    const found = await findRunCaseComment(testRunCaseId, ref)
    if (found) return { ...found, existing: true }
  }
  const { runRef, snapshotCaseRef } = await loadRunCase(input, true)

  const commentId = createId()
  try {
    await db.transaction(async (tx) => {
      await tx.insert(runExecutionComments).values({
        id: commentId,
        testRunCaseId,
        userId: input.authorId ?? actorId,
        content,
        ...(createdAt ? { createdAt, updatedAt: createdAt } : {}),
        ...(ref ?? {}),
      })
      const metadata = { testRunId, runRef, snapshotCaseRef }
      await recordAudit(
        {
          projectId,
          entityType: 'test_run_case',
          entityId: testRunCaseId,
          action: 'run_comment.created',
          actorId,
          newValue: { commentId, content },
          metadata: importSupplied.length > 0 ? importAuditMetadata(metadata, { importSupplied, ...(ref ?? {}) }) : metadata,
        },
        tx,
      )
    })
  } catch (err) {
    // A concurrent create with the same import id won the race; return its comment.
    if (ref && isDuplicateKeyOn(err, 'rec_case_external_unique')) {
      const found = await findRunCaseComment(testRunCaseId, ref)
      if (found) return { ...found, existing: true }
    }
    const message = err instanceof Error ? err.message : String(err)
    throw new RunCommentServiceError(`Run comment creation failed: ${message}`, 'TRANSACTION_FAILED')
  }

  const created = await findRunCaseComment(testRunCaseId, { id: commentId })
  if (!created) throw new RunCommentServiceError('Run comment not found after create.', 'TRANSACTION_FAILED')
  return created
}

/**
 * Soft-delete a run case's comment (content kept). Its author, or anyone with `testRuns.edit`; a deleted
 * comment is not found again.
 */
export async function deleteRunCaseComment(input: DeleteRunCaseCommentInput): Promise<{ id: string; isDeleted: true }> {
  const { actorId, projectId, testRunId, testRunCaseId, commentId } = input
  await assertPermission(actorId, projectId, 'testRuns', 'view')
  const { runRef, snapshotCaseRef } = await loadRunCase(input, true)
  const comment = await findRunCaseComment(testRunCaseId, { id: commentId })
  if (!comment || comment.isDeleted) {
    throw new RunCommentServiceError(`Run comment not found: ${commentId}`, 'COMMENT_NOT_FOUND')
  }
  if (comment.authorId !== actorId) {
    const permissions = await getEffectivePermissions(actorId, projectId)
    if (!permissions || !hasPermission(permissions, 'testRuns', 'edit')) {
      throw new RunCommentServiceError(
        'Only the comment’s author or someone who can edit runs can delete it.',
        'INSUFFICIENT_PERMISSIONS',
      )
    }
  }
  try {
    await db.transaction(async (tx) => {
      // Only a live comment: a concurrent delete leaves 0 rows, which is 404 and rolls the audit row back.
      const result = await tx
        .update(runExecutionComments)
        .set({ isDeleted: true })
        .where(
          and(
            eq(runExecutionComments.id, commentId),
            eq(runExecutionComments.testRunCaseId, testRunCaseId),
            eq(runExecutionComments.isDeleted, false),
          ),
        )
      if (affectedRowCount(result) === 0) {
        throw new RunCommentServiceError(`Run comment not found: ${commentId}`, 'COMMENT_NOT_FOUND')
      }
      await recordAudit(
        {
          projectId,
          entityType: 'test_run_case',
          entityId: testRunCaseId,
          action: 'run_comment.deleted',
          actorId,
          oldValue: { commentId, content: comment.content },
          newValue: { commentId, isDeleted: true },
          metadata: { testRunId, runRef, snapshotCaseRef },
        },
        tx,
      )
    })
  } catch (err) {
    if (err instanceof RunCommentServiceError) throw err
    const message = err instanceof Error ? err.message : String(err)
    throw new RunCommentServiceError(`Run comment delete failed: ${message}`, 'TRANSACTION_FAILED')
  }
  return { id: commentId, isDeleted: true }
}
