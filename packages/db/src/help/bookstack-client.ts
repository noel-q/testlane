/**
 * Server-only, read-only BookStack API client for the Help sync (N-WI-12). Only GETs: the sync never writes to
 * BookStack. The token lives in this closure only, never in a URL, an error or a log line; messages name the
 * environment variables, never their values. Uses Node's global `fetch` (no dependency).
 *
 * Every call has a timeout (a file download's covers the time to first byte; the body then streams). 429 waits for
 * `retry-after` (1-60 s) up to 5 times; 502/503/504 and network errors retry twice after 2 and 5 s; 401/403 fail at
 * once. Redirects are not followed, so a login page can never be read as content.
 */

import type { HelpBookStackConfig } from './config'
import { extractBase64Field } from './json-base64-field'
import type { BookStackTag } from './tags'

const REQUEST_TIMEOUT_MS = 30_000
const PAGE_SIZE = 100
const MAX_RATE_LIMIT_WAITS = 5
const TRANSIENT_WAITS_MS = [2_000, 5_000]

export class BookStackError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
  ) {
    super(message)
    this.name = 'BookStackError'
  }
}

export interface BookStackPageSummary {
  id: number
  name: string
  slug: string
  chapterId: number | null
  priority: number
  updatedAt: Date
  draft: boolean
  template: boolean
}

export interface BookStackPageDetail {
  id: number
  name: string
  slug: string
  updatedAt: Date
  tags: BookStackTag[]
}

export interface BookStackChapter {
  id: number
  name: string
  priority: number
}

export interface BookStackImage {
  id: number
  name: string
  /** `/uploads/images/gallery/…` */
  path: string
  updatedAt: Date
}

export interface BookStackAttachment {
  id: number
  name: string
  extension: string
  external: boolean
  updatedAt: Date
}

export interface BookStackDownload {
  body: AsyncIterable<Uint8Array>
  contentType: string | null
  /** Known for an image; null for an attachment (decoded from base64 as it streams). */
  sizeBytes: number | null
}

export interface BookStackClient {
  readonly origin: string
  book(bookId: number): Promise<{ id: number; slug: string; name: string }>
  /** Every page of the book (all API pages, in order). */
  listPages(bookId: number): Promise<BookStackPageSummary[]>
  listChapters(bookId: number): Promise<BookStackChapter[]>
  page(pageId: number): Promise<BookStackPageDetail>
  exportMarkdown(pageId: number): Promise<string>
  listImages(pageId: number): Promise<BookStackImage[]>
  listAttachments(pageId: number): Promise<BookStackAttachment[]>
  downloadImage(imageId: number): Promise<BookStackDownload>
  downloadAttachment(attachmentId: number): Promise<BookStackDownload>
}

export interface BookStackClientOptions {
  fetchFn?: typeof fetch
  sleep?: (ms: number) => Promise<void>
  timeoutMs?: number
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function toDate(value: unknown): Date {
  const d = new Date(String(value))
  if (Number.isNaN(d.getTime())) throw new BookStackError('BookStack sent a date Testlane could not read', null)
  // Stored in DATETIME columns (whole seconds): compare like for like.
  d.setUTCMilliseconds(0)
  return d
}

function num(value: unknown): number {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

async function* bodyOf(res: Response): AsyncGenerator<Uint8Array> {
  if (!res.body) return
  const reader = res.body.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return
      if (value) yield value
    }
  } finally {
    reader.releaseLock()
  }
}

export function createBookStackClient(
  config: HelpBookStackConfig,
  options: BookStackClientOptions = {},
): BookStackClient {
  const fetchFn = options.fetchFn ?? fetch
  const sleep = options.sleep ?? defaultSleep
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS
  const authorization = `Token ${config.tokenId}:${config.tokenSecret}`

  /** One GET with retries; `route` stands in for the path in messages. */
  async function get(path: string, route: string, accept = 'application/json'): Promise<Response> {
    let rateWaits = 0
    let transient = 0
    for (;;) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      let res: Response
      try {
        res = await fetchFn(`${config.origin}/api/${path}`, {
          method: 'GET',
          headers: { Authorization: authorization, Accept: accept },
          redirect: 'manual',
          signal: controller.signal,
        })
      } catch (err) {
        clearTimeout(timer)
        if (transient < TRANSIENT_WAITS_MS.length) {
          await sleep(TRANSIENT_WAITS_MS[transient++])
          continue
        }
        const why = controller.signal.aborted ? `timed out after ${Math.round(timeoutMs / 1000)} s` : 'could not be reached'
        throw new BookStackError(`BookStack ${route} ${why} (check BOOKSTACK_URL)`, null)
      }
      clearTimeout(timer)
      if (res.ok) return res
      await res.body?.cancel().catch(() => undefined)
      if (res.status === 401 || res.status === 403) {
        throw new BookStackError(
          `BookStack refused ${route} (HTTP ${res.status}): check BOOKSTACK_TOKEN_ID and BOOKSTACK_TOKEN_SECRET, ` +
            'and that the token user can read the Help book (BOOKSTACK_HELP_BOOK_ID)',
          res.status,
        )
      }
      if (res.status >= 300 && res.status < 400) {
        throw new BookStackError(`BookStack redirected ${route} (HTTP ${res.status}): check BOOKSTACK_URL`, res.status)
      }
      if (res.status === 429 && rateWaits < MAX_RATE_LIMIT_WAITS) {
        rateWaits++
        const seconds = Number(res.headers.get('retry-after'))
        await sleep(Math.min(60, Math.max(1, Number.isFinite(seconds) ? seconds : 10)) * 1000)
        continue
      }
      if ([502, 503, 504].includes(res.status) && transient < TRANSIENT_WAITS_MS.length) {
        await sleep(TRANSIENT_WAITS_MS[transient++])
        continue
      }
      throw new BookStackError(`BookStack ${route} answered HTTP ${res.status}`, res.status)
    }
  }

  async function getJson<T>(path: string, route: string): Promise<T> {
    const res = await get(path, route)
    try {
      return (await res.json()) as T
    } catch {
      throw new BookStackError(`BookStack ${route} did not answer JSON`, res.status)
    }
  }

  async function listAll<T>(base: string, route: string): Promise<T[]> {
    const items: T[] = []
    for (let offset = 0; ; offset += PAGE_SIZE) {
      const sep = base.includes('?') ? '&' : '?'
      const page = await getJson<{ data?: T[]; total?: number }>(
        `${base}${sep}count=${PAGE_SIZE}&offset=${offset}`,
        route,
      )
      const data = page.data ?? []
      items.push(...data)
      if (data.length < PAGE_SIZE || items.length >= num(page.total)) return items
    }
  }

  return {
    origin: config.origin,

    async book(bookId) {
      const b = await getJson<{ id: unknown; slug: unknown; name: unknown }>(`books/${bookId}`, 'book read')
      return { id: num(b.id), slug: String(b.slug ?? ''), name: String(b.name ?? '') }
    },

    async listPages(bookId) {
      const rows = await listAll<Record<string, unknown>>(`pages?filter%5Bbook_id%5D=${bookId}&sort=%2Bid`, 'page list')
      return rows.map((p) => ({
        id: num(p.id),
        name: String(p.name ?? ''),
        slug: String(p.slug ?? ''),
        chapterId: p.chapter_id ? num(p.chapter_id) : null,
        priority: num(p.priority),
        updatedAt: toDate(p.updated_at),
        draft: Boolean(p.draft),
        template: Boolean(p.template),
      }))
    },

    async listChapters(bookId) {
      const rows = await listAll<Record<string, unknown>>(`chapters?filter%5Bbook_id%5D=${bookId}`, 'chapter list')
      return rows.map((c) => ({ id: num(c.id), name: String(c.name ?? ''), priority: num(c.priority) }))
    },

    async page(pageId) {
      const p = await getJson<Record<string, unknown>>(`pages/${pageId}`, `page ${pageId} read`)
      const tags = Array.isArray(p.tags) ? (p.tags as Array<Record<string, unknown>>) : []
      return {
        id: num(p.id),
        name: String(p.name ?? ''),
        slug: String(p.slug ?? ''),
        updatedAt: toDate(p.updated_at),
        tags: tags.map((t) => ({ name: String(t.name ?? ''), value: String(t.value ?? '') })),
      }
    },

    async exportMarkdown(pageId) {
      const res = await get(`pages/${pageId}/export/markdown`, `page ${pageId} export`, 'text/markdown, text/plain, */*')
      return res.text()
    },

    async listImages(pageId) {
      const rows = await listAll<Record<string, unknown>>(
        `image-gallery?filter%5Buploaded_to%5D=${pageId}&filter%5Btype%5D=gallery`,
        `page ${pageId} image list`,
      )
      return rows.map((i) => ({
        id: num(i.id),
        name: String(i.name ?? ''),
        path: String(i.path ?? ''),
        updatedAt: toDate(i.updated_at),
      }))
    },

    async listAttachments(pageId) {
      const rows = await listAll<Record<string, unknown>>(
        `attachments?filter%5Buploaded_to%5D=${pageId}`,
        `page ${pageId} attachment list`,
      )
      return rows.map((a) => ({
        id: num(a.id),
        name: String(a.name ?? ''),
        extension: String(a.extension ?? '').toLowerCase(),
        external: Boolean(a.external),
        updatedAt: toDate(a.updated_at),
      }))
    },

    async downloadImage(imageId) {
      const res = await get(`image-gallery/${imageId}/data`, `image ${imageId} download`, '*/*')
      const length = Number(res.headers.get('content-length'))
      return {
        body: bodyOf(res),
        contentType: res.headers.get('content-type'),
        sizeBytes: Number.isFinite(length) && length > 0 ? length : null,
      }
    },

    async downloadAttachment(attachmentId) {
      const res = await get(`attachments/${attachmentId}`, `attachment ${attachmentId} download`)
      return { body: extractBase64Field(bodyOf(res), 'content'), contentType: null, sizeBytes: null }
    },
  }
}
