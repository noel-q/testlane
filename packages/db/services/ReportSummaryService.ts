/**
 * ReportSummaryService.ts
 * Testlane — Service layer
 *
 * The Reports screen's numbers, counted on the server (WI-133, Reports half; stakeholder request 1, "one report
 * covering 33,000+ test cases"). For a scope (whole project, a plan or a run) and a range (the last N runs, or all),
 * `getReportSummary` answers the KPI strip, Pass rate by run, Failures by module per run, Run summaries, Top failing
 * cases, Effectiveness and Requirements coverage; `getReportDrillDown` pages the drill-down's executed results. The
 * share link's snapshot is built from the summary (`computeReportShareSnapshot`), so a shared report and the screen
 * agree.
 *
 * SQL does the counting: grouped counts over test_run_cases reached by run (trc_run_id_idx, trc_run_status_idx),
 * events reached through test_run_cases (rce_test_run_case_id_idx), never a scan of run_case_events by `at`, never
 * every run case loaded into Node. Runs in scope are matched with a predicate on test_runs (project, status, plan or
 * run), plus an id list only when the range cuts it (at most 500 ids), so no statement binds every run of a big
 * project. The meanings are the browser's (apps/web/src/fresh/data/report-utils.ts), which the demo project still uses.
 */

import { and, asc, eq, inArray, ne, sql, type SQL } from 'drizzle-orm'
import { projects, testPlans, testRuns } from '../schema'
import { db } from '../src/index'
import { assertPermission } from '../src/rbac/assert-min-role'
import { selectInChunks } from '../src/utils/chunk'
import { ReportServiceError } from './report-print/errors'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ReportScopeType = 'project' | 'plan' | 'run'
export type ReportResultStatus = 'pass' | 'fail' | 'blocked' | 'skip'

export interface ReportScopeInput {
  scopeType: ReportScopeType | string
  /** A plan or run id of the project; ignored for the whole project. Missing on a plan or run scope means the whole project, as the share has always read it. */
  scopeId?: string | null
  /** The last N runs of the scope, oldest first; 0 = every run. */
  rangeRuns: number
}

/** The `__unfiled__` module: a case with no folder, a folder outside the live tree, or no case row. */
export const UNFILED_ROOT = '__unfiled__'

export interface ReportSummaryRun {
  id: string
  runKey: string
  name: string
  planName: string | null
  status: 'active' | 'sealed' | 'archived'
  createdAt: string
  total: number
  passed: number
  failed: number
  blocked: number
  skipped: number
  notRun: number
  /** Passed over executed (0-100), or null when nothing in the run was executed. */
  passRate: number | null
  /** Executed over total (0-100). */
  progressPct: number
  /** Failed results per top-level folder id of the case (`__unfiled__` when none). */
  failuresByRootFolder: Record<string, number>
}

export interface ReportSummaryKpis {
  passRate: number | null
  /** Distinct cases in the scoped runs (archived cases included) over the project's live cases (0-100). */
  runCoveragePct: number
  coveredCaseCount: number
  totalCaseCount: number
  openFailures: number
  blocked: number
  /** Non-`created` events in the scoped runs per distinct UTC date of those events; null when none. */
  avgCasesPerDay: number | null
  executedCount: number
  passedCount: number
}

export interface ReportDefectLabel {
  /** The defect's id, or the link's own reference for an external key with no defect row. */
  id: string
  label: string
}

export interface ReportFailingCase {
  caseId: string
  caseKey: string
  title: string
  failCount: number
  /** The case's last up-to-5 executed statuses in scope, oldest to newest (run order). */
  lastStatuses: ReportResultStatus[]
  /** Defects still linked to the case's executed results in scope. */
  defects: ReportDefectLabel[]
}

export interface ReportEffectiveness {
  defectsPer100Executions: number | null
  flakyCaseRate: number | null
  flakyCaseCount: number
  casesWithMultipleExecutions: number
  avgHoursToFirstResult: number | null
  runsWithLogData: number
}

export type ReportRequirementStatus = 'uncovered' | 'not_run' | 'passing' | 'has_failures'

export interface ReportRequirementCoverage {
  requirementId: string
  requirementKey: string
  title: string
  linkedCaseCount: number
  passed: number
  failed: number
  blocked: number
  notRun: number
  status: ReportRequirementStatus
}

export interface ReportSummary {
  /** e.g. `plan TP-3 · last 6 runs`; the share adds ` · compare on`. */
  scopeLabel: string
  totalCaseCount: number
  runs: ReportSummaryRun[]
  /** Names every top-level folder id that appears in `failuresByRootFolder`. */
  rootFolders: Array<{ id: string; name: string }>
  kpis: ReportSummaryKpis
  topFailing: ReportFailingCase[]
  effectiveness: ReportEffectiveness
  /** Project-wide (not scoped): every requirement the Requirements list shows (one with an external key). */
  requirementCoverage: ReportRequirementCoverage[]
}

export interface ReportDrillDownFilter {
  runId?: string
  /** A top-level folder id, or `__unfiled__`. */
  rootFolderId?: string
  /** Executed statuses only; none means every executed status. */
  statuses?: ReportResultStatus[]
}

export interface ReportDrillDownRow {
  runId: string
  runKey: string
  runName: string
  runSealed: boolean
  runCaseId: string
  caseId: string
  caseKey: string
  caseTitle: string
  rootFolderId: string
  status: ReportResultStatus
  testedBy: string | null
  testedAt: string | null
  defects: ReportDefectLabel[]
}

export interface ReportDrillDownPage {
  rows: ReportDrillDownRow[]
  total: number
}

export const DRILL_DOWN_DEFAULT_LIMIT = 200
export const DRILL_DOWN_MAX_LIMIT = 500
const TOP_FAILING_LIMIT = 8
const LAST_STATUSES = 5
const EXECUTED: ReportResultStatus[] = ['pass', 'fail', 'blocked', 'skip']

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function asCount(value: unknown): number {
  if (typeof value === 'bigint') return Number(value)
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value !== '') {
    const n = Number(value)
    return Number.isFinite(n) ? n : 0
  }
  return 0
}

function asDate(value: unknown): Date | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value
  if (typeof value === 'string' && value !== '') {
    // mysql2 returns DATETIME as a Date (timezone 'Z'); a string here is UTC as stored.
    const d = new Date(value.includes('T') ? value : `${value.replace(' ', 'T')}Z`)
    return Number.isNaN(d.getTime()) ? null : d
  }
  return null
}

async function rowsOf<T>(query: SQL): Promise<T[]> {
  const result = (await db.execute(query)) as unknown as [T[]]
  return result[0]
}

function idList(ids: readonly string[]): SQL {
  return sql.join(
    ids.map((id) => sql`${id}`),
    sql`, `,
  )
}

/** The live folder tree of the project, each folder with its top-level folder (MySQL 8 recursive CTE). */
function folderTreeCte(projectId: string): SQL {
  return sql`tree (id, root_id) AS (
      SELECT f.id, f.id FROM folders f
       WHERE f.project_id = ${projectId} AND f.parent_id IS NULL AND f.recycled_at IS NULL
      UNION ALL
      SELECT c.id, t.root_id FROM folders c JOIN tree t ON c.parent_id = t.id
       WHERE c.recycled_at IS NULL
    )`
}

function defectLabel(row: { linkRef: string; defectRef: string | null; externalKey: string | null }): string {
  return row.externalKey || row.defectRef || row.linkRef
}

// ---------------------------------------------------------------------------
// Runs in scope (shared by the summary, the drill-down, the share and the Reports export)
// ---------------------------------------------------------------------------

export interface ScopedReportRun {
  id: string
  runRef: string
  title: string
  status: 'active' | 'sealed' | 'archived'
  createdAt: Date
  testPlanId: string | null
  planName: string
}

export interface RunsInScope {
  projectName: string
  /** `whole project`, `plan TP-3` or `run RUN-7`. */
  scopeName: string
  /** `<scopeName> · last N runs` or `<scopeName> · all runs`. */
  scopeLabel: string
  /** Oldest first (created_at, then id). */
  runs: ScopedReportRun[]
  /** Matches exactly these runs on `test_runs` aliased `r`. */
  runFilter: SQL
}

/**
 * The runs a report counts: the project's runs with `status <> 'archived'` (which also leaves out runs in the bin and
 * runs a job is still building), oldest first by created_at then id; a plan scope keeps the plan's runs, a run scope
 * that run; then the last `rangeRuns` (0 = all). A plan or run outside the project is 404. No permission check: the
 * callers check `reports.view` first.
 */
export async function resolveRunsInScope(projectId: string, scope: ReportScopeInput): Promise<RunsInScope> {
  const [project] = await db
    .select({ id: projects.id, name: projects.name })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1)
  if (!project) throw new ReportServiceError('Project not found.', 'PROJECT_NOT_FOUND')

  const conditions: SQL[] = [eq(testRuns.projectId, projectId), ne(testRuns.status, 'archived')]
  const filters: SQL[] = [sql`r.project_id = ${projectId}`, sql`r.status <> 'archived'`]
  let scopeName = 'whole project'
  if (scope.scopeType === 'plan' && scope.scopeId) {
    // BUG-86: only a plan of this project, in any status.
    const [plan] = await db
      .select({ planRef: testPlans.planRef })
      .from(testPlans)
      .where(and(eq(testPlans.id, scope.scopeId), eq(testPlans.projectId, projectId)))
      .limit(1)
    if (!plan) throw new ReportServiceError('Test plan not found.', 'PLAN_NOT_FOUND')
    scopeName = `plan ${plan.planRef}`
    conditions.push(eq(testRuns.testPlanId, scope.scopeId))
    filters.push(sql`r.test_plan_id = ${scope.scopeId}`)
  } else if (scope.scopeType === 'run' && scope.scopeId) {
    const [run] = await db
      .select({ runRef: testRuns.runRef })
      .from(testRuns)
      .where(and(eq(testRuns.id, scope.scopeId), eq(testRuns.projectId, projectId)))
      .limit(1)
    if (!run) throw new ReportServiceError('Test run not found.', 'RUN_NOT_FOUND')
    scopeName = `run ${run.runRef}`
    conditions.push(eq(testRuns.id, scope.scopeId))
    filters.push(sql`r.id = ${scope.scopeId}`)
  }

  const all = await db
    .select({
      id: testRuns.id,
      runRef: testRuns.runRef,
      title: testRuns.title,
      status: testRuns.status,
      createdAt: testRuns.createdAt,
      testPlanId: testRuns.testPlanId,
    })
    .from(testRuns)
    .where(and(...conditions))
    .orderBy(asc(testRuns.createdAt), asc(testRuns.id))

  const rangeRuns = Math.max(0, Math.floor(scope.rangeRuns))
  const cut = rangeRuns > 0 && all.length > rangeRuns
  const chosen = cut ? all.slice(-rangeRuns) : all
  // The range bounds the list (rangeRuns <= 500); without a cut the predicate alone matches the runs.
  if (cut) filters.push(sql`r.id IN (${idList(chosen.map((r) => r.id))})`)

  const planIds = [...new Set(chosen.map((r) => r.testPlanId).filter((id): id is string => !!id))]
  const planNames = new Map<string, string>()
  if (planIds.length > 0) {
    const plans = await selectInChunks(planIds, (part) =>
      db.select({ id: testPlans.id, title: testPlans.title }).from(testPlans).where(inArray(testPlans.id, part)),
    )
    for (const p of plans) planNames.set(p.id, p.title)
  }

  return {
    projectName: project.name,
    scopeName,
    scopeLabel: `${scopeName} · ${rangeRuns > 0 ? `last ${rangeRuns} runs` : 'all runs'}`,
    runs: chosen.map((r) => ({ ...r, planName: r.testPlanId ? (planNames.get(r.testPlanId) ?? '') : '' })),
    runFilter: sql.join(filters, sql` AND `),
  }
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

export interface ReportSummaryOptions {
  /** Requirements coverage is project-wide; the share doesn't store it, so it skips the reads. Default true. */
  requirements?: boolean
}

export async function getReportSummary(
  actorId: string,
  projectId: string,
  scope: ReportScopeInput,
  options: ReportSummaryOptions = {},
): Promise<ReportSummary & { projectName: string }> {
  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'reports', 'view')
  const inScope = await resolveRunsInScope(projectId, scope)
  const { runs, runFilter: f } = inScope
  const runIds = new Set(runs.map((r) => r.id))

  const [totalRow] = await rowsOf<{ n: unknown }>(sql`
    SELECT COUNT(*) AS n FROM test_cases WHERE project_id = ${projectId} AND is_archived = 0
  `)
  const totalCaseCount = asCount(totalRow?.n)
  const requirementCoverage = options.requirements === false ? [] : await loadRequirementCoverage(projectId)

  const emptyEffectiveness: ReportEffectiveness = {
    defectsPer100Executions: null,
    flakyCaseRate: null,
    flakyCaseCount: 0,
    casesWithMultipleExecutions: 0,
    avgHoursToFirstResult: null,
    runsWithLogData: 0,
  }
  if (runs.length === 0) {
    return {
      projectName: inScope.projectName,
      scopeLabel: inScope.scopeLabel,
      totalCaseCount,
      runs: [],
      rootFolders: [],
      kpis: {
        passRate: null,
        runCoveragePct: 0,
        coveredCaseCount: 0,
        totalCaseCount,
        openFailures: 0,
        blocked: 0,
        avgCasesPerDay: null,
        executedCount: 0,
        passedCount: 0,
      },
      topFailing: [],
      effectiveness: emptyEffectiveness,
      requirementCoverage,
    }
  }

  // One round of reads at once, each reached by run (STRAIGHT_JOIN: runs first, then their run cases by run id).
  const [tallyRows, failureRows, caseRow, eventRows, linkRow, topRows] = await Promise.all([
    rowsOf<{ runId: string; status: string; n: unknown }>(sql`
      SELECT rc.test_run_id AS runId, rc.status AS status, COUNT(*) AS n
        FROM test_runs r STRAIGHT_JOIN test_run_cases rc ON rc.test_run_id = r.id
       WHERE ${f}
       GROUP BY rc.test_run_id, rc.status
    `),
    rowsOf<{ runId: string; rootId: string; n: unknown }>(sql`
      WITH RECURSIVE ${folderTreeCte(projectId)}
      SELECT g.runId, g.rootId, SUM(g.n) AS n
        FROM (
          SELECT rc.test_run_id AS runId, COALESCE(t.root_id, ${UNFILED_ROOT}) AS rootId, COUNT(*) AS n
            FROM test_runs r STRAIGHT_JOIN test_run_cases rc ON rc.test_run_id = r.id AND rc.status = 'fail'
            LEFT JOIN test_cases tc ON tc.id = rc.test_case_id
            LEFT JOIN tree t ON t.id = tc.folder_id
           WHERE ${f}
           GROUP BY rc.test_run_id, tc.folder_id, t.root_id
        ) g
       GROUP BY g.runId, g.rootId
    `),
    // Per case: covered (any row), executed results, and pass and fail among them (flaky = both, with 2+ executed).
    rowsOf<{ covered: unknown; multi: unknown; flaky: unknown }>(sql`
      SELECT COUNT(*) AS covered,
             COALESCE(SUM(x.ex >= 2), 0) AS multi,
             COALESCE(SUM(x.ex >= 2 AND x.p > 0 AND x.fl > 0), 0) AS flaky
        FROM (
          SELECT rc.test_case_id,
                 SUM(rc.status <> 'not_run') AS ex,
                 SUM(rc.status = 'pass') AS p,
                 SUM(rc.status = 'fail') AS fl
            FROM test_runs r STRAIGHT_JOIN test_run_cases rc ON rc.test_run_id = r.id
           WHERE ${f}
           GROUP BY rc.test_case_id
        ) x
    `).then((r) => r[0]),
    // Results and their UTC dates per run, and each run's first one (events through run cases, never by `at`).
    rowsOf<{ runId: string; d: string; n: unknown; firstAt: unknown }>(sql`
      SELECT rc.test_run_id AS runId, DATE_FORMAT(e.at, '%Y-%m-%d') AS d, COUNT(*) AS n, MIN(e.at) AS firstAt
        FROM test_runs r
        STRAIGHT_JOIN test_run_cases rc ON rc.test_run_id = r.id
        STRAIGHT_JOIN run_case_events e ON e.test_run_case_id = rc.id
       WHERE ${f} AND e.event <> 'created'
       GROUP BY rc.test_run_id, d
    `),
    // BUG-185: only links still linked, on executed results.
    rowsOf<{ n: unknown }>(sql`
      SELECT COUNT(*) AS n
        FROM test_runs r
        STRAIGHT_JOIN test_run_cases rc ON rc.test_run_id = r.id AND rc.status <> 'not_run'
        STRAIGHT_JOIN run_defect_links l ON l.test_run_case_id = rc.id AND l.unlinked_at IS NULL
       WHERE ${f}
    `).then((r) => r[0]),
    // Ties: the case failing in the oldest run first, then by id (stable between calls).
    rowsOf<{ caseId: string; fails: unknown }>(sql`
      SELECT rc.test_case_id AS caseId, COUNT(*) AS fails, MIN(r.created_at) AS firstAt
        FROM test_runs r STRAIGHT_JOIN test_run_cases rc ON rc.test_run_id = r.id AND rc.status = 'fail'
       WHERE ${f}
       GROUP BY rc.test_case_id
       ORDER BY fails DESC, firstAt ASC, caseId ASC
       LIMIT ${sql.raw(String(TOP_FAILING_LIMIT))}
    `),
  ])

  // Runs: their tallies and failures by top-level folder.
  type Tally = { total: number; passed: number; failed: number; blocked: number; skipped: number; notRun: number }
  const tallies = new Map<string, Tally>()
  for (const row of tallyRows) {
    if (!runIds.has(row.runId)) continue
    const t = tallies.get(row.runId) ?? { total: 0, passed: 0, failed: 0, blocked: 0, skipped: 0, notRun: 0 }
    const n = asCount(row.n)
    t.total += n
    if (row.status === 'pass') t.passed += n
    else if (row.status === 'fail') t.failed += n
    else if (row.status === 'blocked') t.blocked += n
    else if (row.status === 'skip') t.skipped += n
    else t.notRun += n
    tallies.set(row.runId, t)
  }
  const failuresByRun = new Map<string, Record<string, number>>()
  const rootIds = new Set<string>()
  for (const row of failureRows) {
    if (!runIds.has(row.runId)) continue
    const byRoot = failuresByRun.get(row.runId) ?? {}
    byRoot[row.rootId] = (byRoot[row.rootId] ?? 0) + asCount(row.n)
    failuresByRun.set(row.runId, byRoot)
    if (row.rootId !== UNFILED_ROOT) rootIds.add(row.rootId)
  }
  const rootFolders =
    rootIds.size > 0
      ? await rowsOf<{ id: string; name: string }>(sql`
          SELECT id, name FROM folders WHERE project_id = ${projectId} AND id IN (${idList([...rootIds])}) ORDER BY position, name
        `)
      : []

  // Events: results per UTC date, and each run's first result.
  let eventCount = 0
  const activeDays = new Set<string>()
  const firstByRun = new Map<string, Date>()
  for (const row of eventRows) {
    if (!runIds.has(row.runId)) continue
    eventCount += asCount(row.n)
    activeDays.add(row.d)
    const at = asDate(row.firstAt)
    if (!at) continue
    const prev = firstByRun.get(row.runId)
    if (!prev || at < prev) firstByRun.set(row.runId, at)
  }

  let executed = 0
  let passed = 0
  let failed = 0
  let blocked = 0
  let firstResultHoursTotal = 0
  let runsWithLogData = 0
  const summaryRuns: ReportSummaryRun[] = runs.map((run) => {
    const t = tallies.get(run.id) ?? { total: 0, passed: 0, failed: 0, blocked: 0, skipped: 0, notRun: 0 }
    const runExecuted = t.total - t.notRun
    executed += runExecuted
    passed += t.passed
    failed += t.failed
    blocked += t.blocked
    const first = firstByRun.get(run.id)
    if (first) {
      const hours = (first.getTime() - run.createdAt.getTime()) / 3600000
      if (hours >= 0) {
        firstResultHoursTotal += hours
        runsWithLogData += 1
      }
    }
    return {
      id: run.id,
      runKey: run.runRef,
      name: run.title,
      planName: run.planName || null,
      status: run.status,
      createdAt: run.createdAt.toISOString(),
      ...t,
      passRate: runExecuted > 0 ? (t.passed / runExecuted) * 100 : null,
      progressPct: t.total > 0 ? (runExecuted / t.total) * 100 : 0,
      failuresByRootFolder: failuresByRun.get(run.id) ?? {},
    }
  })

  const covered = asCount(caseRow?.covered)
  const casesWithMultipleExecutions = asCount(caseRow?.multi)
  const flakyCaseCount = asCount(caseRow?.flaky)
  const defectLinks = asCount(linkRow?.n)

  return {
    projectName: inScope.projectName,
    scopeLabel: inScope.scopeLabel,
    totalCaseCount,
    runs: summaryRuns,
    rootFolders,
    kpis: {
      passRate: executed > 0 ? (passed / executed) * 100 : null,
      runCoveragePct: totalCaseCount > 0 ? (covered / totalCaseCount) * 100 : 0,
      coveredCaseCount: covered,
      totalCaseCount,
      openFailures: failed,
      blocked,
      avgCasesPerDay: activeDays.size > 0 ? eventCount / activeDays.size : null,
      executedCount: executed,
      passedCount: passed,
    },
    topFailing: await loadTopFailing(
      f,
      topRows.map((r) => ({ caseId: r.caseId, failCount: asCount(r.fails) })),
    ),
    effectiveness: {
      defectsPer100Executions: executed > 0 ? (defectLinks / executed) * 100 : null,
      flakyCaseRate: casesWithMultipleExecutions > 0 ? (flakyCaseCount / casesWithMultipleExecutions) * 100 : null,
      flakyCaseCount,
      casesWithMultipleExecutions,
      avgHoursToFirstResult: runsWithLogData > 0 ? firstResultHoursTotal / runsWithLogData : null,
      runsWithLogData,
    },
    requirementCoverage,
  }
}

async function assertProjectExists(projectId: string): Promise<void> {
  const [row] = await db.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId)).limit(1)
  if (!row) throw new ReportServiceError('Project not found.', 'PROJECT_NOT_FOUND')
}

/** The top failing cases' labels, last 5 executed statuses (run order) and linked defects, by (run, case). */
async function loadTopFailing(
  f: SQL,
  top: Array<{ caseId: string; failCount: number }>,
): Promise<ReportFailingCase[]> {
  if (top.length === 0) return []
  const ids = idList(top.map((t) => t.caseId))
  const [statusRows, labelRows, defectRows] = await Promise.all([
    rowsOf<{ caseId: string; status: ReportResultStatus; rn: unknown; snapKey: string; snapTitle: string }>(sql`
      SELECT x.caseId, x.status, x.rn, x.snapKey, x.snapTitle
        FROM (
          SELECT rc.test_case_id AS caseId, rc.status AS status,
                 rc.snapshot_case_ref AS snapKey, rc.snapshot_title AS snapTitle,
                 ROW_NUMBER() OVER (PARTITION BY rc.test_case_id ORDER BY r.created_at DESC, r.id DESC) AS rn
            FROM test_runs r STRAIGHT_JOIN test_run_cases rc ON rc.test_run_id = r.id AND rc.status <> 'not_run'
           WHERE ${f} AND rc.test_case_id IN (${ids})
        ) x
       WHERE x.rn <= ${LAST_STATUSES}
    `),
    rowsOf<{ id: string; caseRef: string; title: string }>(sql`
      SELECT id, case_ref AS caseRef, title FROM test_cases WHERE id IN (${ids})
    `),
    rowsOf<{ caseId: string; defectId: string | null; linkRef: string; defectRef: string | null; externalKey: string | null }>(sql`
      SELECT rc.test_case_id AS caseId, l.defect_id AS defectId, l.defect_ref AS linkRef,
             d.defect_ref AS defectRef, d.external_key AS externalKey
        FROM test_runs r
        STRAIGHT_JOIN test_run_cases rc ON rc.test_run_id = r.id AND rc.status <> 'not_run'
        STRAIGHT_JOIN run_defect_links l ON l.test_run_case_id = rc.id AND l.unlinked_at IS NULL
        LEFT JOIN defects d ON d.id = l.defect_id
       WHERE ${f} AND rc.test_case_id IN (${ids})
       ORDER BY r.created_at, r.id, l.linked_at, l.id
    `),
  ])
  const live = new Map(labelRows.map((r) => [r.id, r]))
  const statuses = new Map<string, Array<{ rn: number; status: ReportResultStatus }>>()
  const snapshot = new Map<string, { key: string; title: string }>()
  for (const row of statusRows) {
    const list = statuses.get(row.caseId) ?? []
    list.push({ rn: asCount(row.rn), status: row.status })
    statuses.set(row.caseId, list)
    if (asCount(row.rn) === 1) snapshot.set(row.caseId, { key: row.snapKey, title: row.snapTitle })
  }
  const defects = new Map<string, Map<string, string>>()
  for (const row of defectRows) {
    const byId = defects.get(row.caseId) ?? new Map<string, string>()
    const id = row.defectId ?? row.linkRef
    if (!byId.has(id)) byId.set(id, defectLabel(row))
    defects.set(row.caseId, byId)
  }
  return top.map(({ caseId, failCount }) => {
    const liveCase = live.get(caseId)
    const snap = snapshot.get(caseId)
    return {
      caseId,
      caseKey: liveCase?.caseRef ?? snap?.key ?? caseId,
      title: liveCase?.title ?? snap?.title ?? 'Unknown case',
      failCount,
      // Newest first from SQL (rn 1 = newest); oldest to newest out.
      lastStatuses: (statuses.get(caseId) ?? []).sort((a, b) => b.rn - a.rn).map((s) => s.status),
      defects: [...(defects.get(caseId) ?? new Map<string, string>()).entries()].map(([id, label]) => ({ id, label })),
    }
  })
}

/**
 * Requirements coverage, project-wide: each requirement the Requirements list shows (one with an external key), its
 * linked live cases, and per case the status of its newest executed result in a non-archived run of the project
 * (newest run by created_at, then id); no result counts as not run, and so does a skip (as the browser counts it).
 * Linked cases are reached through case_requirements, their results by test_run_cases.test_case_id.
 */
async function loadRequirementCoverage(projectId: string): Promise<ReportRequirementCoverage[]> {
  const [requirementRows, countRows] = await Promise.all([
    rowsOf<{ id: string; requirementRef: string; externalKey: string | null; title: string; externalSummary: string | null }>(sql`
      SELECT id, requirement_ref AS requirementRef, external_key AS externalKey, title, external_summary AS externalSummary
        FROM requirements
       WHERE project_id = ${projectId} AND external_key IS NOT NULL
    `),
    rowsOf<{ requirementId: string; status: string | null; n: unknown }>(sql`
      WITH linked AS (
        SELECT cr.requirement_id, cr.test_case_id
          FROM requirements q
          JOIN case_requirements cr ON cr.requirement_id = q.id
          JOIN test_cases tc ON tc.id = cr.test_case_id AND tc.is_archived = 0
         WHERE q.project_id = ${projectId} AND q.external_key IS NOT NULL
      ),
      newest AS (
        SELECT y.test_case_id, y.status
          FROM (
            SELECT rc.test_case_id, rc.status,
                   ROW_NUMBER() OVER (PARTITION BY rc.test_case_id ORDER BY r.created_at DESC, r.id DESC) AS rn
              FROM (SELECT DISTINCT test_case_id FROM linked) lc
              JOIN test_run_cases rc ON rc.test_case_id = lc.test_case_id AND rc.status <> 'not_run'
              JOIN test_runs r ON r.id = rc.test_run_id AND r.project_id = ${projectId} AND r.status <> 'archived'
          ) y
         WHERE y.rn = 1
      )
      SELECT l.requirement_id AS requirementId, n.status AS status, COUNT(*) AS n
        FROM linked l LEFT JOIN newest n ON n.test_case_id = l.test_case_id
       GROUP BY l.requirement_id, n.status
    `),
  ])
  const counts = new Map<string, { linked: number; passed: number; failed: number; blocked: number; notRun: number }>()
  for (const row of countRows) {
    const c = counts.get(row.requirementId) ?? { linked: 0, passed: 0, failed: 0, blocked: 0, notRun: 0 }
    const n = asCount(row.n)
    c.linked += n
    if (row.status === 'pass') c.passed += n
    else if (row.status === 'fail') c.failed += n
    else if (row.status === 'blocked') c.blocked += n
    else c.notRun += n
    counts.set(row.requirementId, c)
  }
  return requirementRows
    .map((req) => {
      const c = counts.get(req.id) ?? { linked: 0, passed: 0, failed: 0, blocked: 0, notRun: 0 }
      const status: ReportRequirementStatus =
        c.linked === 0 ? 'uncovered' : c.failed > 0 || c.blocked > 0 ? 'has_failures' : c.passed > 0 ? 'passing' : 'not_run'
      return {
        requirementId: req.id,
        requirementKey: req.externalKey ?? req.requirementRef,
        title: req.externalSummary ?? req.title,
        linkedCaseCount: c.linked,
        passed: c.passed,
        failed: c.failed,
        blocked: c.blocked,
        notRun: c.notRun,
        status,
      }
    })
    .sort((a, b) => a.requirementKey.localeCompare(b.requirementKey))
}

// ---------------------------------------------------------------------------
// Drill-down
// ---------------------------------------------------------------------------

/**
 * The drill-down's executed results in scope, a page at a time, ordered by run (oldest first) then the run's case
 * position. `runId` outside the scope is an empty page.
 */
export async function getReportDrillDown(
  actorId: string,
  projectId: string,
  scope: ReportScopeInput,
  filter: ReportDrillDownFilter,
  page: { limit?: number; offset?: number } = {},
): Promise<ReportDrillDownPage> {
  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'reports', 'view')
  const { runs, runFilter } = await resolveRunsInScope(projectId, scope)
  const limit = Math.min(DRILL_DOWN_MAX_LIMIT, Math.max(1, Math.floor(page.limit ?? DRILL_DOWN_DEFAULT_LIMIT)))
  const offset = Math.max(0, Math.floor(page.offset ?? 0))
  if (runs.length === 0) return { rows: [], total: 0 }
  if (filter.runId && !runs.some((r) => r.id === filter.runId)) return { rows: [], total: 0 }

  const statuses = (filter.statuses?.length ? filter.statuses : EXECUTED).filter((s) => EXECUTED.includes(s))
  const parts: SQL[] = [runFilter, sql`rc.status IN (${idList(statuses)})`]
  if (filter.runId) parts.push(sql`r.id = ${filter.runId}`)
  if (filter.rootFolderId) parts.push(sql`COALESCE(t.root_id, ${UNFILED_ROOT}) = ${filter.rootFolderId}`)
  const where = sql.join(parts, sql` AND `)
  const from = sql`
    FROM test_runs r
    STRAIGHT_JOIN test_run_cases rc ON rc.test_run_id = r.id
    LEFT JOIN test_cases tc ON tc.id = rc.test_case_id
    LEFT JOIN tree t ON t.id = tc.folder_id
  `

  const [countRows, pageRows] = await Promise.all([
    rowsOf<{ n: unknown }>(sql`WITH RECURSIVE ${folderTreeCte(projectId)} SELECT COUNT(*) AS n ${from} WHERE ${where}`),
    rowsOf<{
      runId: string
      runKey: string
      runName: string
      runStatus: string
      runCaseId: string
      caseId: string
      caseKey: string
      caseTitle: string
      rootFolderId: string
      status: ReportResultStatus
      testedBy: string | null
      testedAt: unknown
    }>(sql`
      WITH RECURSIVE ${folderTreeCte(projectId)}
      SELECT r.id AS runId, r.run_ref AS runKey, r.title AS runName, r.status AS runStatus,
             rc.id AS runCaseId, rc.test_case_id AS caseId,
             COALESCE(tc.case_ref, rc.snapshot_case_ref) AS caseKey,
             COALESCE(tc.title, rc.snapshot_title) AS caseTitle,
             COALESCE(t.root_id, ${UNFILED_ROOT}) AS rootFolderId,
             rc.status AS status, u.name AS testedBy, rc.executed_at AS testedAt
        ${from}
        LEFT JOIN users u ON u.id = rc.executed_by
       WHERE ${where}
       ORDER BY r.created_at, r.id, rc.position, rc.id
       LIMIT ${sql.raw(String(limit))} OFFSET ${sql.raw(String(offset))}
    `),
  ])

  const defectRows =
    pageRows.length > 0
      ? await rowsOf<{ runCaseId: string; defectId: string | null; linkRef: string; defectRef: string | null; externalKey: string | null }>(sql`
          SELECT l.test_run_case_id AS runCaseId, l.defect_id AS defectId, l.defect_ref AS linkRef,
                 d.defect_ref AS defectRef, d.external_key AS externalKey
            FROM run_defect_links l LEFT JOIN defects d ON d.id = l.defect_id
           WHERE l.test_run_case_id IN (${idList(pageRows.map((r) => r.runCaseId))}) AND l.unlinked_at IS NULL
           ORDER BY l.linked_at, l.id
        `)
      : []
  const defectsByRunCase = new Map<string, Map<string, string>>()
  for (const row of defectRows) {
    const byId = defectsByRunCase.get(row.runCaseId) ?? new Map<string, string>()
    const id = row.defectId ?? row.linkRef
    if (!byId.has(id)) byId.set(id, defectLabel(row))
    defectsByRunCase.set(row.runCaseId, byId)
  }

  return {
    total: asCount(countRows[0]?.n),
    rows: pageRows.map((row) => ({
      runId: row.runId,
      runKey: row.runKey,
      runName: row.runName,
      runSealed: row.runStatus === 'sealed',
      runCaseId: row.runCaseId,
      caseId: row.caseId,
      caseKey: row.caseKey,
      caseTitle: row.caseTitle,
      rootFolderId: row.rootFolderId,
      status: row.status,
      testedBy: row.testedBy,
      testedAt: asDate(row.testedAt)?.toISOString() ?? null,
      defects: [...(defectsByRunCase.get(row.runCaseId) ?? new Map<string, string>()).entries()].map(([id, label]) => ({
        id,
        label,
      })),
    })),
  }
}
