/**
 * DashboardService.ts
 * Testlane — Service layer
 *
 * Server-side aggregation for the Dashboard. SQL does the counting — grouped
 * counts over test_run_cases / test_cases / run_defect_links, not a Node walk
 * of every result row. Scope is what real tables back: test_runs,
 * test_run_cases, run_defect_links, run_case_events, folders, users. WI-133: the weekly
 * counts, the pass-rate trend and the results-over-time series are counted here too, from
 * run_case_events and executed_at in open runs. Requirements coverage and Milestones (hardcoded
 * client array) stay client-side.
 */

import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/mysql-core'
import {
  folders,
  projects,
  runAssignees,
  runCaseEvents,
  runDefectLinks,
  testCases,
  testPlans,
  testRunCases,
  testRuns,
  users,
} from '../schema'
import { db } from '../src/index'
import { folderDescendantIds } from '../src/predicates'
import { assertPermission } from '../src/rbac/assert-min-role'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type DashboardPriority = 'Critical' | 'High' | 'Medium' | 'Low'

export interface DashboardAssigneeBar {
  name: string
  passed: number
  failed: number
  blocked: number
  skipped: number
  total: number
}

export interface DashboardCoverageRow {
  label: string
  pct: number
}

export interface DashboardOpenRunRow {
  runId: string
  runKey: string
  name: string
  planName: string | null
  due: string | null
  runAssigneeNames: string[]
  assignee: string
  pass: number
  fail: number
  blocked: number
  skipped: number
  notRun: number
  total: number
  executed: number
}

export interface DashboardUnlinkedFailure {
  key: string
  /** The run's key and the case's key as it was in the run, for the row's deep link (BUG-226). */
  runKey: string
  caseKey: string
  title: string
  priority: DashboardPriority
  runName: string
  testedBy?: string
  testedAt?: string
}

export interface DashboardSummary {
  projectId: string
  activeRunCount: number
  /** Pass rate across all case results in active (non-archived) runs, 0-100. */
  passRatePct: number
  /** Case results currently failed in active runs (fail only — blocked is separate). */
  openFailureCount: number
  /** Unlinked failed results in active runs (fail only; matches unlinkedFailures list). */
  unlinkedFailureCount: number
  /** % of the project's non-archived test cases that appear in at least one active run. */
  runCoveragePct: number
  totalCaseCount: number
  resultBreakdown: {
    pass: number
    fail: number
    blocked: number
    skip: number
    notRun: number
  }
  assigneeBars: DashboardAssigneeBar[]
  coverageRows: DashboardCoverageRow[]
  openRuns: DashboardOpenRunRow[]
  unlinkedFailures: DashboardUnlinkedFailure[]
  /** WI-133: blocked run cases in open runs with at least one active defect link (BUG-185's rule). */
  blockedWithDefects: number
  /** WI-133: open runs due from today to today + 7 days, inclusive, by the database's date. */
  runsDueThisWeek: number
  /** WI-133: result events in the last 7 days that moved a run case to pass (or fail) from another status. */
  passedThisWeek: number
  failedThisWeek: number
  /** WI-133: any open run has a result event or a run case with executed_at. */
  hasExecutionHistory: boolean
  /** WI-133: the pass rate over the last 30 days, 15 points (cumulative), or flat at today's rate with no passes. */
  passTrend: { values: number[]; isFlatFallback: boolean }
}

/** WI-133: `GET …/dashboard/results-over-time`: cumulative counts at each bucket's end. */
export interface DashboardResultsPoint {
  at: string
  passed: number
  failed: number
  blocked: number
  skipped: number
}

const ATTENTION_CAP = 3
const DAY_MS = 24 * 60 * 60 * 1000
const PASS_TREND_POINTS = 15
const PASS_TREND_DAYS = 30

const PRIORITY_LABEL: Record<string, DashboardPriority> = {
  critical: 'Critical',
  high: 'High',
  medium: 'Medium',
  low: 'Low',
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type DashboardServiceErrorCode = 'PROJECT_NOT_FOUND'

export class DashboardServiceError extends Error {
  constructor(
    message: string,
    public readonly code: DashboardServiceErrorCode,
  ) {
    super(message)
    this.name = 'DashboardServiceError'
  }
}

function asCount(value: unknown): number {
  if (typeof value === 'bigint') return Number(value)
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value !== '') {
    const n = Number(value)
    return Number.isFinite(n) ? n : 0
  }
  return 0
}

function formatDue(value: Date | string | null | undefined): string | null {
  if (!value) return null
  if (typeof value === 'string') return value.slice(0, 10)
  return value.toISOString().slice(0, 10)
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export async function getDashboardSummary(
  actorId: string,
  projectId: string,
): Promise<DashboardSummary> {
  const [project] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1)
  if (!project) {
    throw new DashboardServiceError('Project not found.', 'PROJECT_NOT_FOUND')
  }

  await assertPermission(actorId, projectId, 'dashboard', 'view')

  const activeRuns = await loadProjectOpenRuns(projectId)
  const activeRunIds = activeRuns.map((r) => r.id)

  const breakdown = { pass: 0, fail: 0, blocked: 0, skip: 0, notRun: 0 }
  let openFailureCount = 0
  let unlinkedFailureCount = 0

  if (activeRunIds.length > 0) {
    const statusRows = await db
      .select({
        status: testRunCases.status,
        n: sql<number>`count(*)`,
      })
      .from(testRunCases)
      .where(inArray(testRunCases.testRunId, activeRunIds))
      .groupBy(testRunCases.status)

    for (const row of statusRows) {
      const n = asCount(row.n)
      if (row.status === 'pass') breakdown.pass = n
      else if (row.status === 'fail') breakdown.fail = n
      else if (row.status === 'blocked') breakdown.blocked = n
      else if (row.status === 'skip') breakdown.skip = n
      else breakdown.notRun += n
    }
    openFailureCount = breakdown.fail

    if (openFailureCount > 0) {
      const [unlinkedRow] = await db
        .select({ n: sql<number>`count(*)` })
        .from(testRunCases)
        // BUG-185: an unlinked link (unlinked_at set) doesn't count; filtered in the join so a
        // failure whose only links are unlinked still comes back as unlinked.
        .leftJoin(
          runDefectLinks,
          and(eq(runDefectLinks.testRunCaseId, testRunCases.id), isNull(runDefectLinks.unlinkedAt)),
        )
        .where(
          and(
            inArray(testRunCases.testRunId, activeRunIds),
            eq(testRunCases.status, 'fail'),
            sql`${runDefectLinks.id} IS NULL`,
          ),
        )
      unlinkedFailureCount = asCount(unlinkedRow?.n)
    }
  }

  const totalResults = breakdown.pass + breakdown.fail + breakdown.blocked + breakdown.skip
  const passRatePct = totalResults > 0 ? Math.round((breakdown.pass / totalResults) * 100) : 0

  const [caseCountRow] = await db
    .select({ n: sql<number>`count(*)` })
    .from(testCases)
    .where(and(eq(testCases.projectId, projectId), eq(testCases.isArchived, false)))
  const totalCaseCount = asCount(caseCountRow?.n)

  let coveredCount = 0
  if (activeRunIds.length > 0) {
    const [coveredRow] = await db
      .select({ n: sql<number>`count(distinct ${testRunCases.testCaseId})` })
      .from(testRunCases)
      .where(inArray(testRunCases.testRunId, activeRunIds))
    coveredCount = asCount(coveredRow?.n)
  }
  const runCoveragePct = totalCaseCount > 0 ? Math.round((coveredCount / totalCaseCount) * 100) : 0

  const [assigneeBars, coverageRows, openRuns, unlinkedFailures, trends] = await Promise.all([
    loadAssigneeBars(activeRunIds),
    loadCoverageRows(projectId, activeRunIds),
    loadOpenRuns(activeRuns, activeRunIds),
    loadUnlinkedFailures(activeRunIds),
    loadTrendFields(activeRunIds, totalResults > 0 ? Math.round((breakdown.pass / totalResults) * 100) : 0),
  ])

  return {
    projectId,
    activeRunCount: activeRunIds.length,
    passRatePct,
    openFailureCount,
    unlinkedFailureCount,
    runCoveragePct,
    totalCaseCount,
    resultBreakdown: breakdown,
    assigneeBars,
    coverageRows,
    openRuns,
    unlinkedFailures,
    ...trends,
  }
}

/** The project's open runs (status active, not in the Recycle Bin): the summary and the series read the same set. */
async function loadProjectOpenRuns(projectId: string) {
  return db
    .select({
      id: testRuns.id,
      runRef: testRuns.runRef,
      title: testRuns.title,
      dueDate: testRuns.dueDate,
      testPlanId: testRuns.testPlanId,
    })
    .from(testRuns)
    // A run in the Recycle Bin is never open, even a row a stale write made Active (BUG-203).
    .where(and(eq(testRuns.projectId, projectId), eq(testRuns.status, 'active'), isNull(testRuns.recycledAt)))
}

type ExecutedStatus = 'pass' | 'fail' | 'blocked' | 'skip'

/**
 * WI-133: executions in open runs between `start` and `end`, grouped by bucket index and status, counted in SQL.
 * An execution is a `result` event (by `to_status`), or a run case with `executed_at` and no result event at all
 * (a path that writes no event, such as automation ingest), counted once at `executed_at`. Bucket `i` holds what
 * happened after the end of bucket `i - 1` and up to its own end (`start + (i + 1) * (end - start) / buckets`), the
 * client's `computeDashboardTimeSeries` rule. Events are reached through test_run_cases by run id and executed
 * status (trc_run_status_idx, then rce_test_run_case_id_idx), never a scan of run_case_events by `at`: run cases
 * still Not run (most of a large run) are skipped, so a case reset to Not run no longer counts its earlier results.
 */
async function countExecutionsByBucket(
  runIds: string[],
  start: Date,
  end: Date,
  buckets: number,
): Promise<Array<{ bucket: number; status: ExecutedStatus; n: number }>> {
  if (runIds.length === 0 || buckets < 1 || end.getTime() <= start.getTime()) return []
  const bucketUs = Math.max(1, Math.floor(((end.getTime() - start.getTime()) * 1000) / buckets))
  const runList = sql.join(runIds.map((id) => sql`${id}`), sql`, `)
  const result = (await db.execute(sql`
    SELECT GREATEST(0, CEIL(TIMESTAMPDIFF(MICROSECOND, ${start}, x.at) / ${bucketUs}) - 1) AS bucket, x.st AS status, COUNT(*) AS n
    FROM (
      SELECT e.at AS at, e.to_status AS st
      FROM test_run_cases rc
      -- STRAIGHT_JOIN: run cases first (by run and status), then their events by test_run_case_id; left to itself the
      -- optimizer may scan run_case_events instead.
      STRAIGHT_JOIN run_case_events e ON e.test_run_case_id = rc.id
      WHERE rc.test_run_id IN (${runList})
        AND rc.status IN ('pass', 'fail', 'blocked', 'skip')
        AND e.event = 'result'
        AND e.to_status IN ('pass', 'fail', 'blocked', 'skip')
        AND e.at >= ${start} AND e.at <= ${end}
      UNION ALL
      SELECT rc.executed_at AS at, rc.status AS st
      FROM test_run_cases rc
      WHERE rc.test_run_id IN (${runList})
        AND rc.status IN ('pass', 'fail', 'blocked', 'skip')
        AND rc.executed_at >= ${start} AND rc.executed_at <= ${end}
        AND NOT EXISTS (SELECT 1 FROM run_case_events e2 WHERE e2.test_run_case_id = rc.id AND e2.event = 'result')
    ) x
    GROUP BY bucket, status
  `)) as unknown as [Array<{ bucket: number | string; status: ExecutedStatus; n: number | string }>]
  return result[0].map((row) => ({
    bucket: Math.min(buckets - 1, asCount(row.bucket)),
    status: row.status,
    n: asCount(row.n),
  }))
}

/** WI-133: the six summary fields the Dashboard used to count from loaded runs. */
async function loadTrendFields(
  runIds: string[],
  todayPassRatePct: number,
): Promise<Pick<DashboardSummary, 'blockedWithDefects' | 'runsDueThisWeek' | 'passedThisWeek' | 'failedThisWeek' | 'hasExecutionHistory' | 'passTrend'>> {
  const flat = { values: Array<number>(PASS_TREND_POINTS).fill(todayPassRatePct), isFlatFallback: true }
  if (runIds.length === 0) {
    return { blockedWithDefects: 0, runsDueThisWeek: 0, passedThisWeek: 0, failedThisWeek: 0, hasExecutionHistory: false, passTrend: flat }
  }
  const now = new Date()
  const weekAgo = new Date(now.getTime() - 7 * DAY_MS)

  const trendStart = new Date(now.getTime() - PASS_TREND_DAYS * DAY_MS)
  const blockedQuery = db
    .select({ n: sql<number>`count(distinct ${testRunCases.id})` })
    .from(testRunCases)
    .innerJoin(
      runDefectLinks,
      and(eq(runDefectLinks.testRunCaseId, testRunCases.id), isNull(runDefectLinks.unlinkedAt)),
    )
    .where(and(inArray(testRunCases.testRunId, runIds), eq(testRunCases.status, 'blocked')))

  const dueQuery = db
    .select({ n: sql<number>`count(*)` })
    .from(testRuns)
    .where(
      and(
        inArray(testRuns.id, runIds),
        sql`DATE(${testRuns.dueDate}) BETWEEN CURDATE() AND CURDATE() + INTERVAL 7 DAY`,
      ),
    )

  // Transitions as the client's countWeeklyTransitions counts them: to the status from another (or none). Executed
  // run cases first (trc_run_status_idx), then their events (STRAIGHT_JOIN, as countExecutionsByBucket reads them).
  const runList = sql.join(runIds.map((id) => sql`${id}`), sql`, `)
  const weekQuery = (db.execute(sql`
    SELECT
      COALESCE(SUM(e.to_status = 'pass' AND (e.from_status IS NULL OR e.from_status <> 'pass')), 0) AS passed,
      COALESCE(SUM(e.to_status = 'fail' AND (e.from_status IS NULL OR e.from_status <> 'fail')), 0) AS failed
    FROM test_run_cases rc
    STRAIGHT_JOIN run_case_events e ON e.test_run_case_id = rc.id
    WHERE rc.test_run_id IN (${runList})
      AND rc.status IN ('pass', 'fail', 'blocked', 'skip')
      AND e.event = 'result'
      AND e.at >= ${weekAgo}
  `) as unknown as Promise<[Array<{ passed: number | string; failed: number | string }>]>).then((r) => r[0])

  const executedQuery = db
    .select({ id: testRunCases.id })
    .from(testRunCases)
    .where(and(inArray(testRunCases.testRunId, runIds), sql`${testRunCases.executedAt} IS NOT NULL`))
    .limit(1)

  // One round of reads at once (each is an index read; together they add one query's time to the summary).
  const [[blockedRow], [dueRow], [weekRow], [executedRow], counted] = await Promise.all([
    blockedQuery,
    dueQuery,
    weekQuery,
    executedQuery,
    countExecutionsByBucket(runIds, trendStart, now, PASS_TREND_POINTS),
  ])
  let hasExecutionHistory = !!executedRow
  if (!hasExecutionHistory) {
    const [eventRow] = await db
      .select({ id: runCaseEvents.id })
      .from(testRunCases)
      .innerJoin(runCaseEvents, eq(runCaseEvents.testRunCaseId, testRunCases.id))
      .where(and(inArray(testRunCases.testRunId, runIds), eq(runCaseEvents.event, 'result')))
      .limit(1)
    hasExecutionHistory = !!eventRow
  }

  // The pass-rate trend: cumulative passes over cumulative executions at each of 15 bucket ends over 30 days, as
  // computeDashboardPassTrend draws it; flat at today's rate when the window has no pass.
  let passTrend = flat
  if (counted.some((c) => c.status === 'pass' && c.n > 0)) {
    const passedBy = Array<number>(PASS_TREND_POINTS).fill(0)
    const executedBy = Array<number>(PASS_TREND_POINTS).fill(0)
    for (const c of counted) {
      executedBy[c.bucket]! += c.n
      if (c.status === 'pass') passedBy[c.bucket]! += c.n
    }
    const values: number[] = []
    let cumPassed = 0
    let cumExecuted = 0
    for (let i = 0; i < PASS_TREND_POINTS; i += 1) {
      cumPassed += passedBy[i]!
      cumExecuted += executedBy[i]!
      values.push(cumExecuted > 0 ? Math.round((cumPassed / cumExecuted) * 100) : 0)
    }
    passTrend = { values, isFlatFallback: false }
  }

  return {
    blockedWithDefects: asCount(blockedRow?.n),
    runsDueThisWeek: asCount(dueRow?.n),
    passedThisWeek: asCount(weekRow?.passed),
    failedThisWeek: asCount(weekRow?.failed),
    hasExecutionHistory,
    passTrend,
  }
}

/**
 * WI-133: the Dashboard's Results over time for a window, counted in SQL by bucket and status and cumulated here.
 * `buckets` is the client's count (5-30); point `i` is at `start + (i + 1) * (end - start) / buckets`, cumulative
 * from the window's start. Same project and permission checks as the summary.
 */
export async function getDashboardResultsOverTime(
  actorId: string,
  projectId: string,
  input: { start: Date; end: Date; buckets: number },
): Promise<{ points: DashboardResultsPoint[] }> {
  const [project] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1)
  if (!project) {
    throw new DashboardServiceError('Project not found.', 'PROJECT_NOT_FOUND')
  }
  await assertPermission(actorId, projectId, 'dashboard', 'view')
  const { start, end, buckets } = input
  const runIds = (await loadProjectOpenRuns(projectId)).map((r) => r.id)
  const counted = await countExecutionsByBucket(runIds, start, end, buckets)
  const by = Array.from({ length: buckets }, () => ({ pass: 0, fail: 0, blocked: 0, skip: 0 }))
  for (const c of counted) by[c.bucket]![c.status] += c.n
  const bucketMs = (end.getTime() - start.getTime()) / buckets
  const points: DashboardResultsPoint[] = []
  const cum = { pass: 0, fail: 0, blocked: 0, skip: 0 }
  for (let i = 0; i < buckets; i += 1) {
    cum.pass += by[i]!.pass
    cum.fail += by[i]!.fail
    cum.blocked += by[i]!.blocked
    cum.skip += by[i]!.skip
    points.push({
      at: new Date(start.getTime() + (i + 1) * bucketMs).toISOString(),
      passed: cum.pass,
      failed: cum.fail,
      blocked: cum.blocked,
      skipped: cum.skip,
    })
  }
  return { points }
}

async function loadAssigneeBars(activeRunIds: string[]): Promise<DashboardAssigneeBar[]> {
  if (activeRunIds.length === 0) return []

  const runUser = alias(users, 'dash_run_assignee')
  const caseUser = alias(users, 'dash_case_assignee')

  const rows = await db
    .select({
      runAssignee: runUser.name,
      caseAssignee: caseUser.name,
      status: testRunCases.status,
      n: sql<number>`count(*)`,
    })
    .from(testRunCases)
    .leftJoin(runUser, eq(runUser.id, testRunCases.assignedTo))
    .leftJoin(testCases, eq(testCases.id, testRunCases.testCaseId))
    .leftJoin(caseUser, eq(caseUser.id, testCases.assignedTo))
    .where(
      and(inArray(testRunCases.testRunId, activeRunIds), sql`${testRunCases.status} <> 'not_run'`),
    )
    .groupBy(runUser.name, caseUser.name, testRunCases.status)

  const tallies = new Map<string, { passed: number; failed: number; blocked: number; skipped: number }>()
  for (const row of rows) {
    const name = row.runAssignee?.trim() || row.caseAssignee?.trim() || 'Unassigned'
    const bucket = tallies.get(name) ?? { passed: 0, failed: 0, blocked: 0, skipped: 0 }
    const n = asCount(row.n)
    if (row.status === 'pass') bucket.passed += n
    else if (row.status === 'fail') bucket.failed += n
    else if (row.status === 'blocked') bucket.blocked += n
    else if (row.status === 'skip') bucket.skipped += n
    tallies.set(name, bucket)
  }

  return [...tallies.entries()]
    .map(([name, counts]) => ({
      name,
      ...counts,
      total: counts.passed + counts.failed + counts.blocked + counts.skipped,
    }))
    .filter((r) => r.total > 0)
    .sort((a, b) => b.total - a.total)
}

async function loadCoverageRows(
  projectId: string,
  activeRunIds: string[],
): Promise<DashboardCoverageRow[]> {
  const [folderRows, caseRows] = await Promise.all([
    db
      .select({ id: folders.id, name: folders.name, parentId: folders.parentId })
      .from(folders)
      .where(and(eq(folders.projectId, projectId), isNull(folders.recycledAt))),
    db
      .select({ id: testCases.id, folderId: testCases.folderId })
      .from(testCases)
      .where(and(eq(testCases.projectId, projectId), eq(testCases.isArchived, false))),
  ])

  const covered = new Set<string>()
  if (activeRunIds.length > 0) {
    const coveredRows = await db
      .selectDistinct({ testCaseId: testRunCases.testCaseId })
      .from(testRunCases)
      .where(
        and(inArray(testRunCases.testRunId, activeRunIds), sql`${testRunCases.status} <> 'not_run'`),
      )
    for (const row of coveredRows) covered.add(row.testCaseId)
  }

  const folderNodes = folderRows.map((f) => ({ id: f.id, parentId: f.parentId }))
  const rows: DashboardCoverageRow[] = []
  const roots = folderRows.filter((f) => f.parentId == null).sort((a, b) => a.name.localeCompare(b.name))

  for (const folder of roots) {
    const allowed = folderDescendantIds(folderNodes, folder.id)
    const inFolder = caseRows.filter((c) => allowed.has(c.folderId ?? null))
    if (inFolder.length === 0) continue
    const coveredCount = inFolder.filter((c) => covered.has(c.id)).length
    rows.push({ label: folder.name, pct: Math.round((coveredCount / inFolder.length) * 100) })
  }

  const unfiled = caseRows.filter((c) => c.folderId == null)
  if (unfiled.length > 0) {
    const coveredCount = unfiled.filter((c) => covered.has(c.id)).length
    rows.push({ label: 'No folder', pct: Math.round((coveredCount / unfiled.length) * 100) })
  }

  return rows.sort((a, b) => a.pct - b.pct)
}

async function loadOpenRuns(
  activeRuns: Array<{
    id: string
    runRef: string
    title: string
    dueDate: Date | string | null
    testPlanId: string | null
  }>,
  activeRunIds: string[],
): Promise<DashboardOpenRunRow[]> {
  if (activeRunIds.length === 0) return []

  const planIds = [...new Set(activeRuns.map((r) => r.testPlanId).filter((id): id is string => !!id))]
  // F1: each run's assignee is the first run-case, in position order, with a
  // name: its own assignee, else its case's (the panel's fallback), found by
  // SQL. Loading every run-case and then every case id overflowed at 140,000.
  const [statusRows, primaryRows, runAssigneeRows, planRows] = await Promise.all([
    db
      .select({
        testRunId: testRunCases.testRunId,
        status: testRunCases.status,
        n: sql<number>`count(*)`,
      })
      .from(testRunCases)
      .where(inArray(testRunCases.testRunId, activeRunIds))
      .groupBy(testRunCases.testRunId, testRunCases.status),
    db.execute(sql`
      SELECT ranked.test_run_id AS testRunId, ranked.name AS name
        FROM (
          SELECT trc.test_run_id,
                 COALESCE(NULLIF(TRIM(ru.name), ''), NULLIF(TRIM(cu.name), '')) AS name,
                 ROW_NUMBER() OVER (PARTITION BY trc.test_run_id ORDER BY trc.position, trc.id) AS rn
            FROM test_run_cases trc
            LEFT JOIN users ru ON ru.id = trc.assigned_to
            LEFT JOIN test_cases tc ON tc.id = trc.test_case_id
            LEFT JOIN users cu ON cu.id = tc.assigned_to
           WHERE trc.test_run_id IN (${sql.join(
             activeRunIds.map((id) => sql`${id}`),
             sql`, `,
           )})
             AND COALESCE(NULLIF(TRIM(ru.name), ''), NULLIF(TRIM(cu.name), '')) IS NOT NULL
        ) ranked
       WHERE ranked.rn = 1
    `),
    db
      .select({
        testRunId: runAssignees.testRunId,
        name: users.name,
      })
      .from(runAssignees)
      .innerJoin(users, eq(users.id, runAssignees.userId))
      .where(inArray(runAssignees.testRunId, activeRunIds)),
    planIds.length > 0
      ? db
          .select({ id: testPlans.id, title: testPlans.title })
          .from(testPlans)
          .where(inArray(testPlans.id, planIds))
      : Promise.resolve([] as Array<{ id: string; title: string }>),
  ])

  const countsByRun = new Map<
    string,
    { pass: number; fail: number; blocked: number; skipped: number; notRun: number }
  >()
  for (const row of statusRows) {
    const bucket =
      countsByRun.get(row.testRunId) ?? { pass: 0, fail: 0, blocked: 0, skipped: 0, notRun: 0 }
    const n = asCount(row.n)
    if (row.status === 'pass') bucket.pass = n
    else if (row.status === 'fail') bucket.fail = n
    else if (row.status === 'blocked') bucket.blocked = n
    else if (row.status === 'skip') bucket.skipped = n
    else bucket.notRun += n
    countsByRun.set(row.testRunId, bucket)
  }

  const primaryAssignee = new Map<string, string>()
  for (const row of primaryRows[0] as unknown as Array<{ testRunId: string; name: string }>) {
    primaryAssignee.set(row.testRunId, row.name)
  }

  const runOwners = new Map<string, string[]>()
  for (const row of runAssigneeRows) {
    const list = runOwners.get(row.testRunId) ?? []
    list.push(row.name)
    runOwners.set(row.testRunId, list)
  }

  const planTitle = new Map(planRows.map((p) => [p.id, p.title]))

  return activeRuns.map((run) => {
    const s = countsByRun.get(run.id) ?? { pass: 0, fail: 0, blocked: 0, skipped: 0, notRun: 0 }
    const total = s.pass + s.fail + s.blocked + s.skipped + s.notRun
    const executed = s.pass + s.fail + s.blocked + s.skipped
    return {
      runId: run.id,
      runKey: run.runRef,
      name: run.title,
      planName: run.testPlanId ? (planTitle.get(run.testPlanId) ?? null) : null,
      due: formatDue(run.dueDate),
      runAssigneeNames: runOwners.get(run.id) ?? [],
      assignee: primaryAssignee.get(run.id) ?? 'Unassigned',
      pass: s.pass,
      fail: s.fail,
      blocked: s.blocked,
      skipped: s.skipped,
      notRun: s.notRun,
      total,
      executed,
    }
  })
}

async function loadUnlinkedFailures(activeRunIds: string[]): Promise<DashboardUnlinkedFailure[]> {
  if (activeRunIds.length === 0) return []

  const rows = await db
    .select({
      trcId: testRunCases.id,
      testCaseId: testRunCases.testCaseId,
      title: testRunCases.snapshotTitle,
      priority: testRunCases.snapshotPriority,
      runId: testRuns.id,
      runKey: testRuns.runRef,
      caseKey: testRunCases.snapshotCaseRef,
      runName: testRuns.title,
      testedBy: users.name,
      testedAt: testRunCases.executedAt,
    })
    .from(testRunCases)
    .innerJoin(testRuns, eq(testRuns.id, testRunCases.testRunId))
    // BUG-185: filtered in the join, as in the unlinked failure count above.
    .leftJoin(
      runDefectLinks,
      and(eq(runDefectLinks.testRunCaseId, testRunCases.id), isNull(runDefectLinks.unlinkedAt)),
    )
    .leftJoin(users, eq(users.id, testRunCases.executedBy))
    .where(
      and(
        inArray(testRunCases.testRunId, activeRunIds),
        eq(testRunCases.status, 'fail'),
        sql`${runDefectLinks.id} IS NULL`,
      ),
    )
    .orderBy(desc(testRunCases.executedAt), testRuns.title)
    .limit(ATTENTION_CAP)

  return rows.map((row) => ({
    key: `${row.runId}:${row.testCaseId}`,
    runKey: row.runKey,
    caseKey: row.caseKey,
    title: row.title,
    priority: PRIORITY_LABEL[row.priority] ?? 'Medium',
    runName: row.runName,
    testedBy: row.testedBy ?? undefined,
    testedAt: row.testedAt
      ? row.testedAt instanceof Date
        ? row.testedAt.toISOString()
        : String(row.testedAt)
      : undefined,
  }))
}
