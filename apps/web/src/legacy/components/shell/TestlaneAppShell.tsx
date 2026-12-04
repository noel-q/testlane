'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { useState, type ReactNode } from 'react'
import { TestlaneMark } from '@/components/runs/TestlaneMark'

const PLATFORM_NAV = [
  { href: '/cases', label: 'Test Cases', icon: 'ti-file-description' },
  { href: '/plans', label: 'Test Plans', icon: 'ti-clipboard-list' },
  { href: '/runs', label: 'Test Runs', icon: 'ti-player-play' },
] as const

interface TestlaneAppShellProps {
  children: ReactNode
}

export function TestlaneAppShell({ children }: TestlaneAppShellProps) {
  const pathname = usePathname()
  const [collapsed, setCollapsed] = useState(false)

  return (
    <div className="testlane-app">
      <nav
        className={`testlane-sb${collapsed ? ' testlane-sb-collapsed' : ''}`}
        aria-label="Main navigation"
      >
        <div className="testlane-sb-logo">
          <div className="testlane-sb-mark">
            <TestlaneMark />
          </div>
          <div className="testlane-sb-name">
            testlane
            <small>QA Workspace</small>
          </div>
          <button
            type="button"
            className="testlane-sb-toggle"
            title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            onClick={() => setCollapsed((v) => !v)}
          >
            <i className={`ti ${collapsed ? 'ti-layout-sidebar-left-expand' : 'ti-layout-sidebar-left-collapse'}`} />
          </button>
        </div>

        <div className="testlane-sb-sec">
          <div className="testlane-sb-lbl">Workspace</div>
          <Link
            href="/dashboard"
            className={`testlane-sbi testlane-sbi-link${pathname === '/dashboard' ? ' testlane-sbi-on' : ''}`}
            title="Dashboard"
          >
            <i className="ti ti-layout-dashboard" />
            <span className="testlane-sbi-text">Dashboard</span>
          </Link>
        </div>

        <div className="testlane-sb-sec">
          <div className="testlane-sb-lbl">Core Platform</div>
          {PLATFORM_NAV.map((item) => (
            <Link
              key={item.href}
              href={item.href}
              className={`testlane-sbi testlane-sbi-link${pathname.startsWith(item.href) ? ' testlane-sbi-on' : ''}`}
              title={item.label}
            >
              <i className={`ti ${item.icon}`} />
              <span className="testlane-sbi-text">{item.label}</span>
            </Link>
          ))}
          <div className="testlane-sbi testlane-sbi-disabled" title="Reports">
            <i className="ti ti-chart-bar" />
            <span className="testlane-sbi-text">Reports</span>
            <span className="testlane-sbi-soon">Planned</span>
          </div>
        </div>

        <div className="testlane-sb-sec">
          <div className="testlane-sb-lbl">Pinned Modules</div>
          <div className="testlane-sb-sub" title="Mobile App Module">
            <span className="testlane-sb-dot" />
            <span className="testlane-sbi-text">Mobile App Module</span>
          </div>
          <div className="testlane-sb-sub" title="API Gateway">
            <span className="testlane-sb-dot" />
            <span className="testlane-sbi-text">API Gateway</span>
          </div>
          <div className="testlane-sb-sub testlane-sb-sub-muted" title="Add shortcut">
            <i className="ti ti-plus" />
            <span className="testlane-sbi-text">Add shortcut</span>
          </div>
        </div>

        <div className="testlane-sb-spacer" />
        <div className="testlane-sb-div" />

        <div className="testlane-sb-sec testlane-sb-sec-foot">
          <Link
            href="/audit"
            className={`testlane-sbi testlane-sbi-link${pathname === '/audit' ? ' testlane-sbi-on' : ''}`}
            title="Audit History"
          >
            <i className="ti ti-history" />
            <span className="testlane-sbi-text">Audit History</span>
          </Link>
          <div className="testlane-sbi testlane-sbi-muted" title="Defects">
            <i className="ti ti-bug" />
            <span className="testlane-sbi-text">Defects</span>
          </div>
          <div className="testlane-sbi testlane-sbi-disabled" title="Integrations">
            <i className="ti ti-plug" />
            <span className="testlane-sbi-text">Integrations</span>
            <span className="testlane-sbi-soon">Planned</span>
          </div>
          <div className="testlane-sbi testlane-sbi-muted" title="Settings">
            <i className="ti ti-settings" />
            <span className="testlane-sbi-text">Settings</span>
          </div>
        </div>

        <div className="testlane-sb-foot">
          <div className="testlane-sb-av">NQ</div>
          <div className="testlane-sb-user">
            <div className="testlane-sb-uname">Noel Quadri</div>
            <div className="testlane-sb-urole">Super Admin</div>
          </div>
        </div>
      </nav>

      <div className="testlane-main">{children}</div>
    </div>
  )
}
