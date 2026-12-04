'use client'

import { useSyncExternalStore } from 'react'

/**
 * The shortcut modifier's label for this platform (N-BUG-66): `'⌘'` on Apple platforms, `'Ctrl'` elsewhere, and
 * `null` until the client knows (the server render and the hydrating render), so no wrong key flashes. The
 * shortcuts themselves accept either key (`useFreshUI.tsx`).
 */
export type ModKeyLabel = '⌘' | 'Ctrl'

/** `navigator.userAgentData` isn't in every TypeScript DOM lib; only its platform is read. */
interface NavigatorWithUAData {
  userAgentData?: { platform?: string }
}

const APPLE_PLATFORM = /mac|iphone|ipad|ipod/i

function readLabel(): ModKeyLabel {
  const nav = navigator as Navigator & NavigatorWithUAData
  const platform = nav.userAgentData?.platform || nav.platform || ''
  return APPLE_PLATFORM.test(platform) ? '⌘' : 'Ctrl'
}

/** The platform never changes while the page is open, so there is nothing to subscribe to. */
function subscribe(): () => void {
  return () => {}
}

export function useModKeyLabel(): ModKeyLabel | null {
  return useSyncExternalStore<ModKeyLabel | null>(subscribe, readLabel, () => null)
}
