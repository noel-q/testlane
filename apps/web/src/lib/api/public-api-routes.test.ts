import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { PUBLIC_API_ROUTES, matchPublicRoute, normalizeApiPath } from './public-api-routes'

const RUN = '01M6CYN92P1CPA8MT30RVHZPBE'
const RUN_CASE = '01M6CYN92PD0TYGHW2SH3RW3V9'
const PROJECT = '01SEED00000000000000000016'

describe('public API routes (WI-190)', () => {
  // The first reference page's 20, plus WI-158a's POST …/automation/runs/complete and WI-158b's GET …/attempts.
  it('lists the 22 public endpoints, each once', () => {
    assert.equal(PUBLIC_API_ROUTES.length, 22)
    const keys = new Set(PUBLIC_API_ROUTES.map((route) => `${route.method} ${route.path}`))
    assert.equal(keys.size, 22)
    for (const route of PUBLIC_API_ROUTES) assert.match(route.path, /^\/api\//)
  })

  it('normalizeApiPath strips /api/v1, a trailing slash and a query string', () => {
    assert.equal(normalizeApiPath(`/api/v1/runs/${RUN}`), `/api/runs/${RUN}`)
    assert.equal(normalizeApiPath(`/api/runs/${RUN}/`), `/api/runs/${RUN}`)
    assert.equal(normalizeApiPath('/api/v1/me?x=1'), '/api/me')
    assert.equal(normalizeApiPath('/api/v10/me'), '/api/v10/me')
  })

  it('/api/v1/runs/<id>/cases matches GET and POST', () => {
    assert.equal(matchPublicRoute('GET', `/api/v1/runs/${RUN}/cases`)?.path, '/api/runs/:runId/cases')
    assert.equal(matchPublicRoute('post', `/api/v1/runs/${RUN}/cases`)?.method, 'POST')
  })

  it('/api/runs/<id>/cases/<id>/result matches POST, not GET', () => {
    assert.ok(matchPublicRoute('POST', `/api/runs/${RUN}/cases/${RUN_CASE}/result`))
    assert.equal(matchPublicRoute('GET', `/api/runs/${RUN}/cases/${RUN_CASE}/result`), null)
  })

  it('static siblings and unlisted paths match nothing', () => {
    assert.equal(matchPublicRoute('GET', '/api/runs/summaries'), null)
    assert.equal(matchPublicRoute('GET', '/api/v1/runs/summaries'), null)
    assert.equal(matchPublicRoute('GET', '/api/bulk-jobs/active'), null)
    assert.equal(matchPublicRoute('POST', '/api/bulk-jobs/drain'), null)
    assert.equal(matchPublicRoute('GET', `/api/projects/${PROJECT}/attachments/${RUN}`), null)
    assert.equal(matchPublicRoute('GET', '/api/admin/api-keys'), null)
    assert.equal(matchPublicRoute('POST', '/api/projects'), null)
  })

  it('WI-158b: every automation route a pipeline calls is open to results keys', () => {
    for (const [method, path] of [
      ['POST', `/api/v1/projects/${PROJECT}/automation/results`],
      ['POST', `/api/v1/projects/${PROJECT}/automation/runs/complete`],
      ['GET', `/api/v1/bulk-jobs/${RUN}`],
      ['GET', `/api/v1/runs/${RUN}/cases/${RUN_CASE}/attempts`],
      ['POST', `/api/v1/projects/${PROJECT}/attachments/uploads`],
      ['POST', `/api/v1/projects/${PROJECT}/attachments`],
      ['GET', '/api/v1/runs?projectId=x&title=Nightly'],
    ] as const) {
      assert.equal(matchPublicRoute(method, path)?.results, true, `${method} ${path}`)
    }
    // The run browser's sources list is the app's own, not public.
    assert.equal(matchPublicRoute('GET', `/api/projects/${PROJECT}/automation/sources`), null)
  })

  it('a trailing slash and a query string are ignored', () => {
    assert.ok(matchPublicRoute('GET', `/api/v1/projects/${PROJECT}/cases/?limit=5`))
    assert.ok(matchPublicRoute('GET', '/api/v1/runs?projectId=x&limit=2'))
  })
})
