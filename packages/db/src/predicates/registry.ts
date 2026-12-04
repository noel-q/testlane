/**
 * Registry-as-data. One field list per entity; operators are a function of type.
 * The evaluator and any future UI read this — do not bake field handling into a switch.
 *
 * Cases field ids are a public URL contract per D3: title, caseKey, priority,
 * type, assignee, tags, status. Do not also reserve lastResult — the derived
 * last-execution field id is `status`; the future DB column is `last_result`.
 */

import type { FilterEntity, FilterFieldDef, FilterFieldType, FilterOperator } from './types'

export const OPERATORS_BY_TYPE: Record<FilterFieldType, FilterOperator[]> = {
  text: ['contains', 'not_contains', 'equals', 'not_equals'],
  enum: ['equals', 'not_equals'],
  derivedEnum: ['equals', 'not_equals'],
  // cases mode: membership only. plan-parity still accepts the four string
  // operators against a joined CSV (see evaluate.ts) — that is a mode, not a
  // second operator list on this field.
  multiEnum: ['has_any', 'has_none'],
  user: ['contains', 'not_contains', 'equals', 'not_equals'],
}

function field(
  id: string,
  label: string,
  type: FilterFieldType,
  valueSource: FilterFieldDef['valueSource'],
  operators: FilterOperator[] = OPERATORS_BY_TYPE[type],
): FilterFieldDef {
  for (const op of operators) {
    if (!OPERATORS_BY_TYPE[type].includes(op)) {
      throw new Error(`Operator ${op} is not allowed on field type ${type}`)
    }
  }
  return { id, label, type, valueSource, operators }
}

/**
 * PUBLIC URL CONTRACT — these ids appear in shared filter URLs (D3).
 * `status` is reserved for last-execution result (derivedEnum). Storage that
 * filtering/task-02 adds is `last_result`. Do not also reserve `lastResult`.
 */
const CASES_FIELDS: FilterFieldDef[] = [
  field('title', 'Title', 'text', { kind: 'none' }),
  field('caseKey', 'Case key', 'text', { kind: 'none' }),
  field('priority', 'Priority', 'enum', {
    kind: 'static',
    choices: [
      { value: 'critical', label: 'Critical' },
      { value: 'high', label: 'High' },
      { value: 'medium', label: 'Medium' },
      { value: 'low', label: 'Low' },
    ],
  }),
  field('type', 'Type', 'enum', { kind: 'derived', field: 'type' }),
  field('assignee', 'Assignee', 'user', { kind: 'derived', field: 'assignee' }),
  field('tags', 'Tags', 'multiEnum', { kind: 'derived', field: 'tags' }),
  // Values match RESULT_STATUS_CHOICES (status-labels.ts): public URL tokens.
  // Do not re-list these in the web app — read them from this registry or from
  // RESULT_STATUS_CHOICES. Labels stay the friendly display text.
  field('status', 'Last result', 'derivedEnum', {
    kind: 'static',
    choices: [
      { value: 'pass', label: 'Pass' },
      { value: 'fail', label: 'Fail' },
      { value: 'blocked', label: 'Blocked' },
      { value: 'not_run', label: 'Not run' },
      { value: 'skip', label: 'Skipped' },
    ],
  }),
]

export const FILTER_REGISTRY: Record<FilterEntity, FilterFieldDef[]> = {
  cases: CASES_FIELDS,
  requirements: [],
  defects: [],
}

export const CASE_FIELD_IDS = CASES_FIELDS.map((f) => f.id) as readonly string[]

const CASES_BY_ID = new Map(CASES_FIELDS.map((f) => [f.id, f]))

export function getCaseField(id: string): FilterFieldDef | undefined {
  return CASES_BY_ID.get(id)
}

/** Base Cases list plus caller-supplied extras (active custom fields). */
export function casesFieldRegistry(extraFields: FilterFieldDef[] = []): FilterFieldDef[] {
  return extraFields.length === 0 ? CASES_FIELDS : [...CASES_FIELDS, ...extraFields]
}

/** Operators stored on a persisted plan QueryCondition (flat AND list). */
export const PLAN_PARITY_OPERATORS: FilterOperator[] = [
  'equals',
  'not_equals',
  'contains',
  'not_contains',
]
