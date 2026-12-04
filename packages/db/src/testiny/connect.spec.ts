/**
 * Connect against a stub Testiny server on localhost (WI-141): the user, the organisation and each project with
 * its case count. Nothing calls a real Testiny.
 * Run from packages/db: pnpm test:testiny
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, describe, it } from 'node:test'
import { connectTestiny, listTestinyFolders, projectFilterFor, TestinyError } from './connect'

const KEY = 'tny_connect_spec_key'
const BLOCKED_KEY = 'tny_connect_spec_blocked'
const fixture = (name: string) => readFileSync(new URL(`./__fixtures__/${name}`, import.meta.url), 'utf8')
const CASE_COUNTS: Record<number, number> = { 1: 1234, 2: 50, 3: 0 }

/** WI-175: project 1's folder tree as Testiny sends it. */
const FOLDER_ROWS = [
  { id: 11, title: 'Sign-in', testcase_folder_parent_id: 0 },
  { id: 12, title: ' Passwords ', testcase_folder_parent_id: 11 },
  { id: 13, title: '', testcase_folder_parent_id: 12 },
  { id: 14, title: 'Moved here', testcase_folder_parent_id: 999 },
  { id: 15, title: 'No parent field' },
]

const seen: Array<{ path: string; key: string | undefined; body: Record<string, unknown> | null }> = []
let server: Server
let address = ''
let meBody = fixture('account-me.json')

/**
 * BUG-388: project-limited keys. Each is refused the unfiltered listing without `omitForbidden` (Testiny's
 * API_ACCESS_DENIED for the whole list) and differs in what else its Testiny answers.
 */
const LIMITED_KEYS = new Set(['tny_perm_key', 'tny_tenant_key', 'tny_scoped_key', 'tny_old_server_key', 'tny_perm_401_key', 'tny_perm_object_key', 'tny_no_total_key'])
const LIMITED_PROJECT = { id: 2, name: 'Limited Study', project_key: 'LS', is_archived: false }
const ROUTE_NOT_FOUND = { type: 'ApiError', code: 'API_ROUTE_NOT_FOUND', message: "Api route to 'GET' for '/permission/me/projects' not found" }
const denied = (id: number) => ({ type: 'ApiError', code: 'API_ACCESS_DENIED', message: `'Read' for entity 'project' ${id} is not allowed. Make sure the API key has access.` })
let denyCounts = false

function limitedAnswer(key: string, url: string, body: Record<string, unknown> | null, res: import('node:http').ServerResponse) {
  const send = (status: number, payload: unknown) => {
    res.statusCode = status
    res.end(JSON.stringify(payload))
  }
  if (url === '/api/v1/account/me') return send(200, { loggedIn: true, email: 'limited@example.com', apiLimits: { items: { read: 2 } } })
  if (url === '/api/v1/permission/me/projects') {
    if (key === 'tny_perm_key') return send(200, [{ permission: 'CAN_READ', projectId: 2 }, { permission: 'CAN_EDIT', projectId: 2 }, { permission: 'CAN_READ', projectId: 5 }])
    if (key === 'tny_tenant_key') return send(200, [{ permission: 'CAN_READ', projectId: 0 }])
    if (key === 'tny_perm_401_key') return send(401, { message: 'Unauthorized' })
    if (key === 'tny_perm_object_key') return send(200, {})
    if (key === 'tny_no_total_key') return send(200, [])
    return send(404, ROUTE_NOT_FOUND)
  }
  const filter = (body?.filter ?? {}) as { id?: number; project_key?: string; project_id?: number }
  const pagination = (body?.pagination ?? {}) as { offset?: number; limit?: number }
  if (url === '/api/v1/testcase/find') {
    if (denyCounts) return send(403, denied(filter.project_id ?? 0))
    return send(200, { data: [], meta: { totalCount: CASE_COUNTS[filter.project_id ?? -1] ?? 0 } })
  }
  if (url !== '/api/v1/project/find') return send(404, {})
  if (filter.id !== undefined || filter.project_key !== undefined) {
    if (filter.id === 5) return send(403, denied(5))
    const hit = filter.id === 2 || filter.project_key?.toLowerCase() === 'ls'
    return send(200, { data: hit ? [LIMITED_PROJECT] : [], meta: { totalCount: hit ? 1 : 0 } })
  }
  if (body?.omitForbidden !== true || key === 'tny_old_server_key') return send(403, denied(1))
  // BUG-391: a listing that sends no total (Connect can't tell where a filtered list ends).
  if (key === 'tny_no_total_key') return send(200, { data: [LIMITED_PROJECT], meta: { offset: pagination.offset ?? 0, limit: 2 } })
  const offset = pagination.offset ?? 0
  if (key === 'tny_tenant_key') {
    const all = JSON.parse(fixture('projects.json')) as { data: unknown[] }
    return send(200, { data: all.data.slice(offset, offset + 2), meta: { offset, limit: 2, totalCount: all.data.length } })
  }
  // Testiny drops forbidden rows after paging: only the page at offset 2 holds the key's project.
  return send(200, { data: offset === 2 ? [LIMITED_PROJECT] : [], meta: { offset, limit: 2, count: offset === 2 ? 1 : 0, totalCount: 5 } })
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let data = ''
    req.on('data', (chunk) => (data += chunk))
    req.on('end', () => resolve(data))
  })
}

before(async () => {
  server = createServer(async (req, res) => {
    const text = await readBody(req)
    const body = text ? (JSON.parse(text) as Record<string, unknown>) : null
    const key = req.headers['x-api-key'] as string | undefined
    seen.push({ path: req.url ?? '', key, body })
    res.setHeader('content-type', 'application/json')
    if (key === BLOCKED_KEY) {
      // BUG-386: a proxy in front of Testiny answering with its own HTML page.
      res.statusCode = 403
      res.setHeader('content-type', 'text/html')
      return void res.end('<html><head><title>Request blocked</title></head><body>Your request was blocked.</body></html>')
    }
    if (LIMITED_KEYS.has(key ?? '')) return void limitedAnswer(key!, req.url ?? '', body, res)
    if (key !== KEY) {
      res.statusCode = 401
      res.end(JSON.stringify({ message: 'Unauthorized' }))
      return
    }
    if (req.url === '/api/v1/account/me') return void res.end(meBody)
    if (req.url === '/api/v1/permission/me/projects') {
      res.statusCode = 404
      return void res.end(JSON.stringify(ROUTE_NOT_FOUND))
    }
    if (req.url === '/api/v1/project/find') return void res.end(fixture('projects.json'))
    if (req.url === '/api/v1/testcase-folder/find') {
      // WI-175: project 1's folders, two to a page; 0 and a parent outside the project are top level.
      const all = (body?.filter as { project_id?: number })?.project_id === 1 ? FOLDER_ROWS : []
      const offset = Number((body?.pagination as { offset?: number } | undefined)?.offset ?? 0)
      return void res.end(JSON.stringify({ data: all.slice(offset, offset + 2), meta: { totalCount: all.length } }))
    }
    if (req.url === '/api/v1/testcase/find') {
      const projectId = (body?.filter as { project_id?: number })?.project_id ?? -1
      return void res.end(JSON.stringify({ data: [], meta: { totalCount: CASE_COUNTS[projectId] ?? 0 } }))
    }
    res.statusCode = 404
    res.end('{}')
  })
  await new Promise<void>((resolve) => server.listen(0, 'localhost', resolve))
  address = `http://localhost:${(server.address() as AddressInfo).port}/some/page`
})

after(() => new Promise<void>((resolve) => server.close(() => resolve())))

const env = { TESTINY_ALLOWED_HOSTS: 'localhost', TESTINY_ALLOW_HTTP_LOCALHOST: 'true', NODE_ENV: 'test' }

describe('connectTestiny', () => {
  it('answers the user, the organisation and each unarchived project with its case count', async () => {
    seen.length = 0
    const result = await connectTestiny({ address, apiKey: KEY }, { env, sleep: async () => {} })
    console.log(`connect result: ${JSON.stringify(result)}`)
    assert.deepEqual(result, {
      testinyUser: { email: 'qa.lead@example.com' },
      organisation: 'Example Trials Ltd',
      projects: [
        { id: 3, name: 'Device Diary', key: 'DD', caseCount: 0 },
        { id: 1, name: 'Sample Portal', key: 'SP', caseCount: 1234 },
      ],
    })
    // account/me is asked once, though the page size reads it too (task-03 rider).
    assert.equal(seen.filter((s) => s.path === '/api/v1/account/me').length, 1)
    // Every count read filters on project_id and asks for ids only.
    const counts = seen.filter((s) => s.path === '/api/v1/testcase/find')
    assert.equal(counts.length, 2)
    for (const c of counts) {
      assert.equal(typeof (c.body?.filter as { project_id?: unknown }).project_id, 'number')
      assert.equal(c.body?.idOnly, true)
      assert.equal(c.body?.includeTotalCount, true)
    }
    assert.ok(seen.every((s) => s.key === KEY && !s.path.includes(KEY)))
    assert.ok(!JSON.stringify(result).includes(KEY))
  })

  it("refuses a key Testiny doesn't accept, and one account/me reports as logged out", async () => {
    await assert.rejects(
      connectTestiny({ address, apiKey: 'wrong' }, { env, sleep: async () => {} }),
      (err: unknown) =>
        err instanceof TestinyError &&
        err.code === 'TESTINY_AUTH_FAILED' &&
        err.message === `Testiny didn't accept this API key (HTTP 401 on account/me: "Unauthorized").`,
    )
    meBody = JSON.stringify({ loggedIn: false, isApiKey: true, email: 'someone@example.com', tenant: { name: 'Secret Org' } })
    const logs: unknown[][] = []
    try {
      await assert.rejects(
        connectTestiny({ address, apiKey: KEY }, { env, sleep: async () => {}, logger: { warn: (...args: unknown[]) => void logs.push(args) } }),
        (err: unknown) =>
          err instanceof TestinyError &&
          err.code === 'TESTINY_AUTH_FAILED' &&
          err.message === "Testiny answered, but says this API key isn't signed in (account/me: loggedIn is false).",
      )
    } finally {
      meBody = fixture('account-me.json')
    }
    // One line, with loggedIn and isApiKey only: no email, no tenant, no key.
    assert.equal(logs.length, 1)
    assert.equal(logs[0]![0], 'testiny key not signed in')
    assert.deepEqual(Object.keys(logs[0]![1] as object).sort(), ['isApiKey', 'loggedIn', 'origin'])
    assert.ok(!JSON.stringify(logs).includes('someone@example.com'))
    assert.ok(!JSON.stringify(logs).includes('Secret Org'))
    assert.ok(!JSON.stringify(logs).includes(KEY))
  })

  it('says something other than Testiny refused the request for an HTML 403 (TESTINY_ACCESS_BLOCKED)', async () => {
    const logs: unknown[][] = []
    await assert.rejects(
      connectTestiny({ address, apiKey: BLOCKED_KEY }, { env, sleep: async () => {}, logger: { warn: (...args: unknown[]) => void logs.push(args) } }),
      (err: unknown) =>
        err instanceof TestinyError &&
        err.code === 'TESTINY_ACCESS_BLOCKED' &&
        err.upstreamStatus === 403 &&
        err.message.includes('(HTTP 403 on account/me, a page titled "Request blocked")') &&
        err.message.includes("so the API key wasn't checked"),
    )
    assert.equal(logs.length, 1)
    assert.ok(!JSON.stringify(logs).includes(BLOCKED_KEY))
  })

  it('lists a limited key from its own permissions, one id read each, no listing (BUG-388, step 1)', async () => {
    seen.length = 0
    const result = await connectTestiny({ address, apiKey: 'tny_perm_key' }, { env, sleep: async () => {} })
    assert.deepEqual(result.projects, [{ id: 2, name: 'Limited Study', key: 'LS', caseCount: 50 }])
    const finds = seen.filter((r) => r.path === '/api/v1/project/find')
    assert.deepEqual(finds.map((r) => (r.body?.filter as { id?: number }).id).sort(), [2, 5])
    assert.ok(finds.every((r) => r.body?.omitForbidden === undefined), "step 1's by-id finds don't carry the flag")
    console.log(`step 1 by-id body: ${JSON.stringify(finds[0]?.body)}`)
  })

  it('lists a tenant-wide key (projectId 0) with the omitForbidden listing (step 2)', async () => {
    seen.length = 0
    const result = await connectTestiny({ address, apiKey: 'tny_tenant_key' }, { env, sleep: async () => {} })
    assert.deepEqual(result.projects.map((p) => p.id), [3, 1])
    const finds = seen.filter((r) => r.path === '/api/v1/project/find')
    assert.ok(finds.every((r) => r.body?.omitForbidden === true && !(r.body?.filter as { id?: number } | undefined)?.id))
  })

  it('lists a scoped key whose first listing page is empty: the project from a later page (step 2)', async () => {
    seen.length = 0
    const result = await connectTestiny({ address, apiKey: 'tny_scoped_key' }, { env, sleep: async () => {} })
    assert.deepEqual(result.projects, [{ id: 2, name: 'Limited Study', key: 'LS', caseCount: 50 }])
    const listing = seen.filter((r) => r.path === '/api/v1/project/find')
    assert.deepEqual(listing.map((r) => (r.body?.pagination as { offset: number }).offset), [0, 2, 4])
    assert.ok(listing.every((r) => r.body?.omitForbidden === true && !('omitForbidden' in ((r.body?.filter as object) ?? {}))))
    console.log(`step 2 listing body: ${JSON.stringify(listing[0]?.body)}`)
  })

  it('asks for the project when Testiny lists nothing, and connects to the one typed in (step 3)', async () => {
    await assert.rejects(
      connectTestiny({ address, apiKey: 'tny_old_server_key' }, { env, sleep: async () => {} }),
      (err: unknown) =>
        err instanceof TestinyError &&
        err.code === 'TESTINY_PROJECT_REQUIRED' &&
        err.message === "This API key is limited to some Testiny projects, so Testiny won't list them. Enter the Testiny project's key or ID to connect to it.",
    )
    for (const project of ['2', 'LS', ' ls ']) {
      seen.length = 0
      const result = await connectTestiny({ address, apiKey: 'tny_old_server_key', project }, { env, sleep: async () => {} })
      assert.deepEqual(result.projects, [{ id: 2, name: 'Limited Study', key: 'LS', caseCount: 50 }])
      const finds = seen.filter((r) => r.path === '/api/v1/project/find')
      assert.equal(finds.length, 1, 'only the typed project is read')
      assert.deepEqual(finds[0]!.body?.filter, project.trim() === '2' ? { id: 2 } : { project_key: project.trim() })
    }
    await assert.rejects(
      connectTestiny({ address, apiKey: 'tny_old_server_key', project: '99' }, { env, sleep: async () => {} }),
      (err: unknown) =>
        err instanceof TestinyError && err.code === 'TESTINY_PROJECT_NOT_FOUND' && err.message === `This API key can't see a Testiny project with the key or ID "99".`,
    )
    denyCounts = true
    try {
      const result = await connectTestiny({ address, apiKey: 'tny_old_server_key', project: '2' }, { env, sleep: async () => {} })
      assert.equal(result.projects[0]!.caseCount, null)
    } finally {
      denyCounts = false
    }
  })

  it('a refused permissions read is thrown; one that is not a list goes on to the listing', async () => {
    await assert.rejects(
      connectTestiny({ address, apiKey: 'tny_perm_401_key' }, { env, sleep: async () => {} }),
      (err: unknown) => err instanceof TestinyError && err.code === 'TESTINY_AUTH_FAILED',
    )
    const result = await connectTestiny({ address, apiKey: 'tny_perm_object_key' }, { env, sleep: async () => {} })
    assert.deepEqual(result.projects.map((p) => p.id), [2])
  })

  it('an all-projects key lists with the flag, as before', async () => {
    seen.length = 0
    const result = await connectTestiny({ address, apiKey: KEY }, { env, sleep: async () => {} })
    assert.deepEqual(result.projects.map((p) => p.id), [3, 1])
    const listing = seen.filter((r) => r.path === '/api/v1/project/find')
    assert.equal(listing.length, 1)
    assert.equal(listing[0]!.body?.omitForbidden, true)
  })

  it('a listing with no total asks for the project (step 3), with the same message (BUG-391)', async () => {
    let caught: unknown
    await assert.rejects(
      connectTestiny({ address, apiKey: 'tny_no_total_key' }, { env, sleep: async () => {} }),
      (err: unknown) => {
        caught = err
        return (
          err instanceof TestinyError &&
          err.code === 'TESTINY_PROJECT_REQUIRED' &&
          err.message === "This API key is limited to some Testiny projects, so Testiny won't list them. Enter the Testiny project's key or ID to connect to it."
        )
      },
    )
    console.log(`no total: ${(caught as TestinyError).code}: ${(caught as TestinyError).message}`)
  })

  it('projectFilterFor: digits are an id, anything else a key', () => {
    assert.deepEqual(projectFilterFor('37'), { id: 37 })
    assert.deepEqual(projectFilterFor(' TRL '), { project_key: 'TRL' })
    assert.deepEqual(projectFilterFor('3a'), { project_key: '3a' })
  })

  it('checks the allowlist before calling anything', async () => {
    seen.length = 0
    await assert.rejects(
      connectTestiny({ address, apiKey: KEY }, { env: { TESTINY_ALLOWED_HOSTS: 'testiny.example.com' } }),
      (err: unknown) => err instanceof TestinyError && err.code === 'TESTINY_INVALID_ADDRESS',
    )
    await assert.rejects(
      connectTestiny({ address, apiKey: KEY }, { env: {} }),
      (err: unknown) => err instanceof TestinyError && err.code === 'TESTINY_DISABLED',
    )
    assert.equal(seen.length, 0)
  })
})

describe('listTestinyFolders (WI-175)', () => {
  it('lists every folder of the project with its parent, paging to the end; top level is null', async () => {
    seen.length = 0
    const lines: string[] = []
    const logger = { warn: (...args: unknown[]) => void lines.push(JSON.stringify(args)), info: (...args: unknown[]) => void lines.push(JSON.stringify(args)) }
    const result = await listTestinyFolders({ address, apiKey: KEY, testinyProjectId: 1 }, { env, sleep: async () => {}, logger })
    assert.deepEqual(result, {
      folders: [
        { id: 11, title: 'Sign-in', parentId: null },
        { id: 12, title: 'Passwords', parentId: 11 },
        { id: 13, title: 'Testiny folder 13', parentId: 12 },
        { id: 14, title: 'Moved here', parentId: null },
        { id: 15, title: 'No parent field', parentId: null },
      ],
    })
    const reads = seen.filter((s) => s.path === '/api/v1/testcase-folder/find')
    assert.equal(reads.length, 3, 'three pages of two')
    for (const r of reads) assert.equal((r.body?.filter as { project_id?: unknown }).project_id, 1)
    assert.ok(!lines.some((line) => line.includes(KEY)), 'the key is in no log line')
  })

  it('a refused key is TESTINY_AUTH_FAILED and the allowlist is checked first', async () => {
    await assert.rejects(
      listTestinyFolders({ address, apiKey: 'tny_wrong', testinyProjectId: 1 }, { env, sleep: async () => {} }),
      (err: unknown) => err instanceof TestinyError && err.code === 'TESTINY_AUTH_FAILED' && !err.message.includes('tny_wrong'),
    )
    seen.length = 0
    await assert.rejects(
      listTestinyFolders({ address, apiKey: KEY, testinyProjectId: 1 }, { env: { NODE_ENV: 'test' }, sleep: async () => {} }),
      (err: unknown) => err instanceof TestinyError && err.code === 'TESTINY_DISABLED',
    )
    assert.equal(seen.length, 0)
  })
})
