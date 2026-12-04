'use client'

import { usePathname } from 'next/navigation'
import { useCallback, useEffect } from 'react'
import { useOptionalGuardedRouter } from '../components/UnsavedChangesGuard'
import { useFresh } from '../data/FreshProvider'
import { helpHrefFor, shouldOpenHelpFromKey } from '../lib/help-open'

/**
 * N-WI-12 (Help page): opens Help at the guide for the current screen (`?from=<module>`), through the unsaved-changes
 * guard like any other navigation.
 */
export function useOpenHelp(): () => void {
  const pathname = usePathname()
  const { activeProject } = useFresh()
  const router = useOptionalGuardedRouter()
  return useCallback(() => router.push(helpHrefFor(pathname, activeProject.key)), [router, pathname, activeProject.key])
}

/** The global `?` key (mounted once, in GlobalModals). */
export function HelpKeyListener(): null {
  const openHelp = useOpenHelp()
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (!shouldOpenHelpFromKey(e, document)) return
      e.preventDefault()
      openHelp()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [openHelp])
  return null
}
