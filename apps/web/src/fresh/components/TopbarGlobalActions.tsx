'use client'

import { useEffect, useRef } from 'react'
import { useFresh } from '../data/FreshProvider'
import { NotificationsPanel } from './NotificationsPanel'
import { useFreshUI } from '../hooks/useFreshUI'
import { useNotifications } from '../hooks/useNotifications'
import { useOpenHelp } from '../hooks/useOpenHelp'
import { roleBlockedTitle, useRealProjectRole } from '../hooks/useRealProjectRole'

export function TopbarGlobalActions() {
  const {
    openCreateCase,
    openCreateRun,
    notificationsOpen,
    openNotifications,
    closeNotifications,
  } = useFreshUI()
  const { unreadCount } = useNotifications()
  const { activeProject } = useFresh()
  const { canCreateCases, canCreateRuns, loaded: roleLoaded, failed: roleFailed } = useRealProjectRole(activeProject.id)
  // BUG-507: dimmed for the role, the title says why (BUG-512 when the role couldn't be read).
  const roleRead = { loaded: roleLoaded, failed: roleFailed }
  const openHelp = useOpenHelp()
  const notifRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    function onDoc(e: MouseEvent) {
      if (notifRef.current && !notifRef.current.contains(e.target as Node)) {
        closeNotifications()
      }
    }
    document.addEventListener('mousedown', onDoc)
    return () => document.removeEventListener('mousedown', onDoc)
  }, [closeNotifications])

  return (
    <div className="tb-global-actions">
      <button
        type="button"
        className="btn btn-neutral tb-action-btn"
        onClick={() => {
          if (canCreateCases) openCreateCase()
        }}
        title={(canCreateCases ? undefined : roleBlockedTitle(roleRead, "Your role can't create test cases.")) ?? 'New test case'}
        aria-label="New test case"
        aria-disabled={!canCreateCases}
        style={!canCreateCases ? { opacity: 0.55, cursor: 'not-allowed' } : undefined}
      >
        <i className="ti ti-file-plus" aria-hidden />
        <span className="tb-actions-label">New test case</span>
      </button>
      <button
        type="button"
        className="btn btn-p tb-action-btn"
        onClick={() => {
          if (canCreateRuns) openCreateRun()
        }}
        title={(canCreateRuns ? undefined : roleBlockedTitle(roleRead, "Your role can't create test runs.")) ?? 'New test run'}
        aria-label="New test run"
        aria-disabled={!canCreateRuns}
        style={!canCreateRuns ? { opacity: 0.55, cursor: 'not-allowed' } : undefined}
      >
        <i className="ti ti-player-play" aria-hidden />
        <span className="tb-actions-label">New test run</span>
      </button>
      <div className="ntf-anchor" ref={notifRef}>
        <button
          type="button"
          className={`tb-icon-btn${notificationsOpen ? ' open' : ''}`}
          title="Notifications"
          aria-label={unreadCount > 0 ? `Notifications, ${unreadCount} unread` : 'Notifications'}
          aria-haspopup="dialog"
          aria-expanded={notificationsOpen}
          onClick={() => (notificationsOpen ? closeNotifications() : openNotifications())}
        >
          <i className="ti ti-bell" />
          {unreadCount > 0 ? <span className="ntf-bell-dot" aria-hidden /> : null}
        </button>
        {notificationsOpen ? <NotificationsPanel /> : null}
      </div>
      <button type="button" className="tb-icon-btn" title="Help (?)" aria-label="Help" onClick={openHelp}>
        <i className="ti ti-help-circle" />
      </button>
    </div>
  )
}
