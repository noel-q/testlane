import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import {
  TESTLANE_API_KEY_PREFIX,
  SUPPORT_MESSAGE_MAX,
  buildSupportContext,
  clearSupportContext,
  contextLines,
  getRecordedSupportContext,
  recordError,
  recordFailedCall,
  scrubPath,
  scrubText,
  withoutLines,
} from './support-context-recorder'
import { TestlaneTimeoutError, testlaneFetch } from '@/lib/testlane/fetch'

// The recorder records only in a browser; a bare `window` stands in for one.
const g = globalThis as unknown as { window?: unknown; fetch: typeof fetch }
const realFetch = g.fetch

beforeEach(() => {
  g.window = { dispatchEvent: () => true, innerWidth: 1440, innerHeight: 900 }
  clearSupportContext()
})
afterEach(() => {
  delete g.window
  g.fetch = realFetch
})

function respondWith(status: number, headers: Record<string, string> = {}) {
  g.fetch = (async () => new Response('{}', { status, headers })) as typeof fetch
}

describe('scrubbing', () => {
  it('drops a Bearer token', () => {
    assert.equal(scrubText('Request failed: Bearer abc.def.ghi'), 'Request failed: [redacted]')
  })

  it('drops a JWT, an email address, password=… and an API key', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl'
    const out = scrubText(
      `jwt ${jwt} by someone@example.com with password=hunter2&x=1 using ${TESTLANE_API_KEY_PREFIX}AbC123_-xyz`,
    )
    assert.equal(out, 'jwt [redacted] by [redacted] with [redacted]&x=1 using [redacted]')
    for (const secret of [jwt, 'someone@example.com', 'hunter2', 'AbC123']) assert.ok(!out.includes(secret), secret)
  })

  it('drops token=, secret= and key= values, and the password: form', () => {
    assert.equal(scrubText('a token=abc b secret=s3 c api_key=k1'), 'a [redacted] b [redacted] c [redacted]')
    assert.equal(scrubText('login failed, password: hunter2'), 'login failed, [redacted]')
  })

  it('takes the query and hash off a path or URL', () => {
    assert.equal(scrubPath('/api/projects/x/runs?token=abc#frag'), '/api/projects/x/runs')
    assert.equal(scrubPath('http://localhost:3008/api/me?x=1'), '/api/me')
  })

  it("matches the API key service's prefix", () => {
    const source = readFileSync(resolve(__dirname, '../../../../../packages/db/src/auth/api-token.ts'), 'utf8')
    const match = /export const API_TOKEN_PREFIX = '([^']+)'/.exec(source)
    assert.equal(match?.[1], TESTLANE_API_KEY_PREFIX)
  })
})

describe('failed calls through testlaneFetch', () => {
  it('records a failed call without its query or hash, with the X-Request-Id header', async () => {
    respondWith(404, { 'X-Request-Id': 'abc123def456' })
    const res = await testlaneFetch('/api/projects/x/runs?token=abc#frag')
    assert.equal(res.status, 404)
    const [call] = getRecordedSupportContext().failedCalls
    assert.equal(call.path, '/api/projects/x/runs')
    assert.equal(call.method, 'GET')
    assert.equal(call.status, 404)
    assert.equal(call.requestId, 'abc123def456')
    assert.equal(call.code, null)
  })

  it('does not record a success', async () => {
    respondWith(200)
    await testlaneFetch('/api/me')
    assert.equal(getRecordedSupportContext().failedCalls.length, 0)
  })

  it('keeps the newest 10: the eleventh failed call drops the oldest', async () => {
    respondWith(500)
    for (let i = 1; i <= 11; i++) await testlaneFetch(`/api/calls/${i}`, { method: 'POST' })
    const calls = getRecordedSupportContext().failedCalls
    assert.equal(calls.length, 10)
    assert.equal(calls[0].path, '/api/calls/2')
    assert.equal(calls[9].path, '/api/calls/11')
  })

  it('does not record a call to /api/share/** (its path is the share token)', async () => {
    respondWith(404)
    await testlaneFetch('/api/share/reports/SECRETTOKEN123')
    await testlaneFetch('/api/share/reports/SECRETTOKEN123/export?format=csv')
    assert.equal(getRecordedSupportContext().failedCalls.length, 0)
    assert.equal(scrubPath('/share/reports/SECRETTOKEN123?x=1'), '/share/reports/[redacted]')
  })

  it('does not record a call to /api/support/**', async () => {
    respondWith(500)
    await testlaneFetch('/api/support/tickets', { method: 'POST' })
    assert.equal(getRecordedSupportContext().failedCalls.length, 0)
  })

  it("records a timeout as status 'timeout'", async () => {
    g.fetch = (async () => {
      throw new DOMException('The operation timed out.', 'TimeoutError')
    }) as typeof fetch
    await assert.rejects(testlaneFetch('/api/slow'), TestlaneTimeoutError)
    assert.equal(getRecordedSupportContext().failedCalls[0].status, 'timeout')
  })

  it("records a network failure as status 'network'", async () => {
    g.fetch = (async () => {
      throw new TypeError('Failed to fetch')
    }) as typeof fetch
    await assert.rejects(testlaneFetch('/api/down'), TypeError)
    assert.equal(getRecordedSupportContext().failedCalls[0].status, 'network')
  })

  it('records nothing outside a browser', async () => {
    delete g.window
    respondWith(500)
    await testlaneFetch('/api/x')
    recordError('server side')
    const recorded = getRecordedSupportContext()
    assert.equal(recorded.failedCalls.length + recorded.errors.length, 0)
  })
})

describe('errors', () => {
  it('scrubs and cuts a message to 300 characters, keeping the newest 10', () => {
    recordError('Request failed: Bearer abc.def.ghi')
    assert.equal(getRecordedSupportContext().errors[0].message, 'Request failed: [redacted]')
    recordError('x'.repeat(500))
    assert.equal(getRecordedSupportContext().errors[1].message.length, SUPPORT_MESSAGE_MAX)
    for (let i = 0; i < 12; i++) recordError(`e${i}`)
    const errors = getRecordedSupportContext().errors
    assert.equal(errors.length, 10)
    assert.equal(errors[9].message, 'e11')
  })

  it('clears both lists', () => {
    recordError('boom')
    recordFailedCall({ method: 'GET', input: '/api/x', status: 500 })
    clearSupportContext()
    const recorded = getRecordedSupportContext()
    assert.equal(recorded.errors.length + recorded.failedCalls.length, 0)
  })
})

describe('buildSupportContext', () => {
  const base = {
    me: { role: 'Editor' },
    activeProject: { id: 'proj-1' },
    now: new Date('2026-11-25T10:00:00Z'),
    userAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    viewport: '1440x900',
  }

  it('reads the route and records from a run-case path, without its query', () => {
    const { context } = buildSupportContext({ ...base, pathname: '/DP/testruns/tr/TR-12/tc/TC-3?x=1' })
    assert.equal(context.v, 1)
    assert.equal(context.route.path, '/DP/testruns/tr/TR-12/tc/TC-3')
    assert.equal(context.route.module, 'testruns')
    assert.equal(context.records.projectKey, 'DP')
    assert.equal(context.records.projectId, 'proj-1')
    assert.equal(context.records.runKey, 'TR-12')
    assert.equal(context.records.caseKey, 'TC-3')
    assert.equal(context.role, 'Editor')
    assert.equal(context.viewport, '1440x900')
    assert.equal(context.capturedAt, '2026-11-25T10:00:00.000Z')
    assert.ok(context.browser?.startsWith('Chrome'))
  })

  it('sends the raw build version and shows it as v<version>', () => {
    const saved = process.env.NEXT_PUBLIC_APP_BUILD_VERSION
    process.env.NEXT_PUBLIC_APP_BUILD_VERSION = '0.11.1-beta+abc1234'
    try {
      const { context, lines } = buildSupportContext({ ...base, pathname: '/DP/dashboard' })
      assert.equal(context.build, '0.11.1-beta+abc1234')
      assert.equal(lines.find((l) => l.id === 'build')?.value, 'v0.11.1-beta+abc1234')
    } finally {
      if (saved === undefined) delete process.env.NEXT_PUBLIC_APP_BUILD_VERSION
      else process.env.NEXT_PUBLIC_APP_BUILD_VERSION = saved
    }
  })

  it('reads a case slug without TC- as its key', () => {
    assert.equal(buildSupportContext({ ...base, pathname: '/DP/testruns/tr/TR-1/tc/7' }).context.records.caseKey, 'TC-7')
    assert.equal(buildSupportContext({ ...base, pathname: '/DP/testcases/tc/9' }).context.records.caseKey, 'TC-9')
  })

  it('drops a token in the page URL', () => {
    const { context, lines } = buildSupportContext({ ...base, pathname: '/DP/testruns/tr/TR-12?token=abc' })
    assert.equal(context.route.path, '/DP/testruns/tr/TR-12')
    assert.ok(!JSON.stringify({ context, lines }).includes('abc'))
  })

  it('includes the recorded errors and failed calls as lines', () => {
    recordError('Could not save')
    recordFailedCall({ method: 'post', input: '/api/x?token=t', status: 500, requestId: 'aaaabbbbcccc' })
    const { context, lines } = buildSupportContext({ ...base, pathname: '/DP/dashboard' })
    assert.equal(context.errors.length, 1)
    assert.equal(context.failedCalls[0].path, '/api/x')
    assert.ok(lines.some((l) => l.id === 'error-0' && l.value === 'Could not save'))
    assert.ok(lines.some((l) => l.id === 'call-0' && l.value === 'POST /api/x: 500 (request aaaabbbbcccc)'))
  })

  it('removing a line by id leaves it out of the rebuilt object', () => {
    recordError('one')
    recordError('two')
    const { context } = buildSupportContext({ ...base, pathname: '/DP/testruns/tr/TR-12/tc/TC-3' })
    const rebuilt = withoutLines(context, ['browser', 'run', 'error-0', 'project'])
    assert.equal(rebuilt.browser, null)
    assert.equal(rebuilt.records.runKey, undefined)
    assert.equal(rebuilt.records.projectKey, undefined)
    assert.equal(rebuilt.records.projectId, undefined)
    assert.equal(rebuilt.records.caseKey, 'TC-3')
    assert.deepEqual(rebuilt.errors.map((e) => e.message), ['two'])
    const ids = contextLines(rebuilt).map((l) => l.id)
    assert.ok(!ids.includes('browser') && !ids.includes('run') && !ids.includes('project'))
    // The original is untouched.
    assert.ok(context.browser)
    assert.equal(context.errors.length, 2)
  })
})
