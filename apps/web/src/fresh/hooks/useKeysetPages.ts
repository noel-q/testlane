'use client'

/**
 * useKeysetPages — WI-115 (Audit Trail: numbered pages like Test Cases) and WI-122 (admin lists page like
 * Test Cases): page state for a list the server pages with keyset cursors. Previous and next only, so a stack
 * of page-start cursors is all paging needs (page 1's is null, never stored), and a page doesn't shift while
 * new rows arrive. The total comes with page 1 (`includeTotal`) and is kept while paging.
 *
 * Fetching stays with the caller, keyed on `fetchKey`. A change of `resetKey` (a filter, scope or project)
 * goes back to page 1 in the same render, so no fetch runs for the old page with the new filter.
 */

import { useCallback, useState } from 'react'

export const KEYSET_DEFAULT_PAGE_SIZE = 25

interface KeysetState<C> {
  resetKey: string
  page: number
  pageSize: number
  /** cursors[i] is the start cursor of page i + 1; cursors[0] is always null. */
  cursors: Array<C | null>
  total: number | null
  totalCapped: boolean
  hasNext: boolean
}

function firstPage<C>(resetKey: string, pageSize: number): KeysetState<C> {
  return { resetKey, page: 1, pageSize, cursors: [null], total: null, totalCapped: false, hasNext: false }
}

export function useKeysetPages<C>(resetKey: string, initialPageSize: number = KEYSET_DEFAULT_PAGE_SIZE) {
  const [stored, setStored] = useState<KeysetState<C>>(() => firstPage<C>(resetKey, initialPageSize))
  let state = stored
  if (stored.resetKey !== resetKey) {
    state = firstPage<C>(resetKey, stored.pageSize)
    setStored(state)
  }

  const cursor = state.cursors[state.page - 1] ?? null

  /** Next page starts after the current page's last row. */
  const goNext = useCallback((lastRowCursor: C) => {
    setStored((prev) =>
      prev.hasNext ? { ...prev, page: prev.page + 1, cursors: [...prev.cursors.slice(0, prev.page), lastRowCursor] } : prev,
    )
  }, [])
  const goPrev = useCallback(() => {
    setStored((prev) => (prev.page > 1 ? { ...prev, page: prev.page - 1 } : prev))
  }, [])
  /** A new size goes back to page 1 (and asks for the total again). */
  const setPageSize = useCallback((pageSize: number) => {
    setStored((prev) => firstPage<C>(prev.resetKey, pageSize))
  }, [])
  /** Back to page 1 and forget the total. */
  const reset = useCallback(() => {
    setStored((prev) => firstPage<C>(prev.resetKey, prev.pageSize))
  }, [])
  /**
   * Record what a fetched page returned: a full page means there may be more. `total` only when the
   * page asked for it (page 1); otherwise the total from page 1 stays.
   */
  const applyPage = useCallback((rowCount: number, count?: { total?: number | null; totalCapped?: boolean }) => {
    setStored((prev) => ({
      ...prev,
      hasNext: rowCount === prev.pageSize,
      ...(count && count.total !== undefined ? { total: count.total, totalCapped: count.totalCapped === true } : {}),
    }))
  }, [])

  return {
    page: state.page,
    pageSize: state.pageSize,
    cursor,
    total: state.total,
    totalCapped: state.totalCapped,
    hasNext: state.hasNext,
    /** Page 1 asks the server for the total. */
    includeTotal: state.page === 1,
    /** What the current page's fetch depends on, beyond the caller's own filters. */
    fetchKey: JSON.stringify([resetKey, state.page, state.pageSize, cursor]),
    goNext,
    goPrev,
    setPageSize,
    reset,
    applyPage,
  }
}
