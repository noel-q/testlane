'use client'

import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import type { Case } from '../data/demo-model'

export function CaseLinkPicker({
  unlinkedCases,
  ariaLabel,
  onLinkOne,
  searchRemote,
}: {
  unlinkedCases: Case[]
  ariaLabel: string
  onLinkOne: (caseId: string) => Promise<boolean>
  /** When set, search hits the server instead of filtering the loaded page. */
  searchRemote?: (query: string) => Promise<Case[]>
}) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [remoteCases, setRemoteCases] = useState<Case[]>(unlinkedCases)
  const cardRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!searchRemote || !open) return
    let cancelled = false
    const handle = window.setTimeout(() => {
      void searchRemote(query).then((rows) => {
        if (!cancelled) setRemoteCases(rows)
      })
    }, 200)
    return () => {
      cancelled = true
      window.clearTimeout(handle)
    }
  }, [searchRemote, query, open])

  const filtered = useMemo(() => {
    if (searchRemote) return remoteCases
    const q = query.trim().toLowerCase()
    if (!q) return unlinkedCases
    return unlinkedCases.filter(
      (testCase) =>
        (testCase.caseKey ?? '').toLowerCase().includes(q) ||
        testCase.title.toLowerCase().includes(q),
    )
  }, [unlinkedCases, query, searchRemote, remoteCases])

  // N-BUG-18: the card opens below a long panel; bring Cancel and Link selected into view. Again when the results
  // arrive and the card grows; 'nearest' leaves a card that already fits where it is.
  useEffect(() => {
    if (open) cardRef.current?.scrollIntoView({ block: 'nearest' })
  }, [open, filtered.length])

  useEffect(() => {
    if (open) return
    setSelectedIds(new Set())
    setQuery('')
    setError(null)
  }, [open])

  function toggle(id: string) {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  async function handleLinkSelected() {
    if (selectedIds.size === 0 || busy) return
    setBusy(true)
    setError(null)
    const failures: string[] = []
    for (const caseId of selectedIds) {
      const ok = await onLinkOne(caseId)
      if (!ok) failures.push(caseId)
    }
    setBusy(false)
    if (failures.length > 0) {
      setError(`Failed to link: ${failures.join(', ')}`)
      setSelectedIds(new Set(failures))
      return
    }
    setOpen(false)
    setSelectedIds(new Set())
  }

  const cardStyle: CSSProperties = {
    width: '100%',
    border: '1px solid var(--border)',
    borderRadius: 8,
    padding: '12px 12px 10px',
    background: 'var(--surface)',
    boxShadow: '0 4px 16px rgba(0, 0, 0, 0.12)',
    marginTop: 6,
  }
  const noneLeft = !searchRemote && unlinkedCases.length === 0

  return (
    <div className="tracker-link-execution">
      <button
        type="button"
        className={`btn ${open ? 'btn-p' : ''}`}
        disabled={noneLeft}
        aria-label={ariaLabel}
        onClick={() => setOpen((value) => !value)}
      >
        <i className="ti ti-link" style={{ fontSize: 11 }} />
        {noneLeft ? 'All cases are linked' : 'Link test cases'}
      </button>
      {open ? (
        <div ref={cardRef} style={cardStyle}>
          <div className="form-field">
            <label>Search</label>
            <input
              type="text"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search by key or title"
              style={{ width: '100%' }}
              autoFocus
            />
          </div>
          <div style={{ maxHeight: 180, overflow: 'auto', marginBottom: 8 }}>
            {filtered.map((testCase) => (
              <label
                key={testCase.id}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  width: '100%',
                  marginBottom: 4,
                  fontSize: 12,
                  cursor: busy ? 'default' : 'pointer',
                }}
              >
                <input
                  type="checkbox"
                  checked={selectedIds.has(testCase.id)}
                  disabled={busy}
                  onChange={() => toggle(testCase.id)}
                />
                <span style={{ fontFamily: 'var(--mono)', fontWeight: 600 }}>{testCase.caseKey}</span>
                <span style={{ flex: 1 }}>{testCase.title}</span>
              </label>
            ))}
            {filtered.length === 0 ? (
              <div style={{ fontSize: 12, color: 'var(--text3)', padding: '8px 2px' }}>
                {query.trim() ? 'No matching test cases.' : searchRemote ? 'Type to search test cases.' : 'All cases are linked.'}
              </div>
            ) : null}
          </div>
          {error ? (
            <div className="admin-form-error" style={{ marginBottom: 8 }}>
              {error}
            </div>
          ) : null}
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <button type="button" className="btn" disabled={busy} onClick={() => setOpen(false)}>
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-p"
              disabled={busy || selectedIds.size === 0}
              onClick={() => void handleLinkSelected()}
            >
              {busy ? 'Linking…' : `Link ${selectedIds.size || ''} selected`.trim()}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  )
}
