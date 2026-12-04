/**
 * BUG-162/FU-1: a run's applied filters, per browser tab, so following a `/tc/` link to a case of the
 * run already open (which remounts the screen) keeps them. Switching runs clears the run left.
 * `sessionStorage` can throw (some private windows), so every access is guarded.
 */

import { EMPTY_RUN_FILTERS, type RunsV2Filters } from './types'

/** Exported so an org switch can clear every run's filters (`clearServerStateCache`, WI-109). */
export const RUN_FILTERS_KEY_PREFIX = 'testlane.runFilters'
const KEY_PREFIX = RUN_FILTERS_KEY_PREFIX

function storageKey(projectKey: string, runKey: string): string {
  return `${KEY_PREFIX}:${projectKey.toUpperCase()}:${runKey.toUpperCase()}`
}

/** True when every filter is at its empty value (BUG-277's locate fallback uses it too). */
export function isEmpty(filters: RunsV2Filters): boolean {
  return (Object.keys(EMPTY_RUN_FILTERS) as (keyof RunsV2Filters)[]).every((key) => filters[key] === EMPTY_RUN_FILTERS[key])
}

/** The stored filters, or `EMPTY_RUN_FILTERS` when none, unknown keys or a malformed value. */
export function readRunFilters(projectKey: string | undefined, runKey: string | undefined): RunsV2Filters {
  if (!projectKey || !runKey || typeof window === 'undefined') return EMPTY_RUN_FILTERS
  try {
    const raw = window.sessionStorage.getItem(storageKey(projectKey, runKey))
    if (!raw) return EMPTY_RUN_FILTERS
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return EMPTY_RUN_FILTERS
    const record = parsed as Record<string, unknown>
    const keys = Object.keys(EMPTY_RUN_FILTERS)
    if (Object.keys(record).some((key) => !keys.includes(key))) return EMPTY_RUN_FILTERS
    if (keys.some((key) => typeof record[key] !== 'string')) return EMPTY_RUN_FILTERS
    return record as unknown as RunsV2Filters
  } catch {
    return EMPTY_RUN_FILTERS
  }
}

/** Store the applied filters; all-empty removes the entry. */
export function writeRunFilters(projectKey: string | undefined, runKey: string | undefined, filters: RunsV2Filters): void {
  if (!projectKey || !runKey || typeof window === 'undefined') return
  try {
    const key = storageKey(projectKey, runKey)
    if (isEmpty(filters)) window.sessionStorage.removeItem(key)
    else window.sessionStorage.setItem(key, JSON.stringify(filters))
  } catch {
    // Storage unavailable: filters just don't survive a remount.
  }
}

export function clearRunFilters(projectKey: string | undefined, runKey: string | undefined): void {
  if (!projectKey || !runKey || typeof window === 'undefined') return
  try {
    window.sessionStorage.removeItem(storageKey(projectKey, runKey))
  } catch {
    // Nothing to clear.
  }
}
