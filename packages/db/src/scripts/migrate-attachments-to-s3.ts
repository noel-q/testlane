/**
 * One-off, resumable move of legacy base64 attachments into S3 (WI-92, R3).
 *
 * Every row with `content_base64` and no `s3_key` is decoded, put under its key
 * (`org/{orgId}/project/{projectId}/attachment/{id}`), checked with a HEAD
 * (size must match), and only then updated in one statement:
 * `s3_bucket`, `s3_key`, `content_base64 = NULL`, `WHERE id = ? AND s3_key IS NULL`.
 * A row whose read, upload, check or update fails is left untouched (its base64
 * kept) and counted; the run goes on. Rows without an org or project are skipped
 * and counted. Every skip and failure is logged with the row id and the reason. Keyset
 * pages (`id > :lastId`) advance past skipped and failed rows, so the run
 * always ends; rerun it after a crash and it carries on. Never deletes an
 * object. Decodes one row at a time (a page is a list of ids, not bodies).
 *
 * Run on Dev only as a one-off testlane-migrator task, after the deploy that
 * reads `s3_key` (internal notes, "Attachments in S3").
 *
 *   pnpm --filter @testlane/db attachments:to-s3 -- [--dry-run] [--limit N] [--batch N]
 *
 * Exits 2 when S3 isn't configured, 1 when any row failed, 0 otherwise.
 */
import path from 'node:path'
import { config as loadEnv } from 'dotenv'
import { and, asc, eq, gt, isNotNull, isNull, sql } from 'drizzle-orm'
import { attachmentsMetadata } from '../../schema'
import { closeDb, db } from '../index'
import { attachmentObjectKey } from '../storage/attachment-keys'
import {
  emptyMigrationSummary,
  migrationDecision,
  nextBatchSize,
  parseMigrationArgs,
  type MigrationSummary,
} from '../storage/attachment-migration'
import { configuredBucket, headObject, putObject } from '../storage/s3-client'
import { cfg, isS3Configured } from '../storage/s3-config'

const monorepoRoot = path.resolve(process.cwd(), '../..')
loadEnv({ path: path.join(monorepoRoot, '.env') })
loadEnv({ path: path.join(monorepoRoot, '.env.local'), override: true })

const LEGACY = and(isNotNull(attachmentsMetadata.contentBase64), isNull(attachmentsMetadata.s3Key))

function affectedRows(result: unknown): number {
  const header = Array.isArray(result) ? result[0] : result
  return Number((header as { affectedRows?: number } | undefined)?.affectedRows ?? 0)
}

function errorText(err: unknown): string {
  if (!(err instanceof Error)) return String(err)
  return `${err.name}: ${err.message || (err as { code?: string }).code || '(no message)'}`
}

async function dryRun(): Promise<void> {
  const [totals] = await db
    .select({ rows: sql<number>`COUNT(*)`, bytes: sql<number>`COALESCE(SUM(${attachmentsMetadata.sizeBytes}), 0)` })
    .from(attachmentsMetadata)
    .where(LEGACY)
  const first = await db
    .select({ id: attachmentsMetadata.id })
    .from(attachmentsMetadata)
    .where(LEGACY)
    .orderBy(asc(attachmentsMetadata.id))
    .limit(10)
  console.log(`[attachments:to-s3] dry run: ${Number(totals?.rows ?? 0)} candidates, ${Number(totals?.bytes ?? 0)} bytes; nothing changed`)
  console.log(`[attachments:to-s3] first ids: ${first.map((r) => r.id).join(', ') || '(none)'}`)
  console.log(JSON.stringify({ candidates: Number(totals?.rows ?? 0), migrated: 0, bytes: Number(totals?.bytes ?? 0) }))
}

type RowOutcome = { kind: 'migrated'; bytes: number } | { kind: 'skipped'; reason: string } | { kind: 'failed'; reason: string }

/**
 * One row: put, check, then clear the column. Any error (the read, the upload, the
 * check or the update) fails only this row; the run goes on.
 */
async function migrateRow(id: string, bucket: string): Promise<RowOutcome> {
  let row:
    | { orgId: string | null; projectId: string | null; contentType: string; contentBase64: string | null; s3Key: string | null }
    | undefined
  try {
    ;[row] = await db
      .select({
        orgId: attachmentsMetadata.orgId,
        projectId: attachmentsMetadata.projectId,
        contentType: attachmentsMetadata.contentType,
        contentBase64: attachmentsMetadata.contentBase64,
        s3Key: attachmentsMetadata.s3Key,
      })
      .from(attachmentsMetadata)
      .where(eq(attachmentsMetadata.id, id))
      .limit(1)
  } catch (err) {
    return { kind: 'failed', reason: `reading the row: ${errorText(err)}` }
  }
  // Moved by another run, or removed, since the page was read.
  if (!row) return { kind: 'skipped', reason: 'the row no longer exists' }
  if (row.s3Key) return { kind: 'skipped', reason: 'already in S3 (moved by another run)' }
  if (!row.contentBase64) return { kind: 'skipped', reason: 'no base64 content any more' }
  if (migrationDecision(row) === 'skip') {
    return { kind: 'skipped', reason: `no org or project (org_id=${row.orgId ?? 'NULL'}, project_id=${row.projectId ?? 'NULL'})` }
  }
  const key = attachmentObjectKey(row.orgId!, row.projectId!, id)
  const bytes = new Uint8Array(Buffer.from(row.contentBase64, 'base64'))
  try {
    await putObject(key, bytes, row.contentType)
    const head = await headObject(key)
    if (head.sizeBytes !== bytes.byteLength) {
      return { kind: 'failed', reason: `size check: S3 has ${head.sizeBytes} bytes, the row decodes to ${bytes.byteLength}` }
    }
  } catch (err) {
    return { kind: 'failed', reason: errorText(err) }
  }
  let result: unknown
  try {
    result = await db.execute(
      sql`UPDATE attachments_metadata SET s3_bucket = ${bucket}, s3_key = ${key}, content_base64 = NULL WHERE id = ${id} AND s3_key IS NULL`,
    )
  } catch (err) {
    // The object is in S3 under the row's key; a rerun puts it again and retries the update.
    return { kind: 'failed', reason: `updating the row: ${errorText(err)}` }
  }
  if (affectedRows(result) !== 1) return { kind: 'skipped', reason: 'the row changed during the move (another run took it)' }
  return { kind: 'migrated', bytes: bytes.byteLength }
}

async function main(): Promise<void> {
  const args = parseMigrationArgs(process.argv.slice(2))
  if (!isS3Configured()) {
    console.error(
      '[attachments:to-s3] S3 is not configured (S3_ATTACHMENTS_BUCKET is empty, or only one of S3_ACCESS_KEY_ID / S3_SECRET_ACCESS_KEY is set). Nothing was touched.',
    )
    process.exitCode = 2
    return
  }
  if (args.dryRun) {
    await dryRun()
    return
  }

  const bucket = configuredBucket()
  console.log(`[attachments:to-s3] bucket ${bucket} · endpoint ${cfg().endpoint || '(AWS default)'} · batch ${args.batch}${args.limit !== null ? ` · limit ${args.limit}` : ''}`)
  const started = Date.now()
  const summary: MigrationSummary = emptyMigrationSummary()
  let lastId = ''
  for (;;) {
    const size = nextBatchSize(args, summary.scanned)
    if (size === 0) break
    // Keyset: the cursor moves past skipped and failed rows too, so the run always ends.
    const page = await db
      .select({ id: attachmentsMetadata.id })
      .from(attachmentsMetadata)
      .where(and(LEGACY, gt(attachmentsMetadata.id, lastId)))
      .orderBy(asc(attachmentsMetadata.id))
      .limit(size)
    if (page.length === 0) break
    for (const { id } of page) {
      lastId = id
      summary.scanned += 1
      const outcome = await migrateRow(id, bucket)
      if (outcome.kind === 'migrated') {
        summary.migrated += 1
        summary.bytes += outcome.bytes
      } else if (outcome.kind === 'skipped') {
        summary.skipped += 1
        console.log(`[attachments:to-s3] skipped ${id}: ${outcome.reason}`)
      } else {
        summary.failed += 1
        console.log(`[attachments:to-s3] failed ${id}: ${outcome.reason}`)
      }
      if (summary.scanned % 100 === 0) {
        console.log(`[attachments:to-s3] progress ${JSON.stringify({ ...summary, elapsedMs: Date.now() - started })}`)
      }
    }
  }
  summary.elapsedMs = Date.now() - started
  console.log(JSON.stringify(summary))
  if (summary.failed > 0) process.exitCode = 1
}

main()
  .catch((err) => {
    console.error('[attachments:to-s3]', err)
    process.exitCode = 1
  })
  .finally(() => closeDb().catch(() => undefined))
