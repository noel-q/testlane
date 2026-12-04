'use client'

import type { KeyboardEvent, ReactNode } from 'react'

/**
 * Right-hand detail panel on Testlane's `.dp` shell (open / maximized / closed),
 * as the Test Cases panel draws it. Used by the Audit Trail (NEW-12); the Test
 * Cases and Test Runs panels keep their own markup. Width comes from
 * `.dp.open` (`--case-detail-width`); no resize handle. Admin › Users adds a
 * `footer` (WI-121), drawn below the scrolling body.
 */
export function SidePanel({
  open,
  maximized,
  onToggleMaximize,
  onClose,
  eyebrow,
  title,
  headerActions,
  ariaLabel,
  footer,
  children,
}: {
  open: boolean
  maximized: boolean
  onToggleMaximize: () => void
  onClose: () => void
  /** The small mono line above the title (`.dp-id`). */
  eyebrow?: ReactNode
  title: ReactNode
  headerActions?: ReactNode
  ariaLabel: string
  /** Pinned below `.dp-body` (`.dp-foot`), e.g. a form's Save and Discard. */
  footer?: ReactNode
  children: ReactNode
}) {
  function onKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.key === 'Escape') {
      event.stopPropagation()
      onClose()
    }
  }

  return (
    <aside
      className={`dp${open ? ' open' : ''}${open && maximized ? ' maximized' : ''}`}
      aria-label={ariaLabel}
      aria-hidden={!open}
      onKeyDown={onKeyDown}
    >
      {open ? (
        <>
          <div className="dp-hd">
            <button
              type="button"
              className="dp-max-btn"
              title={maximized ? 'Restore panel width' : 'Maximize panel'}
              aria-label={maximized ? 'Restore panel width' : 'Maximize panel'}
              onClick={onToggleMaximize}
            >
              <i className={`ti ${maximized ? 'ti-arrows-minimize' : 'ti-arrows-maximize'}`} aria-hidden />
            </button>
            <div style={{ flex: 1, overflow: 'hidden', minWidth: 0 }}>
              {eyebrow ? <span className="dp-id">{eyebrow}</span> : null}
              <div className="dp-ttl">{title}</div>
            </div>
            {headerActions}
            <button type="button" className="dp-max-btn" onClick={onClose} aria-label="Close panel" title="Close">
              <i className="ti ti-x" style={{ fontSize: 13 }} aria-hidden />
            </button>
          </div>
          <div className="dp-body">{children}</div>
          {footer ? <div className="dp-foot">{footer}</div> : null}
        </>
      ) : null}
    </aside>
  )
}
