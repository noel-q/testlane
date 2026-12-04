/**
 * The PDF run report (WI-160, PDF export that matches Testiny's) against a real
 * database: the filter, the scope with the filter, the 5,000 case cap, a run of
 * another project, and a user without reports.view. Builds its own project and
 * removes it afterwards; writes data, so it runs only on a disposable database
 * (src/testing/disposable-db.ts).
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/report-print/run-report.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../../src/testing/disposable-db'
import { createId } from '../../src/utils/id'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

// One pool for both suites; closed once every test in the file has run.
after(async () => {
  await pool?.end()
})

describe('PDF run report on the database (WI-160)', { skip }, () => {
  let report: typeof import('../ReportService')
  const stamp = Date.now().toString(36)
  let projectId = ''
  let otherProjectId = ''
  let otherRunId = ''
  let folderA = ''
  let folderB = ''
  let runId = ''
  let bigRunId = ''
  let fieldId = ''
  let multiFieldId = ''
  const tester = createId()
  const outsider = createId()
  const noReports = createId()
  const noReportsRole = createId()
  /** test case id by key: c1..c6 */
  const cases: Record<string, string> = {}

  const q = async (sql: string, params: unknown[] = []) => (await pool!.query(sql, params))[0]

  async function pdf(body: Partial<Parameters<typeof report.generateExport>[0]>, actorId = SEED_ADMIN_ID): Promise<string> {
    const meta = await report.generateExport({
      actorId,
      projectId,
      entry: 'run',
      format: 'pdf',
      sections: ['summary'],
      scopeLabel: 'Spec run',
      fileStem: 'spec-run',
      runId,
      ...body,
    })
    return (await report.getExportArtifact(actorId, body.projectId ?? projectId, meta.id)).content
  }

  /** The case keys the Test case details table lists, in order. */
  function detailKeys(html: string): string[] {
    const part = html.slice(html.indexOf('Test case details ('))
    return [...part.matchAll(/class="id">(?:<a [^>]*>)?(RR[^<]*)</g)].map((m) => m[1]!)
  }

  before(async () => {
    report = await import('../ReportService')
    const { createProject } = await import('../ProjectService')
    projectId = (await createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug: `spec-rr-${stamp}`, name: `Spec RR ${stamp}` })).id
    otherProjectId = (await createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug: `spec-rr2-${stamp}`, name: `Spec RR2 ${stamp}` })).id
    const role = async (name: string) =>
      ((await q('SELECT id FROM role_definitions WHERE org_id = ? AND name = ? AND is_built_in = 1', [SEED_ORG_ID, name])) as { id: string }[])[0]!.id
    const viewer = await role('Viewer')
    await q(
      `INSERT INTO users (id, org_id, email, name, role_definition_id, is_active) VALUES
         (?, ?, ?, 'Spec Tester', ?, 1), (?, ?, ?, 'Spec Outsider', ?, 1), (?, ?, ?, 'Spec No Reports', ?, 1)`,
      [tester, SEED_ORG_ID, `spec-rr-t-${stamp}@example.test`, viewer, outsider, SEED_ORG_ID, `spec-rr-o-${stamp}@example.test`, viewer, noReports, SEED_ORG_ID, `spec-rr-n-${stamp}@example.test`, viewer],
    )
    await q(
      `INSERT INTO role_definitions (id, org_id, name, is_project_level, is_built_in, permissions, level) VALUES (?, ?, ?, 1, 0, ?, 6)`,
      [noReportsRole, SEED_ORG_ID, `Spec no reports ${stamp}`, JSON.stringify({ 'projects.view': true, 'testRuns.view': true, 'reports.view': false })],
    )
    await q('INSERT INTO project_roles (id, project_id, user_id, role_definition_id) VALUES (?, ?, ?, ?), (?, ?, ?, ?)', [
      createId(), projectId, tester, viewer, createId(), projectId, noReports, noReportsRole,
    ])

    folderA = createId()
    folderB = createId()
    await q('INSERT INTO folders (id, project_id, parent_id, name, position) VALUES (?, ?, NULL, ?, 0), (?, ?, ?, ?, 1)', [
      folderA, projectId, 'Spec Folder A', folderB, projectId, folderA, 'Spec Folder B',
    ])
    // Six cases: key, folder, priority, status, tester.
    const spec: [string, string, string, string, string | null][] = [
      ['c1', folderA, 'high', 'pass', tester],
      ['c2', folderA, 'high', 'fail', tester],
      ['c3', folderB, 'high', 'fail', SEED_ADMIN_ID],
      ['c4', folderB, 'low', 'blocked', tester],
      ['c5', folderA, 'medium', 'not_run', null],
      ['c6', folderB, 'high', 'skip', tester],
    ]
    runId = createId()
    await q('INSERT INTO test_runs (id, run_ref, project_id, title, description, created_by) VALUES (?, ?, ?, ?, ?, ?)', [
      runId, 'RUN-0001', projectId, 'Spec report run', 'Spec run description', SEED_ADMIN_ID,
    ])
    let i = 0
    for (const [key, folder, priority, status, by] of spec) {
      const id = createId()
      cases[key] = id
      await q('INSERT INTO test_cases (id, case_ref, project_id, folder_id, title, priority, position) VALUES (?, ?, ?, ?, ?, ?, ?)', [
        id, `RR-${key}`, projectId, folder, `Spec case ${key}`, priority, i,
      ])
      await q(
        `INSERT INTO test_run_cases (id, test_run_id, test_case_id, snapshot_case_ref, snapshot_title, snapshot_priority, snapshot_type, status, executed_by, executed_at, position)
         VALUES (?, ?, ?, ?, ?, ?, 'functional', ?, ?, ?, ?)`,
        [createId(), runId, id, `RR-${key}`, `Spec case ${key}`, priority, status, by, by ? new Date('2026-11-12T03:00:00Z') : null, i],
      )
      i += 1
    }
    // A custom field (single value) on c2 and c3, and a multi-select one.
    fieldId = createId()
    multiFieldId = createId()
    await q(`INSERT INTO custom_field_definitions (id, org_id, name, type) VALUES (?, ?, ?, 'text'), (?, ?, ?, 'multi_select')`, [
      fieldId, SEED_ORG_ID, `Spec Area ${stamp}`, multiFieldId, SEED_ORG_ID, `Spec Tags ${stamp}`,
    ])
    await q('INSERT INTO custom_field_project_assignments (id, field_id, project_id, active) VALUES (?, ?, ?, 1), (?, ?, ?, 1)', [
      createId(), fieldId, projectId, createId(), multiFieldId, projectId,
    ])
    await q('INSERT INTO case_custom_field_values (id, case_id, field_id, value_text) VALUES (?, ?, ?, ?), (?, ?, ?, ?)', [
      createId(), cases.c2, fieldId, 'Checkout', createId(), cases.c3, fieldId, 'Login',
    ])

    // A run of another project.
    otherRunId = createId()
    await q('INSERT INTO test_runs (id, run_ref, project_id, title) VALUES (?, ?, ?, ?)', [otherRunId, 'RUN-0001', otherProjectId, 'Other project run'])

    // 5,001 run cases in a second run of the spec's project.
    bigRunId = createId()
    await q('INSERT INTO test_runs (id, run_ref, project_id, title) VALUES (?, ?, ?, ?)', [bigRunId, 'RUN-0002', projectId, 'Spec big run'])
    const caseRows: unknown[][] = []
    const runRows: unknown[][] = []
    for (let n = 0; n < 5001; n += 1) {
      const id = createId()
      caseRows.push([id, `RB-${n}`, projectId, `Big case ${n}`, n + 10])
      runRows.push([createId(), bigRunId, id, `RB-${n}`, `Big case ${n}`, 'medium', 'functional', n])
    }
    for (let n = 0; n < caseRows.length; n += 1000) {
      await q('INSERT INTO test_cases (id, case_ref, project_id, title, position) VALUES ?', [caseRows.slice(n, n + 1000)])
      await q(
        'INSERT INTO test_run_cases (id, test_run_id, test_case_id, snapshot_case_ref, snapshot_title, snapshot_priority, snapshot_type, position) VALUES ?',
        [runRows.slice(n, n + 1000)],
      )
    }
  })

  after(async () => {
    for (const p of [projectId, otherProjectId].filter(Boolean)) {
      await q('DELETE FROM notifications WHERE project_id = ?', [p]).catch(() => undefined)
      await q('DELETE trc FROM test_run_cases trc JOIN test_runs r ON r.id = trc.test_run_id WHERE r.project_id = ?', [p])
      await q('DELETE FROM test_runs WHERE project_id = ?', [p])
      await q('DELETE v FROM case_custom_field_values v JOIN test_cases c ON c.id = v.case_id WHERE c.project_id = ?', [p])
      await q('DELETE FROM test_cases WHERE project_id = ?', [p])
      await q('DELETE FROM folders WHERE project_id = ?', [p])
      await q('DELETE FROM custom_field_project_assignments WHERE project_id = ?', [p])
      await q('DELETE FROM audit_log WHERE project_id = ?', [p])
      await q('DELETE FROM ref_counters WHERE project_id = ?', [p]).catch(() => undefined)
      await q('DELETE FROM project_roles WHERE project_id = ?', [p])
      await q('DELETE FROM projects WHERE id = ?', [p])
    }
    await q('DELETE FROM custom_field_definitions WHERE id IN (?)', [[fieldId, multiFieldId].filter(Boolean)])
    await q('DELETE FROM users WHERE id IN (?)', [[tester, outsider, noReports]])
    await q('DELETE FROM role_definitions WHERE id = ?', [noReportsRole])
  })

  it('with no options: the whole run, every case in the details, folder rows, the run description', async () => {
    const html = await pdf({})
    assert.deepEqual(detailKeys(html), ['RR-c1', 'RR-c2', 'RR-c5', 'RR-c3', 'RR-c4', 'RR-c6'])
    assert.ok(html.includes('Spec Folder A</td>'))
    assert.ok(html.includes('Spec Folder A / Spec Folder B</td>'))
    assert.ok(html.includes('Spec run description'))
    assert.ok(html.includes('5 of 6 test cases done'))
    assert.ok(html.includes('Test case details (6)'))
  })

  it('result ne pass lists only the cases not passed; the donut still counts the whole run', async () => {
    const html = await pdf({ reportOptions: { filter: [{ field: 'result', op: 'ne', value: 'pass' }] } })
    assert.ok(!detailKeys(html).includes('RR-c1'))
    assert.equal(detailKeys(html).length, 5)
    assert.ok(html.includes('5 of 6 test cases done'), 'the donut is the whole run')
    assert.ok(html.includes('Test case details (5)'))
  })

  it('two conditions combine with AND: priority eq high AND tested by eq the tester', async () => {
    const html = await pdf({
      reportOptions: {
        filter: [
          { field: 'priority', op: 'eq', value: 'high' },
          { field: 'testedBy', op: 'eq', value: tester },
        ],
      },
    })
    assert.deepEqual(detailKeys(html).sort(), ['RR-c1', 'RR-c2', 'RR-c6'])
  })

  it('a custom field condition, and folder eq (the folder itself, not its sub-folders)', async () => {
    const byField = await pdf({ reportOptions: { filter: [{ field: `customField:${fieldId}`, op: 'eq', value: 'Checkout' }] } })
    assert.deepEqual(detailKeys(byField), ['RR-c2'])
    const notField = await pdf({ reportOptions: { filter: [{ field: `customField:${fieldId}`, op: 'ne', value: 'Checkout' }] } })
    assert.equal(detailKeys(notField).length, 5)
    const byFolder = await pdf({ reportOptions: { filter: [{ field: 'folder', op: 'eq', value: folderA }] } })
    assert.deepEqual(detailKeys(byFolder), ['RR-c1', 'RR-c2', 'RR-c5'])
  })

  it('the scope (selected cases) applies with the filter inside it', async () => {
    const html = await pdf({
      caseIds: [cases.c1!, cases.c2!, cases.c4!],
      reportOptions: { filter: [{ field: 'result', op: 'ne', value: 'pass' }] },
    })
    assert.deepEqual(detailKeys(html), ['RR-c2', 'RR-c4'])
  })

  it('an unknown field, folder, user or custom field is 400 INVALID_INPUT', async () => {
    const dpFolder = ((await q('SELECT id FROM folders WHERE project_id <> ? LIMIT 1', [projectId])) as { id: string }[])[0]?.id ?? createId()
    const bad = [
      { field: 'nonsense', op: 'eq', value: 'x' },
      { field: 'folder', op: 'eq', value: dpFolder },
      { field: 'testedBy', op: 'eq', value: outsider },
      { field: `customField:${createId()}`, op: 'eq', value: 'x' },
      { field: `customField:${multiFieldId}`, op: 'eq', value: 'x' },
      { field: 'result', op: 'eq', value: 'maybe' },
    ]
    for (const cond of bad) {
      await assert.rejects(
        pdf({ reportOptions: { filter: [cond as never] } }),
        (err: unknown) => (err as { code?: string }).code === 'INVALID_INPUT',
        JSON.stringify(cond),
      )
    }
  })

  it('result history: exactly the newest 5 results of a case, newest first, from other non-archived runs', async () => {
    // Seven earlier runs with a result for c1 on consecutive days, plus a newer one archived (never listed).
    for (let n = 1; n <= 8; n += 1) {
      const id = createId()
      await q('INSERT INTO test_runs (id, run_ref, project_id, title, status) VALUES (?, ?, ?, ?, ?)', [
        id, `RUN-H${n}`, projectId, `History run ${n}`, n === 8 ? 'archived' : 'sealed',
      ])
      await q(
        `INSERT INTO test_run_cases (id, test_run_id, test_case_id, snapshot_case_ref, snapshot_title, snapshot_priority, snapshot_type, status, executed_by, executed_at, position)
         VALUES (?, ?, ?, 'RR-c1', 'Spec case c1', 'high', 'functional', ?, ?, ?, 0)`,
        [createId(), id, cases.c1, n % 2 ? 'pass' : 'fail', tester, new Date(Date.UTC(2026, 9, n, 12, 0, 0))],
      )
    }
    const { loadRunReportData } = await import('./run-report-data')
    const { resolveRunReportOptions } = await import('./types')
    const data = await loadRunReportData({
      projectId,
      actorId: SEED_ADMIN_ID,
      runId,
      options: resolveRunReportOptions({ details: { resultHistory: true } }),
      scopedCaseIds: [cases.c1!],
    })
    const history = data.cases[0]!.history
    assert.deepEqual(
      history.map((h) => h.runRef),
      ['RUN-H7', 'RUN-H6', 'RUN-H5', 'RUN-H4', 'RUN-H3'],
    )
    assert.equal(history[0]!.testedAt?.toISOString(), '2026-10-07T12:00:00.000Z')
    assert.equal(history[0]!.testedBy, 'Spec Tester')
  })

  it('a case renamed and re-keyed after the run still prints with the run snapshot ref and title', async () => {
    await q("UPDATE test_cases SET title = 'Renamed after the run', case_ref = 'XX-c2' WHERE id = ?", [cases.c2])
    const html = await pdf({ reportOptions: { auditTrail: true } })
    assert.ok(detailKeys(html).includes('RR-c2'), 'the snapshot key')
    assert.ok(html.includes('Spec case c2'), 'the snapshot title')
    assert.ok(!html.includes('Renamed after the run') && !html.includes('XX-c2'), 'no live value anywhere, audit trail included')
    const { loadRunReportData } = await import('./run-report-data')
    const { resolveRunReportOptions } = await import('./types')
    const data = await loadRunReportData({ projectId, actorId: SEED_ADMIN_ID, runId, options: resolveRunReportOptions({}), scopedCaseIds: [cases.c2!] })
    assert.equal(data.cases[0]!.caseRef, 'RR-c2')
    assert.equal(data.cases[0]!.title, 'Spec case c2')
  })

  it('a report over 5,000 case details is 422 REPORT_TOO_LARGE; without Test case details it succeeds', async () => {
    await assert.rejects(pdf({ runId: bigRunId }), (err: unknown) => {
      const e = err as { code?: string; message?: string }
      return (
        e.code === 'REPORT_TOO_LARGE' &&
        e.message === 'This report would list 5,001 test cases. Narrow the filter, or untick Test case details, to stay within 5,000.'
      )
    })
    const html = await pdf({ runId: bigRunId, reportOptions: { caseDetails: false } })
    assert.ok(html.includes('0 of 5001 test cases done'))
    assert.ok(!html.includes('Test case details ('))
  })

  it('a run of another project is 404 RUN_NOT_FOUND', async () => {
    await assert.rejects(pdf({ runId: otherRunId }), (err: unknown) => (err as { code?: string }).code === 'RUN_NOT_FOUND')
  })

  it('a user without reports.view is refused (403), as is a non-member', async () => {
    for (const actor of [noReports, outsider]) {
      await assert.rejects(pdf({}, actor), (err: unknown) => (err as Error).name === 'InsufficientPermissionsError')
    }
  })
})

describe('PDF plan report on the database (WI-160)', { skip }, () => {
  let report: typeof import('../ReportService')
  const stamp = `${Date.now().toString(36)}p`
  let projectId = ''
  const plan = createId()
  const otherPlan = createId()
  const recycledPlan = createId()
  const bigPlan = createId()
  const runs: Record<string, string> = {}

  const q = async (sql: string, params: unknown[] = []) => (await pool!.query(sql, params))[0]

  async function addRun(key: string, planId: string, status: string, createdAt: string, cases: number) {
    const id = createId()
    runs[key] = id
    await q('INSERT INTO test_runs (id, run_ref, project_id, test_plan_id, title, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)', [
      id, `RUN-${key}`, projectId, planId, `Plan run ${key}`, status, createdAt,
    ])
    const caseRows: unknown[][] = []
    const runRows: unknown[][] = []
    for (let n = 0; n < cases; n++) {
      const caseId = createId()
      caseRows.push([caseId, `RP${key}-${n}`, projectId, `Plan case ${key} ${n}`, n])
      runRows.push([createId(), id, caseId, `RP${key}-${n}`, `Plan case ${key} ${n}`, 'medium', 'functional', n % 2 ? 'pass' : 'fail', n])
    }
    for (let n = 0; n < caseRows.length; n += 1000) {
      await q('INSERT INTO test_cases (id, case_ref, project_id, title, position) VALUES ?', [caseRows.slice(n, n + 1000)])
      await q(
        'INSERT INTO test_run_cases (id, test_run_id, test_case_id, snapshot_case_ref, snapshot_title, snapshot_priority, snapshot_type, status, position) VALUES ?',
        [runRows.slice(n, n + 1000)],
      )
    }
  }

  async function planPdf(body: Partial<Parameters<typeof report.generateExport>[0]>): Promise<string> {
    const meta = await report.generateExport({
      actorId: SEED_ADMIN_ID,
      projectId,
      entry: 'plan',
      format: 'pdf',
      sections: ['summary'],
      scopeLabel: 'Spec plan',
      fileStem: 'spec-plan',
      planId: plan,
      runIds: [runs.A!, runs.B!],
      ...body,
    })
    return (await report.getExportArtifact(SEED_ADMIN_ID, projectId, meta.id)).content
  }

  const code = (c: string) => (err: unknown) => (err as { code?: string }).code === c

  before(async () => {
    report = await import('../ReportService')
    const { createProject } = await import('../ProjectService')
    projectId = (await createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug: `spec-rp-${stamp}`, name: `Spec RP ${stamp}` })).id
    await q(
      `INSERT INTO test_plans (id, plan_ref, project_id, title, description, created_by, recycled_at) VALUES
         (?, 'PLAN-001', ?, 'Spec plan', 'Spec plan description', ?, NULL), (?, 'PLAN-002', ?, 'Other plan', NULL, ?, NULL),
         (?, 'PLAN-003', ?, 'Recycled plan', NULL, ?, NOW()), (?, 'PLAN-004', ?, 'Big plan', NULL, ?, NULL)`,
      [plan, projectId, SEED_ADMIN_ID, otherPlan, projectId, SEED_ADMIN_ID, recycledPlan, projectId, SEED_ADMIN_ID, bigPlan, projectId, SEED_ADMIN_ID],
    )
    await addRun('C', plan, 'active', '2026-11-05 09:00:00', 2) // newest of the plan, not chosen
    await addRun('A', plan, 'active', '2026-11-03 09:00:00', 3)
    await addRun('B', plan, 'sealed', '2026-11-01 09:00:00', 2)
    await addRun('X', plan, 'archived', '2026-11-02 09:00:00', 1)
    await addRun('O', otherPlan, 'active', '2026-11-02 09:00:00', 1)
    await addRun('R', recycledPlan, 'active', '2026-11-02 09:00:00', 1)
    await addRun('E', bigPlan, 'active', '2026-11-02 09:00:00', 2501)
    await addRun('F', bigPlan, 'active', '2026-11-03 09:00:00', 2501)
  })

  after(async () => {
    if (!projectId) return
    await q('DELETE FROM notifications WHERE project_id = ?', [projectId]).catch(() => undefined)
    await q('DELETE trc FROM test_run_cases trc JOIN test_runs r ON r.id = trc.test_run_id WHERE r.project_id = ?', [projectId])
    await q('DELETE FROM test_runs WHERE project_id = ?', [projectId])
    await q('DELETE FROM test_plans WHERE project_id = ?', [projectId])
    await q('DELETE FROM test_cases WHERE project_id = ?', [projectId])
    await q('DELETE FROM audit_log WHERE project_id = ?', [projectId])
    await q('DELETE FROM ref_counters WHERE project_id = ?', [projectId]).catch(() => undefined)
    await q('DELETE FROM project_roles WHERE project_id = ?', [projectId])
    await q('DELETE FROM projects WHERE id = ?', [projectId])
  })

  it('two of the plan runs: the plan page lists 2, then a section per run, oldest first', async () => {
    const html = await planPdf({})
    assert.ok(html.includes('Test runs in this test plan (2)'))
    assert.ok(html.includes('Spec plan description'))
    assert.equal((html.match(/<section class="run-section">/g) ?? []).length, 2)
    const b = html.indexOf('Test run Plan run B (RUN-B)')
    const a = html.indexOf('Test run Plan run A (RUN-A)')
    assert.ok(b > 0 && a > b, 'RUN-B (older) before RUN-A')
    assert.ok(!html.includes('Plan run C'), 'an unchosen run is not printed')
  })

  it('a results filter applies inside every run section', async () => {
    const html = await planPdf({ reportOptions: { filter: [{ field: 'result', op: 'eq', value: 'fail' }] } })
    // A has cases 0 and 2 failed; B has case 0 failed.
    const counts = [...html.matchAll(/Test case details \((\d+)\)/g)].map((m) => Number(m[1]))
    assert.deepEqual(counts, [1, 2])
  })

  it('a run of another plan, an archived run, a recycled plan and CSV are refused', async () => {
    await assert.rejects(planPdf({ runIds: [runs.A!, runs.O!] }), code('INVALID_INPUT'))
    await assert.rejects(planPdf({ runIds: [runs.A!, runs.X!] }), code('INVALID_INPUT'))
    await assert.rejects(planPdf({ planId: recycledPlan, runIds: [runs.R!] }), code('PLAN_NOT_FOUND'))
    await assert.rejects(planPdf({ format: 'csv' }), code('INVALID_INPUT'))
  })

  it('over 5,000 case details across the chosen runs is 422 REPORT_TOO_LARGE', async () => {
    await assert.rejects(planPdf({ planId: bigPlan, runIds: [runs.E!, runs.F!] }), (err: unknown) => {
      const e = err as { code?: string; message?: string }
      return (
        e.code === 'REPORT_TOO_LARGE' &&
        e.message === 'This report would list 5,002 test cases across the chosen runs. Narrow the filter, or untick Test case details, to stay within 5,000.'
      )
    })
    const one = await planPdf({ planId: bigPlan, runIds: [runs.E!] })
    assert.ok(one.includes('Test case details (2501)'))
  })
})
