'use client'

import type { ReactNode } from 'react'
import { StyledSelect, type StyledSelectOption } from '../StyledSelect'
import type { AuditActorOption } from '@/lib/testlane/audit-client'
import {
  presetRange,
  type AuditArea,
  type AuditDatePreset,
  type AuditDateRange,
  type AuditScope,
} from './useAuditTrail'

/** Area chips; the codes map to entity types on the server (AUDIT_AREA_MAP), never here. */
export const AUDIT_AREA_CHIPS: { area: AuditArea | null; label: string }[] = [
  { area: null, label: 'All events' },
  { area: 'cases', label: 'Test Cases' },
  { area: 'runs', label: 'Test Runs' },
  { area: 'plans', label: 'Test Plans' },
  { area: 'users', label: 'Users' },
]

/** WI-26: the admin org Audit Trail's extra chip (org-level rows with no project). */
export const AUDIT_ORG_AREA_CHIP: { area: AuditArea; label: string } = { area: 'org', label: 'Organisation' }

export const AUDIT_DATE_PRESETS: { value: AuditDatePreset; label: string }[] = [
  { value: 'any', label: 'Any time' },
  { value: '24h', label: 'Last 24 hours' },
  { value: '7d', label: 'Last 7 days' },
  { value: '30d', label: 'Last 30 days' },
  { value: 'custom', label: 'Custom' },
]

/**
 * The Audit Trail's filter bar (NEW-12). The admin org Audit Trail (WI-26) leaves out
 * `onScope` (no scope chips), sets `orgArea` (the Organisation chip), passes `project`
 * (the Project picker) and `searchablePickers`; the project page passes none of these.
 * `onSignIns` shows the Sign-ins chip (the admin page and My history, where sign-ins are
 * hidden by default).
 */
export function AuditFilterBar({
  scope = 'project',
  onScope,
  myHistoryEnabled = false,
  area,
  onArea,
  actors,
  actorId,
  onActor,
  dateRange,
  onDateRange,
  total,
  totalCapped,
  trailing,
  orgArea = false,
  project,
  searchablePickers = false,
  signIns = false,
  onSignIns,
}: {
  scope?: AuditScope
  /** Omitted: no This project / My history chips. */
  onScope?: (scope: AuditScope) => void
  myHistoryEnabled?: boolean
  area: AuditArea | null
  onArea: (area: AuditArea | null) => void
  actors: AuditActorOption[]
  actorId: string
  onActor: (actorId: string) => void
  dateRange: AuditDateRange
  onDateRange: (range: AuditDateRange) => void
  /** WI-115: the list's total from page 1 (null: not known yet, or the count ran out of time). */
  total: number | null
  /** The total is the 10,000 cap. */
  totalCapped: boolean
  /** Right-hand slot (the Export CSV button). */
  trailing?: ReactNode
  /** Adds the Organisation area chip. */
  orgArea?: boolean
  /** A Project picker before the Actor picker; `value` '' is "Any project". */
  project?: { value: string; options: StyledSelectOption[]; onChange: (projectId: string) => void }
  /** Search box in the Project and Actor pickers, actors grouped Active / Deactivated. */
  searchablePickers?: boolean
  /** The Sign-ins chip's state; it shows only with `onSignIns`. */
  signIns?: boolean
  onSignIns?: (next: boolean) => void
}) {
  const actorOptions: StyledSelectOption[] = [
    { value: '', label: 'Any actor' },
    ...(searchablePickers
      ? [
          ...actors.filter((actor) => actor.isActive).map((actor) => ({ value: actor.id, label: actor.name, group: 'Active' })),
          ...actors
            .filter((actor) => !actor.isActive)
            .map((actor) => ({ value: actor.id, label: `${actor.name} (deactivated)`, group: 'Deactivated' })),
        ]
      : actors.map((actor) => ({ value: actor.id, label: actor.isActive ? actor.name : `${actor.name} (deactivated)` }))),
  ]
  const areaChips = orgArea ? [...AUDIT_AREA_CHIPS, AUDIT_ORG_AREA_CHIP] : AUDIT_AREA_CHIPS
  return (
    <div className="audit-filter-bar">
      <div className="audit-filter-row">
        {onScope ? (
          <>
            <button
              type="button"
              className={`chip${scope === 'project' ? ' on' : ''}`}
              aria-pressed={scope === 'project'}
              onClick={() => onScope('project')}
            >
              This project
            </button>
            <button
              type="button"
              className={`chip${scope === 'mine' ? ' on' : ''}`}
              aria-pressed={scope === 'mine'}
              onClick={() => myHistoryEnabled && onScope('mine')}
              disabled={!myHistoryEnabled}
            >
              My history
            </button>
            <span className="audit-filter-sep" aria-hidden="true" />
          </>
        ) : null}
        {areaChips.map((chip) => (
          <button
            key={chip.label}
            type="button"
            className={`chip${area === chip.area ? ' on' : ''}`}
            aria-pressed={area === chip.area}
            onClick={() => onArea(chip.area)}
          >
            {chip.label}
          </button>
        ))}
        {onSignIns ? (
          <>
            <span className="audit-filter-sep" aria-hidden="true" />
            <button
              type="button"
              className={`chip${signIns ? ' on' : ''}`}
              aria-pressed={signIns}
              title={signIns ? 'Sign-in and sign-out events are shown' : 'Sign-in and sign-out events are hidden'}
              onClick={() => onSignIns(!signIns)}
            >
              Sign-ins
            </button>
          </>
        ) : null}
        <span className="audit-count">
          {total === null ? 'Events' : `${total.toLocaleString('en-GB')}${totalCapped ? '+' : ''} event${total === 1 && !totalCapped ? '' : 's'}`}
        </span>
        {trailing}
      </div>
      <div className="audit-filter-row audit-filter-row-2">
        {project ? (
          <div className="audit-filter-field">
            <span className="audit-filter-label">Project</span>
            <StyledSelect
              value={project.value}
              options={project.options}
              onChange={project.onChange}
              ariaLabel="Project"
              searchable={searchablePickers}
              searchPlaceholder="Search projects…"
            />
          </div>
        ) : null}
        {scope === 'project' ? (
          <div className="audit-filter-field">
            <span className="audit-filter-label">Actor</span>
            <StyledSelect
              value={actorId}
              options={actorOptions}
              onChange={onActor}
              ariaLabel="Actor"
              searchable={searchablePickers}
              searchPlaceholder="Search actors…"
            />
          </div>
        ) : null}
        <div className="audit-filter-field">
          <span className="audit-filter-label">Date range</span>
          <StyledSelect
            value={dateRange.preset}
            options={AUDIT_DATE_PRESETS}
            onChange={(next) => onDateRange(presetRange(next as AuditDatePreset))}
            ariaLabel="Date range"
          />
        </div>
        {dateRange.preset === 'custom' ? (
          <div className="audit-date-range">
            <input
              type="date"
              className="inp"
              aria-label="From (UTC)"
              value={dateRange.fromDay ?? ''}
              max={dateRange.toDay || undefined}
              onChange={(e) => onDateRange({ ...dateRange, fromDay: e.target.value })}
            />
            <span className="audit-filter-label">to</span>
            <input
              type="date"
              className="inp"
              aria-label="To (UTC)"
              value={dateRange.toDay ?? ''}
              min={dateRange.fromDay || undefined}
              onChange={(e) => onDateRange({ ...dateRange, toDay: e.target.value })}
            />
            <span className="audit-filter-label">UTC</span>
          </div>
        ) : null}
      </div>
    </div>
  )
}
