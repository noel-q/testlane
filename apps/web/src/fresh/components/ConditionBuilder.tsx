'use client'

import { useEffect, useId, useRef, useState } from 'react'
import type { FilterCondition, FilterGroupSet, FilterOperator } from '../data/filter-model'
import type { FilterFieldDef } from '../data/filter-registry'

export const OPERATOR_LABELS: Record<FilterOperator, string> = {
  equals: 'equals',
  not_equals: 'not equals',
  contains: 'contains',
  not_contains: 'not contains',
  has_any: 'has any',
  has_none: 'has none',
}

export type FilterValueChoice = { value: string; label: string }

export interface ConditionBuilderProps {
  fields: FilterFieldDef[]
  groupSet: FilterGroupSet
  onChange: (next: FilterGroupSet) => void
  /**
   * `false` — single AND-group, no add/delete group, no OR joiner.
   * Plans persists a flat QueryCondition[] and must stay byte-identical.
   */
  groups?: boolean
  getValueChoices: (field: FilterFieldDef) => FilterValueChoice[]
  datalistPrefix?: string
  /** Field id used for a newly added condition. Defaults to the first registry field. */
  defaultFieldId?: string
}

function pickDefaultField(fields: FilterFieldDef[], defaultFieldId?: string): FilterFieldDef | undefined {
  return (defaultFieldId ? fields.find((f) => f.id === defaultFieldId) : undefined) ?? fields[0]
}

function defaultCondition(
  fields: FilterFieldDef[],
  getValueChoices: ConditionBuilderProps['getValueChoices'],
  defaultFieldId?: string,
): FilterCondition {
  const field = pickDefaultField(fields, defaultFieldId)
  const operator = field?.operators[0] ?? 'equals'
  const choices = field ? getValueChoices(field) : []
  const value = field && field.valueSource.kind !== 'none' && field.type !== 'multiEnum' ? (choices[0]?.value ?? '') : ''
  return { field: field?.id ?? 'title', operator, value }
}

function replaceCondition(
  groupSet: FilterGroupSet,
  groupIndex: number,
  condIndex: number,
  patch: Partial<FilterCondition>,
): FilterGroupSet {
  return {
    groups: groupSet.groups.map((g, gi) =>
      gi !== groupIndex
        ? g
        : {
            conditions: g.conditions.map((c, ci) => (ci !== condIndex ? c : { ...c, ...patch })),
          },
    ),
  }
}

function MultiSelectDropdown({
  ariaLabel,
  choices,
  value,
  onChange,
}: {
  ariaLabel: string
  choices: FilterValueChoice[]
  value: string
  onChange: (next: string) => void
}) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const selected = new Set(parseStoredMulti(value))

  useEffect(() => {
    if (!open) return
    function handleClick(e: MouseEvent) {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', handleClick)
    return () => document.removeEventListener('mousedown', handleClick)
  }, [open])

  const allSelected = choices.length > 0 && choices.every((c) => selected.has(c.value))
  const label =
    selected.size === 0
      ? 'Select…'
      : selected.size === 1
        ? (choices.find((c) => c.value === [...selected][0])?.label ?? [...selected][0])
        : `${selected.size} selected`

  function toggle(option: string) {
    const next = new Set(selected)
    if (next.has(option)) next.delete(option)
    else next.add(option)
    onChange(storeMulti([...next]))
  }

  function toggleAll() {
    onChange(allSelected ? storeMulti([]) : storeMulti(choices.map((c) => c.value)))
  }

  return (
    <div className="cb-ms" ref={rootRef}>
      <button
        type="button"
        className="cb-ms-btn"
        aria-label={ariaLabel}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        {label}
      </button>
      {open ? (
        <div className="cb-ms-menu" role="listbox" aria-multiselectable>
          <label className="cb-ms-row">
            <input type="checkbox" checked={allSelected} onChange={toggleAll} />
            Select all
          </label>
          {choices.map((choice) => (
            <label key={choice.value} className="cb-ms-row">
              <input
                type="checkbox"
                checked={selected.has(choice.value)}
                onChange={() => toggle(choice.value)}
              />
              {choice.label}
            </label>
          ))}
        </div>
      ) : null}
    </div>
  )
}

function parseStoredMulti(value: string): string[] {
  const trimmed = value.trim()
  if (!trimmed) return []
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (Array.isArray(parsed)) return parsed.map((v) => String(v))
    } catch {
      return [trimmed]
    }
  }
  return [trimmed]
}

function storeMulti(values: string[]): string {
  if (values.length === 0) return ''
  if (values.length === 1) return values[0]
  return JSON.stringify(values)
}

function ValueWidget({
  field,
  cond,
  indexLabel,
  choices,
  datalistId,
  onChange,
}: {
  field: FilterFieldDef
  cond: FilterCondition
  indexLabel: string
  choices: FilterValueChoice[]
  datalistId: string
  onChange: (value: string) => void
}) {
  const aria = `${indexLabel} value`

  if (field.type === 'multiEnum' && field.valueSource.kind === 'customField') {
    return <MultiSelectDropdown ariaLabel={aria} choices={choices} value={cond.value} onChange={onChange} />
  }

  if (field.type === 'multiEnum') {
    return (
      <>
        <input
          type="text"
          list={datalistId}
          aria-label={aria}
          placeholder="Select or enter a tag…"
          value={cond.value}
          onChange={(e) => onChange(e.target.value)}
        />
        <datalist id={datalistId}>
          {choices.map((choice) => (
            <option key={choice.value} value={choice.value} />
          ))}
        </datalist>
      </>
    )
  }

  if (field.valueSource.kind === 'none' && field.type === 'text') {
    return (
      <input
        type="text"
        aria-label={aria}
        placeholder="Value…"
        value={cond.value}
        onChange={(e) => onChange(e.target.value)}
      />
    )
  }

  if (field.type === 'user' && choices.length === 0) {
    return (
      <input
        type="text"
        aria-label={aria}
        placeholder="Value…"
        value={cond.value}
        onChange={(e) => onChange(e.target.value)}
      />
    )
  }

  return (
    <select aria-label={aria} value={cond.value} onChange={(e) => onChange(e.target.value)}>
      {choices.length === 0 ? (
        <option value="">No values available</option>
      ) : (
        choices.map((choice) => (
          <option key={choice.value} value={choice.value}>
            {choice.label}
          </option>
        ))
      )}
    </select>
  )
}

export function ConditionBuilder({
  fields,
  groupSet,
  onChange,
  groups = true,
  getValueChoices,
  datalistPrefix = 'cb',
  defaultFieldId,
}: ConditionBuilderProps) {
  const reactId = useId()
  const prefix = `${datalistPrefix}-${reactId}`
  const effectiveGroups = groups
    ? groupSet.groups
    : groupSet.groups.length > 0
      ? [groupSet.groups[0]]
      : [{ conditions: [] as FilterCondition[] }]

  function emit(nextGroups: FilterGroupSet['groups']) {
    if (!groups) {
      onChange({ groups: [{ conditions: nextGroups[0]?.conditions ?? [] }] })
      return
    }
    onChange({ groups: nextGroups })
  }

  function updateCondition(groupIndex: number, condIndex: number, patch: Partial<FilterCondition>) {
    if (!groups) {
      const current = effectiveGroups[0]?.conditions ?? []
      const next = current.map((c, i) => (i !== condIndex ? c : { ...c, ...patch }))
      onChange({ groups: [{ conditions: next }] })
      return
    }
    onChange(replaceCondition(groupSet, groupIndex, condIndex, patch))
  }

  function changeField(groupIndex: number, condIndex: number, fieldId: string) {
    const field = fields.find((f) => f.id === fieldId)
    if (!field) return
    const operator = field.operators[0]
    const choices = getValueChoices(field)
    const value =
      field.valueSource.kind !== 'none' && field.type !== 'multiEnum' && field.type !== 'text' && field.type !== 'user'
        ? (choices[0]?.value ?? '')
        : field.type === 'enum' || field.type === 'derivedEnum'
          ? (choices[0]?.value ?? '')
          : ''
    updateCondition(groupIndex, condIndex, { field: fieldId, operator, value })
  }

  function removeCondition(groupIndex: number, condIndex: number) {
    const next = effectiveGroups.map((g, gi) =>
      gi !== groupIndex ? g : { conditions: g.conditions.filter((_, i) => i !== condIndex) },
    )
    emit(next)
  }

  function addCondition(groupIndex: number) {
    const cond = defaultCondition(fields, getValueChoices, defaultFieldId)
    const next = effectiveGroups.map((g, gi) =>
      gi !== groupIndex ? g : { conditions: [...g.conditions, cond] },
    )
    emit(next)
  }

  function addGroup() {
    emit([...effectiveGroups, { conditions: [defaultCondition(fields, getValueChoices, defaultFieldId)] }])
  }

  function removeGroup(groupIndex: number) {
    emit(effectiveGroups.filter((_, i) => i !== groupIndex))
  }

  return (
    <div className="cb">
      {effectiveGroups.map((group, gi) => {
        const indexBase = groups ? `Group ${gi + 1} condition` : 'Condition'
        return (
          <div key={gi}>
            {groups && gi > 0 ? (
              <div className="cb-or" role="separator" aria-label="OR">
                OR
              </div>
            ) : null}
            <div className="cb-group">
              {groups ? (
                <div className="cb-group-hd">
                  <span className="cb-group-lbl">Match all of</span>
                  <button
                    type="button"
                    className="cb-group-remove"
                    title="Delete group"
                    aria-label={`Delete group ${gi + 1}`}
                    onClick={() => removeGroup(gi)}
                  >
                    <i className="ti ti-x" />
                  </button>
                </div>
              ) : null}
              {group.conditions.map((cond, ci) => {
                const field = fields.find((f) => f.id === cond.field) ?? fields[0]
                const operators = field?.operators ?? []
                const shownOperators = operators.includes(cond.operator)
                  ? operators
                  : [cond.operator, ...operators]
                const choices = field ? getValueChoices(field) : []
                const indexLabel = `${indexBase} ${ci + 1}`
                return (
                  <div key={ci} className="cb-row">
                    {ci > 0 ? (
                      <span className="cb-and" aria-hidden>
                        AND
                      </span>
                    ) : groups ? (
                      <span className="cb-and cb-and-spacer" aria-hidden />
                    ) : null}
                    <select
                      aria-label={`${indexLabel} field`}
                      value={cond.field}
                      onChange={(e) => changeField(gi, ci, e.target.value)}
                    >
                      {fields.map((f) => (
                        <option key={f.id} value={f.id}>
                          {f.label}
                        </option>
                      ))}
                    </select>
                    <select
                      aria-label={`${indexLabel} operator`}
                      value={cond.operator}
                      onChange={(e) =>
                        updateCondition(gi, ci, { operator: e.target.value as FilterOperator })
                      }
                    >
                      {shownOperators.map((op) => (
                        <option key={op} value={op}>
                          {OPERATOR_LABELS[op] ?? op}
                        </option>
                      ))}
                    </select>
                    {field ? (
                      <ValueWidget
                        field={field}
                        cond={cond}
                        indexLabel={indexLabel}
                        choices={choices}
                        datalistId={`${prefix}-g${gi}-c${ci}`}
                        onChange={(value) => updateCondition(gi, ci, { value })}
                      />
                    ) : null}
                    <button
                      type="button"
                      className="cb-row-remove"
                      title="Remove condition"
                      aria-label={`Remove ${indexLabel}`}
                      onClick={() => removeCondition(gi, ci)}
                    >
                      <i className="ti ti-x" />
                    </button>
                  </div>
                )
              })}
              <button type="button" className="cb-add-cond" onClick={() => addCondition(gi)}>
                <i className="ti ti-plus" /> Add condition
              </button>
            </div>
          </div>
        )
      })}
      {groups ? (
        <button type="button" className="cb-add-group" onClick={addGroup}>
          <i className="ti ti-plus" /> Add group
        </button>
      ) : null}
    </div>
  )
}
