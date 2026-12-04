/**
 * Process-local CSV import sessions (IMP-01). Same in-memory Map + TTL pattern
 * as ReportService's artifactStore. A Node restart drops in-flight sessions.
 * No table, no migration.
 */

import { and, eq, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm'
import { recordImportCreatedCases } from '../src/import/created-cases'
import { IMPORT_BATCH_MAX_BYTES, IMPORT_SESSION_TTL_MS } from '../src/import/limits'
import { db } from '../src/index'
import { assertPermission, getActorOrgAccess, isOrgAdminLevel } from '../src/rbac/assert-min-role'
import { createId } from '../src/utils/id'
import { bulkJobChunks, folders, projects, testCases } from '../schema'
import {
  importCases,
  loadImportLookups,
  recycleCase,
  recycleFolder,
  resolveImportCustomFields,
  setCaseRefNextValue,
  TestCaseServiceError,
  type ImportCaseRow,
  type ImportCasesResult,
  type ImportNewCustomField,
  type ResolvedImportFields,
} from './TestCaseService'
import {
  appendImportFieldOptions,
  loadAssignedFields,
  removeImportCreatedField,
  type AssignedFieldRow,
} from './CustomFieldService'
import { recordImportReportSafe } from './ImportReportService'
import { RecycleBinServiceError } from './RecycleBinService'
import { assertNoOtherActiveImport } from '../src/bulk-jobs/job-guard'

export type ImportSessionErrorCode =
  | 'IMPORT_SESSION_NOT_FOUND'
  | 'IMPORT_SESSION_CLOSED'
  | 'IMPORT_BATCH_TOO_LARGE'
  | 'IMPORT_PROJECT_NOT_EMPTY'
  | 'INSUFFICIENT_PERMISSIONS'
  | 'INVALID_INPUT'
  | 'PROJECT_NOT_FOUND'

export class ImportSessionServiceError extends Error {
  constructor(
    message: string,
    public readonly code: ImportSessionErrorCode,
  ) {
    super(message)
    this.name = 'ImportSessionServiceError'
  }
}

type SessionStatus = 'open' | 'failed' | 'finalised'

interface AppliedBatch {
  created: number
  foldersCreated: string[]
  errors: ImportCasesResult['errors']
  fallbackRowCount: number
  totalSteps: number
}

interface ImportSession {
  importId: string
  projectId: string
  actorId: string
  newCustomFields: ImportNewCustomField[]
  resolvedFields: ResolvedImportFields
  /** Frozen at session create so every batch validates against one schema. */
  assignedFields: AssignedFieldRow[]
  appliedBatches: Map<number, AppliedBatch>
  status: SessionStatus
  /** BUG-204: the 30-minute limit counts from here; every lookup and job heartbeat refreshes it. */
  lastUsedAt: number
  nextSourceRow: number
  expectedBatchCount?: number
  migrationMode: boolean
  splitMarkedSteps: boolean
  /** WI-135: the CSV is in Testiny's export layout (rows without a Template follow the `[N]` rule). */
  testinyCsvLayout: boolean
  folderIdByPath: Map<string, string>
  /**
   * Set once the project's folders are merged into `folderIdByPath` (WI-58).
   * A session `ensureImportSession` rebuilds starts false and reloads once.
   */
  foldersSeeded: boolean
  /** Everyday mode: every `folderId\u0000title` taken, loaded once per session. Never persisted. */
  occupied: Set<string> | null
  /** Cases this attempt inserted. Reused folders are not recorded. */
  createdCaseIds: Set<string>
  /** Folders resolveFolderId created. A cache hit is a reuse and is omitted. */
  createdFolderIds: Set<string>
  /**
   * Paths of the folders this import created: the only part of
   * `folderIdByPath` persisted to progress (a rebuilt session reloads the
   * project's existing folders once).
   */
  createdFolderPaths: Set<string>
  /**
   * Set after a rollback choice is applied. Custom-field rollback is not a
   * scope yet; a later option can be added beside these two without changing
   * the case and folder steps.
   */
  rollback: {
    scope: 'cases' | 'cases_and_folders'
    recycledCaseCount: number
    recycledFolderCount: number
    removedFieldCount: number
    deletedFieldCount: number
    unassignedFieldCount: number
  } | null
}

const sessionStore = new Map<string, ImportSession>()

let clockOffsetMs = 0

/** The session clock: `Date.now()`, moved only by `setImportSessionClockForTests`. */
const now = (): number => Date.now() + clockOffsetMs

/** Test only: move the session clock forward by `offsetMs` (0 resets it). */
export function setImportSessionClockForTests(offsetMs: number): void {
  clockOffsetMs = offsetMs
}

function pruneSessions(at = now()): void {
  for (const [id, session] of sessionStore) {
    if (at - session.lastUsedAt > IMPORT_SESSION_TTL_MS) sessionStore.delete(id)
  }
}

function getSession(importId: string): ImportSession {
  const at = now()
  pruneSessions(at)
  const session = sessionStore.get(importId)
  if (!session) {
    throw new ImportSessionServiceError(
      'Import session not found. It may have expired or the process restarted.',
      'IMPORT_SESSION_NOT_FOUND',
    )
  }
  session.lastUsedAt = at
  return session
}

async function assertProjectExists(projectId: string): Promise<void> {
  const [project] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1)
  if (!project) {
    throw new ImportSessionServiceError('Project not found.', 'PROJECT_NOT_FOUND')
  }
}

export async function createImportSession(input: {
  actorId: string
  projectId: string
  newCustomFields?: ImportNewCustomField[]
  optionAdditions?: Array<{ fieldId: string; values: string[] }>
  expectedBatchCount?: number
  migrationMode?: boolean
  splitMarkedSteps?: boolean
  testinyCsvLayout?: boolean
  reservedMaxId?: number
}): Promise<{ importId: string; expectedBatchCount?: number; migrationMode: boolean }> {
  const {
    actorId,
    projectId,
    newCustomFields = [],
    optionAdditions = [],
    expectedBatchCount,
    migrationMode = false,
    splitMarkedSteps = true,
    testinyCsvLayout = false,
    reservedMaxId,
  } = input
  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'testCases', 'create')
  // BUG-230: imports into one project take turns.
  await assertNoOtherActiveImport(projectId)

  if (migrationMode) {
    const actor = await getActorOrgAccess(actorId)
    if (!actor?.isActive || !isOrgAdminLevel(actor.level)) {
      throw new ImportSessionServiceError(
        'Migration import is limited to administrators.',
        'INSUFFICIENT_PERMISSIONS',
      )
    }
    const [caseRow] = await db
      .select({ n: sql<number>`COUNT(*)` })
      .from(testCases)
      // WI-116: a copy a job is still building into the project counts: the project isn't empty.
      .where(and(eq(testCases.projectId, projectId), or(eq(testCases.isArchived, false), isNotNull(testCases.buildingJobId))))
    const [folderRow] = await db
      .select({ n: sql<number>`COUNT(*)` })
      .from(folders)
      .where(and(eq(folders.projectId, projectId), or(isNull(folders.recycledAt), isNotNull(folders.buildingJobId))))
    if (Number(caseRow?.n ?? 0) > 0 || Number(folderRow?.n ?? 0) > 0) {
      throw new ImportSessionServiceError(
        'Migration import is only allowed into an empty project (no cases and no folders).',
        'IMPORT_PROJECT_NOT_EMPTY',
      )
    }
    if (reservedMaxId != null && reservedMaxId >= 1) {
      await setCaseRefNextValue(projectId, reservedMaxId + 1)
    }
  }

  const resolvedFields = await resolveImportCustomFields({
    actorId,
    projectId,
    newCustomFields,
  })
  // Authorised missing dropdown/multi-select options, before any row is
  // validated against the frozen assignment snapshot (BUG-99).
  await appendImportFieldOptions({ actorId, projectId, additions: optionAdditions })
  // Load after field resolve/create and option append so the snapshot matches
  // the option lists rows will be checked against.
  const assignedFields = await loadAssignedFields(projectId)

  pruneSessions()
  const importId = createId()
  sessionStore.set(importId, {
    importId,
    projectId,
    actorId,
    newCustomFields,
    resolvedFields,
    assignedFields,
    appliedBatches: new Map(),
    status: 'open',
    lastUsedAt: now(),
    nextSourceRow: 1,
    expectedBatchCount,
    migrationMode,
    splitMarkedSteps,
    testinyCsvLayout,
    folderIdByPath: new Map(),
    foldersSeeded: false,
    occupied: null,
    createdCaseIds: new Set(),
    createdFolderIds: new Set(),
    createdFolderPaths: new Set(),
    rollback: null,
  })

  return {
    importId,
    migrationMode,
    ...(expectedBatchCount != null ? { expectedBatchCount } : {}),
  }
}

export async function applyImportBatch(input: {
  actorId: string
  projectId: string
  importId: string
  batchIndex: number
  rows: ImportCaseRow[]
  /**
   * Queued imports: the job whose chunk this is. The chunk's `status` and
   * `result` are written in the same transaction as its cases (WI-41).
   */
  jobId?: string
  /** 1-based source row of this batch's first row, when resuming past done chunks. */
  firstSourceRow?: number
}): Promise<ImportCasesResult> {
  const { actorId, projectId, importId, batchIndex, rows, jobId, firstSourceRow } = input
  const session = getSession(importId)

  if (session.projectId !== projectId || session.actorId !== actorId) {
    throw new ImportSessionServiceError('Import session not found.', 'IMPORT_SESSION_NOT_FOUND')
  }
  if (session.status !== 'open') {
    throw new ImportSessionServiceError(
      `Import session is ${session.status} and cannot accept more batches.`,
      'IMPORT_SESSION_CLOSED',
    )
  }
  if (batchIndex < 0 || !Number.isInteger(batchIndex)) {
    throw new ImportSessionServiceError('batchIndex must be a non-negative integer.', 'INVALID_INPUT')
  }

  const serialised = JSON.stringify({ rows })
  if (serialised.length > IMPORT_BATCH_MAX_BYTES) {
    session.status = 'failed'
    throw new ImportSessionServiceError(
      `Batch exceeds ${IMPORT_BATCH_MAX_BYTES} bytes.`,
      'IMPORT_BATCH_TOO_LARGE',
    )
  }

  const existing = session.appliedBatches.get(batchIndex)
  if (existing) {
    return {
      created: existing.created,
      foldersCreated: existing.foldersCreated,
      errors: existing.errors,
      fallbackRowCount: existing.fallbackRowCount,
      totalSteps: existing.totalSteps,
    }
  }

  // BUG-230: a session-flow batch (no job) waits while another import's job runs; a job's own never does.
  if (!jobId) await assertNoOtherActiveImport(projectId, importId)

  if (firstSourceRow != null) session.nextSourceRow = firstSourceRow
  const rowNumberOffset = session.nextSourceRow - 1
  try {
    if (!session.foldersSeeded) {
      const lookups = await loadImportLookups({
        actorId,
        projectId,
        migrationMode: session.migrationMode,
        folderIdByPath: session.folderIdByPath,
        // WI-116: a job's own hidden folders and cases, from an attempt that stopped partway.
        ...(jobId ? { buildingJobId: jobId } : {}),
      })
      session.occupied = lookups.occupied
      session.foldersSeeded = true
    }
    const result = await importCases({
      actorId,
      projectId,
      rows,
      resolvedFields: session.resolvedFields,
      assignedFields: session.assignedFields,
      importId,
      batchIndex,
      rowNumberOffset,
      migrationMode: session.migrationMode,
      splitMarkedSteps: session.splitMarkedSteps,
      testinyCsvLayout: session.testinyCsvLayout,
      folderIdByPath: session.folderIdByPath,
      foldersSeeded: true,
      occupied: session.occupied ?? undefined,
      // BUG-227: the job's own folders don't refuse its own nested folders.
      ...(jobId ? { exceptJobId: jobId } : {}),
      // WI-116: a job's chunk (the dialog's background CSV import) writes its folders and cases hidden; the job shows
      // them when it succeeds. The session flow without a job is unchanged.
      ...(jobId ? { buildingJobId: jobId } : {}),
      ...(jobId
        ? {
            onCommit: async (tx, chunkResult) => {
              await tx
                .update(bulkJobChunks)
                .set({ status: 'done', result: chunkResult as unknown as Record<string, unknown> })
                .where(and(eq(bulkJobChunks.jobId, jobId), eq(bulkJobChunks.chunkIndex, batchIndex)))
              // BUG-346: the chunk's created ids, in the same transaction as its cases; the rollback reads them.
              await recordImportCreatedCases(tx, jobId, chunkResult.createdCaseIds ?? [])
            },
          }
        : {}),
    })
    session.appliedBatches.set(batchIndex, {
      created: result.created,
      foldersCreated: result.foldersCreated,
      errors: result.errors,
      fallbackRowCount: result.fallbackRowCount ?? 0,
      totalSteps: result.totalSteps ?? 0,
    })
    session.nextSourceRow += rows.length
    for (const id of result.createdCaseIds ?? []) session.createdCaseIds.add(id)
    for (const id of result.createdFolderIds ?? []) session.createdFolderIds.add(id)
    for (const path of result.foldersCreated) session.createdFolderPaths.add(path)
    return result
  } catch (err) {
    session.status = 'failed'
    if (err instanceof TestCaseServiceError || err instanceof ImportSessionServiceError) throw err
    throw err
  }
}

export async function finaliseImportSession(input: {
  actorId: string
  projectId: string
  importId: string
}): Promise<ImportCasesResult> {
  const session = getSession(input.importId)
  if (session.projectId !== input.projectId || session.actorId !== input.actorId) {
    throw new ImportSessionServiceError('Import session not found.', 'IMPORT_SESSION_NOT_FOUND')
  }

  let created = 0
  let fallbackRowCount = 0
  let totalSteps = 0
  const folderNames = new Set<string>()
  const errors: ImportCasesResult['errors'] = []
  const indexes = Array.from(session.appliedBatches.keys()).sort((a, b) => a - b)
  for (const index of indexes) {
    const batch = session.appliedBatches.get(index)
    if (!batch) continue
    created += batch.created
    fallbackRowCount += batch.fallbackRowCount
    totalSteps += batch.totalSteps
    for (const name of batch.foldersCreated) folderNames.add(name)
    errors.push(...batch.errors)
  }

  session.status = 'finalised'
  const result: ImportCasesResult = {
    created,
    foldersCreated: Array.from(folderNames),
    errors,
    fallbackRowCount,
    totalSteps,
  }
  await recordImportReportSafe({
    importSessionId: session.importId,
    projectId: session.projectId,
    actorId: session.actorId,
    createdCount: created,
    errors,
    folderCount: result.foldersCreated.length,
    totalSteps,
    fallbackRowCount,
  })
  return result
}

/**
 * Soft-delete what this import created. Cases use recycleCase and folders use
 * recycleFolder (recycle bin, never a hard delete). Custom fields created for
 * the attempt are left in place on every scope.
 *
 * resolveFolderId already records only folders it created (a path-cache or
 * name-cache hit is a reuse and is not added). This function does not invent
 * a second created-vs-reused test; it deletes that id set. Parent folders in
 * the set are recycled once so the existing subtree cascade covers children.
 * A folder that already existed is not in the set and survives every scope.
 */
export async function rollbackImportSession(input: {
  actorId: string
  projectId: string
  importId: string
  scope: 'cases' | 'cases_and_folders'
}): Promise<{
  recycledCaseCount: number
  recycledFolderCount: number
  removedFieldCount: number
  deletedFieldCount: number
  unassignedFieldCount: number
}> {
  const session = getSession(input.importId)
  if (session.projectId !== input.projectId || session.actorId !== input.actorId) {
    throw new ImportSessionServiceError('Import session not found.', 'IMPORT_SESSION_NOT_FOUND')
  }
  if (session.status === 'open') {
    throw new ImportSessionServiceError(
      'Finalise the import before rolling it back.',
      'IMPORT_SESSION_CLOSED',
    )
  }
  if (session.rollback) {
    if (session.rollback.scope !== input.scope) {
      throw new ImportSessionServiceError('This import was already rolled back.', 'INVALID_INPUT')
    }
    return {
      recycledCaseCount: session.rollback.recycledCaseCount,
      recycledFolderCount: session.rollback.recycledFolderCount,
      removedFieldCount: session.rollback.removedFieldCount,
      deletedFieldCount: session.rollback.deletedFieldCount,
      unassignedFieldCount: session.rollback.unassignedFieldCount,
    }
  }

  let recycledCaseCount = 0
  for (const caseId of session.createdCaseIds) {
    try {
      await recycleCase({ actorId: input.actorId, projectId: input.projectId, caseId })
      recycledCaseCount += 1
    } catch (err) {
      // Already in the bin (the user deleted it, or an earlier attempt recycled it): skipped, not counted.
      if (err instanceof RecycleBinServiceError && err.code === 'ALREADY_RECYCLED') continue
      throw err
    }
  }

  let recycledFolderCount = 0
  if (input.scope === 'cases_and_folders' && session.createdFolderIds.size > 0) {
    const ids = Array.from(session.createdFolderIds)
    const rows = await db
      .select({ id: folders.id, parentId: folders.parentId })
      .from(folders)
      .where(and(eq(folders.projectId, input.projectId), inArray(folders.id, ids)))
    const created = new Set(ids)
    const roots = rows.filter((row) => row.parentId == null || !created.has(row.parentId))
    for (const root of roots) {
      const recycled = await recycleFolder({
        actorId: input.actorId,
        projectId: input.projectId,
        folderId: root.id,
      })
      recycledFolderCount += recycled.recycledFolderCount
    }
  }

  // Every scope: these fields are on the project because of this import (WI-03); counted as the job's
  // rollback counts them (BUG-354, `runImportRollback` in BulkJobService.ts), so the two never drift.
  let deletedFieldCount = 0
  let unassignedFieldCount = 0
  for (const fieldId of session.resolvedFields.createdFieldIds) {
    const removed = await removeImportCreatedField({
      actorId: input.actorId,
      projectId: input.projectId,
      fieldId,
      excludeCaseIds: Array.from(session.createdCaseIds),
    })
    if (removed.deleted) deletedFieldCount += 1
    else if (removed.unassigned) unassignedFieldCount += 1
  }
  const removedFieldCount = deletedFieldCount + unassignedFieldCount

  session.rollback = {
    scope: input.scope,
    recycledCaseCount,
    recycledFolderCount,
    removedFieldCount,
    deletedFieldCount,
    unassignedFieldCount,
  }
  return { recycledCaseCount, recycledFolderCount, removedFieldCount, deletedFieldCount, unassignedFieldCount }
}

export interface ImportSessionSnapshot {
  importId: string
  projectId: string
  actorId: string
  newCustomFields: ImportNewCustomField[]
  resolvedFields: {
    fieldById: Record<string, import('./CustomFieldService').AdminCustomFieldSummary>
    stagedFieldIdByKey: Record<string, string>
    stagedFieldErrorByKey: Record<string, string>
    /** Absent on a snapshot taken before WI-03. */
    createdFieldIds?: string[]
  }
  assignedFields: AssignedFieldRow[]
  migrationMode: boolean
  splitMarkedSteps: boolean
  /** WI-135; absent on a job snapshotted before it (read as false). */
  testinyCsvLayout?: boolean
  expectedBatchCount?: number
}

export interface ImportRollbackTargets {
  createdCaseIds: string[]
  createdFolderIds: string[]
  /** Custom fields this import created (WI-03). */
  createdFieldIds: string[]
}

function serializeResolved(resolved: ResolvedImportFields): ImportSessionSnapshot['resolvedFields'] {
  return {
    fieldById: Object.fromEntries(resolved.fieldById),
    stagedFieldIdByKey: Object.fromEntries(resolved.stagedFieldIdByKey),
    stagedFieldErrorByKey: Object.fromEntries(resolved.stagedFieldErrorByKey),
    createdFieldIds: resolved.createdFieldIds,
  }
}

function deserializeResolved(
  snapshot: ImportSessionSnapshot['resolvedFields'],
): ResolvedImportFields {
  return {
    fieldById: new Map(Object.entries(snapshot.fieldById)),
    stagedFieldIdByKey: new Map(Object.entries(snapshot.stagedFieldIdByKey)),
    stagedFieldErrorByKey: new Map(Object.entries(snapshot.stagedFieldErrorByKey)),
    createdFieldIds: snapshot.createdFieldIds ?? [],
  }
}

/** Frozen copy of session fields the drain worker needs if the TTL map expires. */
export function snapshotImportSession(importId: string): ImportSessionSnapshot {
  const session = getSession(importId)
  return {
    importId: session.importId,
    projectId: session.projectId,
    actorId: session.actorId,
    newCustomFields: session.newCustomFields,
    resolvedFields: serializeResolved(session.resolvedFields),
    assignedFields: session.assignedFields,
    migrationMode: session.migrationMode,
    splitMarkedSteps: session.splitMarkedSteps,
    testinyCsvLayout: session.testinyCsvLayout,
    ...(session.expectedBatchCount != null ? { expectedBatchCount: session.expectedBatchCount } : {}),
  }
}

/** Null unless the session exists and is this project's and this actor's (BUG-181). */
export function getImportRollbackTargets(
  importId: string,
  projectId: string,
  actorId: string,
): ImportRollbackTargets | null {
  pruneSessions()
  const session = sessionStore.get(importId)
  if (!session || session.projectId !== projectId || session.actorId !== actorId) return null
  return {
    createdCaseIds: Array.from(session.createdCaseIds),
    createdFolderIds: Array.from(session.createdFolderIds),
    createdFieldIds: [...session.resolvedFields.createdFieldIds],
  }
}

/** Refresh TTL so a long drain does not prune a live session. */
export function heartbeatImportSession(importId: string): void {
  const session = sessionStore.get(importId)
  if (session) session.lastUsedAt = now()
}

export function closeImportSession(importId: string): void {
  const session = sessionStore.get(importId)
  if (session) session.status = 'finalised'
}

/**
 * Recreate a pruned session so drain can resume applyImportBatch. Progress
 * fields (created ids, folder map, nextSourceRow) come from progressPayload.
 */
export function ensureImportSession(
  snapshot: ImportSessionSnapshot,
  progress?: {
    createdCaseIds?: string[]
    createdFolderIds?: string[]
    folderIdByPath?: Record<string, string>
    nextSourceRow?: number
  },
): void {
  pruneSessions()
  const existing = sessionStore.get(snapshot.importId)
  if (existing) {
    existing.lastUsedAt = now()
    existing.status = 'open'
    if (progress?.createdCaseIds) {
      for (const id of progress.createdCaseIds) existing.createdCaseIds.add(id)
    }
    if (progress?.createdFolderIds) {
      for (const id of progress.createdFolderIds) existing.createdFolderIds.add(id)
    }
    if (progress?.folderIdByPath) {
      for (const [path, id] of Object.entries(progress.folderIdByPath)) {
        existing.folderIdByPath.set(path, id)
        existing.createdFolderPaths.add(path)
      }
    }
    if (progress?.nextSourceRow != null) existing.nextSourceRow = progress.nextSourceRow
    return
  }

  sessionStore.set(snapshot.importId, {
    importId: snapshot.importId,
    projectId: snapshot.projectId,
    actorId: snapshot.actorId,
    newCustomFields: snapshot.newCustomFields,
    resolvedFields: deserializeResolved(snapshot.resolvedFields),
    assignedFields: snapshot.assignedFields,
    appliedBatches: new Map(),
    status: 'open',
    lastUsedAt: now(),
    nextSourceRow: progress?.nextSourceRow ?? 1,
    expectedBatchCount: snapshot.expectedBatchCount,
    migrationMode: snapshot.migrationMode,
    splitMarkedSteps: snapshot.splitMarkedSteps,
    testinyCsvLayout: snapshot.testinyCsvLayout ?? false,
    folderIdByPath: new Map(Object.entries(progress?.folderIdByPath ?? {})),
    foldersSeeded: false,
    occupied: null,
    createdCaseIds: new Set(progress?.createdCaseIds ?? []),
    createdFolderIds: new Set(progress?.createdFolderIds ?? []),
    createdFolderPaths: new Set(Object.keys(progress?.folderIdByPath ?? {})),
    rollback: null,
  })
}

export function captureImportSessionProgress(importId: string): {
  createdCaseIds: string[]
  createdFolderIds: string[]
  folderIdByPath: Record<string, string>
  nextSourceRow: number
} | null {
  const session = sessionStore.get(importId)
  if (!session) return null
  return {
    createdCaseIds: Array.from(session.createdCaseIds),
    createdFolderIds: Array.from(session.createdFolderIds),
    // Only the paths this import created: the project's other folders are
    // reloaded from the database by a rebuilt session, so persisting them would
    // rewrite the whole folder map into progress on every batch (N-BUG-7).
    folderIdByPath: Object.fromEntries(
      [...session.createdFolderPaths]
        .map((path) => [path, session.folderIdByPath.get(path)] as const)
        .filter((entry): entry is readonly [string, string] => entry[1] != null),
    ),
    nextSourceRow: session.nextSourceRow,
  }
}

