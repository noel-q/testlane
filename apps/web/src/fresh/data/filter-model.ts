/** Thin re-export — canonical types live at `@testlane/db/predicates`. */
import type { FilterOperator } from '@testlane/db/predicates'

export type {
  CasePredicateRecord,
  EmptyMeans,
  EvaluateOptions,
  FilterCondition,
  FilterGroup,
  FilterGroupSet,
  FilterOperator,
} from '@testlane/db/predicates'
export { evaluateCondition, evaluateFilterGroupSet, wrapFlatConditions } from '@testlane/db/predicates'

/** Older Cases filters stored `is` for enum fields. Map to the registry operator. */
export function normalizeFilterOperator(operator: string): FilterOperator | null {
  if (operator === 'is') return 'equals'
  if (
    operator === 'equals' ||
    operator === 'not_equals' ||
    operator === 'contains' ||
    operator === 'not_contains' ||
    operator === 'has_any' ||
    operator === 'has_none'
  ) {
    return operator
  }
  return null
}
