/**
 * Read the last-active project key from the persisted Fresh cache
 * (`testlane-demo-v2`). Used by first-load entry points that run before
 * FreshProvider is mounted (bare `/`, login fallback).
 *
 * Returns null when nothing usable is persisted so callers can fall back to
 * DEFAULT_PROJECT_KEY without guessing.
 */
export function readPersistedActiveProjectKey(): string | null {
  if (typeof window === 'undefined') return null
  try {
    const raw = window.localStorage.getItem('testlane-demo-v2')
    if (!raw) return null
    const parsed = JSON.parse(raw) as {
      activeProjectId?: unknown
      projectsById?: Record<string, { key?: unknown } | undefined>
    }
    const activeId = parsed.activeProjectId
    if (typeof activeId !== 'string' || !activeId) return null
    const project = parsed.projectsById?.[activeId]
    const key = project?.key
    if (typeof key !== 'string' || !key.trim()) return null
    return key.trim()
  } catch {
    return null
  }
}
