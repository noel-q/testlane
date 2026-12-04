/**
 * SavedFilterService — project-scoped saved filters (mvp-completion task-03).
 * Wires the existing saved_filters table to the Cases/Runs filter UI.
 */

import { and, desc, eq } from 'drizzle-orm'
import { projects, savedFilters, type NewSavedFilter } from '../schema'
import { db } from '../src/index'
import { assertPermission } from '../src/rbac/assert-min-role'
import { createId } from '../src/utils/id'

export type SavedFilterViewContext = 'cases' | 'runs' | 'plans' | 'audit'

export interface SavedFilterIO {
  id: string
  userId: string
  projectId: string | null
  viewContext: SavedFilterViewContext
  name: string
  filterState: unknown
  isPinned: boolean
  createdAt: Date
  updatedAt: Date
}

export type SavedFilterServiceErrorCode =
  | 'PROJECT_NOT_FOUND'
  | 'FILTER_NOT_FOUND'
  | 'INVALID_INPUT'

export class SavedFilterServiceError extends Error {
  constructor(
    message: string,
    public readonly code: SavedFilterServiceErrorCode,
  ) {
    super(message)
    this.name = 'SavedFilterServiceError'
  }
}

function toIO(row: typeof savedFilters.$inferSelect): SavedFilterIO {
  return {
    id: row.id,
    userId: row.userId,
    projectId: row.projectId,
    viewContext: row.viewContext as SavedFilterViewContext,
    name: row.name,
    filterState: row.filterState,
    isPinned: row.isPinned,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

async function assertProject(projectId: string): Promise<void> {
  const [p] = await db.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId)).limit(1)
  if (!p) throw new SavedFilterServiceError('Project not found.', 'PROJECT_NOT_FOUND')
}

export async function listSavedFilters(input: {
  actorId: string
  projectId: string
  viewContext?: SavedFilterViewContext
}): Promise<SavedFilterIO[]> {
  const { actorId, projectId, viewContext } = input
  await assertProject(projectId)
  await assertPermission(actorId, projectId, 'savedFilters', 'view')

  const rows = await db
    .select()
    .from(savedFilters)
    .where(
      and(
        eq(savedFilters.projectId, projectId),
        eq(savedFilters.userId, actorId),
        viewContext ? eq(savedFilters.viewContext, viewContext) : undefined,
      ),
    )
    .orderBy(desc(savedFilters.createdAt))

  return rows.map(toIO)
}

export async function createSavedFilter(input: {
  actorId: string
  projectId: string
  viewContext: SavedFilterViewContext
  name: string
  filterState: unknown
}): Promise<SavedFilterIO> {
  const { actorId, projectId, viewContext, name, filterState } = input
  await assertProject(projectId)
  await assertPermission(actorId, projectId, 'savedFilters', 'create')

  const id = createId()
  const row: NewSavedFilter = {
    id,
    userId: actorId,
    projectId,
    viewContext,
    name,
    filterState,
    isPinned: false,
  }
  await db.insert(savedFilters).values(row)

  const [created] = await db.select().from(savedFilters).where(eq(savedFilters.id, id)).limit(1)
  return toIO(created!)
}

export async function renameSavedFilter(input: {
  actorId: string
  projectId: string
  filterId: string
  name: string
}): Promise<SavedFilterIO> {
  const { actorId, projectId, filterId, name } = input
  await assertProject(projectId)
  await assertPermission(actorId, projectId, 'savedFilters', 'edit')

  const [existing] = await db
    .select()
    .from(savedFilters)
    .where(
      and(
        eq(savedFilters.id, filterId),
        eq(savedFilters.projectId, projectId),
        eq(savedFilters.userId, actorId),
      ),
    )
    .limit(1)
  if (!existing) throw new SavedFilterServiceError('Filter not found.', 'FILTER_NOT_FOUND')

  await db.update(savedFilters).set({ name }).where(eq(savedFilters.id, filterId))
  const [updated] = await db.select().from(savedFilters).where(eq(savedFilters.id, filterId)).limit(1)
  return toIO(updated!)
}

export async function deleteSavedFilter(input: {
  actorId: string
  projectId: string
  filterId: string
}): Promise<void> {
  const { actorId, projectId, filterId } = input
  await assertProject(projectId)
  await assertPermission(actorId, projectId, 'savedFilters', 'delete')

  const [existing] = await db
    .select({ id: savedFilters.id })
    .from(savedFilters)
    .where(
      and(
        eq(savedFilters.id, filterId),
        eq(savedFilters.projectId, projectId),
        eq(savedFilters.userId, actorId),
      ),
    )
    .limit(1)
  if (!existing) throw new SavedFilterServiceError('Filter not found.', 'FILTER_NOT_FOUND')

  await db.delete(savedFilters).where(eq(savedFilters.id, filterId))
}
