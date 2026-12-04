/**
 * Blocks of the rich-text Markdown subset (WI-137): paragraphs, "- " / "1. " lists (nested by indentation),
 * `#` headings, GFM pipe tables (with or without a header row) and fenced code blocks. Pure, so the renderer
 * (`RichTextField.tsx`) only maps blocks to React nodes; the text inside a paragraph, list item, heading or table
 * cell stays a raw string for the inline tokenizer (`rich-text-tokens.ts`). Code block text is never tokenized.
 *
 * Text with none of the new blocks parses as before WI-137: one paragraph per non-blank line, consecutive list
 * lines of one kind form a list, and a blank line or any other line closes it.
 */

export type TableAlign = 'left' | 'center' | 'right' | null

export interface ListItem {
  text: string
  /** Only `list` blocks: the lists nested under this item. */
  children: Block[]
}

export type ListBlock = { type: 'list'; ordered: boolean; items: ListItem[] }

export type Block =
  | { type: 'paragraph'; text: string }
  | ListBlock
  | { type: 'heading'; level: 1 | 2 | 3 | 4 | 5 | 6; text: string }
  | { type: 'table'; align: TableAlign[]; header: string[] | null; rows: string[][] }
  | { type: 'code'; text: string }
  /** N-BUG-50: one empty line, from the second and each later blank line of a run (`keepBlankLines` only). */
  | { type: 'blank' }

export interface ParseBlocksOptions {
  /**
   * N-BUG-50: a run of n ≥ 2 blank lines between two blocks adds n − 1 blank blocks (one blank line is a paragraph
   * break, as before; leading and trailing blank lines add nothing). `RichTextView` sets it; Help pages don't.
   */
  keepBlankLines?: boolean
}

const BULLET = /^(\s*)[-*]\s+(.*)$/
const NUMBERED = /^(\s*)\d+[.)]\s+(.*)$/
/** ATX headings; up to three leading spaces, as in GFM (so a heading made from an indented line still is one). */
const HEADING = /^ {0,3}(#{1,6})\s+(.*)$/
/** A fence opens on ``` with an optional language word (ignored); an opener holding another backtick is inline code. */
const FENCE_OPEN = /^\s*```[^`]*$/
const MAX_LIST_DEPTH = 6

/** Cells split on unescaped `|`; the outer pipes' empty cells dropped; `\|` stays in the cell for the tokenizer. */
export function splitTableRow(line: string): string[] {
  const text = line.trim()
  const cells: string[] = []
  let cell = ''
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch === '\\' && i + 1 < text.length) {
      cell += ch + text[i + 1]
      i++
    } else if (ch === '|') {
      cells.push(cell)
      cell = ''
    } else {
      cell += ch
    }
  }
  cells.push(cell)
  if (text.startsWith('|')) cells.shift()
  if (cells.length > 0 && hasUnescapedPipe(text) && endsWithUnescapedPipe(text)) cells.pop()
  return cells.map((c) => c.trim())
}

function endsWithUnescapedPipe(text: string): boolean {
  if (!text.endsWith('|')) return false
  let backslashes = 0
  for (let i = text.length - 2; i >= 0 && text[i] === '\\'; i--) backslashes++
  return backslashes % 2 === 0
}

export function hasUnescapedPipe(line: string): boolean {
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '\\') i++
    else if (line[i] === '|') return true
  }
  return false
}

/** `| --- | :--- | :---: | ---: |`: at least one `|`, every cell three or more dashes with optional colons. */
export function isDelimiterRow(line: string): boolean {
  if (!hasUnescapedPipe(line)) return false
  const cells = splitTableRow(line)
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell))
}

function alignOf(cell: string): TableAlign {
  const left = cell.startsWith(':')
  const right = cell.endsWith(':')
  if (left && right) return 'center'
  if (right) return 'right'
  if (left) return 'left'
  return null
}

/** GFM: a row with more cells than the table drops the extra ones; one with fewer gets empty cells. */
function fitRow(cells: string[], width: number): string[] {
  return Array.from({ length: width }, (_, i) => cells[i] ?? '')
}

/** A list line's depth: two spaces (or one tab) per level, capped. */
function depthOf(indent: string): number {
  const spaces = indent.replace(/\t/g, '  ').length
  return Math.min(Math.floor(spaces / 2), MAX_LIST_DEPTH)
}

export function parseBlocks(source: string, options: ParseBlocksOptions = {}): Block[] {
  const lines = source.split(/\r?\n/)
  const blocks: Block[] = []
  let list: ListBlock | null = null
  // A paragraph line holding a pipe: a delimiter row under it is a mismatched table (paragraphs), never headerless.
  let prevPipeParagraph = false

  const closeList = () => {
    list = null
  }

  /** D10: a level-N item nests under the last item one level up; with nothing to nest under it is top level. */
  const addListItem = (ordered: boolean, depth: number, text: string) => {
    const item: ListItem = { text, children: [] }
    if (depth === 0 || !list || list.items.length === 0) {
      if (!list || list.ordered !== ordered) {
        list = { type: 'list', ordered, items: [] }
        blocks.push(list)
      }
      list.items.push(item)
      return
    }
    let parent = list.items[list.items.length - 1]
    for (let d = 1; d < depth; d++) {
      const lastChild = parent.children[parent.children.length - 1]
      if (!lastChild || lastChild.type !== 'list' || lastChild.items.length === 0) break
      parent = lastChild.items[lastChild.items.length - 1]
    }
    const lastChild = parent.children[parent.children.length - 1]
    if (lastChild && lastChild.type === 'list' && lastChild.ordered === ordered) lastChild.items.push(item)
    else parent.children.push({ type: 'list', ordered, items: [item] })
  }

  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    const pipeParagraphAbove = prevPipeParagraph
    prevPipeParagraph = false

    if (FENCE_OPEN.test(line)) {
      closeList()
      const body: string[] = []
      i++
      while (i < lines.length && lines[i].trim() !== '```') body.push(lines[i++])
      i++ // the closing fence (or past the end: an unclosed fence runs to the end of the field)
      blocks.push({ type: 'code', text: body.join('\n') })
      continue
    }

    const bullet = BULLET.exec(line)
    const numbered = bullet ? null : NUMBERED.exec(line)
    if (bullet || numbered) {
      const m = (bullet ?? numbered)!
      addListItem(!bullet, depthOf(m[1]), m[2])
      i++
      continue
    }

    closeList()
    if (line.trim() === '') {
      let run = 0
      while (i < lines.length && lines[i].trim() === '') {
        run++
        i++
      }
      // Between two blocks only: nothing before (leading) or after (trailing) the run.
      if (options.keepBlankLines && blocks.length > 0 && i < lines.length) {
        for (let k = 1; k < run; k++) blocks.push({ type: 'blank' })
      }
      continue
    }

    const heading = HEADING.exec(line)
    if (heading) {
      blocks.push({ type: 'heading', level: heading[1].length as 1 | 2 | 3 | 4 | 5 | 6, text: heading[2].trim() })
      i++
      continue
    }

    const headerless = isDelimiterRow(line) && !pipeParagraphAbove
    const headed =
      !headerless &&
      hasUnescapedPipe(line) &&
      i + 1 < lines.length &&
      isDelimiterRow(lines[i + 1]) &&
      splitTableRow(line).length === splitTableRow(lines[i + 1]).length
    if (headerless || headed) {
      const delimiter = splitTableRow(headed ? lines[i + 1] : line)
      const width = delimiter.length
      const header = headed ? fitRow(splitTableRow(line), width) : null
      i += headed ? 2 : 1
      const rows: string[][] = []
      while (i < lines.length && lines[i].trim() !== '' && hasUnescapedPipe(lines[i])) {
        rows.push(fitRow(splitTableRow(lines[i]), width))
        i++
      }
      blocks.push({ type: 'table', align: delimiter.map(alignOf), header, rows })
      continue
    }

    blocks.push({ type: 'paragraph', text: line })
    prevPipeParagraph = hasUnescapedPipe(line)
    i++
  }
  return blocks
}
