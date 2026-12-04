'use client'

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { ConfirmDialog } from '../ConfirmDialog'
import { PURGE_FINAL_COPY, PURGE_RECYCLE_COPY, type PurgeKind } from '../PurgeRecycleButton'
import { useFresh } from '../../data/FreshProvider'
import { formatRelativeTime } from '../../data/demo-model'
import { fetchPurgeMode, isRealId, type RecycleBinListItem } from '@/lib/testlane/case-client'
import { resolveActorName, useUserDirectory } from '@/lib/testlane/user-directory'

export type RecycleBinKind = 'case' | 'folder' | 'run' | 'plan'

const KIND_TO_ENTITY: Record<RecycleBinKind, RecycleBinListItem['entityType']> = {
  case: 'test_case',
  folder: 'folder',
  run: 'test_run',
  plan: 'test_plan',
}

export function RecycleBinView({
  rows,
  kind,
  canPurge,
  canRestore = true,
  resetKey,
  nameColumn,
  renderDetail,
  showActor = true,
  layout = 'table',
  emptyIcon = 'ti-trash',
  emptyTitle = 'Recycle Bin is empty',
  emptyCopy,
  restoreEnabledTitle,
  restoreTitleFor,
  onAfterChange,
  totalCount,
  scopeLabel = 'in the Recycle Bin',
  onBulkRestore,
}: {
  rows: RecycleBinListItem[]
  kind: RecycleBinKind
  canPurge: boolean
  /** BUG-268: false hides Restore (bulk bar and row menu) for a role without the edit key. */
  canRestore?: boolean
  resetKey: string
  nameColumn: string
  renderDetail?: (row: RecycleBinListItem) => ReactNode
  showActor?: boolean
  layout?: 'table' | 'list'
  emptyIcon?: string
  emptyTitle?: string
  emptyCopy: string
  restoreEnabledTitle: string
  /** WI-163: a row's own Restore title (a folder names the cases deleted with it); else restoreEnabledTitle. */
  restoreTitleFor?: (row: RecycleBinListItem) => string
  onAfterChange?: () => void
  /**
   * WI-21 (case bin): the bin's total when `rows` is one page of it. With every row on the
   * page selected and more in the bin, the view offers "Select all N {scopeLabel}".
   */
  totalCount?: number
  scopeLabel?: string
  /** Replaces the per-id bulk restore (the case bin's chunked server restore, with its own confirmation). */
  onBulkRestore?: (selection: { ids: string[]; all: boolean }) => void
}) {
  const {
    activeProject,
    restoreCase,
    restoreFolder,
    restorePlan,
    purgeCaseNow,
    purgeFolderNow,
    purgePlanNow,
    purgeRunNow,
    restoreRecycleBinItems,
    purgeRecycleBinItems,
  } = useFresh()
  const { byId: userDirectoryById } = useUserDirectory(
    isRealId(activeProject.id) ? activeProject.id : undefined,
  )

  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [menu, setMenu] = useState<{ entityId: string; x: number; y: number } | null>(null)
  const [rowPurgeId, setRowPurgeId] = useState<string | null>(null)
  const [bulkPurgeOpen, setBulkPurgeOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [allInScope, setAllInScope] = useState(false)
  // G7: whether Purge deletes for real here; the old wording until the server says (and for anyone who can't purge).
  const [trueDelete, setTrueDelete] = useState(false)
  const menuRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    setTrueDelete(false)
    if (!canPurge || !isRealId(activeProject.id)) return
    let cancelled = false
    fetchPurgeMode(activeProject.id)
      .then((mode) => {
        if (!cancelled) setTrueDelete(mode.trueDelete)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [canPurge, activeProject.id])

  useEffect(() => {
    setSelectedIds(new Set())
    setAllInScope(false)
    setMenu(null)
    setRowPurgeId(null)
    setBulkPurgeOpen(false)
  }, [resetKey])

  const visibleIds = useMemo(() => rows.map((row) => row.entityId), [rows])
  const visibleIdSet = useMemo(() => new Set(visibleIds), [visibleIds])

  useEffect(() => {
    setSelectedIds((prev) => {
      const next = new Set([...prev].filter((id) => visibleIdSet.has(id)))
      return next.size === prev.size ? prev : next
    })
  }, [visibleIdSet])

  useEffect(() => {
    if (!menu) return
    function onDoc(event: MouseEvent) {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        setMenu(null)
      }
    }
    document.addEventListener('mousedown', onDoc)
    return () => document.removeEventListener('mousedown', onDoc)
  }, [menu])

  const allSelected = visibleIds.length > 0 && visibleIds.every((id) => selectedIds.has(id))
  const someSelected = visibleIds.some((id) => selectedIds.has(id))
  const canOfferScope = totalCount != null && totalCount > visibleIds.length
  const scoped = allInScope && allSelected && canOfferScope
  const selectedCount = scoped ? (totalCount ?? selectedIds.size) : selectedIds.size
  const namesById = useMemo(() => Object.fromEntries(rows.map((row) => [row.entityId, row.name])), [rows])
  const entityType = KIND_TO_ENTITY[kind]
  const purgeKind: PurgeKind = kind
  const purgeCopy = (trueDelete ? PURGE_FINAL_COPY : PURGE_RECYCLE_COPY)[purgeKind]

  function toggleRow(entityId: string) {
    setAllInScope(false)
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(entityId)) next.delete(entityId)
      else next.add(entityId)
      return next
    })
  }

  function toggleAll(checked: boolean) {
    setAllInScope(false)
    setSelectedIds(checked ? new Set(visibleIds) : new Set())
  }

  function clearSelection() {
    setAllInScope(false)
    setSelectedIds(new Set())
  }

  async function restoreOne(row: RecycleBinListItem) {
    if (busy) return
    setMenu(null)
    setBusy(true)
    try {
      let ok = false
      if (kind === 'case') ok = await restoreCase(row.entityId)
      else if (kind === 'folder') ok = await restoreFolder(row.entityId)
      else if (kind === 'plan') ok = await restorePlan(row.entityId)
      else {
        const result = await restoreRecycleBinItems('test_run', [row.entityId])
        ok = result.succeeded.includes(row.entityId)
      }
      if (ok) {
        setSelectedIds((prev) => {
          const next = new Set(prev)
          next.delete(row.entityId)
          return next
        })
        onAfterChange?.()
      }
    } finally {
      setBusy(false)
    }
  }

  async function purgeOne(entityId: string) {
    if (busy) return
    setRowPurgeId(null)
    setBusy(true)
    try {
      let ok = false
      if (kind === 'case') ok = await purgeCaseNow(entityId)
      else if (kind === 'folder') ok = await purgeFolderNow(entityId)
      else if (kind === 'plan') ok = await purgePlanNow(entityId)
      else ok = await purgeRunNow(entityId)
      if (ok) {
        setSelectedIds((prev) => {
          const next = new Set(prev)
          next.delete(entityId)
          return next
        })
        onAfterChange?.()
      }
    } finally {
      setBusy(false)
    }
  }

  async function restoreSelected() {
    if (selectedCount === 0 || busy) return
    if (onBulkRestore) {
      onBulkRestore({ ids: [...selectedIds], all: scoped })
      return
    }
    setBusy(true)
    try {
      const result = await restoreRecycleBinItems(entityType, [...selectedIds], namesById)
      clearSelection()
      if (result.succeeded.length > 0) onAfterChange?.()
    } finally {
      setBusy(false)
    }
  }

  async function purgeSelected() {
    if (selectedCount === 0 || busy) return
    setBulkPurgeOpen(false)
    setBusy(true)
    try {
      const result = await purgeRecycleBinItems(entityType, [...selectedIds], namesById)
      clearSelection()
      if (result.succeeded.length > 0) onAfterChange?.()
    } finally {
      setBusy(false)
    }
  }

  function openMenu(entityId: string, button: HTMLElement) {
    const rect = button.getBoundingClientRect()
    setMenu(menu?.entityId === entityId ? null : { entityId, x: rect.right, y: rect.bottom + 4 })
  }

  const bindSelectAll = (el: HTMLInputElement | null) => {
    if (el) el.indeterminate = someSelected && !allSelected
  }

  const selectAllCheckbox = (
    <input
      type="checkbox"
      aria-label={`Select all ${nameColumn.toLowerCase()}s`}
      checked={allSelected}
      ref={bindSelectAll}
      onChange={(event) => toggleAll(event.target.checked)}
    />
  )

  function rowCheckbox(entityId: string, label: string) {
    return (
      <input
        type="checkbox"
        aria-label={`Select ${label}`}
        checked={selectedIds.has(entityId)}
        onChange={() => toggleRow(entityId)}
        onClick={(event) => event.stopPropagation()}
      />
    )
  }

  function menuButton(entityId: string) {
    if (!canRestore && !canPurge) return null
    return (
      <button
        type="button"
        className="row-ctx-btn"
        title="More options"
        style={layout === 'list' ? { display: 'inline-flex' } : undefined}
        onClick={(event) => {
          event.stopPropagation()
          openMenu(entityId, event.currentTarget)
        }}
      >
        <i className="ti ti-dots" style={{ fontSize: 13 }} />
      </button>
    )
  }

  function recycledMeta(row: RecycleBinListItem) {
    const actor = showActor ? ` by ${resolveActorName(userDirectoryById, row.recycledBy)}` : ''
    return `Recycled ${formatRelativeTime(row.recycledAt)}${actor}`
  }

  const menuRow = menu ? rows.find((row) => row.entityId === menu.entityId) : null

  const bulkBar = (
    <div className={`bulk${selectedCount > 0 ? ' on' : ''}`}>
      <span className="bulk-n">{selectedCount} selected</span>
      {canRestore ? (
        <button
          type="button"
          className="btn btn-neutral btn-sm"
          disabled={busy || selectedCount === 0}
          onClick={() => void restoreSelected()}
        >
          <i className="ti ti-restore" style={{ fontSize: 12 }} /> Restore
        </button>
      ) : null}
      {canPurge ? (
        <button
          type="button"
          className="btn btn-neutral btn-sm"
          disabled={busy || selectedCount === 0 || scoped}
          title={scoped ? 'Purge works on picked rows only' : undefined}
          onClick={() => setBulkPurgeOpen(true)}
        >
          <i className="ti ti-trash" style={{ fontSize: 12 }} /> Purge
        </button>
      ) : null}
      <button type="button" className="btn btn-sm" disabled={busy} onClick={clearSelection}>
        Clear
      </button>
    </div>
  )

  const scopeBanner =
    allSelected && canOfferScope ? (
      <div className="bulk-scope-banner">
        {scoped ? (
          <>
            All {totalCount} {scopeLabel} are selected.{' '}
            <button type="button" className="linkish" onClick={clearSelection}>
              Clear selection
            </button>
          </>
        ) : (
          <>
            All {visibleIds.length} on this page are selected.{' '}
            <button type="button" className="linkish" onClick={() => setAllInScope(true)}>
              Select all {totalCount} {scopeLabel}
            </button>
            .
          </>
        )}
      </div>
    ) : null

  if (rows.length === 0) {
    if (layout === 'list') {
      return <div className="pl-empty-list">{emptyCopy}</div>
    }
    return (
      <div className="empty-state on">
        <div className="empty-card">
          <i className={`ti ${emptyIcon}`} />
          <div className="empty-title">{emptyTitle}</div>
          <div className="empty-copy">{emptyCopy}</div>
        </div>
      </div>
    )
  }

  const body = layout === 'list' ? (
    <>
      {bulkBar}
      {scopeBanner}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 14px', borderBottom: '1px solid var(--border)' }}>
        {selectAllCheckbox}
        <span style={{ fontSize: 11, color: 'var(--text3)' }}>Select all</span>
      </div>
      {rows.map((row) => (
        <div key={row.entityId} className="pl-item" style={{ paddingRight: 48, cursor: 'default' }}>
          <div style={{ display: 'flex', gap: 8, alignItems: 'flex-start' }}>
            {rowCheckbox(row.entityId, row.name)}
            <div style={{ minWidth: 0, flex: 1 }}>
              <div className="t" style={{ fontWeight: 600 }}>{row.name}</div>
              {renderDetail?.(row)}
              <div className="m">
                <span>{recycledMeta(row)}</span>
              </div>
            </div>
          </div>
          <div className="pl-item-actions" style={{ display: 'flex' }} onClick={(event) => event.stopPropagation()}>
            {menuButton(row.entityId)}
          </div>
        </div>
      ))}
    </>
  ) : (
    <>
      {bulkBar}
      {scopeBanner}
      <table className="tbl">
        <thead>
          <tr>
            <th style={{ width: 28 }}>{selectAllCheckbox}</th>
            <th>{nameColumn}</th>
            <th style={{ width: 36 }} />
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.entityId}>
              <td onClick={(event) => event.stopPropagation()}>
                {rowCheckbox(row.entityId, row.name)}
              </td>
              <td>
                <div style={{ fontWeight: 600 }}>{row.name}</div>
                {renderDetail?.(row)}
                <div style={{ fontSize: 11, color: 'var(--text3)', marginTop: 2 }}>
                  {recycledMeta(row)}
                </div>
              </td>
              <td
                style={{ width: 36, textAlign: 'center' }}
                className="row-actions-cell"
                onClick={(event) => event.stopPropagation()}
              >
                {menuButton(row.entityId)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  )

  return (
    <>
      {body}
      {menu && menuRow
        ? createPortal(
            <div
              ref={menuRef}
              className="ctx-menu"
              style={{ position: 'fixed', top: menu.y, left: menu.x - 160, zIndex: 1000, minWidth: 160 }}
            >
              {canRestore ? (
                <button
                  type="button"
                  className="ctx-item"
                  disabled={busy}
                  title={restoreTitleFor ? restoreTitleFor(menuRow) : restoreEnabledTitle}
                  onClick={() => void restoreOne(menuRow)}
                >
                  <i className="ti ti-restore" /> Restore
                </button>
              ) : null}
              {canPurge ? (
                <button
                  type="button"
                  className="ctx-item ctx-item-danger"
                  disabled={busy}
                  onClick={() => {
                    setMenu(null)
                    setRowPurgeId(menuRow.entityId)
                  }}
                >
                  <i className="ti ti-trash" /> Purge
                </button>
              ) : null}
            </div>,
            document.body,
          )
        : null}
      {rowPurgeId
        ? createPortal(
            <ConfirmDialog
              open
              title={purgeCopy.title}
              message={purgeCopy.message}
              confirmLabel={purgeCopy.confirmLabel}
              severity={purgeCopy.severity}
              onConfirm={() => void purgeOne(rowPurgeId)}
              onCancel={() => setRowPurgeId(null)}
            />,
            document.body,
          )
        : null}
      {bulkPurgeOpen
        ? createPortal(
            <ConfirmDialog
              open
              title={purgeCopy.title}
              message={
                !trueDelete && (purgeKind === 'case' || purgeKind === 'run')
                  ? `End the restore offer for ${selectedCount} item${selectedCount === 1 ? '' : 's'}? They stay archived.`
                  : `Permanently delete ${selectedCount} item${selectedCount === 1 ? '' : 's'}? This cannot be undone.`
              }
              confirmLabel={purgeCopy.confirmLabel}
              severity={purgeCopy.severity}
              onConfirm={() => void purgeSelected()}
              onCancel={() => setBulkPurgeOpen(false)}
            />,
            document.body,
          )
        : null}
    </>
  )
}
