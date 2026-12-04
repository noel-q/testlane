/**
 * Reduces a BookStack page's markdown export to the safe subset Help stores and renders (N-WI-12): headings,
 * paragraphs, bold and italic, inline code, code blocks, lists, tables, links and images. Pure, no dependency.
 *
 * - Raw HTML is dropped and its text kept; `<script>`, `<style>`, `<iframe>` and the like go with their content.
 *   Entities are decoded first, so an encoded tag (`&lt;script&gt;`) is dropped too. `<br>` stays: the rich-text
 *   tokenizer reads it as a line break, never as HTML. Fenced code blocks keep their text as it is (shown as code).
 * - Images become `![alt](help-asset:<id>)` when their BookStack upload was copied to S3; any other image is dropped.
 * - Links: `http(s)` and `mailto` stay, except to the BookStack host. A link to a page of the Help book becomes
 *   `help-page:<slug>` (Help shows it only when that page is synced), an attachment Testlane copied becomes
 *   `help-asset:<id>`, and every other BookStack link, fragment, relative or other-scheme link (`javascript:`) is
 *   reduced to its text. So nothing in the stored body ever points the browser at BookStack.
 * - Blockquote marks and horizontal rules are dropped (their text stays).
 */

export interface ReduceContext {
  /** BookStack origin (https://bookstack.example.com). */
  bookstackOrigin: string
  /** The Help book's slug (links to `/books/<slug>/page/<page>` become `help-page:`). */
  bookSlug: string
  /** Copied gallery images by normalised path (`/uploads/images/gallery/2026-11/a.png`) → Help asset id. */
  imageAssetByPath: ReadonlyMap<string, string>
  /** Copied attachments by BookStack attachment id → Help asset id. */
  attachmentAssetById: ReadonlyMap<number, string>
}

export interface ReduceResult {
  body: string
  /** Images in the export that no copied asset matched (dropped). */
  droppedImages: string[]
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  copy: '©',
  reg: '®',
  trade: '™',
  middot: '·',
  rarr: '→',
  larr: '←',
  times: '×',
}

/** Decodes named and numeric entities; one pass, so `&amp;lt;` becomes the text `&lt;`, not `<`. */
export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, body: string) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10)
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return ''
      return String.fromCodePoint(code)
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? whole
  })
}

/** Elements dropped with everything inside them. */
const DROP_WITH_CONTENT = ['script', 'style', 'iframe', 'object', 'embed', 'noscript', 'template', 'svg', 'math', 'head', 'title']

/** Drops HTML from one non-code stretch of text, keeping the text between tags. `<br>` stays. */
export function stripHtml(text: string): string {
  let out = text.replace(/<!--[\s\S]*?(-->|$)/g, '')
  for (const tag of DROP_WITH_CONTENT) {
    out = out.replace(new RegExp(`<${tag}\\b[\\s\\S]*?(<\\/${tag}\\s*>|$)`, 'gi'), '')
  }
  // Block-level closers become a space so words either side don't run together.
  out = out.replace(/<\/(p|div|li|td|th|tr|h[1-6]|section|article|figure|figcaption|summary|details)\s*>/gi, ' ')
  out = out.replace(/<br\s*\/?>/gi, '\u0000BR\u0000')
  // Any tag-like run: `<x`, `</x`, `<!x`, `<?x`, up to its `>` (or the end of the line when it never closes).
  out = out.replace(/<\/?[a-z!?][^>\n]*(>|$)/gim, '')
  return out.replace(/\u0000BR\u0000/g, '<br>')
}

/** Inline HTML marks that have a markdown form: `<code>`, `<strong>`/`<b>`, `<em>`/`<i>`. */
function inlineHtmlToMarkdown(text: string): string {
  return text
    .replace(/<code\b[^>]*>([\s\S]*?)<\/code\s*>/gi, (_, inner: string) => {
      const code = decodeEntities(inner.replace(/<[^>]*>/g, '')).replace(/`/g, "'").replace(/\s+/g, ' ').trim()
      return code ? `\`${code}\`` : ''
    })
    .replace(/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi, (_, _t: string, inner: string) => (inner.trim() ? `**${inner.trim()}**` : ''))
    .replace(/<(em|i)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi, (_, _t: string, inner: string) => (inner.trim() ? `*${inner.trim()}*` : ''))
}

/**
 * BookStack's markdown export leaves WYSIWYG tables as HTML. A table without a nested table becomes a GFM pipe
 * table (the first row is the header when it has `<th>` cells or sits in `<thead>`); its cells keep their text and
 * inline marks, everything else in them is stripped later. `<br>` inside a cell stays a line break.
 */
function tablesToMarkdown(text: string): string {
  return text.replace(/<table\b[^>]*>([\s\S]*?)<\/table\s*>/gi, (whole, inner: string) => {
    if (/<table\b/i.test(inner)) return whole
    const rows: Array<{ header: boolean; cells: string[] }> = []
    for (const tr of inner.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr\s*>/gi)) {
      const cells: string[] = []
      let header = false
      for (const cell of tr[1].matchAll(/<(t[hd])\b[^>]*>([\s\S]*?)<\/\1\s*>/gi)) {
        if (cell[1].toLowerCase() === 'th') header = true
        const content = inlineHtmlToMarkdown(cell[2])
          .replace(/<br\s*\/?>/gi, '\u0000BR\u0000')
          .replace(/<\/?(p|div|ul|ol|li|span)\b[^>]*>/gi, ' ')
          .replace(/\s+/g, ' ')
          .trim()
          .replace(/\|/g, '\\|')
          .replace(/\u0000BR\u0000/g, '<br>')
        cells.push(content)
      }
      if (cells.length) rows.push({ header, cells })
    }
    if (rows.length === 0) return ''
    const width = Math.max(...rows.map((r) => r.cells.length))
    const line = (cells: string[]) => `| ${Array.from({ length: width }, (_, i) => cells[i] ?? '').join(' | ')} |`
    const out: string[] = []
    const headed = rows[0].header || /<thead\b/i.test(inner)
    if (headed) out.push(line(rows.shift()!.cells))
    out.push(`|${' --- |'.repeat(width)}`)
    for (const r of rows) out.push(line(r.cells))
    return `\n\n${out.join('\n')}\n\n`
  })
}

/** HTML with a markdown form becomes markdown (tables, then inline marks); the rest is left for `stripHtml`. */
export function htmlToMarkdown(text: string): string {
  return inlineHtmlToMarkdown(tablesToMarkdown(text))
}

/** `/uploads/images/gallery/2026-11/scaled-1680-/a.png` and thumbnails → `/uploads/images/gallery/2026-11/a.png`. */
export function normaliseImagePath(pathname: string): string {
  return pathname
    .replace(/\/(scaled-\d+-|thumbs-\d+-\d+)\//g, '/')
    .toLowerCase()
}

type LinkTarget =
  | { kind: 'keep'; href: string }
  | { kind: 'help-page'; slug: string }
  | { kind: 'help-asset'; id: string }
  | { kind: 'text' }

const normHost = (host: string) => host.toLowerCase().replace(/\.+$/, '')

/**
 * The BookStack host, by name: case, a trailing dot, the scheme (http or https) and the port don't matter, so
 * `http://BOOKSTACK.example./login` is BookStack too and never stays a link.
 */
function isBookStackHost(url: URL, ctx: ReduceContext): boolean {
  let own: string
  try {
    own = new URL(ctx.bookstackOrigin).hostname
  } catch {
    return false
  }
  return normHost(url.hostname) === normHost(own)
}

function classifyLink(rawHref: string, ctx: ReduceContext): LinkTarget {
  const href = rawHref.trim()
  if (!href || href.startsWith('#')) return { kind: 'text' }
  if (/^mailto:[^\s()<>]+$/i.test(href)) return { kind: 'keep', href }
  let url: URL
  try {
    url = new URL(href, ctx.bookstackOrigin + '/')
  } catch {
    return { kind: 'text' }
  }
  const isAbsolute = /^[a-z][a-z0-9+.-]*:/i.test(href)
  const onBookStack = !isAbsolute || isBookStackHost(url, ctx)
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return { kind: 'text' }
  if (!onBookStack) return { kind: 'keep', href: url.href }
  const page = /^\/books\/([^/]+)\/page\/([^/?#]+)\/?$/.exec(url.pathname)
  if (page && decodeURIComponent(page[1]) === ctx.bookSlug) {
    return { kind: 'help-page', slug: decodeURIComponent(page[2]) }
  }
  const attachment = /^\/attachments\/(\d+)\/?$/.exec(url.pathname)
  if (attachment) {
    const id = ctx.attachmentAssetById.get(Number(attachment[1]))
    if (id) return { kind: 'help-asset', id }
  }
  return { kind: 'text' }
}

function imageAssetFor(rawSrc: string, ctx: ReduceContext): string | null {
  let url: URL
  try {
    url = new URL(rawSrc.trim(), ctx.bookstackOrigin + '/')
  } catch {
    return null
  }
  if (!isBookStackHost(url, ctx)) return null
  return ctx.imageAssetByPath.get(normaliseImagePath(decodeURIComponent(url.pathname))) ?? null
}

/** Alt and link text can't hold a bracket that would end them early. */
function cleanLabel(text: string): string {
  return text.replace(/[[\]]/g, '').replace(/\s+/g, ' ').trim()
}

// `[![alt](src)](href)`: a linked image (BookStack links each image to its full size) keeps only the image.
const LINKED_IMAGE = /\[(!\[[^\]\n]*\]\([^)\s]*(?:\s+"[^"\n]*")?\))\]\([^)\s]*(?:\s+"[^"\n]*")?\)/g
const IMAGE = /!\[([^\]\n]*)\]\(([^)\s]*)(?:\s+"[^"\n]*")?\)/g
const LINK = /\[([^\]\n]*)\]\(([^)\s]*)(?:\s+"[^"\n]*")?\)/g
const AUTOLINK = /<((?:https?:\/\/|mailto:)[^>\s]+)>/gi

/** Reduces inline links and images in one non-code stretch of text. */
function reduceInline(text: string, ctx: ReduceContext, dropped: string[]): string {
  let out = text.replace(AUTOLINK, (_, href: string) => `[${href}](${href})`)
  out = out.replace(LINKED_IMAGE, '$1')
  out = out.replace(IMAGE, (_, alt: string, src: string) => {
    const id = imageAssetFor(src, ctx)
    if (!id) {
      dropped.push(src)
      return ''
    }
    return `![${cleanLabel(alt)}](help-asset:${id})`
  })
  out = out.replace(LINK, (whole, label: string, href: string, offset: number, all: string) => {
    // An image we just wrote (`![alt](help-asset:…)`) is not a link.
    if (offset > 0 && all[offset - 1] === '!') return whole
    const text = cleanLabel(label)
    const target = classifyLink(href, ctx)
    if (!text) return ''
    switch (target.kind) {
      case 'keep':
        return `[${text}](${target.href})`
      case 'help-page':
        return `[${text}](help-page:${target.slug})`
      case 'help-asset':
        return `[${text}](help-asset:${target.id})`
      default:
        return text
    }
  })
  return out
}

/** Splits a non-code line into code spans (kept as they are) and the text between them. */
function mapOutsideCodeSpans(line: string, fn: (text: string) => string): string {
  const parts = line.split(/(`[^`\n]+`)/g)
  return parts.map((part, i) => (i % 2 === 1 ? part : fn(part))).join('')
}

const FENCE = /^\s*(```|~~~)/

export function reduceMarkdown(source: string, ctx: ReduceContext): ReduceResult {
  const dropped: string[] = []
  const lines = source.replace(/\r\n?/g, '\n').split('\n')
  const out: string[] = []
  let prose: string[] = []

  const flushProse = () => {
    if (prose.length === 0) return
    // HTML can span lines (a <script> block), so strip over the whole stretch, then go line by line. Inline code
    // spans are set aside first and put back as they were (their text is shown as code, never parsed).
    const spans: string[] = []
    const shield = (text: string) =>
      text.replace(/`[^`\n]+`/g, (span) => {
        spans.push(span)
        return `\u0001${spans.length - 1}\u0001`
      })
    // Simple HTML the export left (BookStack's WYSIWYG tables, <code>, <strong>) becomes markdown first, and its new
    // code spans are set aside too, before every remaining tag is stripped.
    const stretch = stripHtml(decodeEntities(shield(htmlToMarkdown(shield(prose.join('\n').replace(/\u0001/g, ''))))))
    for (let line of stretch.split('\n')) {
      line = line.replace(/^(\s*>\s?)+/, '')
      if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) continue
      for (let pass = 0; pass < 2 && line.includes('\u0001'); pass++) {
        line = line.replace(/\u0001(\d+)\u0001/g, (_, i: string) => spans[Number(i)] ?? '')
      }
      out.push(mapOutsideCodeSpans(line, (text) => reduceInline(text, ctx, dropped)).replace(/[ \t]+$/, ''))
    }
    prose = []
  }

  for (let i = 0; i < lines.length; i++) {
    const fence = FENCE.exec(lines[i])
    if (!fence) {
      prose.push(lines[i])
      continue
    }
    flushProse()
    // The renderer knows ``` fences only; ~~~ becomes ```.
    out.push('```')
    i++
    while (i < lines.length && !lines[i].trim().startsWith(fence[1])) out.push(lines[i++])
    out.push('```')
  }
  flushProse()

  const body = out
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return { body, droppedImages: dropped }
}

/** Plain text of a reduced body, for search snippets: marks, link targets and images dropped. */
export function plainTextOf(body: string): string {
  return body
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<br>/g, ' ')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*([-*]|\d+[.)])\s+/gm, '')
    .replace(/[|*_`\\]/g, ' ')
    .replace(/^\s*:?-{3,}:?\s*$/gm, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}
