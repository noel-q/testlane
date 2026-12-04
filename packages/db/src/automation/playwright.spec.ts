/**
 * Playwright JSON report parser tests (WI-158b, P2: `format=playwright`).
 * Run from packages/db: pnpm test:automation
 *
 * The fixture is a real `--reporter=json` run (Playwright 1.49.1) of a two-file project with one `describe`, two
 * projects (`chromium`, `mobile`) and `retries: 1`: a flaky test (fails, then passes on the retry), a failing one, a
 * skipped one and a passing one. Absolute paths are scrubbed to `/ci/pw-demo`.
 *
 * The second fixture (BUG-455, BUG-456) is a real 1.49.1 run of one file, `workers: 1`, `retries: 0`, `maxFailures: 1`:
 * a `test.fail()` test that fails, a `test.fail()` test that passes (the unexpected result that stops the run), then
 * two tests the run never reached (`results: []`).
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'
import { parseReport, ReportParseError, REPORT_FORMATS } from './formats'
import { parsePlaywright } from './playwright'

const fixture = readFileSync(fileURLToPath(new URL('./__fixtures__/playwright-report.json', import.meta.url)), 'utf8')
const stopped = readFileSync(fileURLToPath(new URL('./__fixtures__/playwright-report-fail-and-stopped.json', import.meta.url)), 'utf8')
const NOW = new Date('2026-11-13T12:00:00Z')
const parseError = (fn: () => unknown, code: ReportParseError['code']) =>
  assert.throws(fn, (err: unknown) => err instanceof ReportParseError && err.code === code)

describe('parsePlaywright (WI-158b, C5)', () => {
  const report = parsePlaywright(fixture, NOW)
  const find = (classname: string, name: string) => {
    const test = report.tests.find((t) => t.classname === classname && t.name === name)
    assert.ok(test, `${classname} / ${name}`)
    return test
  }

  it('one test per spec and project; class is file › describe [project]', () => {
    assert.equal(report.tests.length, 8)
    assert.deepEqual(
      report.tests.map((t) => `${t.classname} / ${t.name}`).sort(),
      [
        'checkout.spec.js › Checkout [chromium] / applies a voucher',
        'checkout.spec.js › Checkout [chromium] / pays by card',
        'checkout.spec.js › Checkout [mobile] / applies a voucher',
        'checkout.spec.js › Checkout [mobile] / pays by card',
        'login.spec.js [chromium] / logs in',
        'login.spec.js [chromium] / signs in with SSO',
        'login.spec.js [mobile] / logs in',
        'login.spec.js [mobile] / signs in with SSO',
      ],
    )
    assert.equal(report.unnamed, 0)
  })

  it('a flaky test is Pass with its failed first try kept, and its steps', () => {
    const flaky = find('checkout.spec.js › Checkout [chromium]', 'pays by card')
    assert.equal(flaky.status, 'pass')
    assert.equal(flaky.comment, null)
    assert.equal(flaky.tries?.length, 1)
    const first = flaky.tries![0]
    assert.equal(first.status, 'fail')
    assert.ok(first.comment?.startsWith('Error: expect(received).toBe(expected)'), first.comment ?? '')
    // ANSI colour codes stripped; the stack follows without repeating the message.
    assert.ok(!/\u001b/.test(first.comment!))
    assert.ok(first.comment!.includes('\n\nat '), first.comment!)
    assert.deepEqual(first.steps?.map((s) => [s.title, s.status, s.error !== null]), [
      ['open the cart', 'pass', false],
      ['pay', 'fail', true],
    ])
    assert.deepEqual(flaky.steps?.map((s) => [s.title, s.status]), [
      ['open the cart', 'pass'],
      ['pay', 'pass'],
    ])
    assert.equal(typeof flaky.durationMs, 'number')
    assert.ok(first.executedAt instanceof Date)
    assert.ok(flaky.executedAt!.getTime() >= first.executedAt!.getTime())
  })

  it('a failing test is Fail on its last try, with the message and stack; its retry is a try', () => {
    const failing = find('checkout.spec.js › Checkout [mobile]', 'applies a voucher')
    assert.equal(failing.status, 'fail')
    assert.ok(failing.comment?.includes('Expected: "8.99"'), failing.comment ?? '')
    assert.ok(failing.comment?.includes('checkout.spec.js:'), failing.comment ?? '')
    assert.equal(failing.tries?.length, 1)
    assert.equal(failing.tries![0].status, 'fail')
    assert.equal(failing.steps?.at(-1)?.title, 'check the total')
    assert.equal(failing.steps?.at(-1)?.status, 'fail')
  })

  it('a skipped test is Skip with its reason; a passing one Pass with no comment', () => {
    const skipped = find('login.spec.js [chromium]', 'signs in with SSO')
    assert.equal(skipped.status, 'skip')
    assert.equal(skipped.comment, 'SSO not configured on this host')
    assert.equal(skipped.tries, undefined)
    const passing = find('login.spec.js [mobile]', 'logs in')
    assert.equal(passing.status, 'pass')
    assert.equal(passing.comment, null)
    assert.deepEqual(passing.steps?.map((s) => s.title), ['fill the form'])
  })

  it('durations on every test; duplicates count the retries; startedAt is the report start', () => {
    for (const test of report.tests) assert.equal(typeof test.durationMs, 'number', test.name)
    // Two flaky and two failing tests retried once each.
    assert.equal(report.duplicates, 4)
    const stats = JSON.parse(fixture).stats as { startTime: string }
    assert.equal(report.startedAt?.toISOString(), new Date(stats.startTime).toISOString())
  })

  it('never reads config; nested suites and specs at any level; a project without a name adds no suffix', () => {
    const body = JSON.stringify({
      config: { rootDir: '/home/someone/secret' },
      suites: [
        {
          title: 'a.spec.ts',
          specs: [{ title: 'top', tests: [{ projectName: '', results: [{ retry: 0, status: 'timedOut', duration: 30000, startTime: '2026-11-13T10:00:00Z' }] }] }],
          suites: [
            {
              title: 'outer',
              suites: [{ title: 'inner', specs: [{ title: 'deep', tests: [{ projectName: 'p', results: [{ retry: 1, status: 'passed', duration: 5 }, { retry: 0, status: 'interrupted', duration: 7 }] }] }] }],
            },
          ],
        },
      ],
    })
    const parsed = parsePlaywright(body, NOW)
    assert.deepEqual(parsed.tests.map((t) => [t.classname, t.name, t.status, t.durationMs]), [
      ['a.spec.ts', 'top', 'fail', 30000],
      ['a.spec.ts › outer › inner [p]', 'deep', 'pass', 5],
    ])
    // results sorted by retry: the interrupted try (retry 0) is the earlier one.
    assert.deepEqual(parsed.tests[1].tries?.map((t) => [t.status, t.durationMs]), [['fail', 7]])
    assert.equal(parsed.startedAt?.toISOString(), '2026-11-13T10:00:00.000Z')
    assert.ok(!JSON.stringify(parsed).includes('secret'))
  })

  it('a start time more than 5 minutes ahead is not trusted', () => {
    const body = JSON.stringify({ suites: [{ title: 'f', specs: [{ title: 't', tests: [{ results: [{ retry: 0, status: 'passed', startTime: '2026-11-14T00:00:00Z' }] }] }] }] })
    assert.equal(parsePlaywright(body, NOW).tests[0].executedAt, null)
  })

  it('refuses a body that is not JSON, or has no suites (INVALID_REPORT)', () => {
    parseError(() => parsePlaywright('<testsuites/>'), 'INVALID_REPORT')
    parseError(() => parsePlaywright('{"results":[]}'), 'INVALID_REPORT')
    assert.throws(() => parsePlaywright('nope'), /Not a Playwright JSON report/)
  })
})

describe('parsePlaywright: test.fail() and never-started tests (BUG-455, BUG-456)', () => {
  const report = parsePlaywright(stopped, NOW)
  const byName = (name: string) => {
    const test = report.tests.find((t) => t.name === name)
    assert.ok(test, name)
    return test
  }
  const one = (test: object) => JSON.stringify({ suites: [{ title: 'f.spec.ts', specs: [{ title: 't', tests: [test] }] }] })

  it('an expected failure is Pass with its comment; an unexpected pass is Fail with its comment', () => {
    const expected = byName('rejects an expired card (known bug)')
    assert.equal(expected.status, 'pass')
    assert.equal(expected.comment, 'Failed as expected (marked test.fail()).')
    assert.equal(expected.notRun, undefined)
    const unexpected = byName('applies a discount code (known bug)')
    assert.equal(unexpected.status, 'fail')
    assert.equal(unexpected.comment, 'Expected to fail (marked test.fail()), but passed.')
  })

  it('each never-started test is notRun with no tries, steps, duration or time; it counts in tests, not duplicates', () => {
    assert.equal(report.tests.length, 4)
    for (const name of ['shows the order total', 'sends the receipt email']) {
      const test = byName(name)
      assert.equal(test.notRun, true, name)
      assert.equal(test.classname, 'expected.spec.js › checkout')
      assert.equal(test.comment, null)
      assert.equal(test.tries, undefined)
      assert.equal(test.steps, undefined)
      assert.equal(test.durationMs, undefined)
      assert.equal(test.executedAt, undefined)
    }
    assert.equal(report.duplicates, 0)
  })

  it('under test.fail(): a timed-out or interrupted try is Fail; a skipped try is Skip; an error wins over the comment', () => {
    const timedOut = parsePlaywright(one({ expectedStatus: 'failed', results: [{ retry: 0, status: 'timedOut', duration: 1 }] }), NOW)
    assert.equal(timedOut.tests[0].status, 'fail')
    assert.equal(timedOut.tests[0].comment, null)
    const interrupted = parsePlaywright(one({ expectedStatus: 'failed', results: [{ retry: 0, status: 'interrupted' }] }), NOW)
    assert.equal(interrupted.tests[0].status, 'fail')
    const skipped = parsePlaywright(one({ expectedStatus: 'skipped', results: [{ retry: 0, status: 'skipped' }] }), NOW)
    assert.equal(skipped.tests[0].status, 'skip')
    const failSkipped = parsePlaywright(one({ expectedStatus: 'failed', results: [{ retry: 0, status: 'skipped' }] }), NOW)
    assert.equal(failSkipped.tests[0].status, 'skip')
    const passedWithError = parsePlaywright(
      one({ expectedStatus: 'failed', results: [{ retry: 0, status: 'passed', error: { message: 'afterEach hook failed' } }] }),
      NOW,
    )
    assert.equal(passedWithError.tests[0].status, 'fail')
    assert.equal(passedWithError.tests[0].comment, 'afterEach hook failed')
  })

  it('under test.fail(), each try is read on its own: failed then passed on the retry is Fail with a Pass try', () => {
    const parsed = parsePlaywright(
      one({ expectedStatus: 'failed', results: [{ retry: 0, status: 'failed', error: { message: 'boom' } }, { retry: 1, status: 'passed' }] }),
      NOW,
    )
    assert.equal(parsed.tests[0].status, 'fail')
    assert.deepEqual(parsed.tests[0].tries?.map((t) => [t.status, t.comment]), [['pass', 'Failed as expected (marked test.fail()).']])
  })

  it('a never-started test beside one that ran with its identity is dropped, whichever comes first; two are one', () => {
    const body = (first: object, second: object) =>
      JSON.stringify({ suites: [{ title: 'f.spec.ts', specs: [{ title: 't', tests: [first] }, { title: 't', tests: [second] }] }] })
    const ran = { results: [{ retry: 0, status: 'passed', duration: 3 }] }
    const never = { results: [] }
    for (const parsed of [parsePlaywright(body(never, ran), NOW), parsePlaywright(body(ran, never), NOW)]) {
      assert.equal(parsed.tests.length, 1)
      assert.equal(parsed.tests[0].status, 'pass')
      assert.equal(parsed.tests[0].notRun, undefined)
      assert.equal(parsed.tests[0].tries, undefined)
      assert.equal(parsed.duplicates, 0)
    }
    const twice = parsePlaywright(body(never, { results: [] }), NOW)
    assert.equal(twice.tests.length, 1)
    assert.equal(twice.tests[0].notRun, true)
    assert.equal(twice.duplicates, 0)
  })

  it('the first fixture has no never-started test and no test.fail() comment', () => {
    const first = parsePlaywright(fixture, NOW)
    assert.equal(first.tests.length, 8)
    assert.ok(first.tests.every((t) => t.notRun === undefined && !t.comment?.includes('test.fail()')))
  })
})

describe('parseReport with playwright', () => {
  it('is in the registry: playwright parses, a JUnit body is INVALID_REPORT, the formats list both', () => {
    assert.deepEqual(REPORT_FORMATS, ['junit', 'playwright'])
    assert.equal(parseReport('playwright', fixture).tests.length, 8)
    parseError(() => parseReport('playwright', '<testsuites><testsuite name="s"/></testsuites>'), 'INVALID_REPORT')
    assert.throws(() => parseReport('mocha', ''), /Supported: junit, playwright\./)
  })
})
