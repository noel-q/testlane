/**
 * ProjectDeleteEngine — the phases that hard-delete a project, shared by two callers
 * (WI-102, task-02; moved out of WI-91's ProjectImportDeleteService unchanged):
 *   - `import` mode: WI-91's `DELETE /api/projects/{id}/import` (ProjectImportDeleteService).
 *     Phase C deletes only the creator's, actor-less and `project.import_*` audit rows, and
 *     phase D refuses if any other audit row appeared.
 *   - `any` mode: a Super Admin's `project_delete` job (WI-102, task-03). Phase C deletes
 *     every audit row of the project (the caller's org-level summary row keeps the record),
 *     and phase D deletes any that appeared since.
 * One call is one time-boxed pass, resuming at the first unfinished phase:
 *   A. S3 objects, keyset over the project's rows with a key (the cursor is the caller's);
 *   B. content, through clearProjectContentData with the deadline (re-runnable); right
 *      before the rows go it deletes the object of every keyed row still present again,
 *      so a file added while A ran (whatever its id) is never left behind;
 *   C. the project's audit rows, 5,000 at a time (WI-91's pass rows kept for D);
 *   D. one transaction, the project row locked: the caller's refusals again, refuse if
 *      keyed files appeared, read the assigned custom-field definitions, delete the
 *      project (the rest cascades; exactly one row, or roll back), then the caller's
 *      `finish` writes its summary in the same transaction.
 * Before any work every pass refuses: cases of this project held by another project's
 * runs or plans (BUG-258, before phase A deletes any file), and keyed files with S3
 * unconfigured. The caller holds the lock and runs its own refusals first.
 */

import { and, eq, gt, inArray, isNotNull, ne, or, sql } from 'drizzle-orm'
import type { MySql2Database } from 'drizzle-orm/mysql2'
import {
  attachmentsMetadata,
  auditLog,
  bulkJobs,
  customFieldDefinitions,
  customFieldProjectAssignments,
  projects,
  testCases,
  testRunCases,
  testRuns,
} from '../schema'
import type * as schema from '../schema'
import { jsonText } from '../src/bulk-jobs/json-fields'
import { db } from '../src/index'
import { IMPORT_DELETE_ACTION_PREFIX, PROJECT_STATUS_ACTIONS } from '../src/import/import-delete-rules'
import { logger } from '../src/logger'
import {
  ContentHeldElsewhereError,
  ObjectsNotDeletedError,
  clearProjectContentData,
  findProjectsHoldingContent,
  holderNamesText,
} from '../src/seed/clear'
import { deleteProjectAttachmentObjects } from '../src/storage/attachment-objects'
import { deleteProjectMilestoneReportObjects } from './milestone-report/objects'
import { isS3Configured } from '../src/storage/s3-config'

/** WI-91's per-pass audit rows (import mode only; `any` keeps its state in the job). */
export const IMPORT_DELETE_PASS_ACTION = 'project.import_delete_pass'
const AUDIT_DELETE_BATCH = 5000
/** Failed keys kept in a pass or summary row; the log has every one. */
export const FAILED_KEYS_KEPT = 200

export type ProjectDeleteErrorCode =
  | 'PROJECT_NOT_FOUND'
  | 'CONFIRM_SLUG_MISMATCH'
  | 'PROJECT_NOT_IMPORT_CREATED'
  | 'PROJECT_HAS_OTHER_ACTIVITY'
  | 'NOT_A_REHEARSAL_PROJECT'
  | 'ATTACHMENT_STORAGE_NOT_CONFIGURED'
  | 'IMPORT_DELETE_IN_PROGRESS'
  | 'PROJECT_HAS_RUNNING_JOBS'
  | 'PROJECT_CHANGED_DURING_DELETE'
  | 'CASES_IN_OTHER_PROJECT_RUNS'

/**
 * WI-102, `any` mode only: some of the project's files failed to delete from storage. A plain
 * error, never a refusal: the delete job retries it (D5: every S3 object is deleted), and the
 * pass that threw saves nothing, so the next attempt starts phase A where the last good pass left it.
 */
export class StorageDeleteFailedError extends Error {
  constructor(
    readonly failed: number,
    readonly failedKeys: string[],
  ) {
    super(`${failed} ${failed === 1 ? "file couldn't" : "files couldn't"} be deleted from storage.`)
    this.name = 'StorageDeleteFailedError'
  }
}

/** A refusal of a project delete, in either mode (WI-91's routes map it unchanged). */
export class ProjectDeleteError extends Error {
  constructor(
    message: string,
    public readonly code: ProjectDeleteErrorCode,
    public readonly details?: unknown,
  ) {
    super(message)
    this.name = 'ProjectDeleteError'
  }
}

export type DeleteMode = 'import' | 'any'
export type DeleteProject = typeof projects.$inferSelect
/** `db` or a transaction: the refusals run on either (phase D re-runs them under its lock). */
export type DeleteClient = Pick<typeof db, 'select' | 'execute'>
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

export type DeleteRemaining = { s3Objects: number; testRunCases: number; testCases: number; auditRows: number }

/** What one pass did; WI-91 keeps it in its pass audit row, the job in its progress payload. */
export type PassMetadata = {
  pass: number
  phase: 'objects' | 'content' | 'audit'
  s3Cursor: string
  s3Done: boolean
  s3Deleted: number
  /** Phase B's deletes; not files, see s3ObjectsRechecked. */
  s3Rechecked?: number
  s3Failures: number
  s3FailedKeys: string[]
  counts: Record<string, number>
  auditRowsDeleted: number
}

export type PassResult = {
  /** True when phase D committed: the project row is gone. */
  done: boolean
  /** Something was deleted in this pass (WI-91 records a pass row only then). */
  worked: boolean
  meta: PassMetadata
  /** Set when `done`: the custom-field definitions that were assigned to the project. */
  customFieldDefinitions?: Array<{ id: string; name: string }>
}

export function affectedRows(result: unknown): number {
  const header = Array.isArray(result) ? result[0] : result
  return Number((header as { affectedRows?: number } | undefined)?.affectedRows ?? 0)
}

export function addCounts(into: Record<string, number>, from: Record<string, number>): void {
  for (const [table, n] of Object.entries(from)) into[table] = (into[table] ?? 0) + n
}

/** BUG-258: another project's runs or plans still hold this project's cases; nothing was deleted. */
export function casesHeldElsewhereError(projectNames: string[]): ProjectDeleteError {
  return new ProjectDeleteError(
    `Some of this project's cases are still in test runs or plans of other projects (${holderNamesText(projectNames)}). ` +
      'Nothing was deleted. Remove those cases from those runs and plans, then try again.',
    'CASES_IN_OTHER_PROJECT_RUNS',
    { projects: projectNames },
  )
}

/**
 * Bulk jobs queued or running on the project, or writing into it from another project (SN-17
 * transfers, BUG-306), other than `exceptJobId` (the delete job itself).
 */
export async function countRunningJobs(
  projectId: string,
  client: DeleteClient = db,
  options: { exceptJobId?: string } = {},
): Promise<number> {
  const [row] = await client
    .select({ n: sql<number>`COUNT(*)` })
    .from(bulkJobs)
    .where(
      and(
        or(eq(bulkJobs.projectId, projectId), sql`${jsonText(bulkJobs.payload, '$.targetProjectId')} = ${projectId}`),
        inArray(bulkJobs.status, ['queued', 'running']),
        ...(options.exceptJobId ? [ne(bulkJobs.id, options.exceptJobId)] : []),
      ),
    )
  return Number(row?.n ?? 0)
}

/** Refusal: a bulk job queued or running on the project would write behind the delete. */
export async function assertNoRunningJobs(
  projectId: string,
  client: DeleteClient = db,
  options: { exceptJobId?: string } = {},
): Promise<void> {
  const n = await countRunningJobs(projectId, client, options)
  if (n > 0) {
    throw new ProjectDeleteError(
      'A bulk job is queued or running on this project; send the delete again once it has finished.',
      'PROJECT_HAS_RUNNING_JOBS',
      { jobs: n },
    )
  }
}

/** Refusals every pass makes before any work: BUG-258's held cases, then storage for keyed files. */
export async function assertDeletable(projectId: string): Promise<void> {
  const typedDb = db as unknown as MySql2Database<typeof schema>
  // BUG-258: before phase A deletes any file, the same check phase B's clear makes (BUG-252).
  const holders = await findProjectsHoldingContent(typedDb, [projectId])
  if (holders.length > 0) throw casesHeldElsewhereError(holders)
  const [keyed] = await db
    .select({ n: sql<number>`COUNT(*)` })
    .from(attachmentsMetadata)
    .where(and(eq(attachmentsMetadata.projectId, projectId), isNotNull(attachmentsMetadata.s3Key)))
  if (Number(keyed?.n ?? 0) > 0 && !isS3Configured()) {
    throw new ProjectDeleteError(
      'Attachment storage is not configured, so this project’s files cannot be deleted.',
      'ATTACHMENT_STORAGE_NOT_CONFIGURED',
    )
  }
}

/**
 * Phase C's rows. Import: the creator's, actor-less ones, WI-91's own and the project's archive and
 * restore rows (WI-102; whoever wrote them, as `otherActors` ignores them), never another user's. Any: every one.
 */
function deletableAuditRows(mode: DeleteMode, project: DeleteProject) {
  if (mode === 'any') return sql`TRUE`
  // LIKE treats `_` (and `%`) as wildcards: escape them so only `project.import_…` matches.
  const prefix = IMPORT_DELETE_ACTION_PREFIX.replace(/[\\%_]/g, (c) => `\\${c}`)
  const statusActions = sql.join(PROJECT_STATUS_ACTIONS.map((a) => sql`${a}`), sql`, `)
  return sql`(${project.createdBy === null ? sql`FALSE` : sql`actor_id = ${project.createdBy}`} OR actor_id IS NULL OR action LIKE ${`${prefix}%`} OR action IN (${statusActions}))`
}

export async function remainingCounts(projectId: string, s3Cursor: string, s3Done: boolean): Promise<DeleteRemaining> {
  const one = async (query: Promise<Array<{ n: number }>>) => Number((await query)[0]?.n ?? 0)
  const [s3Objects, runCases, cases, audit] = await Promise.all([
    s3Done
      ? Promise.resolve(0)
      : one(
          db
            .select({ n: sql<number>`COUNT(*)` })
            .from(attachmentsMetadata)
            .where(
              and(
                eq(attachmentsMetadata.projectId, projectId),
                isNotNull(attachmentsMetadata.s3Key),
                gt(attachmentsMetadata.id, s3Cursor),
              ),
            ),
        ),
    one(
      db
        .select({ n: sql<number>`COUNT(*)` })
        .from(testRunCases)
        .innerJoin(testRuns, eq(testRuns.id, testRunCases.testRunId))
        .where(eq(testRuns.projectId, projectId)),
    ),
    one(db.select({ n: sql<number>`COUNT(*)` }).from(testCases).where(eq(testCases.projectId, projectId))),
    one(
      db
        .select({ n: sql<number>`COUNT(*)` })
        .from(auditLog)
        .where(and(eq(auditLog.projectId, projectId), ne(auditLog.action, IMPORT_DELETE_PASS_ACTION))),
    ),
  ])
  return { s3Objects, testRunCases: runCases, testCases: cases, auditRows: audit }
}

/**
 * One pass of phases A to D. `resume` is where the last pass left phase A; `refuseUnderLock`
 * re-runs the caller's refusals inside phase D's transaction; `finish` writes the caller's
 * summary (audit row, notification) in that transaction, after the project row is gone. A
 * refusal under the lock rolls phase D back and is thrown, after `onRefusedUnderLock` has
 * been given this pass's work (WI-91 keeps it in a pass row for the next call).
 */
export async function runProjectDeletePass(input: {
  mode: DeleteMode
  project: DeleteProject
  deadlineMs: number
  pass: number
  resume: { s3Cursor: string; s3Done: boolean }
  /** Prefix of the log lines: `[import-delete]` or `[project-delete]`. */
  logTag: string
  refuseUnderLock: (tx: Tx) => Promise<void>
  finish: (tx: Tx, done: { meta: PassMetadata; customFieldDefinitions: Array<{ id: string; name: string }>; auditRowsDeletedInD: number }) => Promise<void>
  onRefusedUnderLock?: (meta: PassMetadata, worked: boolean, err: unknown) => Promise<void>
}): Promise<PassResult> {
  const { mode, project, deadlineMs } = input
  const typedDb = db as unknown as MySql2Database<typeof schema>
  const meta: PassMetadata = {
    pass: input.pass,
    phase: 'objects',
    s3Cursor: input.resume.s3Cursor,
    s3Done: input.resume.s3Done,
    s3Deleted: 0,
    s3Rechecked: 0,
    s3Failures: 0,
    s3FailedKeys: [],
    counts: {},
    auditRowsDeleted: 0,
  }
  let worked = false
  const pastDeadline = () => worked && Date.now() >= deadlineMs

  // A. S3 objects.
  // PRJA-4345: milestone report files go first, in both modes: a project delete's rows go by cascade (losing the keys),
  // and an import delete removes the data the reports were made from. Each file deleted has its key nulled (the report
  // then reads expired), so a later pass only meets what is left. A project's reports are few (rows live 90 days), so
  // no deadline: the step runs to the end in one pass. As for attachments, only a project delete stops on a failure.
  if (!meta.s3Done) {
    const reports = await deleteProjectMilestoneReportObjects(project.id)
    if (reports.objects > 0) worked = true
    for (const key of reports.failedKeys) logger.warn(`${input.logTag} milestone report file delete failed`, { projectId: project.id, key })
    if (mode === 'any' && reports.failedKeys.length > 0) throw new StorageDeleteFailedError(reports.failedKeys.length, reports.failedKeys)
  }
  if (!meta.s3Done) {
    const objects = await deleteProjectAttachmentObjects(typedDb, project.id, { afterId: meta.s3Cursor, deadlineMs })
    meta.s3Cursor = objects.lastId
    meta.s3Done = objects.done
    meta.s3Deleted = objects.deleted
    meta.s3Failures = objects.failed
    meta.s3FailedKeys = objects.failedKeys.slice(0, FAILED_KEYS_KEPT)
    for (const key of objects.failedKeys) logger.warn(`${input.logTag} object delete failed`, { projectId: project.id, key })
    if (objects.objects > 0) worked = true
    // WI-102: a project delete never goes on past a file it couldn't delete (import mode reports and carries on).
    if (mode === 'any' && objects.failed > 0) throw new StorageDeleteFailedError(objects.failed, objects.failedKeys)
  }

  let finished = meta.s3Done && !pastDeadline()
  // B. Content.
  if (finished) {
    meta.phase = 'content'
    const content = await clearProjectContentData(typedDb, [project.id], {
      deadlineMs,
      workDone: worked,
      // WI-102: in any mode a failed object keeps every attachment row, so the retry reaches its file.
      keepRowsWhenObjectsFail: mode === 'any',
    }).catch((err: unknown) => {
      // A case moved in between the early check and here: the same 409, never a 500.
      if (err instanceof ContentHeldElsewhereError) throw casesHeldElsewhereError(err.projectNames)
      if (err instanceof ObjectsNotDeletedError) throw new StorageDeleteFailedError(err.failed, err.failedKeys)
      throw err
    })
    meta.counts = content.counts
    // Every keyed row still present, before its row goes: a file uploaded while A ran may
    // have an id behind A's cursor (a pre-signed upload's id is minted at its start).
    meta.s3Rechecked = content.objects.deleted
    meta.s3Failures += content.objects.failed
    meta.s3FailedKeys = meta.s3FailedKeys.concat(content.objects.failedKeys).slice(0, FAILED_KEYS_KEPT)
    for (const key of content.objects.failedKeys) logger.warn(`${input.logTag} object delete failed`, { projectId: project.id, key })
    if (Object.values(content.counts).some((n) => n > 0)) worked = true
    finished = content.done && !pastDeadline()
  }
  // C. The project's own audit rows (WI-91's pass rows stay for D).
  if (finished) {
    meta.phase = 'audit'
    for (;;) {
      if (pastDeadline()) {
        finished = false
        break
      }
      const n = affectedRows(
        await db.execute(
          sql`DELETE FROM audit_log WHERE project_id = ${project.id} AND action <> ${IMPORT_DELETE_PASS_ACTION} AND ${deletableAuditRows(mode, project)} LIMIT ${AUDIT_DELETE_BATCH}`,
        ),
      )
      meta.auditRowsDeleted += n
      worked = true
      if (n < AUDIT_DELETE_BATCH) break
    }
  }
  if (!finished) return { done: false, worked, meta }

  // D. Finish, in one transaction.
  let definitions: Array<{ id: string; name: string }>
  try {
    definitions = await db.transaction(async (tx) => {
      const notFound = () => new ProjectDeleteError('Project not found.', 'PROJECT_NOT_FOUND')
      // The row lock makes a second final call wait here, then find no project.
      const [locked] = (await tx.execute(sql`SELECT id FROM projects WHERE id = ${project.id} FOR UPDATE`)) as unknown as [
        Array<{ id: string }>,
      ]
      if (!locked || locked.length !== 1) throw notFound()
      // The refusals again, now that nothing can start writing to the project unseen.
      await input.refuseUnderLock(tx)
      const changed = (detail: string, n: number) =>
        new ProjectDeleteError(
          `The project changed while it was being deleted (${detail}); send the delete again to finish it.`,
          'PROJECT_CHANGED_DURING_DELETE',
          { [detail]: n },
        )
      const [keyedRow] = await tx
        .select({ n: sql<number>`COUNT(*)` })
        .from(attachmentsMetadata)
        .where(and(eq(attachmentsMetadata.projectId, project.id), isNotNull(attachmentsMetadata.s3Key)))
      if (Number(keyedRow?.n ?? 0) > 0) throw changed('newFiles', Number(keyedRow!.n))
      let auditRowsDeletedInD = 0
      if (mode === 'import') {
        const [auditRow] = await tx
          .select({ n: sql<number>`COUNT(*)` })
          .from(auditLog)
          .where(and(eq(auditLog.projectId, project.id), ne(auditLog.action, IMPORT_DELETE_PASS_ACTION)))
        if (Number(auditRow?.n ?? 0) > 0) throw changed('newAuditRows', Number(auditRow!.n))
      } else {
        // Rows written since phase C (none expected while the project is deleting): never
        // leave one for audit_log.project_id's SET NULL to turn into an orphan.
        auditRowsDeletedInD = affectedRows(await tx.delete(auditLog).where(eq(auditLog.projectId, project.id)))
      }

      const defs = await tx
        .select({ id: customFieldDefinitions.id, name: customFieldDefinitions.name })
        .from(customFieldProjectAssignments)
        .innerJoin(customFieldDefinitions, eq(customFieldDefinitions.id, customFieldProjectAssignments.fieldId))
        .where(eq(customFieldProjectAssignments.projectId, project.id))
      if (mode === 'import') {
        await tx.delete(auditLog).where(and(eq(auditLog.projectId, project.id), eq(auditLog.action, IMPORT_DELETE_PASS_ACTION)))
      }
      // Exactly one row, or roll back: two final calls can never write two summaries.
      if (affectedRows(await tx.delete(projects).where(eq(projects.id, project.id))) !== 1) throw notFound()
      // After the project row: audit_log.project_id is SET NULL, so the summary is project-less.
      await input.finish(tx, { meta, customFieldDefinitions: defs, auditRowsDeletedInD })
      return defs
    })
  } catch (err) {
    if (input.onRefusedUnderLock) await input.onRefusedUnderLock(meta, worked, err)
    throw err
  }
  return { done: true, worked, meta, customFieldDefinitions: definitions }
}
