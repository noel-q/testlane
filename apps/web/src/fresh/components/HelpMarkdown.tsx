'use client'

import type { ReactNode } from 'react'
import { parseBlocks, type Block, type ListBlock } from '../lib/rich-text-blocks'
import { helpInline, type HelpInline } from '../lib/help-markdown'

/**
 * N-WI-12 (Help page): renders a Help page's stored body (the rich-text subset, `help-markdown.ts`) as React nodes,
 * never `dangerouslySetInnerHTML`. A link to another Help page opens inside Help when that page is synced (else it
 * is plain text); a link to a copied video opens it; other links open in a new tab.
 */
interface Props {
  source: string
  knownSlugs: ReadonlySet<string>
  onOpenPage: (slug: string) => void
  /** The page title shown above: a first heading repeating it is left out. */
  title?: string
}

const plain = (s: string) => s.replace(/[*_`\\]/g, '').replace(/\s+/g, ' ').trim().toLowerCase()

export function HelpMarkdown({ source, knownSlugs, onOpenPage, title }: Props) {
  function renderNodes(nodes: HelpInline[], keyPrefix: string): ReactNode[] {
    return nodes.map((node, i) => {
      const key = `${keyPrefix}-${i}`
      switch (node.type) {
        case 'text':
          return node.value
        case 'strong':
          return <strong key={key}>{renderNodes(node.children, key)}</strong>
        case 'em':
          return <em key={key}>{renderNodes(node.children, key)}</em>
        case 'u':
          return <u key={key}>{renderNodes(node.children, key)}</u>
        case 'br':
          return <br key={key} />
        case 'code':
          return <code key={key} className="rtf-code">{node.value}</code>
        case 'image':
          // eslint-disable-next-line @next/next/no-img-element
          return <img key={key} src={node.src} alt={node.alt} loading="lazy" className="rtf-img help-img" />
        case 'link': {
          const children = renderNodes(node.children, key)
          const target = node.target
          if (!target || (target.kind === 'page' && !knownSlugs.has(target.slug))) return <span key={key}>{children}</span>
          if (target.kind === 'page') {
            return (
              <a
                key={key}
                href={`?page=${encodeURIComponent(target.slug)}`}
                className="rtf-link"
                onClick={(e) => {
                  e.preventDefault()
                  onOpenPage(target.slug)
                }}
              >
                {children}
              </a>
            )
          }
          const href = target.kind === 'asset' ? target.src : target.href
          return (
            <a key={key} href={href} target="_blank" rel="noopener noreferrer" className="rtf-link">
              {children}
            </a>
          )
        }
      }
    })
  }

  const inline = (text: string, key: string) => renderNodes(helpInline(text), key)

  function renderList(list: ListBlock, key: string): ReactNode {
    const items = list.items.map((item, i) => (
      <li key={i}>
        {inline(item.text, `${key}-${i}`)}
        {item.children.map((child, j) => renderBlock(child, `${key}-${i}-${j}`))}
      </li>
    ))
    return list.ordered ? <ol key={key} className="rtf-list">{items}</ol> : <ul key={key} className="rtf-list">{items}</ul>
  }

  function renderBlock(block: Block, key: string): ReactNode {
    switch (block.type) {
      case 'paragraph':
        return <p key={key} className="rtf-p">{inline(block.text, key)}</p>
      case 'list':
        return renderList(block, key)
      case 'heading': {
        const Tag = `h${block.level}` as const
        return <Tag key={key} className={`rtf-h rtf-h${block.level}`}>{inline(block.text, key)}</Tag>
      }
      case 'table': {
        if (!block.header && block.rows.length === 0) return null
        const cellStyle = (col: number) => (block.align[col] ? { textAlign: block.align[col]! } : undefined)
        return (
          <div key={key} className="rtf-table-wrap">
            <table className="rtf-table">
              {block.header ? (
                <thead>
                  <tr>{block.header.map((cell, c) => <th key={c} style={cellStyle(c)}>{inline(cell, `${key}-h${c}`)}</th>)}</tr>
                </thead>
              ) : null}
              <tbody>
                {block.rows.map((row, r) => (
                  <tr key={r}>{row.map((cell, c) => <td key={c} style={cellStyle(c)}>{inline(cell, `${key}-${r}-${c}`)}</td>)}</tr>
                ))}
              </tbody>
            </table>
          </div>
        )
      }
      case 'code':
        return <pre key={key} className="rtf-pre"><code>{block.text}</code></pre>
      case 'blank':
        // Help pages parse without `keepBlankLines`, so none arrive.
        return null
    }
  }

  if (!source.trim()) return null
  const blocks = parseBlocks(source)
  const first = blocks[0]
  if (title && first?.type === 'heading' && plain(first.text) === plain(title)) blocks.shift()
  return <div className="rtf-view help-body">{blocks.map((block, i) => renderBlock(block, `k-${i}`))}</div>
}
