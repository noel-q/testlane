import type { ReactNode } from 'react'
import { TestlaneMark } from './TestlaneMark'

interface RunsAppShellProps {
  children: ReactNode
  topbarActions?: ReactNode
}

const NAV_ITEMS = [
  { label: 'Dashboard', disabled: true },
  { label: 'Test Cases', disabled: true },
  { label: 'Test Plans', disabled: true },
  { label: 'Test Runs', active: true },
  { label: 'Reports', disabled: true, soon: true },
] as const

export function RunsAppShell({ children, topbarActions }: RunsAppShellProps) {
  return (
    <div className="testlane-app">
      <nav className="testlane-sb" aria-label="Main navigation">
        <div className="testlane-sb-logo">
          <div className="testlane-sb-mark">
            <TestlaneMark />
          </div>
          <div className="testlane-sb-name">
            testlane
            <small>QA Workspace</small>
          </div>
        </div>

        <div className="testlane-sb-sec">
          <div className="testlane-sb-lbl">Workspace</div>
          <div className="testlane-sbi testlane-sbi-disabled">Dashboard</div>
        </div>

        <div className="testlane-sb-sec">
          <div className="testlane-sb-lbl">Platform</div>
          {NAV_ITEMS.map((item) => (
            <div
              key={item.label}
              className={[
                'testlane-sbi',
                'active' in item && item.active ? 'testlane-sbi-on' : '',
                'disabled' in item && item.disabled ? 'testlane-sbi-disabled' : '',
              ]
                .filter(Boolean)
                .join(' ')}
            >
              {item.label}
              {'soon' in item && item.soon ? (
                <span className="testlane-sbi-soon">Planned</span>
              ) : null}
            </div>
          ))}
        </div>

        <div className="testlane-sb-sec">
          <div className="testlane-sb-lbl">Pinned Modules</div>
          <div className="testlane-sb-sub testlane-sb-sub-on">
            <span className="testlane-sb-dot" />
            Web App
          </div>
          <div className="testlane-sb-sub">
            <span className="testlane-sb-dot" />
            Mobile App
          </div>
        </div>

        <div className="testlane-sb-spacer" />

        <div className="testlane-sb-foot">
          <div className="testlane-sb-av">PN</div>
          <div>
            <div className="testlane-sb-uname">Elena Voss</div>
            <div className="testlane-sb-urole">Contributor · dev</div>
          </div>
        </div>
      </nav>

      <div className="testlane-main">
        <header className="testlane-topbar">
          <div className="testlane-proj">
            <span className="testlane-proj-icon" aria-hidden>
              ◫
            </span>
            <span className="testlane-proj-name">Web App</span>
            <span className="testlane-proj-tag">Module</span>
          </div>
          <div className="testlane-bc">
            <span className="testlane-bc-muted">Platform</span>
            <span className="testlane-bc-sep">/</span>
            <span className="testlane-bc-cur">Test runs</span>
          </div>
          <div className="testlane-topbar-actions">{topbarActions}</div>
        </header>
        {children}
      </div>
    </div>
  )
}
