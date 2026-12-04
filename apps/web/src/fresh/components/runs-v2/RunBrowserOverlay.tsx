'use client'

import { useEffect, useRef, useState } from 'react'
import { fetchAutomationSources, type RealRunSummaryItem } from '@/lib/testlane/run-client'
import { RUN_GROUP_LABELS, runStateGroup, runStatusLabel, runStatusPill, type RunBrowserKind, type RunBrowserState } from './types'
import { RunIngestPill } from './RunIngestNotice'

/** VF-40: an automated run's status and Automated pills, side by side in the row's second column. */
const PILL_PAIR = { display: 'inline-flex', flexWrap: 'wrap', justifyContent: 'flex-end', alignItems: 'center', gap: 4 } as const
const KINDS: Array<{ id: RunBrowserKind; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'automated', label: 'Automated' },
  { id: 'manual', label: 'Manual' },
]

export function RunBrowserOverlay({
  open,
  state,
  query,
  onQueryChange,
  onClose,
  onSelect,
  onLoadMore,
  onCreate,
  projectId,
  kind = 'all',
  onKindChange,
  source = '',
  onSourceChange,
}: {
  open: boolean
  state: RunBrowserState
  query: string
  onQueryChange: (value: string) => void
  /** WI-158b (P17): the project whose automation sources the Source select lists; none while the URL's project loads. */
  projectId?: string
  kind?: RunBrowserKind
  onKindChange?: (kind: RunBrowserKind) => void
  source?: string
  onSourceChange?: (source: string) => void
  onClose: () => void
  onSelect: (run: RealRunSummaryItem) => void
  onLoadMore: () => void
  onCreate?: () => void
}) {
  const rootRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  // WI-158b: the project's automation sources, read once each time the browser opens.
  const [sources, setSources] = useState<{ projectId: string; names: string[] } | null>(null)

  const showFilters = !!onKindChange
  useEffect(() => {
    if (!open || !projectId || !showFilters) return
    let cancelled = false
    fetchAutomationSources(projectId)
      .then((list) => { if (!cancelled) setSources({ projectId, names: list.map((item) => item.name) }) })
      .catch(() => { if (!cancelled) setSources({ projectId, names: [] }) })
    return () => {
      cancelled = true
    }
  }, [open, projectId, showFilters])
  const sourceNames = sources && sources.projectId === projectId ? sources.names : []
  const filtered = kind !== 'all'

  useEffect(() => {
    if (!open) return
    searchRef.current?.focus()
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    const onPointer = (event: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) onClose()
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('pointerdown', onPointer)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('pointerdown', onPointer)
    }
  }, [open, onClose])

  if (!open) return null
  const groups = ['active', 'closed', 'archived'] as const

  return (
    <div id="runs-v2-browser" ref={rootRef} className="rv2-browser" role="dialog" aria-label="Run browser">
      <div className="rv2-browser-head">
        <div>
          <strong>Test Runs</strong>
          <span>Search and select across the full project</span>
        </div>
        <div className="rv2-browser-actions">
          {onCreate ? (
          <button type="button" className="btn btn-p btn-sm" onClick={onCreate}>Create run</button>
          ) : null}
          <button type="button" className="rv2-icon-button" onClick={onClose} aria-label="Close run browser">
            <i className="ti ti-x" aria-hidden />
          </button>
        </div>
      </div>
      <label className="rv2-search">
        <i className="ti ti-search" aria-hidden />
        <input
          ref={searchRef}
          value={query}
          onChange={(event) => onQueryChange(event.target.value)}
          placeholder="Search run name or ID"
        />
      </label>
      {showFilters && onKindChange ? (
        <div className="rv2-run-filter">
          <div className="rv2-run-kind" role="radiogroup" aria-label="Run kind">
            {KINDS.map((item) => (
              <button
                key={item.id}
                type="button"
                role="radio"
                aria-checked={kind === item.id}
                className={`rv2-run-kind-opt${kind === item.id ? ' on' : ''}`}
                onClick={() => onKindChange(item.id)}
              >
                {item.label}
              </button>
            ))}
          </div>
          {kind === 'automated' && sourceNames.length > 0 && onSourceChange ? (
            <select aria-label="Source" value={source} onChange={(event) => onSourceChange(event.target.value)}>
              <option value="">All sources</option>
              {sourceNames.map((name) => <option key={name} value={name}>{name}</option>)}
            </select>
          ) : null}
        </div>
      ) : null}
      <div className="rv2-browser-list">
        {state.loading && state.runs.length === 0 ? <div className="rv2-state">Loading runs…</div> : null}
        {state.error ? <div className="rv2-state rv2-error">{state.error}</div> : null}
        {!state.loading && !state.error && state.runs.length === 0 ? (
          <div className="rv2-state">{filtered ? 'No runs match these filters.' : 'No runs match this search.'}</div>
        ) : null}
        {groups.map((group) => {
          const runs = state.runs.filter(
            (run) => !run.recycledAt && runStateGroup(run.status) === group,
          )
          if (runs.length === 0) return null
          return (
            <section key={group} className="rv2-browser-group">
              <h3>{RUN_GROUP_LABELS[group]}</h3>
              {runs.map((run) => (
                <button key={run.id} type="button" className="rv2-browser-row" onClick={() => onSelect(run)}>
                  <span>
                    <strong>{run.title}</strong>
                    <small>
                      {run.runRef} · {run.caseCounts.total} cases
                      {run.isAutomated && run.automationSource ? ` · ${run.automationSource}` : null}
                    </small>
                  </span>
                  {run.isAutomated ? (
                    // VF-40: the row has two columns, so both pills share the second; a manual run's row is unchanged.
                    <span style={PILL_PAIR}>
                      <span className={`pill ${runStatusPill(run.status)}`}>{runStatusLabel(run.status)}</span>
                      <span className="pill p-notrun">Automated</span>
                      <RunIngestPill ingest={run.ingest} />
                    </span>
                  ) : (
                    <span className={`pill ${runStatusPill(run.status)}`}>{runStatusLabel(run.status)}</span>
                  )}
                </button>
              ))}
            </section>
          )
        })}
        {state.hasMore ? (
          <button type="button" className="btn rv2-load-more" disabled={state.loading} onClick={onLoadMore}>
            {state.loading ? 'Loading…' : 'Load more runs'}
          </button>
        ) : null}
      </div>
    </div>
  )
}
