'use client'

import { GuardedLink } from '@/fresh/components/UnsavedChangesGuard'
import { type ReactNode } from 'react'
import { useFreshUI } from '../hooks/useFreshUI'
import { useModKeyLabel } from '../hooks/useModKeyLabel'
import { OrgPill } from './OrgSwitcher'
import { ProjectSwitcher } from './ProjectSwitcher'
import { TopbarGlobalActions } from './TopbarGlobalActions'
import { UserMenu } from './UserMenu'

export interface Breadcrumb {
  label: string
  href?: string
}

interface FreshTopbarProps {
  breadcrumbs: Breadcrumb[]
  subtitle?: string
  actions?: ReactNode
  searchPlaceholder?: string
  searchWidth?: number | string
  showSearch?: boolean
}

export function FreshTopbar({
  breadcrumbs,
  subtitle,
  actions,
  searchPlaceholder = 'Search test cases, runs, plans…',
  searchWidth,
  showSearch = true,
}: FreshTopbarProps) {
  const { openSearch } = useFreshUI()
  const modKey = useModKeyLabel()

  return (
    <div className="topbar">
      <OrgPill />
      <ProjectSwitcher />
      <div className="bc">
        {breadcrumbs.map((crumb, i) => (
          <span key={`${crumb.label}-${i}`} style={{ display: 'contents' }}>
            {i > 0 ? <span className="sep">/</span> : null}
            {crumb.href ? (
              <GuardedLink href={crumb.href} className="bc-link">
                {crumb.label}
              </GuardedLink>
            ) : (
              <span className="cur">{crumb.label}</span>
            )}
          </span>
        ))}
        {subtitle ? (
          <>
            <span className="sep">·</span>
            <span style={{ fontSize: 11, color: 'var(--text3)' }}>{subtitle}</span>
          </>
        ) : null}
      </div>
      <div className="ta">
        {showSearch ? (
          <button
            type="button"
            className="search-trigger"
            style={searchWidth ? { maxWidth: searchWidth, minWidth: searchWidth, flex: '0 1 auto' } : undefined}
            onClick={openSearch}
          >
            <i className="ti ti-search" />
            <span className="search-trigger-label" style={{ textAlign: 'left' }}>{searchPlaceholder}</span>
            {modKey ? <span className="kbd">{modKey === '⌘' ? '⌘K' : 'Ctrl K'}</span> : null}
          </button>
        ) : null}
        {actions}
        <TopbarGlobalActions />
        <UserMenu />
      </div>
    </div>
  )
}
