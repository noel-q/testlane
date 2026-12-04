'use client'

import { Check, GripVertical, Info, Lock, Pencil, Trash2, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react'
import { DialogResizeHandles, useDialog } from '@/fresh/components/useDialog'
import type { AdminUserStatus } from '@/fresh/data/demo-model'

/* ── Primitives ── */

export function AdminSection({
  icon,
  title,
  comingSoon = false,
  children,
}: {
  icon: ReactNode
  title: string
  /** Whole section shown but disabled, with the "Coming soon" badge in its header (WI-22). */
  comingSoon?: boolean
  children: ReactNode
}) {
  return (
    <section className="admin-section">
      <div className="admin-section-hd">
        <span className="admin-section-icon">{icon}</span>
        <h2 className="admin-section-title">{title}</h2>
        {comingSoon ? <AdminComingSoonBadge /> : null}
      </div>
      <div className="admin-section-div" />
      <div className="admin-section-body">
        {comingSoon ? <AdminComingSoon badge={false}>{children}</AdminComingSoon> : children}
      </div>
    </section>
  )
}

export function AdminComingSoonBadge() {
  return <span className="admin-soon">Coming soon</span>
}

/**
 * WI-22: something that doesn't work yet is shown but disabled — greyed, unreachable by mouse
 * and keyboard (`inert`), with a "Coming soon" badge beside it unless the caller puts the badge
 * elsewhere (a section header). `inline` keeps a single control on its row.
 */
export function AdminComingSoon({
  children,
  badge = true,
  inline = false,
}: {
  children: ReactNode
  badge?: boolean
  inline?: boolean
}) {
  return (
    <div className={`admin-coming-soon-wrap${inline ? ' inline' : ''}`}>
      <div className="admin-coming-soon" inert aria-disabled="true">
        {children}
      </div>
      {badge ? <AdminComingSoonBadge /> : null}
    </div>
  )
}

export function AdminTable({ children }: { children: ReactNode }) {
  return (
    <div className="admin-table-wrap">
      <table className="admin-table">{children}</table>
    </div>
  )
}

export function AdminFormRow({
  label,
  description,
  children,
}: {
  label: string
  description?: string
  children: ReactNode
}) {
  return (
    <div className="admin-form-row">
      <div className="admin-form-row-label">
        <div className="admin-field-lbl">{label}</div>
        {description ? <p className="admin-field-desc">{description}</p> : null}
      </div>
      <div className="admin-form-row-control">{children}</div>
    </div>
  )
}

/**
 * WI-75: a segmented switch — real buttons with `aria-pressed` in a labelled group, each with an
 * optional small tag (e.g. Active / Saved / Not set up).
 */
export function AdminSegmented<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string
  value: T
  options: ReadonlyArray<{ value: T; label: string; tag?: string }>
  onChange: (value: T) => void
}) {
  return (
    <div className="admin-seg" role="group" aria-label={label}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          className={`admin-seg-btn${option.value === value ? ' on' : ''}`}
          aria-pressed={option.value === value}
          onClick={() => onChange(option.value)}
        >
          <span>{option.label}</span>
          {option.tag ? <span className="admin-seg-tag">{option.tag}</span> : null}
        </button>
      ))}
    </div>
  )
}

/* ── Shared helpers ── */

export function AdminCheck({ value }: { value: boolean }) {
  return value ? (
    <span className="admin-check"><Check size={14} strokeWidth={2.5} /></span>
  ) : null
}

export function AdminCross() {
  return <span className="admin-cross"><X size={13} strokeWidth={2} /></span>
}

export function AdminInfoIcon({ title = 'More information' }: { title?: string } = {}) {
  return (
    <span className="admin-info-icon" title={title}>
      <Info size={13} strokeWidth={2} />
    </span>
  )
}

export function AdminBadge({ children, variant = 'default' }: { children: ReactNode; variant?: 'default' | 'success' }) {
  return <span className={`admin-badge admin-badge-${variant}`}>{children}</span>
}

/**
 * A padlock that explains itself (WI-25, WI-88): hovering or keyboard-focusing it shows `text` in a small
 * tooltip. The text also sits in a visually hidden element with `id`, so controls it explains can point
 * `aria-describedby` at it, and the padlock itself is described by it. The tooltip is fixed-positioned so a
 * scrolling parent (the role list) can't clip it.
 */
export function AdminLockTip({ id, text, size = 12 }: { id: string; text: string; size?: number }) {
  const ref = useRef<HTMLSpanElement>(null)
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null)
  const show = () => {
    const rect = ref.current?.getBoundingClientRect()
    if (!rect) return
    const maxWidth = 260
    setPos({ x: Math.max(8, Math.min(rect.left - 6, window.innerWidth - maxWidth - 8)), y: rect.bottom + 6 })
  }
  const hide = () => setPos(null)
  useEffect(() => {
    if (!pos) return
    // Escape dismisses the tooltip, whether it opened on hover or on focus (WCAG 1.4.13).
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPos(null)
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [pos])
  return (
    <>
      <span
        ref={ref}
        className="admin-lock"
        tabIndex={0}
        role="img"
        aria-label="Locked"
        aria-describedby={id}
        onMouseEnter={show}
        onMouseLeave={hide}
        onFocus={show}
        onBlur={hide}
      >
        <Lock size={size} aria-hidden="true" />
      </span>
      <span id={id} className="sr-only">{text}</span>
      {pos ? (
        <span className="admin-lock-tip" aria-hidden="true" style={{ top: pos.y, left: pos.x }}>
          {text}
        </span>
      ) : null}
    </>
  )
}

/** The text class for a user's status, as User Management's Status column shows it. */
export function adminUserStatusClass(status: AdminUserStatus): string {
  switch (status) {
    case 'Active': return 'admin-status-active'
    case 'Pending invite': return 'admin-status-pending'
    case 'Silent created': return 'admin-status-silent'
    case 'Disabled': return 'admin-status-disabled'
    default: return ''
  }
}

export function AdminToggle({
  checked,
  onChange,
  label,
  disabled,
  ariaLabel,
  describedBy,
}: {
  checked: boolean
  onChange: (v: boolean) => void
  label?: string
  disabled?: boolean
  /** Accessible name when there is no visible `label`. */
  ariaLabel?: string
  /** Id(s) of the element(s) describing the switch. */
  describedBy?: string
}) {
  return (
    <label className={`admin-toggle${disabled ? ' disabled' : ''}`}>
      <input
        type="checkbox"
        role="switch"
        checked={checked}
        disabled={disabled}
        aria-label={label ? undefined : ariaLabel}
        aria-describedby={describedBy}
        onChange={(e) => onChange(e.target.checked)}
      />
      <span className="admin-toggle-track" />
      {label ? <span className="admin-toggle-label">{label}</span> : null}
    </label>
  )
}

export function AdminPageFooter({ children }: { children: ReactNode }) {
  return <div className="admin-page-footer">{children}</div>
}

export function AdminToolbar({ left, right }: { left?: ReactNode; right?: ReactNode }) {
  return (
    <div className="admin-toolbar">
      <div className="admin-toolbar-left">{left}</div>
      <div className="admin-toolbar-right">{right}</div>
    </div>
  )
}

export function AdminSearchInput({
  value,
  onChange,
  placeholder = 'Search by keyword',
}: {
  value: string
  onChange: (v: string) => void
  placeholder?: string
}) {
  return (
    <input
      className="admin-search"
      type="search"
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder={placeholder}
    />
  )
}

export function AdminCard({ children }: { children: ReactNode }) {
  return <div className="admin-card">{children}</div>
}

export function AdminRowActions() {
  return (
    <span className="admin-row-actions">
      <button type="button" className="admin-icon-btn" title="Edit"><Pencil size={13} /></button>
      <button type="button" className="admin-icon-btn" title="Delete"><Trash2 size={13} /></button>
    </span>
  )
}

export function AdminDragHandle() {
  return <span className="admin-drag"><GripVertical size={14} /></span>
}

export function useAdminSearch<T>(items: T[], query: string, fields: (item: T) => string[]) {
  return useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return items
    return items.filter((item) =>
      fields(item).some((f) => f.toLowerCase().includes(q)),
    )
  }, [items, query, fields])
}

export function usePagination<T>(items: T[], page: number, pageSize: number) {
  return useMemo(() => {
    const start = (page - 1) * pageSize
    return items.slice(start, start + pageSize)
  }, [items, page, pageSize])
}

export function usePaginatedSearch<T>(
  items: T[],
  query: string,
  fields: (item: T) => string[],
  pageSize = 20,
) {
  const [page, setPage] = useState(1)
  const filtered = useAdminSearch(items, query, fields)
  const pageItems = usePagination(filtered, page, pageSize)
  const resetPage = (q: string) => {
    setPage(1)
    return q
  }
  return { filtered, pageItems, page, setPage, total: filtered.length, resetPage }
}

export function useSavedFeedback() {
  const [saved, setSaved] = useState(false)
  const showSaved = () => {
    setSaved(true)
    window.setTimeout(() => setSaved(false), 2000)
  }
  return { saved, showSaved }
}

/* ── Row menu (WI-24) ── */

export type AdminRowMenuState = { id: string; x: number; y: number } | null

/** One open "…" row menu per table: which row, and where its button sits. */
export function useAdminRowMenu() {
  const [menu, setMenu] = useState<AdminRowMenuState>(null)
  const toggle = useCallback((id: string, e: ReactMouseEvent<HTMLElement>) => {
    const rect = e.currentTarget.getBoundingClientRect()
    setMenu((m) => (m?.id === id ? null : { id, x: rect.right, y: rect.bottom + 4 }))
  }, [])
  const close = useCallback(() => setMenu(null), [])
  return { menu, toggle, close }
}

export function AdminRowMenuButton({
  label,
  onClick,
}: {
  label: string
  onClick: (e: ReactMouseEvent<HTMLButtonElement>) => void
}) {
  return (
    <button
      type="button"
      className="row-ctx-btn admin-row-kebab"
      title="More options"
      aria-label={label}
      aria-haspopup="menu"
      onClick={onClick}
    >
      <i className="ti ti-dots" style={{ fontSize: 13 }} />
    </button>
  )
}

/** The open row menu, right-aligned under its button; closes on an outside click or Escape. */
export function AdminRowMenu({
  menu,
  onClose,
  width = 180,
  children,
}: {
  menu: AdminRowMenuState
  onClose: () => void
  width?: number
  children: ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!menu) return
    function onDown(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose()
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [menu, onClose])
  if (!menu) return null
  return (
    <div
      ref={ref}
      role="menu"
      className="ctx-menu"
      style={{ position: 'fixed', top: menu.y, left: menu.x - width, zIndex: 1000, width }}
    >
      {children}
    </div>
  )
}

export function AdminModal({
  open,
  title,
  onClose,
  children,
  footer,
  initialMaximized = false,
}: {
  open: boolean
  title: string
  onClose: () => void
  children: ReactNode
  footer?: ReactNode
  /** Open maximised (WI-24: the permission grid is too big for the default size); restore still centres it. */
  initialMaximized?: boolean
}) {
  const dialog = useDialog({ open, onClose, resizable: true, initialMaximized })
  if (!open) return null
  return (
    <div className="admin-modal-backdrop" {...dialog.getBackdropProps()}>
      <div className="admin-modal" style={dialog.dialogStyle} {...dialog.getDialogProps()}>
        <div className="admin-modal-hd" {...dialog.getHeaderDragProps()}>
          <div className="admin-modal-title" id={dialog.titleId}>{title}</div>
          <div className="dialog-window-actions">
            <button type="button" className="btn" onClick={dialog.toggleMaximize} aria-label={dialog.isMaximized ? 'Restore dialog' : 'Maximize dialog'}>
              <i className={`ti ${dialog.isMaximized ? 'ti-minimize' : 'ti-maximize'}`} aria-hidden />
            </button>
            <button type="button" className="btn" style={{ padding: '2px 6px' }} onClick={onClose} aria-label="Close">×</button>
          </div>
        </div>
        <div className="admin-modal-body">{children}</div>
        {footer ? <div className="admin-modal-foot">{footer}</div> : null}
        <DialogResizeHandles dialog={dialog} />
      </div>
    </div>
  )
}

export { formatRelativeTimestamp, formatUserLastLogin } from '@/fresh/data/admin-utils'

export function formatTodayKey() {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

export type Language = 'English' | 'French' | 'German' | 'Spanish'
export type RegionalFormat = 'Standard' | 'ISO'

export function getSampleFormats(language: Language, regional: RegionalFormat) {
  const now = new Date()
  const locale =
    language === 'French' ? 'fr-FR' :
    language === 'German' ? 'de-DE' :
    language === 'Spanish' ? 'es-ES' : 'en-US'

  const firstDay =
    language === 'French' || language === 'German' ? 'Monday' :
    language === 'Spanish' ? 'Monday' : 'Sunday'

  const dateStr = regional === 'ISO'
    ? now.toISOString().slice(0, 10)
    : now.toLocaleDateString(locale, { month: 'numeric', day: 'numeric', year: 'numeric' })

  const dateTimeStr = regional === 'ISO'
    ? `${now.toISOString().slice(0, 10)} ${now.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`
    : now.toLocaleString(locale, { month: 'numeric', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true })

  const dateTimeComplete = now.toLocaleString(locale, {
    weekday: 'short', month: 'short', day: 'numeric', year: 'numeric',
    hour: 'numeric', minute: '2-digit', second: '2-digit', hour12: true,
  })

  return { firstDay, dateStr, dateTimeStr, dateTimeComplete }
}
