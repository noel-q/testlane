'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import { AdminPageShell } from '../AdminPageShell'
import { AUDIT_AREA_CHIPS, AUDIT_DATE_PRESETS, AUDIT_ORG_AREA_CHIP, AuditFilterBar } from '@/fresh/components/audit/AuditFilterBar'
import { AuditTable } from '@/fresh/components/audit/AuditTable'
import { AuditTrailPanel, type AuditRoleNames } from '@/fresh/components/audit/AuditTrailPanel'
import { useOrgAuditTrail } from '@/fresh/components/audit/useOrgAuditTrail'
import { AUDIT_PAGE_SIZES } from '@/fresh/components/audit/useAuditTrail'
import { ListPager } from '@/fresh/components/ListPager'
import type { StyledSelectOption } from '@/fresh/components/StyledSelect'
import { useFresh } from '@/fresh/data/FreshProvider'
import { printReport } from '@/fresh/data/export-utils'
import {
  fetchAuditExportCsv,
  fetchAuditExportPrint,
  realAuditEntryToRow,
  type AuditEntityLabel,
  type AuditRenderOptions,
  type AuditTableRow,
  type RealAuditEntry,
} from '@/lib/testlane/audit-client'
import { TestlaneApiError } from '@/lib/testlane/project-client'
import { fetchRealUsers } from '@/lib/testlane/user-client'
import { fetchRealRoles } from '@/lib/testlane/admin-role-client'
import { csvCell } from '@testlane/db/utils/csv'

type EntityLabels = NonNullable<AuditRenderOptions['labelsByEntity']>

/** The fallback file when the server export can't answer: the current page's visible cells (WI-115: one page is loaded at a time). */
function loadedRowsCsv(rows: AuditTableRow[]): string {
  const header = ['When (UTC)', 'Actor', 'Action', 'Entity type', 'Project', 'Entity']
  const lines = rows.map((row) =>
    [row.when, row.actor.name, row.actionLabel, row.entityTypeLabel, row.projectKey ?? '', row.entityTitle ? `${row.entityRef} · ${row.entityTitle}` : row.entityRef]
      .map(csvCell)
      .join(','),
  )
  return [header.map(csvCell).join(','), ...lines].join('\r\n') + '\r\n'
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function downloadCsv(fileName: string, csv: string): number {
  // UTF-8 BOM so Excel reads it as UTF-8, as the server's own download does.
  const blob = new Blob([`﻿${csv}`], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = fileName
  a.click()
  URL.revokeObjectURL(url)
  return blob.size
}

interface ExportToast {
  title: string
  note?: string
  error?: boolean
}

/**
 * The org Audit Trail (WI-26): NEW-12's table, filter bar and trail panel across
 * every project in the org, with a Project column and filter and an
 * Organisation area. Fetching, filters, paging and the URL live in
 * `useOrgAuditTrail`. Export downloads the server export of the filter directly
 * (the admin shell has no project Reports).
 */
export function AdminAuditLogPageContent() {
  const { projects } = useFresh()
  const trail = useOrgAuditTrail()
  const [maximized, setMaximized] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [printing, setPrinting] = useState(false)
  const [toast, setToast] = useState<ExportToast | null>(null)
  const [userLabels, setUserLabels] = useState<Record<string, AuditEntityLabel>>({})
  const [roleNames, setRoleNames] = useState<AuditRoleNames>({})

  // `user.*` rows carry no name, so org rows are labelled from the org's users (as Admin Users loads them).
  useEffect(() => {
    let cancelled = false
    fetchRealUsers()
      .then((users) => {
        if (!cancelled) setUserLabels(Object.fromEntries(users.map((u) => [u.id, { ref: u.email, title: u.name }])))
      })
      .catch((err) => console.error('[testlane] Failed to load users for the org Audit Trail:', err))
    // `user.*` and role rows record roleDefinitionId; the panel's old → new shows the role's name.
    fetchRealRoles()
      .then((roles) => {
        if (!cancelled) setRoleNames(Object.fromEntries(roles.map((r) => [r.id, r.name])))
      })
      .catch((err) => console.error('[testlane] Failed to load roles for the org Audit Trail:', err))
    return () => {
      cancelled = true
    }
  }, [])

  // A closed panel opens next time at normal width.
  useEffect(() => {
    if (!trail.selected) setMaximized(false)
  }, [trail.selected])

  useEffect(() => {
    if (!toast) return
    const t = setTimeout(() => setToast(null), 8000)
    return () => clearTimeout(t)
  }, [toast])

  const projectOptions = useMemo<StyledSelectOption[]>(
    () => [
      { value: '', label: 'Any project' },
      ...projects
        .filter((p) => p.source === 'real')
        .slice()
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((p) => ({ value: p.id, label: `${p.name} (${p.key})` })),
    ],
    [projects],
  )

  // Each row links to its own project (rows come from every project in the org).
  const rowRenderOptions = useMemo(() => {
    const labelsByEntity: EntityLabels = {
      user: userLabels,
      project: Object.fromEntries(projects.map((p) => [p.id, { ref: p.key, title: p.name }])),
    }
    return (entry: RealAuditEntry): AuditRenderOptions => ({ projectKey: entry.projectKey ?? undefined, labelsByEntity })
  }, [userLabels, projects])

  const tableRows = useMemo<AuditTableRow[] | null>(
    () => (trail.rows ? trail.rows.map((entry) => realAuditEntryToRow(entry, rowRenderOptions(entry))) : null),
    [trail.rows, rowRenderOptions],
  )

  const selected = trail.selected
  const selectedId = useMemo(() => {
    if (!selected) return null
    if (selected.highlightId) return selected.highlightId
    return tableRows?.find((row) => row.entityType === selected.type && row.entityId === selected.id)?.id ?? null
  }, [selected, tableRows])

  const clickedEntry = useMemo(() => {
    if (!selected || !trail.rows) return null
    return (
      trail.rows.find((entry) => entry.id === selected.highlightId) ??
      trail.rows.find((entry) => entry.entityType === selected.type && entry.entityId === selected.id) ??
      null
    )
  }, [selected, trail.rows])

  // A project row's trail comes from its project, an org row's from the admin route. Opened from
  // the URL, the row's project is known once the rows load; one not on the loaded page reads the
  // admin route, which spans every project too.
  const panelEntity =
    selected && (selected.highlightId || trail.rows)
      ? {
          type: selected.type,
          id: selected.id,
          projectId: selected.highlightId ? selected.projectId : (clickedEntry?.projectId ?? null),
        }
      : null

  const runExport = useCallback(async () => {
    const fileName = `audit-trail-org-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}.csv`
    setExporting(true)
    try {
      const result = await fetchAuditExportCsv('org', trail.projectId || null, trail.filters)
      const size = downloadCsv(fileName, result.csv)
      setToast({
        title: `Export ready — ${fileName} (${formatBytes(size)})`,
        note: result.truncated ? 'Capped at 10,000 rows; narrow the filter for the rest.' : undefined,
      })
    } catch (err) {
      if (err instanceof TestlaneApiError && err.code !== 'INTERNAL_ERROR' && err.code !== 'UNKNOWN') {
        setToast({
          title:
            err.code === 'INSUFFICIENT_PERMISSIONS'
              ? "You don't have permission to export the organisation's Audit Trail."
              : err.message,
          error: true,
        })
        return
      }
      console.warn('[testlane] Server org audit export failed — using the loaded rows:', err)
      const size = downloadCsv(fileName, loadedRowsCsv(tableRows ?? []))
      setToast({
        title: `Export ready — ${fileName} (${formatBytes(size)})`,
        note: 'The server export failed, so this file holds the loaded rows only.',
      })
    } finally {
      setExporting(false)
    }
  }, [trail.projectId, trail.filters, tableRows])

  // WI-219: the PDF's filter line, built as the project tab builds its own (AuditScreen's filterLabel).
  const filterLabel = useMemo(() => {
    const project = trail.projectId ? projects.find((p) => p.id === trail.projectId) : null
    const parts = [project ? project.key : 'All projects']
    parts.push([...AUDIT_AREA_CHIPS, AUDIT_ORG_AREA_CHIP].find((chip) => chip.area === trail.area)?.label ?? 'All events')
    const actor = trail.actorId ? trail.actors.find((a) => a.id === trail.actorId) : null
    if (actor) parts.push(actor.name)
    if (trail.dateRange.preset === 'custom') {
      parts.push(`${trail.dateRange.fromDay || '…'} to ${trail.dateRange.toDay || '…'} UTC`)
    } else if (trail.dateRange.preset !== 'any') {
      parts.push(AUDIT_DATE_PRESETS.find((p) => p.value === trail.dateRange.preset)?.label ?? '')
    }
    if (trail.signIns) parts.push('Sign-ins')
    return parts.join(' · ')
  }, [trail.projectId, trail.area, trail.actorId, trail.actors, trail.dateRange, trail.signIns, projects])

  // WI-219: the org Audit Trail as a PDF, up to the organisation's PDF export row limit; no browser fallback.
  const runPdfExport = useCallback(async () => {
    setPrinting(true)
    try {
      const result = await fetchAuditExportPrint('org', trail.projectId || null, trail.filters, filterLabel)
      setToast({
        title: 'Report ready — Audit Trail',
        note: result.truncated
          ? "Capped at your organisation's PDF row limit; narrow the filter, or export CSV for up to 10,000 rows."
          : undefined,
      })
      const how = await printReport(result.html)
      if (how === 'opened') setToast((t) => (t ? { ...t, note: "Use your browser's Print to save it as PDF." } : t))
    } catch (err) {
      setToast({
        title:
          err instanceof TestlaneApiError && err.code === 'INSUFFICIENT_PERMISSIONS'
            ? "You don't have permission to export the organisation's Audit Trail."
            : err instanceof TestlaneApiError && err.code !== 'INTERNAL_ERROR' && err.code !== 'UNKNOWN'
              ? err.message
              : 'The PDF could not be created. Try again.',
        error: true,
      })
    } finally {
      setPrinting(false)
    }
  }, [trail.projectId, trail.filters, filterLabel])

  return (
    <AdminPageShell title="Audit Trail">
      <p className="admin-page-desc">Every change across the organisation and its projects · live from the audit database</p>

      <AuditFilterBar
        area={trail.area}
        onArea={trail.setArea}
        orgArea
        project={{ value: trail.projectId, options: projectOptions, onChange: trail.setProjectId }}
        searchablePickers
        actors={trail.actors}
        actorId={trail.actorId}
        onActor={trail.setActorId}
        dateRange={trail.dateRange}
        onDateRange={trail.setDateRange}
        signIns={trail.signIns}
        onSignIns={trail.setSignIns}
        total={trail.total}
        totalCapped={trail.totalCapped}
        trailing={
          <>
            <button type="button" className="btn btn-neutral" onClick={() => void runExport()} disabled={exporting || !trail.ready}>
              <i className="ti ti-download" style={{ fontSize: 13 }} />
              {exporting ? 'Exporting…' : 'Export CSV'}
            </button>
            <button type="button" className="btn btn-neutral" onClick={() => void runPdfExport()} disabled={printing || !trail.ready}>
              <i className="ti ti-report-analytics" style={{ fontSize: 13 }} />
              {printing ? 'Preparing…' : 'Export PDF'}
            </button>
          </>
        }
      />

      <div className={`audit-lay${panelEntity && maximized ? ' dp-maximized' : ''}`}>
        <div className="audit-main">
          <AuditTable
            rows={tableRows}
            selectedId={selectedId}
            onSelect={(row) =>
              trail.select({ type: row.entityType, id: row.entityId, projectId: row.projectId, highlightId: row.id })
            }
            emptyText={trail.error ?? 'No events match this filter.'}
            showProject
          />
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
        </div>
        <AuditTrailPanel
          entity={panelEntity}
          highlightId={selected?.highlightId ?? null}
          clickedEntry={clickedEntry}
          renderOptionsFor={rowRenderOptions}
          orgTrail
          includeSignIns={trail.signIns}
          roleNames={roleNames}
          maximized={maximized}
          onToggleMaximize={() => setMaximized((m) => !m)}
          onClose={() => {
            setMaximized(false)
            trail.select(null)
          }}
        />
      </div>

      {toast ? (
        <div className="exd-toast" role="status">
          <i
            className={`ti ${toast.error ? 'ti-alert-circle' : 'ti-circle-check'}`}
            style={{ color: toast.error ? 'var(--fail)' : 'var(--pass)', fontSize: 15 }}
          />
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontWeight: 600, fontSize: 11.5 }}>{toast.title}</div>
            {toast.note ? <div className="exd-dim exd-toast-note">{toast.note}</div> : null}
          </div>
          <button type="button" className="exd-close" onClick={() => setToast(null)} title="Dismiss">
            <i className="ti ti-x" />
          </button>
        </div>
      ) : null}
    </AdminPageShell>
  )
}
