/**
 * RecycleBinService — cross-entity infrastructure for VF-18, shared by all
 * four recyclable entities (folders, test cases, test runs, test plans).
 *
 * This file deliberately contains NO per-entity business logic. Each entity's
 * own recycle()/restore()/purge() lives in its own service — TestCaseService.ts
 * (folders and cases), TestRunService.ts (runs), TestPlanService.ts (plans).
 * What lives here is only what genuinely spans all four: the true-purge flag,
 * the attachment rows a purge removes, the lister registries and the shared
 * error type. The one run-specific guard here, assertRunNotBuilding(), sits
 * beside the error type because every run write shares it.
 *
 * G7: nothing expires. A Super Admin may purge an item at any time while it is
 * in the bin, and purge is a true, final delete (cases and runs only with
 * ALLOW_TRUE_PURGE); restore is never refused for age.
 */

import { and, eq, inArray } from 'drizzle-orm'
import { attachmentsMetadata, bulkJobs } from '../schema'
import { db } from '../src/index'
import { chunk } from '../src/utils/chunk'
import { recordAudit } from './AuditService'

/**
 * G7 (D-b): whether a case or run purge deletes for real. Off unless exactly
 * `true`, like ALLOW_PROJECT_DELETE: off, a case or run purge only ends the
 * restore offer (it stays archived). Plans and folders always delete. On for Dev
 * (test data, no backups) from the release that carries it; any other
 * environment only once it has automated backups (G2).
 */
export function isTruePurgeEnabled(): boolean {
  return process.env.ALLOW_TRUE_PURGE === 'true'
}

export type RecycleBinEntityType = 'folder' | 'test_case' | 'test_run' | 'test_plan'

export interface RecycleBinRow {
  entityType: RecycleBinEntityType
  entityId: string
  projectId: string
  name: string
  recycledAt: Date
  recycledBy: string | null
  /** Folder recycle only — descendant folders recycled with this subtree root. */
  cascadedFolderCount?: number
  /** Folder recycle only — cases unfiled at recycle time (from audit metadata). */
  unfiledCaseCount?: number
  /** Folder recycle only (WI-163) — cases sent to the case recycle bin with the folder (from audit metadata). */
  recycledCaseCount?: number
}

export interface PurgeResult {
  entityType: RecycleBinEntityType
  purgedCount: number
  /** The rows are gone: always for plans and folders; for cases and runs, whether ALLOW_TRUE_PURGE's wipe ran. */
  deleted: boolean
  /** G7 (D-a): a run of 1,000 or more run cases is deleted by this run_purge job; it has left the bin already. */
  jobId?: string
}

/**
 * One lister per recyclable entity, same registration pattern, feeding the
 * Recycle Bin list view each entity's own task builds. Returns rows for one
 * project; the route calling this fans it out per-project as needed.
 */
export const RECYCLE_BIN_LISTERS: Array<(projectId: string) => Promise<RecycleBinRow[]>> = []

/**
 * Listers whose rows have their own paged endpoint (the case recycle bin, WI-21), so the
 * shared list leaves them out instead of shipping every row on each fetch.
 */
export const PAGED_RECYCLE_BIN_LISTERS = new Set<(projectId: string) => Promise<RecycleBinRow[]>>()

/**
 * Entity services register into the arrays above at module load. The list
 * route only imports this file, so without an explicit load the
 * registries would stay empty. Dynamic import after this module has finished
 * initialising avoids the circular static import (entity services import the
 * registries from here).
 */
let entityRegistration: Promise<void> | null = null
function ensureEntityRegistrations(): Promise<void> {
  if (!entityRegistration) {
    entityRegistration = Promise.all([
      import('./TestCaseService'),
      import('./TestRunService'),
      import('./TestPlanService'),
    ]).then(() => undefined)
  }
  return entityRegistration
}

export async function listRecycleBin(projectId: string): Promise<RecycleBinRow[]> {
  await ensureEntityRegistrations()
  const listers = RECYCLE_BIN_LISTERS.filter((list) => !PAGED_RECYCLE_BIN_LISTERS.has(list))
  const rows = await Promise.all(listers.map((list) => list(projectId)))
  return rows.flat().sort((a, b) => b.recycledAt.getTime() - a.recycledAt.getTime())
}

export type RecycleBinServiceErrorCode =
  | 'NOT_RECYCLED'
  | 'NOT_IN_RECYCLE_BIN'
  /** BUG-174: Delete on an entity already in the bin (would overwrite its stored prior state). */
  | 'ALREADY_RECYCLED'
  /** BUG-174/BUG-203: a write to a run in the bin; restore it first. */
  | 'RUN_IN_RECYCLE_BIN'
  /** A large run whose run_create/run_duplicate job hasn't finished (F1). */
  | 'RUN_BUILDING'
  /** G7 (D-a): a large run its run_purge job is deleting. */
  | 'RUN_PURGING'
  /** BUG-496: the automation retention job's recycle of a run pinned since its read (the system path only). */
  | 'RUN_PINNED'
  /** N-WI-21 task-02: Delete or Restore of a run whose milestone is closed (the run is locked until it reopens). */
  | 'MILESTONE_CLOSED'

export class RecycleBinServiceError extends Error {
  constructor(
    message: string,
    public code: RecycleBinServiceErrorCode,
  ) {
    super(message)
    this.name = 'RecycleBinServiceError'
  }
}

export const RUN_BUILDING_MESSAGE = 'This run is still being created. Try again when its job finishes.'
export const RUN_PURGING_MESSAGE = 'This run is being permanently deleted.'

/**
 * A large run is written hidden while its run_create/run_duplicate job builds
 * it (status archived plus recycledAt, TestRunService BUILDING_RUN), and stays
 * in the bin while its run_purge job deletes it (G7). Only that job writes to
 * it: every other action (restore, recycle, purge, edits, results, assignees,
 * cases, links, comments, attachments) gets 409 RUN_BUILDING, or RUN_PURGING
 * for a purge job. A run not in the bin has no such job, so no query then.
 * The job test is the same as listRunsInRecycleBin's.
 */
export async function assertRunNotBuilding(run: { id: string; recycledAt: Date | null }): Promise<void> {
  if (!run.recycledAt) return
  const [job] = await db
    .select({ id: bulkJobs.id, jobType: bulkJobs.jobType })
    .from(bulkJobs)
    .where(
      and(
        eq(bulkJobs.resultEntityId, run.id),
        inArray(bulkJobs.jobType, ['run_create', 'run_duplicate', 'run_purge']),
        inArray(bulkJobs.status, ['queued', 'running']),
      ),
    )
    .limit(1)
  if (job?.jobType === 'run_purge') throw new RecycleBinServiceError(RUN_PURGING_MESSAGE, 'RUN_PURGING')
  if (job) throw new RecycleBinServiceError(RUN_BUILDING_MESSAGE, 'RUN_BUILDING')
}

export const RUN_IN_RECYCLE_BIN_MESSAGE = 'This run is in the Recycle Bin. Restore it before changing it.'

/**
 * BUG-203: a run in the Recycle Bin is read-only until restoreRun() or purge
 * takes it out. Keyed on recycledAt, never on status: rows made Active in the
 * bin before the fix must refuse writes too.
 */
export function assertRunNotRecycled(recycledAt: Date | null): void {
  if (recycledAt) throw new RecycleBinServiceError(RUN_IN_RECYCLE_BIN_MESSAGE, 'RUN_IN_RECYCLE_BIN')
}

/**
 * Every run write's guard after RUN_NOT_FOUND and before RUN_NOT_EXECUTABLE:
 * a run still being built (RUN_BUILDING), then a run in the bin
 * (RUN_IN_RECYCLE_BIN).
 */
export async function assertRunWritable(run: { id: string; recycledAt: Date | null }): Promise<void> {
  await assertRunNotBuilding(run)
  assertRunNotRecycled(run.recycledAt)
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

/** Attachment owner types a purge clears (AttachmentService's entity types; no foreign key). */
export type PurgedAttachmentOwner = {
  entityType: 'test_case' | 'test_run_case' | 'run_step_result' | 'run_execution_comment'
  ids: string[]
}

/**
 * G7: deletes the attachment rows (soft-deleted ones too) of the given owners
 * inside a purge's transaction and returns their objects' keys, for
 * deleteAttachmentObjectsForRows after the commit. Call it before the rows the
 * owner ids come from are deleted. 100 ids per IN.
 */
export async function collectAndDeleteAttachmentRows(
  tx: Tx,
  owners: PurgedAttachmentOwner[],
): Promise<{ objects: { bucket: string | null; key: string | null }[]; rowCount: number }> {
  const objects: { bucket: string | null; key: string | null }[] = []
  let rowCount = 0
  for (const owner of owners) {
    for (const ids of chunk([...new Set(owner.ids)], 100)) {
      const where = and(eq(attachmentsMetadata.entityType, owner.entityType), inArray(attachmentsMetadata.entityId, ids))
      const rows = await tx
        .select({ id: attachmentsMetadata.id, bucket: attachmentsMetadata.s3Bucket, key: attachmentsMetadata.s3Key })
        .from(attachmentsMetadata)
        .where(where)
      if (rows.length === 0) continue
      await tx.delete(attachmentsMetadata).where(inArray(attachmentsMetadata.id, rows.map((row) => row.id)))
      rowCount += rows.length
      for (const row of rows) if (row.key) objects.push({ bucket: row.bucket, key: row.key })
    }
  }
  return { objects, rowCount }
}

/** Re-exported so a per-entity restore() can write the audit row without a
 * second import of AuditService — thin convenience, not a wrapper that
 * changes recordAudit's contract. */
export { recordAudit }
