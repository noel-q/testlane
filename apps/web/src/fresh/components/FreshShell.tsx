'use client'

import { GuardedLink } from '@/fresh/components/UnsavedChangesGuard'
import { usePathname } from 'next/navigation'
import { useSession } from 'next-auth/react'
import { useState, type ReactNode } from 'react'
import { TestlaneMark } from '../assets/TestlaneMark'
import { useProjectHref } from '../hooks/useProjectHref'
import { useResizablePanes } from '../hooks/useResizablePanes'
import { useUiPreferences } from '../hooks/useUiPreferences'
import { useMe } from '../hooks/useMe'
import { useSupportCounts } from './support/useSupportCounts'
import { getModuleFromPathname } from '../lib/project-routes'
import type { ModuleSlug } from '../lib/project-routes'

const TESTING_NAV: { module: ModuleSlug; label: string; icon: string }[] = [
  { module: 'cases', label: 'Test Cases', icon: 'ti-file-description' },
  { module: 'plans', label: 'Test Plans', icon: 'ti-clipboard-list' },
  { module: 'testruns', label: 'Test Runs', icon: 'ti-player-play' },
]

const TRACEABILITY_NAV: { module: ModuleSlug; label: string; icon: string }[] = [
  { module: 'requirements', label: 'Requirements', icon: 'ti-list-details' },
  { module: 'defects', label: 'Defects', icon: 'ti-bug' },
  { module: 'reports', label: 'Reports', icon: 'ti-chart-bar' },
  { module: 'audit', label: 'Audit Trail', icon: 'ti-history' },
  { module: 'help', label: 'Help', icon: 'ti-help-circle' },
]

function NavItem({
  href,
  active,
  icon,
  label,
}: {
  href: string
  active: boolean
  icon: string
  label: string
}) {
  return (
    <GuardedLink href={href} className={`sbi${active ? ' on' : ''}`} title={label}>
      <i className={`ti ${icon}`} />
      <span className="sbi-text"> {label}</span>
    </GuardedLink>
  )
}

export function FreshShell({ children }: { children: ReactNode }) {
  const pathname = usePathname()
  const projectHref = useProjectHref()
  const { data: session } = useSession()
  const [collapsed, setCollapsed] = useState(false)
  useResizablePanes()
  useUiPreferences(session?.user?.id)

  const currentModule = getModuleFromPathname(pathname)
  const passwordExpiresInDays = session?.user?.passwordExpiresInDays
  const showPasswordWarning =
    typeof passwordExpiresInDays === 'number' && passwordExpiresInDays >= 0

  function isOn(module: ModuleSlug) {
    return currentModule === module
  }

  const isAdmin = pathname.startsWith('/admin')
  const { me } = useMe()
  // N-WI-22: support staff, Super Admins included (the server sends them `support` too; Noel, 2026-11-25).
  const isSupport = Boolean(me?.support)
  const newTickets = useSupportCounts(isSupport)?.new ?? 0

  return (
    <div id="app">
      <nav className={`sb${collapsed ? ' collapsed' : ''}`}>
        <div className="sb-logo">
          <div className="sb-mark">
            <TestlaneMark />
          </div>
          <div className="sb-name">
            Testlane
            <small>QA Workspace</small>
          </div>
          <button
            type="button"
            className="sb-toggle"
            title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            onClick={() => setCollapsed((v) => !v)}
          >
            <i className={`ti ${collapsed ? 'ti-layout-sidebar-right-collapse' : 'ti-layout-sidebar-left-collapse'}`} />
          </button>
        </div>

        <div className="sb-scroll">
          <div className="sb-sec">
            <NavItem
              href={projectHref('dashboard')}
              active={isOn('dashboard')}
              icon="ti-layout-dashboard"
              label="Dashboard"
            />
            <NavItem
              href={projectHref('mywork')}
              active={isOn('mywork')}
              icon="ti-user-check"
              label="My Work"
            />
          </div>

          <div className="sb-sec">
            <div className="sb-lbl">Testing</div>
            {TESTING_NAV.map((item) => (
              <NavItem
                key={item.module}
                href={projectHref(item.module)}
                active={isOn(item.module)}
                icon={item.icon}
                label={item.label}
              />
            ))}
          </div>

          <div className="sb-sec">
            <div className="sb-lbl">Traceability</div>
            {TRACEABILITY_NAV.map((item) => (
              <NavItem
                key={item.module}
                href={projectHref(item.module)}
                active={isOn(item.module)}
                icon={item.icon}
                label={item.label}
              />
            ))}
          </div>

          <div className="sb-sp" />
        </div>
        <div className="sb-div" />

        <div className="sb-sec" style={{ paddingBottom: 0 }}>
          {/* N-WI-22: the support desk, with the New queue's count, for support staff and Super Admins. */}
          {isSupport ? (
            <GuardedLink href="/support" className="sbi" title="Tickets">
              <i className="ti ti-lifebuoy" />
              <span className="sbi-text"> Tickets</span>
              {newTickets ? (
                <span className="sbi-count" aria-label={`${newTickets} new tickets`}>
                  {newTickets}
                </span>
              ) : null}
            </GuardedLink>
          ) : null}
          {/* CONSOL-01: every project's settings are in Admin → Projects; /:key/settings is the active project's
              settings page for anyone with projects.edit on it, opened from the project menu (BUG-233).
              BUG-232: shown only to Administrators and Super Admins (org level ≤ 1), hidden while unknown. */}
          {me && me.roleLevel <= 1 ? (
            <GuardedLink href="/admin" className={`sbi${isAdmin ? ' on' : ''}`} title="Admin">
              <i className="ti ti-shield-cog" />
              <span className="sbi-text"> Admin</span>
            </GuardedLink>
          ) : null}
        </div>

      </nav>

      <div className="main">
        {showPasswordWarning ? (
          <div
            role="status"
            style={{
              margin: '12px 16px 0',
              padding: '10px 14px',
              borderRadius: 6,
              background: 'var(--notice-bg)',
              border: '1px solid var(--notice-border)',
              color: 'var(--notice-text)',
              fontSize: 14,
            }}
          >
            Your password expires in {passwordExpiresInDays} day
            {passwordExpiresInDays === 1 ? '' : 's'}.{' '}
            <GuardedLink href="/account/settings">Change it in My Account</GuardedLink>
            {' · '}
            <GuardedLink href="/forgot-password">Reset via email</GuardedLink>
          </div>
        ) : null}
        {children}
      </div>
    </div>
  )
}
