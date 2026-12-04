/**
 * Loads what the PDF report prints (WI-160, PDF export that matches Testiny's).
 *
 * A run's cases are read once as light rows (the filter's column conditions in
 * SQL), then a page of MAX_IN_LIST at a time for the conditions that need
 * counts or custom field values. The case details are counted before anything
 * else is loaded: over REPORT_CASE_CAP the report is refused. Then each page
 * loads only what the options ask for. The donut counts the whole run; the
 * tables follow the scope and the filter.
 */

import { and, asc, desc, eq, inArray, isNull, ne, or, sql, type SQL } from 'drizzle-orm'
import {
  attachmentsMetadata,
  caseCustomFieldValues,
  caseRequirements,
  customFieldDefinitions,
  customFieldProjectAssignments,
  defects,
  folders,
  organisations,
  projectRoles,
  projects,
  requirements,
  runCaseEvents,
  runCaseStepSnapshots,
  runDefectLinks,
  runExecutionComments,
  runStepResults,
  testCases,
  testPlans,
  testRunCases,
  testRuns,
  users,
} from '../../schema'
import { db } from '../../src/index'
import { chunk, MAX_IN_LIST, selectInChunks } from '../../src/utils/chunk'
import { ReportServiceError } from './errors'
import {
  REPORT_CASE_CAP,
  type PlanReportData,
  type ReportCase,
  type ReportFilterCondition,
  type ReportRun,
  type RunReportData,
  type RunReportOptions,
  type StatusCounts,
} from './types'

const RESULTS = ['pass', 'fail', 'blocked', 'skip', 'not_run'] as const
const TYPES = ['functional', 'smoke', 'regression', 'integration', 'security'] as const
const PRIORITIES = ['critical', 'high', 'medium', 'low'] as const
const AUTOMATION = ['manual', 'automated', 'semi_automated'] as const

const TYPE_LABEL: Record<string, string> = {
  functional: 'Functional',
  smoke: 'Smoke',
  regression: 'Regression',
  integration: 'Integration',
  security: 'Security',
}
const PRIORITY_LABEL: Record<string, string> = { critical: 'Critical', high: 'High', medium: 'Medium', low: 'Low' }
const AUTOMATION_LABEL: Record<string, string> = {
  manual: 'Manual',
  automated: 'Automated',
  semi_automated: 'Semi-automated',
}

const RESULT_LABEL: Record<string, string> = {
  pass: 'Passed',
  fail: 'Failed',
  blocked: 'Blocked',
  skip: 'Skipped',
  not_run: 'Not run',
}

/** The message every refusal over the cap carries (task-01's words). */
export function reportTooLargeMessage(count: number, acrossRuns = false): string {
  const n = count.toLocaleString('en-US')
  const cap = REPORT_CASE_CAP.toLocaleString('en-US')
  return `This report would list ${n} test cases${acrossRuns ? ' across the chosen runs' : ''}. Narrow the filter, or untick Test case details, to stay within ${cap}.`
}

function invalid(message: string): never {
  throw new ReportServiceError(message, 'INVALID_INPUT')
}

// ── Header data ─────────────────────────────────────────────────────────────

export interface ReportHeader {
  orgName: string
  projectName: string
  projectKey: string
  generatedBy: string
}

export async function loadReportHeader(projectId: string, actorId: string): Promise<ReportHeader> {
  const [row] = await db
    .select({ name: projects.name, slug: projects.slug, orgName: organisations.name })
    .from(projects)
    .innerJoin(organisations, eq(organisations.id, projects.orgId))
    .where(eq(projects.id, projectId))
    .limit(1)
  if (!row) throw new ReportServiceError('Project not found.', 'PROJECT_NOT_FOUND')
  const [actor] = await db.select({ name: users.name }).from(users).where(eq(users.id, actorId)).limit(1)
  return { orgName: row.orgName, projectName: row.name, projectKey: row.slug.toUpperCase(), generatedBy: actor?.name ?? '' }
}

export async function userNameMap(ids: Iterable<string | null | undefined>): Promise<Map<string, string>> {
  const unique = [...new Set([...ids].filter((id): id is string => !!id))]
  const out = new Map<string, string>()
  const rows = await selectInChunks(unique, (part) =>
    db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, part)),
  )
  for (const r of rows) out.set(r.id, r.name)
  return out
}

/** Runs the report reads: the project's Active and Closed runs (archived, Recycle Bin and building runs never). */
export async function loadReportRuns(projectId: string, runIds: string[]): Promise<ReportRun[]> {
  if (runIds.length === 0) return []
  const rows = await db
    .select({
      id: testRuns.id,
      runRef: testRuns.runRef,
      title: testRuns.title,
      description: testRuns.description,
      status: testRuns.status,
      createdAt: testRuns.createdAt,
      createdBy: testRuns.createdBy,
      sealedAt: testRuns.sealedAt,
    })
    .from(testRuns)
    .where(and(eq(testRuns.projectId, projectId), ne(testRuns.status, 'archived'), inArray(testRuns.id, runIds)))
    .orderBy(asc(testRuns.createdAt), asc(testRuns.id))
  const names = await userNameMap(rows.map((r) => r.createdBy))
  return rows.map((r) => ({
    id: r.id,
    runRef: r.runRef,
    title: r.title,
    description: r.description,
    status: r.status,
    createdAt: r.createdAt,
    createdBy: r.createdBy ? (names.get(r.createdBy) ?? '') : '',
    closedAt: r.sealedAt,
  }))
}

export async function loadCounts(runId: string): Promise<StatusCounts> {
  const rows = await db
    .select({ status: testRunCases.status, n: sql<number>`count(*)` })
    .from(testRunCases)
    .where(eq(testRunCases.testRunId, runId))
    .groupBy(testRunCases.status)
  const out: StatusCounts = { total: 0, passed: 0, failed: 0, blocked: 0, skipped: 0, notRun: 0 }
  for (const r of rows) {
    const n = Number(r.n)
    out.total += n
    if (r.status === 'pass') out.passed += n
    else if (r.status === 'fail') out.failed += n
    else if (r.status === 'blocked') out.blocked += n
    else if (r.status === 'skip') out.skipped += n
    else out.notRun += n
  }
  return out
}

export async function loadFolderPaths(projectId: string): Promise<Map<string, string[]>> {
  const rows = await db
    .select({ id: folders.id, parentId: folders.parentId, name: folders.name })
    .from(folders)
    .where(eq(folders.projectId, projectId))
  const byId = new Map(rows.map((r) => [r.id, r]))
  const out = new Map<string, string[]>()
  for (const r of rows) {
    const path: string[] = []
    const seen = new Set<string>()
    let cur: typeof r | undefined = r
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id)
      path.unshift(cur.name)
      cur = cur.parentId ? byId.get(cur.parentId) : undefined
    }
    out.set(r.id, path)
  }
  return out
}

// ── The filter ──────────────────────────────────────────────────────────────

export interface CustomFieldDef {
  id: string
  name: string
  type: string
}

export interface ResolvedFilter {
  conditions: ReportFilterCondition[]
  customFields: Map<string, CustomFieldDef>
}

/** Project custom fields (assigned to it), by id. */
async function projectCustomFields(projectId: string): Promise<Map<string, CustomFieldDef>> {
  const rows = await db
    .select({ id: customFieldDefinitions.id, name: customFieldDefinitions.name, type: customFieldDefinitions.type })
    .from(customFieldProjectAssignments)
    .innerJoin(customFieldDefinitions, eq(customFieldDefinitions.id, customFieldProjectAssignments.fieldId))
    .where(eq(customFieldProjectAssignments.projectId, projectId))
  return new Map(rows.map((r) => [r.id, r]))
}

function customFieldId(field: string): string | null {
  return field.startsWith('customField:') ? field.slice('customField:'.length) : null
}

/**
 * Checks every condition names something in the project (400 INVALID_INPUT
 * otherwise): a known field, an enum value, a folder or custom field of the
 * project, a member or a tester of these runs, a count from 0 to 9,999.
 */
export async function resolveReportFilter(
  projectId: string,
  filter: ReportFilterCondition[],
  runIds: string[],
  additionalFields: string[] = [],
): Promise<ResolvedFilter> {
  const needsFields =
    filter.some((c) => customFieldId(c.field)) || additionalFields.some((f) => customFieldId(f))
  const customFields = needsFields ? await projectCustomFields(projectId) : new Map<string, CustomFieldDef>()
  for (const c of filter) {
    if (c.op !== 'eq' && c.op !== 'ne') invalid(`Unknown operator "${c.op}".`)
    const value = String(c.value ?? '')
    const fieldId = customFieldId(c.field)
    if (fieldId) {
      const def = customFields.get(fieldId)
      if (!def) invalid('A filter condition names a custom field that is not in this project.')
      if (def.type === 'multi_select') invalid(`The custom field "${def.name}" holds several values and can't be filtered on.`)
      continue
    }
    switch (c.field) {
      case 'result':
        if (!(RESULTS as readonly string[]).includes(value)) invalid(`Unknown result "${value}".`)
        break
      case 'type':
        if (!(TYPES as readonly string[]).includes(value)) invalid(`Unknown type "${value}".`)
        break
      case 'priority':
        if (!(PRIORITIES as readonly string[]).includes(value)) invalid(`Unknown priority "${value}".`)
        break
      case 'automationStatus':
        if (!(AUTOMATION as readonly string[]).includes(value)) invalid(`Unknown automation status "${value}".`)
        break
      case 'defectCount':
      case 'commentCount':
        if (!/^\d{1,4}$/.test(value)) invalid('A count must be a whole number from 0 to 9,999.')
        break
      case 'folder': {
        const [row] = await db
          .select({ id: folders.id })
          .from(folders)
          .where(and(eq(folders.id, value), eq(folders.projectId, projectId)))
          .limit(1)
        if (!row) invalid('A filter condition names a folder that is not in this project.')
        break
      }
      case 'testedBy': {
        const [member] = await db
          .select({ id: projectRoles.userId })
          .from(projectRoles)
          .where(and(eq(projectRoles.projectId, projectId), eq(projectRoles.userId, value)))
          .limit(1)
        if (member) break
        const [tester] = runIds.length
          ? await db
              .select({ id: testRunCases.executedBy })
              .from(testRunCases)
              .where(and(inArray(testRunCases.testRunId, runIds), eq(testRunCases.executedBy, value)))
              .limit(1)
          : []
        if (!tester) invalid('A filter condition names a user who is not in this project.')
        break
      }
      default:
        invalid(`Unknown filter field "${c.field}".`)
    }
  }
  for (const f of additionalFields) {
    const fieldId = customFieldId(f)
    if (fieldId) {
      if (!customFields.has(fieldId)) invalid('An additional field names a custom field that is not in this project.')
    } else if (!['type', 'priority', 'automationStatus', 'tags'].includes(f)) {
      invalid(`Unknown additional field "${f}".`)
    }
  }
  return { conditions: filter, customFields }
}

function columnCondition(c: ReportFilterCondition): SQL | null {
  const pick = (col: Parameters<typeof eq>[0], nullable: boolean): SQL =>
    c.op === 'eq'
      ? eq(col, c.value)
      : nullable
        ? (or(isNull(col), ne(col, c.value)) as SQL)
        : ne(col, c.value)
  switch (c.field) {
    case 'result':
      return pick(testRunCases.status, false)
    case 'type':
      return pick(testRunCases.snapshotType, false)
    case 'priority':
      return pick(testRunCases.snapshotPriority, false)
    case 'testedBy':
      return pick(testRunCases.executedBy, true)
    case 'folder':
      // The folder itself, not its sub-folders (as Testiny's).
      return pick(testCases.folderId, true)
    case 'automationStatus':
      return pick(testCases.automationStatus, false)
    default:
      return null
  }
}

function customValueText(type: string, row: { valueText: string | null; valueNumber: string | null; valueBoolean: boolean | null; valueJson: string[] | null }): string {
  if (type === 'number_integer' || type === 'number_float') {
    return row.valueNumber == null ? '' : String(Number(row.valueNumber))
  }
  if (type === 'boolean') return row.valueBoolean == null ? '' : row.valueBoolean ? 'true' : 'false'
  if (type === 'multi_select') return (row.valueJson ?? []).join(', ')
  return row.valueText ?? ''
}

function customValueMatches(type: string, stored: string, wanted: string): boolean {
  if ((type === 'number_integer' || type === 'number_float') && stored !== '' && wanted.trim() !== '') {
    return Number(stored) === Number(wanted)
  }
  return stored.trim() === wanted.trim()
}

// ── Cases ───────────────────────────────────────────────────────────────────

export interface LightCase {
  id: string
  testCaseId: string
  caseRef: string
  title: string
  status: string
  comment: string | null
  executedBy: string | null
  executedAt: Date | null
  folderId: string | null
  automationStatus: string
  snapshotType: string
  snapshotPriority: string
  snapshotTags: string[] | null
  snapshotPreconditions: string | null
  snapshotTemplate: string
  snapshotStepsText: string | null
  snapshotExpectedResultText: string | null
}

/**
 * The run's cases the report lists, in run order: the scope (test case ids)
 * and every filter condition applied. Only light columns are read.
 */
export async function selectReportCases(
  runId: string,
  filter: ResolvedFilter,
  scopedCaseIds: string[] | undefined,
): Promise<LightCase[]> {
  const sqlConditions = filter.conditions.map(columnCondition).filter((c): c is SQL => c !== null)
  const rows = await db
    .select({
      id: testRunCases.id,
      testCaseId: testRunCases.testCaseId,
      // Review fix (Riley, 2026-11-14): the run's snapshot, as the run screen and Execution show it; a report is the
      // record of what was run. (The run CSV still prints live values: a separate follow-up.)
      caseRef: testRunCases.snapshotCaseRef,
      title: testRunCases.snapshotTitle,
      status: testRunCases.status,
      comment: testRunCases.comment,
      executedBy: testRunCases.executedBy,
      executedAt: testRunCases.executedAt,
      folderId: testCases.folderId,
      automationStatus: testCases.automationStatus,
      snapshotType: testRunCases.snapshotType,
      snapshotPriority: testRunCases.snapshotPriority,
      snapshotTags: testRunCases.snapshotTags,
      snapshotPreconditions: testRunCases.snapshotPreconditions,
      snapshotTemplate: testRunCases.snapshotTemplate,
      snapshotStepsText: testRunCases.snapshotStepsText,
      snapshotExpectedResultText: testRunCases.snapshotExpectedResultText,
    })
    .from(testRunCases)
    .innerJoin(testCases, eq(testCases.id, testRunCases.testCaseId))
    .where(and(eq(testRunCases.testRunId, runId), ...sqlConditions))
    .orderBy(asc(testRunCases.position), asc(testRunCases.id))
  const scoped = scopedCaseIds ? new Set(scopedCaseIds) : null
  let cases: LightCase[] = scoped ? rows.filter((r) => scoped.has(r.testCaseId)) : rows

  const countConds = filter.conditions.filter((c) => c.field === 'defectCount' || c.field === 'commentCount')
  const fieldConds = filter.conditions.filter((c) => customFieldId(c.field))
  if (countConds.length === 0 && fieldConds.length === 0) return cases

  const kept: LightCase[] = []
  for (const page of chunk(cases, MAX_IN_LIST)) {
    const trcIds = page.map((c) => c.id)
    const caseIds = [...new Set(page.map((c) => c.testCaseId))]
    const needDefects = countConds.some((c) => c.field === 'defectCount')
    const needComments = countConds.some((c) => c.field === 'commentCount')
    const [defectCounts, commentCounts, values] = await Promise.all([
      needDefects
        ? db
            .select({ id: runDefectLinks.testRunCaseId, n: sql<number>`count(*)` })
            .from(runDefectLinks)
            .where(and(inArray(runDefectLinks.testRunCaseId, trcIds), isNull(runDefectLinks.unlinkedAt)))
            .groupBy(runDefectLinks.testRunCaseId)
        : Promise.resolve([]),
      needComments
        ? db
            .select({ id: runExecutionComments.testRunCaseId, n: sql<number>`count(*)` })
            .from(runExecutionComments)
            .where(and(inArray(runExecutionComments.testRunCaseId, trcIds), eq(runExecutionComments.isDeleted, false)))
            .groupBy(runExecutionComments.testRunCaseId)
        : Promise.resolve([]),
      fieldConds.length
        ? db
            .select({
              caseId: caseCustomFieldValues.caseId,
              fieldId: caseCustomFieldValues.fieldId,
              valueText: caseCustomFieldValues.valueText,
              valueNumber: caseCustomFieldValues.valueNumber,
              valueBoolean: caseCustomFieldValues.valueBoolean,
              valueJson: caseCustomFieldValues.valueJson,
            })
            .from(caseCustomFieldValues)
            .where(
              and(
                inArray(caseCustomFieldValues.caseId, caseIds),
                inArray(
                  caseCustomFieldValues.fieldId,
                  fieldConds.map((c) => customFieldId(c.field)!),
                ),
              ),
            )
        : Promise.resolve([]),
    ])
    const defectN = new Map(defectCounts.map((r) => [r.id, Number(r.n)]))
    const commentN = new Map(commentCounts.map((r) => [r.id, Number(r.n)]))
    const valueBy = new Map<string, string>()
    for (const v of values) {
      const def = filter.customFields.get(v.fieldId)
      valueBy.set(`${v.caseId}:${v.fieldId}`, customValueText(def?.type ?? 'text', v))
    }
    for (const c of page) {
      const ok = filter.conditions.every((cond) => {
        if (cond.field === 'defectCount' || cond.field === 'commentCount') {
          const n = (cond.field === 'defectCount' ? defectN : commentN).get(c.id) ?? 0
          const same = n === Number(cond.value)
          return cond.op === 'eq' ? same : !same
        }
        const fieldId = customFieldId(cond.field)
        if (fieldId) {
          const def = filter.customFields.get(fieldId)
          const stored = valueBy.get(`${c.testCaseId}:${fieldId}`) ?? ''
          const same = customValueMatches(def?.type ?? 'text', stored, cond.value)
          return cond.op === 'eq' ? same : !same
        }
        return true // a column condition, already applied in SQL
      })
      if (ok) kept.push(c)
    }
  }
  cases = kept
  return cases
}

interface HistoryRow {
  testCaseId: string
  runRef: string
  status: string
  executedBy: string | null
  executedAt: Date | null
}

/** Newest results first, kept in SQL (review fix, 2026-11-14): at most this many per case. */
const HISTORY_PER_CASE = 5

/**
 * The newest HISTORY_PER_CASE results of each case in this project's other runs (not archived, Recycle Bin or
 * building, all status 'archived'), newest first, ties by run case id: ranked in SQL, so a case with a long
 * history never loads it all. `executed_at` comes back as text and is read as UTC, as Drizzle's datetime does.
 */
export async function loadResultHistory(projectId: string, runId: string, caseIds: string[]): Promise<HistoryRow[]> {
  if (caseIds.length === 0) return []
  const result = await db.execute(sql`
    SELECT ranked.test_case_id AS testCaseId, ranked.run_ref AS runRef, ranked.status AS status,
           ranked.executed_by AS executedBy, ranked.executed_at AS executedAt
      FROM (
        SELECT trc.test_case_id, r.run_ref, trc.status, trc.executed_by,
               DATE_FORMAT(trc.executed_at, '%Y-%m-%d %H:%i:%s') AS executed_at,
               ROW_NUMBER() OVER (PARTITION BY trc.test_case_id ORDER BY trc.executed_at DESC, trc.id DESC) AS rn
          FROM test_run_cases trc
          JOIN test_runs r ON r.id = trc.test_run_id
         WHERE trc.test_case_id IN (${sql.join(
           caseIds.map((id) => sql`${id}`),
           sql`, `,
         )})
           AND trc.test_run_id <> ${runId}
           AND r.project_id = ${projectId}
           AND r.status <> 'archived'
           AND trc.status <> 'not_run'
      ) ranked
     WHERE ranked.rn <= ${HISTORY_PER_CASE}
     ORDER BY ranked.test_case_id, ranked.rn
  `)
  const rows = (result as unknown as [Array<{ testCaseId: string; runRef: string; status: string; executedBy: string | null; executedAt: string | null }>])[0]
  return rows.map((r) => ({
    testCaseId: r.testCaseId,
    runRef: r.runRef,
    status: r.status,
    executedBy: r.executedBy,
    executedAt: r.executedAt ? new Date(`${r.executedAt.replace(' ', 'T')}Z`) : null,
  }))
}

/** The page of cases' details, only what the options ask for. */
export async function loadCaseDetails(
  projectId: string,
  run: ReportRun,
  cases: LightCase[],
  options: RunReportOptions,
  customFields: Map<string, CustomFieldDef>,
): Promise<ReportCase[]> {
  const d = options.details
  const details = options.caseDetails
  const wantDefects = options.defectsSummary || (details && d.linkedDefects)
  const wantRequirements =
    options.requirementsSummary || options.casesWithoutRequirements || (details && d.linkedRequirements)
  const wantComments = details && d.resultCommentsAndAttachments
  const wantContent = details && d.caseContent
  const wantHistory = details && d.resultHistory
  const wantFields = details && d.additionalFields.length > 0
  const wantCaseAttachments = details && d.caseAttachments
  const fieldIds = d.additionalFields.map(customFieldId).filter((id): id is string => !!id)

  const out: ReportCase[] = []
  for (const page of chunk(cases, MAX_IN_LIST)) {
    const trcIds = page.map((c) => c.id)
    const caseIds = [...new Set(page.map((c) => c.testCaseId))]
    const [defectRows, reqRows, commentRows, snapRows, historyRows, valueRows, caseAttRows] = await Promise.all([
      wantDefects
        ? db
            .select({
              trcId: runDefectLinks.testRunCaseId,
              defectRef: runDefectLinks.defectRef,
              defectUrl: runDefectLinks.defectUrl,
              linkedBy: runDefectLinks.linkedBy,
              linkedAt: runDefectLinks.linkedAt,
              defectId: defects.id,
              ref: defects.defectRef,
              title: defects.title,
              status: defects.status,
              externalUrl: defects.externalUrl,
            })
            .from(runDefectLinks)
            .leftJoin(defects, eq(defects.id, runDefectLinks.defectId))
            // BUG-185: only links that are still linked.
            .where(and(inArray(runDefectLinks.testRunCaseId, trcIds), isNull(runDefectLinks.unlinkedAt)))
            .orderBy(asc(runDefectLinks.testRunCaseId), asc(runDefectLinks.linkedAt), asc(runDefectLinks.id))
        : Promise.resolve([]),
      wantRequirements
        ? db
            .select({
              caseId: caseRequirements.testCaseId,
              id: requirements.id,
              ref: requirements.requirementRef,
              title: requirements.title,
              status: requirements.status,
              externalUrl: requirements.externalUrl,
            })
            .from(caseRequirements)
            .innerJoin(requirements, eq(requirements.id, caseRequirements.requirementId))
            .where(and(inArray(caseRequirements.testCaseId, caseIds), eq(requirements.projectId, projectId)))
            .orderBy(asc(caseRequirements.testCaseId), asc(requirements.requirementRef))
        : Promise.resolve([]),
      wantComments
        ? db
            .select({
              trcId: runExecutionComments.testRunCaseId,
              userId: runExecutionComments.userId,
              content: runExecutionComments.content,
              createdAt: runExecutionComments.createdAt,
            })
            .from(runExecutionComments)
            .where(and(inArray(runExecutionComments.testRunCaseId, trcIds), eq(runExecutionComments.isDeleted, false)))
            .orderBy(asc(runExecutionComments.testRunCaseId), asc(runExecutionComments.createdAt), asc(runExecutionComments.id))
        : Promise.resolve([]),
      wantContent || wantComments
        ? db
            .select({
              id: runCaseStepSnapshots.id,
              trcId: runCaseStepSnapshots.testRunCaseId,
              action: runCaseStepSnapshots.action,
              expectedResult: runCaseStepSnapshots.expectedResult,
            })
            .from(runCaseStepSnapshots)
            .where(inArray(runCaseStepSnapshots.testRunCaseId, trcIds))
            .orderBy(asc(runCaseStepSnapshots.testRunCaseId), asc(runCaseStepSnapshots.position))
        : Promise.resolve([]),
      wantHistory ? loadResultHistory(projectId, run.id, caseIds) : Promise.resolve([] as HistoryRow[]),
      wantFields && fieldIds.length
        ? db
            .select({
              caseId: caseCustomFieldValues.caseId,
              fieldId: caseCustomFieldValues.fieldId,
              valueText: caseCustomFieldValues.valueText,
              valueNumber: caseCustomFieldValues.valueNumber,
              valueBoolean: caseCustomFieldValues.valueBoolean,
              valueJson: caseCustomFieldValues.valueJson,
            })
            .from(caseCustomFieldValues)
            .where(and(inArray(caseCustomFieldValues.caseId, caseIds), inArray(caseCustomFieldValues.fieldId, fieldIds)))
        : Promise.resolve([]),
      wantCaseAttachments
        ? db
            .select({ entityId: attachmentsMetadata.entityId, filename: attachmentsMetadata.filename })
            .from(attachmentsMetadata)
            .where(
              and(
                eq(attachmentsMetadata.projectId, projectId),
                eq(attachmentsMetadata.entityType, 'test_case'),
                inArray(attachmentsMetadata.entityId, caseIds),
                eq(attachmentsMetadata.isDeleted, false),
              ),
            )
            .orderBy(asc(attachmentsMetadata.entityId), asc(attachmentsMetadata.uploadedAt))
        : Promise.resolve([]),
    ])

    const snapIds = snapRows.map((s) => s.id)
    const [stepResults, resultAttRows] = await Promise.all([
      wantContent && snapIds.length
        ? selectInChunks(snapIds, (part) =>
            db
              .select({ stepSnapshotId: runStepResults.stepSnapshotId, status: runStepResults.status })
              .from(runStepResults)
              .where(inArray(runStepResults.stepSnapshotId, part)),
          )
        : Promise.resolve([] as { stepSnapshotId: string; status: string }[]),
      wantComments
        ? selectInChunks([...trcIds, ...snapIds], (part) =>
            db
              .select({
                entityType: attachmentsMetadata.entityType,
                entityId: attachmentsMetadata.entityId,
                filename: attachmentsMetadata.filename,
              })
              .from(attachmentsMetadata)
              .where(
                and(
                  eq(attachmentsMetadata.projectId, projectId),
                  inArray(attachmentsMetadata.entityType, ['test_run_case', 'run_step_result']),
                  inArray(attachmentsMetadata.entityId, part),
                  eq(attachmentsMetadata.isDeleted, false),
                ),
              )
              .orderBy(asc(attachmentsMetadata.uploadedAt), asc(attachmentsMetadata.id)),
          )
        : Promise.resolve([] as { entityType: string; entityId: string; filename: string }[]),
    ])

    const names = await userNameMap([
      ...page.map((c) => c.executedBy),
      ...defectRows.map((r) => r.linkedBy),
      ...commentRows.map((r) => r.userId),
      ...historyRows.map((r) => r.executedBy),
    ])
    const name = (id: string | null | undefined) => (id ? (names.get(id) ?? '') : '')

    const group = <T, K>(rows: T[], key: (r: T) => K): Map<K, T[]> => {
      const m = new Map<K, T[]>()
      for (const r of rows) {
        const k = key(r)
        const list = m.get(k)
        if (list) list.push(r)
        else m.set(k, [r])
      }
      return m
    }
    const defectsBy = group(defectRows, (r) => r.trcId)
    const reqsBy = group(reqRows, (r) => r.caseId)
    const commentsBy = group(commentRows, (r) => r.trcId)
    const snapsBy = group(snapRows, (r) => r.trcId)
    const historyBy = group(historyRows, (r) => r.testCaseId)
    const valuesBy = group(valueRows, (r) => r.caseId)
    const caseAttBy = group(caseAttRows, (r) => r.entityId)
    const resultBySnap = new Map(stepResults.map((r) => [r.stepSnapshotId, r.status]))
    const snapToTrc = new Map(snapRows.map((s) => [s.id, s.trcId]))
    const resultAttBy = new Map<string, string[]>()
    for (const a of resultAttRows) {
      const trcId = a.entityType === 'test_run_case' ? a.entityId : snapToTrc.get(a.entityId)
      if (!trcId) continue
      const list = resultAttBy.get(trcId) ?? []
      list.push(a.filename)
      resultAttBy.set(trcId, list)
    }

    for (const c of page) {
      const comments: ReportCase['comments'] = []
      if (wantComments) {
        if (c.comment && c.comment.trim()) comments.push({ text: c.comment, author: name(c.executedBy), at: c.executedAt })
        for (const r of commentsBy.get(c.id) ?? []) comments.push({ text: r.content, author: name(r.userId), at: r.createdAt })
      }
      const fields: ReportCase['fields'] = []
      if (wantFields) {
        const values = new Map((valuesBy.get(c.testCaseId) ?? []).map((v) => [v.fieldId, v]))
        for (const f of d.additionalFields) {
          if (f === 'type') fields.push({ label: 'Type', value: TYPE_LABEL[c.snapshotType] ?? c.snapshotType })
          else if (f === 'priority') fields.push({ label: 'Priority', value: PRIORITY_LABEL[c.snapshotPriority] ?? c.snapshotPriority })
          else if (f === 'automationStatus')
            fields.push({ label: 'Automation status', value: AUTOMATION_LABEL[c.automationStatus] ?? c.automationStatus })
          else if (f === 'tags') fields.push({ label: 'Tags', value: (c.snapshotTags ?? []).join(', ') })
          else {
            const id = customFieldId(f)
            const def = id ? customFields.get(id) : undefined
            if (!def) continue
            const v = values.get(def.id)
            let text = v ? customValueText(def.type, v) : ''
            if (def.type === 'boolean' && text) text = text === 'true' ? 'Yes' : 'No'
            fields.push({ label: def.name, value: text })
          }
        }
      }
      out.push({
        testRunCaseId: c.id,
        testCaseId: c.testCaseId,
        caseRef: c.caseRef,
        title: c.title,
        status: c.status,
        testedBy: name(c.executedBy),
        testedAt: c.executedAt,
        folderId: c.folderId,
        defects: (defectsBy.get(c.id) ?? []).map((r) => ({
          defectId: r.defectId,
          ref: r.ref ?? r.defectRef,
          title: r.title ?? '(external/legacy reference)',
          status: r.status ?? '',
          externalUrl: r.defectId ? r.externalUrl : r.defectUrl,
          reporter: name(r.linkedBy),
          linkedAt: r.linkedAt,
        })),
        requirements: (reqsBy.get(c.testCaseId) ?? []).map((r) => ({
          requirementId: r.id,
          ref: r.ref,
          title: r.title,
          status: r.status,
          externalUrl: r.externalUrl,
        })),
        comments,
        resultAttachments: wantComments ? (resultAttBy.get(c.id) ?? []) : [],
        content: wantContent
          ? {
              template: c.snapshotTemplate,
              preconditions: c.snapshotPreconditions,
              stepsText: c.snapshotStepsText,
              expectedResultText: c.snapshotExpectedResultText,
              steps: (snapsBy.get(c.id) ?? []).map((s) => ({
                action: s.action,
                expectedResult: s.expectedResult,
                result: resultBySnap.get(s.id) ?? 'not_run',
              })),
            }
          : null,
        history: (historyBy.get(c.testCaseId) ?? []).map((h) => ({
          runRef: h.runRef,
          status: h.status,
          testedBy: name(h.executedBy),
          testedAt: h.executedAt,
        })),
        fields,
        caseAttachments: (caseAttBy.get(c.testCaseId) ?? []).map((a) => a.filename),
      })
    }
  }
  return out
}

export async function loadAudit(runId: string): Promise<RunReportData['audit']> {
  // Every event of the run, oldest first, as the CSV's audit block reads them.
  const events = await db
    .select({
      at: runCaseEvents.at,
      actorId: runCaseEvents.actorId,
      event: runCaseEvents.event,
      fromStatus: runCaseEvents.fromStatus,
      toStatus: runCaseEvents.toStatus,
      testCaseId: testRunCases.testCaseId,
      snapshotCaseRef: testRunCases.snapshotCaseRef,
    })
    .from(runCaseEvents)
    .innerJoin(testRunCases, eq(testRunCases.id, runCaseEvents.testRunCaseId))
    .where(eq(testRunCases.testRunId, runId))
    .orderBy(asc(runCaseEvents.at), asc(runCaseEvents.testRunCaseId), asc(runCaseEvents.id))
  const names = await userNameMap(events.map((e) => e.actorId))
  return events.map((e) => ({
    at: e.at,
    by: e.actorId ? (names.get(e.actorId) ?? 'Unknown') : 'Unknown',
    caseRef: e.snapshotCaseRef ?? e.testCaseId,
    from: e.fromStatus ? (RESULT_LABEL[e.fromStatus] ?? 'Not run') : 'Not run',
    to: e.toStatus ? (RESULT_LABEL[e.toStatus] ?? 'Not run') : 'Not run',
    event: e.event === 'created' ? 'created' : 'result',
  }))
}

// ── Entry points ────────────────────────────────────────────────────────────

async function buildRunData(input: {
  projectId: string
  header: ReportHeader
  run: ReportRun
  cases: LightCase[]
  options: RunReportOptions
  filter: ResolvedFilter
  folderPaths: Map<string, string[]>
  generatedAt: Date
}): Promise<RunReportData> {
  const { run, options } = input
  const [counts, cases, audit] = await Promise.all([
    loadCounts(run.id),
    loadCaseDetails(input.projectId, run, input.cases, options, input.filter.customFields),
    options.auditTrail ? loadAudit(run.id) : Promise.resolve(null),
  ])
  return {
    orgName: input.header.orgName,
    projectName: input.header.projectName,
    projectKey: input.header.projectKey,
    generatedAt: input.generatedAt,
    generatedBy: input.header.generatedBy,
    run,
    counts,
    cases,
    folderPaths: input.folderPaths,
    audit,
  }
}

/** The run report's data; 422 REPORT_TOO_LARGE before any detail is loaded when the cap is passed. */
export async function loadRunReportData(input: {
  projectId: string
  actorId: string
  runId: string
  options: RunReportOptions
  scopedCaseIds: string[] | undefined
}): Promise<RunReportData> {
  const [run] = await loadReportRuns(input.projectId, [input.runId])
  if (!run) throw new ReportServiceError('Test run not found.', 'RUN_NOT_FOUND')
  const filter = await resolveReportFilter(input.projectId, input.options.filter, [run.id], input.options.details.additionalFields)
  const cases = await selectReportCases(run.id, filter, input.scopedCaseIds)
  if (input.options.caseDetails && cases.length > REPORT_CASE_CAP) {
    throw new ReportServiceError(reportTooLargeMessage(cases.length), 'REPORT_TOO_LARGE')
  }
  const [header, folderPaths] = await Promise.all([
    loadReportHeader(input.projectId, input.actorId),
    input.options.caseDetails && input.options.details.folders
      ? loadFolderPaths(input.projectId)
      : Promise.resolve(new Map<string, string[]>()),
  ])
  return buildRunData({
    projectId: input.projectId,
    header,
    run,
    cases,
    options: input.options,
    filter,
    folderPaths,
    generatedAt: new Date(),
  })
}

/** The plan in the project and not in the Recycle Bin, else 404 PLAN_NOT_FOUND. */
export async function loadReportPlan(projectId: string, planId: string) {
  const [plan] = await db
    .select({
      id: testPlans.id,
      planRef: testPlans.planRef,
      title: testPlans.title,
      description: testPlans.description,
      createdAt: testPlans.createdAt,
      createdBy: testPlans.createdBy,
    })
    .from(testPlans)
    .where(and(eq(testPlans.id, planId), eq(testPlans.projectId, projectId), isNull(testPlans.recycledAt)))
    .limit(1)
  if (!plan) throw new ReportServiceError('Test plan not found.', 'PLAN_NOT_FOUND')
  return plan
}

/**
 * The plan report's data: each chosen run (Active or Closed, of this plan) in
 * the run report's shape, oldest first. The cap counts across the chosen runs.
 */
export async function loadPlanReportData(input: {
  projectId: string
  actorId: string
  planId: string
  runIds: string[]
  options: RunReportOptions
}): Promise<PlanReportData> {
  const plan = await loadReportPlan(input.projectId, input.planId)
  const planRuns = await db
    .select({ id: testRuns.id })
    .from(testRuns)
    .where(and(eq(testRuns.projectId, input.projectId), eq(testRuns.testPlanId, plan.id), ne(testRuns.status, 'archived')))
  const allowed = new Set(planRuns.map((r) => r.id))
  const wanted = [...new Set(input.runIds)]
  if (wanted.length === 0) invalid('Choose at least one test run.')
  for (const id of wanted) {
    if (!allowed.has(id)) invalid('A chosen test run is not an Active or Closed run of this test plan.')
  }
  const runs = await loadReportRuns(input.projectId, wanted)
  const filter = await resolveReportFilter(input.projectId, input.options.filter, wanted, input.options.details.additionalFields)
  const casesByRun: LightCase[][] = []
  let total = 0
  for (const run of runs) {
    const cases = await selectReportCases(run.id, filter, undefined)
    casesByRun.push(cases)
    total += cases.length
  }
  if (input.options.caseDetails && total > REPORT_CASE_CAP) {
    throw new ReportServiceError(reportTooLargeMessage(total, true), 'REPORT_TOO_LARGE')
  }
  const [header, folderPaths, creator] = await Promise.all([
    loadReportHeader(input.projectId, input.actorId),
    input.options.caseDetails && input.options.details.folders
      ? loadFolderPaths(input.projectId)
      : Promise.resolve(new Map<string, string[]>()),
    userNameMap([plan.createdBy]),
  ])
  const generatedAt = new Date()
  const data: RunReportData[] = []
  for (let i = 0; i < runs.length; i++) {
    data.push(
      await buildRunData({
        projectId: input.projectId,
        header,
        run: runs[i]!,
        cases: casesByRun[i]!,
        options: input.options,
        filter,
        folderPaths,
        generatedAt,
      }),
    )
  }
  return {
    orgName: header.orgName,
    projectName: header.projectName,
    projectKey: header.projectKey,
    generatedAt,
    generatedBy: header.generatedBy,
    plan: {
      id: plan.id,
      planRef: plan.planRef,
      title: plan.title,
      description: plan.description,
      createdAt: plan.createdAt,
      createdBy: plan.createdBy ? (creator.get(plan.createdBy) ?? '') : '',
    },
    runs: data,
  }
}
