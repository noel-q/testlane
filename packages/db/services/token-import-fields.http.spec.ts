/**
 * BUG-555 (a project-limited API key can create or extend organisation fields through the CSV import routes), over HTTP:
 * the two CSV import routes refuse a limited key's new fields and option additions with 403 TOKEN_SCOPE, as the Testiny
 * start and the bulk import by name already do (WI-188 rider), and write nothing; a full key and a browser session still
 * create the field and add the option.
 *
 * Calls the RUNNING production build (a lane's standalone server) with `fetch`. On the seed org it makes a spec
 * Administrator with a password, a project of theirs, an organisation multi-select field on it, and two API keys for the
 * spec user (one limited to the spec project, one full). Keys are never printed. `after` removes all of it.
 * Needs: API_BASE_URL (the lane's build, never port 3000) and a disposable database (testlane_laneN or *_test) that the build
 * also uses. Skips otherwise.
 * Run from packages/db:
 *   API_BASE_URL=http://localhost:3001 pnpm test:token-import-fields-http
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import bcryptjs from 'bcryptjs'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createId } from '../src/utils/id'

const BASE_URL = (process.env.API_BASE_URL ?? '').replace(/\/$/, '')
const ADMINISTRATOR_ROLE = '01SEED00000000000000000701'

const SESSION_MESSAGE =
  "This API key is limited to some projects and can't create fields. Leave newCustomFields and optionAdditions out: use only the fields and options the project already has."
const BATCH_MESSAGE =
  "This API key is limited to some projects and can't create fields. Leave newCustomFields out: use only the fields the project already has."

function skipReason(): false | string {
  const db = skipUnlessDisposable()
  if (db) return db
  if (!BASE_URL) return 'API_BASE_URL is not set: point it at the lane build (e.g. http://localhost:3001)'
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

interface Caller {
  label: string
  headers: Record<string, string>
}

interface Answer {
  status: number
  code: string
  message: string
  json: unknown
}

async function send(caller: Caller, method: string, path: string, body?: unknown): Promise<Answer> {
  const headers: Record<string, string> = { ...caller.headers }
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  const res = await fetch(`${BASE_URL}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' })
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

async function signIn(user: { email: string; password: string }): Promise<Caller> {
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
  return { label: 'browser session', headers: { Cookie: session.split(';')[0] } }
}

const firstSentence = (message: string) => message.slice(0, message.indexOf('.') + 1)

describe('BUG-555: a project-limited key can\'t create or extend organisation fields through the CSV import routes', { skip }, () => {
  const stamp = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`
  let userId = ''
  let projectId = ''
  let fieldId = ''
  let limited: Caller
  let full: Caller
  let browser: Caller
  const fieldNames: string[] = []

  const sessionPath = () => `/api/projects/${projectId}/cases/import/session`
  const batchPath = () => `/api/projects/${projectId}/cases/import`
  const newField = (label: string) => {
    const name = `Spec BUG-555 ${label} ${stamp}`
    fieldNames.push(name)
    return { mappingKey: `new:${label.replace(/[^A-Za-z0-9_-]/g, '')}`, name, type: 'Text', required: false }
  }
  async function fieldCount(name: string): Promise<number> {
    const [[row]] = (await pool!.query('SELECT COUNT(*) n FROM custom_field_definitions WHERE name = ?', [name])) as unknown as [[{ n: number }]]
    return Number(row.n)
  }
  async function options(): Promise<string> {
    const [[row]] = (await pool!.query('SELECT options_json FROM custom_field_definitions WHERE id = ?', [fieldId])) as unknown as [[{ options_json: unknown }]]
    return JSON.stringify(row.options_json)
  }
  async function updatedAudits(): Promise<number> {
    const [[row]] = (await pool!.query("SELECT COUNT(*) n FROM audit_log WHERE entity_id = ? AND action = 'custom_field.updated'", [fieldId])) as unknown as [[{ n: number }]]
    return Number(row.n)
  }
  async function caseCount(): Promise<number> {
    const [[row]] = (await pool!.query('SELECT COUNT(*) n FROM test_cases WHERE project_id = ?', [projectId])) as unknown as [[{ n: number }]]
    return Number(row.n)
  }

  before(async () => {
    const password = `Spec-${stamp}-Pw9!`
    userId = createId()
    const email = `spec-bug555-${stamp}@example.test`
    await pool!.query(
      `INSERT INTO users (id, org_id, email, name, role_definition_id, is_active, password_hash, password_changed_at)
       VALUES (?, ?, ?, ?, ?, 1, ?, NOW())`,
      [userId, SEED_ORG_ID, email, `Spec BUG-555 ${stamp}`, ADMINISTRATOR_ROLE, await bcryptjs.hash(password, 10)],
    )
    const projects = await import('./ProjectService')
    projectId = (await projects.createProject({ actorId: userId, slug: `spec555-${stamp}`, name: `Spec BUG-555 ${stamp}` })).id
    const fields = await import('./CustomFieldService')
    const fieldName = `Spec BUG-555 org field ${stamp}`
    fieldNames.push(fieldName)
    fieldId = (await fields.createFieldDefinition({ actorId: userId, name: fieldName, type: 'Multi-Select', values: ['Alpha', 'Beta'], projectIds: [projectId] })).id
    // Never printed.
    const admin = await import('./AdminSettingsService')
    const key = async (label: string, projectIds?: string[]) =>
      (await admin.createApiKey({ actorId: userId, name: `Spec BUG-555 ${label} ${stamp}`, userId, access: 'write', ...(projectIds ? { projectIds } : {}) })).token
    limited = { label: 'limited key', headers: { Authorization: `Bearer ${await key('limited', [projectId])}` } }
    full = { label: 'full key', headers: { Authorization: `Bearer ${await key('full')}` } }
    browser = await signIn({ email, password })
  })

  after(async () => {
    if (!pool) return
    if (userId) await pool.query('DELETE FROM api_keys WHERE user_id = ?', [userId])
    if (fieldNames.length > 0) {
      const [rows] = (await pool.query('SELECT id FROM custom_field_definitions WHERE name IN (?)', [fieldNames])) as unknown as [{ id: string }[]]
      const ids = rows.map((r) => r.id)
      if (projectId) {
        const { clearProjectContentData } = await import('../src/seed/clear')
        const { db } = await import('../src/index')
        await clearProjectContentData(db as never, [projectId])
      }
      if (ids.length > 0) {
        await pool.query('DELETE FROM custom_field_project_assignments WHERE field_id IN (?)', [ids])
        await pool.query('DELETE FROM custom_field_definitions WHERE id IN (?)', [ids])
      }
    }
    if (projectId) {
      await pool.query('DELETE FROM custom_field_project_assignments WHERE project_id = ?', [projectId])
      await pool.query('DELETE FROM project_roles WHERE project_id = ?', [projectId])
      await pool.query('DELETE FROM projects WHERE id = ?', [projectId])
    }
    if (userId) {
      await pool.query('DELETE FROM recent_views WHERE user_id = ?', [userId])
      await pool.query('DELETE FROM project_roles WHERE user_id = ?', [userId])
      // Sign-ins and the spec's writes leave audit rows (actor_id); a user referenced elsewhere is deactivated instead.
      await pool.query('DELETE FROM users WHERE id = ?', [userId]).catch(async () => {
        await pool.query("UPDATE users SET is_active = 0, password_hash = NULL, email = CONCAT('deleted-', id, '@example.test') WHERE id = ?", [userId])
      })
    }
    await pool.end()
  })

  it('session route, limited key with a new field: 403 TOKEN_SCOPE with the session message, no field made', async () => {
    const field = newField('limited new')
    const a = await send(limited, 'POST', sessionPath(), { newCustomFields: [field] })
    assert.equal(a.status, 403, JSON.stringify(a.json))
    assert.equal(a.code, 'TOKEN_SCOPE')
    assert.equal(a.message, SESSION_MESSAGE)
    assert.equal(await fieldCount(field.name), 0)
  })

  it('session route, limited key adding an option: 403 TOKEN_SCOPE, the option list and audit log unchanged', async () => {
    const optionsBefore = await options()
    const auditsBefore = await updatedAudits()
    const a = await send(limited, 'POST', sessionPath(), { optionAdditions: [{ fieldId, values: ['Spec new value'] }] })
    assert.equal(a.status, 403, JSON.stringify(a.json))
    assert.equal(a.code, 'TOKEN_SCOPE')
    assert.equal(a.message, SESSION_MESSAGE)
    assert.equal(await options(), optionsBefore)
    assert.equal(await updatedAudits(), auditsBefore)
  })

  it('session route, limited key with neither: 200 (it still imports into its own project)', async () => {
    const a = await send(limited, 'POST', sessionPath(), {})
    assert.equal(a.status, 200, JSON.stringify(a.json))
    assert.ok((a.json as { data?: { importId?: string } }).data?.importId)
  })

  it('one-shot route, limited key with a new field: 403 TOKEN_SCOPE with the batch message, no field and no case made', async () => {
    const field = newField('limited batch')
    const casesBefore = await caseCount()
    const a = await send(limited, 'POST', batchPath(), { rows: [{ title: `Spec BUG-555 case ${stamp}` }], newCustomFields: [field] })
    assert.equal(a.status, 403, JSON.stringify(a.json))
    assert.equal(a.code, 'TOKEN_SCOPE')
    assert.equal(a.message, BATCH_MESSAGE)
    assert.equal(await fieldCount(field.name), 0)
    assert.equal(await caseCount(), casesBefore)
  })

  it('bulk import by name, limited key with createMissingFields: 403 TOKEN_SCOPE, the same first sentence as the CSV routes', async () => {
    const a = await send(limited, 'POST', `/api/projects/${projectId}/import/cases`, {
      items: [{ externalSource: 'spec', externalId: `SPEC-${stamp}`, title: 'Spec BUG-555 bulk' }],
      createMissingFields: true,
    })
    assert.equal(a.status, 403, JSON.stringify(a.json))
    assert.equal(a.code, 'TOKEN_SCOPE')
    assert.equal(firstSentence(a.message), firstSentence(SESSION_MESSAGE))
    assert.equal(firstSentence(a.message), firstSentence(BATCH_MESSAGE))
  })

  for (const which of ['full key', 'browser session'] as const) {
    it(`${which}: the session route makes the field and adds the option; the one-shot route makes its field`, async () => {
      const caller = which === 'full key' ? full : browser
      const tag = which === 'full key' ? 'full' : 'browser'
      const field = newField(`${tag} new`)
      const value = `Spec ${tag} value ${stamp}`
      const auditsBefore = await updatedAudits()
      const a = await send(caller, 'POST', sessionPath(), { newCustomFields: [field], optionAdditions: [{ fieldId, values: [value] }] })
      assert.equal(a.status, 200, JSON.stringify(a.json))
      assert.equal(await fieldCount(field.name), 1)
      assert.ok((await options()).includes(value), 'the option was added')
      assert.ok((await updatedAudits()) > auditsBefore, 'the option append is audited')

      const batchField = newField(`${tag} batch`)
      const b = await send(caller, 'POST', batchPath(), { rows: [{ title: `Spec BUG-555 ${tag} case ${stamp}` }], newCustomFields: [batchField] })
      assert.equal(b.status, 200, JSON.stringify(b.json))
      assert.equal(await fieldCount(batchField.name), 1)
    })
  }
})
