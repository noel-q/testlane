'use client'

import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { useFresh } from '../data/FreshProvider'
import type { AdminCustomField } from '../data/demo-model'
import { formatCount } from '../data/bulk-cases'
import {
  DEFAULT_RUN_REPORT_OPTIONS,
  MAX_ADDITIONAL_DESCRIPTION,
  type PlanReportOptions,
  type ReportFilterCondition,
  type RunReportDetailOptions,
  type RunReportOptions,
} from '../data/report-options'
import { fetchProjectCustomFields } from '@/lib/testlane/custom-field-client'
import { useProjectMemberOptions } from './runs-v2/useProjectMemberOptions'
import { isConditionValid, ReportFilterRows, type ReportFilterSources } from './ReportFilterRows'
import { DialogResizeHandles, useDialog } from './useDialog'

/**
 * WI-160: Testiny's "Create test run report" dialog. Filter, Content, Shown tables and Options at Testiny's
 * defaults, then Testlane's Scope. Create report hands the options to the caller (ExportDrawer), which builds the
 * report on the server and opens the browser's print dialog on it.
 */

export type ReportScopeChoice = 'whole' | 'filter' | 'selection'

export interface ReportScopeInfo {
  wholeLabel: string
  wholeCount: number | null
  filterLabel?: string
  filterCount: number
  selectionCount: number
}

export interface CreateReportDialogProps {
  open: boolean
  scope: ReportScopeInfo
  busy: boolean
  error: string | null
  onClose: () => void
  onCreate: (options: RunReportOptions, scope: ReportScopeChoice) => void
}

type DetailKey = Exclude<keyof RunReportDetailOptions, 'additionalFields'>

const DETAIL_LEFT: [DetailKey, string][] = [
  ['includePassed', 'Include details also for passed tests'],
  ['resultCommentsAndAttachments', 'Result comments & attachments'],
  ['resultHistory', 'Result history'],
  ['caseContent', 'Test case (Precondition, Steps, …)'],
]
const DETAIL_RIGHT: [DetailKey, string][] = [
  ['folders', 'Test case folders'],
  ['caseAttachments', 'Test case attachments'],
  ['linkedRequirements', 'Linked requirements'],
  ['linkedDefects', 'Linked defects'],
]

type TableKey = 'notPassedSummary' | 'requirementsSummary' | 'defectsSummary' | 'casesWithoutRequirements'
const TABLES: [TableKey, string][] = [
  ['notPassedSummary', 'Summary of not passed tests'],
  ['requirementsSummary', 'Summary of linked requirements'],
  ['defectsSummary', 'Summary of linked defects'],
  ['casesWithoutRequirements', 'Test cases without requirements'],
]

function freshOptions(): RunReportOptions {
  return { ...DEFAULT_RUN_REPORT_OPTIONS, filter: [], details: { ...DEFAULT_RUN_REPORT_OPTIONS.details, additionalFields: [] } }
}

/** The project's folders as flat paths ("Parent / Child"), sorted. */
function useFolderPaths(): { id: string; path: string }[] {
  const { state, activeProject } = useFresh()
  return useMemo(() => {
    const folders = state.folders.filter((f) => f.projectId === activeProject.id)
    const byId = new Map(folders.map((f) => [f.id, f]))
    const pathOf = (id: string): string => {
      const names: string[] = []
      const seen = new Set<string>()
      let cur = byId.get(id)
      while (cur && !seen.has(cur.id)) {
        seen.add(cur.id)
        names.unshift(cur.name)
        cur = cur.parentId ? byId.get(cur.parentId) : undefined
      }
      return names.join(' / ')
    }
    return folders.map((f) => ({ id: f.id, path: pathOf(f.id) })).sort((a, b) => a.path.localeCompare(b.path))
  }, [state.folders, activeProject.id])
}

/** The data the filter rows and the field picker offer, for the active project. */
export function useReportFilterSources(open: boolean): ReportFilterSources {
  const { activeProject } = useFresh()
  const folders = useFolderPaths()
  const { members } = useProjectMemberOptions(open ? activeProject.id : undefined)
  const [customFields, setCustomFields] = useState<AdminCustomField[]>([])
  useEffect(() => {
    if (!open) return
    let live = true
    fetchProjectCustomFields(activeProject.id)
      .then((fields) => {
        if (live) setCustomFields(fields.filter((f) => f.active !== false && f.enabled !== false))
      })
      .catch(() => {
        if (live) setCustomFields([])
      })
    return () => {
      live = false
    }
  }, [open, activeProject.id])
  return { folders, members, customFields }
}

/** The report content options (Content, Shown tables, Options), shared with the plan report. */
export function ReportContentOptions({
  options,
  setOptions,
  additionalOn,
  setAdditionalOn,
  additionalText,
  setAdditionalText,
  fieldsOn,
  setFieldsOn,
  customFields,
  runDescriptionLabel = 'Test run description',
  extraContent,
}: {
  options: RunReportOptions
  setOptions: (next: RunReportOptions) => void
  additionalOn: boolean
  setAdditionalOn: (v: boolean) => void
  additionalText: string
  setAdditionalText: (v: string) => void
  fieldsOn: boolean
  setFieldsOn: (v: boolean) => void
  customFields: AdminCustomField[]
  runDescriptionLabel?: string
  /** Rendered first under Content (the plan report's Test plan description). */
  extraContent?: ReactNode
}) {
  const set = (patch: Partial<RunReportOptions>) => setOptions({ ...options, ...patch })
  const setDetail = (patch: Partial<RunReportDetailOptions>) => setOptions({ ...options, details: { ...options.details, ...patch } })
  const detailsOff = !options.caseDetails
  const pickable: [string, string][] = [
    ['type', 'Type'],
    ['priority', 'Priority'],
    ['automationStatus', 'Automation status'],
    ['tags', 'Tags'],
    ...customFields.map((f) => [`customField:${f.id}`, f.name] as [string, string]),
  ]
  const togglePick = (key: string) => {
    const has = options.details.additionalFields.includes(key)
    setDetail({
      additionalFields: has ? options.details.additionalFields.filter((k) => k !== key) : [...options.details.additionalFields, key],
    })
  }
  const check = (checked: boolean, onToggle: () => void, label: string, disabled = false) => (
    <label className={`exd-check${disabled ? ' exd-disabled' : ''}`}>
      <input type="checkbox" checked={checked} disabled={disabled} onChange={onToggle} />
      <span>{label}</span>
    </label>
  )
  return (
    <>
      <div className="exd-sec">
        <div className="exd-sec-lbl">Content</div>
        {extraContent}
        {check(options.runDescription, () => set({ runDescription: !options.runDescription }), runDescriptionLabel)}
        {check(additionalOn, () => setAdditionalOn(!additionalOn), 'Additional description')}
        {additionalOn ? (
          <textarea
            className="crd-in crd-textarea"
            aria-label="Additional description"
            rows={3}
            maxLength={MAX_ADDITIONAL_DESCRIPTION}
            placeholder="Additional optional description printed in report header"
            value={additionalText}
            onChange={(e) => setAdditionalText(e.target.value)}
          />
        ) : null}
      </div>

      <div className="exd-sec">
        <div className="exd-sec-lbl">Shown tables</div>
        {TABLES.map(([key, label]) => (
          <div key={key}>{check(options[key], () => set({ [key]: !options[key] } as Partial<RunReportOptions>), label)}</div>
        ))}
        {check(options.caseDetails, () => set({ caseDetails: !options.caseDetails }), 'Test case details')}
        <div className={`crd-cols${detailsOff ? ' crd-greyed' : ''}`} aria-disabled={detailsOff}>
          <div>
            {DETAIL_LEFT.map(([key, label]) => (
              <div key={key}>{check(options.details[key], () => setDetail({ [key]: !options.details[key] }), label, detailsOff)}</div>
            ))}
            {check(fieldsOn, () => setFieldsOn(!fieldsOn), 'Additional fields', detailsOff)}
            {fieldsOn ? (
              <div className="crd-picker" role="group" aria-label="Additional fields">
                {pickable.map(([key, label]) => (
                  <div key={key}>{check(options.details.additionalFields.includes(key), () => togglePick(key), label, detailsOff)}</div>
                ))}
              </div>
            ) : null}
          </div>
          <div>
            {DETAIL_RIGHT.map(([key, label]) => (
              <div key={key}>{check(options.details[key], () => setDetail({ [key]: !options.details[key] }), label, detailsOff)}</div>
            ))}
          </div>
        </div>
        {check(options.auditTrail, () => set({ auditTrail: !options.auditTrail }), 'Audit trail for this run')}
      </div>

      <div className="exd-sec">
        <div className="exd-sec-lbl">Options</div>
        {check(options.linksClickable, () => set({ linksClickable: !options.linksClickable }), 'Links are clickable')}
      </div>
    </>
  )
}

/** The options as the request sends them. */
export function buildReportOptions(input: {
  options: RunReportOptions
  filtered: boolean
  conditions: ReportFilterCondition[]
  additionalOn: boolean
  additionalText: string
  fieldsOn: boolean
}): RunReportOptions {
  return {
    ...input.options,
    filter: input.filtered ? input.conditions.map((c) => ({ ...c, value: c.value.trim() })) : [],
    additionalDescription: input.additionalOn && input.additionalText.trim() ? input.additionalText : null,
    details: { ...input.options.details, additionalFields: input.fieldsOn ? input.options.details.additionalFields : [] },
  }
}

export function ReportFilterSection({
  filtered,
  setFiltered,
  conditions,
  setConditions,
  sources,
}: {
  filtered: boolean
  setFiltered: (v: boolean) => void
  conditions: ReportFilterCondition[]
  setConditions: (next: ReportFilterCondition[]) => void
  sources: ReportFilterSources
}) {
  return (
    <div className="exd-sec">
      <div className="exd-sec-lbl">Filter</div>
      <label className="exd-radio">
        <input type="radio" name="crd-filter" checked={!filtered} onChange={() => setFiltered(false)} />
        <span>All test results</span>
      </label>
      <label className="exd-radio">
        <input
          type="radio"
          name="crd-filter"
          checked={filtered}
          onChange={() => {
            setFiltered(true)
            if (conditions.length === 0) setConditions([{ field: 'result', op: 'eq', value: '' }])
          }}
        />
        <span>Filter test results</span>
      </label>
      {filtered ? <ReportFilterRows conditions={conditions} onChange={setConditions} sources={sources} /> : null}
    </div>
  )
}

export function CreateReportDialog({ open, scope, busy, error, onClose, onCreate }: CreateReportDialogProps) {
  const sources = useReportFilterSources(open)
  const [options, setOptions] = useState<RunReportOptions>(freshOptions)
  const [filtered, setFiltered] = useState(false)
  const [conditions, setConditions] = useState<ReportFilterCondition[]>([])
  const [additionalOn, setAdditionalOn] = useState(false)
  const [additionalText, setAdditionalText] = useState('')
  const [fieldsOn, setFieldsOn] = useState(false)
  const [scopeChoice, setScopeChoice] = useState<ReportScopeChoice>('whole')

  useEffect(() => {
    if (!open) return
    setOptions(freshOptions())
    setFiltered(false)
    setConditions([])
    setAdditionalOn(false)
    setAdditionalText('')
    setFieldsOn(false)
    setScopeChoice('whole')
  }, [open])

  const dialog = useDialog({ open, onClose, resizable: true })
  if (!open) return null

  const invalid = filtered && conditions.some((c) => !isConditionValid(c))
  const filterDisabled = !scope.filterLabel || scope.filterCount === 0

  return (
    <div className="modal-backdrop" {...dialog.getBackdropProps()}>
      <div className="create-dialog crd-dialog" style={dialog.dialogStyle} {...dialog.getDialogProps()}>
        <div className="shortcuts-hd" {...dialog.getHeaderDragProps()}>
          <div className="shortcuts-title" id={dialog.titleId}>Create test run report</div>
          <div className="dialog-window-actions">
            <button type="button" className="btn" onClick={dialog.toggleMaximize} aria-label={dialog.isMaximized ? 'Restore dialog' : 'Maximize dialog'}>
              <i className={`ti ${dialog.isMaximized ? 'ti-minimize' : 'ti-maximize'}`} aria-hidden />
            </button>
            <button type="button" className="btn" style={{ padding: '2px 6px' }} onClick={onClose} aria-label="Close">
              <i className="ti ti-x" style={{ fontSize: 13 }} aria-hidden />
            </button>
          </div>
        </div>
        <div className="create-body crd-body">
          <ReportFilterSection
            filtered={filtered}
            setFiltered={setFiltered}
            conditions={conditions}
            setConditions={setConditions}
            sources={sources}
          />
          <ReportContentOptions
            options={options}
            setOptions={setOptions}
            additionalOn={additionalOn}
            setAdditionalOn={setAdditionalOn}
            additionalText={additionalText}
            setAdditionalText={setAdditionalText}
            fieldsOn={fieldsOn}
            setFieldsOn={setFieldsOn}
            customFields={sources.customFields}
          />
          <div className="exd-sec">
            <div className="exd-sec-lbl">Scope</div>
            <label className="exd-radio">
              <input type="radio" name="crd-scope" checked={scopeChoice === 'whole'} onChange={() => setScopeChoice('whole')} />
              <span>
                Whole run — {scope.wholeLabel}{' '}
                {scope.wholeCount !== null ? <span className="exd-dim">({formatCount(scope.wholeCount)} cases)</span> : null}
              </span>
            </label>
            <label className={`exd-radio${filterDisabled ? ' exd-disabled' : ''}`}>
              <input
                type="radio"
                name="crd-scope"
                disabled={filterDisabled}
                checked={scopeChoice === 'filter'}
                onChange={() => setScopeChoice('filter')}
              />
              <span>
                {scope.filterLabel ? (
                  <>
                    Current filter — {scope.filterLabel} <span className="exd-dim">({formatCount(scope.filterCount)} cases)</span>
                  </>
                ) : (
                  <>
                    Current filter <span className="exd-dim">(no filter active here)</span>
                  </>
                )}
              </span>
            </label>
            <label className={`exd-radio${scope.selectionCount === 0 ? ' exd-disabled' : ''}`}>
              <input
                type="radio"
                name="crd-scope"
                disabled={scope.selectionCount === 0}
                checked={scopeChoice === 'selection'}
                onChange={() => setScopeChoice('selection')}
              />
              <span>
                Current selection <span className="exd-dim">({formatCount(scope.selectionCount)} cases)</span>
              </span>
            </label>
          </div>
        </div>
        {error ? (
          <div className="exd-error crd-error" role="alert">
            {error}
          </div>
        ) : null}
        <div className="create-foot">
          {invalid ? <span className="crd-valid">Valid input is required</span> : null}
          <button type="button" className="btn" onClick={onClose}>
            Close
          </button>
          <button
            type="button"
            className="btn btn-p"
            disabled={busy || invalid}
            onClick={() =>
              onCreate(buildReportOptions({ options, filtered, conditions, additionalOn, additionalText, fieldsOn }), scopeChoice)
            }
          >
            <i className="ti ti-report-analytics" style={{ fontSize: 12 }} aria-hidden /> {busy ? 'Creating…' : 'Create report'}
          </button>
        </div>
        <DialogResizeHandles dialog={dialog} />
      </div>
    </div>
  )
}

// ── The plan report (task-03) ───────────────────────────────────────────────

export interface PlanReportRunOption {
  id: string
  runKey: string
  title: string
  /** The run's case count (Testiny's "Results" column). */
  caseCount: number
  closed: boolean
}

export interface CreatePlanReportDialogProps {
  open: boolean
  /** The plan's Active and Closed runs (never archived ones; the server re-checks). */
  runs: PlanReportRunOption[]
  busy: boolean
  error: string | null
  onClose: () => void
  onCreate: (options: PlanReportOptions, runIds: string[]) => void
}

/**
 * WI-160: Testiny's "Create test plan report": a Filter tab (the results filter, and the plan's runs, all ticked,
 * searchable) and a Content tab (Test plan description, Additional description, then the run report's options).
 */
export function CreatePlanReportDialog({ open, runs, busy, error, onClose, onCreate }: CreatePlanReportDialogProps) {
  const sources = useReportFilterSources(open)
  const [tab, setTab] = useState<'filter' | 'content'>('filter')
  const [options, setOptions] = useState<RunReportOptions>(freshOptions)
  const [planDescription, setPlanDescription] = useState(true)
  const [filtered, setFiltered] = useState(false)
  const [conditions, setConditions] = useState<ReportFilterCondition[]>([])
  const [additionalOn, setAdditionalOn] = useState(false)
  const [additionalText, setAdditionalText] = useState('')
  const [fieldsOn, setFieldsOn] = useState(false)
  const [chosen, setChosen] = useState<Set<string>>(new Set())
  const [search, setSearch] = useState('')

  useEffect(() => {
    if (!open) return
    setTab('filter')
    setOptions(freshOptions())
    setPlanDescription(true)
    setFiltered(false)
    setConditions([])
    setAdditionalOn(false)
    setAdditionalText('')
    setFieldsOn(false)
    setChosen(new Set(runs.map((r) => r.id)))
    setSearch('')
    // The run list is read when the dialog opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  const dialog = useDialog({ open, onClose, resizable: true })
  if (!open) return null

  const needle = search.trim().toLowerCase()
  const shown = needle
    ? runs.filter((r) => r.runKey.toLowerCase().includes(needle) || r.title.toLowerCase().includes(needle))
    : runs
  const invalidFilter = filtered && conditions.some((c) => !isConditionValid(c))
  const noRuns = chosen.size === 0
  const toggle = (id: string) =>
    setChosen((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })

  return (
    <div className="modal-backdrop" {...dialog.getBackdropProps()}>
      <div className="create-dialog crd-dialog" style={dialog.dialogStyle} {...dialog.getDialogProps()}>
        <div className="shortcuts-hd" {...dialog.getHeaderDragProps()}>
          <div className="shortcuts-title" id={dialog.titleId}>Create test plan report</div>
          <div className="dialog-window-actions">
            <button type="button" className="btn" onClick={dialog.toggleMaximize} aria-label={dialog.isMaximized ? 'Restore dialog' : 'Maximize dialog'}>
              <i className={`ti ${dialog.isMaximized ? 'ti-minimize' : 'ti-maximize'}`} aria-hidden />
            </button>
            <button type="button" className="btn" style={{ padding: '2px 6px' }} onClick={onClose} aria-label="Close">
              <i className="ti ti-x" style={{ fontSize: 13 }} aria-hidden />
            </button>
          </div>
        </div>
        <div className="create-body crd-body">
          <div className="crd-tabs" role="tablist">
            <button type="button" role="tab" aria-selected={tab === 'filter'} className={`crd-tab${tab === 'filter' ? ' on' : ''}`} onClick={() => setTab('filter')}>
              Filter
            </button>
            <button type="button" role="tab" aria-selected={tab === 'content'} className={`crd-tab${tab === 'content' ? ' on' : ''}`} onClick={() => setTab('content')}>
              Content
            </button>
          </div>
          {tab === 'filter' ? (
            <>
              <ReportFilterSection
                filtered={filtered}
                setFiltered={setFiltered}
                conditions={conditions}
                setConditions={setConditions}
                sources={sources}
              />
              <div className="exd-sec">
                <div className="exd-sec-lbl">Test runs</div>
                <input
                  className="crd-in"
                  type="search"
                  aria-label="Search test runs"
                  placeholder="Search by ID or title"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
                <div className="crd-runs-wrap">
                  <table className="crd-runs">
                    <thead>
                      <tr>
                        <th style={{ width: 24 }}>
                          <input
                            type="checkbox"
                            aria-label="All test runs"
                            checked={runs.length > 0 && chosen.size === runs.length}
                            onChange={() => setChosen(chosen.size === runs.length ? new Set() : new Set(runs.map((r) => r.id)))}
                          />
                        </th>
                        <th>ID</th>
                        <th>Title</th>
                        <th>Results</th>
                        <th>Closed</th>
                      </tr>
                    </thead>
                    <tbody>
                      {shown.map((r) => (
                        <tr key={r.id}>
                          <td>
                            <input type="checkbox" aria-label={`Include ${r.runKey}`} checked={chosen.has(r.id)} onChange={() => toggle(r.id)} />
                          </td>
                          <td style={{ whiteSpace: 'nowrap' }}>{r.runKey}</td>
                          <td>{r.title}</td>
                          <td>{formatCount(r.caseCount)}</td>
                          <td>{r.closed ? <i className="ti ti-check" aria-label="Closed" /> : null}</td>
                        </tr>
                      ))}
                      {shown.length === 0 ? (
                        <tr>
                          <td colSpan={5} className="exd-dim">No test runs match.</td>
                        </tr>
                      ) : null}
                    </tbody>
                  </table>
                </div>
              </div>
            </>
          ) : (
            <ReportContentOptions
              options={options}
              setOptions={setOptions}
              additionalOn={additionalOn}
              setAdditionalOn={setAdditionalOn}
              additionalText={additionalText}
              setAdditionalText={setAdditionalText}
              fieldsOn={fieldsOn}
              setFieldsOn={setFieldsOn}
              customFields={sources.customFields}
              extraContent={
                <label className="exd-check">
                  <input type="checkbox" checked={planDescription} onChange={() => setPlanDescription(!planDescription)} />
                  <span>Test plan description</span>
                </label>
              }
            />
          )}
        </div>
        {error ? (
          <div className="exd-error crd-error" role="alert">
            {error}
          </div>
        ) : null}
        <div className="create-foot">
          {invalidFilter ? <span className="crd-valid">Valid input is required</span> : noRuns ? <span className="crd-valid">Choose at least one test run</span> : null}
          <button type="button" className="btn" onClick={onClose}>
            Close
          </button>
          <button
            type="button"
            className="btn btn-p"
            disabled={busy || invalidFilter || noRuns}
            onClick={() =>
              onCreate(
                {
                  ...buildReportOptions({ options, filtered, conditions, additionalOn, additionalText, fieldsOn }),
                  planDescription,
                },
                runs.filter((r) => chosen.has(r.id)).map((r) => r.id),
              )
            }
          >
            <i className="ti ti-report-analytics" style={{ fontSize: 12 }} aria-hidden /> {busy ? 'Creating…' : 'Create report'}
          </button>
        </div>
        <DialogResizeHandles dialog={dialog} />
      </div>
    </div>
  )
}

/** "Report ready — <title>" with Print again and Open exports (the Export drawer's toast, for screens without one). */
export function ReportReadyToast({
  title,
  note,
  onPrintAgain,
  onOpenExports,
  onDismiss,
}: {
  title: string
  note?: string
  onPrintAgain: () => void
  onOpenExports: () => void
  onDismiss: () => void
}) {
  useEffect(() => {
    const t = setTimeout(onDismiss, 8000)
    return () => clearTimeout(t)
  }, [onDismiss])
  return (
    <div className="exd-toast" role="status">
      <i className="ti ti-circle-check" style={{ color: 'var(--pass)', fontSize: 15 }} />
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontWeight: 600, fontSize: 11.5 }}>Report ready — {title}</div>
        <div className="exd-dim">Save as PDF in the print dialog · Print again until reload</div>
        {note ? <div className="exd-dim exd-toast-note">{note}</div> : null}
      </div>
      <button type="button" className="btn btn-p" style={{ fontSize: 10.5, padding: '2px 8px' }} onClick={onPrintAgain}>
        Print again
      </button>
      <button type="button" className="btn" style={{ fontSize: 10.5, padding: '2px 8px' }} onClick={onOpenExports}>
        Open exports
      </button>
      <button type="button" className="exd-close" onClick={onDismiss} title="Dismiss">
        <i className="ti ti-x" />
      </button>
    </div>
  )
}
