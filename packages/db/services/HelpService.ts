/**
 * HelpService — N-WI-12 (Help page: the user guide, step-by-steps and videos inside Testlane, from BookStack).
 *
 * Testlane keeps its own copy of the Testlane book's pages tagged `testlane-help` (src/help/tags.ts): the reduced markdown in
 * `help_pages`, their images and videos in S3 under `help/` (`help_assets`), one `help_sync_log` row per sync. Help
 * reads only that copy, so a BookStack login page, permission error or outage never shows inside Testlane; if a sync
 * fails, the last good copy stays.
 *
 * - The sync runs from the `help.bookstack-sync` scheduler job (hourly) and from a Super Admin's Sync now. Both hold
 *   that job's `scheduler_jobs` lease, so two never overlap; a long sync renews it after every page.
 * - Platform-wide: every signed-in user of every org reads the same Help. No org or project filter is correct here.
 * - Read-only towards BookStack (src/help/bookstack-client.ts): only GETs.
 */

import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm'
import {
  helpAssets,
  helpPages,
  helpSyncLog,
  type HelpAssetRow,
  type HelpPageKind,
  type HelpPageRow,
  type HelpSyncLogRow,
  type HelpSyncOutcome,
} from '../schema'
import { db } from '../src/index'
import { logger } from '../src/logger'
import {
  BookStackError,
  createBookStackClient,
  type BookStackAttachment,
  type BookStackClient,
  type BookStackImage,
} from '../src/help/bookstack-client'
import { HelpConfigError, loadHelpConfig, type HelpBookStackConfig } from '../src/help/config'
import { normaliseImagePath, plainTextOf, reduceMarkdown } from '../src/help/reduce-markdown'
import { HELP_KINDS, planHelpSync, type HelpTagResult, type ListedPage } from '../src/help/tags'
import { claimJobLease, renewJobLease } from '../src/scheduler/lease'
import { deleteObjects, getObject, presignGet, putObjectStream } from '../src/storage/s3-client'
import { createId } from '../src/utils/id'

export const HELP_SYNC_JOB_KEY = 'help.bookstack-sync'
/** Covers a slow sync of videos; renewed after every page. */
export const HELP_SYNC_LEASE_MINUTES = 60
const MAX_IMAGE_BYTES = 25 * 1024 * 1024
const MAX_VIDEO_BYTES = 1024 * 1024 * 1024
const MAX_CAPTIONS_BYTES = 2 * 1024 * 1024
const MAX_WARNINGS = 100

export type HelpServiceErrorCode = 'HELP_SYNC_BUSY' | 'HELP_PAGE_NOT_FOUND' | 'HELP_ASSET_NOT_FOUND'

export class HelpServiceError extends Error {
  constructor(
    message: string,
    readonly code: HelpServiceErrorCode,
    readonly status: number,
  ) {
    super(message)
    this.name = 'HelpServiceError'
  }
}

// ---------------------------------------------------------------------------
// Sync
// ---------------------------------------------------------------------------

export interface HelpSyncLogIO {
  id: string
  startedVia: 'scheduler' | 'manual'
  startedAt: string
  finishedAt: string | null
  outcome: HelpSyncOutcome | null
  pagesAdded: number
  pagesUpdated: number
  pagesRemoved: number
  pagesUnchanged: number
  assetsCopied: number
  assetsRemoved: number
  message: string | null
  warnings: string[]
}

function toLogIO(row: HelpSyncLogRow): HelpSyncLogIO {
  return {
    id: row.id,
    startedVia: row.startedVia,
    startedAt: row.startedAt.toISOString(),
    finishedAt: row.finishedAt ? row.finishedAt.toISOString() : null,
    outcome: row.outcome ?? null,
    pagesAdded: row.pagesAdded,
    pagesUpdated: row.pagesUpdated,
    pagesRemoved: row.pagesRemoved,
    pagesUnchanged: row.pagesUnchanged,
    assetsCopied: row.assetsCopied,
    assetsRemoved: row.assetsRemoved,
    message: row.message ?? null,
    warnings: row.warnings ?? [],
  }
}

interface SyncCounts {
  pagesAdded: number
  pagesUpdated: number
  pagesRemoved: number
  pagesUnchanged: number
  assetsCopied: number
  assetsRemoved: number
}

export interface HelpSyncDeps {
  /** Tests pass a fake BookStack client; otherwise one is built from the config. */
  client?: BookStackClient
  /** Called after every page (the lease renews here). */
  onProgress?: () => Promise<void>
  /** Tests replace S3. */
  storage?: HelpAssetStorage
}

/** Where copied bytes go: S3 by default. */
export interface HelpAssetStorage {
  put(key: string, body: AsyncIterable<Uint8Array>, contentType: string, maxBytes: number): Promise<number>
  remove(keys: string[]): Promise<void>
}

const s3Storage: HelpAssetStorage = {
  put: (key, body, contentType, maxBytes) => putObjectStream(key, body, contentType, { maxBytes }),
  async remove(keys) {
    const { failedKeys } = await deleteObjects(keys)
    if (failedKeys.length) logger.warn('help: some S3 objects could not be deleted', { count: failedKeys.length })
  },
}

/** `a b/c?.png` → `a-b-c-.png`: an S3 key segment that needs no escaping. */
function keySafe(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]+/g, '-').slice(-120) || 'file'
}

const IMAGE_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
}

function imageContentType(name: string, sent: string | null): string {
  const ext = name.split('.').pop()?.toLowerCase() ?? ''
  if (IMAGE_TYPES[ext]) return IMAGE_TYPES[ext]
  const type = sent?.split(';')[0].trim().toLowerCase() ?? ''
  // Never SVG (it can carry script) or anything that isn't an image.
  return Object.values(IMAGE_TYPES).includes(type) ? type : 'application/octet-stream'
}

const baseName = (name: string) => name.replace(/\.[^.]+$/, '').toLowerCase()

/** Pairs each MP4 attachment with a `.vtt` of the same base name. */
export function pairVideos(attachments: readonly BookStackAttachment[]): Array<{
  video: BookStackAttachment
  captions: BookStackAttachment | null
}> {
  const files = attachments.filter((a) => !a.external)
  const vtts = files.filter((a) => a.extension === 'vtt' || a.name.toLowerCase().endsWith('.vtt'))
  return files
    .filter((a) => a.extension === 'mp4' || a.name.toLowerCase().endsWith('.mp4'))
    .map((video) => ({ video, captions: vtts.find((v) => baseName(v.name) === baseName(video.name)) ?? null }))
}

/** The Help sync. The caller holds the lease. Never throws: a failure is the log row's outcome and message. */
export async function syncHelpFromBookStack(
  options: { startedVia: 'scheduler' | 'manual'; startedBy?: string | null; config: HelpBookStackConfig },
  deps: HelpSyncDeps = {},
): Promise<HelpSyncLogIO> {
  const logId = createId()
  await db.insert(helpSyncLog).values({
    id: logId,
    startedVia: options.startedVia,
    startedBy: options.startedBy ?? null,
  })
  const warnings: string[] = []
  const counts: SyncCounts = {
    pagesAdded: 0,
    pagesUpdated: 0,
    pagesRemoved: 0,
    pagesUnchanged: 0,
    assetsCopied: 0,
    assetsRemoved: 0,
  }
  let outcome: HelpSyncOutcome = 'ok'
  let message: string | null = null
  try {
    const failedPages = await runSync(options.config, deps, counts, warnings)
    if (failedPages > 0) outcome = 'partial'
  } catch (err) {
    outcome = 'failed'
    message = err instanceof BookStackError || err instanceof HelpConfigError ? err.message : `Sync failed: ${errorMessage(err)}`
    logger.warn('help: sync failed', { error: message })
  }
  await db
    .update(helpSyncLog)
    .set({
      finishedAt: new Date(),
      outcome,
      message: message?.slice(0, 1000) ?? null,
      warnings: warnings.slice(0, MAX_WARNINGS),
      ...counts,
    })
    .where(eq(helpSyncLog.id, logId))
  const [row] = await db.select().from(helpSyncLog).where(eq(helpSyncLog.id, logId))
  return toLogIO(row)
}

function errorMessage(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 300)
}

/** Returns the number of pages that failed (their stored copy is kept). */
async function runSync(
  config: HelpBookStackConfig,
  deps: HelpSyncDeps,
  counts: SyncCounts,
  warnings: string[],
): Promise<number> {
  const client = deps.client ?? createBookStackClient(config)
  const storage = deps.storage ?? s3Storage
  const progress = deps.onProgress ?? (async () => undefined)

  // Anything that throws before the plan is a failed sync: nothing is removed.
  const book = await client.book(config.bookId)
  const [summaries, chapters] = await Promise.all([client.listPages(config.bookId), client.listChapters(config.bookId)])
  const chapterById = new Map(chapters.map((c) => [c.id, c]))
  const summaryById = new Map(summaries.map((s) => [s.id, s]))

  const listed: ListedPage[] = []
  for (const summary of summaries) {
    if (summary.draft || summary.template) continue
    try {
      const detail = await client.page(summary.id)
      listed.push({ id: summary.id, updatedAt: detail.updatedAt, tags: detail.tags })
    } catch (err) {
      warnings.push(`BookStack page ${summary.id}: tags could not be read (${errorMessage(err)}); its stored copy is kept`)
      listed.push({ id: summary.id, updatedAt: summary.updatedAt, tags: null })
    }
  }
  let failed = listed.filter((p) => p.tags === null).length

  const stored = await db
    .select({ id: helpPages.id, bookstackPageId: helpPages.bookstackPageId, bookstackUpdatedAt: helpPages.bookstackUpdatedAt })
    .from(helpPages)
  const plan = planHelpSync(listed, stored, warnings)

  // Removed first, so a new page may take a removed one's slug.
  for (const bookstackPageId of plan.remove) {
    const row = stored.find((s) => s.bookstackPageId === bookstackPageId)
    if (!row) continue
    counts.assetsRemoved += await removePage(row.id, storage)
    counts.pagesRemoved++
  }

  // Every tagged page is read again (one export and two lists each), so a change in how bodies are reduced reaches
  // pages BookStack hasn't changed. Files whose BookStack `updated_at` is unchanged are never copied again.
  const pages = [...plan.fetch, ...plan.unchanged.map((p) => ({ ...p, isNew: false }))]
  for (const page of pages) {
    try {
      const summary = summaryById.get(page.id)
      const chapter = summary?.chapterId ? chapterById.get(summary.chapterId) : undefined
      const result = await syncPage(client, storage, config, book.slug, page.id, page.tags, {
        chapterName: chapter?.name ?? null,
        chapterPriority: chapter?.priority ?? 0,
        priority: summary?.priority ?? 0,
      }, warnings)
      counts.assetsCopied += result.assetsCopied
      counts.assetsRemoved += result.assetsRemoved
      if (page.isNew) counts.pagesAdded++
      else if (result.changed) counts.pagesUpdated++
      else counts.pagesUnchanged++
    } catch (err) {
      failed++
      warnings.push(`BookStack page ${page.id}: not synced (${errorMessage(err)}); ${page.isNew ? 'not added' : 'its stored copy is kept'}`)
    }
    await progress()
  }
  return failed
}

async function removePage(pageRowId: string, storage: HelpAssetStorage): Promise<number> {
  const assets = await db.select().from(helpAssets).where(eq(helpAssets.pageId, pageRowId))
  await db.delete(helpPages).where(eq(helpPages.id, pageRowId))
  await storage.remove(assetKeys(assets))
  return assets.length
}

function assetKeys(assets: readonly HelpAssetRow[]): string[] {
  return assets.flatMap((a) => [a.s3Key, ...(a.captionsS3Key ? [a.captionsS3Key] : [])])
}

interface PagePlacement {
  chapterName: string | null
  chapterPriority: number
  priority: number
}

/** Fetches one page, copies its new or changed images and videos, and stores it. Throws to fail the page. */
async function syncPage(
  client: BookStackClient,
  storage: HelpAssetStorage,
  config: HelpBookStackConfig,
  bookSlug: string,
  bookstackPageId: number,
  tags: HelpTagResult,
  placement: PagePlacement,
  warnings: string[],
): Promise<{ assetsCopied: number; assetsRemoved: number; changed: boolean }> {
  const detail = await client.page(bookstackPageId)
  const markdown = await client.exportMarkdown(bookstackPageId)
  const [images, attachments] = await Promise.all([
    client.listImages(bookstackPageId),
    client.listAttachments(bookstackPageId),
  ])

  const [existingPage] = await db
    .select()
    .from(helpPages)
    .where(eq(helpPages.bookstackPageId, bookstackPageId))
  const pageRowId = existingPage?.id ?? createId()
  const existingAssets = existingPage
    ? await db.select().from(helpAssets).where(eq(helpAssets.pageId, pageRowId))
    : []

  // Only images the page's body shows are copied.
  const referenced = new Set<string>()
  for (const m of markdown.matchAll(/\/uploads\/images\/gallery\/[^)\s"'<>]+/g)) referenced.add(normaliseImagePath(m[0]))
  const shownImages = images.filter((img) => referenced.has(normaliseImagePath(img.path)))
  const videos = pairVideos(attachments)

  const nextAssets: Array<typeof helpAssets.$inferInsert> = []
  const newKeys: string[] = []
  const replacedKeys: string[] = []
  let assetsCopied = 0
  try {
    for (const image of shownImages) {
      const row = await copyImage(client, storage, image, pageRowId, warnings)
      nextAssets.push(row.values)
      if (row.copied) {
        assetsCopied++
        newKeys.push(row.values.s3Key)
      }
    }
    for (const pair of videos) {
      const row = await copyVideo(client, storage, pair, pageRowId)
      nextAssets.push(row.values)
      if (row.copied) {
        assetsCopied++
        newKeys.push(row.values.s3Key)
      }
      if (row.captionsCopied && row.values.captionsS3Key) newKeys.push(row.values.captionsS3Key)
    }
  } catch (err) {
    // Nothing points at what this attempt uploaded: remove it, keep the stored copy.
    if (newKeys.length) await storage.remove(newKeys).catch(() => undefined)
    throw err
  }

  const imageAssetByPath = new Map<string, string>()
  for (const image of shownImages) {
    const row = nextAssets.find((a) => a.sourceType === 'image' && a.bookstackId === image.id)
    if (row?.id) imageAssetByPath.set(normaliseImagePath(image.path), row.id)
  }
  const attachmentAssetById = new Map<number, string>()
  for (const row of nextAssets) if (row.sourceType === 'attachment' && row.id) attachmentAssetById.set(row.bookstackId, row.id)

  const reduced = reduceMarkdown(markdown, {
    bookstackOrigin: config.origin,
    bookSlug,
    imageAssetByPath,
    attachmentAssetById,
  })
  for (const src of reduced.droppedImages.slice(0, 5)) {
    warnings.push(`BookStack page ${bookstackPageId}: image not copied (${src.replace(/^https?:\/\/[^/]+/, '')})`)
  }

  const keepIds = new Set(nextAssets.map((a) => a.id))
  const stale = existingAssets.filter((a) => !keepIds.has(a.id))
  for (const prior of existingAssets) {
    const next = nextAssets.find((a) => a.id === prior.id)
    if (!next) continue
    if (next.s3Key !== prior.s3Key) replacedKeys.push(prior.s3Key)
    if (prior.captionsS3Key && next.captionsS3Key !== prior.captionsS3Key) replacedKeys.push(prior.captionsS3Key)
  }

  const pageValues = {
    bookstackPageId,
    chapterName: placement.chapterName,
    chapterPriority: placement.chapterPriority,
    priority: placement.priority,
    title: detail.name.slice(0, 255),
    slug: detail.slug.slice(0, 255),
    kind: tags.kind,
    screens: tags.screens,
    body: reduced.body,
    bookstackUpdatedAt: detail.updatedAt,
    syncedAt: new Date(),
  }
  await db.transaction(async (tx) => {
    if (existingPage) await tx.update(helpPages).set(pageValues).where(eq(helpPages.id, pageRowId))
    else await tx.insert(helpPages).values({ id: pageRowId, ...pageValues })
    if (stale.length) await tx.delete(helpAssets).where(inArray(helpAssets.id, stale.map((a) => a.id)))
    for (const values of nextAssets) {
      // An image or video moved here from another page keeps its row (unique per BookStack id).
      await tx
        .insert(helpAssets)
        .values(values)
        .onDuplicateKeyUpdate({
          set: {
            pageId: values.pageId,
            name: values.name,
            s3Key: values.s3Key,
            contentType: values.contentType,
            sizeBytes: values.sizeBytes,
            bookstackUpdatedAt: values.bookstackUpdatedAt,
            captionsBookstackId: values.captionsBookstackId ?? null,
            captionsS3Key: values.captionsS3Key ?? null,
            captionsUpdatedAt: values.captionsUpdatedAt ?? null,
            syncedAt: new Date(),
          },
        })
    }
  })
  const removedKeys = [...assetKeys(stale), ...replacedKeys]
  if (removedKeys.length) await storage.remove(removedKeys)
  const changed =
    !existingPage ||
    assetsCopied > 0 ||
    stale.length > 0 ||
    (['chapterName', 'chapterPriority', 'priority', 'title', 'slug', 'kind', 'body'] as const).some(
      (k) => existingPage[k] !== pageValues[k],
    ) ||
    JSON.stringify(existingPage.screens) !== JSON.stringify(pageValues.screens) ||
    existingPage.bookstackUpdatedAt.getTime() !== pageValues.bookstackUpdatedAt.getTime()
  return { assetsCopied, assetsRemoved: stale.length, changed }
}

async function existingAsset(sourceType: 'image' | 'attachment', bookstackId: number): Promise<HelpAssetRow | undefined> {
  const [row] = await db
    .select()
    .from(helpAssets)
    .where(and(eq(helpAssets.sourceType, sourceType), eq(helpAssets.bookstackId, bookstackId)))
  return row
}

const sameTime = (a: Date | null | undefined, b: Date | null | undefined) =>
  (a?.getTime() ?? null) === (b?.getTime() ?? null)

async function copyImage(
  client: BookStackClient,
  storage: HelpAssetStorage,
  image: BookStackImage,
  pageRowId: string,
  warnings: string[],
): Promise<{ values: typeof helpAssets.$inferInsert; copied: boolean }> {
  const prior = await existingAsset('image', image.id)
  const name = image.name || `image-${image.id}`
  if (prior && sameTime(prior.bookstackUpdatedAt, image.updatedAt)) {
    return { values: { ...prior, pageId: pageRowId }, copied: false }
  }
  const download = await client.downloadImage(image.id)
  const contentType = imageContentType(name, download.contentType)
  if (contentType === 'application/octet-stream') warnings.push(`Image ${image.id} (${name}) is not a PNG, JPEG, GIF, WebP or BMP`)
  const s3Key = `help/images/${image.id}/${Date.now()}-${keySafe(name)}`
  const sizeBytes = await storage.put(s3Key, download.body, contentType, MAX_IMAGE_BYTES)
  return {
    values: {
      id: prior?.id ?? createId(),
      pageId: pageRowId,
      sourceType: 'image',
      bookstackId: image.id,
      name: name.slice(0, 255),
      s3Key,
      contentType,
      sizeBytes,
      bookstackUpdatedAt: image.updatedAt,
    },
    copied: true,
  }
}

async function copyVideo(
  client: BookStackClient,
  storage: HelpAssetStorage,
  pair: { video: BookStackAttachment; captions: BookStackAttachment | null },
  pageRowId: string,
): Promise<{ values: typeof helpAssets.$inferInsert; copied: boolean; captionsCopied: boolean }> {
  const { video, captions } = pair
  const prior = await existingAsset('attachment', video.id)
  const videoCurrent = prior && sameTime(prior.bookstackUpdatedAt, video.updatedAt)
  const captionsCurrent =
    prior &&
    (prior.captionsBookstackId ?? null) === (captions?.id ?? null) &&
    sameTime(prior.captionsUpdatedAt, captions?.updatedAt ?? null)

  let s3Key = prior?.s3Key ?? ''
  let sizeBytes = prior?.sizeBytes ?? 0
  let copied = false
  if (!videoCurrent) {
    const download = await client.downloadAttachment(video.id)
    s3Key = `help/videos/${video.id}/${Date.now()}-${keySafe(video.name)}`
    sizeBytes = await storage.put(s3Key, download.body, 'video/mp4', MAX_VIDEO_BYTES)
    copied = true
  }
  let captionsS3Key = prior?.captionsS3Key ?? null
  let captionsCopied = false
  if (!captionsCurrent) {
    captionsS3Key = null
    if (captions) {
      const download = await client.downloadAttachment(captions.id)
      captionsS3Key = `help/captions/${captions.id}/${Date.now()}-${keySafe(captions.name)}`
      await storage.put(captionsS3Key, download.body, 'text/vtt', MAX_CAPTIONS_BYTES)
      captionsCopied = true
    }
  }
  return {
    values: {
      id: prior?.id ?? createId(),
      pageId: pageRowId,
      sourceType: 'attachment',
      bookstackId: video.id,
      name: video.name.slice(0, 255),
      s3Key,
      contentType: 'video/mp4',
      sizeBytes,
      bookstackUpdatedAt: video.updatedAt,
      captionsBookstackId: captions?.id ?? null,
      captionsS3Key,
      captionsUpdatedAt: captions?.updatedAt ?? null,
    },
    copied: copied || captionsCopied,
    captionsCopied,
  }
}

// ---------------------------------------------------------------------------
// Running it: the scheduler job and Sync now
// ---------------------------------------------------------------------------

export type HelpSyncRun =
  | { outcome: 'not_configured'; message: string; log: HelpSyncLogIO | null }
  | { outcome: Exclude<HelpSyncOutcome, 'not_configured'>; log: HelpSyncLogIO }

const NOT_CONFIGURED_MESSAGE = 'Help is not configured: set BOOKSTACK_URL, BOOKSTACK_TOKEN_ID, BOOKSTACK_TOKEN_SECRET and BOOKSTACK_HELP_BOOK_ID.'

/**
 * The `help.bookstack-sync` job (the tick already holds its lease). Unconfigured: `skipped`, and no log row (an
 * hourly "not configured" row would bury the real ones).
 */
export async function runScheduledHelpSync(): Promise<{ status: 'ok' | 'skipped'; result: unknown }> {
  const config = loadHelpConfig()
  if (!config) return { status: 'skipped', result: { outcome: 'not_configured' } }
  const log = await syncHelpFromBookStack(
    { startedVia: 'scheduler', config },
    { onProgress: () => renewJobLease(HELP_SYNC_JOB_KEY, HELP_SYNC_LEASE_MINUTES) },
  )
  if (log.outcome === 'failed') throw new Error(log.message ?? 'Help sync failed')
  return {
    status: 'ok',
    result: {
      outcome: log.outcome,
      pagesAdded: log.pagesAdded,
      pagesUpdated: log.pagesUpdated,
      pagesRemoved: log.pagesRemoved,
      assetsCopied: log.assetsCopied,
      warnings: log.warnings.length,
    },
  }
}

async function finishLease(status: 'ok' | 'error' | 'skipped', error: string | null, result: unknown): Promise<void> {
  await db.execute(sql`
    UPDATE scheduler_jobs
       SET last_finished_at = UTC_TIMESTAMP(),
           last_status = ${status},
           last_error = ${error ? error.slice(0, 1000) : null},
           last_result = ${result === null ? null : JSON.stringify(result)},
           lease_until = NULL
     WHERE job_key = ${HELP_SYNC_JOB_KEY}
  `)
}

/**
 * A Super Admin's Sync now: claims the job's lease (HELP_SYNC_BUSY while a sync runs), syncs, and returns the log
 * row. Unconfigured: a `not_configured` log row, nothing else.
 */
export async function runHelpSyncNow(actorId: string): Promise<HelpSyncRun> {
  let config: HelpBookStackConfig | null
  try {
    config = loadHelpConfig()
  } catch (err) {
    config = null
    if (!(err instanceof HelpConfigError)) throw err
    const log = await writeOutcomeOnly(actorId, 'failed', err.message)
    return { outcome: 'failed', log }
  }
  if (!config) {
    const log = await writeOutcomeOnly(actorId, 'not_configured', NOT_CONFIGURED_MESSAGE)
    return { outcome: 'not_configured', message: NOT_CONFIGURED_MESSAGE, log }
  }
  if (!(await claimJobLease(HELP_SYNC_JOB_KEY, HELP_SYNC_LEASE_MINUTES))) {
    throw new HelpServiceError('A Help sync is already running. Try again when it has finished.', 'HELP_SYNC_BUSY', 409)
  }
  let log: HelpSyncLogIO
  try {
    log = await syncHelpFromBookStack(
      { startedVia: 'manual', startedBy: actorId, config },
      { onProgress: () => renewJobLease(HELP_SYNC_JOB_KEY, HELP_SYNC_LEASE_MINUTES) },
    )
  } catch (err) {
    await finishLease('error', errorMessage(err), null).catch(() => undefined)
    throw err
  }
  await finishLease(log.outcome === 'failed' ? 'error' : 'ok', log.outcome === 'failed' ? log.message : null, {
    outcome: log.outcome,
    manual: true,
  })
  return { outcome: log.outcome as Exclude<HelpSyncOutcome, 'not_configured'>, log }
}

async function writeOutcomeOnly(actorId: string, outcome: HelpSyncOutcome, message: string): Promise<HelpSyncLogIO> {
  const id = createId()
  await db.insert(helpSyncLog).values({
    id,
    startedVia: 'manual',
    startedBy: actorId,
    finishedAt: new Date(),
    outcome,
    message,
    warnings: [],
  })
  const [row] = await db.select().from(helpSyncLog).where(eq(helpSyncLog.id, id))
  return toLogIO(row)
}

export async function listHelpSyncLog(limit = 10): Promise<HelpSyncLogIO[]> {
  const rows = await db.select().from(helpSyncLog).orderBy(desc(helpSyncLog.startedAt), desc(helpSyncLog.id)).limit(limit)
  return rows.map(toLogIO)
}

// ---------------------------------------------------------------------------
// Reads (any signed-in user; Help never calls BookStack)
// ---------------------------------------------------------------------------

export interface HelpPageSummaryIO {
  slug: string
  title: string
  kind: HelpPageKind
  chapterName: string | null
  screens: string[]
  /** Only with a search: plain text around the first match. */
  snippet?: string
  hasVideo: boolean
}

export interface HelpVideoIO {
  id: string
  name: string
  src: string
  captionsSrc: string | null
}

export interface HelpPageIO extends HelpPageSummaryIO {
  body: string
  videos: HelpVideoIO[]
  syncedAt: string
}

export interface HelpPageListIO {
  pages: HelpPageSummaryIO[]
  /** The newest finished sync, or null when Help has never synced. */
  lastSyncedAt: string | null
}

export function helpAssetSrc(assetId: string, captions = false): string {
  return `/api/help/assets/${assetId}${captions ? '?track=captions' : ''}`
}

/** Search terms: words of 3+ letters or digits (InnoDB's FULLTEXT minimum), at most 8. */
export function searchTerms(q: string): string[] {
  const words = q.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
  return [...new Set(words)].filter((w) => w.length >= 3).slice(0, 8)
}

/** Plain text around the first term found in title or body (`…` where cut). */
export function snippetFor(body: string, terms: readonly string[], radius = 90): string {
  const text = plainTextOf(body)
  const lower = text.toLowerCase()
  let at = -1
  for (const term of terms) {
    const i = lower.indexOf(term.toLowerCase())
    if (i !== -1 && (at === -1 || i < at)) at = i
  }
  if (at === -1) return text.slice(0, radius * 2) + (text.length > radius * 2 ? '…' : '')
  const start = Math.max(0, at - radius)
  const end = Math.min(text.length, at + radius)
  return `${start > 0 ? '…' : ''}${text.slice(start, end).trim()}${end < text.length ? '…' : ''}`
}

export async function listHelpPages(filter: { q?: string; screen?: string; kind?: string } = {}): Promise<HelpPageListIO> {
  const conditions = []
  if (filter.kind && (HELP_KINDS as readonly string[]).includes(filter.kind)) conditions.push(eq(helpPages.kind, filter.kind as HelpPageKind))
  if (filter.screen) conditions.push(sql`JSON_CONTAINS(${helpPages.screens}, JSON_QUOTE(${filter.screen.toLowerCase()}))`)
  const q = filter.q?.trim() ?? ''
  const terms = searchTerms(q)
  if (q) {
    if (terms.length) {
      const boolean = terms.map((t) => `+${t}*`).join(' ')
      conditions.push(sql`MATCH(${helpPages.title}, ${helpPages.body}) AGAINST (${boolean} IN BOOLEAN MODE)`)
    } else {
      // Only short words: a plain substring match (escaped for LIKE).
      const like = `%${q.slice(0, 100).replace(/[\\%_]/g, (c) => `\\${c}`)}%`
      conditions.push(sql`(${helpPages.title} LIKE ${like} OR ${helpPages.body} LIKE ${like})`)
    }
  }
  const rows = await db
    .select()
    .from(helpPages)
    .where(conditions.length ? and(...conditions) : undefined)
    .orderBy(
      ...(q && terms.length
        ? [desc(sql`MATCH(${helpPages.title}, ${helpPages.body}) AGAINST (${terms.map((t) => `+${t}*`).join(' ')} IN BOOLEAN MODE)`)]
        : []),
      asc(sql`${helpPages.chapterName} IS NOT NULL`),
      asc(helpPages.chapterPriority),
      asc(helpPages.chapterName),
      asc(helpPages.priority),
      asc(helpPages.title),
    )
    .limit(500)
  const videoPages = rows.length
    ? new Set(
        (
          await db
            .select({ pageId: helpAssets.pageId })
            .from(helpAssets)
            .where(and(eq(helpAssets.sourceType, 'attachment'), inArray(helpAssets.pageId, rows.map((r) => r.id))))
        ).map((r) => r.pageId),
      )
    : new Set<string>()
  const [last] = await db
    .select({ finishedAt: helpSyncLog.finishedAt })
    .from(helpSyncLog)
    .where(inArray(helpSyncLog.outcome, ['ok', 'partial']))
    .orderBy(desc(helpSyncLog.finishedAt))
    .limit(1)
  return {
    pages: rows.map((row) => ({
      ...summaryOf(row, videoPages.has(row.id)),
      ...(q ? { snippet: snippetFor(row.body, terms.length ? terms : [q]) } : {}),
    })),
    lastSyncedAt: last?.finishedAt ? last.finishedAt.toISOString() : null,
  }
}

function summaryOf(row: HelpPageRow, hasVideo: boolean): HelpPageSummaryIO {
  return {
    slug: row.slug,
    title: row.title,
    kind: row.kind,
    chapterName: row.chapterName ?? null,
    screens: row.screens ?? [],
    hasVideo,
  }
}

export async function getHelpPage(slug: string): Promise<HelpPageIO> {
  const [row] = await db.select().from(helpPages).where(eq(helpPages.slug, slug.slice(0, 255)))
  if (!row) throw new HelpServiceError('Help page not found.', 'HELP_PAGE_NOT_FOUND', 404)
  const videos = await db
    .select()
    .from(helpAssets)
    .where(and(eq(helpAssets.pageId, row.id), eq(helpAssets.sourceType, 'attachment')))
    .orderBy(asc(helpAssets.name))
  return {
    ...summaryOf(row, videos.length > 0),
    body: row.body,
    syncedAt: row.syncedAt.toISOString(),
    videos: videos.map((v) => ({
      id: v.id,
      name: v.name,
      src: helpAssetSrc(v.id),
      captionsSrc: v.captionsS3Key ? helpAssetSrc(v.id, true) : null,
    })),
  }
}

async function assetRow(assetId: string): Promise<HelpAssetRow | undefined> {
  if (!/^[0-9A-HJKMNP-TV-Z]{26}$/.test(assetId)) return undefined
  const [row] = await db.select().from(helpAssets).where(eq(helpAssets.id, assetId))
  return row
}

/** A short-lived pre-signed S3 GET for a Help image or video. */
export async function getHelpAssetUrl(assetId: string): Promise<string> {
  const row = await assetRow(assetId)
  if (!row) throw new HelpServiceError('Help file not found.', 'HELP_ASSET_NOT_FOUND', 404)
  return presignGet(row.s3Key, { filename: row.name, inline: true, servedContentType: row.contentType })
}

/**
 * A video's `.vtt` captions, served by Testlane itself: a `<track>` from another origin (S3) would need CORS on the
 * bucket, which Testlane doesn't set.
 */
export async function getHelpCaptions(assetId: string): Promise<{ bytes: Uint8Array; filename: string }> {
  const row = await assetRow(assetId)
  if (!row?.captionsS3Key) throw new HelpServiceError('Help file not found.', 'HELP_ASSET_NOT_FOUND', 404)
  return { bytes: await getObject(row.captionsS3Key), filename: `${baseName(row.name)}.vtt` }
}
