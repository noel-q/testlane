'use client'

import { useEffect } from 'react'
import { useRouter } from 'next/navigation'
import { DEFAULT_PROJECT_KEY, projectPath } from '@/fresh/lib/project-routes'
import { readPersistedActiveProjectKey } from '@/fresh/lib/persisted-active-project'

/**
 * Client landing for `/` (VF-14 candidate 2). Server components cannot read
 * localStorage, so we resolve the last-active project on mount and replace to
 * its dashboard — matching today's DEFAULT_PROJECT_KEY behaviour when nothing
 * is persisted.
 */
export function HomeLanding() {
  const router = useRouter()

  useEffect(() => {
    const key = readPersistedActiveProjectKey() ?? DEFAULT_PROJECT_KEY
    router.replace(projectPath(key, 'dashboard'))
  }, [router])

  return (
    <div
      style={{
        minHeight: '100vh',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        color: 'var(--text2, #64748b)',
        fontSize: 14,
      }}
    >
      Loading…
    </div>
  )
}
