/**
 * N-WI-22 (support tickets in Testlane): the contract module — the priority matrix, every allowed and refused
 * transition, references, and the server's scrub of the reporter's context.
 * Run from packages/db: pnpm test:support-unit
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  categoryFromRoute,
  checkTransition,
  effectiveSupport,
  isSupportCategory,
  isSupportSubcategory,
  KIND_SUBCATEGORY,
  SUPPORT_CATEGORY_KEYS,
  SUPPORT_SUBCATEGORY_KEYS,
  isSupportContextTooLarge,
  parseTicketRef,
  PRIORITY_MATRIX,
  priorityFor,
  sanitiseSupportContext,
  SUPPORT_ERROR_STATUS,
  TICKET_STATES,
  ticketRef,
  type TicketState,
  type TransitionActor,
  type TransitionVia,
} from './contract'

describe('priority matrix (urgency × impact)', () => {
  const expected = {
    blocks: { org: 'P1', team: 'P2', one_user: 'P3' },
    slows: { org: 'P2', team: 'P3', one_user: 'P4' },
    minor: { org: 'P3', team: 'P4', one_user: 'P5' },
  } as const
  for (const [urgency, row] of Object.entries(expected)) {
    for (const [impact, priority] of Object.entries(row)) {
      it(`${urgency} × ${impact} → ${priority}`, () => {
        assert.equal(priorityFor(urgency as keyof typeof expected, impact as keyof typeof row), priority)
        assert.equal(PRIORITY_MATRIX[urgency as keyof typeof expected][impact as keyof typeof row], priority)
      })
    }
  }
})

describe('transitions', () => {
  type Move = [from: TicketState, to: TicketState, actor: TransitionActor, via: TransitionVia]
  // Every allowed move in the task's table (waiting moves carry a reason; see `reasonFor`).
  const allowed: Move[] = [
    ['new', 'open', 'support', 'transition'],
    ['new', 'waiting', 'support', 'transition'],
    ['new', 'resolved', 'support', 'transition'],
    ['new', 'cancelled', 'support', 'transition'],
    ['new', 'cancelled', 'reporter', 'transition'],
    ['open', 'waiting', 'support', 'transition'],
    ['open', 'resolved', 'support', 'transition'],
    ['open', 'cancelled', 'support', 'transition'],
    ['open', 'cancelled', 'reporter', 'transition'],
    ['waiting', 'open', 'support', 'transition'],
    ['waiting', 'open', 'system', 'auto'],
    ['waiting', 'waiting', 'support', 'transition'],
    ['waiting', 'resolved', 'support', 'transition'],
    ['waiting', 'cancelled', 'support', 'transition'],
    ['waiting', 'cancelled', 'reporter', 'transition'],
    ['resolved', 'open', 'reporter', 'reopen'],
    ['resolved', 'open', 'support', 'reopen'],
    ['resolved', 'closed', 'reporter', 'confirm'],
    ['resolved', 'closed', 'system', 'auto'],
  ]
  const key = (m: Move) => m.join(' ')
  const allowedKeys = new Set(allowed.map(key))
  const reasonFor = (to: TicketState) => (to === 'waiting' ? 'jira' : null)
  const current = (from: TicketState) => (from === 'waiting' ? 'reporter' : null)

  for (const m of allowed) {
    it(`allows ${key(m)}`, () => {
      const [from, to, actor, via] = m
      assert.deepEqual(
        checkTransition({ from, to, actor, via, waitingReason: reasonFor(to), currentWaitingReason: current(from) }),
        { ok: true },
      )
    })
  }

  it('refuses every other move (every state pair × actor × via)', () => {
    const actors: TransitionActor[] = ['support', 'reporter', 'system']
    const vias: TransitionVia[] = ['transition', 'reopen', 'confirm', 'auto']
    let refused = 0
    for (const from of TICKET_STATES) {
      for (const to of TICKET_STATES) {
        for (const actor of actors) {
          for (const via of vias) {
            const m: Move = [from, to, actor, via]
            if (allowedKeys.has(key(m))) continue
            const r = checkTransition({ from, to, actor, via, waitingReason: reasonFor(to), currentWaitingReason: current(from) })
            assert.equal(r.ok, false, `expected ${key(m)} refused`)
            if (from === 'closed' || from === 'cancelled') {
              assert.equal(!r.ok && r.code, 'SUPPORT_TICKET_FINAL', key(m))
            } else {
              assert.deepEqual(r, { ok: false, code: 'SUPPORT_INVALID_TRANSITION', details: { from, to } }, key(m))
            }
            refused++
          }
        }
      }
    }
    assert.equal(refused, 6 * 6 * 3 * 4 - allowed.length)
  })

  it('a reporter may only cancel through /transition (no open, waiting or resolved)', () => {
    for (const to of ['open', 'waiting', 'resolved'] as const) {
      const r = checkTransition({ from: 'open', to, actor: 'reporter', via: 'transition', waitingReason: reasonFor(to) })
      assert.equal(r.ok, false)
    }
  })

  it('waiting needs a reason, and only waiting takes one', () => {
    assert.deepEqual(checkTransition({ from: 'open', to: 'waiting', actor: 'support', via: 'transition' }), {
      ok: false,
      code: 'SUPPORT_WAITING_REASON_REQUIRED',
    })
    assert.deepEqual(
      checkTransition({ from: 'open', to: 'resolved', actor: 'support', via: 'transition', waitingReason: 'jira' }),
      { ok: false, code: 'SUPPORT_WAITING_REASON_REQUIRED' },
    )
  })

  it('waiting → waiting needs a different reason', () => {
    const same = checkTransition({
      from: 'waiting',
      to: 'waiting',
      actor: 'support',
      via: 'transition',
      waitingReason: 'jira',
      currentWaitingReason: 'jira',
    })
    assert.deepEqual(same, { ok: false, code: 'SUPPORT_INVALID_TRANSITION', details: { from: 'waiting', to: 'waiting' } })
  })

  it('closed and cancelled are final, before any other check', () => {
    for (const from of ['closed', 'cancelled'] as const) {
      assert.deepEqual(checkTransition({ from, to: 'waiting', actor: 'support', via: 'transition' }), {
        ok: false,
        code: 'SUPPORT_TICKET_FINAL',
      })
    }
  })
})

describe('error codes', () => {
  it('maps each code to the status in the contract', () => {
    assert.equal(SUPPORT_ERROR_STATUS.SUPPORT_TICKET_NOT_FOUND, 404)
    assert.equal(SUPPORT_ERROR_STATUS.SUPPORT_STAFF_REQUIRED, 403)
    assert.equal(SUPPORT_ERROR_STATUS.SUPPORT_INVALID_TRANSITION, 409)
    assert.equal(SUPPORT_ERROR_STATUS.SUPPORT_TICKET_FINAL, 409)
    assert.equal(SUPPORT_ERROR_STATUS.SUPPORT_CONTEXT_TOO_LARGE, 400)
    assert.equal(Object.keys(SUPPORT_ERROR_STATUS).length, 13)
  })
})

describe('ticket references', () => {
  it('SUP-<n>, parsed in any case', () => {
    assert.equal(ticketRef(12), 'SUP-12')
    assert.equal(parseTicketRef('SUP-12'), 12)
    assert.equal(parseTicketRef('sup-12'), 12)
    assert.equal(parseTicketRef(' Sup-7 '), 7)
  })
  it('refuses anything else', () => {
    for (const s of ['SUP-0', 'SUP-', 'SUP-01', 'SUP-1a', 'TR-12', '12', '01JABCDEFGHJKMNPQRSTVWXYZ0', 'SUP-99999999999']) {
      assert.equal(parseTicketRef(s), null, s)
    }
  })
})

describe('sanitiseSupportContext', () => {
  it("drops a failed call to /api/share/** and redacts a share link's token in any path", () => {
    const out = sanitiseSupportContext({
      v: 1,
      route: { path: '/share/reports/SECRETTOKEN123', module: null },
      failedCalls: [
        { method: 'GET', path: '/api/share/reports/SECRETTOKEN123', status: 404 },
        { method: 'GET', path: '/api/share/reports/SECRETTOKEN123/export?x=1', status: 500 },
        { method: 'GET', path: '/api/projects/p1', status: 500 },
      ],
    })
    assert.ok(out)
    assert.equal(out.route.path, '/share/reports/[redacted]')
    assert.deepEqual(out.failedCalls.map((c) => c.path), ['/api/projects/p1'])
    assert.ok(!JSON.stringify(out).includes('SECRETTOKEN123'))
  })

  const now = new Date('2026-11-30T10:00:00Z')
  const call = (i: number) => ({
    at: '2026-11-30T09:00:00Z',
    method: 'get',
    path: `/api/projects/x/runs/${i}?token=abc#frag`,
    status: 500,
    code: 'INTERNAL',
    requestId: `req-${i}`,
  })
  const input = {
    v: 1,
    capturedAt: '2026-11-30T09:59:00Z',
    route: { path: '/projects/DP/runs?token=abc#x', module: 'runs', extra: 1 },
    records: { projectKey: 'DP', runKey: 'TR-12', secret: 'x' },
    build: '0.11.1-beta',
    browser: 'Chrome 131 on macOS',
    viewport: '1440x900',
    role: 'Administrator',
    headers: { authorization: 'Bearer xyz' },
    errors: [{ at: '2026-11-30T09:58:00Z', message: 'Request failed: Bearer xyz was refused' }],
    failedCalls: Array.from({ length: 12 }, (_, i) => call(i)),
  }

  it('drops ?… and #… from the route path and every failed call path', () => {
    const out = sanitiseSupportContext(input, now)!
    assert.equal(out.route.path, '/projects/DP/runs')
    assert.ok(out.failedCalls.every((c) => !c.path.includes('?') && !c.path.includes('#') && !c.path.includes('abc')))
    assert.equal(out.failedCalls[0].path, '/api/projects/x/runs/0')
    assert.equal(out.failedCalls[0].method, 'GET')
  })

  it('replaces Bearer xyz in an error message with [redacted]', () => {
    const out = sanitiseSupportContext(input, now)!
    assert.equal(out.errors[0].message, 'Request failed: [redacted] was refused')
  })

  it('drops unknown keys (headers, route.extra, records.secret)', () => {
    const out = sanitiseSupportContext(input, now)! as unknown as Record<string, unknown>
    assert.equal('headers' in out, false)
    assert.deepEqual(Object.keys(out).sort(), [
      'browser', 'build', 'capturedAt', 'errors', 'failedCalls', 'records', 'role', 'route', 'v', 'viewport',
    ])
    const typed = out as unknown as ReturnType<typeof sanitiseSupportContext> & object
    assert.deepEqual(typed.route, { path: '/projects/DP/runs', module: 'runs' })
    assert.deepEqual(typed.records, { projectKey: 'DP', runKey: 'TR-12' })
  })

  it('cuts 12 failed calls to 10 and error messages to 300 characters', () => {
    const out = sanitiseSupportContext({ ...input, errors: [{ at: 'x', message: 'a'.repeat(500) }] }, now)!
    assert.equal(out.failedCalls.length, 10)
    assert.equal(out.errors[0].message.length, 300)
    assert.equal(out.errors[0].at, now.toISOString())
  })

  it('redacts token=, password=, a JWT and a rly_ key anywhere', () => {
    const out = sanitiseSupportContext(
      {
        v: 1,
        errors: [
          { message: 'x access_token=abc123 y' },
          { message: 'password: hunter2' },
          { message: 'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig' },
          { message: 'key rly_ABCDEF123456' },
        ],
      },
      now,
    )!
    assert.deepEqual(
      out.errors.map((e) => e.message),
      ['x [redacted] y', '[redacted]', 'jwt [redacted]', 'key [redacted]'],
    )
  })

  it('returns null for anything but a v1 object', () => {
    assert.equal(sanitiseSupportContext(null, now), null)
    assert.equal(sanitiseSupportContext('x', now), null)
    assert.equal(sanitiseSupportContext({ v: 2 }, now), null)
  })

  it('isSupportContextTooLarge: over 16 KB of JSON', () => {
    assert.equal(isSupportContextTooLarge({ v: 1, build: 'a'.repeat(16 * 1024) }), true)
    assert.equal(isSupportContextTooLarge(input), false)
    assert.equal(isSupportContextTooLarge(null), false)
  })
})

describe('Super Admins always count as support (Noel, 2026-11-25)', () => {
  it('an active Super Admin is SE and lead, with or without the flag', () => {
    assert.deepEqual(effectiveSupport({ isActive: true, roleLevel: 0, supportTier: null, supportLead: false }), { tier: 'se', lead: true })
    assert.deepEqual(effectiveSupport({ isActive: true, roleLevel: 0, supportTier: 'sda', supportLead: false }), { tier: 'se', lead: true })
  })
  it('everyone else needs the flag; an inactive user and a lead without a tier get nothing', () => {
    assert.equal(effectiveSupport({ isActive: true, roleLevel: 1, supportTier: null, supportLead: false }), null)
    assert.equal(effectiveSupport({ isActive: true, roleLevel: 1, supportTier: null, supportLead: true }), null)
    assert.equal(effectiveSupport({ isActive: false, roleLevel: 0, supportTier: 'se', supportLead: true }), null)
    assert.deepEqual(effectiveSupport({ isActive: true, roleLevel: 6, supportTier: 'sda', supportLead: false }), { tier: 'sda', lead: false })
    assert.deepEqual(effectiveSupport({ isActive: true, roleLevel: 2, supportTier: 'se', supportLead: true }), { tier: 'se', lead: true })
  })
})

describe('categories and subcategories (fixed lists, Noel, 2026-11-25)', () => {
  it('has the 14 categories and 8 subcategories, keys only', () => {
    assert.deepEqual(SUPPORT_CATEGORY_KEYS, [
      'account', 'projects', 'test_cases', 'test_plans', 'test_runs', 'milestones', 'requirements_defects',
      'integrations', 'import_export', 'reports', 'admin', 'help', 'api', 'other',
    ])
    assert.deepEqual(SUPPORT_SUBCATEGORY_KEYS, [
      'not_working', 'how_to', 'access', 'data', 'performance', 'setup', 'migration', 'change_request',
    ])
  })
  it('refuses unknown keys (and labels, and inherited names)', () => {
    assert.equal(isSupportCategory('test_runs'), true)
    assert.equal(isSupportCategory('Test runs'), false)
    assert.equal(isSupportCategory('toString'), false)
    assert.equal(isSupportCategory(null), false)
    assert.equal(isSupportSubcategory('how_to'), true)
    assert.equal(isSupportSubcategory('bug'), false)
  })
  it('pre-sets the category from the reporter screen', () => {
    const cases: Array<[string, string | null]> = [
      ['/DP/testruns', 'test_runs'],
      ['/DP/testruns/tr/TR-12/tc/TC-3?x=1', 'test_runs'],
      ['/DP/testcases', 'test_cases'],
      ['/DP/plans/PL-1', 'test_plans'],
      ['/DP/milestones', 'milestones'],
      ['/DP/requirements', 'requirements_defects'],
      ['/DP/defects', 'requirements_defects'],
      ['/DP/dashboard', 'projects'],
      ['/DP/settings', 'projects'],
      ['/DP', 'projects'],
      ['/DP/reports', 'reports'],
      ['/DP/integrations', 'integrations'],
      ['/DP/help', 'help'],
      ['/help', 'help'],
      ['/admin/users', 'admin'],
      ['/admin', 'admin'],
      ['/account/profile', 'account'],
      ['/runs', 'test_runs'],
      ['/share/reports/abc', 'reports'],
      ['/DP/audit', null],
      ['/', null],
      ['', null],
    ]
    for (const [path, expected] of cases) assert.equal(categoryFromRoute(path), expected, path)
    assert.equal(categoryFromRoute(null), null)
  })
  it('sets the subcategory from the kind', () => {
    assert.deepEqual(KIND_SUBCATEGORY, { problem: 'not_working', question: 'how_to', request: 'change_request', feedback: null })
  })
})
