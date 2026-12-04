'use client'

import Link from 'next/link'
import type { KeyboardEvent } from 'react'
import { UserNameDisplay } from '../UserNameDisplay'
import type { AuditTableRow } from '@/lib/testlane/audit-client'

/**
 * The Audit Trail table (NEW-12): When, Actor, Action, Entity type, Entity.
 * Plain text only. `showProject` (the admin org Audit Trail, WI-26) adds a
 * Project column before Entity.
 */
export function AuditTable({
  rows,
  selectedId,
  onSelect,
  emptyText,
  showProject = false,
}: {
  /** null while the first page loads. */
  rows: AuditTableRow[] | null
  selectedId: string | null
  onSelect: (row: AuditTableRow) => void
  emptyText: string
  /** Adds the Project column (the row's project key; blank for org rows). */
  showProject?: boolean
}) {
  const columnCount = showProject ? 6 : 5

  function onRowKey(event: KeyboardEvent<HTMLTableRowElement>, row: AuditTableRow) {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      onSelect(row)
    }
  }

  return (
    <div className="audit-table-wrap">
      <table className="tbl audit-tbl">
        <thead>
          <tr>
            <th scope="col" className="audit-col-when">When (UTC)</th>
            <th scope="col" className="audit-col-actor">Actor</th>
            <th scope="col" className="audit-col-action">Action</th>
            <th scope="col" className="audit-col-type">Entity type</th>
            {showProject ? <th scope="col" className="audit-col-project">Project</th> : null}
            <th scope="col">Entity</th>
          </tr>
        </thead>
        <tbody>
          {rows === null ? (
            <tr className="audit-tbl-msg">
              <td colSpan={columnCount} className="audit-empty">Loading the Audit Trail…</td>
            </tr>
          ) : rows.length === 0 ? (
            <tr className="audit-tbl-msg">
              <td colSpan={columnCount} className="audit-empty">{emptyText}</td>
            </tr>
          ) : (
            rows.map((row) => (
              <tr
                key={row.id}
                className={row.id === selectedId ? 'sel' : undefined}
                tabIndex={0}
                aria-selected={row.id === selectedId}
                data-audit-id={row.id}
                onClick={() => onSelect(row)}
                onKeyDown={(event) => onRowKey(event, row)}
              >
                <td className="tmono audit-col-when" title={row.whenTitle}>{row.when}</td>
                <td className="audit-col-actor">
                  {row.actor.system ? (
                    <span className="audit-system">System</span>
                  ) : (
                    <UserNameDisplay name={row.actor.name} inactive={row.actor.inactive} />
                  )}
                </td>
                <td className="audit-col-action" title={row.actionLabel}>{row.actionLabel}</td>
                <td className="audit-col-type">{row.entityTypeLabel}</td>
                {showProject ? <td className="tmono audit-col-project">{row.projectKey ?? ''}</td> : null}
                <td className="audit-col-entity" title={row.entityTitle ? `${row.entityRef} · ${row.entityTitle}` : row.entityRef}>
                  {row.entityHref ? (
                    <Link
                      href={row.entityHref}
                      className="audit-entity-ref"
                      onClick={(event) => event.stopPropagation()}
                    >
                      {row.entityRef}
                    </Link>
                  ) : (
                    <span className="audit-entity-ref audit-entity-ref-plain">{row.entityRef}</span>
                  )}
                  {row.entityTitle ? <span className="audit-entity-title">{row.entityTitle}</span> : null}
                </td>
              </tr>
            ))
          )}
        </tbody>
      </table>
    </div>
  )
}
