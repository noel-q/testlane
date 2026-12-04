/** N-WI-12: the read-only BookStack client, against a stub `fetch` (no test calls the real BookStack). */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createBookStackClient } from './bookstack-client'
import { loadHelpConfig } from './config'

const config = { origin: 'https://bs.example.test', tokenId: 'id-123', tokenSecret: 'secret-xyz', bookId: 773 }
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })

describe('BookStack client', () => {
  it('sends only GETs with the token header, and pages through a list', async () => {
    const calls: Array<{ url: string; method: string; auth: string | null }> = []
    const fetchFn = (async (url: string, init: RequestInit) => {
      calls.push({ url, method: String(init.method), auth: new Headers(init.headers).get('authorization') })
      const offset = Number(new URL(url).searchParams.get('offset'))
      const ids = offset === 0 ? Array.from({ length: 100 }, (_, i) => i + 1) : [101]
      return json({ data: ids.map((id) => ({ id, name: `P${id}`, slug: `p${id}`, updated_at: '2026-11-01T10:00:00.000000Z' })), total: 101 })
    }) as typeof fetch
    const pages = await createBookStackClient(config, { fetchFn }).listPages(773)
    assert.equal(pages.length, 101)
    assert.equal(calls.length, 2)
    assert.ok(calls.every((c) => c.method === 'GET' && c.auth === 'Token id-123:secret-xyz'))
    assert.match(calls[0].url, /\/api\/pages\?filter%5Bbook_id%5D=773/)
  })

  it('fails a 401 with the variable names, never the values', async () => {
    const fetchFn = (async () => json({ error: { message: 'nope' } }, 401)) as unknown as typeof fetch
    await assert.rejects(createBookStackClient(config, { fetchFn }).book(773), (err: Error) => {
      assert.match(err.message, /BOOKSTACK_TOKEN_ID and BOOKSTACK_TOKEN_SECRET/)
      assert.doesNotMatch(err.message, /secret-xyz|id-123/)
      return true
    })
  })

  it('never follows a redirect (a login page is not content)', async () => {
    const fetchFn = (async (_url: string, init: RequestInit) => {
      assert.equal(init.redirect, 'manual')
      return new Response('', { status: 302, headers: { location: 'https://bs.example.test/login' } })
    }) as unknown as typeof fetch
    await assert.rejects(createBookStackClient(config, { fetchFn }).exportMarkdown(1), /redirected/)
  })

  it('retries 503 and waits out a 429', async () => {
    const answers = [json({}, 503), json({}, 429, { 'retry-after': '3' }), json({ id: 773, slug: 'testlane', name: 'Testlane' })]
    const waits: number[] = []
    const fetchFn = (async () => answers.shift()!) as unknown as typeof fetch
    const book = await createBookStackClient(config, { fetchFn, sleep: async (ms) => void waits.push(ms) }).book(773)
    assert.equal(book.slug, 'testlane')
    assert.deepEqual(waits, [2000, 3000])
  })

  it('reads tags from a page', async () => {
    const fetchFn = (async () =>
      json({ id: 9, name: 'Runs', slug: 'runs', updated_at: '2026-11-01T10:00:00.123Z', tags: [{ name: 'testlane-help', value: 'guide' }] })) as unknown as typeof fetch
    const page = await createBookStackClient(config, { fetchFn }).page(9)
    assert.deepEqual(page.tags, [{ name: 'testlane-help', value: 'guide' }])
    assert.equal(page.updatedAt.toISOString(), '2026-11-01T10:00:00.000Z')
  })
})

describe('loadHelpConfig', () => {
  const full = {
    BOOKSTACK_URL: 'https://bs.example.test/',
    BOOKSTACK_TOKEN_ID: 'a',
    BOOKSTACK_TOKEN_SECRET: 'b',
    BOOKSTACK_HELP_BOOK_ID: '773',
  }
  it('is null (not configured) when any variable is unset or blank', () => {
    assert.equal(loadHelpConfig({}), null)
    assert.equal(loadHelpConfig({ ...full, BOOKSTACK_TOKEN_SECRET: ' ' }), null)
  })
  it('reads the origin and book id', () => {
    assert.deepEqual(loadHelpConfig(full), { origin: 'https://bs.example.test', tokenId: 'a', tokenSecret: 'b', bookId: 773 })
  })
  it('rejects a bad book id by name', () => {
    assert.throws(() => loadHelpConfig({ ...full, BOOKSTACK_HELP_BOOK_ID: 'x' }), /BOOKSTACK_HELP_BOOK_ID/)
  })
})
