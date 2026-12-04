/**
 * Testiny client: paging, retries and keeping the API key out of errors and logs (WI-141, D11 and D12).
 * A stub `fetch` answers from the hand-written fixtures; nothing calls a real Testiny.
 * Run from packages/db: pnpm test:testiny
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it, mock } from 'node:test'
import { logger } from '../logger'
import { createTestinyClient, describeFindRequest, isMissingTotalError, parseAccessDenied, readRetryAfterSeconds, TESTINY_MAX_PAGE_SIZE } from './client'
import { TestinyError } from './errors'

const KEY = 'tny_SECRET_key_0123456789'
const ORIGIN = 'https://testiny.example.com'
const fixture = (name: string) => readFileSync(new URL(`./__fixtures__/${name}`, import.meta.url), 'utf8')

type Answer = Response | Error | ((url: string, init: RequestInit) => Response)

/** A fetch that answers from a queue, recording each call. */
function stubFetch(answers: Answer[]) {
  const calls: Array<{ url: string; init: RequestInit }> = []
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, init: init ?? {} })
    const next = answers.shift()
    if (next === undefined) throw new Error(`unexpected call ${url}`)
    if (next instanceof Error) throw next
    return typeof next === 'function' ? next(url, init ?? {}) : next
  }) as typeof fetch
  return { fetchFn, calls }
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })

function recorder() {
  const waits: number[] = []
  const logs: unknown[][] = []
  return {
    waits,
    logs,
    sleep: async (ms: number) => {
      waits.push(ms)
    },
    logger: { warn: (...args: unknown[]) => void logs.push(args) },
  }
}

function client(answers: Answer[]) {
  const stub = stubFetch(answers)
  const rec = recorder()
  const c = createTestinyClient({ origin: ORIGIN, apiKey: KEY, fetchFn: stub.fetchFn, sleep: rec.sleep, logger: rec.logger })
  return { c, ...stub, ...rec }
}

async function rejection(promise: Promise<unknown>): Promise<TestinyError> {
  try {
    await promise
  } catch (err) {
    assert.ok(err instanceof TestinyError, `expected a TestinyError, got ${String(err)}`)
    return err
  }
  assert.fail('expected a rejection')
}

async function collect<T>(gen: AsyncGenerator<T>): Promise<T[]> {
  const out: T[] = []
  for await (const item of gen) out.push(item)
  return out
}

describe('requests', () => {
  it('sends the key as X-Api-Key, never in the URL, and does not follow redirects', async () => {
    const { c, calls } = client([json(fixture('account-me.json'))])
    const me = await c.me()
    assert.equal(me.email, 'qa.lead@example.com')
    assert.equal(calls[0].url, `${ORIGIN}/api/v1/account/me`)
    assert.equal((calls[0].init.headers as Record<string, string>)['X-Api-Key'], KEY)
    assert.equal(calls[0].init.redirect, 'manual')
    assert.ok(!calls[0].url.includes(KEY))
  })

  it('keeps the key off the client object', () => {
    const { c } = client([])
    assert.ok(!JSON.stringify(c).includes(KEY))
    assert.ok(!Object.values(c).some((v) => v === KEY))
  })
})

describe('paging', () => {
  it('reads pages of the page size until the known total, ordered by id', async () => {
    const page = (ids: number[], total?: number) =>
      json({ data: ids.map((id) => ({ id })), meta: total === undefined ? {} : { totalCount: total } })
    const { c, calls } = client([page([1, 2], 5), page([3, 4]), page([5])])
    const pages = await collect(c.findAll<{ id: number }>('testcase', { filter: { project_id: 9 } }, { pageSize: 2 }))
    assert.deepEqual(pages.map((p) => p.items.map((i) => i.id)), [[1, 2], [3, 4], [5]])
    assert.deepEqual(pages.map((p) => p.offset), [0, 2, 4])
    assert.equal(pages[0].totalCount, 5)
    assert.equal(calls.length, 3)
    const bodies = calls.map((call) => JSON.parse(String(call.init.body)))
    assert.deepEqual(bodies.map((b) => b.pagination), [
      { offset: 0, limit: 2 },
      { offset: 2, limit: 2 },
      { offset: 4, limit: 2 },
    ])
    assert.deepEqual(bodies.map((b) => b.includeTotalCount), [true, false, false])
    assert.deepEqual(bodies[0].order, [{ column: 'id', order: 'asc' }])
    assert.deepEqual(bodies[2].filter, { project_id: 9 })
    assert.equal(calls[0].url, `${ORIGIN}/api/v1/testcase/find`)
  })

  it('stops at a short page when Testiny sends no total, and at an empty one', async () => {
    const { c, calls } = client([json({ data: [{ id: 1 }, { id: 2 }] }), json({ data: [{ id: 3 }] })])
    const pages = await collect(c.findAll('project', {}, { pageSize: 2 }))
    assert.equal(pages.length, 2)
    assert.equal(calls.length, 2)

    const empty = client([json({ data: [], meta: { totalCount: 0 } })])
    assert.equal((await collect(empty.c.findAll('project', {}, { pageSize: 2 }))).length, 1)
    assert.equal(empty.calls.length, 1)
  })

  it('keeps paging past a page Testiny capped below the limit while the total says more', async () => {
    const { c, calls } = client([
      json({ data: [{ id: 1 }], meta: { totalCount: 3 } }),
      json({ data: [{ id: 2 }] }),
      json({ data: [{ id: 3 }] }),
    ])
    await collect(c.findAll('testcase', {}, { pageSize: 2 }))
    assert.equal(calls.length, 3)
  })

  it(`pages at min(${TESTINY_MAX_PAGE_SIZE}, apiLimits.items.read), read once from account/me`, async () => {
    const big = client([json(fixture('account-me.json'))])
    assert.equal(await big.c.pageSize(), 250)
    assert.equal(await big.c.pageSize(), 250)
    assert.equal(big.calls.length, 1)

    const small = client([json({ loggedIn: true, apiLimits: { items: { read: 100 } } })])
    assert.equal(await small.c.pageSize(), 100)

    const none = client([json({ loggedIn: true })])
    assert.equal(await none.c.pageSize(), 250)
  })

  it('a page size passed in (BUG-373) is used without asking account/me, capped at 250', async () => {
    const pages = (n: number) => Array.from({ length: n }, () => json({ data: [], meta: { totalCount: 0 } }))
    for (const [given, expected] of [[100, 100], [1000, 250]] as const) {
      const stub = stubFetch(pages(1))
      const c = createTestinyClient({ origin: ORIGIN, apiKey: KEY, fetchFn: stub.fetchFn, sleep: async () => {}, pageSize: given })
      assert.equal(await c.pageSize(), expected)
      await collect(c.findAll('testcase', { filter: { project_id: 9 } }))
      assert.ok(stub.calls.every((call) => !call.url.endsWith('/account/me')), 'no account/me')
      assert.equal(JSON.parse(String(stub.calls[0]!.init.body)).pagination.limit, expected)
    }
  })

  it('refuses a find answer without a data list', async () => {
    const { c } = client([json({ meta: {} })])
    const err = await rejection(collect(c.findAll('project', {}, { pageSize: 2 })))
    assert.equal(err.code, 'TESTINY_UNEXPECTED_RESPONSE')
  })

  it('omitForbidden: pages by the window past an empty first page and stops at the total (BUG-388)', async () => {
    // Riley's curl (2026-11-05): Testiny drops forbidden rows after paging, so DP can come after an empty page.
    const { c, calls } = client([
      json({ data: [], meta: { offset: 0, limit: 2, count: 0, totalCount: 5 } }),
      json({ data: [{ id: 2 }], meta: { offset: 2, limit: 2, count: 1 } }),
      json({ data: [], meta: { offset: 4, limit: 2, count: 0 } }),
    ])
    const pages = await collect(c.findAll<{ id: number }>('project', { omitForbidden: true }, { pageSize: 2 }))
    assert.deepEqual(pages.flatMap((p) => p.items.map((i) => i.id)), [2])
    const bodies = calls.map((call) => JSON.parse(String(call.init.body)))
    assert.deepEqual(bodies.map((b) => b.pagination.offset), [0, 2, 4])
    assert.ok(bodies.every((b) => b.omitForbidden === true && !('omitForbidden' in (b.filter ?? {}))))
    console.log(`omitForbidden offsets asked: ${JSON.stringify(bodies.map((b) => b.pagination.offset))}`)
  })

  it("omitForbidden: a window Testiny caps (meta.limit 3) is the step, and the read ends once it reaches the total", async () => {
    const { c, calls } = client([
      json({ data: [], meta: { limit: 3, totalCount: 5 } }),
      json({ data: [{ id: 4 }], meta: { limit: 3 } }),
    ])
    const pages = await collect(c.findAll<{ id: number }>('project', { omitForbidden: true }, { pageSize: 10 }))
    assert.deepEqual(pages.flatMap((p) => p.items.map((i) => i.id)), [4])
    assert.deepEqual(calls.map((call) => JSON.parse(String(call.init.body)).pagination.offset), [0, 3])
  })

  it('omitForbidden: no total on the first page is TESTINY_UNEXPECTED_RESPONSE, never a guess', async () => {
    const { c } = client([json({ data: [{ id: 1 }], meta: {} })])
    const err = await rejection(collect(c.findAll('project', { omitForbidden: true }, { pageSize: 2 })))
    assert.equal(err.code, 'TESTINY_UNEXPECTED_RESPONSE')
    assert.equal(err.message, "Testiny's answer to project/find gave no total, so Testlane can't tell where a filtered list ends.")
    assert.equal(err.reason, 'NO_TOTAL')
    assert.ok(isMissingTotalError(err))
  })

  it('isMissingTotalError reads the flag, not the wording (BUG-391)', () => {
    assert.equal(isMissingTotalError(new TestinyError('TESTINY_UNEXPECTED_RESPONSE', 'any wording at all', undefined, 'NO_TOTAL')), true)
    assert.equal(
      isMissingTotalError(new TestinyError('TESTINY_UNEXPECTED_RESPONSE', "Testiny's answer to project/find gave no total, so Testlane can't tell where a filtered list ends.")),
      false,
    )
    assert.equal(isMissingTotalError(new TestinyError('TESTINY_REQUEST_FAILED', 'x', 400, 'NO_TOTAL')), false)
  })
})

describe('retries', () => {
  it('waits as a 429 body says (meta.retryAfter), then retries once', async () => {
    const { c, calls, waits } = client([json(fixture('rate-limited-429.json'), 429), json(fixture('account-me.json'))])
    const me = await c.me()
    assert.equal(me.loggedIn, true)
    assert.equal(calls.length, 2)
    assert.deepEqual(waits, [3000])
  })

  it('prefers the retry-after header, clamped to 1-60 s, else 10 s', async () => {
    const { c, waits } = client([json({}, 429, { 'retry-after': '7' }), json({}, 429, { 'retry-after': '600' }), json({}, 429), json({})])
    await c.get('account/me')
    assert.deepEqual(waits, [7000, 60000, 10000])
    assert.equal(readRetryAfterSeconds('0', ''), 1)
    assert.equal(readRetryAfterSeconds(new Date(Date.now() + 5000).toUTCString(), ''), 5)
  })

  it('gives up after 20 429s in a row (TESTINY_RATE_LIMITED)', async () => {
    const answers = Array.from({ length: 21 }, () => json(fixture('rate-limited-429.json'), 429))
    const { c, calls, waits } = client(answers)
    const err = await rejection(c.me())
    assert.equal(err.code, 'TESTINY_RATE_LIMITED')
    assert.equal(calls.length, 21)
    assert.equal(waits.length, 20)
  })

  it('retries 502, 503, 504 and network errors 3 times after 2, 5 and 15 s', async () => {
    const ok = client([json({}, 502), new TypeError('fetch failed'), json({}, 504), json({ data: [] })])
    await ok.c.find('project', {})
    assert.equal(ok.calls.length, 4)
    assert.deepEqual(ok.waits, [2000, 5000, 15000])

    const down = client([json({}, 503), json({}, 503), json({}, 503), json({}, 503)])
    const err = await rejection(down.c.me())
    assert.equal(err.code, 'TESTINY_UNAVAILABLE')
    assert.equal(err.upstreamStatus, 503)
    assert.equal(down.calls.length, 4)
  })

  it("a JSON 401 or 403 is Testiny refusing the key: names the status, the route and Testiny's message; not retried", async () => {
    for (const status of [401, 403]) {
      const { c, calls, waits, logs } = client([json({ message: 'Invalid API key' }, status)])
      const err = await rejection(c.me())
      assert.equal(err.code, 'TESTINY_AUTH_FAILED')
      assert.equal(err.upstreamStatus, status)
      assert.equal(err.message, `Testiny didn't accept this API key (HTTP ${status} on account/me: "Invalid API key").`)
      assert.equal(calls.length, 1)
      assert.equal(waits.length, 0)
      assert.equal(logs.length, 1)
      const [line, fields] = logs[0] as [string, Record<string, unknown>]
      assert.equal(line, 'testiny refused the request')
      assert.equal(fields.status, status)
      assert.equal(fields.route, 'account/me')
      assert.equal(fields.testinyJson, true)
    }
  })

  it('an HTML 403 is something other than Testiny (TESTINY_ACCESS_BLOCKED), naming the status, the route and the page title', async () => {
    const page = '<html><head><title>  Access   denied | Corporate Firewall </title></head><body>Blocked</body></html>'
    const { c, calls, waits, logs } = client([new Response(page, { status: 403, headers: { 'content-type': 'text/html' } })])
    const err = await rejection(c.me())
    assert.equal(err.code, 'TESTINY_ACCESS_BLOCKED')
    assert.equal(err.upstreamStatus, 403)
    assert.equal(
      err.message,
      `Something between Testlane and Testiny refused the request (HTTP 403 on account/me, a page titled "Access denied | Corporate Firewall"), so the API key wasn't checked. Ask whoever runs the network to let Testlane's server reach ${ORIGIN}.`,
    )
    assert.equal(calls.length, 1)
    assert.equal(waits.length, 0)
    assert.equal(logs.length, 1)
    const fields = (logs[0] as [string, Record<string, unknown>])[1]
    assert.equal(fields.status, 403)
    assert.equal(fields.route, 'account/me')
    assert.equal(fields.testinyJson, false)
    assert.equal(fields.contentType, 'text/html')
  })

  it('an empty 403 is TESTINY_ACCESS_BLOCKED with no title, and a 403 on project/find names that route', async () => {
    const empty = client([new Response('', { status: 403 })])
    const err = await rejection(empty.c.me())
    assert.equal(err.code, 'TESTINY_ACCESS_BLOCKED')
    assert.match(err.message, /^Something between Testlane and Testiny refused the request \(HTTP 403 on account\/me\), so the API key/)
    assert.equal(empty.logs.length, 1)

    const onFind = client([json({ message: 'Forbidden' }, 403)])
    const findErr = await rejection(onFind.c.find('project', {}))
    assert.equal(findErr.code, 'TESTINY_AUTH_FAILED')
    assert.match(findErr.message, /HTTP 403 on project\/find/)
    assert.equal((onFind.logs[0] as [string, Record<string, unknown>])[1].route, 'project/find')
  })

  it("Testiny's API_ACCESS_DENIED is TESTINY_READ_DENIED on any status, naming the record (BUG-388)", async () => {
    const denied = { type: 'ApiError', code: 'API_ACCESS_DENIED', message: "'Read' for entity 'project' 37 is not allowed. Make sure the key has access." }
    for (const status of [403, 400]) {
      const { c, calls, logs } = client([json(denied, status)])
      const err = await rejection(c.find('project', {}))
      assert.equal(err.code, 'TESTINY_READ_DENIED')
      assert.equal(err.upstreamStatus, status)
      assert.equal(
        err.message,
        `This API key can't read Testiny project 37 (HTTP ${status} on project/find). Use a key that can read it, or one limited to the project you import.`,
      )
      assert.equal(calls.length, 1)
      assert.equal(logs.length, 1)
      assert.equal((logs[0] as [string, Record<string, unknown>])[1].testinyJson, true)
    }
    const odd = client([json({ type: 'ApiError', code: 'API_ACCESS_DENIED', message: 'Nope, not for you.' }, 403)])
    const oddErr = await rejection(odd.c.find('user-profile', {}))
    assert.equal(oddErr.code, 'TESTINY_READ_DENIED')
    assert.equal(oddErr.message, `This API key isn't allowed to read something Testiny holds (HTTP 403 on user-profile/find: "Nope, not for you.").`)
  })

  it('parseAccessDenied reads the action, entity and id, or gives null', () => {
    assert.deepEqual(parseAccessDenied("'Read' for entity 'project' 37 is not allowed. Make sure …"), { action: 'Read', entity: 'project', id: '37' })
    assert.deepEqual(parseAccessDenied("'Read' for entity 'user-profile' 265 is not allowed."), { action: 'Read', entity: 'user-profile', id: '265' })
    assert.equal(parseAccessDenied('Access denied.'), null)
    assert.equal(parseAccessDenied(''), null)
  })

  it('treats a redirect, a 404 and a non-JSON body as unexpected', async () => {
    const redirect = client([new Response(null, { status: 302, headers: { location: 'https://elsewhere.example.net/' } })])
    assert.equal((await rejection(redirect.c.me())).code, 'TESTINY_UNEXPECTED_RESPONSE')
    assert.equal(redirect.calls.length, 1)
    const notFound = client([json({}, 404)])
    assert.equal((await rejection(notFound.c.me())).code, 'TESTINY_UNEXPECTED_RESPONSE')
    const html = client([new Response('<html>login</html>', { status: 200 })])
    assert.equal((await rejection(html.c.me())).code, 'TESTINY_UNEXPECTED_RESPONSE')
  })
})

describe('the wait hook (BUG-364)', () => {
  /** A client whose sleep and onWait write to one ordered log. */
  function hooked(answers: Answer[], onWait?: (wait: { waitMs: number; reason: string; route: string }) => Promise<void>) {
    const stub = stubFetch(answers)
    const events: string[] = []
    const waits: number[] = []
    const c = createTestinyClient({
      origin: ORIGIN,
      apiKey: KEY,
      fetchFn: stub.fetchFn,
      sleep: async (ms) => {
        waits.push(ms)
        events.push(`sleep ${ms}`)
      },
      logger: { warn: () => {} },
      onWait:
        onWait ??
        (async (wait) => {
          events.push(`wait ${wait.waitMs} ${wait.reason} ${wait.route}`)
        }),
    })
    return { c, events, waits, calls: stub.calls }
  }

  it('is awaited before each 429 wait, with the wait sleep then makes', async () => {
    const h = hooked([json({}, 429, { 'retry-after': '3' }), json({}, 429, { 'retry-after': '60' }), json({}, 429), json({ loggedIn: true })])
    await h.c.me()
    assert.deepEqual(h.waits, [3000, 60000, 10000])
    assert.deepEqual(h.events, [
      'wait 3000 rate_limited account/me',
      'sleep 3000',
      'wait 60000 rate_limited account/me',
      'sleep 60000',
      'wait 10000 rate_limited account/me',
      'sleep 10000',
    ])
  })

  it('is awaited once before a 503 retry, with reason unavailable', async () => {
    const h = hooked([json({}, 503), json({ data: [] })])
    await h.c.find('project', {})
    assert.deepEqual(h.events, ['wait 2000 unavailable project/find', 'sleep 2000'])
  })

  it('a hook that throws rejects the request with its error after one fetch, and nothing sleeps', async () => {
    const stop = new Error('stopping')
    const h = hooked([json({}, 429, { 'retry-after': '5' }), json({ loggedIn: true })], async () => {
      throw stop
    })
    await assert.rejects(h.c.me(), (err) => err === stop)
    assert.equal(h.calls.length, 1)
    assert.deepEqual(h.waits, [])
  })
})

describe('a refused find names itself (N-BUG-46)', () => {
  it('a find answered 400 names the route, offset, limit and filter, never the key, and logs the same once', async () => {
    const t = client([json({ code: 'BAD_REQUEST', message: `bad filter for ${KEY}` }, 400)])
    const err = await rejection(
      collect(t.c.findAll('testcase', { filter: { project_id: 1, id: { op: 'gt', value: 1500 } }, omitLargeValues: false }, { pageSize: 250 })),
    )
    assert.equal(err.code, 'TESTINY_REQUEST_FAILED')
    assert.equal(err.upstreamStatus, 400)
    assert.ok(
      err.message.startsWith('Testiny answered HTTP 400 on testcase/find (offset 0, limit 250, project_id 1, id > 1500): '),
      err.message,
    )
    assert.ok(!err.message.includes(KEY))
    assert.match(err.message, /\[redacted\]/)
    assert.equal(t.logs.length, 1)
    assert.deepEqual(t.logs[0], ['testiny request refused', { route: 'testcase/find', status: 400, request: 'offset 0, limit 250, project_id 1, id > 1500' }])
  })

  it('a refused later page names its own offset', async () => {
    const page = Array.from({ length: 2 }, (_, i) => ({ id: i + 1 }))
    const t = client([json({ data: page, meta: { totalCount: 5 } }), json({ message: 'nope' }, 400)])
    const err = await rejection(collect(t.c.findAll('testcase', { filter: { project_id: 7 } }, { pageSize: 2 })))
    assert.match(err.message, /^Testiny answered HTTP 400 on testcase\/find \(offset 2, limit 2, project_id 7\): /)
  })

  it('describeFindRequest: an id list is its count, a map names its folder, never the ids', () => {
    const ids = Array.from({ length: 250 }, (_, i) => 900_000 + i)
    assert.equal(
      describeFindRequest({ filter: { project_id: 12, id: { op: 'in', value: ids } }, pagination: { offset: 0, limit: 250 } }),
      'offset 0, limit 250, project_id 12, id in 250 ids',
    )
    assert.ok(!describeFindRequest({ filter: { id: { op: 'in', value: ids } } }).includes('900000'))
    assert.equal(
      describeFindRequest({ filter: { project_id: 12 }, map: { entities: ['testcase', 'testcase_folder'], ids: [{ testcase_folder_id: 345 }] }, pagination: { offset: 500, limit: 250 } }),
      'offset 500, limit 250, project_id 12, map testcase_folder_id 345',
    )
    assert.equal(describeFindRequest(undefined), '')
  })

  it('a GET answered 400 names its route with no summary', async () => {
    const t = client([json({ message: 'bad' }, 400)])
    const err = await rejection(t.c.get('customfield/testcase'))
    assert.match(err.message, /^Testiny answered HTTP 400 on customfield\/testcase: /)
    assert.equal(t.logs.length, 0)
  })
})

describe('the key never leaks', () => {
  it('is in no error message, even when Testiny echoes it, and no error body runs past 300 characters', async () => {
    const echo = `bad key ${KEY} ${'x'.repeat(600)}`
    const { c } = client([json({ message: echo }, 500)])
    const err = await rejection(c.me())
    assert.equal(err.code, 'TESTINY_REQUEST_FAILED')
    assert.ok(!err.message.includes(KEY))
    assert.ok(!JSON.stringify(err).includes(KEY))
    assert.ok(err.message.length < 360)
  })

  it('is in no error from a network failure, a timeout or a give-up', async () => {
    const timeout = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })
    const { c } = client([timeout, timeout, timeout, timeout])
    const err = await rejection(c.me())
    assert.equal(err.code, 'TESTINY_UNAVAILABLE')
    assert.match(err.message, /no answer within 60 seconds/)
    assert.ok(!err.message.includes(KEY))
  })

  it('is in no refusal message or log line when Testiny or a proxy echoes it', async () => {
    const html = `<html><head><title>Denied ${KEY}</title></head><body>key=${KEY}</body></html>`
    const blocked = client([new Response(html, { status: 403, headers: { 'content-type': 'text/html' } })])
    const err = await rejection(blocked.c.me())
    assert.equal(err.code, 'TESTINY_ACCESS_BLOCKED')
    assert.ok(!err.message.includes(KEY))
    assert.match(err.message, /\[redacted\]/)
    assert.ok(!JSON.stringify(blocked.logs).includes(KEY))
    assert.match(String((blocked.logs[0] as [string, Record<string, unknown>])[1].body), /\[redacted\]/)

    const refused = client([json({ message: `key ${KEY} is invalid` }, 401)])
    const refusedErr = await rejection(refused.c.me())
    assert.ok(!refusedErr.message.includes(KEY))
    assert.match(refusedErr.message, /\[redacted\]/)
    assert.ok(!JSON.stringify(refused.logs).includes(KEY))
  })

  it('is in no log line (injected logger and the default logger, spied)', async () => {
    const { c, logs } = client([json({}, 429), json({}, 503), new TypeError('fetch failed'), json({})])
    await c.me()
    assert.equal(logs.length, 3)
    assert.ok(!JSON.stringify(logs).includes(KEY))

    const warn = mock.method(logger, 'warn', () => {})
    const info = mock.method(logger, 'info', () => {})
    const error = mock.method(logger, 'error', () => {})
    try {
      const stub = stubFetch([json({}, 429), json({}, 502), json({ message: KEY }, 500), new Response(`<title>${KEY}</title>`, { status: 403, headers: { 'content-type': 'text/html' } })])
      const plain = createTestinyClient({ origin: ORIGIN, apiKey: KEY, fetchFn: stub.fetchFn, sleep: async () => {} })
      await rejection(plain.me())
      assert.equal(warn.mock.callCount(), 2)
      await rejection(plain.me())
      assert.equal(warn.mock.callCount(), 3, 'the 403 HTML refusal logs one line')
      const allArgs = [...warn.mock.calls, ...info.mock.calls, ...error.mock.calls].map((call) => call.arguments)
      assert.ok(!JSON.stringify(allArgs).includes(KEY))
    } finally {
      warn.mock.restore()
      info.mock.restore()
      error.mock.restore()
    }
  })
})

describe('download (WI-185)', () => {
  const bytes = (n: number) => new Uint8Array(Array.from({ length: n }, (_, i) => i % 251))
  const file = (body: Uint8Array, headers: Record<string, string> = {}) => new Response(body, { status: 200, headers: { 'content-type': 'image/png', ...headers } })
  const PATH = 'blob/raw/1666282/a87bbcb1ea4dcdf12c38b1e329fd69c7/F1%20shot.png'

  it('returns the bytes and type, with the key in the X-Api-Key header only, after a 429 wait', async () => {
    const t = client([json({ message: 'slow down' }, 429, { 'retry-after': '3' }), file(bytes(1000))])
    const got = await t.c.download(PATH, { maxBytes: 5000, logRoute: 'blob/raw/1666282' })
    assert.equal(got.bytes.byteLength, 1000)
    assert.equal(got.bytes[999], 999 % 251)
    assert.equal(got.contentType, 'image/png')
    assert.deepEqual(t.waits, [3000])
    assert.equal(t.calls[1]!.url, `${ORIGIN}/api/v1/${PATH}`)
    assert.equal((t.calls[1]!.init.headers as Record<string, string>)['X-Api-Key'], KEY)
    assert.ok(!t.calls[1]!.url.includes(KEY))
    assert.ok(t.logs.every((l) => !JSON.stringify(l).includes('F1')), 'the log names the blob, never the file name')
  })

  it("Testiny's 404 or JSON 403 for the file is TESTINY_FILE_REFUSED, not a failed job", async () => {
    for (const status of [404, 403]) {
      const t = client([json({ code: 'NOT_FOUND', message: 'no such blob' }, status)])
      const err = await rejection(t.c.download(PATH, { maxBytes: 5000, logRoute: 'blob/raw/1666282' }))
      assert.equal(err.code, 'TESTINY_FILE_REFUSED', String(status))
      assert.equal(err.upstreamStatus, status)
      assert.ok(!err.message.includes('F1'))
    }
  })

  it('N-BUG-46: a JSON 400 or 422 for the file is TESTINY_FILE_REFUSED, with Testiny\'s message and no file name', async () => {
    for (const status of [400, 422]) {
      const t = client([json({ code: 'BAD_REQUEST', message: `Invalid blob key ${KEY}` }, status)])
      const err = await rejection(t.c.download(PATH, { maxBytes: 5000, logRoute: 'blob/raw/1666282' }))
      assert.equal(err.code, 'TESTINY_FILE_REFUSED', String(status))
      assert.equal(err.upstreamStatus, status)
      assert.match(err.message, new RegExp(`^Testiny answered HTTP ${status} for this file \\(blob/raw/1666282\\)\\. Testiny said: "Invalid blob key \\[redacted\\]"\\.$`))
      assert.ok(!err.message.includes('F1'))
      assert.ok(!err.message.includes(KEY))
      assert.equal(t.calls.length, 1, 'not retried')
    }
  })

  it('N-BUG-46 (Dev, 20 Nov): a 400 with an empty body still names the file by its route, never its name, and logs it once', async () => {
    const t = client([new Response('', { status: 400 })])
    const err = await rejection(t.c.download(PATH, { maxBytes: 5000, logRoute: 'blob/raw/1666282' }))
    assert.equal(err.code, 'TESTINY_FILE_REFUSED')
    assert.equal(err.message, 'Testiny answered HTTP 400 for this file (blob/raw/1666282).')
    assert.deepEqual(t.logs, [['testiny file refused', { route: 'blob/raw/1666282', status: 400, testinyMessage: undefined }]])
    assert.ok(!JSON.stringify(t.logs).includes('F1'))
  })

  it('N-BUG-46: a 401 or a 429 run on a file is still the key or the rate limit, never one file', async () => {
    const auth = client([json({ message: 'no' }, 401)])
    assert.equal((await rejection(auth.c.download(PATH, { maxBytes: 5000, logRoute: 'r' }))).code, 'TESTINY_AUTH_FAILED')
    const limited = client(Array.from({ length: 21 }, () => json({}, 429, { 'retry-after': '1' })))
    assert.equal((await rejection(limited.c.download(PATH, { maxBytes: 5000, logRoute: 'r' }))).code, 'TESTINY_RATE_LIMITED')
  })

  it("a proxy's HTML 403 is still TESTINY_ACCESS_BLOCKED (BUG-386)", async () => {
    const t = client([new Response('<html><head><title>Blocked</title></head></html>', { status: 403, headers: { 'content-type': 'text/html' } })])
    const err = await rejection(t.c.download(PATH, { maxBytes: 5000, logRoute: 'blob/raw/1666282' }))
    assert.equal(err.code, 'TESTINY_ACCESS_BLOCKED')
  })

  it('stops past maxBytes, by the declared length or while reading', async () => {
    const declared = client([file(bytes(10), { 'content-length': '9000' })])
    assert.equal((await rejection(declared.c.download(PATH, { maxBytes: 5000, logRoute: 'r' }))).code, 'TESTINY_FILE_TOO_LARGE')
    const streamed = client([file(bytes(6000))])
    assert.equal((await rejection(streamed.c.download(PATH, { maxBytes: 5000, logRoute: 'r' }))).code, 'TESTINY_FILE_TOO_LARGE')
  })

  it('503s retry, then TESTINY_UNAVAILABLE, as the JSON reads do', async () => {
    const t = client([json({}, 503), json({}, 503), json({}, 503), json({}, 503)])
    assert.equal((await rejection(t.c.download(PATH, { maxBytes: 5000, logRoute: 'r' }))).code, 'TESTINY_UNAVAILABLE')
    assert.deepEqual(t.waits, [2000, 5000, 15000])
  })
})
