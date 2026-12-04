/**
 * Which Testlane custom fields a Testiny import writes (WI-141, D8; `docs/product/testiny-import-api.md` §3.7): the
 * fixed names Tom's tool uses, then any other Testiny case field by its display name. Reuses a project field of the
 * same name, else plans its creation. Never `required`. Pure.
 */

import type { FrontendCustomFieldType } from '../../services/CustomFieldService'
import { TESTINY_TYPE_VALUES } from '../import/migration'
import type { TestinyInclude } from './include'
import type { TestinyCustomField } from './types'

/** How a value is converted before it is written. */
export type TestinyValueKind =
  | 'text'
  | 'rich'
  | 'integer'
  | 'float'
  | 'boolean'
  | 'multi'
  | 'dropdown'
  | 'date'
  | 'datetime'
  | 'duration'
  /** N-BUG-47: a Testiny user id, written as that user's name (Text). */
  | 'user'
  /** N-BUG-47: a list of Testiny user ids, written as names (Multi-Select). */
  | 'users'

/** Where a Testlane field's values come from: a Testiny custom field (`cf__<name>`) or a fixed source. */
export type TestinyFieldSource =
  | `cf__${string}`
  | 'testcase_type'
  | 'priority'
  | 'owner'
  | 'created_by'
  | 'modified_by'
  | 'status'
  | 'estimate'

export interface PlannedTestinyField {
  source: TestinyFieldSource
  testlaneName: string
  testlaneType: FrontendCustomFieldType
  asDropdown: boolean
  kind: TestinyValueKind
  /** Known options (dropdown and multi-select); task-03 adds the values each page brings. */
  options: string[]
  /**
   * N-BUG-47: Testiny's value → the label Testiny shows (`fixedValues[].displayValue`), for a field whose values are ids.
   * A value not listed is written as given.
   */
  labels?: Record<string, string>
  /** An existing project field of the same name, or absent: create it. */
  testlaneFieldId?: string
  /**
   * WI-177 (D1): the user mapped this source to an existing Testlane field (`testlaneFieldId`): the fields phase doesn't
   * create it, and the name match per slice doesn't replace it. `onProject: false` is an organisation field the import
   * assigns to the project first.
   */
  mapped?: { onProject: boolean }
}

export interface TestinyFieldPlan {
  fields: PlannedTestinyField[]
  /** `cf__isautomated` maps to the built-in automation status, not a custom field. */
  automationSource: `cf__${string}` | null
  warnings: string[]
  /**
   * N-BUG-52: what the plan did to a Testiny field that a person should hear about (renamed for a clash, dropped,
   * an unknown type read as Text): one import report row each (`title`: the field, `message`: the row).
   */
  notes: Array<{ source: TestinyFieldSource; kind: 'renamed' | 'dropped' | 'unknown-type'; title: string; message: string }>
}

/** A Testlane field already on the project. */
export interface TestlaneFieldSummary {
  id: string
  name: string
  type: FrontendCustomFieldType
  asDropdown?: boolean
}

/** WI-177 (D1): what to do with one planned source. */
export type TestinyFieldChoice =
  | { action: 'create'; name?: string }
  | { action: 'existing'; testlaneFieldId: string }
  | { action: 'skip' }

/**
 * WI-177 (D1): the start's import options. Defaults: keep Testiny's IDs, create missing fields, full rich text, the
 * plan's own choice for every source not in `fieldMapping`.
 */
export interface TestinyImportOptions {
  preserveIds?: boolean
  createFields?: boolean
  richText?: 'full' | 'basic'
  fieldMapping?: Record<string, TestinyFieldChoice>
  /** D7: the parts to bring over (comments, links, plans, milestones, attachments, history); see `include.ts`. */
  include?: TestinyInclude
}

/** A Testlane field an `existing` choice may name: assigned to the project, or an organisation field the import may reuse. */
export interface TestlaneFieldCandidate extends TestlaneFieldSummary {
  onProject: boolean
}

/** Why a planned source isn't imported (WI-177, D4): a report row, not a field. */
export interface SkippedTestinyField {
  source: TestinyFieldSource
  testlaneName: string
  reason: 'creating-off' | 'field-gone'
}

/**
 * WI-176 (D1): the Text field a case's Testiny ID goes into when the case can't keep `TC-<id>`, or when keeping IDs is
 * off. The import fills it, so no Testiny field may be mapped onto it (WI-177): its values would be overwritten.
 */
export const TESTINY_ID_FIELD_NAME = 'Testiny ID'

const isTestinyIdName = (name: string) => name.trim().toLowerCase() === TESTINY_ID_FIELD_NAME.toLowerCase()

const TEXT_LIKE_KINDS: ReadonlySet<TestinyValueKind> = new Set(['text', 'rich', 'dropdown'])

/**
 * WI-177 (D3): whether an existing Testlane field can hold a planned source's values: the same Testlane type, or Text or
 * Multi-Line Text for any text-like kind (text, rich text, dropdown). Dropdown and Multi-Select options grow.
 */
export function testlaneFieldAccepts(field: PlannedTestinyField, testlane: Pick<TestlaneFieldSummary, 'type'>): boolean {
  if (TEXT_LIKE_KINDS.has(field.kind) && (testlane.type === 'Text' || testlane.type === 'Multi-Line Text')) return true
  return testlane.type === field.testlaneType
}

/** How a source's values are converted when they go into `testlane` (an existing field). */
function kindFor(field: PlannedTestinyField, testlane: TestlaneFieldSummary): TestinyValueKind {
  if (!TEXT_LIKE_KINDS.has(field.kind)) return field.kind
  if (testlane.type === 'Text' && testlane.asDropdown) return 'dropdown'
  return field.kind === 'dropdown' ? 'text' : field.kind
}

/** WI-177: the refusal of a mapping onto the "Testiny ID" field. */
export const testinyIdFieldTaken = (source: string) =>
  `${source}: "${TESTINY_ID_FIELD_NAME}" holds each case's Testiny ID, which the import writes there, so another field can't go into it.`

/**
 * WI-177 (D3): the first thing wrong with `fieldMapping` for this plan, naming the source; null when it's fine. Keys
 * must be planned sources; `existing` must name a candidate that accepts the values; a `create` name can't be empty,
 * and no two sources may go into the same Testlane field, counting the `defaults` of the sources the mapping leaves out.
 * Neither may be the "Testiny ID" field, which the import fills itself.
 */
export function testinyFieldChoicesProblem(
  plan: TestinyFieldPlan,
  fieldMapping: Record<string, TestinyFieldChoice> | undefined,
  candidates: TestlaneFieldCandidate[],
  defaults: Readonly<Record<string, TestinyFieldChoice>> = {},
): string | null {
  if (!fieldMapping) return null
  const bySource = new Map(plan.fields.map((f) => [f.source as string, f]))
  const byId = new Map(candidates.map((c) => [c.id, c]))
  const targetIds = new Map<string, string>()
  const createNames = new Map<string, string>()
  // The sources left to their default take their fields first, so a clash names the source the mapping moved.
  for (const field of plan.fields) {
    if (fieldMapping[field.source]) continue
    const choice = defaults[field.source]
    if (choice?.action === 'existing') targetIds.set(choice.testlaneFieldId, field.source)
    if (choice?.action === 'create') createNames.set((choice.name ?? field.testlaneName).trim().toLowerCase(), field.source)
  }
  for (const [source, choice] of Object.entries(fieldMapping)) {
    const field = bySource.get(source)
    if (!field) return `"${source}" isn't a field of this Testiny project.`
    if (choice.action === 'existing') {
      const testlane = byId.get(choice.testlaneFieldId)
      if (!testlane) return `${source}: the chosen Testlane field isn't on this project.`
      if (isTestinyIdName(testlane.name)) return testinyIdFieldTaken(source)
      if (!testlaneFieldAccepts(field, testlane)) return `${source}: "${testlane.name}" (${testlane.type}) can't hold ${field.testlaneType} values.`
      const other = targetIds.get(testlane.id)
      if (other) return `${source}: "${testlane.name}" is already chosen for ${other}.`
      targetIds.set(testlane.id, source)
    } else if (choice.action === 'create') {
      const name = (choice.name ?? field.testlaneName).trim()
      if (!name || name.length > 255) return `${source}: a new field needs a name of 1 to 255 characters.`
      if (isTestinyIdName(name)) return testinyIdFieldTaken(source)
      const other = createNames.get(name.toLowerCase())
      if (other) return `${source}: another field (${other}) is already created as "${name}".`
      createNames.set(name.toLowerCase(), source)
    }
  }
  return null
}

/**
 * WI-177 (D1, D4, D6): the plan with the user's choices applied, run on every slice (the plan is rebuilt each one).
 * `skip` drops the source; `existing` points it at that field (converted for its type); `create` renames it. With
 * `createFields: false`, a source whose choice is `create`, stated or default (`defaultExisting` hasn't got it), is
 * dropped and listed in `skipped`. Pure.
 */
export function applyTestinyFieldChoices(
  plan: TestinyFieldPlan,
  options: Pick<TestinyImportOptions, 'createFields' | 'fieldMapping'> | undefined,
  candidates: TestlaneFieldCandidate[],
  defaultExisting: ReadonlySet<string> = new Set(),
): { plan: TestinyFieldPlan; skipped: SkippedTestinyField[] } {
  const createOff = options?.createFields === false
  const byId = new Map(candidates.map((c) => [c.id, c]))
  const fields: PlannedTestinyField[] = []
  const skipped: SkippedTestinyField[] = []
  for (const field of plan.fields) {
    const choice = options?.fieldMapping?.[field.source]
    if (choice?.action === 'skip') continue
    if (choice?.action === 'existing') {
      const testlane = byId.get(choice.testlaneFieldId)
      if (!testlane) {
        skipped.push({ source: field.source, testlaneName: field.testlaneName, reason: 'field-gone' })
        continue
      }
      fields.push({
        ...field,
        testlaneName: testlane.name,
        testlaneType: testlane.type,
        asDropdown: Boolean(testlane.asDropdown),
        kind: kindFor(field, testlane),
        options: [],
        testlaneFieldId: testlane.id,
        mapped: { onProject: testlane.onProject },
      })
      continue
    }
    const testlaneName = choice?.action === 'create' ? (choice.name ?? field.testlaneName).trim() || field.testlaneName : field.testlaneName
    const isCreate = choice?.action === 'create' || !defaultExisting.has(field.source)
    if (createOff && isCreate) {
      skipped.push({ source: field.source, testlaneName, reason: 'creating-off' })
      continue
    }
    const { testlaneFieldId: _id, ...rest } = field
    fields.push(choice?.action === 'create' ? { ...rest, testlaneName } : field)
  }
  return { plan: { ...plan, fields }, skipped }
}

interface FixedMapping {
  testlaneName: string
  testlaneType: FrontendCustomFieldType
  kind: TestinyValueKind
  asDropdown?: boolean
}

/**
 * N-BUG-48 (Noel, 2026-11-24): Testiny's Summary goes into Testlane's own Summary (the case's description), not a custom
 * field; `testinyCaseToImportItem` writes it.
 */
export const TESTINY_SUMMARY_FIELD = 'cf__summary'

/** §3.7: the Testiny custom fields Tom's guide names, with the same Testlane names. */
export const TESTINY_CUSTOM_FIELD_NAMES: Record<string, FixedMapping> = {
  cf__references: { testlaneName: 'References', testlaneType: 'Multi-Line Text', kind: 'rich' },
  cf__reviewcomments: { testlaneName: 'Review Comments', testlaneType: 'Multi-Line Text', kind: 'rich' },
  cf__ursids: { testlaneName: 'URS IDs', testlaneType: 'Multi-Line Text', kind: 'rich' },
  cf__automationref: { testlaneName: 'Automation Ref', testlaneType: 'Text', kind: 'text' },
  cf__testrailid: { testlaneName: 'TestRail ID', testlaneType: 'Text', kind: 'text' },
  cf__teamtag: { testlaneName: 'Team Tag', testlaneType: 'Text', kind: 'text' },
  cf__efeasibilitytags: { testlaneName: 'eFeasibility Tags', testlaneType: 'Multi-Select', kind: 'multi' },
}

export const TESTINY_AUTOMATION_FIELD = 'cf__isautomated'

/** §3.5-§3.7: fields every Testiny import writes, whatever custom fields Testiny has. */
export const TESTINY_FIXED_FIELDS: Array<FixedMapping & { source: TestinyFieldSource; options?: string[] }> = [
  // N-BUG-53: "Testiny Type", so it never sits beside Testlane's built-in Type under the same label.
  { source: 'testcase_type', testlaneName: 'Testiny Type', testlaneType: 'Text', kind: 'dropdown', asDropdown: true, options: TESTINY_TYPE_VALUES },
  { source: 'priority', testlaneName: 'Testiny Priority', testlaneType: 'Number (integer)', kind: 'integer' },
  { source: 'owner', testlaneName: 'Testiny Owner', testlaneType: 'Text', kind: 'text' },
  { source: 'created_by', testlaneName: 'Testiny Created By', testlaneType: 'Text', kind: 'text' },
  { source: 'modified_by', testlaneName: 'Testiny Modified By', testlaneType: 'Text', kind: 'text' },
  // WI-186 task-03: Testiny's built-in Status (options: the values seen, and Testiny's own list when it gives one) and
  // Estimate (Testlane stores a duration as text: Testiny's value as given, a number of minutes as `<n>m`).
  { source: 'status', testlaneName: 'Status', testlaneType: 'Text', kind: 'dropdown', asDropdown: true },
  { source: 'estimate', testlaneName: 'Estimate', testlaneType: 'Duration', kind: 'duration' },
]

/** Testiny's built-in case fields that a fixed source above carries, by `custom-field/all` name. */
const BUILTIN_FIXED_SOURCES: Partial<Record<string, TestinyFieldSource>> = { status: 'status', estimate: 'estimate' }

/** A Testiny field type to a Testlane type (Planner table, task-02). Unknown types become Text with a warning. */
export function testlaneTypeForTestinyType(type: string | undefined): (FixedMapping & { known: boolean }) | null {
  const t = normalisedTestinyType(type)
  const make = (testlaneType: FrontendCustomFieldType, kind: TestinyValueKind, asDropdown = false) => ({
    testlaneName: '',
    testlaneType,
    kind,
    asDropdown,
    known: true,
  })
  // a self-hosted Testiny Server: `text` holds a slate document (rich), `string` a plain value (samples, 2026-10-29).
  if (['text', 'richtext', 'rich', 'multilinetext', 'multiline', 'textarea', 'longtext', 'html'].includes(t)) return make('Multi-Line Text', 'rich')
  if (['string', 'singlelinetext', 'shorttext'].includes(t)) return make('Text', 'text')
  if (['integer', 'int'].includes(t)) return make('Number (integer)', 'integer')
  if (['number', 'float', 'decimal', 'double', 'numeric'].includes(t)) return make('Number (float)', 'float')
  if (['boolean', 'bool', 'checkbox'].includes(t)) return make('Boolean', 'boolean')
  if (['list', 'multiselect', 'multilist', 'tags', 'multidropdown', 'multiselectdropdown', 'stringlist'].includes(t)) {
    return make('Multi-Select', 'multi')
  }
  if (['dropdown', 'select', 'singleselect', 'enum', 'option'].includes(t)) return make('Text', 'dropdown', true)
  // N-BUG-47 (inferred, unconfirmed on a real instance): a type naming users holds Testiny user ids.
  if (t.includes('user')) return isUserListType(t) ? make('Multi-Select', 'users') : make('Text', 'user')
  if (t === 'date') return make('Date', 'date')
  if (['datetime', 'timestamp', 'dateandtime'].includes(t)) return make('Date & Time', 'datetime')
  return { ...make('Text', 'text'), known: false }
}

/** A Testiny field type as `testlaneTypeForTestinyType` compares it: lower case, no spaces, dashes or underscores. */
export function normalisedTestinyType(type: string | undefined): string {
  return String(type ?? '').toLowerCase().replace(/[\s_-]/g, '')
}

/** N-BUG-47: a user type that holds several users (`userlist`, `multiuser`, `users`). */
const isUserListType = (t: string) => t.includes('list') || t.includes('multi') || t.endsWith('users')

/**
 * N-BUG-47: Testiny's value → its label, from `options.fixedValues[]` entries whose `displayValue` is a non-empty
 * string other than the value; undefined when none has one.
 */
export function testinyValueLabels(field: TestinyCustomField): Record<string, string> | undefined {
  const fixed = Array.isArray(field.options?.fixedValues) ? field.options!.fixedValues! : []
  const labels: Record<string, string> = {}
  for (const entry of fixed) {
    if (entry?.value === null || entry?.value === undefined) continue
    const value = String(entry.value).trim()
    const label = typeof entry.displayValue === 'string' ? entry.displayValue.trim() : ''
    if (value && label && label !== value && !(value in labels)) labels[value] = label
  }
  return Object.keys(labels).length > 0 ? labels : undefined
}

/**
 * The values a field lists, as labels (N-BUG-47): `options.fixedValues[]` on a self-hosted Testiny Server (its `displayValue` when it
 * has one, else its `value`), `options.values` as assumed before.
 */
const optionValues = (field: TestinyCustomField): string[] => {
  const labels = testinyValueLabels(field) ?? {}
  const fixed = Array.isArray(field.options?.fixedValues) ? field.options!.fixedValues!.map((v) => v?.value) : []
  const values = Array.isArray(field.options?.values) ? field.options!.values! : []
  return [
    ...new Set(
      [...fixed, ...values]
        .filter((v) => v !== null && v !== undefined)
        .map((v) => String(v).trim())
        .filter(Boolean)
        .map((v) => labels[v] ?? v),
    ),
  ]
}

/**
 * The Testlane fields to create or reuse. `testinyFields` is Testiny's `custom-field/all` list (case fields only are
 * used); `testlaneFields` the fields already on the target project. Names match case-insensitively, as Testlane's
 * unique-name check does.
 */
export function planTestinyFields(testinyFields: TestinyCustomField[], testlaneFields: TestlaneFieldSummary[]): TestinyFieldPlan {
  const warnings: string[] = []
  const notes: TestinyFieldPlan['notes'] = []
  const byName = new Map(testlaneFields.map((f) => [f.name.trim().toLowerCase(), f]))
  const fields: PlannedTestinyField[] = []
  const taken = new Set<string>()
  let automationSource: TestinyFieldPlan['automationSource'] = null

  /**
   * N-BUG-52: a name another source already has is renamed `<name> (<Testiny field name>)` when `testinyName` is given,
   * with a note; dropped with a note only when that name is taken too (or there is none to rename by).
   */
  const add = (planned: Omit<PlannedTestinyField, 'testlaneFieldId'>, testinyName?: string) => {
    let key = planned.testlaneName.toLowerCase()
    if (taken.has(key)) {
      const original = planned.testlaneName
      const renamed = testinyName ? `${original.slice(0, 255 - testinyName.length - 3)} (${testinyName})` : ''
      if (!renamed || taken.has(renamed.toLowerCase())) {
        warnings.push(`FIELD_NAME_TAKEN:${planned.source}:${planned.testlaneName}`)
        notes.push({
          source: planned.source,
          kind: 'dropped',
          title: original,
          message: renamed
            ? `Warning: Testiny field "${original}" not imported: other fields already have the names "${original}" and "${renamed}".`
            : `Warning: Testiny field "${original}" not imported: another field already has that name.`,
        })
        return
      }
      warnings.push(`FIELD_RENAMED:${planned.source}:${renamed}`)
      notes.push({ source: planned.source, kind: 'renamed', title: original, message: `Warning: Testiny field "${original}" is imported as "${renamed}": another field already has that name.` })
      planned = { ...planned, testlaneName: renamed }
      key = renamed.toLowerCase()
    }
    taken.add(key)
    const existing = byName.get(key)
    if (existing && (existing.type !== planned.testlaneType || Boolean(existing.asDropdown) !== planned.asDropdown)) {
      warnings.push(`FIELD_TYPE_MISMATCH:${planned.testlaneName}`)
    }
    fields.push(existing ? { ...planned, testlaneFieldId: existing.id } : planned)
  }

  // A built-in field Testiny lists with its values (Status) gives the fixed source its options, as labels (N-BUG-47).
  const builtinOptions = new Map<TestinyFieldSource, string[]>()
  const builtinLabels = new Map<TestinyFieldSource, Record<string, string>>()
  for (const field of testinyFields) {
    const source = field?.is_builtin && field.name ? BUILTIN_FIXED_SOURCES[field.name.toLowerCase()] : undefined
    if (source && (!field.table || /test_?case/i.test(field.table))) {
      builtinOptions.set(source, optionValues(field))
      const labels = testinyValueLabels(field)
      if (labels) builtinLabels.set(source, labels)
    }
  }
  for (const fixed of TESTINY_FIXED_FIELDS) {
    const listed = fixed.kind === 'dropdown' ? (builtinOptions.get(fixed.source) ?? []) : []
    const labels = fixed.kind === 'dropdown' ? builtinLabels.get(fixed.source) : undefined
    add({
      source: fixed.source,
      testlaneName: fixed.testlaneName,
      testlaneType: fixed.testlaneType,
      asDropdown: fixed.asDropdown ?? false,
      kind: fixed.kind,
      options: [...new Set([...(fixed.options ?? []), ...listed])],
      ...(labels ? { labels } : {}),
    })
  }

  for (const field of testinyFields) {
    if (!field?.name) continue
    if (field.table && !/test_?case/i.test(field.table)) continue
    // Testiny's built-in case fields (`priority`, `testcase_type`) are the fixed sources above, not custom fields.
    if (field.is_builtin) continue
    const source = `cf__${field.name.toLowerCase()}` as const
    if (source === TESTINY_AUTOMATION_FIELD) {
      automationSource = source
      continue
    }
    // N-BUG-48: the case's own Summary, not a field.
    if (source === TESTINY_SUMMARY_FIELD) continue
    const labels = testinyValueLabels(field)
    const fixed = TESTINY_CUSTOM_FIELD_NAMES[source]
    if (fixed) {
      add(
        { source, ...fixed, asDropdown: fixed.asDropdown ?? false, options: fixed.kind === 'multi' ? optionValues(field) : [], ...(labels ? { labels } : {}) },
        field.name,
      )
      continue
    }
    let mapped = testlaneTypeForTestinyType(field.type)!
    const testlaneName = String(field.display_name ?? field.name).trim().slice(0, 255) || field.name
    if (!mapped.known) {
      warnings.push(`UNKNOWN_FIELD_TYPE:${source}:${field.type ?? ''}`)
      // N-BUG-52: never a silent change: the report says the field came over as Text.
      notes.push({ source, kind: 'unknown-type', title: testlaneName, message: `Warning: Testiny field "${testlaneName}" has a type Testlane doesn't know (${field.type ?? 'none'}), so it is imported as Text.` })
    }
    // A plain field with a list of allowed values is a dropdown in Testiny (a "Team Test Suite").
    if (mapped.kind === 'text' && mapped.known && optionValues(field).length > 0) mapped = { ...mapped, kind: 'dropdown', asDropdown: true }
    add(
      {
        source,
        testlaneName,
        testlaneType: mapped.testlaneType,
        asDropdown: mapped.asDropdown ?? false,
        kind: mapped.kind,
        options: mapped.kind === 'multi' || mapped.kind === 'dropdown' ? optionValues(field) : [],
        ...(labels && (mapped.kind === 'multi' || mapped.kind === 'dropdown' || mapped.kind === 'text') ? { labels } : {}),
      },
      field.name,
    )
  }

  return { fields, automationSource, warnings, notes }
}
