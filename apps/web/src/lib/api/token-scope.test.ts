/**
 * WI-188: the central API key scope check, by access level and project limit, under both `/api/v1/…`
 * and the plain path. Run: pnpm --filter @testlane/web test:token-scope
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { InsufficientPermissionsError } from '@testlane/db/rbac/assert-min-role'
import {
  assertResultsKeyMayAttachTo,
  assertResultsKeyMayCloseRun,
  assertResultsKeyMayPatchRun,
  assertTokenMayCreateFields,
  assertTokenScopeAllows,
  csvImportCreatesFields,
  pathProjectId,
  TOKEN_SCOPE_MESSAGES,
  tokenScopeRefusal,
  TokenScopeError,
  testinyStartCreatesFields,
  tokenMayAddFieldOptions,
  tokenMayCreateUsers,
  type TokenScope,
} from './token-scope'

const A = '01AAAAAAAAAAAAAAAAAAAAAAAA'
const B = '01BBBBBBBBBBBBBBBBBBBBBBBB'
const RUN = '01RRRRRRRRRRRRRRRRRRRRRRRR'
const RC = '01CCCCCCCCCCCCCCCCCCCCCCCC'

const WRITE: TokenScope = { access: 'write', projectLimited: false }
const READ: TokenScope = { access: 'read', projectLimited: false }
const RESULTS: TokenScope = { access: 'results', projectLimited: false }
const LIMITED: TokenScope = { access: 'write', projectLimited: true, projectIds: [A] }

// A GET and a POST of a public results route, a non-public project route, an admin route and /api/runs/summaries.
const CALLS: Array<[string, string]> = [
  ['GET', `/api/runs/${RUN}/cases`],
  ['POST', `/api/runs/${RUN}/cases/${RC}/result`],
  ['POST', `/api/projects/${A}/cases`],
  ['GET', '/api/admin/users'],
  ['GET', `/api/runs/summaries?projectId=${A}`],
]
const both = (path: string) => [path, path.replace(/^\/api\//, '/api/v1/')]
const refusal = (scope: TokenScope, method: string, path: string) =>
  both(path).map((p) => tokenScopeRefusal(scope, method, p))

describe('API key scope check (WI-188)', () => {
  it('write: everything passes the scope check', () => {
    for (const [method, path] of CALLS) assert.deepEqual(refusal(WRITE, method, path), [null, null], `${method} ${path}`)
  })

  it('read: GET and HEAD only', () => {
    const expected = [null, TOKEN_SCOPE_MESSAGES.read, TOKEN_SCOPE_MESSAGES.read, null, null]
    CALLS.forEach(([method, path], i) => {
      assert.deepEqual(refusal(READ, method, path), [expected[i], expected[i]], `${method} ${path}`)
    })
    assert.equal(tokenScopeRefusal(READ, 'HEAD', '/api/v1/runs'), null)
    assert.equal(tokenScopeRefusal(READ, 'delete', `/api/runs/${RUN}`), TOKEN_SCOPE_MESSAGES.read)
  })

  it('results: only public routes marked results', () => {
    const expected = [null, null, TOKEN_SCOPE_MESSAGES.results, TOKEN_SCOPE_MESSAGES.results, TOKEN_SCOPE_MESSAGES.results]
    CALLS.forEach(([method, path], i) => {
      assert.deepEqual(refusal(RESULTS, method, path), [expected[i], expected[i]], `${method} ${path}`)
    })
    assert.equal(tokenScopeRefusal(RESULTS, 'POST', `/api/v1/projects/${A}/automation/results?source=ci`), null)
    assert.equal(tokenScopeRefusal(RESULTS, 'POST', '/api/v1/runs/'), null, 'a trailing slash still matches')
    assert.equal(tokenScopeRefusal(RESULTS, 'DELETE', `/api/runs/${RUN}`), TOKEN_SCOPE_MESSAGES.results)
  })

  it('project-limited: only me, the project list, a job poll and project, run and attachment paths', () => {
    const allowed: Array<[string, string]> = [
      ['GET', '/api/me'],
      ['GET', '/api/projects'],
      ['GET', `/api/bulk-jobs/${RUN}`],
      ['GET', `/api/projects/${A}/cases`],
      ['POST', `/api/projects/${A}/cases`],
      ['GET', `/api/runs?projectId=${B}`],
      ['GET', `/api/runs/summaries?projectId=${A}`],
      ['POST', `/api/runs/${RUN}/cases/${RC}/result`],
      ['GET', `/api/attachments/${RC}`],
    ]
    for (const [method, path] of allowed) assert.deepEqual(refusal(LIMITED, method, path), [null, null], `${method} ${path}`)
    const refused: Array<[string, string]> = [
      ['GET', '/api/admin/users'],
      ['GET', '/api/users'],
      ['POST', '/api/projects'],
      ['GET', '/api/bulk-jobs'],
      ['GET', '/api/notifications'],
      ['GET', '/api/organisations'],
      ['GET', '/api/runsx'],
    ]
    for (const [method, path] of refused) {
      assert.deepEqual(refusal(LIMITED, method, path), [TOKEN_SCOPE_MESSAGES.projects, TOKEN_SCOPE_MESSAGES.projects], `${method} ${path}`)
    }
  })

  it('levels and the project limit combine: a limited read key still refuses writes first', () => {
    assert.equal(tokenScopeRefusal({ ...LIMITED, access: 'read' }, 'POST', `/api/projects/${A}/cases`), TOKEN_SCOPE_MESSAGES.read)
    assert.equal(tokenScopeRefusal({ ...LIMITED, access: 'results' }, 'GET', '/api/admin/users'), TOKEN_SCOPE_MESSAGES.results)
  })

  it('assertTokenScopeAllows throws TokenScopeError, and the usual no-access error for a path project outside the list', () => {
    assert.throws(() => assertTokenScopeAllows(READ, 'POST', `/api/v1/runs/${RUN}/cases/${RC}/result`), (e: unknown) =>
      e instanceof TokenScopeError && e.code === 'TOKEN_SCOPE' && e.message === TOKEN_SCOPE_MESSAGES.read)
    for (const path of both(`/api/projects/${B}/archive`)) {
      assert.throws(() => assertTokenScopeAllows(LIMITED, 'POST', path), (e: unknown) =>
        e instanceof InsufficientPermissionsError && !(e instanceof TokenScopeError))
    }
    assert.doesNotThrow(() => assertTokenScopeAllows(LIMITED, 'POST', `/api/projects/${A}/archive`))
    assert.doesNotThrow(() => assertTokenScopeAllows(WRITE, 'POST', `/api/projects/${B}/archive`))
    // A limited key whose projects are all gone reaches no project path.
    assert.throws(() => assertTokenScopeAllows({ ...LIMITED, projectIds: [] }, 'GET', `/api/projects/${A}/cases`), InsufficientPermissionsError)
  })

  it('D1 (limited keys can\'t clone): a project-limited key is refused POST …/clone, even on its own project', () => {
    for (const scope of [LIMITED, { ...LIMITED, access: 'results' as const }]) {
      for (const path of both(`/api/projects/${A}/clone`)) {
        assert.throws(() => assertTokenScopeAllows(scope, 'POST', path), (e: unknown) =>
          e instanceof TokenScopeError && (e.message === TOKEN_SCOPE_MESSAGES.projects || e.message === TOKEN_SCOPE_MESSAGES.results))
      }
    }
    assert.equal(tokenScopeRefusal(LIMITED, 'POST', `/api/v1/projects/${A}/clone`), TOKEN_SCOPE_MESSAGES.projects)
    assert.equal(tokenScopeRefusal(WRITE, 'POST', `/api/projects/${A}/clone`), null, 'an unlimited key is unchanged')
    assert.equal(tokenScopeRefusal(LIMITED, 'GET', `/api/projects/${A}/clone-status`), null, 'only the clone route itself')
  })

  it('pathProjectId reads only a 26-character id after /api/projects/', () => {
    assert.equal(pathProjectId(`/api/v1/projects/${A}/cases`), A)
    assert.equal(pathProjectId(`/api/projects/${A}`), A)
    assert.equal(pathProjectId('/api/projects/reorder'), null)
    assert.equal(pathProjectId(`/api/runs/${RUN}`), null)
  })
})

describe('WI-188 rider (Riley, 2026-11-13): a project-limited key can\'t create fields through an import', () => {
  const limitedKey = { access: 'write' as const, projectIds: [A] }
  const unlimitedKey = { access: 'write' as const, projectIds: null }
  const refused = (message: string) => (e: unknown) => e instanceof TokenScopeError && e.code === 'TOKEN_SCOPE' && e.message === message
  const start = (tokenAccess: typeof limitedKey | typeof unlimitedKey | undefined, options: Parameters<typeof testinyStartCreatesFields>[0]) =>
    assertTokenMayCreateFields(tokenAccess, testinyStartCreatesFields(options), TOKEN_SCOPE_MESSAGES.testinyCreatesFields)
  const cases = (tokenAccess: typeof limitedKey | typeof unlimitedKey | undefined, createMissingFields: boolean | undefined) =>
    assertTokenMayCreateFields(tokenAccess, createMissingFields === true, TOKEN_SCOPE_MESSAGES.importCreatesFields)

  it('Testiny start, limited key with the defaults: refused (createFields absent means on), and so is createFields true', () => {
    for (const options of [undefined, {}, { createFields: true }, { preserveIds: false }]) {
      assert.throws(() => start(limitedKey, options), refused(TOKEN_SCOPE_MESSAGES.testinyCreatesFields), JSON.stringify(options))
    }
  })

  it('Testiny start, limited key with createFields false: refused for any create choice, allowed with only existing or skip', () => {
    assert.throws(
      () => start(limitedKey, { createFields: false, fieldMapping: { cf__Area: { action: 'skip' }, cf__Tag: { action: 'create' } } }),
      refused(TOKEN_SCOPE_MESSAGES.testinyCreatesFields),
    )
    assert.doesNotThrow(() => start(limitedKey, { createFields: false }))
    assert.doesNotThrow(() => start(limitedKey, { createFields: false, fieldMapping: { cf__Area: { action: 'existing' }, cf__Tag: { action: 'skip' } } }))
  })

  it('Testiny start, an unlimited key or a browser session with the defaults: unchanged', () => {
    for (const tokenAccess of [unlimitedKey, undefined]) {
      assert.doesNotThrow(() => start(tokenAccess, undefined))
      assert.doesNotThrow(() => start(tokenAccess, { createFields: true, fieldMapping: { cf__Tag: { action: 'create' } } }))
    }
  })

  it('bulk case import: a limited key is refused createMissingFields true, allowed without it; others unchanged', () => {
    assert.throws(() => cases(limitedKey, true), refused(TOKEN_SCOPE_MESSAGES.importCreatesFields))
    assert.doesNotThrow(() => cases(limitedKey, false))
    assert.doesNotThrow(() => cases(limitedKey, undefined))
    assert.doesNotThrow(() => cases(unlimitedKey, true))
    assert.doesNotThrow(() => cases(undefined, true))
  })

  const newField = { name: 'Spec field', type: 'Text', required: false }
  const addition = { fieldId: B, values: ['Spec value'] }
  const session = (tokenAccess: typeof limitedKey | typeof unlimitedKey | undefined, body: { newCustomFields?: unknown[]; optionAdditions?: unknown[] }) =>
    assertTokenMayCreateFields(tokenAccess, csvImportCreatesFields(body), TOKEN_SCOPE_MESSAGES.importSessionCreatesFields)
  const batch = (tokenAccess: typeof limitedKey | typeof unlimitedKey | undefined, body: { newCustomFields?: unknown[] }) =>
    assertTokenMayCreateFields(tokenAccess, csvImportCreatesFields(body), TOKEN_SCOPE_MESSAGES.importBatchCreatesFields)

  it('BUG-555: CSV import session, limited key: refused for a new field, an option addition or both; allowed with neither', () => {
    for (const body of [{ newCustomFields: [newField] }, { optionAdditions: [addition] }, { newCustomFields: [newField], optionAdditions: [addition] }]) {
      assert.throws(() => session(limitedKey, body), refused(TOKEN_SCOPE_MESSAGES.importSessionCreatesFields), JSON.stringify(body))
    }
    assert.throws(() => session({ access: 'write', projectIds: [] as string[] }, { optionAdditions: [addition] }), refused(TOKEN_SCOPE_MESSAGES.importSessionCreatesFields))
    assert.doesNotThrow(() => session(limitedKey, {}))
    assert.doesNotThrow(() => session(limitedKey, { newCustomFields: [], optionAdditions: [] }))
  })

  it('BUG-555: one-shot CSV import, limited key: refused for a new field, allowed without one', () => {
    assert.throws(() => batch(limitedKey, { newCustomFields: [newField] }), refused(TOKEN_SCOPE_MESSAGES.importBatchCreatesFields))
    assert.doesNotThrow(() => batch(limitedKey, {}))
    assert.doesNotThrow(() => batch(limitedKey, { newCustomFields: [] }))
  })

  it('BUG-555: an unlimited key or a browser session passes both CSV routes with both arrays full', () => {
    for (const tokenAccess of [unlimitedKey, undefined]) {
      assert.doesNotThrow(() => session(tokenAccess, { newCustomFields: [newField], optionAdditions: [addition] }))
      assert.doesNotThrow(() => batch(tokenAccess, { newCustomFields: [newField] }))
    }
  })

  it('BUG-555: the CSV messages open with the same sentence as the other two import routes', () => {
    const first = (message: string) => message.slice(0, message.indexOf('.') + 1)
    const expected = first(TOKEN_SCOPE_MESSAGES.importCreatesFields)
    assert.equal(first(TOKEN_SCOPE_MESSAGES.testinyCreatesFields), expected)
    assert.equal(first(TOKEN_SCOPE_MESSAGES.importSessionCreatesFields), expected)
    assert.equal(first(TOKEN_SCOPE_MESSAGES.importBatchCreatesFields), expected)
  })

  it('BUG-469: a limited key (with projects, or an empty list) may not make users; an unlimited key or a session may', () => {
    assert.equal(tokenMayCreateUsers(limitedKey), false)
    assert.equal(tokenMayCreateUsers({ projectIds: [] }), false)
    assert.equal(tokenMayCreateUsers(unlimitedKey), true)
    assert.equal(tokenMayCreateUsers(undefined), true)
  })

  it('BUG-570: a limited key (with projects, or an empty list) may not add field options; an unlimited key or a session may', () => {
    assert.equal(tokenMayAddFieldOptions(limitedKey), false)
    assert.equal(tokenMayAddFieldOptions({ projectIds: [] }), false)
    assert.equal(tokenMayAddFieldOptions(unlimitedKey), true)
    assert.equal(tokenMayAddFieldOptions(undefined), true)
  })
})

describe('WI-192: what a Run results key may change', () => {
  const results = { access: 'results' as const }
  const write = { access: 'write' as const }
  const read = { access: 'read' as const }
  const refusedWith = (message: string) => (err: unknown) =>
    err instanceof TokenScopeError && err.code === 'TOKEN_SCOPE' && err.message === message

  it('run PATCH: closing (projectId and status sealed) passes for a Run results key', () => {
    assert.doesNotThrow(() => assertResultsKeyMayPatchRun(results, { projectId: A, status: 'sealed' }))
    // Parsed bodies carry absent fields as undefined: still only a close.
    assert.doesNotThrow(() => assertResultsKeyMayPatchRun(results, { projectId: A, status: 'sealed', title: undefined }))
  })

  it('run PATCH: archive, reopen, a title, milestoneId null, sealed with sealedAt, and a title alone are refused', () => {
    const bodies: Array<Record<string, unknown>> = [
      { projectId: A, status: 'archived' },
      { projectId: A, status: 'active' },
      { projectId: A, status: 'sealed', title: 'Renamed' },
      { projectId: A, milestoneId: null },
      { projectId: A, status: 'sealed', sealedAt: '2026-11-14T12:00:00.000Z' },
      { projectId: A, title: 'Renamed' },
    ]
    for (const body of bodies) {
      assert.throws(
        () => assertResultsKeyMayPatchRun(results, body),
        refusedWith(TOKEN_SCOPE_MESSAGES.resultsRunChange),
        JSON.stringify(body),
      )
    }
  })

  it('run PATCH: a Full key, a Read only key (its path check refuses PATCH earlier) and a browser session pass with archived', () => {
    for (const access of [write, read, undefined]) {
      assert.doesNotThrow(() => assertResultsKeyMayPatchRun(access, { projectId: A, status: 'archived' }))
    }
  })

  it('run PATCH: a Run results key may close an active or closed run, not unarchive an archived one (Riley, 2026-11-15)', () => {
    assert.doesNotThrow(() => assertResultsKeyMayCloseRun(results, 'active'))
    assert.doesNotThrow(() => assertResultsKeyMayCloseRun(results, 'sealed'))
    assert.throws(() => assertResultsKeyMayCloseRun(results, 'archived'), refusedWith(TOKEN_SCOPE_MESSAGES.resultsRunChange))
    for (const access of [write, read, undefined]) {
      assert.doesNotThrow(() => assertResultsKeyMayCloseRun(access, 'archived'))
    }
  })

  it('attachments: a Run results key may attach to test_run_case and run_step_result only', () => {
    assert.doesNotThrow(() => assertResultsKeyMayAttachTo(results, 'test_run_case'))
    assert.doesNotThrow(() => assertResultsKeyMayAttachTo(results, 'run_step_result'))
    for (const type of ['test_case', 'defect']) {
      assert.throws(() => assertResultsKeyMayAttachTo(results, type), refusedWith(TOKEN_SCOPE_MESSAGES.resultsAttachment), type)
    }
  })

  it('attachments: a Full key and a browser session still attach to test cases', () => {
    assert.doesNotThrow(() => assertResultsKeyMayAttachTo(write, 'test_case'))
    assert.doesNotThrow(() => assertResultsKeyMayAttachTo(undefined, 'test_case'))
  })
})
