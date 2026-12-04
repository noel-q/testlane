/**
 * WI-141 task-03: the Testiny import job end to end, through the real drain, against a stub Testiny (an HTTP server
 * on localhost; never a real instance). 4 folders 3 deep, 600 cases (STEPS with real-shaped slate tables, every tenth
 * a TEXT case (59: 10050 is the STEPS case with 503 steps), one with 503 steps (WI-51: 3 past MAX_CASE_STEPS), one whose owner Testiny doesn't know), one 429, slices that yield, a crash that
 * re-sends half a page, a re-run of the whole import (and of one imported before Text cases were), a 401 mid-job, WI-175's selections, WI-176's
 * keys in a project with cases, BUG-430's one source per project, WI-177's options and field mapping, a second import refused and a held folder refused; WI-174's history phase (edits as
 * case versions, a re-run, the part left out, a resumed phase, a Testiny without the route). Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts).
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/testiny-import.db.spec.ts
 */

import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { MAX_CASE_STEPS } from '../src/import/limits'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

const KEY = 'tny_stub_key_9f8e7d6c5b4a'
const TESTINY_PROJECT = 77
const FOLDERS = [
  { id: 9001, title: 'Sign-in', testcase_folder_parent_id: 0, sort_index: -500 },
  { id: 9002, title: 'Passwords', testcase_folder_parent_id: 9001, sort_index: 0 },
  { id: 9003, title: 'Reset links', testcase_folder_parent_id: 9002, sort_index: 0 },
  { id: 9004, title: 'Checkout', testcase_folder_parent_id: 0, sort_index: -938246027330 },
]
const FIRST_CASE = 10001
const CASE_COUNT = 600
const OVER_CAP_CASE = 10050
const BAD_OWNER_CASE = 10077
const isText = (id: number) => id % 10 === 0 && id !== OVER_CAP_CASE
const folderOf = (id: number): number | null => (id % 5 === 0 ? null : FOLDERS[id % 4]!.id)

const slate = (...c: unknown[]) => JSON.stringify({ t: 'slate', v: 1, c })
const p = (text: string, marks: Record<string, boolean> = {}) => ({ t: 'p', children: [{ text, ...marks }] })
const stepsTable = (n: number) =>
  slate({
    t: 't',
    columns: 2,
    children: Array.from({ length: n }, (_, i) => ({ t: 'tr', rid: String(i), children: [{ t: 'td', children: [p(`Step ${i + 1}`)] }, { t: 'td', children: [p(`Result ${i + 1}`, { underlined: true })] }] })),
  })

function testinyCase(id: number) {
  const base = {
    id,
    project_id: TESTINY_PROJECT,
    title: `Stub case ${id}`,
    owner_user_id: id === BAD_OWNER_CASE ? 999 : 11,
    ...(id === BAD_OWNER_CASE ? {} : { $owner_name: 'Noel Quadri' }),
    priority: id % 4,
    testcase_type: id % 2 ? 'FUNCTIONAL' : 'Manual',
    precondition_text: slate(p('Signed in')),
    created_at: '2026-05-22T01:49:11.853Z',
    created_by: 11,
    modified_at: '2026-06-18T18:03:01.523Z',
    modified_by: 11,
    cf__summary: slate(p(`Summary of ${id}`)),
    cf__teamtestsuite: id % 3 ? '10.9' : '11.0',
    cf__isautomated: id % 7 === 0,
    cf__legacytag: `tag ${id % 3}`,
  }
  if (isText(id)) return { ...base, template: 'TEXT', content_text: null, steps_text: 'Read the page', expected_result_text: slate(p('No typos')) }
  return { ...base, template: 'STEPS', content_text: stepsTable(id === OVER_CAP_CASE ? MAX_CASE_STEPS + 3 : 2), steps_text: null }
}
const ALL_CASES = Array.from({ length: CASE_COUNT }, (_, i) => testinyCase(FIRST_CASE + i))

const FIELDS = {
  fields: [
    { table: 'testcases', name: 'priority', type: 'integer', is_builtin: true, options: { projectIds: [TESTINY_PROJECT] } },
    { table: 'testcases', name: 'testcase_type', type: 'string', is_builtin: true, options: { projectIds: [TESTINY_PROJECT] } },
    { table: 'testcases', name: 'summary', display_name: 'Summary', type: 'text', is_builtin: false, options: { projectIds: [TESTINY_PROJECT] } },
    { table: 'testcases', name: 'teamtestsuite', display_name: 'Team Test Suite', type: 'string', is_builtin: false, options: { projectIds: [TESTINY_PROJECT], fixedValues: [{ value: '10.9' }, { value: '11.0' }] } },
    { table: 'testcases', name: 'isautomated', display_name: 'Is Automated', type: 'boolean', is_builtin: false, options: { projectIds: [TESTINY_PROJECT] } },
    { table: 'testcases', name: 'other', display_name: 'Other project only', type: 'string', is_builtin: false, options: { projectIds: [12] } },
  ],
}

/** What the stub does; tests change it. */
const stub = {
  served429: 0,
  pending429: 1,
  /** The retry-after the stub's 429s send (BUG-364's test sends 60). */
  retryAfter429: '1',
  /** Runs after each case page is answered (BUG-364's test arms its 429s on one). */
  onCasePage: undefined as undefined | (() => void),
  /** Case pages served (keyset reads); after this many, 401 everything. */
  authFailAfterPages: Infinity,
  /** BUG-389: where users live: `user-profile/find` (a self-hosted Testiny Server), `user/find` (the CLI's route), or neither. */
  usersRoute: 'profile' as 'profile' | 'user' | 'none',
  /** BUG-389: `user-profile/find` answers 400 to a body with `includeDeleted`. */
  profileRejectsIncludeDeleted: false,
  /** BUG-389: `user-profile/find` drops the forbidden rows after paging: an empty first page, the row at offset 2000. */
  profileEmptyFirstPage: false,
  /** BUG-389: each users request (route and body). */
  usersRequests: [] as Array<{ url: string; body: Record<string, unknown> }>,
  /** BUG-373: `account/me` requests served. */
  meRequests: 0,
  /** BUG-386: after this many case pages, a proxy's HTML 403 for everything. */
  blockAfterPages: Infinity,
  /** BUG-388: after this many case pages, Testiny's API_ACCESS_DENIED for case reads. */
  deniedAfterPages: Infinity,
  casePages: 0,
  seenKeys: new Set<string | undefined>(),
  /** BUG-347: the next N requests answer 503; `always503` answers 503 to every request (Testiny gone). */
  pending503: 0,
  always503: false,
  served503: 0,
  watchJob: '' as string,
  messagesAt503: [] as string[],
  /** WI-148: case-to-folder mapping finds served, in all and per Testiny folder; `onMap` runs after each is answered. */
  mapRequests: 0,
  mapByFolder: {} as Record<string, number>,
  onMap: undefined as undefined | (() => void),
  /** BUG-347: page the folder list this many at a time (0: all at once); `onFolderPage` runs after each is answered. */
  folderPageSize: 0,
  onFolderPage: undefined as undefined | (() => void),
  /** WI-175: each `id in` read (how many IDs, and whether it was the folder map). */
  inRequests: [] as Array<{ ids: number; map: boolean; limit: number }>,
  /** BUG-430: the organisation `account/me` names (absent: none, as the stub always sent). */
  tenantId: undefined as undefined | number | string,
  /** WI-177: case fields `custom-field/all` lists after FIELDS (the WI-177 specs add Team Tag). */
  extraFields: [] as Array<Record<string, unknown>>,
  /** WI-186: Testiny work items, the cases linked to them (`wi_tc_values`), and the reads of each kind. */
  workItems: [] as Array<Record<string, unknown> & { id: number }>,
  workItemLinks: [] as Array<{ workitem_id: number; testcase_id: number }>,
  workItemMapReads: 0,
  workItemReads: 0,
  /** Review fix: runs with the case ids each `wi_tc_values` read names. */
  onWorkItemMap: undefined as undefined | ((caseIds: number[]) => void),
  /** WI-186 task-02: Testiny comments (each with its case mapping); `missing` answers the route with a 404. */
  comments: [] as Array<Record<string, unknown> & { id: number }>,
  commentsRoute: 'ok' as 'ok' | 'missing',
  commentReads: 0,
  /** WI-186 task-03: each case's Testiny `sort_index` (none by default, so Testiny's order is the id order). */
  sortIndexOf: undefined as undefined | ((id: number) => number),
  /** WI-186 task-04: user profiles besides user 11's (Testiny users who may not be in Testlane). */
  extraProfiles: [] as Array<{ id: number; user_id: number; email: string | null; first_name: string; last_name: string }>,
  /** WI-187: Testiny test plans, each plan's cases (Testiny id and the mapping's sort_index), and plan reads. */
  plans: [] as Array<Record<string, unknown> & { id: number }>,
  planCases: {} as Record<number, Array<{ id: number; sort_index?: number }>>,
  planReads: 0,
  /** WI-187 review: runs as each page of a plan's cases is answered, with its offset. */
  onPlanCasePage: undefined as undefined | ((offset: number) => void),
  /** WI-187 task-02: Testiny milestones; `missing` answers the route with a 404 (a Testiny plan without milestones). */
  milestones: [] as Array<Record<string, unknown> & { id: number }>,
  milestonesRoute: 'ok' as 'ok' | 'missing' | 'forbidden' | 'unauthorized',
  /** WI-174: a case's saved states, oldest first; unset (or undefined for a case) answers the case as its only state. */
  historyOf: undefined as undefined | ((id: number) => Array<Record<string, unknown>> | undefined),
  /** WI-174: history requests served, and the case ids answered 400. */
  historyRequests: 0,
  historyFails: new Set<number>(),
  /** Task-04 D1: the `maxSteps` of each history request. */
  historyMaxSteps: [] as number[],
  /** WI-174: answer every history request 404 (a Testiny without the route). */
  historyMissing: false,
  /** WI-174: cases Testiny answers 404 for (deleted since the case pages were read). */
  historyGone: new Set<number>(),
  /** WI-185: file bytes by blob entity id (`blob/raw/<id>/<key>/<name>`), ids answered 404, each download served, 503s. */
  blobs: {} as Record<number, Buffer>,
  refuseBlobs: new Set<number>(),
  /** N-BUG-46: blob ids Testiny answers 400 with a JSON ApiError (a file it won't serve for another reason). */
  badBlobs: new Set<number>(),
  /** N-BUG-56: the start's whole-project count reads (`idOnly`, limit 1, with a total). */
  countRequests: 0,
  /** N-BUG-46: after this many case pages, answer the next case-page read 400 (a refused `testcase/find`). */
  case400AfterPages: Infinity,
  downloads: [] as number[],
  download503: 0,
  /** Task-05 (review): runs after each file is served, with its blob id. */
  onDownload: undefined as undefined | ((id: number) => void),
}

/**
 * WI-174: the History tab's answer for one case, as Testiny Server v1.31 sends it (a recorded sample (not published)): full snapshots,
 * newest first, with valid_from/valid_to from each state's modified_at; at most `maxSteps` of them, the newest, as Testiny
 * caps the answer (task-04 D1).
 */
function historyAnswer(id: number, maxSteps: unknown): string {
  const current = ALL_CASES.find((c) => c.id === id)
  const states = stub.historyOf?.(id) ?? (current ? [current] : [])
  const values = states
    .map((state, i) => ({ ...state, $owner_name: undefined, valid_from: state.modified_at, valid_to: i + 1 < states.length ? states[i + 1]!.modified_at : null }))
    .reverse()
    .slice(0, typeof maxSteps === 'number' && maxSteps > 0 ? maxSteps : undefined)
  stub.historyMaxSteps.push(Number(maxSteps))
  return JSON.stringify({ data: [{ id, values }], to: '2026-11-13T03:38:40.390Z', maxSteps })
}

/** WI-186: a Jira Cloud and a Jira Server site, as `integration/all` lists them (shape from the CLI's names). */
const INTEGRATIONS = [
  { id: 1, type: 'JIRA_CLOUD', name: 'Stub Cloud', url: 'https://stub.atlassian.net' },
  { id: 2, type: 'JIRA_SERVER', name: 'Stub Server', url: 'https://jira.stub.example/jira/' },
]

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let data = ''
    req.on('data', (chunk) => (data += chunk))
    req.on('end', () => resolve(data))
  })
}

let server: Server
let address = ''

function answer(body: Record<string, unknown>): string {
  const filter = (body.filter ?? {}) as { id?: { op?: string; value?: number | number[] } | number; project_id?: number }
  const pagination = (body.pagination ?? {}) as { offset?: number; limit?: number }
  const map = body.map as { ids?: Array<{ testcase_folder_id?: number; testplan_id?: number }> } | undefined
  const planId = map?.ids?.[0]?.testplan_id
  if (map && planId !== undefined) {
    // WI-187: a plan's cases through the case ↔ plan mapping.
    stub.onPlanCasePage?.(pagination.offset ?? 0)
    const rows = (stub.planCases[planId] ?? []).map((c) => ({ id: c.id, testcase_testplan_values: { testcase_id: c.id, testplan_id: planId, sort_index: c.sort_index ?? 0 } }))
    const page = rows.slice(pagination.offset ?? 0, (pagination.offset ?? 0) + (pagination.limit ?? 2000))
    return JSON.stringify({ data: page, meta: { totalCount: rows.length } })
  }
  // WI-175: `id in` reads the chosen cases (never more than a page of IDs per request).
  const chosenIds = typeof filter.id === 'object' && filter.id?.op === 'in' && Array.isArray(filter.id.value) ? filter.id.value : null
  if (chosenIds) {
    stub.inRequests.push({ ids: chosenIds.length, map: Boolean(map), limit: pagination.limit ?? 2000 })
  }
  const chosen = chosenIds ? new Set(chosenIds) : null
  if (map) {
    const folderId = map.ids?.[0]?.testcase_folder_id
    stub.mapRequests += 1
    stub.mapByFolder[String(folderId)] = (stub.mapByFolder[String(folderId)] ?? 0) + 1
    stub.onMap?.()
    const rows = ALL_CASES.filter((c) => (folderId === undefined ? chosen?.has(c.id) && folderOf(c.id) !== null : folderOf(c.id) === folderId)).map((c) => ({
      id: c.id,
      testcase_folder_testcase_values: { testcase_folder_id: folderOf(c.id), testcase_id: c.id },
    }))
    const page = rows.slice(pagination.offset ?? 0, (pagination.offset ?? 0) + (pagination.limit ?? 2000))
    return JSON.stringify({ data: page, meta: { totalCount: rows.length } })
  }
  const after = typeof filter.id === 'object' && filter.id?.op === 'gt' ? Number(filter.id.value ?? 0) : 0
  const matching = chosen ? ALL_CASES.filter((c) => chosen.has(c.id)) : ALL_CASES.filter((c) => c.id > after)
  if (body.idOnly) return JSON.stringify({ data: matching.slice(0, 1).map((c) => ({ id: c.id })), meta: { totalCount: matching.length } })
  stub.casePages += 1
  stub.onCasePage?.()
  const sortIndexOf = stub.sortIndexOf
  const page = matching
    .slice(pagination.offset ?? 0, (pagination.offset ?? 0) + (pagination.limit ?? 2000))
    .map((c) => (sortIndexOf ? { ...c, sort_index: sortIndexOf(c.id) } : c))
  return JSON.stringify({ data: page, meta: body.includeTotalCount ? { totalCount: matching.length } : {} })
}

before(async () => {
  if (skip) return
  server = createServer(async (req, res) => {
    const text = await readBody(req)
    const body = text ? (JSON.parse(text) as Record<string, unknown>) : {}
    const key = req.headers['x-api-key'] as string | undefined
    stub.seenKeys.add(key)
    res.setHeader('content-type', 'application/json')
    if (key !== KEY || stub.casePages >= stub.authFailAfterPages) {
      res.statusCode = 401
      return void res.end(JSON.stringify({ message: 'Unauthorized' }))
    }
    const url = req.url ?? ''
    if (stub.casePages >= stub.blockAfterPages) {
      res.statusCode = 403
      res.setHeader('content-type', 'text/html')
      return void res.end('<html><head><title>Request blocked</title></head><body>Blocked by policy</body></html>')
    }
    if (url === '/api/v1/testcase/find' && stub.casePages >= stub.deniedAfterPages) {
      res.statusCode = 403
      return void res.end(JSON.stringify({ type: 'ApiError', code: 'API_ACCESS_DENIED', message: "'Read' for entity 'testcase' 10250 is not allowed. Make sure the key has access." }))
    }
    if (stub.always503 || stub.pending503 > 0) {
      if (!stub.always503) stub.pending503 -= 1
      stub.served503 += 1
      // BUG-347: what the job's progress line says while Testiny is failing a request.
      if (stub.watchJob) {
        const [watched] = await rows<{ message: string }>("SELECT JSON_UNQUOTE(JSON_EXTRACT(progress_payload, '$.message')) AS message FROM bulk_jobs WHERE id = ?", [stub.watchJob])
        stub.messagesAt503.push(watched?.message ?? '')
      }
      res.statusCode = 503
      return void res.end(JSON.stringify({ message: 'Service unavailable' }))
    }
    // WI-185: a file's bytes (Riley's sample 1: GET /api/v1/blob/raw/<blob entity id>/<blob key or 0>/<file name>).
    const blob = /^\/api\/v1\/blob\/raw\/(\d+)\/([0-9a-f]{32}|0)\/[^/?]+$/.exec(url)
    if (blob && req.method === 'GET') {
      if (stub.download503 > 0) {
        stub.download503 -= 1
        res.statusCode = 503
        return void res.end(JSON.stringify({ message: 'Service unavailable' }))
      }
      const id = Number(blob[1])
      stub.downloads.push(id)
      stub.onDownload?.(id)
      if (stub.badBlobs.has(id)) {
        res.statusCode = 400
        return void res.end(JSON.stringify({ type: 'ApiError', code: 'API_VALIDATION_ERROR', message: 'Invalid blob request' }))
      }
      const bytes = stub.blobs[id]
      if (!bytes || stub.refuseBlobs.has(id)) {
        res.statusCode = 404
        return void res.end(JSON.stringify({ type: 'ApiError', code: 'NOT_FOUND', message: 'Blob not found' }))
      }
      res.setHeader('content-type', 'application/octet-stream')
      return void res.end(bytes)
    }
    if (url === '/api/v1/account/me') stub.meRequests += 1
    if (url === '/api/v1/account/me') {
      const tenant = stub.tenantId === undefined ? {} : { tenant: { id: stub.tenantId, name: 'Stub Org' } }
      return void res.end(JSON.stringify({ loggedIn: true, email: 'stub@example.com', ...tenant, apiLimits: { items: { read: 2000, write: 1000 } } }))
    }
    if (url === '/api/v1/project/find') return void res.end(JSON.stringify({ data: [{ id: TESTINY_PROJECT, name: 'Stub Project' }], meta: {} }))
    if (url === '/api/v1/custom-field/all') return void res.end(JSON.stringify({ fields: [...FIELDS.fields, ...stub.extraFields] }))
    if (url === '/api/v1/user/find' || url === '/api/v1/user-profile/find') {
      stub.usersRequests.push({ url, body })
      const denied = { type: 'ApiError', code: 'API_ACCESS_DENIED', message: "'Read' for entity 'user' 11 is not allowed." }
      const notFound = (route: string) => ({ type: 'ApiError', code: 'API_ROUTE_NOT_FOUND', message: `Api route to 'POST' for '${route}' not found` })
      if (stub.usersRoute === 'none') {
        res.statusCode = 403
        return void res.end(JSON.stringify(denied))
      }
      if (url === '/api/v1/user/find') {
        if (stub.usersRoute === 'profile') {
          res.statusCode = 404
          return void res.end(JSON.stringify(notFound('/user/find')))
        }
        return void res.end(JSON.stringify({ data: [{ id: 11, email: 'noel.quadri@example.com', first_name: 'Noel', last_name: 'Quadri' }], meta: { totalCount: 1 } }))
      }
      if (stub.usersRoute === 'user') {
        res.statusCode = 404
        return void res.end(JSON.stringify(notFound('/user-profile/find')))
      }
      if (stub.profileRejectsIncludeDeleted && body.includeDeleted !== undefined) {
        res.statusCode = 400
        return void res.end(JSON.stringify({ type: 'ApiError', code: 'API_VALIDATION_ERROR', message: 'Unknown property includeDeleted' }))
      }
      const profile = { id: 7001, user_id: 11, email: 'noel.quadri@example.com', first_name: 'Noel', last_name: 'Quadri' }
      if (stub.profileEmptyFirstPage) {
        const offset = Number((body.pagination as { offset?: number } | undefined)?.offset ?? 0)
        if (offset === 0) return void res.end(JSON.stringify({ data: [], meta: { limit: 2000, count: 0, totalCount: 2001 } }))
        return void res.end(JSON.stringify({ data: offset === 2000 ? [profile] : [], meta: { limit: 2000, count: offset === 2000 ? 1 : 0 } }))
      }
      return void res.end(JSON.stringify({ data: [profile, ...stub.extraProfiles], meta: { totalCount: 1 + stub.extraProfiles.length } }))
    }
    if (url.startsWith('/api/v1/integration/all')) return void res.end(JSON.stringify(INTEGRATIONS))
    if (url === '/api/v1/workitem/find') {
      const pagination = (body.pagination ?? {}) as { offset?: number; limit?: number }
      const map = body.map as { ids?: Array<{ testcase_id?: number }> } | undefined
      let data: unknown[]
      if (map) {
        stub.workItemMapReads += 1
        stub.onWorkItemMap?.((map.ids ?? []).map((i) => i.testcase_id as number))
        const caseIds = new Set((map.ids ?? []).map((i) => i.testcase_id))
        data = stub.workItemLinks
          .filter((l) => caseIds.has(l.testcase_id))
          .map((l) => ({ ...stub.workItems.find((w) => w.id === l.workitem_id), wi_tc_values: l }))
      } else {
        stub.workItemReads += 1
        const wanted = ((body.filter as { id?: { value?: number[] } } | undefined)?.id?.value ?? []) as number[]
        data = stub.workItems.filter((w) => wanted.includes(w.id))
      }
      const offset = pagination.offset ?? 0
      return void res.end(JSON.stringify({ data: data.slice(offset, offset + (pagination.limit ?? 2000)), meta: { totalCount: data.length } }))
    }
    if (url === '/api/v1/comment/find') {
      if (stub.commentsRoute === 'missing') {
        res.statusCode = 404
        return void res.end(JSON.stringify({ type: 'ApiError', code: 'API_ROUTE_NOT_FOUND', message: "Api route to 'POST' for '/comment/find' not found" }))
      }
      stub.commentReads += 1
      const caseIds = new Set(((body.map as { ids?: Array<{ testcase_id?: number }> } | undefined)?.ids ?? []).map((i) => i.testcase_id))
      const data = stub.comments.filter((c) => caseIds.has((c.comment_testcase_values as { testcase_id?: number } | undefined)?.testcase_id))
      return void res.end(JSON.stringify({ data, meta: { totalCount: data.length } }))
    }
    if (url === '/api/v1/milestone/find') {
      if (stub.milestonesRoute === 'missing') {
        res.statusCode = 404
        return void res.end(JSON.stringify({ type: 'ApiError', code: 'API_ROUTE_NOT_FOUND', message: "Api route to 'POST' for '/milestone/find' not found" }))
      }
      // Task-05: a Testiny without milestones (Business+) may refuse with a JSON 403; a 401 is a refused key.
      if (stub.milestonesRoute === 'forbidden' || stub.milestonesRoute === 'unauthorized') {
        res.statusCode = stub.milestonesRoute === 'forbidden' ? 403 : 401
        res.setHeader('content-type', 'application/json')
        return void res.end(JSON.stringify({ type: 'ApiError', code: 'FORBIDDEN', message: 'Milestones are not part of your plan' }))
      }
      return void res.end(JSON.stringify({ data: stub.milestones, meta: { totalCount: stub.milestones.length } }))
    }
    if (url === '/api/v1/testplan/find') {
      stub.planReads += 1
      const filter = (body.filter ?? {}) as { id?: { op?: string; value?: number } }
      const after = filter.id?.op === 'gt' ? Number(filter.id.value) : 0
      const pagination = (body.pagination ?? {}) as { offset?: number; limit?: number }
      const matching = stub.plans.filter((p) => p.id > after).sort((a, b) => a.id - b.id)
      const offset = pagination.offset ?? 0
      return void res.end(JSON.stringify({ data: matching.slice(offset, offset + (pagination.limit ?? 2000)), meta: { totalCount: matching.length } }))
    }
    if (url === '/api/v1/testcase-folder/find') {
      const offset = Number((body.pagination as { offset?: number } | undefined)?.offset ?? 0)
      const data = stub.folderPageSize > 0 ? FOLDERS.slice(offset, offset + stub.folderPageSize) : FOLDERS
      stub.onFolderPage?.()
      return void res.end(JSON.stringify({ data, meta: { totalCount: FOLDERS.length } }))
    }
    if (url === '/api/v1/testcase/find') {
      // One 429 on the first case page read, with retry-after (the client waits, then retries).
      if (!body.map && body.idOnly && body.includeTotalCount && (body.pagination as { limit?: number } | undefined)?.limit === 1) stub.countRequests += 1
      if (!body.map && !body.idOnly && stub.casePages >= stub.case400AfterPages) {
        res.statusCode = 400
        return void res.end(JSON.stringify({ type: 'ApiError', code: 'API_VALIDATION_ERROR', message: 'Invalid filter' }))
      }
      if (!body.map && !body.idOnly && stub.pending429 > 0) {
        stub.pending429 -= 1
        stub.served429 += 1
        res.statusCode = 429
        res.setHeader('retry-after', stub.retryAfter429)
        return void res.end(JSON.stringify({ message: 'Too many requests' }))
      }
      return void res.end(answer(body))
    }
    if (url === '/api/v1/history/entity/testcase') {
      stub.historyRequests += 1
      if (stub.historyMissing) {
        res.statusCode = 404
        return void res.end(JSON.stringify({ type: 'ApiError', code: 'API_ROUTE_NOT_FOUND', message: "Api route to 'POST' for '/history/entity/testcase' not found" }))
      }
      if (stub.historyGone.has(Number(body.id))) {
        res.statusCode = 404
        return void res.end(JSON.stringify({ type: 'ApiError', code: 'API_ENTITY_NOT_FOUND', message: `testcase ${body.id} not found` }))
      }
      if (stub.historyFails.has(Number(body.id))) {
        res.statusCode = 400
        return void res.end(JSON.stringify({ type: 'ApiError', message: 'History not available' }))
      }
      return void res.end(historyAnswer(Number(body.id), body.maxSteps))
    }
    res.statusCode = 404
    res.end('{}')
  })
  await new Promise<void>((resolve) => server.listen(0, 'localhost', resolve))
  address = `http://localhost:${(server.address() as AddressInfo).port}`
})

after(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
  await pool?.end()
})

async function rows<T>(sql: string, params: unknown[]): Promise<T[]> {
  const [result] = (await pool!.query(sql, params)) as unknown as [T[]]
  return result
}

describe('the Testiny import job (WI-141, task-03)', { skip }, () => {
  const env = { ...process.env }
  const stamp = Date.now().toString(36)
  let svc: typeof import('./TestinyImportService')
  let start: typeof import('./TestinyImportStartService')
  let jobs: typeof import('./BulkJobService')
  let cases: typeof import('./TestCaseService')
  let projectId = ''
  let firstJobId = ''

  before(async () => {
    process.env.TESTINY_ALLOWED_HOSTS = 'localhost'
    process.env.TESTINY_ALLOW_HTTP_LOCALHOST = 'true'
    process.env.NODE_ENV = 'test'
    assert.ok(process.env.MAIL_SETTINGS_ENCRYPTION_KEY, 'the lane .env needs MAIL_SETTINGS_ENCRYPTION_KEY')
    svc = await import('./TestinyImportService')
    start = await import('./TestinyImportStartService')
    jobs = await import('./BulkJobService')
    cases = await import('./TestCaseService')
    svc.testinyImportLimits.clientDeps = { sleep: async () => {} }
    const { createProject } = await import('./ProjectService')
    projectId = (await createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug: `spec-testiny-${stamp}`, name: `Spec Testiny ${stamp}` })).id
  })

  after(() => {
    for (const k of ['TESTINY_ALLOWED_HOSTS', 'TESTINY_ALLOW_HTTP_LOCALHOST', 'NODE_ENV']) {
      if (env[k] === undefined) delete process.env[k]
      else process.env[k] = env[k]
    }
  })

  /** Drains until the job ends; returns how many drains continued it (slices that yielded). */
  async function drainUntilDone(jobId: string, between?: (drain: number) => Promise<void>): Promise<number> {
    let continued = 0
    for (let i = 0; i < 40; i++) {
      const result = await jobs.drainBulkJobs({ limit: 5 })
      continued += result.continued
      const [job] = await rows<{ status: string }>('SELECT status FROM bulk_jobs WHERE id = ?', [jobId])
      if (job!.status === 'succeeded' || job!.status === 'failed') return continued
      await between?.(i)
    }
    throw new Error('the job never finished')
  }

  it('starts, yields in slices, survives a 429 and a half-page crash, and writes every case once', async () => {
    svc.testinyImportLimits.sliceCases = 250
    const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
    firstJobId = started.jobId
    // BUG-373: count only the job's own account/me reads (Start asks once itself).
    stub.meRequests = 0

    // A second start while this one is queued: refused (assertNoOtherActiveImport).
    await assert.rejects(
      start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT }),
      (err: Error & { code?: string }) => err.code === 'JOB_IN_PROGRESS',
    )

    const continued = await drainUntilDone(started.jobId, async (drain) => {
      if (drain !== 0) return
      // Between slices: the job's folders are held (a delete answers JOB_IN_PROGRESS).
      const [held] = await rows<{ id: string }>("SELECT id FROM folders WHERE project_id = ? AND external_id = '9001'", [projectId])
      await assert.rejects(
        cases.recycleFolder({ actorId: SEED_ADMIN_ID, projectId, folderId: held!.id }),
        (err: Error & { code?: string }) => err.code === 'JOB_IN_PROGRESS',
      )
      // A crash that wrote half a page: rewind the cursor 125 cases, as if the last page were cut short.
      const [job] = await rows<{ progress_payload: { lastDoneId: number; processed: number } }>('SELECT progress_payload FROM bulk_jobs WHERE id = ?', [started.jobId])
      const progress = { ...job!.progress_payload, lastDoneId: job!.progress_payload.lastDoneId - 125, processed: job!.progress_payload.processed - 125 }
      await pool!.query('UPDATE bulk_jobs SET progress_payload = ? WHERE id = ?', [JSON.stringify(progress), started.jobId])
    })

    const [job] = await rows<{ status: string; attempts: number; progress_payload: Record<string, unknown>; last_error: string | null }>(
      'SELECT status, attempts, progress_payload, last_error FROM bulk_jobs WHERE id = ?',
      [started.jobId],
    )
    const progress = job!.progress_payload as { created: number; updated: number; existing: number; errorCount: number; warningCount: number; total: number; processed: number }
    console.log(`first import: ${JSON.stringify({ status: job!.status, attempts: job!.attempts, continued, served429: stub.served429, created: progress.created, updated: progress.updated, existing: progress.existing, errors: progress.errorCount, warnings: progress.warningCount, processed: progress.processed, total: progress.total })}`)
    assert.equal(job!.status, 'succeeded', job!.last_error ?? '')
    assert.ok(continued >= 1, 'the job yields at least once')
    assert.equal(job!.attempts, 1, 'a slice that yields gives its attempt back')
    assert.equal(stub.served429, 1)
    assert.equal(progress.created, 600)
    assert.equal(progress.errorCount, 0)
    assert.equal(progress.warningCount, 2, 'a re-sent half page counts its warnings once')
    assert.equal(progress.total, 600)
    // BUG-373: one account/me for the whole import, however many slices it took.
    console.log(`account/me during the job: ${stub.meRequests} over ${continued + 1} slices`)
    assert.ok(continued + 1 >= 3, 'several slices')
    assert.equal(stub.meRequests, 1)
    assert.equal((progress as unknown as { pageSize?: number }).pageSize, 250, 'the page size is kept in the progress')

    const imported = await rows<{ n: number; refs_ok: number; testiny: number }>(
      "SELECT COUNT(*) AS n, SUM(case_ref = CONCAT('TC-', external_id)) AS refs_ok, SUM(external_source = 'testiny') AS testiny FROM test_cases WHERE project_id = ?",
      [projectId],
    )
    console.log(`cases: ${JSON.stringify(imported[0])}`)
    assert.equal(Number(imported[0]!.n), 600)
    assert.equal(Number(imported[0]!.refs_ok), 600)
    assert.equal(Number(imported[0]!.testiny), 600)
    const dupes = await rows('SELECT external_id, COUNT(*) AS n FROM test_cases WHERE project_id = ? GROUP BY external_id HAVING COUNT(*) > 1', [projectId])
    assert.deepEqual(dupes, [])
  })

  it('builds the folder tree, files each case, and writes steps, owner, automation status and fields', async () => {
    const tree = await rows<{ external_id: string; name: string; parent_external: string | null; external_source: string; position: number }>(
      `SELECT f.external_id, f.name, p.external_id AS parent_external, f.external_source, f.position
         FROM folders f LEFT JOIN folders p ON p.id = f.parent_id WHERE f.project_id = ? ORDER BY f.external_id`,
      [projectId],
    )
    console.log(`folders: ${JSON.stringify(tree)}`)
    assert.deepEqual(tree.map((f) => [f.external_id, f.name, f.parent_external, f.external_source]), [
      ['9001', 'Sign-in', null, 'testiny'],
      ['9002', 'Passwords', '9001', 'testiny'],
      ['9003', 'Reset links', '9002', 'testiny'],
      ['9004', 'Checkout', null, 'testiny'],
    ])
    // Siblings by Testiny's sort_index (Checkout first), written as ranks, not the int-overflowing index.
    assert.deepEqual(tree.filter((f) => f.parent_external === null).map((f) => [f.external_id, f.position]), [['9001', 1], ['9004', 0]])
    // The dialog's result screen lists the created folders by path, paired with createdFolderIds.
    const [job] = await rows<{ progress_payload: { foldersCreated: string[]; createdFolderIds: string[] } }>('SELECT progress_payload FROM bulk_jobs WHERE id = ?', [firstJobId])
    assert.deepEqual([...job!.progress_payload.foldersCreated].sort(), ['Checkout', 'Sign-in', 'Sign-in / Passwords', 'Sign-in / Passwords / Reset links'])
    assert.equal(job!.progress_payload.createdFolderIds.length, 4)

    const filed = await rows<{ external_id: string; folder: string | null }>(
      'SELECT c.external_id, f.external_id AS folder FROM test_cases c LEFT JOIN folders f ON f.id = c.folder_id WHERE c.project_id = ?',
      [projectId],
    )
    for (const c of filed) assert.equal(c.folder === null ? null : Number(c.folder), folderOf(Number(c.external_id)), `case ${c.external_id}`)

    const steps = await rows<{ external_id: string; n: number }>(
      "SELECT c.external_id, COUNT(s.id) AS n FROM test_cases c JOIN test_case_steps s ON s.test_case_id = c.id WHERE c.project_id = ? AND c.external_id IN ('10001', ?) GROUP BY c.external_id",
      [projectId, String(OVER_CAP_CASE)],
    )
    assert.deepEqual(Object.fromEntries(steps.map((s) => [s.external_id, Number(s.n)])), { '10001': 2, [String(OVER_CAP_CASE)]: MAX_CASE_STEPS })

    // WI-135: a TEXT case is a Text case with both bodies and no step rows, never steps and never skipped.
    const templates = await rows<{ template: string; n: number }>('SELECT template, COUNT(*) AS n FROM test_cases WHERE project_id = ? GROUP BY template ORDER BY template', [projectId])
    assert.deepEqual(templates.map((t) => [t.template, Number(t.n)]), [['steps', 541], ['text', 59]])
    const [text] = await rows<{ steps_text: string; expected_result_text: string; step_rows: number }>(
      "SELECT c.steps_text, c.expected_result_text, (SELECT COUNT(*) FROM test_case_steps s WHERE s.test_case_id = c.id) AS step_rows FROM test_cases c WHERE c.project_id = ? AND c.external_id = '10010'",
      [projectId],
    )
    console.log(`text case 10010: ${JSON.stringify(text)}`)
    assert.deepEqual({ ...text, step_rows: Number(text!.step_rows) }, { steps_text: 'Read the page', expected_result_text: 'No typos', step_rows: 0 })

    const owner = await rows<{ assigned_to: string | null; automation_status: string; created_by: string | null }>("SELECT assigned_to, automation_status, created_by FROM test_cases WHERE project_id = ? AND external_id IN ('10003', '10007') ORDER BY external_id", [projectId])
    assert.equal(owner[0]!.assigned_to, SEED_ADMIN_ID, 'owner 11 matched to the Testlane user by email')
    // BUG-389: through user-profile/find (the stub's user/find is a 404, as on a self-hosted Testiny Server): profile id 7001, user_id 11.
    assert.equal(owner[0]!.created_by, SEED_ADMIN_ID, 'author 11 is Created by')
    // cf__isautomated is id % 7 === 0 in the stub: 10003 (7 × 1429) is automated, 10007 isn't (D16).
    assert.deepEqual(owner.map((o) => o.automation_status), ['automated', 'manual'])

    const fields = await rows<{ name: string }>(
      'SELECT d.name FROM custom_field_definitions d JOIN custom_field_project_assignments a ON a.field_id = d.id WHERE a.project_id = ? ORDER BY d.name',
      [projectId],
    )
    const names = fields.map((f) => f.name)
    assert.ok(names.includes('Team Test Suite') && names.includes('Testiny Type'), names.join(', '))
    // N-BUG-48, N-BUG-53: no "Summary (Testiny)" field (Testiny's Summary is the case's own) and no second "Type".
    assert.ok(!names.includes('Summary (Testiny)') && !names.includes('Type'), names.join(', '))
    const [summarised] = await rows<{ description: string | null }>("SELECT description FROM test_cases WHERE project_id = ? AND external_id = '10003'", [projectId])
    assert.equal(summarised!.description, 'Summary of 10003')
    assert.ok(!names.includes('Other project only'), 'a field of another Testiny project is left out')
  })

  it('leaves an Import history report: created count, the over-cap and bad-owner warnings, no skipped Text cases', async () => {
    const [report] = await rows<{ id: string; outcome: string; created_count: number; error_row_count: number; source_row_count: number }>(
      'SELECT id, outcome, created_count, error_row_count, source_row_count FROM import_reports WHERE job_id = ?',
      [firstJobId],
    )
    console.log(`report: ${JSON.stringify(report)}`)
    // Its only rows are the two warnings: Completed with warnings, not Partial (Riley, decision 1, 2026-11-02).
    assert.equal(report!.outcome, 'completed_with_warnings')
    assert.equal(report!.created_count, 600)
    assert.equal(report!.source_row_count, 600)
    const messages = await rows<{ message: string }>('SELECT message FROM import_report_errors WHERE report_id = ?', [report!.id])
    const text = messages.map((m) => m.message).join('\n')
    assert.doesNotMatch(text, /Skipped/)
    assert.equal(messages.length, 2, 'only the two warning rows')
    assert.match(text, new RegExp(`It had ${MAX_CASE_STEPS + 3} steps`))
    assert.match(text, /Its owner \(Testiny user 999\) wasn't found/)
  })

  it('wipes the API key at the end, and the job as the browser reads it never holds it', async () => {
    const [wiped] = await rows<{ key: string | null }>("SELECT JSON_EXTRACT(payload, '$.apiKeyCiphertext') AS `key` FROM bulk_jobs WHERE id = ?", [firstJobId])
    assert.equal(wiped!.key, null)
    const view = JSON.stringify(await jobs.getBulkJob(firstJobId, SEED_ADMIN_ID))
    assert.ok(!view.includes('apiKey') && !view.includes(KEY))
  })

  it('a re-run of the whole import updates every case, adds none, and duplicates nothing', async () => {
    svc.testinyImportLimits.sliceCases = 2_000
    const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
    await drainUntilDone(started.jobId)
    const [job] = await rows<{ status: string; progress_payload: { created: number; updated: number; existing: number } }>('SELECT status, progress_payload FROM bulk_jobs WHERE id = ?', [started.jobId])
    console.log(`re-run: ${JSON.stringify({ status: job!.status, ...job!.progress_payload, createdCaseIds: undefined, errors: undefined, folderIdByPath: undefined })}`)
    assert.equal(job!.status, 'succeeded')
    assert.equal(job!.progress_payload.created, 0)
    assert.equal(job!.progress_payload.updated + job!.progress_payload.existing, 600)
    const [count] = await rows<{ n: number }>('SELECT COUNT(*) AS n FROM test_cases WHERE project_id = ?', [projectId])
    assert.equal(Number(count!.n), 600)
    // Updated cases count as written; its only rows are warnings, so not failed and not partial.
    const [report] = await rows<{ outcome: string; created_count: number }>('SELECT outcome, created_count FROM import_reports WHERE job_id = ?', [started.jobId])
    assert.deepEqual({ ...report }, { outcome: 'completed_with_warnings', created_count: 0 })
    const dupes = await rows('SELECT external_id, COUNT(*) AS n FROM folders WHERE project_id = ? GROUP BY external_id HAVING COUNT(*) > 1', [projectId])
    assert.deepEqual(dupes, [])
  })

  it('a re-run of a project imported before Text cases were adds them, with the same TC refs', async () => {
    // The Text fallback left Text cases out: take them out of the database as if they had never been written.
    await pool!.query("DELETE FROM test_cases WHERE project_id = ? AND template = 'text'", [projectId])
    const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
    await drainUntilDone(started.jobId)
    const [job] = await rows<{ status: string; progress_payload: { created: number; updated: number; existing: number } }>('SELECT status, progress_payload FROM bulk_jobs WHERE id = ?', [started.jobId])
    assert.equal(job!.status, 'succeeded')
    assert.equal(job!.progress_payload.created, 59)
    assert.equal(job!.progress_payload.updated + job!.progress_payload.existing, 541)
    const added = await rows<{ case_ref: string; external_id: string }>("SELECT case_ref, external_id FROM test_cases WHERE project_id = ? AND template = 'text'", [projectId])
    assert.equal(added.length, 59)
    for (const c of added) assert.equal(c.case_ref, `TC-${c.external_id}`)
  })

  it('a re-run with one failed case and the rest written ends Partial', async () => {
    // A case in the Recycle Bin is left alone with a RECYCLED item error (ImportBulkService): one forced error.
    const [one] = await rows<{ id: string }>("SELECT id FROM test_cases WHERE project_id = ? AND external_id = '10002'", [projectId])
    await cases.recycleCase({ actorId: SEED_ADMIN_ID, projectId, caseId: one!.id })
    const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
    await drainUntilDone(started.jobId)
    const [job] = await rows<{ progress_payload: { errorCount: number; warningCount: number; message: string } }>('SELECT progress_payload FROM bulk_jobs WHERE id = ?', [started.jobId])
    const [report] = await rows<{ outcome: string }>('SELECT outcome FROM import_reports WHERE job_id = ?', [started.jobId])
    console.log(`one error: ${JSON.stringify({ errorCount: job!.progress_payload.errorCount, warningCount: job!.progress_payload.warningCount, message: job!.progress_payload.message, outcome: report!.outcome })}`)
    assert.equal(job!.progress_payload.errorCount, 1)
    assert.equal(report!.outcome, 'partial')
    assert.match(job!.progress_payload.message, /some cases need attention/)
  })

  it('BUG-349: Import history counts error rows only, and stores the warnings and updated cases of each import', async () => {
    // The project's four imports so far: the first (warnings only), the full re-run, the Text re-run, the one-error re-run.
    const reports = await rows<{ job_id: string; outcome: string; created_count: number; updated_count: number; error_row_count: number; warning_count: number; raw_error_count: number }>(
      'SELECT job_id, outcome, created_count, updated_count, error_row_count, warning_count, raw_error_count FROM import_reports WHERE project_id = ? ORDER BY created_at, id',
      [projectId],
    )
    const progressOf = async (jobId: string) =>
      (await rows<{ p: { created: number; updated: number; errorCount: number; warningCount: number } }>('SELECT progress_payload p FROM bulk_jobs WHERE id = ?', [jobId]))[0]!.p
    const seen = []
    for (const report of reports) {
      const p = await progressOf(report.job_id)
      seen.push({ ...report, job_id: undefined, progress: { created: p.created, updated: p.updated, errorCount: p.errorCount, warningCount: p.warningCount } })
      assert.equal(report.warning_count, p.warningCount, 'warnings = the job\'s own total')
      assert.equal(report.updated_count, p.updated, 'updated = the job\'s updated count')
      assert.equal(report.created_count, p.created)
      assert.equal(report.error_row_count, p.errorCount, 'need attention = failed rows only')
    }
    console.log(`BUG-349 reports: ${JSON.stringify(seen)}`)
    assert.equal(reports.length, 4)
    const [first, rerun, , oneError] = reports
    // Warnings only: Completed with warnings, Need attention 0, both warnings counted.
    assert.deepEqual([first!.outcome, first!.error_row_count, first!.warning_count, first!.raw_error_count], ['completed_with_warnings', 0, 2, 2])
    // The re-run: 0 created and its updated count.
    assert.equal(rerun!.created_count, 0)
    assert.ok(rerun!.updated_count > 0, 'a re-run shows its updated cases')
    // One failed case and warnings: Need attention 1, warnings counted apart.
    assert.deepEqual([oneError!.outcome, oneError!.error_row_count, oneError!.warning_count], ['partial', 1, 2])
  })

  it('reads the outcome from the counts: errors, then warnings', () => {
    assert.equal(svc.testinyImportOutcome(0, 0, 5), 'success')
    assert.equal(svc.testinyImportOutcome(0, 3, 5), 'completed_with_warnings')
    assert.equal(svc.testinyImportOutcome(1, 0, 2), 'partial')
    assert.equal(svc.testinyImportOutcome(1, 3, 2), 'partial')
    assert.equal(svc.testinyImportOutcome(2, 0, 0), 'failed')
  })

  // WI-176 replaced "a project holding other cases is refused with PROJECT_NOT_EMPTY": any project may be the target,
  // and a key another case holds is a warning (the WI-176 specs at the end of this file).

  it('a 401 mid-job fails for good, wipes the key and writes a failed report', async () => {
    const { createProject } = await import('./ProjectService')
    const target = (await createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug: `spec-testiny-401-${stamp}`, name: `Spec Testiny 401 ${stamp}` })).id
    svc.testinyImportLimits.sliceCases = 250
    stub.casePages = 0
    const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
    stub.authFailAfterPages = 1
    await drainUntilDone(started.jobId)
    stub.authFailAfterPages = Infinity
    const [job] = await rows<{ status: string; last_error: string; key: string | null }>(
      "SELECT status, last_error, JSON_EXTRACT(payload, '$.apiKeyCiphertext') AS `key` FROM bulk_jobs WHERE id = ?",
      [started.jobId],
    )
    console.log(`401: ${JSON.stringify(job)}`)
    assert.equal(job!.status, 'failed')
    assert.equal(job!.last_error, svc.TESTINY_KEY_REFUSED_MESSAGE)
    assert.equal(job!.key, null)
    assert.ok(!job!.last_error.includes(KEY))
    const [report] = await rows<{ outcome: string; created_count: number }>('SELECT outcome, created_count FROM import_reports WHERE job_id = ?', [started.jobId])
    assert.equal(report!.outcome, 'failed')
    assert.ok(report!.created_count > 0, 'what it wrote before the 401 is in the report')
  })
  it('an HTML 403 mid-job ends it with the access-blocked message and wipes the key (BUG-386)', async () => {
    const target = await newProject('blocked')
    svc.testinyImportLimits.sliceCases = 250
    stub.casePages = 0
    const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
    stub.blockAfterPages = 1
    try {
      await drainUntilDone(started.jobId)
    } finally {
      stub.blockAfterPages = Infinity
    }
    const [job] = await rows<{ status: string; last_error: string; key: string | null }>(
      "SELECT status, last_error, JSON_EXTRACT(payload, '$.apiKeyCiphertext') AS `key` FROM bulk_jobs WHERE id = ?",
      [started.jobId],
    )
    console.log(`403 HTML: ${JSON.stringify(job)}`)
    assert.equal(job!.status, 'failed')
    assert.equal(job!.last_error, svc.TESTINY_ACCESS_BLOCKED_JOB_MESSAGE(403))
    assert.notEqual(job!.last_error, svc.TESTINY_KEY_REFUSED_MESSAGE)
    assert.equal(job!.key, null)
    assert.ok(!job!.last_error.includes(KEY))
  })

  it("an API_ACCESS_DENIED on a case page ends it with the can't-read message, not \"may have expired\" (BUG-388)", async () => {
    const target = await newProject('denied')
    svc.testinyImportLimits.sliceCases = 250
    stub.casePages = 0
    const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
    stub.deniedAfterPages = 1
    try {
      await drainUntilDone(started.jobId)
    } finally {
      stub.deniedAfterPages = Infinity
    }
    const [job] = await rows<{ status: string; last_error: string; key: string | null }>(
      "SELECT status, last_error, JSON_EXTRACT(payload, '$.apiKeyCiphertext') AS `key` FROM bulk_jobs WHERE id = ?",
      [started.jobId],
    )
    console.log(`API_ACCESS_DENIED: ${JSON.stringify(job)}`)
    assert.equal(job!.status, 'failed')
    assert.equal(job!.last_error, "This API key can't read Testiny testcase 10250, so the import stopped. Start it again with a key that can read it.")
    assert.equal(job!.key, null)
  })

  it('N-BUG-46: a 400 on a case page fails the job with the route, page, filter and phase in last_error, never the key', async () => {
    const target = await newProject('case-400')
    svc.testinyImportLimits.sliceCases = 250
    stub.casePages = 0
    const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
    stub.case400AfterPages = 1
    try {
      await drainUntilDone(started.jobId)
    } finally {
      stub.case400AfterPages = Infinity
    }
    const [job] = await rows<{ status: string; attempts: number; last_error: string }>('SELECT status, attempts, last_error FROM bulk_jobs WHERE id = ?', [started.jobId])
    console.log(`N-BUG-46 case 400: ${JSON.stringify(job)}`)
    assert.equal(job!.status, 'failed')
    assert.equal(job!.attempts, 3, 'a 4xx keeps the drain\'s three attempts, as before')
    assert.match(
      job!.last_error,
      /^Testiny answered HTTP 400 on testcase\/find \(offset 0, limit 250, project_id \d+, id > \d+\): .*Invalid filter.* \(phase: cases, after 250 cases\)$/,
    )
    assert.ok(!job!.last_error.includes(KEY))
  })

  /** BUG-389: one import with the users stub set as given; returns case 10003's owner, author and Testiny Owner text. */
  async function importWithUsers(tag: string, setup: () => void): Promise<{ status: string; assignedTo: string | null; createdBy: string | null; testinyOwner: string | null; requests: Array<{ url: string; body: Record<string, unknown> }> }> {
    const target = await newProject(tag)
    svc.testinyImportLimits.sliceCases = 2000
    stub.casePages = 0
    setup()
    stub.usersRequests = []
    try {
      const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
      await drainUntilDone(started.jobId)
      const [job] = await rows<{ status: string }>('SELECT status FROM bulk_jobs WHERE id = ?', [started.jobId])
      const [c] = await rows<{ assigned_to: string | null; created_by: string | null; owner_text: string | null }>(
        `SELECT c.assigned_to, c.created_by,
                (SELECT v.value_text FROM case_custom_field_values v JOIN custom_field_definitions d ON d.id = v.field_id
                  WHERE v.case_id = c.id AND d.name = 'Testiny Owner' LIMIT 1) AS owner_text
           FROM test_cases c WHERE c.project_id = ? AND c.external_id = '10003'`,
        [target],
      )
      return { status: job!.status, assignedTo: c!.assigned_to, createdBy: c!.created_by, testinyOwner: c!.owner_text, requests: [...stub.usersRequests] }
    } finally {
      stub.usersRoute = 'profile'
      stub.profileRejectsIncludeDeleted = false
      stub.profileEmptyFirstPage = false
    }
  }

  it('BUG-389: reads users from user-profile/find with omitForbidden and includeDeleted, keyed by user_id', async () => {
    const r = await importWithUsers('users-profile', () => {})
    console.log(`users profile: ${JSON.stringify({ ...r, requests: r.requests.map((q) => [q.url, q.body]) })}`)
    assert.equal(r.status, 'succeeded')
    assert.equal(r.assignedTo, SEED_ADMIN_ID)
    assert.equal(r.createdBy, SEED_ADMIN_ID)
    assert.equal(r.requests.length, 1)
    assert.equal(r.requests[0]!.url, '/api/v1/user-profile/find')
    assert.equal(r.requests[0]!.body.omitForbidden, true)
    assert.equal(r.requests[0]!.body.includeDeleted, true)
    assert.equal((r.requests[0]!.body.filter as object | undefined) === undefined || !('omitForbidden' in (r.requests[0]!.body.filter as object)), true)
  })

  it('BUG-389: a Testiny that rejects includeDeleted is asked once more without it, and the owner still matches', async () => {
    const r = await importWithUsers('users-400', () => {
      stub.profileRejectsIncludeDeleted = true
    })
    console.log(`users 400 retry: ${JSON.stringify(r.requests.map((q) => [q.url, q.body]))}`)
    assert.equal(r.status, 'succeeded')
    assert.equal(r.requests.length, 2)
    assert.equal(r.requests[0]!.body.includeDeleted, true)
    assert.equal(r.requests[1]!.body.includeDeleted, undefined)
    assert.equal(r.requests[1]!.body.omitForbidden, true)
    assert.equal(r.assignedTo, SEED_ADMIN_ID)
  })

  it('BUG-389: a Testiny with the CLI\'s user/find (no user-profile route) matches the same way', async () => {
    const r = await importWithUsers('users-user', () => {
      stub.usersRoute = 'user'
    })
    assert.equal(r.status, 'succeeded')
    assert.deepEqual(r.requests.map((q) => q.url), ['/api/v1/user-profile/find', '/api/v1/user/find'])
    assert.equal(r.assignedTo, SEED_ADMIN_ID)
    assert.equal(r.createdBy, SEED_ADMIN_ID)
  })

  it('BUG-389: users that cannot be read leave owners as names, and the import completes', async () => {
    const r = await importWithUsers('users-none', () => {
      stub.usersRoute = 'none'
    })
    console.log(`users none: ${JSON.stringify({ status: r.status, assignedTo: r.assignedTo, testinyOwner: r.testinyOwner })}`)
    assert.equal(r.status, 'succeeded')
    assert.equal(r.assignedTo, null)
    assert.equal(r.testinyOwner, 'Noel Quadri')
  })

  it('BUG-389: a first page Testiny emptied after paging still finds the profile at offset 2000', async () => {
    const r = await importWithUsers('users-empty-first', () => {
      stub.profileEmptyFirstPage = true
    })
    const offsets = r.requests.map((q) => (q.body.pagination as { offset: number }).offset)
    console.log(`users empty first page: offsets ${JSON.stringify(offsets)}`)
    assert.equal(r.status, 'succeeded')
    assert.deepEqual(offsets, [0, 2000])
    assert.equal(r.assignedTo, SEED_ADMIN_ID)
  })

  /** Slices a 600-case import at 250 a slice yields with no outage (set by the BUG-346 test). */
  let baselineContinued = -1

  /** A fresh project for one import. */
  async function newProject(tag: string): Promise<string> {
    const { createProject } = await import('./ProjectService')
    return (await createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug: `spec-testiny-${tag}-${stamp}`, name: `Spec Testiny ${tag} ${stamp}` })).id
  }

  /** The job's progress and its import_created_cases count. */
  async function idsState(jobId: string): Promise<{ hasIds: boolean; created: number; rows: number; bytes: number }> {
    const [row] = await rows<{ p: { created: number; createdCaseIds?: unknown }; bytes: number; n: number }>(
      'SELECT progress_payload p, LENGTH(progress_payload) bytes, (SELECT COUNT(*) FROM import_created_cases WHERE job_id = ?) n FROM bulk_jobs WHERE id = ?',
      [jobId, jobId],
    )
    return { hasIds: Boolean(row!.p && 'createdCaseIds' in row!.p), created: row!.p?.created ?? 0, rows: Number(row!.n), bytes: Number(row!.bytes) }
  }

  /** Rolls back the import as the route does (table + old progress); returns the project's live cases. */
  async function rollBack(target: string, importId: string, jobId: string): Promise<{ ids: number; live: number }> {
    const [row] = await rows<{ p: { createdFolderIds?: string[]; createdFieldIds?: string[] } }>('SELECT progress_payload p FROM bulk_jobs WHERE id = ?', [jobId])
    const createdCaseIds = await jobs.importJobCreatedCaseIds(jobId, row!.p, target)
    const job = await jobs.enqueueBulkJob({
      projectId: target,
      actorId: SEED_ADMIN_ID,
      jobType: 'import_rollback',
      payload: { importId, scope: 'cases_and_folders', createdCaseIds, createdFolderIds: row!.p.createdFolderIds ?? [], createdFieldIds: row!.p.createdFieldIds ?? [] },
    })
    await drainUntilDone(job.id)
    const [live] = await rows<{ n: number }>('SELECT COUNT(*) AS n FROM test_cases WHERE project_id = ? AND recycled_at IS NULL', [target])
    return { ids: createdCaseIds.length, live: Number(live!.n) }
  }

  it('BUG-346: keeps no created ids in its progress after any page; import_created_cases has them all and rolls back', async () => {
    const target = await newProject('ids')
    svc.testinyImportLimits.sliceCases = 250
    const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
    const afterPages: Array<{ hasIds: boolean; created: number; rows: number; bytes: number }> = []
    // Slices of 250 = one page each: the hook runs after every page.
    baselineContinued = await drainUntilDone(started.jobId, async () => void afterPages.push(await idsState(started.jobId)))
    const end = await idsState(started.jobId)
    console.log(`BUG-346 testiny: ${JSON.stringify({ afterPages, end })}`)
    assert.ok(afterPages.length >= 2, 'checked between pages')
    for (const state of [...afterPages, end]) {
      assert.equal(state.hasIds, false, 'no createdCaseIds in the progress')
      assert.equal(state.rows, state.created, 'table rows = created')
    }
    assert.equal(end.created, 600)
    const result = await rollBack(target, started.importId, started.jobId)
    console.log(`BUG-346 testiny rollback: ${JSON.stringify(result)}`)
    assert.deepEqual(result, { ids: 600, live: 0 })
  })

  it('BUG-346: a job running at the deploy (ids still in its progress) moves them to the table and finishes with all 600', async () => {
    const target = await newProject('deploy')
    svc.testinyImportLimits.sliceCases = 250
    const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
    await drainUntilDone(started.jobId, async (drain) => {
      if (drain !== 0) return
      // As if the first slice ran on the old code: its ids in the progress, none in the table.
      const ids = (await rows<{ case_id: string }>('SELECT case_id FROM import_created_cases WHERE job_id = ?', [started.jobId])).map((r) => r.case_id)
      assert.equal(ids.length, 250)
      await pool!.query('DELETE FROM import_created_cases WHERE job_id = ?', [started.jobId])
      await pool!.query("UPDATE bulk_jobs SET progress_payload = JSON_SET(progress_payload, '$.createdCaseIds', CAST(? AS JSON)) WHERE id = ?", [JSON.stringify(ids), started.jobId])
    })
    const end = await idsState(started.jobId)
    console.log(`BUG-346 deploy: ${JSON.stringify(end)}`)
    assert.deepEqual({ hasIds: end.hasIds, created: end.created, rows: end.rows }, { hasIds: false, created: 600, rows: 600 })
  })
  it('BUG-348: a page a crash cut short counts every case it made as created, records them, and rolls back', async () => {
    const target = await newProject('cut')
    svc.testinyImportLimits.sliceCases = 250
    const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
    let afterCut: { cases: number; pending: unknown; status: string; attempts: number } | undefined
    await drainUntilDone(started.jobId, async (drain) => {
      // After slice 1 (page 1): the next page writes 100 of its cases, then the "crash" throws.
      if (drain === 0) svc.testinyImportLimits.cutPageAfter = 100
      if (drain === 1) {
        const [job] = await rows<{ status: string; attempts: number; p: { pendingPage?: { afterId: number; newExternalIds: string[] } } }>('SELECT status, attempts, progress_payload p FROM bulk_jobs WHERE id = ?', [started.jobId])
        const [n] = await rows<{ n: number }>('SELECT COUNT(*) AS n FROM test_cases WHERE project_id = ?', [target])
        afterCut = { cases: Number(n!.n), pending: job!.p.pendingPage && { afterId: job!.p.pendingPage.afterId, newExternalIds: job!.p.pendingPage.newExternalIds.length }, status: job!.status, attempts: job!.attempts }
      }
    })
    assert.equal(svc.testinyImportLimits.cutPageAfter, undefined, 'the knob fired')
    const [job] = await rows<{ status: string; attempts: number; p: { created: number; updated: number; existing: number; pendingPage?: unknown } }>('SELECT status, attempts, progress_payload p FROM bulk_jobs WHERE id = ?', [started.jobId])
    const [tableRows] = await rows<{ n: number }>('SELECT COUNT(*) AS n FROM import_created_cases WHERE job_id = ?', [started.jobId])
    console.log(`BUG-348 cut: ${JSON.stringify({ afterCut, status: job!.status, attempts: job!.attempts, created: job!.p.created, updated: job!.p.updated, existing: job!.p.existing, pendingPage: job!.p.pendingPage ?? null, tableRows: Number(tableRows!.n) })}`)
    assert.deepEqual(afterCut, { cases: 350, pending: { afterId: FIRST_CASE + 249, newExternalIds: 250 }, status: 'queued', attempts: 1 }, 'the cut page wrote 100 cases and kept its note')
    assert.equal(job!.status, 'succeeded')
    assert.equal(job!.p.created, 600)
    assert.equal(job!.p.updated, 0)
    assert.equal(job!.p.existing, 0)
    assert.equal(job!.p.pendingPage, undefined, 'the last page save cleared the note')
    assert.equal(Number(tableRows!.n), 600)

    // A re-run of the same project: every case is held before each page is sent, so none counts as created (D2).
    const rerun = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
    await drainUntilDone(rerun.jobId)
    const [again] = await rows<{ p: { created: number; updated: number; existing: number } }>('SELECT progress_payload p FROM bulk_jobs WHERE id = ?', [rerun.jobId])
    console.log(`BUG-348 re-run: ${JSON.stringify({ created: again!.p.created, updated: again!.p.updated, existing: again!.p.existing })}`)
    assert.equal(again!.p.created, 0)
    assert.equal(again!.p.updated + again!.p.existing, 600)
    assert.equal(again!.p.updated, 600)

    const result = await rollBack(target, started.importId, started.jobId)
    console.log(`BUG-348 rollback: ${JSON.stringify(result)}`)
    assert.deepEqual(result, { ids: 600, live: 0 })
  })
  it('BUG-348: an import that fails for good on a cut page still rolls back the cases that page wrote', async () => {
    const target = await newProject('cut-fail')
    svc.testinyImportLimits.sliceCases = 250
    const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
    await drainUntilDone(started.jobId, async (drain) => {
      if (drain !== 0) return
      // After slice 1: the next page writes 100 cases and throws, on the job's last attempt (the claim makes it 3).
      svc.testinyImportLimits.cutPageAfter = 100
      await pool!.query('UPDATE bulk_jobs SET attempts = 2 WHERE id = ?', [started.jobId])
    })
    const [job] = await rows<{ status: string; attempts: number; p: { created: number; pendingPage?: { newExternalIds: string[] } } }>('SELECT status, attempts, progress_payload p FROM bulk_jobs WHERE id = ?', [started.jobId])
    const [cases] = await rows<{ n: number }>('SELECT COUNT(*) AS n FROM test_cases WHERE project_id = ?', [target])
    const [tableRows] = await rows<{ n: number }>('SELECT COUNT(*) AS n FROM import_created_cases WHERE job_id = ?', [started.jobId])
    const result = await rollBack(target, started.importId, started.jobId)
    console.log(`BUG-348 cut then failed: ${JSON.stringify({ status: job!.status, attempts: job!.attempts, created: job!.p.created, pendingNew: job!.p.pendingPage?.newExternalIds.length ?? 0, cases: Number(cases!.n), tableRows: Number(tableRows!.n), rollback: result })}`)
    assert.equal(svc.testinyImportLimits.cutPageAfter, undefined, 'the knob fired')
    assert.equal(job!.status, 'failed')
    assert.equal(job!.p.pendingPage?.newExternalIds.length, 250, 'the cut page\'s note stays on a job that failed for good')
    assert.equal(Number(cases!.n), 350, 'page 1 (250) and 100 of the cut page')
    assert.equal(Number(tableRows!.n), 250, 'only page 1 was recorded')
    assert.deepEqual(result, { ids: 350, live: 0 }, 'the rollback takes the cut page\'s cases too')
  })

  it('BUG-347: three Testiny outages hand the slice back without spending an attempt, and the import finishes', async () => {
    const target = await newProject('outage')
    svc.testinyImportLimits.sliceCases = 250
    stub.served503 = 0
    const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
    // The first outage hits the first slice's first requests (the fields phase); two more come between slices.
    stub.pending503 = 5
    let bursts = 1
    const duringOutage: Array<{ status: string; attempts: number; message: string; outageSince: boolean }> = []
    const continued = await drainUntilDone(started.jobId, async () => {
      const [job] = await rows<{ status: string; attempts: number; p: { message: string; outageSince?: number } }>('SELECT status, attempts, progress_payload p FROM bulk_jobs WHERE id = ?', [started.jobId])
      if (/isn't answering/.test(job!.p.message)) {
        duringOutage.push({ status: job!.status, attempts: job!.attempts, message: job!.p.message, outageSince: typeof job!.p.outageSince === 'number' })
        return
      }
      // Testiny answers 503 to the next 5 requests: more than the client's 3 retries, so the slice meets an outage.
      if (bursts < 3) {
        bursts += 1
        stub.pending503 = 5
      }
    })
    const [job] = await rows<{ status: string; attempts: number; last_error: string | null; p: { created: number; message: string; outageSince?: number } }>('SELECT status, attempts, last_error, progress_payload p FROM bulk_jobs WHERE id = ?', [started.jobId])
    const dupes = await rows('SELECT external_id FROM test_cases WHERE project_id = ? GROUP BY external_id HAVING COUNT(*) > 1', [target])
    console.log(`BUG-347 outages: ${JSON.stringify({ status: job!.status, attempts: job!.attempts, created: job!.p.created, continued, baselineContinued, served503: stub.served503, duringOutage, outageSinceLeft: job!.p.outageSince ?? null, message: job!.p.message })}`)
    assert.equal(job!.status, 'succeeded', job!.last_error ?? '')
    assert.equal(job!.attempts, 1, 'no outage spent an attempt')
    assert.equal(job!.p.created, 600)
    assert.deepEqual(dupes, [])
    assert.equal(stub.served503, 15)
    assert.ok(baselineContinued >= 0, 'the BUG-346 test ran first and gave the baseline')
    assert.ok(continued >= baselineContinued + 3, `continued ${continued} ≥ ${baselineContinued} + 3`)
    assert.equal(duringOutage.length, 3)
    for (const o of duringOutage) {
      assert.equal(o.status, 'queued')
      assert.equal(o.attempts, 0)
      assert.equal(o.outageSince, true)
      assert.match(o.message, /^Testiny isn't answering \(since \d\d:\d\d UTC\); the import carries on when it does\.$/)
    }
    assert.equal(job!.p.outageSince, undefined, 'cleared once the import moved on')
  })

  it('BUG-347: a Testiny that never comes back ends the import for good once the outage budget passes', async () => {
    const target = await newProject('gone')
    const budget = svc.testinyImportLimits.outageBudgetMs
    svc.testinyImportLimits.outageBudgetMs = 2_000
    try {
      const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
      // Testiny goes away once the import is queued (the start itself asks Testiny first).
      stub.always503 = true
      const continued = await drainUntilDone(started.jobId, () => new Promise((resolve) => setTimeout(resolve, 300)))
      const [job] = await rows<{ status: string; attempts: number; last_error: string; key: string | null }>(
        "SELECT status, attempts, last_error, JSON_EXTRACT(payload, '$.apiKeyCiphertext') AS `key` FROM bulk_jobs WHERE id = ?",
        [started.jobId],
      )
      const [report] = await rows<{ outcome: string }>('SELECT outcome FROM import_reports WHERE job_id = ?', [started.jobId])
      console.log(`BUG-347 gone: ${JSON.stringify({ ...job, continued, report })}`)
      assert.equal(job!.status, 'failed')
      assert.equal(job!.last_error, `Testiny at ${address} has not answered for 2 seconds. Start the import again when it is back.`)
      assert.equal(job!.key, null, 'the key is wiped')
      assert.equal(report!.outcome, 'failed')
      assert.ok(continued >= 1, 'it yielded while the budget lasted')
    } finally {
      stub.always503 = false
      svc.testinyImportLimits.outageBudgetMs = budget
    }
  })
  it('BUG-564: an import the lease sweep fails for good gets a failed Import history entry with its created count', async () => {
    const target = await newProject('swept')
    svc.testinyImportLimits.sliceCases = 250
    const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
    // Slices until it has written cases, then the worker dies on its last attempt: still running, its lease long gone.
    for (let i = 0; i < 10 && (await idsState(started.jobId)).created === 0; i++) await jobs.drainBulkJobs({ limit: 5 })
    const { created } = await idsState(started.jobId)
    assert.ok(created > 0, 'it wrote cases before the crash')
    await pool!.query(
      "UPDATE bulk_jobs SET status = 'running', attempts = 3, locked_by = 'dead-worker', locked_at = NOW() - INTERVAL 11 MINUTE WHERE id = ?",
      [started.jobId],
    )
    await jobs.drainBulkJobs({ limit: 5 })
    const [job] = await rows<{ status: string; last_error: string }>('SELECT status, last_error FROM bulk_jobs WHERE id = ?', [started.jobId])
    assert.deepEqual(job, { status: 'failed', last_error: 'Lease expired while running' })
    const reports = await rows<{ outcome: string; created_count: number; import_session_id: string }>(
      'SELECT outcome, created_count, import_session_id FROM import_reports WHERE job_id = ?',
      [started.jobId],
    )
    console.log(`BUG-564 swept: ${JSON.stringify({ created, reports })}`)
    assert.equal(reports.length, 1)
    assert.equal(reports[0]!.outcome, 'failed')
    assert.equal(reports[0]!.created_count, created)
    assert.equal(reports[0]!.import_session_id, started.importId)
  })
  it('BUG-347: an outage longer than one round of retries keeps saying so in the progress line', async () => {
    const target = await newProject('long-outage')
    svc.testinyImportLimits.sliceCases = 250
    const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
    stub.watchJob = started.jobId
    stub.messagesAt503 = []
    let armed = false
    try {
      await drainUntilDone(started.jobId, async () => {
        // After slice 1: 9 failures in a row, two full rounds of the client's retries and one more.
        if (!armed) {
          armed = true
          stub.pending503 = 9
        }
      })
    } finally {
      stub.watchJob = ''
    }
    const [job] = await rows<{ status: string; attempts: number; p: { created: number } }>('SELECT status, attempts, progress_payload p FROM bulk_jobs WHERE id = ?', [started.jobId])
    console.log(`BUG-347 long outage: ${JSON.stringify({ status: job!.status, attempts: job!.attempts, created: job!.p.created, messagesAt503: stub.messagesAt503 })}`)
    assert.equal(job!.status, 'succeeded')
    assert.equal(job!.attempts, 1)
    assert.equal(stub.messagesAt503.length, 9)
    // Round 1 (4 failures) runs before anyone knows it's an outage; from round 2 on, the line says so.
    for (const message of stub.messagesAt503.slice(4)) assert.match(message, /^Testiny isn't answering \(since/)
  })
  /** Every imported case is filed in its Testiny folder (folderOf), as the first import's test checks. */
  async function assertFiled(target: string): Promise<void> {
    const filed = await rows<{ external_id: string; folder: string | null }>(
      'SELECT c.external_id, f.external_id AS folder FROM test_cases c LEFT JOIN folders f ON f.id = c.folder_id WHERE c.project_id = ?',
      [target],
    )
    assert.equal(filed.length, 600)
    for (const c of filed) assert.equal(c.folder === null ? null : Number(c.folder), folderOf(Number(c.external_id)), `case ${c.external_id}`)
  }

  it('WI-148: reads the case-to-folder map from Testiny in the first slice only, once per folder page', async () => {
    const target = await newProject('map-once')
    svc.testinyImportLimits.sliceCases = 250
    const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
    stub.mapRequests = 0
    stub.mapByFolder = {}
    const perSlice: number[] = []
    const chunksBetween: number[] = []
    let before = 0
    await drainUntilDone(started.jobId, async () => {
      perSlice.push(stub.mapRequests - before)
      before = stub.mapRequests
      // The map's own rows (WI-186's order rows, one per case page, are another kind).
      const [n] = await rows<{ n: number }>(
        "SELECT COUNT(*) AS n FROM bulk_job_chunks WHERE job_id = ? AND JSON_UNQUOTE(JSON_EXTRACT(payload, '$.kind')) = 'testiny-case-folder'",
        [started.jobId],
      )
      chunksBetween.push(Number(n!.n))
    })
    perSlice.push(stub.mapRequests - before)
    const [left] = await rows<{ n: number }>('SELECT COUNT(*) AS n FROM bulk_job_chunks WHERE job_id = ?', [started.jobId])
    console.log(`WI-148 map once: ${JSON.stringify({ perSlice, mapByFolder: stub.mapByFolder, chunksBetween, chunksAtEnd: Number(left!.n) })}`)
    // 4 folders, each one page of at most 250: 4 finds in slice 1, none in any later slice (the cases' and, WI-186,
    // the phases after them).
    assert.equal(perSlice[0], 4)
    assert.ok(perSlice.length >= 3 && perSlice.slice(1).every((n) => n === 0), JSON.stringify(perSlice))
    assert.deepEqual(stub.mapByFolder, { '9001': 1, '9002': 1, '9003': 1, '9004': 1 })
    assert.ok(chunksBetween.length >= 2 && chunksBetween.every((n) => n === 4), 'the map stays in the job\'s chunk rows between slices')
    assert.equal(Number(left!.n), 0, 'the chunk rows go when the job succeeds')
    await assertFiled(target)
  })

  it('WI-148: a stop during the mapping phase keeps the folders already read; the next slice reads only the rest', async () => {
    const target = await newProject('map-stop')
    svc.testinyImportLimits.sliceCases = 250
    const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
    stub.mapRequests = 0
    stub.mapByFolder = {}
    // The server starts stopping once the first folder's (only) page is answered (BUG-339's stop).
    stub.onMap = () => {
      stub.onMap = undefined
      jobs.requestBulkJobStop()
    }
    let afterStop: { phase: string; status: string; chunks: number; mapRequests: number } | undefined
    try {
      await drainUntilDone(started.jobId, async (drain) => {
        if (drain !== 0) return
        const [job] = await rows<{ status: string; phase: string }>("SELECT status, JSON_UNQUOTE(JSON_EXTRACT(progress_payload, '$.phase')) AS phase FROM bulk_jobs WHERE id = ?", [started.jobId])
        const [n] = await rows<{ n: number }>('SELECT COUNT(*) AS n FROM bulk_job_chunks WHERE job_id = ?', [started.jobId])
        afterStop = { phase: job!.phase, status: job!.status, chunks: Number(n!.n), mapRequests: stub.mapRequests }
        jobs.resetBulkJobStopForTests()
      })
    } finally {
      stub.onMap = undefined
      jobs.resetBulkJobStopForTests()
    }
    console.log(`WI-148 map stop: ${JSON.stringify({ afterStop, mapByFolder: stub.mapByFolder, mapRequests: stub.mapRequests })}`)
    assert.deepEqual(afterStop, { phase: 'mapping', status: 'queued', chunks: 1, mapRequests: 1 })
    assert.deepEqual(stub.mapByFolder, { '9001': 1, '9002': 1, '9003': 1, '9004': 1 }, 'no folder read twice')
    await assertFiled(target)
  })
  it('WI-148: a Testiny import that ended, succeeded or failed for good, keeps no chunk rows', async () => {
    const ended = await rows<{ status: string; n: number }>(
      `SELECT j.status, COUNT(*) AS n, SUM((SELECT COUNT(*) FROM bulk_job_chunks ch WHERE ch.job_id = j.id)) AS chunks
         FROM bulk_jobs j JOIN projects p ON p.id = j.project_id
        WHERE p.slug LIKE ? AND j.job_type = 'import_run' AND j.status IN ('succeeded', 'failed')
        GROUP BY j.status ORDER BY j.status`,
      [`spec-testiny%${stamp}`],
    )
    console.log(`WI-148 ended jobs: ${JSON.stringify(ended)}`)
    const byStatus = Object.fromEntries(ended.map((r) => [r.status, r as unknown as { n: number; chunks: number }]))
    // The 401 job read the whole map before its first case page, then failed for good.
    assert.ok(Number(byStatus.failed?.n) >= 2, 'the 401 and the never-back imports failed')
    assert.equal(Number(byStatus.failed?.chunks), 0)
    assert.equal(Number(byStatus.succeeded?.chunks), 0)
  })
  it('BUG-364: a run of 429s longer than the lease keeps the job leased, so a second drain takes nothing', async () => {
    const target = await newProject('lease')
    svc.testinyImportLimits.sliceCases = 250
    const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
    const deps = svc.testinyImportLimits.clientDeps
    stub.casePages = 0
    stub.served429 = 0
    // Once the first case page is answered, the next case-page read gets 12 × 429 with retry-after 60: 12 minutes.
    stub.onCasePage = () => {
      if (stub.casePages !== 1) return
      stub.onCasePage = undefined
      stub.pending429 = 12
      stub.retryAfter429 = '60'
    }
    let waits = 0
    let second: Awaited<ReturnType<typeof jobs.drainBulkJobs>> | undefined
    const lockAges: number[] = []
    // Each wait stands in for its minute: the job's lease is moved back 60 s. After the 12th, another drain runs.
    svc.testinyImportLimits.clientDeps = {
      sleep: async (ms) => {
        if (ms < 60_000) return
        waits += 1
        await pool!.query('UPDATE bulk_jobs SET locked_at = locked_at - INTERVAL 60 SECOND WHERE id = ?', [started.jobId])
        const [age] = await rows<{ s: number }>('SELECT TIMESTAMPDIFF(SECOND, locked_at, NOW()) AS s FROM bulk_jobs WHERE id = ?', [started.jobId])
        lockAges.push(Number(age!.s))
        if (waits === 12) second = await jobs.drainBulkJobs({ workerId: 'second-drain' })
      },
    }
    try {
      await drainUntilDone(started.jobId)
    } finally {
      svc.testinyImportLimits.clientDeps = deps
      stub.retryAfter429 = '1'
      stub.pending429 = 0
      stub.onCasePage = undefined
    }
    const [job] = await rows<{ status: string; attempts: number; p: { created: number; processed: number; total: number } }>('SELECT status, attempts, progress_payload p FROM bulk_jobs WHERE id = ?', [started.jobId])
    const dupes = await rows('SELECT external_id FROM test_cases WHERE project_id = ? GROUP BY external_id HAVING COUNT(*) > 1', [target])
    const [n] = await rows<{ n: number }>('SELECT COUNT(*) AS n FROM test_cases WHERE project_id = ?', [target])
    console.log(`BUG-364 lease: ${JSON.stringify({ waits, served429: stub.served429, lockAges, second, status: job!.status, attempts: job!.attempts, created: job!.p.created, processed: job!.p.processed, cases: Number(n!.n) })}`)
    assert.equal(waits, 12)
    assert.equal(stub.served429, 12)
    assert.ok(second, 'the second drain ran during the waits')
    assert.equal(second!.reclaimed, 0, 'the lease was never past')
    assert.equal(second!.claimed, 0)
    for (const age of lockAges) assert.ok(age <= 120, `lease ${age} s old after a wait`)
    assert.equal(job!.status, 'succeeded')
    assert.equal(job!.attempts, 1)
    assert.deepEqual(dupes, [])
    assert.equal(Number(n!.n), 600)
    assert.equal(job!.p.processed, 600)
  })

  it('BUG-364: a stop during a 429 wait ends the slice at once; the next drain finishes with no duplicate', async () => {
    const target = await newProject('wait-stop')
    svc.testinyImportLimits.sliceCases = 250
    const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
    const deps = svc.testinyImportLimits.clientDeps
    stub.casePages = 0
    stub.onCasePage = () => {
      if (stub.casePages !== 1) return
      stub.onCasePage = undefined
      stub.pending429 = 2
    }
    // The server starts stopping while the job waits out the first 429.
    svc.testinyImportLimits.clientDeps = { sleep: async () => void jobs.requestBulkJobStop() }
    let atStop: { status: string; attempts: number; lastDoneId: number; processed: number } | undefined
    let continued = 0
    try {
      for (let i = 0; i < 40; i++) {
        const result = await jobs.drainBulkJobs({ limit: 5 })
        continued += result.continued
        if (jobs.isBulkJobStopping()) {
          const [job] = await rows<{ status: string; attempts: number; p: { lastDoneId: number; processed: number } }>('SELECT status, attempts, progress_payload p FROM bulk_jobs WHERE id = ?', [started.jobId])
          atStop = { status: job!.status, attempts: job!.attempts, lastDoneId: job!.p.lastDoneId, processed: job!.p.processed }
          jobs.resetBulkJobStopForTests()
          svc.testinyImportLimits.clientDeps = deps
        }
        const [job] = await rows<{ status: string }>('SELECT status FROM bulk_jobs WHERE id = ?', [started.jobId])
        if (job!.status === 'succeeded' || job!.status === 'failed') break
      }
    } finally {
      jobs.resetBulkJobStopForTests()
      svc.testinyImportLimits.clientDeps = deps
      stub.pending429 = 0
      stub.onCasePage = undefined
    }
    const [job] = await rows<{ status: string; attempts: number; p: { created: number } }>('SELECT status, attempts, progress_payload p FROM bulk_jobs WHERE id = ?', [started.jobId])
    const dupes = await rows('SELECT external_id FROM test_cases WHERE project_id = ? GROUP BY external_id HAVING COUNT(*) > 1', [target])
    console.log(`BUG-364 stop at a wait: ${JSON.stringify({ atStop, continued, status: job!.status, attempts: job!.attempts, created: job!.p.created })}`)
    // Slice 1 committed page 1 (250, last id 10250) and yielded; slice 2 met the 429s and ended at the second wait.
    assert.deepEqual(atStop, { status: 'queued', attempts: 0, lastDoneId: FIRST_CASE + 249, processed: 250 })
    assert.equal(continued, baselineContinued + 1, 'the stop at the wait is one more yield than the plain import')
    assert.equal(job!.status, 'succeeded')
    assert.equal(job!.attempts, 1)
    assert.equal(job!.p.created, 600)
    assert.deepEqual(dupes, [])
  })
  /** The job's outage state as the database has it right now. */
  async function outageState(jobId: string): Promise<{ phase: string; outageSince: boolean; message: string }> {
    const [row] = await rows<{ p: { phase: string; outageSince?: number; message: string } }>('SELECT progress_payload p FROM bulk_jobs WHERE id = ?', [jobId])
    return { phase: row!.p.phase, outageSince: typeof row!.p.outageSince === 'number', message: row!.p.message }
  }

  it('BUG-347: an outage in the mapping phase is cleared by the next mapping page that comes back, before the phase ends', async () => {
    const target = await newProject('map-outage')
    svc.testinyImportLimits.sliceCases = 250
    const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
    stub.mapRequests = 0
    const seen: Array<Promise<{ phase: string; outageSince: boolean; message: string }>> = []
    // The first folder's mapping page answers; then 5 failures in a row: the slice yields in the mapping phase.
    // From the third mapping request on, record the job's state as the request arrives.
    stub.onMap = () => {
      if (stub.mapRequests === 1) stub.pending503 = 5
      if (stub.mapRequests >= 3) seen.push(outageState(started.jobId))
    }
    let atYield: { phase: string; outageSince: boolean; message: string } | undefined
    try {
      await drainUntilDone(started.jobId, async () => {
        if (!atYield) atYield = await outageState(started.jobId)
      })
    } finally {
      stub.onMap = undefined
    }
    const states = await Promise.all(seen)
    console.log(`BUG-347 mapping outage: ${JSON.stringify({ atYield, statesAtLaterMapRequests: states })}`)
    assert.deepEqual(atYield, { phase: 'mapping', outageSince: true, message: atYield!.message })
    assert.match(atYield!.message, /^Testiny isn't answering/)
    assert.ok(states.length >= 1)
    // The second folder's page came back (retried after the last 503): cleared and saved before the third request.
    for (const state of states) assert.deepEqual(state, { phase: 'mapping', outageSince: false, message: 'Reading which folder each case is in…' })
  })

  it('BUG-347: an outage in the folders phase is cleared by the next folder page that comes back, before the phase ends', async () => {
    const target = await newProject('folder-outage')
    svc.testinyImportLimits.sliceCases = 250
    const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
    stub.folderPageSize = 2
    let folderPages = 0
    const seen: Array<Promise<{ phase: string; outageSince: boolean; message: string }>> = []
    // The first folder page (2 of 4) answers; then 5 failures: the slice yields in the folders phase. The next slice
    // re-reads the list: its first page comes back after one more 503, and the state is recorded at its second page.
    // (A 503 never reaches this hook, so it counts answered pages.)
    stub.onFolderPage = () => {
      folderPages += 1
      if (folderPages === 1) stub.pending503 = 5
      if (folderPages >= 3) seen.push(outageState(started.jobId))
    }
    let atYield: { phase: string; outageSince: boolean; message: string } | undefined
    try {
      await drainUntilDone(started.jobId, async () => {
        if (!atYield) atYield = await outageState(started.jobId)
      })
    } finally {
      stub.onFolderPage = undefined
      stub.folderPageSize = 0
    }
    const states = await Promise.all(seen)
    const [job] = await rows<{ status: string; attempts: number }>('SELECT status, attempts FROM bulk_jobs WHERE id = ?', [started.jobId])
    console.log(`BUG-347 folders outage: ${JSON.stringify({ atYield, statesAtLaterFolderPages: states, folderPages, status: job!.status, attempts: job!.attempts })}`)
    assert.equal(atYield!.phase, 'folders')
    assert.equal(atYield!.outageSince, true)
    // Answered pages only (a 503 never reaches the hook): 1 = the first list's page 1; 2 = the re-read's page 1, after
    // one more 503; 3 = the re-read's page 2, still in the folders phase, which sees the outage already cleared.
    assert.equal(folderPages, 3)
    assert.deepEqual(states, [{ phase: 'folders', outageSince: false, message: 'Creating folders…' }])
    assert.equal(job!.status, 'succeeded')
    assert.equal(job!.attempts, 1)
  })
  it('BUG-347: when Testiny keeps limiting requests past the client\'s 20 waits, the line says so and the import carries on', async () => {
    const target = await newProject('limited')
    svc.testinyImportLimits.sliceCases = 250
    const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
    stub.casePages = 0
    stub.served429 = 0
    stub.pending429 = 0
    // Once the first case page is answered, the next case-page read gets 21 × 429: one more than the client waits for.
    stub.onCasePage = () => {
      if (stub.casePages !== 1) return
      stub.onCasePage = undefined
      stub.pending429 = 21
    }
    const messages: string[] = []
    try {
      await drainUntilDone(started.jobId, async () => {
        const [job] = await rows<{ status: string; attempts: number; message: string }>(
          "SELECT status, attempts, JSON_UNQUOTE(JSON_EXTRACT(progress_payload, '$.message')) AS message FROM bulk_jobs WHERE id = ?",
          [started.jobId],
        )
        if (/^Testiny (is|isn't)/.test(job!.message)) messages.push(`${job!.status} ${job!.attempts} ${job!.message}`)
      })
    } finally {
      stub.onCasePage = undefined
      stub.pending429 = 0
    }
    const [job] = await rows<{ status: string; attempts: number; p: { created: number } }>('SELECT status, attempts, progress_payload p FROM bulk_jobs WHERE id = ?', [started.jobId])
    console.log(`BUG-347 rate limited: ${JSON.stringify({ served429: stub.served429, messages, status: job!.status, attempts: job!.attempts, created: job!.p.created })}`)
    assert.equal(stub.served429, 21)
    assert.equal(messages.length, 1)
    assert.match(messages[0]!, /^queued 0 Testiny is limiting requests \(since \d\d:\d\d UTC\); the import carries on as soon as it can\.$/)
    assert.equal(job!.status, 'succeeded')
    assert.equal(job!.attempts, 1)
    assert.equal(job!.p.created, 600)
  })

  // ── WI-175: choose which cases to import ─────────────────────────────────────────────────────────────────────────

  /** The project's Testiny cases (external id → folder external id or null) and folders (external ids). */
  async function importedTree(target: string): Promise<{ cases: Map<number, string | null>; folders: string[] }> {
    const caseRows = await rows<{ external_id: string; folder: string | null }>(
      'SELECT c.external_id, f.external_id AS folder FROM test_cases c LEFT JOIN folders f ON f.id = c.folder_id WHERE c.project_id = ?',
      [target],
    )
    const folderRows = await rows<{ external_id: string }>('SELECT external_id FROM folders WHERE project_id = ? ORDER BY external_id', [target])
    return { cases: new Map(caseRows.map((r) => [Number(r.external_id), r.folder])), folders: folderRows.map((r) => r.external_id) }
  }

  it('WI-175: a chosen folder imports exactly its subtree; the folders made are it, its subfolders and its ancestors', async () => {
    const target = await newProject('sel-folder')
    svc.testinyImportLimits.sliceCases = 2_000
    stub.mapByFolder = {}
    stub.inRequests = []
    // Passwords (9002) holds Reset links (9003); Sign-in (9001) is only on its path; Checkout (9004) is outside.
    const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT, selection: { folderIds: [9002, 9002] } })
    await drainUntilDone(started.jobId)
    const expected = ALL_CASES.filter((c) => folderOf(c.id) === 9002 || folderOf(c.id) === 9003).map((c) => c.id)
    const [job] = await rows<{ status: string; p: { created: number; total: number; processed: number; errorCount: number } }>('SELECT status, progress_payload p FROM bulk_jobs WHERE id = ?', [started.jobId])
    const tree = await importedTree(target)
    const [audit] = await rows<{ metadata: { selection?: unknown } }>("SELECT metadata FROM audit_log WHERE project_id = ? AND action = 'import.testiny_started'", [target])
    console.log(`WI-175 folder: ${JSON.stringify({ status: job!.status, created: job!.p.created, total: job!.p.total, expected: expected.length, folders: tree.folders, mapByFolder: stub.mapByFolder, audit: audit!.metadata.selection })}`)
    assert.equal(job!.status, 'succeeded')
    assert.deepEqual([...tree.cases.keys()].sort((a, b) => a - b), expected)
    assert.deepEqual(tree.folders, ['9001', '9002', '9003'])
    for (const id of expected) assert.equal(tree.cases.get(id), String(folderOf(id)), `case ${id} is filed in its own folder`)
    assert.equal(job!.p.created, expected.length)
    assert.equal(job!.p.total, expected.length, 'total is the number of selected cases (D6)')
    assert.equal(job!.p.errorCount, 0)
    assert.deepEqual(Object.keys(stub.mapByFolder).sort(), ['9002', '9003'], 'only the chosen subtree is read whole, not the ancestor (D4)')
    assert.deepEqual(audit!.metadata.selection, { folderCount: 1, caseIdCount: 0 }, 'D7: counts, not the lists')
    for (const r of stub.inRequests) assert.ok(r.ids <= r.limit, `an id-in read of ${r.ids} IDs fits its page of ${r.limit}`)
  })

  it('WI-175: chosen case IDs import only those, each in its own Testiny folder path; an unfiled one lands in Unfiled', async () => {
    const target = await newProject('sel-ids')
    svc.testinyImportLimits.sliceCases = 2_000
    // 10002 is in Reset links (9003, under 9002, under 9001), 10003 in Checkout (9004), 10005 in no folder; 99999 isn't in Testiny.
    assert.deepEqual([folderOf(10002), folderOf(10003), folderOf(10005)], [9003, 9004, null])
    const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT, selection: { caseIds: [10005, 10003, 10002, 99999] } })
    await drainUntilDone(started.jobId)
    const [job] = await rows<{ status: string; p: { created: number; total: number; errorCount: number; errors: Array<{ message: string }> } }>('SELECT status, progress_payload p FROM bulk_jobs WHERE id = ?', [started.jobId])
    const tree = await importedTree(target)
    console.log(`WI-175 ids: ${JSON.stringify({ status: job!.status, created: job!.p.created, total: job!.p.total, cases: [...tree.cases], folders: tree.folders, errors: job!.p.errors.map((e) => e.message) })}`)
    assert.equal(job!.status, 'succeeded')
    assert.deepEqual(new Map([...tree.cases].sort((a, b) => a[0] - b[0])), new Map<number, string | null>([[10002, '9003'], [10003, '9004'], [10005, null]]))
    assert.deepEqual(tree.folders, ['9001', '9002', '9003', '9004'], "the chosen cases' folders and their ancestors, nothing else")
    assert.equal(job!.p.created, 3)
    assert.equal(job!.p.total, 4, 'D6: every chosen ID counts')
    assert.equal(job!.p.errorCount, 1)
    assert.match(job!.p.errors[0]!.message, /Testiny case 99999 wasn't found/)
  })

  it('WI-175: a selected import cut mid-page and resumed imports each selected case once', async () => {
    const target = await newProject('sel-cut')
    svc.testinyImportLimits.sliceCases = 250
    stub.inRequests = []
    // Sign-in's subtree (9001, 9002, 9003) and two Checkout cases by ID: more than one page of 250.
    const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT, selection: { folderIds: [9001], caseIds: [10003, 10007] } })
    await drainUntilDone(started.jobId, async (drain) => {
      // After slice 1 (page 1): the next page writes 100 of its cases, then the "crash" throws.
      if (drain === 0) svc.testinyImportLimits.cutPageAfter = 100
    })
    const expected = new Set([...ALL_CASES.filter((c) => [9001, 9002, 9003].includes(folderOf(c.id) ?? 0)).map((c) => c.id), 10003, 10007])
    const [job] = await rows<{ status: string; attempts: number; p: { created: number; updated: number; existing: number; total: number } }>('SELECT status, attempts, progress_payload p FROM bulk_jobs WHERE id = ?', [started.jobId])
    const tree = await importedTree(target)
    const dupes = await rows('SELECT external_id, COUNT(*) AS n FROM test_cases WHERE project_id = ? GROUP BY external_id HAVING COUNT(*) > 1', [target])
    const [recorded] = await rows<{ n: number }>('SELECT COUNT(*) AS n FROM import_created_cases WHERE job_id = ?', [started.jobId])
    console.log(`WI-175 cut: ${JSON.stringify({ status: job!.status, attempts: job!.attempts, created: job!.p.created, updated: job!.p.updated, existing: job!.p.existing, total: job!.p.total, expected: expected.size, cases: tree.cases.size, recorded: Number(recorded!.n), inRequests: stub.inRequests.length })}`)
    assert.ok(expected.size > 250, 'more than one page')
    assert.equal(svc.testinyImportLimits.cutPageAfter, undefined, 'the knob fired')
    assert.equal(job!.status, 'succeeded')
    assert.deepEqual(dupes, [])
    assert.deepEqual([...tree.cases.keys()].sort((a, b) => a - b), [...expected].sort((a, b) => a - b))
    assert.equal(job!.p.created, expected.size, 'the cut page counts each case it made once')
    assert.equal(Number(recorded!.n), expected.size)
    assert.equal(job!.p.total, expected.size)
    for (const r of stub.inRequests) assert.ok(r.ids <= r.limit, `an id-in read of ${r.ids} IDs fits its page of ${r.limit}`)
  })

  // ── WI-176: import into a project that already has cases; BUG-430: one Testiny source per project ───────────────

  /** Native cases holding TC-<n> for each n given (the project's key counter is set just below each). */
  async function nativeCases(target: string, refs: number[]): Promise<string[]> {
    const ids: string[] = []
    for (const n of refs) {
      await pool!.query(
        "INSERT INTO ref_counters (project_id, entity_type, next_value) VALUES (?, 'case', ?) ON DUPLICATE KEY UPDATE next_value = VALUES(next_value)",
        [target, n],
      )
      const made = await cases.createCase({ actorId: SEED_ADMIN_ID, projectId: target, title: `Native TC-${n}` })
      assert.equal(made.caseRef, `TC-${n}`)
      ids.push(made.id)
    }
    return ids
  }

  /** The project's cases: key, Testiny ID (external) and the "Testiny ID" field's value. */
  async function keys(target: string): Promise<Array<{ ref: string; ext: string | null; field: string | null }>> {
    return rows<{ ref: string; ext: string | null; field: string | null }>(
      `SELECT c.case_ref AS ref, c.external_id AS ext,
              (SELECT v.value_text FROM case_custom_field_values v JOIN custom_field_definitions d ON d.id = v.field_id
                WHERE v.case_id = c.id AND d.name = ?) AS field
         FROM test_cases c WHERE c.project_id = ? ORDER BY c.case_ref`,
      [svc.TESTINY_ID_FIELD_NAME, target],
    )
  }

  it('WI-176: into a project holding TC-10001 to TC-10005, Testiny 10003 gets the next key with a warning; 10007 and 10009 keep theirs', async () => {
    const target = await newProject('with-cases')
    svc.testinyImportLimits.sliceCases = 2_000
    await nativeCases(target, [10001, 10002, 10003, 10004, 10005])
    const selection = { caseIds: [10003, 10007, 10009] }
    const first = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT, selection })
    await drainUntilDone(first.jobId)
    const [job] = await rows<{ status: string; p: { created: number; errorCount: number; warningCount: number; errors: Array<{ message: string; externalId?: string }> } }>('SELECT status, progress_payload p FROM bulk_jobs WHERE id = ?', [first.jobId])
    const after = await keys(target)
    console.log(`WI-176 first: ${JSON.stringify({ status: job!.status, created: job!.p.created, errors: job!.p.errorCount, warnings: job!.p.warningCount, report: job!.p.errors, keys: after })}`)
    assert.equal(job!.status, 'succeeded')
    assert.equal(job!.p.created, 3)
    assert.equal(job!.p.errorCount, 0)
    const imported = new Map(after.filter((k) => k.ext).map((k) => [k.ext!, k]))
    assert.equal(imported.get('10007')!.ref, 'TC-10007')
    assert.equal(imported.get('10009')!.ref, 'TC-10009')
    // The cases keeping their keys go first, so 10003's new key is the next one after TC-10009.
    assert.equal(imported.get('10003')!.ref, 'TC-10010')
    assert.equal(imported.get('10003')!.field, '10003', 'its Testiny ID is kept in the "Testiny ID" field')
    assert.equal(imported.get('10007')!.field, null)
    const warnings = job!.p.errors.filter((e) => e.message.includes('is taken in this project'))
    assert.equal(warnings.length, 1)
    assert.equal(warnings[0]!.message, 'Warning: TC-10003 is taken in this project; the case got TC-10010.')
    assert.equal(after.filter((k) => !k.ext).length, 5, 'the native cases are untouched')

    // The same import again: all three updated, nothing created, no error, the Testiny ID kept.
    const again = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT, selection })
    await drainUntilDone(again.jobId)
    const [rerun] = await rows<{ status: string; p: { created: number; updated: number; existing: number; errorCount: number; warningCount: number } }>('SELECT status, progress_payload p FROM bulk_jobs WHERE id = ?', [again.jobId])
    const afterRerun = await keys(target)
    console.log(`WI-176 re-run: ${JSON.stringify({ status: rerun!.status, ...rerun!.p, keys: afterRerun.length })}`)
    assert.equal(rerun!.status, 'succeeded')
    assert.deepEqual([rerun!.p.created, rerun!.p.updated, rerun!.p.errorCount, rerun!.p.warningCount], [0, 3, 0, 0])
    assert.deepEqual(afterRerun, after)

    // D5: rolling back a later import that updated 10003 and created 10011 removes only 10011.
    const third = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT, selection: { caseIds: [10003, 10011] } })
    await drainUntilDone(third.jobId)
    const rolled = await rollBack(target, third.importId, third.jobId)
    const left = await rows<{ ref: string; ext: string | null }>('SELECT case_ref AS ref, external_id AS ext FROM test_cases WHERE project_id = ? AND recycled_at IS NULL ORDER BY case_ref', [target])
    console.log(`WI-176 rollback: ${JSON.stringify({ rolled, left })}`)
    assert.deepEqual(rolled, { ids: 1, live: 8 })
    assert.ok(!left.some((k) => k.ext === '10011'))
    assert.ok(left.some((k) => k.ext === '10003' && k.ref === 'TC-10010'), 'the updated case stays')
  })

  it('WI-176: a case in the Recycle Bin holding TC-10007 counts as taken', async () => {
    const target = await newProject('recycled-ref')
    svc.testinyImportLimits.sliceCases = 2_000
    const [nativeId] = await nativeCases(target, [10007])
    await cases.recycleCase({ actorId: SEED_ADMIN_ID, projectId: target, caseId: nativeId! })
    const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT, selection: { caseIds: [10007] } })
    await drainUntilDone(started.jobId)
    const [job] = await rows<{ status: string; p: { created: number; errorCount: number; errors: Array<{ message: string }> } }>('SELECT status, progress_payload p FROM bulk_jobs WHERE id = ?', [started.jobId])
    const imported = (await keys(target)).find((k) => k.ext === '10007')
    console.log(`WI-176 recycled: ${JSON.stringify({ status: job!.status, created: job!.p.created, imported, report: job!.p.errors.map((e) => e.message) })}`)
    assert.equal(job!.status, 'succeeded')
    assert.equal(job!.p.errorCount, 0)
    assert.notEqual(imported!.ref, 'TC-10007')
    assert.equal(imported!.field, '10007')
    assert.ok(job!.p.errors.some((e) => e.message === `Warning: TC-10007 is taken in this project; the case got ${imported!.ref}.`))
  })

  it('WI-176: targetFolderId and wrapInFolder put the tree under "<target> / <name> (Testiny)"; a re-run reuses it', async () => {
    const target = await newProject('wrap')
    svc.testinyImportLimits.sliceCases = 2_000
    const parent = await cases.createFolder({ actorId: SEED_ADMIN_ID, projectId: target, name: 'Imported' })
    await assert.rejects(
      start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT, targetFolderId: '01ZZZZZZZZZZZZZZZZZZZZZZZZ' }),
      (err: Error & { code?: string }) => err.code === 'FOLDER_NOT_FOUND',
    )
    const options = { selection: { folderIds: [9002] }, targetFolderId: parent.id, wrapInFolder: true }
    for (const run of [1, 2]) {
      const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT, ...options })
      await drainUntilDone(started.jobId)
      const [job] = await rows<{ status: string; p: { foldersCreated: string[]; createdFolderIds: string[] } }>('SELECT status, progress_payload p FROM bulk_jobs WHERE id = ?', [started.jobId])
      const tree = await rows<{ id: string; name: string; ext: string | null; parent: string | null }>(
        'SELECT f.id, f.name, f.external_id AS ext, p.name AS parent FROM folders f LEFT JOIN folders p ON p.id = f.parent_id WHERE f.project_id = ? ORDER BY f.created_at, f.name',
        [target],
      )
      console.log(`WI-176 wrap run ${run}: ${JSON.stringify({ status: job!.status, foldersCreated: job!.p.foldersCreated, tree: tree.map((t) => `${t.parent ?? '/'} > ${t.name}`) })}`)
      assert.equal(job!.status, 'succeeded')
      const byName = new Map(tree.map((t) => [t.name, t]))
      assert.equal(tree.length, 5, 'Imported, the wrap folder, Sign-in, Passwords, Reset links')
      assert.equal(byName.get('Stub Project (Testiny)')!.parent, 'Imported')
      assert.equal(byName.get('Stub Project (Testiny)')!.ext, `project:${TESTINY_PROJECT}`)
      assert.equal(byName.get('Sign-in')!.parent, 'Stub Project (Testiny)')
      assert.equal(byName.get('Passwords')!.parent, 'Sign-in')
      assert.equal(byName.get('Reset links')!.parent, 'Passwords')
      if (run === 1) assert.deepEqual(job!.p.foldersCreated, ['Stub Project (Testiny)', 'Stub Project (Testiny) / Sign-in', 'Stub Project (Testiny) / Sign-in / Passwords', 'Stub Project (Testiny) / Sign-in / Passwords / Reset links'])
      else assert.deepEqual(job!.p.createdFolderIds, [], 'a re-run makes no folder')
    }
  })

  it('BUG-430: an import from another host, or another organisation on the same host, is refused and queues nothing', async () => {
    const { recordAudit } = await import('./AuditService')
    const host = new URL(address).host
    const jobsOf = async (target: string) => Number((await rows<{ n: number }>('SELECT COUNT(*) AS n FROM bulk_jobs WHERE project_id = ?', [target]))[0]!.n)
    const refused = (target: string) =>
      assert.rejects(
        start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT, selection: { caseIds: [10001] } }),
        (err: Error & { code?: string }) => err.code === 'TESTINY_SOURCE_MISMATCH' && err.message === 'This project holds a Testiny import from testiny.other.example. Import from that Testiny, or into another project.',
      )

    // Host B into a project holding an import from host A.
    const otherHost = await newProject('src-host')
    await recordAudit({ projectId: otherHost, entityType: 'test_case', entityId: '01SPEC0000000000000000TNY1', action: 'import.testiny_started', actorId: SEED_ADMIN_ID, metadata: { testinyHost: 'testiny.other.example' } })
    await refused(otherHost)
    assert.equal(await jobsOf(otherHost), 0)

    // The same host, another organisation: refused; the same organisation (a number then, a string now): allowed.
    stub.tenantId = 41
    try {
      const otherTenant = await newProject('src-tenant')
      await recordAudit({ projectId: otherTenant, entityType: 'test_case', entityId: '01SPEC0000000000000000TNY2', action: 'import.testiny_started', actorId: SEED_ADMIN_ID, metadata: { testinyHost: host, testinyTenantId: '40' } })
      await assert.rejects(
        start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: otherTenant, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT, selection: { caseIds: [10001] } }),
        (err: Error & { code?: string }) => err.code === 'TESTINY_SOURCE_MISMATCH',
      )
      assert.equal(await jobsOf(otherTenant), 0)

      const sameTenant = await newProject('src-same')
      await recordAudit({ projectId: sameTenant, entityType: 'test_case', entityId: '01SPEC0000000000000000TNY3', action: 'import.testiny_started', actorId: SEED_ADMIN_ID, metadata: { testinyHost: host, testinyTenantId: 41 } })
      const ok = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: sameTenant, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT, selection: { caseIds: [10001] } })
      await drainUntilDone(ok.jobId)
      const [audit] = await rows<{ metadata: { testinyHost: string; testinyTenantId: string | null } }>(
        "SELECT metadata FROM audit_log WHERE project_id = ? AND action = 'import.testiny_started' AND JSON_EXTRACT(metadata, '$.jobId') = ?",
        [sameTenant, ok.jobId],
      )
      assert.deepEqual({ host: audit!.metadata.testinyHost, tenant: audit!.metadata.testinyTenantId }, { host, tenant: '41' }, 'the start records the tenant as a string')

      // A tenant missing on the earlier row compares the host only: allowed.
      const noTenant = await newProject('src-none')
      await recordAudit({ projectId: noTenant, entityType: 'test_case', entityId: '01SPEC0000000000000000TNY4', action: 'import.testiny_started', actorId: SEED_ADMIN_ID, metadata: { testinyHost: host } })
      const ok2 = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: noTenant, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT, selection: { caseIds: [10001] } })
      await drainUntilDone(ok2.jobId)
    } finally {
      stub.tenantId = undefined
    }
  })
  // ── WI-177: import options and field mapping ─────────────────────────────────────────────────────────────────────

  // A name no earlier run (or other spec) has left as an organisation field, so the import's default for it is `create`.
  const LEGACY_TAG = `Legacy Tag ${stamp}`
  const TEAM_TAG = { table: 'testcases', name: 'legacytag', display_name: LEGACY_TAG, type: 'string', is_builtin: false, options: { projectIds: [TESTINY_PROJECT] } }

  /** The project's fields by name, with how many of `caseExt`'s cases hold a value in each. */
  async function projectFields(target: string): Promise<Map<string, { id: string; values: string[] }>> {
    const found = await rows<{ id: string; name: string; value: string | null }>(
      `SELECT d.id, d.name, v.value_text AS value
         FROM custom_field_project_assignments a JOIN custom_field_definitions d ON d.id = a.field_id
         LEFT JOIN case_custom_field_values v ON v.field_id = d.id AND v.case_id IN (SELECT id FROM test_cases WHERE project_id = ?)
        WHERE a.project_id = ? ORDER BY v.value_text`,
      [target, target],
    )
    const out = new Map<string, { id: string; values: string[] }>()
    for (const r of found) {
      const entry = out.get(r.name) ?? { id: r.id, values: [] }
      if (r.value !== null) entry.values.push(r.value)
      out.set(r.name, entry)
    }
    return out
  }

  async function orgFieldCount(): Promise<number> {
    return Number((await rows<{ n: number }>('SELECT COUNT(*) AS n FROM custom_field_definitions WHERE org_id = ?', [SEED_ORG_ID]))[0]!.n)
  }

  it('WI-177: existing writes into that field, skip writes nothing, create renames; the plan route shows the defaults', async () => {
    stub.extraFields = [TEAM_TAG]
    try {
      const target = await newProject('map')
      svc.testinyImportLimits.sliceCases = 2_000
      const fieldsSvc = await import('./CustomFieldService')
      const tag = await fieldsSvc.createFieldDefinition({ actorId: SEED_ADMIN_ID, name: 'Tag', type: 'Text', projectIds: [target] })
      const plans = await import('./TestinyFieldPlanService')
      const plan = await plans.planTestinyImportFields({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
      const row = (source: string) => plan.fields.find((f) => f.source === source)!
      console.log(`WI-177 plan: ${JSON.stringify(plan.fields.map((f) => [f.source, f.testinyName, f.testlaneName, f.choice.action]))}`)
      assert.deepEqual([row('cf__legacytag').testinyName, row('cf__legacytag').testlaneName, row('cf__legacytag').choice], [LEGACY_TAG, LEGACY_TAG, { action: 'create', name: LEGACY_TAG }])
      assert.deepEqual([row('priority').testinyName, row('priority').testinyType], ['Priority', 'built-in'])
      assert.ok(plan.testlaneFields.some((f) => f.id === tag.id && f.name === 'Tag' && f.onProject))
      assert.equal(typeof plan.hasTestinyIdField, 'boolean')

      const fieldMapping = {
        cf__legacytag: { action: 'existing' as const, testlaneFieldId: tag.id },
        estimate: { action: 'skip' as const },
        cf__teamtestsuite: { action: 'create' as const, name: 'Legacy tag' },
      }
      const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT, selection: { caseIds: [10001, 10002, 10003] }, options: { fieldMapping } })
      await drainUntilDone(started.jobId)
      const [job] = await rows<{ status: string; payload: { options?: unknown }; p: { created: number; errorCount: number; errors: unknown[] } }>('SELECT status, payload, progress_payload p FROM bulk_jobs WHERE id = ?', [started.jobId])
      const fields = await projectFields(target)
      console.log(`WI-177 mapped: ${JSON.stringify({ status: job!.status, created: job!.p.created, errors: job!.p.errors, fields: [...fields].map(([n, f]) => [n, f.values]) })}`)
      assert.equal(job!.status, 'succeeded')
      assert.equal(job!.p.errorCount, 0)
      assert.deepEqual(job!.payload.options, { preserveIds: true, createFields: true, fieldMapping })
      assert.deepEqual(fields.get('Tag')!.values, ['tag 0', 'tag 1', 'tag 2'], 'the Testiny tag values went into the existing Tag field')
      assert.ok(!fields.has(LEGACY_TAG), 'no field made for the mapped source')
      assert.ok(!fields.has('Estimate'), 'the skipped field is not on the project')
      assert.ok(!fields.has('Team Test Suite'), 'the renamed field is not made under its planned name')
      assert.deepEqual(fields.get('Legacy tag')!.values.sort(), ['10.9', '10.9', '11.0'])
      const [audit] = await rows<{ metadata: { options?: unknown } }>(
        "SELECT metadata FROM audit_log WHERE project_id = ? AND action = 'import.testiny_started' AND JSON_EXTRACT(metadata, '$.jobId') = ?",
        [target, started.jobId],
      )
      assert.deepEqual(audit!.metadata.options, { preserveIds: true, createFields: true, fieldMapping })

      // D3: an existing field that can't hold the values is refused before anything is queued.
      const before = Number((await rows<{ n: number }>('SELECT COUNT(*) AS n FROM bulk_jobs WHERE project_id = ?', [target]))[0]!.n)
      const badMappings: Array<Record<string, import('../src/testiny/field-plan').TestinyFieldChoice>> = [
        { priority: { action: 'existing' as const, testlaneFieldId: tag.id } },
        { cf__nothere: { action: 'skip' as const } },
        { cf__legacytag: { action: 'existing' as const, testlaneFieldId: '01ZZZZZZZZZZZZZZZZZZZZZZZZ' } },
      ]
      for (const bad of badMappings) {
        await assert.rejects(
          start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT, options: { fieldMapping: bad } }),
          (err: Error & { code?: string }) => {
            console.log(`WI-177 refused: ${err.message}`)
            return err.code === 'FIELD_MAPPING_INVALID' && err.message.startsWith(Object.keys(bad)[0] === 'cf__nothere' ? '"cf__nothere"' : Object.keys(bad)[0]!)
          },
        )
      }
      const afterRefusals = Number((await rows<{ n: number }>('SELECT COUNT(*) AS n FROM bulk_jobs WHERE project_id = ?', [target]))[0]!.n)
      assert.equal(afterRefusals, before, 'nothing queued')
    } finally {
      stub.extraFields = []
    }
  })

  it('WI-177: createFields false creates no field and reports each field it left out', async () => {
    stub.extraFields = [TEAM_TAG]
    try {
      const target = await newProject('nofields')
      svc.testinyImportLimits.sliceCases = 2_000
      const definitions = await orgFieldCount()
      const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT, selection: { caseIds: [10001, 10003] }, options: { createFields: false } })
      await drainUntilDone(started.jobId)
      const [job] = await rows<{ status: string; p: { created: number; errorCount: number; warningCount: number; errors: Array<{ row: number; title?: string; message: string }> } }>('SELECT status, progress_payload p FROM bulk_jobs WHERE id = ?', [started.jobId])
      const fields = await projectFields(target)
      const leftOut = job!.p.errors.filter((e) => e.message === `Warning: Field "${e.title}" not imported: creating fields was off.`)
      console.log(`WI-177 createFields off: ${JSON.stringify({ status: job!.status, created: job!.p.created, warnings: job!.p.warningCount, leftOut: leftOut.map((e) => e.title), onProject: [...fields.keys()] })}`)
      assert.equal(job!.status, 'succeeded')
      assert.equal(job!.p.created, 2)
      assert.equal(await orgFieldCount(), definitions, 'no field definition was made')
      assert.ok(leftOut.some((e) => e.row === 0 && e.title === LEGACY_TAG), 'the new field is reported')
      assert.equal(new Set(leftOut.map((e) => e.title)).size, leftOut.length, 'one row per field')
      for (const e of leftOut) assert.ok(!fields.has(e.title!), `${e.title} is not on the project`)
    } finally {
      stub.extraFields = []
    }
  })

  it('WI-177: preserveIds false gives every case the next key and a Testiny ID; a re-run updates them', async () => {
    const target = await newProject('noids')
    svc.testinyImportLimits.sliceCases = 2_000
    const options = { preserveIds: false }
    const selection = { caseIds: [10001, 10002, 10004] }
    const first = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT, selection, options })
    await drainUntilDone(first.jobId)
    const made = await keys(target)
    console.log(`WI-177 preserveIds off: ${JSON.stringify(made)}`)
    assert.deepEqual(made.map((k) => k.ref).sort(), ['TC-1', 'TC-2', 'TC-3'])
    assert.deepEqual(made.map((k) => [k.ext, k.field]).sort(), [['10001', '10001'], ['10002', '10002'], ['10004', '10004']])
    const again = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT, selection, options })
    await drainUntilDone(again.jobId)
    const [rerun] = await rows<{ status: string; p: { created: number; updated: number; errorCount: number } }>('SELECT status, progress_payload p FROM bulk_jobs WHERE id = ?', [again.jobId])
    assert.equal(rerun!.status, 'succeeded')
    assert.deepEqual([rerun!.p.created, rerun!.p.updated, rerun!.p.errorCount], [0, 3, 0])
    assert.deepEqual(await keys(target), made)
  })
  it('WI-177 (D7): a start with every part left out imports cases and fields only, and records the choice', async () => {
    const target = await newProject('include-none')
    svc.testinyImportLimits.sliceCases = 2_000
    const include = { comments: false, links: false, plans: false, milestones: false, attachments: false, history: false }
    const usersBefore = Number((await rows<{ n: number }>('SELECT COUNT(*) AS n FROM users', []))[0]!.n)
    const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT, selection: { caseIds: [10001, 10002] }, options: { include } })
    await drainUntilDone(started.jobId)
    const [job] = await rows<{ status: string; payload: { options?: { include?: unknown } }; p: { created: number; errorCount: number } }>('SELECT status, payload, progress_payload p FROM bulk_jobs WHERE id = ?', [started.jobId])
    const [audit] = await rows<{ metadata: { options?: { include?: unknown } } }>(
      "SELECT metadata FROM audit_log WHERE project_id = ? AND action = 'import.testiny_started' AND JSON_EXTRACT(metadata, '$.jobId') = ?",
      [target, started.jobId],
    )
    const counts = async (table: string) => Number((await rows<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE project_id = ?`, [target]))[0]!.n)
    const written = { cases: await counts('test_cases'), plans: await counts('test_plans'), milestones: await counts('milestones') }
    const values = Number((await rows<{ n: number }>('SELECT COUNT(*) AS n FROM case_custom_field_values v JOIN test_cases c ON c.id = v.case_id WHERE c.project_id = ?', [target]))[0]!.n)
    console.log(`WI-177 include none: ${JSON.stringify({ status: job!.status, created: job!.p.created, written, values, include: job!.payload.options?.include })}`)
    assert.equal(job!.status, 'succeeded')
    assert.equal(job!.p.errorCount, 0)
    assert.deepEqual(written, { cases: 2, plans: 0, milestones: 0 })
    assert.ok(values > 0, 'the custom field values come across')
    assert.deepEqual(job!.payload.options?.include, include)
    assert.deepEqual(audit!.metadata.options?.include, include)
    assert.equal(Number((await rows<{ n: number }>('SELECT COUNT(*) AS n FROM users', []))[0]!.n), usersBefore, 'no user made')
    // A start without include stores none: the phases read the defaults.
    const plain = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT, selection: { caseIds: [10001] } })
    await drainUntilDone(plain.jobId)
    const [plainJob] = await rows<{ payload: { options?: unknown } }>('SELECT payload FROM bulk_jobs WHERE id = ?', [plain.jobId])
    assert.equal(plainJob!.payload.options, undefined)
  })

  // ── WI-186 task-01: requirement and defect links ─────────────────────────────────────────────────────────────────

  it('WI-186: links requirements (Jira Cloud) and defects (Jira Server) while the job holds its folders; a re-run creates nothing', async () => {
    const target = await newProject('links')
    // A requirement already in the project with Testiny's Jira key STUB-2: reused, not duplicated (WI-151's rule).
    const { importWorkItemsBulk } = await import('./ImportWorkItemService')
    const native = await importWorkItemsBulk({
      actorId: SEED_ADMIN_ID,
      projectId: target,
      items: [{ kind: 'requirement', externalSource: 'spec-native', externalId: 'n-1', externalKey: 'STUB-2', title: 'Native STUB-2' }],
    })
    stub.workItems = [
      { id: 801, integration_id: 1, workitem_key: 'STUB-1', workitem_summary: 'Lock after five tries', workitem_status: 'In Progress', workitem_type: 'REQUIREMENT', created_by: 11, created_at: '2026-05-01T10:00:00.000Z' },
      { id: 802, integration_id: 2, workitem_key: 'SRV-9', workitem_summary: 'Crash on save', workitem_status: 'Open', workitem_type: 'DEFECT' },
      { id: 803, integration_id: 1, workitem_key: 'STUB-2', workitem_summary: 'Testiny title of STUB-2', workitem_type: 'REQUIREMENT' },
      { id: 804, integration_id: 1, workitem_status: 'Open' },
    ]
    stub.workItemLinks = [
      { workitem_id: 801, testcase_id: 10001 },
      { workitem_id: 802, testcase_id: 10001 },
      { workitem_id: 801, testcase_id: 10002 },
      { workitem_id: 803, testcase_id: 10003 },
      { workitem_id: 804, testcase_id: 10004 },
      { workitem_id: 801, testcase_id: 10599 },
    ]
    stub.workItemMapReads = 0
    stub.workItemReads = 0
    svc.testinyImportLimits.sliceCases = 250
    try {
      const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
      await drainUntilDone(started.jobId)
      const [job] = await rows<{ status: string; p: { requirementsLinked: number; defectsLinked: number; warningCount: number; errors: Array<{ message: string; externalId?: string }> } }>(
        'SELECT status, progress_payload p FROM bulk_jobs WHERE id = ?',
        [started.jobId],
      )
      assert.equal(job!.status, 'succeeded')
      assert.equal(job!.p.requirementsLinked, 4, '10001, 10002 and 10599 to STUB-1, 10003 to STUB-2')
      assert.equal(job!.p.defectsLinked, 1)
      // One mapping read per page of 250 cases (600 cases: 3 pages), never one per case.
      assert.equal(stub.workItemMapReads, 3)
      const linkWarnings = job!.p.errors.filter((e) => /LINK_NOT_IMPORTED/.test(e.message))
      assert.equal(linkWarnings.length, 1, 'the work item with neither key nor title')
      assert.match(linkWarnings[0]!.message, /work item 804/)
      assert.equal(linkWarnings[0]!.externalId, '10004')

      const reqs = await rows<{ id: string; title: string; external_key: string; external_url: string | null; external_status: string | null; external_source: string; created_by: string }>(
        'SELECT id, title, external_key, external_url, external_status, external_source, created_by FROM requirements WHERE project_id = ? ORDER BY external_key',
        [target],
      )
      assert.deepEqual(reqs.map((r) => r.external_key), ['STUB-1', 'STUB-2'], 'one STUB-1 for three cases; STUB-2 reused')
      assert.equal(reqs[0]!.title, 'Lock after five tries')
      assert.equal(reqs[0]!.external_url, 'https://stub.atlassian.net/browse/STUB-1')
      assert.equal(reqs[0]!.external_status, 'In Progress')
      assert.equal(reqs[0]!.external_source, 'testiny')
      assert.equal(reqs[1]!.id, native.items[0]!.id)
      assert.equal(reqs[1]!.title, 'Native STUB-2', 'the reused row is left unchanged')
      const defs = await rows<{ external_key: string; external_url: string; external_status: string }>('SELECT external_key, external_url, external_status FROM defects WHERE project_id = ?', [target])
      assert.deepEqual(defs, [{ external_key: 'SRV-9', external_url: 'https://jira.stub.example/jira/browse/SRV-9', external_status: 'Open' }])

      const reqLinks = await rows<{ case_ext: string; key: string }>(
        `SELECT c.external_id case_ext, r.external_key \`key\` FROM case_requirements cr JOIN test_cases c ON c.id = cr.test_case_id
           JOIN requirements r ON r.id = cr.requirement_id WHERE c.project_id = ? ORDER BY c.external_id`,
        [target],
      )
      assert.deepEqual(reqLinks.map((l) => `${l.case_ext}:${l.key}`), ['10001:STUB-1', '10002:STUB-1', '10003:STUB-2', '10599:STUB-1'])
      const defLinks = await rows<{ case_ext: string }>(
        'SELECT c.external_id case_ext FROM case_defects cd JOIN test_cases c ON c.id = cd.test_case_id WHERE c.project_id = ?',
        [target],
      )
      assert.deepEqual(defLinks.map((l) => l.case_ext), ['10001'])

      // A re-run: every case comes back updated, and no requirement, defect or link is added.
      stub.workItemReads = 0
      const again = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
      await drainUntilDone(again.jobId)
      const [rerun] = await rows<{ status: string; p: { requirementsLinked: number; defectsLinked: number } }>('SELECT status, progress_payload p FROM bulk_jobs WHERE id = ?', [again.jobId])
      assert.equal(rerun!.status, 'succeeded')
      assert.deepEqual([rerun!.p.requirementsLinked, rerun!.p.defectsLinked], [0, 0])
      const [counts] = await rows<{ r: number; d: number; cr: number; cd: number }>(
        `SELECT (SELECT COUNT(*) FROM requirements WHERE project_id = ?) r, (SELECT COUNT(*) FROM defects WHERE project_id = ?) d,
                (SELECT COUNT(*) FROM case_requirements cr JOIN test_cases c ON c.id = cr.test_case_id WHERE c.project_id = ?) cr,
                (SELECT COUNT(*) FROM case_defects cd JOIN test_cases c ON c.id = cd.test_case_id WHERE c.project_id = ?) cd`,
        [target, target, target, target],
      )
      assert.deepEqual([counts!.r, counts!.d, counts!.cr, counts!.cd].map(Number), [2, 1, 4, 1])
      // Only the work item that was never imported (804, no key or title) is read again.
      assert.equal(stub.workItemReads, 1)
    } finally {
      stub.workItems = []
      stub.workItemLinks = []
    }
  })

  // ── WI-186 task-02: case comments ────────────────────────────────────────────────────────────────────────────────

  it('WI-186: brings case comments with author and date (unmatched authors prefixed), skips run comments; a re-run adds none', async () => {
    const target = await newProject('comments')
    const slateText = (text: string) => JSON.stringify({ t: 'slate', v: 1, c: [{ t: 'p', children: [{ text }] }] })
    stub.comments = [
      { id: 9101, text: slateText('Checked on build 42'), created_by: 11, created_at: '2026-03-02T09:15:00.000Z', comment_testcase_values: { comment_id: 9101, testcase_id: 10001 } },
      { id: 9102, text: 'Please retest on Firefox', created_by: 555, $created_by_name: 'Old Staff', created_at: '2026-03-04T16:00:00.000Z', comment_testcase_values: { comment_id: 9102, testcase_id: 10001 } },
      { id: 9103, text: 'A run comment', created_by: 11, testrun_id: 4, comment_testcase_values: { comment_id: 9103, testcase_id: 10002 } },
    ]
    stub.commentReads = 0
    svc.testinyImportLimits.sliceCases = 250
    try {
      const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
      await drainUntilDone(started.jobId)
      const [job] = await rows<{ status: string; p: { commentsImported: number; errors: Array<{ message: string }> } }>('SELECT status, progress_payload p FROM bulk_jobs WHERE id = ?', [started.jobId])
      assert.equal(job!.status, 'succeeded')
      assert.equal(job!.p.commentsImported, 2)
      assert.equal(stub.commentReads, 6, 'one comment read per page of 250 cases, and one more for its attachments (WI-185)')
      assert.equal(job!.p.errors.filter((e) => /COMMENT/.test(e.message)).length, 0)
      const comments = await rows<{ case_ext: string; author_id: string | null; body: string; created_at: Date; external_id: string }>(
        `SELECT c.external_id case_ext, cc.author_id, cc.body, cc.created_at, cc.external_id FROM case_comments cc JOIN test_cases c ON c.id = cc.test_case_id
          WHERE c.project_id = ? ORDER BY cc.external_id`,
        [target],
      )
      assert.equal(comments.length, 2, 'the run comment is left to WI-77')
      const [noel] = await rows<{ id: string }>("SELECT id FROM users WHERE LOWER(email) = 'noel.quadri@example.com'", [])
      assert.equal(comments[0]!.case_ext, '10001')
      assert.equal(comments[0]!.author_id, noel!.id, 'the matched author')
      assert.equal(comments[0]!.body, 'Checked on build 42')
      assert.equal(new Date(comments[0]!.created_at).toISOString(), '2026-03-02T09:15:00.000Z')
      assert.equal(comments[1]!.author_id, SEED_ADMIN_ID, 'the importer writes an unmatched author\'s comment')
      assert.equal(comments[1]!.body, 'Old Staff: Please retest on Firefox')
      assert.equal(new Date(comments[1]!.created_at).toISOString(), '2026-03-04T16:00:00.000Z')

      const again = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
      await drainUntilDone(again.jobId)
      const [rerun] = await rows<{ p: { commentsImported: number } }>('SELECT progress_payload p FROM bulk_jobs WHERE id = ?', [again.jobId])
      assert.equal(rerun!.p.commentsImported, 0)
      const [n] = await rows<{ n: number }>('SELECT COUNT(*) n FROM case_comments cc JOIN test_cases c ON c.id = cc.test_case_id WHERE c.project_id = ?', [target])
      assert.equal(Number(n!.n), 2)
    } finally {
      stub.comments = []
    }
  })

  it('WI-186: a project with no comments, or a Testiny without the comments route, finishes with 0 and no warning', async () => {
    for (const route of ['empty', 'missing'] as const) {
      const target = await newProject(`no-comments-${route}`)
      stub.commentsRoute = route === 'missing' ? 'missing' : 'ok'
      try {
        const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
        await drainUntilDone(started.jobId)
        const [job] = await rows<{ status: string; p: { commentsImported: number; errors: Array<{ message: string }> } }>('SELECT status, progress_payload p FROM bulk_jobs WHERE id = ?', [started.jobId])
        assert.equal(job!.status, 'succeeded', route)
        assert.equal(job!.p.commentsImported, 0, route)
        assert.equal(job!.p.errors.filter((e) => /comment/i.test(e.message)).length, 0, route)
      } finally {
        stub.commentsRoute = 'ok'
      }
    }
  })

  // ── WI-186 task-03: Status, Estimate and Testiny's case order ────────────────────────────────────────────────────

  it("WI-186: each folder lists its cases in Testiny's order, reusing the imported cases' own positions; a native case keeps its place", async () => {
    const target = await newProject('order')
    // Folder 9002 holds 10001, 10009, 10013, … (id % 4 = 1, id % 5 ≠ 0): Testiny orders 10013, 10001, 10009 first (C, A, B),
    // then the rest by id. Unfiled cases (id % 5 = 0) are in reverse.
    stub.sortIndexOf = (id) => (id === 10013 ? -10 : id === 10001 ? 0 : id === 10009 ? 5 : id % 5 === 0 ? -id : 1_000 + id)
    svc.testinyImportLimits.sliceCases = 250
    let native: { id: string; position: number } | undefined
    try {
      const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
      await drainUntilDone(started.jobId, async (drain) => {
        if (drain !== 0) return
        // A case added by hand between slices, in Unfiled (no folder is held), between the imported cases' positions.
        const made = await cases.createCase({ actorId: SEED_ADMIN_ID, projectId: target, title: 'Native case' })
        const [r] = await rows<{ position: number }>('SELECT position FROM test_cases WHERE id = ?', [made.id])
        native = { id: made.id, position: r!.position }
      })
      const [job] = await rows<{ status: string }>('SELECT status FROM bulk_jobs WHERE id = ?', [started.jobId])
      assert.equal(job!.status, 'succeeded')
      const [folder] = await rows<{ id: string }>("SELECT id FROM folders WHERE project_id = ? AND external_id = '9002'", [target])
      const listed = await rows<{ external_id: string }>(
        'SELECT external_id FROM test_cases WHERE project_id = ? AND folder_id = ? ORDER BY position, created_at, id',
        [target, folder!.id],
      )
      assert.deepEqual(listed.slice(0, 4).map((c) => c.external_id), ['10013', '10001', '10009', '10017'])
      const rest = listed.slice(3).map((c) => Number(c.external_id))
      assert.deepEqual(rest, [...rest].sort((a, b) => a - b))

      const unfiled = await rows<{ id: string; external_id: string | null; position: number }>(
        'SELECT id, external_id, position FROM test_cases WHERE project_id = ? AND folder_id IS NULL ORDER BY position, created_at, id',
        [target],
      )
      const nativeNow = unfiled.find((c) => c.id === native!.id)!
      assert.equal(nativeNow.position, native!.position, 'the native case keeps its position')
      const imported = unfiled.filter((c) => c.external_id !== null).map((c) => Number(c.external_id))
      assert.equal(imported.length, 120)
      assert.deepEqual(imported, [...imported].sort((a, b) => b - a), "Unfiled's imported cases in Testiny's (reverse) order")
      const [dupes] = await rows<{ n: number }>(
        'SELECT COUNT(*) AS n FROM (SELECT position FROM test_cases WHERE project_id = ? GROUP BY position HAVING COUNT(*) > 1) d',
        [target],
      )
      assert.equal(Number(dupes!.n), 0, 'no two cases share a position: only the imported cases\' own slots were reused')
      const [left] = await rows<{ n: number }>('SELECT COUNT(*) AS n FROM bulk_job_chunks WHERE job_id = ?', [started.jobId])
      assert.equal(Number(left!.n), 0, 'the order rows go with the job')
    } finally {
      stub.sortIndexOf = undefined
    }
  })

  it('WI-186: Testiny Status and Estimate land in the Status and Estimate fields', async () => {
    const target = await newProject('status')
    const original = ALL_CASES[0]!
    ALL_CASES[0] = { ...original, status: 'Ready', estimate: 30 } as unknown as typeof original
    try {
      const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
      await drainUntilDone(started.jobId)
      const values = await rows<{ name: string; value: string }>(
        `SELECT d.name, v.value_text AS value FROM test_cases c JOIN case_custom_field_values v ON v.case_id = c.id
           JOIN custom_field_definitions d ON d.id = v.field_id
          WHERE c.project_id = ? AND c.external_id = '10001' AND d.name IN ('Status', 'Estimate') ORDER BY d.name`,
        [target],
      )
      assert.deepEqual(values.map((v) => [v.name, v.value]), [['Estimate', '30m'], ['Status', 'Ready']])
    } finally {
      ALL_CASES[0] = original
    }
  })

  // ── WI-186 task-04: Testiny users who aren't in Testlane ──────────────────────────────────────────────────────────

  it("WI-186: a Testiny owner unknown to Testlane becomes a deactivated Viewer and the case's Owner, with no invitation; a re-run makes no second user", async () => {
    const target = await newProject('users')
    const former = `former.staff.${stamp}@example.com`
    const elsewhere = `elsewhere.${stamp}@example.com`
    // A user of another organisation with the email Testiny user 23 has: never reused or moved (users.email is unique).
    const { createId } = await import('../src/utils/id')
    const otherOrg = createId()
    await pool!.query('INSERT INTO organisations (id, slug, name) VALUES (?, ?, ?)', [otherOrg, `spec-other-${stamp}`, `Spec Other ${stamp}`])
    const otherUser = createId()
    const otherRole = createId()
    await pool!.query("INSERT INTO role_definitions (id, org_id, name) VALUES (?, ?, 'Viewer')", [otherRole, otherOrg])
    await pool!.query('INSERT INTO users (id, org_id, email, name, role_definition_id, is_active) VALUES (?, ?, ?, ?, ?, 0)', [otherUser, otherOrg, elsewhere, 'Elsewhere', otherRole])
    stub.extraProfiles = [
      { id: 7021, user_id: 21, email: former.toUpperCase(), first_name: 'Former', last_name: 'Staff' },
      { id: 7022, user_id: 22, email: null, first_name: 'No', last_name: 'Email' },
      { id: 7023, user_id: 23, email: elsewhere, first_name: 'Else', last_name: 'Where' },
      // Review fix: a Testiny user no imported case or comment names is never made.
      { id: 7024, user_id: 24, email: `bystander.${stamp}@example.com`, first_name: 'By', last_name: 'Stander' },
    ]
    const originals = [ALL_CASES[1]!, ALL_CASES[2]!, ALL_CASES[3]!]
    ALL_CASES[1] = { ...originals[0], owner_user_id: 21, $owner_name: 'Former Staff' } as unknown as (typeof originals)[0]
    ALL_CASES[2] = { ...originals[1], owner_user_id: 22, $owner_name: 'No Email' } as unknown as (typeof originals)[1]
    ALL_CASES[3] = { ...originals[2], owner_user_id: 23, $owner_name: 'Else Where' } as unknown as (typeof originals)[2]
    try {
      const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
      await drainUntilDone(started.jobId)
      const [job] = await rows<{ status: string; p: { usersCreated: number; errors: Array<{ message: string }> } }>('SELECT status, progress_payload p FROM bulk_jobs WHERE id = ?', [started.jobId])
      assert.equal(job!.status, 'succeeded')
      assert.equal(job!.p.usersCreated, 1)

      const made = await rows<{ id: string; org_id: string; is_active: number; name: string; role: string }>(
        'SELECT u.id, u.org_id, u.is_active, u.name, r.name AS role FROM users u JOIN role_definitions r ON r.id = u.role_definition_id WHERE u.email = ?',
        [former],
      )
      assert.equal(made.length, 1, 'stored lowercased, once')
      const [bystander] = await rows<{ n: number }>('SELECT COUNT(*) AS n FROM users WHERE email = ?', [`bystander.${stamp}@example.com`])
      assert.equal(Number(bystander!.n), 0, 'a Testiny user the import never references is not made')
      assert.deepEqual([made[0]!.org_id, Number(made[0]!.is_active), made[0]!.name, made[0]!.role], [SEED_ORG_ID, 0, 'Former Staff', 'Viewer'])
      const [owned] = await rows<{ assigned_to: string | null }>("SELECT assigned_to FROM test_cases WHERE project_id = ? AND external_id = '10002'", [target])
      assert.equal(owned!.assigned_to, made[0]!.id, "the new user is the case's Owner")
      const [mail] = await rows<{ n: number }>('SELECT COUNT(*) AS n FROM email_messages WHERE to_address = ?', [former])
      assert.equal(Number(mail!.n), 0, 'no invitation email')
      const [audit] = await rows<{ action: string; metadata: { importSource?: string; importSupplied?: string[]; silentInvite?: boolean } }>(
        "SELECT action, metadata FROM audit_log WHERE entity_type = 'user' AND entity_id = ? ORDER BY created_at LIMIT 1",
        [made[0]!.id],
      )
      assert.equal(audit!.action, 'user.invited')
      assert.equal(audit!.metadata.importSource, 'testiny')
      assert.deepEqual(audit!.metadata.importSupplied, ['email', 'name'])
      assert.equal(audit!.metadata.silentInvite, true)
      const messages = job!.p.errors.map((e) => e.message)
      assert.ok(messages.some((m) => m.includes(former) && /deactivated user/.test(m)), 'the report lists the created user')
      assert.ok(messages.some((m) => /OWNER_IN_OTHER_ORG/.test(m) && m.includes(elsewhere)))

      // No email, or another organisation's email: the case keeps the name in Testiny Owner, unassigned.
      const kept = await rows<{ assigned_to: string | null }>(
        "SELECT assigned_to FROM test_cases WHERE project_id = ? AND external_id IN ('10003', '10004') ORDER BY external_id",
        [target],
      )
      assert.deepEqual(kept.map((k) => k.assigned_to), [null, null])
      const [stillThere] = await rows<{ org_id: string }>('SELECT org_id FROM users WHERE id = ?', [otherUser])
      assert.equal(stillThere!.org_id, otherOrg, 'the other organisation keeps its user')

      // A re-run: the user now matches by email; nothing is created.
      const again = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
      await drainUntilDone(again.jobId)
      const [rerun] = await rows<{ p: { usersCreated: number } }>('SELECT progress_payload p FROM bulk_jobs WHERE id = ?', [again.jobId])
      assert.equal(rerun!.p.usersCreated, 0)
      const [n] = await rows<{ n: number }>('SELECT COUNT(*) AS n FROM users WHERE email = ?', [former])
      assert.equal(Number(n!.n), 1)
    } finally {
      stub.extraProfiles = []
      ALL_CASES[1] = originals[0]
      ALL_CASES[2] = originals[1]
      ALL_CASES[3] = originals[2]
    }
  })

  it("BUG-469: a job started by a project-limited key makes no users; the owner stays text; a later unlimited start makes them", async () => {
    const target = await newProject('users-limited')
    const former = `limited.former.${stamp}@example.com`
    stub.extraProfiles = [{ id: 7121, user_id: 121, email: former, first_name: 'Limited', last_name: 'Former' }]
    const original = ALL_CASES[1]!
    ALL_CASES[1] = { ...original, owner_user_id: 121, $owner_name: 'Limited Former' } as unknown as typeof original
    try {
      // As the route starts it for a project-limited key: createFields false (WI-188 rider), createUsers false (BUG-469).
      const started = await start.startTestinyImport({
        actorId: SEED_ADMIN_ID,
        projectId: target,
        address,
        apiKey: KEY,
        testinyProjectId: TESTINY_PROJECT,
        options: { createFields: false },
        createUsers: false,
      })
      await drainUntilDone(started.jobId)
      const [job] = await rows<{ status: string; payload: { options?: { createUsers?: boolean } }; p: { usersCreated: number; errors: Array<{ message: string }> } }>(
        'SELECT status, payload, progress_payload p FROM bulk_jobs WHERE id = ?',
        [started.jobId],
      )
      assert.equal(job!.status, 'succeeded')
      assert.equal(job!.p.usersCreated ?? 0, 0)
      assert.equal(job!.payload.options?.createUsers, false, 'the job carries the switch')
      const [made] = await rows<{ n: number }>('SELECT COUNT(*) AS n FROM users WHERE email = ?', [former])
      assert.equal(Number(made!.n), 0, 'no user made')
      const [owned] = await rows<{ assigned_to: string | null }>("SELECT assigned_to FROM test_cases WHERE project_id = ? AND external_id = '10002'", [target])
      assert.equal(owned!.assigned_to, null, 'the case is unassigned')
      const warning = job!.p.errors.map((e) => e.message).find((m) => m.includes(former))
      assert.ok(warning && /USER_NOT_CREATED/.test(warning) && /limited/.test(warning), `the report warns: ${warning}`)
      assert.ok(warning!.endsWith('Their cases keep the name as text in Testiny Owner where that field is imported.'))
      // Case 10001 keeps the stub's default owner, Testiny user 11 (noel.quadri@example.com), a user of the org already:
      // matching by email is unchanged.
      const [known] = await rows<{ id: string }>('SELECT id FROM users WHERE email = ?', ['noel.quadri@example.com'])
      assert.ok(known, 'the seed has Testiny user 11 as an org user')
      const [matched] = await rows<{ assigned_to: string | null }>("SELECT assigned_to FROM test_cases WHERE project_id = ? AND external_id = '10001'", [target])
      assert.equal(matched!.assigned_to, known!.id, 'an existing user is still matched')
      const [audit] = await rows<{ metadata: { options?: { createUsers?: boolean } } }>(
        "SELECT metadata FROM audit_log WHERE action = 'import.testiny_started' AND project_id = ? ORDER BY created_at DESC, id DESC LIMIT 1",
        [target],
      )
      assert.equal(audit!.metadata.options?.createUsers, false, 'the start audit row records it')

      // A later start of the same project without the switch (an unlimited key or the browser) makes the user: per job.
      const again = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
      await drainUntilDone(again.jobId)
      const [rerun] = await rows<{ payload: { options?: Record<string, unknown> }; p: { usersCreated: number } }>('SELECT payload, progress_payload p FROM bulk_jobs WHERE id = ?', [again.jobId])
      assert.equal(rerun!.p.usersCreated, 1)
      assert.equal(rerun!.payload.options, undefined, 'an all-defaults start still stores no options')
      const [n] = await rows<{ n: number }>('SELECT COUNT(*) AS n FROM users WHERE email = ?', [former])
      assert.equal(Number(n!.n), 1)
    } finally {
      stub.extraProfiles = []
      ALL_CASES[1] = original
    }
  })

  it("BUG-570: a job started by a project-limited key adds no field options; unlisted values are left off with a warning", async () => {
    const target = await newProject('options-limited')
    const fieldsSvc = await import('./CustomFieldService')
    // An organisation dropdown named as the stub's Testiny Type field, so the plan matches it by name on the project.
    const type = await fieldsSvc.createFieldDefinition({ actorId: SEED_ADMIN_ID, name: 'Testiny Type', type: 'Text', asDropdown: true, values: ['Manual'], projectIds: [target] })
    const selection = { caseIds: [10001, 10002, 10003, 10004] }
    const typeValues = async () =>
      new Map(
        (
          await rows<{ external_id: string; value_text: string | null }>(
            `SELECT c.external_id, (SELECT v.value_text FROM case_custom_field_values v WHERE v.case_id = c.id AND v.field_id = ? LIMIT 1) AS value_text
               FROM test_cases c WHERE c.project_id = ? ORDER BY c.external_id`,
            [type.id, target],
          )
        ).map((r) => [r.external_id, r.value_text]),
      )
    const optionsOf = async () => (await rows<{ o: string[] }>('SELECT options_json o FROM custom_field_definitions WHERE id = ?', [type.id]))[0]!.o
    // As the route starts it for a project-limited key: createFields false (WI-188 rider), no users (BUG-469), no options (BUG-570).
    const started = await start.startTestinyImport({
      actorId: SEED_ADMIN_ID,
      projectId: target,
      address,
      apiKey: KEY,
      testinyProjectId: TESTINY_PROJECT,
      selection,
      options: { createFields: false },
      createUsers: false,
      addFieldOptions: false,
    })
    await drainUntilDone(started.jobId)
    const [job] = await rows<{ status: string; payload: { options?: { addFieldOptions?: boolean } }; p: { created: number; errors: Array<{ row: number; message: string }> } }>(
      'SELECT status, payload, progress_payload p FROM bulk_jobs WHERE id = ?',
      [started.jobId],
    )
    assert.equal(job!.status, 'succeeded')
    assert.equal(job!.p.created, 4, 'every case imported')
    assert.equal(job!.payload.options?.addFieldOptions, false, 'the job carries the switch')
    assert.deepEqual(await optionsOf(), ['Manual'], 'the list is unchanged')
    const [audits] = await rows<{ n: number }>("SELECT COUNT(*) AS n FROM audit_log WHERE entity_id = ? AND action = 'custom_field.updated'", [type.id])
    assert.equal(Number(audits!.n), 0, 'no custom_field.updated row for the field')
    const values = await typeValues()
    assert.deepEqual(
      [...values],
      [['10001', null], ['10002', 'Manual'], ['10003', null], ['10004', 'Manual']],
      'FUNCTIONAL cases have no value; Manual cases keep theirs',
    )
    const warnings = job!.p.errors.filter((e) => e.message.includes('OPTION_NOT_ADDED'))
    assert.equal(warnings.length, 1, `one warning per value: ${JSON.stringify(warnings)}`)
    assert.equal(warnings[0]!.row, 0)
    assert.equal(
      warnings[0]!.message,
      'Warning: OPTION_NOT_ADDED: "FUNCTIONAL" isn\'t an option of the Testlane field "Testiny Type" and wasn\'t added: this import was started with an API key limited to some projects, which can\'t change the organisation\'s fields. Its cases were imported without that value.',
    )
    const [audit] = await rows<{ metadata: { options?: { addFieldOptions?: boolean } } }>(
      "SELECT metadata FROM audit_log WHERE project_id = ? AND action = 'import.testiny_started' AND JSON_EXTRACT(metadata, '$.jobId') = ?",
      [target, started.jobId],
    )
    assert.equal(audit!.metadata.options?.addFieldOptions, false, 'the start audit row records it')

    // A later start of the same project without the switch (an unlimited key or the browser) adds the option: per job.
    const again = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT, selection })
    await drainUntilDone(again.jobId)
    const [rerun] = await rows<{ status: string; payload: { options?: { addFieldOptions?: boolean } } }>('SELECT status, payload FROM bulk_jobs WHERE id = ?', [again.jobId])
    assert.equal(rerun!.status, 'succeeded')
    assert.equal(rerun!.payload.options?.addFieldOptions, undefined)
    assert.deepEqual([...(await optionsOf())].sort(), ['FUNCTIONAL', 'Manual'], 'an unlimited start adds the value')
    assert.equal((await typeValues()).get('10001'), 'FUNCTIONAL')
  })

  // ── WI-186 review fixes: a selected import touches only its own cases ────────────────────────────────────────────

  it('WI-186 review: a selected import links, comments and makes users for its chosen cases only, never the rest of the project', async () => {
    const target = await newProject('links-sel')
    svc.testinyImportLimits.sliceCases = 2_000
    // First the whole project, with no links, comments or unknown users yet.
    const whole = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
    await drainUntilDone(whole.jobId)
    // Now Testiny has links and comments on 10001 (chosen) and 10599 (not chosen), and 10599's owner isn't in Testlane.
    const outsider = `outsider.${stamp}@example.com`
    stub.workItems = [{ id: 901, integration_id: 1, workitem_key: 'SEL-1', workitem_summary: 'Chosen', workitem_type: 'REQUIREMENT' }]
    stub.workItemLinks = [{ workitem_id: 901, testcase_id: 10001 }, { workitem_id: 901, testcase_id: 10599 }]
    stub.comments = [
      { id: 9201, text: 'On the chosen case', created_by: 11, comment_testcase_values: { comment_id: 9201, testcase_id: 10001 } },
      { id: 9202, text: 'On another case', created_by: 11, comment_testcase_values: { comment_id: 9202, testcase_id: 10599 } },
    ]
    stub.extraProfiles = [{ id: 7031, user_id: 31, email: outsider, first_name: 'Out', last_name: 'Sider' }]
    const original = ALL_CASES[598]!
    ALL_CASES[598] = { ...original, owner_user_id: 31, $owner_name: 'Out Sider' } as unknown as typeof original
    stub.workItemMapReads = 0
    stub.commentReads = 0
    const askedFor: number[] = []
    const watch = stub.onWorkItemMap
    stub.onWorkItemMap = (ids) => askedFor.push(...ids)
    try {
      const chosen = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT, selection: { caseIds: [10001, 10002] } })
      await drainUntilDone(chosen.jobId)
      const [job] = await rows<{ status: string; p: { requirementsLinked: number; commentsImported: number; usersCreated: number } }>('SELECT status, progress_payload p FROM bulk_jobs WHERE id = ?', [chosen.jobId])
      assert.equal(job!.status, 'succeeded')
      assert.deepEqual([job!.p.requirementsLinked, job!.p.commentsImported, job!.p.usersCreated], [1, 1, 0])
      assert.equal(stub.workItemMapReads, 1, 'one mapping read, for the one case page of the selection')
      assert.deepEqual([...new Set(askedFor)].sort(), [10001, 10002], 'the mapping read names only the chosen cases')
      assert.equal(stub.commentReads, 2, 'the comments and the attachments (WI-185) each read the one page')
      const linked = await rows<{ ext: string }>(
        'SELECT c.external_id ext FROM case_requirements cr JOIN test_cases c ON c.id = cr.test_case_id WHERE c.project_id = ?',
        [target],
      )
      assert.deepEqual(linked.map((l) => l.ext), ['10001'])
      const commented = await rows<{ ext: string }>('SELECT c.external_id ext FROM case_comments cc JOIN test_cases c ON c.id = cc.test_case_id WHERE c.project_id = ?', [target])
      assert.deepEqual(commented.map((c) => c.ext), ['10001'])
      const [n] = await rows<{ n: number }>('SELECT COUNT(*) AS n FROM users WHERE email = ?', [outsider])
      assert.equal(Number(n!.n), 0, "10599's owner is not made: 10599 wasn't chosen")
    } finally {
      stub.workItems = []
      stub.workItemLinks = []
      stub.comments = []
      stub.extraProfiles = []
      stub.onWorkItemMap = watch
      ALL_CASES[598] = original
    }
  })

  it('WI-186 review: with SSO enforced, an owner off the SSO domains keeps the Testiny Owner text with a warning; one on it is made', async () => {
    const target = await newProject('users-sso')
    svc.testinyImportLimits.sliceCases = 2_000
    const offDomain = `contractor.${stamp}@example.com`
    const onDomain = `former.sso.${stamp}@example.com`
    stub.extraProfiles = [
      { id: 7041, user_id: 41, email: offDomain, first_name: 'Con', last_name: 'Tractor' },
      { id: 7042, user_id: 42, email: onDomain, first_name: 'Former', last_name: 'Sso' },
    ]
    const originals = [ALL_CASES[1]!, ALL_CASES[2]!]
    ALL_CASES[1] = { ...originals[0], owner_user_id: 41, $owner_name: 'Con Tractor' } as unknown as (typeof originals)[0]
    ALL_CASES[2] = { ...originals[1], owner_user_id: 42, $owner_name: 'Former Sso' } as unknown as (typeof originals)[1]
    const cas = process.env.CAS_ENABLED
    process.env.CAS_ENABLED = 'true'
    try {
      const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
      await drainUntilDone(started.jobId)
      const [job] = await rows<{ status: string; p: { usersCreated: number; errors: Array<{ message: string }> } }>('SELECT status, progress_payload p FROM bulk_jobs WHERE id = ?', [started.jobId])
      assert.equal(job!.status, 'succeeded')
      assert.equal(job!.p.usersCreated, 1)
      assert.ok(job!.p.errors.some((e) => /USER_NOT_CREATED/.test(e.message) && e.message.includes(offDomain) && /SSO/.test(e.message)), 'the refusal is in the report')
      const [off] = await rows<{ n: number }>('SELECT COUNT(*) AS n FROM users WHERE email = ?', [offDomain])
      assert.equal(Number(off!.n), 0)
      const [on] = await rows<{ id: string; is_active: number; password_hash: string | null }>('SELECT id, is_active, password_hash FROM users WHERE email = ?', [onDomain])
      assert.equal(Number(on!.is_active), 0)
      const owners = await rows<{ ext: string; assigned_to: string | null }>("SELECT external_id ext, assigned_to FROM test_cases WHERE project_id = ? AND external_id IN ('10002', '10003') ORDER BY external_id", [target])
      assert.deepEqual(owners.map((o) => [o.ext, o.assigned_to]), [['10002', null], ['10003', on!.id]])
      const [mail] = await rows<{ n: number }>('SELECT COUNT(*) AS n FROM email_messages WHERE to_address IN (?, ?)', [offDomain, onDomain])
      assert.equal(Number(mail!.n), 0, 'no SSO invite either')
    } finally {
      if (cas === undefined) delete process.env.CAS_ENABLED
      else process.env.CAS_ENABLED = cas
      stub.extraProfiles = []
      ALL_CASES[1] = originals[0]
      ALL_CASES[2] = originals[1]
    }
  })

  // BUG-461 (task-03): one part off at a time, so a switch wired to the wrong phase fails.
  async function includeOneOff(part: 'links' | 'comments') {
    const target = await newProject(`include-no-${part}`)
    svc.testinyImportLimits.sliceCases = 2_000
    const commenter = `commenter.${part}.${stamp}@example.com`
    stub.workItems = [{ id: 951, integration_id: 1, workitem_key: 'OFF-1', workitem_summary: 'Off', workitem_type: 'REQUIREMENT' }]
    stub.workItemLinks = [{ workitem_id: 951, testcase_id: 10001 }]
    stub.comments = [{ id: 9301, text: 'Wanted or not', created_by: 51, comment_testcase_values: { comment_id: 9301, testcase_id: 10001 } }]
    stub.extraProfiles = [{ id: 7051, user_id: 51, email: commenter, first_name: 'Com', last_name: 'Menter' }]
    stub.workItemMapReads = 0
    stub.commentReads = 0
    try {
      const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT, options: { include: { [part]: false } } })
      await drainUntilDone(started.jobId)
      const [job] = await rows<{ status: string; p: { requirementsLinked: number; commentsImported: number } }>('SELECT status, progress_payload p FROM bulk_jobs WHERE id = ?', [started.jobId])
      const requirements = await rows<{ key: string; case_ext: string }>(
        `SELECT r.external_key \`key\`, c.external_id case_ext FROM requirements r
           LEFT JOIN case_requirements cr ON cr.requirement_id = r.id LEFT JOIN test_cases c ON c.id = cr.test_case_id WHERE r.project_id = ?`,
        [target],
      )
      const comments = await rows<{ case_ext: string; author_id: string | null; body: string }>(
        'SELECT c.external_id case_ext, cc.author_id, cc.body FROM case_comments cc JOIN test_cases c ON c.id = cc.test_case_id WHERE c.project_id = ?',
        [target],
      )
      const [author] = await rows<{ id: string; is_active: number }>('SELECT id, is_active FROM users WHERE email = ?', [commenter])
      const seen = { status: job!.status, requirementsLinked: job!.p.requirementsLinked, commentsImported: job!.p.commentsImported, mapReads: stub.workItemMapReads, commentReads: stub.commentReads, requirements, comments: comments.length, author: author ? { active: Number(author.is_active) } : null }
      console.log(`BUG-461 include ${part} off: ${JSON.stringify(seen)}`)
      assert.equal(job!.status, 'succeeded')
      return { requirements, comments, author, job: job!.p }
    } finally {
      stub.workItems = []
      stub.workItemLinks = []
      stub.comments = []
      stub.extraProfiles = []
    }
  }

  it("WI-186, WI-177 (D7; BUG-461): include.links set false skips the links phase only; the comments phase still runs", async () => {
    const { requirements, comments, author, job } = await includeOneOff('links')
    assert.equal(job.requirementsLinked, 0)
    assert.equal(stub.workItemMapReads, 0, 'Testiny is never asked for the links')
    assert.deepEqual(requirements, [], 'no requirement')
    assert.equal(job.commentsImported, 1)
    assert.ok(stub.commentReads > 0, 'the comments were read')
    assert.equal(comments.length, 1)
    assert.equal(comments[0]!.case_ext, '10001')
    assert.equal(comments[0]!.body, 'Wanted or not')
    assert.ok(author, 'the comment author was made (task-04)')
    assert.equal(comments[0]!.author_id, author!.id, 'the comment is by its Testiny author')
  })

  it("WI-186, WI-177 (D7; BUG-461): include.comments set false skips the comments phase only, and no comment author is made; the links phase still runs", async () => {
    const { requirements, comments, author, job } = await includeOneOff('comments')
    assert.equal(job.commentsImported, 0)
    assert.equal(stub.commentReads, 3, 'only the attachments phase reads them, once per page (WI-185)')
    assert.equal(comments.length, 0)
    assert.equal(author, undefined, 'no user for an author who only wrote comments')
    assert.equal(job.requirementsLinked, 1)
    assert.ok(stub.workItemMapReads > 0, 'the links were read')
    assert.deepEqual(requirements.map((r) => [r.key, r.case_ext]), [['OFF-1', '10001']])
  })

  // ── WI-187 task-01: test plans ───────────────────────────────────────────────────────────────────────────────────

  async function planRows(projectId: string) {
    return rows<{ id: string; title: string; description: string | null; created_by: string; created_at: Date; updated_at: Date; external_id: string; status: string; query_definition: unknown; n: number }>(
      `SELECT p.id, p.title, p.description, p.created_by, p.created_at, p.updated_at, p.external_id, p.status, p.query_definition,
              (SELECT COUNT(*) FROM test_plan_cases pc WHERE pc.test_plan_id = p.id) n
         FROM test_plans p WHERE p.project_id = ? ORDER BY p.external_id`,
      [projectId],
    )
  }

  it('WI-187: a plan brings its cases in Testiny order with author and dates; a query plan keeps its query; a re-run adds only what it lacks', async () => {
    const target = await newProject('plans')
    stub.plans = [
      { id: 31, project_id: TESTINY_PROJECT, title: 'Release 11.0 regression', description: JSON.stringify({ t: 'slate', v: 1, c: [{ t: 'p', children: [{ text: 'Before go-live' }] }] }), created_by: 11, created_at: '2026-04-01T08:00:00.000Z', modified_at: '2026-04-03T09:30:00.000Z' },
      { id: 32, project_id: TESTINY_PROJECT, title: 'Smoke (query)', query: { priority: { op: 'in', value: [1] } }, created_by: 999 },
    ]
    stub.planCases = { 31: [{ id: 10003, sort_index: 2 }, { id: 10001, sort_index: 0 }, { id: 10002, sort_index: 1 }] }
    stub.planReads = 0
    svc.testinyImportLimits.sliceCases = 250
    try {
      const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
      await drainUntilDone(started.jobId)
      const [job] = await rows<{ status: string; p: { plansImported: number; errors: Array<{ message: string }> } }>('SELECT status, progress_payload p FROM bulk_jobs WHERE id = ?', [started.jobId])
      assert.equal(job!.status, 'succeeded')
      assert.equal(job!.p.plansImported, 2)
      const plans = await planRows(target)
      assert.deepEqual(plans.map((p) => [p.external_id, p.title, Number(p.n), p.status]), [['31', 'Release 11.0 regression', 3, 'draft'], ['32', 'Smoke (query)', 0, 'draft']])
      const [noel] = await rows<{ id: string }>("SELECT id FROM users WHERE LOWER(email) = 'noel.quadri@example.com'", [])
      assert.equal(plans[0]!.created_by, noel!.id, 'the matched author')
      assert.equal(new Date(plans[0]!.created_at).toISOString(), '2026-04-01T08:00:00.000Z')
      assert.equal(new Date(plans[0]!.updated_at).toISOString(), '2026-04-03T09:30:00.000Z')
      assert.equal(plans[0]!.description, 'Before go-live')
      const order = await rows<{ ext: string }>(
        'SELECT c.external_id ext FROM test_plan_cases pc JOIN test_cases c ON c.id = pc.test_case_id WHERE pc.test_plan_id = ? ORDER BY pc.position',
        [plans[0]!.id],
      )
      assert.deepEqual(order.map((o) => o.ext), ['10001', '10002', '10003'], "Testiny's order")
      assert.equal(plans[1]!.created_by, SEED_ADMIN_ID, 'an unmatched author: the importer')
      assert.equal(plans[1]!.description, 'Testiny query: {"priority":{"op":"in","value":[1]}}')
      assert.equal(plans[1]!.query_definition, null, 'never a Testlane query definition')
      const queryWarnings = job!.p.errors.filter((e) => /PLAN_QUERY_NOT_IMPORTED/.test(e.message))
      assert.equal(queryWarnings.length, 1)

      // A re-run: no second plan; a case Testiny added to plan 31 since is added after the plan's own.
      stub.planCases = { 31: [...stub.planCases[31]!, { id: 10004, sort_index: -5 }] }
      const again = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
      await drainUntilDone(again.jobId)
      const [rerun] = await rows<{ p: { plansImported: number } }>('SELECT progress_payload p FROM bulk_jobs WHERE id = ?', [again.jobId])
      assert.equal(rerun!.p.plansImported, 0)
      const after = await planRows(target)
      assert.equal(after.length, 2)
      const order2 = await rows<{ ext: string }>(
        'SELECT c.external_id ext FROM test_plan_cases pc JOIN test_cases c ON c.id = pc.test_case_id WHERE pc.test_plan_id = ? ORDER BY pc.position',
        [after[0]!.id],
      )
      assert.deepEqual(order2.map((o) => o.ext), ['10001', '10002', '10003', '10004'], 'kept, with the new case after them')
    } finally {
      stub.plans = []
      stub.planCases = {}
    }
  })

  it('WI-187: a plan with 12,000 cases imports whole', async () => {
    const target = await newProject('plan-12k')
    // 12,000 more Testiny cases already in the project (an earlier import), written directly to keep the spec quick.
    const { createId } = await import('../src/utils/id')
    const big = Array.from({ length: 12_000 }, (_, i) => 200_001 + i)
    for (let i = 0; i < big.length; i += 1_000) {
      const part = big.slice(i, i + 1_000)
      await pool!.query(
        'INSERT INTO test_cases (id, case_ref, project_id, title, external_source, external_id, position) VALUES ?',
        [part.map((n, j) => [createId(), `TC-${n}`, target, `Big plan case ${n}`, 'testiny', String(n), 100_000 + i + j])],
      )
    }
    stub.plans = [{ id: 41, project_id: TESTINY_PROJECT, title: 'Everything', created_by: 11 }]
    stub.planCases = { 41: big.map((id) => ({ id })) }
    try {
      const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
      await drainUntilDone(started.jobId)
      const [job] = await rows<{ status: string }>('SELECT status FROM bulk_jobs WHERE id = ?', [started.jobId])
      assert.equal(job!.status, 'succeeded')
      const plans = await planRows(target)
      assert.equal(plans.length, 1)
      assert.equal(Number(plans[0]!.n), 12_000)
    } finally {
      stub.plans = []
      stub.planCases = {}
    }
  })

  // ── WI-187 task-02: milestones ───────────────────────────────────────────────────────────────────────────────────

  it('WI-187: two milestones arrive with due dates and authors, listed by GET …/milestones; a re-run creates none', async () => {
    const target = await newProject('milestones')
    stub.milestones = [
      { id: 61, project_id: TESTINY_PROJECT, title: 'Release 11.0', start_date: '2026-11-01', due_date: '2026-12-01', created_by: 11, created_at: '2026-10-01T10:00:00.000Z', status: 'OPEN' },
      { id: 62, project_id: TESTINY_PROJECT, title: 'Release 11.1', description: 'Patch', due_date: '2027-01-15T00:00:00.000Z', created_by: 999 },
    ]
    try {
      const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
      await drainUntilDone(started.jobId)
      const [job] = await rows<{ status: string; p: { milestonesImported: number; errors: Array<{ message: string }> } }>('SELECT status, progress_payload p FROM bulk_jobs WHERE id = ?', [started.jobId])
      assert.equal(job!.status, 'succeeded')
      assert.equal(job!.p.milestonesImported, 2)
      const { listMilestones } = await import('./MilestoneService')
      const listed = (await listMilestones({ actorId: SEED_ADMIN_ID, projectId: target })).milestones
      const byTitle = new Map(listed.map((m) => [m.title, m]))
      assert.equal(byTitle.get('Release 11.0')?.dueDate, '2026-12-01')
      assert.equal(byTitle.get('Release 11.0')?.description, 'Starts 2026-11-01.')
      assert.equal(byTitle.get('Release 11.1')?.dueDate, '2027-01-15')
      const authors = await rows<{ external_id: string; created_by: string; created_at: Date }>('SELECT external_id, created_by, created_at FROM milestones WHERE project_id = ? ORDER BY external_id', [target])
      const [noel] = await rows<{ id: string }>("SELECT id FROM users WHERE LOWER(email) = 'noel.quadri@example.com'", [])
      assert.deepEqual(authors.map((a) => [a.external_id, a.created_by]), [['61', noel!.id], ['62', SEED_ADMIN_ID]])
      assert.equal(new Date(authors[0]!.created_at).toISOString(), '2026-10-01T10:00:00.000Z')
      assert.ok(job!.p.errors.some((e) => /milestone 61 "Release 11.0" was "OPEN"/.test(e.message)), 'the status is in the report')

      const again = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
      await drainUntilDone(again.jobId)
      const [rerun] = await rows<{ p: { milestonesImported: number } }>('SELECT progress_payload p FROM bulk_jobs WHERE id = ?', [again.jobId])
      assert.equal(rerun!.p.milestonesImported, 0)
      const [n] = await rows<{ n: number }>('SELECT COUNT(*) n FROM milestones WHERE project_id = ?', [target])
      assert.equal(Number(n!.n), 2)
    } finally {
      stub.milestones = []
    }
  })

  it('WI-187 task-06: a milestone status and progress row comes with the import that creates it; a re-run adds none', async () => {
    const target = await newProject('milestone-status-once')
    svc.testinyImportLimits.sliceCases = 2_000
    stub.milestones = [{ id: 63, project_id: TESTINY_PROJECT, title: 'Release 11.2', due_date: '2027-02-01', status: 'IN_PROGRESS', progress: 40, created_by: 11 }]
    const statusRows = (errors: Array<{ message: string }>) => errors.filter((e) => /milestone 63 "Release 11\.2" was "IN_PROGRESS", 40% done/.test(e.message))
    try {
      const first = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
      await drainUntilDone(first.jobId)
      const [one] = await rows<{ status: string; p: { milestonesImported: number; warningCount: number; errors: Array<{ message: string }> } }>('SELECT status, progress_payload p FROM bulk_jobs WHERE id = ?', [first.jobId])
      const again = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
      await drainUntilDone(again.jobId)
      const [two] = await rows<{ status: string; p: { milestonesImported: number; warningCount: number; errors: Array<{ message: string }> } }>('SELECT status, progress_payload p FROM bulk_jobs WHERE id = ?', [again.jobId])
      const milestoneRows = two!.p.errors.filter((e) => /milestone/i.test(e.message))
      console.log(`Task-06: ${JSON.stringify({ first: { imported: one!.p.milestonesImported, statusRows: statusRows(one!.p.errors).length, warnings: one!.p.warningCount }, rerun: { imported: two!.p.milestonesImported, milestoneRows, warnings: two!.p.warningCount } })}`)
      assert.equal(one!.status, 'succeeded')
      assert.equal(one!.p.milestonesImported, 1)
      assert.equal(statusRows(one!.p.errors).length, 1, 'the first import reports the status and progress')
      assert.equal(two!.status, 'succeeded')
      assert.equal(two!.p.milestonesImported, 0)
      assert.deepEqual(milestoneRows, [], 'the re-run adds no milestone row')
      assert.equal(two!.p.warningCount, one!.p.warningCount - 1, 'the re-run has exactly one warning fewer: the status row')
    } finally {
      stub.milestones = []
    }
  })

  it('WI-187: a Testiny without milestones (404) imports none, without a warning', async () => {
    const target = await newProject('no-milestones')
    stub.milestonesRoute = 'missing'
    try {
      const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
      await drainUntilDone(started.jobId)
      const [job] = await rows<{ status: string; p: { milestonesImported: number; errors: Array<{ message: string }> } }>('SELECT status, progress_payload p FROM bulk_jobs WHERE id = ?', [started.jobId])
      assert.equal(job!.status, 'succeeded')
      assert.equal(job!.p.milestonesImported, 0)
      assert.equal(job!.p.errors.filter((e) => /milestone/i.test(e.message)).length, 0)
    } finally {
      stub.milestonesRoute = 'ok'
    }
  })

  // ── WI-187 review fixes ──────────────────────────────────────────────────────────────────────────────────────────

  it('WI-187 review: with a selection only whole plans come over, a plan with an unchosen case is skipped, and milestones are skipped with one note', async () => {
    const target = await newProject('plans-selection')
    stub.plans = [
      { id: 71, project_id: TESTINY_PROJECT, title: 'Whole', created_by: 11 },
      { id: 72, project_id: TESTINY_PROJECT, title: 'Partial', created_by: 11 },
      { id: 73, project_id: TESTINY_PROJECT, title: 'Query (empty)', query: { priority: { op: 'in', value: [1] } }, created_by: 11 },
    ]
    stub.planCases = { 71: [{ id: 10002 }, { id: 10001 }], 72: [{ id: 10001 }, { id: 10003 }] }
    stub.milestones = [{ id: 81, project_id: TESTINY_PROJECT, title: 'Release 12.0', due_date: '2027-03-01', created_by: 11 }]
    try {
      const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT, selection: { caseIds: [10001, 10002] } })
      await drainUntilDone(started.jobId)
      const [job] = await rows<{ status: string; p: { plansImported: number; milestonesImported: number; errors: Array<{ message: string }> } }>('SELECT status, progress_payload p FROM bulk_jobs WHERE id = ?', [started.jobId])
      const skipped = job!.p.errors.filter((e) => /PLAN_PARTIAL_SKIPPED/.test(e.message)).map((e) => e.message)
      const milestoneNotes = job!.p.errors.filter((e) => /MILESTONES_SKIPPED/.test(e.message))
      console.log(`WI-187 selection: ${JSON.stringify({ status: job!.status, plans: job!.p.plansImported, milestones: job!.p.milestonesImported, skipped, milestoneNotes: milestoneNotes.length })}`)
      assert.equal(job!.status, 'succeeded')
      assert.equal(job!.p.plansImported, 1)
      const plans = await planRows(target)
      assert.deepEqual(plans.map((p) => [p.external_id, Number(p.n)]), [['71', 2]], 'only the plan whose cases were all chosen')
      assert.equal(skipped.length, 2)
      assert.match(skipped[0]!, /Testiny plan 72 "Partial".*1 of its 2 cases wasn't chosen/)
      assert.match(skipped[1]!, /Testiny plan 73 "Query \(empty\)".*it lists no cases/)
      assert.equal(milestoneNotes.length, 1)
      assert.equal(job!.p.milestonesImported, 0)
      const [n] = await rows<{ n: number }>('SELECT COUNT(*) n FROM milestones WHERE project_id = ?', [target])
      assert.equal(Number(n!.n), 0)
    } finally {
      stub.plans = []
      stub.planCases = {}
      stub.milestones = []
    }
  })

  it('WI-187 review: a plan whose case read runs past the slice budget is read again by the next slice, and comes over whole', async () => {
    const target = await newProject('plans-yield')
    // 300 cases: two pages of the plan read (250 a page).
    stub.plans = [{ id: 91, project_id: TESTINY_PROJECT, title: 'Paged', created_by: 11 }]
    stub.planCases = { 91: Array.from({ length: 300 }, (_, i) => ({ id: FIRST_CASE + i, sort_index: i })) }
    const ms = svc.testinyImportLimits.sliceMs
    svc.testinyImportLimits.sliceCases = 2_000
    // The first time the plan's first page is answered, the slice's time runs out (as a deploy's stop would end it).
    let stopped = false
    stub.onPlanCasePage = (offset) => {
      if (offset === 0 && !stopped) {
        stopped = true
        svc.testinyImportLimits.sliceMs = 0
      }
    }
    let afterStop: { phase: string; plansAfterId: number; plans: number } | undefined
    try {
      const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
      await drainUntilDone(started.jobId, async () => {
        if (stopped && svc.testinyImportLimits.sliceMs === 0) {
          const [j] = await rows<{ p: { phase: string; plansAfterId: number } }>('SELECT progress_payload p FROM bulk_jobs WHERE id = ?', [started.jobId])
          afterStop = { phase: j!.p.phase, plansAfterId: j!.p.plansAfterId, plans: (await planRows(target)).length }
          svc.testinyImportLimits.sliceMs = ms
        }
      })
      const plans = await planRows(target)
      console.log(`WI-187 plan read stopped: ${JSON.stringify({ afterStop, plans: plans.map((p) => [p.external_id, Number(p.n)]) })}`)
      assert.deepEqual(afterStop, { phase: 'plans', plansAfterId: 0, plans: 0 }, 'the slice handed the job back before writing the plan')
      assert.deepEqual(plans.map((p) => [p.external_id, Number(p.n)]), [['91', 300]])
    } finally {
      svc.testinyImportLimits.sliceMs = ms
      stub.onPlanCasePage = undefined
      stub.plans = []
      stub.planCases = {}
    }
  })

  // ── WI-177 (D7; Riley's ask 2026-11-13): leaving plans or milestones out ─────────────────────────────────────────

  for (const part of ['plans', 'milestones'] as const) {
    it(`WI-187, WI-177 (D7; Riley's ask 2026-11-13): include.${part} set false skips the ${part} phase; the other part still comes over`, async () => {
      const target = await newProject(`include-no-${part}`)
      svc.testinyImportLimits.sliceCases = 2_000
      stub.plans = [{ id: 95, project_id: TESTINY_PROJECT, title: 'Kept or left out', created_by: 11 }]
      stub.planCases = { 95: [{ id: 10001 }] }
      stub.milestones = [{ id: 96, project_id: TESTINY_PROJECT, title: 'Release 13.0', due_date: '2027-05-01', created_by: 11 }]
      stub.planReads = 0
      try {
        const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT, options: { include: { [part]: false } } })
        await drainUntilDone(started.jobId)
        const [job] = await rows<{ status: string; payload: { options?: { include?: unknown } }; p: { plansImported: number; milestonesImported: number } }>('SELECT status, payload, progress_payload p FROM bulk_jobs WHERE id = ?', [started.jobId])
        const [n] = await rows<{ plans: number; milestones: number }>(
          'SELECT (SELECT COUNT(*) FROM test_plans WHERE project_id = ?) plans, (SELECT COUNT(*) FROM milestones WHERE project_id = ?) milestones',
          [target, target],
        )
        const written = { plans: Number(n!.plans), milestones: Number(n!.milestones) }
        console.log(`WI-187 include ${part} off: ${JSON.stringify({ status: job!.status, include: job!.payload.options?.include, plansImported: job!.p.plansImported, milestonesImported: job!.p.milestonesImported, written, planReads: stub.planReads })}`)
        assert.equal(job!.status, 'succeeded')
        assert.deepEqual(job!.payload.options?.include, { [part]: false })
        if (part === 'plans') {
          assert.deepEqual(written, { plans: 0, milestones: 1 })
          assert.equal(stub.planReads, 0, 'Testiny is never asked for its plans')
        } else {
          assert.deepEqual(written, { plans: 1, milestones: 0 })
        }
      } finally {
        stub.plans = []
        stub.planCases = {}
        stub.milestones = []
      }
    })
  }

  // ── BUG-462 (task-04): a job running when the WI-186 update deploys ─────────────────────────────────────────────────

  it('BUG-462: a job saved before the links-and-comments update, past its first page, ends with one warning that a re-run brings the rest; a fresh job has none', async () => {
    const target = await newProject('before-update')
    svc.testinyImportLimits.sliceCases = 250
    try {
      const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
      // One slice: the first page of 250 cases is committed and the job yields in `cases`.
      await jobs.drainBulkJobs({ limit: 5 })
      const [mid] = await rows<{ status: string; p: { phase: string; lastDoneId: number } }>('SELECT status, progress_payload p FROM bulk_jobs WHERE id = ?', [started.jobId])
      assert.equal(mid!.p.phase, 'cases')
      assert.ok(mid!.p.lastDoneId > 0, 'a case page was committed')
      // The progress as a slice before WI-186 saved it: none of the keys WI-186 and WI-187 added.
      await pool!.query(
        `UPDATE bulk_jobs SET progress_payload = JSON_REMOVE(progress_payload, '$.orderPages', '$.orderAfterFolder', '$.workItemsPage', '$.commentsPage',
           '$.requirementsLinked', '$.defectsLinked', '$.commentsImported', '$.usersCreated', '$.plansImported', '$.milestonesImported', '$.plansAfterId') WHERE id = ?`,
        [started.jobId],
      )
      await drainUntilDone(started.jobId)
      const [job] = await rows<{ status: string; p: { pagesBeforeUpdate?: boolean; warningCount: number; errors: Array<{ row: number; message: string }> } }>('SELECT status, progress_payload p FROM bulk_jobs WHERE id = ?', [started.jobId])
      const notes = job!.p.errors.filter((e) => e.message === svc.TESTINY_PAGES_BEFORE_UPDATE_WARNING)
      console.log(`BUG-462 across the update: ${JSON.stringify({ status: job!.status, flag: job!.p.pagesBeforeUpdate, warnings: job!.p.warningCount, notes })}`)
      assert.equal(job!.status, 'succeeded')
      assert.equal(job!.p.pagesBeforeUpdate, true)
      assert.equal(notes.length, 1)
      assert.equal(notes[0]!.row, 0)

      // A fresh job (a re-run) never carries it, though its `orderPages` is 0 until its first page.
      const again = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
      await drainUntilDone(again.jobId)
      const [fresh] = await rows<{ status: string; p: { pagesBeforeUpdate?: boolean; errors: Array<{ message: string }> } }>('SELECT status, progress_payload p FROM bulk_jobs WHERE id = ?', [again.jobId])
      assert.equal(fresh!.status, 'succeeded')
      assert.equal(fresh!.p.pagesBeforeUpdate, undefined)
      assert.equal(fresh!.p.errors.filter((e) => e.message === svc.TESTINY_PAGES_BEFORE_UPDATE_WARNING).length, 0)
    } finally {
      svc.testinyImportLimits.sliceCases = 2_000
    }
  })

  it('BUG-462: a job saved before the update in an early phase (no case page committed) ends without the warning', async () => {
    const target = await newProject('before-update-early')
    svc.testinyImportLimits.sliceCases = 2_000
    const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
    // As a slice before WI-186 would leave a job still at its fields: a phase, no `orderPages`, `lastDoneId` 0.
    await pool!.query(
      `UPDATE bulk_jobs SET progress_payload = JSON_OBJECT('phase', 'fields', 'processed', 0, 'total', 600, 'lastDoneId', 0, 'created', 0, 'updated', 0, 'existing', 0,
         'errorCount', 0, 'warningCount', 0, 'folderIdByPath', JSON_OBJECT(), 'createdFolderIds', JSON_ARRAY(), 'foldersCreated', JSON_ARRAY(), 'createdFieldIds', JSON_ARRAY(),
         'errors', JSON_ARRAY(), 'richText', 'full', 'message', 'Reading custom fields from Testiny…') WHERE id = ?`,
      [started.jobId],
    )
    await drainUntilDone(started.jobId)
    const [job] = await rows<{ status: string; p: { pagesBeforeUpdate?: boolean; errors: Array<{ message: string }> } }>('SELECT status, progress_payload p FROM bulk_jobs WHERE id = ?', [started.jobId])
    assert.equal(job!.status, 'succeeded')
    assert.equal(job!.p.pagesBeforeUpdate, undefined)
    assert.equal(job!.p.errors.filter((e) => e.message === svc.TESTINY_PAGES_BEFORE_UPDATE_WARNING).length, 0)
  })

  // ── Task-05: a 403 on the milestones read is none ───────────────────────────────────────────────────────────────

  it('WI-187 task-05: a JSON 403 on the milestones read imports none, without a warning; the cases and plans arrive', async () => {
    const target = await newProject('milestones-403')
    svc.testinyImportLimits.sliceCases = 2_000
    stub.milestonesRoute = 'forbidden'
    stub.plans = [{ id: 97, project_id: TESTINY_PROJECT, title: 'Before the 403', created_by: 11 }]
    stub.planCases = { 97: [{ id: 10001 }, { id: 10002 }] }
    try {
      const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
      await drainUntilDone(started.jobId)
      const [job] = await rows<{ status: string; p: { created: number; plansImported: number; milestonesImported: number; errors: Array<{ message: string }> } }>('SELECT status, progress_payload p FROM bulk_jobs WHERE id = ?', [started.jobId])
      const milestoneRows = job!.p.errors.filter((e) => /milestone/i.test(e.message))
      console.log(`Task-05 403: ${JSON.stringify({ status: job!.status, created: job!.p.created, plans: job!.p.plansImported, milestones: job!.p.milestonesImported, milestoneRows })}`)
      assert.equal(job!.status, 'succeeded')
      assert.equal(job!.p.created, CASE_COUNT)
      assert.equal(job!.p.plansImported, 1)
      assert.equal(job!.p.milestonesImported, 0)
      assert.deepEqual(milestoneRows, [])
    } finally {
      stub.milestonesRoute = 'ok'
      stub.plans = []
      stub.planCases = {}
    }
  })

  it('WI-187 task-05: a 401 on the milestones read still ends the job as a refused key', async () => {
    const target = await newProject('milestones-401')
    svc.testinyImportLimits.sliceCases = 2_000
    stub.milestonesRoute = 'unauthorized'
    try {
      const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
      await drainUntilDone(started.jobId)
      const [job] = await rows<{ status: string; last_error: string | null }>('SELECT status, last_error FROM bulk_jobs WHERE id = ?', [started.jobId])
      console.log(`Task-05 401: ${JSON.stringify(job)}`)
      assert.equal(job!.status, 'failed')
      assert.equal(job!.last_error, svc.TESTINY_KEY_REFUSED_MESSAGE)
    } finally {
      stub.milestonesRoute = 'ok'
    }
  })

  // ── BUG-466 (part 1): the job records the plans, milestones, requirements and defects it created ────────────────
  // Part 2 (D2): the ids are rows of `import_created_entities`, no longer lists in the progress.

  type CreatedLists = {
    phase: string
    createdPlanIds: string[]
    createdMilestoneIds: string[]
    createdRequirementIds: string[]
    createdDefectIds: string[]
    plansImported: number
    milestonesImported: number
    pendingCreates?: unknown
    /** Which of the four legacy list keys the saved progress still has (none, once a slice has saved). */
    legacyKeys: string[]
  }
  const recorded = { target: '', jobId: '', plan: '', milestone: '', requirement: '', defect: '', nativePlan: '', nativeMilestone: '', nativeRequirement: '' }
  const LEGACY_LIST_KEYS = ['createdPlanIds', 'createdMilestoneIds', 'createdRequirementIds', 'createdDefectIds']

  /** The job's progress, with its created ids read from `import_created_entities` by kind (in id order). */
  async function createdLists(jobId: string): Promise<CreatedLists & { status: string }> {
    const [row] = await rows<{ status: string; p: Record<string, unknown> }>('SELECT status, progress_payload p FROM bulk_jobs WHERE id = ?', [jobId])
    const byKind = async (kind: string) =>
      (await rows<{ entity_id: string }>('SELECT entity_id FROM import_created_entities WHERE job_id = ? AND kind = ? ORDER BY entity_id', [jobId, kind])).map((r) => r.entity_id)
    return {
      ...(row!.p as Omit<CreatedLists, 'createdPlanIds' | 'createdMilestoneIds' | 'createdRequirementIds' | 'createdDefectIds' | 'legacyKeys'>),
      createdPlanIds: await byKind('plan'),
      createdMilestoneIds: await byKind('milestone'),
      createdRequirementIds: await byKind('requirement'),
      createdDefectIds: await byKind('defect'),
      legacyKeys: LEGACY_LIST_KEYS.filter((key) => key in row!.p),
      status: row!.status,
    }
  }

  /** Removes a job's created-id rows, as a cut slice that never wrote them would have left the table. */
  async function forgetCreated(jobId: string, kind: string, entityIds?: string[]): Promise<void> {
    if (entityIds) {
      for (const id of entityIds) await pool!.query('DELETE FROM import_created_entities WHERE job_id = ? AND kind = ? AND entity_id = ?', [jobId, kind, id])
    } else {
      await pool!.query('DELETE FROM import_created_entities WHERE job_id = ? AND kind = ?', [jobId, kind])
    }
  }

  /** Drains one slice at a time until the job is paused in `phase` (not finished). */
  async function drainToPhase(jobId: string, phase: string): Promise<void> {
    for (let i = 0; i < 60; i++) {
      await jobs.drainBulkJobs({ limit: 5 })
      const now = await createdLists(jobId)
      if (now.status === 'succeeded' || now.status === 'failed') throw new Error(`the job ended (${now.status}) before pausing in ${phase}`)
      if (now.phase === phase) return
    }
    throw new Error(`the job never paused in ${phase}`)
  }

  /** Puts the stub and the limits back (the last BUG-466 spec does it; an earlier one that fails does it too). */
  async function resetCreatedIdsStub(): Promise<void> {
    const { testinyHistoryLimits } = await import('./testiny-import/history-phase')
    testinyHistoryLimits.sliceVersions = 20_000
    svc.testinyImportLimits.sliceCases = 2_000
    stub.plans = []
    stub.planCases = {}
    stub.milestones = []
    stub.workItems = []
    stub.workItemLinks = []
    stub.historyOf = undefined
  }

  /** Sets keys of the paused job's saved progress, as a cut slice would have left it. */
  async function setProgress(jobId: string, patch: Record<string, unknown>): Promise<void> {
    const [row] = await rows<{ p: Record<string, unknown> }>('SELECT progress_payload p FROM bulk_jobs WHERE id = ?', [jobId])
    await pool!.query('UPDATE bulk_jobs SET progress_payload = ? WHERE id = ?', [JSON.stringify({ ...row!.p, ...patch }), jobId])
  }

  it('BUG-466: records the 1 plan, milestone, requirement and defect it made, never the plan, milestone or Jira-key requirement it matched', async () => {
    try {
      await createdIdsFirstImport()
    } catch (err) {
      await resetCreatedIdsStub()
      throw err
    }
  })

  async function createdIdsFirstImport(): Promise<void> {
    const target = await newProject('created-ids')
    recorded.target = target
    // What the project holds before: a plan and a milestone an earlier Testiny import made, and a native requirement
    // with the Jira key a Testiny work item carries (reused, WI-151's rule).
    const { createPlan } = await import('./TestPlanService')
    const { createMilestone } = await import('./MilestoneService')
    const { importWorkItemsBulk } = await import('./ImportWorkItemService')
    recorded.nativePlan = (await createPlan({ actorId: SEED_ADMIN_ID, projectId: target, title: 'Earlier plan 41', caseIds: [], externalSource: 'testiny', externalId: '41' })).id
    recorded.nativeMilestone = (await createMilestone({ actorId: SEED_ADMIN_ID, projectId: target, title: 'Earlier milestone 71', externalSource: 'testiny', externalId: '71' })).id
    recorded.nativeRequirement = (
      await importWorkItemsBulk({
        actorId: SEED_ADMIN_ID,
        projectId: target,
        items: [{ kind: 'requirement', externalSource: 'spec-native', externalId: 'n-7', externalKey: 'STUB-7', title: 'Native STUB-7' }],
      })
    ).items[0]!.id!
    stub.plans = [
      { id: 41, project_id: TESTINY_PROJECT, title: 'Plan 41', created_by: 11 },
      { id: 42, project_id: TESTINY_PROJECT, title: 'Plan 42', created_by: 11 },
    ]
    stub.planCases = { 41: [{ id: 10001 }], 42: [{ id: 10002 }, { id: 10003 }] }
    stub.milestones = [
      { id: 71, project_id: TESTINY_PROJECT, title: 'Milestone 71', due_date: '2026-12-01', created_by: 11 },
      { id: 72, project_id: TESTINY_PROJECT, title: 'Milestone 72', due_date: '2027-01-15', created_by: 11 },
    ]
    stub.workItems = [
      { id: 901, integration_id: 1, workitem_key: 'STUB-7', workitem_summary: 'Testiny title of STUB-7', workitem_type: 'REQUIREMENT' },
      { id: 902, integration_id: 1, workitem_key: 'STUB-8', workitem_summary: 'Lock after five tries', workitem_type: 'REQUIREMENT' },
      { id: 903, integration_id: 2, workitem_key: 'SRV-1', workitem_summary: 'Crash on save', workitem_type: 'DEFECT' },
    ]
    stub.workItemLinks = [
      { workitem_id: 901, testcase_id: 10001 },
      { workitem_id: 902, testcase_id: 10002 },
      { workitem_id: 903, testcase_id: 10003 },
    ]
    svc.testinyImportLimits.sliceCases = 250
    const { testinyHistoryLimits } = await import('./testiny-import/history-phase')
    // Each case edited once before (one version each): the history phase hands the slice back every 100 versions, so
    // the job pauses there with its chunk rows and key kept.
    stub.historyOf = (id) => {
      const current = testinyCase(id)
      return [{ ...current, title: `First ${id}`, modified_at: '2026-06-01T09:00:00.000Z' }, { ...current, modified_at: '2026-06-02T09:00:00.000Z' }]
    }
    testinyHistoryLimits.sliceVersions = 100
    const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
    recorded.jobId = started.jobId
    await drainToPhase(started.jobId, 'history')

    const idOf = async (table: string, externalId: string) =>
      (await rows<{ id: string }>(`SELECT id FROM ${table} WHERE project_id = ? AND external_source = 'testiny' AND external_id = ?`, [target, externalId]))[0]!.id
    recorded.plan = await idOf('test_plans', '42')
    recorded.milestone = await idOf('milestones', '72')
    recorded.requirement = await idOf('requirements', '902')
    recorded.defect = await idOf('defects', '903')
    assert.equal(await idOf('test_plans', '41'), recorded.nativePlan, 'plan 41 matched, not made again')
    assert.equal(await idOf('milestones', '71'), recorded.nativeMilestone, 'milestone 71 matched, not made again')
    const [stub7] = await rows<{ n: number }>("SELECT COUNT(*) n FROM requirements WHERE project_id = ? AND external_key = 'STUB-7'", [target])
    assert.equal(Number(stub7!.n), 1, 'STUB-7 reused, not made')

    const p = await createdLists(started.jobId)
    assert.deepEqual(p.legacyKeys, [], 'no created-id list in the progress')
    assert.deepEqual(p.createdPlanIds, [recorded.plan])
    assert.deepEqual(p.createdMilestoneIds, [recorded.milestone])
    assert.deepEqual(p.createdRequirementIds, [recorded.requirement])
    assert.deepEqual(p.createdDefectIds, [recorded.defect])
    assert.equal(p.pendingCreates, undefined, 'every note cleared by its phase')
    assert.deepEqual([p.plansImported, p.milestonesImported], [1, 1])
  }

  it('BUG-466: the same job run again from a rewound cursor keeps every id, with no duplicates, and adds none', async () => {
    try {
      assert.ok(recorded.jobId, 'needs the previous spec')
      const before = await createdLists(recorded.jobId)
      await setProgress(recorded.jobId, { phase: 'workItems', workItemsPage: 0, plansAfterId: 0 })
      await drainToPhase(recorded.jobId, 'history')
      const p = await createdLists(recorded.jobId)
      assert.deepEqual(p.createdPlanIds, before.createdPlanIds)
      assert.deepEqual(p.createdMilestoneIds, before.createdMilestoneIds)
      assert.deepEqual(p.createdRequirementIds, before.createdRequirementIds)
      assert.deepEqual(p.createdDefectIds, before.createdDefectIds)
      assert.deepEqual([p.plansImported, p.milestonesImported], [before.plansImported, before.milestonesImported])
      assert.equal(p.pendingCreates, undefined)
      const [count] = await rows<{ n: number }>('SELECT COUNT(*) n FROM import_created_entities WHERE job_id = ?', [recorded.jobId])
      assert.equal(Number(count!.n), 4, 'one row per created id, none added by the re-run')
    } catch (err) {
      await resetCreatedIdsStub()
      throw err
    }
  })

  it('BUG-466 part 2 (D2): a job saved with the four legacy lists in its progress moves them into the table on its next slice', async () => {
    try {
      assert.ok(recorded.jobId, 'needs the first BUG-466 spec')
      const { jobId } = recorded
      // As a job saved before the table: no rows, the ids in the progress. Two ids no phase would record prove the
      // rows came from the lists, by kind.
      const extraPlan = 'LEGACYPLAN0000000000000001'
      const extraDefect = 'LEGACYDEFECT00000000000001'
      for (const kind of ['plan', 'milestone', 'requirement', 'defect']) await forgetCreated(jobId, kind)
      await setProgress(jobId, {
        phase: 'workItems',
        workItemsPage: 0,
        plansAfterId: 0,
        createdPlanIds: [recorded.plan, extraPlan],
        createdMilestoneIds: [recorded.milestone],
        createdRequirementIds: [recorded.requirement],
        createdDefectIds: [recorded.defect, extraDefect],
      })
      const legacy = await createdLists(jobId)
      assert.deepEqual(legacy.legacyKeys, LEGACY_LIST_KEYS, 'written by hand')
      assert.deepEqual(legacy.createdPlanIds, [])
      await drainToPhase(jobId, 'history')
      const p = await createdLists(jobId)
      console.log(`BUG-466 legacy move: ${JSON.stringify({ legacyKeys: p.legacyKeys, plans: p.createdPlanIds.length, milestones: p.createdMilestoneIds.length, requirements: p.createdRequirementIds.length, defects: p.createdDefectIds.length })}`)
      assert.deepEqual(p.createdPlanIds, [recorded.plan, extraPlan].sort())
      assert.deepEqual(p.createdMilestoneIds, [recorded.milestone])
      assert.deepEqual(p.createdRequirementIds, [recorded.requirement])
      assert.deepEqual(p.createdDefectIds, [recorded.defect, extraDefect].sort())
      assert.deepEqual(p.legacyKeys, [], 'the next save has none of the four keys')
      await forgetCreated(jobId, 'plan', [extraPlan])
      await forgetCreated(jobId, 'defect', [extraDefect])
    } catch (err) {
      await resetCreatedIdsStub()
      throw err
    }
  })

  it('BUG-466 part 2: a workItems note left by a refused read is settled when the plans phase notes a plan, not lost', async () => {
    assert.ok(recorded.jobId, 'needs the first BUG-466 spec')
    const { jobId } = recorded
    const extraPlanId = 43
    try {
      // A crash after the work-items page noted 902 (and made it), then a refusal on the resumed read ended that phase
      // with the note still set: the requirement is in the project, its row not in the table.
      const plansBefore = (await createdLists(jobId)).plansImported
      await forgetCreated(jobId, 'requirement', [recorded.requirement])
      stub.plans = [...stub.plans, { id: extraPlanId, project_id: TESTINY_PROJECT, title: 'Plan 43', created_by: 11 }]
      stub.planCases = { ...stub.planCases, [extraPlanId]: [{ id: 10004 }] }
      await setProgress(jobId, { phase: 'plans', plansAfterId: 42, pendingCreates: { kind: 'workItems', externalIds: ['902'] } })
      await drainToPhase(jobId, 'history')
      const p = await createdLists(jobId)
      const [made] = await rows<{ id: string }>("SELECT id FROM test_plans WHERE project_id = ? AND external_source = 'testiny' AND external_id = '43'", [recorded.target])
      console.log(`BUG-466 settled note: ${JSON.stringify({ requirements: p.createdRequirementIds.length, plans: p.createdPlanIds.length, pending: p.pendingCreates ?? null })}`)
      assert.ok(made, 'plan 43 was made, so the phase noted it')
      assert.deepEqual(p.createdRequirementIds, [recorded.requirement], 'the noted requirement is recorded as created')
      assert.ok(p.createdPlanIds.includes(made!.id))
      assert.equal(p.pendingCreates, undefined)
      // Put the job back as the next spec expects it: plans 41 and 42 only.
      await forgetCreated(jobId, 'plan', [made!.id])
      await pool!.query('DELETE FROM test_plans WHERE id = ?', [made!.id])
      await setProgress(jobId, { plansImported: plansBefore })
      stub.plans = stub.plans.filter((plan) => plan.id !== extraPlanId)
      delete stub.planCases[extraPlanId]
    } catch (err) {
      await resetCreatedIdsStub()
      throw err
    }
  })

  it('BUG-466 (D4): a slice cut after a create and before its save resumes and records what it made', async () => {
    assert.ok(recorded.jobId, 'needs the first BUG-466 spec')
    const { jobId } = recorded
    const { testinyHistoryLimits } = await import('./testiny-import/history-phase')
    try {
      // Work items: 902 was made on page 0, then the slice was cut before the page's save.
      await forgetCreated(jobId, 'requirement', [recorded.requirement])
      await setProgress(jobId, {
        phase: 'workItems',
        workItemsPage: 0,
        pendingCreates: { kind: 'workItems', externalIds: ['902'] },
      })
      await drainToPhase(jobId, 'history')
      const afterWi = await createdLists(jobId)
      assert.deepEqual(afterWi.createdRequirementIds, [recorded.requirement], 'the noted requirement, now held, counts as made')
      assert.deepEqual(afterWi.createdDefectIds, [recorded.defect])
      assert.equal(afterWi.pendingCreates, undefined)

      // Plans: plan 42 was made after 41 was done, then the slice was cut before the plan's save.
      await forgetCreated(jobId, 'plan')
      await setProgress(jobId, {
        phase: 'plans',
        plansAfterId: 41,
        plansImported: afterWi.plansImported - 1,
        pendingCreates: { kind: 'plans', externalIds: ['42'] },
      })
      await drainToPhase(jobId, 'history')
      const afterPlans = await createdLists(jobId)
      assert.deepEqual(afterPlans.createdPlanIds, [recorded.plan])
      assert.equal(afterPlans.plansImported, 1)
      assert.equal(afterPlans.pendingCreates, undefined)

      // Milestones: 72 was made, then the slice was cut before the phase's one save.
      await forgetCreated(jobId, 'milestone')
      await setProgress(jobId, {
        phase: 'milestones',
        milestonesImported: afterPlans.milestonesImported - 1,
        pendingCreates: { kind: 'milestones', externalIds: ['72'] },
      })
      testinyHistoryLimits.sliceVersions = 20_000
      await drainUntilDone(jobId)
      const done = await createdLists(jobId)
      assert.equal(done.status, 'succeeded')
      assert.deepEqual(done.createdMilestoneIds, [recorded.milestone])
      assert.equal(done.milestonesImported, 1)
      // The rest kept to the end; the matched plan, milestone and Jira-key requirement never recorded.
      assert.deepEqual(done.createdPlanIds, [recorded.plan])
      assert.deepEqual(done.createdRequirementIds, [recorded.requirement])
      assert.deepEqual(done.createdDefectIds, [recorded.defect])
      for (const id of [recorded.nativePlan, recorded.nativeMilestone, recorded.nativeRequirement]) {
        assert.ok(![...done.createdPlanIds, ...done.createdMilestoneIds, ...done.createdRequirementIds].includes(id))
      }
      assert.equal(done.pendingCreates, undefined)
      assert.deepEqual(done.legacyKeys, [])
    } finally {
      await resetCreatedIdsStub()
    }
  })

  // ── WI-174: each case's Testiny edit history as Testlane case versions ─────────────────────────────────────────────

  const HISTORY_STEPS_CASE = 10001
  const HISTORY_TEXT_CASE = 10010
  const HISTORY_FIELD_ONLY_CASE = 10002
  const HISTORY_FAIL_CASE = 10003
  const at = (day: number) => `2026-06-${String(day).padStart(2, '0')}T09:00:00.000Z`

  /**
   * Case 10001 created by user 11, then its title (by 11), priority (by 999, whom Testiny doesn't list) and steps
   * (by 11) edited; the newest state is the case as testcase/find returns it. 10010 (Text) had its steps text edited
   * once. 10002's only edit is a custom field (no change Testlane tracks). 10003's history read fails. (N-BUG-48: 10002's
   * edit is Team Test Suite, since a Summary edit is now a change to the case's own Summary.)
   */
  function editedHistory(id: number): Array<Record<string, unknown>> | undefined {
    const current = testinyCase(id)
    if (id === HISTORY_STEPS_CASE) {
      const created = { ...current, title: 'Old title', priority: 0, content_text: stepsTable(1), modified_at: at(1), modified_by: 11 }
      const retitled = { ...created, title: current.title, modified_at: at(2), modified_by: 11 }
      const reprioritised = { ...retitled, priority: current.priority, modified_at: at(3), modified_by: 999 }
      return [created, retitled, reprioritised, { ...current, modified_at: at(4), modified_by: 11 }]
    }
    if (id === HISTORY_TEXT_CASE) return [{ ...current, steps_text: 'Read the old page', modified_at: at(1) }, { ...current, modified_at: at(5) }]
    if (id === HISTORY_FIELD_ONLY_CASE) return [{ ...current, cf__teamtestsuite: '11.0', modified_at: at(1) }, { ...current, modified_at: at(6) }]
    return undefined
  }

  async function versionsOf(target: string, externalId: number) {
    return rows<{ version_no: number; snapshot: { title: string; priority: string; steps?: Array<{ id?: string; action: string }>; stepsText?: string | null }; changes: Array<{ field: string; from: string; to: string }>; created_by: string | null; created_at: Date }>(
      `SELECT v.version_no, v.snapshot, v.changes, v.created_by, v.created_at
         FROM case_versions v JOIN test_cases c ON c.id = v.case_id
        WHERE c.project_id = ? AND c.external_id = ? ORDER BY v.version_no`,
      [target, String(externalId)],
    )
  }

  let historyProject = ''

  it('WI-174: a case edited three times gets one version per edit, with the editor, the date and what changed', async () => {
    historyProject = await newProject('history')
    svc.testinyImportLimits.sliceCases = 2_000
    stub.historyOf = editedHistory
    stub.historyFails = new Set([HISTORY_FAIL_CASE])
    stub.historyRequests = 0
    try {
      const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: historyProject, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
      const [queued] = await rows<{ payload: { options?: { include?: Record<string, boolean> } } }>('SELECT payload FROM bulk_jobs WHERE id = ?', [started.jobId])
      assert.equal(queued!.payload.options?.include?.history, undefined, 'a start with every default keeps no include')
      assert.equal(svc.importIncludes(queued!.payload, 'history'), true, 'on by default (D-F)')
      await drainUntilDone(started.jobId)
      const [job] = await rows<{ status: string; p: { historyVersions: number; warningCount: number; errors: Array<{ message: string; externalId?: string }>; message: string } }>(
        'SELECT status, progress_payload p FROM bulk_jobs WHERE id = ?',
        [started.jobId],
      )
      const steps = await versionsOf(historyProject, HISTORY_STEPS_CASE)
      console.log(`WI-174 history: ${JSON.stringify({ status: job!.status, requests: stub.historyRequests, versions: job!.p.historyVersions, warnings: job!.p.warningCount, message: job!.p.message, steps: steps.map((v) => [v.version_no, v.changes, v.created_by, v.created_at]) })}`)
      assert.equal(job!.status, 'succeeded')
      assert.equal(stub.historyRequests, 600, 'one history read per created case')
      // 10001: three edits, three versions; each holds the state before its edit (D2).
      assert.deepEqual(steps.map((v) => v.version_no), [1, 2, 3])
      assert.deepEqual(steps.map((v) => v.changes.map((c) => c.field)), [['title'], ['priority'], ['steps']])
      assert.deepEqual(steps[0]!.changes[0], { field: 'title', from: 'Old title', to: `Stub case ${HISTORY_STEPS_CASE}` })
      // Testiny priority 0 isn't mapped (medium); 10001's is 1 (high).
      assert.deepEqual(steps[1]!.changes[0], { field: 'priority', from: 'medium', to: 'high' })
      assert.equal(steps[0]!.snapshot.title, 'Old title')
      assert.equal(steps[2]!.snapshot.steps!.length, 1)
      assert.ok(steps[2]!.snapshot.steps!.every((step) => step.id === undefined), 'historic steps carry no Testlane id')
      assert.deepEqual(steps.map((v) => v.created_by), [SEED_ADMIN_ID, null, SEED_ADMIN_ID], "user 11 matched by email; 999 isn't a Testlane user")
      assert.deepEqual(steps.map((v) => new Date(v.created_at).toISOString()), [at(2), at(3), at(4)], "each version is dated at its edit")
      // 10010 (Text): one edit; 10002: a custom field alone writes nothing; every other case: no edits, nothing.
      const text = await versionsOf(historyProject, HISTORY_TEXT_CASE)
      assert.deepEqual(text.map((v) => v.changes.map((c) => c.field)), [['steps text']])
      assert.equal(text[0]!.snapshot.stepsText, 'Read the old page')
      assert.deepEqual(await versionsOf(historyProject, HISTORY_FIELD_ONLY_CASE), [])
      const [total] = await rows<{ n: number }>('SELECT COUNT(*) n FROM case_versions v JOIN test_cases c ON c.id = v.case_id WHERE c.project_id = ?', [historyProject])
      assert.equal(Number(total!.n), 4)
      assert.equal(job!.p.historyVersions, 4)
      // 10003: its read failed, so a warning; the case stays.
      const failed = job!.p.errors.filter((e) => e.externalId === String(HISTORY_FAIL_CASE))
      assert.deepEqual(failed.map((e) => e.message), ["Warning: Its Testiny edit history couldn't be read, so it has no earlier versions."])
      assert.equal(job!.p.warningCount, 3, 'the over-cap and bad-owner warnings, and 10003')
      assert.match(job!.p.message, /4 earlier versions came from Testiny's edit history\.$/)
    } finally {
      stub.historyOf = undefined
      stub.historyFails = new Set()
    }
  })

  it("N-BUG-48: a Summary edit in Testiny is a change to the case's own Summary, so it writes a version", async () => {
    const target = await newProject('history-summary')
    svc.testinyImportLimits.sliceCases = 2_000
    const SUMMARY_CASE = 10004
    stub.historyOf = (id) => {
      if (id !== SUMMARY_CASE) return undefined
      const current = testinyCase(id)
      return [{ ...current, cf__summary: slate(p('Older summary')), modified_at: at(1) }, { ...current, modified_at: at(7) }]
    }
    try {
      const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT, selection: { caseIds: [SUMMARY_CASE] } })
      await drainUntilDone(started.jobId)
      const versions = await versionsOf(target, SUMMARY_CASE)
      console.log(`N-BUG-48 history: ${JSON.stringify(versions.map((v) => [v.version_no, v.changes]))}`)
      assert.deepEqual(versions.map((v) => v.changes), [[{ field: 'summary', from: 'Older summary', to: `Summary of ${SUMMARY_CASE}` }]])
    } finally {
      stub.historyOf = undefined
    }
  })

  it('N-BUG-47, -48, -52, -53: labels for id dropdowns, multi-selects and users; Summary in Summary; Testiny Type; a "Status" clash renamed with a report row', async () => {
    const target = await newProject('field-fidelity')
    svc.testinyImportLimits.sliceCases = 2_000
    // Assumed shapes (the hub confirms on Dev): ids with displayValue labels, and a field of type `user` holding user ids.
    stub.extraFields = [
      { table: 'testcases', name: 'approver', display_name: 'Approver', type: 'string', options: { projectIds: [TESTINY_PROJECT], fixedValues: [{ value: 228, displayValue: 'Jane Doe' }, { value: 229, displayValue: 'Raj Patel' }] } },
      { table: 'testcases', name: 'regions', display_name: 'Regions', type: 'list', options: { projectIds: [TESTINY_PROJECT], fixedValues: [{ value: 1, displayValue: 'EMEA' }, { value: 2, displayValue: 'APAC' }] } },
      { table: 'testcases', name: 'qareviewer', display_name: 'QA Reviewer', type: 'user', options: { projectIds: [TESTINY_PROJECT] } },
      { table: 'testcases', name: 'ctmsstatus', display_name: 'Status', type: 'string', options: { projectIds: [TESTINY_PROJECT] } },
    ]
    const originals = [ALL_CASES[0]!, ALL_CASES[1]!]
    ALL_CASES[0] = { ...originals[0]!, description: slate(p('Older notes')), cf__approver: 228, cf__regions: [1, 2], cf__qareviewer: 11, cf__ctmsstatus: 'Approved' } as unknown as typeof originals[0]
    ALL_CASES[1] = { ...originals[1]!, cf__approver: 300, cf__regions: [2], cf__qareviewer: 4040 } as unknown as typeof originals[1]
    try {
      const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT, selection: { caseIds: [10001, 10002] } })
      await drainUntilDone(started.jobId)
      const [job] = await rows<{ status: string; last_error: string | null; p: { warningCount: number; errors: Array<{ row: number; title?: string; message: string }> } }>('SELECT status, last_error, progress_payload p FROM bulk_jobs WHERE id = ?', [started.jobId])
      const values = await rows<{ ext: string; name: string; text: string | null; json: string[] | null }>(
        `SELECT c.external_id ext, d.name, v.value_text text, v.value_json json FROM test_cases c
           JOIN case_custom_field_values v ON v.case_id = c.id JOIN custom_field_definitions d ON d.id = v.field_id
          WHERE c.project_id = ? AND d.name IN ('Approver', 'Regions', 'QA Reviewer', 'Status (ctmsstatus)') ORDER BY c.external_id, d.name`,
        [target],
      )
      const fields = await projectFields(target)
      const described = await rows<{ ext: string; description: string | null }>('SELECT external_id ext, description FROM test_cases WHERE project_id = ? ORDER BY external_id', [target])
      const [approver] = await rows<{ o: string[] }>("SELECT d.options_json o FROM custom_field_definitions d JOIN custom_field_project_assignments a ON a.field_id = d.id WHERE a.project_id = ? AND d.name = 'Approver'", [target])
      const rowZero = job!.p.errors.filter((e) => e.row === 0).map((e) => e.message)
      console.log(`N-BUG-47..53: ${JSON.stringify({ status: job!.status, values, described, approver: approver?.o, fields: [...fields.keys()], rowZero })}`)
      assert.equal(job!.status, 'succeeded', job!.last_error ?? '')
      const valueOf = (ext: string, name: string) => {
        const v = values.find((r) => r.ext === ext && r.name === name)
        return v ? (v.json ?? v.text) : undefined
      }
      assert.equal(valueOf('10001', 'Approver'), 'Jane Doe')
      assert.equal(valueOf('10002', 'Approver'), '300', 'a value Testiny doesn\'t list stays as given')
      assert.deepEqual(valueOf('10001', 'Regions'), ['EMEA', 'APAC'])
      assert.deepEqual(valueOf('10002', 'Regions'), ['APAC'])
      assert.equal(valueOf('10001', 'QA Reviewer'), 'Noel Quadri', "a user id is the user's name, not name <email>")
      assert.equal(valueOf('10002', 'QA Reviewer'), 'Testiny user 4040')
      assert.equal(valueOf('10001', 'Status (ctmsstatus)'), 'Approved')
      assert.ok(approver!.o.includes('Jane Doe') && approver!.o.includes('Raj Patel') && !approver!.o.includes('228'), JSON.stringify(approver!.o))
      assert.ok(fields.has('Testiny Type') && fields.has('Status') && fields.has('Status (ctmsstatus)'))
      assert.ok(!fields.has('Summary (Testiny)') && !fields.has('Type') && !fields.has('Summary'))
      assert.equal(described.find((d) => d.ext === '10001')!.description, 'Summary of 10001\n\n**Testiny description:**\n\nOlder notes')
      assert.equal(described.find((d) => d.ext === '10002')!.description, 'Summary of 10002')
      assert.deepEqual(rowZero, ['Warning: Testiny field "Status" is imported as "Status (ctmsstatus)": another field already has that name.'])
    } finally {
      stub.extraFields = []
      ALL_CASES[0] = originals[0]!
      ALL_CASES[1] = originals[1]!
    }
  })

  it("WI-174: the History tab lists the imported versions (an unknown editor has no name) and one restores like any other", async () => {
    const [c] = await rows<{ id: string }>('SELECT id FROM test_cases WHERE project_id = ? AND external_id = ?', [historyProject, String(HISTORY_STEPS_CASE)])
    const listed = await cases.listCaseVersions(SEED_ADMIN_ID, historyProject, c!.id)
    console.log(`WI-174 listed: ${JSON.stringify(listed.map((v) => ({ n: v.versionNo, by: v.createdByName, changes: v.changes })))}`)
    assert.deepEqual(listed.map((v) => v.versionNo), [3, 2, 1])
    assert.equal(listed.find((v) => v.versionNo === 2)!.createdByName ?? null, null)
    const restored = await cases.restoreCaseVersion({ actorId: SEED_ADMIN_ID, projectId: historyProject, caseId: c!.id, versionNo: 1 })
    assert.equal(restored.title, 'Old title')
    const after = await versionsOf(historyProject, HISTORY_STEPS_CASE)
    assert.deepEqual(after.map((v) => v.version_no), [1, 2, 3, 4], 'the restore adds version 4, as any edit does')
  })

  it('WI-174: a re-run of the import adds no history version', async () => {
    const before = await rows<{ n: number }>('SELECT COUNT(*) n FROM case_versions v JOIN test_cases c ON c.id = v.case_id WHERE c.project_id = ?', [historyProject])
    stub.historyOf = editedHistory
    stub.historyRequests = 0
    try {
      const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: historyProject, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
      await drainUntilDone(started.jobId)
      const [job] = await rows<{ status: string; p: { created: number; updated: number; historyVersions?: number } }>('SELECT status, progress_payload p FROM bulk_jobs WHERE id = ?', [started.jobId])
      // The restore above changed 10001's title, so the re-run puts it back: one ordinary update version, no history.
      const afterRun = await rows<{ n: number }>('SELECT COUNT(*) n FROM case_versions v JOIN test_cases c ON c.id = v.case_id WHERE c.project_id = ?', [historyProject])
      console.log(`WI-174 re-run: ${JSON.stringify({ status: job!.status, created: job!.p.created, updated: job!.p.updated, historyVersions: job!.p.historyVersions, requests: stub.historyRequests, before: before[0]!.n, after: afterRun[0]!.n })}`)
      assert.equal(job!.status, 'succeeded')
      assert.equal(job!.p.created, 0)
      assert.equal(job!.p.historyVersions ?? 0, 0)
      assert.equal(stub.historyRequests, 0, 'no created case, so no history read')
      assert.equal(Number(afterRun[0]!.n), Number(before[0]!.n) + 1)
      const steps = await versionsOf(historyProject, HISTORY_STEPS_CASE)
      assert.deepEqual(steps.map((v) => v.changes.map((c) => c.field)).slice(0, 3), [['title'], ['priority'], ['steps']], 'the history versions are untouched')
    } finally {
      stub.historyOf = undefined
    }
  })

  it('WI-174: include.history false writes no version and reads no history', async () => {
    const target = await newProject('history-off')
    stub.historyOf = editedHistory
    stub.historyRequests = 0
    try {
      const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT, options: { include: { history: false } } })
      await drainUntilDone(started.jobId)
      const [job] = await rows<{ status: string; p: { phase: string; historyVersions?: number; message: string } }>('SELECT status, progress_payload p FROM bulk_jobs WHERE id = ?', [started.jobId])
      const [n] = await rows<{ n: number }>('SELECT COUNT(*) n FROM case_versions v JOIN test_cases c ON c.id = v.case_id WHERE c.project_id = ?', [target])
      assert.equal(job!.status, 'succeeded')
      assert.equal(Number(n!.n), 0)
      assert.equal(stub.historyRequests, 0)
      assert.equal(job!.p.historyVersions, undefined)
      assert.doesNotMatch(job!.p.message, /edit history/)
    } finally {
      stub.historyOf = undefined
    }
  })

  it("WI-174: a phase that yields resumes after its cursor, writes each version once, and moves an import-written version up", async () => {
    const target = await newProject('history-resume')
    const { testinyHistoryLimits } = await import('./testiny-import/history-phase')
    // Every case was edited twice (title, then priority): two versions each, 1,200 in all.
    stub.historyOf = (id) => {
      const current = testinyCase(id)
      return [
        { ...current, title: `First ${id}`, priority: (current.priority + 1) % 4, modified_at: at(1) },
        { ...current, priority: (current.priority + 1) % 4, modified_at: at(2) },
        { ...current, modified_at: at(3) },
      ]
    }
    testinyHistoryLimits.sliceVersions = 100
    let marked: { caseId: string; externalId: string } | undefined
    try {
      const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
      const continued = await drainUntilDone(started.jobId, async () => {
        if (marked) return
        const [job] = await rows<{ p: { phase: string; historyAfterId?: string } }>('SELECT progress_payload p FROM bulk_jobs WHERE id = ?', [started.jobId])
        if (job!.p.phase !== 'history' || !job!.p.historyAfterId) return
        // A version the import wrote before this phase reached the case (as testiny-import-attachments' image relink does).
        const [next] = await rows<{ case_id: string; external_id: string }>(
          'SELECT i.case_id, c.external_id FROM import_created_cases i JOIN test_cases c ON c.id = i.case_id WHERE i.job_id = ? AND i.case_id > ? ORDER BY i.case_id LIMIT 1',
          [started.jobId, job!.p.historyAfterId],
        )
        marked = { caseId: next!.case_id, externalId: next!.external_id }
        await pool!.query('INSERT INTO case_versions (id, case_id, version_no, snapshot, changes, created_by) VALUES (?, ?, 1, ?, ?, ?)', [
          `01SPECRELINK${stamp.toUpperCase().padEnd(14, '0')}`.slice(0, 26),
          marked.caseId,
          JSON.stringify({ title: 'Relink marker', priority: 'medium', type: 'functional' }),
          JSON.stringify([{ field: 'summary', from: '[image: a.png]', to: '![a.png](…)' }]),
          SEED_ADMIN_ID,
        ])
      })
      const [job] = await rows<{ status: string; attempts: number; p: { historyVersions: number } }>('SELECT status, attempts, progress_payload p FROM bulk_jobs WHERE id = ?', [started.jobId])
      const [n] = await rows<{ n: number; cases: number }>('SELECT COUNT(*) n, COUNT(DISTINCT v.case_id) cases FROM case_versions v JOIN test_cases c ON c.id = v.case_id WHERE c.project_id = ?', [target])
      const shifted = await versionsOf(target, Number(marked!.externalId))
      console.log(`WI-174 resume: ${JSON.stringify({ status: job!.status, attempts: job!.attempts, continued, versions: job!.p.historyVersions, rows: n, shifted: shifted.map((v) => [v.version_no, v.snapshot.title, v.changes.map((c) => c.field)]) })}`)
      assert.equal(job!.status, 'succeeded')
      assert.equal(job!.attempts, 1)
      assert.ok(continued >= 5, `the phase yielded every 100 versions (${continued} continues)`)
      assert.equal(job!.p.historyVersions, 1200)
      assert.equal(Number(n!.n), 1201, 'every case twice, once each, and the relink version')
      assert.ok(marked, 'a case was marked mid-phase')
      assert.deepEqual(shifted.map((v) => v.version_no), [1, 2, 3])
      assert.deepEqual(shifted.map((v) => v.snapshot.title), [`First ${marked!.externalId}`, `Stub case ${marked!.externalId}`, 'Relink marker'])
      const dupes = await rows('SELECT case_id, version_no FROM case_versions WHERE case_id IN (SELECT id FROM test_cases WHERE project_id = ?) GROUP BY case_id, version_no HAVING COUNT(*) > 1', [target])
      assert.deepEqual(dupes, [])
    } finally {
      stub.historyOf = undefined
      testinyHistoryLimits.sliceVersions = 20_000
    }
  })

  it('WI-174: a Testiny without the history route (404) finishes the import with one warning', async () => {
    const target = await newProject('history-404')
    stub.historyMissing = true
    stub.historyRequests = 0
    try {
      const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
      await drainUntilDone(started.jobId)
      const [job] = await rows<{ status: string; p: { created: number; warningCount: number; errors: Array<{ message: string }> } }>('SELECT status, progress_payload p FROM bulk_jobs WHERE id = ?', [started.jobId])
      const unavailable = job!.p.errors.filter((e) => /edit-history request/.test(e.message))
      console.log(`WI-174 404: ${JSON.stringify({ status: job!.status, created: job!.p.created, warnings: job!.p.warningCount, requests: stub.historyRequests, unavailable })}`)
      assert.equal(job!.status, 'succeeded')
      assert.equal(job!.p.created, 600)
      assert.equal(unavailable.length, 1)
      assert.equal(job!.p.warningCount, 3)
      assert.ok(stub.historyRequests <= 25, `one batch of reads, then the phase stops (${stub.historyRequests})`)
    } finally {
      stub.historyMissing = false
    }
  })

  it('WI-174: a 404 for one case once Testiny has answered is that case without history, not the end of the phase', async () => {
    const target = await newProject('history-gone')
    const GONE = 10590
    stub.historyOf = editedHistory
    stub.historyGone = new Set([GONE])
    stub.historyRequests = 0
    try {
      const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
      await drainUntilDone(started.jobId)
      const [job] = await rows<{ status: string; p: { historyVersions: number; warningCount: number; errors: Array<{ message: string; externalId?: string }>; message: string } }>('SELECT status, progress_payload p FROM bulk_jobs WHERE id = ?', [started.jobId])
      const gone = job!.p.errors.filter((e) => e.externalId === String(GONE)).map((e) => e.message)
      const unavailable = job!.p.errors.filter((e) => /edit-history request/.test(e.message))
      console.log(`WI-174 gone: ${JSON.stringify({ status: job!.status, requests: stub.historyRequests, versions: job!.p.historyVersions, warnings: job!.p.warningCount, gone, unavailable: unavailable.length, message: job!.p.message })}`)
      assert.equal(job!.status, 'succeeded')
      assert.equal(stub.historyRequests, 600, 'every case read; the 404 did not end the phase')
      assert.deepEqual(gone, ["Warning: Its Testiny edit history couldn't be read, so it has no earlier versions."])
      assert.equal(unavailable.length, 0)
      assert.equal(job!.p.historyVersions, 4, 'the edited cases still get their versions')
      assert.equal(job!.p.warningCount, 3, 'the over-cap and bad-owner warnings, and the gone case')
    } finally {
      stub.historyOf = undefined
      stub.historyGone = new Set()
    }
  })

  it('WI-174 task-03: a Testiny user who only edited a case is made a deactivated user and credited on that version; a re-run makes no second one', async () => {
    const target = await newProject('history-editor')
    const editor = `editor.only.${stamp}@example.com`
    // User 61 owns, wrote and commented on nothing: only 10001's middle edit (its priority) is theirs.
    stub.extraProfiles = [{ id: 7061, user_id: 61, email: editor, first_name: 'Edit', last_name: 'Only' }]
    stub.historyOf = (id) => {
      if (id !== HISTORY_STEPS_CASE) return undefined
      const current = testinyCase(id)
      const created = { ...current, title: 'Old title', priority: 0, modified_at: at(1), modified_by: 11 }
      const reprioritised = { ...created, priority: current.priority, modified_at: at(2), modified_by: 61 }
      return [created, reprioritised, { ...current, modified_at: at(3), modified_by: 11 }]
    }
    try {
      const first = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
      await drainUntilDone(first.jobId)
      const [job] = await rows<{ status: string; p: { usersCreated: number; historyVersions: number } }>('SELECT status, progress_payload p FROM bulk_jobs WHERE id = ?', [first.jobId])
      const made = await rows<{ id: string; org_id: string; is_active: number; name: string }>('SELECT id, org_id, is_active, name FROM users WHERE email = ?', [editor])
      const versions = await versionsOf(target, HISTORY_STEPS_CASE)
      console.log(`WI-174 editor-only: ${JSON.stringify({ status: job!.status, usersCreated: job!.p.usersCreated, historyVersions: job!.p.historyVersions, made, versions: versions.map((v) => [v.version_no, v.changes.map((c) => c.field), v.created_by]) })}`)
      assert.equal(job!.status, 'succeeded')
      assert.equal(made.length, 1)
      assert.deepEqual([made[0]!.org_id, Number(made[0]!.is_active), made[0]!.name], [SEED_ORG_ID, 0, 'Edit Only'])
      assert.equal(job!.p.usersCreated, 1, 'the editor is the only user the import made')
      assert.deepEqual(
        versions.map((v) => [v.changes.map((c) => c.field), v.created_by]),
        [
          [['priority'], made[0]!.id],
          [['title'], SEED_ADMIN_ID],
        ],
        "the priority edit is the editor's, the title edit user 11's",
      )

      const again = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
      await drainUntilDone(again.jobId)
      const [rerun] = await rows<{ status: string; p: { usersCreated: number } }>('SELECT status, progress_payload p FROM bulk_jobs WHERE id = ?', [again.jobId])
      const [count] = await rows<{ n: number }>('SELECT COUNT(*) AS n FROM users WHERE email = ?', [editor])
      assert.equal(rerun!.status, 'succeeded')
      assert.equal(Number(count!.n), 1, 'a re-run makes no second user')
      assert.equal(rerun!.p.usersCreated, 0)
    } finally {
      stub.historyOf = undefined
      stub.extraProfiles = []
    }
  })

  it('WI-174 task-04: a case with more Testiny states than Testlane keeps gets the newest 50 versions and one HISTORY_TRIMMED row', async () => {
    const target = await newProject('history-trimmed')
    // 10001 has 60 states, each a new title: 59 edits, more than the 50 versions Testlane keeps.
    stub.historyOf = (id) => {
      if (id !== HISTORY_STEPS_CASE) return undefined
      const current = testinyCase(id)
      return Array.from({ length: 60 }, (_, i) => ({ ...current, title: i === 59 ? current.title : `Title ${i}`, modified_at: new Date(Date.UTC(2026, 0, 1) + i * 3_600_000).toISOString(), modified_by: 11 }))
    }
    stub.historyMaxSteps = []
    try {
      const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
      await drainUntilDone(started.jobId)
      const [job] = await rows<{ status: string; p: { historyVersions: number; errors: Array<{ message: string; externalId?: string }> } }>('SELECT status, progress_payload p FROM bulk_jobs WHERE id = ?', [started.jobId])
      const versions = await versionsOf(target, HISTORY_STEPS_CASE)
      const trimmed = job!.p.errors.filter((e) => /more Testiny edits than Testlane keeps/.test(e.message))
      console.log(`WI-174 trimmed: ${JSON.stringify({ status: job!.status, maxSteps: [...new Set(stub.historyMaxSteps)], versions: versions.length, first: versions[0]?.snapshot.title, trimmed })}`)
      assert.equal(job!.status, 'succeeded')
      assert.deepEqual([...new Set(stub.historyMaxSteps)], [52], 'one state more than the 51 kept')
      assert.equal(versions.length, 50)
      assert.equal(job!.p.historyVersions, 50)
      assert.equal(versions[0]!.snapshot.title, 'Title 9', 'the newest 50 edits: the states from Title 9 on')
      assert.deepEqual(
        trimmed.map((e) => [e.externalId, e.message]),
        [[String(HISTORY_STEPS_CASE), 'Warning: It had more Testiny edits than Testlane keeps versions; the newest 50 came across.']],
      )
    } finally {
      stub.historyOf = undefined
    }
  })

  // ── WI-185 task-01: case attachments ─────────────────────────────────────────────────────────────────────────────

  const ATTACH_CASES = [10001, 10002, 10003]
  const blobBytes = (n: number, seed: number) => Buffer.from(Array.from({ length: n }, (_, i) => (i * 7 + seed) % 256))
  /** Riley's sample 1: an ATTACHMENT comment (empty text, the files in `attachment`) mapped to one case. */
  const attachmentComment = (id: number, caseId: number, createdBy: number, createdAt: string, files: Array<[number, string, string, number]>) => ({
    id,
    type: 'ATTACHMENT',
    target: 'TC',
    text: '',
    status: 'OPEN',
    created_by: createdBy,
    created_at: createdAt,
    attachment: files.map(([blobId, filename, mimeType, size]) => ({ id: blobId, blobId: blobId.toString(16).padStart(32, '0'), title: '', filename, mimeType, size })),
    comment_testcase_values: { comment_id: id, testcase_id: caseId },
  })
  /** Cases 10001, 10002 and 10003 holding 2, 0 and 1 files, and a text comment on 10001 (BUG-464). */
  function stubAttachments() {
    stub.blobs = { 501: blobBytes(3000, 1), 502: blobBytes(1500, 2), 503: blobBytes(700, 3) }
    stub.refuseBlobs = new Set()
    stub.downloads = []
    stub.download503 = 0
    stub.comments = [
      attachmentComment(9201, 10001, 11, '2026-04-01T10:00:00.000Z', [[501, 'login screen.png', 'image/png', 3000], [502, 'spec.pdf', 'application/pdf', 1500]]),
      attachmentComment(9202, 10003, 555, '2026-04-02T11:30:00.000Z', [[503, 'notes.txt', 'text/plain', 700]]),
      { id: 9203, text: 'Looks fine', created_by: 11, created_at: '2026-04-03T08:00:00.000Z', comment_testcase_values: { comment_id: 9203, testcase_id: 10001 } },
    ]
  }
  function clearAttachments() {
    stub.blobs = {}
    stub.refuseBlobs = new Set()
    stub.downloads = []
    stub.download503 = 0
    stub.comments = []
  }
  async function attachmentRows(projectId: string) {
    return rows<{ case_ext: string; filename: string; content_type: string; size_bytes: number; uploaded_by: string; uploaded_at: Date; external_id: string; s3_key: string | null; is_deleted: number }>(
      `SELECT c.external_id case_ext, a.filename, a.content_type, a.size_bytes, a.uploaded_by, a.uploaded_at, a.external_id, a.s3_key, a.is_deleted
         FROM attachments_metadata a JOIN test_cases c ON c.id = a.entity_id
        WHERE a.project_id = ? AND a.entity_type = 'test_case' ORDER BY a.external_id`,
      [projectId],
    )
  }
  type AttachJob = { status: string; attempts: number; last_error: string | null; p: { attachmentsDone: number; attachmentsSkipped: number; commentsImported: number; message: string; errors: Array<{ row: number; message: string; externalId?: string }> } }
  async function attachJob(jobId: string): Promise<AttachJob> {
    const [job] = await rows<AttachJob>('SELECT status, attempts, last_error, progress_payload p FROM bulk_jobs WHERE id = ?', [jobId])
    return job!
  }
  async function importAttachCases(target: string, options?: Record<string, unknown>) {
    const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT, selection: { caseIds: ATTACH_CASES }, ...(options ? { options } : {}) })
    return started.jobId
  }

  it('WI-185: 3 cases holding 2, 0 and 1 files get 3 attachments with name, type, uploader and date; a text comment still imports and the files add no warning (BUG-464); a re-run downloads nothing', async () => {
    const phase = await import('./testiny-import/attachments-phase')
    phase.testinyAttachmentLimits.sleep = async () => {}
    const target = await newProject('attach')
    svc.testinyImportLimits.sliceCases = 2_000
    stubAttachments()
    try {
      const jobId = await importAttachCases(target)
      await drainUntilDone(jobId)
      const job = await attachJob(jobId)
      const files = await attachmentRows(target)
      const [noel] = await rows<{ id: string }>("SELECT id FROM users WHERE LOWER(email) = 'noel.quadri@example.com'", [])
      const comments = await rows<{ body: string }>('SELECT cc.body FROM case_comments cc JOIN test_cases c ON c.id = cc.test_case_id WHERE c.project_id = ?', [target])
      console.log(`WI-185 attachments: ${JSON.stringify({ status: job.status, done: job.p.attachmentsDone, skipped: job.p.attachmentsSkipped, downloads: stub.downloads, files: files.map((f) => [f.case_ext, f.filename, f.size_bytes, f.external_id]), comments: comments.length, warnings: job.p.errors.map((e) => e.message) })}`)
      assert.equal(job.status, 'succeeded', job.last_error ?? '')
      assert.equal(job.p.attachmentsDone, 3)
      assert.equal(job.p.attachmentsSkipped, 0)
      assert.deepEqual(stub.downloads.sort(), [501, 502, 503])
      assert.deepEqual(files.map((f) => [f.case_ext, f.filename, f.content_type, Number(f.size_bytes), f.external_id]), [
        ['10001', 'login screen.png', 'image/png', 3000, '501:10001'],
        ['10001', 'spec.pdf', 'application/pdf', 1500, '502:10001'],
        ['10003', 'notes.txt', 'text/plain', 700, '503:10003'],
      ])
      assert.equal(files[0]!.uploaded_by, noel!.id, 'the matched Testiny author uploaded it')
      assert.equal(new Date(files[0]!.uploaded_at).toISOString(), '2026-04-01T10:00:00.000Z')
      assert.equal(files[2]!.uploaded_by, SEED_ADMIN_ID, "the importer, for an author Testlane can't match")
      assert.equal(new Date(files[2]!.uploaded_at).toISOString(), '2026-04-02T11:30:00.000Z')
      assert.ok(files.every((f) => f.s3_key), 'stored in S3')
      // BUG-464: the text comment imports; the attachment comments add no comment and no COMMENT_NOT_IMPORTED row.
      assert.deepEqual(comments.map((c) => c.body), ['Looks fine'])
      assert.equal(job.p.commentsImported, 1)
      assert.deepEqual(job.p.errors.filter((e) => /COMMENT_NOT_IMPORTED|ATTACHMENT/.test(e.message)), [])

      const again = await importAttachCases(target)
      await drainUntilDone(again)
      const rerun = await attachJob(again)
      assert.equal(rerun.status, 'succeeded')
      assert.equal(rerun.p.attachmentsDone, 0)
      assert.equal(stub.downloads.length, 3, 'a re-run downloads nothing')
      assert.equal((await attachmentRows(target)).length, 3, 'and creates no attachment')
    } finally {
      clearAttachments()
    }
  })

  it('WI-185: a file over ATTACHMENT_MAX_BYTES is one ATTACHMENT_TOO_LARGE warning and a 404 one ATTACHMENT_NOT_IMPORTED; the rest import', async () => {
    const target = await newProject('attach-limits')
    svc.testinyImportLimits.sliceCases = 2_000
    stubAttachments()
    stub.refuseBlobs = new Set([503])
    const limit = process.env.ATTACHMENT_MAX_BYTES
    process.env.ATTACHMENT_MAX_BYTES = '2000'
    try {
      const jobId = await importAttachCases(target)
      await drainUntilDone(jobId)
      const job = await attachJob(jobId)
      const files = await attachmentRows(target)
      const warnings = job.p.errors.filter((e) => /ATTACHMENT/.test(e.message))
      console.log(`WI-185 limits: ${JSON.stringify({ status: job.status, done: job.p.attachmentsDone, skipped: job.p.attachmentsSkipped, downloads: stub.downloads, warnings })}`)
      assert.equal(job.status, 'succeeded', job.last_error ?? '')
      assert.deepEqual(files.map((f) => f.external_id), ['502:10001'])
      assert.equal(job.p.attachmentsSkipped, 2)
      assert.deepEqual(warnings.map((w) => [w.externalId, w.message]), [
        ['10001', "Warning: ATTACHMENT_TOO_LARGE: login screen.png (3 KB) is over Testlane's 2 KB limit; not imported."],
        ['10003', "Warning: ATTACHMENT_NOT_IMPORTED: notes.txt (attachment 503 on Testiny case 10003) wasn't imported: Testiny answered HTTP 404 for this file (blob/raw/503). Testiny said: \"Blob not found\"."],
      ])
      assert.ok(!stub.downloads.includes(501), 'a file listed over the limit is never downloaded')
      const [report] = await rows<{ outcome: string }>('SELECT outcome FROM import_reports WHERE job_id = ?', [jobId])
      assert.equal(report?.outcome, 'completed_with_warnings')
    } finally {
      if (limit === undefined) delete process.env.ATTACHMENT_MAX_BYTES
      else process.env.ATTACHMENT_MAX_BYTES = limit
      clearAttachments()
    }
  })

  it('WI-185: downloads answering 503 past the retries yield the slice without spending an attempt, then finish with each file once', async () => {
    const target = await newProject('attach-503')
    svc.testinyImportLimits.sliceCases = 2_000
    stubAttachments()
    // More than the client's 3 retries: the first download meets an outage, twice.
    stub.download503 = 8
    try {
      const jobId = await importAttachCases(target)
      const seen: Array<{ status: string; attempts: number; message: string }> = []
      await drainUntilDone(jobId, async () => {
        const job = await attachJob(jobId)
        seen.push({ status: job.status, attempts: job.attempts, message: job.p.message })
      })
      const job = await attachJob(jobId)
      console.log(`WI-185 503: ${JSON.stringify({ status: job.status, attempts: job.attempts, downloads: stub.downloads, seen })}`)
      assert.equal(job.status, 'succeeded', job.last_error ?? '')
      assert.equal(job.attempts, 1, 'no outage spent an attempt')
      assert.ok(seen.some((s) => /^Testiny isn't answering/.test(s.message) && s.attempts === 0), 'the slice yielded on the outage')
      assert.deepEqual(stub.downloads.sort(), [501, 502, 503], 'each file downloaded once')
      assert.equal((await attachmentRows(target)).length, 3)
    } finally {
      clearAttachments()
    }
  })

  it('WI-185: file storage failing a PUT three times yields like an outage; the next slice stores every file once', async () => {
    const phase = await import('./testiny-import/attachments-phase')
    const target = await newProject('attach-s3-down')
    svc.testinyImportLimits.sliceCases = 2_000
    stubAttachments()
    const realPut = phase.testinyAttachmentLimits.putFetch
    let failing = 3
    let puts = 0
    phase.testinyAttachmentLimits.putFetch = (async (...args: Parameters<typeof fetch>) => {
      puts += 1
      if (failing > 0) {
        failing -= 1
        throw new TypeError('fetch failed')
      }
      return realPut(...args)
    }) as typeof fetch
    try {
      const jobId = await importAttachCases(target)
      const seen: string[] = []
      await drainUntilDone(jobId, async () => void seen.push((await attachJob(jobId)).p.message))
      const job = await attachJob(jobId)
      console.log(`WI-185 storage down: ${JSON.stringify({ status: job.status, attempts: job.attempts, puts, downloads: stub.downloads, seen })}`)
      assert.equal(job.status, 'succeeded', job.last_error ?? '')
      assert.equal(job.attempts, 1)
      assert.ok(seen.some((m) => /^File storage isn't answering \(since \d\d:\d\d UTC\); the import carries on when it does\.$/.test(m)), 'the slice said so')
      assert.equal((await attachmentRows(target)).length, 3)
      assert.equal(puts, 6, 'three failed PUTs, then one per file')
    } finally {
      phase.testinyAttachmentLimits.putFetch = realPut
      clearAttachments()
    }
  })

  it('WI-185: a slice that stops mid-phase (one file per slice) resumes on the same page and stores no file twice', async () => {
    const phase = await import('./testiny-import/attachments-phase')
    const target = await newProject('attach-resume')
    svc.testinyImportLimits.sliceCases = 2_000
    stubAttachments()
    phase.testinyAttachmentLimits.sliceFiles = 1
    try {
      const jobId = await importAttachCases(target)
      const continued = await drainUntilDone(jobId)
      const job = await attachJob(jobId)
      console.log(`WI-185 resume: ${JSON.stringify({ status: job.status, attempts: job.attempts, continued, downloads: stub.downloads, done: job.p.attachmentsDone })}`)
      assert.equal(job.status, 'succeeded', job.last_error ?? '')
      assert.ok(continued >= 2, 'the phase yielded between files')
      assert.deepEqual(stub.downloads.sort(), [501, 502, 503], 'no file downloaded twice')
      assert.equal(job.p.attachmentsDone, 3)
      assert.equal((await attachmentRows(target)).length, 3)
    } finally {
      phase.testinyAttachmentLimits.sliceFiles = 400
      clearAttachments()
    }
  })

  it('WI-185 (D4): with no file storage set up the import completes with one row 0 warning and no attachment', async () => {
    const target = await newProject('attach-no-s3')
    svc.testinyImportLimits.sliceCases = 2_000
    stubAttachments()
    const bucket = process.env.S3_ATTACHMENTS_BUCKET
    delete process.env.S3_ATTACHMENTS_BUCKET
    try {
      const jobId = await importAttachCases(target)
      await drainUntilDone(jobId)
      const job = await attachJob(jobId)
      const phase = await import('./testiny-import/attachments-phase')
      assert.equal(job.status, 'succeeded', job.last_error ?? '')
      assert.deepEqual(job.p.errors.filter((e) => /ttachment/.test(e.message)).map((e) => [e.row, e.message]), [[0, phase.TESTINY_ATTACHMENTS_NO_STORAGE_WARNING]])
      assert.equal(stub.downloads.length, 0)
      assert.equal((await attachmentRows(target)).length, 0)
    } finally {
      if (bucket !== undefined) process.env.S3_ATTACHMENTS_BUCKET = bucket
      clearAttachments()
    }
  })

  it('WI-185, WI-177 (D7): include.attachments false brings no file and reads none; the attachment comments still add no warning', async () => {
    const target = await newProject('attach-off')
    svc.testinyImportLimits.sliceCases = 2_000
    stubAttachments()
    try {
      const jobId = await importAttachCases(target, { include: { attachments: false } })
      await drainUntilDone(jobId)
      const job = await attachJob(jobId)
      assert.equal(job.status, 'succeeded', job.last_error ?? '')
      assert.equal(job.p.attachmentsDone, 0)
      assert.equal(stub.downloads.length, 0)
      assert.equal((await attachmentRows(target)).length, 0)
      assert.equal(job.p.commentsImported, 1, 'the text comment still comes')
      assert.deepEqual(job.p.errors.filter((e) => /COMMENT_NOT_IMPORTED|ATTACHMENT/.test(e.message)), [])
    } finally {
      clearAttachments()
    }
  })

  it('WI-185 (R5): a rollback sends the attachments to the Recycle Bin with their cases; purging a case deletes its rows and S3 objects', async () => {
    const { headObject, isMissingError } = await import('../src/storage/s3-client')
    const target = await newProject('attach-rollback')
    svc.testinyImportLimits.sliceCases = 2_000
    stubAttachments()
    const purgeFlag = process.env.ALLOW_TRUE_PURGE
    try {
      const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT, selection: { caseIds: ATTACH_CASES } })
      await drainUntilDone(started.jobId)
      const before = await attachmentRows(target)
      assert.equal(before.length, 3)
      const rolled = await rollBack(target, started.importId, started.jobId)
      assert.deepEqual(rolled, { ids: 3, live: 0 })
      // The rollback recycles the cases (restorable), so their files stay with them, as their comments and steps do.
      const recycled = await attachmentRows(target)
      assert.deepEqual(recycled.map((f) => [f.external_id, f.is_deleted]), before.map((f) => [f.external_id, 0]))
      for (const f of recycled) await headObject(f.s3_key!)

      process.env.ALLOW_TRUE_PURGE = 'true'
      const [withFiles] = await rows<{ id: string }>("SELECT id FROM test_cases WHERE project_id = ? AND external_id = '10001'", [target])
      await cases.purgeCaseNow(SEED_ADMIN_ID, target, withFiles!.id)
      const left = await attachmentRows(target)
      console.log(`WI-185 rollback: ${JSON.stringify({ rolled, before: before.length, afterPurge: left.map((f) => f.external_id) })}`)
      assert.deepEqual(left.map((f) => f.external_id), ['503:10003'], "purging 10001 deletes its two files' rows")
      for (const f of before.filter((b) => b.case_ext === '10001')) {
        await assert.rejects(headObject(f.s3_key!), (err: unknown) => isMissingError(err), 'and their S3 objects')
      }
    } finally {
      if (purgeFlag === undefined) delete process.env.ALLOW_TRUE_PURGE
      else process.env.ALLOW_TRUE_PURGE = purgeFlag
      clearAttachments()
    }
  })

  // ── WI-185 task-02: inline images ────────────────────────────────────────────────────────────────────────────────

  /** Riley's sample 3: an `img` node with fileName, mimeType, ar, width and blobId (the blob entity id). */
  const img = (blobId: number, fileName: string, mimeType: string) => ({ t: 'img', width: 89, children: [{ text: '' }], fileName, mimeType, ar: 1.17, blobId })
  const IMAGE_CASES = [10010, 10011, 10012]
  /**
   * 10010 (Text): a step image, blob 7001. 10011: a missing image (7002, 404) and a PDF (7003) in its preconditions.
   * 10012: an image whose blob 501 is also the case's ATTACHMENT file (the reuse rule).
   */
  function stubImages() {
    const originals = IMAGE_CASES.map((id) => ALL_CASES[id - FIRST_CASE]!)
    const at = (id: number) => id - FIRST_CASE
    ALL_CASES[at(10010)] = { ...originals[0]!, steps_text: slate({ t: 'ol', children: [{ t: 'li', children: [{ text: 'Click the arrow\n' }, img(7001, 'image.png', 'image/webp'), { text: '' }] }] }) } as typeof originals[0]
    ALL_CASES[at(10011)] = { ...originals[1]!, precondition_text: slate({ t: 'p', children: [{ text: 'See ' }, img(7002, 'missing.png', 'image/png'), img(7003, 'doc.pdf', 'application/pdf')] }) } as typeof originals[1]
    ALL_CASES[at(10012)] = { ...originals[2]!, precondition_text: slate({ t: 'p', children: [img(501, 'shot.png', 'image/png')] }) } as typeof originals[2]
    stub.blobs = { 501: blobBytes(3000, 1), 7001: blobBytes(1200, 4), 7003: blobBytes(900, 5) }
    stub.refuseBlobs = new Set()
    stub.downloads = []
    stub.download503 = 0
    stub.comments = [attachmentComment(9401, 10012, 11, '2026-04-05T09:00:00.000Z', [[501, 'shot.png', 'image/png', 3000]])]
    return () => {
      IMAGE_CASES.forEach((id, i) => (ALL_CASES[at(id)] = originals[i]!))
      clearAttachments()
    }
  }
  async function imageCases(projectId: string) {
    return rows<{ id: string; ext: string; preconditions: string | null; steps_text: string | null; versions: number }>(
      `SELECT c.id, c.external_id ext, c.preconditions, c.steps_text, (SELECT COUNT(*) FROM case_versions v WHERE v.case_id = c.id) versions
         FROM test_cases c WHERE c.project_id = ? ORDER BY c.external_id`,
      [projectId],
    )
  }
  const attachmentIdOf = async (projectId: string, externalId: string) =>
    (await rows<{ id: string; entity_id: string }>('SELECT id, entity_id FROM attachments_metadata WHERE project_id = ? AND external_id = ?', [projectId, externalId]))[0]

  it('WI-185 task-02: a step image becomes ![](attachment:<id>) of that case; an image already attached is reused; a missing one and a PDF keep the marker with a reason; a re-run changes nothing', async () => {
    const target = await newProject('inline-images')
    svc.testinyImportLimits.sliceCases = 2_000
    const restore = stubImages()
    try {
      const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT, selection: { caseIds: IMAGE_CASES } })
      await drainUntilDone(started.jobId)
      const [job] = await rows<{ status: string; last_error: string | null; p: { imagesLinked: number; attachmentsDone: number; errors: Array<{ message: string; externalId?: string }> } }>('SELECT status, last_error, progress_payload p FROM bulk_jobs WHERE id = ?', [started.jobId])
      const cases = await imageCases(target)
      const byExt = new Map(cases.map((c) => [c.ext, c]))
      const inline = await attachmentIdOf(target, 'inline:7001:10010')
      const attached = await attachmentIdOf(target, '501:10012')
      const imageRows = job!.p.errors.filter((e) => /image/i.test(e.message)).map((e) => [e.externalId, e.message])
      console.log(`WI-185 inline: ${JSON.stringify({ status: job!.status, imagesLinked: job!.p.imagesLinked, downloads: stub.downloads, imageRows, cases: cases.map((c) => [c.ext, c.preconditions, c.steps_text, Number(c.versions)]) })}`)
      assert.equal(job!.status, 'succeeded', job!.last_error ?? '')
      assert.equal(job!.p.imagesLinked, 2)
      assert.ok(inline && inline.entity_id === byExt.get('10010')!.id, 'the image is an attachment of its own case')
      assert.match(byExt.get('10010')!.steps_text ?? '', new RegExp(`!\\[\\]\\(attachment:${inline!.id}\\)`))
      assert.ok(attached && attached.entity_id === byExt.get('10012')!.id)
      assert.equal(byExt.get('10012')!.preconditions, `![](attachment:${attached!.id})`, 'the attached file is reused, not stored twice')
      assert.equal((await rows('SELECT id FROM attachments_metadata WHERE project_id = ? AND external_id = ?', [target, 'inline:501:10012'])).length, 0)
      assert.deepEqual(stub.downloads.sort((a, b) => a - b), [501, 7001, 7002], 'the attachment once, the image once, the missing one tried; never the PDF')
      assert.match(byExt.get('10011')!.preconditions ?? '', /\\\[image: missing\.png\]\\\[image: doc\.pdf\]/)
      assert.deepEqual(imageRows, [
        ['10011', 'Warning: IMAGE_NOT_IMPORTED: missing.png stays [image: missing.png]: Testiny answered HTTP 404 for this file (blob/raw/7002). Testiny said: "Blob not found".'],
        ['10011', "Warning: IMAGE_NOT_IMPORTED: doc.pdf stays [image: doc.pdf]: only PNG, JPEG, GIF, WebP and BMP images show in the text, and this file isn't one (application/pdf)."],
      ])
      const versions = new Map(cases.map((c) => [c.ext, Number(c.versions)]))

      const again = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT, selection: { caseIds: IMAGE_CASES } })
      stub.downloads = []
      await drainUntilDone(again.jobId)
      const [rerun] = await rows<{ status: string; p: { imagesLinked: number } }>('SELECT status, progress_payload p FROM bulk_jobs WHERE id = ?', [again.jobId])
      const after = await imageCases(target)
      console.log(`WI-185 inline re-run: ${JSON.stringify({ imagesLinked: rerun!.p.imagesLinked, downloads: stub.downloads, versions: after.map((c) => [c.ext, Number(c.versions)]) })}`)
      assert.equal(rerun!.status, 'succeeded')
      assert.equal(rerun!.p.imagesLinked, 0)
      assert.deepEqual(stub.downloads, [7002], 'nothing stored is downloaded again; the missing image is tried again')
      for (const c of after) {
        assert.equal(Number(c.versions), versions.get(c.ext), `${c.ext}: no further version`)
        assert.equal(c.steps_text, byExt.get(c.ext)!.steps_text)
        assert.equal(c.preconditions, byExt.get(c.ext)!.preconditions)
      }
    } finally {
      restore()
    }
  })

  it('N-BUG-56: a selected start never counts the whole project: case IDs store their count, folders store 0 until the job reads them', async () => {
    svc.testinyImportLimits.sliceCases = 2_000
    const byIds = await newProject('total-ids')
    stub.countRequests = 0
    const ids = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: byIds, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT, selection: { caseIds: [10001, 10002, 10003] } })
    const byFolder = await newProject('total-folder')
    const folder = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: byFolder, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT, selection: { folderIds: [9002] } })
    const payloadOf = async (jobId: string) =>
      (await rows<{ t: number; total: number | null }>("SELECT JSON_EXTRACT(payload, '$.totalRows') t, JSON_EXTRACT(progress_payload, '$.total') total FROM bulk_jobs WHERE id = ?", [jobId]))[0]!
    const [idsQueued, folderQueued] = [await payloadOf(ids.jobId), await payloadOf(folder.jobId)]
    const counts = stub.countRequests
    await drainUntilDone(ids.jobId)
    await drainUntilDone(folder.jobId)
    const folderDone = await payloadOf(folder.jobId)
    console.log(`N-BUG-56: ${JSON.stringify({ idsQueued, folderQueued, counts, folderDone })}`)
    assert.equal(Number(idsQueued.t), 3)
    assert.equal(Number(folderQueued.t), 0)
    assert.equal(counts, 0, 'no whole-project count request for either start')
    assert.ok(Number(folderDone.total) > 0, 'the job sets the real total once it has read the folders')
    // A whole-project start still counts.
    const whole = await newProject('total-whole')
    const wholeStart = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: whole, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT })
    assert.equal(Number((await payloadOf(wholeStart.jobId)).t), CASE_COUNT)
    assert.equal(stub.countRequests, 1)
    await drainUntilDone(wholeStart.jobId)
  })

  it('N-BUG-46: an inline image Testiny answers 400 is one IMAGE_NOT_IMPORTED row; the job completes and every later phase runs', async () => {
    const target = await newProject('inline-400')
    svc.testinyImportLimits.sliceCases = 2_000
    const restore = stubImages()
    stub.badBlobs = new Set([7001])
    const historyBefore = stub.historyRequests
    try {
      const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT, selection: { caseIds: IMAGE_CASES } })
      await drainUntilDone(started.jobId)
      const [job] = await rows<{ status: string; attempts: number; last_error: string | null; p: { phase: string; imagesLinked: number; errors: Array<{ message: string; externalId?: string }> } }>('SELECT status, attempts, last_error, progress_payload p FROM bulk_jobs WHERE id = ?', [started.jobId])
      const refused = job!.p.errors.filter((e) => /image\.png/.test(e.message)).map((e) => [e.externalId, e.message])
      console.log(`N-BUG-46 inline 400: ${JSON.stringify({ status: job!.status, attempts: job!.attempts, phase: job!.p.phase, refused, history: stub.historyRequests - historyBefore })}`)
      assert.equal(job!.status, 'succeeded', job!.last_error ?? '')
      assert.equal(job!.attempts, 1, 'the refused file never failed a slice')
      assert.equal(job!.p.phase, 'done')
      assert.deepEqual(refused, [['10010', 'Warning: IMAGE_NOT_IMPORTED: image.png stays [image: image.png]: Testiny answered HTTP 400 for this file (blob/raw/7001). Testiny said: "Invalid blob request".']])
      assert.ok(stub.historyRequests > historyBefore, 'the history phase ran after the images phase')
    } finally {
      stub.badBlobs = new Set()
      restore()
    }
  })

  it('WI-185 task-02, WI-177 (D7), N-BUG-58: include.attachments false also leaves the images as markers, downloads nothing and says so in one row', async () => {
    const target = await newProject('inline-off')
    svc.testinyImportLimits.sliceCases = 2_000
    const restore = stubImages()
    try {
      const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT, selection: { caseIds: IMAGE_CASES }, options: { include: { attachments: false } } })
      await drainUntilDone(started.jobId)
      const [job] = await rows<{ status: string; p: { imagesLinked: number; errors: Array<{ message: string; externalId?: string }> } }>('SELECT status, progress_payload p FROM bulk_jobs WHERE id = ?', [started.jobId])
      const cases = await imageCases(target)
      assert.equal(job!.status, 'succeeded')
      assert.equal(job!.p.imagesLinked, 0)
      assert.deepEqual(stub.downloads, [])
      assert.match(cases.find((c) => c.ext === '10010')!.steps_text ?? '', /\\\[image: image\.png\]/)
      // N-BUG-58: one row 0 summary for the three cases with images, and no per-case image rows.
      const imageRows = job!.p.errors.filter((e) => /image/i.test(e.message))
      console.log(`N-BUG-58: ${JSON.stringify(imageRows)}`)
      assert.deepEqual(imageRows, [{ row: 0, message: 'Warning: Inline images in 3 cases weren\'t imported because "Attachments and inline images" was left out; each shows as [image: file name].' }])
      assert.equal(svc.testinyImagesLeftOutMessage(1, 'storage'), "Warning: Inline images in 1 case weren't imported because file storage isn't set up on this Testlane; each shows as [image: file name].")
    } finally {
      restore()
    }
  })

  // ── WI-185 task-05 (review): the file loops stop with the server ─────────────────────────────────────────────────

  /** Drains until done; the server "stops" after the first download `stopAfter` names, then starts again. */
  async function drainWithStopAfterDownload(jobId: string, stopAfter: (id: number) => boolean) {
    let atStop: { downloads: number[]; status: string; attempts: number } | undefined
    stub.onDownload = (id) => {
      if (!stopAfter(id)) return
      stub.onDownload = undefined
      jobs.requestBulkJobStop()
    }
    try {
      for (let i = 0; i < 40; i++) {
        await jobs.drainBulkJobs({ limit: 5 })
        if (jobs.isBulkJobStopping()) {
          const [job] = await rows<{ status: string; attempts: number }>('SELECT status, attempts FROM bulk_jobs WHERE id = ?', [jobId])
          atStop = { downloads: [...stub.downloads], status: job!.status, attempts: job!.attempts }
          jobs.resetBulkJobStopForTests()
        }
        const [job] = await rows<{ status: string }>('SELECT status FROM bulk_jobs WHERE id = ?', [jobId])
        if (job!.status === 'succeeded' || job!.status === 'failed') break
      }
    } finally {
      stub.onDownload = undefined
      jobs.resetBulkJobStopForTests()
    }
    return atStop
  }

  it('WI-185 task-05: a server that starts stopping after a page\'s first file stops before the next one; the next slice finishes the page, no file twice', async () => {
    const target = await newProject('attach-stop')
    svc.testinyImportLimits.sliceCases = 2_000
    stubAttachments()
    try {
      const jobId = await importAttachCases(target)
      const atStop = await drainWithStopAfterDownload(jobId, () => true)
      const job = await attachJob(jobId)
      console.log(`WI-185 task-05 attachments stop: ${JSON.stringify({ atStop, downloads: stub.downloads, status: job.status, attempts: job.attempts })}`)
      assert.ok(atStop, 'the stop was requested')
      assert.equal(atStop!.downloads.length, 1, 'no file after the one in flight when the stop came')
      assert.equal(atStop!.status, 'queued', 'the slice handed the job back')
      assert.equal(job.status, 'succeeded', job.last_error ?? '')
      assert.equal(job.attempts, 1)
      assert.deepEqual(stub.downloads.sort((a, b) => a - b), [501, 502, 503], 'each file once')
      assert.equal((await attachmentRows(target)).length, 3)
    } finally {
      clearAttachments()
    }
  })

  it('WI-185 task-05: the images phase also stops before its next image when the server starts stopping', async () => {
    const target = await newProject('inline-stop')
    svc.testinyImportLimits.sliceCases = 2_000
    const restore = stubImages()
    try {
      const started = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT, selection: { caseIds: IMAGE_CASES } })
      // 7001 is the first inline image the phase downloads; 7002 (the missing one) comes after it.
      const atStop = await drainWithStopAfterDownload(started.jobId, (id) => id === 7001)
      const [job] = await rows<{ status: string; attempts: number; last_error: string | null; p: { imagesLinked: number } }>('SELECT status, attempts, last_error, progress_payload p FROM bulk_jobs WHERE id = ?', [started.jobId])
      console.log(`WI-185 task-05 images stop: ${JSON.stringify({ atStop, downloads: stub.downloads, status: job!.status, imagesLinked: job!.p.imagesLinked })}`)
      assert.ok(atStop)
      assert.deepEqual(atStop!.downloads, [501, 7001], 'nothing after the image in flight')
      assert.equal(job!.status, 'succeeded', job!.last_error ?? '')
      assert.equal(job!.attempts, 1)
      assert.equal(job!.p.imagesLinked, 2)
      assert.deepEqual(stub.downloads.sort((a, b) => a - b), [501, 7001, 7002], 'each file once')
    } finally {
      restore()
    }
  })

  it('WI-185 task-05 B: a re-run with include.attachments false keeps the images already stored and writes no new version', async () => {
    const target = await newProject('inline-keep')
    svc.testinyImportLimits.sliceCases = 2_000
    const restore = stubImages()
    try {
      const first = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT, selection: { caseIds: IMAGE_CASES } })
      await drainUntilDone(first.jobId)
      const before = await imageCases(target)
      stub.downloads = []
      const again = await start.startTestinyImport({ actorId: SEED_ADMIN_ID, projectId: target, address, apiKey: KEY, testinyProjectId: TESTINY_PROJECT, selection: { caseIds: IMAGE_CASES }, options: { include: { attachments: false } } })
      await drainUntilDone(again.jobId)
      const [job] = await rows<{ status: string; p: { imagesLinked: number } }>('SELECT status, progress_payload p FROM bulk_jobs WHERE id = ?', [again.jobId])
      const after = await imageCases(target)
      console.log(`WI-185 task-05 B: ${JSON.stringify({ status: job!.status, downloads: stub.downloads, before: before.map((c) => [c.ext, Number(c.versions)]), after: after.map((c) => [c.ext, Number(c.versions), c.preconditions, c.steps_text]) })}`)
      assert.equal(job!.status, 'succeeded')
      assert.deepEqual(stub.downloads, [], 'attachments off: nothing downloaded')
      const by = new Map(after.map((c) => [c.ext, c]))
      assert.match(by.get('10010')!.steps_text ?? '', /!\[\]\(attachment:/)
      assert.match(by.get('10012')!.preconditions ?? '', /^!\[\]\(attachment:/)
      for (const c of before) {
        const a = by.get(c.ext)!
        assert.equal(Number(a.versions), Number(c.versions), `${c.ext}: no new version`)
        assert.equal(a.steps_text, c.steps_text)
        assert.equal(a.preconditions, c.preconditions)
      }
    } finally {
      restore()
    }
  })
})

