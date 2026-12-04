'use client'

import Link from 'next/link'
import { useState, type ReactNode } from 'react'
import { ModuleSwitcher } from './ModuleSwitcher'
import { SearchModal } from './SearchModal'

interface Breadcrumb {
  label: string
  href?: string
}

interface TestlaneTopbarProps {
  breadcrumbs: Breadcrumb[]
  subtitle?: string
  actions?: ReactNode
  showSearch?: boolean
  searchPlaceholder?: string
}

export function TestlaneTopbar({
  breadcrumbs,
  subtitle,
  actions,
  showSearch = true,
  searchPlaceholder = 'Search…',
}: TestlaneTopbarProps) {
  const [searchOpen, setSearchOpen] = useState(false)

  return (
    <>
      <header className="testlane-topbar testlane-topbar-full">
        <ModuleSwitcher />
        <div className="testlane-bc">
          {breadcrumbs.map((crumb, i) => (
            <span key={crumb.label} className="testlane-bc-part">
              {i > 0 ? <span className="testlane-bc-sep">/</span> : null}
              {crumb.href ? (
                <Link href={crumb.href} className="testlane-bc-link">
                  {crumb.label}
                </Link>
              ) : (
                <span className="testlane-bc-cur">{crumb.label}</span>
              )}
            </span>
          ))}
          {subtitle ? (
            <>
              <span className="testlane-bc-sep">·</span>
              <span className="testlane-bc-sub">{subtitle}</span>
            </>
          ) : null}
        </div>
        <div className="testlane-topbar-actions">
          {showSearch ? (
            <button type="button" className="search-trigger" onClick={() => setSearchOpen(true)}>
              <i className="ti ti-search" />
              <span style={{ flex: 1 }}>{searchPlaceholder}</span>
              <span className="kbd">⌘K</span>
            </button>
          ) : null}
          {actions}
        </div>
      </header>
      <SearchModal open={searchOpen} onClose={() => setSearchOpen(false)} />
    </>
  )
}
