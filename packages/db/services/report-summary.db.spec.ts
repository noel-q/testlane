/**
 * WI-133 (Reports half): the Reports summary and drill-down counted on the server. On a small project built here:
 * each KPI, a plan scope, a run scope, rangeRuns, a run over 5,000 cases, a deleted case's snapshot title, an unlinked
 * defect not counted, an archived run left out, requirements coverage, failures by top-level folder, drill-down paging
 * and filters, a non-member refused, a plan or run of another project refused (404), and the share snapshot equal to
 * the summary. Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts).
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/report-summary.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createId } from '../src/utils/id'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

after(async () => {
  await pool?.end()
})

const BIG = 5_001
const T0 = Date.UTC(2026, 0, 1, 10, 0, 0)
const H = 3_600_000

describe('report summary and drill-down (WI-133)', { skip }, () => {
  let svc: typeof import('./ReportSummaryService')
  let report: typeof import('./ReportService')
  let InsufficientPermissionsError: typeof import('../src/rbac/assert-min-role').InsufficientPermissionsError
  const stamp = Date.now().toString(36)
  const ref = (p: string) => `${p}${stamp}`.slice(0, 20)
  let projectId = ''
  let otherProjectId = ''
  const outsider = createId()
  const f = { A: createId(), A1: createId(), B: createId() }
  const c = { c1: createId(), c2: createId(), c3: createId(), c4: createId(), c5: createId(), c6: createId() }
  const big: string[] = Array.from({ length: BIG }, () => createId())
  const planId = createId()
  const otherPlanId = createId()
  const r = { run1: createId(), run2: createId(), run3: createId(), run4: createId(), run5: createId(), other: createId() }
  const rc: Record<string, string> = {}
  const defectId = createId()
  const req = { r0: createId(), r1: createId(), r2: createId(), r3: createId(), r4: createId() }

  async function insertRows(table: string, cols: string[], rows: unknown[][]): Promise<void> {
    for (let i = 0; i < rows.length; i += 1000) {
      const part = rows.slice(i, i + 1000)
      await pool!.query(`INSERT INTO ${table} (${cols.join(', ')}) VALUES ?`, [part])
    }
  }

  before(async () => {
    svc = await import('./ReportSummaryService')
    report = await import('./ReportService')
    ;({ InsufficientPermissionsError } = await import('../src/rbac/assert-min-role'))
    const [roles] = (await pool!.query('SELECT id, name FROM role_definitions WHERE org_id = ? AND is_built_in = 1', [
      SEED_ORG_ID,
    ])) as unknown as [Array<{ id: string; name: string }>]
    const viewerRole = roles.find((x) => x.name === 'Viewer')!.id

    const { createProject } = await import('./ProjectService')
    projectId = (await createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug: `spec-rs-${stamp}`, name: `Spec RS ${stamp}` })).id
    otherProjectId = (await createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug: `spec-rs-o-${stamp}`, name: `Spec RS other ${stamp}` })).id
    await pool!.query('INSERT INTO users (id, org_id, email, name, role_definition_id, is_active) VALUES (?, ?, ?, ?, ?, 1)', [
      outsider,
      SEED_ORG_ID,
      `spec-rs-outsider-${stamp}@example.test`,
      'Spec RS outsider',
      viewerRole,
    ])

    await insertRows('folders', ['id', 'project_id', 'parent_id', 'name', 'position'], [
      [f.A, projectId, null, 'Module A', 0],
      [f.A1, projectId, f.A, 'Module A1', 0],
      [f.B, projectId, null, 'Module B', 1],
    ])
    const caseRow = (id: string, key: string, folder: string | null, archived = 0) => [id, ref(key), projectId, folder, `Case ${key}`, archived]
    await insertRows('test_cases', ['id', 'case_ref', 'project_id', 'folder_id', 'title', 'is_archived'], [
      caseRow(c.c1, 'C1-', f.A1),
      caseRow(c.c2, 'C2-', f.A),
      caseRow(c.c3, 'C3-', f.B),
      caseRow(c.c4, 'C4-', null),
      caseRow(c.c5, 'C5-', f.A1, 1),
      caseRow(c.c6, 'C6-', f.B),
      ...big.map((id, i) => [id, `B-${i}-${stamp}`.slice(0, 20), projectId, f.B, `Big ${i}`, 0]),
    ])
    await insertRows('test_plans', ['id', 'plan_ref', 'project_id', 'title'], [
      [planId, ref('TP-RS-'), projectId, 'Spec RS plan'],
      [otherPlanId, ref('TP-RSO-'), otherProjectId, 'Spec RS other plan'],
    ])
    const run = (id: string, key: string, hours: number, plan: string | null, status = 'active', project = projectId) => [
      id,
      ref(key),
      project,
      plan,
      `Run ${key}`,
      status,
      new Date(T0 + hours * H),
    ]
    await insertRows('test_runs', ['id', 'run_ref', 'project_id', 'test_plan_id', 'title', 'status', 'created_at'], [
      run(r.run1, 'R1-', 0, planId),
      run(r.run2, 'R2-', 1, planId, 'sealed'),
      run(r.run3, 'R3-', 2, null),
      run(r.run4, 'R4-', 3, null, 'archived'),
      run(r.run5, 'R5-', 4, null),
      run(r.other, 'RO-', 0, otherPlanId, 'active', otherProjectId),
    ])

    const runCases: unknown[][] = []
    const add = (runId: string, caseId: string, status: string, position: number) => {
      const id = createId()
      rc[`${runId}:${caseId}`] = id
      runCases.push([id, runId, caseId, `SNAP-${position}`, `Snapshot ${caseId === c.c6 ? 'C6' : position}`, 'medium', 'functional', status, position, status === 'not_run' ? null : SEED_ADMIN_ID])
    }
    add(r.run1, c.c1, 'pass', 0)
    add(r.run1, c.c2, 'fail', 1)
    add(r.run1, c.c3, 'not_run', 2)
    add(r.run1, c.c4, 'blocked', 3)
    add(r.run1, c.c6, 'fail', 4)
    add(r.run2, c.c1, 'fail', 0)
    add(r.run2, c.c2, 'fail', 1)
    add(r.run2, c.c3, 'pass', 2)
    add(r.run2, c.c5, 'skip', 3)
    add(r.run3, c.c1, 'pass', 0)
    add(r.run3, c.c2, 'not_run', 1)
    add(r.run3, c.c4, 'fail', 2)
    add(r.run4, c.c1, 'fail', 0)
    add(r.run4, c.c2, 'fail', 1)
    big.forEach((id, i) => add(r.run5, id, i < 300 ? 'fail' : i < 800 ? 'pass' : i < 1001 ? 'blocked' : 'not_run', i))
    await insertRows(
      'test_run_cases',
      ['id', 'test_run_id', 'test_case_id', 'snapshot_case_ref', 'snapshot_title', 'snapshot_priority', 'snapshot_type', 'status', 'position', 'executed_by'],
      runCases,
    )

    // Events: 'created' ones never count; results on three UTC dates (one just after midnight UTC).
    const ev = (runId: string, caseId: string, event: string, at: number) => [createId(), rc[`${runId}:${caseId}`], event, event === 'created' ? null : 'pass', new Date(at)]
    await insertRows('run_case_events', ['id', 'test_run_case_id', 'event', 'to_status', 'at'], [
      ev(r.run1, c.c1, 'created', T0),
      ev(r.run1, c.c2, 'created', T0),
      ev(r.run1, c.c1, 'result', T0 + 0.5 * H),
      ev(r.run1, c.c2, 'result', T0 + 1 * H),
      ev(r.run1, c.c6, 'result', Date.UTC(2026, 0, 2, 0, 30)),
      ev(r.run2, c.c1, 'result', Date.UTC(2026, 0, 2, 12, 0)),
      ev(r.run2, c.c3, 'result', Date.UTC(2026, 0, 2, 13, 0)),
      ev(r.run3, c.c4, 'result', Date.UTC(2026, 0, 3, 23, 59, 59)),
      ev(r.run4, c.c1, 'result', Date.UTC(2026, 0, 4, 9, 0)),
      ev(r.run5, big[0]!, 'result', T0 + 5 * H),
    ])

    await insertRows('defects', ['id', 'defect_ref', 'project_id', 'title', 'external_key'], [[defectId, ref('DEF-'), projectId, 'Spec defect', 'JIRA-9']])
    await insertRows('run_defect_links', ['id', 'test_run_case_id', 'defect_ref', 'defect_id', 'unlinked_at'], [
      [createId(), rc[`${r.run1}:${c.c2}`], ref('DEF-'), defectId, null],
      [createId(), rc[`${r.run2}:${c.c2}`], 'EXT-1', null, null],
      // BUG-185: an unlinked defect never counts.
      [createId(), rc[`${r.run1}:${c.c6}`], 'EXT-GONE', null, new Date(T0)],
      // On a Not run result: not an executed result, so not counted.
      [createId(), rc[`${r.run3}:${c.c2}`], 'EXT-NR', null, null],
      // In the archived run.
      [createId(), rc[`${r.run4}:${c.c1}`], 'EXT-ARCH', null, null],
    ])

    await insertRows('requirements', ['id', 'requirement_ref', 'project_id', 'title', 'external_key'], [
      [req.r0, 'REQ-0', projectId, 'Not run requirement', 'RQ-0'],
      [req.r1, 'REQ-1', projectId, 'Failing requirement', 'RQ-1'],
      [req.r2, 'REQ-2', projectId, 'Passing requirement', 'RQ-2'],
      [req.r3, 'REQ-3', projectId, 'Uncovered requirement', 'RQ-3'],
      [req.r4, 'REQ-4', projectId, 'No key requirement', null],
    ])
    await insertRows('case_requirements', ['id', 'test_case_id', 'requirement_id'], [
      [createId(), big[4000]!, req.r0],
      [createId(), c.c1, req.r1],
      [createId(), c.c2, req.r1],
      [createId(), c.c4, req.r1],
      [createId(), c.c3, req.r2],
      [createId(), c.c5, req.r2],
      [createId(), c.c1, req.r4],
    ])

    // A deleted case: the FK (RESTRICT) keeps a case with run history, so it can only go with the checks off.
    const conn = await pool!.getConnection()
    try {
      await conn.query('SET FOREIGN_KEY_CHECKS = 0')
      await conn.query('DELETE FROM test_cases WHERE id = ?', [c.c6])
      await conn.query('SET FOREIGN_KEY_CHECKS = 1')
    } finally {
      conn.release()
    }
  })

  after(async () => {
    const mine = [projectId, otherProjectId].filter(Boolean)
    if (mine.length === 0) return
    await pool!.query('DELETE FROM report_shares WHERE project_id IN (?)', [mine])
    await pool!.query('DELETE FROM case_requirements WHERE requirement_id IN (?)', [Object.values(req)])
    await pool!.query('DELETE FROM requirements WHERE project_id IN (?)', [mine])
    await pool!.query('DELETE rc FROM test_run_cases rc JOIN test_runs t ON t.id = rc.test_run_id WHERE t.project_id IN (?)', [mine])
    await pool!.query('DELETE FROM defects WHERE project_id IN (?)', [mine])
    await pool!.query('DELETE FROM test_runs WHERE project_id IN (?)', [mine])
    await pool!.query('DELETE FROM test_plans WHERE project_id IN (?)', [mine])
    await pool!.query('DELETE FROM test_cases WHERE project_id IN (?)', [mine])
    await pool!.query('DELETE FROM folders WHERE project_id IN (?)', [mine])
    await pool!.query('DELETE FROM projects WHERE id IN (?)', [mine])
    await pool!.query('DELETE FROM users WHERE id = ?', [outsider])
  })

  const whole = { scopeType: 'project', scopeId: null, rangeRuns: 0 }
  const near = (a: number | null, b: number) => assert.ok(a !== null && Math.abs(a - b) < 1e-9, `${a} ≈ ${b}`)

  it('whole project, all runs: each KPI, the archived run left out, a run over 5,000 cases counted', async () => {
    const s = await svc.getReportSummary(SEED_ADMIN_ID, projectId, whole)
    assert.deepEqual(
      s.runs.map((x) => x.id),
      [r.run1, r.run2, r.run3, r.run5],
    )
    assert.equal(s.scopeLabel, 'whole project · all runs')
    // Live cases: c1-c4 and the 5,001 big ones (c5 archived, c6 deleted).
    assert.equal(s.totalCaseCount, 4 + BIG)
    const big5 = s.runs.find((x) => x.id === r.run5)!
    assert.deepEqual(
      { total: big5.total, passed: big5.passed, failed: big5.failed, blocked: big5.blocked, skipped: big5.skipped, notRun: big5.notRun },
      { total: BIG, passed: 500, failed: 300, blocked: 201, skipped: 0, notRun: 4000 },
    )
    near(big5.progressPct, (1001 / BIG) * 100)
    near(big5.passRate, (500 / 1001) * 100)
    assert.equal(s.runs.find((x) => x.id === r.run2)!.status, 'sealed')
    assert.equal(s.runs.find((x) => x.id === r.run1)!.planName, 'Spec RS plan')

    const k = s.kpis
    assert.equal(k.executedCount, 4 + 4 + 2 + 1001)
    assert.equal(k.passedCount, 1 + 1 + 1 + 500)
    assert.equal(k.openFailures, 2 + 2 + 1 + 300)
    assert.equal(k.blocked, 1 + 201)
    near(k.passRate, (503 / 1011) * 100)
    // Covered: c1-c6 (archived and deleted cases included, as the browser counts) and the big ones; over 100% here.
    assert.equal(k.coveredCaseCount, 6 + BIG)
    near(k.runCoveragePct, ((6 + BIG) / (4 + BIG)) * 100)
    // 7 results on 3 UTC dates (2026-01-02 00:30 UTC is its own date); 'created' events and the archived run's don't count.
    near(k.avgCasesPerDay, 7 / 3)
  })

  it('effectiveness: active links on executed results only, flaky cases, hours to first result', async () => {
    const e = (await svc.getReportSummary(SEED_ADMIN_ID, projectId, whole)).effectiveness
    near(e.defectsPer100Executions, (2 / 1011) * 100)
    assert.equal(e.casesWithMultipleExecutions, 3)
    assert.equal(e.flakyCaseCount, 1)
    near(e.flakyCaseRate, (1 / 3) * 100)
    assert.equal(e.runsWithLogData, 4)
    const hours = [0.5, Date.UTC(2026, 0, 2, 12) - (T0 + H), Date.UTC(2026, 0, 3, 23, 59, 59) - (T0 + 2 * H), H]
    near(e.avgHoursToFirstResult, (0.5 + hours[1]! / H + hours[2]! / H + 1) / 4)
  })

  it('top failing: counts, order, last statuses in run order, linked defects, a deleted case by its snapshot', async () => {
    const top = (await svc.getReportSummary(SEED_ADMIN_ID, projectId, whole)).topFailing
    assert.equal(top.length, 8)
    assert.deepEqual(
      top.slice(0, 4).map((t) => [t.caseId, t.failCount]),
      [
        [c.c2, 2],
        [c.c6, 1],
        [c.c1, 1],
        [c.c4, 1],
      ],
    )
    const c2 = top[0]!
    assert.equal(c2.caseKey, ref('C2-'))
    assert.deepEqual(c2.lastStatuses, ['fail', 'fail'])
    assert.deepEqual(
      c2.defects.map((d) => d.label).sort(),
      ['EXT-1', 'JIRA-9'],
    )
    assert.deepEqual(top[2]!.lastStatuses, ['pass', 'fail', 'pass'])
    const c6 = top[1]!
    assert.equal(c6.title, 'Snapshot C6')
    assert.equal(c6.caseKey, 'SNAP-4')
    assert.deepEqual(c6.defects, [], 'the unlinked defect is not listed')
  })

  it('failures by top-level folder, with the folders named', async () => {
    const s = await svc.getReportSummary(SEED_ADMIN_ID, projectId, whole)
    const by = Object.fromEntries(s.runs.map((x) => [x.id, x.failuresByRootFolder]))
    assert.deepEqual(by[r.run1], { [f.A]: 1, __unfiled__: 1 })
    assert.deepEqual(by[r.run2], { [f.A]: 2 })
    assert.deepEqual(by[r.run3], { __unfiled__: 1 })
    assert.deepEqual(by[r.run5], { [f.B]: 300 })
    assert.deepEqual(
      s.rootFolders.map((x) => x.name),
      ['Module A', 'Module B'],
    )
  })

  it('requirements coverage: keyed requirements only, newest result per live case in non-archived runs', async () => {
    const cov = (await svc.getReportSummary(SEED_ADMIN_ID, projectId, whole)).requirementCoverage
    assert.deepEqual(
      cov.map((x) => [x.requirementKey, x.linkedCaseCount, x.passed, x.failed, x.blocked, x.notRun, x.status]),
      [
        ['RQ-0', 1, 0, 0, 0, 1, 'not_run'],
        ['RQ-1', 3, 1, 2, 0, 0, 'has_failures'],
        ['RQ-2', 1, 1, 0, 0, 0, 'passing'],
        ['RQ-3', 0, 0, 0, 0, 0, 'uncovered'],
      ],
    )
  })

  it('plan scope, run scope and rangeRuns', async () => {
    const plan = await svc.getReportSummary(SEED_ADMIN_ID, projectId, { scopeType: 'plan', scopeId: planId, rangeRuns: 0 })
    assert.deepEqual(
      plan.runs.map((x) => x.id),
      [r.run1, r.run2],
    )
    assert.ok(plan.scopeLabel.startsWith('plan TP-RS-'))
    assert.equal(plan.kpis.executedCount, 8)
    assert.equal(plan.kpis.coveredCaseCount, 6)

    const one = await svc.getReportSummary(SEED_ADMIN_ID, projectId, { scopeType: 'run', scopeId: r.run3, rangeRuns: 0 })
    assert.deepEqual(
      one.runs.map((x) => x.id),
      [r.run3],
    )
    assert.equal(one.kpis.openFailures, 1)
    near(one.kpis.avgCasesPerDay, 1)

    const last3 = await svc.getReportSummary(SEED_ADMIN_ID, projectId, { ...whole, rangeRuns: 3 })
    assert.deepEqual(
      last3.runs.map((x) => x.id),
      [r.run2, r.run3, r.run5],
    )
    assert.equal(last3.scopeLabel, 'whole project · last 3 runs')
    assert.equal(last3.kpis.executedCount, 4 + 2 + 1001)
    // The run cut off by the range is out of every count, not only the run list.
    assert.equal(last3.kpis.coveredCaseCount, 5 + BIG)
    assert.ok([c.c1, c.c2].includes(last3.topFailing[0]!.caseId))
    assert.equal(last3.topFailing[0]!.failCount, 1)

    // An archived run as the scope: no runs, nothing counted.
    const archived = await svc.getReportSummary(SEED_ADMIN_ID, projectId, { scopeType: 'run', scopeId: r.run4, rangeRuns: 0 })
    assert.equal(archived.runs.length, 0)
    assert.equal(archived.kpis.executedCount, 0)
  })

  it('a plan or run of another project is 404; a non-member is refused', async () => {
    await assert.rejects(
      svc.getReportSummary(SEED_ADMIN_ID, projectId, { scopeType: 'plan', scopeId: otherPlanId, rangeRuns: 0 }),
      (err: unknown) => err instanceof report.ReportServiceError && err.code === 'PLAN_NOT_FOUND',
    )
    await assert.rejects(
      svc.getReportSummary(SEED_ADMIN_ID, projectId, { scopeType: 'run', scopeId: r.other, rangeRuns: 0 }),
      (err: unknown) => err instanceof report.ReportServiceError && err.code === 'RUN_NOT_FOUND',
    )
    await assert.rejects(
      svc.getReportDrillDown(SEED_ADMIN_ID, projectId, { scopeType: 'run', scopeId: r.other, rangeRuns: 0 }, {}),
      (err: unknown) => err instanceof report.ReportServiceError && err.code === 'RUN_NOT_FOUND',
    )
    await assert.rejects(svc.getReportSummary(outsider, projectId, whole), (err: unknown) => err instanceof InsufficientPermissionsError)
    await assert.rejects(svc.getReportDrillDown(outsider, projectId, whole, {}), (err: unknown) => err instanceof InsufficientPermissionsError)
  })

  it('drill-down: the run filter total, pages that neither repeat nor skip, folder and status filters', async () => {
    const first = await svc.getReportDrillDown(SEED_ADMIN_ID, projectId, whole, { runId: r.run5, statuses: ['fail'] }, { limit: 200, offset: 0 })
    const second = await svc.getReportDrillDown(SEED_ADMIN_ID, projectId, whole, { runId: r.run5, statuses: ['fail'] }, { limit: 200, offset: 200 })
    assert.equal(first.total, 300)
    assert.equal(first.rows.length, 200)
    assert.equal(second.rows.length, 100)
    const ids = new Set([...first.rows, ...second.rows].map((x) => x.runCaseId))
    assert.equal(ids.size, 300)
    assert.deepEqual(
      first.rows.slice(0, 2).map((x) => x.caseKey),
      [`B-0-${stamp}`.slice(0, 20), `B-1-${stamp}`.slice(0, 20)],
    )
    assert.equal(first.rows[0]!.testedBy !== null, true)

    const inA = await svc.getReportDrillDown(SEED_ADMIN_ID, projectId, whole, { rootFolderId: f.A, statuses: ['fail'] })
    assert.deepEqual(
      inA.rows.map((x) => [x.runId, x.caseId]),
      [
        [r.run1, c.c2],
        [r.run2, c.c1],
        [r.run2, c.c2],
      ],
    )
    assert.equal(inA.rows[0]!.defects[0]!.label, 'JIRA-9')
    assert.equal(inA.rows[2]!.defects[0]!.label, 'EXT-1')

    const unfiled = await svc.getReportDrillDown(SEED_ADMIN_ID, projectId, whole, { rootFolderId: '__unfiled__', statuses: ['fail'] })
    assert.deepEqual(
      unfiled.rows.map((x) => [x.caseKey, x.caseTitle]),
      [
        ['SNAP-4', 'Snapshot C6'],
        [ref('C4-'), `Case C4-`],
      ],
    )

    // Every executed status, never Not run; the archived run's rows never appear.
    const all = await svc.getReportDrillDown(SEED_ADMIN_ID, projectId, { scopeType: 'plan', scopeId: planId, rangeRuns: 0 }, {})
    assert.equal(all.total, 8)
    assert.ok(all.rows.every((x) => x.status !== ('not_run' as string)))

    const archivedRun = await svc.getReportDrillDown(SEED_ADMIN_ID, projectId, whole, { runId: r.run4 })
    assert.deepEqual(archivedRun, { rows: [], total: 0 })
    const outOfScope = await svc.getReportDrillDown(SEED_ADMIN_ID, projectId, { scopeType: 'plan', scopeId: planId, rangeRuns: 0 }, { runId: r.run5 })
    assert.deepEqual(outOfScope, { rows: [], total: 0 })
  })

  it('BUG-580: a reports export prints its scope and range; without a scope, every run', async () => {
    async function exportRuns(reportScope?: { scopeType: 'project' | 'plan' | 'run'; scopeId?: string; rangeRuns: number }) {
      const meta = await report.generateExport({
        actorId: SEED_ADMIN_ID,
        projectId,
        entry: 'reports',
        format: 'csv',
        sections: ['summary'],
        scopeLabel: 'Current report — spec',
        fileStem: 'spec-report',
        ...(reportScope ? { reportScope } : {}),
      })
      const { content } = await report.getExportArtifact(SEED_ADMIN_ID, projectId, meta.id)
      return [r.run1, r.run2, r.run3, r.run4, r.run5]
        .map((id, i) => ({ id, key: ref(`R${i + 1}-`) }))
        .filter((x) => content.includes(x.key))
        .map((x) => x.id)
    }
    assert.deepEqual(await exportRuns({ scopeType: 'plan', scopeId: planId, rangeRuns: 0 }), [r.run1, r.run2])
    assert.deepEqual(await exportRuns({ scopeType: 'project', rangeRuns: 2 }), [r.run3, r.run5])
    assert.deepEqual(await exportRuns({ scopeType: 'run', scopeId: r.run3, rangeRuns: 0 }), [r.run3])
    assert.deepEqual(await exportRuns(), [r.run1, r.run2, r.run3, r.run5], 'no scope: every non-archived run, as before')
    await assert.rejects(
      exportRuns({ scopeType: 'plan', scopeId: otherPlanId, rangeRuns: 0 }),
      (err: unknown) => err instanceof report.ReportServiceError && err.code === 'PLAN_NOT_FOUND',
    )
  })

  it('the share snapshot is the summary: same KPIs, runs, top failing and effectiveness', async () => {
    for (const scope of [whole, { scopeType: 'plan', scopeId: planId, rangeRuns: 0 }, { ...whole, rangeRuns: 3 }]) {
      const s = await svc.getReportSummary(SEED_ADMIN_ID, projectId, scope)
      const snap = await report.computeReportShareSnapshot({ actorId: SEED_ADMIN_ID, projectId, title: 'Spec', compare: true, ...scope })
      const { avgCasesPerDay: _avg, ...kpis } = s.kpis
      assert.deepEqual(snap.kpis, kpis)
      assert.deepEqual(
        snap.runs.map((x) => [x.runKey, x.total, x.passed, x.failed, x.blocked, x.skipped, x.notRun, x.passRate]),
        s.runs.map((x) => [x.runKey, x.total, x.passed, x.failed, x.blocked, x.skipped, x.notRun, x.passRate]),
      )
      assert.deepEqual(
        snap.topFailing,
        s.topFailing.map((t) => ({ caseKey: t.caseKey, title: t.title, failCount: t.failCount })),
      )
      assert.equal(snap.effectiveness!.flakyCaseCount, s.effectiveness.flakyCaseCount)
      assert.equal(snap.scopeLabel, `${s.scopeLabel} · compare on`)
    }
    await assert.rejects(
      report.computeReportShareSnapshot({ actorId: SEED_ADMIN_ID, projectId, title: 'Spec', compare: false, scopeType: 'run', scopeId: r.other, rangeRuns: 0 }),
      (err: unknown) => err instanceof report.ReportServiceError && err.code === 'RUN_NOT_FOUND',
    )
  })
})
