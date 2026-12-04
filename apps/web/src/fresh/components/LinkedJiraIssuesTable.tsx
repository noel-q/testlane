'use client'

import Link from 'next/link'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { Defect, Requirement } from '../data/demo-model'
import { formatRelativeTime } from '../data/demo-model'
import { useUiPreferences } from '../hooks/useUiPreferences'
import { useSessionUser } from '@/lib/testlane/user-directory'
import { jiraTypeIconMeta } from '../lib/jira-display'

export const REQUIREMENTS_READONLY_DURING_EXECUTION_HINT = 'View-only — manage requirements on the test case.'
export const REQUIREMENTS_READONLY_DURING_EXECUTION_EMPTY = 'Link requirements to this test case from the Test Cases module. Requirements appear here read-only during execution.'

export interface LinkedJiraIssueRow {
  id: string
  key: string
  summary: string
  status?: string | null
  issueType?: string | null
  /** WI-154: Jira's issue type hierarchy level (−1 sub-task, 1+ epic); null when not loaded yet. */
  issueTypeLevel?: number | null
  priority?: string | null
  assignee?: string | null
  jiraUrl?: string | null
  testlaneHref?: string | null
  linkedAt?: string | null
  linkedBy?: string | null
  linkedTo?: { label: string; href: string } | null
  /** Source labels such as "Linked" or "From RUN-0004" (NEW-17). */
  sourceLabels?: string[]
  /** When false, hide Unlink even if the table has onUnlink. */
  canUnlink?: boolean
}

const COLUMN_DEFS = [
  { id: 'key', label: 'Key', width: 78, locked: true },
  { id: 'type', label: 'Type', width: 36, locked: false },
  { id: 'summary', label: 'Summary', width: 140, locked: false },
  { id: 'status', label: 'Status', width: 72, locked: false },
  { id: 'priority', label: 'Priority', width: 68, locked: false },
  { id: 'assignee', label: 'Assignee', width: 88, locked: false },
  { id: 'linkedAt', label: 'Linked at', width: 72, locked: false },
  { id: 'linkedBy', label: 'Linked by', width: 88, locked: false },
] as const

type ColumnId = (typeof COLUMN_DEFS)[number]['id']

/** The type icon: by Jira's hierarchy level, then the type name (WI-154, `jiraTypeIconMeta`); the tooltip is the name. */
export function JiraIssueTypeIcon({ issueType, level }: { issueType?: string | null; level?: number | null }) {
  if (!issueType?.trim()) return <span className="jira-type">—</span>
  const meta = jiraTypeIconMeta(issueType, level)
  return (
    <span className="jira-type" title={meta.label}>
      <i className={`ti ${meta.icon}`} style={{ color: meta.color }} aria-hidden />
      <span className="sr-only">{meta.label}</span>
    </span>
  )
}

export function requirementToLinkedRow(
  req: Requirement,
  projectKey: string,
  extras?: { linkedBy?: string | null },
): LinkedJiraIssueRow {
  return {
    id: req.id,
    key: req.externalKey ?? req.requirementKey,
    summary: req.externalSummary ?? req.title,
    status: req.externalStatus ?? req.status,
    issueType: req.externalType ?? null,
    issueTypeLevel: req.externalTypeLevel ?? null,
    priority: req.externalPriority,
    assignee: req.externalAssignee,
    jiraUrl: req.externalUrl,
    testlaneHref: `/${projectKey}/requirements?id=${encodeURIComponent(req.id)}`,
    linkedAt: req.createdAt,
    linkedBy: extras?.linkedBy ?? null,
  }
}

export function defectToLinkedRow(
  defect: Defect,
  projectKey: string,
  extras?: { linkedBy?: string | null; linkedAt?: string | null },
): LinkedJiraIssueRow {
  return {
    id: defect.id,
    key: defect.externalKey ?? defect.defectKey,
    summary: defect.externalSummary ?? defect.title,
    status: defect.externalStatus ?? defect.status,
    issueType: defect.externalType ?? null,
    issueTypeLevel: defect.externalTypeLevel ?? null,
    priority: defect.externalPriority ?? defect.severity,
    assignee: defect.externalAssignee,
    jiraUrl: defect.externalUrl,
    testlaneHref: `/${projectKey}/defects?id=${encodeURIComponent(defect.id)}`,
    linkedAt: extras?.linkedAt ?? defect.createdAt,
    linkedBy: extras?.linkedBy ?? null,
  }
}

export function LinkedJiraIssuesTable({
  rows,
  empty,
  catalogHref,
  catalogLabel,
  onUnlink,
  unlinkLabel = 'Unlink',
  userId,
  showLinkedTo = false,
  rowMenuAlwaysVisible = false,
}: {
  rows: LinkedJiraIssueRow[]
  empty: ReactNode
  catalogHref?: string
  catalogLabel?: string
  onUnlink?: (id: string) => void
  unlinkLabel?: string
  userId?: string | null
  showLinkedTo?: boolean
  /** N-BUG-64: show each row's ⋯ without hover, so keyboard and touch users reach View and Unlink (the case panel). */
  rowMenuAlwaysVisible?: boolean
}) {
  // BUG-330: callers pass the signed-in user; without one (the run summary) it is still the signed-in user, never `anonymous`.
  const sessionUserId = useSessionUser()?.id
  const { prefs, update } = useUiPreferences(userId ?? sessionUserId)
  const visible = prefs.linkedIssueColumns
  const columns = useMemo(
    () => [
      ...COLUMN_DEFS.filter((col) => col.locked || visible[col.id] !== false),
      ...(showLinkedTo ? [{ id: 'linkedTo' as const, label: 'Linked to', width: 88, locked: false }] : []),
    ],
    [visible, showLinkedTo],
  )
  const [widths, setWidths] = useState<Record<string, number>>(() =>
    Object.fromEntries([
      ...COLUMN_DEFS.map((c) => [c.id, c.width] as const),
      ['linkedTo', 88] as const,
    ]),
  )
  const drag = useRef<{ id: string; startX: number; startW: number } | null>(null)
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null)
  const [colMenu, setColMenu] = useState<{ x: number; y: number } | null>(null)
  const wrapRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    function onDoc(e: MouseEvent) {
      if (!wrapRef.current?.contains(e.target as Node)) {
        setMenu(null)
        setColMenu(null)
      }
    }
    document.addEventListener('mousedown', onDoc)
    return () => document.removeEventListener('mousedown', onDoc)
  }, [])

  function startResize(id: string, event: React.MouseEvent) {
    event.preventDefault()
    drag.current = { id, startX: event.clientX, startW: widths[id] ?? 80 }
    function onMove(ev: MouseEvent) {
      if (!drag.current) return
      const next = Math.max(36, drag.current.startW + (ev.clientX - drag.current.startX))
      setWidths((prev) => ({ ...prev, [drag.current!.id]: next }))
    }
    function onUp() {
      drag.current = null
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  function toggleColumn(id: ColumnId) {
    if (id === 'key') return
    update({ linkedIssueColumns: { ...visible, [id]: visible[id] === false } })
  }

  function cell(row: LinkedJiraIssueRow, id: ColumnId | 'linkedTo') {
    const jiraLink = (label: string) =>
      row.jiraUrl ? (
        <a href={row.jiraUrl} target="_blank" rel="noreferrer">
          {label}
        </a>
      ) : (
        label
      )
    if (id === 'key') {
      return (
        <span>
          {jiraLink(row.key)}
          {row.sourceLabels && row.sourceLabels.length > 0 ? (
            <span style={{ display: 'block', fontSize: 10, color: 'var(--text3)', fontFamily: 'var(--sans, inherit)', fontWeight: 500 }}>
              {row.sourceLabels.join(' · ')}
            </span>
          ) : null}
        </span>
      )
    }
    if (id === 'type') return <JiraIssueTypeIcon issueType={row.issueType} level={row.issueTypeLevel} />
    if (id === 'summary') return jiraLink(row.summary)
    if (id === 'status') return row.status || '—'
    if (id === 'priority') return row.priority || '—'
    if (id === 'assignee') return row.assignee || '—'
    if (id === 'linkedAt') return row.linkedAt ? formatRelativeTime(row.linkedAt) : '—'
    if (id === 'linkedBy') return row.linkedBy || '—'
    if (id === 'linkedTo') {
      return row.linkedTo ? (
        <Link href={row.linkedTo.href} className="mono-muted">
          {row.linkedTo.label}
        </Link>
      ) : '—'
    }
    return '—'
  }

  return (
    <div className={`linked-jira-wrap${rowMenuAlwaysVisible ? ' linked-jira-wrap--menu-visible' : ''}`} ref={wrapRef}>
      {catalogHref ? (
        <div className="linked-jira-toolbar">
          <Link className="linked-jira-all" href={catalogHref}>
            {catalogLabel ?? 'View all'}
          </Link>
        </div>
      ) : null}
      {rows.length === 0 ? (
        <div className="linked-jira-empty">{empty}</div>
      ) : (
        <div className="linked-jira-scroll">
          <table className="tbl linked-jira-tbl">
            <thead>
              <tr>
                {columns.map((col) => (
                  <th key={col.id} style={{ width: widths[col.id], minWidth: col.id === 'type' ? 32 : 48 }}>
                    <span>{col.id === 'type' ? '' : col.label}</span>
                    <button
                      type="button"
                      className="tbl-col-resizer"
                      aria-label={`Resize ${col.label}`}
                      onMouseDown={(event) => startResize(col.id, event)}
                    />
                  </th>
                ))}
                <th className="linked-jira-act-col">
                  <button
                    type="button"
                    className="linked-jira-gear"
                    title="Columns"
                    aria-label="Configure columns"
                    onClick={(e) => {
                      const rect = e.currentTarget.getBoundingClientRect()
                      setMenu(null)
                      setColMenu(colMenu ? null : { x: rect.right, y: rect.bottom + 4 })
                    }}
                  >
                    <i className="ti ti-settings" />
                  </button>
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.id}>
                  {columns.map((col) => (
                    <td
                      key={col.id}
                      className={
                        col.id === 'key'
                          ? 'mono-muted'
                          : col.id === 'summary'
                            ? 'title-cell'
                            : col.id === 'type'
                              ? 'linked-jira-type-cell'
                              : undefined
                      }
                    >
                      {cell(row, col.id)}
                    </td>
                  ))}
                  <td className="row-actions-cell" onClick={(e) => e.stopPropagation()}>
                    {row.testlaneHref || onUnlink ? (
                      <button
                        type="button"
                        className="row-ctx-btn"
                        title="More options"
                        aria-label={`Actions for ${row.key}`}
                        onClick={(e) => {
                          e.stopPropagation()
                          const rect = e.currentTarget.getBoundingClientRect()
                          setColMenu(null)
                          setMenu(menu?.id === row.id ? null : { id: row.id, x: rect.right, y: rect.bottom + 4 })
                        }}
                      >
                        <i className="ti ti-dots" style={{ fontSize: 13 }} />
                      </button>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {colMenu ? (
        <div
          className="ctx-menu linked-jira-col-menu"
          style={{ position: 'fixed', top: colMenu.y, left: colMenu.x - 180, zIndex: 1000, width: 180 }}
        >
          {COLUMN_DEFS.map((col) => (
            <label key={col.id} className="ctx-item linked-jira-col-item">
              <input
                type="checkbox"
                checked={col.locked || visible[col.id] !== false}
                disabled={col.locked}
                onChange={() => toggleColumn(col.id)}
              />
              {col.label}
            </label>
          ))}
        </div>
      ) : null}
      {menu ? (
        <div
          className="ctx-menu"
          style={{ position: 'fixed', top: menu.y, left: menu.x - 160, zIndex: 1000, width: 160 }}
        >
          {(() => {
            const row = rows.find((r) => r.id === menu.id)
            if (!row) return null
            return (
              <>
                {row.testlaneHref ? (
                  <Link className="ctx-item" href={row.testlaneHref} onClick={() => setMenu(null)}>
                    <i className="ti ti-eye" /> View
                  </Link>
                ) : null}
                {onUnlink && row.canUnlink !== false ? (
                  <button
                    type="button"
                    className="ctx-item ctx-item-danger"
                    onClick={() => {
                      onUnlink(row.id)
                      setMenu(null)
                    }}
                  >
                    <i className="ti ti-unlink" /> {unlinkLabel}
                  </button>
                ) : null}
              </>
            )
          })()}
        </div>
      ) : null}
    </div>
  )
}
