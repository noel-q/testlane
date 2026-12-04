'use client'

import { useEffect, useState } from 'react'
import { listTickets, type SupportQueue } from './desk-api'

/**
 * N-WI-22: the six queues' counts, from the list call's `counts` (support only). Shared by the desk's
 * queue list and the project sidebar's Tickets badge; `refreshSupportCounts()` re-reads them after a
 * change on the desk.
 */
export const SUPPORT_COUNTS_EVENT = 'testlane:support-counts'

let cached: Record<SupportQueue, number> | null = null

export function refreshSupportCounts(): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(SUPPORT_COUNTS_EVENT))
}

export function useSupportCounts(enabled: boolean): Record<SupportQueue, number> | null {
  const [counts, setCounts] = useState<Record<SupportQueue, number> | null>(cached)

  useEffect(() => {
    if (!enabled) return
    let alive = true
    const read = () => {
      listTickets({ queue: 'new', limit: 1 }).then(
        (res) => {
          if (!alive || !res.counts) return
          cached = res.counts
          setCounts(res.counts)
        },
        () => {
          /* The badge is a hint; a failed read leaves the last counts. */
        },
      )
    }
    read()
    window.addEventListener(SUPPORT_COUNTS_EVENT, read)
    return () => {
      alive = false
      window.removeEventListener(SUPPORT_COUNTS_EVENT, read)
    }
  }, [enabled])

  return enabled ? counts : null
}
