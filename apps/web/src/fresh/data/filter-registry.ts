/** Thin re-export — canonical registry lives at `@testlane/db/predicates`. */
export {
  CASE_FIELD_IDS,
  FILTER_REGISTRY,
  OPERATORS_BY_TYPE,
  PLAN_PARITY_OPERATORS,
  casesFieldRegistry,
  customFieldToFilterDef,
  customFieldsToFilterDefs,
  getCaseField,
} from '@testlane/db/predicates'
export type { CustomFieldInput, FilterEntity, FilterFieldDef, FilterFieldType, FilterOperator } from '@testlane/db/predicates'
