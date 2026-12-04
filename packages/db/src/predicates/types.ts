/**
 * Shared predicate types — the public contract consumed by plan-query
 * resolution (server-computation) and the Cases filter (filtering branch).
 *
 * Field ids on the Cases entity are a public URL contract (D3). Do not rename.
 *
 * Structure is OR of AND-groups, exactly one level — no recursion.
 */

export type FilterEntity = 'cases' | 'requirements' | 'defects'

export type FilterFieldType =
  | 'text'
  | 'enum'
  | 'derivedEnum'
  | 'multiEnum'
  | 'user'

export type FilterOperator =
  | 'equals'
  | 'not_equals'
  | 'contains'
  | 'not_contains'
  | 'has_any'
  | 'has_none'

/** How tags are compared. Callers pass this; the evaluator does not pick a side. */
export type TagsMode = 'cases' | 'plan-parity'

/** What an empty group-set / empty condition list means. Per-caller, not implicit. */
export type EmptyMeans = 'all' | 'none'

export type ValueSource =
  | { kind: 'none' }
  | { kind: 'static'; choices: { value: string; label: string }[] }
  | { kind: 'derived'; field: string }
  | { kind: 'customField'; fieldId: string }

export interface FilterFieldDef {
  /** PUBLIC CONTRACT — appears in shared URLs. Do not rename after this ships. */
  id: string
  label: string
  type: FilterFieldType
  valueSource: ValueSource
  operators: FilterOperator[]
}

export interface FilterCondition {
  field: string
  operator: FilterOperator
  value: string
}

/** Conditions AND within a group. Groups must not contain groups. */
export interface FilterGroup {
  conditions: FilterCondition[]
}

/** Groups OR with each other. Exactly one level. */
export interface FilterGroupSet {
  groups: FilterGroup[]
}

export interface EvaluateOptions {
  mode: TagsMode
  emptyMeans: EmptyMeans
  /** Active custom-field defs appended via `casesFieldRegistry`. */
  extraFields?: FilterFieldDef[]
}

/**
 * A row the in-memory evaluator can read. Field ids match the Cases registry.
 * `status` is reserved for the last-execution result (DB column `last_result`);
 * it is optional until that column exists.
 * `extras` holds custom-field values keyed by field id.
 */
export interface CasePredicateRecord {
  id: string
  title: string
  caseKey: string
  priority: string
  type: string
  assignee: string
  tags: string[]
  status?: string | null
  extras?: Record<string, string | boolean | string[] | null | undefined>
}

export const MAX_FILTER_GROUPS = 10
export const MAX_CONDITIONS_PER_GROUP = 20
export const MAX_CONDITION_VALUE_LENGTH = 2000
/** Cap on custom-field conditions per request (each is an EXISTS). */
export const MAX_CUSTOM_FIELD_CONDITIONS = 10
/** Cap on values in one Multi-Select condition (each is a JSON_CONTAINS in an OR, BUG-177). */
export const MAX_MULTI_ENUM_VALUES = 100
