/**
 * N-BUG-37 (no global security headers), over HTTP: every response carries the five static headers from next.config.ts
 * headers(); pages (signed out and signed in) and the middleware's sign-in redirect also carry the enforced
 * Content-Security-Policy and a Content-Security-Policy-Report-Only; API routes and static files carry no page CSP.
 *
 * Calls the RUNNING production build (a lane's standalone server) with `fetch`. On the seed org it makes a spec
 * Administrator with a password and a project of theirs, for the signed-in page. `after` removes all of it.
 * Needs: API_BASE_URL (the lane's build, never port 3000) and a disposable database (testlane_laneN or *_test) that the build
 * also uses. Skips otherwise.
 * Run from packages/db:
 *   API_BASE_URL=http://localhost:3006 pnpm test:security-headers-http
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import bcryptjs from 'bcryptjs'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createId } from '../src/utils/id'

const BASE_URL = (process.env.API_BASE_URL ?? '').replace(/\/$/, '')
const ADMINISTRATOR_ROLE = '01SEED00000000000000000701'

const STATIC_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'x-frame-options': 'DENY',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), browsing-topics=()',
  'strict-transport-security': 'max-age=604800',
}
const ENFORCED_CSP = "frame-ancestors 'none'; base-uri 'self'; object-src 'none'; form-action 'self'"

function skipReason(): false | string {
  const db = skipUnlessDisposable()
  if (db) return db
  if (!BASE_URL) return 'API_BASE_URL is not set: point it at the lane build (e.g. http://localhost:3006)'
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

async function get(path: string, cookie?: string): Promise<Response> {
  return fetch(`${BASE_URL}${path}`, { headers: cookie ? { Cookie: cookie } : {}, redirect: 'manual' })
}

/** The five static headers, each exactly once (a duplicate would come back `, `-joined). */
function assertStaticHeaders(res: Response, what: string) {
  for (const [name, value] of Object.entries(STATIC_HEADERS)) {
    assert.equal(res.headers.get(name), value, `${what}: ${name}`)
  }
}

function assertPageCsp(res: Response, what: string) {
  assert.equal(res.headers.get('content-security-policy'), ENFORCED_CSP, `${what}: enforced CSP`)
  const reportOnly = res.headers.get('content-security-policy-report-only') ?? ''
  assert.ok(reportOnly.includes("default-src 'self'"), `${what}: report-only CSP has default-src 'self'`)
  assert.ok(!reportOnly.includes(', '), `${what}: one report-only header`)
  assert.ok(!reportOnly.includes('frame-ancestors'), `${what}: no frame-ancestors in report-only`)
}

async function signIn(user: { email: string; password: string }): Promise<string> {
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
  return session.split(';')[0]
}

describe('N-BUG-37: security headers on every response, the page CSP on pages only', { skip }, () => {
  const stamp = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`
  const slug = `spec37-${stamp}`
  let userId = ''
  let projectId = ''
  let cookie = ''

  before(async () => {
    const password = `Spec-${stamp}-Pw9!`
    userId = createId()
    const email = `spec-nbug37-${stamp}@example.test`
    await pool!.query(
      `INSERT INTO users (id, org_id, email, name, role_definition_id, is_active, password_hash, password_changed_at)
       VALUES (?, ?, ?, ?, ?, 1, ?, NOW())`,
      [userId, SEED_ORG_ID, email, `Spec N-BUG-37 ${stamp}`, ADMINISTRATOR_ROLE, await bcryptjs.hash(password, 10)],
    )
    const projects = await import('./ProjectService')
    projectId = (await projects.createProject({ actorId: userId, slug, name: `Spec N-BUG-37 ${stamp}` })).id
    cookie = await signIn({ email, password })
  })

  after(async () => {
    if (!pool) return
    if (projectId) {
      const { clearProjectContentData } = await import('../src/seed/clear')
      const { db } = await import('../src/index')
      await clearProjectContentData(db as never, [projectId])
      await pool.query('DELETE FROM custom_field_project_assignments WHERE project_id = ?', [projectId])
      await pool.query('DELETE FROM project_roles WHERE project_id = ?', [projectId])
      await pool.query('DELETE FROM projects WHERE id = ?', [projectId])
    }
    if (userId) {
      await pool.query('DELETE FROM recent_views WHERE user_id = ?', [userId])
      await pool.query('DELETE FROM project_roles WHERE user_id = ?', [userId])
      // Sign-ins and the project create leave audit rows (actor_id); a user referenced elsewhere is deactivated instead.
      await pool.query('DELETE FROM users WHERE id = ?', [userId]).catch(async () => {
        await pool.query("UPDATE users SET is_active = 0, password_hash = NULL, email = CONCAT('deleted-', id, '@example.test') WHERE id = ?", [userId])
      })
    }
    await pool.end()
  })

  it('page, signed out: GET /login has the static headers and both CSP headers', async () => {
    const res = await get('/login')
    assert.equal(res.status, 200)
    assertStaticHeaders(res, '/login')
    assertPageCsp(res, '/login')
  })

  it("page, signed in: the spec Administrator's project dashboard has the static headers and both CSP headers", async () => {
    const path = `/${slug.toUpperCase()}/dashboard`
    const res = await get(path, cookie)
    assert.equal(res.status, 200, path)
    assertStaticHeaders(res, path)
    assertPageCsp(res, path)
  })

  it('redirect: GET /DP/dashboard signed out is a 307 to /login with the static headers', async () => {
    const res = await get('/DP/dashboard')
    assert.equal(res.status, 307)
    assert.ok((res.headers.get('location') ?? '').includes('/login'))
    assertStaticHeaders(res, 'redirect')
  })

  it('API route: GET /api/health has the static headers and no page CSP', async () => {
    const res = await get('/api/health')
    assertStaticHeaders(res, '/api/health')
    assert.equal(res.headers.get('content-security-policy-report-only'), null)
    assert.equal(res.headers.get('content-security-policy'), null)
  })

  it('static assets: a /_next/static script and a /brand file have the static headers', async () => {
    const html = await (await get('/login')).text()
    const script = html.match(/\/_next\/static\/[^"'\s]+\.js/)?.[0]
    assert.ok(script, 'a /_next/static script in /login')
    for (const path of [script, '/brand/testlane-mark-light.svg']) {
      const res = await get(path)
      assert.equal(res.status, 200, path)
      assertStaticHeaders(res, path)
      assert.equal(res.headers.get('content-security-policy-report-only'), null, `${path}: no page CSP`)
    }
  })
})
