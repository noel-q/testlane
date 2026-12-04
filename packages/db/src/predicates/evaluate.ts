import { getCaseField, PLAN_PARITY_OPERATORS } from './registry'
import type {
  CasePredicateRecord,
  EmptyMeans,
  EvaluateOptions,
  FilterCondition,
  FilterFieldDef,
  FilterGroupSet,
  TagsMode,
} from './types'

function resolveField(id: string, extraFields: FilterFieldDef[] = []): FilterFieldDef | undefined {
  return getCaseField(id) ?? extraFields.find((f) => f.id === id)
}

function extraValue(
  row: CasePredicateRecord,
  fieldId: string,
): string | string[] | undefined {
  if (!row.extras || !(fieldId in row.extras)) return undefined
  const raw = row.extras[fieldId]
  if (raw == null) return ''
  if (typeof raw === 'boolean') return raw ? 'true' : 'false'
  return raw
}

function fieldValue(row: CasePredicateRecord, fieldId: string): string | string[] | undefined {
  switch (fieldId) {
    case 'title':
      return row.title
    case 'caseKey':
      return row.caseKey
    case 'priority':
      return row.priority
    case 'type':
      return row.type
    case 'assignee':
      return row.assignee
    case 'tags':
      return row.tags
    case 'status':
      return row.status ?? undefined
    default:
      return extraValue(row, fieldId)
  }
}

function asString(value: string | string[] | undefined): string {
  if (value == null) return ''
  if (Array.isArray(value)) return value.join(',')
  return value
}

function compareString(field: string, operator: FilterCondition['operator'], needle: string): boolean {
  const fv = field.toLowerCase()
  const v = needle.toLowerCase()
  if (operator === 'equals') return fv === v
  if (operator === 'not_equals') return fv !== v
  if (operator === 'contains') return fv.includes(v)
  if (operator === 'not_contains') return !fv.includes(v)
  return false
}

function compareTagsCases(tags: string[], operator: FilterCondition['operator'], needle: string): boolean {
  const hay = tags.map((t) => t.toLowerCase())
  const v = needle.toLowerCase()
  const has = hay.includes(v)
  if (operator === 'has_any') return has
  if (operator === 'has_none') return !has
  return false
}

/** A Multi-Select condition's values: the stored `'["a","b"]'` form, or one bare value. */
export function parseMultiNeedles(value: string): string[] {
  const trimmed = value.trim()
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (Array.isArray(parsed)) return parsed.map((v) => String(v))
    } catch {
      // fall through to a single needle
    }
  }
  return trimmed ? [trimmed] : []
}

function compareMultiEnum(hay: string[], operator: FilterCondition['operator'], needle: string): boolean {
  const hayL = hay.map((t) => t.toLowerCase())
  const needles = parseMultiNeedles(needle).map((n) => n.toLowerCase())
  const has = needles.some((n) => hayL.includes(n))
  if (operator === 'has_any') return has
  if (operator === 'has_none') return !has
  return false
}

export function evaluateCondition(
  row: CasePredicateRecord,
  cond: FilterCondition,
  mode: TagsMode,
  extraFields: FilterFieldDef[] = [],
): boolean {
  const def = resolveField(cond.field, extraFields)
  if (!def) return false

  if (def.id === 'tags') {
    const tags = Array.isArray(row.tags) ? row.tags : []
    if (mode === 'plan-parity') {
      if (!PLAN_PARITY_OPERATORS.includes(cond.operator)) return false
      return compareString(tags.join(','), cond.operator, cond.value)
    }
    if (def.operators.includes(cond.operator)) {
      return compareTagsCases(tags, cond.operator, cond.value)
    }
    return false
  }

  if (def.type === 'multiEnum') {
    const raw = fieldValue(row, def.id)
    const hay = Array.isArray(raw) ? raw : raw ? [asString(raw)] : []
    if (def.operators.includes(cond.operator)) {
      return compareMultiEnum(hay, cond.operator, cond.value)
    }
    return false
  }

  if (def.id === 'status' && def.type === 'derivedEnum' && (row.status == null || row.status === '')) {
    // Unbound last-execution status on the in-memory row. Server-side
    // translation binds `test_cases.last_result`; a missing client value
    // matches nothing rather than inventing one.
    return false
  }

  if (!def.operators.includes(cond.operator) && !(mode === 'plan-parity' && PLAN_PARITY_OPERATORS.includes(cond.operator))) {
    return false
  }

  return compareString(asString(fieldValue(row, def.id)), cond.operator, cond.value)
}

export function evaluateFilterGroupSet(
  row: CasePredicateRecord,
  groupSet: FilterGroupSet,
  options: EvaluateOptions,
): boolean {
  if (groupSet.groups.length === 0) {
    return options.emptyMeans === 'all'
  }
  return groupSet.groups.some((group) =>
    evaluateGroup(row, group.conditions, options.emptyMeans, options.mode, options.extraFields),
  )
}

function evaluateGroup(
  row: CasePredicateRecord,
  conditions: FilterCondition[],
  emptyMeans: EmptyMeans,
  mode: TagsMode,
  extraFields: FilterFieldDef[] | undefined,
): boolean {
  if (conditions.length === 0) {
    return emptyMeans === 'all'
  }
  return conditions.every((cond) => evaluateCondition(row, cond, mode, extraFields))
}

/** Wrap a persisted plan QueryCondition[] as a single AND-group. */
export function wrapFlatConditions(
  conditions: Array<{ field: string; operator: string; value: string }>,
): FilterGroupSet {
  return {
    groups: [
      {
        conditions: conditions.map((c) => ({
          field: c.field,
          operator: c.operator as FilterCondition['operator'],
          value: c.value,
        })),
      },
    ],
  }
}
