/**
 * The PDF report's print document (WI-160, PDF export that matches Testiny's).
 *
 * Pure: loaded data and options in, one HTML string out, no database. The
 * layout is Testiny's (internal notes §4):
 * a cover alone on page 1, a page-2 header, the status box, the donut and its
 * legend, then the tables the options ask for. The browser's print dialog saves
 * it as PDF.
 *
 * Every database value goes through `htmlEscape`, attributes included; only
 * http: and https: URLs become links, and none at all when links aren't
 * clickable. Descriptions keep their line breaks (pre-wrap); no Markdown.
 */

import { REPORT_STYLES, STATUS_COLOURS } from './styles'
import type {
  PlanReportData,
  PlanReportOptions,
  RenderContext,
  ReportCase,
  RunReportData,
  RunReportOptions,
  StatusCounts,
} from './types'

// ── Escaping, links and dates ───────────────────────────────────────────────

export function htmlEscape(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** The URL when it is http: or https:, else null. */
export function safeHref(url: string | null | undefined): string | null {
  if (!url) return null
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : null
  } catch {
    return null
  }
}

/** The IANA zone when the runtime knows it, else UTC. */
export function resolveTimeZone(timeZone: string | null | undefined): string {
  if (!timeZone) return 'UTC'
  try {
    new Intl.DateTimeFormat('en-US', { timeZone })
    return timeZone
  } catch {
    return 'UTC'
  }
}

const formatters = new Map<string, Intl.DateTimeFormat>()

/** `11/12/2026, 7:57 PM`, in the viewer's time zone (as Testiny shows dates). */
export function formatDateTime(value: Date | null | undefined, timeZone: string): string {
  if (!value) return '-'
  let f = formatters.get(timeZone)
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: 'numeric',
      minute: '2-digit',
    })
    formatters.set(timeZone, f)
  }
  return f.format(value)
}

// ── Labels and icons ────────────────────────────────────────────────────────

const RESULT_LABEL: Record<string, string> = {
  pass: 'Passed',
  fail: 'Failed',
  blocked: 'Blocked',
  skip: 'Skipped',
  not_run: 'Not run',
}

const DEFECT_STATUS_LABEL: Record<string, string> = {
  open: 'Open',
  in_progress: 'In progress',
  resolved: 'Resolved',
  closed: 'Closed',
}

const REQUIREMENT_STATUS_LABEL: Record<string, string> = {
  draft: 'Draft',
  approved: 'Approved',
  implemented: 'Implemented',
  obsolete: 'Obsolete',
}

export function resultLabel(status: string): string {
  return RESULT_LABEL[status] ?? 'Not run'
}

export function colourFor(status: string): string {
  return STATUS_COLOURS[(status in STATUS_COLOURS ? status : 'not_run') as keyof typeof STATUS_COLOURS]
}

export function statusIcon(status: string, size = 11): string {
  const c = colourFor(status)
  const open = `<svg width="${size}" height="${size}" viewBox="0 0 12 12" aria-hidden="true">`
  switch (status) {
    case 'pass':
      return `${open}<polyline points="2,6.5 5,9.2 10,3" fill="none" stroke="${c}" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/></svg>`
    case 'fail':
      return `${open}<path d="M3 3L9 9M9 3L3 9" stroke="${c}" stroke-width="1.9" stroke-linecap="round"/></svg>`
    case 'blocked':
      return `${open}<circle cx="6" cy="6" r="4.3" fill="none" stroke="${c}" stroke-width="1.5"/><path d="M3 9L9 3" stroke="${c}" stroke-width="1.5"/></svg>`
    case 'skip':
      return `${open}<path d="M2.5 2.5L7.5 6L2.5 9.5Z" fill="${c}"/><rect x="8.4" y="2.5" width="1.6" height="7" fill="${c}"/></svg>`
    default:
      return `${open}<circle cx="6" cy="6" r="4.2" fill="none" stroke="${c}" stroke-width="1.5"/></svg>`
  }
}

export function statusWithLabel(status: string): string {
  return `<span class="st">${statusIcon(status)}${htmlEscape(resultLabel(status))}</span>`
}

export const FOLDER_ICON =
  '<svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><path d="M1.5 4.5a1 1 0 0 1 1-1h3.6l1.4 1.6h6a1 1 0 0 1 1 1v6.4a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1z" fill="#C9D3DF" stroke="#7C8A9A" stroke-width="1"/></svg>'

export const CASE_ICON =
  '<svg width="11" height="11" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 1.5h5.5L13 5v9.5H4z" fill="none" stroke="#7C8A9A" stroke-width="1.3"/><path d="M6 8h5M6 11h5" stroke="#7C8A9A" stroke-width="1.2"/></svg>'

const RUN_ICON_LARGE =
  '<svg width="64" height="64" viewBox="0 0 64 64" aria-hidden="true"><circle cx="32" cy="32" r="30" fill="#E8F1FB" stroke="#0B5CAD" stroke-width="2.5"/><path d="M26 20L45 32L26 44Z" fill="#0B5CAD"/></svg>'

const PLAN_ICON_LARGE =
  '<svg width="64" height="64" viewBox="0 0 64 64" aria-hidden="true"><rect x="12" y="8" width="40" height="50" rx="4" fill="#E8F1FB" stroke="#0B5CAD" stroke-width="2.5"/><rect x="23" y="4" width="18" height="9" rx="2" fill="#0B5CAD"/><path d="M20 26h24M20 35h24M20 44h16" stroke="#0B5CAD" stroke-width="2.5" stroke-linecap="round"/></svg>'

/** The Testlane mark (apps/web/src/fresh/assets/TestlaneMark.tsx) on its dark tile, so it shows on white paper. */
const TESTLANE_MARK =
  '<svg width="26" height="26" viewBox="0 0 22 22" aria-hidden="true"><rect width="22" height="22" rx="5" fill="#10243E"/><polyline points="2,4 8,11 2,18" fill="none" stroke="rgba(107,173,232,0.5)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><polyline points="7,4 13,11 7,18" fill="none" stroke="#fff" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"/><circle cx="18" cy="11" r="2.8" fill="#6AADE8"/></svg>'

// ── Building blocks ─────────────────────────────────────────────────────────

export interface Ctx extends RenderContext {
  links: boolean
  projectKey: string
}

export function anchor(text: string, href: string | null, ctx: Ctx): string {
  const safe = ctx.links ? safeHref(href) : null
  return safe ? `<a href="${htmlEscape(safe)}" rel="noopener">${htmlEscape(text)}</a>` : htmlEscape(text)
}

export function seg(value: string): string {
  return encodeURIComponent(value)
}

export function runCaseUrl(ctx: Ctx, runRef: string, caseRef: string): string {
  return `${ctx.baseUrl}/${seg(ctx.projectKey)}/testruns/tr/${seg(runRef)}/tc/${seg(caseRef.replace(/^TC-/i, ''))}`
}

function caseUrl(ctx: Ctx, caseRef: string): string {
  return `${ctx.baseUrl}/${seg(ctx.projectKey)}/testcases/tc/${seg(caseRef.replace(/^TC-/i, ''))}`
}

function defectUrl(ctx: Ctx, d: { defectId: string | null; externalUrl: string | null }): string | null {
  if (d.externalUrl) return d.externalUrl
  return d.defectId ? `${ctx.baseUrl}/${seg(ctx.projectKey)}/defects?id=${seg(d.defectId)}` : null
}

function requirementUrl(ctx: Ctx, r: { requirementId: string; externalUrl: string | null }): string {
  if (r.externalUrl) return r.externalUrl
  return `${ctx.baseUrl}/${seg(ctx.projectKey)}/requirements?id=${seg(r.requirementId)}`
}

export function table(headers: string[], rows: string[], cls = 't'): string {
  const head = headers.map((h) => `<th>${htmlEscape(h)}</th>`).join('')
  return `<table class="${cls}"><thead><tr>${head}</tr></thead><tbody>\n${rows.join('\n')}\n</tbody></table>`
}

export function section(title: string, count: number, body: string): string {
  return `<h2>${htmlEscape(title)} (${count})</h2>\n${body}`
}

export function cover(input: {
  orgName: string
  kind: string
  icon: string
  name: string
  generatedAt: Date
  generatedBy: string
  /** The object's own creation line; the summary report has none. */
  created: { label: string; at: Date; by: string } | null
  ctx: RenderContext
}): string {
  const tz = input.ctx.timeZone
  return `<section class="cover">
<div class="cover-top"><div class="cover-org">${htmlEscape(input.orgName)}</div></div>
<div class="cover-main">
<div class="cover-icon">${input.icon}</div>
<div class="cover-kicker">Report</div>
<div class="cover-kind">${htmlEscape(input.kind)}</div>
<div class="cover-lbl">Name</div>
<div class="cover-val">${htmlEscape(input.name)}</div>
<div class="cover-lbl">Report created</div>
<div class="cover-val">${htmlEscape(formatDateTime(input.generatedAt, tz))}</div>
<div class="cover-sub">${htmlEscape(input.generatedBy)}</div>
${
  input.created
    ? `<div class="cover-lbl">${htmlEscape(input.created.label)}</div>
<div class="cover-val">${htmlEscape(formatDateTime(input.created.at, tz))}</div>
<div class="cover-sub">${htmlEscape(input.created.by || '-')}</div>`
    : ''
}
</div>
<div class="cover-by">Report by ${TESTLANE_MARK}<b>Testlane</b></div>
</section>`
}

export function pageHeader(projectName: string, title: string): string {
  return `<header class="doc-hd"><div><div class="proj">${htmlEscape(projectName)}</div><div class="ttl">${htmlEscape(title)}</div></div><div class="by">Report by Testlane</div></header>`
}

export function documentShell(title: string, body: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${htmlEscape(title)}</title>
<style>${REPORT_STYLES}</style></head><body>
${body}
</body></html>`
}

function percent(n: number, total: number): number {
  return total > 0 ? Math.round((n / total) * 100) : 0
}

function donut(counts: StatusCounts): string {
  const r = 46
  const c = 2 * Math.PI * r
  const parts: [string, number][] = [
    ['pass', counts.passed],
    ['fail', counts.failed],
    ['blocked', counts.blocked],
    ['skip', counts.skipped],
    ['not_run', counts.notRun],
  ]
  let offset = 0
  const arcs: string[] = []
  if (counts.total === 0) {
    arcs.push(`<circle cx="60" cy="60" r="${r}" fill="none" stroke="#E3E8EE" stroke-width="16"/>`)
  } else {
    for (const [status, n] of parts) {
      if (n <= 0) continue
      const len = (n / counts.total) * c
      arcs.push(
        `<circle cx="60" cy="60" r="${r}" fill="none" stroke="${colourFor(status)}" stroke-width="16" stroke-dasharray="${len.toFixed(3)} ${(c - len).toFixed(3)}" stroke-dashoffset="${(-offset).toFixed(3)}" transform="rotate(-90 60 60)"/>`,
      )
      offset += len
    }
  }
  const done = counts.total - counts.notRun
  return `<div class="donut"><svg width="132" height="132" viewBox="0 0 120 120" role="img" aria-label="${percent(done, counts.total)}% complete">${arcs.join('')}<text x="60" y="60" text-anchor="middle" font-size="20" font-weight="700" fill="#141B24">${percent(done, counts.total)}%</text><text x="60" y="75" text-anchor="middle" font-size="8.5" letter-spacing="1" fill="#3B4756">COMPLETE</text></svg><div class="donut-cap">${done} of ${counts.total} test cases done</div></div>`
}

function legend(counts: StatusCounts): string {
  const rows: [string, number][] = [
    ['fail', counts.failed],
    ['blocked', counts.blocked],
    ['skip', counts.skipped],
    ['not_run', counts.notRun],
    ['pass', counts.passed],
  ]
  const body = rows
    .map(
      ([status, n]) =>
        `<tr><td><span class="pct" style="background:${colourFor(status)}">${percent(n, counts.total)}%</span></td><td>${statusIcon(status, 12)}</td><td>${n === 0 ? '-' : n}</td><td>${htmlEscape(resultLabel(status))}</td></tr>`,
    )
    .join('')
  return `<table class="lg"><tbody>${body}</tbody></table>`
}

export function summaryBlock(counts: StatusCounts): string {
  return `<div class="summary">${donut(counts)}${legend(counts)}</div>`
}

// ── The run report's tables ─────────────────────────────────────────────────

export function caseKeyCell(c: ReportCase, runRef: string, ctx: Ctx): string {
  return anchor(c.caseRef, runCaseUrl(ctx, runRef, c.caseRef), ctx)
}

export function defectsTable(data: RunReportData, ctx: Ctx): string {
  const rows: string[] = []
  for (const c of data.cases) {
    for (const d of c.defects) {
      rows.push(
        `<tr><td class="id">${anchor(d.ref, defectUrl(ctx, d), ctx)}</td><td>${htmlEscape(d.title)}</td><td class="nw">${htmlEscape(DEFECT_STATUS_LABEL[d.status] ?? d.status)}</td><td class="id">${caseKeyCell(c, data.run.runRef, ctx)}</td><td>${htmlEscape(c.title)}</td><td class="nw">${statusWithLabel(c.status)}</td></tr>`,
      )
    }
  }
  const body = rows.length
    ? table(['ID', 'Defect title', 'Status', 'Linked to', 'Title', 'Result'], rows)
    : '<p class="empty">No defects linked to test cases.</p>'
  return section('Linked defects', rows.length, body)
}

export function requirementsTable(data: RunReportData, ctx: Ctx): string {
  const rows: string[] = []
  for (const c of data.cases) {
    for (const r of c.requirements) {
      rows.push(
        `<tr><td class="id">${anchor(r.ref, requirementUrl(ctx, r), ctx)}</td><td>${htmlEscape(r.title)}</td><td class="nw">${htmlEscape(REQUIREMENT_STATUS_LABEL[r.status] ?? r.status)}</td><td class="id">${caseKeyCell(c, data.run.runRef, ctx)}</td><td>${htmlEscape(c.title)}</td><td class="nw">${statusWithLabel(c.status)}</td></tr>`,
      )
    }
  }
  const body = rows.length
    ? table(['ID', 'Requirement title', 'Status', 'Linked to', 'Title', 'Result'], rows)
    : '<p class="empty">No requirements linked to test cases.</p>'
  return section('Linked requirements', rows.length, body)
}

export function casesWithoutRequirementsTable(data: RunReportData, ctx: Ctx): string {
  const rows = data.cases
    .filter((c) => c.requirements.length === 0)
    .map(
      (c) =>
        `<tr><td class="ic">${statusIcon(c.status)}</td><td class="id">${caseKeyCell(c, data.run.runRef, ctx)}</td><td>${htmlEscape(c.title)}</td></tr>`,
    )
  const body = rows.length
    ? table(['', 'ID', 'Title'], rows)
    : '<p class="empty">Every test case has a linked requirement.</p>'
  return section('Test cases having no linked requirements', rows.length, body)
}

export function notPassedTable(data: RunReportData, ctx: Ctx): string {
  const rows = data.cases
    .filter((c) => c.status !== 'pass')
    .map(
      (c) =>
        `<tr><td class="ic">${statusIcon(c.status)}</td><td class="id">${caseKeyCell(c, data.run.runRef, ctx)}</td><td>${CASE_ICON} ${htmlEscape(c.title)}</td><td class="nw">${htmlEscape(c.testedBy || '-')}</td><td class="nw">${htmlEscape(formatDateTime(c.testedAt, ctx.timeZone))}</td></tr>`,
    )
  const body = rows.length
    ? table(['', 'ID', 'Title', 'Tested by', 'Tested at'], rows)
    : '<p class="empty">Every test case passed.</p>'
  return section('Summary of not passed tests', rows.length, body)
}

function subTable(title: string, headers: string[] | null, rows: string[]): string {
  const head = headers ? `<thead><tr>${headers.map((h) => `<th>${htmlEscape(h)}</th>`).join('')}</tr></thead>` : ''
  return `<div class="sub"><div class="sub-t">${htmlEscape(title)}</div><table>${head}<tbody>${rows.join('')}</tbody></table></div>`
}

export function caseDetailBlocks(c: ReportCase, data: RunReportData, options: RunReportOptions, ctx: Ctx): string {
  const d = options.details
  const tz = ctx.timeZone
  const parts: string[] = []
  if (d.linkedDefects && c.defects.length > 0) {
    parts.push(
      subTable(
        'Defects',
        ['Defect', 'Reporter', 'Issue date'],
        c.defects.map(
          (x) =>
            `<tr><td>${anchor(`${x.ref} ${x.title}`, defectUrl(ctx, x), ctx)}</td><td>${htmlEscape(x.reporter || '-')}</td><td>${htmlEscape(formatDateTime(x.linkedAt, tz))}</td></tr>`,
        ),
      ),
    )
  }
  if (d.resultCommentsAndAttachments && (c.comments.length > 0 || c.resultAttachments.length > 0)) {
    const rows = c.comments.map(
      (x) =>
        `<tr><td class="pre">${htmlEscape(x.text)}</td><td>${htmlEscape(x.author || '-')}</td><td>${htmlEscape(formatDateTime(x.at, tz))}</td></tr>`,
    )
    if (c.resultAttachments.length > 0) {
      const href = runCaseUrl(ctx, data.run.runRef, c.caseRef)
      rows.push(
        `<tr><td colspan="3">Attachments: ${c.resultAttachments.map((name) => anchor(name, href, ctx)).join(', ')}</td></tr>`,
      )
    }
    parts.push(subTable('Result comments & attachments', ['Comment', 'Author', 'Comment date'], rows))
  }
  if (d.linkedRequirements && c.requirements.length > 0) {
    parts.push(
      subTable(
        'Requirements',
        ['Requirement', 'Status'],
        c.requirements.map(
          (r) =>
            `<tr><td>${anchor(`${r.ref} ${r.title}`, requirementUrl(ctx, r), ctx)}</td><td>${htmlEscape(REQUIREMENT_STATUS_LABEL[r.status] ?? r.status)}</td></tr>`,
        ),
      ),
    )
  }
  if (d.caseContent && c.content) {
    const ct = c.content
    const rows: string[] = []
    if (ct.preconditions) rows.push(`<tr><td>Precondition</td><td class="pre" colspan="3">${htmlEscape(ct.preconditions)}</td></tr>`)
    if (ct.template === 'text') {
      rows.push(`<tr><td>Steps</td><td class="pre" colspan="3">${htmlEscape(ct.stepsText ?? '')}</td></tr>`)
      rows.push(`<tr><td>Expected result</td><td class="pre" colspan="3">${htmlEscape(ct.expectedResultText ?? '')}</td></tr>`)
    } else {
      ct.steps.forEach((s, i) => {
        rows.push(
          `<tr><td>Step ${i + 1}</td><td class="pre">${htmlEscape(s.action)}</td><td class="pre">${htmlEscape(s.expectedResult ?? '')}</td><td>${statusWithLabel(s.result)}</td></tr>`,
        )
      })
    }
    if (rows.length === 0) rows.push('<tr><td colspan="4">No precondition or steps.</td></tr>')
    parts.push(subTable('Test case', null, rows))
  }
  if (d.resultHistory) {
    const rows = c.history.length
      ? c.history.map(
          (h) =>
            `<tr><td>${htmlEscape(h.runRef)}</td><td>${statusWithLabel(h.status)}</td><td>${htmlEscape(h.testedBy || '-')}</td><td>${htmlEscape(formatDateTime(h.testedAt, tz))}</td></tr>`,
        )
      : ['<tr><td colspan="4">No earlier results.</td></tr>']
    parts.push(subTable('Result history', ['Test run', 'Result', 'Tested by', 'Tested at'], rows))
  }
  if (d.additionalFields.length > 0 && c.fields.length > 0) {
    parts.push(
      subTable(
        'Fields',
        null,
        c.fields.map((f) => `<tr><td>${htmlEscape(f.label)}</td><td>${htmlEscape(f.value || '-')}</td></tr>`),
      ),
    )
  }
  if (d.caseAttachments && c.caseAttachments.length > 0) {
    const href = caseUrl(ctx, c.caseRef)
    parts.push(
      subTable(
        'Test case attachments',
        null,
        [`<tr><td>${c.caseAttachments.map((name) => anchor(name, href, ctx)).join(', ')}</td></tr>`],
      ),
    )
  }
  return parts.join('')
}

export function caseDetailsTable(data: RunReportData, options: RunReportOptions, ctx: Ctx): string {
  const rows: string[] = []
  const caseRow = (c: ReportCase) => {
    rows.push(
      `<tr><td class="ic">${statusIcon(c.status)}</td><td class="id">${caseKeyCell(c, data.run.runRef, ctx)}</td><td>${CASE_ICON} ${htmlEscape(c.title)}</td><td class="nw">${htmlEscape(c.testedBy || '-')}</td><td class="nw">${htmlEscape(formatDateTime(c.testedAt, ctx.timeZone))}</td></tr>`,
    )
    if (c.status === 'pass' && !options.details.includePassed) return
    const blocks = caseDetailBlocks(c, data, options, ctx)
    if (blocks) rows.push(`<tr class="sub-row"><td colspan="5">${blocks}</td></tr>`)
  }
  if (options.details.folders) {
    // Folder rows group the cases (as Testiny's), folders in order of their first case.
    const groups = new Map<string, ReportCase[]>()
    for (const c of data.cases) {
      const key = c.folderId ?? ''
      const list = groups.get(key) ?? []
      list.push(c)
      groups.set(key, list)
    }
    for (const [folderId, cases] of groups) {
      const path = folderId ? (data.folderPaths.get(folderId) ?? []) : []
      const name = path.length ? path.join(' / ') : 'No folder'
      rows.push(`<tr class="folder"><td colspan="5">${FOLDER_ICON}${htmlEscape(name)}</td></tr>`)
      cases.forEach(caseRow)
    }
  } else {
    data.cases.forEach(caseRow)
  }
  const body = data.cases.length
    ? table(['', 'ID', 'Title', 'Tested by', 'Tested at'], rows)
    : '<p class="empty">No test cases match this report.</p>'
  return section('Test case details', data.cases.length, body)
}

export function auditTable(data: RunReportData, ctx: Ctx): string {
  const events = data.audit ?? []
  const rows = events.map(
    (e) =>
      `<tr><td class="nw">${htmlEscape(formatDateTime(e.at, ctx.timeZone))}</td><td>${htmlEscape(e.by)}</td><td class="id">${htmlEscape(e.caseRef)}</td><td>${htmlEscape(e.from)}</td><td>${htmlEscape(e.to)}</td><td>${htmlEscape(e.event)}</td></tr>`,
  )
  const body = rows.length
    ? table(['At', 'By', 'Case', 'From', 'To', 'Event'], rows)
    : '<p class="empty">No events recorded for this run.</p>'
  return `<h2>Audit trail for this run</h2>\n${body}`
}

export function runStatusLabel(status: string): string {
  return status === 'sealed' ? 'Closed' : status === 'archived' ? 'Archived' : 'Active'
}

export function descriptionBlock(label: string | null, text: string | null | undefined): string {
  if (!text || !text.trim()) return ''
  return `${label ? `<div class="desc-lbl">${htmlEscape(label)}</div>` : ''}<div class="desc">${htmlEscape(text)}</div>`
}

/** Everything after the run's header: shared by the run report and each run of a plan report. */
function runBody(
  data: RunReportData,
  options: RunReportOptions,
  ctx: Ctx,
  opts: { additionalDescription: boolean },
): string {
  const out: string[] = []
  out.push(`<div class="status-box">Test run status: <b>${htmlEscape(runStatusLabel(data.run.status))}</b></div>`)
  if (options.runDescription) out.push(descriptionBlock('Test run description', data.run.description))
  if (opts.additionalDescription) out.push(descriptionBlock('Additional description', options.additionalDescription))
  out.push(summaryBlock(data.counts))
  if (options.defectsSummary) out.push(defectsTable(data, ctx))
  if (options.requirementsSummary) out.push(requirementsTable(data, ctx))
  if (options.casesWithoutRequirements) out.push(casesWithoutRequirementsTable(data, ctx))
  if (options.notPassedSummary) out.push(notPassedTable(data, ctx))
  if (options.caseDetails) out.push(caseDetailsTable(data, options, ctx))
  if (options.auditTrail) out.push(auditTable(data, ctx))
  return out.filter(Boolean).join('\n')
}

export function makeCtx(projectKey: string, options: RunReportOptions, render: RenderContext): Ctx {
  return {
    timeZone: resolveTimeZone(render.timeZone),
    baseUrl: render.baseUrl.replace(/\/+$/, ''),
    links: options.linksClickable,
    projectKey,
  }
}

// ── Documents ───────────────────────────────────────────────────────────────

export function runReportTitle(data: Pick<RunReportData, 'run' | 'projectName'>): string {
  return `Testlane test run report '${data.run.title} (${data.run.runRef}) - ${data.projectName}'`
}

export function renderRunReport(data: RunReportData, options: RunReportOptions, render: RenderContext): string {
  const ctx = makeCtx(data.projectKey, options, render)
  const name = `${data.run.title} (${data.run.runRef})`
  const body = [
    cover({
      orgName: data.orgName,
      kind: 'Test run',
      icon: RUN_ICON_LARGE,
      name,
      generatedAt: data.generatedAt,
      generatedBy: data.generatedBy,
      created: { label: 'Test run created', at: data.run.createdAt, by: data.run.createdBy },
      ctx,
    }),
    '<main>',
    pageHeader(data.projectName, name),
    runBody(data, options, ctx, { additionalDescription: true }),
    '</main>',
  ].join('\n')
  return documentShell(runReportTitle(data), body)
}

export function resultsBar(counts: StatusCounts): string {
  const w = 120
  if (counts.total === 0) return `<svg class="bar" width="${w}" height="8" aria-hidden="true"><rect width="${w}" height="8" rx="2" fill="#E3E8EE"/></svg>`
  let x = 0
  const parts: string[] = []
  for (const [status, n] of [
    ['pass', counts.passed],
    ['fail', counts.failed],
    ['blocked', counts.blocked],
    ['skip', counts.skipped],
    ['not_run', counts.notRun],
  ] as [string, number][]) {
    if (n <= 0) continue
    const width = (n / counts.total) * w
    parts.push(`<rect x="${x.toFixed(2)}" width="${width.toFixed(2)}" height="8" fill="${colourFor(status)}"/>`)
    x += width
  }
  return `<svg class="bar" width="${w}" height="8" role="img" aria-label="${counts.passed} passed, ${counts.failed} failed, ${counts.blocked} blocked, ${counts.skipped} skipped, ${counts.notRun} not run">${parts.join('')}</svg>`
}

export function planReportTitle(data: Pick<PlanReportData, 'plan' | 'projectName'>): string {
  return `Testlane test plan report '${data.plan.title} (${data.plan.planRef}) - ${data.projectName}'`
}

export function renderPlanReport(data: PlanReportData, options: PlanReportOptions, render: RenderContext): string {
  const ctx = makeCtx(data.projectKey, options, render)
  const name = `${data.plan.title} (${data.plan.planRef})`
  const runRows = data.runs.map(
    (r) =>
      `<tr><td class="id">${anchor(r.run.runRef, `${ctx.baseUrl}/${seg(ctx.projectKey)}/testruns/tr/${seg(r.run.runRef)}`, ctx)}</td><td>${htmlEscape(r.run.title)}</td><td>${r.counts.total}</td><td>${resultsBar(r.counts)}</td><td class="nw">${htmlEscape(formatDateTime(r.run.createdAt, ctx.timeZone))}</td><td class="nw">${r.run.status === 'sealed' ? htmlEscape(formatDateTime(r.run.closedAt, ctx.timeZone)) : ''}</td></tr>`,
  )
  const sections = data.runs.map(
    (r) =>
      `<section class="run-section">
<h1 class="run-h">Test run ${htmlEscape(r.run.title)} (${htmlEscape(r.run.runRef)})</h1>
<div class="run-created">Created ${htmlEscape(formatDateTime(r.run.createdAt, ctx.timeZone))}${r.run.createdBy ? ` by ${htmlEscape(r.run.createdBy)}` : ''}</div>
${runBody(r, options, ctx, { additionalDescription: false })}
</section>`,
  )
  const body = [
    cover({
      orgName: data.orgName,
      kind: 'Test plan',
      icon: PLAN_ICON_LARGE,
      name,
      generatedAt: data.generatedAt,
      generatedBy: data.generatedBy,
      created: { label: 'Test plan created', at: data.plan.createdAt, by: data.plan.createdBy },
      ctx,
    }),
    '<main>',
    pageHeader(data.projectName, name),
    options.planDescription ? descriptionBlock('Test plan description', data.plan.description) : '',
    descriptionBlock('Additional description', options.additionalDescription),
    section(
      'Test runs in this test plan',
      data.runs.length,
      table(['ID', 'Title', 'Result count', 'Results', 'Created at', 'Closed at'], runRows),
    ),
    ...sections,
    '</main>',
  ]
    .filter(Boolean)
    .join('\n')
  return documentShell(planReportTitle(data), body)
}

/** The dashboard's and the Reports page's PDF: their run summary table in the same frame. */
export function renderSummaryReport(
  input: {
    orgName: string
    projectName: string
    scopeLabel: string
    generatedAt: Date
    generatedBy: string
    table: { title: string; headers: string[]; rows: unknown[][] }
  },
  render: RenderContext,
): string {
  const ctx: RenderContext = { timeZone: resolveTimeZone(render.timeZone), baseUrl: render.baseUrl }
  const rows = input.table.rows.map((r) => `<tr>${r.map((c) => `<td>${htmlEscape(c)}</td>`).join('')}</tr>`)
  const body = [
    cover({
      orgName: input.orgName,
      kind: 'Project test runs',
      icon: RUN_ICON_LARGE,
      name: `${input.projectName} (${input.scopeLabel})`,
      generatedAt: input.generatedAt,
      generatedBy: input.generatedBy,
      created: null,
      ctx,
    }),
    '<main>',
    pageHeader(input.projectName, 'Project test runs'),
    section(input.table.title, input.table.rows.length, table(input.table.headers, rows)),
    '</main>',
  ].join('\n')
  return documentShell(`Testlane project test runs report - ${input.projectName}`, body)
}
