/**
 * WI-185 task-01: the Testiny import's `attachments` phase, after `comments`. A Testiny case attachment is a comment
 * of type `ATTACHMENT` whose `attachment` array lists the files (Riley's sample, 2026-11-13, R1; no blob mapping).
 * Walks the cases this job wrote a case page at a time (cursor `attachmentsPage`, as the comments phase), reads their
 * comments with the comments phase's own read, and stores each file on its Testlane case through the pre-signed path
 * (prepare → PUT from the job → complete), one file in memory at a time. External ID `<blob entity id>:<Testiny case
 * id>` (R2), so a re-run finds each file and downloads nothing.
 *
 * A file that can't come over is a warning row and the import carries on (D3). Testiny not answering or limiting is
 * the job's outage handling; file storage not answering (three failed PUTs of one file) yields the slice the same way
 * (`TestinyStorageUnavailableError`). With no file storage set up the phase is skipped with one warning (D4).
 */

import { logger } from '../../src/logger'
import { TESTINY_EXTERNAL_SOURCE } from '../../src/testiny/case-to-import-item'
import { isAttachmentComment, isRunComment, testinyCommentCaseIds, type TestinyComment } from '../../src/testiny/comments'
import { TestinyError } from '../../src/testiny/errors'
import { cfg, isS3Configured } from '../../src/storage/s3-config'
import { and, eq, inArray } from 'drizzle-orm'
import { attachmentsMetadata } from '../../schema'
import { db } from '../../src/index'
import { AttachmentServiceError, completePresignedUpload, preparePresignedUpload } from '../AttachmentService'
import { readTestinyCaseComments } from './comments-phase'
import { jobCasePage, type PhaseOutcome, type TestinyPhaseContext } from './phase-context'
import { isPhaseUnreadable } from './work-items-phase'

/** One file of an `ATTACHMENT` comment (sample 1): `id` is the blob entity id, `blobId` its 32-hex key. */
export interface TestinyAttachmentEntry {
  id?: number
  blobId?: string
  title?: string
  filename?: string
  mimeType?: string
  size?: number
}

export type TestinyAttachmentComment = TestinyComment & { type?: string; attachment?: TestinyAttachmentEntry[] | null }

/** D5, and the file-storage retry waits. Mutable so the db spec can make a small import yield, and not wait. */
export const testinyAttachmentLimits: {
  sliceFiles: number
  sliceBytes: number
  storageWaitsMs: number[]
  sleep: (ms: number) => Promise<void>
  /** The PUT of the bytes to the pre-signed URL (the spec counts or fails them). */
  putFetch: typeof fetch
} = {
  sliceFiles: 400,
  sliceBytes: 500 * 1024 * 1024,
  storageWaitsMs: [2_000, 5_000],
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  putFetch: (...args) => fetch(...args),
}

/** File storage failed three PUTs of one file in a row: the job yields and counts it against its outage budget (D3). */
export class TestinyStorageUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TestinyStorageUnavailableError'
  }
}

export const TESTINY_ATTACHMENTS_NO_STORAGE_WARNING = 'Warning: Attachments not imported: this Testlane has no file storage set up.'

/** The files of an `ATTACHMENT` comment that can be fetched: a blob entity id and a file name. */
export function attachmentEntries(row: TestinyComment): Array<Required<Pick<TestinyAttachmentEntry, 'id' | 'filename'>> & TestinyAttachmentEntry> {
  const list = (row as TestinyAttachmentComment).attachment
  if (!Array.isArray(list)) return []
  return list.filter((e): e is TestinyAttachmentEntry & { id: number; filename: string } => typeof e?.id === 'number' && e.id > 0 && typeof e.filename === 'string' && e.filename.trim() !== '')
}

/** R3: `blob/raw/<id>/<blobId>/<file name>`; an inline image (task-02) has no key and uses `0`. */
export function testinyBlobPath(id: number, blobId: string | undefined, filename: string): string {
  const key = blobId && /^[0-9a-f]{32}$/i.test(blobId) ? blobId : '0'
  return `blob/raw/${id}/${key}/${encodeURIComponent(filename)}`
}

/** "1.6 MB", "820 KB", "512 bytes". */
export function describeBytes(n: number): string {
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1).replace(/\.0$/, '')} MB`
  if (n >= 1024) return `${Math.round(n / 1024)} KB`
  return `${n} bytes`
}

function isoDate(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined
}

/** The external IDs of these files the project already holds (one query per page). */
async function storedExternalIds(projectId: string, externalIds: string[]): Promise<Set<string>> {
  if (externalIds.length === 0) return new Set()
  const rows = await db
    .select({ externalId: attachmentsMetadata.externalId })
    .from(attachmentsMetadata)
    .where(
      and(
        eq(attachmentsMetadata.projectId, projectId),
        eq(attachmentsMetadata.externalSource, TESTINY_EXTERNAL_SOURCE),
        inArray(attachmentsMetadata.externalId, externalIds),
      ),
    )
  return new Set(rows.flatMap((r) => (r.externalId ? [r.externalId] : [])))
}

/** A PUT of `bytes` to a pre-signed URL, tried three times; returns the ETag. Network errors and 5xx retry. */
async function putWithRetries(url: string, bytes: Buffer, contentType: string | undefined, label: string): Promise<string> {
  const waits = testinyAttachmentLimits.storageWaitsMs
  for (let attempt = 0; ; attempt++) {
    let failure: string
    try {
      const res = await testinyAttachmentLimits.putFetch(url, {
        method: 'PUT',
        // A Node Buffer is a valid fetch body; the DOM types only name ArrayBuffer-backed views.
        body: bytes as unknown as NonNullable<RequestInit['body']>,
        headers: contentType ? { 'Content-Type': contentType } : {},
        signal: AbortSignal.timeout(120_000),
      })
      await res.text().catch(() => '')
      if (res.ok) return res.headers.get('etag') ?? ''
      if (res.status < 500) throw new AttachmentServiceError(`File storage refused the file (HTTP ${res.status}).`, 'INVALID_INPUT')
      failure = `HTTP ${res.status}`
    } catch (err) {
      if (err instanceof AttachmentServiceError) throw err
      failure = err instanceof Error ? err.name : 'network error'
    }
    if (attempt >= waits.length) {
      logger.warn('[testiny-import] file storage failed a PUT three times', { file: label, failure })
      throw new TestinyStorageUnavailableError(failure)
    }
    await testinyAttachmentLimits.sleep(waits[attempt]!)
  }
}

/**
 * One downloaded file stored on its case: prepare, PUT (whole or in parts), complete. Returns the attachment's id, and
 * whether this call made it (false: the external ID was already there). Task-02's images phase stores through it too.
 */
export async function storeTestinyFile(input: {
  actorId: string
  projectId: string
  caseId: string
  filename: string
  contentType: string
  bytes: Buffer
  externalId: string
  uploadedBy?: string
  uploadedAt?: string
}): Promise<{ id: string; created: boolean }> {
  const target = {
    actorId: input.actorId,
    projectId: input.projectId,
    entityType: 'test_case' as const,
    entityId: input.caseId,
    filename: input.filename,
    contentType: input.contentType,
  }
  const ref = { externalSource: TESTINY_EXTERNAL_SOURCE, externalId: input.externalId }
  const prepared = await preparePresignedUpload({ ...target, sizeBytes: input.bytes.byteLength, import: ref })
  if ('existing' in prepared) return { id: prepared.attachment.id, created: false }
  const label = `${input.externalId}`
  let parts: Array<{ partNumber: number; etag: string }> | undefined
  let s3UploadId: string | undefined
  if ('multipart' in prepared) {
    s3UploadId = prepared.multipart.s3UploadId
    const size = prepared.multipart.partSize
    parts = []
    for (const part of prepared.multipart.parts) {
      const chunk = input.bytes.subarray((part.partNumber - 1) * size, part.partNumber * size)
      parts.push({ partNumber: part.partNumber, etag: await putWithRetries(part.url, chunk, undefined, label) })
    }
  } else {
    await putWithRetries(prepared.url, input.bytes, prepared.headers['Content-Type'], label)
  }
  const done = await completePresignedUpload({
    ...target,
    uploadId: prepared.uploadId,
    ...(s3UploadId ? { s3UploadId, parts } : {}),
    import: { ...ref, ...(input.uploadedBy ? { uploadedBy: input.uploadedBy } : {}), ...(input.uploadedAt ? { uploadedAt: input.uploadedAt } : {}) },
  })
  return { id: done.id, created: !done.existing }
}

export async function runAttachmentsPhase(ctx: TestinyPhaseContext, testinyProjectId: number): Promise<PhaseOutcome> {
  const { client, row, actorId, progress } = ctx
  // D4: no file storage on this Testlane: one warning, and the import still completes.
  if (!isS3Configured()) {
    ctx.warn({ row: 0, message: TESTINY_ATTACHMENTS_NO_STORAGE_WARNING })
    return 'done'
  }
  const maxBytes = cfg().attachmentMaxBytes
  // D5: this slice's files and bytes, besides the shared case and time budget.
  let sliceFiles = 0
  let sliceBytes = 0
  const sliceFull = () => sliceFiles >= testinyAttachmentLimits.sliceFiles || sliceBytes >= testinyAttachmentLimits.sliceBytes

  for (;;) {
    if (ctx.spend(0) || sliceFull()) return 'yield'
    if (progress.attachmentsPage >= progress.orderPages) return 'done'
    const page = await jobCasePage(row.id, row.projectId, progress.attachmentsPage)
    if (page.length === 0) {
      progress.attachmentsPage += 1
      continue
    }
    const caseByTestinyId = new Map(page.map((c) => [c.externalId, c]))
    const testinyCaseIds = page.map((c) => Number(c.externalId)).filter((id) => Number.isSafeInteger(id) && id > 0)

    let rows: TestinyComment[]
    try {
      rows = testinyCaseIds.length ? await readTestinyCaseComments(client, testinyProjectId, testinyCaseIds) : []
    } catch (err) {
      if (!isPhaseUnreadable(err)) throw err
      if (err.code === 'TESTINY_UNEXPECTED_RESPONSE' && err.upstreamStatus === 404) {
        logger.info('[testiny-import] this Testiny has no comments route, so no attachments; none imported', { jobId: row.id })
      } else {
        ctx.warn({ row: 0, message: `Warning: Attachments weren't imported: Testiny didn't answer the read of its case attachments (${err.code}${err.upstreamStatus ? `, HTTP ${err.upstreamStatus}` : ''}).` })
        logger.warn('[testiny-import] attachments not readable; none imported', { jobId: row.id, code: err.code, status: err.upstreamStatus })
      }
      return 'done'
    }

    // Each file once per case (a comment may sit on several of the page's cases).
    const files: Array<{ testCase: { id: string; externalId: string; title: string }; comment: TestinyComment; entry: ReturnType<typeof attachmentEntries>[number]; externalId: string }> = []
    const seen = new Set<string>()
    for (const comment of rows) {
      if (!isAttachmentComment(comment) || isRunComment(comment)) continue
      for (const testinyCaseId of testinyCommentCaseIds(comment)) {
        const testCase = caseByTestinyId.get(String(testinyCaseId))
        if (!testCase) continue
        for (const entry of attachmentEntries(comment)) {
          const externalId = `${entry.id}:${testinyCaseId}`
          if (seen.has(externalId)) continue
          seen.add(externalId)
          files.push({ testCase, comment, entry, externalId })
        }
      }
    }
    const stored = await storedExternalIds(row.projectId, files.map((f) => f.externalId))
    const toFetch = files.filter((f) => !stored.has(f.externalId))
    // R2: the uploader is the comment's author, made as the cases' owners are when Testiny names someone Testlane lacks.
    if (toFetch.length) await ctx.ensureUsers(toFetch.map((f) => f.comment.created_by))

    for (const file of toFetch) {
      // Task-05 (review): a stopping server or a slice past its time stops before the next file, not at the page's end.
      if (ctx.spend(0) || sliceFull()) {
        // The page isn't finished: the next slice reads it again and skips what is stored.
        await ctx.save()
        return 'yield'
      }
      const { testCase, comment, entry, externalId } = file
      const name = entry.filename
      const skip = (code: 'ATTACHMENT_TOO_LARGE' | 'ATTACHMENT_NOT_IMPORTED', why: string) => {
        progress.attachmentsSkipped += 1
        ctx.warn({ row: 0, message: `Warning: ${code}: ${why}`, title: testCase.title, externalId: testCase.externalId })
      }
      const tooLarge = (size: number) => skip('ATTACHMENT_TOO_LARGE', `${name} (${describeBytes(size)}) is over Testlane's ${describeBytes(maxBytes)} limit; not imported.`)
      if (typeof entry.size === 'number' && entry.size > maxBytes) {
        tooLarge(entry.size)
        continue
      }
      let bytes: Buffer
      let sentType: string | null
      try {
        const got = await client.download(testinyBlobPath(entry.id, entry.blobId, name), { maxBytes, logRoute: `blob/raw/${entry.id}` })
        bytes = got.bytes
        sentType = got.contentType
      } catch (err) {
        if (err instanceof TestinyError && err.code === 'TESTINY_FILE_TOO_LARGE') {
          tooLarge(typeof entry.size === 'number' ? entry.size : maxBytes + 1)
          continue
        }
        if (err instanceof TestinyError && err.code === 'TESTINY_FILE_REFUSED') {
          // N-BUG-46: the message names the file's route and its Testiny case, so a refused file can be found again.
          skip('ATTACHMENT_NOT_IMPORTED', `${name} (attachment ${entry.id} on Testiny case ${testCase.externalId}) wasn't imported: ${err.message}`)
          continue
        }
        throw err
      }
      if (bytes.byteLength === 0 || (typeof entry.size === 'number' && entry.size > 0 && bytes.byteLength !== entry.size)) {
        skip('ATTACHMENT_NOT_IMPORTED', `${name} wasn't imported: Testiny sent ${describeBytes(bytes.byteLength)}, not the ${describeBytes(entry.size ?? 0)} it lists.`)
        continue
      }
      try {
        const { created } = await storeTestinyFile({
          actorId,
          projectId: row.projectId,
          caseId: testCase.id,
          filename: name,
          contentType: entry.mimeType?.trim() || sentType?.split(';')[0]?.trim() || 'application/octet-stream',
          bytes,
          externalId,
          uploadedBy: typeof comment.created_by === 'number' ? (ctx.users.get(comment.created_by)?.testlaneUserId ?? undefined) : undefined,
          uploadedAt: isoDate(comment.created_at),
        })
        if (created) progress.attachmentsDone += 1
      } catch (err) {
        if (!(err instanceof AttachmentServiceError)) throw err
        if (err.code === 'ATTACHMENT_STORAGE_NOT_CONFIGURED') throw err
        if (err.code === 'FILE_TOO_LARGE') tooLarge(bytes.byteLength)
        else skip('ATTACHMENT_NOT_IMPORTED', `${name} wasn't imported: ${err.message}`)
        continue
      }
      sliceFiles += 1
      sliceBytes += bytes.byteLength
      progress.message = `Importing attachments… ${progress.attachmentsDone} files`
    }

    progress.attachmentsPage += 1
    progress.message = `Importing attachments… ${progress.attachmentsDone} files`
    await ctx.save()
    // The files have their own budget (D5); a page adds no cases to the slice's, only its time counts.
    ctx.spend(0)
  }
}
