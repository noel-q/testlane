'use client'

import { useSession } from 'next-auth/react'
import { useEffect, useMemo, useState } from 'react'
import { fetchRealProjectMembers, type RealProjectMember } from './project-client'

export interface SessionUser {
  id: string
  name: string
  email: string
  roleName: string
}

interface DirectoryCacheEntry {
  members: RealProjectMember[]
  fetchedAt: number
}

const directoryCache = new Map<string, DirectoryCacheEntry>()
const directorySubscribers = new Map<string, Set<() => void>>()

const directoryInvalidateChannel =
  typeof BroadcastChannel !== 'undefined'
    ? new BroadcastChannel('testlane-user-directory-invalidate')
    : null

function applyDirectoryInvalidation(projectId?: string): void {
  if (projectId) directoryCache.delete(projectId)
  else directoryCache.clear()
  notifyDirectorySubscribers(projectId)
}

if (directoryInvalidateChannel) {
  directoryInvalidateChannel.onmessage = (event: MessageEvent<{ projectId?: string }>) => {
    applyDirectoryInvalidation(event.data?.projectId)
  }
}

function subscribeToDirectory(projectId: string, callback: () => void): () => void {
  let subs = directorySubscribers.get(projectId)
  if (!subs) {
    subs = new Set()
    directorySubscribers.set(projectId, subs)
  }
  subs.add(callback)
  return () => {
    subs!.delete(callback)
    if (subs!.size === 0) directorySubscribers.delete(projectId)
  }
}

function notifyDirectorySubscribers(projectId?: string): void {
  if (projectId) {
    const subs = directorySubscribers.get(projectId)
    if (subs) for (const cb of subs) cb()
    return
  }
  for (const subs of directorySubscribers.values()) {
    for (const cb of subs) cb()
  }
}

async function loadDirectoryMembers(projectId: string): Promise<RealProjectMember[]> {
  const fetched = await fetchRealProjectMembers(projectId, { includeInactive: true })
  directoryCache.set(projectId, { members: fetched, fetchedAt: Date.now() })
  return fetched
}

function buildMaps(members: RealProjectMember[]): {
  byId: Map<string, string>
  byName: Map<string, string>
} {
  const byId = new Map<string, string>()
  const byName = new Map<string, string>()
  for (const m of members) {
    byId.set(m.id, m.name)
    byName.set(m.name, m.id)
  }
  return { byId, byName }
}

/** Clear cached roster — call after user disable/remove/reassign (task 03). */
export function invalidateUserDirectory(projectId?: string): void {
  applyDirectoryInvalidation(projectId)
  directoryInvalidateChannel?.postMessage({ projectId })
}

export function resolveActorName(
  byId: Map<string, string>,
  userId: string | null | undefined,
  fallbackName?: string | null,
): string {
  if (!userId) return 'Unknown user'
  return byId.get(userId) ?? fallbackName ?? 'Unknown user'
}

/** Resolve display name → user id via project roster (never the seed map). */
export function nameToUserId(
  name: string | undefined | null,
  byName: Map<string, string>,
): string | null {
  if (!name?.trim()) return null
  return byName.get(name.trim()) ?? null
}

export function useSessionUser(): SessionUser | null {
  const { data: session } = useSession()
  const user = session?.user as
    | { id?: string; name?: string | null; email?: string | null; roleName?: string }
    | undefined
  if (!user?.id) return null
  return {
    id: user.id,
    name: user.name ?? '',
    email: user.email ?? '',
    roleName: user.roleName ?? 'User',
  }
}

export function useUserDirectory(projectId: string | undefined): {
  byId: Map<string, string>
  byName: Map<string, string>
  inactiveById: Map<string, boolean>
  inactiveByName: Set<string>
  loading: boolean
} {
  const [members, setMembers] = useState<RealProjectMember[]>(() => {
    if (!projectId) return []
    return directoryCache.get(projectId)?.members ?? []
  })
  const [loading, setLoading] = useState(() => {
    if (!projectId) return false
    return !directoryCache.has(projectId)
  })

  useEffect(() => {
    if (!projectId) {
      setMembers([])
      setLoading(false)
      return
    }

    let cancelled = false

    const refetch = () => {
      setLoading(true)
      void loadDirectoryMembers(projectId)
        .then((fetched) => {
          if (cancelled) return
          setMembers(fetched)
          setLoading(false)
        })
        .catch(() => {
          if (cancelled) return
          setMembers([])
          setLoading(false)
        })
    }

    const cached = directoryCache.get(projectId)
    if (cached) {
      setMembers(cached.members)
      setLoading(false)
    } else {
      refetch()
    }

    const unsubscribe = subscribeToDirectory(projectId, refetch)

    return () => {
      cancelled = true
      unsubscribe()
    }
  }, [projectId])

  const maps = useMemo(() => buildMaps(members), [members])

  const inactiveById = useMemo(() => {
    const m = new Map<string, boolean>()
    for (const member of members) {
      if (!member.isActive) m.set(member.id, true)
    }
    return m
  }, [members])

  const inactiveByName = useMemo(() => {
    const s = new Set<string>()
    for (const member of members) {
      if (!member.isActive) s.add(member.name)
    }
    return s
  }, [members])

  return { ...maps, inactiveById, inactiveByName, loading }
}
