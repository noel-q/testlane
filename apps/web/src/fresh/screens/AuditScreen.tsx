'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { FreshTopbar } from '../components/FreshTopbar'
import { projectBreadcrumbs } from '../lib/project-breadcrumbs'
import { ExportDrawer, type ExportDrawerContext } from '../components/ExportDrawer'
import { AUDIT_AREA_CHIPS, AUDIT_DATE_PRESETS, AuditFilterBar } from '../components/audit/AuditFilterBar'
import { AuditTable } from '../components/audit/AuditTable'
import { ListPager } from '../components/ListPager'
import { AuditTrailPanel } from '../components/audit/AuditTrailPanel'
import { AUDIT_PAGE_SIZES, useAuditTrail } from '../components/audit/useAuditTrail'
import { useFresh } from '../data/FreshProvider'
import {
  realAuditEntryToRow,
  type AuditRenderOptions,
  type AuditTableRow,
  type RealAuditEntry,
} from '@/lib/testlane/audit-client'
import { testCasePath, testRunPath, planPath } from '../lib/project-routes'

/**
 * The Audit Trail (NEW-12): a thin host. Fetching, filters, paging and the URL
 * live in `useAuditTrail`; the table and filter bar are shared components.
 */
export function AuditScreen() {
  const { activeProject, activeCases, activePlans, activeRuns } = useFresh()
  const trail = useAuditTrail()
  const [exportOpen, setExportOpen] = useState(false)
  const [maximized, setMaximized] = useState(false)
  // A closed panel (Close, Escape, a project switch) opens next time at normal width.
  useEffect(() => {
    if (!trail.selected) setMaximized(false)
  }, [trail.selected])

  // Refs, titles and links for rows whose payload carries none, from the synced lists.
  const renderOptions = useMemo<AuditRenderOptions>(
    () => ({
      projectKey: activeProject.key,
      labelsByEntity: {
        project: { [activeProject.id]: { ref: activeProject.key, title: activeProject.name } },
        test_case: Object.fromEntries(
          activeCases.map((c) => [
            c.id,
            {
              ref: c.caseKey ?? c.title,
              title: c.title,
              href: c.caseKey ? testCasePath(activeProject.key, c.caseKey) : undefined,
            },
          ]),
        ),
        test_plan: Object.fromEntries(
          activePlans.map((p) => [p.id, { ref: p.planKey, title: p.title, href: planPath(activeProject.key, p.planKey) }]),
        ),
        test_run: Object.fromEntries(
          activeRuns.map((r) => [r.id, { ref: r.runKey, title: r.name, href: testRunPath(activeProject.key, r.runKey) }]),
        ),
      },
    }),
    [activeCases, activePlans, activeRuns, activeProject.key, activeProject.id, activeProject.name],
  )

  // My history spans projects: this project's links and labels apply only to its own rows;
  // other rows keep the ref from their payload, unlinked.
  const optionsFor = useMemo(
    () => (entry: RealAuditEntry) => (entry.projectId === activeProject.id ? renderOptions : undefined),
    [renderOptions, activeProject.id],
  )
  const tableRows = useMemo<AuditTableRow[] | null>(
    () => (trail.rows ? trail.rows.map((entry) => realAuditEntryToRow(entry, optionsFor(entry))) : null),
    [trail.rows, optionsFor],
  )

  const selectedId = useMemo(() => {
    const sel = trail.selected
    if (!sel) return null
    if (sel.highlightId) return sel.highlightId
    return tableRows?.find((row) => row.entityType === sel.type && row.entityId === sel.id)?.id ?? null
  }, [trail.selected, tableRows])

  // The panel's entity: its trail is fetched from the row's project (My history rows can be
  // from another project; org-level rows have none and show the single event).
  const selected = trail.selected
  const clickedEntry = useMemo(() => {
    if (!selected || !trail.rows) return null
    return (
      trail.rows.find((entry) => entry.id === selected.highlightId) ??
      trail.rows.find((entry) => entry.entityType === selected.type && entry.entityId === selected.id) ??
      null
    )
  }, [selected, trail.rows])
  const panelProjectId = selected
    ? selected.highlightId
      ? selected.projectId
      : trail.scope === 'project'
        ? activeProject.id
        : (clickedEntry?.projectId ?? null)
    : null
  const panelEntity = selected ? { type: selected.type, id: selected.id, projectId: panelProjectId } : null

  // Export = everything the current filter matches, built on the server; the loaded rows
  // (as text) are only the fallback when that call fails.
  const filterLabel = useMemo(() => {
    const parts = ['Audit Trail']
    if (trail.scope === 'mine') parts.push('My history')
    parts.push(AUDIT_AREA_CHIPS.find((chip) => chip.area === trail.area)?.label ?? 'All events')
    if (trail.scope === 'mine' && trail.signIns) parts.push('Sign-ins')
    const actor = trail.scope === 'project' && trail.actorId ? trail.actors.find((a) => a.id === trail.actorId) : null
    if (actor) parts.push(actor.name)
    if (trail.dateRange.preset === 'custom') {
      parts.push(`${trail.dateRange.fromDay || '…'} to ${trail.dateRange.toDay || '…'} UTC`)
    } else if (trail.dateRange.preset !== 'any') {
      parts.push(AUDIT_DATE_PRESETS.find((p) => p.value === trail.dateRange.preset)?.label ?? '')
    }
    return parts.join(' · ')
  }, [trail.scope, trail.area, trail.actorId, trail.actors, trail.dateRange, trail.signIns])

  const exportContext: ExportDrawerContext = useMemo(() => {
    const loaded = tableRows ?? []
    return {
      entry: 'audit' as const,
      wholeLabel: filterLabel,
      // WI-115: the whole count is the filter's total (the export reads it on the server, capped at 10,000).
      // No total (the count ran out of time): no number, never the page's row count.
      wholeCount: trail.total,
      wholeCountCapped: trail.totalCapped,
      wholeCountUnit: trail.totalCapped ? 'events; the export stops at 10,000' : 'events',
      auditEvents: loaded.map((row) => ({
        text: [row.actor.name, row.actionLabel, row.entityTypeLabel.toLowerCase(), row.entityRef, row.entityTitle]
          .filter(Boolean)
          .join(' '),
        ctx: `${row.entityTypeLabel} · ${row.raw.action}`,
        time: row.when,
      })),
      auditFilter: {
        scope: trail.scope,
        projectId: trail.scope === 'mine' ? null : activeProject.id,
        filters: trail.filters,
        label: filterLabel,
      },
      fileStem: `audit-trail-${trail.scope === 'mine' ? 'me' : activeProject.key}`,
      initialFormat: 'csv',
    }
  }, [tableRows, trail.scope, trail.filters, trail.total, trail.totalCapped, filterLabel, activeProject.key, activeProject.id])

  const emptyText = !trail.isReal
    ? 'The Audit Trail is available on server-backed projects.'
    : (trail.error ?? 'No events match this filter.')

  return (
    <div className="view">
      <FreshTopbar
        breadcrumbs={projectBreadcrumbs(activeProject.key, activeProject.name, 'audit', 'Audit Trail')}
        searchPlaceholder="Search audit…"
        searchWidth={200}
        showSearch
      />

      <div className="screen-wrap audit-screen-wrap">
        <div className="page-head">
          <div>
            <h1>Audit Trail</h1>
            <div className="sub">
              {trail.scope === 'mine'
                ? 'Your own actions across every project you can access'
                : 'Append-only record · live from the audit database'}
            </div>
          </div>
        </div>

        <AuditFilterBar
          scope={trail.scope}
          onScope={trail.setScope}
          myHistoryEnabled={trail.isReal}
          area={trail.area}
          onArea={trail.setArea}
          actors={trail.actors}
          actorId={trail.actorId}
          onActor={trail.setActorId}
          dateRange={trail.dateRange}
          onDateRange={trail.setDateRange}
          signIns={trail.signIns}
          onSignIns={trail.scope === 'mine' ? trail.setSignIns : undefined}
          total={trail.isReal ? trail.total : 0}
          totalCapped={trail.totalCapped}
          trailing={
            <button type="button" className="btn btn-neutral" onClick={() => setExportOpen(true)} disabled={!trail.isReal}>
              <i className="ti ti-download" style={{ fontSize: 13 }} />
              Export
            </button>
          }
        />

        <div className={`audit-lay${panelEntity && maximized ? ' dp-maximized' : ''}`}>
          <div className="audit-main">
            <AuditTable
              rows={trail.isReal ? tableRows : []}
              selectedId={selectedId}
              onSelect={(row) =>
                trail.select({ type: row.entityType, id: row.entityId, projectId: row.projectId, highlightId: row.id })
              }
              emptyText={emptyText}
            />
            {trail.isReal ? (
              <ListPager
                page={trail.page}
                pageSize={trail.pageSize}
                pageSizes={AUDIT_PAGE_SIZES}
                rowCount={trail.rows?.length ?? 0}
                total={trail.total}
                totalCapped={trail.totalCapped}
                hasNext={trail.hasNext}
                loading={trail.loading}
                onPage={(page) => (page > trail.page ? trail.goNext() : trail.goPrev())}
                onPageSize={trail.setPageSize}
              />
            ) : null}
          </div>
          <AuditTrailPanel
            entity={panelEntity}
            highlightId={selected?.highlightId ?? null}
            clickedEntry={clickedEntry}
            renderOptions={panelProjectId === activeProject.id ? renderOptions : undefined}
            maximized={maximized}
            onToggleMaximize={() => setMaximized((m) => !m)}
            onClose={() => {
              setMaximized(false)
              trail.select(null)
            }}
          />
        </div>
      </div>
      <ExportDrawer open={exportOpen} onClose={() => setExportOpen(false)} context={exportContext} />
    </div>
  )
}
