'use client'

import Link from 'next/link'
import { useEffect, useMemo, useRef, useState } from 'react'
import { SidePanel } from '../SidePanel'
import { UserNameDisplay } from '../UserNameDisplay'
import { formatAuditTimestamp, formatAuditTimestampTitle } from '../../data/format-timestamp'
import {
  fetchOrgAuditLog,
  fetchRealAuditLog,
  realAuditEntryToRow,
  resultStatusLabel,
  type AuditRenderOptions,
  type AuditTableRow,
  type RealAuditEntry,
} from '@/lib/testlane/audit-client'
import { TestlaneApiError } from '@/lib/testlane/project-client'

const TRAIL_PAGE_SIZE = 200

export interface AuditTrailEntity {
  type: string
  id: string
  /** The project whose trail to fetch; null (an org-level row) shows the single event only, unless `orgTrail`. */
  projectId: string | null
}

/** A project row's trail comes from its project; an org row's from the admin route when `orgTrail`; else none. */
function fetchTrailPage(
  entityType: string | null,
  entityId: string | null,
  projectId: string | null,
  orgTrail: boolean,
  includeSignIns: boolean,
  before?: string,
  beforeId?: string,
): Promise<RealAuditEntry[]> | null {
  if (!entityType || !entityId) return null
  if (projectId) return fetchRealAuditLog(projectId, TRAIL_PAGE_SIZE, before, beforeId, { entityType, entityId }).then((page) => page.entries)
  // The admin route leaves sign-ins out unless asked; an org trail follows the page's Sign-ins chip.
  if (orgTrail) {
    return fetchOrgAuditLog(TRAIL_PAGE_SIZE, before, beforeId, { entityType, entityId, includeSignIns: includeSignIns || undefined }).then((page) => page.entries)
  }
  return null
}

/** The writers that record oldValue since NEW-12; their rows without one are older entries. */
const OLD_VALUE_SINCE_NEW12 = new Set(['case.updated', 'plan.updated', 'project.updated', 'requirement.updated', 'defect.updated'])

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Role names by role definition id, for `roleDefinitionId` values (WI-26); an unknown id shows as is. */
export type AuditRoleNames = Record<string, string>

/** One value as text: dates as absolute UTC, objects and arrays as compact JSON, role ids as role names. */
function AuditValue({ field, value, action, roleNames }: { field: string; value: unknown; action: string; roleNames?: AuditRoleNames }) {
  if (value === null || value === undefined || value === '') return <span className="audit-diff-empty">—</span>
  if (typeof value === 'string') {
    if (field === 'roleDefinitionId' && roleNames?.[value]) return <span title={value}>{roleNames[value]}</span>
    if ((action === 'result.updated' || action === 'step_result.updated') && field === 'status') {
      return <>{resultStatusLabel(value) ?? value}</>
    }
    if ((/(At|Date)$/.test(field) || ISO_RE.test(value)) && !Number.isNaN(Date.parse(value))) {
      return <span title={formatAuditTimestampTitle(value)}>{formatAuditTimestamp(value)}</span>
    }
    return <>{value}</>
  }
  if (typeof value === 'number' || typeof value === 'boolean') return <>{String(value)}</>
  return <code className="audit-value-code">{JSON.stringify(value)}</code>
}

/** Field / Old / New over the union of keys, changed keys first and marked. */
export function AuditDiff({ entry, roleNames }: { entry: RealAuditEntry; roleNames?: AuditRoleNames }) {
  const { oldValue, newValue, action } = entry
  if (isRecord(oldValue) && isRecord(newValue)) {
    const keys = [...new Set([...Object.keys(newValue), ...Object.keys(oldValue)])]
    const changed = (k: string) => JSON.stringify(oldValue[k]) !== JSON.stringify(newValue[k])
    const ordered = [...keys.filter(changed), ...keys.filter((k) => !changed(k))]
    return (
      <table className="audit-diff">
        <thead>
          <tr>
            <th scope="col">Field</th>
            <th scope="col">Old</th>
            <th scope="col">New</th>
          </tr>
        </thead>
        <tbody>
          {ordered.map((k) => (
            <tr key={k} className={changed(k) ? 'changed' : undefined} data-field={k}>
              <td>{k}{changed(k) ? <span className="sr-only"> (changed)</span> : null}</td>
              <td><AuditValue field={k} value={oldValue[k]} action={action} roleNames={roleNames} /></td>
              <td><AuditValue field={k} value={newValue[k]} action={action} roleNames={roleNames} /></td>
            </tr>
          ))}
        </tbody>
      </table>
    )
  }
  const only = isRecord(newValue) ? newValue : isRecord(oldValue) ? oldValue : null
  const heading = isRecord(newValue) ? 'New value' : 'Old value'
  return (
    <div>
      {only ? (
        <table className="audit-diff">
          <thead>
            <tr>
              <th scope="col">Field</th>
              <th scope="col">{heading}</th>
            </tr>
          </thead>
          <tbody>
            {Object.keys(only).map((k) => (
              <tr key={k} data-field={k}>
                <td>{k}</td>
                <td><AuditValue field={k} value={only[k]} action={action} roleNames={roleNames} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : newValue !== null && newValue !== undefined ? (
        <div>
          <span className="audit-diff-empty">New value: </span>
          <AuditValue field="value" value={newValue} action={action} />
        </div>
      ) : (
        <div className="audit-diff-empty">No values recorded.</div>
      )}
      {oldValue == null && OLD_VALUE_SINCE_NEW12.has(action) ? (
        <div className="audit-diff-hint">Older entry: only the new value was recorded.</div>
      ) : null}
    </div>
  )
}

function TrailEvent({
  row,
  highlighted,
  expanded,
  onToggle,
  roleNames,
}: {
  row: AuditTableRow
  highlighted: boolean
  expanded: boolean
  onToggle: () => void
  roleNames?: AuditRoleNames
}) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (highlighted) ref.current?.scrollIntoView({ block: 'center' })
  }, [highlighted])
  return (
    <div ref={ref} className={`audit-trail-ev${highlighted ? ' sel' : ''}`} data-audit-id={row.id}>
      <button type="button" className="audit-trail-ev-hd" aria-expanded={expanded} onClick={onToggle}>
        <i className={`ti ${expanded ? 'ti-chevron-down' : 'ti-chevron-right'}`} aria-hidden />
        <span className="audit-trail-ev-when" title={row.whenTitle}>{row.when}</span>
        <span className="audit-trail-ev-actor">
          {row.actor.system ? 'System' : <UserNameDisplay name={row.actor.name} inactive={row.actor.inactive} />}
        </span>
        <span className="audit-trail-ev-action">{row.actionLabel}</span>
      </button>
      {expanded ? (
        <div className="audit-trail-ev-body">
          <AuditDiff entry={row.raw} roleNames={roleNames} />
          {row.raw.metadata !== null && row.raw.metadata !== undefined ? (
            <details className="audit-details">
              <summary>Details</summary>
              <code className="audit-value-code">{JSON.stringify(row.raw.metadata)}</code>
            </details>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

/**
 * The selected entity's full Audit Trail (NEW-12), newest first, the clicked
 * event highlighted and expanded with old → new. Only the selected entity is
 * fetched (never on hover). On the admin org Audit Trail (WI-26) `orgTrail`
 * loads an org-level row's full trail from the admin route, and
 * `renderOptionsFor` labels each row for its own project.
 */
export function AuditTrailPanel({
  entity,
  highlightId,
  clickedEntry,
  renderOptions,
  maximized,
  onToggleMaximize,
  onClose,
  orgTrail = false,
  renderOptionsFor,
  includeSignIns = false,
  roleNames,
}: {
  entity: AuditTrailEntity | null
  highlightId: string | null
  /** The clicked row, shown alone when the trail can't be fetched (403, org-level). */
  clickedEntry: RealAuditEntry | null
  /** Labels and links for the entity's project; undefined for another project's row. */
  renderOptions?: AuditRenderOptions
  maximized: boolean
  onToggleMaximize: () => void
  onClose: () => void
  /** A row with no project loads its trail from `GET /api/admin/audit` (org admins only). */
  orgTrail?: boolean
  /** Per-row labels and links, for trails whose rows come from different projects; wins over `renderOptions`. */
  renderOptionsFor?: (entry: RealAuditEntry) => AuditRenderOptions | undefined
  /** With `orgTrail`: include sign-in events in an org row's trail (the page's Sign-ins chip). */
  includeSignIns?: boolean
  /** Role names for `roleDefinitionId` values in old → new; without it the id shows. */
  roleNames?: AuditRoleNames
}) {
  const [entries, setEntries] = useState<RealAuditEntry[] | null>(null)
  const [hasMore, setHasMore] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [denied, setDenied] = useState(false)
  const [failed, setFailed] = useState(false)
  const [expanded, setExpanded] = useState<Set<string>>(new Set())

  const entityType = entity?.type ?? null
  const entityId = entity?.id ?? null
  const projectId = entity?.projectId ?? null
  const fromOrg = !projectId && orgTrail

  useEffect(() => {
    setEntries(null)
    setHasMore(false)
    setDenied(false)
    setFailed(false)
    const first = fetchTrailPage(entityType, entityId, projectId, orgTrail, includeSignIns)
    if (!first) return
    let cancelled = false
    first
      .then((list) => {
        if (cancelled) return
        setEntries(list)
        setHasMore(list.length === TRAIL_PAGE_SIZE)
      })
      .catch((err) => {
        if (cancelled) return
        console.error('[testlane] Failed to load the entity trail:', err)
        if (err instanceof TestlaneApiError && err.code === 'INSUFFICIENT_PERMISSIONS') setDenied(true)
        else setFailed(true)
      })
    return () => {
      cancelled = true
    }
  }, [entityType, entityId, projectId, orgTrail, includeSignIns])

  function loadOlder() {
    if (!entries || entries.length === 0 || loadingMore) return
    const oldest = entries[entries.length - 1]!
    const older = fetchTrailPage(entityType, entityId, projectId, orgTrail, includeSignIns, oldest.createdAt, oldest.id)
    if (!older) return
    setLoadingMore(true)
    older
      .then((list) => {
        setEntries((prev) => {
          const seen = new Set((prev ?? []).map((e) => e.id))
          return [...(prev ?? []), ...list.filter((e) => !seen.has(e.id))]
        })
        setHasMore(list.length === TRAIL_PAGE_SIZE)
      })
      .catch((err) => console.error('[testlane] Failed to load older trail events:', err))
      .finally(() => setLoadingMore(false))
  }

  const showSingle = !!entity && ((!projectId && !fromOrg) || denied)
  const rows = useMemo(() => {
    const source: RealAuditEntry[] | null = showSingle ? (clickedEntry ? [clickedEntry] : []) : entries
    return source
      ? source.map((entry) => realAuditEntryToRow(entry, renderOptionsFor ? renderOptionsFor(entry) : renderOptions))
      : null
  }, [showSingle, clickedEntry, entries, renderOptions, renderOptionsFor])
  // With no clicked event (opened from the URL), the newest event is the one shown open.
  const effectiveHighlight = highlightId ?? rows?.[0]?.id ?? null

  // The highlighted event starts expanded; a new selection resets the rest.
  useEffect(() => {
    setExpanded(new Set(effectiveHighlight ? [effectiveHighlight] : []))
  }, [effectiveHighlight, entityType, entityId])

  const head = rows?.find((r) => r.id === effectiveHighlight) ?? rows?.[0] ?? null
  const label = renderOptions?.labelsByEntity?.[entityType ?? '']?.[entityId ?? '']
  const memberName =
    entityType === 'project_member' && head && typeof (head.raw.metadata as Record<string, unknown> | null)?.userName === 'string'
      ? ((head.raw.metadata as Record<string, unknown>).userName as string)
      : null
  const ref = head?.entityRef ?? label?.ref ?? ''
  const typeLabel = head?.entityTypeLabel ?? (entityType ? entityType.replace(/_/g, ' ') : '')
  const title = memberName ?? label?.title ?? head?.entityTitle ?? (ref || 'Audit Trail')
  const href = head?.entityHref ?? label?.href ?? null
  const eyebrow = entityType === 'project_member' ? (
    'Member'
  ) : (
    <>
      {typeLabel}
      {ref ? ' · ' : ''}
      {ref ? (href ? <Link href={href}>{ref}</Link> : ref) : null}
    </>
  )

  return (
    <SidePanel
      open={!!entity}
      maximized={maximized}
      onToggleMaximize={onToggleMaximize}
      onClose={onClose}
      eyebrow={eyebrow}
      title={title}
      ariaLabel="Audit Trail of the selected item"
    >
      {denied ? <div className="audit-panel-state">You can&apos;t view this project&apos;s Audit Trail.</div> : null}
      {entity && !projectId && !fromOrg ? (
        <div className="audit-panel-state">An organisation-level event: it has no project trail.</div>
      ) : null}
      {failed ? <div className="audit-panel-state">The trail couldn&apos;t be loaded. Try again.</div> : null}
      {rows === null && !failed ? <div className="audit-panel-state">Loading the trail…</div> : null}
      {rows && rows.length === 0 && !failed ? <div className="audit-panel-state">No events for this item.</div> : null}
      {rows?.map((row) => (
        <TrailEvent
          key={row.id}
          row={row}
          highlighted={row.id === effectiveHighlight}
          expanded={expanded.has(row.id)}
          roleNames={roleNames}
          onToggle={() =>
            setExpanded((prev) => {
              const next = new Set(prev)
              if (next.has(row.id)) next.delete(row.id)
              else next.add(row.id)
              return next
            })
          }
        />
      ))}
      {!showSingle && hasMore ? (
        <div className="audit-trail-more">
          <button type="button" className="btn btn-neutral" onClick={loadOlder} disabled={loadingMore}>
            {loadingMore ? 'Loading…' : 'Load older'}
          </button>
        </div>
      ) : null}
    </SidePanel>
  )
}
