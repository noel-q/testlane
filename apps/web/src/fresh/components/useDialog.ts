'use client'

import {
  createElement,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent,
} from 'react'

const DEFAULT_WIDTH = 760
const MIN_WIDTH = 360
const MIN_HEIGHT = 300
const VIEWPORT_GUTTER = 16
const DIALOG_RESIZE_CORNERS = ['nw', 'ne', 'sw', 'se'] as const

export type DialogResizeCorner = (typeof DIALOG_RESIZE_CORNERS)[number]

interface DialogBounds {
  left: number
  top: number
  width: number
  height?: number
}

/**
 * Shared dialog a11y (XCUT-06): Escape to close, focus trap, restore focus on close.
 * Apply `getDialogProps()` to the inner dialog panel and `getBackdropProps()` to the backdrop.
 */
function maximizedDialogBounds(): DialogBounds {
  return {
    left: window.innerWidth * 0.02,
    top: window.innerHeight * 0.02,
    width: window.innerWidth * 0.96,
    height: window.innerHeight * 0.92,
  }
}

function defaultDialogBounds(): DialogBounds {
  const width = Math.min(DEFAULT_WIDTH, window.innerWidth - VIEWPORT_GUTTER * 2)
  return {
    width,
    left: Math.max(VIEWPORT_GUTTER, (window.innerWidth - width) / 2),
    top: Math.max(VIEWPORT_GUTTER, (window.innerHeight - MIN_HEIGHT) / 2),
  }
}

export function useDialog(opts: {
  open: boolean
  onClose: () => void
  /** Prefer a heading id for aria-labelledby; falls back to a generated id. */
  labelledBy?: string
  /** Enables desktop drag, corner resize, and maximize behavior. */
  resizable?: boolean
  /** Open already maximized. Restore returns to the centred default size. */
  initialMaximized?: boolean
}) {
  const { open, onClose, labelledBy, resizable = false, initialMaximized = false } = opts
  const panelRef = useRef<HTMLDivElement | null>(null)
  const restoreFocusRef = useRef<HTMLElement | null>(null)
  const interactionCleanupRef = useRef<(() => void) | null>(null)
  const restoreBoundsRef = useRef<DialogBounds | null>(null)
  /** Set on the first drag or resize move; stops re-centring on growth until the dialog reopens (F5). */
  const userPlacedRef = useRef(false)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const [bounds, setBounds] = useState<DialogBounds | null>(null)
  const [isMaximized, setIsMaximized] = useState(false)
  const generatedId = useId()
  const labelId = labelledBy ?? `dialog-title-${generatedId}`

  const stopInteraction = useCallback(() => {
    interactionCleanupRef.current?.()
    interactionCleanupRef.current = null
  }, [])

  useEffect(() => stopInteraction, [stopInteraction])

  useEffect(() => {
    userPlacedRef.current = false
    if (!open || !resizable) {
      stopInteraction()
      if (!open) {
        setBounds(null)
        setIsMaximized(false)
        restoreBoundsRef.current = null
      }
      return
    }

    if (initialMaximized) {
      restoreBoundsRef.current = defaultDialogBounds()
      setIsMaximized(true)
      setBounds(maximizedDialogBounds())
      return
    }

    setIsMaximized(false)
    restoreBoundsRef.current = null
    const frame = window.requestAnimationFrame(() => {
      const panel = panelRef.current
      const width = Math.min(DEFAULT_WIDTH, window.innerWidth - VIEWPORT_GUTTER * 2)
      const measuredHeight = panel?.getBoundingClientRect().height ?? MIN_HEIGHT
      setBounds({
        width,
        left: Math.max(VIEWPORT_GUTTER, (window.innerWidth - width) / 2),
        top: Math.max(VIEWPORT_GUTTER, (window.innerHeight - measuredHeight) / 2),
      })
    })

    return () => window.cancelAnimationFrame(frame)
  }, [open, resizable, initialMaximized, stopInteraction])

  // F5: the first placement measures once, so a dialog whose content grows afterwards ran off the window.
  // Re-centre on every height change until the user drags or resizes it, and always keep it inside the window.
  const hasBounds = bounds !== null
  useEffect(() => {
    if (!open || !resizable || isMaximized || !hasBounds) return
    const panel = panelRef.current
    if (!panel) return

    const fit = () => {
      const height = panel.getBoundingClientRect().height
      setBounds((prev) => {
        if (!prev) return prev
        const centred = Math.max(VIEWPORT_GUTTER, (window.innerHeight - height) / 2)
        const wanted = userPlacedRef.current ? prev.top : centred
        const maxTop = Math.max(VIEWPORT_GUTTER, window.innerHeight - height - VIEWPORT_GUTTER)
        const top = Math.min(maxTop, Math.max(VIEWPORT_GUTTER, wanted))
        return Math.abs(top - prev.top) < 1 ? prev : { ...prev, top }
      })
    }

    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(fit)
    observer?.observe(panel)
    window.addEventListener('resize', fit)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', fit)
    }
  }, [open, resizable, isMaximized, hasBounds])

  useEffect(() => {
    if (!open) return
    restoreFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const panel = panelRef.current
    const focusables = () =>
      panel
        ? Array.from(
            panel.querySelectorAll<HTMLElement>(
              'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
            ),
          ).filter((el) => !el.hasAttribute('disabled') && el.tabIndex !== -1)
        : []

    const t = window.setTimeout(() => {
      const list = focusables()
      const autofocus = panel?.querySelector<HTMLElement>('[autofocus], [data-autofocus]')
      ;(autofocus ?? list[0] ?? panel)?.focus()
    }, 0)

    function onKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        // WI-166: a StyledSelect with its menu open takes this Escape (it closes only the menu); the next one
        // closes the dialog. This listener runs in the capture phase, so the drop-down can't stop it itself.
        const target = e.target as Element | null
        if (target?.closest?.('.ss-btn[aria-expanded="true"], .ss-menu')) return
        e.preventDefault()
        e.stopPropagation()
        onCloseRef.current()
        return
      }
      if (e.key !== 'Tab' || !panel) return
      const list = focusables()
      if (list.length === 0) {
        e.preventDefault()
        panel.focus()
        return
      }
      const first = list[0]
      const last = list[list.length - 1]
      if (e.shiftKey) {
        if (document.activeElement === first || document.activeElement === panel) {
          e.preventDefault()
          last.focus()
        }
      } else if (document.activeElement === last) {
        e.preventDefault()
        first.focus()
      }
    }

    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.clearTimeout(t)
      document.removeEventListener('keydown', onKeyDown, true)
      restoreFocusRef.current?.focus?.()
      restoreFocusRef.current = null
    }
  }, [open])

  const getBackdropProps = useCallback(
    () => ({
      onClick: (e: MouseEvent) => {
        if (e.target === e.currentTarget) onClose()
      },
    }),
    [onClose],
  )

  const getDialogProps = useCallback(
    () => ({
      ref: panelRef,
      role: 'dialog' as const,
      'aria-modal': true as const,
      'aria-labelledby': labelId,
      tabIndex: -1 as const,
      onClick: (e: MouseEvent) => e.stopPropagation(),
    }),
    [labelId],
  )

  const getHeaderDragProps = useCallback(
    () => ({
      onMouseDown: (event: MouseEvent<HTMLElement>) => {
        if (!resizable || isMaximized || event.button !== 0) return
        if ((event.target as HTMLElement).closest('button, input, select, textarea, a')) return
        const panel = panelRef.current
        if (!panel) return

        event.preventDefault()
        stopInteraction()
        const rect = panel.getBoundingClientRect()
        const startX = event.clientX
        const startY = event.clientY
        const startLeft = rect.left
        const startTop = rect.top
        const previousUserSelect = document.body.style.userSelect
        document.body.style.userSelect = 'none'

        const onMove = (moveEvent: globalThis.MouseEvent) => {
          const left = Math.min(
            window.innerWidth - rect.width - VIEWPORT_GUTTER,
            Math.max(VIEWPORT_GUTTER, startLeft + moveEvent.clientX - startX),
          )
          const top = Math.min(
            window.innerHeight - rect.height - VIEWPORT_GUTTER,
            Math.max(VIEWPORT_GUTTER, startTop + moveEvent.clientY - startY),
          )
          userPlacedRef.current = true
          setBounds({ left, top, width: rect.width, height: rect.height })
        }
        const cleanup = () => {
          window.removeEventListener('mousemove', onMove)
          window.removeEventListener('mouseup', cleanup)
          document.body.style.userSelect = previousUserSelect
        }
        interactionCleanupRef.current = cleanup
        window.addEventListener('mousemove', onMove)
        window.addEventListener('mouseup', cleanup)
      },
    }),
    [isMaximized, resizable, stopInteraction],
  )

  const getResizeHandleProps = useCallback(
    (corner: DialogResizeCorner) => ({
      onMouseDown: (event: MouseEvent<HTMLDivElement>) => {
        if (!resizable || isMaximized || event.button !== 0) return
        const panel = panelRef.current
        if (!panel) return

        event.preventDefault()
        event.stopPropagation()
        stopInteraction()
        const rect = panel.getBoundingClientRect()
        const startX = event.clientX
        const startY = event.clientY
        const previousUserSelect = document.body.style.userSelect
        document.body.style.userSelect = 'none'

        const onMove = (moveEvent: globalThis.MouseEvent) => {
          const movesWest = corner === 'nw' || corner === 'sw'
          const movesNorth = corner === 'nw' || corner === 'ne'
          const deltaX = moveEvent.clientX - startX
          const deltaY = moveEvent.clientY - startY

          const left = movesWest
            ? Math.min(rect.right - MIN_WIDTH, Math.max(VIEWPORT_GUTTER, rect.left + deltaX))
            : rect.left
          const top = movesNorth
            ? Math.min(rect.bottom - MIN_HEIGHT, Math.max(VIEWPORT_GUTTER, rect.top + deltaY))
            : rect.top
          const width = movesWest
            ? rect.right - left
            : Math.min(
                window.innerWidth - rect.left - VIEWPORT_GUTTER,
                Math.max(MIN_WIDTH, rect.width + deltaX),
              )
          const height = movesNorth
            ? rect.bottom - top
            : Math.min(
                window.innerHeight - rect.top - VIEWPORT_GUTTER,
                Math.max(MIN_HEIGHT, rect.height + deltaY),
              )
          userPlacedRef.current = true
          setBounds({ left, top, width, height })
        }
        const cleanup = () => {
          window.removeEventListener('mousemove', onMove)
          window.removeEventListener('mouseup', cleanup)
          document.body.style.userSelect = previousUserSelect
        }
        interactionCleanupRef.current = cleanup
        window.addEventListener('mousemove', onMove)
        window.addEventListener('mouseup', cleanup)
      },
      role: 'separator' as const,
      'aria-label': 'Resize dialog',
    }),
    [isMaximized, resizable, stopInteraction],
  )

  const toggleMaximize = useCallback(() => {
    if (!resizable) return
    stopInteraction()
    if (isMaximized) {
      setBounds(restoreBoundsRef.current)
      setIsMaximized(false)
      return
    }
    const rect = panelRef.current?.getBoundingClientRect()
    restoreBoundsRef.current =
      bounds ??
      (rect
        ? { left: rect.left, top: rect.top, width: rect.width, height: rect.height }
        : null)
    setBounds(maximizedDialogBounds())
    setIsMaximized(true)
  }, [bounds, isMaximized, resizable, stopInteraction])

  const dialogStyle: CSSProperties | undefined =
    resizable && bounds
      ? {
          position: 'fixed',
          left: bounds.left,
          top: bounds.top,
          width: bounds.width,
          height: bounds.height,
          maxWidth: `calc(100vw - ${VIEWPORT_GUTTER * 2}px)`,
          maxHeight: `calc(100vh - ${VIEWPORT_GUTTER * 2}px)`,
        }
      : undefined

  return {
    getDialogProps,
    getBackdropProps,
    getHeaderDragProps,
    getResizeHandleProps,
    toggleMaximize,
    isMaximized,
    dialogStyle,
    titleId: labelId,
    panelRef,
  }
}

/** Invisible corner hit-targets. Cursor changes on hover; no visual chrome. */
export function DialogResizeHandles({
  dialog,
}: {
  dialog: Pick<ReturnType<typeof useDialog>, 'getResizeHandleProps'>
}) {
  return DIALOG_RESIZE_CORNERS.map((corner) =>
    createElement('div', {
      key: corner,
      className: `dialog-resize-handle dialog-resize-handle--${corner}`,
      ...dialog.getResizeHandleProps(corner),
    }),
  )
}
