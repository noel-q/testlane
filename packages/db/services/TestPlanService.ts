/**
 * TestPlanService.ts
 * Testlane — Service layer
 *
 * Test Plans (Phase 3 of mvp-backend). Modeled on TestCaseService.ts's shape
 * (assertMinProjectRole() for RBAC, a typed XxxServiceError, ref_counters-based
 * ref generation via db.transaction).
 *
 * Deliberate scope decision (see internal notes for the full write-up
 * — flagged here so it isn't silently re-derived or contradicted later):
 *
 *   The frontend prototype's TestPlan (apps/web/src/fresh/data/demo-model.ts)
 *   is a dynamic, query-based model: a plan stores `queries: TestQuery[]`
 *   (condition / folder / static groups). Authored definitions persist on
 *   `test_plans.query_definition`. Resolution is now server-authoritative:
 *   `resolvePlanQueryDefinition` evaluates the stored definition via the
 *   shared predicate module (`packages/db/src/predicates/`, mode
 *   `plan-parity`, `emptyMeans: 'none'`) and rewrites `test_plan_cases`.
 *   TestRunService.createRun() still snapshots `test_plan_cases` — that table
 *   remains the run-spawn source of truth; the server, not the browser, is
 *   what fills it.
 *
 *   Plan ref format: 'PLAN-' + zero-padded 3-digit number (e.g. 'PLAN-001'),
 *   matching the seed data's existing convention exactly (unlike Phase 2's
 *   case refs, which deliberately used the seed's unpadded convention instead
 *   — the two entity types simply have different existing conventions).
 *
 *   "Delete" = recycle (status = 'archived' + recycledAt/recycledBy). The
 *   plan sits in the Recycle Bin until restored or a Super Admin purges it.
 *   Restore returns the plan to statusBeforeRecycle (the status captured at
 *   recycle time — draft, active, or archived), falling back to 'active'
 *   only when that column is NULL (rows recycled before the column existed).
 *   Permanent archive is archivePlan() (status archived, recycledAt NULL).
 *   Nothing expires (G7); a Super Admin purge, at any time, is a real row
 *   DELETE with the plan's report shares and recent views — safe:
 *   test_plan_cases CASCADE, test_runs.testPlanId and scheduled_runs.testPlanId
 *   SET NULL.
 */

import { and, asc, eq, inArray, isNull, ne, sql } from 'drizzle-orm'
import {
  folders,
  projects,
  recentViews,
  reportShares,
  testCases,
  testPlanCases,
  testPlans,
  users,
  type NewTestPlan,
  type NewTestPlanCase,
  type TestQueryDefinition,
} from '../schema'
import { db } from '../src/index'
import { logger } from '../src/logger'
import {
  resolvePlanQueries,
  toPlanQueryPreview,
  type PlanCaseRecord,
  type PlanQueryPreview,
  type PlanQueryResolution,
} from '../src/predicates'
import { assertPermission, assertSuperAdminForPurge } from '../src/rbac/assert-min-role'
import { projectOrgUsers } from '../src/rbac/project-org-users'
import { chunk as chunkArray, forEachChunk, INSERT_CHUNK, MAX_IN_LIST } from '../src/utils/chunk'
import { createId } from '../src/utils/id'
import {
  assertImportWrite,
  assertUsersInActorOrg,
  importAuditMetadata,
  isDuplicateKeyOn,
  readExternalRef,
  readImportDates,
  suppliedImportFields,
  type ExistingFlag,
  type ExternalRef,
} from '../src/import/import-fields'
import { pickAuditOldValue, recordAudit } from './AuditService'
import {
  assertPlanNotBuilding,
  assertPlanWritable,
  BUILDING_PLAN,
  buildingPlanSql,
  findPlanBuildJob,
  isBuildingPlan,
  PlanBuildingError,
} from '../src/plans/plan-guard'
import { JobInProgressError } from '../src/bulk-jobs/job-guard'
import { REMOVE_CHUNK, type RemoveImportCreatedInput, type RemoveImportCreatedResult } from '../src/import/created-entities'
import {
  RecycleBinServiceError,
  RECYCLE_BIN_LISTERS,
  type RecycleBinRow,
  type PurgeResult,
} from './RecycleBinService'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type PlanStatus = 'draft' | 'active' | 'archived'

export interface PlanSummary {
  id: string
  planRef: string
  projectId: string
  title: string
  description: string | null
  status: PlanStatus
  environment: string | null
  ownerId: string | null
  assigneeIds: string[]
  createdBy: string | null
  /**
   * WI-106: the creator's name and whether they're active, looked up by id within the org (an imported author is
   * often a deactivated non-member). Both null when there is no creator or the user row is gone.
   */
  createdByName: string | null
  createdByIsActive: boolean | null
  /**
   * The authored TestQuery[] definition (GAP-01). NULL when the plan has no
   * stored definition — the frontend then synthesizes a static group from
   * caseIds. Definitions still round-trip verbatim; the server now also
   * interprets them via `packages/db/src/predicates/` (plan-parity).
   */
  queryDefinition: TestQueryDefinition[] | null
  caseCount: number
  createdAt: Date
  updatedAt: Date
  /** WI-90: the importer's source id; null when the plan wasn't imported. */
  externalSource: string | null
  externalId: string | null
}

export interface PlanCaseRow {
  testCaseId: string
  caseRef: string
  title: string
  position: number
}

export interface PlanDetail extends PlanSummary {
  cases: PlanCaseRow[]
}

/**
 * listPlans() row: the summary only, with `caseCount` (BUG-301: no case ids; a plan's ids come from
 * `getPlan` or `listPlanCaseIds`).
 */
export type PlanListItem = PlanSummary

export interface CreatePlanInput {
  actorId: string
  projectId: string
  title: string
  description?: string
  environment?: string
  ownerId?: string
  assigneeIds?: string[]
  caseIds?: string[]
  queryDefinition?: TestQueryDefinition[] | null
  /** WI-90: import-only; needs the import permission. */
  externalSource?: string
  externalId?: string
  /**
   * WI-94: import-only original author (a user of the org, active or not) and dates (ISO 8601 strings).
   * `ownerId` is not import-only and keeps its own rule: it and `assigneeIds` must be active users of the project's
   * organisation, or Super Admins (BUG-557, the run-assignee rule).
   */
  createdBy?: string
  createdAt?: string
  updatedAt?: string
}

export interface UpdatePlanInput {
  actorId: string
  projectId: string
  planId: string
  patch: Partial<{
    title: string
    description: string | null
    status: PlanStatus
    environment: string | null
    ownerId: string | null
    assigneeIds: string[]
    queryDefinition: TestQueryDefinition[] | null
  }>
}

export interface SetPlanCasesInput {
  actorId: string
  projectId: string
  planId: string
  caseIds: string[]
  /** F1/FU-1: the plan_set_cases job's own call; its plan may be building. */
  exceptJobId?: string
}

export interface ArchivePlanInput {
  actorId: string
  projectId: string
  planId: string
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type TestPlanServiceErrorCode =
  | 'PROJECT_NOT_FOUND'
  | 'PLAN_NOT_FOUND'
  | 'PLAN_IN_RECYCLE_BIN'
  | 'PLAN_NOT_ARCHIVED'
  | 'CASES_UNAVAILABLE'
  | 'DUPLICATE_PLAN_REF'
  | 'REF_COUNTER_TIMEOUT'
  | 'INVALID_ASSIGNEES'
  | 'TRANSACTION_FAILED'

export class TestPlanServiceError extends Error {
  constructor(
    message: string,
    public readonly code: TestPlanServiceErrorCode,
  ) {
    super(message)
    this.name = 'TestPlanServiceError'
  }
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function isDuplicateKeyError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'errno' in err &&
    (err as { errno: number }).errno === 1062
  )
}

function isLockTimeoutError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'errno' in err &&
    (err as { errno: number }).errno === 1205
  )
}

async function assertProjectExists(projectId: string): Promise<void> {
  const [project] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1)
  if (!project) {
    throw new TestPlanServiceError('Project not found.', 'PROJECT_NOT_FOUND')
  }
}

/**
 * Atomically generate the next plan_ref for a project. Mirrors
 * TestCaseService.generateCaseRef() / TestRunService.generateRunRef(), but
 * for entity_type='plan' and the zero-padded 'PLAN-<nnn>' format (matches the
 * seed data's existing PLAN-001 convention — see file header for why this
 * differs from Phase 2's unpadded case-ref choice).
 */
async function generatePlanRef(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  projectId: string,
): Promise<string> {
  await tx.execute(sql`
    INSERT INTO ref_counters (project_id, entity_type, next_value)
    VALUES (${projectId}, 'plan', 1)
    ON DUPLICATE KEY UPDATE next_value = next_value + 0
  `)

  const counterResult = await tx.execute(sql`
    SELECT next_value
    FROM ref_counters
    WHERE project_id = ${projectId} AND entity_type = 'plan'
    FOR UPDATE
  `)

  const rows = counterResult[0] as unknown as Array<{ next_value: number }>
  const counterRow = rows[0]

  if (!counterRow) {
    throw new TestPlanServiceError(
      'Failed to initialise ref counter — counter row missing.',
      'REF_COUNTER_TIMEOUT',
    )
  }

  const currentRef = counterRow.next_value

  await tx.execute(sql`
    UPDATE ref_counters
    SET next_value = next_value + 1
    WHERE project_id = ${projectId} AND entity_type = 'plan'
  `)

  return `PLAN-${String(currentRef).padStart(3, '0')}`
}

const PLAN_LIST_COLUMNS = {
  id: testPlans.id,
  planRef: testPlans.planRef,
  projectId: testPlans.projectId,
  title: testPlans.title,
  description: testPlans.description,
  status: testPlans.status,
  environment: testPlans.environment,
  ownerId: testPlans.ownerId,
  createdBy: testPlans.createdBy,
  assigneeIds: testPlans.assigneeIds,
  queryDefinition: testPlans.queryDefinition,
  createdAt: testPlans.createdAt,
  updatedAt: testPlans.updatedAt,
  externalSource: testPlans.externalSource,
  externalId: testPlans.externalId,
} as const

type PlanSummarySource = {
  id: string
  planRef: string
  projectId: string
  title: string
  description: string | null
  status: string
  environment: string | null
  ownerId: string | null
  assigneeIds: string[] | null
  createdBy: string | null
  queryDefinition: TestQueryDefinition[] | null
  createdAt: Date
  updatedAt: Date
  externalSource: string | null
  externalId: string | null
}

type PlanCreators = Map<string, { name: string; isActive: boolean }>

/**
 * WI-106: the creators of a set of plans, in one `users` query by id (not through membership). No org
 * filter: the ids come from the project's own plans, and a Super Admin's name shows in any org (WI-109).
 */
async function loadPlanCreators(createdByIds: Array<string | null>): Promise<PlanCreators> {
  const unique = [...new Set(createdByIds.filter((id): id is string => !!id))]
  if (unique.length === 0) return new Map()
  const rows = await db
    .select({ id: users.id, name: users.name, isActive: users.isActive })
    .from(users)
    .where(inArray(users.id, unique))
  return new Map(rows.map((u) => [u.id, { name: u.name, isActive: u.isActive }]))
}

function toPlanSummary(row: PlanSummarySource, caseCount: number, creators: PlanCreators): PlanSummary {
  const creator = row.createdBy ? creators.get(row.createdBy) : undefined
  return {
    id: row.id,
    planRef: row.planRef,
    projectId: row.projectId,
    title: row.title,
    description: row.description,
    status: row.status as PlanStatus,
    environment: row.environment,
    ownerId: row.ownerId,
    assigneeIds: (row.assigneeIds as string[]) ?? [],
    createdBy: row.createdBy,
    createdByName: creator?.name ?? null,
    createdByIsActive: creator ? creator.isActive : null,
    queryDefinition: (row.queryDefinition as TestQueryDefinition[] | null) ?? null,
    caseCount,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    externalSource: row.externalSource,
    externalId: row.externalId,
  }
}


type PlanWriteClient = Parameters<Parameters<typeof db.transaction>[0]>[0] | typeof db

/** Insert test_plan_cases rows for a set of case ids, in the given order, from `startPosition` (default 0). */
async function insertPlanCaseRows(
  tx: PlanWriteClient,
  planId: string,
  caseIds: string[],
  addedBy: string,
  startPosition = 0,
): Promise<void> {
  if (caseIds.length === 0) return
  const rows: NewTestPlanCase[] = caseIds.map((testCaseId, i) => ({
    id: createId(),
    testPlanId: planId,
    testCaseId,
    position: startPosition + i,
    addedBy,
  }))
  // Insert in chunks of 100 to avoid max_allowed_packet limits.
  // Each chunk is a single multi-row INSERT.
  for (const chunk of chunkArray(rows, INSERT_CHUNK)) {
    await tx.insert(testPlanCases).values(chunk)
  }
}

/**
 * Throws CASES_UNAVAILABLE unless every id is a case of the project. Counts a
 * chunk at a time (F1), so 125,000 ids never go into one statement.
 */
async function assertCasesInProject(projectId: string, caseIds: string[]): Promise<void> {
  let found = 0
  await forEachChunk(caseIds, async (part) => {
    const [row] = await db
      .select({ n: sql<number>`COUNT(*)` })
      .from(testCases)
      .where(and(eq(testCases.projectId, projectId), inArray(testCases.id, part)))
    found += Number(row?.n ?? 0)
  })
  if (found !== caseIds.length) {
    throw new TestPlanServiceError(
      'One or more case IDs do not belong to this project.',
      'CASES_UNAVAILABLE',
    )
  }
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/**
 * List a project's plans, each with its `caseCount` (BUG-301: counted in SQL, as getPlanSummary counts; the
 * case ids aren't in the list, however large the plans; `listPlanCaseIds` and `getPlan` answer them).
 * Default list excludes status `archived` (both permanently archived and
 * Recycle Bin rows). Pass `archived: true` for permanently archived plans
 * only (status `archived` and `recycledAt` NULL).
 *
 * PERF-3a: ordered by plan_ref (served by plan_project_ref_unique). Optional
 * limit/offset return a page; omitting limit keeps the unbounded response.
 *
 * WI-21: `planRef` returns at most the one plan with that ref, active or permanently archived (Recycle Bin
 * plans excluded), ignoring `archived`, `limit` and `offset`: one index read on plan_project_ref_unique. The
 * WI-90 import-id lookup (`externalRef`) wins when both are given.
 */
export async function listPlans(
  actorId: string,
  projectId: string,
  opts?: { limit?: number; offset?: number; archived?: boolean; externalRef?: ExternalRef; planRef?: string },
): Promise<{ plans: PlanListItem[]; hasMore: boolean }> {
  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'testPlans', 'view')

  // WI-90: with an import id, only that plan, archived included (recycled still excluded).
  const ref = opts?.externalRef
  const byPlanRef = !ref && opts?.planRef !== undefined
  const statusFilter = ref
    ? and(isNull(testPlans.recycledAt), eq(testPlans.externalSource, ref.externalSource), eq(testPlans.externalId, ref.externalId))
    : byPlanRef
      ? and(isNull(testPlans.recycledAt), eq(testPlans.planRef, opts!.planRef!))
      : opts?.archived
        ? and(eq(testPlans.status, 'archived'), isNull(testPlans.recycledAt))
        : ne(testPlans.status, 'archived')

  const query = db
    .select(PLAN_LIST_COLUMNS)
    .from(testPlans)
    .where(and(eq(testPlans.projectId, projectId), statusFilter))
    .orderBy(testPlans.planRef)

  const rows =
    opts?.limit === undefined || byPlanRef
      ? await query
      : await query.limit(opts.limit).offset(opts.offset ?? 0)
  if (rows.length === 0) return { plans: [], hasMore: false }

  // BUG-301: one grouped count per page of plans (joined to test_cases as getPlanSummary counts), never the rows.
  const countByPlan = new Map<string, number>()
  for (const planIds of chunkArray(rows.map((r) => r.id), MAX_IN_LIST)) {
    const counted = await db
      .select({ testPlanId: testPlanCases.testPlanId, n: sql<number>`COUNT(*)` })
      .from(testPlanCases)
      .innerJoin(testCases, eq(testCases.id, testPlanCases.testCaseId))
      .where(inArray(testPlanCases.testPlanId, planIds))
      .groupBy(testPlanCases.testPlanId)
    for (const c of counted) countByPlan.set(c.testPlanId, Number(c.n))
  }

  const creators = await loadPlanCreators(rows.map((row) => row.createdBy))

  return {
    plans: rows.map((row) => toPlanSummary(row, countByPlan.get(row.id) ?? 0, creators)),
    hasMore: !byPlanRef && opts?.limit !== undefined && rows.length === opts.limit,
  }
}

export async function getPlan(
  actorId: string,
  projectId: string,
  planId: string,
): Promise<PlanDetail> {
  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'testPlans', 'view')

  const [row] = await db
    .select()
    .from(testPlans)
    .where(and(eq(testPlans.id, planId), eq(testPlans.projectId, projectId)))
    .limit(1)

  if (!row) {
    throw new TestPlanServiceError('Test plan not found.', 'PLAN_NOT_FOUND')
  }
  // F1/FU-1: a plan still being built is no deep link's to read.
  await assertPlanNotBuilding(row)

  const caseRows = await db
    .select({
      testCaseId: testPlanCases.testCaseId,
      position: testPlanCases.position,
      caseRef: testCases.caseRef,
      title: testCases.title,
    })
    .from(testPlanCases)
    .innerJoin(testCases, eq(testCases.id, testPlanCases.testCaseId))
    .where(eq(testPlanCases.testPlanId, planId))
    .orderBy(testPlanCases.position)

  const creators = await loadPlanCreators([row.createdBy])

  return {
    ...toPlanSummary(row, caseRows.length, creators),
    cases: caseRows,
  }
}

/**
 * BUG-216: what every plan write answers with: the plan's fields and its case count, a few hundred bytes whatever
 * the plan's size. The count joins `test_cases` as `getPlan` does, so it equals `getPlan(...).cases.length`. Call it
 * after the write's own permission check; the read check here is the same as `getPlan`'s.
 */
/**
 * BUG-301: a plan's member case ids in position order, ids only (`GET …/plans/{planId}/cases`). The Plans screen
 * reads it for a plan with no stored query, whose ids the list no longer carries.
 */
export async function listPlanCaseIds(actorId: string, projectId: string, planId: string): Promise<string[]> {
  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'testPlans', 'view')

  const [row] = await db
    .select({ id: testPlans.id, status: testPlans.status, recycledAt: testPlans.recycledAt, recycledBy: testPlans.recycledBy })
    .from(testPlans)
    .where(and(eq(testPlans.id, planId), eq(testPlans.projectId, projectId)))
    .limit(1)
  if (!row) {
    throw new TestPlanServiceError('Test plan not found.', 'PLAN_NOT_FOUND')
  }
  await assertPlanNotBuilding(row)

  const ids = await db
    .select({ testCaseId: testPlanCases.testCaseId })
    .from(testPlanCases)
    // Joined as the count is, so the ids and the list's caseCount agree.
    .innerJoin(testCases, eq(testCases.id, testPlanCases.testCaseId))
    .where(eq(testPlanCases.testPlanId, planId))
    .orderBy(testPlanCases.position)
  return ids.map((r) => r.testCaseId)
}

export async function getPlanSummary(
  actorId: string,
  projectId: string,
  planId: string,
  opts: { exceptJobId?: string } = {},
): Promise<PlanSummary> {
  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'testPlans', 'view')

  const [row] = await db
    .select()
    .from(testPlans)
    .where(and(eq(testPlans.id, planId), eq(testPlans.projectId, projectId)))
    .limit(1)

  if (!row) {
    throw new TestPlanServiceError('Test plan not found.', 'PLAN_NOT_FOUND')
  }
  await assertPlanNotBuilding(row, opts)

  const [counted] = await db
    .select({ n: sql<number>`COUNT(*)` })
    .from(testPlanCases)
    .innerJoin(testCases, eq(testCases.id, testPlanCases.testCaseId))
    .where(eq(testPlanCases.testPlanId, planId))

  const creators = await loadPlanCreators([row.createdBy])
  return toPlanSummary(row, Number(counted?.n ?? 0), creators)
}

// ---------------------------------------------------------------------------
// Query resolution (shared predicate module, plan-parity)
// ---------------------------------------------------------------------------

async function loadPlanResolutionInputs(
  projectId: string,
  queries: TestQueryDefinition[],
): Promise<{
  cases: PlanCaseRecord[]
  folderNodes: Array<{ id: string; parentId: string | null }>
}> {
  // F1: static and folder queries read only the id and folder, so a
  // 125,000-case project holds two short strings per case; condition queries
  // also load the fields their predicates read. Ordered as the Test Cases
  // list's manual order (position, createdAt, id): the old select had no
  // ORDER BY, so a plan's order depended on the index MySQL picked.
  const needsFields = queries.some((query) => query.type === 'condition')
  const inProject = and(eq(testCases.projectId, projectId), eq(testCases.isArchived, false))
  const [caseRows, folderRows] = await Promise.all([
    needsFields
      ? db
          .select({
            id: testCases.id,
            title: testCases.title,
            caseRef: testCases.caseRef,
            priority: testCases.priority,
            type: testCases.type,
            tags: testCases.tags,
            folderId: testCases.folderId,
            assigneeName: users.name,
          })
          .from(testCases)
          .leftJoin(users, eq(users.id, testCases.assignedTo))
          .where(inProject)
          .orderBy(asc(testCases.position), asc(testCases.createdAt), asc(testCases.id))
      : db
          .select({ id: testCases.id, folderId: testCases.folderId })
          .from(testCases)
          .where(inProject)
          .orderBy(asc(testCases.position), asc(testCases.createdAt), asc(testCases.id)),
    db
      .select({ id: folders.id, parentId: folders.parentId })
      .from(folders)
      .where(and(eq(folders.projectId, projectId), isNull(folders.recycledAt))),
  ])

  const cases: PlanCaseRecord[] = caseRows.map((row) => {
    const full = row as Partial<{
      title: string
      caseRef: string
      priority: string
      type: string
      tags: unknown
      assigneeName: string | null
    }> & { id: string; folderId: string | null }
    return {
      id: full.id,
      title: full.title ?? '',
      caseKey: full.caseRef || full.id,
      priority: full.priority ?? '',
      type: full.type ?? '',
      assignee: full.assigneeName ?? '',
      tags: (full.tags as string[] | null) ?? [],
      folderId: full.folderId,
    }
  })

  return { cases, folderNodes: folderRows }
}

/**
 * Evaluate a stored (or preview) query definition against current cases.
 * Always uses mode: 'plan-parity' and emptyMeans: 'none'.
 */
export async function resolvePlanQueryDefinition(
  projectId: string,
  queries: TestQueryDefinition[],
): Promise<PlanQueryResolution> {
  const { cases, folderNodes } = await loadPlanResolutionInputs(projectId, queries)
  return resolvePlanQueries(queries, cases, folderNodes)
}

/** Preview: resolve without writing. Viewer+. */
export async function previewPlanQueryDefinition(
  actorId: string,
  projectId: string,
  queries: TestQueryDefinition[],
): Promise<PlanQueryPreview> {
  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'testPlans', 'view')
  // BUG-301: counts in full, lists cut to MAX_IN_LIST (the editor sends this 250 ms after every edit).
  return toPlanQueryPreview(await resolvePlanQueryDefinition(projectId, queries), MAX_IN_LIST)
}

/**
 * N-BUG-15: a plan with no stored query (null or []) was made from explicit case ids (API, importer), so those
 * ids are the plan: re-resolving it keeps its cases rather than resolving nothing and emptying it.
 */
function hasStoredQuery(queryDefinition: unknown): queryDefinition is TestQueryDefinition[] {
  return Array.isArray(queryDefinition) && queryDefinition.length > 0
}

/**
 * Re-resolve the plan's stored query_definition and rewrite test_plan_cases.
 * A plan with no stored query keeps its cases untouched (N-BUG-15).
 * Contributor+. Used on plan write and immediately before run spawn.
 */
export async function persistResolvedPlanCases(
  actorId: string,
  projectId: string,
  planId: string,
  opts: { exceptJobId?: string } = {},
): Promise<PlanSummary> {
  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'testPlans', 'edit')

  const [existing] = await db
    .select({
      id: testPlans.id,
      planRef: testPlans.planRef,
      queryDefinition: testPlans.queryDefinition,
      status: testPlans.status,
      recycledAt: testPlans.recycledAt,
      recycledBy: testPlans.recycledBy,
    })
    .from(testPlans)
    .where(and(eq(testPlans.id, planId), eq(testPlans.projectId, projectId)))
    .limit(1)
  if (!existing) {
    throw new TestPlanServiceError('Test plan not found.', 'PLAN_NOT_FOUND')
  }
  await assertPlanWritable(existing, opts)

  if (!hasStoredQuery(existing.queryDefinition)) {
    return getPlanSummary(actorId, projectId, planId, { exceptJobId: opts.exceptJobId })
  }
  const queries = existing.queryDefinition as TestQueryDefinition[]
  const { caseIds } = await resolvePlanQueryDefinition(projectId, queries)
  return setPlanCases({ actorId, projectId, planId, caseIds, exceptJobId: opts.exceptJobId })
}

/** Same resolve as persistResolvedPlanCases, but only the resulting size. */
export async function countResolvedPlanCases(
  actorId: string,
  projectId: string,
  planId: string,
): Promise<number> {
  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'testPlans', 'edit')

  const [existing] = await db
    .select({
      id: testPlans.id,
      queryDefinition: testPlans.queryDefinition,
      status: testPlans.status,
      recycledAt: testPlans.recycledAt,
      recycledBy: testPlans.recycledBy,
    })
    .from(testPlans)
    .where(and(eq(testPlans.id, planId), eq(testPlans.projectId, projectId)))
    .limit(1)
  if (!existing) {
    throw new TestPlanServiceError('Test plan not found.', 'PLAN_NOT_FOUND')
  }
  await assertPlanWritable(existing)
  if (!hasStoredQuery(existing.queryDefinition)) {
    const [counted] = await db
      .select({ n: sql<number>`COUNT(*)` })
      .from(testPlanCases)
      .where(eq(testPlanCases.testPlanId, planId))
    return Number(counted?.n ?? 0)
  }
  const queries = existing.queryDefinition as TestQueryDefinition[]
  const { caseIds } = await resolvePlanQueryDefinition(projectId, queries)
  return caseIds.length
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

/** WI-90: the id of the project's plan with this import id (archived and recycled included, as the unique index). */
async function findPlanIdByExternalRef(projectId: string, ref: ExternalRef): Promise<string | null> {
  const [row] = await db
    .select({ id: testPlans.id })
    .from(testPlans)
    .where(and(eq(testPlans.projectId, projectId), eq(testPlans.externalSource, ref.externalSource), eq(testPlans.externalId, ref.externalId)))
    .limit(1)
  return row?.id ?? null
}

export async function createPlan(input: CreatePlanInput): Promise<PlanSummary & ExistingFlag> {
  const {
    actorId,
    projectId,
    title,
    description,
    environment,
    ownerId,
    assigneeIds = [],
    caseIds = [],
    queryDefinition,
  } = input

  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'testPlans', 'create')
  const externalRef = readExternalRef(input)
  const importSupplied = suppliedImportFields(input, ['createdAt', 'createdBy', 'updatedAt', 'externalSource', 'externalId'])
  if (importSupplied.length > 0) await assertImportWrite(actorId)
  // WI-94: an import's original author and dates, written as given.
  const importDates = readImportDates(input)
  if (input.createdBy !== undefined) await assertUsersInActorOrg(actorId, [input.createdBy])
  // BUG-557: only the ids sent; an omitted ownerId defaults to the actor and isn't checked.
  await assertPlanUsersInOrg(projectId, [...(ownerId ? [ownerId] : []), ...assigneeIds])
  // WI-90: a re-sent create with the same import id returns the plan it made.
  if (externalRef) {
    const foundId = await findPlanIdByExternalRef(projectId, externalRef)
    if (foundId) return { ...(await getPlanSummary(actorId, projectId, foundId)), existing: true }
  }

  const resolvedCaseIds =
    queryDefinition && queryDefinition.length > 0
      ? (await resolvePlanQueryDefinition(projectId, queryDefinition)).caseIds
      : caseIds

  if (resolvedCaseIds.length > 0) {
    await assertCasesInProject(projectId, resolvedCaseIds)
  }

  const newPlanId = createId()
  // F1: more than MAX_IN_LIST cases are written a chunk per transaction after
  // the plan row, never one transaction around 100,000 rows; a failure part-way
  // deletes the plan again (its cases cascade).
  const chunked = resolvedCaseIds.length > MAX_IN_LIST

  const auditPlanCreated = (ref: string, tx?: Parameters<Parameters<typeof db.transaction>[0]>[0]) =>
    recordAudit(
      {
        projectId,
        entityType: 'test_plan',
        entityId: newPlanId,
        action: 'plan.created',
        actorId,
        newValue: { planRef: ref, title, environment: environment ?? null, caseCount: resolvedCaseIds.length },
        ...(importSupplied.length > 0
          ? { metadata: importAuditMetadata(undefined, { importSupplied, ...(externalRef ?? {}) }) }
          : {}),
      },
      tx,
    )

  try {
    const planRef = await db.transaction(async (tx) => {
      const ref = await generatePlanRef(tx, projectId)

      const newPlan: NewTestPlan = {
        id: newPlanId,
        planRef: ref,
        projectId,
        title,
        description: description ?? null,
        status: 'draft',
        environment: environment ?? null,
        ownerId: ownerId ?? actorId,
        createdBy: input.createdBy ?? actorId,
        assigneeIds,
        queryDefinition: queryDefinition ?? null,
        ...importDates,
        ...(externalRef ?? {}),
      }
      await tx.insert(testPlans).values(newPlan)
      if (chunked) return ref

      await insertPlanCaseRows(tx, newPlanId, resolvedCaseIds, actorId)
      await auditPlanCreated(ref, tx)
      return ref
    })
    if (chunked) {
      try {
        let position = 0
        await forEachChunk(resolvedCaseIds, async (part) => {
          await db.transaction((tx) => insertPlanCaseRows(tx, newPlanId, part, actorId, position))
          position += part.length
        })
        await auditPlanCreated(planRef)
      } catch (err) {
        await db.delete(testPlans).where(eq(testPlans.id, newPlanId)).catch((cleanupErr: unknown) =>
          logger.error('[TestPlanService] could not remove a partly created plan', {
            planId: newPlanId,
            error: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
          }),
        )
        throw err
      }
    }
  } catch (err: unknown) {
    if (isLockTimeoutError(err)) {
      throw new TestPlanServiceError(
        'Timed out acquiring the plan reference counter lock. Try again.',
        'REF_COUNTER_TIMEOUT',
      )
    }
    // WI-90: a concurrent create with the same import id won the race; return its plan.
    if (externalRef && isDuplicateKeyOn(err, 'plan_project_external_unique')) {
      const foundId = await findPlanIdByExternalRef(projectId, externalRef)
      if (foundId) return { ...(await getPlanSummary(actorId, projectId, foundId)), existing: true }
    }
    if (isDuplicateKeyError(err)) {
      throw new TestPlanServiceError('Duplicate plan reference conflict. Try again.', 'DUPLICATE_PLAN_REF')
    }
    const message = err instanceof Error ? err.message : String(err)
    logger.error('[TestPlanService] createPlan transaction failed', { projectId, error: message })
    throw new TestPlanServiceError(`Plan creation failed: ${message}`, 'TRANSACTION_FAILED')
  }

  return getPlanSummary(actorId, projectId, newPlanId)
}

// ---------------------------------------------------------------------------
// F1/FU-1: a large plan create, built hidden by a plan_set_cases job
// ---------------------------------------------------------------------------

type PlanTx = Parameters<Parameters<typeof db.transaction>[0]>[0]

/**
 * The cases a create would write, counted before anything is written: the body's queries resolved (they win, as in
 * createPlan), else its picked case ids. Runs the create's own permission check first.
 */
export async function countCreatePlanCases(
  input: Pick<CreatePlanInput, 'actorId' | 'projectId' | 'caseIds' | 'queryDefinition'>,
): Promise<number> {
  await assertProjectExists(input.projectId)
  await assertPermission(input.actorId, input.projectId, 'testPlans', 'create')
  if (input.queryDefinition && input.queryDefinition.length > 0) {
    return (await resolvePlanQueryDefinition(input.projectId, input.queryDefinition)).caseIds.length
  }
  return input.caseIds?.length ?? 0
}

/** What the job that builds a plan carries besides its plan id (BulkJobService's PlanSetCasesPayload). */
export type PlanBuildJobFields =
  | { caseIds: string[]; building: true; importSupplied?: string[] }
  | { resolveStoredQuery: true; building: true; importSupplied?: string[] }

export type CreateBuildingPlanResult =
  /** A shown plan already has this import id (WI-90): it is the answer, as createPlan's. */
  | { kind: 'existing'; plan: PlanSummary & ExistingFlag }
  /** A plan with this import id is still being built: its job is the answer (null when none is active). */
  | { kind: 'building'; planId: string; planRef: string; job: { id: string; status: 'queued' | 'running'; actorId: string | null } | null }
  /** The hidden plan was written and its job queued, in one transaction. */
  | { kind: 'queued'; planId: string; planRef: string; jobId: string }

async function buildingPlanAnswer(actorId: string, projectId: string, planId: string): Promise<CreateBuildingPlanResult> {
  const [row] = await db
    .select({ id: testPlans.id, planRef: testPlans.planRef, status: testPlans.status, recycledAt: testPlans.recycledAt, recycledBy: testPlans.recycledBy })
    .from(testPlans)
    .where(eq(testPlans.id, planId))
    .limit(1)
  if (row && isBuildingPlan(row)) {
    return { kind: 'building', planId: row.id, planRef: row.planRef, job: await findPlanBuildJob(row.id) }
  }
  return { kind: 'existing', plan: { ...(await getPlanSummary(actorId, projectId, planId)), existing: true } }
}

/**
 * F1/FU-1: a create of BULK_JOB_SYNC_THRESHOLD cases or more. The same checks as createPlan, then the plan row is
 * written hidden (BUILDING_PLAN: in no list, the Archived view or the Recycle Bin, every action refused with
 * PLAN_BUILDING) and the job that writes its cases is queued in the same transaction (`enqueue`, the caller's
 * enqueueBulkJob, so this service never imports the drain), so a hidden plan never exists without its job. No cases
 * and no audit row yet: finishBuildingPlan shows the plan and writes `plan.created` when the job has written them;
 * discardBuildingPlan removes it if the job fails for good.
 */
export async function createBuildingPlan(
  input: CreatePlanInput,
  enqueue: (tx: PlanTx, planId: string, fields: PlanBuildJobFields) => Promise<{ id: string }>,
): Promise<CreateBuildingPlanResult> {
  const { actorId, projectId, title, description, environment, ownerId, assigneeIds = [], caseIds = [], queryDefinition } = input

  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'testPlans', 'create')
  const externalRef = readExternalRef(input)
  const importSupplied = suppliedImportFields(input, ['createdAt', 'createdBy', 'updatedAt', 'externalSource', 'externalId'])
  if (importSupplied.length > 0) await assertImportWrite(actorId)
  const importDates = readImportDates(input)
  if (input.createdBy !== undefined) await assertUsersInActorOrg(actorId, [input.createdBy])
  // BUG-557: before the transaction, so a refusal queues no plan_set_cases job.
  await assertPlanUsersInOrg(projectId, [...(ownerId ? [ownerId] : []), ...assigneeIds])
  // WI-90: a re-sent create with the same import id answers with the plan it made, or its job while it builds.
  if (externalRef) {
    const foundId = await findPlanIdByExternalRef(projectId, externalRef)
    if (foundId) return buildingPlanAnswer(actorId, projectId, foundId)
  }

  const useQueries = !!queryDefinition && queryDefinition.length > 0
  // Picked ids are checked now, so a bad id is a 400 here, not a failed job.
  if (!useQueries && caseIds.length > 0) await assertCasesInProject(projectId, caseIds)
  const fields: PlanBuildJobFields = {
    ...(useQueries ? { resolveStoredQuery: true as const } : { caseIds }),
    building: true,
    ...(importSupplied.length > 0 ? { importSupplied } : {}),
  } as PlanBuildJobFields

  const newPlanId = createId()
  try {
    return await db.transaction(async (tx) => {
      const planRef = await generatePlanRef(tx, projectId)
      const newPlan: NewTestPlan = {
        id: newPlanId,
        planRef,
        projectId,
        title,
        description: description ?? null,
        environment: environment ?? null,
        ownerId: ownerId ?? actorId,
        createdBy: input.createdBy ?? actorId,
        assigneeIds,
        queryDefinition: queryDefinition ?? null,
        ...importDates,
        ...(externalRef ?? {}),
        // Now, not an imported date: the building row's recycle date is only a marker (isBuildingPlan).
        ...BUILDING_PLAN,
        recycledAt: new Date(),
      }
      await tx.insert(testPlans).values(newPlan)
      const job = await enqueue(tx, newPlanId, fields)
      return { kind: 'queued' as const, planId: newPlanId, planRef, jobId: job.id }
    })
  } catch (err: unknown) {
    if (isLockTimeoutError(err)) {
      throw new TestPlanServiceError('Timed out acquiring the plan reference counter lock. Try again.', 'REF_COUNTER_TIMEOUT')
    }
    // WI-90: a concurrent create with the same import id won the race; answer with its plan or its job.
    if (externalRef && isDuplicateKeyOn(err, 'plan_project_external_unique')) {
      const foundId = await findPlanIdByExternalRef(projectId, externalRef)
      if (foundId) return buildingPlanAnswer(actorId, projectId, foundId)
    }
    if (isDuplicateKeyError(err)) {
      throw new TestPlanServiceError('Duplicate plan reference conflict. Try again.', 'DUPLICATE_PLAN_REF')
    }
    throw err
  }
}

/**
 * The building job's last step: show the plan (status draft, out of the bin; its updated_at kept, an import's date
 * included) and write its `plan.created` row, in one transaction. A no-op on a plan no longer building (a retry after
 * this committed). `importSupplied`: the create's import-only fields, for the audit marker.
 */
export async function finishBuildingPlan(input: {
  projectId: string
  planId: string
  actorId: string
  importSupplied?: string[]
}): Promise<void> {
  const { projectId, planId, actorId } = input
  await db.transaction(async (tx) => {
    const [plan] = await tx
      .select({
        id: testPlans.id,
        planRef: testPlans.planRef,
        title: testPlans.title,
        environment: testPlans.environment,
        externalSource: testPlans.externalSource,
        externalId: testPlans.externalId,
        status: testPlans.status,
        recycledAt: testPlans.recycledAt,
        recycledBy: testPlans.recycledBy,
      })
      .from(testPlans)
      .where(and(eq(testPlans.id, planId), eq(testPlans.projectId, projectId)))
      .for('update')
    if (!plan || !isBuildingPlan(plan)) return
    const [counted] = await tx
      .select({ n: sql<number>`COUNT(*)` })
      .from(testPlanCases)
      .where(eq(testPlanCases.testPlanId, planId))
    await tx
      .update(testPlans)
      .set({ status: 'draft', recycledAt: null, recycledBy: null, statusBeforeRecycle: null, updatedAt: sql`${testPlans.updatedAt}` })
      .where(eq(testPlans.id, planId))
    const importSupplied = input.importSupplied ?? []
    const externalRef =
      plan.externalSource && plan.externalId ? { externalSource: plan.externalSource, externalId: plan.externalId } : null
    await recordAudit(
      {
        projectId,
        entityType: 'test_plan',
        entityId: planId,
        action: 'plan.created',
        actorId,
        newValue: { planRef: plan.planRef, title: plan.title, environment: plan.environment ?? null, caseCount: Number(counted?.n ?? 0) },
        ...(importSupplied.length > 0
          ? { metadata: importAuditMetadata(undefined, { importSupplied, ...(externalRef ?? {}) }) }
          : {}),
      },
      tx,
    )
  })
}

/**
 * The building job failed for good: delete the plan (its case rows cascade), only while it is still building.
 * Returns whether it deleted one.
 */
export async function discardBuildingPlan(projectId: string, planId: string): Promise<boolean> {
  const [plan] = await db
    .select({ id: testPlans.id, status: testPlans.status, recycledAt: testPlans.recycledAt, recycledBy: testPlans.recycledBy })
    .from(testPlans)
    .where(and(eq(testPlans.id, planId), eq(testPlans.projectId, projectId)))
    .limit(1)
  if (!plan || !isBuildingPlan(plan)) return false
  // Case rows a chunk at a time, then the plan: never one statement around 125,000 rows.
  for (;;) {
    const ids = (
      await db.select({ id: testPlanCases.id }).from(testPlanCases).where(eq(testPlanCases.testPlanId, planId)).limit(MAX_IN_LIST)
    ).map((r) => r.id)
    if (ids.length === 0) break
    await db.delete(testPlanCases).where(inArray(testPlanCases.id, ids))
  }
  await db.delete(testPlans).where(and(eq(testPlans.id, planId), buildingPlanSql(testPlans)))
  logger.info('[TestPlanService] discarded a partly built plan', { projectId, planId })
  return true
}

export { PlanBuildingError }

/**
 * BUG-557: a plan's owner and assignees follow the run-assignee rule (WI-109): active users of the project's
 * organisation, or Super Admins. Anything else is 400 INVALID_ASSIGNEES, naming only the refused ids, before any write.
 */
async function assertPlanUsersInOrg(projectId: string, ids: string[]): Promise<void> {
  const wanted = [...new Set(ids)]
  if (wanted.length === 0) return
  const valid = new Set((await projectOrgUsers(projectId, wanted, { activeOnly: true })).map((u) => u.id))
  const refused = wanted.filter((id) => !valid.has(id))
  if (refused.length > 0) {
    throw new TestPlanServiceError(`Invalid or inactive assignees: ${refused.join(', ')}`, 'INVALID_ASSIGNEES')
  }
}

/** The checks and the saved patch (with its plan.updated row) that updatePlan and updatePlanQueuingLargeResolve share. */
async function applyPlanPatch(input: UpdatePlanInput): Promise<void> {
  const { actorId, projectId, planId, patch } = input
  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'testPlans', 'edit')

  const [existing] = await db
    .select({
      id: testPlans.id,
      planRef: testPlans.planRef,
      title: testPlans.title,
      description: testPlans.description,
      status: testPlans.status,
      environment: testPlans.environment,
      ownerId: testPlans.ownerId,
      assigneeIds: testPlans.assigneeIds,
      queryDefinition: testPlans.queryDefinition,
      recycledAt: testPlans.recycledAt,
      recycledBy: testPlans.recycledBy,
    })
    .from(testPlans)
    .where(and(eq(testPlans.id, planId), eq(testPlans.projectId, projectId)))
    .limit(1)
  if (!existing) {
    throw new TestPlanServiceError('Test plan not found.', 'PLAN_NOT_FOUND')
  }
  await assertPlanWritable({ ...existing, id: planId })
  // BUG-557: only newly chosen users are checked (BUG-300's rule), so a plan whose owner or an assignee has since
  // left still saves its other fields and the stored values sent back.
  const storedAssignees = new Set(existing.assigneeIds ?? [])
  await assertPlanUsersInOrg(projectId, [
    ...(patch.ownerId != null && patch.ownerId !== existing.ownerId ? [patch.ownerId] : []),
    ...(patch.assigneeIds ?? []).filter((id) => !storedAssignees.has(id)),
  ])
  const { recycledAt: _recycledAt, recycledBy: _recycledBy, ...auditable } = existing

  if (Object.keys(patch).length > 0) {
    await db.update(testPlans).set(patch).where(eq(testPlans.id, planId))

    await recordAudit({
      projectId,
      entityType: 'test_plan',
      entityId: planId,
      action: 'plan.updated',
      actorId,
      oldValue: pickAuditOldValue(auditable, Object.keys(patch)),
      newValue: patch,
      metadata: { planRef: existing.planRef },
    })
  }

}

export async function updatePlan(input: UpdatePlanInput): Promise<PlanSummary> {
  const { actorId, projectId, planId, patch } = input
  await applyPlanPatch(input)

  if (patch.queryDefinition !== undefined) {
    const queries = patch.queryDefinition ?? []
    const { caseIds } = await resolvePlanQueryDefinition(projectId, queries)
    return setPlanCases({ actorId, projectId, planId, caseIds })
  }

  return getPlanSummary(actorId, projectId, planId)
}

/**
 * F1/FU-1: `PATCH …/plans/{planId}`. As updatePlan, but new queries that resolve to `atOrOver` cases or more are not
 * written in the request: the patch is saved, then `enqueue` (the route's enqueueBulkJob, a plan_set_cases job with
 * `resolveStoredQuery`) queues the job that resolves and writes them, holding the plan meanwhile.
 */
export async function updatePlanQueuingLargeResolve(
  input: UpdatePlanInput,
  queue: { atOrOver: number; enqueue: (planId: string) => Promise<{ id: string; status: 'queued' }> },
): Promise<{ kind: 'plan'; plan: PlanSummary } | { kind: 'queued'; jobId: string; status: 'queued'; caseCount: number }> {
  const { actorId, projectId, planId, patch } = input
  await applyPlanPatch(input)

  if (patch.queryDefinition !== undefined) {
    const { caseIds } = await resolvePlanQueryDefinition(projectId, patch.queryDefinition ?? [])
    if (caseIds.length >= queue.atOrOver) {
      const job = await queue.enqueue(planId)
      return { kind: 'queued', jobId: job.id, status: job.status, caseCount: caseIds.length }
    }
    return { kind: 'plan', plan: await setPlanCases({ actorId, projectId, planId, caseIds }) }
  }

  return { kind: 'plan', plan: await getPlanSummary(actorId, projectId, planId) }
}

/**
 * BUG-181: setPlanCases' own checks (project, `testPlans.edit`, the plan is in
 * the project), exported so the route runs them before it queues a job.
 */
export async function assertCanEditPlanCases(
  actorId: string,
  projectId: string,
  planId: string,
  opts: { exceptJobId?: string } = {},
): Promise<{ id: string; planRef: string; building: boolean }> {
  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'testPlans', 'edit')

  const [existing] = await db
    .select({
      id: testPlans.id,
      planRef: testPlans.planRef,
      status: testPlans.status,
      recycledAt: testPlans.recycledAt,
      recycledBy: testPlans.recycledBy,
    })
    .from(testPlans)
    .where(and(eq(testPlans.id, planId), eq(testPlans.projectId, projectId)))
    .limit(1)
  if (!existing) {
    throw new TestPlanServiceError('Test plan not found.', 'PLAN_NOT_FOUND')
  }
  // F1/FU-1: a building plan, or one another plan_set_cases job holds, refuses everyone but that job.
  await assertPlanWritable(existing, opts)
  return { id: existing.id, planRef: existing.planRef, building: isBuildingPlan(existing) }
}

/**
 * Replace a plan's case membership wholesale (delete + reinsert in the given
 * order). Prefer `updatePlan({ queryDefinition })` or `persistResolvedPlanCases`
 * — those resolve via the shared predicate module and then call this.
 */
export async function setPlanCases(input: SetPlanCasesInput): Promise<PlanSummary> {
  const { actorId, projectId, planId, caseIds, exceptJobId } = input
  const existing = await assertCanEditPlanCases(actorId, projectId, planId, { exceptJobId })

  if (caseIds.length > 0) {
    await assertCasesInProject(projectId, caseIds)
  }

  // F1: a diff, not delete-all-then-insert-all. Removed cases are deleted,
  // added ones inserted, and positions rewritten only when the kept cases
  // change order or new ones land between them. A change of up to MAX_IN_LIST
  // rows commits in one transaction; a larger one commits a chunk at a time
  // and converges when run again (a plan_set_cases job retries it).
  const current = await db
    .select({ testCaseId: testPlanCases.testCaseId, position: testPlanCases.position })
    .from(testPlanCases)
    .where(eq(testPlanCases.testPlanId, planId))
    .orderBy(asc(testPlanCases.position))
  const currentPosition = new Map(current.map((row) => [row.testCaseId, row.position]))
  const wanted = new Set(caseIds)
  const removed = current.filter((row) => !wanted.has(row.testCaseId)).map((row) => row.testCaseId)

  let keptInOrder = true
  let lastKeptIndex = -1
  let previousPosition = -Infinity
  caseIds.forEach((id, index) => {
    const position = currentPosition.get(id)
    if (position === undefined) return
    if (position <= previousPosition) keptInOrder = false
    previousPosition = position
    lastKeptIndex = index
  })
  const addedIndexes = caseIds.flatMap((id, index) => (currentPosition.has(id) ? [] : [index]))
  const appendOnly = keptInOrder && addedIndexes.every((index) => index > lastKeptIndex)

  // Appending keeps every existing position; otherwise each case goes to its index.
  const maxPosition = current.reduce((max, row) => Math.max(max, row.position), -1)
  const added = addedIndexes.map((index, i) => ({
    testCaseId: caseIds[index]!,
    position: appendOnly ? maxPosition + 1 + i : index,
  }))
  const moved = appendOnly
    ? []
    : caseIds.flatMap((id, index) => {
        const position = currentPosition.get(id)
        return position !== undefined && position !== index ? [{ testCaseId: id, position: index }] : []
      })

  const writeDiff = async (tx?: Parameters<Parameters<typeof db.transaction>[0]>[0]) => {
    const run = (work: (client: PlanWriteClient) => Promise<unknown>) =>
      tx ? work(tx) : db.transaction((t) => work(t))
    await forEachChunk(removed, (part) =>
      run((client) =>
        client
          .delete(testPlanCases)
          .where(and(eq(testPlanCases.testPlanId, planId), inArray(testPlanCases.testCaseId, part))),
      ).then(() => undefined),
    )
    // Each id is bound twice (WHEN and IN), so half a list per statement.
    await forEachChunk(
      moved,
      (part) =>
        run((client) =>
          client
            .update(testPlanCases)
            .set({
              position: sql`CASE ${testPlanCases.testCaseId} ${sql.join(
                part.map((row) => sql`WHEN ${row.testCaseId} THEN ${row.position}`),
                sql` `,
              )} END`,
            })
            .where(
              and(
                eq(testPlanCases.testPlanId, planId),
                inArray(
                  testPlanCases.testCaseId,
                  part.map((row) => row.testCaseId),
                ),
              ),
            ),
        ).then(() => undefined),
      MAX_IN_LIST / 2,
    )
    await forEachChunk(added, async (part) => {
      await run(async (client) => {
        for (const rows of chunkArray(part, INSERT_CHUNK)) {
          await client.insert(testPlanCases).values(
            rows.map((row) => ({
              id: createId(),
              testPlanId: planId,
              testCaseId: row.testCaseId,
              position: row.position,
              addedBy: actorId,
            })),
          )
        }
      })
    })
    // A building plan's first cases are part of its plan.created row (finishBuildingPlan), not a change.
    if (existing.building) return
    await recordAudit(
      {
        projectId,
        entityType: 'test_plan',
        entityId: planId,
        action: 'plan.cases_set',
        actorId,
        newValue: { caseCount: caseIds.length },
        metadata: { planRef: existing.planRef },
      },
      tx,
    )
  }

  try {
    if (removed.length + moved.length + added.length <= MAX_IN_LIST) {
      await db.transaction((tx) => writeDiff(tx))
    } else {
      await writeDiff()
    }
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err)
    logger.error('[TestPlanService] setPlanCases transaction failed', { planId, error: message })
    throw new TestPlanServiceError(`Setting plan cases failed: ${message}`, 'TRANSACTION_FAILED')
  }

  return getPlanSummary(actorId, projectId, planId, { exceptJobId })
}

/**
 * Permanent archive: status → archived, recycledAt stays NULL. Refused when
 * the plan is already in the Recycle Bin. Audits `plan.archived`.
 */
export async function archivePlan(input: ArchivePlanInput): Promise<void> {
  const { actorId, projectId, planId } = input
  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'testPlans', 'edit')

  const [existing] = await db
    .select({
      id: testPlans.id,
      planRef: testPlans.planRef,
      status: testPlans.status,
      recycledAt: testPlans.recycledAt,
      recycledBy: testPlans.recycledBy,
    })
    .from(testPlans)
    .where(and(eq(testPlans.id, planId), eq(testPlans.projectId, projectId)))
    .limit(1)
  if (!existing) {
    throw new TestPlanServiceError('Test plan not found.', 'PLAN_NOT_FOUND')
  }
  await assertPlanWritable(existing)
  if (existing.recycledAt) {
    throw new TestPlanServiceError(
      'This plan is in the Recycle Bin. Restore it before archiving, or leave it there.',
      'PLAN_IN_RECYCLE_BIN',
    )
  }
  if (existing.status === 'archived') return

  await db.update(testPlans).set({ status: 'archived' }).where(eq(testPlans.id, planId))

  await recordAudit({
    projectId,
    entityType: 'test_plan',
    entityId: planId,
    action: 'plan.archived',
    actorId,
    oldValue: { status: existing.status },
    newValue: { status: 'archived' },
    metadata: { planRef: existing.planRef },
  })
}

/**
 * Unarchive: status → active. Refused when the plan is in the Recycle Bin.
 * Audits `plan.unarchived`.
 */
export async function unarchivePlan(input: ArchivePlanInput): Promise<void> {
  const { actorId, projectId, planId } = input
  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'testPlans', 'edit')

  const [existing] = await db
    .select({
      id: testPlans.id,
      planRef: testPlans.planRef,
      status: testPlans.status,
      recycledAt: testPlans.recycledAt,
      recycledBy: testPlans.recycledBy,
    })
    .from(testPlans)
    .where(and(eq(testPlans.id, planId), eq(testPlans.projectId, projectId)))
    .limit(1)
  if (!existing) {
    throw new TestPlanServiceError('Test plan not found.', 'PLAN_NOT_FOUND')
  }
  await assertPlanWritable(existing)
  if (existing.recycledAt) {
    throw new TestPlanServiceError(
      'This plan is in the Recycle Bin. Restore it from there.',
      'PLAN_IN_RECYCLE_BIN',
    )
  }
  if (existing.status !== 'archived') {
    throw new TestPlanServiceError('This plan is not archived.', 'PLAN_NOT_ARCHIVED')
  }

  await db.update(testPlans).set({ status: 'active' }).where(eq(testPlans.id, planId))

  await recordAudit({
    projectId,
    entityType: 'test_plan',
    entityId: planId,
    action: 'plan.unarchived',
    actorId,
    oldValue: { status: existing.status },
    newValue: { status: 'active' },
    metadata: { planRef: existing.planRef },
  })
}

/** "Delete" = recycle (status = 'archived' + recycledAt). See file header. */
export async function recyclePlan(input: ArchivePlanInput): Promise<void> {
  const { actorId, projectId, planId } = input
  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'testPlans', 'delete')

  const [existing] = await db
    .select({
      id: testPlans.id,
      planRef: testPlans.planRef,
      status: testPlans.status,
      recycledAt: testPlans.recycledAt,
      recycledBy: testPlans.recycledBy,
    })
    .from(testPlans)
    .where(and(eq(testPlans.id, planId), eq(testPlans.projectId, projectId)))
    .limit(1)
  if (!existing) {
    throw new TestPlanServiceError('Test plan not found.', 'PLAN_NOT_FOUND')
  }
  await assertPlanWritable(existing)
  // BUG-174: a second Delete would overwrite statusBeforeRecycle with 'archived'.
  if (existing.recycledAt) {
    throw new RecycleBinServiceError('This plan is already in the Recycle Bin.', 'ALREADY_RECYCLED')
  }

  const recycledAt = new Date()
  const result = await db
    .update(testPlans)
    .set({
      status: 'archived',
      recycledAt,
      recycledBy: actorId,
      statusBeforeRecycle: existing.status,
    })
    .where(and(eq(testPlans.id, planId), isNull(testPlans.recycledAt)))
  // Recycled between the read and the write: no change, so no audit row (as recycleRun).
  const header = (Array.isArray(result) ? result[0] : result) as { affectedRows?: number } | undefined
  if (Number(header?.affectedRows ?? 0) === 0) {
    throw new RecycleBinServiceError('This plan is already in the Recycle Bin.', 'ALREADY_RECYCLED')
  }

  await recordAudit({
    projectId,
    entityType: 'test_plan',
    entityId: planId,
    action: 'plan.recycled',
    actorId,
    metadata: { planRef: existing.planRef },
  })
}

/**
 * BUG-466 part 2 (D1): a Testiny import's rollback sends the plans that import created to the Recycle Bin, with the
 * same writes as `recyclePlan` (`status_before_recycle` above all, so Restore works) and one `plan.recycled` audit row
 * each, without its `testPlans` delete check: the rollback route checked the actor's right to roll the import back.
 * Only `ids` (the import job's created plans) are touched. A plan still being built or held by another job is kept
 * and counted (`logger.warn`), not a failure; one already recycled or gone is skipped silently. Safe to run again.
 */
export async function recycleImportedPlans(input: RemoveImportCreatedInput): Promise<RemoveImportCreatedResult> {
  const { actorId, projectId, rollbackJobId } = input
  const result: RemoveImportCreatedResult = { removed: 0, kept: 0 }
  for (const ids of chunkArray([...new Set(input.ids)], REMOVE_CHUNK)) {
    const rows = await db
      .select({
        id: testPlans.id,
        planRef: testPlans.planRef,
        status: testPlans.status,
        recycledAt: testPlans.recycledAt,
        recycledBy: testPlans.recycledBy,
      })
      .from(testPlans)
      .where(and(eq(testPlans.projectId, projectId), inArray(testPlans.id, ids)))
    for (const plan of rows) {
      try {
        // Building first: a building plan carries `recycledAt` (BUILDING_PLAN) but is no one's recycle. BUG-473: the
        // rollback passes only the hold it places itself; a plan another job holds is kept.
        await assertPlanWritable(plan, { exceptJobId: rollbackJobId })
      } catch (err) {
        if (!(err instanceof PlanBuildingError || err instanceof JobInProgressError)) throw err
        logger.warn('[import-rollback] plan kept: another job holds it', { planId: plan.id, rollbackJobId, code: err.code })
        result.kept += 1
        continue
      }
      if (plan.recycledAt) continue
      // BUG-545: the recycle and its audit row commit together, so a stop between them leaves neither and a re-run
      // recycles the plan with its row.
      const recycled = await db.transaction(async (tx) => {
        const update = await tx
          .update(testPlans)
          .set({ status: 'archived', recycledAt: new Date(), recycledBy: actorId, statusBeforeRecycle: plan.status })
          .where(and(eq(testPlans.id, plan.id), isNull(testPlans.recycledAt)))
        const header = (Array.isArray(update) ? update[0] : update) as { affectedRows?: number } | undefined
        if (Number(header?.affectedRows ?? 0) === 0) return false
        await recordAudit(
          {
            projectId,
            entityType: 'test_plan',
            entityId: plan.id,
            action: 'plan.recycled',
            actorId,
            metadata: { planRef: plan.planRef, importRollbackJobId: rollbackJobId },
          },
          tx,
        )
        return true
      })
      if (recycled) result.removed += 1
    }
    await input.onChunk?.(result)
  }
  return result
}

/**
 * VF-18 — plans' first-ever restore capability. Returns the plan to
 * statusBeforeRecycle (captured by recyclePlan immediately before status
 * was overwritten to 'archived'). Falls back to 'active' only when that
 * column is NULL — rows recycled before migration 0036 existed.
 */
export async function restorePlan(input: ArchivePlanInput): Promise<void> {
  const { actorId, projectId, planId } = input
  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'testPlans', 'edit')

  const [existing] = await db
    .select({
      id: testPlans.id,
      planRef: testPlans.planRef,
      status: testPlans.status,
      recycledAt: testPlans.recycledAt,
      recycledBy: testPlans.recycledBy,
      statusBeforeRecycle: testPlans.statusBeforeRecycle,
    })
    .from(testPlans)
    .where(and(eq(testPlans.id, planId), eq(testPlans.projectId, projectId)))
    .limit(1)
  if (!existing) {
    throw new TestPlanServiceError('Test plan not found.', 'PLAN_NOT_FOUND')
  }
  // F1/FU-1: by the marker alone, whatever its job's state: a building plan never restores half-built.
  await assertPlanWritable(existing)
  if (!existing.recycledAt) {
    throw new RecycleBinServiceError('This plan is not in the recycle bin.', 'NOT_RECYCLED')
  }

  await db
    .update(testPlans)
    .set({
      status: existing.statusBeforeRecycle ?? 'active',
      recycledAt: null,
      recycledBy: null,
      statusBeforeRecycle: null,
    })
    .where(eq(testPlans.id, planId))

  await recordAudit({
    projectId,
    entityType: 'test_plan',
    entityId: planId,
    action: 'plan.restored',
    actorId,
    metadata: { planRef: existing.planRef },
  })
}

async function deletePurgedPlan(
  row: { id: string; projectId: string; planRef: string },
  actorId: string | null,
): Promise<void> {
  // A plan carries no execution evidence: test_plan_cases CASCADE, and a run
  // or schedule spawned from it keeps working with no plan (SET NULL).
  await db.transaction(async (tx) => {
    await tx.delete(reportShares).where(and(eq(reportShares.scopeType, 'plan'), eq(reportShares.scopeId, row.id)))
    await tx.delete(recentViews).where(and(eq(recentViews.entityType, 'test_plan'), eq(recentViews.entityId, row.id)))
    await tx.delete(testPlans).where(eq(testPlans.id, row.id))
    await recordAudit(
      {
        projectId: row.projectId,
        entityType: 'test_plan',
        entityId: row.id,
        action: 'plan.purged',
        actorId,
        metadata: { planRef: row.planRef },
      },
      tx,
    )
  })
}

/** Manual purge. Only a plan already in the recycle bin. Deletes the plan row. */
export async function purgePlanNow(actorId: string, projectId: string, planId: string): Promise<PurgeResult> {
  await assertPermission(actorId, projectId, 'testPlans', 'purge')
  await assertSuperAdminForPurge(actorId)
  const [row] = await db
    .select({
      id: testPlans.id,
      projectId: testPlans.projectId,
      planRef: testPlans.planRef,
      status: testPlans.status,
      recycledAt: testPlans.recycledAt,
      recycledBy: testPlans.recycledBy,
    })
    .from(testPlans)
    .where(and(eq(testPlans.id, planId), eq(testPlans.projectId, projectId)))
    .limit(1)
  if (row) await assertPlanWritable(row)
  if (!row?.recycledAt) {
    throw new RecycleBinServiceError('This plan is not in the recycle bin.', 'NOT_IN_RECYCLE_BIN')
  }
  await deletePurgedPlan(row, actorId)
  return { entityType: 'test_plan', purgedCount: 1, deleted: true }
}

export async function listPlansInRecycleBin(projectId: string): Promise<RecycleBinRow[]> {
  const rows = await db
    .select({
      id: testPlans.id,
      planRef: testPlans.planRef,
      title: testPlans.title,
      recycledAt: testPlans.recycledAt,
      recycledBy: testPlans.recycledBy,
    })
    .from(testPlans)
    // F1/FU-1: a plan still being built is not in the bin, whatever its job's state (the marker alone decides).
    .where(and(eq(testPlans.projectId, projectId), sql`${testPlans.recycledAt} IS NOT NULL`, sql`NOT ${buildingPlanSql(testPlans)}`))
  return rows
    .filter((r): r is typeof r & { recycledAt: Date } => r.recycledAt !== null)
    .map((r) => ({
      entityType: 'test_plan' as const,
      entityId: r.id,
      projectId,
      name: `${r.planRef} — ${r.title}`,
      recycledAt: r.recycledAt,
      recycledBy: r.recycledBy,
    }))
}

RECYCLE_BIN_LISTERS.push(listPlansInRecycleBin)
