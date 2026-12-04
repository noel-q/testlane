'use client'

import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { FreshTopbar } from '../components/FreshTopbar'
import { HelpMarkdown } from '../components/HelpMarkdown'
import { useFresh } from '../data/FreshProvider'
import { useMe } from '../hooks/useMe'
import { useModKeyLabel } from '../hooks/useModKeyLabel'
import { projectBreadcrumbs } from '../lib/project-breadcrumbs'
import { MyTicketThread, MyTicketsEmpty, MyTicketsList, type TicketScope } from '../components/support/MyTickets'
import { openReportIssue } from '../components/support/report-issue-events'
import {
  fetchHelpPage,
  fetchHelpPages,
  fetchHelpSyncLog,
  runHelpSync,
  type HelpKind,
  type HelpPage,
  type HelpPageSummary,
  type HelpSyncLog,
} from '@/lib/testlane/help-client'

/**
 * N-WI-12 (Help page): the user guide, step-by-steps and videos inside Testlane, from Testlane's own copy of the Testlane book
 * in BookStack (copied by the `help.bookstack-sync` job). Never calls BookStack. Replaced AI Studio.
 *
 * URL: `?tab=guide|steps|video|shortcuts`, `?page=<slug>`; `?from=<module>` (the `?` key and Help buttons) opens the
 * guide tagged for that screen, or Help's home when none is.
 *
 * N-WI-22: `?tab=tickets` is My tickets (support tickets, not a BookStack kind: it never reaches `/api/help/**`);
 * `&ticket=SUP-<n>` opens one, `&report=1` opens Report an issue.
 */

type Tab = HelpKind | 'shortcuts' | 'tickets'

const TABS: Array<{ id: Tab; label: string; icon: string }> = [
  { id: 'guide', label: 'Guide', icon: 'ti-book' },
  { id: 'steps', label: 'Step-by-step', icon: 'ti-list-numbers' },
  { id: 'video', label: 'Videos', icon: 'ti-player-play' },
  { id: 'shortcuts', label: 'Shortcuts', icon: 'ti-keyboard' },
  { id: 'tickets', label: 'My tickets', icon: 'ti-lifebuoy' },
]

/**
 * The keyboard shortcuts (moved from the old shortcuts window). "Link defect (D)" is left out: Test Runs doesn't
 * handle D (Noel, 2026-11-16; N-WI-13 makes it work).
 */
export const HELP_SHORTCUTS: Array<{ title: string; rows: Array<{ label: string; keys: string[] }> }> = [
  {
    title: 'Execution (Test Runs view)',
    rows: [
      { label: 'Mark pass', keys: ['P'] },
      { label: 'Mark fail', keys: ['F'] },
      { label: 'Mark blocked', keys: ['B'] },
      { label: 'Mark skip', keys: ['S'] },
      { label: 'Clear result', keys: ['0'] },
      { label: 'Next case', keys: ['↓'] },
      { label: 'Previous case', keys: ['↑'] },
    ],
  },
  {
    title: 'Global',
    rows: [
      // 'Mod' is the platform's modifier: ⌘ on Apple, Ctrl elsewhere (N-BUG-66, useModKeyLabel).
      { label: 'Global search', keys: ['Mod', 'K'] },
      { label: 'Open Help', keys: ['?'] },
      { label: 'Close / dismiss', keys: ['Esc'] },
    ],
  },
]

const isTab = (v: string | null): v is Tab => TABS.some((t) => t.id === v)

function formatWhen(iso: string | null): string {
  if (!iso) return 'never'
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? 'never' : d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

function groupByChapter(pages: HelpPageSummary[]): Array<{ chapter: string | null; pages: HelpPageSummary[] }> {
  const groups: Array<{ chapter: string | null; pages: HelpPageSummary[] }> = []
  for (const page of pages) {
    const last = groups[groups.length - 1]
    if (last && last.chapter === page.chapterName) last.pages.push(page)
    else groups.push({ chapter: page.chapterName, pages: [page] })
  }
  return groups
}

export function HelpScreen() {
  const { activeProject } = useFresh()
  const { me } = useMe()
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const pageSlug = searchParams.get('page')
  const from = searchParams.get('from')
  const tabParam = searchParams.get('tab')
  const ticketParam = searchParams.get('ticket')
  const reportParam = searchParams.get('report')

  const [list, setList] = useState<HelpPageSummary[] | null>(null)
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null)
  const [listError, setListError] = useState<string | null>(null)
  const [page, setPage] = useState<HelpPage | null>(null)
  const [pageError, setPageError] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<HelpPageSummary[] | null>(null)
  const [searching, setSearching] = useState(false)
  const [reloadKey, setReloadKey] = useState(0)

  const isSuperAdmin = !!me && me.roleLevel <= 0
  const [syncLog, setSyncLog] = useState<HelpSyncLog | null>(null)
  const [syncing, setSyncing] = useState(false)
  const [syncNote, setSyncNote] = useState<string | null>(null)
  const [ticketScope, setTicketScope] = useState<TicketScope>('mine')
  const [ticketsReload, setTicketsReload] = useState(0)
  const canSeeOrgTickets = !!me && me.roleLevel <= 1

  const setParams = useCallback(
    (next: { tab?: Tab | null; page?: string | null }, replace = false) => {
      const params = new URLSearchParams()
      const tab = next.tab === undefined ? (isTab(tabParam) ? tabParam : null) : next.tab
      const slug = next.page === undefined ? pageSlug : next.page
      if (tab) params.set('tab', tab)
      if (slug) params.set('page', slug)
      const href = `${pathname}${params.toString() ? `?${params}` : ''}`
      if (replace) router.replace(href)
      else router.push(href)
    },
    [pathname, router, tabParam, pageSlug],
  )

  // Every page, for the left list and for links between pages.
  useEffect(() => {
    let live = true
    fetchHelpPages()
      .then((data) => {
        if (!live) return
        setList(data.pages)
        setLastSyncedAt(data.lastSyncedAt)
        setListError(null)
      })
      .catch((err: unknown) => {
        if (live) setListError(err instanceof Error ? err.message : 'Help could not be loaded.')
      })
    return () => {
      live = false
    }
  }, [reloadKey])

  // `?from=<module>`: the guide tagged for that screen, else Help's home.
  const fromHandled = useRef<string | null>(null)
  useEffect(() => {
    if (!from || pageSlug || fromHandled.current === from) return
    fromHandled.current = from
    fetchHelpPages({ screen: from })
      .then(({ pages }) => {
        const best = pages.find((p) => p.kind === 'guide') ?? pages[0]
        setParams(best ? { tab: best.kind, page: best.slug } : { tab: null, page: null }, true)
      })
      .catch(() => setParams({ tab: null, page: null }, true))
  }, [from, pageSlug, setParams])

  useEffect(() => {
    if (!pageSlug) {
      setPage(null)
      setPageError(null)
      return
    }
    let live = true
    fetchHelpPage(pageSlug)
      .then((p) => {
        if (live) {
          setPage(p)
          setPageError(null)
        }
      })
      .catch((err: unknown) => {
        if (!live) return
        setPage(null)
        setPageError(err instanceof Error ? err.message : 'This page could not be loaded.')
      })
    return () => {
      live = false
    }
  }, [pageSlug, reloadKey])

  // Search over every page, title and body.
  useEffect(() => {
    const q = query.trim()
    if (!q) {
      setResults(null)
      return
    }
    let live = true
    setSearching(true)
    const timer = setTimeout(() => {
      fetchHelpPages({ q })
        .then((data) => live && setResults(data.pages))
        .catch(() => live && setResults([]))
        .finally(() => live && setSearching(false))
    }, 250)
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [query])

  useEffect(() => {
    if (!isSuperAdmin) return
    fetchHelpSyncLog()
      .then((rows) => setSyncLog(rows[0] ?? null))
      .catch(() => setSyncLog(null))
  }, [isSuperAdmin, reloadKey])

  const tab: Tab = isTab(tabParam) ? tabParam : page?.kind ?? 'guide'

  // `&report=1` (the error page's link, an email): open the form once, then drop the parameter.
  useEffect(() => {
    if (reportParam !== '1') return
    openReportIssue()
    const params = new URLSearchParams(searchParams.toString())
    params.delete('report')
    router.replace(`${pathname}${params.toString() ? `?${params}` : ''}`)
  }, [reportParam, searchParams, pathname, router])

  const openTicket = (ref: string) => router.push(`${pathname}?tab=tickets&ticket=${encodeURIComponent(ref)}`)
  const knownSlugs = useMemo(() => new Set((list ?? []).map((p) => p.slug)), [list])
  const tabPages = useMemo(() => (list ?? []).filter((p) => p.kind === tab), [list, tab])
  const empty = list !== null && list.length === 0

  async function syncNow() {
    setSyncing(true)
    setSyncNote(null)
    try {
      const result = await runHelpSync()
      if (result.log) setSyncLog(result.log)
      setSyncNote(
        result.outcome === 'not_configured'
          ? 'Help is not configured on this server (BookStack settings are missing).'
          : result.outcome === 'failed'
            ? `Sync failed: ${result.log?.message ?? 'see the server log'}`
            : `Synced: ${result.log?.pagesAdded ?? 0} added, ${result.log?.pagesUpdated ?? 0} updated, ${result.log?.pagesRemoved ?? 0} removed${result.log?.warnings.length ? `, ${result.log.warnings.length} warnings` : ''}.`,
      )
      setReloadKey((k) => k + 1)
    } catch (err) {
      setSyncNote(err instanceof Error ? err.message : 'Sync failed.')
    } finally {
      setSyncing(false)
    }
  }

  const openPage = (slug: string) => {
    const summary = list?.find((p) => p.slug === slug)
    setQuery('')
    setParams({ tab: summary?.kind ?? null, page: slug })
  }

  return (
    <div className="view">
      <FreshTopbar breadcrumbs={projectBreadcrumbs(activeProject.key, activeProject.name, 'help', 'Help')} showSearch={false} />
      <div className="screen-wrap">
        <div className="page-head">
          <div>
            <h1>Help</h1>
            <div className="sub">The Testlane user guide, step-by-step walkthroughs, videos and keyboard shortcuts.</div>
          </div>
          <div className="help-head-actions">
          <button type="button" className="btn btn-neutral help-report-btn" onClick={() => openReportIssue()}>
            <i className="ti ti-message-report" aria-hidden /> Report an issue
          </button>
          {isSuperAdmin ? (
            <div className="help-sync" aria-live="polite">
              <span>
                Last synced {formatWhen(syncLog?.finishedAt ?? lastSyncedAt)}
                {syncLog?.outcome && syncLog.outcome !== 'ok' ? ` (${syncLog.outcome.replace('_', ' ')})` : ''}
              </span>
              <span aria-hidden> · </span>
              <button type="button" className="btn btn-neutral help-sync-btn" onClick={() => void syncNow()} disabled={syncing}>
                <i className={`ti ${syncing ? 'ti-loader-2 help-spin' : 'ti-refresh'}`} aria-hidden /> {syncing ? 'Syncing…' : 'Sync now'}
              </button>
            </div>
          ) : null}
          </div>
        </div>
        {syncNote ? <div className="help-note">{syncNote}</div> : null}

        <div className="help-layout">
          <aside className="help-side panel">
            <div className="help-search">
              <i className="ti ti-search" aria-hidden />
              <input
                className="inp"
                type="search"
                placeholder="Search Help"
                aria-label="Search Help"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>
            <div className="nav-tab-bar help-tabs" role="tablist" aria-label="Help sections">
              {TABS.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  role="tab"
                  aria-selected={!results && tab === t.id}
                  className={`nav-tab${!results && tab === t.id ? ' on' : ''}`}
                  onClick={() => {
                    setQuery('')
                    setParams({ tab: t.id, page: null })
                  }}
                >
                  <i className={`ti ${t.icon}`} aria-hidden /> {t.label}
                </button>
              ))}
            </div>
            <nav className="help-list" aria-label={results ? 'Search results' : 'Help pages'}>
              {results ? (
                searching && results.length === 0 ? (
                  <div className="help-muted">Searching…</div>
                ) : results.length === 0 ? (
                  <div className="help-muted">No Help page matches “{query.trim()}”.</div>
                ) : (
                  results.map((r) => (
                    <button key={r.slug} type="button" className="help-result" onClick={() => openPage(r.slug)}>
                      <span className="help-result-title">{r.title}</span>
                      {r.snippet ? <span className="help-result-snippet">{r.snippet}</span> : null}
                    </button>
                  ))
                )
              ) : tab === 'tickets' ? (
                <MyTicketsList
                  selectedRef={ticketParam}
                  canSeeOrg={canSeeOrgTickets}
                  scope={ticketScope}
                  onScopeChange={setTicketScope}
                  reloadKey={ticketsReload}
                  onOpen={openTicket}
                />
              ) : tab === 'shortcuts' ? (
                <div className="help-muted">Keys that work across Testlane.</div>
              ) : listError ? (
                <div className="help-muted">{listError}</div>
              ) : list === null ? (
                <div className="help-muted">Loading…</div>
              ) : tabPages.length === 0 ? (
                <div className="help-muted">{empty ? 'No Help pages yet.' : 'Nothing here yet.'}</div>
              ) : (
                groupByChapter(tabPages).map((group) => (
                  <div key={group.chapter ?? '-'} className="help-group">
                    {group.chapter ? <div className="help-group-title">{group.chapter}</div> : null}
                    {group.pages.map((p) => (
                      <button
                        key={p.slug}
                        type="button"
                        className={`help-item${p.slug === pageSlug ? ' on' : ''}`}
                        aria-current={p.slug === pageSlug ? 'page' : undefined}
                        onClick={() => openPage(p.slug)}
                      >
                        {p.kind === 'video' || p.hasVideo ? <i className="ti ti-movie" aria-hidden /> : null} {p.title}
                      </button>
                    ))}
                  </div>
                ))
              )}
            </nav>
          </aside>

          <main className="help-main panel">
            {tab === 'tickets' && !pageSlug ? (
              ticketParam ? (
                <MyTicketThread
                  ticketRef={ticketParam}
                  meId={me?.id ?? null}
                  onChanged={() => setTicketsReload((n) => n + 1)}
                />
              ) : (
                <MyTicketsEmpty hasSelection={false} />
              )
            ) : tab === 'shortcuts' && !pageSlug ? (
              <HelpShortcuts />
            ) : pageSlug ? (
              pageError ? (
                <div className="help-empty">
                  <i className="ti ti-file-unknown" aria-hidden />
                  <div className="help-empty-title">This Help page isn’t available</div>
                  <button type="button" className="btn btn-neutral" onClick={() => setParams({ tab: null, page: null })}>
                    Help home
                  </button>
                </div>
              ) : !page ? (
                <div className="help-muted">Loading…</div>
              ) : (
                <article className="help-article">
                  {page.chapterName ? <div className="help-crumb">{page.chapterName}</div> : null}
                  <h2 className="help-title">{page.title}</h2>
                  {page.videos.map((v) => (
                    <figure key={v.id} className="help-video">
                      <video controls preload="metadata" src={v.src}>
                        {v.captionsSrc ? <track kind="captions" src={v.captionsSrc} srcLang="en" label="English" default /> : null}
                      </video>
                      <figcaption>{v.name}</figcaption>
                    </figure>
                  ))}
                  {page.videos.length > 0 && page.body ? <div className="help-transcript-title">Transcript</div> : null}
                  <HelpMarkdown source={page.body} knownSlugs={knownSlugs} onOpenPage={openPage} title={page.title} />
                </article>
              )
            ) : empty ? (
              <div className="help-empty">
                <i className="ti ti-pencil" aria-hidden />
                <div className="help-empty-title">Help is being written</div>
                <div className="help-muted">The guide, step-by-steps and videos will appear here. The keyboard shortcuts already work.</div>
                <button type="button" className="btn btn-neutral" onClick={() => setParams({ tab: 'shortcuts', page: null })}>
                  <i className="ti ti-keyboard" aria-hidden /> Shortcuts
                </button>
              </div>
            ) : (
              <div className="help-empty">
                <i className="ti ti-help-circle" aria-hidden />
                <div className="help-empty-title">How can we help?</div>
                <div className="help-muted">Choose a page on the left, or search Help. Press ? on any screen to open its guide.</div>
              </div>
            )}
          </main>
        </div>
      </div>
    </div>
  )
}

function HelpShortcuts() {
  const modKey = useModKeyLabel()
  return (
    <div className="help-article">
      <h2 className="help-title">Keyboard shortcuts</h2>
      <div className="shortcuts-body help-shortcuts">
        {HELP_SHORTCUTS.map((section) => (
          <div key={section.title} className="shortcuts-col">
            <div className="shortcuts-section">
              <div className="shortcuts-section-title">{section.title}</div>
              {section.rows.map((row) => (
                <div key={row.label} className="shortcut-row">
                  <span>{row.label}</span>
                  <div className="kbd-group">
                    {/* Until the platform is known a row with the modifier shows its label alone, never the wrong key. */}
                    {row.keys.includes('Mod') && !modKey
                      ? null
                      : row.keys.map((k) => (
                          <span key={k} className="kbd">{k === 'Mod' ? modKey : k}</span>
                        ))}
                  </div>
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}
