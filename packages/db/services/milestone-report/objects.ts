/**
 * PRJA-4345: deleting milestone report files. Kept apart from the service (no BulkJobService import), so the project
 * delete engine and the scheduler can import it without a cycle.
 */

import { and, eq, inArray, isNotNull, lt, sql } from 'drizzle-orm'
import type { MySql2Database } from 'drizzle-orm/mysql2'
import { milestoneReports } from '../../schema'
import type * as schema from '../../schema'
import { db } from '../../src/index'
import { logger } from '../../src/logger'
import { DELETE_OBJECTS_MAX, deleteObjects } from '../../src/storage/s3-client'
import { isS3Configured } from '../../src/storage/s3-config'

/** Files are kept this many days after the report finished. */
export const MILESTONE_REPORT_FILE_DAYS = 7
/** Rows (the Generated list) are kept this many days after they were created. */
export const MILESTONE_REPORT_ROW_DAYS = 90

/**
 * The `milestone-reports.cleanup` scheduler job: deletes the files of reports past `expires_at` (in batches of
 * DELETE_OBJECTS_MAX; a key S3 reports as missing counts as deleted) and nulls their keys, then deletes rows created
 * more than 90 days ago. A key S3 refused keeps its row's key, for the next run. Without S3 only rows are deleted.
 */
export async function cleanupMilestoneReports(now = new Date()): Promise<{ objectsDeleted: number; objectsFailed: number; rowsDeleted: number }> {
  let objectsDeleted = 0
  let objectsFailed = 0
  if (isS3Configured()) {
    const failed = new Set<string>()
    for (;;) {
      const rows = await db
        .select({ id: milestoneReports.id, key: milestoneReports.objectKey })
        .from(milestoneReports)
        .where(and(isNotNull(milestoneReports.objectKey), lt(milestoneReports.expiresAt, now)))
        .orderBy(milestoneReports.id)
        .limit(DELETE_OBJECTS_MAX + failed.size)
      const todo = rows.filter((r) => r.key && !failed.has(r.key))
      if (todo.length === 0) break
      const res = await deleteObjects(todo.map((r) => r.key!))
      for (const key of res.failedKeys) failed.add(key)
      const done = todo.filter((r) => !res.failedKeys.includes(r.key!)).map((r) => r.id)
      if (done.length > 0) await db.update(milestoneReports).set({ objectKey: null }).where(inArray(milestoneReports.id, done))
      objectsDeleted += done.length
      objectsFailed = failed.size
      if (done.length === 0) break
    }
    if (objectsFailed > 0) logger.warn('milestone-reports: expired files S3 refused to delete', { count: objectsFailed })
  }
  const cutoff = new Date(now.getTime() - MILESTONE_REPORT_ROW_DAYS * 86_400_000)
  let rowsDeleted = 0
  for (;;) {
    const old = await db
      .select({ id: milestoneReports.id })
      .from(milestoneReports)
      .where(
        and(
          lt(milestoneReports.createdAt, cutoff),
          // A row whose file couldn't be deleted keeps its key, so the file isn't lost track of.
          sql`${milestoneReports.objectKey} IS NULL`,
          inArray(milestoneReports.status, ['succeeded', 'failed', 'cancelled']),
        ),
      )
      .limit(1000)
    if (old.length === 0) break
    await db.delete(milestoneReports).where(inArray(milestoneReports.id, old.map((r) => r.id)))
    rowsDeleted += old.length
    if (old.length < 1000) break
  }
  return { objectsDeleted, objectsFailed, rowsDeleted }
}

/**
 * Deletes every report object of a project and nulls its key, keyset by id, stopping at the deadline after one batch.
 * A key S3 refused is returned (the caller then stops, as for attachments). Used by the project delete
 * (ProjectDeleteEngine, before the rows cascade) and by every reset (`clearProjectRest` in src/seed/clear.ts, before
 * it deletes the rows, N-BUG-80), which passes its own `db` (the seed may target another database).
 */
export async function deleteProjectMilestoneReportObjects(
  projectId: string,
  options: { deadlineMs?: number; db?: MySql2Database<typeof schema> } = {},
): Promise<{ objects: number; deleted: number; failedKeys: string[]; done: boolean }> {
  const out = { objects: 0, deleted: 0, failedKeys: [] as string[], done: false }
  if (!isS3Configured()) return { ...out, done: true }
  const client = options.db ?? db
  let lastId = ''
  for (;;) {
    const rows = await client
      .select({ id: milestoneReports.id, key: milestoneReports.objectKey })
      .from(milestoneReports)
      .where(and(eq(milestoneReports.projectId, projectId), isNotNull(milestoneReports.objectKey), sql`${milestoneReports.id} > ${lastId}`))
      .orderBy(milestoneReports.id)
      .limit(DELETE_OBJECTS_MAX)
    if (rows.length === 0) {
      out.done = true
      break
    }
    lastId = rows[rows.length - 1]!.id
    out.objects += rows.length
    const res = await deleteObjects(rows.map((r) => r.key!))
    out.failedKeys.push(...res.failedKeys)
    const done = rows.filter((r) => !res.failedKeys.includes(r.key!)).map((r) => r.id)
    if (done.length > 0) await client.update(milestoneReports).set({ objectKey: null }).where(inArray(milestoneReports.id, done))
    out.deleted += done.length
    if (rows.length < DELETE_OBJECTS_MAX) {
      out.done = true
      break
    }
    if (options.deadlineMs !== undefined && Date.now() >= options.deadlineMs) break
  }
  return out
}

