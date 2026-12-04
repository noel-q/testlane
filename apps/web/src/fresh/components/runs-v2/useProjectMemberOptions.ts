'use client'

import { useEffect, useState } from 'react'
import { fetchRealProjectMembers } from '@/lib/testlane/project-client'

export interface ProjectMemberOption {
  userId: string
  displayName: string
}

export function useProjectMemberOptions(projectId: string | undefined): {
  members: ProjectMemberOption[]
  loading: boolean
  error: string | null
} {
  const [members, setMembers] = useState<ProjectMemberOption[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!projectId) {
      setMembers([])
      return
    }
    let cancelled = false
    setLoading(true)
    setError(null)
    void fetchRealProjectMembers(projectId)
      .then((rows) => {
        if (cancelled) return
        setMembers(
          rows
            .filter((row) => row.isActive)
            .map((row) => ({ userId: row.id, displayName: row.name }))
            .sort((a, b) => a.displayName.localeCompare(b.displayName)),
        )
      })
      .catch((reason: unknown) => {
        if (!cancelled) setError(reason instanceof Error ? reason.message : 'Unable to load project members.')
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [projectId])

  return { members, loading, error }
}
