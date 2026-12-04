/**
 * RequirementService.ts
 * Testlane — Service layer
 *
 * Requirements (project-scoped entities) + case<->requirement links
 * (new-tables candidate, Phase D). Greenfield — there was no prior table, so
 * this establishes the entity + ref-counter + link pattern that Phase E
 * (defects) reuses. Modeled directly on TestCaseService.ts:
 *   - exported async fns taking one typed input with actorId/projectId
 *   - assertProjectExists + assertMinProjectRole for RBAC (viewer to read,
 *     contributor to write) — no INSUFFICIENT_PERMISSIONS code of its own
 *   - db.transaction() for writes, recordAudit() inside the tx
 *   - createId() for ULIDs; typed RequirementServiceError with a code union
 *
 * Deliberate decisions (flagged so they aren't silently re-derived):
 *   - requirement_ref format: 'REQ-' + a plain integer (e.g. 'REQ-1'), minted
 *     via the same ref_counters transactional pattern as
 *     TestCaseService.generateCaseRef(). The frontend's zero-padded
 *     'REQ-00001' (demo-model.ts formatRequirementKey) is a purely client-side
 *     optimistic-key convention — the DB ref wins once reconciled, exactly like
 *     case_ref. The status enum is lowercase here; requirement-client.ts maps it
 *     to/from the Capitalized frontend RequirementStatus.
 *   - linkRequirementToCase is idempotent (upsert-safe): a re-link of an
 *     already-linked (case, requirement) pair is a no-op, not a duplicate-key
 *     error. unlinkRequirementFromCase removes that pair and audits
 *     `requirement.unlinked`.
 *   - ref_counters is a real migrated table (SCHEMA-01/BUG-09 hardening —
 *     drizzle/0014_ref_counters_schema_checkpoint.sql, schema.ts's
 *     `refCounters`); previously only created ad hoc by the seed script,
 *     which is exactly why an out-of-band local DB could retain a stale
 *     3-value entity_type ENUM and throw "Data truncated for column
 *     'entity_type'" on requirement/defect create (BUG-09).
 */

import { and, asc, eq, inArray, isNotNull, isNull } from 'drizzle-orm'
import { sql } from 'drizzle-orm'
import {
  caseRequirements,
  projects,
  requirements,
  testCases,
  type NewCaseRequirement,
  type NewRequirement,
} from '../schema'
import { db } from '../src/index'
import { logger } from '../src/logger'
import { assertNoJobOnReadScopes } from '../src/bulk-jobs/job-guard'
import { assertPermission } from '../src/rbac/assert-min-role'
import { createId } from '../src/utils/id'
import { pickAuditOldValue, recordAudit, recordAuditMany } from './AuditService'
import { chunk } from '../src/utils/chunk'
import { REMOVE_CHUNK, type RemoveImportCreatedInput, type RemoveImportCreatedResult } from '../src/import/created-entities'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type RequirementStatus = 'draft' | 'approved' | 'implemented' | 'obsolete'

export type RequirementSource = 'local' | 'jira'

export interface RequirementSummary {
  id: string
  requirementRef: string
  projectId: string
  title: string
  description: string | null
  status: RequirementStatus
  source: RequirementSource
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
}

export interface ListRequirementsInput {
  actorId: string
  projectId: string
  limit?: number
  offset?: number
  /**
   * BUG-370: look up these ids (the route caps them at 100) instead of listing: no paging, and key-less
   * rows included, so a case panel can show every requirement linked to it. Ids of another project are absent.
   */
  ids?: string[]
}

export interface UpdateRequirementInput {
  actorId: string
  projectId: string
  requirementId: string
  title?: string
  description?: string | null
  status?: RequirementStatus
}

export interface LinkRequirementInput {
  actorId: string
  projectId: string
  caseId: string
  requirementId: string
}

export interface LinkRequirementResult {
  testCaseId: string
  requirementId: string
  /** false when the link already existed (idempotent re-link). */
  created: boolean
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type RequirementServiceErrorCode =
  | 'PROJECT_NOT_FOUND'
  | 'CASE_NOT_FOUND'
  | 'REQUIREMENT_NOT_FOUND'
  | 'DUPLICATE_REQUIREMENT_REF'
  | 'REF_COUNTER_TIMEOUT'
  | 'TRANSACTION_FAILED'
  | 'LINK_NOT_FOUND'

export class RequirementServiceError extends Error {
  constructor(
    message: string,
    public readonly code: RequirementServiceErrorCode,
  ) {
    super(message)
    this.name = 'RequirementServiceError'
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
    throw new RequirementServiceError('Project not found.', 'PROJECT_NOT_FOUND')
  }
}

/**
 * Atomically generate the next requirement_ref for a project. Mirrors
 * TestCaseService.generateCaseRef() exactly, but for entity_type='requirement'
 * and the unpadded 'REQ-<n>' format. Must be called inside a db.transaction().
 */
export async function generateRequirementRef(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  projectId: string,
): Promise<string> {
  await tx.execute(sql`
    INSERT INTO ref_counters (project_id, entity_type, next_value)
    VALUES (${projectId}, 'requirement', 1)
    ON DUPLICATE KEY UPDATE next_value = next_value + 0
  `)

  const counterResult = await tx.execute(sql`
    SELECT next_value
    FROM ref_counters
    WHERE project_id = ${projectId} AND entity_type = 'requirement'
    FOR UPDATE
  `)

  const rows = counterResult[0] as unknown as Array<{ next_value: number }>
  const counterRow = rows[0]

  if (!counterRow) {
    throw new RequirementServiceError(
      'Failed to initialise ref counter — counter row missing.',
      'REF_COUNTER_TIMEOUT',
    )
  }

  const currentRef = counterRow.next_value

  await tx.execute(sql`
    UPDATE ref_counters
    SET next_value = next_value + 1
    WHERE project_id = ${projectId} AND entity_type = 'requirement'
  `)

  return `REQ-${currentRef}`
}

function toRequirementSummary(row: typeof requirements.$inferSelect): RequirementSummary {
  return {
    id: row.id,
    requirementRef: row.requirementRef,
    projectId: row.projectId,
    title: row.externalSummary || row.title,
    description: row.description,
    status: row.status as RequirementStatus,
    source: (row.source ?? 'local') as RequirementSource,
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
  }
}

/**
 * Batch-load requirement ids linked to a set of case ids, grouped by case id
 * and ordered oldest-link-first. One query for the whole set (no N+1) — used by
 * TestCaseService.listCases()/getCase() to attach requirementIds to each case.
 */
export async function loadRequirementIdsByCase(
  caseIds: string[],
): Promise<Map<string, string[]>> {
  const byCase = new Map<string, string[]>()
  if (caseIds.length === 0) return byCase
  const rows = await db
    .select({
      testCaseId: caseRequirements.testCaseId,
      requirementId: caseRequirements.requirementId,
    })
    .from(caseRequirements)
    .where(inArray(caseRequirements.testCaseId, caseIds))
    .orderBy(caseRequirements.createdAt)
  for (const r of rows) {
    const list = byCase.get(r.testCaseId) ?? []
    list.push(r.requirementId)
    byCase.set(r.testCaseId, list)
  }
  return byCase
}

// ---------------------------------------------------------------------------
// Requirements — reads
// ---------------------------------------------------------------------------

export async function listRequirements(
  input: ListRequirementsInput,
): Promise<{
  requirements: RequirementSummary[]
  storedTitles: Map<string, string>
  hasMore: boolean
}> {
  const { actorId, projectId } = input
  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'requirements', 'view')

  // VF-33k: the list hides rows without a Jira key; a lookup by id (BUG-370) doesn't.
  const scope =
    input.ids !== undefined
      ? and(eq(requirements.projectId, projectId), inArray(requirements.id, input.ids))
      : and(eq(requirements.projectId, projectId), isNotNull(requirements.externalKey))
  const query = db.select().from(requirements).where(scope).orderBy(requirements.externalKey)

  const rows =
    input.ids !== undefined && input.ids.length === 0
      ? []
      : input.limit === undefined || input.ids !== undefined
        ? await query
        : await query.limit(input.limit).offset(input.offset ?? 0)

  return {
    requirements: rows.map(toRequirementSummary),
    // BUG-191: the raw title column (the DTO's title prefers externalSummary), for the snapshot
    // cache's changed-row check. Server-only; not part of the response.
    storedTitles: new Map(rows.map((row) => [row.id, row.title])),
    hasMore: input.ids === undefined && input.limit !== undefined && rows.length === input.limit,
  }
}

export interface GetRequirementCoverageInput {
  actorId: string
  projectId: string
  requirementIds: string[]
}

export interface RequirementCoverageCounts {
  linkedCaseCount: number
  passed: number
  failed: number
  blocked: number
  notRun: number
}

/**
 * N-BUG-18: each requirement's linked cases, counted on the server so a large project counts every linked case, not
 * only the ones the browser holds. Non-archived, non-recycled cases of this project, grouped by `last_result`
 * (LastResultService: the latest real result across all runs); `not_run` and `skip` count as not run. Takes a list so
 * the Requirements list can ask for a page of rows (N-BUG-22). Every requested id gets an entry; an id that isn't a
 * requirement of this project is REQUIREMENT_NOT_FOUND.
 */
export async function getRequirementCoverage(
  input: GetRequirementCoverageInput,
): Promise<Map<string, RequirementCoverageCounts>> {
  const { actorId, projectId } = input
  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'requirements', 'view')

  const requirementIds = [...new Set(input.requirementIds)]
  const coverage = new Map<string, RequirementCoverageCounts>()
  if (requirementIds.length === 0) return coverage

  const found = await db
    .select({ id: requirements.id })
    .from(requirements)
    .where(and(eq(requirements.projectId, projectId), inArray(requirements.id, requirementIds)))
  if (found.length !== requirementIds.length) {
    throw new RequirementServiceError('Requirement not found.', 'REQUIREMENT_NOT_FOUND')
  }
  for (const id of requirementIds) {
    coverage.set(id, { linkedCaseCount: 0, passed: 0, failed: 0, blocked: 0, notRun: 0 })
  }

  const rows = await db
    .select({
      requirementId: caseRequirements.requirementId,
      lastResult: testCases.lastResult,
      n: sql<number>`count(*)`,
    })
    .from(caseRequirements)
    .innerJoin(testCases, eq(caseRequirements.testCaseId, testCases.id))
    .where(
      and(
        inArray(caseRequirements.requirementId, requirementIds),
        eq(testCases.projectId, projectId),
        eq(testCases.isArchived, false),
        isNull(testCases.recycledAt),
      ),
    )
    .groupBy(caseRequirements.requirementId, testCases.lastResult)

  for (const row of rows) {
    const counts = coverage.get(row.requirementId)
    if (!counts) continue
    const n = Number(row.n)
    counts.linkedCaseCount += n
    if (row.lastResult === 'pass') counts.passed += n
    else if (row.lastResult === 'fail') counts.failed += n
    else if (row.lastResult === 'blocked') counts.blocked += n
    else counts.notRun += n
  }
  return coverage
}

// ---------------------------------------------------------------------------
// Requirements — writes
// ---------------------------------------------------------------------------

/** Patch title/description/status on an existing requirement (S2-04 / BUG-06). */
export async function updateRequirement(
  input: UpdateRequirementInput,
): Promise<RequirementSummary> {
  const { actorId, projectId, requirementId, title, description, status } = input

  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'requirements', 'edit')

  const [existing] = await db
    .select()
    .from(requirements)
    .where(and(eq(requirements.id, requirementId), eq(requirements.projectId, projectId)))
    .limit(1)
  if (!existing) {
    throw new RequirementServiceError('Requirement not found.', 'REQUIREMENT_NOT_FOUND')
  }
  if (existing.source === 'jira') {
    return toRequirementSummary(existing)
  }

  const set: Partial<{
    title: string
    description: string | null
    status: RequirementStatus
    updatedAt: Date
  }> = {}
  if (title !== undefined && title !== existing.title) set.title = title
  if (description !== undefined && description !== existing.description) set.description = description
  if (status !== undefined && status !== existing.status) set.status = status

  if (Object.keys(set).length === 0) {
    return toRequirementSummary(existing)
  }

  set.updatedAt = new Date()
  await db.transaction(async (tx) => {
    await tx.update(requirements).set(set).where(eq(requirements.id, requirementId))
    await recordAudit(
      {
        projectId,
        entityType: 'requirement',
        entityId: requirementId,
        action: 'requirement.updated',
        actorId,
        oldValue: pickAuditOldValue(existing, Object.keys(set)),
        newValue: set,
        metadata: { requirementRef: existing.requirementRef },
      },
      tx,
    )
  })

  const [updated] = await db
    .select()
    .from(requirements)
    .where(eq(requirements.id, requirementId))
    .limit(1)
  return toRequirementSummary(updated ?? existing)
}

/**
 * Link a requirement to a test case. Both must belong to `projectId`. Idempotent
 * (upsert-safe): if the (case, requirement) pair is already linked, this is a
 * no-op returning `created: false` rather than a duplicate-key error. Audits
 * `requirement.linked` only when a new row is actually inserted.
 */
/**
 * BUG-380: may this actor link a requirement to this case now? The project exists, `requirements` `edit`, the case is
 * in the project (CASE_NOT_FOUND), and no queued or running background job (an import, an import rollback, a bulk
 * move, recycle or copy) holds the case's folder (409 `JOB_IN_PROGRESS`, testlane-shared §1). The requirement side's twin
 * of `assertCanLinkRunCase` (BUG-241): the Jira link and Create in Jira call it before anything is written or created
 * in Jira, so a refused case leaves no requirement row and no Jira issue.
 */
export async function assertCanLinkRequirementCase(input: {
  actorId: string
  projectId: string
  caseId: string
}): Promise<{ caseRef: string }> {
  const { actorId, projectId, caseId } = input
  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'requirements', 'edit')
  const [existingCase] = await db
    .select({ id: testCases.id, caseRef: testCases.caseRef })
    .from(testCases)
    .where(and(eq(testCases.id, caseId), eq(testCases.projectId, projectId)))
    .limit(1)
  if (!existingCase) {
    throw new RequirementServiceError('Test case not found.', 'CASE_NOT_FOUND')
  }
  await assertNoJobOnReadScopes({ projectId, projectWide: false, folderIds: [], folderTrees: [], caseIds: [caseId] })
  return { caseRef: existingCase.caseRef }
}

export async function linkRequirementToCase(
  input: LinkRequirementInput,
): Promise<LinkRequirementResult> {
  const { actorId, projectId, caseId, requirementId } = input

  // BUG-380: a held case refuses before any read of the link, an already-linked pair included (one rule).
  const existingCase = await assertCanLinkRequirementCase({ actorId, projectId, caseId })

  const [existingReq] = await db
    .select({ id: requirements.id, requirementRef: requirements.requirementRef })
    .from(requirements)
    .where(and(eq(requirements.id, requirementId), eq(requirements.projectId, projectId)))
    .limit(1)
  if (!existingReq) {
    throw new RequirementServiceError('Requirement not found.', 'REQUIREMENT_NOT_FOUND')
  }

  const [alreadyLinked] = await db
    .select({ id: caseRequirements.id })
    .from(caseRequirements)
    .where(
      and(
        eq(caseRequirements.testCaseId, caseId),
        eq(caseRequirements.requirementId, requirementId),
      ),
    )
    .limit(1)
  if (alreadyLinked) {
    return { testCaseId: caseId, requirementId, created: false }
  }

  try {
    await db.transaction(async (tx) => {
      const link: NewCaseRequirement = {
        id: createId(),
        testCaseId: caseId,
        requirementId,
      }
      await tx.insert(caseRequirements).values(link)

      await recordAudit(
        {
          projectId,
          entityType: 'requirement',
          entityId: requirementId,
          action: 'requirement.linked',
          actorId,
          newValue: { testCaseId: caseId, requirementId },
          metadata: { requirementRef: existingReq.requirementRef, caseRef: existingCase.caseRef },
        },
        tx,
      )
    })
  } catch (err: unknown) {
    // A concurrent link of the same pair races past the pre-check above and
    // hits the UNIQUE constraint — treat as the idempotent no-op it is.
    if (isDuplicateKeyError(err)) {
      return { testCaseId: caseId, requirementId, created: false }
    }
    const message = err instanceof Error ? err.message : String(err)
    logger.error('[RequirementService] linkRequirementToCase transaction failed', {
      caseId,
      requirementId,
      error: message,
    })
    throw new RequirementServiceError(
      `Requirement link failed: ${message}`,
      'TRANSACTION_FAILED',
    )
  }

  logger.info('[RequirementService] requirement linked to case', {
    caseId,
    requirementId,
    projectId,
  })

  return { testCaseId: caseId, requirementId, created: true }
}

export async function unlinkRequirementFromCase(
  input: LinkRequirementInput,
): Promise<LinkRequirementResult> {
  const { actorId, projectId, caseId, requirementId } = input

  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'requirements', 'edit')

  const [existingCase] = await db
    .select({ id: testCases.id, caseRef: testCases.caseRef })
    .from(testCases)
    .where(and(eq(testCases.id, caseId), eq(testCases.projectId, projectId)))
    .limit(1)
  if (!existingCase) {
    throw new RequirementServiceError('Test case not found.', 'CASE_NOT_FOUND')
  }

  const [existingReq] = await db
    .select({ id: requirements.id, requirementRef: requirements.requirementRef })
    .from(requirements)
    .where(and(eq(requirements.id, requirementId), eq(requirements.projectId, projectId)))
    .limit(1)
  if (!existingReq) {
    throw new RequirementServiceError('Requirement not found.', 'REQUIREMENT_NOT_FOUND')
  }

  const [existingLink] = await db
    .select({ id: caseRequirements.id })
    .from(caseRequirements)
    .where(
      and(
        eq(caseRequirements.testCaseId, caseId),
        eq(caseRequirements.requirementId, requirementId),
      ),
    )
    .limit(1)
  if (!existingLink) {
    throw new RequirementServiceError('That requirement is not linked to this test case.', 'LINK_NOT_FOUND')
  }

  try {
    await db.transaction(async (tx) => {
      await tx.delete(caseRequirements).where(eq(caseRequirements.id, existingLink.id))
      await recordAudit(
        {
          projectId,
          entityType: 'requirement',
          entityId: requirementId,
          action: 'requirement.unlinked',
          actorId,
          oldValue: { testCaseId: caseId, requirementId },
          metadata: { requirementRef: existingReq.requirementRef, caseRef: existingCase.caseRef },
        },
        tx,
      )
    })
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err)
    logger.error('[RequirementService] unlinkRequirementFromCase transaction failed', {
      caseId,
      requirementId,
      error: message,
    })
    throw new RequirementServiceError(`Requirement unlink failed: ${message}`, 'TRANSACTION_FAILED')
  }

  return { testCaseId: caseId, requirementId, created: false }
}

export interface LinkRequirementFromJiraInput {
  actorId: string
  projectId: string
  /** When omitted, creates a standalone project requirement with no case link. */
  caseId?: string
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
   * N-BUG-23: reuse the project's requirement that already has this Jira key instead of inserting a second one. Only
   * the route's link action sets it; Create in Jira always makes a new row.
   */
  reuseExisting?: boolean
}

/**
 * Create a Jira-linked requirement row, or with `reuseExisting` reuse the project's row with that key; optionally link it
 * to a case. `reused` says which.
 */
export async function linkRequirementFromJira(
  input: LinkRequirementFromJiraInput,
): Promise<{ requirement: RequirementSummary; link: LinkRequirementResult | null; reused: boolean }> {
  const {
    actorId,
    projectId,
    caseId,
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

  // BUG-380, BUG-241: a held case refuses before the requirement row and its audit are written (and the route's
  // Create calls this before Jira creates the issue).
  if (caseId) await assertCanLinkRequirementCase({ actorId, projectId, caseId })
  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'requirements', 'edit')

  // N-BUG-23: a key already in the project links to that requirement (the oldest, if duplicates exist) instead of a new row.
  if (reuseExisting) {
    const [existing] = await db
      .select({ id: requirements.id })
      .from(requirements)
      .where(and(eq(requirements.projectId, projectId), eq(requirements.externalKey, externalKey)))
      .orderBy(asc(requirements.createdAt), asc(requirements.requirementRef))
      .limit(1)
    if (existing) {
      // Cache only, like the list's write-through: no audit row, local status left as it is.
      await cacheRequirementJiraSnapshots([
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
      const reusedLink = caseId
        ? await linkRequirementToCase({ actorId, projectId, caseId, requirementId: existing.id })
        : null
      const [reusedRow] = await db.select().from(requirements).where(eq(requirements.id, existing.id)).limit(1)
      if (!reusedRow) {
        throw new RequirementServiceError('Linked requirement could not be loaded.', 'TRANSACTION_FAILED')
      }
      return { requirement: toRequirementSummary(reusedRow), link: reusedLink, reused: true }
    }
  }

  const now = new Date()
  const newRequirementId = createId()
  let requirementRef = ''

  await db.transaction(async (tx) => {
    requirementRef = await generateRequirementRef(tx, projectId)
    const newRow: NewRequirement = {
      id: newRequirementId,
      requirementRef,
      projectId,
      title: title?.trim() || externalSummary || externalKey,
      description: description ?? null,
      status: 'draft',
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
    }
    await tx.insert(requirements).values(newRow)
    await recordAudit(
      {
        projectId,
        entityType: 'requirement',
        entityId: newRequirementId,
        action: 'requirement.jira_linked',
        actorId,
        newValue: { externalKey, externalUrl, externalSummary, externalStatus },
        metadata: { requirementRef },
      },
      tx,
    )
  })

  const link = caseId
    ? await linkRequirementToCase({
        actorId,
        projectId,
        caseId,
        requirementId: newRequirementId,
      })
    : null

  const [row] = await db
    .select()
    .from(requirements)
    .where(eq(requirements.id, newRequirementId))
    .limit(1)

  if (!row) {
    throw new RequirementServiceError(
      'Linked requirement could not be loaded.',
      'TRANSACTION_FAILED',
    )
  }

  return { requirement: toRequirementSummary(row), link, reused: false }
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
export async function cacheRequirementJiraSnapshots(patches: JiraMirrorCachePatch[]): Promise<void> {
  if (patches.length === 0) return
  const now = new Date()
  for (let i = 0; i < patches.length; i += SNAPSHOT_WRITE_BATCH) {
    await Promise.all(
      patches.slice(i, i + SNAPSHOT_WRITE_BATCH).map((patch) =>
        db
          .update(requirements)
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
          .where(eq(requirements.id, patch.id)),
      ),
    )
  }
  logger.info('[RequirementService] Jira snapshots cached', { rows: patches.length })
}

export interface RefreshRequirementExternalInput {
  actorId: string
  projectId: string
  requirementId: string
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

export async function refreshRequirementExternalSnapshot(
  input: RefreshRequirementExternalInput,
): Promise<RequirementSummary> {
  const {
    actorId,
    projectId,
    requirementId,
    externalSummary,
    externalStatus,
    externalType,
    externalPriority,
    externalAssignee,
    externalStatusCategory,
    externalTypeLevel,
    description,
  } = input
  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'requirements', 'edit')

  const [existing] = await db
    .select()
    .from(requirements)
    .where(and(eq(requirements.id, requirementId), eq(requirements.projectId, projectId)))
    .limit(1)

  if (!existing) {
    throw new RequirementServiceError('Requirement not found.', 'REQUIREMENT_NOT_FOUND')
  }
  if (existing.source !== 'jira' || !existing.externalKey) {
    throw new RequirementServiceError(
      'Requirement is not linked from Jira.',
      'REQUIREMENT_NOT_FOUND',
    )
  }

  const lastSyncedAt = new Date()
  await db
    .update(requirements)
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
    .where(eq(requirements.id, requirementId))

  return {
    ...toRequirementSummary(existing),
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
// BUG-466 part 2 (D1): a Testiny import's rollback deletes the requirements it created
// ---------------------------------------------------------------------------

/**
 * Deletes the requirements a Testiny import created (Testlane has no requirement delete or Recycle Bin otherwise), one
 * `requirement.deleted` audit row each, with no per-kind permission check: the rollback route checked the actor's
 * right to roll the import back. One linked to any case outside `importCaseIds` (the cases this import created) is
 * kept and counted. Deleting one removes its links to the import's own cases (FK cascade). The chunk's rows are locked
 * first, so a link can't be added between the check and the delete. Only `ids` are touched; one already gone is
 * skipped. `importCaseIds` is tested in memory, never sent as an `IN` list (it can hold 100,000 ids).
 */
export async function deleteImportedRequirements(
  input: RemoveImportCreatedInput & { importCaseIds: ReadonlySet<string> },
): Promise<RemoveImportCreatedResult> {
  const { actorId, projectId, rollbackJobId, importCaseIds } = input
  const result: RemoveImportCreatedResult = { removed: 0, kept: 0 }
  for (const ids of chunk([...new Set(input.ids)], REMOVE_CHUNK)) {
    await db.transaction(async (tx) => {
      const rows = await tx
        .select({ id: requirements.id, requirementRef: requirements.requirementRef, title: requirements.title, externalKey: requirements.externalKey })
        .from(requirements)
        .where(and(eq(requirements.projectId, projectId), inArray(requirements.id, ids)))
        .for('update')
      if (rows.length === 0) return
      const links = await tx
        .select({ requirementId: caseRequirements.requirementId, testCaseId: caseRequirements.testCaseId })
        .from(caseRequirements)
        .where(inArray(caseRequirements.requirementId, rows.map((row) => row.id)))
      const inUse = new Set(links.filter((link) => !importCaseIds.has(link.testCaseId)).map((link) => link.requirementId))
      const removable = rows.filter((row) => !inUse.has(row.id))
      result.kept += rows.length - removable.length
      if (removable.length === 0) return
      await tx.delete(requirements).where(inArray(requirements.id, removable.map((row) => row.id)))
      await recordAuditMany(
        removable.map((row) => ({
          projectId,
          entityType: 'requirement',
          entityId: row.id,
          action: 'requirement.deleted',
          actorId,
          oldValue: { requirementRef: row.requirementRef, title: row.title, externalKey: row.externalKey },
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
