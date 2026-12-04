/**
 * JUnit report parser and format registry tests (VF-40, AUT-02).
 * Run from packages/db: pnpm test:automation
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { parseReport, ReportParseError, REPORT_FORMATS } from './formats'
import { JUNIT_COMMENT_MAX, parseJunit } from './junit'

const parseError = (fn: () => unknown, code: ReportParseError['code']) =>
  assert.throws(fn, (err: unknown) => err instanceof ReportParseError && err.code === code)

describe('parseJunit', () => {
  it('reads a <testsuites> file with two suites', () => {
    const report = parseJunit(`<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="all" tests="3">
  <testsuite name="Login" tests="2">
    <testcase classname="auth.Login" name="signs in" time="0.1"/>
    <testcase classname="auth.Login" name="refuses a bad password"><system-out>noise</system-out></testcase>
  </testsuite>
  <testsuite name="Cart" tests="1">
    <testcase classname="shop.Cart" name="adds an item"/>
  </testsuite>
</testsuites>`)
    assert.deepEqual(report.tests, [
      { classname: 'auth.Login', name: 'signs in', status: 'pass', comment: null, durationMs: 100 },
      { classname: 'auth.Login', name: 'refuses a bad password', status: 'pass', comment: null, durationMs: null },
      { classname: 'shop.Cart', name: 'adds an item', status: 'pass', comment: null, durationMs: null },
    ])
    assert.equal(report.duplicates, 0)
    assert.equal(report.unnamed, 0)
    assert.equal(report.startedAt, null)
  })

  it('reads a bare <testsuite> root', () => {
    const report = parseJunit('<testsuite name="Solo"><testcase classname="a.B" name="one"/></testsuite>')
    assert.deepEqual(report.tests, [{ classname: 'a.B', name: 'one', status: 'pass', comment: null, durationMs: null }])
  })

  it('reads <testcase time> as the duration in ms (WI-158a)', () => {
    const report = parseJunit(`<testsuite name="T">
  <testcase classname="a" name="decimal" time="1.234"/>
  <testcase classname="a" name="words" time="abc"/>
  <testcase classname="a" name="negative" time="-2"/>
  <testcase classname="a" name="failed" time="3.2"><failure message="no"/></testcase>
  <testcase classname="a" name="skipped" time="0"><skipped/></testcase>
</testsuite>`)
    assert.deepEqual(
      report.tests.map((t) => [t.name, t.durationMs]),
      [
        ['decimal', 1234],
        ['words', null],
        ['negative', null],
        ['failed', 3200],
        ['skipped', 0],
      ],
    )
  })

  it('takes the nearest enclosing suite name when classname is missing or empty', () => {
    const report = parseJunit(`<testsuites>
  <testsuite name="Outer">
    <testcase name="no classname"/>
    <testcase classname="" name="empty classname"/>
    <testsuite><testcase name="in an unnamed nested suite"/></testsuite>
    <testsuite name="Inner"><testcase name="in a named nested suite"/></testsuite>
  </testsuite>
</testsuites>`)
    assert.deepEqual(
      report.tests.map((t) => [t.classname, t.name]),
      [
        ['Outer', 'no classname'],
        ['Outer', 'empty classname'],
        ['Outer', 'in an unnamed nested suite'],
        ['Inner', 'in a named nested suite'],
      ],
    )
  })

  it('maps <failure> with a message and body text to fail with type, message and text', () => {
    const report = parseJunit(`<testsuite name="S"><testcase classname="c" name="t">
  <failure message="expected &quot;a&quot; to equal &lt;b&gt;" type="AssertionError">
    at line 12
    at line 30
  </failure>
</testcase></testsuite>`)
    assert.equal(report.tests[0].status, 'fail')
    assert.equal(
      report.tests[0].comment,
      '[AssertionError] expected "a" to equal <b>\nat line 12\n    at line 30',
    )
  })

  it('maps <error> without a message to fail, named by its tag', () => {
    const report = parseJunit('<testsuite name="S"><testcase classname="c" name="t"><error>boom</error></testcase></testsuite>')
    assert.equal(report.tests[0].status, 'fail')
    assert.equal(report.tests[0].comment, '[error]\nboom')
  })

  it('maps <skipped> to skip, with its message or null', () => {
    const report = parseJunit(`<testsuite name="S">
  <testcase classname="c" name="with message"><skipped message="not on CI"/></testcase>
  <testcase classname="c" name="bare"><skipped/></testcase>
</testsuite>`)
    assert.deepEqual(
      report.tests.map((t) => [t.status, t.comment]),
      [
        ['skip', 'not on CI'],
        ['skip', null],
      ],
    )
  })

  it('cuts a failure comment to 4,000 characters', () => {
    const report = parseJunit(
      `<testsuite name="S"><testcase classname="c" name="t"><failure message="m">${'x'.repeat(10_000)}</failure></testcase></testsuite>`,
    )
    assert.equal(JUNIT_COMMENT_MAX, 4000)
    assert.equal(report.tests[0].comment?.length, 4000)
    assert.ok(report.tests[0].comment?.startsWith('[failure] m\nxxx'))
  })

  it('keeps the last of a duplicate classname + name and counts the earlier one', () => {
    const report = parseJunit(`<testsuite name="S">
  <testcase classname="c" name="flaky"><failure message="first try"/></testcase>
  <testcase classname="c" name="other"/>
  <testcase classname="c" name="flaky"/>
</testsuite>`)
    assert.equal(report.duplicates, 1)
    assert.deepEqual(
      report.tests.map((t) => [t.name, t.status]),
      [
        ['other', 'pass'],
        ['flaky', 'pass'],
      ],
    )
    // WI-158b (C2): the earlier run is a try of the last.
    assert.deepEqual(
      report.tests[1].tries?.map((t) => [t.status, t.comment]),
      [['fail', '[failure] first try']],
    )
    assert.equal(report.tests[0].tries, undefined)
  })

  it('a testcase three times is one test with two tries in report order (WI-158b)', () => {
    const report = parseJunit(`<testsuite name="S">
  <testcase classname="c" name="t" time="1"><failure message="one"/></testcase>
  <testcase classname="c" name="t" time="2"><error message="two"/></testcase>
  <testcase classname="c" name="t" time="0.5"/>
</testsuite>`)
    assert.equal(report.duplicates, 2)
    assert.equal(report.tests.length, 1)
    assert.equal(report.tests[0].status, 'pass')
    assert.equal(report.tests[0].durationMs, 500)
    assert.deepEqual(
      report.tests[0].tries?.map((t) => [t.status, t.comment, t.durationMs]),
      [
        ['fail', '[failure] one', 1000],
        ['fail', '[error] two', 2000],
      ],
    )
  })

  it('leaves out a testcase with no name and counts it', () => {
    const report = parseJunit('<testsuite name="S"><testcase classname="c"/><testcase classname="c" name="named"/></testsuite>')
    assert.equal(report.unnamed, 1)
    assert.deepEqual(report.tests.map((t) => t.name), ['named'])
  })

  it('reads a timestamp without an offset as UTC, and one with an offset as given', () => {
    const noOffset = parseJunit('<testsuites><testsuite name="S" timestamp="2026-10-28T09:15:00"><testcase name="t"/></testsuite></testsuites>')
    assert.equal(noOffset.startedAt?.toISOString(), '2026-10-28T09:15:00.000Z')
    const withOffset = parseJunit('<testsuite name="S" timestamp="2026-10-28T09:15:00+02:00"><testcase name="t"/></testsuite>')
    assert.equal(withOffset.startedAt?.toISOString(), '2026-10-28T07:15:00.000Z')
    const onRoot = parseJunit(
      '<testsuites timestamp="2026-01-02T03:04:05Z"><testsuite name="S" timestamp="2026-10-28T09:15:00"><testcase name="t"/></testsuite></testsuites>',
    )
    assert.equal(onRoot.startedAt?.toISOString(), '2026-01-02T03:04:05.000Z')
  })

  it('strips a UTF-8 byte order mark', () => {
    const report = parseJunit('﻿<?xml version="1.0"?><testsuite name="S"><testcase classname="c" name="t"/></testsuite>')
    assert.equal(report.tests.length, 1)
  })

  it('parses a document with a DOCTYPE and an entity, leaving the entity as text', () => {
    const report = parseJunit(`<?xml version="1.0"?>
<!DOCTYPE lolz [
  <!ENTITY lol "lol">
  <!ENTITY lol2 "&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;">
  <!ENTITY lol3 "&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;">
]>
<testsuite name="S"><testcase classname="c" name="&lol3;"><failure message="&lol3;">&lol3;</failure></testcase></testsuite>`)
    assert.equal(report.tests.length, 1)
    assert.equal(report.tests[0].name, '&lol3;')
    assert.equal(report.tests[0].comment, '[failure] &lol3;\n&lol3;')
  })

  it('refuses a document that is not XML', () => {
    parseError(() => parseJunit('this is not xml'), 'INVALID_REPORT')
    parseError(() => parseJunit('<testsuite><testcase name="t"></testsuite>'), 'INVALID_REPORT')
  })

  it('refuses a document with the wrong root', () => {
    parseError(() => parseJunit('<results><testcase name="t"/></results>'), 'INVALID_REPORT')
  })
})

describe('parseReport', () => {
  it('parses junit (WI-158b adds playwright, src/automation/playwright.spec.ts)', () => {
    assert.deepEqual(REPORT_FORMATS, ['junit', 'playwright'])
    assert.equal(parseReport('junit', '<testsuite name="S"><testcase name="t"/></testsuite>').tests.length, 1)
  })

  it('refuses an unknown format', () => {
    parseError(() => parseReport('xunit', '<testsuite/>'), 'UNSUPPORTED_FORMAT')
    parseError(() => parseReport('toString', '<testsuite/>'), 'UNSUPPORTED_FORMAT')
  })
})
