/**
 * MilestoneService — a project's milestones (WI-100, Testiny import R11; N-WI-21 part 1): an `MS-<n>` ref, title,
 * description, start and due date-times, a closed stamp, and the runs that link to them. Status is derived from
 * `closed_at` (NULL = active), never stored. Data and API only; there is no milestones screen yet (WI-101).
 *
 * RBAC reuses the run keys: list and detail `testRuns.view`, create `testRuns.create`, edit and delete `testRuns.edit`.
 * `createdAt`, `createdBy` and the external ID pair are import-only on create.
 */

import { and, asc, desc, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm'
import { alias } from 'drizzle-orm/mysql-core'
import { bulkJobs, milestones, projects, testRuns, users } from '../schema'
import { db } from '../src/index'
import {
  assertImportWrite,
  assertUsersInActorOrg,
  importAuditMetadata,
  isDuplicateKeyOn,
  readExternalRef,
  parseImportDate,
  readImportDates,
  suppliedImportFields,
  type ExistingFlag,
  type ExternalRef,
} from '../src/import/import-fields'
import { assertPermission } from '../src/rbac/assert-min-role'
import { createId } from '../src/utils/id'
import { chunk } from '../src/utils/chunk'
import { ACTIVE_JOB_STATUSES, assertMilestoneNotHeld, JobInProgressError } from '../src/bulk-jobs/job-guard'
import { runPolicyRefusal } from '../src/runs/run-policy'
import { assertRunWritable, RecycleBinServiceError } from './RecycleBinService'
import { REMOVE_CHUNK, type RemoveImportCreatedInput, type RemoveImportCreatedResult } from '../src/import/created-entities'
import { recordAudit, recordAuditMany } from './AuditService'
import {
  listMilestoneDefectRows,
  listMilestoneRequirementRows,
  milestoneSummaryCounts,
  type MilestoneDefectRow,
  type MilestoneRequirementFilter,
  type MilestoneRequirementRow,
  type MilestoneRequirementSort,
  type MilestoneSummaryCounts,
  type PagedRows,
} from './milestone-rollup'

export type {
  MilestoneDefectRow,
  MilestoneRequirementRow,
  MilestoneRequirementSort,
  MilestoneSummaryCounts,
  PagedRows,
} from './milestone-rollup'

export type MilestoneStatus = 'active' | 'closed'

/** Runs linked to a milestone, recycled runs left out, archived ones counted. A `plans` key can sit beside it later. */
export interface MilestoneRunCounts {
  total: number
  manual: number
  automated: number
}

export interface MilestoneIO {
  id: string
  projectId: string
  /** `MS-<n>`, unique per project. */
  ref: string
  title: string
  description: string | null
  /** Start date-time (UTC), or null. */
  startAt: Date | null
  /** Due date-time (UTC), or null. */
  dueAt: Date | null
  /** The UTC date of `dueAt` (YYYY-MM-DD), or null. Kept for the import and the public v1 list. */
  dueDate: string | null
  /** Derived: `closed` when `closedAt` is set. */
  status: MilestoneStatus
  closedAt: Date | null
  closedBy: string | null
  closedByName: string | null
  createdBy: string | null
  createdByName: string | null
  createdAt: Date
  updatedAt: Date
  externalSource: string | null
  externalId: string | null
  runs: MilestoneRunCounts
  /** Same as `runs.total` (public field, kept). */
  runCount: number
}

/** Project-wide counts for the list, ignoring `status` and `q`. */
export interface MilestoneCounts {
  all: number
  open: number
  closed: number
}

export type MilestoneSort = 'dueAt' | 'startAt' | 'title' | 'ref' | 'createdAt' | 'status'
export type MilestoneSortOrder = 'asc' | 'desc'
export type MilestoneStatusFilter = 'open' | 'closed'

export type MilestoneServiceErrorCode =
  | 'PROJECT_NOT_FOUND'
  | 'MILESTONE_NOT_FOUND'
  | 'INSUFFICIENT_PERMISSIONS'
  | 'VALIDATION_ERROR'
  | 'TRANSACTION_FAILED'
  /** N-WI-21 task-02: the milestone is closed (a write that would change it or its runs). */
  | 'MILESTONE_CLOSED'
  /** N-WI-21 task-02: reopen of a milestone that isn't closed. */
  | 'MILESTONE_NOT_CLOSED'
  /** N-WI-21 task-02: the project's "Allow re-opening milestones" policy refuses this actor. */
  | 'MILESTONE_REOPEN_FORBIDDEN'
  /** N-WI-21 task-02: a run id of the bulk route isn't a run of the project. */
  | 'RUN_NOT_FOUND'

/** N-WI-21 task-02: the refusal for a write to a closed milestone itself. */
export const MILESTONE_CLOSED_MESSAGE = 'This milestone is closed. Reopen it first.'
/** N-WI-21 task-02: the refusal for a locked run (its milestone is closed); every run path sends the same words. */
export const RUN_MILESTONE_CLOSED_MESSAGE = "This run's milestone is closed. Reopen the milestone first."

export class MilestoneServiceError extends Error {
  constructor(
    message: string,
    public readonly code: MilestoneServiceErrorCode,
  ) {
    super(message)
    this.name = 'MilestoneServiceError'
  }
}

/**
 * The milestone date fields create and PATCH accept. `startAt` and `dueAt` are ISO date-times with an offset (or a
 * Date); `dueDate` (YYYY-MM-DD) is the legacy form, stored as that day 00:00:00Z. Sending both `dueDate` and `dueAt`
 * is refused.
 */
export interface MilestoneDateFields {
  startAt?: string | Date | null
  dueAt?: string | Date | null
  dueDate?: string | null
}

export interface CreateMilestoneInput extends MilestoneDateFields {
  actorId: string
  projectId: string
  title: string
  description?: string | null
  /** Import-only: the original creator (a user of the org, active or not) and time; `updated_at` is the same. */
  createdBy?: string
  createdAt?: string
  /** Import-only, set together: a re-send returns the existing milestone. */
  externalSource?: string
  externalId?: string
}

export interface UpdateMilestoneInput {
  actorId: string
  projectId: string
  milestoneId: string
  patch: { title?: string; description?: string | null } & MilestoneDateFields
}

type DbTx = Parameters<Parameters<typeof db.transaction>[0]>[0]

async function assertProjectExists(projectId: string): Promise<void> {
  const [row] = await db.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId)).limit(1)
  if (!row) throw new MilestoneServiceError('Project not found.', 'PROJECT_NOT_FOUND')
}

/** The UTC calendar date of a date-time, never local time (a lane Mac in BST would shift the day). */
function utcDay(value: Date | null): string | null {
  return value ? value.toISOString().slice(0, 10) : null
}

/**
 * A date-time for `start_at` / `due_date`, cut to whole seconds: the columns are DATETIME with no fraction, and MySQL
 * rounds a fraction (23:59:59.999Z would land on the next day), so the fraction is dropped here instead.
 */
function toDate(value: string | Date, field: string): Date {
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) throw new MilestoneServiceError(`${field} is not a valid date-time.`, 'VALIDATION_ERROR')
  return wholeSeconds(date)
}

/**
 * Resolve the date fields to column values: `undefined` = not sent (leave as is), `null` = clear. `dueDate` is that
 * day 00:00:00Z. Both `dueDate` and `dueAt` → VALIDATION_ERROR.
 */
function readDateFields(input: MilestoneDateFields): { startAt?: Date | null; dueAt?: Date | null } {
  if (input.dueDate !== undefined && input.dueAt !== undefined) {
    throw new MilestoneServiceError('Send dueAt or dueDate, not both.', 'VALIDATION_ERROR')
  }
  const out: { startAt?: Date | null; dueAt?: Date | null } = {}
  if (input.startAt !== undefined) out.startAt = input.startAt === null ? null : toDate(input.startAt, 'startAt')
  if (input.dueAt !== undefined) out.dueAt = input.dueAt === null ? null : toDate(input.dueAt, 'dueAt')
  if (input.dueDate !== undefined) {
    if (input.dueDate === null) out.dueAt = null
    else {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(input.dueDate)) throw new MilestoneServiceError('dueDate must be YYYY-MM-DD.', 'VALIDATION_ERROR')
      const day = toDate(`${input.dueDate}T00:00:00Z`, 'dueDate')
      if (utcDay(day) !== input.dueDate) throw new MilestoneServiceError('dueDate must be a real date.', 'VALIDATION_ERROR')
      out.dueAt = day
    }
  }
  return out
}

/** Audit values: date-times as ISO strings. */
function auditDates(values: { startAt?: Date | null; dueAt?: Date | null }): Record<string, string | null> {
  return Object.fromEntries(
    Object.entries(values)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => [key, value ? (value as Date).toISOString() : null]),
  )
}

/**
 * Atomically mint the next `MS-<n>` for a project. Mirrors `generateRequirementRef` (RequirementService.ts) for
 * entity_type 'milestone'. Must be called inside a db.transaction().
 */
export async function generateMilestoneRef(tx: DbTx, projectId: string): Promise<string> {
  await tx.execute(sql`
    INSERT INTO ref_counters (project_id, entity_type, next_value)
    VALUES (${projectId}, 'milestone', 1)
    ON DUPLICATE KEY UPDATE next_value = next_value + 0
  `)
  const counterResult = await tx.execute(sql`
    SELECT next_value
    FROM ref_counters
    WHERE project_id = ${projectId} AND entity_type = 'milestone'
    FOR UPDATE
  `)
  const rows = counterResult[0] as unknown as Array<{ next_value: number }>
  const counterRow = rows[0]
  if (!counterRow) {
    throw new MilestoneServiceError('Failed to initialise ref counter — counter row missing.', 'TRANSACTION_FAILED')
  }
  await tx.execute(sql`
    UPDATE ref_counters
    SET next_value = next_value + 1
    WHERE project_id = ${projectId} AND entity_type = 'milestone'
  `)
  return `MS-${counterRow.next_value}`
}

export interface MilestoneQuery {
  status?: MilestoneStatusFilter
  /** Case-insensitive substring of the title or the ref. */
  q?: string
  sort?: MilestoneSort
  order?: MilestoneSortOrder
}

const closer = alias(users, 'closer')

/** LIKE pattern for a substring, with the wildcards in it escaped. */
function containsPattern(value: string): string {
  return `%${value.toLowerCase().replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`
}

/**
 * ORDER BY for a list. No `sort` keeps the original order (dated first by due, then title, then id). Otherwise the
 * sort key, nulls last in both directions, then `id` as the tie-break (same direction). `ref` sorts by its number.
 */
function orderFor(query: MilestoneQuery): SQL[] {
  if (!query.sort) {
    // MySQL sorts NULL first in ASC: the IS NULL key puts undated milestones last.
    return [sql`${milestones.dueAt} IS NULL`, asc(milestones.dueAt), asc(milestones.title), asc(milestones.id)]
  }
  const dir = query.order === 'desc' ? desc : asc
  const nullable = (column: typeof milestones.dueAt | typeof milestones.startAt) => [sql`${column} IS NULL`, dir(column)]
  const keys: Record<MilestoneSort, SQL[]> = {
    dueAt: nullable(milestones.dueAt),
    startAt: nullable(milestones.startAt),
    title: [dir(milestones.title)],
    ref: [dir(sql`CAST(SUBSTRING(${milestones.milestoneRef}, 4) AS UNSIGNED)`)],
    createdAt: [dir(milestones.createdAt)],
    // active (closed_at NULL) before closed in ASC.
    status: [dir(sql`(${milestones.closedAt} IS NOT NULL)`)],
  }
  return [...keys[query.sort], dir(milestones.id)]
}

/** The project's milestones, filtered and sorted; optionally one by id or import id. Run counts in one grouped query. */
async function selectMilestones(
  projectId: string,
  where?: { id: string } | ExternalRef,
  query: MilestoneQuery = {},
): Promise<MilestoneIO[]> {
  const conditions: SQL[] = [eq(milestones.projectId, projectId)]
  if (where !== undefined) {
    conditions.push(
      'id' in where
        ? eq(milestones.id, where.id)
        : and(eq(milestones.externalSource, where.externalSource), eq(milestones.externalId, where.externalId))!,
    )
  }
  if (query.status === 'open') conditions.push(isNull(milestones.closedAt))
  if (query.status === 'closed') conditions.push(sql`${milestones.closedAt} IS NOT NULL`)
  const q = query.q?.trim()
  if (q) {
    const pattern = containsPattern(q)
    conditions.push(sql`(LOWER(${milestones.title}) LIKE ${pattern} OR LOWER(${milestones.milestoneRef}) LIKE ${pattern})`)
  }
  const rows = await db
    .select({
      id: milestones.id,
      projectId: milestones.projectId,
      ref: milestones.milestoneRef,
      title: milestones.title,
      description: milestones.description,
      startAt: milestones.startAt,
      dueAt: milestones.dueAt,
      closedAt: milestones.closedAt,
      closedBy: milestones.closedBy,
      closedByName: closer.name,
      createdBy: milestones.createdBy,
      createdByName: users.name,
      createdAt: milestones.createdAt,
      updatedAt: milestones.updatedAt,
      externalSource: milestones.externalSource,
      externalId: milestones.externalId,
    })
    .from(milestones)
    .leftJoin(users, eq(users.id, milestones.createdBy))
    .leftJoin(closer, eq(closer.id, milestones.closedBy))
    .where(and(...conditions))
    .orderBy(...orderFor(query))
  if (rows.length === 0) return []
  const counts = await db
    .select({ milestoneId: testRuns.milestoneId, isAutomated: testRuns.isAutomated, n: sql<number>`COUNT(*)` })
    .from(testRuns)
    .where(
      and(
        eq(testRuns.projectId, projectId),
        isNull(testRuns.recycledAt),
        inArray(testRuns.milestoneId, rows.map((row) => row.id)),
      ),
    )
    .groupBy(testRuns.milestoneId, testRuns.isAutomated)
  const runsById = new Map<string, MilestoneRunCounts>()
  for (const row of counts) {
    if (!row.milestoneId) continue
    const entry = runsById.get(row.milestoneId) ?? { total: 0, manual: 0, automated: 0 }
    const n = Number(row.n)
    if (row.isAutomated) entry.automated += n
    else entry.manual += n
    entry.total += n
    runsById.set(row.milestoneId, entry)
  }
  return rows.map((row) => {
    const runs = runsById.get(row.id) ?? { total: 0, manual: 0, automated: 0 }
    return {
      ...row,
      dueDate: utcDay(row.dueAt),
      status: row.closedAt ? 'closed' : 'active',
      runs,
      runCount: runs.total,
    }
  })
}

async function loadMilestone(projectId: string, milestoneId: string): Promise<MilestoneIO> {
  const [row] = await selectMilestones(projectId, { id: milestoneId })
  if (!row) throw new MilestoneServiceError(`Milestone not found: ${milestoneId}`, 'MILESTONE_NOT_FOUND')
  return row
}

async function countMilestones(projectId: string): Promise<MilestoneCounts> {
  const [row] = await db
    .select({
      all: sql<number>`COUNT(*)`,
      open: sql<number>`COALESCE(SUM(${milestones.closedAt} IS NULL), 0)`,
    })
    .from(milestones)
    .where(eq(milestones.projectId, projectId))
  const all = Number(row?.all ?? 0)
  const open = Number(row?.open ?? 0)
  return { all, open, closed: all - open }
}

/**
 * List a project's milestones (`testRuns.view`), unpaged. `status`, `q`, `sort` and `order` as in `MilestoneQuery`;
 * with `externalRef`, only the one with that import id. `counts` covers the whole project, ignoring the filters.
 */
export async function listMilestones(
  input: {
    actorId: string
    projectId: string
    externalRef?: ExternalRef
  } & MilestoneQuery,
): Promise<{ milestones: MilestoneIO[]; counts: MilestoneCounts }> {
  await assertProjectExists(input.projectId)
  await assertPermission(input.actorId, input.projectId, 'testRuns', 'view')
  const { status, q, sort, order } = input
  const [rows, counts] = await Promise.all([
    selectMilestones(input.projectId, input.externalRef, { status, q, sort, order }),
    countMilestones(input.projectId),
  ])
  return { milestones: rows, counts }
}

/** One milestone (`testRuns.view`), the same object as its list row; 404 when it isn't in the project. */
export async function getMilestone(input: { actorId: string; projectId: string; milestoneId: string }): Promise<MilestoneIO> {
  await assertProjectExists(input.projectId)
  await assertPermission(input.actorId, input.projectId, 'testRuns', 'view')
  return loadMilestone(input.projectId, input.milestoneId)
}

/** Create a milestone (`testRuns.create`) with the project's next `MS-<n>`; an import re-send returns it (`existing`). */
export async function createMilestone(input: CreateMilestoneInput): Promise<MilestoneIO & ExistingFlag> {
  const { actorId, projectId, title } = input
  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'testRuns', 'create')
  const dates = readDateFields(input)
  const ref = readExternalRef(input)
  const importSupplied = suppliedImportFields(input, ['createdAt', 'createdBy', 'externalSource', 'externalId'])
  if (importSupplied.length > 0) await assertImportWrite(actorId)
  const { createdAt } = readImportDates({ createdAt: input.createdAt })
  if (input.createdBy !== undefined) await assertUsersInActorOrg(actorId, [input.createdBy])
  if (ref) {
    const [found] = await selectMilestones(projectId, ref)
    if (found) return { ...found, existing: true }
  }

  const id = createId()
  const startAt = dates.startAt ?? null
  const dueAt = dates.dueAt ?? null
  try {
    await db.transaction(async (tx) => {
      const milestoneRef = await generateMilestoneRef(tx, projectId)
      await tx.insert(milestones).values({
        id,
        projectId,
        milestoneRef,
        title,
        description: input.description ?? null,
        startAt,
        dueAt,
        createdBy: input.createdBy ?? actorId,
        ...(createdAt ? { createdAt, updatedAt: createdAt } : {}),
        ...(ref ?? {}),
      })
      await recordAudit(
        {
          projectId,
          entityType: 'milestone',
          entityId: id,
          action: 'milestone.created',
          actorId,
          newValue: { ref: milestoneRef, title, ...auditDates({ startAt, dueAt }) },
          ...(importSupplied.length > 0 ? { metadata: importAuditMetadata(undefined, { importSupplied, ...(ref ?? {}) }) } : {}),
        },
        tx,
      )
    })
  } catch (err) {
    // A concurrent create with the same import id won the race; return its milestone (its ref minting rolled back).
    if (ref && isDuplicateKeyOn(err, 'ms_project_external_unique')) {
      const [found] = await selectMilestones(projectId, ref)
      if (found) return { ...found, existing: true }
    }
    const message = err instanceof Error ? err.message : String(err)
    throw new MilestoneServiceError(`Milestone creation failed: ${message}`, 'TRANSACTION_FAILED')
  }
  return loadMilestone(projectId, id)
}

/** Patch a milestone's title, description, start or due date-time (`testRuns.edit`). */
export async function updateMilestone(input: UpdateMilestoneInput): Promise<MilestoneIO> {
  const { actorId, projectId, milestoneId, patch } = input
  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'testRuns', 'edit')
  const dates = readDateFields(patch)
  // BUG-473: not while the Testiny import that created it, or its rollback, still runs.
  await assertMilestoneNotHeld(milestoneId)
  const before = await loadMilestone(projectId, milestoneId)
  const set: { title?: string; description?: string | null; startAt?: Date | null; dueAt?: Date | null } = {}
  if (patch.title !== undefined) set.title = patch.title
  if (patch.description !== undefined) set.description = patch.description
  if (dates.startAt !== undefined) set.startAt = dates.startAt
  if (dates.dueAt !== undefined) set.dueAt = dates.dueAt
  if (Object.keys(set).length === 0) return before
  const textKeys = (['title', 'description'] as const).filter((key) => set[key] !== undefined)
  try {
    await db.transaction(async (tx) => {
      await tx.update(milestones).set(set).where(and(eq(milestones.id, milestoneId), eq(milestones.projectId, projectId)))
      await recordAudit(
        {
          projectId,
          entityType: 'milestone',
          entityId: milestoneId,
          action: 'milestone.updated',
          actorId,
          oldValue: {
            ...Object.fromEntries(textKeys.map((key) => [key, before[key]])),
            ...auditDates({
              ...(set.startAt !== undefined ? { startAt: before.startAt } : {}),
              ...(set.dueAt !== undefined ? { dueAt: before.dueAt } : {}),
            }),
          },
          newValue: {
            ...Object.fromEntries(textKeys.map((key) => [key, set[key]])),
            ...auditDates({ startAt: set.startAt, dueAt: set.dueAt }),
          },
        },
        tx,
      )
    })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    throw new MilestoneServiceError(`Milestone update failed: ${message}`, 'TRANSACTION_FAILED')
  }
  return loadMilestone(projectId, milestoneId)
}

/** Delete a milestone (`testRuns.edit`); its runs keep going with `milestone_id` NULL. */
export async function deleteMilestone(input: {
  actorId: string
  projectId: string
  milestoneId: string
}): Promise<{ id: string; deleted: true }> {
  const { actorId, projectId, milestoneId } = input
  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'testRuns', 'edit')
  // BUG-473: not while the Testiny import that created it, or its rollback, still runs.
  await assertMilestoneNotHeld(milestoneId)
  const before = await loadMilestone(projectId, milestoneId)
  try {
    await db.transaction(async (tx) => {
      // N-WI-21 task-02: deleting would unlink, and so unlock, a closed milestone's runs.
      const [locked] = await tx
        .select({ closedAt: milestones.closedAt })
        .from(milestones)
        .where(and(eq(milestones.id, milestoneId), eq(milestones.projectId, projectId)))
        .for('update')
      if (!locked) throw new MilestoneServiceError(`Milestone not found: ${milestoneId}`, 'MILESTONE_NOT_FOUND')
      if (locked.closedAt) throw new MilestoneServiceError(MILESTONE_CLOSED_MESSAGE, 'MILESTONE_CLOSED')
      await tx.delete(milestones).where(and(eq(milestones.id, milestoneId), eq(milestones.projectId, projectId)))
      await recordAudit(
        {
          projectId,
          entityType: 'milestone',
          entityId: milestoneId,
          action: 'milestone.deleted',
          actorId,
          oldValue: { ref: before.ref, title: before.title, dueAt: before.dueAt?.toISOString() ?? null, runCount: before.runCount },
        },
        tx,
      )
    })
  } catch (err) {
    if (err instanceof MilestoneServiceError) throw err
    const message = err instanceof Error ? err.message : String(err)
    throw new MilestoneServiceError(`Milestone delete failed: ${message}`, 'TRANSACTION_FAILED')
  }
  return { id: milestoneId, deleted: true }
}

/**
 * BUG-466 part 2 (D1): a Testiny import's rollback deletes the milestones that import created (Testlane has no milestone
 * Recycle Bin), one `milestone.deleted` audit row each, without the `testRuns` edit check: the rollback route checked
 * the actor's right to roll the import back. A milestone any run uses (recycled runs too; the import makes no runs, so
 * a person made it) is kept and counted, as is one another job holds (BUG-473: the rollback passes only its own hold,
 * `assertMilestoneNotHeld` with its job id). The chunk's rows are locked first, so a run can't take one between the check
 * and the delete. Only `ids` are touched; one already gone is skipped. Safe to run again.
 */
export async function deleteImportedMilestones(input: RemoveImportCreatedInput): Promise<RemoveImportCreatedResult> {
  const { actorId, projectId, rollbackJobId } = input
  const result: RemoveImportCreatedResult = { removed: 0, kept: 0 }
  for (const ids of chunk([...new Set(input.ids)], REMOVE_CHUNK)) {
    const held = new Set<string>()
    for (const id of ids) {
      try {
        await assertMilestoneNotHeld(id, { exceptJobId: rollbackJobId })
      } catch (err) {
        if (!(err instanceof JobInProgressError)) throw err
        held.add(id)
      }
    }
    await db.transaction(async (tx) => {
      const rows = await tx
        .select({ id: milestones.id, ref: milestones.milestoneRef, title: milestones.title, dueAt: milestones.dueAt })
        .from(milestones)
        .where(and(eq(milestones.projectId, projectId), inArray(milestones.id, ids)))
        .for('update')
      if (rows.length === 0) return
      const used = await tx
        .selectDistinct({ milestoneId: testRuns.milestoneId })
        .from(testRuns)
        .where(inArray(testRuns.milestoneId, rows.map((row) => row.id)))
      const inUse = new Set([...used.map((row) => row.milestoneId), ...held])
      const removable = rows.filter((row) => !inUse.has(row.id))
      result.kept += rows.length - removable.length
      if (removable.length === 0) return
      await tx.delete(milestones).where(inArray(milestones.id, removable.map((row) => row.id)))
      await recordAuditMany(
        removable.map((row) => ({
          projectId,
          entityType: 'milestone',
          entityId: row.id,
          action: 'milestone.deleted',
          actorId,
          oldValue: { ref: row.ref, title: row.title, dueAt: row.dueAt?.toISOString() ?? null, runCount: 0 },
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

/** WI-100: a run's milestone must belong to the run's project. True when it does (or when none is given). */
export async function milestoneInProject(
  projectId: string,
  milestoneId: string | null | undefined,
  client: typeof db | DbTx = db,
): Promise<boolean> {
  if (!milestoneId) return true
  const [row] = await client
    .select({ id: milestones.id })
    .from(milestones)
    .where(and(eq(milestones.id, milestoneId), eq(milestones.projectId, projectId)))
    .limit(1)
  return !!row
}

// ---------------------------------------------------------------------------
// N-WI-21 task-02: close, reopen, and the runs of a milestone
//
// Lock order everywhere: the milestone row(s) first, then the runs. Close takes the milestone FOR UPDATE; every run
// write that a closed milestone refuses reads the milestone FOR SHARE inside its own transaction, so a close can't
// slip between its check and its write.
// ---------------------------------------------------------------------------

/**
 * The ids among `milestoneIds` whose milestone is closed, read under a shared lock in the caller's transaction (ids
 * locked in sorted order). Null and repeated ids are skipped. Callers throw their own `MILESTONE_CLOSED`.
 */
export async function closedMilestonesForShare(tx: DbTx, milestoneIds: ReadonlyArray<string | null | undefined>): Promise<Set<string>> {
  const ids = [...new Set(milestoneIds.filter((id): id is string => !!id))].sort()
  if (ids.length === 0) return new Set()
  const rows = await tx
    .select({ id: milestones.id, closedAt: milestones.closedAt })
    .from(milestones)
    .where(inArray(milestones.id, ids))
    .orderBy(asc(milestones.id))
    .for('share')
  return new Set(rows.filter((row) => row.closedAt !== null).map((row) => row.id))
}

/** Whether a milestone is closed (no lock; for an early refusal before a job is queued). Unknown id → false. */
export async function isMilestoneClosed(milestoneId: string | null | undefined): Promise<boolean> {
  if (!milestoneId) return false
  const [row] = await db.select({ closedAt: milestones.closedAt }).from(milestones).where(eq(milestones.id, milestoneId)).limit(1)
  return !!row?.closedAt
}

/** A whole-second Date, for a DATETIME column with no fraction (MySQL would round, not truncate). */
function wholeSeconds(date: Date): Date {
  return new Date(Math.floor(date.getTime() / 1000) * 1000)
}

async function lockMilestoneForUpdate(tx: DbTx, projectId: string, milestoneId: string) {
  const [row] = await tx
    .select({ id: milestones.id, ref: milestones.milestoneRef, title: milestones.title, closedAt: milestones.closedAt, closedBy: milestones.closedBy })
    .from(milestones)
    .where(and(eq(milestones.id, milestoneId), eq(milestones.projectId, projectId)))
    .for('update')
  if (!row) throw new MilestoneServiceError(`Milestone not found: ${milestoneId}`, 'MILESTONE_NOT_FOUND')
  return row
}

const SEAL_CHUNK = 500

export interface CloseMilestoneInput {
  actorId: string
  projectId: string
  milestoneId: string
  /** Import-only, set together (the Testiny import): the original close time and person; its sealed runs get them too. */
  closedAt?: string
  closedBy?: string
}

/**
 * Close a milestone (`testRuns.edit`): seal every open run linked to it (active, not in the bin) with one shared stamp
 * and a `run.sealed` audit row each, then stamp the milestone (`milestone.closed`, `{ sealedRunCount }`). Its runs are
 * then locked until it is reopened. Refused while a job works on one of its runs (409 JOB_IN_PROGRESS) and when it is
 * already closed (409 MILESTONE_CLOSED). Already sealed runs keep their own stamp.
 */
export async function closeMilestone(input: CloseMilestoneInput): Promise<MilestoneIO & { sealedRunCount: number }> {
  const { actorId, projectId, milestoneId } = input
  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'testRuns', 'edit')
  const importSupplied = suppliedImportFields(input, ['closedAt', 'closedBy'])
  if (importSupplied.length === 1) {
    throw new MilestoneServiceError('Send closedAt and closedBy together, or neither.', 'VALIDATION_ERROR')
  }
  if (importSupplied.length > 0) await assertImportWrite(actorId)
  const importClosedAt = input.closedAt !== undefined ? wholeSeconds(parseImportDate(input.closedAt, 'closedAt')) : undefined
  if (input.closedBy !== undefined) await assertUsersInActorOrg(actorId, [input.closedBy])
  // BUG-473: not while the Testiny import that created it, or its rollback, still runs.
  await assertMilestoneNotHeld(milestoneId)

  const closedAt = importClosedAt ?? wholeSeconds(new Date())
  const closedBy = input.closedBy ?? actorId
  let sealedRunCount = 0
  try {
    await db.transaction(async (tx) => {
      const milestone = await lockMilestoneForUpdate(tx, projectId, milestoneId)
      if (milestone.closedAt) throw new MilestoneServiceError(MILESTONE_CLOSED_MESSAGE, 'MILESTONE_CLOSED')
      const runs = await tx
        .select({ id: testRuns.id, runRef: testRuns.runRef, status: testRuns.status, recycledAt: testRuns.recycledAt })
        .from(testRuns)
        .where(and(eq(testRuns.projectId, projectId), eq(testRuns.milestoneId, milestoneId)))
        .orderBy(asc(testRuns.id))
        .for('update')
      // testlane-shared §1: a run still being built (it looks recycled), filled by a results post, or taking cases from an
      // Add cases job refuses the close, before anything is written.
      if (runs.length > 0) {
        const runIds = runs.map((run) => run.id)
        for (const ids of chunk(runIds, SEAL_CHUNK)) {
          const [job] = await tx
            .select({ id: bulkJobs.id })
            .from(bulkJobs)
            .where(
              and(
                inArray(bulkJobs.status, [...ACTIVE_JOB_STATUSES]),
                sql`(
                  (${bulkJobs.jobType} IN ('run_create', 'run_duplicate', 'automation_ingest') AND ${inArray(bulkJobs.resultEntityId, ids)})
                  OR (${bulkJobs.jobType} = 'bulk_add_to_run' AND ${bulkJobs.projectId} = ${projectId}
                      AND JSON_UNQUOTE(JSON_EXTRACT(${bulkJobs.payload}, '$.runId')) IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)}))
                )`,
              ),
            )
            .limit(1)
          if (job) throw new JobInProgressError()
        }
      }
      const toSeal = runs.filter((run) => run.status === 'active' && run.recycledAt === null)
      for (const part of chunk(toSeal, SEAL_CHUNK)) {
        await tx
          .update(testRuns)
          .set({ status: 'sealed', sealedAt: closedAt, sealedBy: closedBy })
          .where(and(inArray(testRuns.id, part.map((run) => run.id)), eq(testRuns.status, 'active'), isNull(testRuns.recycledAt)))
        await recordAuditMany(
          part.map((run) => ({
            projectId,
            entityType: 'test_run',
            entityId: run.id,
            action: 'run.sealed',
            actorId,
            oldValue: { status: 'active' },
            newValue: { status: 'sealed' },
            metadata: { runRef: run.runRef, milestoneId, via: 'milestone.close' },
          })),
          tx,
        )
      }
      sealedRunCount = toSeal.length
      await tx.update(milestones).set({ closedAt, closedBy }).where(eq(milestones.id, milestoneId))
      await recordAudit(
        {
          projectId,
          entityType: 'milestone',
          entityId: milestoneId,
          action: 'milestone.closed',
          actorId,
          oldValue: { status: 'active' },
          newValue: { status: 'closed', closedAt: closedAt.toISOString(), closedBy },
          metadata: {
            ref: milestone.ref,
            sealedRunCount,
            ...(importSupplied.length > 0 ? importAuditMetadata(undefined, { importSupplied }) : {}),
          },
        },
        tx,
      )
    })
  } catch (err) {
    if (err instanceof MilestoneServiceError || err instanceof JobInProgressError) throw err
    const message = err instanceof Error ? err.message : String(err)
    throw new MilestoneServiceError(`Milestone close failed: ${message}`, 'TRANSACTION_FAILED')
  }
  return { ...(await loadMilestone(projectId, milestoneId)), sealedRunCount }
}

/**
 * Reopen a closed milestone (`testRuns.edit`, then the project's "Allow re-opening milestones" policy: 403
 * MILESTONE_REOPEN_FORBIDDEN). Clears the stamp, which unlocks its runs; the runs stay sealed and are never written.
 * One `milestone.reopened` audit row. An active milestone → 409 MILESTONE_NOT_CLOSED.
 */
export async function reopenMilestone(input: { actorId: string; projectId: string; milestoneId: string }): Promise<MilestoneIO> {
  const { actorId, projectId, milestoneId } = input
  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'testRuns', 'edit')
  // BUG-473: not while the Testiny import that created it, or its rollback, still runs.
  await assertMilestoneNotHeld(milestoneId)
  const current = await loadMilestone(projectId, milestoneId)
  if (!current.closedAt) throw new MilestoneServiceError('This milestone is not closed.', 'MILESTONE_NOT_CLOSED')
  const refusal = await runPolicyRefusal(actorId, projectId, 'allowReopeningMilestones')
  if (refusal) throw new MilestoneServiceError(refusal, 'MILESTONE_REOPEN_FORBIDDEN')
  try {
    await db.transaction(async (tx) => {
      const milestone = await lockMilestoneForUpdate(tx, projectId, milestoneId)
      if (!milestone.closedAt) throw new MilestoneServiceError('This milestone is not closed.', 'MILESTONE_NOT_CLOSED')
      await tx.update(milestones).set({ closedAt: null, closedBy: null }).where(eq(milestones.id, milestoneId))
      await recordAudit(
        {
          projectId,
          entityType: 'milestone',
          entityId: milestoneId,
          action: 'milestone.reopened',
          actorId,
          oldValue: { status: 'closed', closedAt: milestone.closedAt.toISOString(), closedBy: milestone.closedBy },
          newValue: { status: 'active' },
          metadata: { ref: milestone.ref },
        },
        tx,
      )
    })
  } catch (err) {
    if (err instanceof MilestoneServiceError) throw err
    const message = err instanceof Error ? err.message : String(err)
    throw new MilestoneServiceError(`Milestone reopen failed: ${message}`, 'TRANSACTION_FAILED')
  }
  return loadMilestone(projectId, milestoneId)
}

/** The most run ids one call to the bulk route may name (add and remove together). */
export const MILESTONE_RUNS_MAX = 500

export interface SetMilestoneRunsResult {
  added: number
  removed: number
  unchanged: number
  milestone: MilestoneIO
}

/**
 * Add runs to, or remove them from, an open milestone in one call (`testRuns.edit`), all or nothing. A run from another
 * open milestone moves here; adding one already here or removing one not here is `unchanged`. Refused: a run not in
 * the project (404 RUN_NOT_FOUND), being built or in the bin (409 RUN_BUILDING / RUN_IN_RECYCLE_BIN), in another
 * closed milestone, or this milestone closed (409 MILESTONE_CLOSED). One `run.updated` audit row per changed run.
 */
export async function setMilestoneRuns(input: {
  actorId: string
  projectId: string
  milestoneId: string
  add?: string[]
  remove?: string[]
}): Promise<SetMilestoneRunsResult> {
  const { actorId, projectId, milestoneId } = input
  const add = [...new Set(input.add ?? [])]
  const remove = [...new Set(input.remove ?? [])]
  if (add.length + remove.length === 0) throw new MilestoneServiceError('Send at least one run id in add or remove.', 'VALIDATION_ERROR')
  if (add.length + remove.length > MILESTONE_RUNS_MAX) {
    throw new MilestoneServiceError(`At most ${MILESTONE_RUNS_MAX} run ids in one call.`, 'VALIDATION_ERROR')
  }
  const removeSet = new Set(remove)
  if (add.some((id) => removeSet.has(id))) throw new MilestoneServiceError('A run id is in both add and remove.', 'VALIDATION_ERROR')
  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'testRuns', 'edit')
  // BUG-473: not while the Testiny import that created it, or its rollback, still runs.
  await assertMilestoneNotHeld(milestoneId)
  await loadMilestone(projectId, milestoneId)

  const allIds = [...add, ...remove]
  const readRuns = () =>
    db
      .select({ id: testRuns.id, runRef: testRuns.runRef, milestoneId: testRuns.milestoneId, recycledAt: testRuns.recycledAt })
      .from(testRuns)
      .where(and(eq(testRuns.projectId, projectId), inArray(testRuns.id, allIds)))
  const runs = await readRuns()
  if (runs.length !== allIds.length) {
    const found = new Set(runs.map((run) => run.id))
    const missing = allIds.find((id) => !found.has(id))
    throw new MilestoneServiceError(`Test run not found: ${missing}`, 'RUN_NOT_FOUND')
  }
  // Being built (RUN_BUILDING) or in the bin (RUN_IN_RECYCLE_BIN): the run write guard every run route uses.
  for (const run of runs) await assertRunWritable(run)

  let added = 0
  let removed = 0
  try {
    await db.transaction(async (tx) => {
      // This milestone and every milestone a run would leave, under a shared lock in id order, then the runs.
      const touched = [milestoneId, ...runs.map((run) => run.milestoneId)]
      const closed = await closedMilestonesForShare(tx, touched)
      if (closed.has(milestoneId)) throw new MilestoneServiceError(MILESTONE_CLOSED_MESSAGE, 'MILESTONE_CLOSED')
      const locked = await tx
        .select({ id: testRuns.id, runRef: testRuns.runRef, milestoneId: testRuns.milestoneId, recycledAt: testRuns.recycledAt })
        .from(testRuns)
        .where(and(eq(testRuns.projectId, projectId), inArray(testRuns.id, allIds)))
        .orderBy(asc(testRuns.id))
        .for('update')
      // A run moved or binned between the read and the lock: check the milestones it is in now as well.
      const moved = locked.filter((run) => !touched.includes(run.milestoneId))
      const closedNow = moved.length > 0 ? await closedMilestonesForShare(tx, moved.map((run) => run.milestoneId)) : new Set<string>()
      for (const run of locked) {
        if (run.recycledAt) await assertRunWritable(run)
        if (run.milestoneId && run.milestoneId !== milestoneId && (closed.has(run.milestoneId) || closedNow.has(run.milestoneId))) {
          throw new MilestoneServiceError(RUN_MILESTONE_CLOSED_MESSAGE, 'MILESTONE_CLOSED')
        }
      }
      const byId = new Map(locked.map((run) => [run.id, run]))
      const changes: Array<{ id: string; runRef: string; from: string | null; to: string | null }> = []
      for (const id of add) {
        const run = byId.get(id)!
        if (run.milestoneId !== milestoneId) changes.push({ id, runRef: run.runRef, from: run.milestoneId, to: milestoneId })
      }
      for (const id of remove) {
        const run = byId.get(id)!
        if (run.milestoneId === milestoneId) changes.push({ id, runRef: run.runRef, from: milestoneId, to: null })
      }
      const toAdd = changes.filter((c) => c.to === milestoneId).map((c) => c.id)
      const toRemove = changes.filter((c) => c.to === null).map((c) => c.id)
      if (toAdd.length > 0) await tx.update(testRuns).set({ milestoneId }).where(inArray(testRuns.id, toAdd))
      if (toRemove.length > 0) await tx.update(testRuns).set({ milestoneId: null }).where(inArray(testRuns.id, toRemove))
      if (changes.length > 0) {
        await recordAuditMany(
          changes.map((c) => ({
            projectId,
            entityType: 'test_run',
            entityId: c.id,
            action: 'run.updated',
            actorId,
            oldValue: { milestoneId: c.from },
            newValue: { milestoneId: c.to },
            metadata: { runRef: c.runRef, via: 'milestone.runs' },
          })),
          tx,
        )
      }
      added = toAdd.length
      removed = toRemove.length
    })
  } catch (err) {
    if (err instanceof MilestoneServiceError || err instanceof JobInProgressError) throw err
    if (err instanceof RecycleBinServiceError) throw err
    const message = err instanceof Error ? err.message : String(err)
    throw new MilestoneServiceError(`Milestone runs update failed: ${message}`, 'TRANSACTION_FAILED')
  }
  return { added, removed, unchanged: allIds.length - added - removed, milestone: await loadMilestone(projectId, milestoneId) }
}

// ---------------------------------------------------------------------------
// N-WI-21 task-03: the roll-up (summary, related defects, related requirements). Read-only: `testRuns.view`, and 404
// MILESTONE_NOT_FOUND for a milestone not in the project. The queries are in milestone-rollup.ts.
// ---------------------------------------------------------------------------

async function assertCanReadMilestone(actorId: string, projectId: string, milestoneId: string): Promise<MilestoneIO> {
  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'testRuns', 'view')
  return loadMilestone(projectId, milestoneId)
}

/** The milestone's summary card: the milestone, run and result counts, shares, completion rate, defect and requirement counts. */
export async function getMilestoneSummary(input: {
  actorId: string
  projectId: string
  milestoneId: string
}): Promise<{ milestone: MilestoneIO } & MilestoneSummaryCounts> {
  const milestone = await assertCanReadMilestone(input.actorId, input.projectId, input.milestoneId)
  return { milestone, ...(await milestoneSummaryCounts(input.projectId, input.milestoneId)) }
}

/** The milestone's related defects: one row per active defect link on its run cases, paged (page from 1). */
export async function listMilestoneDefects(input: {
  actorId: string
  projectId: string
  milestoneId: string
  page: number
  pageSize: number
}): Promise<PagedRows<MilestoneDefectRow>> {
  await assertCanReadMilestone(input.actorId, input.projectId, input.milestoneId)
  return listMilestoneDefectRows(input.projectId, input.milestoneId, { page: input.page, pageSize: input.pageSize })
}

/** The milestone's related requirements: one row per requirement × run case, filtered, sorted and paged. */
export async function listMilestoneRequirements(
  input: {
    actorId: string
    projectId: string
    milestoneId: string
    sort?: MilestoneRequirementSort
    order?: 'asc' | 'desc'
    page: number
    pageSize: number
  } & MilestoneRequirementFilter,
): Promise<PagedRows<MilestoneRequirementRow>> {
  await assertCanReadMilestone(input.actorId, input.projectId, input.milestoneId)
  const { q, result, sort, order, page, pageSize } = input
  return listMilestoneRequirementRows(input.projectId, input.milestoneId, { q, result, sort, order, page, pageSize })
}
