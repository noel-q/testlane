'use client'

import { useEffect } from 'react'
import { useRouter } from 'next/navigation'
import { useFresh } from '../data/FreshProvider'
import type { ModuleSlug } from '../lib/project-routes'
import { projectPath } from '../lib/project-routes'

interface LegacyRouteRedirectProps {
  module: ModuleSlug
  /** Keep the address's query and hash (N-WI-22: `/help?tab=tickets&ticket=SUP-1` from a ticket email). */
  keepQuery?: boolean
}

/** Redirects legacy unprefixed routes to /:projectKey/:module */
export function LegacyRouteRedirect({ module, keepQuery = false }: LegacyRouteRedirectProps) {
  const router = useRouter()
  const { activeProject } = useFresh()

  useEffect(() => {
    if (!activeProject?.key) return
    const rest = keepQuery ? window.location.search + window.location.hash : ''
    router.replace(projectPath(activeProject.key, module) + rest)
  }, [router, activeProject?.key, module, keepQuery])

  return null
}
