'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { useConfirmUnsaved } from '@/fresh/components/UnsavedChangesGuard'
import { useFresh } from '@/fresh/data/FreshProvider'
import { IMPORT_SWITCH_PROMPT } from '@/fresh/hooks/useGoToProject'
import { useMe } from '@/fresh/hooks/useMe'
import { clearServerStateCache } from '@/fresh/data/server-state-cache'
import { projectPath } from '@/fresh/lib/project-routes'
import { fetchOrganisations, switchRealOrganisation, type RealOrganisation } from '@/lib/testlane/organisation-client'
import { fetchRealProjects, TestlaneApiError } from '@/lib/testlane/project-client'

/**
 * WI-109: a Super Admin works in one org at a time. Switching goes through the same guards as
 * changing project (a running import, then unsaved changes), clears the browser's cache of
 * server state and does a full page load, so nothing from the old org stays on screen.
 * Pure UI preferences (`testlane-ui-prefs-v1`, `testlane-runs-auto-advance`, the plans Recycle Bin
 * flag) stay.
 */
export function useSwitchOrg(): (org: { id: string }) => void {
  const confirmDiscard = useConfirmUnsaved()
  const { notifyError } = useFresh()

  const doSwitch = useCallback(
    async (orgId: string) => {
      try {
        await switchRealOrganisation(orgId)
      } catch (err) {
        notifyError(err instanceof TestlaneApiError ? err.message : 'Couldn’t switch organisation.')
        return
      }
      let target = window.location.pathname + window.location.search
      if (!window.location.pathname.startsWith('/admin')) {
        target = '/admin/organization'
        try {
          const projects = await fetchRealProjects()
          const first = [...projects].sort((a, b) => a.name.localeCompare(b.name))[0]
          if (first) target = projectPath(first.slug.toUpperCase(), 'dashboard')
        } catch {
          /* land on the Organisation page */
        }
      }
      clearServerStateCache()
      window.location.assign(target)
    },
    [notifyError],
  )

  return useCallback(
    (org: { id: string }) => {
      const run = () => void doSwitch(org.id)
      // The import prompt first; confirming it switches without asking again (as useGoToProject does).
      if (confirmDiscard(run, IMPORT_SWITCH_PROMPT)) {
        if (confirmDiscard(run)) run()
      }
    },
    [confirmDiscard, doSwitch],
  )
}

/** Active orgs by name, the current one highlighted. Loaded when first shown. */
export function OrgList({ currentOrgId, onPicked }: { currentOrgId: string; onPicked: () => void }) {
  const switchOrg = useSwitchOrg()
  const [orgs, setOrgs] = useState<RealOrganisation[] | null>(null)
  const [error, setError] = useState(false)

  useEffect(() => {
    let cancelled = false
    fetchOrganisations()
      .then((list) => {
        if (!cancelled) setOrgs(list.filter((o) => o.isActive).sort((a, b) => a.name.localeCompare(b.name)))
      })
      .catch(() => {
        if (!cancelled) setError(true)
      })
    return () => {
      cancelled = true
    }
  }, [])

  return (
    <div className="proj-dd-list org-list" role="menu" aria-label="Organisations">
      {error ? <div className="proj-dd-empty">Couldn&apos;t load organisations.</div> : null}
      {!orgs && !error ? <div className="proj-dd-empty">Loading…</div> : null}
      {orgs?.map((o) => (
        <button
          key={o.id}
          type="button"
          role="menuitemradio"
          aria-checked={o.id === currentOrgId}
          className={`proj-item${o.id === currentOrgId ? ' active' : ''}`}
          onClick={() => {
            onPicked()
            if (o.id !== currentOrgId) switchOrg(o)
          }}
        >
          <i className="ti ti-building" aria-hidden />
          <span className="proj-item-name">{o.name}</span>
          <span className="proj-item-key">{o.slug}</span>
        </button>
      ))}
    </div>
  )
}

/** The org pill before the project switcher: Super Admins only; nothing at all for anyone else. */
export function OrgPill() {
  const { me } = useMe()
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    function onDown(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false)
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  if (!me?.isSuperAdmin || !me.org) return null
  return (
    <div className="proj-switcher org-pill" ref={ref}>
      <button
        type="button"
        className="proj-btn org-pill-btn"
        aria-haspopup="menu"
        aria-expanded={open}
        title={`Organisation: ${me.org.name}`}
        onClick={() => setOpen((v) => !v)}
      >
        <i className="ti ti-building" style={{ fontSize: 15, color: 'var(--text3)' }} />
        <span className="pn">{me.org.name}</span>
        <i className="ti ti-chevron-down" />
      </button>
      {open ? (
        <div className="proj-dd open">
          <div className="proj-dd-hd">Organisations</div>
          <OrgList currentOrgId={me.org.id} onPicked={() => setOpen(false)} />
        </div>
      ) : null}
    </div>
  )
}
