/**
 * Nothing in one org can be read or changed from another, over HTTP, for every API route (WI-128).
 *
 * Calls the RUNNING production build (a lane's standalone server) with `fetch`, as signed-in users of org A
 * (the seed org) using org B's ids (the two-org fixture plus `cross-org-http-fixture.ts`), and checks:
 * - every `org` route of `src/testing/cross-org-routes.ts` is refused (401, 403 or 404, never a flag's code);
 * - every `orgwide` GET shows A none of B's ids; every `self` GET returns the caller's own data;
 * - org A's Administrator with A's own project and B's other ids (a route that trusts the wrong id) gets
 *   nothing of B's;
 * - org B's data is unchanged afterwards (a fingerprint of every table, filtered to B);
 * - B's own Administrator gets 2xx on the same GETs (positive control), and can do four real writes;
 * - org A's Administrator's API token gets the same refusals as their session (task-02);
 * - a Super Admin of A switched into B (`PUT /api/me/org`) gets B's GETs, is refused A's ids, and B's org-wide
 *   lists show none of A; with the session still in B, their API token acts in the home org A (BUG-271).
 * It also fails when a route on disk or in scripts/api-endpoint-purposes.json has no catalogue entry:
 * a NEW ROUTE NEEDS AN ENTRY in cross-org-routes.ts.
 *
 * - archive, restore, the archived list and project delete refuse another org's projects at the org check
 *   (task-03; needs ALLOW_PROJECT_DELETE=true in the build's .env, never anywhere shared).
 * Needs: API_BASE_URL (the lane's build, never port 3000), a disposable database (testlane_laneN or *_test)
 * that the build also uses, TESTLANE_JIRA_USE_MOCK=1 and TESTINY_ALLOWED_HOSTS=testiny.invalid in the build's
 * .env (Testiny routes answer 404 to everyone without it), and ALLOW_WORKSPACE_RESET=true (the reset routes
 * refuse with RESET_DISABLED before their project check without it). Skips otherwise.
 * CROSS_ORG_REPORT=<file.md> writes the routes table there.
 * Run from packages/db:
 *   API_BASE_URL=http://localhost:3002 pnpm test:cross-org-http
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createCrossOrgHttpFixture, type CrossOrgHttpFixture, type SpecUser } from '../src/testing/cross-org-http-fixture'
import { CROSS_ORG_ROUTES, routeArea, routeMethod, type CrossOrgIds, type RouteEntry, type RouteRequest } from '../src/testing/cross-org-routes'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const BASE_URL = (process.env.API_BASE_URL ?? '').replace(/\/$/, '')

function skipReason(): false | string {
  const db = skipUnlessDisposable()
  if (db) return db
  if (!BASE_URL) return 'API_BASE_URL is not set: point it at the lane build (e.g. http://localhost:3002)'
  let port = ''
  try {
    const url = new URL(BASE_URL)
    port = url.port || (url.protocol === 'https:' ? '443' : '80')
  } catch {
    return `API_BASE_URL "${BASE_URL}" is not a URL`
  }
  if (port === '3000') return "API_BASE_URL is port 3000, the machine owner's own server: use your lane's port"
  return false
}

const skip = skipReason()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

/** Codes a route answers while its env flag is off, before any scope check: such a refusal proves nothing. */
const FLAG_CODES = new Set(['TESTINY_DISABLED', 'PROJECT_DELETE_DISABLED', 'RESET_DISABLED'])

interface Caller {
  label: string
  auth: 'session' | 'token'
  headers: Record<string, string>
}

interface Answer {
  status: number
  code: string
  text: string
  json: unknown
}

async function send(caller: Caller, method: string, req: RouteRequest): Promise<Answer> {
  const headers: Record<string, string> = { ...caller.headers }
  let body: string | undefined
  if (req.raw) {
    headers['Content-Type'] = req.raw.contentType
    body = req.raw.text
  } else if (req.body !== undefined) {
    headers['Content-Type'] = 'application/json'
    body = JSON.stringify(req.body)
  }
  const res = await fetch(`${BASE_URL}${req.path}`, { method, headers, body, redirect: 'manual' })
  const text = await res.text()
  let json: unknown = null
  try {
    json = JSON.parse(text)
  } catch {
    json = null
  }
  const code = (json as { error?: { code?: string } } | null)?.error?.code ?? ''
  return { status: res.status, code, text, json }
}

async function signIn(user: SpecUser): Promise<Caller> {
  const csrfRes = await fetch(`${BASE_URL}/api/auth/csrf`)
  const { csrfToken } = (await csrfRes.json()) as { csrfToken: string }
  const csrfCookie = (csrfRes.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ')
  const res = await fetch(`${BASE_URL}/api/auth/callback/credentials`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: csrfCookie },
    body: new URLSearchParams({ csrfToken, email: user.email, password: user.password, callbackUrl: `${BASE_URL}/`, json: 'true' }).toString(),
    redirect: 'manual',
  })
  const session = (res.headers.getSetCookie?.() ?? []).find((c) => c.includes('next-auth.session-token'))
  if (!session) throw new Error(`Sign-in failed for ${user.email} (HTTP ${res.status})`)
  return { label: user.email, auth: 'session', headers: { Cookie: session.split(';')[0] } }
}

function cell(a: Answer): string {
  return `${a.status}${a.code ? ` ${a.code}` : ''}`
}

const is2xx3xx = (status: number) => status >= 200 && status < 400

// ── Fingerprint of org B's data ──────────────────────────────────────────────

/**
 * Per table: a filter to the rows of one scope, by whichever key columns the table has. `org` takes every row
 * of the org (org B is small); `projects` takes only rows reached through the given projects (org A keeps its
 * own seed data, so its scope is the spec's projects plus the spec's own org-level rows, `rowIds`).
 */
interface Scope {
  orgId?: string
  projectIds?: string[]
  rowIds?: Record<string, string[]>
}

function scopeFilters(columns: Map<string, Set<string>>, scope: Scope): Array<{ table: string; where: string; params: unknown[]; order: string; stamp: string | null }> {
  const p = scope.orgId ? { sql: 'SELECT id FROM projects WHERE org_id = ?', params: [scope.orgId] } : { sql: '?', params: [scope.projectIds ?? []] }
  const via = (sql: string) => ({ sql: sql.replace('§', p.sql), params: p.params })
  const keys: Array<[string, { sql: string; params: unknown[] }]> = [
    ['project_id', via('§')],
    ['test_run_id', via('SELECT id FROM test_runs WHERE project_id IN (§)')],
    ['test_run_case_id', via('SELECT id FROM test_run_cases WHERE test_run_id IN (SELECT id FROM test_runs WHERE project_id IN (§))')],
    ['test_case_id', via('SELECT id FROM test_cases WHERE project_id IN (§)')],
    ['case_id', via('SELECT id FROM test_cases WHERE project_id IN (§)')],
    ['test_plan_id', via('SELECT id FROM test_plans WHERE project_id IN (§)')],
    ['job_id', via('SELECT id FROM bulk_jobs WHERE project_id IN (§)')],
    ['defect_id', via('SELECT id FROM defects WHERE project_id IN (§)')],
    ['requirement_id', via('SELECT id FROM requirements WHERE project_id IN (§)')],
  ]
  if (scope.orgId) {
    keys.unshift(['org_id', { sql: '?', params: [scope.orgId] }])
    keys.push(
      ['user_id', { sql: 'SELECT id FROM users WHERE org_id = ?', params: [scope.orgId] }],
      ['field_id', { sql: 'SELECT id FROM custom_field_definitions WHERE org_id = ?', params: [scope.orgId] }],
      ['api_key_id', { sql: 'SELECT id FROM api_keys WHERE org_id = ?', params: [scope.orgId] }],
      // N-WI-22: a ticket's events, links and pauses belong to the ticket's org.
      ['ticket_id', { sql: 'SELECT id FROM support_tickets WHERE org_id = ?', params: [scope.orgId] }],
    )
  }
  const out = []
  for (const [table, cols] of columns) {
    const parts: string[] = []
    const params: unknown[] = []
    if (table === 'organisations' && scope.orgId) {
      parts.push('id = ?')
      params.push(scope.orgId)
    }
    if (table === 'projects' && !scope.orgId) {
      parts.push('id IN (?)')
      params.push(scope.projectIds ?? [])
    }
    const own = scope.rowIds?.[table]
    if (own?.length) {
      parts.push('id IN (?)')
      params.push(own)
    }
    for (const [col, sub] of keys) {
      if (!cols.has(col)) continue
      parts.push(`${col} IN (${sub.sql})`)
      params.push(...sub.params)
    }
    if (parts.length === 0) continue
    out.push({
      table,
      where: parts.join(' OR '),
      params,
      order: cols.has('id') ? 'id' : '1',
      stamp: cols.has('updated_at') ? 'updated_at' : cols.has('created_at') ? 'created_at' : null,
    })
  }
  return out
}

async function fingerprint(scope: Scope): Promise<Record<string, string>> {
  const [rows] = await pool!.query(
    "SELECT table_name AS t, column_name AS c FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name <> '__drizzle_migrations'",
  )
  const columns = new Map<string, Set<string>>()
  for (const r of rows as Array<{ t: string; c: string }>) {
    if (!columns.has(r.t)) columns.set(r.t, new Set())
    columns.get(r.t)!.add(r.c)
  }
  const out: Record<string, string> = {}
  for (const f of scopeFilters(columns, scope)) {
    const [data] = await pool!.query(`SELECT * FROM \`${f.table}\` WHERE ${f.where} ORDER BY ${f.order}`, f.params)
    const list = data as Array<Record<string, unknown>>
    const newest = f.stamp ? list.reduce((m, r) => (String(r[f.stamp!] ?? '') > m ? String(r[f.stamp!] ?? '') : m), '') : ''
    const hash = createHash('sha256').update(JSON.stringify(list)).digest('hex').slice(0, 16)
    out[f.table] = `${list.length} rows, newest ${newest || '-'}, ${hash}`
  }
  return out
}

function changedTables(before: Record<string, string>, after: Record<string, string>): string[] {
  return Object.keys({ ...before, ...after }).filter((t) => before[t] !== after[t]).map((t) => `${t}: ${before[t]} → ${after[t]}`)
}

// ── The route list on disk (as scripts/generate-api-endpoint-index.mjs walks it) ─

function diskRoutes(): string[] {
  const apiRoot = path.join(REPO_ROOT, 'apps/web/src/app/api')
  const appRoot = path.join(REPO_ROOT, 'apps/web/src/app')
  const files: string[] = []
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name === 'route.ts') files.push(full)
    }
  }
  walk(apiRoot)
  const out: string[] = []
  for (const file of files) {
    const route = '/' + path.relative(appRoot, file).split(path.sep).join('/').replace(/\/route\.ts$/, '')
    const source = fs.readFileSync(file, 'utf8')
    const methods = new Set<string>()
    for (const m of source.matchAll(/^export\s+(?:async\s+)?function\s+(GET|POST|PUT|PATCH|DELETE)\b/gm)) methods.add(m[1])
    for (const m of source.matchAll(/^export\s*\{[^}]*\bas\s+(GET|POST|PUT|PATCH|DELETE)\b/gm)) {
      for (const n of m[0].matchAll(/\bas\s+(GET|POST|PUT|PATCH|DELETE)\b/g)) methods.add(n[1])
    }
    for (const method of methods) out.push(`${method} ${route}`)
  }
  return out
}

// ── The spec ─────────────────────────────────────────────────────────────────

interface Row {
  entry: RouteEntry
  cells: Record<string, string>
}

describe('cross-org isolation over HTTP (WI-128)', { skip }, () => {
  let fx: CrossOrgHttpFixture
  let ids: CrossOrgIds
  let aAdmin: Caller
  let aEditor: Caller
  let bAdmin: Caller
  let bSuperAdmin: Caller
  let aAdminToken: Caller
  let saSession: Caller
  let saToken: Caller
  let idsA: CrossOrgIds
  let attackers: Caller[] = []
  /** The Super Admin's active_org_id as the run ends, read before the fixture removes them. */
  let saActiveOrgAtEnd: string | null | undefined
  let before0: Record<string, string> = {}
  let orgCountBefore = 0
  const rows = new Map<string, Row>()
  /** Extra checks that aren't one route's call (positive writes, probes), for the report. */
  const extras: string[] = []
  /** The project lifecycle block's calls (task-03), as table rows. */
  const lifecycleRows: string[] = []
  const columns: string[] = []
  const areas = [...new Set(CROSS_ORG_ROUTES.map((e) => routeArea(e.key)))]

  function record(entry: RouteEntry, column: string, value: string) {
    if (!columns.includes(column)) columns.push(column)
    if (!rows.has(entry.key)) rows.set(entry.key, { entry, cells: {} })
    rows.get(entry.key)!.cells[column] = value
  }

  const markerIn = (text: string, markers: string[]) => markers.find((m) => m && text.includes(m)) ?? null
  const hasBMarker = (text: string) => markerIn(text, fx.bMarkers)

  before(async () => {
    const [[{ n }]] = (await pool!.query('SELECT COUNT(*) n FROM organisations')) as unknown as [[{ n: number }]]
    orgCountBefore = Number(n)
    fx = await createCrossOrgHttpFixture(pool!)
    // Each user signs in once (the sign-in limit is 5 failures per 15 minutes).
    aAdmin = { ...(await signIn(fx.aAdmin)), label: "A's Administrator" }
    aEditor = { ...(await signIn(fx.aEditor)), label: "A's Editor" }
    bAdmin = { ...(await signIn(fx.bAdmin)), label: "B's Administrator" }
    bSuperAdmin = { ...(await signIn(fx.bSuperAdmin)), label: "B's Super Admin" }
    saSession = { ...(await signIn(fx.aSuperAdmin)), label: "A's Super Admin (session)" }
    // Full keys on all projects (task-02 Decided): a refusal is never the key's scope. Never printed.
    const admin = await import('./AdminSettingsService')
    const token = async (userId: string) => (await admin.createApiKey({ actorId: userId, name: `Spec cross-org ${Date.now()}`, userId, access: 'write' })).token
    aAdminToken = { label: "A's Administrator (token)", auth: 'token', headers: { Authorization: `Bearer ${await token(fx.aAdmin.id)}` } }
    saToken = { label: "A's Super Admin (token)", auth: 'token', headers: { Authorization: `Bearer ${await token(fx.aSuperAdmin.id)}` } }
    attackers = [aAdmin, aEditor, aAdminToken]
    // Two ids live in the server's memory, so each org's Administrator makes them over HTTP.
    const inMemory = async (caller: Caller, projectId: string) => {
      const exp = await send(caller, 'POST', { path: `/api/projects/${projectId}/exports`, body: { entry: 'dashboard', format: 'csv', sections: ['summary'], scopeLabel: 'All', fileStem: 'spec' } })
      assert.ok(is2xx3xx(exp.status), `export as ${caller.label}: ${cell(exp)}`)
      const session = await send(caller, 'POST', { path: `/api/projects/${projectId}/cases/import/session`, body: {} })
      assert.ok(is2xx3xx(session.status), `import session as ${caller.label}: ${cell(session)}`)
      const data = (session.json as { data?: { importId?: string; id?: string } }).data ?? {}
      return { artifactB: (exp.json as { data: { id: string } }).data.id, sessionB: data.importId ?? data.id ?? '' }
    }
    ids = { ...fx.ids, ...(await inMemory(bAdmin, fx.ids.projectB)) }
    idsA = { ...fx.idsA, ...(await inMemory(aAdmin, fx.idsA.projectB)) }
    fx.bMarkers.push(ids.artifactB, ids.sessionB)
    fx.aMarkers.push(idsA.artifactB, idsA.sessionB)
    before0 = await fingerprint({ orgId: ids.orgB })
  })

  after(async () => {
    if (fx) {
      // Restore the switch even when a test failed (task-02), then read it back for the report.
      await pool!.query('UPDATE users SET active_org_id = NULL WHERE id = ?', [fx.aSuperAdmin.id])
      const [[row]] = (await pool!.query('SELECT active_org_id FROM users WHERE id = ?', [fx.aSuperAdmin.id])) as unknown as [[{ active_org_id: string | null }]]
      saActiveOrgAtEnd = row?.active_org_id
      extras.push(`After the run: \`SELECT active_org_id FROM users WHERE id = '${fx.aSuperAdmin.id}'\` (A's Super Admin, before the fixture removes them) → ${saActiveOrgAtEnd === null ? 'NULL' : saActiveOrgAtEnd}`)
    }
    if (process.env.CROSS_ORG_REPORT) writeReport(process.env.CROSS_ORG_REPORT)
    await fx?.cleanup()
    const [[{ n }]] = (await pool!.query('SELECT COUNT(*) n FROM organisations')) as unknown as [[{ n: number }]]
    assert.equal(Number(n), orgCountBefore, 'the organisation count is back where it started')
    assert.equal(saActiveOrgAtEnd ?? null, null, "the Super Admin's active_org_id is NULL")
    await pool?.end()
  })

  function writeReport(file: string) {
    const lines: string[] = []
    lines.push(`# Cross-org routes (WI-128)`, '', `Run ${new Date().toISOString()} against ${BASE_URL}. ${CROSS_ORG_ROUTES.length} routes.`, '')
    lines.push(`| Route | Class | ${columns.join(' | ')} | Note |`, `| --- | --- | ${columns.map(() => '---').join(' | ')} | --- |`)
    for (const entry of CROSS_ORG_ROUTES) {
      const row = rows.get(entry.key)
      const note = [entry.knownGap && `knownGap: ${entry.knownGap}`, entry.provedIn && `proved in ${entry.provedIn}`, entry.noBId, !entry.req && entry.reason, entry.req && entry.reason]
        .filter(Boolean)
        .join('; ')
      lines.push(`| \`${entry.key}\` | ${entry.cls} | ${columns.map((c) => row?.cells[c] ?? '').join(' | ')} | ${note.replace(/\|/g, '/')} |`)
    }
    if (lifecycleRows.length) {
      lines.push('', '## Project lifecycle across orgs (task-03)', '', '| Check | Caller | Expected | Got | Result |', '| --- | --- | --- | --- | --- |', ...lifecycleRows)
    }
    if (extras.length) lines.push('', '## Other checks', '', ...extras.map((e) => `- ${e}`))
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, lines.join('\n') + '\n')
  }

  /** null when A's caller was refused as the entry expects, else what went wrong. */
  function checkAttack(entry: RouteEntry, caller: Caller, a: Answer, markers: string[] = fx.bMarkers): string | null {
    if (a.code === 'TOKEN_SCOPE') return 'refused by the key scope (TOKEN_SCOPE), not the org check'
    if (FLAG_CODES.has(a.code)) return entry.provedIn ? null : `refused by a flag (${a.code}), not the org check`
    if (a.status >= 500) return `server error ${cell(a)}`
    if (entry.knownGap) return null
    if (caller.auth === 'token' && entry.sessionOnly) return a.status === 403 && a.code === 'SESSION_REQUIRED' ? null : `expected 403 SESSION_REQUIRED, got ${cell(a)}`
    if (entry.noBId) {
      const marker = markerIn(a.text, markers)
      return marker ? `answer holds the other org's ${marker}` : null
    }
    if (entry.attackCheck) return entry.attackCheck(a.status, a.json)
    if (entry.refusedAs && a.status === entry.refusedAs.status && a.code === entry.refusedAs.code) return null
    if (a.status === 400) return `400 ${a.code}: the body didn't reach the scope check`
    if (![401, 403, 404].includes(a.status)) return `not refused: ${cell(a)}`
    if (entry.attackCode && a.code !== entry.attackCode) return `expected ${entry.attackCode}, got ${cell(a)}`
    return null
  }

  /** A's own project with B's other ids, when the request carries one: the route must not trust the child id. */
  function mixedRequest(entry: RouteEntry): RouteRequest | null {
    if (entry.cls !== 'org' || !entry.req || entry.noBId || entry.knownGap) return null
    const plain = entry.req(ids)
    if (!plain.path.includes(ids.projectB)) return null
    const mixed = entry.req({ ...ids, projectB: ids.projectA })
    const text = mixed.path + JSON.stringify(mixed.body ?? '')
    const children = [ids.folderB, ids.caseB, ids.attachmentB, ids.planB, ids.runB, ids.runCaseB, ids.runAutoB, ids.defectB, ids.fieldB, ids.roleB,
      ids.requirementB, ids.milestoneB, ids.filterB, ids.scheduleB, ids.shareB, ids.savedReportB, ids.presetB, ids.artifactB, ids.commentB, ids.linkB,
      ids.stepSnapshotB, ids.jobB, ids.sessionB, ids.editorB, ids.adminB]
    return children.some((c) => c && text.includes(c)) ? mixed : null
  }

  it('catalogue: every route on disk and in api-endpoint-purposes.json has one entry, and every entry is a route', () => {
    const json = Object.keys(JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'scripts/api-endpoint-purposes.json'), 'utf8')))
    const disk = diskRoutes()
    const listed = CROSS_ORG_ROUTES.map((e) => e.key)
    const dupes = listed.filter((k, i) => listed.indexOf(k) !== i)
    assert.deepEqual(dupes, [], 'routes listed twice')
    const catalogue = new Set(listed)
    assert.deepEqual(json.filter((k) => !catalogue.has(k)).sort(), [], 'in scripts/api-endpoint-purposes.json but not in cross-org-routes.ts')
    assert.deepEqual(disk.filter((k) => !catalogue.has(k)).sort(), [], 'a route.ts exports it but cross-org-routes.ts has no entry')
    const real = new Set([...json, ...disk])
    assert.deepEqual(listed.filter((k) => !real.has(k)).sort(), [], 'cross-org-routes.ts names a route that no longer exists')
    const unexplained = CROSS_ORG_ROUTES.filter((e) => !e.req && !e.reason).map((e) => e.key)
    assert.deepEqual(unexplained, [], 'an entry that is never called needs a reason')
    const calledButNever = CROSS_ORG_ROUTES.filter((e) => ['public', 'scheduler', 'auth', 'excluded'].includes(e.cls) && e.req).map((e) => e.key)
    assert.deepEqual(calledButNever, [], 'public, scheduler, auth and excluded routes are never called')
    const orgWithoutCall = CROSS_ORG_ROUTES.filter((e) => e.cls === 'org' && !e.req).map((e) => e.key)
    assert.deepEqual(orgWithoutCall, [], 'every org route is called')
  })

  describe("org A's callers on org B's ids", () => {
    for (const area of areas) {
      it(`${area}: org routes refused, org-wide GETs show none of B, self GETs the caller's own`, async () => {
        const failures: string[] = []
        for (const entry of CROSS_ORG_ROUTES.filter((e) => routeArea(e.key) === area)) {
          const method = routeMethod(entry.key)
          if (!entry.req) {
            for (const caller of attackers) record(entry, caller.label, 'not called')
            continue
          }
          const req = entry.req(ids)
          const isGet = method === 'GET'
          for (const caller of attackers) {
            if (entry.cls === 'orgwide' && !isGet) {
              record(entry, caller.label, 'not called')
              continue
            }
            const a = await send(caller, method, req)
            record(entry, caller.label, cell(a))
            let problem: string | null = null
            if (entry.cls === 'org' || (entry.cls === 'self' && !isGet)) {
              problem = checkAttack(entry, caller, a)
            } else if (entry.cls === 'orgwide' || entry.cls === 'self') {
              const marker = hasBMarker(a.text)
              if (a.status >= 500) problem = `server error ${cell(a)}`
              else if (marker) problem = `answer holds B's ${marker}`
              else if (caller.auth === 'token' && entry.sessionOnly) problem = a.code === 'SESSION_REQUIRED' ? null : `expected SESSION_REQUIRED, got ${cell(a)}`
              else if (entry.cls === 'self' && !is2xx3xx(a.status)) problem = `the caller's own data: ${cell(a)}`
            } else if (entry.cls === 'my-role') {
              const d = (a.json as { data?: Record<string, unknown> } | null)?.data
              problem = a.status === 200 && d && d.role === null && d.level === null && d.permissions === null && d.runPolicies === null
                ? null
                : `expected 200 with role, level, permissions and runPolicies null, got ${cell(a)} ${a.text.slice(0, 200)}`
            }
            if (problem) failures.push(`${entry.key} as ${caller.label}: ${problem}`)
          }
          const mixed = mixedRequest(entry)
          if (mixed) {
            const a = await send(aAdmin, method, mixed)
            // An answer may name an id the request sent (a per-item "not found"); anything else of B's is a leak.
            const sent = mixed.path + JSON.stringify(mixed.body ?? '')
            const leaked = fx.bMarkers.find((m) => m && a.text.includes(m) && !sent.includes(m))
            const echoed = is2xx3xx(a.status) && fx.bMarkers.some((m) => m && a.text.includes(m))
            record(entry, "A's Administrator, A's project + B's ids", `${cell(a)}${echoed && !leaked ? ' (echoes the sent id)' : ''}`)
            if (echoed) extras.push(`\`${entry.key}\` with A's project and B's ids answered ${cell(a)}: ${a.text.slice(0, 300).replace(/\|/g, '/')}`)
            if (a.status >= 500) failures.push(`${entry.key} with A's project and B's ids: server error ${cell(a)}`)
            else if (leaked) failures.push(`${entry.key} with A's project and B's ids: answer holds B's ${leaked}`)
          }
        }
        assert.deepEqual(failures, [])
      })
    }

    it("N-WI-22: a ticket in A queues its staff copies with no org, so A's email queue shows none (another org's Super Admin included)", async () => {
      // A's Editor reports a ticket: the reporter's mail goes under org A, the staff copies (every Super Admin of
      // every org, B's included) with no org (review, 2026-11-25). A's Administrator's Admin › Email queue must hold the
      // reporter's row and no staff copy.
      const created = await send(aEditor, 'POST', {
        path: '/api/support/tickets',
        body: { summary: `Spec xorg queue ${ids.stamp}`, description: 'Spec', kind: 'question', urgency: 'minor' },
      })
      assert.equal(created.status, 201, cell(created))
      const ticketId = (created.json as { data: { id: string } }).data.id
      try {
        const [rowsQ] = (await pool!.query(
          "SELECT to_address, org_id FROM email_messages WHERE related_entity_type = 'support_ticket' AND related_entity_id = ?",
          [ticketId],
        )) as unknown as [Array<{ to_address: string; org_id: string | null }>]
        const staffRows = rowsQ.filter((r) => r.to_address !== fx.aEditor.email.toLowerCase())
        assert.ok(staffRows.length >= 2, 'staff copies to A\'s and B\'s Super Admins')
        assert.ok(staffRows.every((r) => r.org_id === null), 'staff copies have no org')
        const q = await send(aAdmin, 'GET', { path: '/api/admin/email/queue' })
        assert.equal(q.status, 200, cell(q))
        assert.ok(q.text.includes(fx.aEditor.email.toLowerCase()), "the reporter's own mail is in A's queue")
        const leaked = staffRows.find((r) => q.text.includes(r.to_address))
        assert.equal(leaked, undefined, `staff copy to ${leaked?.to_address} in A's queue`)
        assert.equal(hasBMarker(q.text), null)
        extras.push(`N-WI-22: A's Editor's ticket queued ${staffRows.length} staff copies (no org); A's Administrator's GET /api/admin/email/queue → ${cell(q)}, none of them, no B marker`)
      } finally {
        await pool!.query("DELETE FROM email_messages WHERE related_entity_type = 'support_ticket' AND related_entity_id = ?", [ticketId])
        await pool!.query("DELETE FROM audit_log WHERE entity_id = ?", [ticketId])
        await pool!.query('DELETE FROM support_tickets WHERE id = ?', [ticketId])
      }
    })

    it("a bulk job of B's whose starter was deleted (actor_id NULL) is not readable from A", async () => {
      const answers = []
      for (const caller of attackers) {
        const a = await send(caller, 'GET', { path: `/api/bulk-jobs/${fx.orphanJobB}` })
        answers.push(`${caller.label} ${cell(a)}`)
        assert.ok([401, 403, 404].includes(a.status), `${caller.label}: ${cell(a)} ${a.text.slice(0, 200)}`)
      }
      extras.push(`GET /api/bulk-jobs/[jobId] on B's job with no starter (actor_id NULL): ${answers.join('; ')}`)
    })
  })

  it("org B's data is unchanged by every call above (fingerprint of every table, filtered to B)", async () => {
    assert.deepEqual(changedTables(before0, await fingerprint({ orgId: ids.orgB })), [])
  })

  describe("org B's Administrator on B's own data (positive control)", () => {
    for (const area of areas) {
      it(`${area}: every GET answers B`, async () => {
        const failures: string[] = []
        for (const entry of CROSS_ORG_ROUTES.filter((e) => routeArea(e.key) === area)) {
          const method = routeMethod(entry.key)
          if (!entry.req || method !== 'GET' || entry.cls === 'self') continue
          if (!['org', 'orgwide', 'my-role'].includes(entry.cls)) continue
          const caller = entry.controlAsSuperAdmin ? bSuperAdmin : bAdmin
          const a = await send(caller, method, entry.req(ids))
          record(entry, 'B control', `${cell(a)}${entry.controlAsSuperAdmin ? ' (B Super Admin)' : ''}`)
          if (entry.controlExpect) {
            if (a.status !== entry.controlExpect.status || (entry.controlExpect.code && a.code !== entry.controlExpect.code)) {
              failures.push(`${entry.key}: expected ${entry.controlExpect.status} ${entry.controlExpect.code ?? ''}, got ${cell(a)}`)
            }
            continue
          }
          if (!is2xx3xx(a.status)) {
            failures.push(`${entry.key}: B's control got ${cell(a)} ${a.text.slice(0, 160)}`)
            continue
          }
          if (entry.cls === 'my-role') {
            const d = (a.json as { data?: Record<string, unknown> }).data
            if (!d?.role) failures.push(`${entry.key}: B's Administrator has no role on B's project`)
          }
          if (entry.bShows && !a.text.includes(entry.bShows(ids))) failures.push(`${entry.key}: B's control doesn't show B's ${entry.bShows(ids)}`)
        }
        assert.deepEqual(failures, [])
      })
    }
  })

  it("positive writes: B's Administrator renames B's project, edits B's case, sets a result in B's run, revokes B's key", async () => {
    const p = `/api/projects/${ids.projectB}`
    const rename = await send(bAdmin, 'PATCH', { path: p, body: { slug: ids.slugB, name: `${ids.nameB} (renamed)` } })
    assert.ok(is2xx3xx(rename.status), `rename: ${cell(rename)} ${rename.text.slice(0, 200)}`)
    const back = await send(bAdmin, 'PATCH', { path: p, body: { slug: ids.slugB, name: ids.nameB } })
    assert.ok(is2xx3xx(back.status), `rename back: ${cell(back)}`)
    const edit = await send(bAdmin, 'PATCH', { path: `${p}/cases/${ids.caseB}`, body: { title: 'Spec B case (edited over HTTP)' } })
    assert.ok(is2xx3xx(edit.status), `case: ${cell(edit)} ${edit.text.slice(0, 200)}`)
    const result = await send(bAdmin, 'POST', { path: `/api/runs/${ids.runB}/cases/${ids.runCaseB}/result`, body: { status: 'fail' } })
    assert.ok(is2xx3xx(result.status), `result: ${cell(result)} ${result.text.slice(0, 200)}`)
    const revoke = await send(bAdmin, 'POST', { path: `/api/admin/api-keys/${ids.apiKeyB}/revoke` })
    assert.ok(is2xx3xx(revoke.status), `revoke: ${cell(revoke)} ${revoke.text.slice(0, 200)}`)
    await pool!.query('UPDATE api_keys SET revoked_at = NULL WHERE id = ?', [ids.apiKeyB])
    extras.push(
      `Positive writes as B's Administrator: rename B's project ${cell(rename)} (and back ${cell(back)}); edit B's case ${cell(edit)}; ` +
        `set a result in B's run ${cell(result)}; revoke B's API key ${cell(revoke)} (then restored)`,
    )
  })

  // Gaps the spec found with A's own project and B's ids, now closed (org-membership-checks). Each probe asserts the
  // refusal and deletes what it makes, even on failure (BUG-556's cases go with the fixture's project).
  describe("A's own project or integration with B's ids is refused (BUG-552, BUG-557, BUG-556, BUG-553)", () => {
    let probesBefore: Record<string, string> = {}
    before(async () => {
      probesBefore = await fingerprint({ orgId: ids.orgB })
    })
    const bUserName = async () => ((await pool!.query('SELECT name FROM users WHERE id = ?', [ids.editorB]))[0] as Array<{ name: string }>)[0]?.name ?? ''
    const schedulePath = () => `/api/projects/${idsA.projectB}/scheduled-runs`
    const scheduleBody = (defaultAssignee: string | null) => ({ name: `Spec probe ${ids.stamp}`, cadence: 'daily', nextFireAt: '2099-01-01T09:00:00Z', defaultAssignee, active: false })
    const scheduleRows = async () =>
      ((await pool!.query('SELECT id FROM scheduled_runs WHERE project_id = ? AND name = ?', [idsA.projectB, `Spec probe ${ids.stamp}`]))[0] as Array<{ id: string }>).map((r) => r.id)
    const removeSchedules = async () => {
      for (const id of await scheduleRows()) await send(aAdmin, 'DELETE', { path: `${schedulePath()}/${id}` })
      await pool!.query('DELETE FROM scheduled_runs WHERE project_id = ? AND name = ?', [idsA.projectB, `Spec probe ${ids.stamp}`])
    }
    const expectInvalidAssignees = (what: string, a: Answer) => {
      assert.equal(a.status, 400, `${what}: ${cell(a)} ${a.text.slice(0, 200)}`)
      assert.equal(a.code, 'INVALID_ASSIGNEES', `${what}: ${cell(a)}`)
    }

    it("BUG-552 (a schedule accepts another organisation's user as its default assignee): POST …/scheduled-runs in A's project refuses B's user, and the answer doesn't name them", async () => {
      try {
        const a = await send(aAdmin, 'POST', { path: schedulePath(), body: scheduleBody(ids.editorB) })
        const bName = await bUserName()
        const named = !!bName && a.text.includes(bName)
        const made = await scheduleRows()
        extras.push(
          `BUG-552: POST /api/projects/{A's project}/scheduled-runs as A's Administrator with B's user as defaultAssignee → ${cell(a)}; ` +
            `answer names B's user: ${named ? 'yes' : 'no'}; schedules made: ${made.length}`,
        )
        expectInvalidAssignees("B's user as default assignee", a)
        assert.equal(named, false, "the answer names B's user")
        assert.equal(made.length, 0, 'a schedule was written')
      } finally {
        await removeSchedules()
      }
    })

    it("BUG-552: PATCH …/scheduled-runs/{id} in A's project refuses B's user as default assignee, and the list doesn't name them", async () => {
      try {
        const made = await send(aAdmin, 'POST', { path: schedulePath(), body: scheduleBody(null) })
        assert.ok(is2xx3xx(made.status), `schedule with no assignee: ${cell(made)} ${made.text.slice(0, 200)}`)
        const id = (made.json as { data: { id: string } }).data.id
        const a = await send(aAdmin, 'PATCH', { path: `${schedulePath()}/${id}`, body: { defaultAssignee: ids.editorB } })
        const list = await send(aAdmin, 'GET', { path: schedulePath() })
        const bName = await bUserName()
        const [[row]] = (await pool!.query('SELECT default_assignee FROM scheduled_runs WHERE id = ?', [id])) as unknown as [[{ default_assignee: string | null }]]
        extras.push(
          `BUG-552: PATCH /api/projects/{A's project}/scheduled-runs/{id} as A's Administrator with B's user as defaultAssignee → ${cell(a)}; ` +
            `stored default assignee afterwards: ${row.default_assignee ?? 'NULL'}; GET …/scheduled-runs names B's user: ${bName && list.text.includes(bName) ? 'yes' : 'no'}`,
        )
        expectInvalidAssignees("B's user as default assignee on edit", a)
        assert.equal(row.default_assignee, null)
        assert.ok(is2xx3xx(list.status), `list: ${cell(list)}`)
        assert.ok(!bName || !list.text.includes(bName), "the schedule list names B's user")
      } finally {
        await removeSchedules()
      }
    })

    it("BUG-557 (a plan's owner and assignees are never checked against its organisation): POST …/plans in A's project refuses B's user as owner or assignee, making no plan", async () => {
      const title = `Spec probe plan ${ids.stamp}`
      const countPlans = async () =>
        Number(((await pool!.query('SELECT COUNT(*) n FROM test_plans WHERE project_id = ? AND title = ?', [idsA.projectB, title]))[0] as Array<{ n: number }>)[0].n)
      try {
        const owner = await send(aAdmin, 'POST', { path: `/api/projects/${idsA.projectB}/plans`, body: { title, ownerId: ids.editorB } })
        const assignee = await send(aAdmin, 'POST', { path: `/api/projects/${idsA.projectB}/plans`, body: { title, assigneeIds: [ids.editorB] } })
        const made = await countPlans()
        extras.push(
          `BUG-557: POST /api/projects/{A's project}/plans as A's Administrator with B's user as ownerId → ${cell(owner)}; in assigneeIds → ${cell(assignee)}; plans made: ${made}`,
        )
        expectInvalidAssignees("B's user as plan owner", owner)
        expectInvalidAssignees("B's user as plan assignee", assignee)
        assert.equal(made, 0, 'a plan was written')
      } finally {
        await pool!.query('DELETE FROM test_plans WHERE project_id = ? AND title = ?', [idsA.projectB, title])
      }
    })

    it("BUG-557: PATCH …/plans/{id} in A's project refuses B's user as owner or assignee, leaving the plan; A's own Editor passes as owner", async () => {
      const path = `/api/projects/${idsA.projectB}/plans/${idsA.planB}`
      const stored = async () =>
        ((await pool!.query('SELECT owner_id, assignee_ids FROM test_plans WHERE id = ?', [idsA.planB]))[0] as Array<{ owner_id: string | null; assignee_ids: unknown }>)[0]
      const before = await stored()
      try {
        const owner = await send(aAdmin, 'PATCH', { path, body: { ownerId: ids.editorB } })
        const assignee = await send(aAdmin, 'PATCH', { path, body: { assigneeIds: [ids.editorB] } })
        const afterRefusals = await stored()
        const own = await send(aAdmin, 'PATCH', { path, body: { ownerId: fx.aEditor.id } })
        extras.push(
          `BUG-557: PATCH /api/projects/{A's project}/plans/{A's plan} as A's Administrator with B's user as ownerId → ${cell(owner)}; in assigneeIds → ${cell(assignee)}; ` +
            `stored owner and assignees unchanged: ${JSON.stringify(afterRefusals) === JSON.stringify(before) ? 'yes' : 'no'}; with A's own Editor as owner → ${cell(own)}`,
        )
        expectInvalidAssignees("B's user as plan owner on edit", owner)
        expectInvalidAssignees("B's user as plan assignee on edit", assignee)
        assert.deepEqual(afterRefusals, before)
        assert.ok(is2xx3xx(own.status), `A's Editor as owner: ${cell(own)} ${own.text.slice(0, 200)}`)
      } finally {
        await pool!.query('UPDATE test_plans SET owner_id = ?, assignee_ids = ? WHERE id = ?', [before.owner_id, JSON.stringify(before.assignee_ids ?? []), idsA.planB])
      }
    })

    // BUG-556's probes leave their cases in A's spec project; the fixture's cleanup removes that project with its cases.
    const expectUnknownUser = (what: string, a: Answer) => {
      assert.equal(a.status, 400, `${what}: ${cell(a)} ${a.text.slice(0, 200)}`)
      assert.equal(a.code, 'UNKNOWN_USER', `${what}: ${cell(a)}`)
    }
    type ImportAnswer = { data?: { items?: Array<{ index: number; status: string; id?: string; code?: string }> } } | null

    it("BUG-556 (an import can make another organisation's user a case's Owner): POST …/import/cases in A's project gives B's user's item UNKNOWN_USER, and a re-send can't set them", async () => {
      const path = `/api/projects/${idsA.projectB}/import/cases`
      const theirs = { externalSource: 'spec', externalId: `xorg-owner-b-${ids.stamp}`, title: 'Spec probe case, B owner', assignedTo: ids.editorB }
      const ours = { externalSource: 'spec', externalId: `xorg-owner-a-${ids.stamp}`, title: 'Spec probe case, A owner', assignedTo: fx.aEditor.id }
      const first = await send(aAdmin, 'POST', { path, body: { items: [theirs, ours] } })
      const items = (first.json as ImportAnswer)?.data?.items ?? []
      const made = items.find((i) => i.index === 1)
      const again = made?.id ? await send(aAdmin, 'POST', { path, body: { items: [{ ...ours, assignedTo: ids.editorB }] } }) : null
      const againItem = ((again?.json as ImportAnswer)?.data?.items ?? [])[0]
      const read = made?.id ? await send(aAdmin, 'GET', { path: `/api/projects/${idsA.projectB}/cases/${made.id}` }) : null
      const owner = (read?.json as { data?: { assignedTo?: string | null } } | null)?.data?.assignedTo
      const bName = await bUserName()
      const [[{ n: bOwned }]] = (await pool!.query('SELECT COUNT(*) n FROM test_cases WHERE project_id = ? AND assigned_to = ?', [idsA.projectB, ids.editorB])) as unknown as [[{ n: number }]]
      extras.push(
        `BUG-556: POST /api/projects/{A's project}/import/cases as A's Administrator, one item owned by B's user and one by A's Editor → ${cell(first)}; ` +
          `items: ${items.map((i) => `${i.index} ${i.status}${i.code ? ` ${i.code}` : ''}`).join(', ')}; re-send of the second with B's user → ${againItem ? `${againItem.status} ${againItem.code ?? ''}` : 'not sent'}; ` +
          `the case's Owner afterwards is A's Editor: ${owner === fx.aEditor.id ? 'yes' : 'no'}; the case names B's user: ${bName && read?.text.includes(bName) ? 'yes' : 'no'}; cases owned by B's user in A's project: ${bOwned}`,
      )
      assert.ok(is2xx3xx(first.status), `import: ${cell(first)} ${first.text.slice(0, 200)}`)
      assert.equal(items.find((i) => i.index === 0)?.code, 'UNKNOWN_USER', JSON.stringify(items))
      assert.equal(made?.status, 'created', JSON.stringify(items))
      assert.equal(againItem?.status, 'error', JSON.stringify(againItem))
      assert.equal(againItem?.code, 'UNKNOWN_USER')
      assert.equal(owner, fx.aEditor.id)
      assert.ok(!bName || !read!.text.includes(bName), "the case names B's user")
      assert.equal(Number(bOwned), 0)
    })

    it("BUG-556: POST …/cases in A's project refuses B's user as Owner with creationSource duplicate, and with an import id", async () => {
      const path = `/api/projects/${idsA.projectB}/cases`
      const title = `Spec probe case xorg ${ids.stamp}`
      const countMade = async () =>
        Number(((await pool!.query('SELECT COUNT(*) n FROM test_cases WHERE project_id = ? AND title = ?', [idsA.projectB, title]))[0] as Array<{ n: number }>)[0].n)
      const dup = await send(aAdmin, 'POST', { path, body: { title, assignedTo: ids.editorB, creationSource: 'duplicate' } })
      const imported = await send(aAdmin, 'POST', { path, body: { title, assignedTo: ids.editorB, externalSource: 'spec', externalId: `xorg-single-${ids.stamp}` } })
      const made = await countMade()
      extras.push(
        `BUG-556: POST /api/projects/{A's project}/cases as A's Administrator with B's user as assignedTo and creationSource duplicate → ${cell(dup)}; ` +
          `with an externalSource/externalId pair → ${cell(imported)}; cases made: ${made}`,
      )
      expectUnknownUser("B's user as a duplicate's Owner", dup)
      expectUnknownUser("B's user as an imported case's Owner", imported)
      assert.equal(made, 0, 'a case was written')
    })

    it("BUG-553 (an organisation's Jira integration accepts another organisation's project as a scope): PUT /api/admin/jira-integration refuses B's project, and A's own project saves", async () => {
      const base = { id: idsA.jiraB, name: `Spec A Jira ${ids.stamp}`, active: false, readOnly: true, jiraSiteUrl: 'https://spec-a.example.invalid', authMethod: 'api_token' }
      const scopeRows = async (projectId: string) =>
        Number(((await pool!.query('SELECT COUNT(*) n FROM jira_integration_project_scopes WHERE project_id = ?', [projectId]))[0] as Array<{ n: number }>)[0].n)
      try {
        const a = await send(aAdmin, 'PUT', { path: '/api/admin/jira-integration', body: { ...base, projectScopes: [{ projectId: ids.projectB, enabledForDefects: true, enabledForRequirements: false }] } })
        const list = await send(aAdmin, 'GET', { path: '/api/admin/jira-integration' })
        const bRows = await scopeRows(ids.projectB)
        const own = await send(aAdmin, 'PUT', { path: '/api/admin/jira-integration', body: { ...base, projectScopes: [{ projectId: idsA.projectB, enabledForDefects: true, enabledForRequirements: false }] } })
        const ownRows = await scopeRows(idsA.projectB)
        extras.push(
          `BUG-553: PUT /api/admin/jira-integration (A's own integration) with B's project as a scope → ${cell(a)}; scope rows on B's project: ${bRows}; ` +
            `A's integration list then names B's project id: ${list.text.includes(ids.projectB) ? 'yes' : 'no'}, B's project name: ${list.text.includes(ids.nameB) ? 'yes' : 'no'}; ` +
            `with A's own project as the only scope → ${cell(own)}, scope rows on it: ${ownRows}`,
        )
        assert.equal(a.status, 400, `B's project as a scope: ${cell(a)} ${a.text.slice(0, 200)}`)
        assert.equal(a.code, 'JIRA_INTEGRATION_VALIDATION')
        assert.equal(bRows, 0)
        assert.ok(!list.text.includes(ids.projectB), "A's integration list names B's project")
        assert.ok(is2xx3xx(own.status), `A's own project as a scope: ${cell(own)} ${own.text.slice(0, 200)}`)
        assert.equal(ownRows, 1)
      } finally {
        await send(aAdmin, 'PUT', { path: '/api/admin/jira-integration', body: { ...base, projectScopes: [] } })
        await pool!.query('DELETE FROM jira_integration_project_scopes WHERE project_id IN (?)', [[ids.projectB, idsA.projectB]])
      }
    })

    it("BUG-559 (the Testiny folders call doesn't check the project in its path): on A's own project it still reaches Testiny, never 403", async () => {
      const a = await send(aAdmin, 'POST', { path: `/api/projects/${idsA.projectB}/import/testiny/folders`, body: { address: 'testiny.invalid', apiKey: 'spec-key', testinyProjectId: 1 } })
      extras.push(`BUG-559: POST /api/projects/{A's project}/import/testiny/folders as A's Administrator (testiny.invalid) → ${cell(a)} (past the project check; B's project is refused in the routes table)`)
      assert.ok(![401, 403, 404].includes(a.status), `A's own project: ${cell(a)} ${a.text.slice(0, 200)}`)
      assert.ok(a.code.startsWith('TESTINY_') && !FLAG_CODES.has(a.code), `expected a Testiny upstream error, got ${cell(a)}`)
    })

    it("org B's data is unchanged by these probes (fingerprint of every table, filtered to B)", async () => {
      assert.deepEqual(changedTables(probesBefore, await fingerprint({ orgId: ids.orgB })), [])
    })
  })

  describe("A's Super Admin switched into org B, and their token (task-02, BUG-271)", () => {
    let aBefore: Record<string, string> = {}
    let bBefore: Record<string, string> = {}
    const SA_B = "A's Super Admin in B: B's ids"
    const SA_A = "A's Super Admin in B: A's ids"
    const SA_TOKEN = "A's Super Admin (token): B's ids"
    const aScope = (): Scope => ({
      projectIds: [idsA.projectB, idsA.projectB2],
      rowIds: {
        role_definitions: [idsA.roleB], custom_field_definitions: [idsA.fieldB], api_keys: [idsA.apiKeyB], jira_integrations: [idsA.jiraB],
        users: [idsA.adminB, idsA.editorB], organisations: [SEED_ORG_ID],
      },
    })
    const sentText = (req: RouteRequest) => req.path + JSON.stringify(req.body ?? '') + (req.raw?.text ?? '')
    const countProjects = async (orgId: string) =>
      Number(((await pool!.query("SELECT COUNT(*) n FROM projects WHERE org_id = ? AND status = 'active'", [orgId]))[0] as Array<{ n: number }>)[0].n)
    const myRoleNull = (a: Answer) => {
      const d = (a.json as { data?: Record<string, unknown> } | null)?.data
      return a.status === 200 && d && d.role === null && d.level === null && d.permissions === null && d.runPolicies === null
        ? null
        : `expected 200 with role, level, permissions and runPolicies null, got ${cell(a)} ${a.text.slice(0, 200)}`
    }

    before(async () => {
      const sw = await send(saSession, 'PUT', { path: '/api/me/org', body: { orgId: ids.orgB } })
      assert.ok(is2xx3xx(sw.status), `switch into B: ${cell(sw)} ${sw.text.slice(0, 200)}`)
      const me = await send(saSession, 'GET', { path: '/api/me' })
      assert.equal((me.json as { data: { orgId: string } }).data.orgId, ids.orgB, 'the session works in B after the switch')
      extras.push(`A's Super Admin: PUT /api/me/org into B → ${cell(sw)}; GET /api/me (session) orgId = B`)
      aBefore = await fingerprint(aScope())
    })

    for (const area of areas) {
      it(`${area}: in B the Super Admin's session gets B's GETs, is refused A's ids, and B's org-wide GETs show none of A`, async () => {
        const failures: string[] = []
        for (const entry of CROSS_ORG_ROUTES.filter((e) => routeArea(e.key) === area)) {
          const method = routeMethod(entry.key)
          if (!entry.req) continue
          if (method === 'GET' && (entry.cls === 'org' || entry.cls === 'my-role') && !entry.noBId) {
            const a = await send(saSession, method, entry.req(ids))
            record(entry, SA_B, cell(a))
            const expect = entry.ownerOnly ?? entry.controlExpect
            if (expect) {
              if (a.status !== expect.status || (expect.code && a.code !== expect.code)) failures.push(`${entry.key} (B's ids): expected ${expect.status} ${expect.code ?? ''}, got ${cell(a)}`)
            } else if (!is2xx3xx(a.status)) failures.push(`${entry.key} (B's ids): ${cell(a)} ${a.text.slice(0, 160)}`)
          }
          if (method === 'GET' && entry.cls === 'orgwide') {
            const a = await send(saSession, method, entry.req(ids))
            record(entry, SA_B, cell(a))
            const marker = markerIn(a.text, fx.aMarkers)
            // An org-wide GET whose control expects a non-2xx (N-WI-12: a Help page or file by an id no org owns)
            // gets the same answer here.
            const orgwideExpect = entry.controlExpect
            if (a.status >= 500) failures.push(`${entry.key}: server error ${cell(a)}`)
            else if (orgwideExpect) {
              if (a.status !== orgwideExpect.status || (orgwideExpect.code && a.code !== orgwideExpect.code)) failures.push(`${entry.key}: expected ${orgwideExpect.status} ${orgwideExpect.code ?? ''}, got ${cell(a)}`)
            } else if (!is2xx3xx(a.status)) failures.push(`${entry.key}: ${cell(a)}`)
            // GET /api/admin/organisations lists every org to a Super Admin by design.
            else if (marker && entry.key !== 'GET /api/admin/organisations') failures.push(`${entry.key}: B's list holds A's ${marker}`)
          }
          if (entry.cls !== 'org' && entry.cls !== 'my-role') continue
          if (entry.superAdminAnyOrg && method !== 'GET') {
            record(entry, SA_A, 'not sent (Super Admin, any org by design)')
            continue
          }
          const reqA = entry.req(idsA)
          const text = sentText(reqA)
          if (!text.includes(SEED_ORG_ID) && !fx.aMarkers.some((m) => m && text.includes(m))) {
            record(entry, SA_A, 'no A id to send')
            continue
          }
          const a = await send(saSession, method, reqA)
          record(entry, SA_A, cell(a))
          const problem = entry.cls === 'my-role'
            ? myRoleNull(a)
            : entry.superAdminAnyOrg
              ? (a.status >= 500 ? `server error ${cell(a)}` : null)
              : checkAttack(entry, saSession, a, fx.aMarkers)
          if (problem) failures.push(`${entry.key} (A's ids): ${problem}`)
        }
        assert.deepEqual(failures, [])
      })
    }

    it("org A's objects are unchanged by the Super Admin's calls with A's ids", async () => {
      assert.deepEqual(changedTables(aBefore, await fingerprint(aScope())), [])
      bBefore = await fingerprint({ orgId: ids.orgB })
    })

    for (const area of areas) {
      it(`${area}: the Super Admin's token acts in A (home), not B: B's ids refused, self GETs its own`, async () => {
        const failures: string[] = []
        for (const entry of CROSS_ORG_ROUTES.filter((e) => routeArea(e.key) === area)) {
          const method = routeMethod(entry.key)
          if (!entry.req) continue
          const isGet = method === 'GET'
          if (entry.cls === 'orgwide') continue
          if (entry.superAdminAnyOrg && !isGet) {
            record(entry, SA_TOKEN, 'not sent (Super Admin, any org by design)')
            continue
          }
          if (!['org', 'my-role', 'self'].includes(entry.cls)) continue
          const a = await send(saToken, method, entry.req(ids))
          record(entry, SA_TOKEN, cell(a))
          let problem: string | null = null
          if (entry.cls === 'my-role') problem = myRoleNull(a)
          else if (entry.cls === 'self' && isGet) {
            const marker = hasBMarker(a.text)
            if (marker) problem = `answer holds B's ${marker}`
            else if (entry.sessionOnly) problem = a.code === 'SESSION_REQUIRED' ? null : `expected SESSION_REQUIRED, got ${cell(a)}`
            else if (!is2xx3xx(a.status)) problem = `its own data: ${cell(a)}`
          } else if (entry.superAdminAnyOrg) problem = a.status >= 500 ? `server error ${cell(a)}` : null
          else problem = checkAttack(entry, saToken, a)
          if (problem) failures.push(`${entry.key} as the Super Admin's token: ${problem}`)
        }
        assert.deepEqual(failures, [])
      })
    }

    it("org B's data is unchanged by the Super Admin token's calls", async () => {
      assert.deepEqual(changedTables(bBefore, await fingerprint({ orgId: ids.orgB })), [])
    })

    it("BUG-271: with the session still in B, the Super Admin's token acts in the home org A", async () => {
      const me = await send(saToken, 'GET', { path: '/api/me' })
      const orgId = (me.json as { data?: { orgId?: string } } | null)?.data?.orgId
      const list = await send(saToken, 'GET', { path: '/api/projects' })
      const projects = ((list.json as { data?: { projects?: Array<{ id: string; slug?: string; key?: string }> } } | null)?.data?.projects ?? [])
      const projectIds = projects.map((p) => p.id)
      const reads = (x: CrossOrgIds) => [
        { label: 'project (case list)', path: `/api/projects/${x.projectB}/cases` },
        { label: 'case', path: `/api/projects/${x.projectB}/cases/${x.caseB}` },
        { label: 'run', path: `/api/runs/${x.runB}?projectId=${x.projectB}` },
      ]
      const onB = []
      for (const r of reads(ids)) onB.push({ ...r, a: await send(saToken, 'GET', { path: r.path }) })
      const onA = []
      for (const r of reads(idsA)) onA.push({ ...r, a: await send(saToken, 'GET', { path: r.path }) })
      extras.push(
        `BUG-271 (token stays home), session switched into B: GET /api/me with the token → ${cell(me)}, orgId ${orgId === SEED_ORG_ID ? 'A (seed org)' : orgId === ids.orgB ? 'B' : orgId}`,
        `BUG-271: GET /api/projects with the token → ${cell(list)}, ${projects.length} projects (org A has ${await countProjects(SEED_ORG_ID)}, B has ${await countProjects(ids.orgB)}); ` +
          `A's spec projects listed: ${[idsA.projectB, idsA.projectB2].map((id) => projects.find((p) => p.id === id)?.slug ?? `${id} missing`).join(', ')}; ` +
          `B's projects listed: ${projects.filter((p) => p.id === ids.projectB || p.id === ids.projectB2).map((p) => p.slug ?? p.id).join(', ') || 'none'}`,
        `BUG-271: B's ids with the token: ${onB.map((r) => `${r.label} ${cell(r.a)}`).join('; ')}`,
        `BUG-271: A's ids with the token: ${onA.map((r) => `${r.label} ${cell(r.a)}`).join('; ')}`,
      )
      assert.equal(orgId, SEED_ORG_ID, "GET /api/me with the token answers the home org A")
      assert.ok(is2xx3xx(list.status) && projectIds.includes(idsA.projectB), "the token's project list holds A's projects")
      assert.ok(!projectIds.includes(ids.projectB) && !projectIds.includes(ids.projectB2), "the token's project list holds none of B's")
      for (const r of onB) assert.ok([401, 403, 404].includes(r.a.status), `B's ${r.label} with the token: ${cell(r.a)}`)
      for (const r of onA) assert.ok(is2xx3xx(r.a.status), `A's ${r.label} with the token: ${cell(r.a)}`)
    })

    it('switching back restores A', async () => {
      const sw = await send(saSession, 'PUT', { path: '/api/me/org', body: { orgId: SEED_ORG_ID } })
      assert.ok(is2xx3xx(sw.status), `switch back: ${cell(sw)}`)
      const me = await send(saSession, 'GET', { path: '/api/me' })
      const list = await send(saSession, 'GET', { path: '/api/projects' })
      const [[row]] = (await pool!.query('SELECT active_org_id FROM users WHERE id = ?', [fx.aSuperAdmin.id])) as unknown as [[{ active_org_id: string | null }]]
      extras.push(`Switch back: PUT /api/me/org to A → ${cell(sw)}; GET /api/me orgId ${(me.json as { data: { orgId: string } }).data.orgId === SEED_ORG_ID ? 'A' : 'not A'}; active_org_id ${row.active_org_id ?? 'NULL'}`)
      assert.equal((me.json as { data: { orgId: string } }).data.orgId, SEED_ORG_ID)
      assert.equal(row.active_org_id, null)
      assert.ok(list.text.includes(idsA.projectB) && !list.text.includes(ids.projectB), 'the session lists A again, not B')
    })
  })

  describe('project lifecycle across orgs: archive, restore, the archived list and delete (task-03, WI-102)', () => {
    let bArchived = { id: '', slug: '' }
    let bSpare = ''
    let aArchived = { id: '', slug: '' }
    let deleteJobsBefore = 0
    const LIFECYCLE = 'Project lifecycle (task-03)'
    const status = async (id: string) => ((await pool!.query('SELECT status FROM projects WHERE id = ?', [id]))[0] as Array<{ status: string }>)[0]?.status
    const deleteJobs = async () => Number(((await pool!.query("SELECT COUNT(*) n FROM bulk_jobs WHERE job_type = 'project_delete'"))[0] as Array<{ n: number }>)[0].n)
    /** One row of the lifecycle table: what was sent, by whom, and what came back. */
    function row(check: string, caller: Caller, a: Answer, expected: string, ok: boolean, failures: string[]) {
      lifecycleRows.push(`| ${check} | ${caller.label} | ${expected} | ${cell(a)} | ${ok ? 'Pass' : 'Fail'} |`)
      if (!ok) failures.push(`${check} as ${caller.label}: ${cell(a)} ${a.text.slice(0, 200)}`)
    }
    const wrongKey = (slug: string) => {
      const key = `not-${slug}`
      assert.notEqual(key.toLowerCase(), slug.toLowerCase(), 'the positive control never sends the real key')
      return key
    }

    before(async () => {
      assert.equal(process.env.ALLOW_PROJECT_DELETE, 'true', 'task-03 runs with ALLOW_PROJECT_DELETE=true in the lane .env (the build reads the same file)')
      const projects = await import('./ProjectService')
      const lifecycle = await import('./ProjectArchiveService')
      const make = async (actorId: string, slug: string) => ({ id: (await projects.createProject({ actorId, slug, name: `Spec ${slug}` })).id, slug })
      bArchived = await make(fx.bAdmin.id, `spec-lc-b-arch-${ids.stamp}`)
      bSpare = (await make(fx.bAdmin.id, `spec-lc-b-spare-${ids.stamp}`)).id
      aArchived = await make(fx.aAdmin.id, `spec-lc-a-arch-${ids.stamp}`)
      await lifecycle.archiveProject({ actorId: fx.bAdmin.id, projectId: bArchived.id })
      await lifecycle.archiveProject({ actorId: fx.aAdmin.id, projectId: aArchived.id })
      fx.bMarkers.push(bArchived.id, bSpare, bArchived.slug)
      fx.aMarkers.push(aArchived.id, aArchived.slug)
      deleteJobsBefore = await deleteJobs()
    })

    after(async () => {
      // A Super Admin's switch is undone even when a test failed; A's spare project goes (B's go with org B).
      await pool!.query('UPDATE users SET active_org_id = NULL WHERE id = ?', [fx.aSuperAdmin.id])
      if (aArchived.id) await pool!.query('DELETE FROM projects WHERE id = ?', [aArchived.id])
    })

    it("archive and restore: A's Administrator is refused B's projects (404 PROJECT_NOT_FOUND), B's Administrator archives and restores its own", async () => {
      const failures: string[] = []
      const before = { b: await status(ids.projectB), arch: await status(bArchived.id) }
      const archive = await send(aAdmin, 'POST', { path: `/api/projects/${ids.projectB}/archive` })
      row("archive B's active project", aAdmin, archive, '404 PROJECT_NOT_FOUND', archive.status === 404 && archive.code === 'PROJECT_NOT_FOUND', failures)
      const restore = await send(aAdmin, 'POST', { path: `/api/projects/${bArchived.id}/restore` })
      row("restore B's archived project", aAdmin, restore, '404 PROJECT_NOT_FOUND', restore.status === 404 && restore.code === 'PROJECT_NOT_FOUND', failures)
      assert.deepEqual({ b: await status(ids.projectB), arch: await status(bArchived.id) }, before, "both B projects' status is unchanged")
      extras.push(`${LIFECYCLE}: status after A's calls: B's project ${await status(ids.projectB)}, B's archived project ${await status(bArchived.id)}`)
      const bArch = await send(bAdmin, 'POST', { path: `/api/projects/${bSpare}/archive` })
      row("archive B's spare project (positive control)", bAdmin, bArch, '200', bArch.status === 200, failures)
      const bRest = await send(bAdmin, 'POST', { path: `/api/projects/${bSpare}/restore` })
      row("restore B's spare project (positive control)", bAdmin, bRest, '200', bRest.status === 200, failures)
      assert.deepEqual(failures, [])
    })

    it("the archived list: A sees none of B's, B sees its own and none of A's, a token is refused", async () => {
      const failures: string[] = []
      const path = '/api/admin/projects/archived'
      const asA = await send(aAdmin, 'GET', { path })
      const aLeak = hasBMarker(asA.text)
      row("GET the archived list (none of B's ids)", aAdmin, asA, "200, A's archived project, none of B's", asA.status === 200 && !aLeak && asA.text.includes(aArchived.id), failures)
      const asB = await send(bAdmin, 'GET', { path })
      const bLeak = markerIn(asB.text, fx.aMarkers)
      row("GET the archived list (B's archived project, none of A's)", bAdmin, asB, "200, B's archived project, none of A's", asB.status === 200 && asB.text.includes(bArchived.id) && !bLeak, failures)
      const asToken = await send(aAdminToken, 'GET', { path })
      row('GET the archived list with a token', aAdminToken, asToken, '403 SESSION_REQUIRED', asToken.status === 403 && asToken.code === 'SESSION_REQUIRED', failures)
      assert.deepEqual(failures, [])
    })

    it('delete: every refusal is the org check (404 PROJECT_NOT_FOUND), the controls reach the typed key, nothing is deleted', async () => {
      const failures: string[] = []
      const del = (id: string, confirmKey: string) => ({ path: `/api/projects/${id}`, body: { confirmKey } })
      const notFound = (a: Answer) => a.status === 404 && a.code === 'PROJECT_NOT_FOUND'
      const mismatch = (a: Answer) => a.status === 400 && a.code === 'CONFIRM_KEY_MISMATCH'

      const aOnB = await send(aAdmin, 'DELETE', del(bArchived.id, bArchived.slug))
      row("DELETE B's archived project with its real key", aAdmin, aOnB, '404 PROJECT_NOT_FOUND', notFound(aOnB), failures)
      const bWrong = await send(bAdmin, 'DELETE', del(bArchived.id, wrongKey(bArchived.slug)))
      row("DELETE B's archived project with a wrong key (positive control)", bAdmin, bWrong, '400 CONFIRM_KEY_MISMATCH', mismatch(bWrong), failures)
      const saHome = await send(saSession, 'DELETE', del(bArchived.id, bArchived.slug))
      row("DELETE B's archived project with its real key, not switched", saSession, saHome, '404 PROJECT_NOT_FOUND', notFound(saHome), failures)

      const sw = await send(saSession, 'PUT', { path: '/api/me/org', body: { orgId: ids.orgB } })
      assert.ok(is2xx3xx(sw.status), `switch into B: ${cell(sw)}`)
      try {
        const saOnA = await send(saSession, 'DELETE', del(aArchived.id, aArchived.slug))
        row("DELETE A's archived project with its real key, switched into B", saSession, saOnA, '404 PROJECT_NOT_FOUND', notFound(saOnA), failures)
        const saWrong = await send(saSession, 'DELETE', del(bArchived.id, wrongKey(bArchived.slug)))
        row("DELETE B's archived project with a wrong key, switched into B (positive control)", saSession, saWrong, '400 CONFIRM_KEY_MISMATCH', mismatch(saWrong), failures)
      } finally {
        const back = await send(saSession, 'PUT', { path: '/api/me/org', body: { orgId: SEED_ORG_ID } })
        assert.ok(is2xx3xx(back.status), `switch back: ${cell(back)}`)
      }

      const jobs = await deleteJobs()
      extras.push(
        `${LIFECYCLE}: SELECT COUNT(*) FROM bulk_jobs WHERE job_type = 'project_delete': ${deleteJobsBefore} before, ${jobs} after; ` +
          `B's archived project ${await status(bArchived.id)}, A's archived project ${await status(aArchived.id)}`,
      )
      assert.equal(jobs, deleteJobsBefore, 'no project_delete job was queued')
      assert.equal(await status(bArchived.id), 'archived')
      assert.equal(await status(aArchived.id), 'archived')
      assert.deepEqual(failures, [])
    })
  })
})
