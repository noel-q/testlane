/**
 * Deletes attachment objects from S3 (WI-92, R3). Row-driven: the keys come
 * from `attachments_metadata.s3_key` (soft-deleted rows included), never from
 * a prefix, because a key is opaque after creation and a case moved in from
 * another project keeps a key under that project's prefix.
 *
 * A project's objects (deleteProjectAttachmentObjects) must go before its rows
 * are deleted (clear.ts), or the keys are gone. A purge (G7) collects its rows'
 * keys inside its transaction and deletes the objects after the commit
 * (deleteAttachmentObjectsForRows).
 */

import { and, asc, eq, gt, isNotNull } from 'drizzle-orm'
import type { MySql2Database } from 'drizzle-orm/mysql2'
import { attachmentsMetadata } from '../../schema'
import type * as schema from '../../schema'
import { logger } from '../logger'
import { DELETE_OBJECTS_MAX, deleteObjects } from './s3-client'
import { isS3Configured } from './s3-config'

export type ProjectAttachmentObjectsResult = {
  /** Rows with an `s3_key` that were visited. */
  objects: number
  deleted: number
  failed: number
  /** The keys S3 refused (logged too); the cursor moves past them, they are never retried in a loop. */
  failedKeys: string[]
  /** The last row id visited: where a later call resumes (`afterId`). */
  lastId: string
  /** No rows with a key are left after `lastId`. */
  done: boolean
  /** S3 is not configured: nothing was deleted (the seed may run without S3). */
  skipped: boolean
}

type ObjectRow = { bucket: string | null; key: string | null }

/** Deletes the rows' objects, one DeleteObjects batch per bucket; rows without a key are skipped. */
async function deleteObjectsByBucket(
  rows: ObjectRow[],
  onFailedKey: (key: string) => void,
): Promise<{ deleted: number; failedKeys: string[] }> {
  const byBucket = new Map<string, string[]>()
  for (const row of rows) {
    if (!row.key) continue
    const bucket = row.bucket ?? ''
    byBucket.set(bucket, [...(byBucket.get(bucket) ?? []), row.key])
  }
  let deleted = 0
  const failedKeys: string[] = []
  for (const [bucket, keys] of byBucket) {
    const res = await deleteObjects(keys, bucket || undefined)
    deleted += res.deleted
    failedKeys.push(...res.failedKeys)
    for (const key of res.failedKeys) onFailedKey(key)
  }
  return { deleted, failedKeys }
}

export type ProjectAttachmentObjectsOptions = {
  /** Resume after this row id (keyset). */
  afterId?: string
  /** Stop starting new batches once `Date.now()` passes this (after at least one batch). */
  deadlineMs?: number
}

export async function deleteProjectAttachmentObjects(
  db: MySql2Database<typeof schema>,
  projectId: string,
  options: ProjectAttachmentObjectsOptions = {},
): Promise<ProjectAttachmentObjectsResult> {
  const result: ProjectAttachmentObjectsResult = {
    objects: 0,
    deleted: 0,
    failed: 0,
    failedKeys: [],
    lastId: options.afterId ?? '',
    done: false,
    skipped: false,
  }
  if (!isS3Configured()) return { ...result, done: true, skipped: true }

  for (;;) {
    const rows = await db
      .select({ id: attachmentsMetadata.id, bucket: attachmentsMetadata.s3Bucket, key: attachmentsMetadata.s3Key })
      .from(attachmentsMetadata)
      .where(
        and(
          eq(attachmentsMetadata.projectId, projectId),
          isNotNull(attachmentsMetadata.s3Key),
          gt(attachmentsMetadata.id, result.lastId),
        ),
      )
      .orderBy(asc(attachmentsMetadata.id))
      .limit(DELETE_OBJECTS_MAX)
    if (rows.length === 0) {
      result.done = true
      break
    }
    result.lastId = rows[rows.length - 1]!.id
    result.objects += rows.length

    const { deleted, failedKeys } = await deleteObjectsByBucket(rows, (key) =>
      logger.warn('[clear] attachment object delete failed', { projectId, key }),
    )
    result.deleted += deleted
    result.failed += failedKeys.length
    result.failedKeys.push(...failedKeys)
    // A short batch was the last one.
    if (rows.length < DELETE_OBJECTS_MAX) {
      result.done = true
      break
    }
    if (options.deadlineMs !== undefined && Date.now() >= options.deadlineMs) break
  }
  return result
}

export type AttachmentObjectsForRowsResult = {
  /** Rows with a key. */
  objects: number
  deleted: number
  /** The keys S3 refused (each logged): orphan objects, never a broken row. */
  failedKeys: string[]
  /** S3 is not configured: nothing was deleted. */
  skipped: boolean
}

/**
 * Deletes the objects of attachment rows a purge has already deleted (G7). Called
 * after the purge's transaction commits, never inside it, so a rollback never
 * loses a file. A failed key is logged and returned, never thrown.
 */
export async function deleteAttachmentObjectsForRows(rows: ObjectRow[]): Promise<AttachmentObjectsForRowsResult> {
  const objects = rows.filter((row) => row.key).length
  if (objects === 0) return { objects, deleted: 0, failedKeys: [], skipped: false }
  if (!isS3Configured()) return { objects, deleted: 0, failedKeys: [], skipped: true }
  const { deleted, failedKeys } = await deleteObjectsByBucket(rows, (key) =>
    logger.warn('[purge] attachment object delete failed', { key }),
  )
  return { objects, deleted, failedKeys, skipped: false }
}
