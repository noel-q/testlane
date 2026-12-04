/**
 * DefectService.ts
 * Testlane — Service layer
 *
 * Defect links (Phase 6 of mvp-backend) + defect entities (new-tables
 * candidate, Phase E). Two concerns live here:
 *   1. run_defect_links — a defect reference attached to a specific case
 *      execution within a run. For an *external* ref (e.g. "DEF-4419",
 *      "JIRA-123") this is a free-text key with defect_id NULL. For an
 *      *internal* ("Local") defect it is a link to a real `defects` row via
 *      defect_id, with defect_ref = that defect's DEF-<n> key.
 *   2. defects (Phase E) — project-scoped first-class defect ENTITIES, minted
 *      DEF-<n> via the ref_counters pattern (same as case_ref / requirement_ref).
 *      Modeled directly on RequirementService.ts: viewer to read, contributor
 *      to write, db.transaction() + recordAudit() inside the tx.
 *
 * Deliberate scope decisions (flagged so they aren't silently re-derived):
 *   - EXTERNAL defect linking is UNCHANGED — the defect_id FK is additive and
 *     nullable, and linkDefect()'s existing free-text-ref path is preserved
 *     exactly. Only the internal path threads a defect_id.
 *   - Severity uses the same lowercase vocabulary in the DB and frontend;
 *     existing rows migrate to `medium`.
 *   - Modeled on ExecutionService.ts's shape for links (projectId/testRunId/
 *     testRunCaseId all passed in explicitly, validated via getRunProjectId
 *     equivalent checks) rather than TestCaseService's nested-route shape,
 *     since defect links hang off /api/runs/* — a route family Phase 4
 *     deliberately left untouched (see internal notes).
 *     These are net-new routes, not modifications to the already-live
 *     /api/runs/* routes, so this is safe to add without touching Phase 4.
 *   - "Unlink" is soft-delete (unlinked_at set), never a hard row delete —
 *     matches schema.ts's documented invariant that link history is
 *     preserved for audit_log.
 */

import { and, asc, desc, eq, inArray, isNotNull, isNull, or, sql, type SQL } from 'drizzle-orm'
import {
  caseDefects,
  defects,
  projects,
  runDefectLinks,
  testCases,
  testRunCases,
  testRuns,
  type NewCaseDefect,
  type NewDefect,
  type NewRunDefectLink,
} from '../schema'
import { db } from '../src/index'
import { logger } from '../src/logger'
import { assertNoJobOnReadScopes } from '../src/bulk-jobs/job-guard'
import { assertPermission } from '../src/rbac/assert-min-role'
import { createId } from '../src/utils/id'
import { pickAuditOldValue, recordAudit, recordAuditMany } from './AuditService'
import { chunk } from '../src/utils/chunk'
import { REMOVE_CHUNK, type RemoveImportCreatedInput, type RemoveImportCreatedResult } from '../src/import/created-entities'
import { assertRunWritable } from './RecycleBinService'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type DefectStatus = 'open' | 'in_progress' | 'resolved' | 'closed'
export type DefectSeverity = 'critical' | 'high' | 'medium' | 'low'

export type DefectSource = 'local' | 'jira'

export interface DefectSummary {
  id: string
  defectRef: string
  projectId: string
  title: string
  description: string | null
  status: DefectStatus
  severity: DefectSeverity
  source: DefectSource
  externalKey: string | null
  externalUrl: string | null
  externalSummary: string | null
  externalStatus: string | null
  externalType: string | null
  externalPriority: string | null
  externalAssignee: string | null
  /** WI-154: Jira's status category key (`new`, `indeterminate`, `done`); null until a Jira load fills it. */
  externalStatusCategory: string | null
  /** WI-154: Jira's issue type hierarchy level (−1 sub-task, 0 standard, 1+ epic); null until filled. */
  externalTypeLevel: number | null
  lastSyncedAt: Date | null
  /** WI-151: the import's source id (`testiny`, …); null on native rows. */
  externalSource: string | null
  /** WI-151: the import's id for the row; null on native rows. */
  externalId: string | null
  createdBy: string | null
  createdAt: Date
  updatedAt: Date
  /** Design-time linked test case ids (NEW-17). Empty when none. */
  caseIds: string[]
}

export interface ListDefectsInput {
  actorId: string
  projectId: string
  limit?: number
  offset?: number
  /**
   * BUG-370: look up these ids (the route caps them at 100) instead of listing: no paging, and key-less
   * rows included, so a case panel can show every defect linked to it. Ids of another project are absent.
   */
  ids?: string[]
  /**
   * BUG-370: the Link defects picker's search: key, ref, title or cached summary contains the text,
   * case-insensitive, with `\ % _` taken literally. Already trimmed and non-empty. Keeps the list's key filter.
   */
  q?: string
}

export interface CreateDefectInput {
  actorId: string
  projectId: string
  title: string
  description?: string | null
  status?: DefectStatus
  severity?: DefectSeverity
}

export interface UpdateDefectInput {
  actorId: string
  projectId: string
  defectId: string
  title?: string
  description?: string | null
  status?: DefectStatus
  severity?: DefectSeverity
  externalKey?: string | null
  externalUrl?: string | null
}

export interface DefectLinkRow {
  id: string
  testRunCaseId: string
  defectRef: string
  defectId: string | null
  defectUrl: string | null
  linkedBy: string | null
  linkedAt: Date
  unlinkedAt: Date | null
  unlinkedBy: string | null
}

export interface ListDefectLinksInput {
  actorId: string
  projectId: string
  testRunId: string
  testRunCaseId: string
  /** Default false: only active (unlinked_at IS NULL) links. */
  includeUnlinked?: boolean
}

export interface LinkDefectInput {
  actorId: string
  projectId: string
  testRunId: string
  testRunCaseId: string
  defectRef: string
  defectUrl?: string
  /**
   * Internal defect FK (Phase E). When set, the link points at a real
   * `defects` row (validated to belong to `projectId`) and defect_ref should be
   * that defect's DEF-<n> key. Omitted for external free-text refs — that path
   * is unchanged.
   */
  defectId?: string
}

export interface UnlinkDefectInput {
  actorId: string
  projectId: string
  testRunId: string
  testRunCaseId: string
  linkId: string
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type DefectServiceErrorCode =
  | 'PROJECT_NOT_FOUND'
  | 'RUN_NOT_FOUND'
  | 'CASE_NOT_FOUND'
  | 'LINK_NOT_FOUND'
  | 'ALREADY_UNLINKED'
  | 'DEFECT_NOT_FOUND'
  | 'DUPLICATE_DEFECT_REF'
  | 'REF_COUNTER_TIMEOUT'
  | 'TRANSACTION_FAILED'
  | 'VALIDATION_ERROR'

export class DefectServiceError extends Error {
  constructor(
    message: string,
    public readonly code: DefectServiceErrorCode,
  ) {
    super(message)
    this.name = 'DefectServiceError'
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
    throw new DefectServiceError('Project not found.', 'PROJECT_NOT_FOUND')
  }
}

/**
 * Atomically generate the next defect_ref for a project. Mirrors
 * RequirementService.generateRequirementRef() exactly, but for
 * entity_type='defect' and the unpadded 'DEF-<n>' format. Must be called inside
 * a db.transaction().
 */
export async function generateDefectRef(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  projectId: string,
): Promise<string> {
  await tx.execute(sql`
    INSERT INTO ref_counters (project_id, entity_type, next_value)
    VALUES (${projectId}, 'defect', 1)
    ON DUPLICATE KEY UPDATE next_value = next_value + 0
  `)

  const counterResult = await tx.execute(sql`
    SELECT next_value
    FROM ref_counters
    WHERE project_id = ${projectId} AND entity_type = 'defect'
    FOR UPDATE
  `)

  const rows = counterResult[0] as unknown as Array<{ next_value: number }>
  const counterRow = rows[0]

  if (!counterRow) {
    throw new DefectServiceError(
      'Failed to initialise ref counter — counter row missing.',
      'REF_COUNTER_TIMEOUT',
    )
  }

  const currentRef = counterRow.next_value

  await tx.execute(sql`
    UPDATE ref_counters
    SET next_value = next_value + 1
    WHERE project_id = ${projectId} AND entity_type = 'defect'
  `)

  return `DEF-${currentRef}`
}

function toDefectSummary(row: typeof defects.$inferSelect): DefectSummary {
  return {
    id: row.id,
    defectRef: row.defectRef,
    projectId: row.projectId,
    title: row.externalSummary || row.title,
    description: row.description,
    status: row.status as DefectStatus,
    severity: row.severity as DefectSeverity,
    source: (row.source ?? 'local') as DefectSource,
    externalKey: row.externalKey ?? null,
    externalUrl: row.externalUrl ?? null,
    externalSummary: row.externalSummary ?? null,
    externalStatus: row.externalStatus ?? null,
    externalType: row.externalType ?? null,
    externalPriority: row.externalPriority ?? null,
    externalAssignee: row.externalAssignee ?? null,
    externalStatusCategory: row.externalStatusCategory ?? null,
    externalTypeLevel: row.externalTypeLevel ?? null,
    lastSyncedAt: row.lastSyncedAt ?? null,
    externalSource: row.externalSource ?? null,
    externalId: row.externalId ?? null,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    caseIds: [],
  }
}

const LINK_IN_ARRAY_CHUNK = 1000

function chunkIds(ids: string[]): string[][] {
  const out: string[][] = []
  for (let i = 0; i < ids.length; i += LINK_IN_ARRAY_CHUNK) {
    out.push(ids.slice(i, i + LINK_IN_ARRAY_CHUNK))
  }
  return out
}

export async function loadDefectIdsByCase(
  caseIds: string[],
): Promise<Map<string, string[]>> {
  const byCase = new Map<string, string[]>()
  if (caseIds.length === 0) return byCase
  for (const chunk of chunkIds(caseIds)) {
    const rows = await db
      .select({
        testCaseId: caseDefects.testCaseId,
        defectId: caseDefects.defectId,
      })
      .from(caseDefects)
      .where(inArray(caseDefects.testCaseId, chunk))
      .orderBy(caseDefects.createdAt)
    for (const r of rows) {
      const list = byCase.get(r.testCaseId) ?? []
      list.push(r.defectId)
      byCase.set(r.testCaseId, list)
    }
  }
  return byCase
}

export async function loadCaseIdsByDefect(
  defectIds: string[],
): Promise<Map<string, string[]>> {
  const byDefect = new Map<string, string[]>()
  if (defectIds.length === 0) return byDefect
  for (const chunk of chunkIds(defectIds)) {
    const rows = await db
      .select({
        testCaseId: caseDefects.testCaseId,
        defectId: caseDefects.defectId,
      })
      .from(caseDefects)
      .where(inArray(caseDefects.defectId, chunk))
      .orderBy(caseDefects.createdAt)
    for (const r of rows) {
      const list = byDefect.get(r.defectId) ?? []
      list.push(r.testCaseId)
      byDefect.set(r.defectId, list)
    }
  }
  return byDefect
}

async function attachCaseIds(summaries: DefectSummary[]): Promise<DefectSummary[]> {
  const byDefect = await loadCaseIdsByDefect(summaries.map((s) => s.id))
  return summaries.map((s) => ({ ...s, caseIds: byDefect.get(s.id) ?? [] }))
}

/** One active execution link of a defect (BUG-243): the run case it is linked from, as it was run. */
export interface DefectRunLink {
  testRunId: string
  runRef: string
  runTitle: string
  testRunCaseId: string
  testCaseId: string
  /** The run case's snapshot ref and title, so a moved or renamed case reads as it was run. */
  caseRef: string
  caseTitle: string
  status: (typeof testRunCases.$inferSelect)['status']
}

export type DefectListItem = DefectSummary & { runLinks: DefectRunLink[] }

/**
 * BUG-243: each defect's active run links, so the Defects screen doesn't depend on which runs the
 * browser has loaded. Active links only (task-01's unlinked rule), matched by defect_id, or by
 * defect_ref for older rows with no defect_id; this project's runs, not those in the Recycle Bin
 * (which also hides a run a job is still building). Archived runs stay: they are history. Newest first.
 */
export async function loadRunLinksByDefect(
  projectId: string,
  defectRows: Array<{ id: string; defectRef: string }>,
): Promise<Map<string, DefectRunLink[]>> {
  const byDefect = new Map<string, DefectRunLink[]>()
  if (defectRows.length === 0) return byDefect
  const idByRef = new Map(defectRows.map((d) => [d.defectRef, d.id]))
  for (let i = 0; i < defectRows.length; i += LINK_IN_ARRAY_CHUNK) {
    const chunk = defectRows.slice(i, i + LINK_IN_ARRAY_CHUNK)
    const rows = await db
      .select({
        defectId: runDefectLinks.defectId,
        defectRef: runDefectLinks.defectRef,
        testRunId: testRuns.id,
        runRef: testRuns.runRef,
        runTitle: testRuns.title,
        testRunCaseId: testRunCases.id,
        testCaseId: testRunCases.testCaseId,
        caseRef: testRunCases.snapshotCaseRef,
        caseTitle: testRunCases.snapshotTitle,
        status: testRunCases.status,
      })
      .from(runDefectLinks)
      .innerJoin(testRunCases, eq(testRunCases.id, runDefectLinks.testRunCaseId))
      .innerJoin(testRuns, eq(testRuns.id, testRunCases.testRunId))
      .where(
        and(
          eq(testRuns.projectId, projectId),
          isNull(testRuns.recycledAt),
          isNull(runDefectLinks.unlinkedAt),
          or(
            inArray(runDefectLinks.defectId, chunk.map((d) => d.id)),
            and(
              isNull(runDefectLinks.defectId),
              inArray(runDefectLinks.defectRef, chunk.map((d) => d.defectRef)),
            ),
          ),
        ),
      )
      .orderBy(desc(runDefectLinks.linkedAt), desc(runDefectLinks.id))
    for (const { defectId, defectRef, ...link } of rows) {
      const owner = defectId ?? idByRef.get(defectRef)
      if (!owner) continue
      const list = byDefect.get(owner) ?? []
      list.push(link)
      byDefect.set(owner, list)
    }
  }
  return byDefect
}

/**
 * Confirms testRunId belongs to projectId and testRunCaseId belongs to testRunId. Returns the run's runRef for
 * audit metadata, and its recycledAt so writes can refuse a run in the Recycle Bin (BUG-203); reads
 * (listDefectLinks) use this too, so it never throws for that itself.
 */
async function assertRunCaseInProject(
  projectId: string,
  testRunId: string,
  testRunCaseId: string,
): Promise<{ runRef: string; snapshotCaseRef: string; run: { id: string; recycledAt: Date | null } }> {
  const [run] = await db
    .select({ id: testRuns.id, runRef: testRuns.runRef, recycledAt: testRuns.recycledAt })
    .from(testRuns)
    .where(and(eq(testRuns.id, testRunId), eq(testRuns.projectId, projectId)))
    .limit(1)
  if (!run) {
    throw new DefectServiceError(`Test run not found: ${testRunId}`, 'RUN_NOT_FOUND')
  }

  const [runCase] = await db
    .select({ id: testRunCases.id, snapshotCaseRef: testRunCases.snapshotCaseRef })
    .from(testRunCases)
    .where(and(eq(testRunCases.id, testRunCaseId), eq(testRunCases.testRunId, testRunId)))
    .limit(1)
  if (!runCase) {
    throw new DefectServiceError(`Test run case not found: ${testRunCaseId}`, 'CASE_NOT_FOUND')
  }

  return { runRef: run.runRef, snapshotCaseRef: runCase.snapshotCaseRef, run: { id: run.id, recycledAt: run.recycledAt } }
}

// ---------------------------------------------------------------------------
// Defect entities (Phase E) — reads
// ---------------------------------------------------------------------------

export async function listDefects(
  input: ListDefectsInput,
): Promise<{ defects: DefectListItem[]; storedTitles: Map<string, string>; hasMore: boolean }> {
  const { actorId, projectId } = input
  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'defects', 'view')

  // VF-33k: the list hides rows without a Jira key; a lookup by id (BUG-370) doesn't.
  const scope =
    input.ids !== undefined
      ? and(eq(defects.projectId, projectId), inArray(defects.id, input.ids))
      : and(
          eq(defects.projectId, projectId),
          isNotNull(defects.externalKey),
          input.q ? defectKeywordCondition(input.q) : undefined,
        )
  const query = db.select().from(defects).where(scope).orderBy(defects.externalKey)

  const rows =
    input.ids !== undefined && input.ids.length === 0
      ? []
      : input.limit === undefined || input.ids !== undefined
        ? await query
        : await query.limit(input.limit).offset(input.offset ?? 0)

  const [summaries, runLinksByDefect] = await Promise.all([
    attachCaseIds(rows.map(toDefectSummary)),
    loadRunLinksByDefect(projectId, rows),
  ])
  return {
    defects: summaries.map((s) => ({ ...s, runLinks: runLinksByDefect.get(s.id) ?? [] })),
    // BUG-191: the raw title column (the DTO's title prefers externalSummary), for the snapshot
    // cache's changed-row check. Server-only; not part of the response.
    storedTitles: new Map(rows.map((row) => [row.id, row.title])),
    hasMore: input.ids === undefined && input.limit !== undefined && rows.length === input.limit,
  }
}

/** BUG-370: the picker's search condition, escaped as Test Cases' keyword search (`caseKeywordCondition`). */
function defectKeywordCondition(keyword: string): SQL {
  const like = `%${keyword.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')}%`.toLowerCase()
  return sql`(LOWER(${defects.externalKey}) LIKE ${like} OR LOWER(${defects.defectRef}) LIKE ${like} OR LOWER(${defects.title}) LIKE ${like} OR LOWER(COALESCE(${defects.externalSummary}, '')) LIKE ${like})`
}

// ---------------------------------------------------------------------------
// Defect entities (Phase E) — writes
// ---------------------------------------------------------------------------

/**
 * Local defect create — retained only for MAIL-4c inbox intake
 * (`DefectIntakeService`). HTTP POST /api/projects/:id/defects is gone (VF-33j);
 * interactive create goes through Jira (`linkDefectFromJira`).
 */
export async function createDefect(input: CreateDefectInput): Promise<DefectSummary> {
  const { actorId, projectId, title, description, status = 'open', severity = 'medium' } = input

  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'defects', 'create')

  const newDefectId = createId()

  let defectRef: string
  try {
    defectRef = await db.transaction(async (tx) => {
      const ref = await generateDefectRef(tx, projectId)

      const newRow: NewDefect = {
        id: newDefectId,
        defectRef: ref,
        projectId,
        title,
        description: description ?? null,
        status,
        severity,
        createdBy: actorId,
      }
      await tx.insert(defects).values(newRow)

      await recordAudit(
        {
          projectId,
          entityType: 'defect',
          entityId: newDefectId,
          action: 'defect.created',
          actorId,
          newValue: { defectRef: ref, title, status, severity },
        },
        tx,
      )

      return ref
    })
  } catch (err: unknown) {
    if (isLockTimeoutError(err)) {
      throw new DefectServiceError(
        'Timed out acquiring the defect reference counter lock. Try again.',
        'REF_COUNTER_TIMEOUT',
      )
    }
    if (isDuplicateKeyError(err)) {
      throw new DefectServiceError(
        'Duplicate defect reference conflict. Try again.',
        'DUPLICATE_DEFECT_REF',
      )
    }
    const message = err instanceof Error ? err.message : String(err)
    logger.error('[DefectService] createDefect transaction failed', {
      projectId,
      error: message,
    })
    throw new DefectServiceError(`Defect creation failed: ${message}`, 'TRANSACTION_FAILED')
  }

  logger.info('[DefectService] defect created', { defectId: newDefectId, defectRef, projectId })

  const [created] = await db.select().from(defects).where(eq(defects.id, newDefectId)).limit(1)
  if (!created) {
    throw new DefectServiceError('Defect could not be loaded after create.', 'TRANSACTION_FAILED')
  }
  return toDefectSummary(created)
}

/** Patch title/description/status on an existing defect (S2-04 / BUG-06). */
export async function updateDefect(input: UpdateDefectInput): Promise<DefectSummary> {
  const {
    actorId,
    projectId,
    defectId,
    title,
    description,
    status,
    severity,
    externalKey,
    externalUrl,
  } = input

  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'defects', 'edit')

  const [existing] = await db
    .select()
    .from(defects)
    .where(and(eq(defects.id, defectId), eq(defects.projectId, projectId)))
    .limit(1)
  if (!existing) {
    throw new DefectServiceError(`Defect not found: ${defectId}`, 'DEFECT_NOT_FOUND')
  }
  if (existing.source === 'jira') {
    const touchingJiraOwned =
      title !== undefined || description !== undefined || status !== undefined || severity !== undefined
    if (touchingJiraOwned) {
      throw new DefectServiceError(
        'Jira-linked defects are read-only in Testlane. Change status, priority, or summary in Jira.',
        'VALIDATION_ERROR',
      )
    }
  }

  const set: Partial<{
    title: string
    description: string | null
    status: DefectStatus
    severity: DefectSeverity
    externalKey: string | null
    externalUrl: string | null
    updatedAt: Date
  }> = {}
  if (title !== undefined && title !== existing.title) set.title = title
  if (description !== undefined && description !== existing.description) set.description = description
  if (status !== undefined && status !== existing.status) set.status = status
  if (severity !== undefined && severity !== existing.severity) set.severity = severity
  if (externalKey !== undefined && externalKey !== (existing.externalKey ?? null)) {
    set.externalKey = externalKey
  }
  if (externalUrl !== undefined && externalUrl !== (existing.externalUrl ?? null)) {
    set.externalUrl = externalUrl
  }

  if (Object.keys(set).length === 0) {
    const [summary] = await attachCaseIds([toDefectSummary(existing)])
    return summary
  }

  set.updatedAt = new Date()
  await db.transaction(async (tx) => {
    await tx.update(defects).set(set).where(eq(defects.id, defectId))
    await recordAudit(
      {
        projectId,
        entityType: 'defect',
        entityId: defectId,
        action: 'defect.updated',
        actorId,
        oldValue: pickAuditOldValue(existing, Object.keys(set)),
        newValue: set,
        metadata: { defectRef: existing.defectRef },
      },
      tx,
    )
  })

  const [summary] = await attachCaseIds([
    toDefectSummary({
      ...existing,
      ...set,
      updatedAt: set.updatedAt ?? existing.updatedAt,
    }),
  ])
  return summary
}

export interface LinkDefectToCaseInput {
  actorId: string
  projectId: string
  caseId: string
  defectId: string
}

export interface LinkDefectToCaseResult {
  testCaseId: string
  defectId: string
  created: boolean
}

/**
 * Design-time link of a defect to a test case (NEW-17). Both must belong to
 * `projectId`. Idempotent: a re-link of an existing pair is a no-op.
 * Audits `defect.case_linked` only when a new row is inserted.
 */
export async function linkDefectToCase(
  input: LinkDefectToCaseInput,
): Promise<LinkDefectToCaseResult> {
  const { actorId, projectId, caseId, defectId } = input

  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'defects', 'edit')

  const [existingCase] = await db
    .select({ id: testCases.id, caseRef: testCases.caseRef })
    .from(testCases)
    .where(and(eq(testCases.id, caseId), eq(testCases.projectId, projectId)))
    .limit(1)
  if (!existingCase) {
    throw new DefectServiceError('Test case not found.', 'CASE_NOT_FOUND')
  }
  // BUG-380 (testlane-shared §1): a case a background job holds refuses the link, an already-linked pair included.
  await assertNoJobOnReadScopes({ projectId, projectWide: false, folderIds: [], folderTrees: [], caseIds: [caseId] })

  const [existingDefect] = await db
    .select({ id: defects.id, defectRef: defects.defectRef })
    .from(defects)
    .where(and(eq(defects.id, defectId), eq(defects.projectId, projectId)))
    .limit(1)
  if (!existingDefect) {
    throw new DefectServiceError('Defect not found.', 'DEFECT_NOT_FOUND')
  }

  const [alreadyLinked] = await db
    .select({ id: caseDefects.id })
    .from(caseDefects)
    .where(and(eq(caseDefects.testCaseId, caseId), eq(caseDefects.defectId, defectId)))
    .limit(1)
  if (alreadyLinked) {
    return { testCaseId: caseId, defectId, created: false }
  }

  try {
    await db.transaction(async (tx) => {
      const link: NewCaseDefect = {
        id: createId(),
        testCaseId: caseId,
        defectId,
      }
      await tx.insert(caseDefects).values(link)

      await recordAudit(
        {
          projectId,
          entityType: 'defect',
          entityId: defectId,
          action: 'defect.case_linked',
          actorId,
          newValue: { testCaseId: caseId, defectId },
          metadata: { defectRef: existingDefect.defectRef, caseRef: existingCase.caseRef },
        },
        tx,
      )
    })
  } catch (err: unknown) {
    if (isDuplicateKeyError(err)) {
      return { testCaseId: caseId, defectId, created: false }
    }
    const message = err instanceof Error ? err.message : String(err)
    logger.error('[DefectService] linkDefectToCase transaction failed', {
      caseId,
      defectId,
      error: message,
    })
    throw new DefectServiceError(`Defect case link failed: ${message}`, 'TRANSACTION_FAILED')
  }

  logger.info('[DefectService] defect linked to case', { caseId, defectId, projectId })
  return { testCaseId: caseId, defectId, created: true }
}

export async function unlinkDefectFromCase(
  input: LinkDefectToCaseInput,
): Promise<LinkDefectToCaseResult> {
  const { actorId, projectId, caseId, defectId } = input

  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'defects', 'edit')

  const [existingCase] = await db
    .select({ id: testCases.id, caseRef: testCases.caseRef })
    .from(testCases)
    .where(and(eq(testCases.id, caseId), eq(testCases.projectId, projectId)))
    .limit(1)
  if (!existingCase) {
    throw new DefectServiceError('Test case not found.', 'CASE_NOT_FOUND')
  }

  const [existingDefect] = await db
    .select({ id: defects.id, defectRef: defects.defectRef })
    .from(defects)
    .where(and(eq(defects.id, defectId), eq(defects.projectId, projectId)))
    .limit(1)
  if (!existingDefect) {
    throw new DefectServiceError('Defect not found.', 'DEFECT_NOT_FOUND')
  }

  const [existingLink] = await db
    .select({ id: caseDefects.id })
    .from(caseDefects)
    .where(and(eq(caseDefects.testCaseId, caseId), eq(caseDefects.defectId, defectId)))
    .limit(1)
  if (!existingLink) {
    throw new DefectServiceError('That defect is not linked to this test case.', 'LINK_NOT_FOUND')
  }

  try {
    await db.transaction(async (tx) => {
      await tx.delete(caseDefects).where(eq(caseDefects.id, existingLink.id))
      await recordAudit(
        {
          projectId,
          entityType: 'defect',
          entityId: defectId,
          action: 'defect.case_unlinked',
          actorId,
          oldValue: { testCaseId: caseId, defectId },
          metadata: { defectRef: existingDefect.defectRef, caseRef: existingCase.caseRef },
        },
        tx,
      )
    })
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err)
    logger.error('[DefectService] unlinkDefectFromCase transaction failed', {
      caseId,
      defectId,
      error: message,
    })
    throw new DefectServiceError(`Defect case unlink failed: ${message}`, 'TRANSACTION_FAILED')
  }

  return { testCaseId: caseId, defectId, created: false }
}

/** Resolve a test_run_cases.id from run + original test case id. */
export async function resolveTestRunCaseId(input: {
  projectId: string
  testRunId: string
  testCaseId: string
}): Promise<string> {
  const { projectId, testRunId, testCaseId } = input
  const [run] = await db
    .select({ id: testRuns.id })
    .from(testRuns)
    .where(and(eq(testRuns.id, testRunId), eq(testRuns.projectId, projectId)))
    .limit(1)
  if (!run) {
    throw new DefectServiceError(`Test run not found: ${testRunId}`, 'RUN_NOT_FOUND')
  }

  const [runCase] = await db
    .select({ id: testRunCases.id })
    .from(testRunCases)
    .where(and(eq(testRunCases.testRunId, testRunId), eq(testRunCases.testCaseId, testCaseId)))
    .limit(1)
  if (!runCase) {
    throw new DefectServiceError(`Test run case not found: ${testCaseId}`, 'CASE_NOT_FOUND')
  }
  return runCase.id
}

// ---------------------------------------------------------------------------
// Defect links — reads
// ---------------------------------------------------------------------------

export async function listDefectLinks(input: ListDefectLinksInput): Promise<DefectLinkRow[]> {
  const { actorId, projectId, testRunId, testRunCaseId, includeUnlinked = false } = input
  await assertPermission(actorId, projectId, 'defects', 'view')
  await assertRunCaseInProject(projectId, testRunId, testRunCaseId)

  const conditions = [eq(runDefectLinks.testRunCaseId, testRunCaseId)]
  if (!includeUnlinked) {
    conditions.push(isNull(runDefectLinks.unlinkedAt))
  }

  return db
    .select()
    .from(runDefectLinks)
    .where(and(...conditions))
    .orderBy(desc(runDefectLinks.linkedAt))
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

/**
 * BUG-241: every check that would refuse a run-case defect link: `defects.edit`, the run case is in
 * the project, and the run is writable (409 RUN_BUILDING while a job builds it, 409
 * RUN_IN_RECYCLE_BIN in the bin). The Jira create routes call this before creating an issue, so
 * Jira never gets an issue Testlane then refuses to link. A run recycled between this check and the
 * link is the accepted residue; linkDefect and linkDefectFromJira still check for themselves.
 */
export async function assertCanLinkRunCase(input: {
  actorId: string
  projectId: string
  testRunId: string
  testRunCaseId: string
}): Promise<{ runRef: string; snapshotCaseRef: string }> {
  const { actorId, projectId, testRunId, testRunCaseId } = input
  await assertPermission(actorId, projectId, 'defects', 'edit')
  const { runRef, snapshotCaseRef, run } = await assertRunCaseInProject(
    projectId,
    testRunId,
    testRunCaseId,
  )
  await assertRunWritable(run)
  return { runRef, snapshotCaseRef }
}

/** BUG-302: the Link execution picker's page size: default 50, at most 100. */
export const DEFECT_LINK_TARGETS_DEFAULT_LIMIT = 50
export const DEFECT_LINK_TARGETS_MAX_LIMIT = 100

export interface ListDefectLinkTargetsInput {
  actorId: string
  projectId: string
  defectId: string
  /** Trimmed, 1-200 characters: the run case's snapshot ref or title, or the run ref (LIKE, escaped). */
  q?: string
  limit?: number
}

/**
 * BUG-302: what a defect's Link execution offers, found on the server whether or not the browser loaded the run:
 * failed or blocked run cases in the project's open runs (status `active`, not in the Recycle Bin: the Dashboard's
 * open-run rule; closed, archived, recycled and still-building runs are left out) with no active link to this
 * defect (matched by `defect_id`, or by `defect_ref` for older rows, as `loadRunLinksByDefect` matches). Newest
 * `executed_at` first, then run ref, then run case id; one SQL read with the limit applied in SQL.
 */
export async function listDefectLinkTargets(
  input: ListDefectLinkTargetsInput,
): Promise<{ targets: DefectRunLink[]; hasMore: boolean }> {
  const { actorId, projectId, defectId } = input
  await assertPermission(actorId, projectId, 'defects', 'view')
  const [defect] = await db
    .select({ id: defects.id, defectRef: defects.defectRef })
    .from(defects)
    .where(and(eq(defects.id, defectId), eq(defects.projectId, projectId)))
    .limit(1)
  if (!defect) {
    throw new DefectServiceError(`Defect not found: ${defectId}`, 'DEFECT_NOT_FOUND')
  }
  const limit = Math.min(Math.max(1, input.limit ?? DEFECT_LINK_TARGETS_DEFAULT_LIMIT), DEFECT_LINK_TARGETS_MAX_LIMIT)
  const q = input.q?.trim()
  const like = q ? `%${q.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')}%`.toLowerCase() : null
  const rows = await db
    .select({
      testRunId: testRuns.id,
      runRef: testRuns.runRef,
      runTitle: testRuns.title,
      testRunCaseId: testRunCases.id,
      testCaseId: testRunCases.testCaseId,
      caseRef: testRunCases.snapshotCaseRef,
      caseTitle: testRunCases.snapshotTitle,
      status: testRunCases.status,
    })
    .from(testRunCases)
    .innerJoin(testRuns, eq(testRuns.id, testRunCases.testRunId))
    .where(
      and(
        eq(testRuns.projectId, projectId),
        eq(testRuns.status, 'active'),
        isNull(testRuns.recycledAt),
        inArray(testRunCases.status, ['fail', 'blocked']),
        sql`NOT EXISTS (SELECT 1 FROM ${runDefectLinks} WHERE ${runDefectLinks.testRunCaseId} = ${testRunCases.id} AND ${runDefectLinks.unlinkedAt} IS NULL AND (${runDefectLinks.defectId} = ${defect.id} OR (${runDefectLinks.defectId} IS NULL AND ${runDefectLinks.defectRef} = ${defect.defectRef})))`,
        like
          ? sql`(LOWER(${testRunCases.snapshotCaseRef}) LIKE ${like} OR LOWER(${testRunCases.snapshotTitle}) LIKE ${like} OR LOWER(${testRuns.runRef}) LIKE ${like})`
          : undefined,
      ),
    )
    .orderBy(desc(testRunCases.executedAt), testRuns.runRef, testRunCases.id)
    .limit(limit + 1)
  return { targets: rows.slice(0, limit), hasMore: rows.length > limit }
}

/** The defect is in the project (404 DEFECT_NOT_FOUND otherwise). */
export async function assertDefectInProject(projectId: string, defectId: string): Promise<void> {
  const [existingDefect] = await db
    .select({ id: defects.id })
    .from(defects)
    .where(and(eq(defects.id, defectId), eq(defects.projectId, projectId)))
    .limit(1)
  if (!existingDefect) {
    throw new DefectServiceError(`Defect not found: ${defectId}`, 'DEFECT_NOT_FOUND')
  }
}

export async function linkDefect(input: LinkDefectInput): Promise<DefectLinkRow> {
  const { actorId, projectId, testRunId, testRunCaseId, defectRef, defectUrl, defectId } = input
  const { runRef, snapshotCaseRef } = await assertCanLinkRunCase({
    actorId,
    projectId,
    testRunId,
    testRunCaseId,
  })

  // Internal defect (Phase E): validate the FK belongs to this project. External
  // refs pass no defectId and skip this — that path is unchanged.
  if (defectId) await assertDefectInProject(projectId, defectId)

  const newLinkId = createId()
  const newLink: NewRunDefectLink = {
    id: newLinkId,
    testRunCaseId,
    defectRef,
    defectId: defectId ?? null,
    defectUrl: defectUrl ?? null,
    linkedBy: actorId,
  }

  try {
    await db.transaction(async (tx) => {
      await tx.insert(runDefectLinks).values(newLink)

      await recordAudit(
        {
          projectId,
          entityType: 'run_defect_link',
          entityId: newLinkId,
          action: 'defect.linked',
          actorId,
          newValue: { defectRef, defectUrl: defectUrl ?? null },
          metadata: { testRunId, runRef, testRunCaseId, snapshotCaseRef },
        },
        tx,
      )
    })
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err)
    logger.error('[DefectService] linkDefect transaction failed', { testRunCaseId, error: message })
    throw err
  }

  const [row] = await db
    .select()
    .from(runDefectLinks)
    .where(eq(runDefectLinks.id, newLinkId))
    .limit(1)
  return row
}

export async function unlinkDefect(input: UnlinkDefectInput): Promise<void> {
  const { actorId, projectId, testRunId, testRunCaseId, linkId } = input
  await assertPermission(actorId, projectId, 'defects', 'edit')
  const { runRef, snapshotCaseRef, run } = await assertRunCaseInProject(
    projectId,
    testRunId,
    testRunCaseId,
  )
  await assertRunWritable(run)

  const [existing] = await db
    .select({ id: runDefectLinks.id, unlinkedAt: runDefectLinks.unlinkedAt, defectRef: runDefectLinks.defectRef })
    .from(runDefectLinks)
    .where(and(eq(runDefectLinks.id, linkId), eq(runDefectLinks.testRunCaseId, testRunCaseId)))
    .limit(1)
  if (!existing) {
    throw new DefectServiceError(`Defect link not found: ${linkId}`, 'LINK_NOT_FOUND')
  }
  if (existing.unlinkedAt) {
    throw new DefectServiceError('Defect link is already unlinked.', 'ALREADY_UNLINKED')
  }

  await db
    .update(runDefectLinks)
    .set({ unlinkedAt: new Date(), unlinkedBy: actorId })
    .where(eq(runDefectLinks.id, linkId))

  await recordAudit({
    projectId,
    entityType: 'run_defect_link',
    entityId: linkId,
    action: 'defect.unlinked',
    actorId,
    oldValue: { defectRef: existing.defectRef },
    metadata: { testRunId, runRef, testRunCaseId, snapshotCaseRef },
  })
}

export interface LinkDefectFromJiraInput {
  actorId: string
  projectId: string
  /** When omitted, creates a standalone project defect with no run-case link. */
  testRunId?: string
  testRunCaseId?: string
  externalKey: string
  externalUrl: string
  externalSummary: string
  externalStatus: string
  externalType?: string | null
  externalPriority?: string | null
  externalAssignee?: string | null
  /** WI-154 */
  externalStatusCategory?: string | null
  /** WI-154 */
  externalTypeLevel?: number | null
  description?: string | null
  title?: string
  /**
   * N-BUG-24: reuse the project's defect that already has this Jira key instead of inserting a second one. Only the
   * route's link action sets it; Create in Jira always makes a new row.
   */
  reuseExisting?: boolean
}

/**
 * Create a Jira-linked defect entity, or with `reuseExisting` reuse the project's row with that key; optionally link it
 * to a run-case execution. `reused` says which.
 */
export async function linkDefectFromJira(
  input: LinkDefectFromJiraInput,
): Promise<{ defect: DefectSummary; link: DefectLinkRow | null; reused: boolean }> {
  const {
    actorId,
    projectId,
    testRunId,
    testRunCaseId,
    externalKey,
    externalUrl,
    externalSummary,
    externalStatus,
    externalType,
    externalPriority,
    externalAssignee,
    externalStatusCategory,
    externalTypeLevel,
    description,
    title,
    reuseExisting = false,
  } = input

  await assertPermission(actorId, projectId, 'defects', 'edit')

  const tieToRun = Boolean(testRunId && testRunCaseId)
  let runRef: string | undefined
  let snapshotCaseRef: string | undefined
  if (tieToRun) {
    const asserted = await assertRunCaseInProject(projectId, testRunId!, testRunCaseId!)
    await assertRunWritable(asserted.run)
    runRef = asserted.runRef
    snapshotCaseRef = asserted.snapshotCaseRef
  }

  // N-BUG-24: a key already in the project links to that defect (the oldest, if duplicates exist) instead of a new row.
  // The run-case checks above have already run, so a refused run writes nothing here either (BUG-241).
  if (reuseExisting) {
    const [existing] = await db
      .select({ id: defects.id, defectRef: defects.defectRef })
      .from(defects)
      .where(and(eq(defects.projectId, projectId), eq(defects.externalKey, externalKey)))
      .orderBy(asc(defects.createdAt), asc(defects.defectRef))
      .limit(1)
    if (existing) {
      // Cache only, like the list's write-through: no audit row, local status left as it is.
      await cacheDefectJiraSnapshots([
        {
          id: existing.id,
          title: title?.trim() || externalSummary || externalKey,
          description: description ?? null,
          externalSummary,
          externalStatus,
          externalType: externalType ?? null,
          externalPriority: externalPriority ?? null,
          externalAssignee: externalAssignee ?? null,
          externalStatusCategory: externalStatusCategory ?? null,
          externalTypeLevel: externalTypeLevel ?? null,
        },
      ])
      let reusedLink: DefectLinkRow | null = null
      if (tieToRun) {
        // An active link from this run case to the defect is returned as it is, never doubled.
        const [active] = await db
          .select()
          .from(runDefectLinks)
          .where(
            and(
              eq(runDefectLinks.testRunCaseId, testRunCaseId!),
              isNull(runDefectLinks.unlinkedAt),
              or(
                eq(runDefectLinks.defectId, existing.id),
                and(isNull(runDefectLinks.defectId), eq(runDefectLinks.defectRef, existing.defectRef)),
              ),
            ),
          )
          .limit(1)
        reusedLink =
          active ??
          (await linkDefect({
            actorId,
            projectId,
            testRunId: testRunId!,
            testRunCaseId: testRunCaseId!,
            defectRef: existing.defectRef,
            defectUrl: externalUrl,
            defectId: existing.id,
          }))
      }
      const [reusedRow] = await db.select().from(defects).where(eq(defects.id, existing.id)).limit(1)
      if (!reusedRow) {
        throw new DefectServiceError('Linked defect could not be loaded.', 'TRANSACTION_FAILED')
      }
      logger.info('[DefectService] Jira defect link reused', {
        defectId: existing.id,
        defectRef: existing.defectRef,
        testRunId: testRunId ?? null,
        runRef: runRef ?? null,
        snapshotCaseRef: snapshotCaseRef ?? null,
      })
      return { defect: toDefectSummary(reusedRow), link: reusedLink, reused: true }
    }
  }

  const now = new Date()
  const defectId = createId()
  let defectRef = ''

  await db.transaction(async (tx) => {
    defectRef = await generateDefectRef(tx, projectId)
    await tx.insert(defects).values({
      id: defectId,
      defectRef,
      projectId,
      title: title?.trim() || externalSummary || externalKey,
      description: description ?? null,
      status: 'open',
      severity: 'medium',
      source: 'jira',
      externalKey,
      externalUrl,
      externalSummary,
      externalStatus,
      externalType: externalType ?? null,
      externalPriority: externalPriority ?? null,
      externalAssignee: externalAssignee ?? null,
      externalStatusCategory: externalStatusCategory ?? null,
      externalTypeLevel: externalTypeLevel ?? null,
      lastSyncedAt: now,
      createdBy: actorId,
    })
    await recordAudit(
      {
        projectId,
        entityType: 'defect',
        entityId: defectId,
        action: 'defect.jira_linked',
        actorId,
        newValue: { externalKey, externalUrl, externalSummary, externalStatus },
        metadata: { defectRef },
      },
      tx,
    )
  })

  const link =
    tieToRun
      ? await linkDefect({
          actorId,
          projectId,
          testRunId: testRunId!,
          testRunCaseId: testRunCaseId!,
          defectRef,
          defectUrl: externalUrl,
          defectId,
        })
      : null

  const [row] = await db.select().from(defects).where(eq(defects.id, defectId)).limit(1)
  if (!row) {
    throw new DefectServiceError('Linked defect could not be loaded.', 'TRANSACTION_FAILED')
  }

  logger.info('[DefectService] Jira defect linked', {
    defectId,
    defectRef,
    testRunId: testRunId ?? null,
    runRef: runRef ?? null,
    snapshotCaseRef: snapshotCaseRef ?? null,
  })

  return { defect: toDefectSummary(row), link, reused: false }
}

export interface JiraMirrorCachePatch {
  id: string
  title: string
  description: string | null
  externalSummary: string | null
  externalStatus: string | null
  externalType: string | null
  externalPriority: string | null
  externalAssignee: string | null
  /** WI-154 */
  externalStatusCategory: string | null
  /** WI-154 */
  externalTypeLevel: number | null
}

const SNAPSHOT_WRITE_BATCH = 5

/**
 * Silent write-through of a live Jira snapshot. No audit — this is cache, not a user edit.
 * Callers pass only rows whose snapshot changed; writes run 5 at a time so a large page can't
 * exhaust the pool (BUG-191).
 */
export async function cacheDefectJiraSnapshots(patches: JiraMirrorCachePatch[]): Promise<void> {
  if (patches.length === 0) return
  const now = new Date()
  for (let i = 0; i < patches.length; i += SNAPSHOT_WRITE_BATCH) {
    await Promise.all(
      patches.slice(i, i + SNAPSHOT_WRITE_BATCH).map((patch) =>
        db
          .update(defects)
          .set({
            title: patch.title,
            description: patch.description,
            externalSummary: patch.externalSummary,
            externalStatus: patch.externalStatus,
            externalType: patch.externalType,
            externalPriority: patch.externalPriority,
            externalAssignee: patch.externalAssignee,
            externalStatusCategory: patch.externalStatusCategory,
            externalTypeLevel: patch.externalTypeLevel,
            lastSyncedAt: now,
            updatedAt: now,
          })
          .where(eq(defects.id, patch.id)),
      ),
    )
  }
  logger.info('[DefectService] Jira snapshots cached', { rows: patches.length })
}

export interface RefreshDefectExternalInput {
  actorId: string
  projectId: string
  defectId: string
  externalSummary: string
  externalStatus: string
  externalType?: string | null
  externalPriority?: string | null
  externalAssignee?: string | null
  /** WI-154: kept as stored when the refresh gets none, like `externalType`. */
  externalStatusCategory?: string | null
  /** WI-154 */
  externalTypeLevel?: number | null
  description?: string | null
}

export async function refreshDefectExternalSnapshot(
  input: RefreshDefectExternalInput,
): Promise<DefectSummary> {
  const {
    actorId,
    projectId,
    defectId,
    externalSummary,
    externalStatus,
    externalType,
    externalPriority,
    externalAssignee,
    externalStatusCategory,
    externalTypeLevel,
    description,
  } = input
  await assertPermission(actorId, projectId, 'defects', 'edit')

  const [existing] = await db
    .select()
    .from(defects)
    .where(and(eq(defects.id, defectId), eq(defects.projectId, projectId)))
    .limit(1)

  if (!existing) {
    throw new DefectServiceError('Defect not found.', 'DEFECT_NOT_FOUND')
  }
  if (existing.source !== 'jira' || !existing.externalKey) {
    throw new DefectServiceError('Defect is not linked from Jira.', 'DEFECT_NOT_FOUND')
  }

  const lastSyncedAt = new Date()
  await db
    .update(defects)
    .set({
      title: externalSummary,
      description: description ?? existing.description,
      externalSummary,
      externalStatus,
      externalType: externalType ?? existing.externalType,
      externalPriority: externalPriority ?? existing.externalPriority,
      externalAssignee: externalAssignee ?? existing.externalAssignee,
      externalStatusCategory: externalStatusCategory ?? existing.externalStatusCategory,
      externalTypeLevel: externalTypeLevel ?? existing.externalTypeLevel,
      lastSyncedAt,
      updatedAt: lastSyncedAt,
    })
    .where(eq(defects.id, defectId))

  return {
    ...toDefectSummary(existing),
    title: externalSummary,
    description: description ?? existing.description,
    externalSummary,
    externalStatus,
    externalType: externalType ?? existing.externalType ?? null,
    externalPriority: externalPriority ?? existing.externalPriority ?? null,
    externalAssignee: externalAssignee ?? existing.externalAssignee ?? null,
    externalStatusCategory: externalStatusCategory ?? existing.externalStatusCategory ?? null,
    externalTypeLevel: externalTypeLevel ?? existing.externalTypeLevel ?? null,
    lastSyncedAt,
    updatedAt: lastSyncedAt,
  }
}

// ---------------------------------------------------------------------------
// BUG-466 part 2 (D1): a Testiny import's rollback deletes the defects it created
// ---------------------------------------------------------------------------

/**
 * Deletes the defects a Testiny import created (Testlane has no defect delete or Recycle Bin otherwise), one
 * `defect.deleted` audit row each, with no per-kind permission check: the rollback route checked the actor's right to
 * roll the import back. One linked to any case outside `importCaseIds`, or to any run result (`run_defect_links`,
 * unlinked rows too: they are history), is kept and counted. Deleting one removes its links to the import's own cases
 * (FK cascade). The chunk's rows are locked first, so a link can't be added between the check and the delete. Only
 * `ids` are touched; one already gone is skipped. `importCaseIds` is tested in memory, never sent as an `IN` list.
 */
export async function deleteImportedDefects(
  input: RemoveImportCreatedInput & { importCaseIds: ReadonlySet<string> },
): Promise<RemoveImportCreatedResult> {
  const { actorId, projectId, rollbackJobId, importCaseIds } = input
  const result: RemoveImportCreatedResult = { removed: 0, kept: 0 }
  for (const ids of chunk([...new Set(input.ids)], REMOVE_CHUNK)) {
    await db.transaction(async (tx) => {
      const rows = await tx
        .select({ id: defects.id, defectRef: defects.defectRef, title: defects.title, externalKey: defects.externalKey })
        .from(defects)
        .where(and(eq(defects.projectId, projectId), inArray(defects.id, ids)))
        .for('update')
      if (rows.length === 0) return
      const rowIds = rows.map((row) => row.id)
      const caseLinks = await tx
        .select({ defectId: caseDefects.defectId, testCaseId: caseDefects.testCaseId })
        .from(caseDefects)
        .where(inArray(caseDefects.defectId, rowIds))
      const runLinks = await tx
        .selectDistinct({ defectId: runDefectLinks.defectId })
        .from(runDefectLinks)
        .where(inArray(runDefectLinks.defectId, rowIds))
      const inUse = new Set<string | null>([
        ...caseLinks.filter((link) => !importCaseIds.has(link.testCaseId)).map((link) => link.defectId),
        ...runLinks.map((link) => link.defectId),
      ])
      const removable = rows.filter((row) => !inUse.has(row.id))
      result.kept += rows.length - removable.length
      if (removable.length === 0) return
      await tx.delete(defects).where(inArray(defects.id, removable.map((row) => row.id)))
      await recordAuditMany(
        removable.map((row) => ({
          projectId,
          entityType: 'defect',
          entityId: row.id,
          action: 'defect.deleted',
          actorId,
          oldValue: { defectRef: row.defectRef, title: row.title, externalKey: row.externalKey },
          metadata: { importRollbackJobId: rollbackJobId },
        })),
        tx,
      )
      result.removed += removable.length
    })
    await input.onChunk?.(result)
  }
  return result
}
