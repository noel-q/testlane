'use client'

/**
 * A case picker that reaches every case of a large project without loading it (large-project-pickers
 * task-03). The tree starts collapsed; opening a folder loads its own cases 100 at a time; search runs on
 * the server; folder checkboxes and "Select all N results" are scopes in a `CaseSelection`, counted by the
 * server. Never reads the store's case list: only `activeFolders`, which is one unpaged fetch (F2).
 */

import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { useFresh } from '../data/FreshProvider'
import { buildFolderIndex } from '../lib/folder-index'
import {
  coveredByText,
  coveringFolderId,
  dropStaleSearchScopes,
  folderParam,
  folderState,
  hasSearchScope,
  isCaseSelected,
  toggleCase,
  toggleFolder,
  toggleSearchScope,
  type CaseSelection,
  type FolderState,
  type SelectionChange,
} from '../lib/case-selection'
import { fetchPickerCases, fetchPickerCounts, type PickerCaseRow } from '@/lib/testlane/case-client'

const PAGE_SIZE = 100
const SEARCH_DEBOUNCE_MS = 300

export interface CasePickerProps {
  projectId: string
  /** Leaves this run's cases out of every list and count. */
  excludeRunId?: string
  value: CaseSelection
  onChange: (next: CaseSelection) => void
  autoFocus?: boolean
  /** Shown instead of the tree when the counts say the project has no case to offer. */
  emptyText?: string
  /**
   * 'plan' (plan-tree-picker task-02, N-WI-8): only what a plan's Folder and Static queries can hold. No
   * "Select all N results", and rows inside a ticked folder are locked (ticked, disabled), since a plan
   * query can't leave anything out of a folder. Default 'run': the Add cases popup, unchanged.
   */
  mode?: 'run' | 'plan'
}

type Page = { rows: PickerCaseRow[]; total: number; hasMore: boolean; loading: boolean; error?: string }
type Counts = { byId: Map<string, { direct: number; subtree: number }>; unfiled: number; total: number }

type VisibleRow =
  | { kind: 'folder'; key: string; folderId: string | null; name: string; depth: number; open: boolean; count: number; casesInSubfolders: number; state: FolderState; lockedBy?: string }
  | { kind: 'case'; key: string; row: PickerCaseRow; depth: number; listedUnder?: string; path?: string; on: boolean; parentKey?: string; lockedBy?: string }
  | { kind: 'more'; key: string; pageKey: string; depth: number; page: Page }
  | { kind: 'all-results'; key: string; total: number; on: boolean }

export function CasePicker({ projectId, excludeRunId, value, onChange, autoFocus, emptyText, mode = 'run' }: CasePickerProps) {
  const { activeFolders } = useFresh()
  const folders = useMemo(() => activeFolders.filter((f) => f.projectId === projectId), [activeFolders, projectId])
  const index = useMemo(() => buildFolderIndex(folders), [folders])

  const [counts, setCounts] = useState<Counts | null>(null)
  const [countsError, setCountsError] = useState<string | null>(null)
  const [open, setOpen] = useState<Set<string>>(() => new Set())
  const [pages, setPages] = useState<Record<string, Page>>({})
  const [query, setQuery] = useState('')
  const [q, setQ] = useState('')
  const [search, setSearch] = useState<Page | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [focus, setFocus] = useState(0)

  // Where each loaded case lives: all the selection model needs to place an include or exclude.
  const folderOfRef = useRef(new Map<string, string | null>())
  const tokens = useRef(new Map<string, number>())
  const rowRefs = useRef<Array<HTMLDivElement | null>>([])
  const treeRef = useRef<HTMLDivElement | null>(null)
  const valueRef = useRef(value)
  valueRef.current = value

  const folderOf = useCallback((id: string) => (folderOfRef.current.has(id) ? folderOfRef.current.get(id)! : undefined), [])
  const remember = (rows: PickerCaseRow[]) => {
    for (const row of rows) folderOfRef.current.set(row.id, row.folderId)
  }
  const nextToken = (key: string) => {
    const token = (tokens.current.get(key) ?? 0) + 1
    tokens.current.set(key, token)
    return token
  }

  useEffect(() => {
    let live = true
    setCounts(null)
    setCountsError(null)
    fetchPickerCounts(projectId, excludeRunId)
      .then((data) => {
        if (!live) return
        setCounts({ byId: new Map(data.folders.map((f) => [f.id, { direct: f.direct, subtree: f.subtree }])), unfiled: data.unfiled, total: data.total })
      })
      .catch((err: unknown) => {
        if (live) setCountsError(err instanceof Error ? err.message : String(err))
      })
    return () => {
      live = false
    }
  }, [projectId, excludeRunId])

  const loadFolderPage = useCallback(
    (folderId: string | null, offset: number) => {
      const key = folderParam(folderId)
      const token = nextToken(`folder:${key}`)
      setPages((prev) => ({ ...prev, [key]: { ...(prev[key] ?? { rows: [], total: 0, hasMore: false }), loading: true, error: undefined } }))
      fetchPickerCases(projectId, { folderId: key, excludeRunId, limit: PAGE_SIZE, offset })
        .then((data) => {
          if (tokens.current.get(`folder:${key}`) !== token) return
          remember(data.rows)
          setPages((prev) => ({
            ...prev,
            [key]: { rows: offset === 0 ? data.rows : [...(prev[key]?.rows ?? []), ...data.rows], total: data.total, hasMore: data.hasMore, loading: false },
          }))
        })
        .catch((err: unknown) => {
          if (tokens.current.get(`folder:${key}`) !== token) return
          setPages((prev) => ({ ...prev, [key]: { ...(prev[key] ?? { rows: [], total: 0, hasMore: false }), loading: false, error: err instanceof Error ? err.message : String(err) } }))
        })
    },
    [projectId, excludeRunId],
  )

  const loadSearchPage = useCallback(
    (text: string, offset: number) => {
      const token = nextToken('search')
      setSearch((prev) => ({ ...(offset === 0 || !prev ? { rows: [], total: 0, hasMore: false } : prev), loading: true, error: undefined }))
      fetchPickerCases(projectId, { q: text, excludeRunId, limit: PAGE_SIZE, offset })
        .then((data) => {
          if (tokens.current.get('search') !== token) return
          remember(data.rows)
          setSearch((prev) => ({ rows: offset === 0 ? data.rows : [...(prev?.rows ?? []), ...data.rows], total: data.total, hasMore: data.hasMore, loading: false }))
        })
        .catch((err: unknown) => {
          if (tokens.current.get('search') !== token) return
          setSearch((prev) => ({ ...(prev ?? { rows: [], total: 0, hasMore: false }), loading: false, error: err instanceof Error ? err.message : String(err) }))
        })
    },
    [projectId, excludeRunId],
  )

  // Debounced search; new text drops a search scope for other text (it no longer matches what is shown).
  useEffect(() => {
    const handle = window.setTimeout(() => setQ(query.trim()), SEARCH_DEBOUNCE_MS)
    return () => window.clearTimeout(handle)
  }, [query])
  useEffect(() => {
    const next = dropStaleSearchScopes(valueRef.current, q)
    if (next !== valueRef.current) onChange(next)
    setFocus(0)
    if (!q) {
      nextToken('search')
      setSearch(null)
      return
    }
    loadSearchPage(q, 0)
    // onChange is the caller's setter; the search reruns only when the text does.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q, loadSearchPage])

  function apply(change: SelectionChange) {
    setNotice(change.error ?? null)
    if (!change.error) onChange(change.selection)
  }

  function toggleOpen(folderId: string | null) {
    const key = folderParam(folderId)
    const opening = !open.has(key)
    const next = new Set(open)
    if (opening) next.add(key)
    else next.delete(key)
    setOpen(next)
    if (opening && !pages[key]) loadFolderPage(folderId, 0)
  }

  const countFor = (folderId: string | null) => {
    if (!counts) return { count: 0, casesInSubfolders: 0 }
    if (folderId === null) return { count: counts.unfiled, casesInSubfolders: 0 }
    const c = counts.byId.get(folderId)
    return { count: c?.subtree ?? 0, casesInSubfolders: c ? c.subtree - c.direct : 0 }
  }

  const plan = mode === 'plan'
  // Plan mode: the tooltip of a row a ticked folder covers from above (undefined: not locked).
  const lockFor = (row: Parameters<typeof coveringFolderId>[2]) => {
    if (!plan) return undefined
    const by = coveringFolderId(value, index, row)
    return by === undefined ? undefined : coveredByText(index, by)
  }

  const rows = useMemo<VisibleRow[]>(() => {
    const out: VisibleRow[] = []
    if (q) {
      if (!plan && search && search.total > 0) {
        out.push({ kind: 'all-results', key: 'all-results', total: search.total, on: hasSearchScope(value, q) })
      }
      for (const row of search?.rows ?? []) {
        const path = row.folderId
          ? [...index.ancestorsOf(row.folderId), index.byId.get(row.folderId)].filter(Boolean).map((f) => f!.name).join(' / ')
          : 'No folder'
        out.push({ kind: 'case', key: `s:${row.id}`, row, depth: 0, listedUnder: q, path, on: isCaseSelected(value, index, row, q), lockedBy: lockFor({ kind: 'case', id: row.id, folderId: row.folderId }) })
      }
      if (search && (search.hasMore || search.loading || search.error)) out.push({ kind: 'more', key: 'more:search', pageKey: 'search', depth: 0, page: search })
      return out
    }
    const walk = (folderId: string | null, name: string, depth: number) => {
      const key = folderParam(folderId)
      const isOpen = open.has(key)
      const { count, casesInSubfolders } = countFor(folderId)
      out.push({
        kind: 'folder',
        key: `f:${key}`,
        folderId,
        name,
        depth,
        open: isOpen,
        count,
        casesInSubfolders,
        state: folderState(value, index, folderId, folderOf, casesInSubfolders),
        lockedBy: lockFor({ kind: 'folder', folderId }),
      })
      if (!isOpen) return
      if (folderId !== null) for (const child of index.childrenOf(folderId)) walk(child.id, child.name, depth + 1)
      const page = pages[key]
      for (const row of page?.rows ?? []) {
        out.push({ kind: 'case', key: `c:${row.id}`, row, depth: depth + 1, on: isCaseSelected(value, index, row), parentKey: `f:${key}`, lockedBy: lockFor({ kind: 'case', id: row.id, folderId: row.folderId }) })
      }
      if (!page || page.hasMore || page.loading || page.error) out.push({ kind: 'more', key: `more:${key}`, pageKey: key, depth: depth + 1, page: page ?? { rows: [], total: 0, hasMore: false, loading: true } })
    }
    for (const root of index.childrenOf(null)) walk(root.id, root.name, 0)
    walk(null, 'No folder', 0)
    return out
    // countFor reads counts; lockFor reads plan, value and index; folderOf reads a ref that changes with pages and search.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q, search, value, index, open, pages, counts, folderOf, plan])

  const focusIndex = Math.min(focus, Math.max(0, rows.length - 1))
  useEffect(() => {
    if (treeRef.current?.contains(document.activeElement)) rowRefs.current[focusIndex]?.focus()
  }, [focusIndex, rows.length])

  function activate(row: VisibleRow) {
    // Plan mode: a row a ticked folder covers can't change (click, checkbox or Space).
    if ((row.kind === 'folder' || row.kind === 'case') && row.lockedBy) return
    if (row.kind === 'folder') {
      if (row.count === 0 && row.state === 'unchecked') return
      apply(toggleFolder(value, index, row.folderId, folderOf, row.casesInSubfolders))
    } else if (row.kind === 'case') apply(toggleCase(value, index, row.row, row.listedUnder))
    else if (row.kind === 'all-results') apply(toggleSearchScope(value, q))
    else if (row.kind === 'more') loadMore(row)
  }

  function loadMore(row: Extract<VisibleRow, { kind: 'more' }>) {
    if (row.page.loading) return
    if (row.pageKey === 'search') loadSearchPage(q, row.page.rows.length)
    else loadFolderPage(row.pageKey === folderParam(null) ? null : row.pageKey, row.page.rows.length)
  }

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    const row = rows[focusIndex]
    if (!row) return
    if (e.key === 'ArrowDown') setFocus(Math.min(rows.length - 1, focusIndex + 1))
    else if (e.key === 'ArrowUp') setFocus(Math.max(0, focusIndex - 1))
    else if (e.key === 'Home') setFocus(0)
    else if (e.key === 'End') setFocus(rows.length - 1)
    else if (e.key === ' ' || (e.key === 'Enter' && row.kind === 'more')) activate(row)
    else if (e.key === 'ArrowRight' && row.kind === 'folder') {
      if (!row.open) toggleOpen(row.folderId)
      else setFocus(Math.min(rows.length - 1, focusIndex + 1))
    } else if (e.key === 'ArrowLeft') {
      if (row.kind === 'folder' && row.open) toggleOpen(row.folderId)
      else {
        // Up to the folder that holds this row.
        const parent = row.kind === 'folder' && row.folderId ? index.parentOf(row.folderId) : undefined
        const parentKey = row.kind === 'case' ? row.parentKey : parent ? `f:${parent.id}` : undefined
        const parentIndex = parentKey ? rows.findIndex((r) => r.key === parentKey) : -1
        if (parentIndex < 0) return
        setFocus(parentIndex)
      }
    } else return
    e.preventDefault()
  }

  rowRefs.current.length = rows.length
  const searching = q.length > 0
  // On some screens the store loads folders in a background sync; until they arrive, say so rather than
  // showing a tree with only Unfiled.
  const foldersPending = !!counts && counts.byId.size > 0 && index.byId.size === 0
  const showEmpty = !searching && !!emptyText && !!counts && counts.total === 0
  const hideRows = (!searching && foldersPending) || showEmpty

  return (
    <div className="cp">
      <div className="cp-search">
        <i className="ti ti-search" aria-hidden />
        <input
          autoFocus={autoFocus}
          type="search"
          placeholder="Search cases by title or ID…"
          aria-label="Search cases"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown' && rows.length > 0) {
              e.preventDefault()
              setFocus(0)
              rowRefs.current[0]?.focus()
            }
          }}
        />
      </div>
      {notice ? <div className="cp-notice" role="status">{notice}</div> : null}
      {countsError ? <div className="cp-notice" role="alert">Couldn&apos;t load folder counts: {countsError}</div> : null}
      <div className="cp-tree" role="tree" aria-multiselectable="true" aria-label="Cases" ref={treeRef} onKeyDown={onKeyDown}>
        {searching && search && !search.loading && search.total === 0 && !search.error ? (
          <div className="cp-empty">No cases match “{q}”.</div>
        ) : null}
        {showEmpty ? <div className="cp-empty">{emptyText}</div> : null}
        {!searching && foldersPending && !showEmpty ? <div className="cp-empty">Loading folders…</div> : null}
        {hideRows ? null : rows.map((row, i) => {
          const common = {
            ref: (el: HTMLDivElement | null) => {
              rowRefs.current[i] = el
            },
            tabIndex: i === focusIndex ? 0 : -1,
            onFocus: () => setFocus(i),
          }
          if (row.kind === 'folder') {
            const empty = row.count === 0 && row.state === 'unchecked'
            return (
              <div
                key={row.key}
                {...common}
                role="treeitem"
                aria-level={row.depth + 1}
                aria-expanded={row.open}
                aria-checked={row.state === 'mixed' ? 'mixed' : row.state === 'checked'}
                title={row.lockedBy}
                className={`cp-row cp-folder${row.state !== 'unchecked' ? ' on' : ''}${row.lockedBy ? ' locked' : ''}`}
                style={{ paddingLeft: 8 + row.depth * 16 }}
                onClick={() => toggleOpen(row.folderId)}
              >
                <span className={`cp-tog${row.open ? ' open' : ''}`} aria-hidden>▶</span>
                <TriCheckbox state={row.state} disabled={empty || !!row.lockedBy} label={`Select ${row.name}`} onToggle={() => activate(row)} />
                <i className={`ti ${row.folderId === null ? 'ti-folder-off' : 'ti-folder'} cp-icon`} aria-hidden />
                <span className="cp-name">{row.name}</span>
                <span className="cp-count">{counts ? row.count.toLocaleString('en-US') : '…'}</span>
              </div>
            )
          }
          if (row.kind === 'case') {
            return (
              <div
                key={row.key}
                {...common}
                role="treeitem"
                aria-level={row.depth + 1}
                aria-checked={row.on}
                aria-disabled={row.lockedBy ? true : undefined}
                title={row.lockedBy}
                className={`cp-row cp-case${row.on ? ' on' : ''}${row.lockedBy ? ' locked' : ''}`}
                style={{ paddingLeft: 8 + row.depth * 16 + 14 }}
                onClick={() => activate(row)}
              >
                <input type="checkbox" tabIndex={-1} checked={row.on} disabled={!!row.lockedBy} onChange={() => activate(row)} onClick={(e) => e.stopPropagation()} aria-label={`Select ${row.row.caseRef}`} />
                <span className="cp-ref">{row.row.caseRef}</span>
                <span className="cp-title">
                  {row.row.title}
                  {row.path ? <span className="cp-path">{row.path}</span> : null}
                </span>
              </div>
            )
          }
          if (row.kind === 'all-results') {
            return (
              <div
                key={row.key}
                {...common}
                role="treeitem"
                aria-level={1}
                aria-checked={row.on}
                className={`cp-row cp-all${row.on ? ' on' : ''}`}
                onClick={() => activate(row)}
              >
                <input type="checkbox" tabIndex={-1} checked={row.on} onChange={() => activate(row)} onClick={(e) => e.stopPropagation()} aria-label="Select all results" />
                <span>Select all {row.total.toLocaleString('en-US')} results</span>
              </div>
            )
          }
          const { page } = row
          return (
            <div key={row.key} {...common} role="treeitem" aria-level={row.depth + 1} className="cp-row cp-more" style={{ paddingLeft: 8 + row.depth * 16 + 14 }}>
              {page.loading ? (
                <span className="cp-status">Loading…</span>
              ) : page.error ? (
                <button type="button" className="btn btn-sm" tabIndex={-1} onClick={() => loadMore(row)}>Couldn&apos;t load: retry</button>
              ) : (
                <button type="button" className="btn btn-sm" tabIndex={-1} onClick={() => loadMore(row)}>
                  Load more ({page.rows.length.toLocaleString('en-US')} of {page.total.toLocaleString('en-US')})
                </button>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}

function TriCheckbox({ state, disabled, label, onToggle }: { state: FolderState; disabled?: boolean; label: string; onToggle: () => void }) {
  return (
    <input
      type="checkbox"
      tabIndex={-1}
      aria-label={label}
      disabled={disabled}
      checked={state === 'checked'}
      ref={(el) => {
        if (el) el.indeterminate = state === 'mixed'
      }}
      onChange={onToggle}
      onClick={(e) => e.stopPropagation()}
    />
  )
}
