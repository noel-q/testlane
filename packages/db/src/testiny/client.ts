/**
 * Server-only Testiny REST client (WI-141). The caller passes an origin already checked by
 * `normaliseTestinyAddress` and the API key; the key lives in this closure only, never on the returned object,
 * in a URL, an error or a log line. Uses Node's global `fetch` (no dependency).
 *
 * Retries (D12): 429 waits for `retry-after` or the body's `meta.retryAfter` (1-60 s, else 10 s), at most 20 times
 * in a row; 502/503/504 and network errors retry 3 times after 2, 5 and 15 s; 401/403 never retry. Redirects are
 * not followed, so an allowed host can't bounce Testlane to one that isn't. `onWait` (BUG-364) is awaited before each of
 * those waits: the import job renews its lease there, and a hook that throws ends the request with its error.
 */

import { logger as defaultLogger } from '../logger'
import { TestinyError } from './errors'
import { testinyHistoryBody, testinyHistoryFromResponse, type TestinyHistoryEntry } from './history'
import type { TestinyAccountMe, TestinyFindBody, TestinyFindResult } from './types'

/** 250, not Testiny's 2,000: a case's `content_text` may hold up to 96,000 characters (D11). */
export const TESTINY_MAX_PAGE_SIZE = 250
/** Testiny's CLI default when `account/me` gives no `apiLimits`. */
const TESTINY_DEFAULT_READ_LIMIT = 2000
const MAX_RATE_LIMIT_WAITS = 20
const DEFAULT_RETRY_AFTER_SECONDS = 10
const TRANSIENT_WAITS_MS = [2_000, 5_000, 15_000]
const TRANSIENT_STATUSES = new Set([502, 503, 504])
const REQUEST_TIMEOUT_MS = 60_000
const BODY_SNIPPET_MAX = 300
/** WI-174: history reads in flight at once (one case each); well under Testiny's 1,100 reads a minute on Cloud. */
const HISTORY_CONCURRENCY = 4

type WarnLogger = Pick<typeof defaultLogger, 'warn'>

export interface TestinyClientOptions {
  origin: string
  apiKey: string
  /** Tests pass a stub. */
  fetchFn?: typeof fetch
  /** Tests pass a recorder instead of waiting. */
  sleep?: (ms: number) => Promise<void>
  logger?: WarnLogger
  timeoutMs?: number
  /**
   * BUG-373: the page size an earlier slice of the same import already read from `account/me`. When it is a positive
   * number, `pageSize()` answers `min(250, pageSize)` without asking `account/me` again; `me()` itself is unchanged.
   */
  pageSize?: number
  /**
   * BUG-364: awaited right before each retry wait, with the wait and why. The import job renews its lease here (a run
   * of 429s can wait up to 20 minutes inside one request). An error it throws rejects the request; nothing more is
   * fetched. Connect passes none.
   */
  onWait?: (wait: TestinyWait) => Promise<void>
}

export interface TestinyWait {
  waitMs: number
  reason: 'rate_limited' | 'unavailable'
  route: string
}

export interface TestinyPage<T> {
  items: T[]
  offset: number
  /** From the first page (`includeTotalCount`), when Testiny sends it. */
  totalCount?: number
}

export interface TestinyClient {
  readonly origin: string
  /** `GET account/me`, asked once per client. */
  me(): Promise<TestinyAccountMe>
  /** `min(250, apiLimits.items.read)`, from the same `account/me` answer. */
  pageSize(): Promise<number>
  find<T>(entity: string, body: TestinyFindBody): Promise<TestinyFindResult<T>>
  /** Every page of a find, ordered by `id` unless the body orders it, until the last page. */
  findAll<T>(entity: string, body: TestinyFindBody, options?: { pageSize?: number }): AsyncGenerator<TestinyPage<T>>
  get<T>(path: string): Promise<T>
  /**
   * WI-174: each case's saved states, oldest first (`history.ts`), one request per case. A case whose history Testiny
   * refuses or answers in another shape (a 4xx, `API_ACCESS_DENIED`, a body that isn't the history shape) is left
   * out of `history`; a 404 also puts it in `notFound` (a case deleted since, or a Testiny without the route: the
   * caller tells them apart). `answered` counts the cases Testiny answered. Everything that ends an import (a refused
   * key, a block, a rate limit or an outage after the retries) is thrown.
   */
  caseHistory(caseIds: readonly number[], testinyProjectId: number): Promise<TestinyCaseHistory>
  /**
   * WI-185: a file's bytes (`GET /api/v1/<path>`), with the same key header, retries, 429 waits, `onWait` and error
   * codes as the JSON reads. `logRoute` stands in for the path in logs and messages (the path holds a file name,
   * BUG-386). Reading stops past `maxBytes` (`TESTINY_FILE_TOO_LARGE`). A 403 or 404 for the one file is
   * `TESTINY_FILE_REFUSED`, so the caller can skip that file; a refusal by something other than Testiny stays
   * `TESTINY_ACCESS_BLOCKED`.
   */
  download(path: string, options: { maxBytes: number; logRoute: string }): Promise<TestinyDownload>
}

/** WI-174: what `caseHistory` read. */
export interface TestinyCaseHistory {
  history: Map<number, TestinyHistoryEntry[]>
  /** Cases Testiny answered 404 for. */
  notFound: number[]
  /** Cases Testiny answered with a history list (possibly empty). */
  answered: number
}

export interface TestinyDownload {
  bytes: Buffer
  contentType: string | null
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function clampRetryAfter(seconds: number): number {
  return Math.min(60, Math.max(1, Math.ceil(seconds)))
}

/** Seconds to wait after a 429: the header (seconds or an HTTP date), else the body's `meta.retryAfter`. */
export function readRetryAfterSeconds(header: string | null, bodyText: string, now = Date.now()): number {
  if (header) {
    const asNumber = Number(header)
    if (Number.isFinite(asNumber)) return clampRetryAfter(asNumber)
    const asDate = Date.parse(header)
    if (Number.isFinite(asDate)) return clampRetryAfter((asDate - now) / 1000)
  }
  try {
    const body = JSON.parse(bodyText) as { meta?: { retryAfter?: unknown } }
    const value = Number(body?.meta?.retryAfter)
    if (Number.isFinite(value)) return clampRetryAfter(value)
  } catch {
    // not JSON: the default wait
  }
  return DEFAULT_RETRY_AFTER_SECONDS
}

/**
 * BUG-388: Testiny's `API_ACCESS_DENIED` message ("'Read' for entity 'project' 37 is not allowed. …") taken apart, or
 * null when it doesn't read that way.
 */
export function parseAccessDenied(message: string): { action: string; entity: string; id: string } | null {
  const match = /'(\w+)' for entity '([\w-]+)' (\d+)/.exec(message)
  return match ? { action: match[1]!, entity: match[2]!, id: match[3]! } : null
}

/** A body that is Testiny's JSON: the content type says JSON and it parses to an object. */
export function testinyJsonBody(contentType: string | null, text: string): Record<string, unknown> | null {
  if (!contentType?.toLowerCase().includes('json')) return null
  try {
    const parsed: unknown = JSON.parse(text)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/** Testiny's own `message` (or `error`) string from a JSON answer. */
function testinyMessage(body: Record<string, unknown> | null): string {
  const value = body?.message ?? body?.error
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
}

const REFUSAL_MESSAGE_MAX = 120
const PAGE_TITLE_MAX = 80

/**
 * BUG-386: what refused a request, told apart so the person and the log can see it. `redact` cuts the API key out of
 * anything taken from the body (the client's `snippet`). Returns null for an answer that isn't a refusal this handles
 * (a non-401/403 that isn't `API_ACCESS_DENIED`).
 */
export function describeRefusal(
  status: number,
  route: string,
  contentType: string | null,
  text: string,
  origin: string,
  redact: (text: string) => string = (s) => s,
): { code: 'TESTINY_READ_DENIED' | 'TESTINY_AUTH_FAILED' | 'TESTINY_ACCESS_BLOCKED'; message: string; testinyJson: boolean } | null {
  const body = testinyJsonBody(contentType, text)
  const said = redact(testinyMessage(body)).slice(0, REFUSAL_MESSAGE_MAX)
  if (body && body.code === 'API_ACCESS_DENIED') {
    const denied = parseAccessDenied(testinyMessage(body))
    const message = denied
      ? `This API key can't read Testiny ${denied.entity} ${denied.id} (HTTP ${status} on ${route}). Use a key that can read it, or one limited to the project you import.`
      : `This API key isn't allowed to read something Testiny holds (HTTP ${status} on ${route}: "${said}").`
    return { code: 'TESTINY_READ_DENIED', message, testinyJson: true }
  }
  if (status !== 401 && status !== 403) return null
  if (body) {
    return {
      code: 'TESTINY_AUTH_FAILED',
      message: `Testiny didn't accept this API key (HTTP ${status} on ${route}${said ? `: "${said}"` : ''}).`,
      testinyJson: true,
    }
  }
  const rawTitle = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(text)?.[1]?.replace(/\s+/g, ' ').trim() ?? ''
  const title = redact(rawTitle).slice(0, PAGE_TITLE_MAX)
  return {
    code: 'TESTINY_ACCESS_BLOCKED',
    message: `Something between Testlane and Testiny refused the request (HTTP ${status} on ${route}${title ? `, a page titled "${title}"` : ''}), so the API key wasn't checked. Ask whoever runs the network to let Testlane's server reach ${origin}.`,
    testinyJson: false,
  }
}

/**
 * BUG-388: an `omitForbidden` read whose first page carried no `meta.totalCount` (Connect then asks for a project).
 * BUG-391: known by the flag set where it is raised, never by the message's wording.
 */
export function isMissingTotalError(err: unknown): boolean {
  return err instanceof TestinyError && err.code === 'TESTINY_UNEXPECTED_RESPONSE' && err.reason === 'NO_TOTAL'
}

const FILTER_VALUE_MAX = 40
const FILTER_OPS: Record<string, string> = { gt: '>', gte: '>=', lt: '<', lte: '<=', eq: '=', ne: '!=', neq: '!=' }

/** One filter value, short: a list is its count ("250 ids"), never its contents. */
function describeFilterValue(value: unknown): string {
  if (Array.isArray(value)) return `${value.length} ${value.length === 1 ? 'id' : 'ids'}`
  if (value === null || value === undefined) return String(value)
  if (typeof value === 'object') return '{…}'
  return String(value).replace(/\s+/g, ' ').slice(0, FILTER_VALUE_MAX)
}

/**
 * N-BUG-46: a find request in a few words, for an error or a log line: `offset 0, limit 250, project_id 1, id > 1500`,
 * `id in 250 ids`, `map testcase_folder_id 345`. Testiny IDs only, a list as its count; never a key or a header.
 */
export function describeFindRequest(body: TestinyFindBody | undefined): string {
  const parts: string[] = []
  const pagination = body?.pagination
  if (pagination) {
    if (typeof pagination.offset === 'number') parts.push(`offset ${pagination.offset}`)
    if (typeof pagination.limit === 'number') parts.push(`limit ${pagination.limit}`)
  }
  for (const [key, value] of Object.entries(body?.filter ?? {})) {
    if (value && typeof value === 'object' && !Array.isArray(value) && 'op' in value) {
      const { op, value: operand } = value as { op?: unknown; value?: unknown }
      const opText = typeof op === 'string' ? (FILTER_OPS[op] ?? op) : '?'
      parts.push(`${key} ${opText} ${describeFilterValue(operand)}`)
    } else {
      parts.push(`${key} ${describeFilterValue(value)}`)
    }
  }
  const mapIds = (body?.map as { ids?: unknown } | undefined)?.ids
  if (Array.isArray(mapIds)) {
    for (const entry of mapIds) {
      if (!entry || typeof entry !== 'object') continue
      for (const [key, value] of Object.entries(entry as Record<string, unknown>)) parts.push(`map ${key} ${describeFilterValue(value)}`)
    }
  }
  if (body?.omitForbidden) parts.push('omitForbidden')
  return parts.join(', ')
}

/** The 4xx statuses a file download may answer that are about that file alone (N-BUG-46); 401 and 429 never are. */
function isFileRefusalStatus(status: number): boolean {
  return status >= 400 && status < 500 && status !== 401 && status !== 429
}

/** WI-174: a history read that fails for one case only (the case is left out); anything else ends the read. */
function isSkippableHistoryError(err: unknown): boolean {
  if (!(err instanceof TestinyError)) return false
  if (err.code === 'TESTINY_REQUEST_FAILED' || err.code === 'TESTINY_READ_DENIED') return true
  // A 2xx whose body wasn't JSON, or a 404 (that case gone, or no route: the caller decides); a redirect isn't one case's problem.
  const status = err.upstreamStatus ?? 0
  return err.code === 'TESTINY_UNEXPECTED_RESPONSE' && ((status >= 200 && status < 300) || status === 404)
}

function describeFetchFailure(err: unknown): string {
  if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
    return 'no answer within 60 seconds'
  }
  const cause = err instanceof Error ? (err as Error & { cause?: { code?: unknown } }).cause : undefined
  if (cause && typeof cause.code === 'string') return cause.code
  return 'network error'
}

export function createTestinyClient(options: TestinyClientOptions): TestinyClient {
  const { origin } = options
  const apiKey = options.apiKey
  const fetchFn = options.fetchFn ?? fetch
  const sleep = options.sleep ?? defaultSleep
  const log = options.logger ?? defaultLogger
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS
  const onWait = options.onWait

  /** At most 300 characters of a Testiny body, with the key cut out in case Testiny echoed it. */
  const snippet = (text: string) => text.split(apiKey).join('[redacted]').slice(0, BODY_SNIPPET_MAX)

  /** A refusal as a `TestinyError`, with its one log line (BUG-386), or null when the answer isn't one. */
  function refusal(status: number, route: string, contentType: string | null, text: string): TestinyError | null {
    const described = describeRefusal(status, route, contentType, text, origin, snippet)
    if (!described) return null
    log.warn('testiny refused the request', {
      origin,
      route,
      status,
      contentType,
      testinyJson: described.testinyJson,
      body: snippet(text.replace(/\s+/g, ' ').trim()),
    })
    return new TestinyError(described.code, described.message, status)
  }

  /**
   * One request with the retries above; returns the answer once it is 2xx (its body unread). `route` is what logs and
   * messages name; `onRefused` may turn a 403 or 404 into the caller's own error first (the file download).
   */
  async function send(
    method: 'GET' | 'POST',
    path: string,
    body: unknown,
    accept: string,
    route: string,
    onRefused?: (status: number, contentType: string | null, text: string) => TestinyError | null,
    /** N-BUG-46: the request in a few words (a find's page and filter), named with the route when Testiny refuses it. */
    describe?: string,
  ): Promise<Response> {
    const where = describe ? `${route} (${describe})` : route
    const url = `${origin}/api/v1/${path.replace(/^\/+/, '')}`
    let rateLimitWaits = 0
    let transientRetries = 0

    for (;;) {
      let res: Response
      try {
        res = await fetchFn(url, {
          method,
          headers: {
            'X-Api-Key': apiKey,
            Accept: accept,
            ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          redirect: 'manual',
          signal: AbortSignal.timeout(timeoutMs),
        })
      } catch (err) {
        const reason = describeFetchFailure(err)
        if (transientRetries < TRANSIENT_WAITS_MS.length) {
          const waitMs = TRANSIENT_WAITS_MS[transientRetries++]
          log.warn('testiny request failed, retrying', { origin, route, reason, waitSeconds: waitMs / 1000 })
          await onWait?.({ waitMs, reason: 'unavailable', route })
          await sleep(waitMs)
          continue
        }
        throw new TestinyError('TESTINY_UNAVAILABLE', `Testlane couldn't reach Testiny at ${origin} (${reason}).`)
      }

      if (res.status === 429) {
        const waitSeconds = readRetryAfterSeconds(res.headers.get('retry-after'), await res.text().catch(() => ''))
        if (rateLimitWaits >= MAX_RATE_LIMIT_WAITS) {
          throw new TestinyError(
            'TESTINY_RATE_LIMITED',
            `Testiny kept refusing requests as too many (${MAX_RATE_LIMIT_WAITS} waits in a row). Try again later.`,
            429,
          )
        }
        rateLimitWaits++
        log.warn('testiny rate limited, waiting', { origin, route, waitSeconds, attempt: rateLimitWaits })
        await onWait?.({ waitMs: waitSeconds * 1000, reason: 'rate_limited', route })
        await sleep(waitSeconds * 1000)
        continue
      }
      rateLimitWaits = 0

      if (TRANSIENT_STATUSES.has(res.status)) {
        await res.text().catch(() => '')
        if (transientRetries < TRANSIENT_WAITS_MS.length) {
          const waitMs = TRANSIENT_WAITS_MS[transientRetries++]
          log.warn('testiny unavailable, retrying', { origin, route, status: res.status, waitSeconds: waitMs / 1000 })
          await onWait?.({ waitMs, reason: 'unavailable', route })
          await sleep(waitMs)
          continue
        }
        throw new TestinyError('TESTINY_UNAVAILABLE', `Testiny at ${origin} is unavailable (HTTP ${res.status}).`, res.status)
      }

      // N-BUG-46: a download's own 4xx (not 401 or 429) is about that one file; a find's isn't widened.
      if (onRefused && isFileRefusalStatus(res.status)) {
        const text = await res.text().catch(() => '')
        const own = onRefused(res.status, res.headers.get('content-type'), text)
        if (own) throw own
        if (res.status !== 403) throw new TestinyError('TESTINY_REQUEST_FAILED', `Testiny answered HTTP ${res.status} for ${where}.`, res.status)
        throw refusal(res.status, route, res.headers.get('content-type'), text)!
      }
      if (res.status === 401 || res.status === 403) {
        // BUG-386: read the refusal and say what refused what; never retried.
        throw refusal(res.status, route, res.headers.get('content-type'), await res.text().catch(() => ''))!
      }
      if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
        throw new TestinyError(
          'TESTINY_UNEXPECTED_RESPONSE',
          'Testiny answered with a redirect. Enter the address of the Testiny instance itself.',
          res.status || undefined,
        )
      }
      if (res.status === 404) {
        throw new TestinyError(
          'TESTINY_UNEXPECTED_RESPONSE',
          `Testiny answered 404 on ${where}. Check that ${origin} is a Testiny instance.`,
          404,
        )
      }

      if (!res.ok) {
        const text = await res.text()
        // BUG-388: Testiny's API_ACCESS_DENIED may come with any status; it names the record the key can't read.
        const denied = refusal(res.status, route, res.headers.get('content-type'), text)
        if (denied) throw denied
        // N-BUG-46: say which request it was (route, page, filter), so a failed job is diagnosable from its row.
        if (describe) log.warn('testiny request refused', { route, status: res.status, request: describe })
        throw new TestinyError('TESTINY_REQUEST_FAILED', `Testiny answered HTTP ${res.status} on ${where}: ${snippet(text)}`, res.status)
      }
      return res
    }
  }

  async function request<T>(method: 'GET' | 'POST', path: string, body?: unknown, describe?: string): Promise<T> {
    const route = path.replace(/^\/+/, '')
    const res = await send(method, route, body, 'application/json', route, undefined, describe)
    const text = await res.text()
    try {
      return JSON.parse(text) as T
    } catch {
      throw new TestinyError('TESTINY_UNEXPECTED_RESPONSE', `Testiny's answer to ${route} wasn't JSON.`, res.status)
    }
  }

  async function download(path: string, { maxBytes, logRoute }: { maxBytes: number; logRoute: string }): Promise<TestinyDownload> {
    const res = await send('GET', path, undefined, '*/*', logRoute, (status, contentType, text) => {
      // A firewall's page is still a block (BUG-386); Testiny's own 4xx (N-BUG-46: a 400 or 422 too) is about this one file.
      const described = status === 403 ? describeRefusal(status, logRoute, contentType, text, origin, snippet) : null
      if (described?.code === 'TESTINY_ACCESS_BLOCKED') return null
      const said = snippet(testinyMessage(testinyJsonBody(contentType, text))).slice(0, REFUSAL_MESSAGE_MAX)
      // N-BUG-46 (Dev evidence, 20 Nov: an attachment download answered 400 with an empty body): the warning and the
      // log name the file's route (`blob/raw/<id>`), never its name, so the file can be found again.
      log.warn('testiny file refused', { route: logRoute, status, testinyMessage: said || undefined })
      return new TestinyError('TESTINY_FILE_REFUSED', `Testiny answered HTTP ${status} for this file (${logRoute}).${said ? ` Testiny said: "${said}".` : ''}`, status)
    })
    const declared = Number(res.headers.get('content-length'))
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel().catch(() => undefined)
      throw new TestinyError('TESTINY_FILE_TOO_LARGE', `The file is ${declared} bytes, over ${maxBytes}.`, res.status)
    }
    const parts: Buffer[] = []
    let size = 0
    try {
      if (res.body) {
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
          size += chunk.byteLength
          if (size > maxBytes) {
            await res.body.cancel().catch(() => undefined)
            throw new TestinyError('TESTINY_FILE_TOO_LARGE', `The file is over ${maxBytes} bytes.`, res.status)
          }
          parts.push(Buffer.from(chunk))
        }
      }
    } catch (err) {
      if (err instanceof TestinyError) throw err
      throw new TestinyError('TESTINY_UNAVAILABLE', `Testiny stopped sending a file (${describeFetchFailure(err)}).`)
    }
    return { bytes: Buffer.concat(parts, size), contentType: res.headers.get('content-type') }
  }

  let pageSizePromise: Promise<number> | undefined
  let mePromise: Promise<TestinyAccountMe> | undefined

  const client: TestinyClient = {
    origin,
    // Read once per client (Connect, then the page size, ask the same question); a failure isn't kept.
    me() {
      mePromise ??= request<TestinyAccountMe>('GET', 'account/me').catch((err) => {
        mePromise = undefined
        throw err
      })
      return mePromise
    },
    pageSize() {
      const known = options.pageSize
      if (typeof known === 'number' && Number.isFinite(known) && known > 0) {
        pageSizePromise ??= Promise.resolve(Math.min(TESTINY_MAX_PAGE_SIZE, Math.floor(known)))
      }
      pageSizePromise ??= client.me().then((me) => {
        const read = me?.apiLimits?.items?.read
        const limit = typeof read === 'number' && read > 0 ? read : TESTINY_DEFAULT_READ_LIMIT
        return Math.min(TESTINY_MAX_PAGE_SIZE, limit)
      })
      return pageSizePromise
    },
    find: <T>(entity: string, body: TestinyFindBody) =>
      request<TestinyFindResult<T>>('POST', `${entity}/find`, body, describeFindRequest(body)),
    async *findAll<T>(entity: string, body: TestinyFindBody, findOptions?: { pageSize?: number }) {
      const limit = findOptions?.pageSize ?? (await client.pageSize())
      // BUG-388: with omitForbidden, Testiny drops the rows the key can't read *after* paging: Riley's curl with a
      // DP-only key (2026-11-05) got an empty first page of 3 while DP came later, and meta.totalCount counted all 21
      // projects. So such a read advances by the window, never stops at an empty page, and ends at the total.
      const omitForbidden = body.omitForbidden === true
      let offset = 0
      let totalCount: number | undefined
      for (;;) {
        const result = await client.find<T>(entity, {
          ...body,
          order: body.order ?? [{ column: 'id', order: 'asc' }],
          pagination: { offset, limit },
          includeTotalCount: offset === 0,
        })
        if (!Array.isArray(result?.data)) {
          throw new TestinyError('TESTINY_UNEXPECTED_RESPONSE', `Testiny's answer to ${entity}/find had no data list.`)
        }
        const items = result.data
        if (offset === 0 && typeof result.meta?.totalCount === 'number') totalCount = result.meta.totalCount
        if (omitForbidden) {
          if (totalCount === undefined) {
            throw new TestinyError(
              'TESTINY_UNEXPECTED_RESPONSE',
              `Testiny's answer to ${entity}/find gave no total, so Testlane can't tell where a filtered list ends.`,
              undefined,
              'NO_TOTAL',
            )
          }
          yield { items, offset, totalCount }
          const window = typeof result.meta?.limit === 'number' && result.meta.limit > 0 ? result.meta.limit : limit
          offset += window
          if (offset >= totalCount) return
          continue
        }
        yield { items, offset, totalCount }
        offset += items.length
        // Testiny may cap a page below `limit`, so a known total decides; without one, a short page is the last.
        if (items.length === 0) return
        if (totalCount !== undefined ? offset >= totalCount : items.length < limit) return
      }
    },
    get: <T>(path: string) => request<T>('GET', path),
    async caseHistory(caseIds, testinyProjectId) {
      const out: TestinyCaseHistory = { history: new Map(), notFound: [], answered: 0 }
      const queue = [...new Set(caseIds)]
      const readOne = async (caseId: number) => {
        try {
          const answer = await request<unknown>('POST', 'history/entity/testcase', testinyHistoryBody(caseId, testinyProjectId))
          const read = testinyHistoryFromResponse(answer)
          if (read) out.answered += 1
          const entries = read?.get(caseId)
          if (entries) out.history.set(caseId, entries)
        } catch (err) {
          if (err instanceof TestinyError && err.upstreamStatus === 404) out.notFound.push(caseId)
          if (!isSkippableHistoryError(err)) {
            // The other readers stop at their current request: nothing more is asked once the read has failed.
            queue.length = 0
            throw err
          }
          log.warn('testiny case history not read', {
            origin,
            caseId,
            code: (err as TestinyError).code,
            status: (err as TestinyError).upstreamStatus,
          })
        }
      }
      const workers = Array.from({ length: Math.min(HISTORY_CONCURRENCY, queue.length) }, async () => {
        for (let next = queue.shift(); next !== undefined; next = queue.shift()) await readOne(next)
      })
      await Promise.all(workers)
      return out
    },
    download,
  }
  return client
}
