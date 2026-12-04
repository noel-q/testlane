'use client'

import { useEffect, useRef, useState } from 'react'
import { usePathname } from 'next/navigation'
import { signOut, useSession } from 'next-auth/react'
import { getCasConfig } from '@/lib/auth/cas/cas-client'
import { UserAvatar } from '@/fresh/components/UserAvatar'
import { appBuildVersionLabel } from '@/fresh/lib/build-version'
import { useOptionalGuardedRouter } from '@/fresh/components/UnsavedChangesGuard'
import { resetMe, useMe } from '@/fresh/hooks/useMe'
import { clearSupportContext } from '@/fresh/lib/support-context-recorder'
import { openReportIssue } from '@/fresh/components/support/report-issue-events'
import { useFresh } from '@/fresh/data/FreshProvider'
import {
  currentAppliedTheme,
  flipThemeKind,
  isThemeSwitchingOn,
  profileThemeFor,
  readThemeChoice,
  themeKind,
  themeLabel,
  THEME_CHANGE_EVENT,
  type ThemeId,
} from '@/fresh/lib/theme'
import { OrgList } from './OrgSwitcher'

/**
 * Profile card under the top bar avatar (F7, Web App layout): who you are, the
 * build version testers copy onto bug reports, the Dark mode switch (N-WI-6),
 * My Profile and My Account (BUG-232, every role), and Sign out.
 *
 * CAS sessions: clear local NextAuth session first, then redirect to CAS
 * single-logout. Password / break-glass sessions: local sign-out only.
 */
export function UserMenu() {
  const { data: session } = useSession()
  const [open, setOpen] = useState(false)
  const [signingOut, setSigningOut] = useState(false)
  // WI-109: Super Admins get an Organisation row that opens the org list; nobody else sees it.
  const { me } = useMe()
  const [orgsOpen, setOrgsOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const firstItemRef = useRef<HTMLButtonElement>(null)
  const router = useOptionalGuardedRouter()
  const pathname = usePathname()
  const { saveAdminProfile } = useFresh()
  // N-WI-6: the theme in use, read from the cookies when the card opens and after each change.
  const [theme, setTheme] = useState<{ id: ThemeId; follow: boolean } | null>(null)

  useEffect(() => {
    function onDoc(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        setOpen(false)
      }
    }
    document.addEventListener('mousedown', onDoc)
    return () => document.removeEventListener('mousedown', onDoc)
  }, [])

  useEffect(() => {
    if (!open || !isThemeSwitchingOn()) return
    const read = () => {
      const path = pathname ?? window.location.pathname
      setTheme({ id: currentAppliedTheme(path), follow: readThemeChoice() === 'system' })
    }
    read()
    window.addEventListener(THEME_CHANGE_EVENT, read)
    return () => window.removeEventListener(THEME_CHANGE_EVENT, read)
  }, [open, pathname])

  useEffect(() => {
    if (!open) return
    firstItemRef.current?.focus()
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        setOpen(false)
        buttonRef.current?.focus()
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open])

  if (!session?.user) return null

  async function handleSignOut() {
    if (signingOut) return
    setSigningOut(true)
    const authProvider = session?.user?.authProvider
    resetMe()
    clearSupportContext()
    try {
      if (authProvider === 'cas') {
        const cfg = await getCasConfig()
        await signOut({ redirect: false })
        if (cfg.enabled && cfg.logoutUrl) {
          window.location.href = cfg.logoutUrl
          return
        }
        window.location.href = '/login'
        return
      }
      await signOut({ callbackUrl: '/login' })
    } catch {
      window.location.href = '/login'
    } finally {
      setSigningOut(false)
    }
  }

  function openPage(href: string) {
    setOpen(false)
    router.push(href)
  }

  // Flips between the user's light and dark theme; the card stays open so the change shows.
  function flipTheme() {
    const next = flipThemeKind(pathname ?? window.location.pathname)
    saveAdminProfile({ theme: profileThemeFor(next) })
  }

  const name = session.user.name ?? 'Signed in'
  // WI-119: the photo comes with /api/me; until it loads (or without one) the session's initials show.
  const avatarUrl = me?.avatarUrl ?? null

  return (
    <div
      className="profile-menu"
      ref={ref}
      onBlur={(e) => {
        // Tab out of the card closes it.
        if (open && e.relatedTarget && !e.currentTarget.contains(e.relatedTarget as Node)) {
          setOpen(false)
        }
      }}
    >
      <button
        ref={buttonRef}
        type="button"
        className={`topbar-user-btn${open ? ' open' : ''}`}
        onClick={() => setOpen((v) => !v)}
        aria-label={`Account menu for ${session.user.name ?? 'user'}`}
        aria-haspopup="menu"
        aria-expanded={open}
        title={session.user.name ?? 'Account'}
      >
        <UserAvatar name={session.user.name} avatarUrl={avatarUrl} size={26} initialsClassName="topbar-user-av" />
      </button>
      {open ? (
        <div className="profile-card" role="menu" aria-label="Account">
          <UserAvatar
            name={session.user.name}
            avatarUrl={avatarUrl}
            size={56}
            className="profile-card-av-img"
            initialsClassName="profile-card-av"
          />
          <div className="profile-card-name">{name}</div>
          <div className="profile-card-version">{appBuildVersionLabel()}</div>
          <div className="profile-card-meta">
            {session.user.email}
            <br />
            {/* BUG-209: the current role from /api/me; the sign-in token's until it loads. */}
            {me?.role ?? (session.user.roleName || 'User')}
          </div>
          {me?.isSuperAdmin && me.org ? (
            <>
              <button
                type="button"
                role="menuitem"
                className="profile-card-org"
                aria-expanded={orgsOpen}
                onClick={() => setOrgsOpen((v) => !v)}
              >
                <i className="ti ti-building" aria-hidden />
                Organisation: {me.org.name}
                <i className="ti ti-chevron-down" aria-hidden />
              </button>
              {orgsOpen ? (
                <div className="profile-card-orgs">
                  <OrgList currentOrgId={me.org.id} onPicked={() => { setOrgsOpen(false); setOpen(false) }} />
                </div>
              ) : null}
            </>
          ) : null}
          {theme ? (
            <div className="profile-card-theme" role="none">
              <label className="profile-card-theme-switch">
                <span className="profile-card-theme-label">
                  <i className="ti ti-moon" aria-hidden />
                  Dark mode
                </span>
                <input
                  type="checkbox"
                  role="switch"
                  checked={themeKind(theme.id) === 'dark'}
                  aria-describedby="profile-card-theme-status"
                  onChange={flipTheme}
                />
                <span className="profile-card-theme-track" aria-hidden />
              </label>
              <div id="profile-card-theme-status" className="profile-card-theme-status">
                {theme.follow ? `Following your computer: ${themeLabel(theme.id)}` : `Using ${themeLabel(theme.id)}`}
                {' · '}
                <button type="button" className="profile-card-theme-more" onClick={() => openPage('/account/profile')}>
                  More themes
                </button>
              </div>
            </div>
          ) : null}
          <div className="profile-card-divider" />
          <button ref={firstItemRef} type="button" role="menuitem" className="profile-card-item" onClick={() => openPage('/account/profile')}>
            <i className="ti ti-user" aria-hidden />
            My Profile
          </button>
          <button type="button" role="menuitem" className="profile-card-item" onClick={() => openPage('/account/settings')}>
            <i className="ti ti-user-circle" aria-hidden />
            My Account
          </button>
          <button
            type="button"
            role="menuitem"
            className="profile-card-item"
            onClick={() => {
              setOpen(false)
              openReportIssue()
            }}
          >
            <i className="ti ti-message-report" aria-hidden />
            Report an issue
          </button>
          <div className="profile-card-divider" />
          <button
            type="button"
            role="menuitem"
            className="profile-card-signout"
            disabled={signingOut}
            onClick={() => void handleSignOut()}
          >
            <i className="ti ti-logout" aria-hidden />
            {signingOut ? 'Signing out…' : 'Sign out'}
          </button>
        </div>
      ) : null}
    </div>
  )
}
