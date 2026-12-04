'use client'

/**
 * SN-14: reorder a case's steps by dragging a ⋮⋮ handle, or with
 * Alt+ArrowUp / Alt+ArrowDown on a focused handle. Shared by the create-case
 * popup (CreateCaseModal) and the case detail's Edit mode (CasesScreen).
 *
 * Native HTML5 drag with its own MIME type, so a step can't be dropped on the
 * case table or folder tree (they accept only application/x-testlane-cases), and
 * a case can't be dropped into a step list. Only the handle is draggable, so
 * selecting text in a step's text boxes still works. Callers move the step
 * objects themselves (moveStep), keeping each step whole.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import type { DragEvent, KeyboardEvent } from 'react'

export const STEP_DRAG_MIME = 'application/x-testlane-steps'

/** Move one entry from `from` to `to`; returns the same list when the move is a no-op. */
export function moveStep<T>(list: readonly T[], from: number, to: number): T[] {
  if (from === to || from < 0 || to < 0 || from >= list.length || to >= list.length) return list as T[]
  const next = list.slice()
  const [item] = next.splice(from, 1)
  next.splice(to, 0, item as T)
  return next
}

type DropEdge = 'before' | 'after'

export interface StepReorder {
  /** Spread on each step row (the drop target). */
  getRowProps: (index: number) => {
    'data-step-row': true
    className: string
    onDragOver: (e: DragEvent<HTMLElement>) => void
    onDragLeave: (e: DragEvent<HTMLElement>) => void
    onDrop: (e: DragEvent<HTMLElement>) => void
  }
  /** Passed to StepDragHandle. */
  getHandleProps: (index: number) => StepDragHandleProps
  announcement: string
}

interface StepDragHandleProps {
  index: number
  count: number
  handleRef: (el: HTMLButtonElement | null) => void
  onDragStart: (e: DragEvent<HTMLButtonElement>) => void
  onDragEnd: () => void
  onKeyDown: (e: KeyboardEvent<HTMLButtonElement>) => void
}

export function useStepReorder(count: number, onMove: (from: number, to: number) => void): StepReorder {
  // getData is empty during dragover in Chrome, so the dragged index lives here.
  const dragFromRef = useRef<number | null>(null)
  const handleRefs = useRef<Array<HTMLButtonElement | null>>([])
  const pendingFocusRef = useRef<number | null>(null)
  const [dropTarget, setDropTarget] = useState<{ index: number; edge: DropEdge } | null>(null)
  const [announcement, setAnnouncement] = useState('')

  // After a keyboard move, focus follows the moved step to its new handle.
  useEffect(() => {
    const index = pendingFocusRef.current
    if (index === null) return
    pendingFocusRef.current = null
    handleRefs.current[index]?.focus()
  })

  const move = useCallback(
    (from: number, to: number, refocus: boolean) => {
      if (from === to || to < 0 || to >= count) return
      onMove(from, to)
      if (refocus) pendingFocusRef.current = to
      setAnnouncement(`Step moved to position ${to + 1} of ${count}`)
    },
    [count, onMove],
  )

  const isStepDrag = (e: DragEvent<HTMLElement>) =>
    dragFromRef.current !== null && Array.from(e.dataTransfer.types).includes(STEP_DRAG_MIME)

  const getRowProps = (index: number) => ({
    'data-step-row': true as const,
    className:
      dropTarget?.index === index ? (dropTarget.edge === 'before' ? 'step-drop-before' : 'step-drop-after') : '',
    onDragOver: (e: DragEvent<HTMLElement>) => {
      if (!isStepDrag(e)) return
      e.preventDefault()
      e.dataTransfer.dropEffect = 'move'
      const rect = e.currentTarget.getBoundingClientRect()
      const edge: DropEdge = e.clientY < rect.top + rect.height / 2 ? 'before' : 'after'
      setDropTarget((prev) => (prev?.index === index && prev.edge === edge ? prev : { index, edge }))
    },
    onDragLeave: (e: DragEvent<HTMLElement>) => {
      if (e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)) return
      setDropTarget((prev) => (prev?.index === index ? null : prev))
    },
    onDrop: (e: DragEvent<HTMLElement>) => {
      if (!isStepDrag(e)) return
      e.preventDefault()
      const from = dragFromRef.current as number
      const rect = e.currentTarget.getBoundingClientRect()
      const insertAt = e.clientY < rect.top + rect.height / 2 ? index : index + 1
      dragFromRef.current = null
      setDropTarget(null)
      move(from, insertAt > from ? insertAt - 1 : insertAt, false)
    },
  })

  const getHandleProps = (index: number): StepDragHandleProps => ({
    index,
    count,
    handleRef: (el) => {
      handleRefs.current[index] = el
    },
    onDragStart: (e) => {
      dragFromRef.current = index
      // Firefox starts a drag only when setData is called here.
      e.dataTransfer.setData(STEP_DRAG_MIME, String(index))
      e.dataTransfer.effectAllowed = 'move'
      const row = e.currentTarget.closest('[data-step-row]')
      if (row instanceof HTMLElement) e.dataTransfer.setDragImage(row, 16, 16)
    },
    onDragEnd: () => {
      dragFromRef.current = null
      setDropTarget(null)
    },
    onKeyDown: (e) => {
      if (!e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return
      // Alt+Arrow would otherwise scroll the dialog body, and Test Cases' document-level
      // ArrowUp/ArrowDown handler would open the previous or next case, dropping the edit.
      // React listens on the document too (registered first), so stop the other listeners there.
      e.preventDefault()
      e.stopPropagation()
      e.nativeEvent.stopImmediatePropagation()
      move(index, e.key === 'ArrowUp' ? index - 1 : index + 1, true)
    },
  })

  return { getRowProps, getHandleProps, announcement }
}

export function StepDragHandle({ index, count, handleRef, onDragStart, onDragEnd, onKeyDown }: StepDragHandleProps) {
  return (
    <button
      type="button"
      ref={handleRef}
      className="drag-handle step-drag-handle"
      draggable
      aria-label={`Move step ${index + 1} of ${count}`}
      title="Drag to reorder, or Alt+↑ / Alt+↓"
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      onKeyDown={onKeyDown}
    >
      ⋮⋮
    </button>
  )
}

export function StepReorderLiveRegion({ announcement }: { announcement: string }) {
  return (
    <div className="sr-only" aria-live="polite" role="status">
      {announcement}
    </div>
  )
}
