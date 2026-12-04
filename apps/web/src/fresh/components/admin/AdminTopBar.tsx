'use client'

import { ArrowLeft } from 'lucide-react'
import { GuardedLink } from '@/fresh/components/UnsavedChangesGuard'
import { useFresh } from '@/fresh/data/FreshProvider'
import { useMe } from '@/fresh/hooks/useMe'
import { OrgList } from '../OrgSwitcher'
import { useEffect, useRef, useState } from 'react'
import { DEFAULT_PROJECT_KEY, projectPath } from '@/fresh/lib/project-routes'

export function AdminTopBar() {
  const { activeProject } = useFresh()
  // WI-109: the org the user is working in, from the server (not browser-only settings).
  const { me } = useMe()
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    function onDown(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [open])
  // /admin/* has no project key in the URL. The persisted active project is
  // authoritative here — fall back to DEFAULT_PROJECT_KEY only when none is set.
  const backHref = projectPath(activeProject?.key || DEFAULT_PROJECT_KEY, 'dashboard')

  return (
    <header className="admin-topbar">
      {/* WI-145: leaving Admin asks about unsaved edits, as the admin sidebar's links do. */}
      <GuardedLink href={backHref} className="admin-back">
        <ArrowLeft size={16} strokeWidth={2} />
        Back to Testlane
      </GuardedLink>
      <div className="admin-topbar-div" />
      {me?.org && me.isSuperAdmin ? (
        // WI-109: a Super Admin switches org from here too (the same list as the profile menu).
        <div className="proj-switcher" ref={ref}>
          <button type="button" className="admin-org admin-org-btn" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
            Current organisation: {me.org.name} <i className="ti ti-chevron-down" aria-hidden />
          </button>
          {open ? (
            <div className="proj-dd open">
              <div className="proj-dd-hd">Organisations</div>
              <OrgList currentOrgId={me.org.id} onPicked={() => setOpen(false)} />
            </div>
          ) : null}
        </div>
      ) : me?.org ? (
        <span className="admin-org">Current organisation: {me.org.name}</span>
      ) : null}
    </header>
  )
}
