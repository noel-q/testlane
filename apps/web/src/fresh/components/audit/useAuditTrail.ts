'use client'

/**
 * useAuditTrail (NEW-12): the Audit Trail's fetch, paging, server-side filters
 * and URL sync. Rows live in this hook's state only: never in FreshProvider or
 * localStorage (the ~5 MiB client cache ceiling; audit-client.ts header).
 *
 * URL: `?scope=mine`, `area=`, `actor=`, `range=24h|7d|30d` for a preset,
 * `from=`/`to=` (YYYY-MM-DD, UTC days) for Custom, `signins=1` (My history's
 * Sign-ins chip; sign-ins are hidden by default), `entity=<type>:<id>` for the
 * selected row. Read on mount and reset on a project switch, guarded by
 * `projectMismatch` as CasesScreen is; written with router.replace.
 *
 * Paging (WI-115): numbered pages like Test Cases through useKeysetPages, one page at a time (a page
 * replaces the rows), the total from page 1. Page and size are never in the URL; a filter, scope, project
 * or size change goes back to page 1.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { useFresh } from '../../data/FreshProvider'
import { useKeysetPages } from '../../hooks/useKeysetPages'
import {
  fetchAuditActors,
  fetchMyAuditLog,
  fetchRealAuditLog,
  type AuditActorOption,
  type AuditFilterParams,
  type RealAuditEntry,
} from '@/lib/testlane/audit-client'
import { TestlaneApiError } from '@/lib/testlane/project-client'

/** WI-115: Test Cases' sizes; the default page is 25 (was 100 a click). */
export const AUDIT_PAGE_SIZES = [10, 25, 50, 100] as const

/** A page's start: the previous page's last row. */
export interface AuditCursor {
  createdAt: string
  id: string
}

export type AuditScope = 'project' | 'mine'
export type AuditArea = NonNullable<AuditFilterParams['area']>
export const AUDIT_AREAS: AuditArea[] = ['cases', 'runs', 'plans', 'users']

export type AuditDatePreset = 'any' | '24h' | '7d' | '30d' | 'custom'

export interface AuditDateRange {
  preset: AuditDatePreset
  /** Custom: start UTC day, `YYYY-MM-DD`. */
  fromDay?: string
  /** Custom: end UTC day, `YYYY-MM-DD`. */
  toDay?: string
  /** Presets: the ISO lower bound, fixed when the preset was chosen. */
  fromIso?: string
}

export interface AuditSelectedEntity {
  type: string
  id: string
  /** The row's project; null for org-level rows on My history. */
  projectId: string | null
  /** The clicked event; null when the panel was opened from the URL. */
  highlightId: string | null
}

const PRESET_MS: Record<'24h' | '7d' | '30d', number> = {
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
  '30d': 30 * 24 * 60 * 60 * 1000,
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/

/** A preset's lower bound is fixed when it is chosen, so re-renders don't refetch. */
export function presetRange(preset: AuditDatePreset): AuditDateRange {
  if (preset === '24h' || preset === '7d' || preset === '30d') {
    return { preset, fromIso: new Date(Date.now() - PRESET_MS[preset]).toISOString() }
  }
  if (preset === 'custom') {
    const today = new Date().toISOString().slice(0, 10)
    return { preset, fromDay: today, toDay: today }
  }
  return { preset: 'any' }
}

/**
 * Request bounds. Custom days are UTC: `from` is the start of the first day and
 * `to` the end of the last (a date-only `to` would mean that day's midnight and
 * drop the day itself). Presets send `from` only: no upper bound, so "now" is in.
 */
export function dateRangeBounds(range: AuditDateRange): { from?: string; to?: string } {
  if (range.preset === 'custom') {
    const from = range.fromDay && DAY_RE.test(range.fromDay) ? `${range.fromDay}T00:00:00.000Z` : undefined
    const to = range.toDay && DAY_RE.test(range.toDay) ? `${range.toDay}T23:59:59.999Z` : undefined
    if (from && to && from > to) return { from, to: undefined }
    return { from, to }
  }
  if (range.preset === 'any') return {}
  return { from: range.fromIso }
}

interface AuditUrlState {
  scope: AuditScope
  area: AuditArea | null
  actorId: string
  dateRange: AuditDateRange
  /** My history's Sign-ins chip (sign-ins are hidden by default); unused on This project. */
  signIns: boolean
  selected: AuditSelectedEntity | null
}

const DEFAULT_STATE: AuditUrlState = {
  scope: 'project',
  area: null,
  actorId: '',
  dateRange: { preset: 'any' },
  signIns: false,
  selected: null,
}

/** A 26-character id in a URL param (`actor=`, and the admin page's `project=`). */
export const AUDIT_URL_ID_RE = /^[0-9A-Za-z]{26}$/

/** `range=24h|7d|30d` (a preset) or `from=`/`to=` (Custom UTC days): shared by both Audit Trail URLs. */
export function parseAuditDateRange(params: URLSearchParams): AuditDateRange {
  const range = params.get('range')
  const fromDay = params.get('from') ?? ''
  const toDay = params.get('to') ?? ''
  if (range === '24h' || range === '7d' || range === '30d') return presetRange(range)
  if (DAY_RE.test(fromDay) || DAY_RE.test(toDay)) {
    return { preset: 'custom', fromDay: DAY_RE.test(fromDay) ? fromDay : '', toDay: DAY_RE.test(toDay) ? toDay : '' }
  }
  return { preset: 'any' }
}

export function writeAuditDateRange(params: URLSearchParams, dateRange: AuditDateRange) {
  if (dateRange.preset === '24h' || dateRange.preset === '7d' || dateRange.preset === '30d') params.set('range', dateRange.preset)
  if (dateRange.preset === 'custom') {
    if (dateRange.fromDay) params.set('from', dateRange.fromDay)
    if (dateRange.toDay) params.set('to', dateRange.toDay)
  }
}

/** `entity=<type>:<id>`, the selected row; its project and event are unknown until the rows load. */
export function parseAuditEntity(params: URLSearchParams): AuditSelectedEntity | null {
  const entityParam = params.get('entity') ?? ''
  const sep = entityParam.indexOf(':')
  return sep > 0 && sep < entityParam.length - 1
    ? { type: entityParam.slice(0, sep), id: entityParam.slice(sep + 1), projectId: null, highlightId: null }
    : null
}

function parseUrl(params: URLSearchParams): AuditUrlState {
  const scope: AuditScope = params.get('scope') === 'mine' ? 'mine' : 'project'
  const areaParam = params.get('area')
  const area = AUDIT_AREAS.includes(areaParam as AuditArea) ? (areaParam as AuditArea) : null
  const actorParam = params.get('actor') ?? ''
  const actorId = scope === 'project' && AUDIT_URL_ID_RE.test(actorParam) ? actorParam : ''
  const signIns = scope === 'mine' && params.get('signins') === '1'
  return { scope, area, actorId, dateRange: parseAuditDateRange(params), signIns, selected: parseAuditEntity(params) }
}

function writeUrl(state: AuditUrlState): string {
  const params = new URLSearchParams()
  if (state.scope === 'mine') params.set('scope', 'mine')
  if (state.area) params.set('area', state.area)
  if (state.scope === 'project' && state.actorId) params.set('actor', state.actorId)
  writeAuditDateRange(params, state.dateRange)
  if (state.scope === 'mine' && state.signIns) params.set('signins', '1')
  if (state.selected) params.set('entity', `${state.selected.type}:${state.selected.id}`)
  return params.toString()
}

export function auditErrorMessage(err: unknown): string {
  if (err instanceof TestlaneApiError && err.code === 'INSUFFICIENT_PERMISSIONS') {
    return "You don't have permission to view this project's Audit Trail."
  }
  return "The Audit Trail couldn't be loaded. Try again."
}

export function useAuditTrail() {
  const { activeProject } = useFresh()
  const isReal = activeProject.source === 'real'
  const pathname = usePathname()
  const router = useRouter()
  const searchParams = useSearchParams()
  const searchRef = useRef(searchParams)
  searchRef.current = searchParams
  const urlProjectKey = pathname.split('/').filter(Boolean)[0]?.toUpperCase() ?? ''
  const projectMismatch = !!urlProjectKey && urlProjectKey !== activeProject.key.toUpperCase()

  const [state, setState] = useState<AuditUrlState>(DEFAULT_STATE)
  /** The project whose URL state has been read (mount) or reset (switch); fetches wait for it. */
  const [readyFor, setReadyFor] = useState<string | null>(null)
  const [rows, setRows] = useState<RealAuditEntry[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [actors, setActors] = useState<AuditActorOption[]>([])

  // Read the URL once per project: on mount, then a project switch resets everything.
  const readyForRef = useRef<string | null>(null)
  // The project the actors were last loaded for (once per project).
  const actorsKeyRef = useRef<string | null>(null)
  useEffect(() => {
    if (projectMismatch || readyForRef.current === activeProject.id) return
    const firstRead = readyForRef.current === null
    readyForRef.current = activeProject.id
    setState(firstRead ? parseUrl(new URLSearchParams(searchRef.current.toString())) : DEFAULT_STATE)
    actorsKeyRef.current = null
    setRows(null)
    setError(null)
    setActors([])
    setReadyFor(activeProject.id)
  }, [activeProject.id, projectMismatch])

  const ready = readyFor === activeProject.id && !projectMismatch
  const { scope, area, actorId, dateRange, signIns, selected } = state
  const { from, to } = useMemo(() => dateRangeBounds(dateRange), [dateRange])
  const filters = useMemo<AuditFilterParams>(
    () => ({
      area: area ?? undefined,
      actorId: scope === 'project' && actorId ? actorId : undefined,
      from,
      to,
      includeSignIns: scope === 'mine' && signIns ? true : undefined,
    }),
    [area, actorId, scope, from, to, signIns],
  )

  // Write the URL (replace, never push).
  useEffect(() => {
    if (!ready) return
    const next = writeUrl(state)
    if (next === searchRef.current.toString()) return
    router.replace(next ? `${pathname}?${next}` : pathname, { scroll: false })
  }, [ready, state, pathname, router])

  // Page state: back to page 1 (in the same render) when the project, scope or a filter changes. Keyed on
  // `readyFor`, not the active project: a switch's brief flip back to the old project must not reset the
  // page and refetch the old project's page 1.
  const pager = useKeysetPages<AuditCursor>(JSON.stringify([readyFor, scope, filters]))
  const { cursor, pageSize, includeTotal, fetchKey, applyPage } = pager

  // The current page whenever the project, scope, a filter, the page or the size changes. A page
  // replaces the rows; page 1 also asks for the total.
  useEffect(() => {
    if (!ready || !isReal) return
    let cancelled = false
    setError(null)
    setLoading(true)
    const loader =
      scope === 'mine'
        ? fetchMyAuditLog(pageSize, cursor?.createdAt, cursor?.id, filters, includeTotal)
        : fetchRealAuditLog(activeProject.id, pageSize, cursor?.createdAt, cursor?.id, filters, includeTotal)
    loader
      .then((page) => {
        if (cancelled) return
        setRows(page.entries)
        applyPage(page.entries.length, includeTotal ? { total: page.total ?? null, totalCapped: page.totalCapped } : undefined)
      })
      .catch((err) => {
        console.error('[testlane] Failed to load the Audit Trail:', err)
        if (cancelled) return
        setRows([])
        setError(auditErrorMessage(err))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [ready, isReal, activeProject.id, scope, filters, fetchKey, cursor, pageSize, includeTotal, applyPage])

  // Actor picker: once per project, again when the scope returns to This project.
  useEffect(() => {
    if (!ready || !isReal) return
    if (scope !== 'project') {
      actorsKeyRef.current = null
      return
    }
    if (actorsKeyRef.current === activeProject.id) return
    let cancelled = false
    fetchAuditActors(activeProject.id)
      .then((list) => {
        if (cancelled) return
        actorsKeyRef.current = activeProject.id
        setActors(list)
      })
      .catch((err) => {
        console.error('[testlane] Failed to load Audit Trail actors:', err)
        if (!cancelled) setActors([])
      })
    return () => {
      cancelled = true
    }
  }, [ready, isReal, activeProject.id, scope])

  const { goNext: pagerNext } = pager
  const goNext = useCallback(() => {
    const last = rows && rows.length > 0 ? rows[rows.length - 1]! : null
    if (last) pagerNext({ createdAt: last.createdAt, id: last.id })
  }, [rows, pagerNext])

  const setScope = useCallback((next: AuditScope) => {
    setState((prev) => (prev.scope === next ? prev : { ...prev, scope: next, actorId: '', signIns: false, selected: null }))
  }, [])
  const setArea = useCallback((next: AuditArea | null) => {
    setState((prev) => (prev.area === next ? prev : { ...prev, area: next }))
  }, [])
  const setActorId = useCallback((next: string) => {
    setState((prev) => (prev.actorId === next ? prev : { ...prev, actorId: next }))
  }, [])
  const setDateRange = useCallback((next: AuditDateRange) => {
    setState((prev) => ({ ...prev, dateRange: next }))
  }, [])
  const setSignIns = useCallback((next: boolean) => {
    setState((prev) => (prev.signIns === next ? prev : { ...prev, signIns: next }))
  }, [])
  const select = useCallback((next: AuditSelectedEntity | null) => {
    setState((prev) => ({ ...prev, selected: next }))
  }, [])

  return {
    isReal,
    ready,
    scope,
    area,
    actorId,
    dateRange,
    signIns,
    filters,
    selected,
    rows,
    error,
    loading,
    page: pager.page,
    pageSize,
    total: pager.total,
    totalCapped: pager.totalCapped,
    hasNext: pager.hasNext,
    goNext,
    goPrev: pager.goPrev,
    setPageSize: pager.setPageSize,
    actors,
    setScope,
    setArea,
    setActorId,
    setDateRange,
    setSignIns,
    select,
  }
}
