'use client'

import { useCallback, useEffect, useState } from 'react'

const STORAGE_KEY = 'testlane-ui-prefs-v1'

export type TableRowDensity = 'compact' | 'regular' | 'tall'
export type MyWorkView = 'table' | 'card'
export type CaseDetailTab =
  | 'details'
  | 'attachments'
  | 'defects'
  | 'requirements'
  | 'runs'
  | 'history'
  | 'activity'

export type RunCaseDetailTab = 'details' | 'comments' | 'defects' | 'requirements' | 'history'

export interface UiPreferences {
  openPanelAfterCreate: boolean
  openPanelAfterQuickCreate: boolean
  lastCaseDetailTab: CaseDetailTab
  lastCaseDetailTabByCaseId: Record<string, CaseDetailTab>
  lastRunCaseTab: RunCaseDetailTab
  lastRunCaseTabByCaseId: Record<string, RunCaseDetailTab>
  tableRowDensity: TableRowDensity
  linkedIssueColumns: Record<string, boolean>
  runTableColumnsByProject: Record<string, Record<string, boolean>>
  myWorkView: MyWorkView
  /** VF-26: the plan Overview's summary cards are shown (true) or folded away. */
  planSummaryExpanded: boolean
}

const DEFAULTS: UiPreferences = {
  openPanelAfterCreate: true,
  openPanelAfterQuickCreate: false,
  lastCaseDetailTab: 'details',
  lastCaseDetailTabByCaseId: {},
  lastRunCaseTab: 'details',
  lastRunCaseTabByCaseId: {},
  tableRowDensity: 'regular',
  linkedIssueColumns: {
    key: true,
    type: true,
    summary: true,
    status: true,
    priority: false,
    assignee: false,
    linkedAt: true,
    linkedBy: false,
  },
  runTableColumnsByProject: {},
  myWorkView: 'table',
  planSummaryExpanded: true,
}

const CASE_TABS: CaseDetailTab[] = [
  'details',
  'attachments',
  'defects',
  'requirements',
  'runs',
  'history',
  'activity',
]

const RUN_CASE_TABS: RunCaseDetailTab[] = [
  'details',
  'comments',
  'defects',
  'requirements',
  'history',
]

function isCaseTab(value: unknown): value is CaseDetailTab {
  return typeof value === 'string' && CASE_TABS.includes(value as CaseDetailTab)
}

function isRunCaseTab(value: unknown): value is RunCaseDetailTab {
  return typeof value === 'string' && RUN_CASE_TABS.includes(value as RunCaseDetailTab)
}

function isMyWorkView(value: unknown): value is MyWorkView {
  return value === 'table' || value === 'card'
}

export function readPrefs(userId: string): UiPreferences {
  if (typeof window === 'undefined') return DEFAULTS
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (!raw) return DEFAULTS
    const parsed = JSON.parse(raw) as Record<string, Partial<UiPreferences>>
    const slice = parsed[userId] ?? {}
    return {
      openPanelAfterCreate: slice.openPanelAfterCreate ?? DEFAULTS.openPanelAfterCreate,
      openPanelAfterQuickCreate:
        slice.openPanelAfterQuickCreate ?? DEFAULTS.openPanelAfterQuickCreate,
      lastCaseDetailTab: isCaseTab(slice.lastCaseDetailTab)
        ? slice.lastCaseDetailTab
        : DEFAULTS.lastCaseDetailTab,
      lastCaseDetailTabByCaseId:
        slice.lastCaseDetailTabByCaseId && typeof slice.lastCaseDetailTabByCaseId === 'object'
          ? slice.lastCaseDetailTabByCaseId
          : {},
      lastRunCaseTab: isRunCaseTab(slice.lastRunCaseTab)
        ? slice.lastRunCaseTab
        : DEFAULTS.lastRunCaseTab,
      lastRunCaseTabByCaseId:
        slice.lastRunCaseTabByCaseId && typeof slice.lastRunCaseTabByCaseId === 'object'
          ? slice.lastRunCaseTabByCaseId
          : {},
      tableRowDensity:
        slice.tableRowDensity === 'compact' ||
        slice.tableRowDensity === 'regular' ||
        slice.tableRowDensity === 'tall'
          ? slice.tableRowDensity
          : DEFAULTS.tableRowDensity,
      linkedIssueColumns: { ...DEFAULTS.linkedIssueColumns, ...(slice.linkedIssueColumns ?? {}) },
      runTableColumnsByProject:
        slice.runTableColumnsByProject && typeof slice.runTableColumnsByProject === 'object'
          ? slice.runTableColumnsByProject
          : {},
      myWorkView: isMyWorkView(slice.myWorkView) ? slice.myWorkView : DEFAULTS.myWorkView,
      planSummaryExpanded:
        typeof slice.planSummaryExpanded === 'boolean'
          ? slice.planSummaryExpanded
          : DEFAULTS.planSummaryExpanded,
    }
  } catch {
    return DEFAULTS
  }
}

export function writePrefs(userId: string, next: UiPreferences) {
  if (typeof window === 'undefined') return
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    const parsed = raw ? (JSON.parse(raw) as Record<string, UiPreferences>) : {}
    const byCase = { ...next.lastCaseDetailTabByCaseId }
    const ids = Object.keys(byCase)
    if (ids.length > 80) {
      for (const id of ids.slice(0, ids.length - 80)) delete byCase[id]
    }
    parsed[userId] = { ...next, lastCaseDetailTabByCaseId: byCase }
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(parsed))
  } catch {
    // ignore quota
  }
}

/** BUG-330: `userId` must be the signed-in user's id (`useSessionUser()`), never the demo actor's: one slice per person. */
export function useUiPreferences(userId: string | null | undefined) {
  const key = userId?.trim() || 'anonymous'
  const [prefs, setPrefs] = useState<UiPreferences>(DEFAULTS)

  useEffect(() => {
    setPrefs(readPrefs(key))
  }, [key])

  useEffect(() => {
    document.documentElement.dataset.rowDensity = prefs.tableRowDensity
  }, [prefs.tableRowDensity])

  const update = useCallback(
    (patch: Partial<UiPreferences>) => {
      setPrefs((prev) => {
        const next = { ...prev, ...patch }
        writePrefs(key, next)
        return next
      })
    },
    [key],
  )

  const rememberCaseTab = useCallback(
    (caseId: string, tab: CaseDetailTab) => {
      setPrefs((prev) => {
        const next = {
          ...prev,
          lastCaseDetailTab: tab,
          lastCaseDetailTabByCaseId: { ...prev.lastCaseDetailTabByCaseId, [caseId]: tab },
        }
        writePrefs(key, next)
        return next
      })
    },
    [key],
  )

  const rememberRunCaseTab = useCallback(
    (caseId: string, tab: RunCaseDetailTab) => {
      setPrefs((prev) => {
        const next = {
          ...prev,
          lastRunCaseTab: tab,
          lastRunCaseTabByCaseId: { ...prev.lastRunCaseTabByCaseId, [caseId]: tab },
        }
        writePrefs(key, next)
        return next
      })
    },
    [key],
  )

  return { prefs, update, rememberCaseTab, rememberRunCaseTab }
}
