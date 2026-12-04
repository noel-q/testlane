'use client'

import Link from 'next/link'
import { useEffect, useMemo, useRef, useState } from 'react'
import { GridLayout, useContainerWidth, type Layout } from 'react-grid-layout'
import 'react-grid-layout/css/styles.css'
import 'react-resizable/css/styles.css'
import { RunDonut } from '../components/RunDonut'
import { RunResultBar, type RunResultBarCounts } from '../components/RunResultBar'
import { RunStatusInfographic } from '../components/RunStatusInfographic'
import { ConfirmDialog } from '../components/ConfirmDialog'
import { PromptDialog } from '../components/PromptDialog'
import { FreshTopbar } from '../components/FreshTopbar'
import { ScreenLoading } from '../components/ScreenLoading'
import { ExportDrawer, type ExportDrawerContext } from '../components/ExportDrawer'
import { useProjectHref } from '../hooks/useProjectHref'
import { useFresh } from '../data/FreshProvider'
import type { CasePriority, DashboardGridItem } from '../data/demo-model'
import { formatRelativeTime, PRIORITY_TO_LEGACY } from '../data/demo-model'
import {
  createRealDashboardPreset,
  deleteRealDashboardPreset,
  fetchRealDashboardPresets,
  fetchRealDashboardResultsOverTime,
  fetchRealDashboardSummary,
  renameRealDashboardPreset,
  type RealDashboardOpenRunRow,
  type RealDashboardPreset,
  type RealDashboardSummary,
} from '@/lib/testlane/dashboard-client'
import {
  collectDashboardUnlinkedFailures,
  computeDashboardAssigneeBars,
  computeDashboardCoverageRows,
  computeDashboardKpis,
  computeDashboardOpenRuns,
  computeDashboardPassTrend,
  computeDashboardTimeSeries,
  dashboardCoverageColor,
  dashboardSeriesWindow,
  MIN_CUSTOM_RANGE_DAYS,
  type DashboardTimePoint,
  type DashboardWindow,
} from '../data/project-selectors'
import { displayAssigneeName } from '../data/team-users'
import { testRunCasePath, testRunPath } from '../lib/project-routes'
import { PRI_MAP } from '../data/ui-utils'

const ATTENTION_CAP = 3
const DAY_MS = 24 * 60 * 60 * 1000

const PRIORITY_STRIPE: Record<CasePriority, string> = {
  Critical: 'crit',
  High: 'high',
  Medium: 'med',
  Low: 'low',
}

const AVATAR_COLORS = ['#1976D2', '#00796B', '#5E35B1', '#C62828', '#EF6C00', '#455A64']

function avatarColor(name: string): string {
  let h = 0
  for (let i = 0; i < name.length; i += 1) h = (h * 31 + name.charCodeAt(i)) | 0
  return AVATAR_COLORS[Math.abs(h) % AVATAR_COLORS.length]
}

function avatarInitials(name: string): string {
  return displayAssigneeName(name)
    .split(' ')
    .map((x) => x[0])
    .join('')
    .slice(0, 2)
    .toUpperCase()
}

function openRunMeta(run: RealDashboardOpenRunRow): string {
  const parts = [run.planName ?? '—']
  if (run.due) parts.push(`due ${run.due}`)
  if (run.runAssigneeNames.length > 0) {
    parts.push(`Owner: ${run.runAssigneeNames.join(', ')}`)
  } else if (run.assignee !== 'Unassigned') {
    parts.push(run.assignee)
  }
  return parts.join(' · ')
}

function formatRunId(runKey: string): string {
  const n = parseInt(runKey, 10)
  return Number.isNaN(n) ? runKey : String(n)
}

function formatChartDate(timestamp: number): string {
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  }).format(new Date(timestamp))
}

function sparklinePoints(values: number[], width: number, height: number): string {
  if (values.length === 0) return ''
  const max = Math.max(...values, 1)
  const min = Math.min(...values, 0)
  const range = Math.max(max - min, 1)
  const step = values.length > 1 ? width / (values.length - 1) : 0
  return values
    .map((v, i) => {
      const x = i * step
      const y = height - 6 - ((v - min) / range) * (height - 12)
      return `${x.toFixed(1)},${y.toFixed(1)}`
    })
    .join(' ')
}

function areaPoints(linePoints: string, width: number, height: number): string {
  const first = linePoints.split(' ')[0] ?? `0,${height}`
  const last = linePoints.split(' ').slice(-1)[0] ?? `${width},${height}`
  return `0,${height} ${first} ${linePoints} ${last} ${width},${height}`
}

export function DashboardScreen() {
  const { activeProject, activeCases, activeProjectDataLoading } = useFresh()

  if (activeProjectDataLoading) {
    return <DashboardLoading projectName={activeProject?.name ?? 'Project'} />
  }

  if (activeCases.length === 0) {
    return <DashboardEmptyCases projectName={activeProject?.name ?? 'Project'} />
  }

  return <DashboardView />
}

function DashboardLoading({ projectName }: { projectName: string }) {
  const projectHref = useProjectHref()

  return (
    <div className="view">
      <FreshTopbar
        breadcrumbs={[{ label: 'Dashboard' }]}
        subtitle={projectName}
        searchPlaceholder="Search everything…"
        actions={
          <Link href={projectHref('cases')} className="btn btn-p">
            <i className="ti ti-plus" style={{ fontSize: 12 }} /> Add test cases
          </Link>
        }
      />
      <div className="dash-wrap">
        <ScreenLoading label="Loading dashboard…" />
      </div>
    </div>
  )
}

function DashboardEmptyCases({ projectName }: { projectName: string }) {
  const projectHref = useProjectHref()

  return (
    <div className="view">
      <FreshTopbar
        breadcrumbs={[{ label: 'Dashboard' }]}
        subtitle={projectName}
        searchPlaceholder="Search everything…"
        actions={
          <Link href={projectHref('cases')} className="btn btn-p">
            <i className="ti ti-plus" style={{ fontSize: 12 }} /> Add test cases
          </Link>
        }
      />
      <div className="dash-wrap">
        <div className="panel dash-empty-panel">
          <i className="ti ti-layout-dashboard dash-empty-icon" />
          <div className="dash-empty-title">Add your first test cases</div>
          <div className="dash-empty-desc">
            Metrics and run insights for {projectName} will appear here once you add test cases and start runs.
          </div>
          <Link href={projectHref('cases')} className="btn btn-p" style={{ marginTop: 8 }}>
            Go to Test Cases
          </Link>
        </div>
      </div>
    </div>
  )
}

const DASH_CARD_IDS = [
  'kpiStrip',
  'completion',
  'resultsOverTime',
  'assignees',
  'openRunsPanel',
  'milestones',
  'needsAttention',
] as const
type DashCardId = (typeof DASH_CARD_IDS)[number]
/**
 * VF-32 — cards retained for persisted-layout compatibility but not rendered or
 * offered. Milestones is hidden for MVP (see MilestonesScreen.tsx). Keep the id
 * in DASH_CARD_IDS so saved layouts and presets still parse.
 */
const RETIRED_DASH_CARDS: readonly DashCardId[] = ['milestones']
const RENDERABLE_DASH_CARDS = DASH_CARD_IDS.filter((id) => !RETIRED_DASH_CARDS.includes(id))
const KPI_STRIP_COMPONENTS = [
  'executed',
  'passed',
  'failed',
  'blocked',
  'skipped',
  'openRuns',
  'passTrend',
] as const
type DashKpiId = (typeof KPI_STRIP_COMPONENTS)[number]

const DASH_CARD_LABELS: Record<DashCardId, string> = {
  kpiStrip: 'KPI strip',
  completion: 'Completion',
  resultsOverTime: 'Results over time',
  assignees: 'Results by assignee',
  openRunsPanel: 'Active test runs',
  milestones: 'Milestones',
  needsAttention: 'Needs attention',
}

const DASH_GRID_DEFAULTS: Record<DashCardId, DashboardGridItem> = {
  kpiStrip: { i: 'kpiStrip', x: 0, y: 0, w: 12, h: 2, minW: 12, minH: 2 },
  completion: { i: 'completion', x: 0, y: 4, w: 3, h: 7, minW: 3, minH: 6 },
  resultsOverTime: { i: 'resultsOverTime', x: 3, y: 4, w: 6, h: 7, minW: 4, minH: 6 },
  assignees: { i: 'assignees', x: 9, y: 4, w: 3, h: 7, minW: 3, minH: 6 },
  openRunsPanel: { i: 'openRunsPanel', x: 0, y: 11, w: 5, h: 7, minW: 4, minH: 5 },
  milestones: { i: 'milestones', x: 5, y: 11, w: 3, h: 7, minW: 3, minH: 5 },
  needsAttention: { i: 'needsAttention', x: 8, y: 11, w: 4, h: 7, minW: 3, minH: 5 },
}

function isDashCardId(value: string): value is DashCardId {
  return (DASH_CARD_IDS as readonly string[]).includes(value)
}

function dashboardItemsOverlap(a: Layout[number], b: Layout[number]): boolean {
  return (
    a.x < b.x + b.w &&
    a.x + a.w > b.x &&
    a.y < b.y + b.h &&
    a.y + a.h > b.y
  )
}

function compactDashboardGrid(items: Layout): Layout {
  const sorted = [...items].sort(
    (a, b) =>
      a.y - b.y ||
      a.x - b.x ||
      DASH_CARD_IDS.indexOf(a.i as DashCardId) - DASH_CARD_IDS.indexOf(b.i as DashCardId),
  )
  const placed: Layout[number][] = []

  for (const item of sorted) {
    let next = { ...item }
    let collisions = placed.filter((candidate) => dashboardItemsOverlap(next, candidate))
    while (collisions.length > 0) {
      next = {
        ...next,
        y: Math.max(...collisions.map((candidate) => candidate.y + candidate.h)),
      }
      collisions = placed.filter((candidate) => dashboardItemsOverlap(next, candidate))
    }
    while (
      next.y > 0 &&
      !placed.some((candidate) => dashboardItemsOverlap({ ...next, y: next.y - 1 }, candidate))
    ) {
      next = { ...next, y: next.y - 1 }
    }
    placed.push(next)
  }
  return placed
}

function allocateDashboardRowWidths(row: Layout): Map<string, number> {
  const widths = new Map<string, number>()
  const pending = new Set(row.map((item) => item.i))
  let remaining = 12

  while (pending.size > 0) {
    const candidates = row.filter((item) => pending.has(item.i))
    const totalWeight = candidates.reduce((sum, item) => sum + item.w, 0)
    const belowMinimum = candidates.filter((item) => {
      const minW = DASH_GRID_DEFAULTS[item.i as DashCardId].minW
      return (item.w / Math.max(totalWeight, 1)) * remaining < minW
    })
    if (belowMinimum.length === 0) break
    for (const item of belowMinimum) {
      const minW = DASH_GRID_DEFAULTS[item.i as DashCardId].minW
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
      widths.set(share.item.i, share.width + (leftover > 0 ? 1 : 0))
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
 * the row fits exactly 12 columns.
 */
function allocateDashboardRowWidthsOverflow(row: Layout): Map<string, number> {
  const widths = new Map<string, number>()
  const minWidths = row.map((item) => DASH_GRID_DEFAULTS[item.i as DashCardId].minW)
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

function normalizeDashboardRowWidths(items: Layout): Layout {
  const rows: Array<Array<Layout[number]>> = []
  for (const item of [...items].sort((a, b) => a.y - b.y || a.x - b.x)) {
    const row = rows.find((candidate) =>
      candidate.some((member) => item.y < member.y + member.h && item.y + item.h > member.y),
    )
    if (row) row.push(item)
    else rows.push([item])
  }

  return rows.flatMap((row) => {
    const ordered = [...row].sort((a, b) => a.x - b.x || a.i.localeCompare(b.i))
    const minimumTotal = ordered.reduce(
      (sum, item) => sum + DASH_GRID_DEFAULTS[item.i as DashCardId].minW,
      0,
    )
    const widths =
      minimumTotal > 12
        ? allocateDashboardRowWidthsOverflow(ordered)
        : allocateDashboardRowWidths(ordered)
    let x = 0
    return ordered.map((item) => {
      const next = { ...item, x, w: widths.get(item.i) ?? item.w }
      x += next.w
      return next
    })
  })
}

/**
 * Treat saved/API grid coordinates as untrusted. Fill missing cards from the
 * canonical defaults at the call site, clamp each item, fill each visual row,
 * then compact vertically so no two cards can reach react-grid-layout with
 * overlapping cells.
 */
function normalizeDashboardGrid(items: Layout): Layout {
  const saved = new Map<DashCardId, Layout[number]>()
  for (const item of items) {
    if (isDashCardId(item.i)) saved.set(item.i, item)
  }
  const clamped = Array.from(saved.entries()).map(([id, item]) => {
    const fallback = DASH_GRID_DEFAULTS[id]
    const minW = fallback.minW
    const minH = fallback.minH
    const w = Math.max(minW, Math.min(12, Math.round(item.w)))
    const h = Math.max(minH, Math.min(24, Math.round(item.h)))
    return {
      ...item,
      i: id,
      x: Math.max(0, Math.min(12 - w, Math.round(item.x))),
      y: Math.max(0, Math.round(item.y)),
      w,
      h,
      minW,
      minH,
    }
  })
  const compacted = compactDashboardGrid(clamped)
  return compactDashboardGrid(normalizeDashboardRowWidths(compacted))
}

function gridMatchesDefaults(layout: Layout): boolean {
  const byId = new Map(layout.map((item) => [item.i, item]))
  return DASH_CARD_IDS.every((id) => {
    // VF-32 — retired cards stay in DASH_CARD_IDS for persisted-layout parse
    // but are omitted from the merged grid, so they must not fail the match.
    if (RETIRED_DASH_CARDS.includes(id)) return true
    const item = byId.get(id)
    const fallback = DASH_GRID_DEFAULTS[id]
    return (
      item?.x === fallback.x &&
      item.y === fallback.y &&
      item.w === fallback.w &&
      item.h === fallback.h
    )
  })
}

function DashboardView() {
  const projectHref = useProjectHref()
  const {
    activeProject,
    activeRuns,
    activeCases,
    activeFolders,
    dashboardLayout,
    setDashboardLayout,
    dashboardLayoutSaving,
    currentActor,
  } = useFresh()
  const [timeWindow, setTimeWindow] = useState<DashboardWindow>(30)
  const [customRangeOpen, setCustomRangeOpen] = useState(false)
  const [customRangeStart, setCustomRangeStart] = useState('')
  const [customRangeEnd, setCustomRangeEnd] = useState('')
  const [customRangeError, setCustomRangeError] = useState<string | null>(null)
  const [exportOpen, setExportOpen] = useState(false)
  const [customising, setCustomising] = useState(false)
  // VF-02: dashboard layout saves as changes are made — nothing pending to discard.
  const [presetMenuOpen, setPresetMenuOpen] = useState(false)
  const [widgetMenuOpen, setWidgetMenuOpen] = useState(false)
  const [presets, setPresets] = useState<RealDashboardPreset[]>([])
  const [presetsLoading, setPresetsLoading] = useState(false)
  const [presetPrompt, setPresetPrompt] = useState<null | {
    title: string
    initialValue: string
    onConfirm: (name: string) => void
  }>(null)
  const [deletePreset, setDeletePreset] = useState<RealDashboardPreset | null>(null)
  const [presetError, setPresetError] = useState<string | null>(null)
  const runBarHideTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const timeSeriesHideTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [runBarTooltip, setRunBarTooltip] = useState<
    (RunResultBarCounts & { x: number; y: number; showNotRun: boolean }) | null
  >(null)
  const [timeSeriesTooltip, setTimeSeriesTooltip] = useState<{
    point: DashboardTimePoint
    guideX: number
    x: number
    y: number
  } | null>(null)
  const { width: gridWidth, containerRef, mounted: gridMounted } = useContainerWidth({
    initialWidth: 1200,
  })

  const hiddenCards = useMemo(
    () => new Set((dashboardLayout?.hidden ?? []).filter(isDashCardId)),
    [dashboardLayout],
  )
  const renderableHiddenCount = RENDERABLE_DASH_CARDS.filter((id) => hiddenCards.has(id)).length
  const gridLayout = useMemo<Layout>(() => {
    const savedItems = (dashboardLayout?.grid ?? [])
      .filter((item) => isDashCardId(item.i))
    const saved = new Map(
      savedItems.map((item) => [item.i, item]),
    )
    const merged = RENDERABLE_DASH_CARDS.filter((id) => !hiddenCards.has(id)).map((id) => {
      const defaultItem = DASH_GRID_DEFAULTS[id]
      const fallback = defaultItem
      const item = saved.get(id)
      if (!item) return fallback
      const w = Math.max(fallback.minW, Math.min(12, item.w))
      return {
        ...fallback,
        ...item,
        i: id,
        w,
        h: Math.max(fallback.minH, Math.min(24, item.h)),
        x: Math.max(0, Math.min(12 - w, item.x)),
        y: Math.max(0, item.y),
        minW: fallback.minW,
        minH: fallback.minH,
      }
    })
    return normalizeDashboardGrid(merged)
  }, [dashboardLayout, hiddenCards])
  const showFixedDefault =
    !customising &&
    (
      !dashboardLayout ||
      (dashboardLayout.grid?.length ?? 0) === 0 ||
      (renderableHiddenCount === 0 && gridMatchesDefaults(gridLayout))
    )

  useEffect(() => {
    return () => {
      if (runBarHideTimer.current) clearTimeout(runBarHideTimer.current)
      if (timeSeriesHideTimer.current) clearTimeout(timeSeriesHideTimer.current)
    }
  }, [])

  function showRunBarTooltip(
    event: React.MouseEvent<HTMLElement>,
    counts: RunResultBarCounts,
    showNotRun: boolean,
  ) {
    if (runBarHideTimer.current) clearTimeout(runBarHideTimer.current)
    setRunBarTooltip({
      ...counts,
      x: Math.min(event.clientX + 6, window.innerWidth - 230),
      y: Math.min(event.clientY + 6, window.innerHeight - 180),
      showNotRun,
    })
  }

  function scheduleRunBarTooltipClose() {
    runBarHideTimer.current = setTimeout(() => setRunBarTooltip(null), 300)
  }

  function applyCustomRange(startValue: string, endValue: string) {
    if (!startValue || !endValue) {
      setCustomRangeError('Choose both a start and end date.')
      return
    }

    const start = new Date(`${startValue}T00:00:00`).getTime()
    const endDateStart = new Date(`${endValue}T00:00:00`).getTime()
    if (endDateStart <= start) {
      setCustomRangeError('End date must be after the start date.')
      return
    }
    if ((endDateStart - start) / DAY_MS < MIN_CUSTOM_RANGE_DAYS) {
      setCustomRangeError(`Choose a range of at least ${MIN_CUSTOM_RANGE_DAYS} days.`)
      return
    }

    setCustomRangeError(null)
    setTimeWindow({ start, end: endDateStart + DAY_MS - 1 })
  }

  function persistLayout(layout: Layout, hidden: Set<string>) {
    const grid = normalizeDashboardGrid(
      layout.filter((item) => !hidden.has(item.i)),
    )
      .filter((item) => isDashCardId(item.i))
      .map((item) => {
        const id = item.i as DashCardId
        return {
          i: id,
          x: item.x,
          y: item.y,
          w: item.w,
          h: item.h,
          minW: DASH_GRID_DEFAULTS[id].minW,
          minH: DASH_GRID_DEFAULTS[id].minH,
        }
      })
    const order = [...grid]
      .sort((a, b) => a.y - b.y || a.x - b.x)
      .map((item) => item.i)
    setDashboardLayout({ order, hidden: [...hidden], grid })
  }

  function toggleCardHidden(id: DashCardId) {
    const next = new Set(hiddenCards)
    next.add(id)
    persistLayout(gridLayout, next)
  }

  function addWidget(id: DashCardId) {
    const nextHidden = new Set(hiddenCards)
    nextHidden.delete(id)
    const existing = gridLayout.find((item) => item.i === id)
    persistLayout(
      existing ? gridLayout : [...gridLayout, { ...DASH_GRID_DEFAULTS[id] }],
      nextHidden,
    )
    setWidgetMenuOpen(false)
  }

  useEffect(() => {
    let cancelled = false
    setPresetsLoading(true)
    setPresetError(null)
    fetchRealDashboardPresets(activeProject.id)
      .then((items) => {
        if (!cancelled) setPresets(items)
      })
      .catch((err) => {
        console.warn('[testlane] Could not load dashboard presets:', err)
        if (!cancelled) {
          setPresets([])
          setPresetError(err instanceof Error ? err.message : 'Could not load presets.')
        }
      })
      .finally(() => {
        if (!cancelled) setPresetsLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [activeProject.id])

  async function saveNamedPreset(name: string) {
    setPresetError(null)
    try {
      const order = [...gridLayout]
        .sort((a, b) => a.y - b.y || a.x - b.x)
        .map((item) => item.i)
      const created = await createRealDashboardPreset(activeProject.id, {
        name: name.trim(),
        order,
        hidden: [...hiddenCards],
        grid: gridLayout.map((item) => ({
          i: item.i,
          x: item.x,
          y: item.y,
          w: item.w,
          h: item.h,
          minW: DASH_GRID_DEFAULTS[item.i as DashCardId].minW,
          minH: DASH_GRID_DEFAULTS[item.i as DashCardId].minH,
        })),
      })
      setPresets((items) => [created, ...items])
    } catch (err) {
      setPresetError(err instanceof Error ? err.message : 'Could not save preset.')
    }
  }

  function saveCurrentPreset() {
    setPresetPrompt({
      title: 'Save dashboard preset',
      initialValue: '',
      onConfirm: (name) => {
        setPresetPrompt(null)
        void saveNamedPreset(name)
      },
    })
  }

  function applySavedPreset(preset: RealDashboardPreset) {
    persistLayout(preset.grid as Layout, new Set(preset.hidden))
    setPresetMenuOpen(false)
  }

  async function renameSavedPresetTo(preset: RealDashboardPreset, name: string) {
    if (name === preset.name) return
    setPresetError(null)
    try {
      const updated = await renameRealDashboardPreset(
        activeProject.id,
        preset.id,
        name.trim(),
      )
      setPresets((items) => items.map((item) => item.id === preset.id ? updated : item))
    } catch (err) {
      setPresetError(err instanceof Error ? err.message : 'Could not rename preset.')
    }
  }

  function renameSavedPreset(preset: RealDashboardPreset) {
    setPresetPrompt({
      title: 'Rename preset',
      initialValue: preset.name,
      onConfirm: (name) => {
        setPresetPrompt(null)
        void renameSavedPresetTo(preset, name)
      },
    })
  }

  async function confirmDeleteSavedPreset(preset: RealDashboardPreset) {
    setPresetError(null)
    try {
      await deleteRealDashboardPreset(activeProject.id, preset.id)
      setPresets((items) => items.filter((item) => item.id !== preset.id))
    } catch (err) {
      setPresetError(err instanceof Error ? err.message : 'Could not delete preset.')
    }
  }

  function deleteSavedPreset(preset: RealDashboardPreset) {
    setDeletePreset(preset)
  }

  const exportContext: ExportDrawerContext = useMemo(
    () => ({
      entry: 'dashboard' as const,
      wholeLabel: `This project — ${activeProject.name}`,
      wholeCount: activeRuns.length,
      wholeCountUnit: 'runs',
      fileStem: `project-${activeProject.key}`,
    }),
    [activeProject.name, activeProject.key, activeRuns.length],
  )

  const [serverSummary, setServerSummary] = useState<RealDashboardSummary | null>(null)
  const [summaryLoading, setSummaryLoading] = useState(true)
  const [summaryError, setSummaryError] = useState(false)
  useEffect(() => {
    let cancelled = false
    setServerSummary(null)
    setSummaryLoading(true)
    setSummaryError(false)
    fetchRealDashboardSummary(activeProject.id)
      .then((summary) => {
        if (!cancelled) {
          setServerSummary(summary)
          setSummaryLoading(false)
        }
      })
      .catch((err) => {
        console.warn('[testlane] Dashboard summary fetch failed — using client-side numbers:', err)
        if (!cancelled) {
          setSummaryError(true)
          setSummaryLoading(false)
        }
      })
    return () => {
      cancelled = true
    }
  }, [activeProject.id])

  const kpis = useMemo(() => {
    const local = computeDashboardKpis(activeRuns)
    if (!serverSummary) return local
    const b = serverSummary.resultBreakdown
    const total = b.pass + b.fail + b.blocked + b.skip + b.notRun
    const executed = total - b.notRun
    return {
      ...local,
      executedPct: total > 0 ? Math.round((executed / total) * 100) : 0,
      totalExecuted: executed,
      totalCases: total,
      passed: b.pass,
      failed: b.fail,
      blocked: b.blocked,
      skipped: b.skip,
      notRun: b.notRun,
      openRunCount: serverSummary.activeRunCount,
      // WI-133: the weekly and history fields from the server when it sends them (an older server: local).
      ...(typeof serverSummary.passedThisWeek === 'number'
        ? {
            blockedWithDefects: serverSummary.blockedWithDefects ?? local.blockedWithDefects,
            runsDueThisWeek: serverSummary.runsDueThisWeek ?? local.runsDueThisWeek,
            hasExecutionHistory: serverSummary.hasExecutionHistory ?? local.hasExecutionHistory,
            passedThisWeek: serverSummary.hasExecutionHistory ? serverSummary.passedThisWeek : null,
            failedThisWeek: serverSummary.hasExecutionHistory ? (serverSummary.failedThisWeek ?? null) : null,
          }
        : {}),
    }
  }, [activeRuns, serverSummary])
  const localOpenRuns = useMemo(
    () => computeDashboardOpenRuns(activeRuns, activeCases),
    [activeRuns, activeCases],
  )
  const openRuns = useMemo(() => {
    if (serverSummary?.openRuns) {
      return serverSummary.openRuns.map((run) => ({
        runId: run.runId,
        runKey: run.runKey,
        name: run.name,
        meta: openRunMeta(run),
        assignee: run.assignee,
        pass: run.pass,
        fail: run.fail,
        blocked: run.blocked,
        skipped: run.skipped,
        notRun: run.notRun,
        total: run.total,
        executed: run.executed,
      }))
    }
    return localOpenRuns
  }, [serverSummary, localOpenRuns])
  const localAssigneeBars = useMemo(
    () => computeDashboardAssigneeBars(activeRuns, activeCases),
    [activeRuns, activeCases],
  )
  const assigneeBars = serverSummary?.assigneeBars ?? localAssigneeBars
  const localUnlinkedFailures = useMemo(
    () => collectDashboardUnlinkedFailures(activeRuns, activeCases),
    [activeRuns, activeCases],
  )
  const unlinkedFailures = serverSummary?.unlinkedFailures ?? localUnlinkedFailures
  const localCoverageRows = useMemo(
    () => computeDashboardCoverageRows(activeCases, activeFolders, activeRuns),
    [activeCases, activeFolders, activeRuns],
  )
  const coverageRows = serverSummary?.coverageRows ?? localCoverageRows
  const localTimeSeries = useMemo(
    () => computeDashboardTimeSeries(activeRuns, timeWindow),
    [activeRuns, timeWindow],
  )
  // WI-133: a real project's series comes from the server for the window shown; local while loading or on failure.
  const [serverSeries, setServerSeries] = useState<{
    projectId: string
    window: DashboardWindow
    points: DashboardTimePoint[]
  } | null>(null)
  useEffect(() => {
    if (activeProject.source !== 'real') {
      setServerSeries(null)
      return
    }
    let cancelled = false
    const projectId = activeProject.id
    const range = timeWindow
    const { start, end, buckets } = dashboardSeriesWindow(range)
    fetchRealDashboardResultsOverTime(projectId, { start, end, buckets })
      .then((points) => {
        if (cancelled) return
        setServerSeries({
          projectId,
          window: range,
          points: points.map((p) => ({ at: new Date(p.at).getTime(), passed: p.passed, failed: p.failed, blocked: p.blocked, skipped: p.skipped })),
        })
      })
      .catch((err) => {
        console.warn('[testlane] Results over time fetch failed — using client-side numbers:', err)
      })
    return () => {
      cancelled = true
    }
  }, [activeProject.id, activeProject.source, timeWindow])
  const timeSeries = useMemo(() => {
    if (!serverSeries || serverSeries.projectId !== activeProject.id || serverSeries.window !== timeWindow) return localTimeSeries
    const last = serverSeries.points[serverSeries.points.length - 1]
    const noEvents = !last || last.passed + last.failed + last.blocked + last.skipped === 0
    // No executions in the window: flat lines at today's counts, as the local series draws them.
    if (noEvents) {
      return serverSeries.points.map((p) => ({ ...p, passed: kpis.passed, failed: kpis.failed, blocked: kpis.blocked, skipped: kpis.skipped }))
    }
    return serverSeries.points
  }, [serverSeries, activeProject.id, timeWindow, localTimeSeries, kpis.passed, kpis.failed, kpis.blocked, kpis.skipped])
  const localPassTrend = useMemo(() => computeDashboardPassTrend(activeRuns), [activeRuns])
  const passTrend = serverSummary?.passTrend ?? localPassTrend

  const lowCoverage = coverageRows.slice(0, 3)
  const visibleAttention = unlinkedFailures.slice(0, ATTENTION_CAP)
  const attentionCount = serverSummary?.unlinkedFailureCount ?? unlinkedFailures.length

  const chartMax = Math.max(
    ...timeSeries.map((point) =>
      Math.max(point.passed, point.failed, point.blocked, point.skipped),
    ),
    1,
  )
  const chartW = 640
  const chartH = 170
  const chartPadL = 36

  function showTimeSeriesTooltip(event: React.MouseEvent<SVGRectElement>) {
    const svgBounds = event.currentTarget.ownerSVGElement?.getBoundingClientRect()
    if (!svgBounds || timeSeries.length === 0) return
    if (timeSeriesHideTimer.current) clearTimeout(timeSeriesHideTimer.current)

    const mouseX = ((event.clientX - svgBounds.left) / svgBounds.width) * chartW
    const bucketIndex = Math.max(
      0,
      Math.min(
        timeSeries.length - 1,
        Math.round(
          ((mouseX - chartPadL) / (chartW - chartPadL)) * (timeSeries.length - 1),
        ),
      ),
    )
    const guideX =
      chartPadL +
      (bucketIndex / Math.max(timeSeries.length - 1, 1)) * (chartW - chartPadL)
    setTimeSeriesTooltip({
      point: timeSeries[bucketIndex],
      guideX,
      x: Math.min(event.clientX + 8, window.innerWidth - 230),
      y: Math.min(event.clientY + 8, window.innerHeight - 200),
    })
  }

  function scheduleTimeSeriesTooltipClose() {
    timeSeriesHideTimer.current = setTimeout(() => setTimeSeriesTooltip(null), 300)
  }

  const passedLine = timeSeries
    .map((p, i) => {
      const x = chartPadL + (i / Math.max(timeSeries.length - 1, 1)) * (chartW - chartPadL)
      const y = 145 - (p.passed / chartMax) * 120
      return `${x.toFixed(1)},${y.toFixed(1)}`
    })
    .join(' ')

  const failedLine = timeSeries
    .map((p, i) => {
      const x = chartPadL + (i / Math.max(timeSeries.length - 1, 1)) * (chartW - chartPadL)
      const y = 145 - (p.failed / chartMax) * 120
      return `${x.toFixed(1)},${y.toFixed(1)}`
    })
    .join(' ')

  const blockedLine = timeSeries
    .map((p, i) => {
      const x = chartPadL + (i / Math.max(timeSeries.length - 1, 1)) * (chartW - chartPadL)
      const y = 145 - (p.blocked / chartMax) * 120
      return `${x.toFixed(1)},${y.toFixed(1)}`
    })
    .join(' ')

  const skippedLine = timeSeries
    .map((p, i) => {
      const x = chartPadL + (i / Math.max(timeSeries.length - 1, 1)) * (chartW - chartPadL)
      const y = 145 - (p.skipped / chartMax) * 120
      return `${x.toFixed(1)},${y.toFixed(1)}`
    })
    .join(' ')

  const sparkW = 200
  const sparkH = 44
  const sparkLine = sparklinePoints(passTrend.values, sparkW, sparkH)
  const sparkAriaLabel = passTrend.isFlatFallback && !kpis.hasExecutionHistory
    ? 'Pass rate trend over 30 days — current pass rate only, no historical data yet'
    : `Pass rate trend over 30 days — ${passTrend.values.length} data points`
  const lastTimePoint = timeSeries[timeSeries.length - 1]
  const resultsOverTimePeriod = typeof timeWindow === 'number'
    ? `for the last ${timeWindow} days`
    : `from ${formatChartDate(timeWindow.start)} to ${formatChartDate(timeWindow.end)}`
  const resultsOverTimeAriaLabel = lastTimePoint
    ? `Results over time ${resultsOverTimePeriod}: cumulative ${lastTimePoint.passed} passed, ${lastTimePoint.failed} failed, ${lastTimePoint.blocked} blocked, and ${lastTimePoint.skipped} skipped`
    : `Results over time ${resultsOverTimePeriod} — no execution data yet`

  function persistVisibleLayout(nextVisibleLayout: Layout) {
    const changed = new Map(nextVisibleLayout.map((item) => [item.i, item]))
    persistLayout(
      gridLayout.map((item) => changed.get(item.i) ?? item),
      hiddenCards,
    )
  }

  function cardControls(id: DashCardId) {
    if (!customising) return null
    const hidden = hiddenCards.has(id)
    return (
      <div className="dash-card-ctl">
        <span className="dash-drag-handle" title={`Drag ${DASH_CARD_LABELS[id]}`} aria-hidden="true">
          <i className="ti ti-grip-vertical" />
        </span>
        <button
          type="button"
          title={hidden ? `Show ${DASH_CARD_LABELS[id]}` : `Hide ${DASH_CARD_LABELS[id]}`}
          aria-label={hidden ? `Show ${DASH_CARD_LABELS[id]}` : `Hide ${DASH_CARD_LABELS[id]}`}
          onClick={() => toggleCardHidden(id)}
        >
          <i className={`ti ${hidden ? 'ti-eye-off' : 'ti-eye'}`} />
        </button>
      </div>
    )
  }

  function summaryValue(value: React.ReactNode, className = '') {
    return summaryLoading
      ? <span className={`dash-summary-skeleton ${className}`} aria-label="Loading dashboard summary" />
      : <span className={className}>{value}</span>
  }

  function renderKpiComponent(id: DashKpiId) {
    switch (id) {
      case 'executed':
        return (
          <div className="kpi-tile dash-grid-kpi">
            <div className="kpi-lbl">Executed</div>
            <div className="kpi-val dash-kpi-val">{summaryValue(`${kpis.executedPct}%`)}</div>
            <div className="dash-kpi-meta">
              {summaryValue(`${kpis.totalExecuted} of ${kpis.totalCases} run cases`)}
            </div>
          </div>
        )
      case 'passed':
        return (
          <div className="kpi-tile dash-grid-kpi">
            <div className="kpi-lbl">Passed</div>
            <div className="kpi-val dash-kpi-val kpi-pass">{summaryValue(kpis.passed)}</div>
            <div className="dash-kpi-meta">
              {serverSummary
                ? `${serverSummary.passRatePct}% server pass rate`
                : kpis.passedThisWeek != null ? `+${kpis.passedThisWeek} this week` : 'As of today'}
            </div>
          </div>
        )
      case 'failed':
        return (
          <div className="kpi-tile dash-grid-kpi">
            <div className="kpi-lbl">Failed</div>
            <div className="kpi-val dash-kpi-val kpi-fail">{summaryValue(kpis.failed)}</div>
            <div className="dash-kpi-meta">
              {serverSummary
                ? `${serverSummary.openFailureCount} open ${serverSummary.openFailureCount === 1 ? 'failure' : 'failures'}`
                : kpis.failedThisWeek != null ? `+${kpis.failedThisWeek} this week` : 'As of today'}
            </div>
          </div>
        )
      case 'blocked':
        return (
          <div className="kpi-tile dash-grid-kpi">
            <div className="kpi-lbl">Blocked</div>
            <div className="kpi-val dash-kpi-val kpi-warn">{summaryValue(kpis.blocked)}</div>
            {kpis.blockedWithDefects > 0 ? (
              <div className="dash-kpi-meta">
                {kpis.blockedWithDefects} {kpis.blockedWithDefects === 1 ? 'case' : 'cases'} waiting on defects
              </div>
            ) : null}
          </div>
        )
      case 'skipped':
        return (
          <div className="kpi-tile dash-grid-kpi">
            <div className="kpi-lbl">Skipped</div>
            <div className="kpi-val dash-kpi-val" style={{ color: 'var(--skip)' }}>
              {summaryValue(kpis.skipped)}
            </div>
            <div className="dash-kpi-meta">Excluded from pass-rate calculations</div>
          </div>
        )
      case 'openRuns':
        return (
          <div className="kpi-tile dash-grid-kpi">
            <div className="kpi-lbl">Active runs</div>
            <div className="kpi-val dash-kpi-val">{summaryValue(kpis.openRunCount)}</div>
            <div className="dash-kpi-meta">
              {kpis.runsDueThisWeek > 0
                ? `${kpis.runsDueThisWeek} ${kpis.runsDueThisWeek === 1 ? 'closes' : 'close'} this week`
                : 'No runs due this week'}
            </div>
          </div>
        )
      case 'passTrend':
        return (
          <div className="kpi-tile dash-grid-kpi">
            <div className="kpi-lbl">Pass trend · 30 days</div>
            <svg viewBox={`0 0 ${sparkW} ${sparkH}`} preserveAspectRatio="none" className="dash-sparkline" role="img" aria-label={sparkAriaLabel}>
              {sparkLine ? (
                <>
                  <polyline points={sparkLine} fill="none" stroke="var(--pass)" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
                  <polyline points={areaPoints(sparkLine, sparkW, sparkH)} fill="var(--pass)" fillOpacity="0.08" stroke="none" />
                </>
              ) : null}
            </svg>
          </div>
        )
    }
  }

  function renderCard(id: DashCardId) {
    switch (id) {
      case 'kpiStrip':
        return (
          <div className="dash-kpi-combined">
            {KPI_STRIP_COMPONENTS.map((kpiId) => (
              <div key={kpiId} className="dash-kpi-component">
                {renderKpiComponent(kpiId)}
              </div>
            ))}
          </div>
        )
      case 'completion':
        return (
          <div className="panel dash-grid-panel">
            <h3 className="panel-h3">Completion</h3>
            <div className="dash-panel-scroll">
              <div className="dash-completion-wrap">
                <RunDonut pass={kpis.passed} fail={kpis.failed} blocked={kpis.blocked} notrun={kpis.notRun} skipped={kpis.skipped} size={128} interactive />
                <div className="dash-legend">
                  <div><span className="dash-dot" style={{ background: 'var(--pass)' }} />Passed<b>{kpis.passed}</b></div>
                  <div><span className="dash-dot" style={{ background: 'var(--fail)' }} />Failed<b>{kpis.failed}</b></div>
                  <div><span className="dash-dot" style={{ background: 'var(--block)' }} />Blocked<b>{kpis.blocked}</b></div>
                  <div><span className="dash-dot" style={{ background: 'var(--skip)' }} />Skipped<b>{kpis.skipped}</b></div>
                  <div><span className="dash-dot" style={{ background: 'var(--border2)' }} />Not run<b>{kpis.notRun}</b></div>
                </div>
              </div>
              {serverSummary ? (
                <div className="dash-server-metrics">
                  <span><b>{serverSummary.runCoveragePct}%</b> run coverage</span>
                  <span><b>{serverSummary.totalCaseCount}</b> project cases</span>
                </div>
              ) : null}
              {lowCoverage.length > 0 ? (
                <div className="dash-coverage-note">
                  <div style={{ fontWeight: 600, color: 'var(--text2)', marginBottom: 4 }}>Lowest coverage by folder</div>
                  {lowCoverage.map((row) => (
                    <div key={row.label} className="dash-coverage-row">
                      <span className="dash-coverage-lbl">{row.label}</span>
                      <div className="dash-coverage-bar">
                        <div className="dash-coverage-fill" style={{ width: `${row.pct}%`, background: dashboardCoverageColor(row.pct) }} />
                      </div>
                      <span className="mono-muted">{row.pct}%</span>
                    </div>
                  ))}
                </div>
              ) : null}
            </div>
          </div>
        )
      case 'resultsOverTime':
        return (
          <div className="panel dash-grid-panel dash-chart-panel">
            <div className="dash-panel-hd">
              <h3 className="panel-h3-inline">Results over time</h3>
              <div className="chip-row dash-range-controls">
                {([7, 30, 90] as const).map((d) => (
                  <button
                    key={d}
                    type="button"
                    className={`chip${timeWindow === d && !customRangeOpen ? ' on' : ''}`}
                    onClick={() => {
                      setTimeWindow(d)
                      setCustomRangeOpen(false)
                      setCustomRangeError(null)
                    }}
                  >
                    {d}d
                  </button>
                ))}
                <button
                  type="button"
                  className={`chip${customRangeOpen ? ' on' : ''}`}
                  onClick={() => setCustomRangeOpen(true)}
                  aria-expanded={customRangeOpen}
                >
                  Custom…
                </button>
                {customRangeOpen ? (
                  <>
                    <label className="dash-range-field">
                      <span>Start</span>
                      <input
                        type="date"
                        value={customRangeStart}
                        onChange={(event) => {
                          const value = event.target.value
                          setCustomRangeStart(value)
                          applyCustomRange(value, customRangeEnd)
                        }}
                      />
                    </label>
                    <label className="dash-range-field">
                      <span>End</span>
                      <input
                        type="date"
                        min={customRangeStart || undefined}
                        value={customRangeEnd}
                        onChange={(event) => {
                          const value = event.target.value
                          setCustomRangeEnd(value)
                          applyCustomRange(customRangeStart, value)
                        }}
                      />
                    </label>
                    {customRangeError ? (
                      <span className="dash-range-error" role="alert">{customRangeError}</span>
                    ) : null}
                  </>
                ) : null}
              </div>
            </div>
            <div className="dash-chart-body">
              <svg
                viewBox={`0 0 ${chartW} ${chartH}`}
                preserveAspectRatio="none"
                className="dash-line-chart"
                style={{ aspectRatio: `${chartW} / ${chartH}` }}
                role="img"
                aria-label={resultsOverTimeAriaLabel}
              >
                {[10, 55, 100, 145].map((y) => (
                  <line key={y} x1={chartPadL} y1={y} x2={chartW} y2={y} stroke="var(--border)" strokeWidth="1" />
                ))}
                {[1, 0.67, 0.33, 0].map((frac, i) => (
                  <text key={`yt-${i}`} x={30} y={14 + i * 45} textAnchor="end" className="dash-chart-axis">
                    {Math.round(chartMax * frac)}
                  </text>
                ))}
                {passedLine ? <polyline points={passedLine} fill="none" stroke="var(--pass)" strokeWidth="2" strokeLinejoin="round" /> : null}
                {failedLine ? <polyline points={failedLine} fill="none" stroke="var(--fail)" strokeWidth="2" strokeLinejoin="round" /> : null}
                {blockedLine ? <polyline points={blockedLine} fill="none" stroke="var(--block)" strokeWidth="2" strokeLinejoin="round" /> : null}
                {skippedLine ? <polyline points={skippedLine} fill="none" stroke="var(--skip)" strokeWidth="2" strokeLinejoin="round" /> : null}
                {timeSeriesTooltip ? (
                  <line
                    x1={timeSeriesTooltip.guideX}
                    y1={10}
                    x2={timeSeriesTooltip.guideX}
                    y2={145}
                    stroke="var(--text3)"
                    strokeWidth="1"
                    strokeDasharray="3 3"
                    pointerEvents="none"
                  />
                ) : null}
                <rect
                  x={chartPadL}
                  y={0}
                  width={chartW - chartPadL}
                  height={chartH}
                  fill="transparent"
                  onMouseMove={showTimeSeriesTooltip}
                  onMouseLeave={scheduleTimeSeriesTooltipClose}
                  aria-hidden="true"
                />
              </svg>
              <div className="dash-chart-legend">
                <span><span className="dash-legend-line dash-legend-pass" />Passed (cumulative)</span>
                <span><span className="dash-legend-line dash-legend-fail" />Failed (cumulative)</span>
                <span><span className="dash-legend-line dash-legend-block" />Blocked (cumulative)</span>
                <span><span className="dash-legend-line dash-legend-skip" />Skipped (cumulative)</span>
                {!kpis.hasExecutionHistory ? <span>Snapshot — no dated execution history</span> : null}
              </div>
            </div>
          </div>
        )
      case 'assignees':
        return (
          <div className="panel dash-grid-panel">
            <h3 className="panel-h3">Results by assignee</h3>
            <div className="dash-assignee-block dash-panel-scroll">
              {assigneeBars.length === 0 ? <div className="dash-empty-inline">No executed cases with assignees yet.</div> : assigneeBars.map((bar) => (
                <div key={bar.name}>
                  <div className="dash-assignee-hd">
                    <span className="dash-assignee-name">{displayAssigneeName(bar.name)}</span>
                    <span className="dash-assignee-total">{bar.total}</span>
                  </div>
                  <div
                    className="dash-assignee-bar"
                    onMouseEnter={(event) =>
                      showRunBarTooltip(
                        event,
                        {
                          passed: bar.passed,
                          failed: bar.failed,
                          blocked: bar.blocked,
                          skipped: bar.skipped,
                          notRun: 0,
                          total: bar.total,
                        },
                        false,
                      )
                    }
                    onMouseLeave={scheduleRunBarTooltipClose}
                  >
                    <RunResultBar
                      passed={bar.passed}
                      failed={bar.failed}
                      blocked={bar.blocked}
                      skipped={bar.skipped}
                      notRun={0}
                      total={bar.total}
                    />
                  </div>
                </div>
              ))}
            </div>
          </div>
        )
      case 'openRunsPanel':
        return (
          <div className="panel dash-grid-panel">
            <div className="dash-list-hd">
              <h3>Active test runs</h3>
              <Link href={projectHref('testruns')} className="dash-list-link">See all {kpis.openRunCount} →</Link>
            </div>
            <div className="dash-panel-scroll">
              {openRuns.length === 0 ? <div className="dash-empty-inline panel-body-pad">No active runs</div> : openRuns.map((run) => (
                <Link key={run.runId} href={testRunPath(activeProject.key, run.runKey)} className="screen-row dash-open-run">
                  <span className="dash-run-id">{formatRunId(run.runKey)}</span>
                  <div className="dash-run-body"><div className="dash-run-title">{run.name}</div><div className="dash-run-meta">{run.meta}</div></div>
                  <div className="dash-avatar" style={{ background: avatarColor(run.assignee) }} title={displayAssigneeName(run.assignee)}>{avatarInitials(run.assignee)}</div>
                  <div
                    className="dash-run-bar"
                    onMouseEnter={(event) =>
                      showRunBarTooltip(
                        event,
                        {
                          passed: run.pass,
                          failed: run.fail,
                          blocked: run.blocked,
                          skipped: run.skipped,
                          notRun: run.notRun,
                          total: run.total,
                        },
                        true,
                      )
                    }
                    onMouseLeave={scheduleRunBarTooltipClose}
                  >
                    <RunResultBar
                      passed={run.pass}
                      failed={run.fail}
                      blocked={run.blocked}
                      skipped={run.skipped}
                      notRun={run.notRun}
                      total={run.total}
                    />
                  </div>
                  <span className="dash-run-frac">{run.executed}/{run.total}</span>
                </Link>
              ))}
            </div>
          </div>
        )
      case 'milestones':
        // VF-32 — hidden for MVP; id kept so persisted layouts still parse.
        return null
      case 'needsAttention':
        return (
          <div className="panel dash-grid-panel">
            <div className="dash-list-hd">
              <h3>Needs attention</h3>
              {attentionCount > 0 ? <span className="dash-att-count">{attentionCount} unlinked</span> : null}
              <Link href={projectHref('testruns')} className="dash-list-link">
                {attentionCount > ATTENTION_CAP ? `View all ${attentionCount} →` : 'Open runs →'}
              </Link>
            </div>
            <div className="dash-panel-scroll">
              {unlinkedFailures.length === 0 ? (
                <div className="dash-empty-inline panel-body-pad">
                  {attentionCount > 0
                    ? 'No unlinked failure details are loaded locally.'
                    : 'No unlinked failures — nice work.'}
                </div>
              ) : visibleAttention.map((item) => (
                <Link
                  key={item.key}
                  href={item.caseKey
                    ? testRunCasePath(activeProject.key, item.runKey, item.caseKey)
                    : testRunPath(activeProject.key, item.runKey)}
                  className="screen-row dash-att-row"
                >
                  <div className={`att-item-stripe ${PRIORITY_STRIPE[item.priority]}`} />
                  <div className="dash-run-body">
                    <div className="dash-run-title">{item.title}</div>
                    <div className="dash-run-meta">
                      <span className={`pri ${PRI_MAP[PRIORITY_TO_LEGACY[item.priority]]}`}>{item.priority}</span>
                      {' · '}{item.runName}
                      {item.testedBy ? ` · ${displayAssigneeName(item.testedBy)}` : ''}
                      {item.testedAt ? ` · ${formatRelativeTime(item.testedAt)}` : ''}
                    </div>
                  </div>
                  <span className="dash-att-tag"><i className="ti ti-link-off" style={{ fontSize: 10 }} /> Failed, no defect linked</span>
                </Link>
              ))}
            </div>
          </div>
        )
    }
  }

  function renderFixedDashboard() {
    return (
      <div className="dash-default-layout" data-testid="dashboard-default-layout">
        <div className="dash-kpi-strip">{renderCard('kpiStrip')}</div>
        <div className="dash-charts-grid">
          {(['completion', 'resultsOverTime', 'assignees'] as const).map((id) => (
            <div key={id} className="dash-default-panel">{renderCard(id)}</div>
          ))}
        </div>
        <div className="dash-lists-grid dash-lists-grid-2">
          {(['openRunsPanel', 'needsAttention'] as const).map((id) => (
            <div key={id} className="dash-default-panel">{renderCard(id)}</div>
          ))}
        </div>
      </div>
    )
  }

  return (
    <div className="view">
      <FreshTopbar
        breadcrumbs={[{ label: 'Dashboard' }]}
        subtitle={activeProject?.name ?? 'Project'}
        searchPlaceholder="Search everything…"
        actions={
          <>
            <button
              type="button"
              className={`btn btn-neutral${customising ? ' btn-p' : ''}`}
              title={`Show, hide, move, or resize dashboard cards — saved for ${currentActor?.name ?? 'the current actor'}`}
              onClick={() => setCustomising((v) => !v)}
              disabled={dashboardLayoutSaving}
            >
              <i className={`ti ${customising ? 'ti-check' : 'ti-adjustments'}`} style={{ fontSize: 12 }} />{' '}
              {dashboardLayoutSaving ? 'Saving…' : customising ? 'Done' : 'Customise'}
            </button>
            <button type="button" className="btn btn-neutral" onClick={() => setExportOpen(true)}>
              <i className="ti ti-download" style={{ fontSize: 12 }} /> Export
            </button>
          </>
        }
      />
      <div className="dash-wrap">
        {customising ? (
          <div className="dash-customise-note">
            Customising dashboard for <strong>{currentActor?.name ?? 'current actor'}</strong> — drag cards by the
            handle, resize from the lower-right corner, or use the eye to remove one. Saved for you on this project.
            {dashboardLayoutSaving ? ' Saving…' : null}
            <div className="dash-customise-actions">
              <div className="dash-picker-wrap">
                <button
                  type="button"
                  className="btn dash-toolbar-btn"
                  aria-haspopup="menu"
                  aria-expanded={presetMenuOpen}
                  onClick={() => {
                    setPresetMenuOpen((open) => !open)
                    setWidgetMenuOpen(false)
                  }}
                >
                  <i className="ti ti-layout-grid" /> Presets
                </button>
                {presetMenuOpen ? (
                  <div className="dash-picker-menu dash-preset-menu" role="menu">
                    <button type="button" role="menuitem" className="dash-picker-primary" onClick={saveCurrentPreset}>
                      <i className="ti ti-plus" /> Save current layout as preset…
                    </button>
                    <div className="dash-picker-divider" />
                    {presetsLoading ? <div className="dash-picker-empty">Loading presets…</div> : null}
                    {!presetsLoading && presets.length === 0 ? (
                      <div className="dash-picker-empty">No saved presets for this project.</div>
                    ) : null}
                    {presets.map((preset) => (
                      <div key={preset.id} className="dash-preset-row">
                        <button
                          type="button"
                          role="menuitem"
                          className="dash-preset-apply"
                          onClick={() => applySavedPreset(preset)}
                        >
                          {preset.name}
                        </button>
                        <button
                          type="button"
                          className="dash-preset-icon"
                          title={`Rename ${preset.name}`}
                          aria-label={`Rename ${preset.name}`}
                          onClick={() => renameSavedPreset(preset)}
                        >
                          <i className="ti ti-pencil" />
                        </button>
                        <button
                          type="button"
                          className="dash-preset-icon dash-preset-delete"
                          title={`Delete ${preset.name}`}
                          aria-label={`Delete ${preset.name}`}
                          onClick={() => deleteSavedPreset(preset)}
                        >
                          <i className="ti ti-trash" />
                        </button>
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
              {renderableHiddenCount > 0 ? (
                <div className="dash-picker-wrap">
                  <button
                    type="button"
                    className="btn dash-toolbar-btn"
                    aria-haspopup="menu"
                    aria-expanded={widgetMenuOpen}
                    onClick={() => {
                      setWidgetMenuOpen((open) => !open)
                      setPresetMenuOpen(false)
                    }}
                  >
                    <i className="ti ti-plus" /> Add widget
                    <span className="dash-hidden-count">{renderableHiddenCount}</span>
                  </button>
                  {widgetMenuOpen ? (
                    <div className="dash-picker-menu" role="menu">
                      <div className="dash-picker-heading">
                        {renderableHiddenCount} hidden {renderableHiddenCount === 1 ? 'widget' : 'widgets'}
                      </div>
                      {RENDERABLE_DASH_CARDS.filter((id) => hiddenCards.has(id)).map((id) => (
                        <button
                          key={id}
                          type="button"
                          role="menuitem"
                          className="dash-widget-option"
                          onClick={() => addWidget(id)}
                        >
                          <i className="ti ti-plus" /> {DASH_CARD_LABELS[id]}
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : null}
              <button
                type="button"
                className="btn dash-toolbar-btn"
                onClick={() => persistLayout(Object.values(DASH_GRID_DEFAULTS), new Set())}
              >
                Reset to default
              </button>
            </div>
            {presetError ? <span className="dash-preset-error" role="status">{presetError}</span> : null}
          </div>
        ) : null}
        {summaryLoading || summaryError ? (
          <div
            className={`dash-summary-state${summaryError ? ' dash-summary-error' : ''}`}
            role={summaryError ? 'status' : undefined}
          >
            {summaryLoading
              ? 'Loading live dashboard summary…'
              : 'Local estimate — live dashboard summary is unavailable.'}
          </div>
        ) : null}
        <div
          ref={containerRef}
          className="dash-grid-container"
          data-testid={showFixedDefault ? undefined : 'dashboard-custom-grid'}
        >
          {showFixedDefault ? (
            renderFixedDashboard()
          ) : gridMounted ? (
            <GridLayout
              width={gridWidth}
              layout={gridLayout.filter((item) => !hiddenCards.has(item.i as DashCardId))}
              gridConfig={{ cols: 12, rowHeight: 44, margin: [10, 10], containerPadding: [0, 0] }}
              dragConfig={{ enabled: customising, handle: '.dash-drag-handle' }}
              resizeConfig={{ enabled: customising, handles: ['se'] }}
              onDragStop={(layout) => persistVisibleLayout(layout)}
              onResizeStop={(layout) => persistVisibleLayout(layout)}
            >
              {RENDERABLE_DASH_CARDS.filter((id) => !hiddenCards.has(id)).map((id) => (
                <div key={id} className="dash-grid-item dash-card-wrap">
                  {cardControls(id)}
                  {renderCard(id)}
                </div>
              ))}
            </GridLayout>
          ) : null}
        </div>
      </div>
      {runBarTooltip ? (
        <div
          className={`pl-run-bar-popup dash-run-bar-popup${runBarTooltip.showNotRun ? '' : ' dash-run-tooltip-no-notrun'}`}
          style={{
            position: 'fixed',
            top: runBarTooltip.y,
            left: runBarTooltip.x,
            zIndex: 300,
          }}
          onMouseEnter={() => {
            if (runBarHideTimer.current) clearTimeout(runBarHideTimer.current)
          }}
          onMouseLeave={scheduleRunBarTooltipClose}
        >
          <RunStatusInfographic
            pass={runBarTooltip.passed}
            fail={runBarTooltip.failed}
            blocked={runBarTooltip.blocked}
            skipped={runBarTooltip.skipped}
            notrun={runBarTooltip.showNotRun ? runBarTooltip.notRun : 0}
            size={92}
            compact
            interactive
            showCompleteLabel
          />
        </div>
      ) : null}
      {timeSeriesTooltip ? (
        <div
          className="pl-run-bar-popup dash-time-series-popup"
          style={{
            position: 'fixed',
            top: timeSeriesTooltip.y,
            left: timeSeriesTooltip.x,
            zIndex: 300,
          }}
          onMouseEnter={() => {
            if (timeSeriesHideTimer.current) clearTimeout(timeSeriesHideTimer.current)
          }}
          onMouseLeave={scheduleTimeSeriesTooltipClose}
        >
          <div className="dash-time-series-date">
            {formatChartDate(timeSeriesTooltip.point.at)}
          </div>
          <RunStatusInfographic
            pass={timeSeriesTooltip.point.passed}
            fail={timeSeriesTooltip.point.failed}
            blocked={timeSeriesTooltip.point.blocked}
            skipped={timeSeriesTooltip.point.skipped}
            notrun={0}
            size={92}
            compact
            interactive
            showCompleteLabel
          />
        </div>
      ) : null}
      <ExportDrawer open={exportOpen} onClose={() => setExportOpen(false)} context={exportContext} />
      <PromptDialog
        open={presetPrompt != null}
        title={presetPrompt?.title ?? ''}
        label="Preset name"
        initialValue={presetPrompt?.initialValue ?? ''}
        onConfirm={(name) => presetPrompt?.onConfirm(name)}
        onCancel={() => setPresetPrompt(null)}
      />
      <ConfirmDialog
        open={deletePreset != null}
        title="Delete dashboard preset"
        message={`Delete dashboard preset "${deletePreset?.name ?? ''}"?`}
        confirmLabel="Delete preset"
        severity="danger"
        onConfirm={() => {
          if (deletePreset) void confirmDeleteSavedPreset(deletePreset)
          setDeletePreset(null)
        }}
        onCancel={() => setDeletePreset(null)}
      />
    </div>
  )
}
