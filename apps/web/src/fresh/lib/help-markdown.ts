/**
 * N-WI-12 (Help page): inline nodes of a Help page's stored body. The body is the rich-text subset
 * (`rich-text-tokens.ts`, `rich-text-blocks.ts`) with two Help-only targets the sync writes: `help-asset:<id>` (an
 * image, or a link to a video Testlane copied) and `help-page:<slug>` (another Help page). Pure, so the renderer
 * (`HelpMarkdown.tsx`) only maps nodes to React; nothing here trusts the body (only http(s) and mailto links leave
 * Help, and only a ULID reaches an image's src).
 */
import { tokenizeInline, type InlineNode } from './rich-text-tokens'

export type HelpLinkTarget =
  | { kind: 'page'; slug: string }
  | { kind: 'asset'; src: string }
  | { kind: 'external'; href: string }

export type HelpInline =
  | { type: 'text'; value: string }
  | { type: 'code'; value: string }
  | { type: 'br' }
  | { type: 'image'; alt: string; src: string }
  | { type: 'link'; target: HelpLinkTarget | null; children: HelpInline[] }
  | { type: 'strong' | 'em' | 'u'; children: HelpInline[] }

const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/

export function helpAssetSrc(assetId: string): string {
  return `/api/help/assets/${assetId}`
}

/** A link's target from the shared tokenizer's href (`linkHref` prefixes `https://` to anything without a scheme). */
export function helpLinkTarget(href: string): HelpLinkTarget | null {
  const page = /^https:\/\/help-page:([^\s]+)$/.exec(href)
  if (page) return { kind: 'page', slug: page[1] }
  const asset = /^https:\/\/help-asset:([^\s]+)$/.exec(href)
  if (asset) return ULID.test(asset[1]) ? { kind: 'asset', src: helpAssetSrc(asset[1]) } : null
  if (!/^(https?:\/\/[^\s/]+\.[^\s]*|mailto:[^\s]+)$/i.test(href)) return null
  return { kind: 'external', href }
}

function mapNodes(nodes: InlineNode[]): HelpInline[] {
  return nodes.map((node): HelpInline => {
    switch (node.type) {
      case 'image':
        return { type: 'image', alt: node.alt, src: helpAssetSrc(node.attachmentId) }
      case 'link':
        return { type: 'link', target: helpLinkTarget(node.href), children: mapNodes(node.children) }
      case 'strong':
      case 'em':
      case 'u':
        return { type: node.type, children: mapNodes(node.children) }
      default:
        return node
    }
  })
}

/** Inline nodes of one paragraph, list item, heading or table cell of a Help body. */
export function helpInline(text: string): HelpInline[] {
  // The shared tokenizer reads images only as `attachment:<ULID>`: Help's images use the same shape.
  return mapNodes(tokenizeInline(text.replace(/(!\[[^\]\n]*\]\()help-asset:/g, '$1attachment:')))
}
