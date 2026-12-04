'use client'

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FocusEvent, type KeyboardEvent } from 'react'
import { usePathname } from 'next/navigation'
import { useFresh } from '@/fresh/data/FreshProvider'
import {
  applyThemeToDocument,
  previewThemeOnDocument,
  profileThemeFor,
  readPreferredThemes,
  readThemeChoice,
  resolveTheme,
  themeKind,
  themeLabel,
  THEME_CHANGE_EVENT,
  THEMES,
  writePreferredTheme,
  writeThemeChoice,
  type ThemeChoice,
  type ThemeGroup,
  type ThemeId,
  type ThemeKind,
} from '@/fresh/lib/theme'

const DARK_QUERY = '(prefers-color-scheme: dark)'
const GROUPS: ThemeGroup[] = ['Light', 'Dark', 'High contrast']
const THEMES_BY_KIND: Record<ThemeKind, typeof THEMES> = {
  light: THEMES.filter((theme) => theme.kind === 'light'),
  dark: THEMES.filter((theme) => theme.kind === 'dark'),
}

type Stored = { choice: ThemeChoice | null; preferred: Record<ThemeKind, ThemeId>; systemDark: boolean }

/**
 * WI-123: My Profile's theme gallery. A card per theme (`THEMES`), grouped Light, Dark and High
 * contrast. Pointing at a card or focusing it previews that theme on the whole page without storing
 * it; choosing it stores it (or, with Follow my computer on, makes it System's theme for its kind);
 * leaving the cards, Escape, or leaving the page goes back to the applied theme. The cookies are the
 * only source; `profile.theme` only mirrors the kind. Rendered while the theme switch is on; the
 * cards appear once the cookies are read (a layout effect, before paint), so the server renders nothing.
 */
export function ThemeGallery() {
  const pathname = usePathname()
  const { saveAdminProfile } = useFresh()
  const cardsRef = useRef<HTMLDivElement>(null)
  const [stored, setStored] = useState<Stored | null>(null)
  const [preview, setPreview] = useState<ThemeId | null>(null)

  const currentPath = useCallback(() => pathname ?? window.location.pathname, [pathname])

  // Read before the first paint of the section, so the right card is pressed from the start. Never writes.
  // N-WI-6: read again when the profile drop-down's Dark mode switch changes the cookies.
  useLayoutEffect(() => {
    const read = () => {
      const systemDark = typeof window.matchMedia === 'function' && window.matchMedia(DARK_QUERY).matches
      setStored({ choice: readThemeChoice(), preferred: readPreferredThemes(), systemDark })
      setPreview(null)
    }
    read()
    window.addEventListener(THEME_CHANGE_EVENT, read)
    return () => window.removeEventListener(THEME_CHANGE_EVENT, read)
  }, [])

  // Follow the system preference for the badges and the status line (ThemeSync applies it).
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return
    const query = window.matchMedia(DARK_QUERY)
    const onChange = () => setStored((prev) => (prev ? { ...prev, systemDark: query.matches } : prev))
    query.addEventListener('change', onChange)
    return () => query.removeEventListener('change', onChange)
  }, [])

  // Leaving the page while a card is previewed goes back to the applied theme.
  useEffect(() => () => applyThemeToDocument(window.location.pathname), [])

  if (!stored) return null

  const follow = stored.choice === 'system'
  const inUse = resolveTheme(stored.choice, stored.systemDark, stored.preferred)
  const isPressed = (id: ThemeId) => (follow ? stored.preferred[themeKind(id)] === id : (stored.choice ?? 'light') === id)
  const badgeFor = (id: ThemeId) => {
    if (id === inUse) return 'In use'
    if (follow && stored.preferred[themeKind(id)] === id) return themeKind(id) === 'dark' ? 'When dark' : 'When light'
    return null
  }
  const status =
    preview && preview !== inUse
      ? `Previewing ${themeLabel(preview)}. Select it to use it, or move away to go back.`
      : follow
        ? `Following your computer: ${themeLabel(inUse)} now.`
        : `Using ${themeLabel(inUse)}.`

  const restore = () => {
    applyThemeToDocument(currentPath())
    setPreview(null)
  }

  const peek = (id: ThemeId) => {
    previewThemeOnDocument(id, currentPath())
    setPreview(id)
  }

  const store = (next: Stored) => {
    setStored(next)
    setPreview(null)
    applyThemeToDocument(currentPath())
    if (next.choice) saveAdminProfile({ theme: profileThemeFor(next.choice) })
  }

  const choose = (id: ThemeId) => {
    if (follow) {
      const kind = themeKind(id)
      writePreferredTheme(kind, id)
      store({ ...stored, preferred: { ...stored.preferred, [kind]: id } })
    } else {
      writeThemeChoice(id)
      store({ ...stored, choice: id })
    }
  }

  const setFollow = (on: boolean) => {
    // Turning it off keeps the theme in use at that moment, so nothing visibly changes.
    const choice: ThemeChoice = on ? 'system' : inUse
    writeThemeChoice(choice)
    store({ ...stored, choice })
  }

  const setPreferred = (kind: ThemeKind, id: ThemeId) => {
    writePreferredTheme(kind, id)
    setStored({ ...stored, preferred: { ...stored.preferred, [kind]: id } })
    applyThemeToDocument(currentPath())
  }

  const onCardsBlur = (event: FocusEvent<HTMLDivElement>) => {
    const next = event.relatedTarget as Node | null
    if (!next || !cardsRef.current?.contains(next)) restore()
  }

  const onCardsKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape' && preview) {
      event.stopPropagation()
      restore()
    }
  }

  const preferredSelect = (kind: ThemeKind, label: string) => (
    <label className="theme-follow-pref">
      {label}
      <select
        className="admin-select"
        value={stored.preferred[kind]}
        onChange={(event) => setPreferred(kind, event.target.value as ThemeId)}
      >
        {THEMES_BY_KIND[kind].map((theme) => (
          <option key={theme.id} value={theme.id}>
            {theme.label}
          </option>
        ))}
      </select>
    </label>
  )

  return (
    <div className="theme-gallery">
      <p className="admin-field-desc">
        Choose how Testlane looks in this browser. Sign-in pages, shared report links and exports stay light.
      </p>
      <p className="theme-status" aria-live="polite">
        {status}
      </p>
      <div className="theme-follow">
        <label className="theme-follow-check">
          <input type="checkbox" checked={follow} onChange={(event) => setFollow(event.target.checked)} />
          Follow my computer
        </label>
        {follow ? (
          <>
            {preferredSelect('dark', 'When your computer is dark, use')}
            {THEMES_BY_KIND.light.length > 1 ? (
              preferredSelect('light', 'When your computer is light, use')
            ) : (
              <span className="theme-follow-note">When it&apos;s light, Testlane uses {THEMES_BY_KIND.light[0]!.label}.</span>
            )}
          </>
        ) : null}
      </div>
      <div
        className="theme-groups"
        ref={cardsRef}
        onPointerLeave={() => {
          if (preview) restore()
        }}
        onBlur={onCardsBlur}
        onKeyDown={onCardsKeyDown}
      >
        {GROUPS.map((group) => {
          const themes = THEMES.filter((theme) => theme.group === group)
          if (themes.length === 0) return null
          return (
            <div className="theme-group" key={group}>
              <h3 className="theme-group-title">{group}</h3>
              <div className="theme-grid">
                {themes.map((theme) => {
                  const badge = badgeFor(theme.id)
                  return (
                    <button
                      key={theme.id}
                      type="button"
                      className={`theme-card${preview === theme.id ? ' previewing' : ''}`}
                      aria-pressed={isPressed(theme.id)}
                      onPointerEnter={() => peek(theme.id)}
                      onFocus={() => peek(theme.id)}
                      onClick={() => choose(theme.id)}
                    >
                      <span className="theme-mini" data-theme-swatch={theme.id} aria-hidden="true">
                        <span className="theme-mini-side">
                          <span className="theme-mini-item" />
                          <span className="theme-mini-on" />
                          <span className="theme-mini-item" />
                        </span>
                        <span className="theme-mini-main">
                          <span className="theme-mini-line" />
                          <span className="theme-mini-line2" />
                          <span className="theme-mini-row">
                            <span className="theme-mini-pass" />
                            <span className="theme-mini-fail" />
                            <span className="theme-mini-btn" />
                          </span>
                        </span>
                      </span>
                      <span className="theme-card-foot">
                        <span className="theme-card-label">{theme.label}</span>
                        {badge ? <span className="theme-card-badge">{badge}</span> : null}
                      </span>
                    </button>
                  )
                })}
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
