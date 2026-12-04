/**
 * N-WI-12 (Help page): where the `?` key and the Help buttons open Help, and when `?` may. Kept free of React so the
 * rules are unit-tested (`help-open.test.ts`).
 */
import { getModuleFromPathname, parseProjectPath, projectPath } from './project-routes'
import { shouldOpenSearch } from './search-open'

/**
 * Help in the current project (or `fallbackProjectKey` off a project path), with `?from=<module>` naming the screen
 * the user came from, so Help opens its guide. On Help itself, `?from=` is not added.
 */
export function helpHrefFor(pathname: string, fallbackProjectKey: string): string {
  const projectKey = parseProjectPath(pathname)?.projectKey ?? fallbackProjectKey
  const module = getModuleFromPathname(pathname)
  const base = projectPath(projectKey, 'help')
  return module && module !== 'help' ? `${base}?from=${module}` : base
}

/** An input, textarea, select or contenteditable (or inside one): typing `?` there is text, not a shortcut. */
export function isTypingTarget(target: EventTarget | null): boolean {
  const el = target as (Partial<HTMLElement> & { tagName?: string; closest?: (s: string) => unknown }) | null
  if (!el || typeof el !== 'object' || typeof el.tagName !== 'string') return false
  const tag = el.tagName.toUpperCase()
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  if (el.isContentEditable) return true
  return typeof el.closest === 'function' && !!el.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]')
}

export interface KeyLike {
  key: string
  ctrlKey: boolean
  metaKey: boolean
  altKey: boolean
  target: EventTarget | null
}

/**
 * `?` opens Help on every screen: not while typing in a field, not with Ctrl, Cmd or Alt (Shift is how `?` is typed),
 * and not over an open dialog (the page behind it is inert, as for Cmd+K).
 */
export function shouldOpenHelpFromKey(e: KeyLike, doc: Pick<Document, 'querySelector'>): boolean {
  if (e.key !== '?') return false
  if (e.ctrlKey || e.metaKey || e.altKey) return false
  if (isTypingTarget(e.target)) return false
  return shouldOpenSearch(doc)
}
