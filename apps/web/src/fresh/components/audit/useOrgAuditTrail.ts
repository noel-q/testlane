'use client'

/**
 * useOrgAuditTrail (WI-26): the admin org Audit Trail's fetch, paging, filters
 * and URL. A sibling of `useAuditTrail`, which is tied to the active project
 * (its `projectMismatch` guard and project-switch reset): the admin page has no
 * project segment, so neither may run here. It shares that hook's date presets
 * and URL helpers, and pages like it (WI-115: useKeysetPages, one page at a
 * time, the total from page 1). Rows live in this hook's state only: never in
 * FreshProvider or localStorage.
 *
 * URL: `area=` (the four NEW-12 areas or `org`), `project=`, `actor=`,
 * `range=24h|7d|30d` or `from=`/`to=` (UTC days), `signins=1` (the Sign-ins
 * chip; sign-ins are hidden by default), `entity=<type>:<id>`. Read
 * once on mount; written with router.replace.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import {
  fetchOrgAuditActors,
  fetchOrgAuditLog,
  type AuditActorOption,
  type AuditFilterParams,
  type RealAuditEntry,
} from '@/lib/testlane/audit-client'
import { TestlaneApiError } from '@/lib/testlane/project-client'
import { useKeysetPages } from '../../hooks/useKeysetPages'
import {
  AUDIT_AREAS,
  AUDIT_URL_ID_RE,
  dateRangeBounds,
  parseAuditDateRange,
  parseAuditEntity,
  writeAuditDateRange,
  type AuditArea,
  type AuditCursor,
  type AuditDateRange,
  type AuditSelectedEntity,
} from './useAuditTrail'

const ORG_AUDIT_AREAS: AuditArea[] = [...AUDIT_AREAS, 'org']

interface OrgAuditUrlState {
  area: AuditArea | null
  /** The Project filter; '' is any project. */
  projectId: string
  actorId: string
  dateRange: AuditDateRange
  /** The Sign-ins chip: sign-in events are left out unless it is on. */
  signIns: boolean
  selected: AuditSelectedEntity | null
}

function parseOrgUrl(params: URLSearchParams): OrgAuditUrlState {
  const areaParam = params.get('area')
  const projectParam = params.get('project') ?? ''
  const actorParam = params.get('actor') ?? ''
  return {
    area: ORG_AUDIT_AREAS.includes(areaParam as AuditArea) ? (areaParam as AuditArea) : null,
    projectId: AUDIT_URL_ID_RE.test(projectParam) ? projectParam : '',
    actorId: AUDIT_URL_ID_RE.test(actorParam) ? actorParam : '',
    dateRange: parseAuditDateRange(params),
    signIns: params.get('signins') === '1',
    selected: parseAuditEntity(params),
  }
}

function writeOrgUrl(state: OrgAuditUrlState): string {
  const params = new URLSearchParams()
  if (state.area) params.set('area', state.area)
  if (state.projectId) params.set('project', state.projectId)
  if (state.actorId) params.set('actor', state.actorId)
  writeAuditDateRange(params, state.dateRange)
  if (state.signIns) params.set('signins', '1')
  if (state.selected) params.set('entity', `${state.selected.type}:${state.selected.id}`)
  return params.toString()
}

function orgAuditErrorMessage(err: unknown): string {
  if (err instanceof TestlaneApiError && err.code === 'INSUFFICIENT_PERMISSIONS') {
    return "You don't have permission to view the organisation's Audit Trail."
  }
  return "The Audit Trail couldn't be loaded. Try again."
}

export function useOrgAuditTrail() {
  const pathname = usePathname()
  const router = useRouter()
  const searchParams = useSearchParams()
  const searchRef = useRef(searchParams)
  searchRef.current = searchParams

  const [state, setState] = useState<OrgAuditUrlState>({
    area: null,
    projectId: '',
    actorId: '',
    dateRange: { preset: 'any' },
    signIns: false,
    selected: null,
  })
  /** The URL has been read (once, on mount); fetches wait for it. */
  const [ready, setReady] = useState(false)
  const [rows, setRows] = useState<RealAuditEntry[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [actors, setActors] = useState<AuditActorOption[]>([])

  useEffect(() => {
    setState(parseOrgUrl(new URLSearchParams(searchRef.current.toString())))
    setReady(true)
  }, [])

  const { area, projectId, actorId, dateRange, signIns, selected } = state
  const { from, to } = useMemo(() => dateRangeBounds(dateRange), [dateRange])
  const filters = useMemo<AuditFilterParams>(
    () => ({ area: area ?? undefined, actorId: actorId || undefined, from, to, includeSignIns: signIns || undefined }),
    [area, actorId, from, to, signIns],
  )

  // Write the URL (replace, never push).
  useEffect(() => {
    if (!ready) return
    const next = writeOrgUrl(state)
    if (next === searchRef.current.toString()) return
    router.replace(next ? `${pathname}?${next}` : pathname, { scroll: false })
  }, [ready, state, pathname, router])

  // Page state: back to page 1 (in the same render) when a filter changes.
  const pager = useKeysetPages<AuditCursor>(JSON.stringify([projectId, filters]))
  const { cursor, pageSize, includeTotal, fetchKey, applyPage } = pager

  // The current page whenever a filter, the page or the size changes; it replaces the rows, and
  // page 1 also asks for the total. `cancelled` drops a response a newer request overtook.
  useEffect(() => {
    if (!ready) return
    let cancelled = false
    setError(null)
    setLoading(true)
    fetchOrgAuditLog(pageSize, cursor?.createdAt, cursor?.id, filters, projectId || undefined, includeTotal)
      .then((page) => {
        if (cancelled) return
        setRows(page.entries)
        applyPage(page.entries.length, includeTotal ? { total: page.total ?? null, totalCapped: page.totalCapped } : undefined)
      })
      .catch((err) => {
        console.error('[testlane] Failed to load the org Audit Trail:', err)
        if (cancelled) return
        setRows([])
        setError(orgAuditErrorMessage(err))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
    // fetchKey covers the filters, page, size and cursor.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, fetchKey])

  // Actor picker: once.
  useEffect(() => {
    if (!ready) return
    let cancelled = false
    fetchOrgAuditActors()
      .then((list) => {
        if (!cancelled) setActors(list)
      })
      .catch((err) => {
        console.error('[testlane] Failed to load org Audit Trail actors:', err)
        if (!cancelled) setActors([])
      })
    return () => {
      cancelled = true
    }
  }, [ready])

  const { goNext: pagerNext } = pager
  const goNext = useCallback(() => {
    const last = rows && rows.length > 0 ? rows[rows.length - 1]! : null
    if (last) pagerNext({ createdAt: last.createdAt, id: last.id })
  }, [rows, pagerNext])

  const setArea = useCallback((next: AuditArea | null) => {
    setState((prev) => (prev.area === next ? prev : { ...prev, area: next }))
  }, [])
  const setProjectId = useCallback((next: string) => {
    setState((prev) => (prev.projectId === next ? prev : { ...prev, projectId: next }))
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
    ready,
    area,
    projectId,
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
    setArea,
    setProjectId,
    setActorId,
    setDateRange,
    setSignIns,
    select,
  }
}
