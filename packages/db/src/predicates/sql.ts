/**
 * SQL translation of FilterGroupSet. One level of groups only:
 * (a AND b) OR (c AND d). Bound parameters via drizzle sql fragments.
 *
 * Callers join `users` themselves when filtering on assignee (pass the
 * already-qualified name expression as `columns.assignee`).
 */

import { and, or, sql, type AnyColumn, type SQL } from 'drizzle-orm'
import { parseMultiNeedles } from './evaluate'
import { getCaseField, PLAN_PARITY_OPERATORS } from './registry'
import type { EvaluateOptions, FilterCondition, FilterGroupSet, TagsMode } from './types'

/** Any drizzle column or SQL fragment the caller has already qualified. */
export type SqlExpr = SQL | AnyColumn | ReturnType<typeof sql>

export interface PredicateSqlColumns {
  title: SqlExpr
  caseKey: SqlExpr
  /** Used with caseKey so `caseKey` falls back to the row id, matching evaluateCondition. */
  caseId: SqlExpr
  priority: SqlExpr
  type: SqlExpr
  assignee: SqlExpr
  tags: SqlExpr
  /**
   * Binding for the reserved `status` field (`test_cases.last_result`).
   * Omit this and conditions on `status` become FALSE.
   */
  status?: SqlExpr
}

function likeNeedle(value: string): string {
  return `%${value.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')}%`
}

function columnFor(fieldId: string, columns: PredicateSqlColumns): SQL | undefined {
  switch (fieldId) {
    case 'title':
      return columns.title as SQL
    case 'caseKey':
      return sql`COALESCE(${columns.caseKey}, ${columns.caseId})`
    case 'priority':
      return columns.priority as SQL
    case 'type':
      return columns.type as SQL
    case 'assignee':
      return columns.assignee as SQL
    case 'tags':
      return columns.tags as SQL
    case 'status':
      return columns.status as SQL | undefined
    default:
      return undefined
  }
}

/** Joined-CSV expression matching `tags.join(',')` for plan-parity. */
export function tagsCsvSql(tagsColumn: SqlExpr): SQL {
  return sql`REPLACE(REPLACE(REPLACE(IFNULL(CAST(${tagsColumn} AS CHAR), '[]'), '[', ''), ']', ''), '"', '')`
}

function stringCompare(
  col: SQL,
  operator: FilterCondition['operator'],
  value: string,
): SQL | undefined {
  const v = value.toLowerCase()
  if (operator === 'equals') return sql`LOWER(${col}) = ${v}`
  if (operator === 'not_equals') return sql`LOWER(${col}) <> ${v}`
  if (operator === 'contains') return sql`LOWER(${col}) LIKE ${likeNeedle(v)}`
  if (operator === 'not_contains') return sql`LOWER(${col}) NOT LIKE ${likeNeedle(v)}`
  return undefined
}

function tagsCasesCompare(tagsColumn: SQL, operator: FilterCondition['operator'], value: string): SQL | undefined {
  // Membership against the JSON array. Bound value, no interpolation.
  if (operator === 'has_any') return sql`JSON_CONTAINS(${tagsColumn}, JSON_QUOTE(${value})) = 1`
  // BUG-176: parenthesised, or the OR escapes the project and recycle conditions around it.
  if (operator === 'has_none') return sql`(JSON_CONTAINS(${tagsColumn}, JSON_QUOTE(${value})) = 0 OR ${tagsColumn} IS NULL)`
  return undefined
}

function customFieldConditionToSql(
  cond: FilterCondition,
  def: ReturnType<typeof getCaseField>,
  caseId: SqlExpr,
): SQL {
  if (!def) return sql`FALSE`
  const fieldId = cond.field
  const negate =
    cond.operator === 'not_equals' ||
    cond.operator === 'not_contains' ||
    cond.operator === 'has_none'
  const positiveOp =
    cond.operator === 'not_equals'
      ? 'equals'
      : cond.operator === 'not_contains'
        ? 'contains'
        : cond.operator === 'has_none'
          ? 'has_any'
          : cond.operator

  let match: SQL
  if (def.type === 'multiEnum') {
    if (positiveOp !== 'has_any') return sql`FALSE`
    // BUG-177: any of the condition's values, as the evaluator reads them; none means no match.
    const needles = [...new Set(parseMultiNeedles(cond.value))]
    if (needles.length === 0) match = sql`FALSE`
    else match = sql`(${or(...needles.map((n) => sql`JSON_CONTAINS(v.value_json, JSON_QUOTE(${n})) = 1`))})`
  } else {
    const scalar = sql`LOWER(COALESCE(v.value_text, CAST(v.value_number AS CHAR), IF(v.value_boolean, 'true', 'false'), ''))`
    const v = cond.value.toLowerCase()
    if (positiveOp === 'equals') match = sql`${scalar} = ${v}`
    else if (positiveOp === 'contains') match = sql`${scalar} LIKE ${likeNeedle(v)}`
    else return sql`FALSE`
  }

  const exists = sql`EXISTS (
    SELECT 1 FROM case_custom_field_values v
    WHERE v.case_id = ${caseId}
      AND v.field_id = ${fieldId}
      AND ${match}
  )`
  return negate ? sql`NOT ${exists}` : exists
}

/**
 * One condition, always parenthesised (BUG-176): drizzle's and() and or() wrap their whole list,
 * not each part, so an unwrapped OR inside a fragment would escape the conditions around it.
 */
function conditionToSql(
  cond: FilterCondition,
  columns: PredicateSqlColumns,
  mode: TagsMode,
  extraFields: EvaluateOptions['extraFields'],
): SQL {
  return sql`(${conditionFragment(cond, columns, mode, extraFields) ?? sql`FALSE`})`
}

function conditionFragment(
  cond: FilterCondition,
  columns: PredicateSqlColumns,
  mode: TagsMode,
  extraFields: EvaluateOptions['extraFields'],
): SQL | undefined {
  const def = getCaseField(cond.field) ?? extraFields?.find((f) => f.id === cond.field)
  if (!def) return sql`FALSE`
  if (!getCaseField(cond.field)) {
    if (!def.operators.includes(cond.operator)) return sql`FALSE`
    return customFieldConditionToSql(cond, def, columns.caseId)
  }

  if (def.id === 'tags') {
    if (mode === 'plan-parity') {
      if (!PLAN_PARITY_OPERATORS.includes(cond.operator)) return sql`FALSE`
      return stringCompare(tagsCsvSql(columns.tags), cond.operator, cond.value)
    }
    const cmp = tagsCasesCompare(columns.tags as SQL, cond.operator, cond.value)
    return cmp ?? sql`FALSE`
  }

  if (def.id === 'status' && !columns.status) {
    return sql`FALSE`
  }

  const col = columnFor(def.id, columns)
  if (!col) return sql`FALSE`

  if (
    !def.operators.includes(cond.operator) &&
    !(mode === 'plan-parity' && PLAN_PARITY_OPERATORS.includes(cond.operator))
  ) {
    return sql`FALSE`
  }

  return stringCompare(col, cond.operator, cond.value) ?? sql`FALSE`
}

/**
 * Translate a FilterGroupSet to a drizzle SQL fragment, or `undefined` when
 * the set is empty and `emptyMeans === 'all'` (no filter).
 */
export function filterGroupSetToSql(
  groupSet: FilterGroupSet,
  columns: PredicateSqlColumns,
  options: EvaluateOptions,
): SQL | undefined {
  if (groupSet.groups.length === 0) {
    return options.emptyMeans === 'all' ? undefined : sql`FALSE`
  }

  const groupSqls: SQL[] = []
  for (const group of groupSet.groups) {
    if (group.conditions.length === 0) {
      if (options.emptyMeans === 'none') {
        groupSqls.push(sql`FALSE`)
      } else {
        groupSqls.push(sql`TRUE`)
      }
      continue
    }
    const parts = group.conditions.map((c) => conditionToSql(c, columns, options.mode, options.extraFields))
    const combined = and(...parts)
    if (combined) groupSqls.push(combined)
  }

  if (groupSqls.length === 0) {
    return options.emptyMeans === 'all' ? undefined : sql`FALSE`
  }
  if (groupSqls.length === 1) return groupSqls[0]
  return or(...groupSqls)
}
