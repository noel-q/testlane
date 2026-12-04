'use client'

import { useEffect, useLayoutEffect } from 'react'
import { usePathname } from 'next/navigation'
import { applyThemeToDocument } from '@/fresh/lib/theme'

/**
 * WI-123: keeps `data-theme` on `<html>` right after the boot script set it: on every route
 * change (so leaving for a light-only page such as /login turns it light) and when the system
 * preference changes (for the System choice). Rendered once, in the root layout. Renders nothing.
 *
 * A layout effect, so it re-applies before the browser paints (N-BUG-11): when a page fails
 * hydration, React renders the root again on the client and drops both attributes from `<html>`;
 * a plain effect would put them back only after a light frame had been painted.
 */
export function ThemeSync() {
  const pathname = usePathname()

  useLayoutEffect(() => {
    applyThemeToDocument(pathname ?? window.location.pathname)
  }, [pathname])

  useEffect(() => {
    const query = window.matchMedia('(prefers-color-scheme: dark)')
    const onChange = () => applyThemeToDocument(window.location.pathname)
    query.addEventListener('change', onChange)
    return () => query.removeEventListener('change', onChange)
  }, [])

  return null
}
