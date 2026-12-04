'use client'

import type { ReactNode } from 'react'
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { ArrowLeft, User, UserCircle } from 'lucide-react'
import { GuardedLink } from '@/fresh/components/UnsavedChangesGuard'
import { useFresh } from '@/fresh/data/FreshProvider'
import { DEFAULT_PROJECT_KEY, projectPath } from '@/fresh/lib/project-routes'

const ACCOUNT_NAV = [
  { href: '/account/profile', label: 'My Profile', icon: User },
  { href: '/account/settings', label: 'My Account', icon: UserCircle },
] as const

/**
 * BUG-232: the shell for /account/*, built from the admin look (admin.css) so the pages keep
 * exactly their old appearance: a top bar with Back to Testlane only, and a two-item sidebar.
 * Nothing of the Admin area shows here.
 */
export function AccountShell({ children }: { children: ReactNode }) {
  const { activeProject } = useFresh()
  const pathname = usePathname()
  // No project key in the URL: the persisted active project, else DEFAULT_PROJECT_KEY (as AdminTopBar).
  const backHref = projectPath(activeProject?.key || DEFAULT_PROJECT_KEY, 'dashboard')

  return (
    <div className="admin-app">
      <header className="admin-topbar">
        <Link href={backHref} className="admin-back">
          <ArrowLeft size={16} strokeWidth={2} />
          Back to Testlane
        </Link>
      </header>
      <div className="admin-body">
        <nav className="admin-sb" aria-label="Your account">
          <div className="admin-sb-nav">
            {ACCOUNT_NAV.map((item) => {
              const Icon = item.icon
              const active = pathname === item.href || pathname.startsWith(`${item.href}/`)
              return (
                <GuardedLink key={item.href} href={item.href} className={`admin-sbi${active ? ' on' : ''}`} title={item.label}>
                  <span className="admin-sbi-icon">
                    <Icon size={21} strokeWidth={2} />
                  </span>
                  <span className="admin-sbi-text">{item.label}</span>
                </GuardedLink>
              )
            })}
          </div>
        </nav>
        <main className="admin-main">{children}</main>
      </div>
    </div>
  )
}
