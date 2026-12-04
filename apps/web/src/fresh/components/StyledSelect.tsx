'use client'

import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'

export interface StyledSelectOption {
  value: string
  label: string
  /** Optional group heading; consecutive options with the same group sit under one heading. */
  group?: string
}

/**
 * Single-value styled dropdown (BUG-127). Button trigger + listbox, not a
 * native `<select>`. Keyboard: ArrowUp/Down, Home/End, Enter/Space to choose,
 * Escape to close. Click-outside closes. The menu is portalled so overflow
 * clipping in tables/dialogs does not hide it. z-index sits above
 * `.modal-backdrop` (1000) and below `.unsaved-prompt-backdrop` (2000).
 * `searchable` adds a filter box at the top of the menu (focused on open; ArrowUp/Down and Enter work
 * from it); options with a `group` are shown under their group's heading.
 * `size="sm"` (WI-166, the list pager's rows-per-page): 24px trigger, 11px text, width from its content, menu
 * at least 64px wide. The trigger stops the keys it handles from reaching window-level shortcuts (WI-166 D8:
 * Test Runs' arrow keys), and Escape only while its menu is open; Escape in the search box doesn't reach them either
 * (BUG-492).
 */
export function StyledSelect({
  value,
  options,
  onChange,
  ariaLabel,
  placeholder,
  disabled,
  searchable,
  searchPlaceholder = 'Search…',
  size,
  title,
}: {
  value: string
  options: StyledSelectOption[]
  onChange: (next: string) => void
  ariaLabel: string
  placeholder?: string
  disabled?: boolean
  searchable?: boolean
  searchPlaceholder?: string
  /** `sm`: the compact pager form (WI-166). */
  size?: 'sm'
  /** Tooltip on the trigger. */
  title?: string
}) {
  const [open, setOpen] = useState(false)
  const [highlight, setHighlight] = useState(0)
  const [query, setQuery] = useState('')
  const [menuBox, setMenuBox] = useState<{ top: number; left: number; width: number } | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const listId = useId()
  const selected = options.find((option) => option.value === value)
  const label = selected?.label ?? (value ? value : placeholder ?? 'Select…')
  const q = searchable ? query.trim().toLowerCase() : ''
  const shown = q ? options.filter((option) => option.label.toLowerCase().includes(q)) : options

  function placeMenu() {
    const trigger = triggerRef.current
    if (!trigger) return
    const rect = trigger.getBoundingClientRect()
    const menuHeight = searchable ? 320 : Math.min(220, options.length * 28 + 8)
    const flip = rect.bottom + 2 + menuHeight > window.innerHeight && rect.top > menuHeight
    setMenuBox({
      top: flip ? rect.top - menuHeight - 2 : rect.bottom + 2,
      left: rect.left,
      width: Math.max(rect.width, size === 'sm' ? 64 : 160),
    })
  }

  useEffect(() => {
    if (!open) return
    placeMenu()
    const selectedIndex = Math.max(0, options.findIndex((option) => option.value === value))
    setHighlight(selectedIndex)
    function onPointerDown(event: MouseEvent) {
      const target = event.target as Node
      if (rootRef.current?.contains(target) || menuRef.current?.contains(target)) return
      setOpen(false)
    }
    function onReposition() {
      placeMenu()
    }
    document.addEventListener('mousedown', onPointerDown)
    window.addEventListener('resize', onReposition)
    window.addEventListener('scroll', onReposition, true)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      window.removeEventListener('resize', onReposition)
      window.removeEventListener('scroll', onReposition, true)
    }
  }, [open, options, value])

  useEffect(() => {
    if (!open) return
    const option = menuRef.current?.querySelector(`[data-ss-index="${highlight}"]`)
    option?.scrollIntoView({ block: 'nearest' })
  }, [highlight, open])

  useEffect(() => {
    if (!open) {
      setQuery('')
      return
    }
    if (searchable) searchRef.current?.focus()
  }, [open, searchable])

  function choose(next: string) {
    onChange(next)
    setOpen(false)
    triggerRef.current?.focus()
  }

  function moveHighlight(delta: number) {
    setHighlight((current) => (shown.length === 0 ? 0 : (current + delta + shown.length) % shown.length))
  }

  function onSearchKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      moveHighlight(event.key === 'ArrowDown' ? 1 : -1)
    } else if (event.key === 'Enter') {
      event.preventDefault()
      const option = shown[highlight]
      if (option) choose(option.value)
    } else if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      setOpen(false)
      triggerRef.current?.focus()
    }
  }

  function onTriggerKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    if (disabled) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      event.stopPropagation()
      if (!open) {
        setOpen(true)
        return
      }
      moveHighlight(event.key === 'ArrowDown' ? 1 : -1)
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      event.stopPropagation()
      if (!open) {
        setOpen(true)
        return
      }
      const option = shown[highlight]
      if (option) choose(option.value)
    } else if (event.key === 'Escape') {
      if (open) {
        event.preventDefault()
        event.stopPropagation()
        setOpen(false)
      }
    } else if (event.key === 'Home' && open) {
      event.preventDefault()
      event.stopPropagation()
      setHighlight(0)
    } else if (event.key === 'End' && open) {
      event.preventDefault()
      event.stopPropagation()
      setHighlight(Math.max(0, shown.length - 1))
    }
  }

  const menu =
    open && menuBox && typeof document !== 'undefined'
      ? createPortal(
          <div
            ref={menuRef}
            className={`ss-menu${searchable ? ' ss-menu-searchable' : ''}`}
            role="listbox"
            id={listId}
            aria-label={ariaLabel}
            style={{ top: menuBox.top, left: menuBox.left, width: menuBox.width }}
          >
            {searchable ? (
              <div className="ss-search" role="presentation">
                <input
                  ref={searchRef}
                  type="search"
                  className="ss-search-input"
                  value={query}
                  placeholder={searchPlaceholder}
                  aria-label={`${ariaLabel}: search`}
                  aria-controls={listId}
                  onChange={(event) => {
                    setQuery(event.target.value)
                    setHighlight(0)
                  }}
                  onKeyDown={onSearchKeyDown}
                />
              </div>
            ) : null}
            {shown.length === 0 ? <div className="ss-empty" role="presentation">No matches</div> : null}
            {shown.map((option, index) => (
              <div key={option.value || `empty-${index}`} role="presentation">
                {option.group && option.group !== shown[index - 1]?.group ? (
                  <div className="ss-group" role="presentation">{option.group}</div>
                ) : null}
                <button
                  type="button"
                  role="option"
                  data-ss-index={index}
                  className={`ss-option${index === highlight ? ' on' : ''}${option.value === value ? ' selected' : ''}`}
                  aria-selected={option.value === value}
                  onMouseEnter={() => setHighlight(index)}
                  onClick={() => choose(option.value)}
                >
                  {option.label}
                </button>
              </div>
            ))}
          </div>,
          document.body,
        )
      : null

  return (
    <div className={size === 'sm' ? 'ss ss-sm' : 'ss'} ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className="ss-btn"
        aria-label={ariaLabel}
        title={title}
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-controls={open ? listId : undefined}
        disabled={disabled}
        onClick={() => {
          if (disabled) return
          setOpen((current) => !current)
        }}
        onKeyDown={onTriggerKeyDown}
      >
        <span className="ss-btn-label">{label}</span>
        <i className="ti ti-chevron-down" aria-hidden />
      </button>
      {menu}
    </div>
  )
}
