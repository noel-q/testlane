/**
 * WI-177 (task-02, D2): case custom-field values by field name on `POST /api/projects/{projectId}/import/cases`, as the
 * CSV dialog takes them. Names resolve case-insensitively to the project's fields, read once per request; a field the
 * request lists in `fields` with `createMissingFields: true` is made (never required) or reused first, and the values
 * of its fixed option list are added. `importCasesBulk` itself is unchanged: this resolves the names, then hands it the
 * items that resolved, and folds the outcomes back into request order. BUG-470: the project is checked
 * (`assertCaseImportAccess`) before any name is resolved, so a project the caller can't reach reveals no field names.
 */

import { eq } from 'drizzle-orm'
import { projects } from '../../schema'
import {
  appendImportFieldOptions,
  CustomFieldServiceError,
  ensureFieldExists,
  loadAssignedFields,
  type CustomFieldInputValue,
  type CustomFieldValueMap,
  type FrontendCustomFieldType,
} from '../../services/CustomFieldService'
import { assertCaseImportAccess, importCasesBulk, type ImportCaseItem } from '../../services/ImportBulkService'
import { db } from '../index'
import { summarize, type BulkItemResult, type BulkSummary } from './bulk-result'

/** A field the request may create when `createMissingFields` is set. */
export interface ImportFieldSpec {
  name: string
  type: FrontendCustomFieldType
  asDropdown?: boolean
  options?: string[]
}

export type ImportCaseItemByName = ImportCaseItem & { customFieldValuesByName?: Record<string, CustomFieldInputValue> }

export const FIELD_NOT_FOUND_MESSAGE = (name: string) => `No field named "${name}" on this project.`

const key = (name: string) => name.trim().toLowerCase()

/** The option values items send for a field: strings, or the strings of a list. */
function optionValuesOf(value: CustomFieldInputValue | undefined): string[] {
  if (typeof value === 'string') return [value]
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string')
  return []
}

/**
 * Resolves each item's `customFieldValuesByName` into `customFieldValues` (a ULID key wins over a name for the same
 * field). Returns the items as `importCasesBulk` takes them, or the item's error, in request order.
 */
export async function resolveImportFieldNames(input: {
  actorId: string
  projectId: string
  items: ImportCaseItemByName[]
  createMissingFields?: boolean
  fields?: ImportFieldSpec[]
}): Promise<Array<{ item: ImportCaseItem } | { error: { code: string; message: string } }>> {
  const { actorId, projectId, items } = input
  const used = new Set(items.flatMap((item) => Object.keys(item.customFieldValuesByName ?? {}).map(key)))
  const idByName = new Map<string, string>()
  const failed = new Map<string, { code: string; message: string }>()
  if (used.size > 0) {
    // One read for the whole request (500 items a call).
    for (const field of await loadAssignedFields(projectId)) {
      if (!idByName.has(key(field.name)) || (field.enabled && field.assignmentActive)) idByName.set(key(field.name), field.id)
    }
    const specs = new Map((input.createMissingFields ? (input.fields ?? []) : []).map((spec) => [key(spec.name), spec]))
    const listed: Array<{ id: string; spec: ImportFieldSpec }> = []
    const toMake = [...used].filter((name) => specs.has(name))
    const [project] = toMake.length > 0 ? await db.select({ orgId: projects.orgId }).from(projects).where(eq(projects.id, projectId)).limit(1) : []
    for (const name of used) {
      const spec = specs.get(name)
      if (!spec) continue
      try {
        const ensured = await ensureFieldExists({
          actorId,
          projectId,
          orgId: project?.orgId ?? '',
          name: spec.name.trim(),
          type: spec.type,
          required: false,
          enabled: true,
          inNewProjects: false,
          projectIds: [projectId],
          values: spec.options && spec.options.length > 0 ? spec.options : undefined,
          asDropdown: spec.asDropdown,
        })
        idByName.set(name, ensured.id)
        if (spec.type === 'Multi-Select' || (spec.type === 'Text' && spec.asDropdown)) listed.push({ id: ensured.id, spec })
      } catch (err) {
        if (!(err instanceof CustomFieldServiceError)) throw err
        failed.set(name, { code: err.code, message: `Custom field "${spec.name.trim()}" not created: ${err.message}` })
      }
    }
    // D2: the option values the items use are added to the fields the request listed, before the items are written.
    const additions = listed.map(({ id, spec }) => ({
      fieldId: id,
      values: [
        ...new Set(
          items.flatMap((item) =>
            Object.entries(item.customFieldValuesByName ?? {})
              .filter(([name]) => key(name) === key(spec.name))
              .flatMap(([, value]) => optionValuesOf(value)),
          ),
        ),
      ],
    }))
    if (additions.some((a) => a.values.length > 0)) await appendImportFieldOptions({ actorId, projectId, additions })
  }

  return items.map((original) => {
    const { customFieldValuesByName, ...item } = original
    if (!customFieldValuesByName || Object.keys(customFieldValuesByName).length === 0) return { item }
    const resolved: CustomFieldValueMap = {}
    for (const [name, value] of Object.entries(customFieldValuesByName)) {
      const problem = failed.get(key(name))
      if (problem) return { error: problem }
      const id = idByName.get(key(name))
      if (!id) return { error: { code: 'FIELD_NOT_FOUND', message: FIELD_NOT_FOUND_MESSAGE(name.trim()) } }
      resolved[id] = value
    }
    return { item: { ...item, customFieldValues: { ...resolved, ...(item.customFieldValues ?? {}) } } }
  })
}

/**
 * The bulk case route: names resolved, the resolved items written through `importCasesBulk`, and every outcome at its
 * request index. An item whose names don't resolve is that item's error; the others are written.
 */
export async function importCasesBulkByName(input: {
  actorId: string
  projectId: string
  items: ImportCaseItemByName[]
  createMissingFields?: boolean
  fields?: ImportFieldSpec[]
}): Promise<BulkSummary> {
  const byName = input.items.some((item) => item.customFieldValuesByName && Object.keys(item.customFieldValuesByName).length > 0)
  if (!byName) return importCasesBulk({ actorId: input.actorId, projectId: input.projectId, items: input.items })
  await assertCaseImportAccess(input.actorId, input.projectId)
  const resolved = await resolveImportFieldNames(input)
  const sent: ImportCaseItem[] = []
  const sentIndex: number[] = []
  const results: BulkItemResult[] = []
  for (const [index, outcome] of resolved.entries()) {
    if ('item' in outcome) {
      sent.push(outcome.item)
      sentIndex.push(index)
    } else {
      results.push({ index, status: 'error', externalId: input.items[index]!.externalId, ...outcome.error })
    }
  }
  if (sent.length > 0) {
    const summary = await importCasesBulk({ actorId: input.actorId, projectId: input.projectId, items: sent })
    for (const result of summary.items) results.push({ ...result, index: sentIndex[result.index]! })
  }
  return summarize(results)
}
