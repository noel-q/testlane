/**
 * Testiny rich text to Testlane's Markdown subset (WI-141, D7; `docs/product/testiny-import-api.md` §4.1-§4.2).
 * Testiny stores rich text as a JSON string of a slate document, `{"t":"slate","v":1,"c":[…]}`: the root keeps its
 * nodes under `c`, every other node under `children`; text leaves carry marks as keys beside `text` (`underlined`,
 * `italic`, `bold`). Node types seen on a self-hosted Testiny Server (samples, 2026-10-29): `p`, `a` (`url`), `ol`, `ul`, `li`, `cp`
 * (inline code), `img` (`fileName`), `t` (table), `tr`, `td`. Pure: no DOM. Anything that can't be carried says so in
 * `warnings`; nothing is dropped silently.
 */

/**
 * `full` writes everything `rich-text-tables` (WI-137) renders: `<u>` underline, nested marks, GFM pipe tables,
 * indented nested lists, fenced code blocks, `#` headings. `basic` degrades as §4.2 does today: underline to plain
 * text, combined marks to the outer one, tables to one line per row, nested lists flattened, a code block to backtick
 * lines, a heading to a bold line.
 */
export type RichTextMode = 'full' | 'basic'

/**
 * The setting an import runs with: `full`, now that Testlane renders `<u>` and pipe tables (`rich-text-tables`, WI-137).
 * A job payload may still say `basic` (an import started before the change keeps its setting).
 */
export const TESTINY_RICH_TEXT_DEFAULT: RichTextMode = 'full'

export interface TestinyDocumentOptions {
  richText: RichTextMode
  /**
   * WI-185 task-02 (D1): the Testlane attachment an `img` node shows, if stored; it is written `![](attachment:<id>)` and
   * raises no warning. Otherwise the node stays `[image: <name>]`.
   */
  imageRef?: (node: TestinyNode) => string | undefined
  /**
   * WI-185 task-02 (D3): true for an image a later phase stores and links (the import's images phase): the marker stays
   * for now and the warning is `IMAGE_DEFERRED`, which the import keeps out of its report.
   */
  deferImage?: (node: TestinyNode) => boolean
}

export interface MarkdownResult {
  text: string
  warnings: string[]
}

/** A node of Testiny's document; every field optional (Server v1.31 may differ from the 1.42 CLI). */
export interface TestinyNode {
  t?: string
  type?: string
  children?: TestinyNode[]
  /** The slate root's nodes. */
  c?: TestinyNode[]
  text?: string
  href?: string
  url?: string
  src?: string
  alt?: string
  fileName?: string
  filename?: string
  name?: string
  title?: string
  [mark: string]: unknown
}

const MARKDOWN_HEADER = '<!-- MARKDOWN -->'
/** Characters that would start formatting in Testlane's subset (§4.2). */
const ESCAPED = /[\\*`[!_]/g
/** `full` also escapes what `rich-text-tables` gives meaning to: `|` and `<` (a line-leading `#` is handled per line). */
const ESCAPED_FULL = /[\\*`[!_|<]/g
const BLOCK_TAGS = new Set(['p', 'div', 'paragraph', 'blockquote', 'quote'])
const CONTAINER_TAGS = new Set(['slate', 'doc', 'document', 'root', 'body', 'span', 'thead', 'tbody', 'tfoot', 'fragment'])
const HEADING = /^h([1-6])$/
const TABLE_TAGS = new Set(['table', 't'])
const ROW_TAGS = new Set(['row', 'tr'])
const CELL_TAGS = new Set(['cell', 'td', 'th'])
const CODE_BLOCK_TAGS = new Set(['pre', 'code-block', 'codeblock', 'gherkin'])
const INLINE_CODE_TAGS = new Set(['code', 'inline-code', 'cp'])
/** Zero-width characters Testiny's editor leaves in text (U+200C before an image, seen on a real instance). */
const ZERO_WIDTH = /[​‌‍﻿]/g

/**
 * N-BUG-49: a typed list marker at a line's start (`- `, `1. `, `1) `), escaped so Testlane's renderer shows it as typed
 * instead of starting a list (`\- `, `1\. `, `1\) `). `*` is already escaped with the text. Line starts only.
 */
export function guardListMarker(line: string): string {
  return line.replace(/^(\s*)-(?=\s)/, '$1\\-').replace(/^(\s*)(\d+)([.)])(?=\s)/, '$1$2\\$3')
}

/** N-BUG-50: an empty Testiny paragraph among a document's top-level blocks (kept as an extra blank line). */
export const EMPTY_PARAGRAPH = '\u0000empty-paragraph\u0000'

/**
 * N-BUG-50: a document's top-level blocks joined with one blank line, plus one more blank line for each empty
 * paragraph between two of them; empty paragraphs at the start or end are dropped. Within a block, trailing spaces go
 * and runs of blank lines collapse to one, as before.
 */
export function joinMarkdownBlocks(blocks: string[]): string {
  let out = ''
  let pendingEmpty = 0
  for (const block of blocks) {
    if (block === EMPTY_PARAGRAPH) {
      if (out) pendingEmpty += 1
      continue
    }
    const text = block.replace(/[ \t]+\n/g, '\n').replace(/[ \t]+$/, '').replace(/\n{3,}/g, '\n\n')
    if (!text.trim()) continue
    out += out ? `\n\n${'\n'.repeat(pendingEmpty)}${text}` : text
    pendingEmpty = 0
  }
  return out.trim()
}

/** Escapes text so a stray `*` or `_` never formats (`5 * 3` → `5 \* 3`). */
export function escapeMarkdownText(text: string, mode: RichTextMode = 'basic'): string {
  return text.replace(mode === 'full' ? ESCAPED_FULL : ESCAPED, (ch) => `\\${ch}`)
}

function normaliseSpaces(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(/ /g, ' ').replace(ZERO_WIDTH, '')
}

const tagOf = (node: TestinyNode): string => String(node.t ?? node.type ?? '').toLowerCase()

/** A node's child nodes: `children`, or `c` on the slate root. */
export function childNodes(node: TestinyNode | null | undefined): TestinyNode[] | undefined {
  if (!node || typeof node !== 'object') return undefined
  if (Array.isArray(node.children)) return node.children
  if (Array.isArray(node.c)) return node.c
  return undefined
}

const isLeaf = (node: TestinyNode): boolean => typeof node.text === 'string' && !childNodes(node)

const INLINE_TAGS = new Set(['a', 'link', 'img', 'image', ...INLINE_CODE_TAGS, 'b', 'strong', 'i', 'em', 'u', 'br', 'linebreak'])
const STRUCTURE_TAGS = new Set(['ul', 'ol', 'li', ...TABLE_TAGS, ...ROW_TAGS, ...CELL_TAGS, ...CODE_BLOCK_TAGS])

/** A leaf, a known inline element, or an unknown element holding only inline content (a mention, say). */
function isInline(node: TestinyNode): boolean {
  if (isLeaf(node)) return true
  const tag = tagOf(node)
  if (INLINE_TAGS.has(tag)) return true
  if (!tag || BLOCK_TAGS.has(tag) || CONTAINER_TAGS.has(tag) || HEADING.test(tag) || STRUCTURE_TAGS.has(tag)) return false
  return (childNodes(node) ?? []).every((child) => child && typeof child === 'object' && isInline(child))
}

function hasMark(node: TestinyNode, ...names: string[]): boolean {
  if (names.some((name) => node[name] === true)) return true
  const marks = node.marks
  return Array.isArray(marks) && marks.some((m) => names.includes(String(typeof m === 'object' && m ? (m as { type?: unknown }).type : m)))
}

const BOLD = ['b', 'bold', 'strong']
const ITALIC = ['i', 'italic', 'em']
const UNDERLINE = ['u', 'underline', 'underlined']
const CODE = ['code', 'c']

/** Whether a Testiny table's first row is a header row: a header flag on the table, or `th` cells / a `thead`. */
function tableHasHeader(node: TestinyNode): boolean {
  if (['header', 'headerRow', 'header_row', 'hasHeader', 'hr'].some((key) => node[key] === true)) return true
  const kids = childNodes(node) ?? []
  if (kids.some((k) => tagOf(k) === 'thead')) return true
  const firstRow = kids.find((k) => ROW_TAGS.has(tagOf(k)))
  const cells = (childNodes(firstRow) ?? []).filter((c) => CELL_TAGS.has(tagOf(c)))
  return cells.length > 0 && cells.every((c) => tagOf(c) === 'th')
}

/** A code span can't hold a backtick, and one ending in a backslash doesn't render as written (§4.2). */
function codeSpan(text: string, mode: RichTextMode): string {
  if (text.length === 0) return ''
  if (text.includes('`') || text.endsWith('\\')) return escapeMarkdownText(text, mode)
  return `\`${text}\``
}

/** Wraps `inner` in markers, keeping leading and trailing spaces outside (`** a**` doesn't render). */
function wrap(inner: string, open: string, close = open): string {
  const match = /^(\s*)([\s\S]*?)(\s*)$/.exec(inner)!
  if (!match[2]) return inner
  return `${match[1]}${open}${match[2]}${close}${match[3]}`
}

class Converter {
  readonly warnings: string[] = []
  constructor(
    private readonly mode: RichTextMode,
    private readonly images: Pick<TestinyDocumentOptions, 'imageRef' | 'deferImage'> = {},
  ) {}

  get full() {
    return this.mode === 'full'
  }

  warn(code: string) {
    if (!this.warnings.includes(code)) this.warnings.push(code)
  }

  escape(text: string) {
    return escapeMarkdownText(text, this.mode)
  }

  /** A typed list marker (N-BUG-49, both modes) or, in `full`, a `#` that would make the line a list or a heading. */
  guardLine(line: string) {
    const guarded = guardListMarker(line)
    return this.full ? guarded.replace(/^(\s*)#/, '$1\\#') : guarded
  }

  /** Inline content of a node's children, as one Markdown line (newlines only from explicit breaks). */
  inline(nodes: TestinyNode[] | undefined): string {
    if (!Array.isArray(nodes)) return ''
    return nodes.map((node) => this.inlineNode(node)).join('')
  }

  inlineNode(node: TestinyNode): string {
    if (!node || typeof node !== 'object') return ''
    if (isLeaf(node)) return this.leaf(node)
    const tag = tagOf(node)
    if (tag === 'br' || tag === 'linebreak') return '\n'
    if (tag === 'a' || tag === 'link') return this.link(node)
    if (tag === 'img' || tag === 'image') return this.image(node)
    if (INLINE_CODE_TAGS.has(tag)) return codeSpan(this.plain(childNodes(node)), this.mode)
    if (tag === 'b' || tag === 'strong') return wrap(this.inline(childNodes(node)), '**')
    if (tag === 'i' || tag === 'em') return wrap(this.inline(childNodes(node)), '*')
    if (tag === 'u') return this.full ? wrap(this.inline(childNodes(node)), '<u>', '</u>') : this.inline(childNodes(node))
    if (tag && !CONTAINER_TAGS.has(tag) && !BLOCK_TAGS.has(tag) && !HEADING.test(tag)) this.warn(`UNKNOWN_NODE:${tag}`)
    return this.inline(childNodes(node))
  }

  leaf(node: TestinyNode): string {
    const raw = normaliseSpaces(node.text ?? '')
    if (hasMark(node, ...CODE)) return codeSpan(raw, this.mode)
    let text = this.escape(raw)
    const bold = hasMark(node, ...BOLD)
    const italic = hasMark(node, ...ITALIC)
    if (!this.full) {
      // basic: one mark at most, the outer one; underline is dropped (§4.2).
      if (bold) return wrap(text, '**')
      if (italic) return wrap(text, '*')
      return text
    }
    if (hasMark(node, ...UNDERLINE)) text = wrap(text, '<u>', '</u>')
    if (italic) text = wrap(text, '*')
    if (bold) text = wrap(text, '**')
    return text
  }

  link(node: TestinyNode): string {
    const label = this.inline(childNodes(node)).trim()
    const url = String(node.url ?? node.href ?? '').trim()
    if (!url) return label
    const shown = label || this.escape(url)
    if (/^(https?:|mailto:)/i.test(url)) return `[${shown}](${url.replace(/\(/g, '%28').replace(/\)/g, '%29').replace(/\s/g, '%20')})`
    // A relative link can't be followed from Testlane: keep it readable as text (§4.2).
    return `${shown} (${this.escape(url)})`
  }

  image(node: TestinyNode): string {
    const ref = this.images.imageRef?.(node)
    // WI-100's inline image: an attachment of the case, by id.
    if (ref) return `![](attachment:${ref})`
    this.warn(this.images.deferImage?.(node) ? 'IMAGE_DEFERRED' : 'IMAGE_NOT_IMPORTED')
    const name = String(node.fileName ?? node.filename ?? node.alt ?? node.name ?? node.title ?? '').trim() || 'image'
    // `\[` so a following "(…)" can never turn the marker into a link.
    return `\\[image: ${this.escape(name)}]`
  }

  /** The text of nodes without any formatting (code spans, titles). */
  plain(nodes: TestinyNode[] | undefined): string {
    if (!Array.isArray(nodes)) return ''
    return nodes
      .map((node) => {
        if (!node || typeof node !== 'object') return ''
        if (isLeaf(node)) return normaliseSpaces(node.text ?? '')
        const tag = tagOf(node)
        if (tag === 'br' || tag === 'linebreak') return '\n'
        const inner = this.plain(childNodes(node))
        return BLOCK_TAGS.has(tag) || ROW_TAGS.has(tag) || tag === 'li' ? `${inner}\n` : inner
      })
      .join('')
  }

  /**
   * Block-level Markdown for a list of nodes: paragraphs separated by a blank line. `top` (the document's own blocks):
   * an empty paragraph is `EMPTY_PARAGRAPH` (N-BUG-50) instead of nothing.
   */
  blocks(nodes: TestinyNode[] | undefined, indent = '', top = false): string[] {
    if (!Array.isArray(nodes)) return []
    const out: string[] = []
    let inlineRun: TestinyNode[] = []
    const flushInline = () => {
      const text = this.inline(inlineRun).trim()
      if (text) {
        out.push(
          text
            .split('\n')
            .map((line) => indent + this.guardLine(line))
            .join('\n'),
        )
      }
      inlineRun = []
    }
    for (const node of nodes) {
      if (!node || typeof node !== 'object') continue
      if (isInline(node)) {
        inlineRun.push(node)
        continue
      }
      flushInline()
      out.push(...this.block(node, indent, top))
    }
    flushInline()
    return out
  }

  block(node: TestinyNode, indent: string, top = false): string[] {
    const tag = tagOf(node)
    if (CONTAINER_TAGS.has(tag)) return this.blocks(childNodes(node), indent, top)
    if (BLOCK_TAGS.has(tag) || tag === '') {
      const inner = this.blocks(childNodes(node), indent)
      if (inner.length) return [inner.join('\n')]
      // N-BUG-50: an empty paragraph the person left between two others is a blank line they meant (no image or text).
      return top && BLOCK_TAGS.has(tag) ? [EMPTY_PARAGRAPH] : []
    }
    const heading = HEADING.exec(tag)
    if (heading) {
      const text = this.inline(childNodes(node)).replace(/\s*\n\s*/g, ' ').trim()
      if (!text) return []
      return this.full ? [`${indent}${'#'.repeat(Number(heading[1]))} ${text}`] : [indent + wrap(text.replace(/^\*\*|\*\*$/g, ''), '**')]
    }
    if (tag === 'ul' || tag === 'ol') return [this.list(node, indent)].filter(Boolean)
    if (tag === 'li') return [this.listItem(node, indent, '- ')]
    if (TABLE_TAGS.has(tag)) return [this.table(node, indent)].filter(Boolean)
    if (CODE_BLOCK_TAGS.has(tag)) {
      const lines = this.plain(childNodes(node)).replace(/\n$/, '').split('\n')
      if (this.full) return [[`${indent}\`\`\``, ...lines.map((line) => indent + line), `${indent}\`\`\``].join('\n')]
      return [lines.map((line) => indent + codeSpan(line, this.mode)).join('\n')]
    }
    if (ROW_TAGS.has(tag) || CELL_TAGS.has(tag)) {
      // A row or cell outside a table: keep its text.
      return [indent + this.cellText(node, ' ')]
    }
    this.warn(`UNKNOWN_NODE:${tag}`)
    return this.blocks(childNodes(node), indent)
  }

  /** `full` indents a nested list two spaces per level; `basic` flattens it (§4.2). */
  nested(indent: string) {
    return this.full ? `${indent}  ` : indent
  }

  list(node: TestinyNode, indent: string): string {
    const ordered = tagOf(node) === 'ol'
    let n = 0
    return (childNodes(node) ?? [])
      .filter((child) => child && typeof child === 'object')
      .map((child) => {
        const childTag = tagOf(child)
        // A list nested straight inside a list (no li): under the previous item.
        if (childTag === 'ul' || childTag === 'ol') return this.list(child, this.nested(indent))
        n += 1
        return this.listItem(child, indent, ordered ? `${n}. ` : '- ')
      })
      .filter(Boolean)
      .join('\n')
  }

  listItem(node: TestinyNode, indent: string, bullet: string): string {
    const children = isLeaf(node) ? [node] : (childNodes(node) ?? [])
    const lines: string[] = []
    const inlineParts: TestinyNode[] = []
    const nested: string[] = []
    for (const child of children) {
      const tag = tagOf(child)
      if (tag === 'ul' || tag === 'ol') nested.push(this.list(child, this.nested(indent)))
      else if (BLOCK_TAGS.has(tag)) inlineParts.push(...(childNodes(child) ?? []), { text: ' ' })
      else inlineParts.push(child)
    }
    const text = this.inline(inlineParts).replace(/\s*\n\s*/g, ' ').trim()
    // N-BUG-49: an item whose own text starts "- " keeps it as text (`- \- text`).
    lines.push(`${indent}${bullet}${guardListMarker(text)}`)
    lines.push(...nested.filter(Boolean))
    return lines.join('\n')
  }

  /** A cell's text on one line; `full` keeps its paragraphs apart with `<br>`. */
  cellText(cell: TestinyNode, joiner: string): string {
    const parts = this.blocks(childNodes(cell)).map((b) => b.replace(/\s*\n\s*/g, ' ').trim())
    return parts.filter(Boolean).join(joiner).trim()
  }

  rows(node: TestinyNode): TestinyNode[][] {
    const rows: TestinyNode[][] = []
    const visit = (n: TestinyNode) => {
      for (const child of childNodes(n) ?? []) {
        if (!child || typeof child !== 'object') continue
        const tag = tagOf(child)
        if (ROW_TAGS.has(tag)) rows.push((childNodes(child) ?? []).filter((c) => c && CELL_TAGS.has(tagOf(c))))
        else visit(child)
      }
    }
    visit(node)
    return rows.filter((row) => row.length > 0)
  }

  table(node: TestinyNode, indent: string): string {
    const header = tableHasHeader(node)
    const rows = this.rows(node).map((row) => row.map((cell) => this.cellText(cell, this.full ? '<br>' : ' ')))
    if (rows.length === 0) return ''
    if (!this.full) {
      // §4.2 until pipe tables render: one line per row; a header row is bold.
      return rows
        .map((cells, i) => indent + guardListMarker(cells.map((c) => (header && i === 0 && c ? wrap(c, '**') : c)).join(' | ')))
        .join('\n')
    }
    const width = Math.max(...rows.map((r) => r.length))
    // Cell text is already escaped in full mode; escape only a `|` a code span or link left bare.
    const line = (cells: string[]) =>
      `${indent}| ${Array.from({ length: width }, (_, i) => (cells[i] ?? '').replace(/(?<!\\)\|/g, '\\|')).join(' | ')} |`
    const delimiter = `${indent}|${' --- |'.repeat(width)}`
    // A headerless table starts with the delimiter row (rich-text-tables' syntax).
    return header ? [line(rows[0]), delimiter, ...rows.slice(1).map(line)].join('\n') : [delimiter, ...rows.map(line)].join('\n')
  }
}

function parseDocument(raw: unknown): { node: TestinyNode | TestinyNode[] } | { plain: string } | { markdown: string } | null {
  if (raw === null || raw === undefined) return null
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return null
    if (trimmed.startsWith(MARKDOWN_HEADER)) return { markdown: trimmed.slice(MARKDOWN_HEADER.length).trim() }
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown
        if (parsed && typeof parsed === 'object') return { node: parsed as TestinyNode | TestinyNode[] }
      } catch {
        // not JSON after all: plain text
      }
    }
    return { plain: raw }
  }
  if (typeof raw === 'number' || typeof raw === 'boolean') return { plain: String(raw) }
  if (typeof raw === 'object') return { node: raw as TestinyNode | TestinyNode[] }
  return null
}

/** Converts already-parsed nodes; the case converter uses it for step cells. */
export function testinyNodesToMarkdown(nodes: TestinyNode | TestinyNode[], options: TestinyDocumentOptions): MarkdownResult {
  const converter = new Converter(options.richText, options)
  const list = Array.isArray(nodes) ? nodes : [nodes]
  // N-BUG-50: the document's empty paragraphs survive as blank lines; stray whitespace lines still collapse.
  const text = joinMarkdownBlocks(converter.blocks(list, '', true))
  return { text, warnings: converter.warnings }
}

/**
 * Testiny's rich text (a JSON document, its JSON string, a `<!-- MARKDOWN -->` string or plain text) to Testlane's
 * Markdown subset. Plain text is escaped; an empty or missing value is `''`.
 */
export function testinyDocumentToMarkdown(raw: unknown, options: TestinyDocumentOptions): MarkdownResult {
  const parsed = parseDocument(raw)
  if (parsed === null) return { text: '', warnings: [] }
  if ('plain' in parsed) {
    const text = escapeMarkdownText(normaliseSpaces(parsed.plain), options.richText).trim()
    // N-BUG-49: a typed "- " or "1. " line stays text, in both modes; `full` also guards a leading `#`.
    const guarded = text.split('\n').map(guardListMarker).join('\n')
    return { text: options.richText === 'full' ? guarded.replace(/^(\s*)#/gm, '$1\\#') : guarded, warnings: [] }
  }
  if ('markdown' in parsed) return { text: normaliseSpaces(parsed.markdown), warnings: [] }
  return testinyNodesToMarkdown(parsed.node, options)
}

/** The plain text of a value (titles, table cells): no Markdown, no escapes. */
export function testinyDocumentToPlainText(raw: unknown): string {
  const parsed = parseDocument(raw)
  if (parsed === null) return ''
  if ('plain' in parsed) return normaliseSpaces(parsed.plain).trim()
  if ('markdown' in parsed) return normaliseSpaces(parsed.markdown).trim()
  const converter = new Converter('basic')
  const nodes = Array.isArray(parsed.node) ? parsed.node : [parsed.node]
  return converter.plain(nodes).replace(/\n{3,}/g, '\n\n').trim()
}

/** WI-185 task-02: every `img` node of a Testiny document (string or nodes), in document order. */
export function testinyImageNodes(raw: unknown): TestinyNode[] {
  const parsed = parseDocument(raw)
  if (!parsed || !('node' in parsed)) return []
  const out: TestinyNode[] = []
  const walk = (node: unknown) => {
    if (Array.isArray(node)) return node.forEach(walk)
    if (!node || typeof node !== 'object') return
    const n = node as TestinyNode
    const tag = String(n.t ?? n.type ?? '').toLowerCase()
    if (tag === 'img' || tag === 'image') out.push(n)
    walk(n.c)
    walk(n.children)
  }
  walk(parsed.node)
  return out
}

