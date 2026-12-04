'use client'

import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { fetchRealCasesPage, isRealId, realCaseToLocal } from '@/lib/testlane/case-client'
import { useFresh } from '../data/FreshProvider'
import { folderLabel, PRIORITY_TO_LEGACY, type Case } from '../data/demo-model'
import { PRI_MAP } from '../data/ui-utils'
import { useProjectHref } from '../hooks/useProjectHref'
import { useFreshUI } from '../hooks/useFreshUI'
import { planPath, testCasePath, testRunPath } from '../lib/project-routes'
import { useGuardedRouter } from './UnsavedChangesGuard'
import { useDialog } from './useDialog'
import { usePathname } from 'next/navigation'
import { isSamePath } from '../lib/search-open'

/** WI-54: a case key typed with or without its `TC-` prefix, in any case, compares as its number part. */
function normaliseCaseKey(value: string): string {
  return value.trim().toLowerCase().replace(/^tc-/, '')
}

const SERVER_SEARCH_DEBOUNCE_MS = 250
const CASE_RESULT_CAP = 5

export function SearchModal() {
  // VF-02: transient query only — nothing to lose; unsaved-changes guard not registered. BUG-409: choosing a result
  // navigates through the guard, so an unsaved edit elsewhere (a case open in Edit case) asks Keep editing / Discard first.
  const { searchOpen, closeSearch } = useFreshUI()
  const { activeProject, activeFolders, activeCases, activeRuns, activePlans, activeRequirements, activeDefects } = useFresh()
  const projectHref = useProjectHref()
  const router = useGuardedRouter()
  const pathname = usePathname()
  const [q, setQ] = useState('')
  const [focusIdx, setFocusIdx] = useState(-1)
  const listboxId = useId()
  // WI-54: the loaded cache holds one page of cases at most, so cases are also searched on the server (title or key).
  const [serverCases, setServerCases] = useState<{ query: string; cases: Case[] } | null>(null)
  const [searching, setSearching] = useState(false)
  const searchSeqRef = useRef(0)
  const trimmedQuery = q.trim()

  useEffect(() => {
    // A new query, a closed dialog or another project makes every earlier response stale.
    const seq = ++searchSeqRef.current
    setServerCases(null)
    if (!searchOpen || trimmedQuery.length < 2 || !isRealId(activeProject.id)) {
      setSearching(false)
      return
    }
    setSearching(true)
    const projectId = activeProject.id
    const handle = window.setTimeout(() => {
      fetchRealCasesPage(projectId, { limit: CASE_RESULT_CAP, offset: 0, includeArchived: false, keyword: trimmedQuery })
        .then((page) => {
          if (searchSeqRef.current !== seq) return
          setServerCases({ query: trimmedQuery, cases: page.cases.map(realCaseToLocal) })
        })
        .catch(() => undefined) // keep the local results; no toast
        .finally(() => {
          if (searchSeqRef.current === seq) setSearching(false)
        })
    }, SERVER_SEARCH_DEBOUNCE_MS)
    return () => window.clearTimeout(handle)
  }, [trimmedQuery, searchOpen, activeProject.id])

  const { getDialogProps, getBackdropProps, titleId } = useDialog({
    open: searchOpen,
    onClose: closeSearch,
  })

  const results = useMemo(() => {
    const ql = q.trim().toLowerCase()
    if (!ql) return []
    const items: { key: string; type: string; title: string; meta: string; href: string; priCls?: string; priLbl?: string }[] = []
    // WI-54: cases match on their key (never the internal id) and title; the loaded ones first, then the
    // server's matches for this query, one row per case, five in all.
    const keyQuery = normaliseCaseKey(ql)
    const localCases = activeCases.filter(
      (c) => (!!c.caseKey && normaliseCaseKey(c.caseKey).includes(keyQuery)) || c.title.toLowerCase().includes(ql),
    )
    const remoteCases = serverCases && serverCases.query === q.trim() ? serverCases.cases : []
    const seen = new Set<string>()
    ;[...localCases, ...remoteCases]
      .filter((c) => (seen.has(c.id) ? false : (seen.add(c.id), true)))
      .slice(0, CASE_RESULT_CAP)
      .forEach((c) =>
        items.push({
          key: `case-${c.id}`,
          type: 'Test Case',
          title: c.title,
          meta: `${c.caseKey ?? c.id} · ${folderLabel(activeFolders, c.folderId)} · ${c.type}`,
          href: c.caseKey ? testCasePath(activeProject.key, c.caseKey) : projectHref('cases'),
          priCls: PRI_MAP[PRIORITY_TO_LEGACY[c.priority]],
          priLbl: c.priority,
        }),
      )
    activeRuns
      .filter((r) => r.name.toLowerCase().includes(ql))
      .slice(0, 5)
      .forEach((r) =>
        items.push({ key: `run-${r.id}`, type: 'Test Run', title: r.name, meta: r.planName ?? '', href: testRunPath(activeProject.key, r.runKey) }),
      )
    activePlans
      .filter((p) => p.title.toLowerCase().includes(ql))
      .slice(0, 5)
      .forEach((p) =>
        items.push({
          key: `plan-${p.id}`,
          type: 'Test Plan',
          title: p.title,
          meta: p.planKey ? `${p.planKey}` : 'Plan',
          href: p.planKey ? planPath(activeProject.key, p.planKey) : projectHref('plans'),
        }),
      )
    // GLOB-04: Cmd+K previously omitted Requirements/Defects entirely.
    activeRequirements
      .filter((r) => r.requirementKey.toLowerCase().includes(ql) || r.title.toLowerCase().includes(ql))
      .slice(0, 5)
      .forEach((r) =>
        items.push({
          key: `requirement-${r.id}`,
          type: 'Requirement',
          title: r.title,
          meta: `${r.requirementKey} · ${r.status}`,
          href: projectHref('requirements'),
        }),
      )
    activeDefects
      .filter((d) => d.defectKey.toLowerCase().includes(ql) || d.title.toLowerCase().includes(ql))
      .slice(0, 5)
      .forEach((d) =>
        items.push({
          key: `defect-${d.id}`,
          type: 'Defect',
          title: d.title,
          meta: `${d.defectKey} · ${d.status}`,
          href: projectHref('defects'),
        }),
      )
    return items
  }, [q, activeCases, activeFolders, activeRuns, activePlans, activeRequirements, activeDefects, projectHref, serverCases, activeProject.key])

  const activeDescendant =
    focusIdx >= 0 && focusIdx < results.length ? `search-option-${focusIdx}` : undefined

  if (!searchOpen) return null

  function go(href: string) {
    // BUG-409: close the search first, so the guard's prompt doesn't stack over it (Keep editing leaves it closed).
    closeSearch()
    setQ('')
    // BUG-421: the page already open (the case you are editing): nothing to navigate to, so no prompt either.
    if (isSamePath(href, pathname)) return
    router.push(href)
  }

  function onKey(e: React.KeyboardEvent) {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setFocusIdx((i) => Math.min(i + 1, results.length - 1))
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      setFocusIdx((i) => Math.max(i - 1, 0))
    }
    if (e.key === 'Enter' && focusIdx >= 0 && results[focusIdx]) {
      go(results[focusIdx].href)
    }
  }

  return (
    <div className="modal-backdrop search-backdrop" {...getBackdropProps()}>
      <div className="search-dialog" {...getDialogProps()}>
        <h2
          id={titleId}
          style={{
            position: 'absolute',
            width: 1,
            height: 1,
            padding: 0,
            margin: -1,
            overflow: 'hidden',
            clip: 'rect(0,0,0,0)',
            whiteSpace: 'nowrap',
            border: 0,
          }}
        >
          Search
        </h2>
        <div className="search-input-row">
          <i className="ti ti-search" aria-hidden />
          <input
            type="text"
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={results.length > 0}
            aria-controls={listboxId}
            aria-activedescendant={activeDescendant}
            placeholder="Search test cases, runs, plans, requirements, defects…"
            value={q}
            onChange={(e) => { setQ(e.target.value); setFocusIdx(0) }}
            onKeyDown={onKey}
            autoFocus
          />
          <span className="kbd">Esc</span>
        </div>
        <div className="search-results-wrap" role="listbox" id={listboxId}>
          {searching && results.length === 0 ? <div className="search-empty">Searching…</div> : null}
          {q && results.length === 0 && !searching ? (
            <div className="search-empty">
              <i className="ti ti-search" aria-hidden />
              No results for &quot;{q}&quot;
            </div>
          ) : null}
          {results.map((r, i) => (
            <div
              key={r.key}
              role="option"
              id={`search-option-${i}`}
              aria-selected={focusIdx === i}
              className={`search-result-item${focusIdx === i ? ' focused' : ''}`}
              onClick={() => go(r.href)}
            >
              <div className="search-result-icon">
                <i
                  className={`ti ${
                    r.type === 'Test Case'
                      ? 'ti-file-description'
                      : r.type === 'Test Run'
                        ? 'ti-player-play'
                        : r.type === 'Test Plan'
                          ? 'ti-clipboard-list'
                          : r.type === 'Requirement'
                            ? 'ti-list-check'
                            : 'ti-bug'
                  }`}
                  aria-hidden
                />
              </div>
              <div className="search-result-info">
                <div className="search-result-title">{r.title}</div>
                <div className="search-result-meta">{r.type} · {r.meta}</div>
              </div>
              {r.priCls ? (
                <div className="search-result-right">
                  <span className={`pri ${r.priCls}`}>{r.priLbl}</span>
                </div>
              ) : null}
            </div>
          ))}
        </div>
        <div className="search-footer">
          <div className="search-footer-hint"><span className="kbd">↑</span><span className="kbd">↓</span>&nbsp;navigate</div>
          <div className="search-footer-hint"><span className="kbd">↵</span>&nbsp;open</div>
          <div className="search-footer-hint"><span className="kbd">Esc</span>&nbsp;close</div>
          <span style={{ fontSize: 10.5, color: 'var(--text3)' }}>Cases · Runs · Plans · Requirements · Defects</span>
          <span style={{ marginLeft: 'auto', fontSize: 10.5, color: 'var(--text3)' }} aria-live="polite">
            {searching ? 'Searching cases… · ' : ''}{results.length} results
          </span>
        </div>
      </div>
    </div>
  )
}
