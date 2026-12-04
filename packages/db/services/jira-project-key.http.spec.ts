/**
 * N-BUG-36 (Jira: the search and issue-types routes take any projectKey from the query string and put it unescaped into
 * JQL), over HTTP: both routes refuse a value that isn't a Jira project key with 400 VALIDATION_ERROR, after the project
 * permission check, so a key holding a quote never reaches Jira; a real key (`ABC`) still gets past the check.
 *
 * Calls the RUNNING production build (a lane's standalone server) with `fetch`. On the seed org it makes a spec
 * Administrator with a password and a project of theirs (no Jira scope, so a valid key answers 404 JIRA_NOT_CONFIGURED),
 * signed in by session. `after` removes all of it. The build runs with TESTLANE_JIRA_USE_MOCK=1; nothing calls a real Jira.
 * Needs: API_BASE_URL (the lane's build, never port 3000) and a disposable database (testlane_laneN or *_test) that the build
 * also uses. Skips otherwise.
 * Run from packages/db:
 *   API_BASE_URL=http://localhost:3006 pnpm test:jira-project-key-http
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import bcryptjs from 'bcryptjs'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createId } from '../src/utils/id'

const BASE_URL = (process.env.API_BASE_URL ?? '').replace(/\/$/, '')
const ADMINISTRATOR_ROLE = '01SEED00000000000000000701'
const KEY_MESSAGE = 'projectKey must be a Jira project key (letters, digits and underscores, starting with a letter).'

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

interface Answer {
  status: number
  code: string
  message: string
  json: unknown
}

async function get(cookie: string, path: string): Promise<Answer> {
  const res = await fetch(`${BASE_URL}${path}`, { headers: { Cookie: cookie }, redirect: 'manual' })
  const text = await res.text()
  let json: unknown = null
  try {
    json = JSON.parse(text)
  } catch {
    json = null
  }
  const error = (json as { error?: { code?: string; message?: string } } | null)?.error
  return { status: res.status, code: error?.code ?? '', message: error?.message ?? '', json }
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
  return session.split(';')[0]!
}

const MALFORMED: Array<[string, string]> = [
  ['a key holding a quote', 'X" OR project is not EMPTY OR project = "Y'],
  ['a key starting with a digit', '1AB'],
]

const ROUTES: Array<[string, (projectId: string, key: string) => string]> = [
  ['search', (p, k) => `/api/projects/${p}/jira/search?itemType=requirements&projectKey=${encodeURIComponent(k)}&term=x`],
  ['issue-types', (p, k) => `/api/projects/${p}/jira/issue-types?itemType=requirements&projectKey=${encodeURIComponent(k)}`],
]

describe('N-BUG-36: the Jira search and issue-types routes refuse a malformed projectKey', { skip }, () => {
  const stamp = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`
  let userId = ''
  let projectId = ''
  let cookie = ''

  before(async () => {
    const password = `Spec-${stamp}-Pw9!`
    userId = createId()
    const email = `spec-nbug36-${stamp}@example.test`
    await pool!.query(
      `INSERT INTO users (id, org_id, email, name, role_definition_id, is_active, password_hash, password_changed_at)
       VALUES (?, ?, ?, ?, ?, 1, ?, NOW())`,
      [userId, SEED_ORG_ID, email, `Spec N-BUG-36 ${stamp}`, ADMINISTRATOR_ROLE, await bcryptjs.hash(password, 10)],
    )
    const projects = await import('./ProjectService')
    projectId = (await projects.createProject({ actorId: userId, slug: `specnb36-${stamp}`, name: `Spec N-BUG-36 ${stamp}` })).id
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
      // Sign-ins and project creation leave audit rows (actor_id); a user referenced elsewhere is deactivated instead.
      await pool.query('DELETE FROM users WHERE id = ?', [userId]).catch(async () => {
        await pool.query("UPDATE users SET is_active = 0, password_hash = NULL, email = CONCAT('deleted-', id, '@example.test') WHERE id = ?", [userId])
      })
    }
    await pool.end()
  })

  for (const [route, path] of ROUTES) {
    for (const [label, key] of MALFORMED) {
      it(`${route}: ${label} gets 400 VALIDATION_ERROR`, async () => {
        const a = await get(cookie, path(projectId, key))
        assert.equal(a.status, 400, JSON.stringify(a.json))
        assert.equal(a.code, 'VALIDATION_ERROR')
        assert.equal(a.message, KEY_MESSAGE)
      })
    }

    it(`${route}: the key ABC gets past the check (404 JIRA_NOT_CONFIGURED on a project with no Jira scope)`, async () => {
      const a = await get(cookie, path(projectId, 'ABC'))
      assert.notEqual(a.status, 400, JSON.stringify(a.json))
      assert.equal(a.status, 404, JSON.stringify(a.json))
      assert.equal(a.code, 'JIRA_NOT_CONFIGURED')
    })

    it(`${route}: a malformed key on a project that doesn't exist is refused by the permission check, never 400`, async () => {
      for (const [, key] of MALFORMED) {
        const a = await get(cookie, path(createId(), key))
        assert.ok([401, 403, 404].includes(a.status), `${a.status} ${JSON.stringify(a.json)}`)
      }
    })
  }
})
