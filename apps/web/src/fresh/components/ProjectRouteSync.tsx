'use client'

import { Suspense, useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { ConfirmDialog } from './ConfirmDialog'
import { useFresh } from '../data/FreshProvider'
import { clearServerStateCache } from '../data/server-state-cache'
import { getProjectByKey } from '../data/project-selectors'
import { useMe } from '../hooks/useMe'
import { decideOrgLink, ORG_PARAM, withOrgParam } from '../lib/org-link'
import { DEFAULT_PROJECT_KEY, parseProjectPath, projectPath, type ModuleSlug } from '../lib/project-routes'
import { fetchOrganisations, switchRealOrganisation } from '@/lib/testlane/organisation-client'
import { TestlaneApiError } from '@/lib/testlane/project-client'

const orgKey = (pathname: string, slug: string) => `${pathname}?${slug}`

/** WI-194: a Super Admin's other-org link waiting for "Switch organisation?" to be answered. */
interface OrgLinkPrompt {
  pathname: string
  orgParam: string
  target: { id: string; name: string }
  currentOrg: { name: string }
  /** The address as opened: Switch reloads exactly this. */
  openedHref: string
  projectKey: string
  module: ModuleSlug
}

/**
 * Keeps activeProjectId in sync with /:projectKey/... URL segments.
 *
 * WI-109 (task-04): a project link may carry `?org=<org slug>`. A Super Admin's address keeps it
 * (added when missing). WI-194: opening another active org's link asks "Switch organisation?"
 * first; Switch moves them there and loads the link, Stay keeps them in their org and never opens
 * the link's project key there. For anyone else a link naming another org is a project not found,
 * and their address is never rewritten. Without `?org=`, everyone resolves exactly as before,
 * without waiting for `/api/me`.
 */
export function ProjectRouteSync() {
  const pathname = usePathname()
  const router = useRouter()
  const { state, setActiveProject, activeProject, realProjectsLoaded, notifyError, notifyInfo } = useFresh()
  const { me, loading: meLoading } = useMe()
  const redirecting = useRef(false)
  /** `?org=` values already decided for a path ("path?slug"); the key sync waits for anything else. */
  const decidedOrg = useRef(new Set<string>())
  /** A Super Admin's other-org link being checked (async); nothing rewrites the address meanwhile. */
  const pendingOrg = useRef(new Set<string>())
  const [orgDecided, setOrgDecided] = useState(0)
  /** WI-194: the other-org link whose "Switch organisation?" is open (null when none). */
  const [orgPrompt, setOrgPrompt] = useState<OrgLinkPrompt | null>(null)

  // Read active project via refs so this effect can check them without depending
  // on them. Depending on `activeProjectId` / `activeProject.key` re-runs the
  // effect when ProjectSwitcher eagerly calls setActiveProject(P2) while
  // usePathname() still says /P1 — which would immediately revert to P1 and
  // abort the in-flight router.push (BUG-01).
  const activeProjectIdRef = useRef(state.activeProjectId)
  activeProjectIdRef.current = state.activeProjectId
  const activeProjectKeyRef = useRef(activeProject?.key)
  activeProjectKeyRef.current = activeProject?.key

  /** BUG-222: the pathname whose project was last applied (or already active); a new pathname applies again. */
  const appliedPathRef = useRef<string | null>(null)

  // BUG-233: when the active project's own key changes (the Project settings page), remember the old
  // key so the URL follows the new one quietly instead of reporting the old key as not found.
  const lastActiveRef = useRef<{ id: string; key: string } | null>(null)
  const renamedRef = useRef<{ oldKey: string; newKey: string } | null>(null)
  if (activeProject) {
    const last = lastActiveRef.current
    if (last && last.id === activeProject.id && last.key !== activeProject.key) {
      renamedRef.current = { oldKey: last.key, newKey: activeProject.key }
    }
    lastActiveRef.current = { id: activeProject.id, key: activeProject.key }
  }

  /**
   * Where another org's link lands when it isn't opened: the active project, unless its key is the
   * link's key (keys repeat across orgs), then another of this org's projects; null when there is none.
   */
  const projectsById = state.projectsById
  const fallbackKeyFor = useCallback(
    (linkKey: string): string | null => {
      const preferred = activeProjectKeyRef.current ?? DEFAULT_PROJECT_KEY
      if (preferred !== linkKey) return preferred
      return Object.values(projectsById).map((p) => p.key).find((k) => k !== linkKey) ?? null
    },
    [projectsById],
  )

  useEffect(() => {
    if (pathname.startsWith('/runs/api')) return

    const parsed = parseProjectPath(pathname)
    if (!parsed) return

    // WI-109: a link naming an org waits for the effect below to decide it.
    const orgParam = new URLSearchParams(window.location.search).get(ORG_PARAM)
    if (orgParam !== null && !decidedOrg.current.has(orgKey(pathname, orgParam))) return

    const project = getProjectByKey(state, parsed.projectKey)
    if (project) {
      redirecting.current = false
      // BUG-222: apply a pathname's project once. A re-run for the same pathname (only `projectsById`
      // changed, e.g. a custom-fields sync after a switch) must not undo a switch whose push hasn't landed.
      if (appliedPathRef.current === pathname) return
      appliedPathRef.current = pathname
      if (project.id !== activeProjectIdRef.current) {
        setActiveProject(project.id)
      }
      return
    }

    // Don't redirect away from an as-yet-unrecognized project key until the
    // real-project fetch has resolved at least once.
    if (!realProjectsLoaded) return

    const renamed = renamedRef.current
    if (renamed && renamed.oldKey === parsed.projectKey) {
      const segments = pathname.split('/')
      segments[1] = renamed.newKey
      router.replace(segments.join('/'))
      return
    }

    if (redirecting.current) return
    redirecting.current = true
    const fallbackKey = activeProjectKeyRef.current ?? DEFAULT_PROJECT_KEY
    notifyError(
      `Project "${parsed.projectKey}" wasn't found — showing ${fallbackKey} instead.`,
    )
    router.replace(projectPath(fallbackKey, parsed.module))
  }, [pathname, state.projectsById, setActiveProject, router, realProjectsLoaded, notifyError, orgDecided])

  // WI-109: decide a `?org=` link once /api/me is known (only when the parameter is present).
  useEffect(() => {
    if (pathname.startsWith('/runs/api')) return
    const parsed = parseProjectPath(pathname)
    if (!parsed) return
    const orgParam = new URLSearchParams(window.location.search).get(ORG_PARAM)
    if (orgParam === null || decidedOrg.current.has(orgKey(pathname, orgParam))) return
    if (pendingOrg.current.has(orgKey(pathname, orgParam))) return
    if (meLoading) return
    // The address as opened: a switch reloads exactly this, whatever happens to the address meanwhile.
    const openedHref = window.location.pathname + window.location.search + window.location.hash
    const markDecided = (...slugs: string[]) => {
      for (const slug of slugs) decidedOrg.current.add(orgKey(pathname, slug))
      setOrgDecided((n) => n + 1)
    }
    if (!me?.org) {
      markDecided(orgParam)
      return
    }
    const currentOrg = me.org
    const decision = decideOrgLink({
      isSuperAdmin: me.isSuperAdmin,
      currentSlug: currentOrg.slug,
      paramSlug: orgParam,
      // A Super Admin's other-org link is checked against the active orgs below, once fetched.
      knownActiveSlugs: null,
    })
    if (decision === 'open') {
      markDecided(orgParam)
      return
    }
    if (decision === 'not-found') {
      // Another org's link: the not-found path, and never the user's own project with the same key.
      decidedOrg.current.add(orgKey(pathname, orgParam))
      if (redirecting.current) return
      redirecting.current = true
      const fallbackKey = fallbackKeyFor(parsed.projectKey)
      if (fallbackKey) {
        notifyError(`Project "${parsed.projectKey}" wasn't found — showing ${fallbackKey} instead.`)
        router.replace(projectPath(fallbackKey, parsed.module))
      } else {
        notifyError(`Project "${parsed.projectKey}" wasn't found.`)
        router.replace('/project-not-found')
      }
      return
    }
    // A Super Admin's link to another org: ask before switching if it's active (WI-194), else stay
    // and say so. The link stays pending until answered, so its project never loads behind the dialog.
    pendingOrg.current.add(orgKey(pathname, orgParam))
    const stay = () => {
      pendingOrg.current.delete(orgKey(pathname, orgParam))
      notifyError(`Organisation "${orgParam}" wasn't found — staying in ${currentOrg.name}.`)
      markDecided(orgParam, currentOrg.slug)
      router.replace(pathname + withOrgParam(window.location.search, currentOrg.slug) + window.location.hash)
    }
    void fetchOrganisations()
      .then(async (orgs) => {
        const active = orgs.filter((o) => o.isActive)
        const next = decideOrgLink({
          isSuperAdmin: true,
          currentSlug: currentOrg.slug,
          paramSlug: orgParam,
          knownActiveSlugs: active.map((o) => o.slug),
        })
        const target = active.find((o) => o.slug === orgParam)
        if (next !== 'switch' || !target) return stay()
        setOrgPrompt({
          pathname,
          orgParam,
          target: { id: target.id, name: target.name },
          currentOrg: { name: currentOrg.name },
          openedHref,
          projectKey: parsed.projectKey,
          module: parsed.module,
        })
      })
      .catch(stay)
  }, [pathname, me, meLoading, router, notifyError, fallbackKeyFor])

  /**
   * WI-194 Stay: keep the user in their org. The link is decided without bumping `orgDecided`, so the
   * key sync never resolves the link's key here (A's same-key project never becomes active, even
   * briefly); the address goes to the fallback with no query, which drops a notification's folder too.
   */
  const stayInCurrentOrg = (prompt: OrgLinkPrompt, notice: boolean) => {
    setOrgPrompt(null)
    pendingOrg.current.delete(orgKey(prompt.pathname, prompt.orgParam))
    decidedOrg.current.add(orgKey(prompt.pathname, prompt.orgParam))
    if (notice) notifyInfo(`Stayed in ${prompt.currentOrg.name}.`)
    const fallbackKey = fallbackKeyFor(prompt.projectKey)
    router.replace(fallbackKey ? projectPath(fallbackKey, prompt.module) : '/project-not-found')
  }

  /** WI-194 Switch: what an other-org link did before it asked (switch, clear the cache, load the link). */
  const switchToLinkOrg = async (prompt: OrgLinkPrompt) => {
    setOrgPrompt(null)
    try {
      await switchRealOrganisation(prompt.target.id)
    } catch (err) {
      notifyError(err instanceof TestlaneApiError ? err.message : 'Couldn’t switch organisation.')
      stayInCurrentOrg(prompt, false)
      return
    }
    clearServerStateCache()
    window.location.assign(prompt.openedHref)
  }

  return (
    <>
      <Suspense fallback={null}>
        <OrgParamKeeper decidedOrg={decidedOrg} pendingOrg={pendingOrg} orgDecided={orgDecided} />
      </Suspense>
      <ConfirmDialog
        open={orgPrompt !== null}
        title="Switch organisation?"
        severity="neutral"
        icon="ti-building"
        message={
          orgPrompt
            ? `This link is in ${orgPrompt.target.name}. You're working in ${orgPrompt.currentOrg.name}. Switching applies to this browser; your API tokens stay in your home organisation.`
            : ''
        }
        cancelLabel={orgPrompt ? `Stay in ${orgPrompt.currentOrg.name}` : 'Stay'}
        confirmLabel={orgPrompt ? `Switch to ${orgPrompt.target.name}` : 'Switch'}
        onCancel={() => {
          if (orgPrompt) stayInCurrentOrg(orgPrompt, true)
        }}
        onConfirm={() => {
          if (orgPrompt) void switchToLinkOrg(orgPrompt)
        }}
      />
    </>
  )
}

/**
 * WI-109: a Super Admin's project address always says which org it is in. Reads the query with
 * useSearchParams (in its own Suspense boundary) so it also re-adds `?org=` when a screen rewrites
 * its address without it (the Test Runs deep links use native replaceState).
 */
function OrgParamKeeper({
  decidedOrg,
  pendingOrg,
  orgDecided,
}: {
  decidedOrg: MutableRefObject<Set<string>>
  pendingOrg: MutableRefObject<Set<string>>
  orgDecided: number
}) {
  const pathname = usePathname()
  const search = useSearchParams().toString()
  const { me } = useMe()
  useEffect(() => {
    if (!me?.isSuperAdmin || !me.org) return
    if (pathname.startsWith('/runs/api') || !parseProjectPath(pathname)) return
    const current = new URLSearchParams(search).get(ORG_PARAM)
    if (current === me.org.slug) return
    // Another value is ProjectRouteSync's to decide (switch, or "wasn't found").
    if (current !== null && !decidedOrg.current.has(orgKey(pathname, current))) return
    if (current !== null && pendingOrg.current.has(orgKey(pathname, current))) return
    decidedOrg.current.add(orgKey(pathname, me.org.slug))
    // Native replaceState (synced into the router by Next): only the query changes, no navigation,
    // so screens that write their own address aren't re-rendered.
    window.history.replaceState(null, '', pathname + withOrgParam(search, me.org.slug) + window.location.hash)
  }, [pathname, search, me, decidedOrg, pendingOrg, orgDecided])
  return null
}
