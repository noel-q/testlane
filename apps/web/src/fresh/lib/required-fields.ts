/**
 * WI-172: when a required custom field counts as empty on the case forms (Edit case, Create test case). The same
 * rule as the server's `isMissingValue` (`packages/db/services/CustomFieldService.ts`): no value, null, a string
 * that is empty or only spaces, or an empty list. `false` (Boolean No) is a value. Plain TS, no JSX, so
 * `tsx --test` loads it.
 */

import type { AdminCustomField } from '../data/demo-model'

export type CustomFieldFormValue = string | boolean | string[] | null | undefined

/** True when `field` is required and `value` is empty; never for a field that isn't required. */
export function isRequiredValueMissing(field: Pick<AdminCustomField, 'required'>, value: CustomFieldFormValue): boolean {
  if (!field.required) return false
  return (
    value === undefined ||
    value === null ||
    (typeof value === 'string' && value.trim() === '') ||
    (Array.isArray(value) && value.length === 0)
  )
}

/** The required fields whose value is empty, in the fields' order (the Save checks of both case forms). */
export function missingRequiredFieldIds(
  fields: ReadonlyArray<Pick<AdminCustomField, 'id' | 'required'>>,
  values: Readonly<Record<string, CustomFieldFormValue>> | undefined,
): string[] {
  return fields.filter((field) => isRequiredValueMissing(field, values?.[field.id])).map((field) => field.id)
}
