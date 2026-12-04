/**
 * The CSV import wizard's column-mapping rules, kept pure (no React, no requests) so they can be unit-tested:
 * header aliases, the first mapping a file gets, the custom-field-by-name rule (WI-146) and the owner match (WI-146).
 * Run the tests with `pnpm --filter @testlane/web test:import-mapping`.
 */
import type { ImportNewCustomField } from '@/lib/testlane/case-client'
import type { AdminCustomField } from '../data/demo-model'

export type BuiltInImportTarget =
  | 'skip'
  | 'title'
  | 'folder'
  | 'preconditions'
  | 'description'
  | 'tags'
  | 'steps'
  | 'expectedResult'
  | 'priority'
  | 'type'
  | 'externalId'
  | 'automationStatus'
  | 'owner'
  | 'template'
export type ImportTarget =
  | BuiltInImportTarget
  | `custom:${string}`
  | 'create-custom-field'

export interface ColumnMapping {
  header: string
  target: ImportTarget
  newField?: ImportNewCustomField
}

export const HEADER_ALIASES: Record<Exclude<BuiltInImportTarget, 'skip'>, string[]> = {
  title: ['title', 'name', 'testcasetitle', 'casetitle', 'testcase'],
  folder: ['folder', 'suite', 'section', 'foldername', 'parentfoldername', 'parentfolder'],
  preconditions: ['preconditions', 'precondition', 'prerequisites', 'setup'],
  steps: ['steps', 'step', 'action', 'teststeps', 'teststep'],
  expectedResult: ['expectedresult', 'expected', 'result', 'expectedoutcome'],
  priority: ['priority', 'severity'],
  type: ['type', 'casetype', 'testtype'],
  externalId: ['testcaseid', 'testid', 'id'],
  automationStatus: ['isautomated', 'automated', 'automationstatus'],
  owner: ['owner', 'assignee'],
  // WI-146: a case's description and tags (task-02's export writes both).
  description: ['description', 'summary'],
  tags: ['tags', 'tag', 'labels'],
  // WI-135: last, so the loose match below doesn't take other headers first.
  template: ['template', 'casetemplate'],
}

type AliasTarget = Exclude<BuiltInImportTarget, 'skip'>

const ALIAS_ENTRIES = Object.entries(HEADER_ALIASES) as Array<[AliasTarget, string[]]>

export function normalizeHeader(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9]/g, '')
}

function exactTarget(normalized: string): AliasTarget | null {
  for (const [target, aliases] of ALIAS_ENTRIES) {
    if (aliases.includes(normalized)) return target
  }
  return null
}

/**
 * WI-146: Description and Tags match their exact aliases only. A loose match would send headers that merely contain
 * `tag` (`Stage`, `Percentage`) to Tags, changing CSVs that use neither column.
 */
const EXACT_ONLY_TARGETS: ReadonlySet<AliasTarget> = new Set(['description', 'tags'])

function looseTarget(normalized: string): AliasTarget | null {
  for (const [target, aliases] of ALIAS_ENTRIES) {
    if (EXACT_ONLY_TARGETS.has(target)) continue
    if (aliases.some((alias) => normalized.includes(alias) || alias.includes(normalized))) return target
  }
  return null
}

export function suggestedTarget(header: string): BuiltInImportTarget {
  const normalized = normalizeHeader(header)
  if (!normalized) return 'skip'
  return exactTarget(normalized) ?? looseTarget(normalized) ?? 'skip'
}

/** The mapping a file gets as soon as it is read, before the project's fields have loaded. */
export function initialMappings(headers: string[]): ColumnMapping[] {
  const used = new Set<BuiltInImportTarget>()
  return headers.map((header) => {
    const suggested = suggestedTarget(header)
    const target = suggested !== 'skip' && !used.has(suggested) ? suggested : 'skip'
    if (target !== 'skip') used.add(target)
    return { header, target }
  })
}

export type MappableField = Pick<AdminCustomField, 'id' | 'name' | 'type' | 'values' | 'asDropdown'>

function fieldNameKey(name: string): string {
  return name.trim().toLowerCase()
}

/**
 * WI-146: the mapping a file gets once the project's fields (and the organisation's) are known. For each header, in
 * order:
 * 1. an exact built-in alias whose target is still free → that built-in;
 * 2. else a header equal (trimmed, any case) to a field assigned to this project → `custom:<id>`;
 * 3. else equal to an organisation field → Create custom field with that field's name and type (the server reuses
 *    the organisation field, custom-fields-at-scale task-03);
 * 4. else the loose built-in match, when its target is still free;
 * 5. else Skip.
 * With no fields this gives exactly `initialMappings`. A field is given to one column only.
 */
export function mappingsByFieldName(
  headers: string[],
  assignedFields: MappableField[],
  orgFields: MappableField[],
): ColumnMapping[] {
  const used = new Set<BuiltInImportTarget>()
  const usedFieldIds = new Set<string>()
  const assignedIds = new Set(assignedFields.map((field) => field.id))
  const findField = (fields: MappableField[], header: string) =>
    fields.find((field) => !usedFieldIds.has(field.id) && fieldNameKey(field.name) === fieldNameKey(header))
  return headers.map((header, index) => {
    const normalized = normalizeHeader(header)
    const exact = normalized ? exactTarget(normalized) : null
    if (exact && !used.has(exact)) {
      used.add(exact)
      return { header, target: exact }
    }
    if (fieldNameKey(header)) {
      const assigned = findField(assignedFields, header)
      if (assigned) {
        usedFieldIds.add(assigned.id)
        return { header, target: `custom:${assigned.id}` as ImportTarget }
      }
      const orgField = findField(
        orgFields.filter((field) => !assignedIds.has(field.id)),
        header,
      )
      if (orgField) {
        usedFieldIds.add(orgField.id)
        const dropdown = orgField.type === 'Multi-Select' || (orgField.type === 'Text' && orgField.asDropdown === true)
        return {
          header,
          target: 'create-custom-field' as const,
          newField: {
            mappingKey: `new:${index}`,
            name: orgField.name,
            type: orgField.type,
            required: false,
            ...(orgField.type === 'Text' && orgField.asDropdown ? { asDropdown: true } : {}),
            ...(dropdown && orgField.values ? { values: [...orgField.values] } : {}),
          },
        }
      }
    }
    // Matches initialMappings: a header whose exact alias is taken is skipped, not given a loose target.
    const loose = !exact && normalized ? looseTarget(normalized) : null
    if (loose && !used.has(loose)) {
      used.add(loose)
      return { header, target: loose }
    }
    return { header, target: 'skip' }
  })
}

/**
 * WI-146: apply `mappingsByFieldName` to the wizard's current mapping once the fields have loaded. Only a column still
 * on the mapping `initialMappings` gave it changes, so nothing the user (or migration mode) set is overwritten, and a
 * built-in another column holds is never given out twice. Returns `current` when nothing changes.
 */
export function applyFieldNameMappings(
  current: ColumnMapping[],
  headers: string[],
  assignedFields: MappableField[],
  orgFields: MappableField[],
): ColumnMapping[] {
  if (current.length !== headers.length) return current
  const initial = initialMappings(headers)
  const wanted = mappingsByFieldName(headers, assignedFields, orgFields)
  const untouched = (index: number) =>
    current[index].target === initial[index].target && current[index].newField === undefined
  const kept = new Set<ImportTarget>()
  current.forEach((mapping, index) => {
    if (!untouched(index) || wanted[index].target === mapping.target) kept.add(mapping.target)
  })
  let changed = false
  const next = current.map((mapping, index) => {
    const want = wanted[index]
    if (!untouched(index) || want.target === mapping.target) return mapping
    if (!want.target.startsWith('custom:') && want.target !== 'create-custom-field' && want.target !== 'skip') {
      if (kept.has(want.target)) return mapping
      kept.add(want.target)
    }
    changed = true
    return want
  })
  return changed ? next : current
}

export interface OwnerCandidate {
  id: string
  name: string
  email: string
}

/**
 * WI-146: the project member an Owner cell names, for migration mode's "Map owners to Testlane users": a member whose
 * email equals the cell, else the one member whose display name equals it (both trimmed, any case). None, or two
 * members with that name, gives undefined (left unassigned).
 */
export function matchOwnerToMember(owner: string, members: OwnerCandidate[]): string | undefined {
  const key = owner.trim().toLowerCase()
  if (!key) return undefined
  const byEmail = members.find((member) => member.email.trim().toLowerCase() === key)
  if (byEmail) return byEmail.id
  const byName = members.filter((member) => member.name.trim().toLowerCase() === key)
  return byName.length === 1 ? byName[0].id : undefined
}
