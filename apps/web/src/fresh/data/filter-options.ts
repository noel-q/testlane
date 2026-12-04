import type { Case } from './demo-model'

/** Trim, drop empties, de-duplicate, sort with localeCompare. Moved from PlansScreen.tsx. */
export function uniqueValues(values: Array<string | undefined>): string[] {
  return [...new Set(values.map((value) => value?.trim()).filter((value): value is string => !!value))]
    .sort((a, b) => a.localeCompare(b))
}

/**
 * Distinct values present on the given cases for a derivable field.
 * Moved from PlansScreen.tsx. `assignee` unions the case values with `userNames`.
 *
 * Type's option source is swappable: pass `configuredValues` (a custom-field option
 * list) and the helper uses that instead of deriving from loaded cases. Call sites
 * that omit it keep the interim derived source. The permanent source is a configured
 * Type option list, gated on custom-field activation in the database.
 */
export type DerivableCaseField = 'priority' | 'type' | 'assignee' | 'tags'

export function caseFieldValueOptions(
  field: DerivableCaseField,
  activeCases: Case[],
  userNames: string[],
  configuredValues?: readonly string[],
): string[] {
  if (configuredValues) return uniqueValues([...configuredValues])
  if (field === 'priority') return uniqueValues(activeCases.map((testCase) => testCase.priority))
  if (field === 'type') return uniqueValues(activeCases.map((testCase) => testCase.type))
  if (field === 'assignee') {
    return uniqueValues([...activeCases.map((testCase) => testCase.assignee), ...userNames])
  }
  if (field === 'tags') return uniqueValues(activeCases.flatMap((testCase) => testCase.tags ?? []))
  return []
}
