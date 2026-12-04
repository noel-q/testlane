'use client'

/**
 * WI-133 (Reports half): the Reports screen's server reads, held in component state (never the FreshProvider reducer
 * or `testlane-demo-v2`). Each answer is kept with the request it answers (project, scope, range, open saved report),
 * and only an answer for the current request is ever returned, so switching project or scope never shows the last
 * request's numbers, and a late answer for an older request is dropped.
 */

import { useCallback, useEffect, useState } from 'react'
import {
  fetchRealReportDrillDown,
  fetchRealReportSummary,
  type RealReportDrillDownFilter,
  type RealReportDrillDownRow,
  type RealReportScope,
  type RealReportSummary,
} from '@/lib/testlane/report-summary-client'

export const DRILL_DOWN_PAGE = 200

export interface ReportSummaryState {
  data: RealReportSummary | null
  loading: boolean
  error: unknown
  retry: () => void
}

/** `projectId` null (the demo project) fetches nothing. */
export function useReportSummary(
  projectId: string | null,
  scope: RealReportScope,
  openReportId: string | null,
): ReportSummaryState {
  const { scopeType, scopeId, rangeRuns } = scope
  const [nonce, setNonce] = useState(0)
  const key = projectId ? `${projectId}|${scopeType}|${scopeId ?? ''}|${rangeRuns}|${openReportId ?? ''}|${nonce}` : null
  const [result, setResult] = useState<{ key: string; data?: RealReportSummary; error?: unknown } | null>(null)

  useEffect(() => {
    if (!projectId || !key) return
    let cancelled = false
    fetchRealReportSummary(projectId, { scopeType, scopeId, rangeRuns })
      .then((data) => {
        if (!cancelled) setResult({ key, data })
      })
      .catch((error: unknown) => {
        if (!cancelled) setResult({ key, error: error ?? new Error('Request failed') })
      })
    return () => {
      cancelled = true
    }
    // `key` holds the project, scope, range, open report and retry count; the scope fields are in it.
  }, [key, projectId, scopeType, scopeId, rangeRuns])

  const current = result && result.key === key ? result : null
  const retry = useCallback(() => setNonce((n) => n + 1), [])
  return {
    data: current?.data ?? null,
    loading: !!key && !current,
    error: current?.error ?? null,
    retry,
  }
}

export interface ReportDrillDownState {
  rows: RealReportDrillDownRow[]
  total: number
  loading: boolean
  error: unknown
  hasMore: boolean
  loadMore: () => void
  /** Fetch the rows shown so far again (a defect was linked on one). */
  reload: () => void
}

/** The drill-down a page at a time; a new scope or filter starts again from row 0. `filter` null fetches nothing. */
export function useReportDrillDown(
  projectId: string | null,
  scope: RealReportScope,
  filter: RealReportDrillDownFilter | null,
): ReportDrillDownState {
  const { scopeType, scopeId, rangeRuns } = scope
  const filterKey = filter ? `${filter.runId ?? ''}|${filter.rootFolderId ?? ''}|${(filter.statuses ?? []).join(',')}` : null
  const baseKey = projectId && filterKey !== null ? `${projectId}|${scopeType}|${scopeId ?? ''}|${rangeRuns}|${filterKey}` : null
  // The number of rows wanted, a reload counter and an attempt counter (a retried page gets a new request key); all
  // reset with the base key.
  const [want, setWant] = useState<{ base: string | null; count: number; reload: number; attempt: number }>({
    base: null,
    count: DRILL_DOWN_PAGE,
    reload: 0,
    attempt: 0,
  })
  const mineWant = want.base === baseKey
  const count = mineWant ? want.count : DRILL_DOWN_PAGE
  const reloadCount = mineWant ? want.reload : 0
  const attempt = mineWant ? want.attempt : 0
  const [state, setState] = useState<{
    base: string
    reload: number
    rows: RealReportDrillDownRow[]
    total: number
    loadedFor: string
    error?: unknown
  } | null>(null)
  const requestKey = baseKey ? `${baseKey}|${count}|${reloadCount}|${attempt}` : null

  useEffect(() => {
    if (!projectId || !baseKey || !requestKey || !filter) return
    let cancelled = false
    // Load more fetches only the rows not yet loaded; a reload (a defect was linked) or a new filter fetches every
    // wanted row again from 0, a server page (at most 500) at a time, so nothing loaded is dropped.
    const same = state && state.base === baseKey && state.reload === reloadCount ? state : null
    const shown = state && state.base === baseKey ? state.rows : []
    const kept = same?.rows ?? []
    if (count - kept.length <= 0) {
      setState({ base: baseKey, reload: reloadCount, rows: kept, total: same?.total ?? 0, loadedFor: requestKey })
      return
    }
    void (async () => {
      const rows = [...kept]
      let total = same?.total ?? 0
      try {
        while (rows.length < count) {
          const limit = Math.min(500, count - rows.length)
          const page = await fetchRealReportDrillDown(projectId, { scopeType, scopeId, rangeRuns }, filter, { limit, offset: rows.length })
          if (cancelled) return
          rows.push(...page.rows)
          total = page.total
          if (page.rows.length < limit) break
        }
        setState({ base: baseKey, reload: reloadCount, rows, total, loadedFor: requestKey })
      } catch (error: unknown) {
        if (cancelled) return
        // A failed reload keeps the rows already shown; a failed page keeps what was loaded before it.
        const keep = same ? kept : shown
        setState({
          base: baseKey,
          reload: same ? reloadCount : (state?.reload ?? reloadCount),
          rows: keep,
          total: state && state.base === baseKey ? state.total : total,
          loadedFor: requestKey,
          error: error ?? new Error('Request failed'),
        })
      }
    })()
    return () => {
      cancelled = true
    }
    // The request key holds the project, scope, filter, wanted count, reload and attempt counters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestKey])

  const mine = state && state.base === baseKey ? state : null
  const loading = !!requestKey && mine?.loadedFor !== requestKey
  const rows = mine?.rows ?? []
  const total = mine?.total ?? 0
  return {
    rows,
    total,
    loading,
    error: mine?.loadedFor === requestKey ? (mine.error ?? null) : null,
    hasMore: !!mine && rows.length < total,
    // After a failed page this asks for the same rows again under a new attempt, so it really refetches.
    loadMore: () => {
      if (!baseKey || loading) return
      setWant({ base: baseKey, count: rows.length + DRILL_DOWN_PAGE, reload: reloadCount, attempt: attempt + 1 })
    },
    reload: () => {
      if (!baseKey) return
      setWant({ base: baseKey, count: Math.max(DRILL_DOWN_PAGE, rows.length), reload: reloadCount + 1, attempt: attempt + 1 })
    },
  }
}
