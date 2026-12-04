import type { AdminCustomField } from '@/fresh/data/demo-model'

/** WI-171: Admin › Custom Fields' Required filter. */
export type CustomFieldRequiredFilter = 'any' | 'all' | 'some' | 'none'
/** WI-171: Admin › Custom Fields' New projects filter (Add automatically in new projects). */
export type CustomFieldNewProjectsFilter = 'any' | 'auto' | 'manual'

export interface CustomFieldFilters {
  search: string
  required: CustomFieldRequiredFilter
  newProjects: CustomFieldNewProjectsFilter
}

export const NO_CUSTOM_FIELD_FILTERS: CustomFieldFilters = { search: '', required: 'any', newProjects: 'any' }

export function customFieldFiltersActive(filters: CustomFieldFilters): boolean {
  return filters.search.trim() !== '' || filters.required !== 'any' || filters.newProjects !== 'any'
}

/**
 * Whether the field is on every active project, the server's rule since custom-field-gate-active-projects:
 * `'all'`, or a list holding every active project's id. Never `'all'` alone, which also counts archived
 * projects in the summary. With no active projects, only `'all'` counts.
 */
export function isOnEveryActiveProject(field: Pick<AdminCustomField, 'projectIds'>, activeProjectIds: readonly string[]): boolean {
  if (field.projectIds === 'all') return true
  if (activeProjectIds.length === 0) return false
  const assigned = new Set(field.projectIds ?? [])
  return activeProjectIds.every((id) => assigned.has(id))
}

/**
 * WI-171: the list as filtered on Admin › Custom Fields. Search matches the name or the type label,
 * case-insensitive. "Required on all projects" is required and on every active project; "Required on
 * some projects" is required and not that (a required field on no project included).
 */
export function filterCustomFields<T extends Pick<AdminCustomField, 'name' | 'type' | 'required' | 'inNewProjects' | 'projectIds'>>(
  fields: readonly T[],
  filters: CustomFieldFilters,
  activeProjectIds: readonly string[],
): T[] {
  const q = filters.search.trim().toLowerCase()
  return fields.filter((field) => {
    if (q && !field.name.toLowerCase().includes(q) && !field.type.toLowerCase().includes(q)) return false
    if (filters.newProjects === 'auto' && !field.inNewProjects) return false
    if (filters.newProjects === 'manual' && field.inNewProjects) return false
    switch (filters.required) {
      case 'all':
        return field.required && isOnEveryActiveProject(field, activeProjectIds)
      case 'some':
        return field.required && !isOnEveryActiveProject(field, activeProjectIds)
      case 'none':
        return !field.required
      default:
        return true
    }
  })
}
