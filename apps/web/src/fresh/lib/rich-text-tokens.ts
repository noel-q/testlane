/**
 * Inline nodes of the rich-text Markdown subset: escapes, attachment images (WI-100, R11), **bold**, *italic*,
 * `code`, [links](url), and (WI-137) underline `<u>…</u>`, a `<br>` line break and marks nested in any order
 * (`**<u>x</u>**`, `[**x**](url)`). Pure, so the renderer (`RichTextField.tsx`) only maps the tree to React nodes.
 * The blocks around them (lists, headings, tables, code blocks) are `rich-text-blocks.ts`'s; `\|` and `\#` escape
 * a table pipe and a heading mark, `\<` a literal `<u>` or `<br>`.
 *
 * Still no HTML parsing: `<u>`, `</u>`, `<br>`, `<br/>` and `<br />` are fixed markers like `**`, and every other
 * `<` is text. A code span holds only its text; an image stands alone (a mark around it stays literal text).
 */

export type InlineNode =
  | { type: 'text'; value: string }
  | { type: 'code'; value: string }
  | { type: 'br' }
  | { type: 'image'; alt: string; attachmentId: string }
  | { type: 'link'; href: string; children: InlineNode[] }
  | { type: 'strong' | 'em' | 'u'; children: InlineNode[] }

/** Characters a backslash makes literal. Before any other character a backslash is plain text. */
const ESCAPABLE = new Set(['\\', '*', '`', '[', ']', '!', '_', '|', '#', '<', '-', '.', ')'])

const IMAGE = /^!\[([^\]]*)\]\(attachment:([0-9A-HJKMNP-TV-Z]{26})\)/
const LINK = /^\[([^\]]+)\]\(([^)\s]+)\)/
const BR = /^<br\s?\/?>/

/** Links without a scheme get `https://`; `http(s)://` and `mailto:` are kept. */
export function linkHref(target: string): string {
  return /^(https?:\/\/|mailto:)/i.test(target) ? target : `https://${target}`
}

/** Index of the backtick closing a code span opened at `open`, or -1 (an escaped backtick doesn't close it). */
function codeSpanEnd(text: string, open: number): number {
  for (let i = open + 1; i < text.length; i++) {
    if (text[i] === '\\') i++
    else if (text[i] === '`') return i > open + 1 ? i : -1
  }
  return -1
}

function starRun(text: string, i: number): number {
  let n = 0
  while (text[i + n] === '*') n++
  return n
}

/**
 * Where the closer of a mark opened at `from` starts, or -1. Escapes and code spans are skipped, so a marker
 * inside either never closes. `**` closes on the last two stars of a run (so `***x***` is bold italic); a single
 * `*` skips a nested `**…**` pair, and `**` skips a nested `*…*` pair.
 */
function findCloser(text: string, from: number, kind: 'strong' | 'em' | 'u'): number {
  let depth = 0
  for (let i = from; i < text.length; i++) {
    const ch = text[i]
    if (ch === '\\' && i + 1 < text.length && ESCAPABLE.has(text[i + 1])) {
      i++
      continue
    }
    if (ch === '`') {
      const end = codeSpanEnd(text, i)
      if (end !== -1) i = end
      continue
    }
    if (kind === 'u') {
      if (text.startsWith('<u>', i)) depth++
      else if (text.startsWith('</u>', i)) {
        if (depth === 0) return i
        depth--
      }
      continue
    }
    if (ch !== '*') continue
    const run = starRun(text, i)
    if (kind === 'strong') {
      if (run >= 2) return i + run - 2
      const inner = findCloser(text, i + 1, 'em')
      if (inner !== -1) i = inner
      continue
    }
    if (run === 1) return i
    if (run === 2) {
      const inner = findCloser(text, i + 2, 'strong')
      if (inner !== -1) {
        i = inner + 1
        continue
      }
    }
    return i
  }
  return -1
}

const MARKERS = { strong: ['**', '**'], em: ['*', '*'], u: ['<u>', '</u>'] } as const

function containsImage(nodes: InlineNode[]): boolean {
  return nodes.some((node) => node.type === 'image' || ('children' in node && containsImage(node.children)))
}

function pushText(nodes: InlineNode[], value: string) {
  const last = nodes[nodes.length - 1]
  if (last && last.type === 'text') last.value += value
  else nodes.push({ type: 'text', value })
}

export function tokenizeInline(text: string): InlineNode[] {
  const nodes: InlineNode[] = []
  let i = 0
  scan: while (i < text.length) {
    const ch = text[i]
    const rest = text.slice(i)

    if (ch === '\\' && i + 1 < text.length && ESCAPABLE.has(text[i + 1])) {
      pushText(nodes, text[i + 1])
      i += 2
      continue
    }
    if (ch === '!') {
      const image = IMAGE.exec(rest)
      if (image) {
        nodes.push({ type: 'image', alt: image[1], attachmentId: image[2] })
        i += image[0].length
        continue
      }
    }
    if (ch === '`') {
      const end = codeSpanEnd(text, i)
      if (end !== -1) {
        nodes.push({ type: 'code', value: text.slice(i + 1, end) })
        i = end + 1
        continue
      }
    }
    if (ch === '<') {
      const br = BR.exec(rest)
      if (br) {
        nodes.push({ type: 'br' })
        i += br[0].length
        continue
      }
    }
    for (const kind of ['u', 'strong', 'em'] as const) {
      const [open, close] = MARKERS[kind]
      if (!text.startsWith(open, i)) continue
      const end = findCloser(text, i + open.length, kind)
      if (end <= i + open.length) continue
      const children = tokenizeInline(text.slice(i + open.length, end))
      if (containsImage(children)) continue
      nodes.push({ type: kind, children })
      i = end + close.length
      continue scan
    }
    if (ch === '[') {
      const link = LINK.exec(rest)
      if (link) {
        nodes.push({ type: 'link', href: linkHref(link[2]), children: tokenizeInline(link[1]) })
        i += link[0].length
        continue
      }
    }
    pushText(nodes, ch)
    i++
  }
  return nodes
}

/** The URL an attachment image renders from: the content route, inline (it checks access). */
export function attachmentImageSrc(attachmentId: string): string {
  return `/api/attachments/${attachmentId}/content?inline=1`
}
