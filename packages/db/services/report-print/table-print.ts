/**
 * A list's print document (WI-219, PDF export alongside CSV): a title, a filter
 * line and a table in the same frame as the run, plan and summary PDFs.
 *
 * Pure: the cells in, one HTML string out, no database. The browser's print
 * dialog saves it as PDF (no server PDF renderer; WI-183 stays parked).
 *
 * Every string that reaches the HTML goes through `htmlEscape`, the title and
 * the filter line included. A cell is cut to `TABLE_PRINT_CELL_MAX` characters
 * before it is escaped, so an entity is never cut in half.
 */

import { cover, formatDateTime, htmlEscape, pageHeader } from './render'
import { REPORT_STYLES } from './styles'

/** Longest cell, in characters, before it is cut with an ellipsis (D8). */
export const TABLE_PRINT_CELL_MAX = 120

export interface TablePrintInput {
  orgName: string
  /** The document's heading, e.g. `Audit Trail` or `Users`. */
  title: string
  /** The cover's kind line; only used when `cover` is true. */
  kind: string
  /** What the list covers: a project name, `My history`, the organisation's name. */
  scopeLabel: string
  /** The active filters as one line; empty or null prints `Filters: none`. */
  filtersText: string | null
  generatedAt: Date
  generatedBy: string
  headers: string[]
  rows: unknown[][]
  orientation: 'landscape' | 'portrait'
  cover: boolean
  /** A notice above the table, e.g. that the row limit cut the list. */
  note?: string | null
  /** Replaces the row count line, e.g. `100 of more than 100 events`. */
  totalLabel?: string | null
  /** Column indexes that never wrap (a date), using the report's `td.nw` style. */
  noWrapColumns?: number[]
}

const LANDSCAPE_STYLES = '@page{size:A4 landscape;margin:1.1cm}@media screen{body{max-width:29.7cm}}'

const TABLE_PRINT_STYLES =
  '.tp-meta{font-size:8.5pt;color:#3B4756;margin:0 0 8pt}.tp-meta div{margin:1pt 0}' +
  'table.t>tbody>tr>td{overflow-wrap:break-word}'

/** A cell as text, cut to `TABLE_PRINT_CELL_MAX` characters (119 plus `…`). */
export function tablePrintCell(value: unknown): string {
  const text = String(value ?? '')
  const chars = Array.from(text)
  if (chars.length <= TABLE_PRINT_CELL_MAX) return text
  return `${chars.slice(0, TABLE_PRINT_CELL_MAX - 1).join('')}…`
}

function rowCountLabel(count: number): string {
  return `${count.toLocaleString('en-US')} ${count === 1 ? 'row' : 'rows'}`
}

export function renderTablePrint(input: TablePrintInput): string {
  const filters = input.filtersText?.trim() ? input.filtersText.trim() : 'none'
  const generated = `Generated ${formatDateTime(input.generatedAt, 'UTC')} UTC by ${input.generatedBy}`
  const total = input.totalLabel?.trim() ? input.totalLabel : rowCountLabel(input.rows.length)

  const head = input.headers.map((h) => `<th>${htmlEscape(h)}</th>`).join('')
  const noWrap = new Set(input.noWrapColumns ?? [])
  const td = (c: unknown, i: number) => (noWrap.has(i) ? `<td class="nw">${htmlEscape(tablePrintCell(c))}</td>` : `<td>${htmlEscape(tablePrintCell(c))}</td>`)
  const tableHtml =
    input.rows.length > 0
      ? `<table class="t"><thead><tr>${head}</tr></thead><tbody>\n${input.rows
          .map((r) => `<tr>${r.map(td).join('')}</tr>`)
          .join('\n')}\n</tbody></table>`
      : `<table class="t"><thead><tr>${head}</tr></thead><tbody></tbody></table>\n<p class="empty">No rows match this filter.</p>`

  const body = [
    input.cover
      ? cover({
          orgName: input.orgName,
          kind: input.kind,
          icon: '',
          name: input.scopeLabel,
          generatedAt: input.generatedAt,
          generatedBy: input.generatedBy,
          created: null,
          ctx: { timeZone: 'UTC', baseUrl: '' },
        })
      : '',
    '<main>',
    pageHeader(input.scopeLabel, input.title),
    `<div class="tp-meta"><div>Filters: ${htmlEscape(filters)}</div><div>${htmlEscape(generated)}</div><div>${htmlEscape(total)}</div></div>`,
    input.note ? `<div class="status-box">${htmlEscape(input.note)}</div>` : '',
    tableHtml,
    '</main>',
  ]
    .filter(Boolean)
    .join('\n')

  const extra = (input.orientation === 'landscape' ? LANDSCAPE_STYLES : '') + TABLE_PRINT_STYLES
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${htmlEscape(`Testlane ${input.title} - ${input.scopeLabel}`)}</title>
<style>${REPORT_STYLES}${extra}</style></head><body>
${body}
</body></html>`
}
