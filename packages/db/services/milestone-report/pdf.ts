/**
 * PRJA-4345: the milestone report as PDF, drawn with `pdfkit` (pure JavaScript, no browser) from the paged data
 * model, not from the HTML: A4 portrait, WI-160's status colours, a status bar per run, a page header with the project
 * and milestone, page numbers, no internal links. Fonts: Noto Sans Regular and Bold, embedded (subset), with Noto
 * Sans Symbols 2 as a per-character fallback (✓, ✗, ★ …); characters neither covers (CJK, arrows) print as boxes.
 *
 * Streamed: `bufferPages: false`, so each finished page is written out and dropped; the header and the page number
 * are drawn as each page is added. The producer draws while the S3 upload reads; it waits while more than 8 MiB of
 * output is unread. Attachments are listed by name (linked to Testlane when links are on), never embedded.
 */

import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import PDFDocument from 'pdfkit'
import { formatDateTime, resultLabel } from '../report-print/render'
import { STATUS_COLOURS } from '../report-print/styles'
import type { ReportCase, ReportRun, RunReportOptions, StatusCounts } from '../report-print/types'
import { defectStatusLabel, requirementStatusLabel, RUN_SUMMARY_COLUMNS } from './columns'
import type { MilestoneReportChunk, PreparedMilestoneReport } from './data'
import {
  casesWithoutRequirementRows,
  caseHref,
  coverLines,
  defectRows,
  folderLabel,
  milestoneName,
  milestoneSummaryLines,
  notPassedRows,
  reportTitle,
  requirementRows,
  runCaseHref,
  runCreatedLine,
  runHeading,
  runSummaryRow,
  type MilestoneRenderContext,
} from './layout'

// ── Fonts ───────────────────────────────────────────────────────────────────

const FONT_FILES = { regular: 'NotoSans-Regular.ttf', bold: 'NotoSans-Bold.ttf', symbols: 'NotoSansSymbols2-Regular.ttf' }

/**
 * The fonts folder. In the Next standalone server (Docker: `node apps/web/server.js` in /app) this module is bundled,
 * and `outputFileTracingIncludes` (apps/web/next.config.ts) copies the fonts to the same repo-relative path beside
 * `apps/web/server.js`: looked up first, so a local run can't hide a missing copy. Then beside this file in the source
 * tree (tsx, specs) and from the working directory.
 */
function fontsDir(): string {
  const rel = path.join('packages', 'db', 'services', 'milestone-report', 'fonts')
  const candidates: string[] = []
  const entry = process.argv[1]
  if (entry && path.basename(entry) === 'server.js') candidates.push(path.resolve(path.dirname(entry), '..', '..', rel))
  try {
    // Through a variable: webpack would otherwise take `new URL('…', import.meta.url)` for an asset to bundle.
    const here = import.meta.url
    candidates.push(path.join(path.dirname(fileURLToPath(here)), 'fonts'))
  } catch {
    // Bundled: no file URL.
  }
  candidates.push(path.resolve(process.cwd(), rel), path.resolve(process.cwd(), '..', '..', rel), path.resolve(process.cwd(), '..', rel))
  const found = candidates.find((dir) => existsSync(path.join(dir, FONT_FILES.regular)))
  if (!found) throw new Error('The PDF report fonts (Noto Sans) were not found on this server.')
  return found
}

let fontCache: { regular: Buffer; bold: Buffer; symbols: Buffer } | null = null

function fonts() {
  if (!fontCache) {
    const dir = fontsDir()
    fontCache = {
      regular: readFileSync(path.join(dir, FONT_FILES.regular)),
      bold: readFileSync(path.join(dir, FONT_FILES.bold)),
      symbols: readFileSync(path.join(dir, FONT_FILES.symbols)),
    }
  }
  return fontCache
}

// ── Layout ──────────────────────────────────────────────────────────────────

const PAGE = { width: 595.28, height: 841.89 }
const MARGIN = { top: 58, bottom: 48, left: 40, right: 40 }
const CONTENT_W = PAGE.width - MARGIN.left - MARGIN.right
const INK = '#141B24'
const MUTED = '#5B6878'
const RULE = '#D5DCE4'
const HEAD_BG = '#EEF2F6'
const PAD = 3
/** A cell's text is cut here, so one row always fits on a page. */
const CELL_MAX_CHARS = 1500
const HIGH_WATER = 8 * 1024 * 1024
/** Drawing is synchronous: after this many ms of it, the event loop gets a turn (other requests, the upload). */
const SLICE_MS = 20
/** Table rows drawn between two Stop checks. */
const CHECK_ROWS = 200

type Doc = InstanceType<typeof PDFDocument>
type FontName = 'R' | 'B'

interface Col {
  title: string
  /** Share of the table's width. */
  w: number
  /** Colour the text by result (the cell holds a result label). */
  status?: boolean
}

interface Cell {
  text: string
  link?: string | null
  colour?: string
  bold?: boolean
}

const LABEL_TO_STATUS: Record<string, keyof typeof STATUS_COLOURS> = {
  Passed: 'pass',
  Failed: 'fail',
  Blocked: 'blocked',
  Skipped: 'skip',
  'Not run': 'not_run',
}

class PdfWriter {
  private pageNo = 0
  private hasR: (cp: number) => boolean
  private hasS: (cp: number) => boolean

  constructor(
    readonly doc: Doc,
    private readonly headerLeft: string,
    private readonly headerRight: string,
    /** The runner's Stop and deploy-stop check (throws to stop); run every CHECK_ROWS rows of a long table. */
    private readonly checkpoint?: () => Promise<void>,
  ) {
    doc.registerFont('R', fonts().regular)
    doc.registerFont('B', fonts().bold)
    doc.registerFont('S', fonts().symbols)
    // pdfkit's font objects wrap fontkit fonts; their glyph coverage decides the fallback.
    doc.font('S')
    const symbols = (doc as unknown as { _font: { font: { hasGlyphForCodePoint(cp: number): boolean } } })._font.font
    doc.font('R')
    const regular = (doc as unknown as { _font: { font: { hasGlyphForCodePoint(cp: number): boolean } } })._font.font
    this.hasR = (cp) => regular.hasGlyphForCodePoint(cp)
    this.hasS = (cp) => symbols.hasGlyphForCodePoint(cp)
    doc.on('pageAdded', () => this.decorate())
  }

  /**
   * pdfkit caches each font's glyph layout per word, for as long as the document lives: 25,000 results' distinct
   * words (keys, numbers, comments) grew it by hundreds of MB in the volume check. Cleared every 500 results and
   * rows, it stays small and keeps most of its speed (the cache off laid every cell out twice, measured then drawn).
   */
  private sliceStart = Date.now()

  /** Gives the server's other requests a turn once the current drawing slice has run SLICE_MS. */
  async breathe(): Promise<void> {
    if (Date.now() - this.sliceStart < SLICE_MS) return
    await new Promise((r) => setImmediate(r))
    this.sliceStart = Date.now()
  }

  trimLayoutCache(): void {
    const families = (this.doc as unknown as { _fontFamilies?: Record<string, { layoutCache?: Record<string, unknown> }> })._fontFamilies ?? {}
    for (const font of Object.values(families)) if (font.layoutCache) font.layoutCache = Object.create(null)
  }

  get y(): number {
    return this.doc.y
  }

  private get bottom(): number {
    return PAGE.height - MARGIN.bottom
  }

  /** The page header (project, milestone) and the page number, drawn as the page is added. */
  private decorate(): void {
    const doc = this.doc
    this.pageNo += 1
    if (this.pageNo === 1) return // The cover has neither.
    const keepY = doc.y
    const keepBottom = doc.page.margins.bottom
    doc.page.margins.bottom = 0
    doc.font('R').fontSize(7.5).fillColor(MUTED)
    doc.text(this.headerLeft, MARGIN.left, 26, { width: CONTENT_W / 2, lineBreak: false, ellipsis: true })
    doc.text(this.headerRight, MARGIN.left + CONTENT_W / 2, 26, { width: CONTENT_W / 2, align: 'right', lineBreak: false, ellipsis: true })
    doc.moveTo(MARGIN.left, 40).lineTo(PAGE.width - MARGIN.right, 40).lineWidth(0.5).strokeColor(RULE).stroke()
    doc.text(`Page ${this.pageNo}`, MARGIN.left, PAGE.height - 30, { width: CONTENT_W, align: 'center', lineBreak: false })
    doc.page.margins.bottom = keepBottom
    doc.x = MARGIN.left
    doc.y = keepY
    doc.fillColor(INK)
  }

  addPage(): void {
    this.doc.addPage({ size: 'A4', margins: MARGIN })
    this.doc.x = MARGIN.left
    this.doc.y = MARGIN.top
  }

  ensure(height: number): void {
    if (this.doc.y + height > this.bottom) this.addPage()
  }

  /** Text split into runs of the main font and the symbols fallback, per character. */
  private runs(text: string, main: FontName): { font: string; text: string }[] {
    if (!/[^\u0000-ɏ -⁯]/.test(text)) return [{ font: main, text }]
    const out: { font: string; text: string }[] = []
    for (const ch of text) {
      const cp = ch.codePointAt(0)!
      const font = this.hasR(cp) || !this.hasS(cp) ? main : 'S'
      const last = out[out.length - 1]
      if (last && last.font === font) last.text += ch
      else out.push({ font, text: ch })
    }
    return out
  }

  /** Writes text at the current position (or `x`, `y`), wrapping in `width`, with the symbols fallback. */
  write(text: string, opts: { x?: number; y?: number; width: number; size: number; bold?: boolean; colour?: string; link?: string | null; align?: 'left' | 'right' | 'center' }): void {
    const doc = this.doc
    const parts = this.runs(text, opts.bold ? 'B' : 'R')
    doc.fillColor(opts.colour ?? INK).fontSize(opts.size)
    if (opts.x !== undefined && opts.y !== undefined) {
      doc.x = opts.x
      doc.y = opts.y
    }
    parts.forEach((part, i) => {
      doc.font(part.font)
      doc.text(part.text, {
        width: opts.width,
        continued: i < parts.length - 1,
        align: opts.align ?? 'left',
        ...(opts.link ? { link: opts.link, underline: false } : {}),
      })
    })
    doc.fillColor(INK)
  }

  heightOf(text: string, width: number, size: number, bold = false): number {
    this.doc.font(bold ? 'B' : 'R').fontSize(size)
    return this.doc.heightOfString(text || ' ', { width })
  }

  heading(text: string, size: number, gapBefore = 10): void {
    this.ensure(size * 3)
    this.doc.y += gapBefore
    this.write(text, { x: MARGIN.left, y: this.doc.y, width: CONTENT_W, size, bold: true })
    this.doc.y += 4
  }

  line(text: string, size = 9, colour = MUTED): void {
    const h = this.heightOf(text, CONTENT_W, size)
    this.ensure(h)
    this.write(text, { x: MARGIN.left, y: this.doc.y, width: CONTENT_W, size, colour })
    this.doc.y += 2
  }

  /** A table, its header repeated on each page it crosses; each row kept whole on one page. */
  async table(cols: Col[], rows: Cell[][], opts: { indent?: number; size?: number; title?: string } = {}): Promise<void> {
    const indent = opts.indent ?? 0
    const size = opts.size ?? 8.5
    const width = CONTENT_W - indent
    const widths = cols.map((c) => c.w * width)
    const left = MARGIN.left + indent
    const headerHeight = () => Math.max(...cols.map((c, i) => this.heightOf(c.title, widths[i]! - 2 * PAD, size, true))) + 2 * PAD
    const rowHeight = (row: Cell[]) =>
      Math.max(...row.map((cell, i) => this.heightOf(cut(cell.text), widths[i]! - 2 * PAD, size, cell.bold))) + 2 * PAD
    // The title, the header and the first row stay together on one page.
    const titleHeight = opts.title ? this.heightOf(opts.title, width, size + 0.5, true) + 6 : 0
    this.ensure(titleHeight + headerHeight() + (rows[0] ? rowHeight(rows[0]) : 0))
    if (opts.title) {
      this.write(opts.title, { x: left, y: this.doc.y + 4, width, size: size + 0.5, bold: true, colour: MUTED })
      this.doc.y += 2
    }
    const header = () => {
      const h = headerHeight()
      this.ensure(h + size * 2.5)
      const top = this.doc.y
      this.doc.rect(left, top, width, h).fill(HEAD_BG)
      let x = left
      cols.forEach((c, i) => {
        this.write(c.title, { x: x + PAD, y: top + PAD, width: widths[i]! - 2 * PAD, size, bold: true })
        x += widths[i]!
      })
      this.doc.y = top + h
    }
    header()
    let n = 0
    for (const row of rows) {
      await this.breathe()
      if (++n % 500 === 0) this.trimLayoutCache()
      // A run's Not passed table can hold 25,000 rows, drawn before its first detail page: Stop is honoured inside it.
      if (n % CHECK_ROWS === 0) await this.checkpoint?.()
      const cells = row.map((cell) => ({ ...cell, text: cut(cell.text) }))
      const h = rowHeight(cells)
      if (this.doc.y + h > this.bottom) {
        this.addPage()
        header()
      }
      const top = this.doc.y
      let x = left
      cells.forEach((cell, i) => {
        const status = cols[i]!.status ? LABEL_TO_STATUS[cell.text] : undefined
        this.write(cell.text, {
          x: x + PAD,
          y: top + PAD,
          width: widths[i]! - 2 * PAD,
          size,
          bold: cell.bold || !!status,
          colour: status ? STATUS_COLOURS[status] : cell.colour,
          link: cell.link,
        })
        x += widths[i]!
      })
      this.doc.y = top + h
      this.doc.moveTo(left, this.doc.y).lineTo(left + width, this.doc.y).lineWidth(0.4).strokeColor(RULE).stroke()
    }
    this.doc.x = MARGIN.left
    this.doc.y += 6
  }

  /** WI-160's stacked results bar, full width, with its counts under it. */
  statusBar(counts: StatusCounts): void {
    this.ensure(30)
    const top = this.doc.y + 2
    const parts: [keyof typeof STATUS_COLOURS, number][] = [
      ['pass', counts.passed],
      ['fail', counts.failed],
      ['blocked', counts.blocked],
      ['skip', counts.skipped],
      ['not_run', counts.notRun],
    ]
    if (counts.total === 0) {
      this.doc.rect(MARGIN.left, top, CONTENT_W, 8).fill('#E3E8EE')
    } else {
      let x = MARGIN.left
      for (const [status, n] of parts) {
        if (n <= 0) continue
        const w = (n / counts.total) * CONTENT_W
        this.doc.rect(x, top, w, 8).fill(STATUS_COLOURS[status])
        x += w
      }
    }
    const done = counts.total - counts.notRun
    const pct = counts.total ? Math.round((done / counts.total) * 100) : 0
    this.write(
      `${pct}% complete · ${done} of ${counts.total} done · ${counts.passed} passed, ${counts.failed} failed, ${counts.blocked} blocked, ${counts.skipped} skipped, ${counts.notRun} not run`,
      { x: MARGIN.left, y: top + 12, width: CONTENT_W, size: 8, colour: MUTED },
    )
    this.doc.y += 6
  }
}

function cut(text: string): string {
  return text.length > CELL_MAX_CHARS ? `${text.slice(0, CELL_MAX_CHARS - 1)}…` : text
}

const plain = (rows: string[][]): Cell[][] => rows.map((r) => r.map((text) => ({ text })))

// ── The document ────────────────────────────────────────────────────────────

function drawCover(w: PdfWriter, prepared: PreparedMilestoneReport, ctx: MilestoneRenderContext): void {
  const doc = w.doc
  w.write(prepared.header.orgName, { x: MARGIN.left, y: 70, width: CONTENT_W, size: 11, colour: MUTED })
  doc.rect(MARGIN.left, 200, 6, 64).fill('#0B5CAD')
  w.write('REPORT', { x: MARGIN.left + 18, y: 200, width: CONTENT_W - 18, size: 10, colour: MUTED, bold: true })
  w.write('Milestone report', { x: MARGIN.left + 18, y: 216, width: CONTENT_W - 18, size: 26, bold: true })
  let y = 300
  for (const [label, value] of coverLines(prepared, ctx).filter(([l]) => l !== 'Organisation')) {
    w.write(label, { x: MARGIN.left + 18, y, width: CONTENT_W - 18, size: 9, colour: MUTED })
    w.write(value, { x: MARGIN.left + 18, y: y + 12, width: CONTENT_W - 18, size: 12 })
    y = doc.y + 10
  }
  w.write('Report by Testlane', { x: MARGIN.left, y: PAGE.height - 80, width: CONTENT_W, size: 9, colour: MUTED })
}

async function drawSummary(w: PdfWriter, prepared: PreparedMilestoneReport, options: RunReportOptions): Promise<void> {
  w.heading('Summary', 16, 0)
  await w.table(
    [
      { title: 'Milestone', w: 0.3 },
      { title: milestoneName(prepared), w: 0.7 },
    ],
    plain(milestoneSummaryLines(prepared)),
  )
  await w.table(
    RUN_SUMMARY_COLUMNS.map((title, i) => ({ title, w: [0.1, 0.34, 0.08, 0.08, 0.08, 0.08, 0.08, 0.08, 0.08][i]! })),
    prepared.runs.map(({ run, counts }) => runSummaryRow(run, counts).map((v) => ({ text: String(v) }))),
    { title: `Test runs in this report (${prepared.runs.length})` },
  )
  if (options.additionalDescription && options.additionalDescription.trim()) {
    w.heading('Additional description', 11)
    w.line(options.additionalDescription, 9, INK)
  }
}

async function drawRunStart(
  w: PdfWriter,
  chunk: Extract<MilestoneReportChunk, { kind: 'run' }>,
  options: RunReportOptions,
  ctx: MilestoneRenderContext,
): Promise<void> {
  w.addPage()
  w.heading(runHeading(chunk.run), 15, 0)
  w.line(runCreatedLine(chunk.run, ctx.timeZone))
  if (options.runDescription && chunk.run.description && chunk.run.description.trim()) {
    w.heading('Test run description', 10, 4)
    w.line(chunk.run.description, 9, INK)
  }
  w.statusBar(chunk.counts)
  const cases = chunk.summaryCases ?? []
  const empty = (text: string) => w.line(text, 8.5)
  if (options.notPassedSummary) {
    const rows = notPassedRows(cases, ctx.timeZone)
    w.heading(`Not passed (${rows.length})`, 11)
    if (rows.length) {
      await w.table(
        [
          { title: 'Result', w: 0.11, status: true },
          { title: 'ID', w: 0.13 },
          { title: 'Title', w: 0.4 },
          { title: 'Tested by', w: 0.16 },
          { title: 'Tested at', w: 0.2 },
        ],
        plain(rows),
      )
    } else empty('Every test case passed.')
  }
  if (options.requirementsSummary) {
    const rows = requirementRows(cases, requirementStatusLabel)
    w.heading(`Requirements (${rows.length})`, 11)
    if (rows.length) await w.table(linkCols('Requirement title'), plain(rows))
    else empty('No requirements linked to test cases.')
  }
  if (options.defectsSummary) {
    const rows = defectRows(cases, defectStatusLabel)
    w.heading(`Defects (${rows.length})`, 11)
    if (rows.length) await w.table(linkCols('Defect title'), plain(rows))
    else empty('No defects linked to test cases.')
  }
  if (options.casesWithoutRequirements) {
    const rows = casesWithoutRequirementRows(cases)
    w.heading(`Cases without requirements (${rows.length})`, 11)
    if (rows.length) {
      await w.table(
        [
          { title: 'Result', w: 0.12, status: true },
          { title: 'ID', w: 0.15 },
          { title: 'Title', w: 0.73 },
        ],
        plain(rows),
      )
    } else empty('Every test case has a linked requirement.')
  }
  if (options.caseDetails) w.heading(`Test case details (${chunk.filteredCount})`, 11)
  if (options.caseDetails && chunk.filteredCount === 0) empty('No test cases match this report.')
}

function linkCols(titleLabel: string): Col[] {
  return [
    { title: 'ID', w: 0.12 },
    { title: titleLabel, w: 0.3 },
    { title: 'Status', w: 0.1 },
    { title: 'Linked to', w: 0.12 },
    { title: 'Title', w: 0.24 },
    { title: 'Result', w: 0.12, status: true },
  ]
}

const CASE_COLS: Col[] = [
  { title: 'Result', w: 0.11, status: true },
  { title: 'ID', w: 0.13 },
  { title: 'Title', w: 0.4 },
  { title: 'Tested by', w: 0.16 },
  { title: 'Tested at', w: 0.2 },
]

async function drawCase(
  w: PdfWriter,
  c: ReportCase,
  run: ReportRun,
  prepared: PreparedMilestoneReport,
  options: RunReportOptions,
  ctx: MilestoneRenderContext,
): Promise<void> {
  const tz = ctx.timeZone
  const links = options.linksClickable
  const key = prepared.header.projectKey
  await w.table(CASE_COLS, [
    [
      { text: resultLabel(c.status) },
      { text: c.caseRef, link: links ? runCaseHref(ctx.baseUrl, key, run.runRef, c.caseRef) : null },
      { text: c.title, bold: true },
      { text: c.testedBy || '-' },
      { text: formatDateTime(c.testedAt, tz) },
    ],
  ])
  w.doc.y -= 6
  if (c.status === 'pass' && !options.details.includePassed) {
    w.doc.y += 4
    return
  }
  const d = options.details
  const sub = { indent: 18, size: 7.5 }
  if (d.linkedDefects && c.defects.length) {
    await w.table(
      [
        { title: 'Defect', w: 0.55 },
        { title: 'Reporter', w: 0.2 },
        { title: 'Issue date', w: 0.25 },
      ],
      c.defects.map((x) => [{ text: `${x.ref} ${x.title} (${defectStatusLabel(x.status)})` }, { text: x.reporter || '-' }, { text: formatDateTime(x.linkedAt, tz) }]),
      { ...sub, title: 'Defects' },
    )
  }
  if (d.resultCommentsAndAttachments && (c.comments.length || c.resultAttachments.length)) {
    const rows: Cell[][] = c.comments.map((x) => [{ text: x.text }, { text: x.author || '-' }, { text: formatDateTime(x.at, tz) }])
    if (c.resultAttachments.length) {
      rows.push([
        { text: `Attachments: ${c.resultAttachments.join(', ')}`, link: links ? runCaseHref(ctx.baseUrl, key, run.runRef, c.caseRef) : null },
        { text: '' },
        { text: '' },
      ])
    }
    await w.table(
      [
        { title: 'Comment', w: 0.6 },
        { title: 'Author', w: 0.17 },
        { title: 'Comment date', w: 0.23 },
      ],
      rows,
      { ...sub, title: 'Result comments & attachments' },
    )
  }
  if (d.linkedRequirements && c.requirements.length) {
    await w.table(
      [
        { title: 'Requirement', w: 0.75 },
        { title: 'Status', w: 0.25 },
      ],
      c.requirements.map((r) => [{ text: `${r.ref} ${r.title}` }, { text: requirementStatusLabel(r.status) }]),
      { ...sub, title: 'Requirements' },
    )
  }
  if (d.caseContent && c.content) {
    const ct = c.content
    const rows: Cell[][] = []
    if (ct.preconditions) rows.push([{ text: 'Precondition' }, { text: ct.preconditions }, { text: '' }, { text: '' }])
    if (ct.template === 'text') {
      rows.push([{ text: 'Steps' }, { text: ct.stepsText ?? '' }, { text: '' }, { text: '' }])
      rows.push([{ text: 'Expected result' }, { text: ct.expectedResultText ?? '' }, { text: '' }, { text: '' }])
    } else {
      ct.steps.forEach((s, i) => rows.push([{ text: `Step ${i + 1}` }, { text: s.action }, { text: s.expectedResult ?? '' }, { text: resultLabel(s.result) }]))
    }
    if (rows.length === 0) rows.push([{ text: 'No precondition or steps.' }, { text: '' }, { text: '' }, { text: '' }])
    await w.table(
      [
        { title: '', w: 0.16 },
        { title: 'Action', w: 0.38 },
        { title: 'Expected', w: 0.34 },
        { title: 'Result', w: 0.12, status: true },
      ],
      rows,
      { ...sub, title: 'Test case' },
    )
  }
  if (d.resultHistory) {
    await w.table(
      [
        { title: 'Test run', w: 0.2 },
        { title: 'Result', w: 0.2, status: true },
        { title: 'Tested by', w: 0.3 },
        { title: 'Tested at', w: 0.3 },
      ],
      c.history.length
        ? c.history.map((h) => [{ text: h.runRef }, { text: resultLabel(h.status) }, { text: h.testedBy || '-' }, { text: formatDateTime(h.testedAt, tz) }])
        : [[{ text: 'No earlier results.' }, { text: '' }, { text: '' }, { text: '' }]],
      { ...sub, title: 'Result history' },
    )
  }
  if (d.additionalFields.length && c.fields.length) {
    await w.table(
      [
        { title: 'Field', w: 0.35 },
        { title: 'Value', w: 0.65 },
      ],
      c.fields.map((f) => [{ text: f.label }, { text: f.value || '-' }]),
      { ...sub, title: 'Fields' },
    )
  }
  if (d.caseAttachments && c.caseAttachments.length) {
    await w.table([{ title: 'Test case attachments', w: 1 }], [[{ text: c.caseAttachments.join(', '), link: links ? caseHref(ctx.baseUrl, key, c.caseRef) : null }]], sub)
  }
  w.doc.y += 4
}

export async function* renderMilestoneReportPdf(
  prepared: PreparedMilestoneReport,
  pages: AsyncIterable<MilestoneReportChunk>,
  options: RunReportOptions,
  ctx: MilestoneRenderContext,
): AsyncGenerator<Uint8Array> {
  const doc = new PDFDocument({
    autoFirstPage: false,
    bufferPages: false,
    font: fonts().regular as unknown as string,
    info: { Title: reportTitle(prepared), Author: ctx.generatedBy || 'Testlane', Creator: 'Testlane', Producer: 'Testlane' },
  })
  const w = new PdfWriter(doc, prepared.header.projectName, milestoneName(prepared), ctx.checkpoint)
  let stopped = false

  const draw = async () => {
    w.addPage()
    drawCover(w, prepared, ctx)
    w.addPage()
    await drawSummary(w, prepared, options)
    let lastFolder: string | null = null
    for await (const chunk of pages) {
      if (stopped) return
      if (chunk.kind === 'run') {
        lastFolder = null
        await drawRunStart(w, chunk, options, ctx)
      } else if (chunk.kind === 'cases') {
        for (const c of chunk.cases) {
          if (options.details.folders) {
            const folder = folderLabel(c, prepared.folderPaths)
            if (folder !== lastFolder) {
              w.ensure(30)
              w.line(`Folder: ${folder}`, 8.5, MUTED)
              lastFolder = folder
            }
          }
          await drawCase(w, c, chunk.run, prepared, options, ctx)
          // Drawing is synchronous: without these turns a page of 500 detailed results holds the event loop for seconds.
          await w.breathe()
        }
        w.trimLayoutCache()
        // Let the upload catch up before drawing more.
        while (doc.readableLength > HIGH_WATER && !stopped) await new Promise((r) => setTimeout(r, 5))
      } else if (chunk.kind === 'runEnd' && options.auditTrail) {
        const events = chunk.audit ?? []
        w.heading(`Audit trail for this run (${events.length})`, 11)
        if (events.length) {
          await w.table(
            [
              { title: 'At', w: 0.2 },
              { title: 'By', w: 0.2 },
              { title: 'Case', w: 0.14 },
              { title: 'From', w: 0.15 },
              { title: 'To', w: 0.15 },
              { title: 'Event', w: 0.16 },
            ],
            events.map((e) => [{ text: formatDateTime(e.at, ctx.timeZone) }, { text: e.by }, { text: e.caseRef }, { text: e.from }, { text: e.to }, { text: e.event }]),
          )
        } else w.line('No events recorded for this run.', 8.5)
      }
    }
    doc.end()
  }

  const producer = draw().catch((err: unknown) => {
    doc.destroy(err instanceof Error ? err : new Error(String(err)))
  })
  try {
    for await (const chunk of doc as unknown as AsyncIterable<Buffer>) yield new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
  } finally {
    stopped = true
    await producer
  }
}
