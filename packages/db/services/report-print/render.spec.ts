/**
 * The PDF report's print document (WI-160): pure, no database.
 * Run from packages/db: pnpm test:report-print
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { formatDateTime, htmlEscape, renderPlanReport, renderRunReport, renderSummaryReport, resolveTimeZone } from './render'
import {
  DEFAULT_PLAN_REPORT_OPTIONS,
  DEFAULT_RUN_REPORT_OPTIONS,
  resolveRunReportOptions,
  type PartialRunReportOptions,
  type ReportCase,
  type RunReportData,
} from './types'

const BASE = 'https://testlane.example.test'
const ctx = { timeZone: 'UTC', baseUrl: BASE }

function kase(over: Partial<ReportCase> & Pick<ReportCase, 'caseRef' | 'status'>): ReportCase {
  return {
    testRunCaseId: `trc-${over.caseRef}`,
    testCaseId: `tc-${over.caseRef}`,
    title: `Title of ${over.caseRef}`,
    testedBy: over.status === 'not_run' ? '' : 'Ada Tester',
    testedAt: over.status === 'not_run' ? null : new Date('2026-11-10T12:00:00Z'),
    folderId: 'f-login',
    defects: [],
    requirements: [],
    comments: [],
    resultAttachments: [],
    content: null,
    history: [],
    fields: [],
    caseAttachments: [],
    ...over,
  }
}

function data(over: Partial<RunReportData> = {}): RunReportData {
  return {
    orgName: 'Acme QA Org',
    projectName: 'Payments',
    projectKey: 'PAY',
    generatedAt: new Date('2026-11-12T19:57:00Z'),
    generatedBy: 'Rhea Reporter',
    run: {
      id: 'run-1',
      runRef: 'RUN-0007',
      title: 'Sprint 45 regression',
      description: 'Run description line one\nline two',
      status: 'active',
      createdAt: new Date('2026-11-01T09:00:00Z'),
      createdBy: 'Cara Creator',
      closedAt: null,
    },
    counts: { total: 10, passed: 4, failed: 2, blocked: 0, skipped: 1, notRun: 3 },
    cases: [
      kase({
        caseRef: 'TC-1',
        status: 'pass',
        requirements: [{ requirementId: 'r1', ref: 'REQ-1', title: 'Login works', status: 'approved', externalUrl: null }],
        comments: [{ text: 'Passed comment', author: 'Ada Tester', at: new Date('2026-11-10T12:00:00Z') }],
      }),
      kase({
        caseRef: 'TC-2',
        status: 'fail',
        folderId: 'f-pay',
        defects: [
          {
            defectId: 'd1',
            ref: 'DEF-9',
            title: 'Card declined wrongly',
            status: 'open',
            externalUrl: null,
            reporter: 'Ada Tester',
            linkedAt: new Date('2026-11-10T12:05:00Z'),
          },
        ],
        comments: [{ text: 'Fails on step 2', author: 'Ada Tester', at: new Date('2026-11-10T12:06:00Z') }],
        resultAttachments: ['screenshot-fail.png'],
        content: {
          template: 'steps',
          preconditions: 'A saved card',
          stepsText: null,
          expectedResultText: null,
          steps: [{ action: 'Open checkout', expectedResult: 'Checkout opens', result: 'fail' }],
        },
        history: [{ runRef: 'RUN-0005', status: 'pass', testedBy: 'Bo Older', testedAt: new Date('2026-10-01T10:00:00Z') }],
        fields: [{ label: 'Priority', value: 'High' }],
        caseAttachments: ['spec.pdf'],
      }),
      kase({ caseRef: 'TC-3', status: 'not_run' }),
    ],
    folderPaths: new Map([
      ['f-login', ['Authentication', 'Login']],
      ['f-pay', ['Payments']],
    ]),
    audit: [{ at: new Date('2026-11-10T12:00:00Z'), by: 'Ada Tester', caseRef: 'TC-1', from: 'Not run', to: 'Passed', event: 'result' }],
    ...over,
  }
}

function render(opts: PartialRunReportOptions = {}, d: RunReportData = data()): string {
  return renderRunReport(d, resolveRunReportOptions(opts), ctx)
}

/** Positions of the markers, in order; fails when one is missing. */
function order(html: string, markers: string[]): number[] {
  return markers.map((m) => {
    const at = html.indexOf(m)
    assert.ok(at >= 0, `missing: ${m}`)
    return at
  })
}

describe('run report document (WI-160)', () => {
  it('prints the parts in Testiny order with the default options', () => {
    const html = render()
    const at = order(html.slice(html.indexOf('<body>')), [
      'class="cover"',
      'Acme QA Org',
      'cover-kicker">Report',
      'cover-kind">Test run',
      'Sprint 45 regression (RUN-0007)',
      'Report created',
      'Rhea Reporter',
      'Test run created',
      'Cara Creator',
      'Report by',
      'class="doc-hd"',
      'Report by Testlane',
      'Test run status: <b>Active</b>',
      'Run description line one',
      'COMPLETE</text>',
      '7 of 10 test cases done',
      'class="lg"',
      'Linked defects (1)',
      'Linked requirements (1)',
      'Test cases having no linked requirements (2)',
      'Summary of not passed tests (2)',
      'Test case details (3)',
    ])
    assert.deepEqual([...at].sort((a, b) => a - b), at, 'parts are in order')
    assert.ok(!html.includes('Audit trail for this run'), 'audit trail is off by default')
    assert.match(html, /<title>Testlane test run report &#39;Sprint 45 regression \(RUN-0007\) - Payments&#39;<\/title>/)
    assert.match(html, /@page\{margin:1\.1cm\}/)
    assert.match(html, /break-after:page/)
  })

  it('donut and legend: % complete over the whole run, "-" for a zero count', () => {
    const html = render()
    assert.match(html, />70%<\/text>/)
    // Blocked is 0: its legend row shows "-".
    assert.match(html, /0%<\/span><\/td><td><svg[^]*?<\/svg><\/td><td>-<\/td><td>Blocked<\/td>/)
    assert.match(html, /<td>2<\/td><td>Failed<\/td>/)
  })

  it('each content and table option shows or hides its part', () => {
    const cases: [PartialRunReportOptions, string][] = [
      [{ runDescription: false }, 'Run description line one'],
      [{ notPassedSummary: false }, 'Summary of not passed tests'],
      [{ requirementsSummary: false }, 'Linked requirements ('],
      [{ defectsSummary: false }, 'Linked defects ('],
      [{ casesWithoutRequirements: false }, 'Test cases having no linked requirements'],
      [{ caseDetails: false }, 'Test case details ('],
    ]
    for (const [opts, marker] of cases) {
      assert.ok(render().includes(marker), `default shows ${marker}`)
      assert.ok(!render(opts).includes(marker), `${JSON.stringify(opts)} hides ${marker}`)
    }
    assert.ok(!render().includes('Extra words for the header'))
    assert.ok(render({ additionalDescription: 'Extra words for the header' }).includes('Extra words for the header'))
    assert.ok(render({ auditTrail: true }).includes('Audit trail for this run'))
  })

  it('each details option shows or hides its sub-table', () => {
    const on = (details: PartialRunReportOptions['details']) => render({ details })
    // Defaults on: comments, linked requirements, linked defects; off: history, content, fields, case attachments.
    assert.ok(on({}).includes('Fails on step 2'))
    assert.ok(!on({ resultCommentsAndAttachments: false }).includes('Fails on step 2'))
    assert.ok(on({}).includes('screenshot-fail.png'))
    assert.ok(!on({ resultCommentsAndAttachments: false }).includes('screenshot-fail.png'))
    assert.ok(on({}).includes('sub-t">Requirements'))
    assert.ok(!on({ linkedRequirements: false }).includes('sub-t">Requirements'))
    assert.ok(on({}).includes('sub-t">Defects'))
    assert.ok(!on({ linkedDefects: false }).includes('sub-t">Defects'))
    assert.ok(!on({}).includes('Result history'))
    assert.ok(on({ resultHistory: true }).includes('Result history'))
    assert.ok(on({ resultHistory: true }).includes('RUN-0005'))
    assert.ok(!on({}).includes('Open checkout'))
    assert.ok(on({ caseContent: true }).includes('Open checkout'))
    assert.ok(on({ caseContent: true }).includes('A saved card'))
    assert.ok(!on({}).includes('sub-t">Fields'))
    assert.ok(on({ additionalFields: ['priority'] }).includes('sub-t">Fields'))
    assert.ok(!on({}).includes('spec.pdf'))
    assert.ok(on({ caseAttachments: true }).includes('spec.pdf'))
    // Include details also for passed tests: TC-1's comment is a passed case's detail.
    assert.ok(on({}).includes('Passed comment'))
    assert.ok(!on({ includePassed: false }).includes('Passed comment'))
    assert.ok(on({ includePassed: false }).includes('Fails on step 2'), 'not passed cases keep their details')
  })

  it('folder rows group the cases, and go when Test case folders is off', () => {
    const d = data({
      cases: [
        kase({ caseRef: 'TC-1', status: 'pass' }),
        kase({ caseRef: 'TC-2', status: 'fail', folderId: 'f-pay' }),
        kase({ caseRef: 'TC-3', status: 'pass' }),
      ],
    })
    const html = render({}, d)
    const details = html.slice(html.indexOf('Test case details ('))
    const at = order(details, ['Authentication / Login</td>', '>TC-1<', '>TC-3<', 'Payments</td>', '>TC-2<'])
    assert.deepEqual([...at].sort((a, b) => a - b), at)
    assert.equal((details.match(/class="folder"/g) ?? []).length, 2)
    assert.ok(!render({ details: { folders: false } }, d).includes('class="folder"'))
  })

  it('escapes HTML from the database, text and attributes', () => {
    const d = data({
      cases: [kase({ caseRef: 'TC-1', status: 'fail', title: '<img src=x onerror=alert(1)>' })],
      run: { ...data().run, title: '"><script>alert(1)</script>' },
    })
    const html = render({}, d)
    assert.ok(!html.includes('<img src=x'))
    assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'))
    assert.ok(!html.includes('<script>'))
    assert.equal(htmlEscape(`&<>"'`), '&amp;&lt;&gt;&quot;&#39;')
  })

  it('only http and https URLs become links; a javascript: requirement URL is plain text', () => {
    const d = data({
      cases: [
        kase({
          caseRef: 'TC-1',
          status: 'fail',
          requirements: [{ requirementId: 'r9', ref: 'REQ-9', title: 'Bad', status: 'draft', externalUrl: 'javascript:alert(1)' }],
          defects: [
            { defectId: null, ref: 'JIRA-1', title: 'In Jira', status: '', externalUrl: 'https://jira.example.test/browse/JIRA-1', reporter: '', linkedAt: null },
          ],
        }),
      ],
    })
    const html = render({}, d)
    assert.ok(!/href="javascript:/i.test(html))
    assert.ok(html.includes('>REQ-9<'), 'the requirement still prints')
    assert.ok(html.includes('href="https://jira.example.test/browse/JIRA-1"'))
    assert.ok(html.includes(`href="${BASE}/PAY/testruns/tr/RUN-0007/tc/1"`))
  })

  it('Links are clickable off prints no <a>', () => {
    assert.ok(render().includes('<a '))
    assert.ok(!render({ linksClickable: false }).includes('<a '))
  })

  it('dates print in the viewer time zone, across midnight', () => {
    const at = new Date('2026-11-12T03:00:00Z')
    assert.equal(formatDateTime(at, 'America/New_York'), '11/11/2026, 10:00 PM')
    assert.equal(formatDateTime(at, 'UTC'), '11/12/2026, 3:00 AM')
    const d = data({ cases: [kase({ caseRef: 'TC-1', status: 'fail', testedAt: at })] })
    const ny = renderRunReport(d, DEFAULT_RUN_REPORT_OPTIONS, { ...ctx, timeZone: 'America/New_York' })
    assert.ok(ny.includes('11/11/2026, 10:00 PM'))
    assert.equal(resolveTimeZone('Not/AZone'), 'UTC')
    assert.equal(resolveTimeZone(undefined), 'UTC')
  })

  it('loads no external file: no src=, no <link>, no <script>, every href a body link', () => {
    const html = render({ auditTrail: true, details: { caseContent: true, resultHistory: true, caseAttachments: true } })
    assert.ok(!/\ssrc=/i.test(html))
    assert.ok(!/<link\b/i.test(html))
    assert.ok(!/<script\b/i.test(html))
    assert.ok(!/@import|url\(/i.test(html))
    const head = html.slice(0, html.indexOf('<body>'))
    assert.ok(!head.includes('href='))
  })

  it('empty tables print Testiny lines', () => {
    const html = render({}, data({ cases: [kase({ caseRef: 'TC-1', status: 'pass' })] }))
    assert.ok(html.includes('No defects linked to test cases.'))
    assert.ok(render({}, data({ cases: [] })).includes('No requirements linked to test cases.'))
  })

  it('a Closed run says so in the status box', () => {
    const html = render({}, data({ run: { ...data().run, status: 'sealed' } }))
    assert.ok(html.includes('Test run status: <b>Closed</b>'))
  })
})

describe('dashboard and reports PDF (WI-160)', () => {
  it('keeps the run summary table inside the same frame, with no prototype line', () => {
    const html = renderSummaryReport(
      {
        orgName: 'Acme QA Org',
        projectName: 'Payments',
        scopeLabel: 'Whole project',
        generatedAt: new Date('2026-11-12T10:00:00Z'),
        generatedBy: 'Rhea Reporter',
        table: { title: 'Project run summary', headers: ['Run', 'Name'], rows: [['RUN-0001', '<b>x</b>']] },
      },
      ctx,
    )
    order(html, ['class="cover"', 'Project test runs', 'class="doc-hd"', 'Project run summary (1)', 'RUN-0001'])
    assert.ok(!/prototype/i.test(html))
    assert.ok(html.includes('&lt;b&gt;x&lt;/b&gt;'))
  })
})

describe('plan report document (WI-160)', () => {
  const older = data({
    run: { ...data().run, id: 'run-a', runRef: 'RUN-0001', title: 'Older run', status: 'sealed', closedAt: new Date('2026-11-03T10:00:00Z'), createdAt: new Date('2026-11-01T09:00:00Z') },
  })
  const newer = data({
    run: { ...data().run, id: 'run-b', runRef: 'RUN-0003', title: 'Newer run', description: 'Newer run description', createdAt: new Date('2026-11-05T09:00:00Z') },
    counts: { total: 3, passed: 1, failed: 1, blocked: 0, skipped: 0, notRun: 1 },
  })
  const plan = {
    orgName: 'Acme QA Org',
    projectName: 'Payments',
    projectKey: 'PAY',
    generatedAt: new Date('2026-11-12T19:57:00Z'),
    generatedBy: 'Rhea Reporter',
    plan: {
      id: 'p1',
      planRef: 'PLAN-001',
      title: 'Release <1.0> plan',
      description: 'Plan description text',
      createdAt: new Date('2026-10-01T09:00:00Z'),
      createdBy: 'Cara Creator',
    },
    runs: [older, newer],
  }

  it('prints the plan cover, the runs table, then one section per run on its own page, oldest first', () => {
    const html = renderPlanReport(plan, DEFAULT_PLAN_REPORT_OPTIONS, ctx)
    const body = html.slice(html.indexOf('<body>'))
    const at = order(body, [
      'class="cover"',
      'cover-kind">Test plan',
      'Release &lt;1.0&gt; plan (PLAN-001)',
      'Test plan created',
      'Cara Creator',
      'class="doc-hd"',
      'Plan description text',
      'Test runs in this test plan (2)',
      'class="run-section"',
      'Test run Older run (RUN-0001)',
      'Test run Newer run (RUN-0003)',
      'Newer run description',
    ])
    assert.deepEqual([...at].sort((a, b) => a - b), at)
    assert.equal((html.match(/<section class="run-section">/g) ?? []).length, 2)
    assert.match(html, /\.run-section\{break-before:page/)
    assert.match(html, /<th>ID<\/th><th>Title<\/th><th>Result count<\/th><th>Results<\/th><th>Created at<\/th><th>Closed at<\/th>/)
    // The closed run shows its closed date; the active one none.
    assert.ok(html.includes('11/03/2026, 10:00 AM'))
    assert.equal((html.match(/<svg class="bar"/g) ?? []).length, 2)
    assert.ok(!html.includes('<1.0>'), 'the plan title is escaped')
  })

  it('Test plan description and Additional description follow their options', () => {
    const off = renderPlanReport(plan, { ...DEFAULT_PLAN_REPORT_OPTIONS, planDescription: false }, ctx)
    assert.ok(!off.includes('Plan description text'))
    const add = renderPlanReport(plan, { ...DEFAULT_PLAN_REPORT_OPTIONS, additionalDescription: 'Plan extra words' }, ctx)
    assert.equal((add.match(/Plan extra words/g) ?? []).length, 1, 'printed once, on the plan page, not per run')
  })
})
