/**
 * DashboardPresetService — project-wide named dashboard layouts.
 *
 * Presets are intentionally shared with every project member. createdBy is
 * attribution only and is not used to filter list, rename, or delete queries.
 */

import { and, desc, eq } from 'drizzle-orm'
import {
  dashboardLayoutPresets,
  projects,
  type NewDashboardLayoutPreset,
} from '../schema'
import { db } from '../src/index'
import { assertPermission } from '../src/rbac/assert-min-role'
import { createId } from '../src/utils/id'
import {
  normalizeDashboardGrid,
  type DashboardGridItemIO,
} from './DashboardLayoutService'

export interface DashboardPresetIO {
  id: string
  projectId: string
  createdBy: string
  name: string
  order: string[]
  hidden: string[]
  grid: DashboardGridItemIO[]
  createdAt: Date
  updatedAt: Date
}

export type DashboardPresetServiceErrorCode =
  | 'PROJECT_NOT_FOUND'
  | 'PRESET_NOT_FOUND'
  | 'INVALID_INPUT'

export class DashboardPresetServiceError extends Error {
  constructor(
    message: string,
    public readonly code: DashboardPresetServiceErrorCode,
  ) {
    super(message)
    this.name = 'DashboardPresetServiceError'
  }
}

function toIO(row: typeof dashboardLayoutPresets.$inferSelect): DashboardPresetIO {
  return {
    id: row.id,
    projectId: row.projectId,
    createdBy: row.createdBy,
    name: row.name,
    order: (row.cardOrder as string[]) ?? [],
    hidden: (row.hiddenCards as string[]) ?? [],
    grid: normalizeDashboardGrid((row.gridLayout as DashboardGridItemIO[]) ?? []),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

async function assertProject(projectId: string): Promise<void> {
  const [project] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1)
  if (!project) {
    throw new DashboardPresetServiceError('Project not found.', 'PROJECT_NOT_FOUND')
  }
}

export async function listPresets(input: {
  actorId: string
  projectId: string
}): Promise<DashboardPresetIO[]> {
  const { actorId, projectId } = input
  await assertProject(projectId)
  await assertPermission(actorId, projectId, 'dashboard', 'view')

  const rows = await db
    .select()
    .from(dashboardLayoutPresets)
    .where(eq(dashboardLayoutPresets.projectId, projectId))
    .orderBy(desc(dashboardLayoutPresets.createdAt))
  return rows.map(toIO)
}

export async function createPreset(input: {
  actorId: string
  projectId: string
  name: string
  order: string[]
  hidden: string[]
  grid: DashboardGridItemIO[]
}): Promise<DashboardPresetIO> {
  const { actorId, projectId, name, order, hidden, grid } = input
  await assertProject(projectId)
  await assertPermission(actorId, projectId, 'dashboard', 'create')

  const id = createId()
  const row: NewDashboardLayoutPreset = {
    id,
    projectId,
    createdBy: actorId,
    name,
    cardOrder: order,
    hiddenCards: hidden,
    gridLayout: normalizeDashboardGrid(grid),
  }
  await db.insert(dashboardLayoutPresets).values(row)
  const [created] = await db
    .select()
    .from(dashboardLayoutPresets)
    .where(eq(dashboardLayoutPresets.id, id))
    .limit(1)
  return toIO(created!)
}

export async function applyPreset(input: {
  actorId: string
  projectId: string
  presetId: string
}): Promise<DashboardPresetIO> {
  const { actorId, projectId, presetId } = input
  await assertProject(projectId)
  await assertPermission(actorId, projectId, 'dashboard', 'view')
  const [preset] = await db
    .select()
    .from(dashboardLayoutPresets)
    .where(
      and(
        eq(dashboardLayoutPresets.id, presetId),
        eq(dashboardLayoutPresets.projectId, projectId),
      ),
    )
    .limit(1)
  if (!preset) {
    throw new DashboardPresetServiceError('Dashboard preset not found.', 'PRESET_NOT_FOUND')
  }
  return toIO(preset)
}

export async function renamePreset(input: {
  actorId: string
  projectId: string
  presetId: string
  name: string
}): Promise<DashboardPresetIO> {
  const { actorId, projectId, presetId, name } = input
  await assertProject(projectId)
  await assertPermission(actorId, projectId, 'dashboard', 'edit')
  await applyPreset({ actorId, projectId, presetId })
  await db
    .update(dashboardLayoutPresets)
    .set({ name })
    .where(eq(dashboardLayoutPresets.id, presetId))
  return applyPreset({ actorId, projectId, presetId })
}

export async function deletePreset(input: {
  actorId: string
  projectId: string
  presetId: string
}): Promise<void> {
  const { actorId, projectId, presetId } = input
  await assertProject(projectId)
  await assertPermission(actorId, projectId, 'dashboard', 'delete')
  await applyPreset({ actorId, projectId, presetId })
  await db
    .delete(dashboardLayoutPresets)
    .where(
      and(
        eq(dashboardLayoutPresets.id, presetId),
        eq(dashboardLayoutPresets.projectId, projectId),
      ),
    )
}
