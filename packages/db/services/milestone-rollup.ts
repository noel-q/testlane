/**
 * N-WI-21 part 1 task-03: a milestone's roll-up, computed on the server (testlane-shared §1): the summary card's counts,
 * percentages and completion rate, and the paged related defects and requirements. Queries only: MilestoneService
 * checks the project, the permission and the milestone first and exports these through `./services/milestone`.
 *
 * A milestone's runs are `project_id = ? AND milestone_id = ? AND recycled_at IS NULL` (archived runs counted, runs in
 * the bin left out), always as a join, never loaded as an id list. Every count is one grouped query.
 */

import { and, asc, desc, eq, isNotNull, isNull, sql, type SQL } from 'drizzle-orm'
import { caseRequirements, requirements, testRunCases, testRuns } from '../schema'
import { db } from '../src/index'

export type RunCaseResult = 'not_run' | 'pass' | 'fail' | 'blocked' | 'skip'

export interface MilestoneResultCounts {
  total: number
  passed: number
  failed: number
  blocked: number
  skipped: number
  notRun: number
}

export interface MilestoneSummaryCounts {
  runs: { total: number; manual: number; automated: number; open: number; closed: number }
  results: MilestoneResultCounts
  /** Each status's share of all run cases, in percent with two decimals; null parts when there are no run cases. */
  percentages: { passed: number; failed: number; blocked: number; skipped: number; notRun: number }
  /** Run cases not `not_run` ÷ all run cases, in percent with two decimals; null when there are none. */
  completionRate: number | null
  defectCount: number
  requirementCount: number
}

export interface PagedRows<T> {
  items: T[]
  total: number
  page: number
  pageSize: number
}

export interface MilestoneDefectRow {
  linkId: string
  defectRef: string
  defectUrl: string | null
  defectId: string | null
  externalKey: string | null
  externalType: string | null
  externalStatus: string | null
  title: string | null
  runId: string
  runRef: string
  runTitle: string
  runCaseId: string
  caseRef: string
  caseTitle: string
  resultStatus: RunCaseResult
  linkedAt: Date
}

export interface MilestoneRequirementRow {
  requirementId: string
  externalKey: string | null
  externalType: string | null
  externalStatus: string | null
  title: string
  caseRef: string
  caseTitle: string
  runId: string
  runRef: string
  runTitle: string
  runCaseId: string
  resultStatus: RunCaseResult
}

export type MilestoneRequirementSort = 'key' | 'status' | 'result' | 'run'

/** The milestone's runs, as a join condition on `test_runs`. */
function runsOf(projectId: string, milestoneId: string): SQL {
  return and(eq(testRuns.projectId, projectId), eq(testRuns.milestoneId, milestoneId), isNull(testRuns.recycledAt)) as SQL
}

/** Percent of `part` in `total`, two decimals, rounded once from the raw counts. */
function percent(part: number, total: number): number {
  return Math.round((part / total) * 10000) / 100
}

const n = (value: unknown) => Number(value ?? 0) || 0

/** The summary card's numbers: run counts, result counts and shares, completion rate, defect and requirement counts. */
export async function milestoneSummaryCounts(projectId: string, milestoneId: string): Promise<MilestoneSummaryCounts> {
  const where = runsOf(projectId, milestoneId)
  const [[runRow], [resultRow], defectCount, requirementCount] = await Promise.all([
    db
      .select({
        total: sql<number>`cast(count(*) as unsigned)`,
        automated: sql<number>`cast(coalesce(sum(${testRuns.isAutomated} = 1), 0) as unsigned)`,
        open: sql<number>`cast(coalesce(sum(${testRuns.status} = 'active'), 0) as unsigned)`,
      })
      .from(testRuns)
      .where(where),
    db
      .select({
        total: sql<number>`cast(count(${testRunCases.id}) as unsigned)`,
        passed: sql<number>`cast(coalesce(sum(${testRunCases.status} = 'pass'), 0) as unsigned)`,
        failed: sql<number>`cast(coalesce(sum(${testRunCases.status} = 'fail'), 0) as unsigned)`,
        blocked: sql<number>`cast(coalesce(sum(${testRunCases.status} = 'blocked'), 0) as unsigned)`,
        skipped: sql<number>`cast(coalesce(sum(${testRunCases.status} = 'skip'), 0) as unsigned)`,
        notRun: sql<number>`cast(coalesce(sum(${testRunCases.status} = 'not_run'), 0) as unsigned)`,
      })
      .from(testRunCases)
      .innerJoin(testRuns, eq(testRuns.id, testRunCases.testRunId))
      .where(where),
    countMilestoneDefects(projectId, milestoneId),
    countMilestoneRequirements(projectId, milestoneId, {}),
  ])
  const runs = { total: n(runRow?.total), automated: n(runRow?.automated), open: n(runRow?.open) }
  const results: MilestoneResultCounts = {
    total: n(resultRow?.total),
    passed: n(resultRow?.passed),
    failed: n(resultRow?.failed),
    blocked: n(resultRow?.blocked),
    skipped: n(resultRow?.skipped),
    notRun: n(resultRow?.notRun),
  }
  const t = results.total
  return {
    runs: { total: runs.total, manual: runs.total - runs.automated, automated: runs.automated, open: runs.open, closed: runs.total - runs.open },
    results,
    percentages:
      t === 0
        ? { passed: 0, failed: 0, blocked: 0, skipped: 0, notRun: 0 }
        : {
            passed: percent(results.passed, t),
            failed: percent(results.failed, t),
            blocked: percent(results.blocked, t),
            skipped: percent(results.skipped, t),
            notRun: percent(results.notRun, t),
          },
    completionRate: t === 0 ? null : percent(t - results.notRun, t),
    defectCount,
    requirementCount,
  }
}

/**
 * The defect queries are raw SQL with `SELECT STRAIGHT_JOIN` (drizzle has no join-order control): the milestone's runs
 * (`run_project_milestone_idx`), then their run cases (`trc_run_status_idx`), then each run case's links
 * (`rdl_test_run_case_id_idx`). Without it, MySQL starts from `run_defect_links` and scans every link in the database
 * whenever that table is small next to the milestone's run cases (task-03 volume check: `type: ALL`), so the cost would
 * follow the whole table instead of the milestone.
 */
const DEFECT_LINKS_FROM = (projectId: string, milestoneId: string) => sql`
  FROM test_runs tr
  STRAIGHT_JOIN test_run_cases trc ON trc.test_run_id = tr.id
  STRAIGHT_JOIN run_defect_links rdl ON rdl.test_run_case_id = trc.id
  LEFT JOIN defects d ON d.id = rdl.defect_id
  WHERE tr.project_id = ${projectId} AND tr.milestone_id = ${milestoneId} AND tr.recycled_at IS NULL
    AND rdl.unlinked_at IS NULL`

async function countMilestoneDefects(projectId: string, milestoneId: string): Promise<number> {
  const [rows] = (await db.execute(sql`SELECT STRAIGHT_JOIN COUNT(*) AS total ${DEFECT_LINKS_FROM(projectId, milestoneId)}`)) as unknown as [
    Array<{ total: number | string }>,
  ]
  return n(rows[0]?.total)
}

/**
 * One row per active defect link on the milestone's run cases, newest link first (`linked_at DESC, id`). An external
 * free-text link (no `defectId`) is listed with its ref and URL; the same ref on two cases is two rows.
 */
export async function listMilestoneDefectRows(
  projectId: string,
  milestoneId: string,
  paging: { page: number; pageSize: number },
): Promise<PagedRows<MilestoneDefectRow>> {
  const offset = (paging.page - 1) * paging.pageSize
  const [[rows], total] = await Promise.all([
    db.execute(sql`
      SELECT STRAIGHT_JOIN
        rdl.id AS linkId, rdl.defect_ref AS defectRef, rdl.defect_url AS defectUrl, rdl.defect_id AS defectId,
        d.external_key AS externalKey, d.external_type AS externalType, d.external_status AS externalStatus,
        COALESCE(d.external_summary, d.title) AS title,
        tr.id AS runId, tr.run_ref AS runRef, tr.title AS runTitle,
        trc.id AS runCaseId, trc.snapshot_case_ref AS caseRef, trc.snapshot_title AS caseTitle, trc.status AS resultStatus,
        rdl.linked_at AS linkedAt
      ${DEFECT_LINKS_FROM(projectId, milestoneId)}
      ORDER BY rdl.linked_at DESC, rdl.id ASC
      LIMIT ${paging.pageSize} OFFSET ${offset}`) as unknown as Promise<[MilestoneDefectRow[]]>,
    countMilestoneDefects(projectId, milestoneId),
  ])
  return { items: rows.map((row) => ({ ...row, linkedAt: new Date(row.linkedAt) })), total, page: paging.page, pageSize: paging.pageSize }
}

export interface MilestoneRequirementFilter {
  /** Case-insensitive substring of the requirement's key or title. */
  q?: string
  result?: RunCaseResult
}

/**
 * Requirement × run case of the milestone's runs, through `case_requirements` on the run case's case. Only requirements
 * the Requirements list shows (a Jira key, VF-33k), of the project.
 */
function requirementRowsWhere(projectId: string, milestoneId: string, filter: MilestoneRequirementFilter): SQL {
  const conditions: SQL[] = [runsOf(projectId, milestoneId), eq(requirements.projectId, projectId), isNotNull(requirements.externalKey) as SQL]
  if (filter.result) conditions.push(eq(testRunCases.status, filter.result))
  const q = filter.q?.trim().toLowerCase()
  if (q) {
    const pattern = `%${q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`
    conditions.push(sql`(lower(${requirements.externalKey}) like ${pattern} or lower(coalesce(${requirements.externalSummary}, ${requirements.title})) like ${pattern})`)
  }
  return and(...conditions) as SQL
}

async function countMilestoneRequirements(projectId: string, milestoneId: string, filter: MilestoneRequirementFilter): Promise<number> {
  const [row] = await db
    .select({ total: sql<number>`cast(count(*) as unsigned)` })
    .from(testRunCases)
    .innerJoin(testRuns, eq(testRuns.id, testRunCases.testRunId))
    .innerJoin(caseRequirements, eq(caseRequirements.testCaseId, testRunCases.testCaseId))
    .innerJoin(requirements, eq(requirements.id, caseRequirements.requirementId))
    .where(requirementRowsWhere(projectId, milestoneId, filter))
  return n(row?.total)
}

/**
 * One row per requirement × run case (Testiny's "one row per requirement-case-run result"), filtered by `q` and
 * `result`, sorted by `key` (default), `status` (the requirement's external status), `result` (the run case's result,
 * in the status column's order: not run, pass, fail, blocked, skip) or `run` (run ref), then the link and run case ids.
 */
export async function listMilestoneRequirementRows(
  projectId: string,
  milestoneId: string,
  query: MilestoneRequirementFilter & { sort?: MilestoneRequirementSort; order?: 'asc' | 'desc'; page: number; pageSize: number },
): Promise<PagedRows<MilestoneRequirementRow>> {
  const dir = query.order === 'desc' ? desc : asc
  const sortKey = {
    key: requirements.externalKey,
    status: requirements.externalStatus,
    result: testRunCases.status,
    run: testRuns.runRef,
  }[query.sort ?? 'key']
  const filter = { q: query.q, result: query.result }
  const [rows, total] = await Promise.all([
    db
      .select({
        requirementId: requirements.id,
        externalKey: requirements.externalKey,
        externalType: requirements.externalType,
        externalStatus: requirements.externalStatus,
        title: sql<string>`coalesce(${requirements.externalSummary}, ${requirements.title})`,
        caseRef: testRunCases.snapshotCaseRef,
        caseTitle: testRunCases.snapshotTitle,
        runId: testRuns.id,
        runRef: testRuns.runRef,
        runTitle: testRuns.title,
        runCaseId: testRunCases.id,
        resultStatus: testRunCases.status,
      })
      .from(testRunCases)
      .innerJoin(testRuns, eq(testRuns.id, testRunCases.testRunId))
      .innerJoin(caseRequirements, eq(caseRequirements.testCaseId, testRunCases.testCaseId))
      .innerJoin(requirements, eq(requirements.id, caseRequirements.requirementId))
      .where(requirementRowsWhere(projectId, milestoneId, filter))
      .orderBy(dir(sortKey), asc(caseRequirements.id), asc(testRunCases.id))
      .limit(query.pageSize)
      .offset((query.page - 1) * query.pageSize),
    countMilestoneRequirements(projectId, milestoneId, filter),
  ])
  return { items: rows as MilestoneRequirementRow[], total, page: query.page, pageSize: query.pageSize }
}
