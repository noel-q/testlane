/**
 * Shared predicate module — first server-side evaluator in the codebase.
 *
 * Home of FilterCondition / FilterGroup / FilterGroupSet, the Cases field
 * registry, the in-memory evaluator, and the SQL translator. The `filtering`
 * branch imports this directory; it does not create a second one.
 *
 * Cite: SHARED PREDICATE CONTRACT in
 * internal notes
 */

export type {
  CasePredicateRecord,
  EmptyMeans,
  EvaluateOptions,
  FilterCondition,
  FilterEntity,
  FilterFieldDef,
  FilterFieldType,
  FilterGroup,
  FilterGroupSet,
  FilterOperator,
  TagsMode,
  ValueSource,
} from './types'
export {
  MAX_CONDITION_VALUE_LENGTH,
  MAX_CONDITIONS_PER_GROUP,
  MAX_CUSTOM_FIELD_CONDITIONS,
  MAX_FILTER_GROUPS,
  MAX_MULTI_ENUM_VALUES,
} from './types'

export {
  CASE_FIELD_IDS,
  FILTER_REGISTRY,
  OPERATORS_BY_TYPE,
  PLAN_PARITY_OPERATORS,
  casesFieldRegistry,
  getCaseField,
} from './registry'

export { customFieldToFilterDef, customFieldsToFilterDefs, type CustomFieldInput } from './custom-fields'

export { evaluateCondition, evaluateFilterGroupSet, parseMultiNeedles, wrapFlatConditions } from './evaluate'
export { filterGroupSetToSql, tagsCsvSql, type PredicateSqlColumns } from './sql'
export {
  UNFILED_FOLDER_ID,
  allowedFolderIdsForQuery,
  folderDescendantIds,
  type FolderNode,
} from './folders'
export {
  resolvePlanQueries,
  toPlanQueryPreview,
  type PlanCaseRecord,
  type PlanQueryGroup,
  type PlanQueryPreview,
  type PlanQueryResolution,
} from './plan-query'
