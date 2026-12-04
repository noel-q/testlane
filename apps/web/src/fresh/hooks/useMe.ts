'use client'

import { useCallback, useEffect, useState } from 'react'
import { fetchMe, type RealMe } from '@/lib/testlane/me-client'

/**
 * BUG-232: who is signed in, from `GET /api/me`, shared by every component on the page: one
 * request per page load (a module-level promise), not one per caller. `refresh()` reloads it and
 * updates every caller; `resetMe()` (sign-out) forgets it. The level is read from the server, not
 * the session token, so a role change shows without signing in again. WI-109: it also says which
 * org the user is working in; a Super Admin's switch of org does a full page load, which starts afresh.
 */
let pending: Promise<RealMe> | null = null
let current: RealMe | null = null
const listeners = new Set<(me: RealMe | null) => void>()

function load(force = false): Promise<RealMe> {
  if (!pending || force) {
    const request = fetchMe()
    pending = request
    request.then(
      (me) => {
        if (pending !== request) return
        current = me
        listeners.forEach((listener) => listener(me))
      },
      () => {
        if (pending === request) pending = null
      },
    )
  }
  return pending
}

export function resetMe(): void {
  pending = null
  current = null
}

/** Re-read `/api/me` and tell every mounted reader (after the org is renamed); null on failure. */
export async function refreshMe(): Promise<RealMe | null> {
  try {
    return await load(true)
  } catch {
    return null
  }
}

export function useMe(): { me: RealMe | null; loading: boolean; refresh: () => Promise<RealMe | null> } {
  const [me, setMe] = useState<RealMe | null>(current)
  const [loading, setLoading] = useState(current === null)

  useEffect(() => {
    let alive = true
    const listener = (next: RealMe | null) => {
      if (alive) setMe(next)
    }
    listeners.add(listener)
    load().then(
      (next) => {
        if (!alive) return
        setMe(next)
        setLoading(false)
      },
      () => {
        if (alive) setLoading(false)
      },
    )
    return () => {
      alive = false
      listeners.delete(listener)
    }
  }, [])

  const refresh = useCallback(() => refreshMe(), [])

  return { me, loading, refresh }
}
