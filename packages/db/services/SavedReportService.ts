/**
 * SavedReportService — N-WI-9 (Reports: save reports on the server; stakeholder request 2).
 *
 * A saved report is a named Reports view (scope, range, Compare) with an optional description (WI-212), kept per
 * project. Private to its creator unless shared with the project. Who sees what:
 * - List: `reports.view`; the actor's own reports plus every shared one in the project.
 * - Create: `reports.create`; the creator is always the session actor (Create similar posts here too, WI-213).
 * - Edit (WI-212: name, description, scope, range, Compare, share switch, any subset), delete: `reports.view`, and
 *   the creator or an admin (`canManage`).
 * Another user's private report answers SAVED_REPORT_NOT_FOUND to everyone, admins included (D3), so its existence
 * isn't revealed. No audit rows (saved filters and share links write none either).
 */

import { and, asc, eq, or } from 'drizzle-orm'
import { alias } from 'drizzle-orm/mysql-core'
import { projects, savedReports, testPlans, testRuns, users, type NewSavedReportRow, type SavedReportRow } from '../schema'
import { db } from '../src/index'
import {
  assertPermission,
  getEffectiveProjectLevel,
  InsufficientPermissionsError,
} from '../src/rbac/assert-min-role'
import { BUILTIN_ROLE_LEVELS } from '../src/rbac/permissions'
import { createId } from '../src/utils/id'

export type SavedReportScopeType = 'project' | 'plan' | 'run'

export const SAVED_REPORT_SCOPE_TYPES: readonly SavedReportScopeType[] = ['project', 'plan', 'run']

export interface SavedReportIO {
  id: string
  projectId: string
  name: string
  /** WI-212: optional plain text, at most 1,000 characters; null when none. */
  description: string | null
  scopeType: SavedReportScopeType
  scopeId: string | null
  rangeRuns: number
  compare: boolean
  isShared: boolean
  createdBy: string | null
  createdByName: string | null
  isMine: boolean
  canEdit: boolean
  createdAt: Date
  updatedAt: Date
}

export type SavedReportServiceErrorCode =
  | 'PROJECT_NOT_FOUND'
  | 'SAVED_REPORT_NOT_FOUND'
  | 'SAVED_REPORT_SCOPE_NOT_FOUND'
  | 'INVALID_INPUT'

export class SavedReportServiceError extends Error {
  constructor(
    message: string,
    public readonly code: SavedReportServiceErrorCode,
  ) {
    super(message)
    this.name = 'SavedReportServiceError'
  }
}

/** Highest (numerically largest) level that counts as admin for saved reports: Project Administrator (D2). */
const SAVED_REPORT_ADMIN_MAX_LEVEL = BUILTIN_ROLE_LEVELS['Project Administrator']

async function assertProject(projectId: string): Promise<void> {
  const [p] = await db.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId)).limit(1)
  if (!p) throw new SavedReportServiceError('Project not found.', 'PROJECT_NOT_FOUND')
}

/** Effective project level at or above Project Administrator (Super Admin, Administrator, Project Administrator). */
async function isReportAdmin(actorId: string, projectId: string): Promise<boolean> {
  const level = await getEffectiveProjectLevel(actorId, projectId)
  // null is no access, never admin.
  return level !== null && level <= SAVED_REPORT_ADMIN_MAX_LEVEL
}

/** The creator-or-admin rule for rename, share switch and delete. */
export async function canManage(
  actorId: string,
  projectId: string,
  row: Pick<SavedReportRow, 'createdBy'>,
): Promise<boolean> {
  if (row.createdBy !== null && row.createdBy === actorId) return true
  return isReportAdmin(actorId, projectId)
}

const creator = alias(users, 'saved_report_creator')

/** Rows of this project the actor may see (own or shared), with the creator's name. */
async function selectVisible(actorId: string, projectId: string, reportId?: string) {
  return db
    .select({ row: savedReports, createdByName: creator.name })
    .from(savedReports)
    .leftJoin(creator, eq(creator.id, savedReports.createdBy))
    .where(
      and(
        eq(savedReports.projectId, projectId),
        or(eq(savedReports.createdBy, actorId), eq(savedReports.isShared, true)),
        reportId ? eq(savedReports.id, reportId) : undefined,
      ),
    )
    .orderBy(asc(savedReports.name), asc(savedReports.id))
}

function toIO(row: SavedReportRow, createdByName: string | null, actorId: string, isAdmin: boolean): SavedReportIO {
  const isMine = row.createdBy !== null && row.createdBy === actorId
  return {
    id: row.id,
    projectId: row.projectId,
    name: row.name,
    description: row.description ?? null,
    scopeType: row.scopeType as SavedReportScopeType,
    scopeId: row.scopeId ?? null,
    rangeRuns: row.rangeRuns,
    compare: row.compare,
    isShared: row.isShared,
    createdBy: row.createdBy ?? null,
    createdByName,
    isMine,
    canEdit: isMine || isAdmin,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

async function loadVisibleOrThrow(actorId: string, projectId: string, reportId: string) {
  const [found] = await selectVisible(actorId, projectId, reportId)
  if (!found) throw new SavedReportServiceError('Saved report not found.', 'SAVED_REPORT_NOT_FOUND')
  return found
}

function cleanName(name: string): string {
  const trimmed = name.trim()
  if (!trimmed) throw new SavedReportServiceError('Name is required.', 'INVALID_INPUT')
  return trimmed.slice(0, 255)
}

/** WI-212 limit on a saved report's description (the column is varchar(1000)). */
export const SAVED_REPORT_DESCRIPTION_MAX = 1000

/** WI-212: trimmed plain text; empty (or null) is stored as NULL; over 1,000 characters is refused. */
function cleanDescription(description: string | null | undefined): string | null {
  const trimmed = (description ?? '').trim()
  if (!trimmed) return null
  if (trimmed.length > SAVED_REPORT_DESCRIPTION_MAX) {
    throw new SavedReportServiceError(
      `Description must be at most ${SAVED_REPORT_DESCRIPTION_MAX} characters.`,
      'INVALID_INPUT',
    )
  }
  return trimmed
}

/** Range is a whole number of runs, 0 (all runs) to 500 (the body schemas' limit). */
function assertRange(rangeRuns: number): void {
  if (!Number.isInteger(rangeRuns) || rangeRuns < 0 || rangeRuns > 500) {
    throw new SavedReportServiceError('Range must be a whole number of runs, 0 to 500.', 'INVALID_INPUT')
  }
}

async function assertScope(projectId: string, scopeType: string, scopeId: string | null | undefined): Promise<void> {
  if (!SAVED_REPORT_SCOPE_TYPES.includes(scopeType as SavedReportScopeType)) {
    throw new SavedReportServiceError('Unknown scope type.', 'INVALID_INPUT')
  }
  if (scopeType === 'project') {
    if (scopeId) throw new SavedReportServiceError('A project scope takes no scope id.', 'INVALID_INPUT')
    return
  }
  if (!scopeId) throw new SavedReportServiceError(`A ${scopeType} scope needs a scope id.`, 'INVALID_INPUT')
  const table = scopeType === 'plan' ? testPlans : testRuns
  const [hit] = await db
    .select({ id: table.id })
    .from(table)
    .where(and(eq(table.id, scopeId), eq(table.projectId, projectId)))
    .limit(1)
  if (!hit) {
    throw new SavedReportServiceError(
      scopeType === 'plan' ? 'Test plan not found in this project.' : 'Test run not found in this project.',
      'SAVED_REPORT_SCOPE_NOT_FOUND',
    )
  }
}

export async function listSavedReports(input: { actorId: string; projectId: string }): Promise<SavedReportIO[]> {
  const { actorId, projectId } = input
  await assertProject(projectId)
  await assertPermission(actorId, projectId, 'reports', 'view')
  const isAdmin = await isReportAdmin(actorId, projectId)
  const rows = await selectVisible(actorId, projectId)
  return rows.map((r) => toIO(r.row, r.createdByName ?? null, actorId, isAdmin))
}

export async function createSavedReport(input: {
  actorId: string
  projectId: string
  name: string
  description?: string | null
  scopeType: string
  scopeId?: string | null
  rangeRuns: number
  compare: boolean
  isShared?: boolean
}): Promise<SavedReportIO> {
  const { actorId, projectId, scopeType, rangeRuns, compare } = input
  await assertProject(projectId)
  await assertPermission(actorId, projectId, 'reports', 'create')
  const name = cleanName(input.name)
  const description = cleanDescription(input.description)
  const scopeId = input.scopeId ?? null
  await assertScope(projectId, scopeType, scopeId)
  assertRange(rangeRuns)

  const id = createId()
  const row: NewSavedReportRow = {
    id,
    projectId,
    name,
    description,
    scopeType,
    scopeId: scopeType === 'project' ? null : scopeId,
    rangeRuns,
    compare,
    isShared: input.isShared ?? false,
    createdBy: actorId,
  }
  await db.insert(savedReports).values(row)
  const found = await loadVisibleOrThrow(actorId, projectId, id)
  return toIO(found.row, found.createdByName ?? null, actorId, await isReportAdmin(actorId, projectId))
}

/**
 * WI-212: change any subset of a saved report's name, description, scope, range, Compare and sharing. A scope is a
 * pair: `scopeType` with `scopeId` (null or absent for `project`); a `scopeId` without `scopeType` is refused. The
 * answer is the row as the actor now sees it, which may be neither theirs nor shared (an admin who made another
 * user's report private): the client drops such a row (N-BUG-27).
 */
export async function updateSavedReport(input: {
  actorId: string
  projectId: string
  reportId: string
  name?: string
  description?: string | null
  scopeType?: string
  scopeId?: string | null
  rangeRuns?: number
  compare?: boolean
  isShared?: boolean
}): Promise<SavedReportIO> {
  const { actorId, projectId, reportId } = input
  await assertProject(projectId)
  await assertPermission(actorId, projectId, 'reports', 'view')
  // Visibility before permission: a private report that isn't yours is 404, never 403.
  const found = await loadVisibleOrThrow(actorId, projectId, reportId)
  if (!(await canManage(actorId, projectId, found.row))) {
    throw new InsufficientPermissionsError('Only the creator or an admin can change this saved report.')
  }
  if (
    input.name === undefined &&
    input.description === undefined &&
    input.scopeType === undefined &&
    input.scopeId === undefined &&
    input.rangeRuns === undefined &&
    input.compare === undefined &&
    input.isShared === undefined
  ) {
    throw new SavedReportServiceError('Nothing to change.', 'INVALID_INPUT')
  }
  if (input.scopeId !== undefined && input.scopeType === undefined) {
    throw new SavedReportServiceError('A scope id needs its scope type.', 'INVALID_INPUT')
  }
  const patch: Partial<NewSavedReportRow> = {}
  if (input.name !== undefined) patch.name = cleanName(input.name)
  if (input.description !== undefined) patch.description = cleanDescription(input.description)
  if (input.scopeType !== undefined) {
    // Validate the pair together, as create does: a project scope keeps no id, a plan or run needs one here.
    const scopeId = input.scopeType === 'project' ? null : (input.scopeId ?? null)
    if (input.scopeType === 'project' && input.scopeId) {
      throw new SavedReportServiceError('A project scope takes no scope id.', 'INVALID_INPUT')
    }
    await assertScope(projectId, input.scopeType, scopeId)
    patch.scopeType = input.scopeType
    patch.scopeId = scopeId
  }
  if (input.rangeRuns !== undefined) {
    assertRange(input.rangeRuns)
    patch.rangeRuns = input.rangeRuns
  }
  if (input.compare !== undefined) patch.compare = input.compare
  if (input.isShared !== undefined) patch.isShared = input.isShared
  await db.update(savedReports).set(patch).where(eq(savedReports.id, reportId))

  const [updated] = await db
    .select({ row: savedReports, createdByName: creator.name })
    .from(savedReports)
    .leftJoin(creator, eq(creator.id, savedReports.createdBy))
    .where(eq(savedReports.id, reportId))
    .limit(1)
  return toIO(updated!.row, updated!.createdByName ?? null, actorId, await isReportAdmin(actorId, projectId))
}

export async function deleteSavedReport(input: { actorId: string; projectId: string; reportId: string }): Promise<void> {
  const { actorId, projectId, reportId } = input
  await assertProject(projectId)
  await assertPermission(actorId, projectId, 'reports', 'view')
  const found = await loadVisibleOrThrow(actorId, projectId, reportId)
  if (!(await canManage(actorId, projectId, found.row))) {
    throw new InsufficientPermissionsError('Only the creator or an admin can delete this saved report.')
  }
  await db.delete(savedReports).where(eq(savedReports.id, reportId))
}
