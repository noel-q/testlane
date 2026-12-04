'use client'

import { useState, type ReactNode } from 'react'
import { parseBlocks, type Block, type ListBlock } from '../lib/rich-text-blocks'
import { attachmentImageSrc, tokenizeInline, type InlineNode } from '../lib/rich-text-tokens'

/**
 * Minimal rich-text editing for the frontend prototype (Area E).
 *
 * Storage stays a plain string containing a deliberately small Markdown
 * subset: **bold**, *italic*, `inline code`, [link](url), "- " bullet lists
 * and "1. " numbered lists (nested by two spaces per level), plus (WI-100)
 * attachment images `![alt](attachment:<id>)` and backslash escapes, and (WI-137)
 * GFM pipe tables (with or without a header row), `#` headings, ``` fenced
 * code blocks, underline as `<u>…</u>`, a `<br>` line break and marks nested in
 * any order (still no HTML parsing: those are fixed markers). No schema change, no external editor dependency. The
 * toolbar is its own export, `RichTextToolbar` (WI-143), so the Steps table shares it. Rendering avoids
 * dangerouslySetInnerHTML — the parsers emit React nodes; blocks come from
 * `fresh/lib/rich-text-blocks.ts`, inline tokens from `fresh/lib/rich-text-tokens.ts`.
 */

function renderNodes(nodes: InlineNode[], keyPrefix: string): ReactNode[] {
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
      case 'link':
        return (
          <a key={key} href={node.href} target="_blank" rel="noopener noreferrer" className="rtf-link">
            {renderNodes(node.children, key)}
          </a>
        )
      case 'image':
        // Only a validated attachment id reaches src. Same-origin route that checks
        // attachments.view and redirects to S3; if a CSP ever lands, img-src must
        // allow the S3 origin.
        return (
          // eslint-disable-next-line @next/next/no-img-element
          <img key={key} src={attachmentImageSrc(node.attachmentId)} alt={node.alt} loading="lazy" className="rtf-img" />
        )
    }
  })
}

function renderInline(text: string, keyPrefix: string): ReactNode[] {
  return renderNodes(tokenizeInline(text), keyPrefix)
}

function renderList(list: ListBlock, key: string): ReactNode {
  const items = list.items.map((item, i) => (
    <li key={i}>
      {renderInline(item.text, `${key}-${i}`)}
      {item.children.map((child, j) => renderBlock(child, `${key}-${i}-${j}`))}
    </li>
  ))
  return list.ordered ? <ol key={key} className="rtf-list">{items}</ol> : <ul key={key} className="rtf-list">{items}</ul>
}

function renderBlock(block: Block, key: string): ReactNode {
  switch (block.type) {
    case 'paragraph':
      return <p key={key} className="rtf-p">{renderInline(block.text, key)}</p>
    case 'list':
      return renderList(block, key)
    case 'heading': {
      const Tag = `h${block.level}` as const
      return <Tag key={key} className={`rtf-h rtf-h${block.level}`}>{renderInline(block.text, key)}</Tag>
    }
    case 'table': {
      // A stray delimiter row with no body is an empty headerless table: it renders nothing.
      if (!block.header && block.rows.length === 0) return null
      const cellStyle = (col: number) => (block.align[col] ? { textAlign: block.align[col]! } : undefined)
      return (
        <div key={key} className="rtf-table-wrap">
          <table className="rtf-table">
            {block.header ? (
              <thead>
                <tr>
                  {block.header.map((cell, c) => <th key={c} style={cellStyle(c)}>{renderInline(cell, `${key}-h${c}`)}</th>)}
                </tr>
              </thead>
            ) : null}
            <tbody>
              {block.rows.map((row, r) => (
                <tr key={r}>
                  {row.map((cell, c) => <td key={c} style={cellStyle(c)}>{renderInline(cell, `${key}-${r}-${c}`)}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )
    }
    case 'code':
      return <pre key={key} className="rtf-pre"><code>{block.text}</code></pre>
    case 'blank':
      // N-BUG-50: an empty line the text holds (two or more blank lines in a row).
      return <div key={key} className="rtf-blank" aria-hidden="true" />
  }
}

/** Read-only renderer for the markdown subset. */
export function RichTextView({ source, className }: { source?: string; className?: string }) {
  if (!source || !source.trim()) return null
  const blocks = parseBlocks(source, { keepBlankLines: true }).map((block, i) => renderBlock(block, `k-${i}`))
  return <div className={`rtf-view${className ? ` ${className}` : ''}`}>{blocks}</div>
}

interface RichTextToolbarProps {
  /** The text box the buttons act on; null leaves them doing nothing. */
  target: HTMLTextAreaElement | null
  value: string
  onChange: (value: string) => void
  preview: boolean
  onPreviewChange: (preview: boolean) => void
  /** Format buttons off (Edit and Preview stay on), e.g. before any text box has had focus. */
  disabled?: boolean
}

/**
 * The formatting buttons and the Edit/Preview switch (WI-143: shared by `RichTextField` and the Steps table, which
 * points one toolbar at the cell that last had focus). Each command restores the target's focus and selection.
 */
export function RichTextToolbar({ target, value, onChange, preview, onPreviewChange, disabled = false }: RichTextToolbarProps) {
  function wrapSelection(before: string, after: string, placeholderText: string) {
    const ta = target
    if (!ta) return
    const start = ta.selectionStart ?? 0
    const end = ta.selectionEnd ?? 0
    const selected = value.slice(start, end) || placeholderText
    const next = value.slice(0, start) + before + selected + after + value.slice(end)
    onChange(next)
    requestAnimationFrame(() => {
      ta.focus()
      ta.setSelectionRange(start + before.length, start + before.length + selected.length)
    })
  }

  function prefixLines(prefix: (i: number) => string) {
    const ta = target
    if (!ta) return
    const start = ta.selectionStart ?? 0
    const end = ta.selectionEnd ?? 0
    const lineStart = value.lastIndexOf('\n', start - 1) + 1
    const lineEndIdx = value.indexOf('\n', end)
    const lineEnd = lineEndIdx === -1 ? value.length : lineEndIdx
    const segment = value.slice(lineStart, lineEnd)
    const prefixed = segment
      .split('\n')
      .map((l, i) => (l.trim() ? `${prefix(i)}${l.replace(/^\s*([-*]|\d+[.)])\s+/, '')}` : l))
      .join('\n')
    onChange(value.slice(0, lineStart) + prefixed + value.slice(lineEnd))
    requestAnimationFrame(() => ta.focus())
  }

  /**
   * WI-137 (D5): `# ` on the selected lines, replacing a list or heading marker; if every non-blank line is
   * already a `# ` heading, the marker comes off instead (one press, one result). Indentation stays, so a
   * nested item keeps its level.
   */
  function toggleHeading() {
    const ta = target
    if (!ta) return
    const start = ta.selectionStart ?? 0
    const end = ta.selectionEnd ?? 0
    const lineStart = value.lastIndexOf('\n', start - 1) + 1
    const lineEndIdx = value.indexOf('\n', end)
    const lineEnd = lineEndIdx === -1 ? value.length : lineEndIdx
    const lines = value.slice(lineStart, lineEnd).split('\n')
    const marker = /^(\s*)(?:[-*]|\d+[.)]|#{1,6})\s+/
    const allHeadings = lines.filter((l) => l.trim()).every((l) => /^\s*#\s+/.test(l))
    const next = lines
      .map((l) => {
        if (!l.trim()) return l
        const m = marker.exec(l)
        const indent = m ? m[1] : (/^\s*/.exec(l)?.[0] ?? '')
        const body = m ? l.slice(m[0].length) : l.slice(indent.length)
        return allHeadings ? `${indent}${body}` : `${indent}# ${body}`
      })
      .join('\n')
    onChange(value.slice(0, lineStart) + next + value.slice(lineEnd))
    requestAnimationFrame(() => ta.focus())
  }

  /** WI-137 (D6): a block template on its own lines at the caret; selects `selectText` inside it. */
  function insertBlock(template: string, selectText: string) {
    const ta = target
    if (!ta) return
    const start = ta.selectionStart ?? 0
    const end = ta.selectionEnd ?? 0
    const before = start > 0 && value[start - 1] !== '\n' ? '\n' : ''
    const after = end < value.length && value[end] !== '\n' ? '\n' : ''
    const next = value.slice(0, start) + before + template + after + value.slice(end)
    onChange(next)
    const at = start + before.length + template.indexOf(selectText)
    requestAnimationFrame(() => {
      ta.focus()
      ta.setSelectionRange(at, at + selectText.length)
    })
  }

  const off = preview || disabled
  return (
    <div className="rtf-toolbar">
      <button type="button" className="rtf-btn" title="Bold (**text**)" disabled={off} onClick={() => wrapSelection('**', '**', 'bold')}>
        <strong>B</strong>
      </button>
      <button type="button" className="rtf-btn" title="Italic (*text*)" disabled={off} onClick={() => wrapSelection('*', '*', 'italic')}>
        <em>I</em>
      </button>
      <button type="button" className="rtf-btn" title="Underline (<u>text</u>)" disabled={off} onClick={() => wrapSelection('<u>', '</u>', 'underline')}>
        <u>U</u>
      </button>
      <button type="button" className="rtf-btn" title="Inline code (`code`)" disabled={off} onClick={() => wrapSelection('`', '`', 'code')}>
        {'</>'}
      </button>
      <button type="button" className="rtf-btn" title="Heading (# text)" disabled={off} onClick={toggleHeading}>
        <i className="ti ti-heading" style={{ fontSize: 12 }} />
      </button>
      <button type="button" className="rtf-btn" title="Bullet list" disabled={off} onClick={() => prefixLines(() => '- ')}>
        <i className="ti ti-list" style={{ fontSize: 12 }} />
      </button>
      <button type="button" className="rtf-btn" title="Numbered list" disabled={off} onClick={() => prefixLines((i) => `${i + 1}. `)}>
        <i className="ti ti-list-numbers" style={{ fontSize: 12 }} />
      </button>
      <button type="button" className="rtf-btn" title="Link ([text](url))" disabled={off} onClick={() => wrapSelection('[', '](https://)', 'link text')}>
        <i className="ti ti-link" style={{ fontSize: 12 }} />
      </button>
      <button
        type="button"
        className="rtf-btn"
        title="Table"
        disabled={off}
        onClick={() => insertBlock('| Column 1 | Column 2 |\n| --- | --- |\n|  |  |', 'Column 1')}
      >
        <i className="ti ti-table" style={{ fontSize: 12 }} />
      </button>
      <span className="rtf-spacer" />
      <button type="button" className={`rtf-btn rtf-mode${!preview ? ' on' : ''}`} onClick={() => onPreviewChange(false)}>
        Edit
      </button>
      <button type="button" className={`rtf-btn rtf-mode${preview ? ' on' : ''}`} onClick={() => onPreviewChange(true)}>
        Preview
      </button>
    </div>
  )
}

interface RichTextFieldProps {
  value: string
  onChange: (value: string) => void
  rows?: number
  placeholder?: string
  className?: string
}

/** Markdown textarea with a compact formatting toolbar and Edit/Preview toggle. */
export function RichTextField({ value, onChange, rows = 3, placeholder, className }: RichTextFieldProps) {
  const [preview, setPreview] = useState(false)
  // A callback ref into state, so the toolbar re-renders with the text box once it mounts (and after Preview).
  const [textarea, setTextarea] = useState<HTMLTextAreaElement | null>(null)

  return (
    <div className={`rtf-field${className ? ` ${className}` : ''}`}>
      <RichTextToolbar target={textarea} value={value} onChange={onChange} preview={preview} onPreviewChange={setPreview} />
      {preview ? (
        <div className="rtf-preview" style={{ minHeight: rows * 18 }}>
          {value.trim() ? <RichTextView source={value} /> : <span className="rtf-empty">Nothing to preview</span>}
        </div>
      ) : (
        <textarea
          ref={setTextarea}
          className="rtf-textarea"
          rows={rows}
          value={value}
          placeholder={placeholder}
          onChange={(e) => onChange(e.target.value)}
        />
      )}
    </div>
  )
}
