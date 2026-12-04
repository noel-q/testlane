'use client'

/**
 * WI-143 (PRJA-4013): a case's steps as one compact table, columns #, Action and Expected result, shared by the
 * create popup (CreateCaseModal) and the case detail (CasesScreen). `StepsTableEditor` cells are plain text boxes
 * holding the Markdown subset `RichTextField` stores, one line high until their text needs more; one
 * `RichTextToolbar` above the table acts on the cell that last had focus, and its Preview renders every cell (D37 (a)).
 * Tab moves through the cells in reading order, Alt+Enter adds a step below and focuses its Action, and a step moves
 * by its ⋮⋮ handle or Alt+↑/↓ on it (`StepReorder`, SN-14). `StepsTableView` is the same grid, read-only (C38).
 */

import { useEffect, useLayoutEffect, useReducer, useRef, useState, type KeyboardEvent } from 'react'
import { RichTextToolbar, RichTextView } from './RichTextField'
import { StepDragHandle, StepReorderLiveRegion, type StepReorder } from './StepReorder'

export type StepsTableField = 'action' | 'expected'

export interface StepsTableRow {
  /** Stable row key (the draft key or the step id, never the index), so a cell keeps its text when steps move. */
  key: string
  action: string
  expected: string
}

/** A text box that is one line high until its text needs more; re-measured on mount, on change and on resize. */
function AutoGrowCell({
  value,
  label,
  placeholder,
  cellRef,
  onChange,
  onFocus,
  onKeyDown,
}: {
  value: string
  label: string
  placeholder: string
  cellRef: (el: HTMLTextAreaElement | null) => void
  onChange: (value: string) => void
  onFocus: () => void
  onKeyDown: (e: KeyboardEvent<HTMLTextAreaElement>) => void
}) {
  const ref = useRef<HTMLTextAreaElement | null>(null)

  const fit = () => {
    const el = ref.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${el.scrollHeight}px`
  }

  useLayoutEffect(fit, [value])

  // A width change (popup resize or maximise, panel resize, the text box first shown) rewraps the text.
  useEffect(() => {
    const el = ref.current
    if (!el || typeof ResizeObserver === 'undefined') return
    let width = el.clientWidth
    const observer = new ResizeObserver(() => {
      if (el.clientWidth === width) return
      width = el.clientWidth
      fit()
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  return (
    <textarea
      ref={(el) => {
        ref.current = el
        cellRef(el)
      }}
      className="steps-tbl-input"
      rows={1}
      value={value}
      aria-label={label}
      placeholder={placeholder}
      onChange={(e) => onChange(e.target.value)}
      onFocus={onFocus}
      onKeyDown={onKeyDown}
    />
  )
}

function ViewCell({ source, className }: { source: string; className: string }) {
  return source.trim() ? (
    <div className={className}><RichTextView source={source} /></div>
  ) : (
    <span className="steps-tbl-empty">—</span>
  )
}

function HeaderRow({ withRemove }: { withRemove: boolean }) {
  return (
    <div className="steps-tbl-row steps-tbl-hd" role="row">
      <div className="steps-tbl-cell" role="columnheader">#</div>
      <div className="steps-tbl-cell" role="columnheader">Action</div>
      <div className="steps-tbl-cell" role="columnheader">Expected result</div>
      {withRemove ? <div className="steps-tbl-cell" role="columnheader" /> : null}
    </div>
  )
}

interface StepsTableEditorProps {
  rows: StepsTableRow[]
  onChange: (index: number, field: StepsTableField, value: string) => void
  /** Alt+Enter in a row: add a blank step after it. The table then focuses the new step's Action. */
  onInsertAfter: (index: number) => void
  onRemove: (index: number) => void
  reorder: StepReorder
  canReorder: boolean
  /** No Alt+Enter insert at this many steps. */
  maxSteps?: number
  ariaLabel: string
}

export function StepsTableEditor({ rows, onChange, onInsertAfter, onRemove, reorder, canReorder, maxSteps, ariaLabel }: StepsTableEditorProps) {
  const [preview, setPreview] = useState(false)
  // The cell the toolbar acts on: the one that last had focus (a toolbar click blurs it, so focus alone won't do).
  // Kept as its key, not its element: Preview unmounts every cell and Edit mounts new ones.
  const [active, setActive] = useState<{ key: string; field: StepsTableField } | null>(null)
  const cells = useRef(new Map<string, HTMLTextAreaElement>())
  // Back from Preview the cells mount after this render, so render once more to hand the toolbar the new element.
  const [, rerender] = useReducer((n: number) => n + 1, 0)
  useLayoutEffect(() => {
    if (!preview) rerender()
  }, [preview])
  const pendingFocusKey = useRef<string | null>(null)
  const prevKeys = useRef<string[]>(rows.map((r) => r.key))

  // After an Alt+Enter insert, focus the new row's Action (the key that wasn't there before, below that row).
  useEffect(() => {
    const before = new Set(prevKeys.current)
    prevKeys.current = rows.map((r) => r.key)
    if (pendingFocusKey.current === null) return
    const anchor = rows.findIndex((r) => r.key === pendingFocusKey.current)
    const added = rows.find((r, i) => i > anchor && !before.has(r.key))
    pendingFocusKey.current = null
    if (added) cells.current.get(`${added.key}:action`)?.focus()
  }, [rows])

  const activeIndex = active ? rows.findIndex((r) => r.key === active.key) : -1
  const activeRow = activeIndex >= 0 ? rows[activeIndex] : undefined
  const canInsert = maxSteps === undefined || rows.length < maxSteps

  const keyDown = (index: number, key: string) => (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (!e.altKey || e.key !== 'Enter') return
    e.preventDefault()
    if (!canInsert) return
    pendingFocusKey.current = key
    onInsertAfter(index)
  }

  return (
    <div className="steps-tbl-wrap">
      <RichTextToolbar
        target={activeRow ? cells.current.get(`${active!.key}:${active!.field}`) ?? null : null}
        value={activeRow ? activeRow[active!.field] : ''}
        onChange={(value) => {
          if (activeRow) onChange(activeIndex, active!.field, value)
        }}
        preview={preview}
        onPreviewChange={setPreview}
        disabled={!activeRow}
      />
      <div className="steps-tbl" role="table" aria-label={ariaLabel}>
        <HeaderRow withRemove />
        {rows.map((row, index) => {
          const rowProps = canReorder ? reorder.getRowProps(index) : null
          const n = index + 1
          const cell = (field: StepsTableField, label: string, placeholder: string) =>
            preview ? (
              <ViewCell source={row[field]} className={field === 'action' ? 'step-act' : 'step-exp'} />
            ) : (
              <AutoGrowCell
                value={row[field]}
                label={label}
                placeholder={placeholder}
                cellRef={(el) => {
                  if (el) cells.current.set(`${row.key}:${field}`, el)
                  else cells.current.delete(`${row.key}:${field}`)
                }}
                onChange={(value) => onChange(index, field, value)}
                onFocus={() => setActive({ key: row.key, field })}
                onKeyDown={keyDown(index, row.key)}
              />
            )
          return (
            <div key={row.key} {...rowProps} className={`steps-tbl-row ${rowProps?.className ?? ''}`.trim()} role="row">
              <div className="steps-tbl-cell steps-tbl-num" role="cell">
                {canReorder ? <StepDragHandle {...reorder.getHandleProps(index)} /> : null}
                <span>{n}</span>
              </div>
              <div className="steps-tbl-cell" role="cell">{cell('action', `Step ${n} action`, 'Action to perform')}</div>
              <div className="steps-tbl-cell" role="cell">{cell('expected', `Step ${n} expected result`, 'Observable result')}</div>
              <div className="steps-tbl-cell steps-tbl-rm-cell" role="cell">
                {rows.length > 1 ? (
                  <button type="button" className="steps-tbl-rm" title={`Remove step ${n}`} aria-label={`Remove step ${n}`} onClick={() => onRemove(index)}>
                    <i className="ti ti-trash" aria-hidden />
                  </button>
                ) : null}
              </div>
            </div>
          )
        })}
      </div>
      <StepReorderLiveRegion announcement={reorder.announcement} />
    </div>
  )
}

/** The read-only Steps table (C38): the editor's grid with rendered cells, and no toolbar, handle or remove button. */
export function StepsTableView({ rows, ariaLabel }: { rows: StepsTableRow[]; ariaLabel: string }) {
  if (rows.length === 0) return null
  return (
    <div className="steps-tbl-wrap">
      <div className="steps-tbl is-view" role="table" aria-label={ariaLabel}>
        <HeaderRow withRemove={false} />
        {rows.map((row, index) => (
          <div key={row.key} className="steps-tbl-row" role="row">
            <div className="steps-tbl-cell steps-tbl-num" role="cell"><span>{index + 1}</span></div>
            <div className="steps-tbl-cell" role="cell"><ViewCell source={row.action} className="step-act" /></div>
            <div className="steps-tbl-cell" role="cell"><ViewCell source={row.expected} className="step-exp" /></div>
          </div>
        ))}
      </div>
    </div>
  )
}
