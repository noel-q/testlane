'use client'

import { useEffect, useMemo, useState } from 'react'
import { useRouter } from 'next/navigation'
import { useFresh } from '../data/FreshProvider'
import { useNotifications } from '../hooks/useNotifications'
import { useMe } from '../hooks/useMe'
import type {
  DemoRun,
  ExportArtifact,
  ExportEntryPoint,
  ExportFormatChoice,
  ExportReportScope,
  ExportSectionKey,
} from '../data/demo-model'
import { newId } from '../data/demo-model'
import { formatCount } from '../data/bulk-cases'
import {
  artifactKindForChoice,
  artifactKindLabel,
  buildExportContent,
  downloadExport,
  EXPORT_SECTION_LABELS,
  fileExtensionForChoice,
  formatBytes,
  getExportContent,
  printReport,
  registerExportBlob,
} from '../data/export-utils'
import { fetchRealExportContent, generateRealExport } from '@/lib/testlane/export-client'
import { fetchAuditExportCsv, fetchAuditExportPrint, type AuditFilterParams } from '@/lib/testlane/audit-client'
import { TestlaneApiError } from '@/lib/testlane/project-client'
import { projectPath } from '../lib/project-routes'
import { viewerTimeZone, type RunReportOptions } from '../data/report-options'
import { CreateReportDialog } from './CreateReportDialog'

export interface ExportDrawerContext {
  entry: ExportEntryPoint
  run?: DemoRun
  /** Label + count for the "whole object" scope radio. */
  wholeLabel: string
  /** null: not known (the Audit Trail's count ran out of time), so no number is shown. */
  wholeCount: number | null
  /** The count is a floor (the Audit Trail's total stops at 10,000): printed as "10,000+" (BUG-246). */
  wholeCountCapped?: boolean
  wholeCountUnit?: string
  /** Current-filter scope (optional per entry point). */
  filterLabel?: string
  filteredCaseIds?: string[]
  /** Current-selection scope (optional per entry point). */
  selectedCaseIds?: string[]
  /** Audit entry point: the loaded rows, as text, for the fallback when the server export fails. */
  auditEvents?: { text: string; ctx: string; time: string }[]
  /** Audit entry point (NEW-12): the filter the server exports; `label` names it in Reports → Exports. */
  auditFilter?: {
    scope: 'project' | 'mine'
    projectId: string | null
    filters: AuditFilterParams
    label: string
  }
  /** File-name stem, e.g. "run-00001" / "project-DP". */
  fileStem: string
  /** Pre-select a format when opened from a format-specific entry point. */
  initialFormat?: ExportFormatChoice
  /** BUG-580: the Reports screen's scope and range; a Reports export prints only those runs (sent for `reports` only). */
  reportScope?: ExportReportScope
}

type ScopeChoice = 'whole' | 'filter' | 'selection'

const RUN_SECTIONS: ExportSectionKey[] = ['summary', 'perCase', 'stepDetail', 'defects', 'requirements', 'auditTrail']

const PRESETS: {
  id: string
  label: string
  format: ExportFormatChoice
  sections: ExportSectionKey[]
}[] = [
  { id: 'custom', label: 'Custom', format: 'csv', sections: [] },
  {
    id: 'signoff',
    label: 'Release sign-off pack',
    format: 'pdf',
    sections: ['summary', 'perCase', 'defects', 'requirements', 'auditTrail'],
  },
  { id: 'raw', label: 'Raw results (CSV)', format: 'csv', sections: ['summary', 'perCase'] },
  {
    id: 'full',
    label: 'Everything (CSV)',
    format: 'csv',
    sections: ['summary', 'perCase', 'stepDetail', 'defects', 'requirements', 'auditTrail'],
  },
]

interface ToastState {
  fileName: string
  sizeLabel: string
  kindLabel: string
  exportId: string
  /** An extra line, e.g. the audit export's cap or fallback. */
  note?: string
  /** WI-160: a PDF report, printed rather than downloaded ("Report ready — <title>", Print again). */
  report?: { title: string }
}

/** Server errors the audit export reports instead of falling back to the loaded rows. */
function isAuditExportRefusal(err: unknown): err is TestlaneApiError {
  return err instanceof TestlaneApiError && err.code !== 'INTERNAL_ERROR' && err.code !== 'UNKNOWN'
}

/** WI-160: the PDF report has no browser fallback; the server's refusal is shown as it is. */
export function reportErrorMessage(err: unknown): string {
  if (err instanceof TestlaneApiError) {
    if (err.code === 'INSUFFICIENT_PERMISSIONS') return "You don't have permission to export reports in this project."
    if (err.code !== 'INTERNAL_ERROR' && err.code !== 'UNKNOWN' && err.message) return err.message
  }
  return 'The report could not be created. Try again.'
}

const PRINT_FALLBACK_NOTE = "Use your browser's Print to save it as PDF."

export function ExportDrawer({
  open,
  onClose,
  context,
}: {
  open: boolean
  onClose: () => void
  context: ExportDrawerContext | null
}) {
  // VF-02: section/format picker — re-openable in two clicks; guard not registered.
  const router = useRouter()
  const { state, activeProject, recordExport } = useFresh()
  const { refreshNotifications } = useNotifications()
  const { me } = useMe()
  const [scope, setScope] = useState<ScopeChoice>('whole')
  const [format, setFormat] = useState<ExportFormatChoice>('pdf')
  const [sections, setSections] = useState<Set<ExportSectionKey>>(
    () => new Set<ExportSectionKey>(['summary', 'perCase', 'defects', 'requirements', 'auditTrail']),
  )
  const [preset, setPreset] = useState('signoff')
  const [toast, setToast] = useState<ToastState | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [generating, setGenerating] = useState(false)

  useEffect(() => {
    if (!open) return
    setScope('whole')
    setError(null)
    if (context?.initialFormat) {
      // Opened for a named format: format, preset and sections all match it (BUG-206).
      // Excel is no longer offered (WI-28); an 'excel' request opens on CSV, the file it always produced.
      applyPreset(context.initialFormat === 'pdf' ? 'signoff' : 'raw')
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  useEffect(() => {
    if (!toast) return
    const t = setTimeout(() => setToast(null), 8000)
    return () => clearTimeout(t)
  }, [toast])

  const sectionsForEntry = useMemo<ExportSectionKey[]>(() => {
    if (!context) return []
    return context.entry === 'run' ? RUN_SECTIONS : []
  }, [context])

  if (!context && !toast) return null

  const filterCount = context?.filteredCaseIds?.length ?? 0
  const selectionCount = context?.selectedCaseIds?.length ?? 0

  function toggleSection(key: ExportSectionKey) {
    setPreset('custom')
    setSections((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  function applyPreset(id: string) {
    setPreset(id)
    const p = PRESETS.find((x) => x.id === id)
    if (!p || p.id === 'custom') return
    setFormat(p.format)
    setSections(new Set(p.sections))
  }

  // BUG-580: only a Reports export carries the report's scope and range.
  const reportScopeField =
    context?.entry === 'reports' && context.reportScope ? { reportScope: context.reportScope } : {}

  function scopeFor(choice: ScopeChoice): { caseIds: string[] | undefined; scopeLabel: string } {
    if (!context) return { caseIds: undefined, scopeLabel: '' }
    return {
      caseIds: choice === 'filter' ? context.filteredCaseIds : choice === 'selection' ? context.selectedCaseIds : undefined,
      scopeLabel:
        choice === 'whole'
          ? context.wholeLabel
          : choice === 'filter'
            ? `${context.filterLabel} (${formatCount(filterCount)} cases)`
            : `Selected cases (${formatCount(selectionCount)})`,
    }
  }

  /**
   * WI-160: a PDF report is built on the server (no browser fallback), recorded in the export history with what
   * Re-generate needs, and printed: the browser's print dialog saves it as PDF.
   */
  async function createPdfReport(input: {
    scopeLabel: string
    caseIds: string[] | undefined
    fileName: string
    sections: ExportSectionKey[]
    reportOptions?: RunReportOptions
    title: string
  }): Promise<void> {
    if (!context || context.entry === 'audit') return
    const timeZone = viewerTimeZone()
    let content: string
    try {
      const meta = await generateRealExport(activeProject.id, {
        entry: context.entry,
        format: 'pdf',
        sections: input.sections,
        scopeLabel: input.scopeLabel,
        fileStem: context.fileStem,
        runId: context.run?.id,
        caseIds: input.caseIds,
        ...(input.reportOptions ? { reportOptions: input.reportOptions } : {}),
        ...reportScopeField,
        timeZone,
      })
      content = await fetchRealExportContent(activeProject.id, meta.id)
    } catch (err) {
      setError(reportErrorMessage(err))
      return
    }
    const id = newId('export')
    const { sizeBytes } = registerExportBlob(id, content, 'html')
    recordExport({
      id,
      projectId: activeProject.id,
      fileName: input.fileName,
      formatChoice: 'pdf',
      artifactKind: 'html',
      scopeLabel: input.scopeLabel,
      sections: input.sections,
      createdAt: new Date().toISOString(),
      sizeBytes,
      regen: {
        entry: context.entry,
        runId: context.run?.id,
        caseIds: input.caseIds,
        ...(input.reportOptions ? { reportOptions: input.reportOptions } : {}),
        ...reportScopeField,
        timeZone,
      },
    })
    refreshNotifications()
    onClose()
    setToast({
      fileName: input.fileName,
      sizeLabel: formatBytes(sizeBytes),
      kindLabel: artifactKindLabel('pdf'),
      exportId: id,
      report: { title: input.title },
    })
    const how = await printReport(content)
    if (how === 'opened') setToast((t) => (t && t.exportId === id ? { ...t, note: PRINT_FALLBACK_NOTE } : t))
  }

  /**
   * WI-219: the Audit Trail PDF: every event the filter matches up to the organisation's PDF export row limit, built
   * on the server and printed. No browser fallback (as WI-160's reports); the CSV keeps its own.
   */
  async function createAuditPdf(scopeLabel: string): Promise<void> {
    if (!context || context.entry !== 'audit' || !context.auditFilter) return
    const { scope: auditScope, projectId, filters, label } = context.auditFilter
    let result: { html: string; truncated: boolean }
    try {
      result = await fetchAuditExportPrint(auditScope, projectId, filters, label)
    } catch (err) {
      if (isAuditExportRefusal(err)) {
        setError(
          err.code === 'INSUFFICIENT_PERMISSIONS' ? "You don't have permission to export this project's Audit Trail." : err.message,
        )
      } else {
        setError('The PDF could not be created. Try again.')
      }
      return
    }
    const id = newId('export')
    const fileName = `${context.fileStem}-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}.html`
    const { sizeBytes } = registerExportBlob(id, result.html, 'html')
    recordExport({
      id,
      projectId: activeProject.id,
      fileName,
      formatChoice: 'pdf',
      artifactKind: 'html',
      scopeLabel,
      sections: ['summary'],
      createdAt: new Date().toISOString(),
      sizeBytes,
      regen: { entry: 'audit' },
    })
    onClose()
    setToast({
      fileName,
      sizeLabel: formatBytes(sizeBytes),
      kindLabel: artifactKindLabel('pdf'),
      exportId: id,
      report: { title: 'Audit Trail' },
      note: result.truncated
        ? "Capped at your organisation's PDF row limit; narrow the filter, or export CSV for up to 10,000 rows."
        : undefined,
    })
    const how = await printReport(result.html)
    if (how === 'opened') setToast((t) => (t && t.exportId === id ? { ...t, note: PRINT_FALLBACK_NOTE } : t))
  }

  async function handleCreateReport(options: RunReportOptions, choice: ScopeChoice) {
    if (!context || generating) return
    setGenerating(true)
    setError(null)
    try {
      const { caseIds, scopeLabel } = scopeFor(choice)
      await createPdfReport({
        scopeLabel,
        caseIds,
        fileName: `${context.fileStem}-report.html`,
        sections: ['summary'],
        reportOptions: options,
        title: context.run?.name ?? context.wholeLabel,
      })
    } finally {
      setGenerating(false)
    }
  }

  async function printAgain(exportId: string) {
    const content = await getExportContent(exportId)
    if (!content) return
    const how = await printReport(content)
    if (how === 'opened') setToast((t) => (t && t.exportId === exportId ? { ...t, note: PRINT_FALLBACK_NOTE } : t))
  }

  async function handleGenerate() {
    if (!context || generating) return
    setGenerating(true)
    setError(null)
    try {
    const { caseIds, scopeLabel } = scopeFor(scope)
    const chosenSections =
      context.entry === 'run' ? ([...sections] as ExportSectionKey[]) : (['summary'] as ExportSectionKey[])

    const id = newId('export')
    const isAudit = context.entry === 'audit'
    // Audit exports are CSV only and named as the server names them (audit-trail-<KEY|me>-<YYYYMMDD>.csv).
    const fileName = isAudit
      ? `${context.fileStem}-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}.csv`
      : `${context.fileStem}-${preset === 'custom' ? 'export' : preset}.${fileExtensionForChoice(format)}`
    const exportFormat: ExportFormatChoice = isAudit ? 'csv' : format
    let content: string
    let kind = artifactKindForChoice(exportFormat)
    let serverExport = false
    let note: string | undefined

    if (isAudit && format === 'pdf') {
      await createAuditPdf(scopeLabel)
      return
    }
    if (context.entry === 'audit' && context.auditFilter) {
      // NEW-12: everything the current filter matches, built on the server (capped at 10,000 rows).
      const { scope: auditScope, projectId, filters } = context.auditFilter
      try {
        const result = await fetchAuditExportCsv(auditScope, projectId, filters)
        content = result.csv
        kind = 'csv'
        if (result.truncated) note = 'Capped at 10,000 rows; narrow the filter for the rest.'
      } catch (err) {
        if (isAuditExportRefusal(err)) {
          setError(
            err.code === 'INSUFFICIENT_PERMISSIONS'
              ? "You don't have permission to export this project's Audit Trail."
              : err.message,
          )
          return
        }
        console.warn('[testlane] Server audit export failed — using the loaded rows:', err)
        const built = buildExportContent({
          entry: context.entry,
          state,
          projectId: activeProject.id,
          projectName: activeProject.name,
          caseIds,
          sections: chosenSections,
          formatChoice: 'csv',
          scopeLabel,
          auditEvents: context.auditEvents,
        })
        content = built.content
        kind = built.kind
        note = "The server export failed, so this file holds the loaded rows only."
      }
    } else if (context.entry === 'audit') {
      const built = buildExportContent({
        entry: context.entry,
        state,
        projectId: activeProject.id,
        projectName: activeProject.name,
        run: context.run,
        caseIds,
        sections: chosenSections,
        formatChoice: 'csv',
        scopeLabel,
        auditEvents: context.auditEvents,
      })
      content = built.content
      kind = built.kind
    } else if (format === 'pdf') {
      // WI-160: the Dashboard's and Reports' PDF report prints too; no browser fallback.
      await createPdfReport({
        scopeLabel,
        caseIds,
        fileName,
        sections: chosenSections,
        title: scopeLabel,
      })
      return
    } else {
      try {
        const meta = await generateRealExport(activeProject.id, {
          entry: context.entry,
          format,
          sections: chosenSections,
          scopeLabel,
          fileStem: context.fileStem,
          runId: context.run?.id,
          caseIds,
          ...reportScopeField,
        })
        content = await fetchRealExportContent(activeProject.id, meta.id)
        kind = meta.kind
        serverExport = true
      } catch (err) {
        console.warn('[testlane] Server export failed — using client generator:', err)
        const built = buildExportContent({
          entry: context.entry,
          state,
          projectId: activeProject.id,
          projectName: activeProject.name,
          run: context.run,
          caseIds,
          sections: chosenSections,
          formatChoice: format,
          scopeLabel,
          auditEvents: context.auditEvents,
        })
        content = built.content
        kind = built.kind
      }
    }

    const { sizeBytes } = registerExportBlob(id, content, kind)
    const artifact: ExportArtifact = {
      id,
      projectId: activeProject.id,
      fileName,
      formatChoice: exportFormat,
      artifactKind: artifactKindForChoice(exportFormat),
      scopeLabel,
      sections: chosenSections,
      createdAt: new Date().toISOString(),
      sizeBytes,
      regen: {
        entry: context.entry,
        runId: context.run?.id,
        caseIds,
        ...reportScopeField,
      },
    }
    recordExport(artifact)
    const sizeLabel = formatBytes(sizeBytes)
    setToast({
      fileName,
      sizeLabel,
      kindLabel: artifactKindLabel(exportFormat),
      exportId: id,
      note,
    })
    // The server wrote an "Export ready" notification; browser-made exports keep the toast only.
    if (serverExport) refreshNotifications()
    onClose()
    } finally {
      setGenerating(false)
    }
  }

  // WI-219: the Audit Trail PDF's Scope line names the organisation's PDF row limit (from `GET /api/me`).
  const auditPdf = !!context && context.entry === 'audit' && format === 'pdf'
  const pdfRowCap = me?.pdfRowCap

  // WI-160: a run's PDF report is Testiny's "Create test run report" dialog, not the drawer.
  const runReportDialog = open && !!context && context.entry === 'run' && format === 'pdf'

  return (
    <>
      {runReportDialog && context ? (
        <CreateReportDialog
          open
          scope={{
            wholeLabel: context.wholeLabel,
            wholeCount: context.wholeCount,
            filterLabel: context.filterLabel,
            filterCount,
            selectionCount,
          }}
          busy={generating}
          error={error}
          onClose={onClose}
          onCreate={(options, choice) => void handleCreateReport(options, choice)}
        />
      ) : null}
      {open && context && !runReportDialog ? (
        <div className="exd-overlay" onClick={onClose}>
          <div className="exd-drawer" onClick={(e) => e.stopPropagation()}>
            <div className="exd-hd">
              <i className="ti ti-download" style={{ fontSize: 14, color: 'var(--accent)' }} />
              <span className="exd-title">Export</span>
              <button type="button" className="exd-close" onClick={onClose} title="Close">
                <i className="ti ti-x" />
              </button>
            </div>
            <div className="exd-body">
              <div className="exd-sec">
                <div className="exd-sec-lbl">Scope</div>
                <label className="exd-radio">
                  <input type="radio" name="exd-scope" checked={scope === 'whole'} onChange={() => setScope('whole')} />
                  <span>
                    {context.wholeLabel}{' '}
                    {auditPdf ? (
                      // WI-219: the PDF's own limit, not the CSV's 10,000.
                      <span className="exd-dim">
                        ({context.wholeCount !== null ? `${formatCount(context.wholeCount)}${context.wholeCountCapped ? '+' : ''} events; ` : ''}
                        {pdfRowCap !== undefined
                          ? `the PDF holds up to ${formatCount(pdfRowCap)} rows (your organisation's PDF limit)`
                          : "the PDF holds up to your organisation's PDF limit"})
                      </span>
                    ) : context.wholeCount !== null ? (
                      <span className="exd-dim">
                        ({formatCount(context.wholeCount)}
                        {context.wholeCountCapped ? '+' : ''} {context.wholeCountUnit ?? 'cases'})
                      </span>
                    ) : null}
                  </span>
                </label>
                {context.entry !== 'audit' ? (
                <>
                <label className={`exd-radio${!context.filterLabel || filterCount === 0 ? ' exd-disabled' : ''}`}>
                  <input
                    type="radio"
                    name="exd-scope"
                    disabled={!context.filterLabel || filterCount === 0}
                    checked={scope === 'filter'}
                    onChange={() => setScope('filter')}
                  />
                  <span>
                    {context.filterLabel ? (
                      <>Current filter — {context.filterLabel} <span className="exd-dim">({formatCount(filterCount)} cases)</span></>
                    ) : (
                      <>Current filter <span className="exd-dim">(no filter active here)</span></>
                    )}
                  </span>
                </label>
                <label className={`exd-radio${selectionCount === 0 ? ' exd-disabled' : ''}`}>
                  <input
                    type="radio"
                    name="exd-scope"
                    disabled={selectionCount === 0}
                    checked={scope === 'selection'}
                    onChange={() => setScope('selection')}
                  />
                  <span>Current selection <span className="exd-dim">({formatCount(selectionCount)} cases)</span></span>
                </label>
                </>
                ) : null}
              </div>

              <div className="exd-sec">
                <div className="exd-sec-lbl">Format</div>
                <div className="exd-seg">
                  {(context.entry === 'audit' ? (['csv', 'pdf'] as ExportFormatChoice[]) : (['pdf', 'csv'] as ExportFormatChoice[])).map((f) => (
                    <button
                      key={f}
                      type="button"
                      className={`exd-seg-btn${format === f ? ' on' : ''}`}
                      onClick={() => {
                        setFormat(f)
                        setPreset('custom')
                      }}
                    >
                      {f === 'pdf' ? (context.entry === 'audit' ? 'PDF' : 'PDF report') : 'CSV'}
                    </button>
                  ))}
                </div>
              </div>

              {sectionsForEntry.length > 0 ? (
                <div className="exd-sec">
                  <div className="exd-sec-lbl" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    Contents
                    <select className="exd-preset" value={preset} onChange={(e) => applyPreset(e.target.value)}>
                      {PRESETS.map((p) => (
                        <option key={p.id} value={p.id}>{p.label}</option>
                      ))}
                    </select>
                  </div>
                  {sectionsForEntry.map((key) => (
                    <label key={key} className="exd-check">
                      <input type="checkbox" checked={sections.has(key)} onChange={() => toggleSection(key)} />
                      <span>{EXPORT_SECTION_LABELS[key]}</span>
                    </label>
                  ))}
                </div>
              ) : (
                <div className="exd-sec">
                  <div className="exd-sec-lbl">Contents</div>
                  <div className="exd-dim">
                    {context.entry === 'audit'
                      ? format === 'pdf'
                        ? "The events matching the current filter, newest first, up to your organisation's PDF row limit (UTC), landscape. CSV holds up to 10,000."
                        : 'Every event matching the current filter, newest first, up to 10,000 rows (UTC).'
                      : 'Project run summary table.'}
                  </div>
                </div>
              )}

              <div className="exd-sec">
                <label className="exd-check exd-disabled" title="Needs a backend — not available in the frontend prototype">
                  <input type="checkbox" disabled />
                  <span>Also create shareable link (expires 30 days) — <em>stub, needs backend</em></span>
                </label>
              </div>
            </div>
            {error ? <div className="exd-error" role="alert">{error}</div> : null}
            <div className="exd-foot">
              <button type="button" className="btn" onClick={onClose}>Cancel</button>
              <button
                type="button"
                className="btn btn-p"
                disabled={generating || (context.entry === 'run' && sections.size === 0)}
                onClick={() => void handleGenerate()}
              >
                <i className="ti ti-file-export" style={{ fontSize: 12 }} /> Generate export
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {toast ? (
        <div className="exd-toast" role="status">
          <i className="ti ti-circle-check" style={{ color: 'var(--pass)', fontSize: 15 }} />
          <div style={{ flex: 1, minWidth: 0 }}>
            {toast.report ? (
              <>
                <div style={{ fontWeight: 600, fontSize: 11.5 }}>Report ready — {toast.report.title}</div>
                <div className="exd-dim">Save as PDF in the print dialog · Print again until reload</div>
              </>
            ) : (
              <>
                <div style={{ fontWeight: 600, fontSize: 11.5 }}>Export ready — {toast.fileName} ({toast.sizeLabel})</div>
                <div className="exd-dim">{toast.kindLabel} · expires on reload</div>
              </>
            )}
            {toast.note ? <div className="exd-dim exd-toast-note">{toast.note}</div> : null}
          </div>
          {toast.report ? (
            <button
              type="button"
              className="btn btn-p"
              style={{ fontSize: 10.5, padding: '2px 8px' }}
              onClick={() => void printAgain(toast.exportId)}
            >
              Print again
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-p"
              style={{ fontSize: 10.5, padding: '2px 8px' }}
              onClick={() => downloadExport(toast.exportId, toast.fileName)}
            >
              Download
            </button>
          )}
          <button
            type="button"
            className="btn"
            style={{ fontSize: 10.5, padding: '2px 8px' }}
            onClick={() => {
              setToast(null)
              router.push(`${projectPath(activeProject.key, 'reports')}?view=exports`)
            }}
          >
            Open exports
          </button>
          <button type="button" className="exd-close" onClick={() => setToast(null)} title="Dismiss">
            <i className="ti ti-x" />
          </button>
        </div>
      ) : null}
    </>
  )
}
