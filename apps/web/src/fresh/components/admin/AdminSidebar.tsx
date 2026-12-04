'use client'

import { GuardedLink } from '@/fresh/components/UnsavedChangesGuard'
import { usePathname } from 'next/navigation'
import { useState } from 'react'
import { BUILTIN_ROLE_LEVELS } from '@/fresh/data/rbac'
import { useMe } from '@/fresh/hooks/useMe'
import {
  Activity,
  Bot,
  Building2,
  FileUp,
  FormInput,
  History,
  Info,
  Key,
  Mail,
  PanelLeftClose,
  PanelLeftOpen,
  Plug,
  Shield,
  Users,
  FolderKanban,
} from 'lucide-react'

// BUG-232: My Profile and My Account live at /account, reached from the profile menu.
const PRIMARY_NAV = [
  { href: '/admin/organization', label: 'Organisation', icon: Building2 },
  { href: '/admin/projects', label: 'Projects', icon: FolderKanban },
  { href: '/admin/users', label: 'User Management', icon: Users },
  { href: '/admin/roles', label: 'Role Management', icon: Shield },
  { href: '/admin/audit-trail', label: 'Audit Trail', icon: History },
  { href: '/admin/import-history', label: 'Import History', icon: FileUp },
  { href: '/admin/background-jobs', label: 'Background Jobs', icon: Activity },
] as const

const OPTIONAL_NAV = [
  { href: '/admin/api-keys', label: 'API Keys', icon: Key },
  { href: '/admin/mail', label: 'Email', icon: Mail },
  { href: '/admin/integrations', label: 'Integrations', icon: Plug },
  { href: '/admin/custom-fields', label: 'Custom Fields', icon: FormInput },
  // WI-113: Super Admins only (the page checks on the server too).
  { href: '/admin/automation', label: 'Automation', icon: Bot, minLevel: BUILTIN_ROLE_LEVELS['Super Admin'] },
] as const

const FOOT_NAV = [{ href: '/admin/about', label: 'About', icon: Info }] as const

/** `minLevel`: the highest role level (lower is more powerful) that sees the item; default Administrator. */
type NavItem = { href: string; label: string; icon: typeof Users; minLevel?: number }

export function AdminSidebar() {
  const pathname = usePathname()
  const [collapsed, setCollapsed] = useState(false)
  // WI-113: items by level. While /api/me loads, items for less than Administrator stay hidden.
  const { me } = useMe()
  const visible = (item: NavItem) => {
    const minLevel = item.minLevel ?? BUILTIN_ROLE_LEVELS.Administrator
    if (minLevel >= BUILTIN_ROLE_LEVELS.Administrator) return true
    return me !== null && me.roleLevel <= minLevel
  }

  function isActive(href: string) {
    return pathname === href || pathname.startsWith(`${href}/`)
  }

  function renderItems(items: readonly NavItem[]) {
    return items.filter(visible).map((item) => {
      const Icon = item.icon
      return (
        <GuardedLink
          key={item.href}
          href={item.href}
          className={`admin-sbi${isActive(item.href) ? ' on' : ''}`}
          title={item.label}
        >
          <span className="admin-sbi-icon">
            <Icon size={21} strokeWidth={2} />
          </span>
          <span className="admin-sbi-text">{item.label}</span>
        </GuardedLink>
      )
    })
  }

  return (
    <nav className={`admin-sb${collapsed ? ' collapsed' : ''}`}>
      <div className="admin-sb-nav">
        {renderItems(PRIMARY_NAV)}
        {!collapsed ? <div className="admin-sb-section-label">More</div> : null}
        {renderItems(OPTIONAL_NAV)}
      </div>
      <div className="admin-sb-foot">
        {renderItems(FOOT_NAV)}
        <button
          type="button"
          className="admin-sbi"
          title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          onClick={() => setCollapsed((v) => !v)}
          style={{ width: '100%', border: 'none', background: 'transparent', font: 'inherit' }}
        >
          <span className="admin-sbi-icon">
            {collapsed ? (
              <PanelLeftOpen size={21} strokeWidth={2} />
            ) : (
              <PanelLeftClose size={21} strokeWidth={2} />
            )}
          </span>
          <span className="admin-sbi-text">Collapse</span>
        </button>
      </div>
    </nav>
  )
}
