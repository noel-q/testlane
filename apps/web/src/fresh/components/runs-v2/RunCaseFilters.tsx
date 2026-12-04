'use client'

import { useState } from 'react'
import { EMPTY_RUN_FILTERS, type RunsV2Filters } from './types'

const quickTabs = [
  ['all', 'All'],
  ['not_run', 'Not run'],
  ['pass', 'Passed'],
  ['fail', 'Failed'],
  ['blocked', 'Blocked'],
  ['skip', 'Skipped'],
] as const

export function RunCaseFilters({
  filters,
  members,
  canAddCases,
  onAddCases,
  onChange,
}: {
  filters: RunsV2Filters
  members: Array<{ userId: string; displayName: string }>
  canAddCases: boolean
  onAddCases?: () => void
  onChange: (next: RunsV2Filters) => void
}) {
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const update = <K extends keyof RunsV2Filters>(key: K, value: RunsV2Filters[K]) =>
    onChange({ ...filters, [key]: value })
  const active = JSON.stringify(filters) !== JSON.stringify(EMPTY_RUN_FILTERS)

  return (
    <div className="rv2-filters">
      <div className="rv2-filter-row">
        {onAddCases ? (
          <button
            type="button"
            className="btn btn-p btn-sm"
            disabled={!canAddCases}
            onClick={onAddCases}
          >
            <i className="ti ti-plus" style={{ fontSize: 11 }} aria-hidden /> Add cases
          </button>
        ) : null}
        <div className="rv2-quick-tabs" role="tablist" aria-label="Result filters">
          {quickTabs.map(([value, label]) => (
            <button
              key={value}
              type="button"
              role="tab"
              className={`ftab${filters.quickStatus === value ? ' on' : ''}`}
              aria-selected={filters.quickStatus === value}
              onClick={() => update('quickStatus', value)}
            >
              {label}
            </button>
          ))}
        </div>
        <span className="rv2-filter-spacer" />
        <label className="rv2-case-search">
          <i className="ti ti-search" aria-hidden />
          <input
            value={filters.q}
            onChange={(event) => update('q', event.target.value)}
            placeholder="Search cases…"
          />
        </label>
        <button
          type="button"
          className={`run-filter-btn${advancedOpen || active ? ' active' : ''}`}
          aria-expanded={advancedOpen}
          onClick={() => setAdvancedOpen((value) => !value)}
        >
          <i className="ti ti-filter" aria-hidden />
          Filter
          {active ? <span className="run-filter-dot" /> : null}
        </button>
      </div>
      {advancedOpen ? (
        <div className="rv2-advanced">
          <label>Result
            <select value={filters.result} onChange={(event) => update('result', event.target.value as RunsV2Filters['result'])}>
              <option value="">Any result</option>
              {quickTabs.slice(1).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
          <label>Assigned To
            <select value={filters.assignedTo} onChange={(event) => update('assignedTo', event.target.value)}>
              <option value="">Anyone</option>
              <option value="__unassigned__">Unassigned</option>
              {members.map((member) => <option key={member.userId} value={member.userId}>{member.displayName}</option>)}
              {filters.assignedTo && filters.assignedTo !== '__unassigned__' && !members.some((member) => member.userId === filters.assignedTo) ? (
                <option value={filters.assignedTo}>Unavailable member ({filters.assignedTo})</option>
              ) : null}
            </select>
          </label>
          <label>Priority
            <select value={filters.priority} onChange={(event) => update('priority', event.target.value as RunsV2Filters['priority'])}>
              <option value="">Any priority</option>
              {['critical', 'high', 'medium', 'low'].map((value) => <option key={value} value={value}>{value}</option>)}
            </select>
          </label>
          <label>Type
            <select value={filters.type} onChange={(event) => update('type', event.target.value as RunsV2Filters['type'])}>
              <option value="">Any type</option>
              {['functional', 'smoke', 'regression', 'integration', 'security'].map((value) => <option key={value} value={value}>{value}</option>)}
            </select>
          </label>
          <button type="button" className="btn btn-sm" disabled={!active} onClick={() => onChange(EMPTY_RUN_FILTERS)}>Clear</button>
        </div>
      ) : null}
    </div>
  )
}
