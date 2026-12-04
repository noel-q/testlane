/**
 * URL encoding for FilterGroupSet. Grouping is encoded from day one (D3).
 *
 * Compact form, one `filter` query parameter:
 *   field:operator:encodeURIComponent(value)  — conditions in a group joined by `;`
 *   groups joined by `|`
 *
 * Values may contain the encoding's own separators. Round-trip:
 *   decodeFilterGroupSet(encodeFilterGroupSet(x), knownIds).groupSet  deep-equals x
 *   for every known field. Unknown field ids are dropped and reported.
 */

import type { FilterCondition, FilterGroup, FilterGroupSet, FilterOperator } from '@testlane/db/predicates'

const OPERATORS = new Set<string>([
  'equals',
  'not_equals',
  'contains',
  'not_contains',
  'has_any',
  'has_none',
])

export interface DecodeFilterResult {
  groupSet: FilterGroupSet
  droppedFields: string[]
}

export function encodeFilterGroupSet(groupSet: FilterGroupSet): string {
  if (groupSet.groups.length === 0) return ''
  return groupSet.groups
    .map((group) =>
      group.conditions
        .map((c) => `${enc(c.field)}:${enc(c.operator)}:${enc(c.value)}`)
        .join(';'),
    )
    .join('|')
}

export function decodeFilterGroupSet(
  raw: string,
  knownFieldIds: ReadonlySet<string>,
): DecodeFilterResult {
  const droppedFields: string[] = []
  if (!raw) return { groupSet: { groups: [] }, droppedFields }

  const groups: FilterGroup[] = []
  for (const groupRaw of raw.split('|')) {
    const conditions: FilterCondition[] = []
    if (groupRaw.length > 0) {
      for (const condRaw of groupRaw.split(';')) {
        const parsed = splitCondition(condRaw)
        if (!parsed) continue
        if (!knownFieldIds.has(parsed.field)) {
          if (!droppedFields.includes(parsed.field)) droppedFields.push(parsed.field)
          continue
        }
        if (!OPERATORS.has(parsed.operator)) continue
        conditions.push({
          field: parsed.field,
          operator: parsed.operator as FilterOperator,
          value: parsed.value,
        })
      }
    }
    groups.push({ conditions })
  }
  return { groupSet: { groups }, droppedFields }
}

function enc(value: string): string {
  return encodeURIComponent(value)
}

function splitCondition(raw: string): { field: string; operator: string; value: string } | null {
  const first = raw.indexOf(':')
  if (first < 0) return null
  const second = raw.indexOf(':', first + 1)
  if (second < 0) return null
  try {
    return {
      field: decodeURIComponent(raw.slice(0, first)),
      operator: decodeURIComponent(raw.slice(first + 1, second)),
      value: decodeURIComponent(raw.slice(second + 1)),
    }
  } catch {
    return null
  }
}

/** Deep-equal check used by the URL round-trip contract. */
export function filterGroupSetsEqual(a: FilterGroupSet, b: FilterGroupSet): boolean {
  if (a.groups.length !== b.groups.length) return false
  return a.groups.every((g, i) => {
    const other = b.groups[i]
    if (g.conditions.length !== other.conditions.length) return false
    return g.conditions.every((c, j) => {
      const o = other.conditions[j]
      return c.field === o.field && c.operator === o.operator && c.value === o.value
    })
  })
}
