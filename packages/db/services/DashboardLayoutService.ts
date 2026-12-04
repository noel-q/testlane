/**
 * DashboardLayoutService — per-actor dashboard card order/visibility
 * (mvp-completion task-03).
 */

import { and, eq } from 'drizzle-orm'
import { dashboardLayouts, projects, type NewDashboardLayout } from '../schema'
import { db } from '../src/index'
import { assertPermission } from '../src/rbac/assert-min-role'
import { createId } from '../src/utils/id'

export interface DashboardLayoutIO {
  id: string
  userId: string
  projectId: string | null
  order: string[]
  hidden: string[]
  grid: DashboardGridItemIO[]
}

export interface DashboardGridItemIO {
  i: string
  x: number
  y: number
  w: number
  h: number
  minW: number
  minH: number
}

// Canonical order matches the client's DASH_CARD_IDS (DashboardScreen.tsx) —
// used both as the minimum-size source of truth and as the compaction
// tie-break order, so a save/reload round trip can't reorder cards.
const DASHBOARD_CARD_MINIMUMS: Record<string, { minW: number; minH: number }> = {
  kpiStrip: { minW: 12, minH: 2 },
  completion: { minW: 3, minH: 6 },
  resultsOverTime: { minW: 4, minH: 6 },
  assignees: { minW: 3, minH: 6 },
  openRunsPanel: { minW: 4, minH: 5 },
  milestones: { minW: 3, minH: 5 },
  needsAttention: { minW: 3, minH: 5 },
}
const DASHBOARD_CARD_ORDER = Object.keys(DASHBOARD_CARD_MINIMUMS)

function cardOrderIndex(id: string): number {
  const index = DASHBOARD_CARD_ORDER.indexOf(id)
  return index === -1 ? DASHBOARD_CARD_ORDER.length : index
}

export type DashboardLayoutServiceErrorCode = 'PROJECT_NOT_FOUND' | 'INVALID_INPUT'

export class DashboardLayoutServiceError extends Error {
  constructor(
    message: string,
    public readonly code: DashboardLayoutServiceErrorCode,
  ) {
    super(message)
    this.name = 'DashboardLayoutServiceError'
  }
}

function gridItemsOverlap(a: DashboardGridItemIO, b: DashboardGridItemIO): boolean {
  return (
    a.x < b.x + b.w &&
    a.x + a.w > b.x &&
    a.y < b.y + b.h &&
    a.y + a.h > b.y
  )
}

function compactDashboardGrid(grid: DashboardGridItemIO[]): DashboardGridItemIO[] {
  const sorted = [...grid].sort(
    (a, b) => a.y - b.y || a.x - b.x || cardOrderIndex(a.i) - cardOrderIndex(b.i),
  )
  const placed: DashboardGridItemIO[] = []
  for (const item of sorted) {
    let next = { ...item }
    let collisions = placed.filter((candidate) => gridItemsOverlap(next, candidate))
    while (collisions.length > 0) {
      next = {
        ...next,
        y: Math.max(...collisions.map((candidate) => candidate.y + candidate.h)),
      }
      collisions = placed.filter((candidate) => gridItemsOverlap(next, candidate))
    }
    while (
      next.y > 0 &&
      !placed.some((candidate) => gridItemsOverlap({ ...next, y: next.y - 1 }, candidate))
    ) {
      next = { ...next, y: next.y - 1 }
    }
    placed.push(next)
  }
  return placed
}

function canonicalMinW(item: DashboardGridItemIO): number {
  return DASHBOARD_CARD_MINIMUMS[item.i]?.minW ?? item.minW
}

function allocateRowWidths(row: DashboardGridItemIO[]): Map<string, number> {
  const widths = new Map<string, number>()
  const pending = new Set(row.map((item) => item.i))
  let remaining = 12

  while (pending.size > 0) {
    const candidates = row.filter((item) => pending.has(item.i))
    const totalWeight = candidates.reduce((sum, item) => sum + item.w, 0)
    const belowMinimum = candidates.filter(
      (item) => (item.w / Math.max(totalWeight, 1)) * remaining < canonicalMinW(item),
    )
    if (belowMinimum.length === 0) break
    for (const item of belowMinimum) {
      const minW = canonicalMinW(item)
      widths.set(item.i, minW)
      pending.delete(item.i)
      remaining -= minW
    }
  }

  const candidates = row.filter((item) => pending.has(item.i))
  if (candidates.length > 0) {
    const totalWeight = candidates.reduce((sum, item) => sum + item.w, 0)
    const shares = candidates.map((item) => {
      const exact = (item.w / Math.max(totalWeight, 1)) * remaining
      return { item, width: Math.floor(exact), fraction: exact - Math.floor(exact) }
    })
    let leftover = remaining - shares.reduce((sum, share) => sum + share.width, 0)
    shares.sort((a, b) => b.fraction - a.fraction || b.item.w - a.item.w)
    for (const share of shares) {
      const width = share.width + (leftover > 0 ? 1 : 0)
      widths.set(share.item.i, width)
      if (leftover > 0) leftover -= 1
    }
  }

  return widths
}

/**
 * Fallback for a row whose combined minimum widths exceed the 12-column grid
 * (typically a false merge of two staggered rows via transitive vertical
 * overlap). Rather than leaving the row un-normalised with permanent empty
 * columns, shrink items below their minimum starting from the last one until
 * the row fits exactly 12 columns. Mirrors the client's
 * allocateDashboardRowWidthsOverflow (DashboardScreen.tsx).
 */
function allocateRowWidthsOverflow(row: DashboardGridItemIO[]): Map<string, number> {
  const widths = new Map<string, number>()
  const minWidths = row.map((item) => canonicalMinW(item))
  const adjusted = [...minWidths]
  let deficit = minWidths.reduce((sum, w) => sum + w, 0) - 12
  for (let i = adjusted.length - 1; i >= 0 && deficit > 0; i--) {
    const shrinkable = adjusted[i] - 1
    const take = Math.min(shrinkable, deficit)
    adjusted[i] -= take
    deficit -= take
  }
  row.forEach((item, index) => widths.set(item.i, adjusted[index]))
  return widths
}

/**
 * Make every visual row fill the 12-column canvas. Vertically-overlapping
 * items form a row; widths retain their relative proportions while honoring
 * each item's minimum width.
 */
export function normalizeDashboardRowWidths(grid: DashboardGridItemIO[]): DashboardGridItemIO[] {
  const rows: DashboardGridItemIO[][] = []
  for (const item of [...grid].sort((a, b) => a.y - b.y || a.x - b.x)) {
    const row = rows.find((candidate) =>
      candidate.some((member) => item.y < member.y + member.h && item.y + item.h > member.y),
    )
    if (row) row.push(item)
    else rows.push([item])
  }

  return rows.flatMap((row) => {
    const ordered = [...row].sort((a, b) => a.x - b.x || a.i.localeCompare(b.i))
    const minimumTotal = ordered.reduce((sum, item) => sum + canonicalMinW(item), 0)
    const widths = minimumTotal > 12 ? allocateRowWidthsOverflow(ordered) : allocateRowWidths(ordered)
    let x = 0
    return ordered.map((item) => {
      const next = { ...item, x, w: widths.get(item.i) ?? item.w }
      x += next.w
      return next
    })
  })
}

/**
 * Repair dashboard grid input before it is returned or persisted. The API's
 * structural schema bounds individual values; this pass additionally clamps
 * cross-field dimensions, removes duplicate ids, fills each visual row, and
 * vertically compacts collisions so stored coordinates can never overlap.
 */
export function normalizeDashboardGrid(grid: DashboardGridItemIO[]): DashboardGridItemIO[] {
  const byId = new Map<string, DashboardGridItemIO>()
  for (const item of grid) {
    if (!item?.i) continue
    // Unknown/retired card ids are discarded server-side too, matching the
    // client's isDashCardId filter — otherwise a stale or malicious id could
    // still participate in row-filling and compaction.
    const canonicalMinimum = DASHBOARD_CARD_MINIMUMS[item.i]
    if (!canonicalMinimum) continue
    const minW = canonicalMinimum.minW
    const minH = canonicalMinimum.minH
    const w = Math.max(minW, Math.min(12, Math.round(Number.isFinite(item.w) ? item.w : minW)))
    const h = Math.max(minH, Math.min(24, Math.round(Number.isFinite(item.h) ? item.h : minH)))
    byId.set(item.i, {
      i: item.i,
      x: Math.max(0, Math.min(12 - w, Math.round(Number.isFinite(item.x) ? item.x : 0))),
      y: Math.max(0, Math.round(Number.isFinite(item.y) ? item.y : 0)),
      w,
      h,
      minW,
      minH,
    })
  }

  const compacted = compactDashboardGrid(Array.from(byId.values()))
  return compactDashboardGrid(normalizeDashboardRowWidths(compacted))
}

function toIO(row: typeof dashboardLayouts.$inferSelect): DashboardLayoutIO {
  return {
    id: row.id,
    userId: row.userId,
    projectId: row.projectId,
    order: (row.cardOrder as string[]) ?? [],
    hidden: (row.hiddenCards as string[]) ?? [],
    grid: normalizeDashboardGrid((row.gridLayout as DashboardGridItemIO[] | null) ?? []),
  }
}

export async function getDashboardLayout(input: {
  actorId: string
  projectId: string
}): Promise<DashboardLayoutIO | null> {
  const { actorId, projectId } = input
  await assertPermission(actorId, projectId, 'dashboard', 'view')

  const [row] = await db
    .select()
    .from(dashboardLayouts)
    .where(and(eq(dashboardLayouts.userId, actorId), eq(dashboardLayouts.projectId, projectId)))
    .limit(1)
  // S2-05: no project-null "global" fallback — upsertDashboardLayout always
  // writes a non-null projectId, so that branch could never match anything.
  return row ? toIO(row) : null
}

export async function upsertDashboardLayout(input: {
  actorId: string
  projectId: string
  order: string[]
  hidden: string[]
  grid: DashboardGridItemIO[]
}): Promise<DashboardLayoutIO> {
  const { actorId, projectId, order, hidden, grid } = input
  const [project] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1)
  if (!project) throw new DashboardLayoutServiceError('Project not found.', 'PROJECT_NOT_FOUND')
  await assertPermission(actorId, projectId, 'dashboard', 'view')
  const normalizedGrid = normalizeDashboardGrid(grid)

  const [existing] = await db
    .select()
    .from(dashboardLayouts)
    .where(and(eq(dashboardLayouts.userId, actorId), eq(dashboardLayouts.projectId, projectId)))
    .limit(1)

  if (existing) {
    await db
      .update(dashboardLayouts)
      .set({ cardOrder: order, hiddenCards: hidden, gridLayout: normalizedGrid })
      .where(eq(dashboardLayouts.id, existing.id))
    return toIO({ ...existing, cardOrder: order, hiddenCards: hidden, gridLayout: normalizedGrid })
  }

  const id = createId()
  const row: NewDashboardLayout = {
    id,
    userId: actorId,
    projectId,
    cardOrder: order,
    hiddenCards: hidden,
    gridLayout: normalizedGrid,
  }
  await db.insert(dashboardLayouts).values(row)
  return toIO({
    ...row,
    createdAt: new Date(),
    updatedAt: new Date(),
  } as typeof dashboardLayouts.$inferSelect)
}
