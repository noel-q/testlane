/**
 * The browser's cache of server state: `testlane-demo-v2` (FreshProvider's persisted state, including
 * the active project) and the per-tab keys that point at server rows (the open-folder handoff, each
 * run's filters).
 *
 * WI-109 (review of !119): a page that clears the cache and then reloads (an org switch, a Workspace
 * Reset) must also stop FreshProvider writing it back: its `pagehide` flush ran after the clear and
 * restored the old org's state. `clearServerStateCache()` sets a flag that `persistState` checks, so
 * nothing is persisted for the rest of this page's life (the next page load starts with it unset).
 */

import { OPEN_FOLDER_HANDOFF_KEY } from '../hooks/useFreshUI'
import { RUN_FILTERS_KEY_PREFIX } from '../components/runs-v2/run-filter-storage'

export const SERVER_STATE_STORAGE_KEY = 'testlane-demo-v2'

let persistSuppressed = false

/** True once this page has cleared the cache for a reload: FreshProvider must not write it again. */
export function isPersistSuppressed(): boolean {
  return persistSuppressed
}

/**
 * Stop persisting, then clear `testlane-demo-v2`, the open-folder handoff and every run's filters.
 * Call it right before `window.location.assign`. Pure UI preferences (`testlane-ui-prefs-v1`,
 * `testlane-runs-auto-advance`, the plans Recycle Bin flag) stay.
 */
export function clearServerStateCache(): void {
  persistSuppressed = true
  try {
    window.localStorage.removeItem(SERVER_STATE_STORAGE_KEY)
  } catch {
    /* storage unavailable */
  }
  try {
    const session = window.sessionStorage
    session.removeItem(OPEN_FOLDER_HANDOFF_KEY)
    const runFilterKeys: string[] = []
    for (let i = 0; i < session.length; i++) {
      const key = session.key(i)
      if (key?.startsWith(`${RUN_FILTERS_KEY_PREFIX}:`)) runFilterKeys.push(key)
    }
    for (const key of runFilterKeys) session.removeItem(key)
  } catch {
    /* storage unavailable */
  }
}
