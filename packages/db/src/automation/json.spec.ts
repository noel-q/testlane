/**
 * JSON results parser tests (WI-158a, upload a Test Run with its results through Testlane's API).
 * Run from packages/db: pnpm test:automation
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { describe, it } from 'node:test'
import { automationTestId } from '../../services/AutomationIngestService'
import { STEPS_MAX, toDurationMs } from './formats'
import { COMMENT_CUT_SUFFIX, cutToUtf8Bytes, jsonResultComment, jsonSteps, parseJsonResults, type JsonResult } from './json'
import { parseJunit } from './junit'
import { DURATION_MS_MAX, JSON_COMMENT_MAX_BYTES } from './limits'

const NOW = new Date('2026-11-12T12:00:00Z')
const bytes = (text: string) => Buffer.byteLength(text, 'utf8')
const one = (result: JsonResult) => parseJsonResults({ results: [result] }, NOW).tests[0]

describe('parseJsonResults: statuses (A2)', () => {
  const cases: Array<[JsonResult['status'], string]> = [
    ['passed', 'pass'],
    ['pass', 'pass'],
    ['failed', 'fail'],
    ['fail', 'fail'],
    ['blocked', 'blocked'],
    ['skipped', 'skip'],
    ['skip', 'skip'],
    ['passed_warn', 'pass'],
  ]
  for (const [status, expected] of cases) {
    it(`${status} → ${expected}`, () => {
      assert.equal(one({ title: 't', status }).status, expected)
    })
  }

  it('passed_warn is a pass with "Passed with warning", a blank line and the error', () => {
    assert.equal(one({ title: 't', status: 'passed_warn', error: 'slow response' }).comment, 'Passed with warning\n\nslow response')
    assert.equal(one({ title: 't', status: 'passed_warn' }).comment, 'Passed with warning')
  })

  it('a pass has no comment, even with an error; a skip has one only with an error', () => {
    assert.equal(one({ title: 't', status: 'passed', error: 'ignored' }).comment, null)
    assert.equal(one({ title: 't', status: 'skipped', detailMessage: 'no error' }).comment, null)
    assert.equal(one({ title: 't', status: 'skipped', error: 'not on this browser' }).comment, 'not on this browser')
  })
})

describe('jsonResultComment (A5)', () => {
  it('is error, blank line, detail, blank line, location', () => {
    const comment = jsonResultComment({
      title: 't',
      status: 'failed',
      error: 'expected 200, got 500',
      detailMessage: 'Error: expected 200\n    at login.spec.ts:12:5',
      errorLocation: { file: 'login.spec.ts', line: 12, column: 5, step: 'submit' },
    })
    assert.equal(comment, 'expected 200, got 500\n\nError: expected 200\n    at login.spec.ts:12:5\n\nat login.spec.ts:12:5 in step submit')
  })

  it('leaves out missing parts', () => {
    assert.equal(jsonResultComment({ title: 't', status: 'blocked', errorLocation: { file: 'a.ts', line: 3 } }), 'at a.ts:3')
    assert.equal(jsonResultComment({ title: 't', status: 'failed', detailMessage: 'stack' }), 'stack')
    assert.equal(jsonResultComment({ title: 't', status: 'failed', errorLocation: { step: 'login' } }), 'in step login')
    assert.equal(jsonResultComment({ title: 't', status: 'failed' }), null)
    assert.equal(jsonResultComment({ title: 't', status: 'blocked', error: '  ' }), null)
  })

  it('cuts a long comment to 65,000 UTF-8 bytes ending "… (cut)"', () => {
    const comment = jsonResultComment({ title: 't', status: 'failed', error: 'boom', detailMessage: 'x'.repeat(100_000) })
    assert.ok(comment)
    assert.ok(comment.startsWith('boom\n\nxxx'))
    assert.ok(comment.endsWith(COMMENT_CUT_SUFFIX))
    assert.ok(bytes(comment) <= JSON_COMMENT_MAX_BYTES)
    assert.ok(bytes(comment) >= JSON_COMMENT_MAX_BYTES - 3)
  })

  it('keeps the error and the location when the detail is cut', () => {
    const comment = jsonResultComment({
      title: 't',
      status: 'failed',
      error: 'TimeoutError',
      detailMessage: 'y'.repeat(100_000),
      errorLocation: { file: 'login.spec.ts', line: 42, column: 13, step: 'click' },
    })
    assert.ok(comment)
    assert.ok(comment.startsWith('TimeoutError\n\nat login.spec.ts:42:13 in step click\n\nyyy'))
    assert.ok(comment.endsWith(COMMENT_CUT_SUFFIX))
    assert.ok(bytes(comment) <= JSON_COMMENT_MAX_BYTES)
  })

  it('never splits a 4-byte character', () => {
    // 😀 is U+1F600: 4 UTF-8 bytes, a surrogate pair in the string. Offset by one byte so the limit falls inside one.
    for (const lead of ['', 'a', 'ab', 'abc']) {
      const text = lead + '😀'.repeat(20_000)
      const cut = cutToUtf8Bytes(text, JSON_COMMENT_MAX_BYTES)
      assert.ok(bytes(cut) <= JSON_COMMENT_MAX_BYTES, `${lead.length}: ${bytes(cut)} bytes`)
      assert.ok(cut.endsWith(COMMENT_CUT_SUFFIX))
      const body = cut.slice(lead.length, -COMMENT_CUT_SUFFIX.length)
      assert.ok(!body.includes('�'), 'no replacement character')
      assert.equal(body.length % 2, 0, 'whole surrogate pairs only')
      assert.ok(/^(😀)+$/u.test(body))
    }
  })

  it('leaves a text within the limit as it is', () => {
    assert.equal(cutToUtf8Bytes('short', 10), 'short')
  })
})

describe('parseJsonResults: duration and time', () => {
  it('reads seconds as whole ms, capped at INT UNSIGNED', () => {
    assert.equal(one({ title: 't', status: 'passed', duration: 1.2345 }).durationMs, 1235)
    assert.equal(one({ title: 't', status: 'passed', duration: 0 }).durationMs, 0)
    assert.equal(one({ title: 't', status: 'passed', duration: 1e12 }).durationMs, DURATION_MS_MAX)
    assert.equal(one({ title: 't', status: 'passed' }).durationMs, null)
  })

  it('toDurationMs refuses what is not a finite number ≥ 0', () => {
    assert.equal(toDurationMs('2.5'), 2500)
    assert.equal(toDurationMs('abc'), null)
    assert.equal(toDurationMs(''), null)
    assert.equal(toDurationMs(-1), null)
    assert.equal(toDurationMs(Number.POSITIVE_INFINITY), null)
  })

  it('takes ts as the result time unless it is more than 5 minutes ahead', () => {
    const past = NOW.getTime() - 60_000
    assert.deepEqual(one({ title: 't', status: 'passed', ts: past }).executedAt, new Date(past))
    assert.deepEqual(one({ title: 't', status: 'passed', ts: NOW.getTime() + 4 * 60_000 }).executedAt, new Date(NOW.getTime() + 4 * 60_000))
    assert.equal(one({ title: 't', status: 'passed', ts: NOW.getTime() + 6 * 60_000 }).executedAt, null)
    assert.equal(one({ title: 't', status: 'passed' }).executedAt, null)
  })

  it('startedAt is the earliest valid result time', () => {
    const report = parseJsonResults(
      {
        results: [
          { title: 'a', status: 'passed', ts: NOW.getTime() - 1_000 },
          { title: 'b', status: 'passed', ts: NOW.getTime() - 9_000 },
          { title: 'c', status: 'passed', ts: NOW.getTime() + 3_600_000 },
          { title: 'd', status: 'passed' },
        ],
      },
      NOW,
    )
    assert.deepEqual(report.startedAt, new Date(NOW.getTime() - 9_000))
    assert.equal(parseJsonResults({ results: [{ title: 'a', status: 'passed' }] }, NOW).startedAt, null)
  })
})

describe('parseJsonResults: identity (A3)', () => {
  it('a keyed result keeps its key; name is the title, else the key; classname the path', () => {
    const keyed = one({ key: 'LOGIN-1', title: 'logs in', path: ['Auth', 'Login'], status: 'passed' })
    assert.equal(keyed.key, 'LOGIN-1')
    assert.equal(keyed.name, 'logs in')
    assert.equal(keyed.classname, 'Auth › Login')
    const bare = one({ key: 'LOGIN-2', status: 'passed' })
    assert.equal(bare.name, 'LOGIN-2')
    assert.equal(bare.classname, '')
  })

  it('a keyed result hashes "key", the source and the key', () => {
    const test = one({ key: 'LOGIN-1', title: 'logs in', path: ['LoginSpec'], status: 'passed' })
    const expected = createHash('sha256').update('key\u0001my-api-tests\u0000LOGIN-1').digest('hex')
    assert.equal(automationTestId('my-api-tests', test), expected)
    assert.match(expected, /^[0-9a-f]{64}$/)
  })

  it('path and title hash to the same id as the JUnit classname and name', () => {
    const json = one({ path: ['LoginSpec'], title: 'logs in', status: 'passed' })
    const junit = parseJunit('<testsuite><testcase classname="LoginSpec" name="logs in"/></testsuite>').tests[0]
    assert.equal(json.key, undefined)
    assert.equal(automationTestId('my-api-tests', json), automationTestId('my-api-tests', junit))
  })

  it('the same identity twice counts once: the last wins, in its own place', () => {
    const report = parseJsonResults(
      {
        results: [
          { key: 'K-1', status: 'failed', error: 'first' },
          { path: ['S'], title: 'x', status: 'passed' },
          { key: 'K-1', status: 'passed' },
          { path: ['S'], title: 'x', status: 'blocked' },
          { path: ['T'], title: 'x', status: 'passed' },
        ],
      },
      NOW,
    )
    assert.equal(report.duplicates, 2)
    assert.equal(report.unnamed, 0)
    assert.deepEqual(
      report.tests.map((t) => [t.key ?? `${t.classname}/${t.name}`, t.status, t.index]),
      [
        ['K-1', 'pass', 2],
        ['S/x', 'blocked', 3],
        ['T/x', 'pass', 4],
      ],
    )
  })

  it('keeps declared attachments', () => {
    const test = one({ title: 't', status: 'failed', attachments: [{ file: 'v.mp4', size: 10 }, { refId: 'r', file: 's.png', size: 2, contentType: 'image/png' }] })
    assert.deepEqual(test.attachments, [
      { refId: null, file: 'v.mp4', size: 10, contentType: null },
      { refId: 'r', file: 's.png', size: 2, contentType: 'image/png' },
    ])
    assert.equal(one({ title: 't', status: 'passed' }).attachments, undefined)
  })
})

describe('parseJsonResults: tries and steps (WI-158b, C2 and C3)', () => {
  it('a key three times is one test with two tries, in report order; the last sets the result', () => {
    const report = parseJsonResults(
      {
        results: [
          { key: 'k1', status: 'failed', error: 'boom', duration: 1, ts: Date.parse('2026-11-12T10:00:00Z') },
          { key: 'k2', status: 'passed' },
          { key: 'k1', status: 'skipped' },
          { key: 'k1', status: 'passed', duration: 1.2 },
        ],
      },
      NOW,
    )
    assert.equal(report.duplicates, 2)
    assert.equal(report.tests.length, 2)
    const k1 = report.tests.find((t) => t.key === 'k1')!
    assert.equal(k1.status, 'pass')
    assert.equal(k1.durationMs, 1200)
    assert.equal(k1.index, 3)
    assert.deepEqual(
      k1.tries?.map((t) => [t.status, t.comment, t.durationMs]),
      [
        ['fail', 'boom', 1000],
        ['skip', null, null],
      ],
    )
    assert.equal(k1.tries?.[0].executedAt?.toISOString(), '2026-11-12T10:00:00.000Z')
    assert.equal(report.tests.find((t) => t.key === 'k2')!.tries, undefined)
    // The first try's time is the run's start.
    assert.equal(report.startedAt?.toISOString(), '2026-11-12T10:00:00.000Z')
  })

  it('maps steps: statuses, durations in seconds, errors; a try keeps its own steps', () => {
    const report = parseJsonResults(
      {
        results: [
          { key: 'k1', status: 'failed', error: 'boom', steps: [{ title: 'open', status: 'passed' }, { title: 'click', status: 'failed', error: 'no button', duration: 0.25 }] },
          { key: 'k1', status: 'passed', duration: 1.2, steps: [{ title: 'open', status: 'PASS' }, { id: 'click-2', status: 'weird' }] },
        ],
      },
      NOW,
    )
    const k1 = report.tests[0]
    assert.deepEqual(k1.tries?.[0].steps, [
      { title: 'open', status: 'pass', durationMs: null, error: null },
      { title: 'click', status: 'fail', durationMs: 250, error: 'no button' },
    ])
    assert.deepEqual(k1.steps, [
      { title: 'open', status: 'pass', durationMs: null, error: null },
      { title: 'click-2', status: null, durationMs: null, error: null },
    ])
  })

  it('steps are read leniently, capped at 200 with a "more" step, titles and errors cut', () => {
    assert.equal(jsonSteps(undefined), undefined)
    assert.equal(jsonSteps([]), undefined)
    assert.equal(jsonSteps(['x', 3, null]), undefined)
    assert.deepEqual(jsonSteps([{}, 'x', { status: 'skipped' }])?.map((s) => [s.title, s.status]), [
      ['Step 1', null],
      ['Step 2', 'skip'],
    ])
    const many = jsonSteps(Array.from({ length: 250 }, (_, i) => ({ title: `s${i}`, status: 'passed' })))!
    assert.equal(many.length, STEPS_MAX + 1)
    assert.equal(many[STEPS_MAX - 1].title, 's199')
    assert.deepEqual(many[STEPS_MAX], { title: '… 50 more steps', status: null, durationMs: null, error: null })
    const long = jsonSteps([{ title: 't'.repeat(600), error: 'e'.repeat(3000) }])![0]
    assert.equal(long.title.length, 500)
    assert.equal(long.error?.length, 2000)
  })
})
