/**
 * WI-185 task-02: inline images in place. In a self-hosted Testiny an inline image is an `img` node carrying `blobId`, the blob
 * entity id (Riley's sample 3), of a blob no ATTACHMENT comment holds (sample 1: category `default`, not `TC`), so the
 * attachments phase never brings it (D2', 2026-11-13).
 *
 * The cases phase links every image already stored on the case (a re-run: the text comes out the same, so no new
 * version) and notes, per case page, the cases with an image still to store (chunk rows of kind
 * `testiny-case-images`, D3). This phase, after `attachments`, re-reads those cases (`id in`, `omitLargeValues:
 * false`), stores each image on its case (`blob/raw/<blobId>/0/<file name>`, external ID `inline:<blobId>:<Testiny
 * case id>`; an image whose blob is also one of the case's ATTACHMENT files reuses that attachment), and re-sends the
 * cases through `importCasesBulk` (the update path) with the images linked: one more case version each. An image that
 * can't come (not PNG, JPEG, GIF, WebP or BMP, refused, over the limit) keeps its `[image: <name>]` marker and adds an
 * `IMAGE_NOT_IMPORTED` row with the reason.
 */

import { and, eq, inArray } from 'drizzle-orm'
import { attachmentsMetadata, bulkJobChunks } from '../../schema'
import { db } from '../../src/index'
import { cfg } from '../../src/storage/s3-config'
import { createId } from '../../src/utils/id'
import { TESTINY_EXTERNAL_SOURCE, testinyCaseImageNodes } from '../../src/testiny/case-to-import-item'
import type { TestinyNode } from '../../src/testiny/document-to-markdown'
import { TestinyError } from '../../src/testiny/errors'
import type { TestinyTestCase } from '../../src/testiny/types'
import { AttachmentServiceError } from '../AttachmentService'
import { describeBytes, storeTestinyFile, testinyAttachmentLimits, testinyBlobPath } from './attachments-phase'
import { testlaneCasesOf, type PhaseOutcome, type TestinyPhaseContext } from './phase-context'

/** D3: a `bulk_job_chunks` row of the cases of one case page whose images are still to store. */
export const CASE_IMAGES_KIND = 'testiny-case-images'
/** Above the order rows (`CASE_ORDER_CHUNK_BASE`, 1,000,000,000 + page). */
export const CASE_IMAGES_CHUNK_BASE = 1_500_000_000

/** Only these show inline in Testlane; another type stays a marker (task-02's pitfall). */
const INLINE_TYPES: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp' }
const INLINE_MIMES = new Set(Object.values(INLINE_TYPES))

/** The blob entity id an `img` node names (`blobId`), when it is one. */
export function imageBlobId(node: TestinyNode): number | undefined {
  const id = Number(node.blobId)
  return Number.isSafeInteger(id) && id > 0 ? id : undefined
}

export function imageFileName(node: TestinyNode): string {
  return String(node.fileName ?? node.filename ?? node.name ?? '').trim() || 'image'
}

/** The image type Testlane shows inline: the node's `mimeType` (sample 3 sends `image/webp` for a `.png` name), else its extension. */
export function inlineImageType(node: TestinyNode): string | undefined {
  const mime = typeof node.mimeType === 'string' ? node.mimeType.trim().toLowerCase() : ''
  if (mime) return INLINE_MIMES.has(mime) ? mime : undefined
  const ext = /\.([a-z0-9]+)$/i.exec(imageFileName(node))?.[1]?.toLowerCase()
  return ext ? INLINE_TYPES[ext] : undefined
}

/**
 * The Testlane attachments already holding these cases' images: `<Testiny case id>|<blob id>` → attachment id, from the
 * images phase's `inline:<blob>:<case>` or the attachments phase's `<blob>:<case>` (the reuse rule). One query.
 */
export async function storedImageRefs(projectId: string, cases: Array<{ testinyId: number; blobIds: number[] }>): Promise<Map<string, string>> {
  const wanted = new Map<string, string>()
  for (const c of cases) {
    for (const blob of c.blobIds) {
      wanted.set(`inline:${blob}:${c.testinyId}`, `${c.testinyId}|${blob}`)
      wanted.set(`${blob}:${c.testinyId}`, `${c.testinyId}|${blob}`)
    }
  }
  if (wanted.size === 0) return new Map()
  const rows = await db
    .select({ id: attachmentsMetadata.id, externalId: attachmentsMetadata.externalId })
    .from(attachmentsMetadata)
    .where(
      and(
        eq(attachmentsMetadata.projectId, projectId),
        eq(attachmentsMetadata.externalSource, TESTINY_EXTERNAL_SOURCE),
        eq(attachmentsMetadata.isDeleted, false),
        inArray(attachmentsMetadata.externalId, [...wanted.keys()]),
      ),
    )
  const out = new Map<string, string>()
  for (const r of rows) {
    const key = r.externalId ? wanted.get(r.externalId) : undefined
    if (key && !out.has(key)) out.set(key, r.id)
  }
  return out
}

/** D3: the cases of case page `pageNo` with an image still to store (none: no row). A re-sent page overwrites its row. */
export async function recordCaseImagesPage(jobId: string, pageNo: number, testinyIds: number[]): Promise<void> {
  if (testinyIds.length === 0) return
  const payload = { kind: CASE_IMAGES_KIND, ids: [...new Set(testinyIds)].sort((a, b) => a - b) }
  await db
    .insert(bulkJobChunks)
    .values({ id: createId(), jobId, chunkIndex: CASE_IMAGES_CHUNK_BASE + pageNo, payload, status: 'done' })
    .onDuplicateKeyUpdate({ set: { payload, status: 'done' } })
}

async function readCaseImagesPage(jobId: string, pageNo: number): Promise<number[]> {
  const [chunk] = await db
    .select({ payload: bulkJobChunks.payload })
    .from(bulkJobChunks)
    .where(and(eq(bulkJobChunks.jobId, jobId), eq(bulkJobChunks.chunkIndex, CASE_IMAGES_CHUNK_BASE + pageNo)))
    .limit(1)
  const payload = chunk?.payload as { kind?: unknown; ids?: unknown } | undefined
  if (payload?.kind !== CASE_IMAGES_KIND || !Array.isArray(payload.ids)) return []
  return payload.ids.filter((id): id is number => typeof id === 'number')
}

async function clearCaseImagesPage(jobId: string, pageNo: number): Promise<void> {
  await db.delete(bulkJobChunks).where(and(eq(bulkJobChunks.jobId, jobId), eq(bulkJobChunks.chunkIndex, CASE_IMAGES_CHUNK_BASE + pageNo)))
}

/** The job's way of re-sending re-read cases with their stored images linked (the cases phase's own page path). */
export type ResendCases = (cases: TestinyTestCase[]) => Promise<void>

export async function runImagesPhase(ctx: TestinyPhaseContext, testinyProjectId: number, resend: ResendCases): Promise<PhaseOutcome> {
  const { client, row, actorId, progress } = ctx
  const maxBytes = cfg().attachmentMaxBytes
  let sliceFiles = 0
  let sliceBytes = 0
  const sliceFull = () => sliceFiles >= testinyAttachmentLimits.sliceFiles || sliceBytes >= testinyAttachmentLimits.sliceBytes

  for (;;) {
    if (ctx.spend(0) || sliceFull()) return 'yield'
    if (progress.imagesPage >= progress.orderPages) return 'done'
    const ids = await readCaseImagesPage(row.id, progress.imagesPage)
    if (ids.length === 0) {
      progress.imagesPage += 1
      continue
    }
    // Pitfall: `omitLargeValues: false`, or the steps aren't in the answer.
    const cases: TestinyTestCase[] = []
    const filter = { project_id: testinyProjectId, id: { op: 'in', value: ids } }
    for await (const page of client.findAll<TestinyTestCase>('testcase', { filter, omitLargeValues: false })) {
      cases.push(...page.items.filter((c) => typeof c?.id === 'number'))
    }
    const testlaneIds = await testlaneCasesOf(row.projectId, cases.map((c) => String(c.id)))
    const withImages = cases
      .filter((c) => testlaneIds.has(String(c.id)))
      .map((c) => ({ testinyCase: c, nodes: testinyCaseImageNodes(c).filter((n) => imageBlobId(n) !== undefined) }))
      .filter((c) => c.nodes.length > 0)
    const stored = await storedImageRefs(row.projectId, withImages.map((c) => ({ testinyId: c.testinyCase.id as number, blobIds: c.nodes.map((n) => imageBlobId(n)!) })))

    for (const { testinyCase, nodes } of withImages) {
      const testinyId = testinyCase.id as number
      const caseId = testlaneIds.get(String(testinyId))!
      const title = String(testinyCase.title ?? '').slice(0, 200) || undefined
      const done = new Set<number>()
      for (const node of nodes) {
        const blobId = imageBlobId(node)!
        if (done.has(blobId) || stored.has(`${testinyId}|${blobId}`)) continue
        done.add(blobId)
        // Task-05 (review): stop before the next file when the server is stopping or the slice's time is up.
        if (ctx.spend(0) || sliceFull()) {
          await ctx.save()
          return 'yield'
        }
        const name = imageFileName(node)
        const leaveMarker = (why: string) =>
          ctx.warn({ row: 0, message: `Warning: IMAGE_NOT_IMPORTED: ${name} stays [image: ${name}]: ${why}.`, title, externalId: String(testinyId) })
        const type = inlineImageType(node)
        if (!type) {
          const mime = typeof node.mimeType === 'string' && node.mimeType ? ` (${node.mimeType})` : ''
          leaveMarker(`only PNG, JPEG, GIF, WebP and BMP images show in the text, and this file isn't one${mime}`)
          continue
        }
        let bytes: Buffer
        try {
          bytes = (await client.download(testinyBlobPath(blobId, undefined, name), { maxBytes, logRoute: `blob/raw/${blobId}` })).bytes
        } catch (err) {
          if (err instanceof TestinyError && err.code === 'TESTINY_FILE_TOO_LARGE') {
            leaveMarker(`it is over Testlane's ${describeBytes(maxBytes)} limit`)
            continue
          }
          if (err instanceof TestinyError && err.code === 'TESTINY_FILE_REFUSED') {
            leaveMarker(err.message.replace(/\.$/, ''))
            continue
          }
          throw err
        }
        if (bytes.byteLength === 0) {
          leaveMarker('Testiny sent an empty file')
          continue
        }
        try {
          const file = await storeTestinyFile({
            actorId,
            projectId: row.projectId,
            caseId,
            filename: name,
            contentType: type,
            bytes,
            externalId: `inline:${blobId}:${testinyId}`,
          })
          stored.set(`${testinyId}|${blobId}`, file.id)
        } catch (err) {
          if (!(err instanceof AttachmentServiceError) || err.code === 'ATTACHMENT_STORAGE_NOT_CONFIGURED') throw err
          leaveMarker(err.message.replace(/\.$/, ''))
          continue
        }
        sliceFiles += 1
        sliceBytes += bytes.byteLength
      }
    }

    // D3: the cases again, now with their stored images linked; the page's row goes once they are written.
    const linked = withImages.filter((c) => c.nodes.some((n) => stored.has(`${c.testinyCase.id}|${imageBlobId(n)}`)))
    if (linked.length > 0) await resend(linked.map((c) => c.testinyCase))
    progress.imagesLinked += linked.length
    await clearCaseImagesPage(row.id, progress.imagesPage)
    progress.imagesPage += 1
    progress.message = `Linking images… ${progress.imagesLinked} cases`
    await ctx.save()
    ctx.spend(0)
  }
}
