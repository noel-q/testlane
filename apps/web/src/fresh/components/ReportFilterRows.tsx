'use client'

import type { AdminCustomField } from '../data/demo-model'
import { MAX_FILTER_CONDITIONS, type ReportFilterCondition, type ReportFilterField } from '../data/report-options'

/**
 * WI-160: Testiny's report filter rows (field, equals / not equals, value; a bin per row and + to add one),
 * shared by the run and plan report dialogs. Conditions combine with AND on the server.
 */

export interface ReportFilterSources {
  /** Folder id and its full path ("Parent / Child"). */
  folders: { id: string; path: string }[]
  members: { userId: string; displayName: string }[]
  /** The project's custom fields; Multi-Select ones are never offered as a filter. */
  customFields: AdminCustomField[]
}

const RESULT_OPTIONS = [
  ['pass', 'Passed'],
  ['fail', 'Failed'],
  ['blocked', 'Blocked'],
  ['skip', 'Skipped'],
  ['not_run', 'Not run'],
] as const
const TYPE_OPTIONS = [
  ['functional', 'Functional'],
  ['smoke', 'Smoke'],
  ['regression', 'Regression'],
  ['integration', 'Integration'],
  ['security', 'Security'],
] as const
const PRIORITY_OPTIONS = [
  ['critical', 'Critical'],
  ['high', 'High'],
  ['medium', 'Medium'],
  ['low', 'Low'],
] as const
const AUTOMATION_OPTIONS = [
  ['manual', 'Manual'],
  ['automated', 'Automated'],
  ['semi_automated', 'Semi-automated'],
] as const

export function filterableCustomFields(fields: AdminCustomField[]): AdminCustomField[] {
  return fields.filter((f) => f.type !== 'Multi-Select')
}

export function reportFilterFieldOptions(sources: ReportFilterSources): { value: ReportFilterField; label: string }[] {
  return [
    { value: 'type', label: 'Type' },
    { value: 'priority', label: 'Priority' },
    { value: 'automationStatus', label: 'Automation status' },
    ...filterableCustomFields(sources.customFields).map((f) => ({
      value: `customField:${f.id}` as ReportFilterField,
      label: f.name,
    })),
    { value: 'folder', label: 'Folder' },
    { value: 'testedBy', label: 'Tested by' },
    { value: 'defectCount', label: 'Defect count' },
    { value: 'commentCount', label: 'Comment count' },
    { value: 'result', label: 'Result' },
  ]
}

/** A row is valid when it has a value (a count: a whole number from 0 to 9,999). */
export function isConditionValid(c: ReportFilterCondition): boolean {
  if (c.field === 'defectCount' || c.field === 'commentCount') return /^\d{1,4}$/.test(c.value)
  return c.value.trim() !== ''
}

function ValueInput({
  condition,
  sources,
  onChange,
  index,
}: {
  condition: ReportFilterCondition
  sources: ReportFilterSources
  onChange: (value: string) => void
  index: number
}) {
  const label = `Value for condition ${index + 1}`
  const select = (options: readonly (readonly [string, string])[]) => (
    <select className="crd-in" aria-label={label} value={condition.value} onChange={(e) => onChange(e.target.value)}>
      <option value="">Choose…</option>
      {options.map(([value, text]) => (
        <option key={value} value={value}>
          {text}
        </option>
      ))}
    </select>
  )
  switch (condition.field) {
    case 'result':
      return select(RESULT_OPTIONS)
    case 'type':
      return select(TYPE_OPTIONS)
    case 'priority':
      return select(PRIORITY_OPTIONS)
    case 'automationStatus':
      return select(AUTOMATION_OPTIONS)
    case 'folder':
      return select(sources.folders.map((f) => [f.id, f.path] as const))
    case 'testedBy':
      return select(sources.members.map((m) => [m.userId, m.displayName] as const))
    case 'defectCount':
    case 'commentCount':
      return (
        <input
          className="crd-in"
          aria-label={label}
          type="number"
          min={0}
          max={9999}
          step={1}
          value={condition.value}
          onChange={(e) => onChange(e.target.value)}
        />
      )
    default: {
      const id = condition.field.startsWith('customField:') ? condition.field.slice('customField:'.length) : ''
      const field = sources.customFields.find((f) => f.id === id)
      if (field?.type === 'Boolean') return select([['true', 'Yes'], ['false', 'No']] as const)
      if (field?.type === 'Text' && field.asDropdown && field.values?.length) {
        return select(field.values.map((v) => [v, v] as const))
      }
      const type =
        field?.type === 'Number (integer)' || field?.type === 'Number (float)'
          ? 'number'
          : field?.type === 'Date'
            ? 'date'
            : 'text'
      return (
        <input
          className="crd-in"
          aria-label={label}
          type={type}
          value={condition.value}
          onChange={(e) => onChange(e.target.value)}
        />
      )
    }
  }
}

export function ReportFilterRows({
  conditions,
  onChange,
  sources,
}: {
  conditions: ReportFilterCondition[]
  onChange: (next: ReportFilterCondition[]) => void
  sources: ReportFilterSources
}) {
  const fields = reportFilterFieldOptions(sources)
  const update = (i: number, patch: Partial<ReportFilterCondition>) =>
    onChange(conditions.map((c, j) => (j === i ? { ...c, ...patch } : c)))
  return (
    <div className="crd-rows">
      {conditions.map((c, i) => (
        <div key={i} className="crd-row">
          <select
            className="crd-in"
            aria-label={`Field for condition ${i + 1}`}
            value={c.field}
            onChange={(e) => update(i, { field: e.target.value as ReportFilterField, value: '' })}
          >
            {fields.map((f) => (
              <option key={f.value} value={f.value}>
                {f.label}
              </option>
            ))}
          </select>
          <select
            className="crd-in crd-op"
            aria-label={`Operator for condition ${i + 1}`}
            value={c.op}
            onChange={(e) => update(i, { op: e.target.value as 'eq' | 'ne' })}
          >
            <option value="eq">equals (=)</option>
            <option value="ne">not equals (!=)</option>
          </select>
          <ValueInput condition={c} sources={sources} index={i} onChange={(value) => update(i, { value })} />
          <button
            type="button"
            className="crd-icon"
            title="Remove condition"
            aria-label={`Remove condition ${i + 1}`}
            onClick={() => onChange(conditions.filter((_, j) => j !== i))}
          >
            <i className="ti ti-trash" aria-hidden />
          </button>
        </div>
      ))}
      <button
        type="button"
        className="btn btn-neutral btn-sm crd-add"
        disabled={conditions.length >= MAX_FILTER_CONDITIONS}
        title={conditions.length >= MAX_FILTER_CONDITIONS ? `At most ${MAX_FILTER_CONDITIONS} conditions` : 'Add condition'}
        aria-label="Add condition"
        onClick={() => onChange([...conditions, { field: 'result', op: 'eq', value: '' }])}
      >
        <i className="ti ti-plus" aria-hidden />
      </button>
    </div>
  )
}
