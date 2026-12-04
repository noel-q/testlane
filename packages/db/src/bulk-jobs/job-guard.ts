import { and, eq, inArray, isNull, ne, or, sql, type SQL } from 'drizzle-orm'
import { bulkJobs, folders, importCreatedEntities, testCases } from '../../schema'
import { db } from '../index'
import { chunk, MAX_IN_LIST } from '../utils/chunk'
import { jsonText } from './json-fields'

/**
 * BUG-227: work a background job is still doing is off limits (testlane-shared.mdc §1).
 * While a queued or running job works on a folder, every folder action and bulk case
 * action on it is refused with 409 JOB_IN_PROGRESS; the job's own calls pass
 * (`exceptJobId`). Reads only the JSON paths below, never a whole payload: a transfer's
 * payload carries up to 125,000 case ids. Imports nothing from BulkJobService or
 * TestCaseService, which both import this.
 *
 * Which jobs hold which folders (in their own project and, for a transfer, the target):
 * - bulk_cases: `payload.scope.folderId`, `payload.folderId` (the destination), and for a
 *   folder copy or move the scope folder's live subtree until the plan exists, then
 *   `payload.resolvedFolders` (`folderMap` keys and values, `topFolderId`);
 * - import_run: `progress_payload.folderIdByPath` values and `createdFolderIds`;
 * - import_rollback: `payload.createdFolderIds`.
 * Run and plan jobs hold no folder.
 *
 * BUG-473: a Testiny `import_run` also holds the test plans and milestones it created (its `import_created_entities`
 * rows), and an `import_rollback` of it (`payload.importJobId`) holds the same ones (`findImportHolder`). Check-then-act isn't atomic: a job queued between the
 * check and the action is accepted.
 */

export const JOB_IN_PROGRESS_MESSAGE = 'A background job is still working on this. Try again when it finishes.'

export class JobInProgressError extends Error {
  readonly code = 'JOB_IN_PROGRESS' as const
  constructor(message: string = JOB_IN_PROGRESS_MESSAGE) {
    super(message)
    this.name = 'JobInProgressError'
  }
}

export const ACTIVE_JOB_STATUSES = ['queued', 'running'] as const

/** A JSON value (object or array) at a path, or NULL; parsed by the driver as text. */
function jsonValue(column: unknown, path: string): SQL<unknown> {
  return sql<unknown>`JSON_EXTRACT(${column}, ${path})`
}

function parseJson(value: unknown): unknown {
  if (typeof value !== 'string') return value ?? null
  try {
    return JSON.parse(value)
  } catch {
    return null
  }
}

function stringsOf(value: unknown): string[] {
  const parsed = parseJson(value)
  if (Array.isArray(parsed)) return parsed.filter((v): v is string => typeof v === 'string')
  if (parsed && typeof parsed === 'object') {
    return Object.values(parsed as Record<string, unknown>).filter((v): v is string => typeof v === 'string')
  }
  return []
}

/** The folder and every descendant (recycled ones too, as recycle and purge act on them). */
export async function subtreeIds(projectId: string, folderId: string): Promise<string[]> {
  const rows = await db
    .select({ id: folders.id, parentId: folders.parentId })
    .from(folders)
    .where(eq(folders.projectId, projectId))
  return descendants(rows, folderId)
}

function descendants(rows: Array<{ id: string; parentId: string | null }>, folderId: string): string[] {
  const childrenByParent = new Map<string, string[]>()
  for (const row of rows) {
    if (!row.parentId) continue
    const list = childrenByParent.get(row.parentId) ?? []
    list.push(row.id)
    childrenByParent.set(row.parentId, list)
  }
  const ordered = [folderId]
  for (let i = 0; i < ordered.length; i += 1) ordered.push(...(childrenByParent.get(ordered[i]!) ?? []))
  return ordered
}

/** Every folder an active job holds, for jobs in `projectId` or transferring into it. */
export async function heldFolderIds(projectId: string, opts: { exceptJobId?: string } = {}): Promise<Set<string>> {
  const rows = await db
    .select({
      jobType: bulkJobs.jobType,
      projectId: bulkJobs.projectId,
      scopeFolderId: jsonText(bulkJobs.payload, '$.scope.folderId'),
      folderId: jsonText(bulkJobs.payload, '$.folderId'),
      withFolders: jsonText(bulkJobs.payload, '$.withFolders'),
      folderMap: jsonValue(bulkJobs.payload, '$.resolvedFolders.folderMap'),
      topFolderId: jsonText(bulkJobs.payload, '$.resolvedFolders.topFolderId'),
      rollbackFolderIds: jsonValue(bulkJobs.payload, '$.createdFolderIds'),
      importFolderIdByPath: jsonValue(bulkJobs.progressPayload, '$.folderIdByPath'),
      importFolderIds: jsonValue(bulkJobs.progressPayload, '$.createdFolderIds'),
    })
    .from(bulkJobs)
    .where(
      and(
        inArray(bulkJobs.status, [...ACTIVE_JOB_STATUSES]),
        inArray(bulkJobs.jobType, ['bulk_cases', 'import_run', 'import_rollback']),
        or(eq(bulkJobs.projectId, projectId), sql`${jsonText(bulkJobs.payload, '$.targetProjectId')} = ${projectId}`),
        opts.exceptJobId ? ne(bulkJobs.id, opts.exceptJobId) : undefined,
      ),
    )

  const held = new Set<string>()
  const add = (ids: Iterable<string | null | undefined>) => {
    for (const id of ids) if (id) held.add(id)
  }
  // A folder copy or move not yet planned: its scope folder's live subtree, per project.
  const unplanned = new Map<string, string[]>()
  for (const row of rows) {
    switch (row.jobType) {
      case 'bulk_cases': {
        add([row.scopeFolderId, row.folderId])
        const map = parseJson(row.folderMap)
        if (map && typeof map === 'object') {
          add(Object.keys(map as Record<string, unknown>))
          add(stringsOf(map))
          add([row.topFolderId])
        } else if (row.withFolders === 'true' && row.scopeFolderId) {
          unplanned.set(row.projectId, [...(unplanned.get(row.projectId) ?? []), row.scopeFolderId])
        }
        break
      }
      case 'import_run':
        add(stringsOf(row.importFolderIdByPath))
        add(stringsOf(row.importFolderIds))
        break
      case 'import_rollback':
        add(stringsOf(row.rollbackFolderIds))
        break
    }
  }
  for (const [jobProjectId, tops] of unplanned) {
    const live = await db
      .select({ id: folders.id, parentId: folders.parentId })
      .from(folders)
      .where(and(eq(folders.projectId, jobProjectId), isNull(folders.recycledAt)))
    for (const top of tops) add(descendants(live, top))
  }
  return held
}

/** Throws JobInProgressError when an active job (other than `exceptJobId`) holds any of `folderIds`. */
export async function assertNoJobOnFolders(input: {
  projectId: string
  folderIds: Array<string | null | undefined>
  exceptJobId?: string
}): Promise<void> {
  const ids = input.folderIds.filter((id): id is string => !!id)
  if (ids.length === 0) return
  const held = await heldFolderIds(input.projectId, { exceptJobId: input.exceptJobId })
  if (ids.some((id) => held.has(id))) throw new JobInProgressError()
}

/** The same, for a folder and its whole subtree (delete, purge, a folder copy or move). */
export async function assertNoJobOnFolderTree(input: {
  projectId: string
  folderId: string
  exceptJobId?: string
}): Promise<void> {
  const held = await heldFolderIds(input.projectId, { exceptJobId: input.exceptJobId })
  if (held.size === 0) return
  const ids = await subtreeIds(input.projectId, input.folderId)
  if (ids.some((id) => held.has(id))) throw new JobInProgressError()
}

/**
 * BUG-260: one check for everything a read (adding cases to a run) would read, and BUG-283: what a bulk
 * case move, recycle, restore or copy would touch (the Test Cases bulk route): project-wide
 * reads (`projectWide`: the whole project, or a search across it), single folders, folder
 * subtrees and picked case ids (by their cases' `folder_id`). Reads the held folders once and
 * returns at once when nothing is held; the project's folder tree is read at most once, and
 * only for a subtree. A project-wide read is refused while anything in the project is held.
 */
export async function assertNoJobOnReadScopes(input: {
  projectId: string
  projectWide: boolean
  folderIds: string[]
  folderTrees: string[]
  caseIds: string[]
  exceptJobId?: string
}): Promise<void> {
  const held = await heldFolderIds(input.projectId, { exceptJobId: input.exceptJobId })
  if (held.size === 0) return
  if (input.projectWide) throw new JobInProgressError()
  if (input.folderIds.some((id) => held.has(id))) throw new JobInProgressError()
  if (input.folderTrees.length > 0) {
    const rows = await db
      .select({ id: folders.id, parentId: folders.parentId })
      .from(folders)
      .where(eq(folders.projectId, input.projectId))
    for (const top of new Set(input.folderTrees)) {
      if (descendants(rows, top).some((id) => held.has(id))) throw new JobInProgressError()
    }
  }
  for (const part of chunk([...new Set(input.caseIds)], MAX_IN_LIST)) {
    const rows = await db
      .select({ folderId: testCases.folderId })
      .from(testCases)
      .where(and(eq(testCases.projectId, input.projectId), inArray(testCases.id, part)))
    if (rows.some((r) => r.folderId && held.has(r.folderId))) throw new JobInProgressError()
  }
}

/**
 * BUG-419 (testlane-shared.mdc §1): which of `projectIds` a queued or running cross-project move of test cases is moving
 * cases out of (a `bulk_cases` job with `payload.action = 'move'` and a `payload.targetProjectId` other than its own
 * project). Admin Reassign waits for those, as their cases may change project under it. Reads the two JSON paths only,
 * never `payload.caseIds` (up to 125,000 ids). Check-then-act isn't atomic: a move queued after the check, or one under
 * the job threshold (no job), is accepted; the move then takes each case's assignee as it is when it writes.
 */
export async function findActiveCaseMovesOutOf(projectIds: string[]): Promise<string[]> {
  const found = new Set<string>()
  for (const part of chunk([...new Set(projectIds)], MAX_IN_LIST)) {
    const target = jsonText(bulkJobs.payload, '$.targetProjectId')
    const rows = await db
      .selectDistinct({ projectId: bulkJobs.projectId })
      .from(bulkJobs)
      .where(
        and(
          eq(bulkJobs.jobType, 'bulk_cases'),
          inArray(bulkJobs.status, [...ACTIVE_JOB_STATUSES]),
          inArray(bulkJobs.projectId, part),
          sql`${jsonText(bulkJobs.payload, '$.action')} = 'move'`,
          sql`${target} IS NOT NULL`,
          sql`${target} <> ${bulkJobs.projectId}`,
        ),
      )
    for (const row of rows) found.add(row.projectId)
  }
  return [...found]
}

/**
 * BUG-229, BUG-230: imports take turns, and a rollback waits for its import. Active is an
 * `import_run` or `import_rollback` job queued or running (a staging import, `ready = 0`,
 * counts), compared by `payload.importId`. Two script imports using only the session flow
 * (no job) at once stay unguarded (the import guide's §5.4 flow is no longer recommended).
 */
export const IMPORT_RUNNING_MESSAGE = 'This import is still running. Roll it back when it finishes.'
export const IMPORT_ROLLING_BACK_MESSAGE = 'This import is already being rolled back.'
export const ANOTHER_IMPORT_MESSAGE = 'Another import into this project is still running. Try again when it finishes.'

export interface ActiveImportJob {
  id: string
  jobType: 'import_run' | 'import_rollback'
  importId: string | null
}

/** The project's queued or running import and rollback jobs, with their `importId` only. */
export async function findActiveImportJobs(projectId: string): Promise<ActiveImportJob[]> {
  const rows = await db
    .select({ id: bulkJobs.id, jobType: bulkJobs.jobType, importId: jsonText(bulkJobs.payload, '$.importId') })
    .from(bulkJobs)
    .where(
      and(
        eq(bulkJobs.projectId, projectId),
        inArray(bulkJobs.status, [...ACTIVE_JOB_STATUSES]),
        inArray(bulkJobs.jobType, ['import_run', 'import_rollback']),
      ),
    )
  return rows as ActiveImportJob[]
}

/** BUG-230: refuses a new import (or a session-flow batch) while another import's job is active. */
export async function assertNoOtherActiveImport(projectId: string, ownImportId?: string): Promise<void> {
  const active = await findActiveImportJobs(projectId)
  if (active.some((job) => !ownImportId || job.importId !== ownImportId)) {
    throw new JobInProgressError(ANOTHER_IMPORT_MESSAGE)
  }
}

/** BUG-229: a rollback waits for its import's job, and one rollback of an import runs at a time. */
export async function assertImportRollbackAllowed(projectId: string, importId: string): Promise<void> {
  const active = (await findActiveImportJobs(projectId)).filter((job) => job.importId === importId)
  if (active.some((job) => job.jobType === 'import_run')) throw new JobInProgressError(IMPORT_RUNNING_MESSAGE)
  if (active.some((job) => job.jobType === 'import_rollback')) throw new JobInProgressError(IMPORT_ROLLING_BACK_MESSAGE)
}

/**
 * BUG-473 (D3): the id of a queued or running job holding this plan or milestone as an import's own creation, other
 * than `exceptJobId`, or null. Holders: a Testiny `import_run` (`payload.source = 'testiny'`) that recorded it as
 * created (`import_created_entities`), and an `import_rollback` whose `payload.importJobId` is such a job, whatever
 * that import job's status. `exceptJobId` drops only that one job from the holders, so a job passes the hold it places
 * itself and no other. Reads light columns and one JSON path per job, never a whole payload or progress.
 */
export async function findImportHolder(input: {
  kind: 'plan' | 'milestone'
  entityId: string
  exceptJobId?: string
}): Promise<string | null> {
  const creators = db
    .select({ jobId: importCreatedEntities.jobId })
    .from(importCreatedEntities)
    .where(and(eq(importCreatedEntities.entityId, input.entityId), eq(importCreatedEntities.kind, input.kind)))
  const [row] = await db
    .select({ id: bulkJobs.id })
    .from(bulkJobs)
    .where(
      and(
        inArray(bulkJobs.status, [...ACTIVE_JOB_STATUSES]),
        or(
          and(
            eq(bulkJobs.jobType, 'import_run'),
            sql`${jsonText(bulkJobs.payload, '$.source')} = 'testiny'`,
            inArray(bulkJobs.id, creators),
          ),
          and(eq(bulkJobs.jobType, 'import_rollback'), inArray(jsonText(bulkJobs.payload, '$.importJobId'), creators)),
        ),
        input.exceptJobId ? ne(bulkJobs.id, input.exceptJobId) : undefined,
      ),
    )
    .limit(1)
  return row?.id ?? null
}

/**
 * BUG-473 (D3): throws JobInProgressError while a Testiny import that created this milestone, or its rollback, is
 * queued or running (`findImportHolder`); `exceptJobId` passes only that one job's own hold. Reads stay open, and a
 * run may still take the milestone (the protected Test Runs surface; the rollback keeps a milestone a run uses).
 */
export async function assertMilestoneNotHeld(milestoneId: string, opts: { exceptJobId?: string } = {}): Promise<void> {
  if (await findImportHolder({ kind: 'milestone', entityId: milestoneId, exceptJobId: opts.exceptJobId })) {
    throw new JobInProgressError()
  }
}
