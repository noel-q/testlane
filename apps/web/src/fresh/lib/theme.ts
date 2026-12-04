/**
 * WI-123 (dark mode, themes): the one place that turns the theme choice into `data-theme` (the
 * theme id) and `data-theme-kind` (`light` or `dark`) on `<html>`.
 *
 * `THEMES` is the only list of themes in the code. The choice lives in cookies, which only the My
 * Profile Theme section and the profile drop-down's Dark mode switch (N-WI-6, `flipThemeKind`) write
 * (both also mirror the kind into `profile.theme`, which nothing reads to apply a theme): `testlane-theme`
 * holds a theme id or `system`, and `testlane-theme-light` and
 * `testlane-theme-dark` hold the theme System uses for each kind. No cookie, or an unknown value,
 * means Light, so a 'Dark' saved before VF-03 removed the control is ignored (Riley, 2026-10-14).
 * The boot script in the root layout applies it before the first paint; `ThemeSync` re-applies on
 * navigation and when the system preference changes. Nothing else sets either attribute, and both
 * are always present after boot.
 *
 * `THEME_SWITCHING_ENABLED` is the kill switch: on since WI-123 shipped; set it to false and every
 * page is light and the Theme section is hidden, whatever the cookies say.
 */
import type { AdminSettings } from '../data/demo-model'

export type ThemeId = 'light' | 'dimmed' | 'dark' | 'black' | 'hc-dark'
export type ThemeKind = 'light' | 'dark'
export type ThemeGroup = 'Light' | 'Dark' | 'High contrast'
export type ThemeChoice = ThemeId | 'system'
/** The saved `profile.theme`: only a mirror of the choice's kind (`profileThemeFor`). */
export type ProfileTheme = AdminSettings['profile']['theme']

export const THEMES: readonly { id: ThemeId; label: string; kind: ThemeKind; group: ThemeGroup }[] = [
  { id: 'light', label: 'Light', kind: 'light', group: 'Light' },
  { id: 'dimmed', label: 'Dimmed', kind: 'dark', group: 'Dark' },
  { id: 'dark', label: 'Dark', kind: 'dark', group: 'Dark' },
  { id: 'black', label: 'True black', kind: 'dark', group: 'Dark' },
  { id: 'hc-dark', label: 'High contrast dark', kind: 'dark', group: 'High contrast' },
]
export const DEFAULT_PREFERRED: Record<ThemeKind, ThemeId> = { light: 'light', dark: 'dark' }

export const THEME_COOKIE = 'testlane-theme'
export const THEME_LIGHT_COOKIE = 'testlane-theme-light'
export const THEME_DARK_COOKIE = 'testlane-theme-dark'
export const THEME_SWITCHING_ENABLED = true

/**
 * Always light: the middleware's public pages (`apps/web/src/middleware.ts`, keep in step) plus
 * `/admin-forbidden`. A path matches when it equals an entry or starts with it and a slash.
 */
export const LIGHT_ONLY_PATH_PREFIXES = [
  '/login',
  '/forgot-password',
  '/reset-password',
  '/auth/cas/callback',
  '/demo',
  '/share',
  '/admin-forbidden',
] as const

const DARK_QUERY = '(prefers-color-scheme: dark)'
const PREFERRED_COOKIE: Record<ThemeKind, string> = { light: THEME_LIGHT_COOKIE, dark: THEME_DARK_COOKIE }
const COOKIE_ATTRIBUTES = 'path=/; max-age=31536000; SameSite=Lax'

function findTheme(value: string | null | undefined) {
  return THEMES.find((theme) => theme.id === value)
}

export function themeKind(id: ThemeId): ThemeKind {
  return findTheme(id)?.kind ?? 'light'
}

export function themeLabel(id: ThemeId): string {
  return findTheme(id)?.label ?? id
}

/** A cookie value as a choice; an unknown value is ignored (null, which means Light). */
export function parseThemeChoice(value: string | null): ThemeChoice | null {
  if (value === 'system') return 'system'
  return findTheme(value)?.id ?? null
}

/** Cookie values as the preferred pair; an unknown or wrong-kind id falls back to its default. */
export function parsePreferredThemes(light: string | null, dark: string | null): Record<ThemeKind, ThemeId> {
  const pick = (value: string | null, kind: ThemeKind) => {
    const theme = findTheme(value)
    return theme && theme.kind === kind ? theme.id : DEFAULT_PREFERRED[kind]
  }
  return { light: pick(light, 'light'), dark: pick(dark, 'dark') }
}

export function resolveTheme(
  choice: ThemeChoice | null,
  systemPrefersDark: boolean,
  preferred: Record<ThemeKind, ThemeId>,
): ThemeId {
  if (choice === null) return 'light'
  if (choice === 'system') return systemPrefersDark ? preferred.dark : preferred.light
  return choice
}

export function isLightOnlyPath(pathname: string): boolean {
  return LIGHT_ONLY_PATH_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`))
}

function readCookie(name: string): string | null {
  if (typeof document === 'undefined') return null
  const match = document.cookie.match(new RegExp(`(?:^|; )${name}=([^;]*)`))
  return match ? match[1]! : null
}

function writeCookie(name: string, value: string): void {
  document.cookie = `${name}=${value}; ${COOKIE_ATTRIBUTES}`
}

/** The stored choice, or null when the control was never used (which means Light). */
export function readThemeChoice(): ThemeChoice | null {
  return parseThemeChoice(readCookie(THEME_COOKIE))
}

export function readPreferredThemes(): Record<ThemeKind, ThemeId> {
  return parsePreferredThemes(readCookie(THEME_LIGHT_COOKIE), readCookie(THEME_DARK_COOKIE))
}

export function writeThemeChoice(choice: ThemeChoice): void {
  writeCookie(THEME_COOKIE, choice)
}

/** The theme System uses for `kind`; refuses an id of the other kind. */
export function writePreferredTheme(kind: ThemeKind, id: ThemeId): void {
  if (themeKind(id) !== kind) return
  writeCookie(PREFERRED_COOKIE[kind], id)
}

/** The kill switch (`THEME_SWITCHING_ENABLED`). */
export function isThemeSwitchingOn(): boolean {
  return THEME_SWITCHING_ENABLED
}

/** No `matchMedia` counts as a light system. */
function systemPrefersDark(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(DARK_QUERY).matches
}

/** What applies now: the switch, the light-only paths, the cookies and the system. */
export function currentAppliedTheme(pathname: string): ThemeId {
  if (!isThemeSwitchingOn() || isLightOnlyPath(pathname)) return 'light'
  return resolveTheme(readThemeChoice(), systemPrefersDark(), readPreferredThemes())
}

function setThemeAttributes(id: ThemeId): void {
  const root = document.documentElement
  const kind = themeKind(id)
  if (root.getAttribute('data-theme') !== id) root.setAttribute('data-theme', id)
  if (root.getAttribute('data-theme-kind') !== kind) root.setAttribute('data-theme-kind', kind)
}

export function applyThemeToDocument(pathname: string): void {
  if (typeof document === 'undefined') return
  setThemeAttributes(currentAppliedTheme(pathname))
}

/**
 * Shows `id` on the whole page without storing it (the gallery's live preview); writes no cookie.
 * Does nothing while the switch is off, or on a light-only path.
 * `applyThemeToDocument` undoes it.
 */
export function previewThemeOnDocument(id: ThemeId, pathname: string): void {
  if (typeof document === 'undefined') return
  if (!isThemeSwitchingOn() || isLightOnlyPath(pathname)) return
  setThemeAttributes(id)
}

/** Fired on `window` after a write outside the gallery, so an open gallery re-reads its cookies. */
export const THEME_CHANGE_EVENT = 'testlane-theme-change'

export function announceThemeChange(): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return
  window.dispatchEvent(new Event(THEME_CHANGE_EVENT))
}

/**
 * N-WI-6: the profile drop-down's Dark mode switch. Remembers the theme in use as its kind's preferred
 * theme, then chooses the other kind's preferred theme (so Dimmed, flipped to light and back, is Dimmed
 * again). From `system` it turns Follow my computer off. Applies the result, announces it and returns
 * the new choice; the caller mirrors it into `profile.theme`.
 */
export function flipThemeKind(pathname: string): ThemeId {
  const inUse = currentAppliedTheme(pathname)
  const kind = themeKind(inUse)
  writePreferredTheme(kind, inUse)
  const next = readPreferredThemes()[kind === 'dark' ? 'light' : 'dark']
  writeThemeChoice(next)
  applyThemeToDocument(pathname)
  announceThemeChange()
  return next
}

export function profileThemeFor(choice: ThemeChoice): ProfileTheme {
  if (choice === 'system') return 'System'
  return themeKind(choice) === 'dark' ? 'Dark' : 'Light'
}

const KIND_BY_ID = Object.fromEntries(THEMES.map((theme) => [theme.id, theme.kind]))

/**
 * Inline in `<head>`, before any stylesheet paints: the same rule as applyThemeToDocument, built
 * from the same constants. It never reads `testlane-demo-v2`.
 */
export const THEME_BOOT_SCRIPT =
  `(function(){try{var c=document.cookie,m=function(n){var r=c.match(new RegExp('(?:^|; )'+n+'=([^;]*)'));return r?r[1]:null},` +
  `K=${JSON.stringify(KIND_BY_ID)},h=function(v){return v!=null&&Object.prototype.hasOwnProperty.call(K,v)},` +
  `f=function(n,k){var v=m(n);return h(v)&&K[v]===k?v:k==='dark'?'${DEFAULT_PREFERRED.dark}':'${DEFAULT_PREFERRED.light}'},` +
  `p=location.pathname,l=${JSON.stringify(LIGHT_ONLY_PATH_PREFIXES)}.some(function(x){return p===x||p.indexOf(x+'/')===0}),` +
  `on=${THEME_SWITCHING_ENABLED},t=m('${THEME_COOKIE}'),` +
  `w=typeof matchMedia==='function'&&matchMedia('${DARK_QUERY}').matches,` +
  `i=!on||l?'light':t==='system'?(w?f('${THEME_DARK_COOKIE}','dark'):f('${THEME_LIGHT_COOKIE}','light')):h(t)?t:'light',` +
  `e=document.documentElement;e.setAttribute('data-theme',i);e.setAttribute('data-theme-kind',K[i])}catch(e){}})()`
