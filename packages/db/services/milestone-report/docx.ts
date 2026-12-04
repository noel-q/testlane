/**
 * PRJA-4345: the milestone report as DOCX, built with the `docx` library (pure JavaScript): a heading per section,
 * Word tables with a repeated header row, results in their status colour, a page header with the project and
 * milestone and a footer with the page number. The library has no incremental writer: the document is built whole,
 * then packed, which is why a DOCX with case details is capped at 500 results (formats.ts). The runner's cancel and stop check
 * runs before every page and once more before packing. Every value is a plain text run (no XML built by hand);
 * attachments are listed by name.
 */

import {
  AlignmentType,
  BorderStyle,
  Document,
  Footer,
  Header,
  HeadingLevel,
  Packer,
  PageNumber,
  Paragraph,
  ShadingType,
  Table,
  TableCell,
  TableRow,
  TextRun,
  WidthType,
} from 'docx'
import { formatDateTime, resultLabel } from '../report-print/render'
import { STATUS_COLOURS } from '../report-print/styles'
import type { ReportCase, RunReportOptions } from '../report-print/types'
import { defectStatusLabel, requirementStatusLabel, RUN_SUMMARY_COLUMNS } from './columns'
import type { MilestoneReportChunk, PreparedMilestoneReport } from './data'
import {
  casesWithoutRequirementRows,
  coverLines,
  defectRows,
  folderLabel,
  milestoneName,
  milestoneSummaryLines,
  notPassedRows,
  reportTitle,
  requirementRows,
  runCreatedLine,
  runHeading,
  runSummaryRow,
  type MilestoneRenderContext,
} from './layout'

const STATUS_BY_LABEL: Record<string, string> = {
  Passed: STATUS_COLOURS.pass,
  Failed: STATUS_COLOURS.fail,
  Blocked: STATUS_COLOURS.blocked,
  Skipped: STATUS_COLOURS.skip,
  'Not run': STATUS_COLOURS.not_run,
}

const hex = (c: string) => c.replace('#', '')
const MUTED = '5B6878'

type Block = Paragraph | Table

/** Text with its line breaks kept: one run per line. */
function runs(text: string, opts: { bold?: boolean; colour?: string; size?: number } = {}): TextRun[] {
  return String(text ?? '')
    .split(/\r?\n/)
    .map((line, i) => new TextRun({ text: line, break: i > 0 ? 1 : undefined, bold: opts.bold, color: opts.colour, size: opts.size }))
}

function para(text: string, opts: { bold?: boolean; colour?: string; size?: number; spacingAfter?: number } = {}): Paragraph {
  return new Paragraph({ children: runs(text, opts), spacing: { after: opts.spacingAfter ?? 80 } })
}

function heading(text: string, level: (typeof HeadingLevel)[keyof typeof HeadingLevel]): Paragraph {
  return new Paragraph({ text, heading: level, spacing: { before: 200, after: 100 } })
}

/** A Word table: header row repeated on each page; a column marked `status` colours its result labels. */
function table(headers: string[], rows: string[][], opts: { status?: number[]; widths?: number[]; size?: number } = {}): Table {
  const size = opts.size ?? 18
  const cell = (text: string, col: number, head: boolean) =>
    new TableCell({
      children: [
        new Paragraph({
          children: runs(text || (head ? '' : '-'), {
            bold: head || (opts.status?.includes(col) && !!STATUS_BY_LABEL[text]),
            colour: !head && opts.status?.includes(col) ? hex(STATUS_BY_LABEL[text] ?? '') || undefined : undefined,
            size,
          }),
        }),
      ],
      ...(head ? { shading: { type: ShadingType.CLEAR, color: 'auto', fill: 'EEF2F6' } } : {}),
      ...(opts.widths ? { width: { size: opts.widths[col]!, type: WidthType.PERCENTAGE } } : {}),
    })
  return new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    borders: {
      top: { style: BorderStyle.SINGLE, size: 2, color: 'D5DCE4' },
      bottom: { style: BorderStyle.SINGLE, size: 2, color: 'D5DCE4' },
      left: { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' },
      right: { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' },
      insideHorizontal: { style: BorderStyle.SINGLE, size: 2, color: 'D5DCE4' },
      insideVertical: { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' },
    },
    rows: [
      new TableRow({ tableHeader: true, children: headers.map((h, i) => cell(h, i, true)) }),
      ...rows.map((r) => new TableRow({ cantSplit: true, children: r.map((v, i) => cell(v, i, false)) })),
    ],
  })
}

/** A sub-section inside a result's detail row: its label, then one paragraph per entry. */
function block(title: string, lines: (string | Paragraph)[]): Paragraph[] {
  return [
    para(title, { bold: true, colour: MUTED, size: 16, spacingAfter: 20 }),
    ...lines.map((l) => (typeof l === 'string' ? para(l, { size: 16, spacingAfter: 20 }) : l)),
  ]
}

/** A line with its result label in the result's colour. */
function resultLine(before: string, result: string, after: string): Paragraph {
  const colour = STATUS_BY_LABEL[result]
  return new Paragraph({
    spacing: { after: 20 },
    children: [
      new TextRun({ text: before, size: 16 }),
      new TextRun({ text: result, size: 16, bold: true, color: colour ? hex(colour) : undefined }),
      new TextRun({ text: after, size: 16 }),
    ],
  })
}

/**
 * A result's chosen sub-sections as paragraphs (PRJA-4345 volume check: a nested Word table per sub-section made a
 * 10,000-result document take gigabytes before packing).
 */
function caseBlocks(c: ReportCase, options: RunReportOptions, tz: string): Paragraph[] {
  const d = options.details
  const out: Paragraph[] = []
  if (d.linkedDefects && c.defects.length) {
    out.push(...block('Defects', c.defects.map((x) => `${x.ref} ${x.title} (${defectStatusLabel(x.status)}) · ${x.reporter || '-'} · ${formatDateTime(x.linkedAt, tz)}`)))
  }
  if (d.resultCommentsAndAttachments && (c.comments.length || c.resultAttachments.length)) {
    const lines = c.comments.map((x) => `${x.author || '-'} · ${formatDateTime(x.at, tz)}: ${x.text}`)
    if (c.resultAttachments.length) lines.push(`Attachments: ${c.resultAttachments.join(', ')}`)
    out.push(...block('Result comments & attachments', lines))
  }
  if (d.linkedRequirements && c.requirements.length) {
    out.push(...block('Requirements', c.requirements.map((r) => `${r.ref} ${r.title} (${requirementStatusLabel(r.status)})`)))
  }
  if (d.caseContent && c.content) {
    const ct = c.content
    const lines: (string | Paragraph)[] = []
    if (ct.preconditions) lines.push(`Precondition: ${ct.preconditions}`)
    if (ct.template === 'text') {
      lines.push(`Steps: ${ct.stepsText ?? ''}`, `Expected result: ${ct.expectedResultText ?? ''}`)
    } else {
      ct.steps.forEach((st, i) => lines.push(resultLine(`Step ${i + 1}: ${st.action}${st.expectedResult ? ` → ${st.expectedResult}` : ''} · `, resultLabel(st.result), '')))
    }
    if (lines.length === 0) lines.push('No precondition or steps.')
    out.push(...block('Test case', lines))
  }
  if (d.resultHistory) {
    out.push(
      ...block(
        'Result history',
        c.history.length
          ? c.history.map((h) => resultLine(`${h.runRef} · `, resultLabel(h.status), ` · ${h.testedBy || '-'} · ${formatDateTime(h.testedAt, tz)}`))
          : ['No earlier results.'],
      ),
    )
  }
  if (d.additionalFields.length && c.fields.length) out.push(...block('Fields', c.fields.map((f) => `${f.label}: ${f.value || '-'}`)))
  if (d.caseAttachments && c.caseAttachments.length) out.push(...block('Test case attachments', [c.caseAttachments.join(', ')]))
  return out
}

const CASE_HEADERS = ['Result', 'ID', 'Title', 'Tested by', 'Tested at']
const CASE_WIDTHS = [11, 13, 40, 16, 20]

/** One page of results as one Word table: a row per result, its folder and detail rows spanning the width. */
function caseTable(cases: ReportCase[], options: RunReportOptions, tz: string, folderOf: (c: ReportCase) => string | null): Table {
  const cell = (children: Paragraph[], opts: { span?: number; col?: number; fill?: string } = {}) =>
    new TableCell({
      children,
      ...(opts.span ? { columnSpan: opts.span } : {}),
      ...(opts.col !== undefined ? { width: { size: CASE_WIDTHS[opts.col]!, type: WidthType.PERCENTAGE } } : {}),
      ...(opts.fill ? { shading: { type: ShadingType.CLEAR, color: 'auto', fill: opts.fill } } : {}),
    })
  const rows: TableRow[] = [
    new TableRow({ tableHeader: true, children: CASE_HEADERS.map((h, i) => cell([para(h, { bold: true, size: 18, spacingAfter: 0 })], { col: i, fill: 'EEF2F6' })) }),
  ]
  for (const c of cases) {
    const folder = folderOf(c)
    if (folder) rows.push(new TableRow({ children: [cell([para(`Folder: ${folder}`, { bold: true, colour: MUTED, size: 18, spacingAfter: 0 })], { span: 5, fill: 'F6F8FA' })] }))
    const result = resultLabel(c.status)
    rows.push(
      new TableRow({
        cantSplit: true,
        children: [
          cell([new Paragraph({ children: [new TextRun({ text: result, bold: true, size: 18, color: hex(STATUS_BY_LABEL[result] ?? '#141B24') })] })], { col: 0 }),
          cell([para(c.caseRef, { size: 18, spacingAfter: 0 })], { col: 1 }),
          cell([para(c.title, { size: 18, bold: true, spacingAfter: 0 })], { col: 2 }),
          cell([para(c.testedBy || '-', { size: 18, spacingAfter: 0 })], { col: 3 }),
          cell([para(formatDateTime(c.testedAt, tz), { size: 18, spacingAfter: 0 })], { col: 4 }),
        ],
      }),
    )
    if (c.status === 'pass' && !options.details.includePassed) continue
    const blocks = caseBlocks(c, options, tz)
    if (blocks.length) rows.push(new TableRow({ children: [cell(blocks, { span: 5 })] }))
  }
  return new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    borders: {
      top: { style: BorderStyle.SINGLE, size: 2, color: 'D5DCE4' },
      bottom: { style: BorderStyle.SINGLE, size: 2, color: 'D5DCE4' },
      left: { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' },
      right: { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' },
      insideHorizontal: { style: BorderStyle.SINGLE, size: 2, color: 'D5DCE4' },
      insideVertical: { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' },
    },
    rows,
  })
}

export async function* renderMilestoneReportDocx(
  prepared: PreparedMilestoneReport,
  pages: AsyncIterable<MilestoneReportChunk>,
  options: RunReportOptions,
  ctx: MilestoneRenderContext,
): AsyncGenerator<Uint8Array> {
  const tz = ctx.timeZone
  const cover: Block[] = [
    para(prepared.header.orgName, { colour: MUTED, size: 22, spacingAfter: 600 }),
    para('REPORT', { bold: true, colour: MUTED, size: 20, spacingAfter: 40 }),
    new Paragraph({ text: 'Milestone report', heading: HeadingLevel.TITLE, spacing: { after: 400 } }),
    ...coverLines(prepared, ctx)
      .filter(([label]) => label !== 'Organisation')
      .flatMap(([label, value]) => [para(label, { colour: MUTED, size: 18, spacingAfter: 0 }), para(value, { size: 24, spacingAfter: 160 })]),
  ]
  const body: Block[] = [
    heading('Summary', HeadingLevel.HEADING_1),
    table(['Milestone', milestoneName(prepared)], milestoneSummaryLines(prepared), { widths: [30, 70] }),
    para('', { spacingAfter: 120 }),
    para(`Test runs in this report (${prepared.runs.length})`, { bold: true, colour: MUTED }),
    table(RUN_SUMMARY_COLUMNS, prepared.runs.map(({ run, counts }) => runSummaryRow(run, counts).map(String))),
  ]
  if (options.additionalDescription && options.additionalDescription.trim()) {
    body.push(heading('Additional description', HeadingLevel.HEADING_2), para(options.additionalDescription))
  }

  let lastFolder: string | null = null
  for await (const chunk of pages) {
    if (chunk.kind === 'run') {
      lastFolder = null
      const c = chunk.counts
      body.push(
        new Paragraph({ text: runHeading(chunk.run), heading: HeadingLevel.HEADING_1, pageBreakBefore: true }),
        para(runCreatedLine(chunk.run, tz), { colour: MUTED }),
      )
      if (options.runDescription && chunk.run.description && chunk.run.description.trim()) {
        body.push(para('Test run description', { bold: true, colour: MUTED }), para(chunk.run.description))
      }
      const pct = c.total ? Math.round(((c.total - c.notRun) / c.total) * 100) : 0
      body.push(
        new Paragraph({
          children: [
            new TextRun({ text: `${pct}% complete · ` }),
            new TextRun({ text: `${c.passed} passed`, color: hex(STATUS_COLOURS.pass), bold: true }),
            new TextRun({ text: ', ' }),
            new TextRun({ text: `${c.failed} failed`, color: hex(STATUS_COLOURS.fail), bold: true }),
            new TextRun({ text: ', ' }),
            new TextRun({ text: `${c.blocked} blocked`, color: hex(STATUS_COLOURS.blocked), bold: true }),
            new TextRun({ text: ', ' }),
            new TextRun({ text: `${c.skipped} skipped`, color: hex(STATUS_COLOURS.skip), bold: true }),
            new TextRun({ text: ', ' }),
            new TextRun({ text: `${c.notRun} not run`, color: hex(STATUS_COLOURS.not_run), bold: true }),
            new TextRun({ text: ` (${c.total} in all)` }),
          ],
          spacing: { after: 160 },
        }),
      )
      const cases = chunk.summaryCases ?? []
      const section = (title: string, headers: string[], rows: string[][], status: number[], empty: string) => {
        body.push(heading(`${title} (${rows.length})`, HeadingLevel.HEADING_2))
        body.push(rows.length ? table(headers, rows, { status }) : para(empty, { colour: MUTED }))
      }
      if (options.notPassedSummary) section('Not passed', ['Result', 'ID', 'Title', 'Tested by', 'Tested at'], notPassedRows(cases, tz), [0], 'Every test case passed.')
      if (options.requirementsSummary) {
        section('Requirements', ['ID', 'Requirement title', 'Status', 'Linked to', 'Title', 'Result'], requirementRows(cases, requirementStatusLabel), [5], 'No requirements linked to test cases.')
      }
      if (options.defectsSummary) {
        section('Defects', ['ID', 'Defect title', 'Status', 'Linked to', 'Title', 'Result'], defectRows(cases, defectStatusLabel), [5], 'No defects linked to test cases.')
      }
      if (options.casesWithoutRequirements) {
        section('Cases without requirements', ['Result', 'ID', 'Title'], casesWithoutRequirementRows(cases), [0], 'Every test case has a linked requirement.')
      }
      if (options.caseDetails) {
        body.push(heading(`Test case details (${chunk.filteredCount})`, HeadingLevel.HEADING_2))
        if (chunk.filteredCount === 0) body.push(para('No test cases match this report.', { colour: MUTED }))
      }
    } else if (chunk.kind === 'cases') {
      if (chunk.cases.length === 0) continue
      body.push(
        caseTable(chunk.cases, options, tz, (c) => {
          if (!options.details.folders) return null
          const folder = folderLabel(c, prepared.folderPaths)
          if (folder === lastFolder) return null
          lastFolder = folder
          return folder
        }),
      )
    } else if (chunk.kind === 'runEnd' && options.auditTrail) {
      const events = chunk.audit ?? []
      body.push(heading(`Audit trail for this run (${events.length})`, HeadingLevel.HEADING_2))
      body.push(
        events.length
          ? table(['At', 'By', 'Case', 'From', 'To', 'Event'], events.map((e) => [formatDateTime(e.at, tz), e.by, e.caseRef, e.from, e.to, e.event]))
          : para('No events recorded for this run.', { colour: MUTED }),
      )
    }
  }

  await ctx.checkpoint?.()
  const header = new Header({
    children: [new Paragraph({ children: [new TextRun({ text: `${prepared.header.projectName} · ${milestoneName(prepared)}`, color: MUTED, size: 16 })] })],
  })
  const footer = new Footer({
    children: [new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ children: ['Page ', PageNumber.CURRENT, ' of ', PageNumber.TOTAL_PAGES], color: MUTED, size: 16 })] })],
  })
  const doc = new Document({
    creator: 'Testlane',
    title: reportTitle(prepared),
    styles: { default: { document: { run: { font: 'Calibri', size: 20 } } } },
    sections: [
      { children: cover },
      { headers: { default: header }, footers: { default: footer }, children: body },
    ],
  })
  const buffer = await Packer.toBuffer(doc)
  yield new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
}
