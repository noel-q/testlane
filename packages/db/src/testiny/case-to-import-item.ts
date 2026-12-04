/**
 * A Testiny test case to the item `importCasesBulk` takes (WI-141, D6; `docs/product/testiny-import-api.md` §3.3-
 * §3.7), with the same title, folder, `TC-<id>` ref, preconditions, steps, priority, owner, dates and custom-field
 * values Tom's tool would send. Pure: the caller passes the folder, user and field maps. Anything unexpected is a
 * warning on the item, never a throw: one odd case must not stop the rest.
 *
 * A Text case is a Text-template item (`template: 'text'`, `stepsText`, `expectedResultText`) and never steps; a BDD
 * case (none on a self-hosted Testiny) is one too, its scenarios in `stepsText` with a `BDD_AS_TEXT` warning (WI-135).
 */

import type { CasePriority, CaseStepIO } from '../../services/TestCaseService'
import type { CustomFieldInputValue, CustomFieldValueMap } from '../../services/CustomFieldService'
import type { ImportCaseItem } from '../../services/ImportBulkService'
import { MAX_CASE_STEPS } from '../import/limits'
import {
  childNodes,
  testinyDocumentToMarkdown,
  testinyDocumentToPlainText,
  testinyImageNodes,
  testinyNodesToMarkdown,
  type RichTextMode,
  type TestinyDocumentOptions,
  type TestinyNode,
} from './document-to-markdown'
import { TESTINY_SUMMARY_FIELD, type PlannedTestinyField, type TestinyFieldPlan, type TestinyFieldSource } from './field-plan'
import type { TestinyTestCase, TestinyUserProfile } from './types'

export const TESTINY_EXTERNAL_SOURCE = 'testiny'
const TITLE_MAX = 500
const NO_ACTION = '(no action)'

/**
 * Testiny's priority integer to Testlane's (§3.5, proposed until Tom's workbook mapping, Q5). One constant, so his
 * mapping is a one-line change. Anything else, or none, is `medium`; the raw integer also goes to "Testiny Priority".
 */
export const TESTINY_PRIORITY_MAP: Record<number, CasePriority> = { 1: 'high', 2: 'medium', 3: 'low' }
export const TESTINY_PRIORITY_DEFAULT: CasePriority = 'medium'

/** A Testiny user, and the Testlane user of the organisation with the same email when there is one. */
export interface TestinyUserRef {
  name?: string | null
  email?: string | null
  testlaneUserId?: string | null
}

export interface TestinyCaseContext {
  /** Testiny folder id → Testlane folder id. */
  folderIdByTestinyId: Map<number, string>
  /** Testiny case id → its Testiny folder id (Testiny links them by mapping, not on the case). */
  testinyFolderIdByCaseId: Map<number, number>
  /** Testiny user id → the user, matched to Testlane by email (`matchTestinyUsers`). */
  users: Map<number, TestinyUserRef>
  fieldPlan: TestinyFieldPlan
  /** `TESTINY_RICH_TEXT_DEFAULT` unless a caller chooses (task-03). */
  richText: RichTextMode
  /** WI-185 task-02: images the import has stored (`![](attachment:<id>)`), and those a later phase will store. */
  imageRef?: TestinyDocumentOptions['imageRef']
  deferImage?: TestinyDocumentOptions['deferImage']
}

export interface TestinyCaseConversion {
  /** Null when the case is skipped (`skipped` says why). */
  item: ImportCaseItem | null
  skipped?: { code: 'NO_ID'; message: string }
  /** Dropdown and multi-select values this case uses, per Testlane field name, for task-03 to add as options first. */
  optionValues: Record<string, string[]>
  warnings: string[]
}

/**
 * BUG-389: user profiles as the user rows `matchTestinyUsers` takes, keyed by `user_id` (the id cases carry), never
 * the profile's own `id`, which looks like a user id and would match the wrong person. A row without a numeric
 * `user_id` is skipped. Names: `first_name`/`last_name`, else a `display_name` or `name` string as the first name.
 */
export function usersFromProfiles(
  rows: TestinyUserProfile[],
): Array<{ id: number; email: string | null; first_name: string | null; last_name: string | null }> {
  const out: Array<{ id: number; email: string | null; first_name: string | null; last_name: string | null }> = []
  for (const row of rows) {
    if (typeof row?.user_id !== 'number' || !Number.isFinite(row.user_id)) continue
    const first = typeof row.first_name === 'string' ? row.first_name : null
    const last = typeof row.last_name === 'string' ? row.last_name : null
    const fallback = typeof row.display_name === 'string' ? row.display_name : typeof row.name === 'string' ? row.name : null
    out.push({
      id: row.user_id,
      email: typeof row.email === 'string' ? row.email : null,
      first_name: first || last ? first : fallback,
      last_name: first || last ? last : null,
    })
  }
  return out
}

/** Testiny users to Testlane users of the organisation by email, case-insensitive. */
export function matchTestinyUsers(
  testinyUsers: Array<{ id?: number; email?: string | null; first_name?: string | null; last_name?: string | null }>,
  testlaneUsers: Array<{ id: string; email: string }>,
): Map<number, TestinyUserRef> {
  const testlaneByEmail = new Map(testlaneUsers.map((u) => [u.email.trim().toLowerCase(), u.id]))
  const out = new Map<number, TestinyUserRef>()
  for (const user of testinyUsers) {
    if (typeof user?.id !== 'number') continue
    const email = user.email?.trim() || null
    const name = [user.first_name, user.last_name].filter(Boolean).join(' ').trim() || null
    out.set(user.id, { name, email, testlaneUserId: email ? (testlaneByEmail.get(email.toLowerCase()) ?? null) : null })
  }
  return out
}

function describeUser(id: number, users: Map<number, TestinyUserRef>): string {
  const user = users.get(id)
  if (!user) return `Testiny user ${id}`
  if (user.name && user.email) return `${user.name} <${user.email}>`
  return user.email ?? user.name ?? `Testiny user ${id}`
}

/** An ISO date-time Testlane's import accepts (`Z` or an offset), else undefined. */
function importDate(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined
  const ms = Date.parse(value)
  if (!Number.isFinite(ms)) return undefined
  return new Date(ms).toISOString()
}

interface StepRow {
  action: unknown
  expected: unknown
}

const ACTION_KEYS = ['step', 'action', 'text', 'content', 'description']
const EXPECTED_KEYS = ['expected', 'expected_result', 'expectedResult', 'result', 'expected_text']

function pick(obj: Record<string, unknown>, keys: string[]): unknown {
  for (const key of keys) if (obj[key] !== undefined) return obj[key]
  return undefined
}

const tagOf = (node: unknown): string =>
  node && typeof node === 'object' ? String((node as TestinyNode).t ?? (node as TestinyNode).type ?? '').toLowerCase() : ''

function rowFromStepNode(node: Record<string, unknown>): StepRow {
  const action = pick(node, ACTION_KEYS)
  const expected = pick(node, EXPECTED_KEYS)
  if (action !== undefined || expected !== undefined) return { action, expected }
  const children = childNodes(node as TestinyNode) ?? []
  const byTag = (re: RegExp) => children.find((c) => re.test(tagOf(c)))
  const actionNode = byTag(/action|^step-?text$|^step-?content$/) ?? children[0]
  const expectedNode = byTag(/expect|result/) ?? (children.length > 1 ? children[1] : undefined)
  return {
    action: actionNode ? (childNodes(actionNode) ?? actionNode) : undefined,
    expected: expectedNode ? (childNodes(expectedNode) ?? expectedNode) : undefined,
  }
}

function findNodes(root: unknown, match: (tag: string) => boolean): TestinyNode[] {
  const out: TestinyNode[] = []
  const visit = (node: unknown) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) return node.forEach(visit)
    if (match(tagOf(node))) {
      out.push(node as TestinyNode)
      return
    }
    visit(childNodes(node as TestinyNode))
  }
  visit(root)
  return out
}

/**
 * The step rows of a STEPS case's `content_text`. On a self-hosted Testiny Server (samples, 2026-10-29) it is a slate document holding
 * one two-column table (`t`): each `tr` a step, the first `td` the action, the second the expected result. Also
 * accepted, for other versions: an array of `{ step, expected }`-like rows, `{ steps: [...] }`, or a document with
 * `step` nodes. Anything else becomes one step with the whole text and `STEPS_SHAPE_UNKNOWN`.
 */
function stepRows(content: unknown, warnings: string[]): StepRow[] {
  let value = content
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return []
    try {
      value = JSON.parse(trimmed)
    } catch {
      warnings.push('STEPS_SHAPE_UNKNOWN')
      return [{ action: content, expected: undefined }]
    }
  }
  if (value === null || value === undefined) return []
  if (!Array.isArray(value) && typeof value === 'object' && Array.isArray((value as { steps?: unknown }).steps)) {
    value = (value as { steps: unknown[] }).steps
  }
  if (Array.isArray(value) && value.every((v) => v && typeof v === 'object' && !Array.isArray(v))) {
    const rows = value as Record<string, unknown>[]
    if (rows.every((r) => pick(r, ACTION_KEYS) !== undefined || pick(r, EXPECTED_KEYS) !== undefined || tagOf(r).includes('step'))) {
      return rows.map(rowFromStepNode)
    }
  }
  const stepNodes = findNodes(value, (tag) => tag === 'step' || tag === 'teststep' || tag === 'test-step')
  if (stepNodes.length > 0) return stepNodes.map((n) => rowFromStepNode(n as Record<string, unknown>))

  const tables = findNodes(value, (tag) => tag === 'table' || tag === 't')
  if (tables.length === 1) {
    const rows = findNodes(childNodes(tables[0]), (tag) => tag === 'row' || tag === 'tr')
      .map((row) => (childNodes(row) ?? []).filter((c) => ['cell', 'td', 'th'].includes(tagOf(c))))
      .filter((cells) => cells.length >= 2)
    if (rows.length > 0) {
      // A header row only when its cells are bare labels: Testiny's step tables have none, and a real step such as
      // "Step 1" / "Result 1" must never be taken for one.
      const header = rows[0].map((c) => testinyDocumentToPlainText(childNodes(c) ?? []).trim().toLowerCase())
      const isHeader = /^(#|no\.?|steps?|actions?|step action|test steps?)$/.test(header[0] ?? '') && /^(expected( results?)?|results?|expected outcome)$/.test(header[1] ?? '')
      const body = isHeader ? rows.slice(1) : rows
      return body.map((cells) => ({ action: childNodes(cells[0]) ?? [], expected: childNodes(cells[1]) ?? [] }))
    }
  }
  warnings.push('STEPS_SHAPE_UNKNOWN')
  return [{ action: value, expected: undefined }]
}

function richText(value: unknown, options: TestinyDocumentOptions, warnings: string[]): string {
  if (value === undefined || value === null) return ''
  const isNodeList = Array.isArray(value) || (typeof value === 'object' && value !== null)
  const result = isNodeList
    ? testinyNodesToMarkdown(value as TestinyNode | TestinyNode[], options)
    : testinyDocumentToMarkdown(value, options)
  for (const w of result.warnings) if (!warnings.includes(w)) warnings.push(w)
  return result.text
}

/** Steps past the last allowed one go into its action, numbered (§3.4). */
function capSteps(steps: CaseStepIO[], warnings: string[]): CaseStepIO[] {
  if (steps.length <= MAX_CASE_STEPS) return steps
  const kept = steps.slice(0, MAX_CASE_STEPS - 1)
  const rest = steps.slice(MAX_CASE_STEPS - 1)
  const action = rest
    .map((step, i) => {
      const n = MAX_CASE_STEPS + i
      const expected = step.expectedResult ? `\nExpected: ${step.expectedResult}` : ''
      return `${n}. ${step.action}${expected}`
    })
    .join('\n')
  warnings.push(`STEPS_MERGED:${steps.length}`)
  return [...kept, { action, expectedResult: null }]
}

/**
 * N-BUG-47: a Testiny user id as the user's name, else their email, else `Testiny user <id>`; never `describeUser`'s
 * `name <email>` owner form. A value that isn't an id is kept as given.
 */
function userLabel(raw: unknown, users: Map<number, TestinyUserRef>): string {
  const text = testinyDocumentToPlainText(raw).trim()
  const id = typeof raw === 'number' ? raw : /^\d+$/.test(text) ? Number(text) : NaN
  if (!Number.isInteger(id) || id <= 0) return text
  const user = users.get(id)
  return user?.name || user?.email || `Testiny user ${id}`
}

/** N-BUG-47: a value as the label Testiny shows for it, when the field lists one. */
const labelOf = (value: string, field: PlannedTestinyField) => field.labels?.[value.trim()] ?? value

/** A Testiny list value (an array, a JSON array string or a comma list) as its items. */
function listItems(raw: unknown): unknown[] {
  let list: unknown = raw
  if (typeof raw === 'string') {
    try {
      list = raw.trim().startsWith('[') ? JSON.parse(raw) : raw.split(',')
    } catch {
      list = raw.split(',')
    }
  }
  return Array.isArray(list) ? list : [list]
}

function addOption(out: Record<string, string[]>, field: PlannedTestinyField, values: string[]) {
  const list = (out[field.testlaneName] ??= [])
  for (const v of values) if (v && !list.includes(v)) list.push(v)
}

/** A Testiny value to what Testlane stores for the field's kind; `undefined` means leave the field unset. */
function fieldValue(
  raw: unknown,
  field: PlannedTestinyField,
  mode: TestinyDocumentOptions,
  warnings: string[],
  users: Map<number, TestinyUserRef>,
): CustomFieldInputValue | undefined {
  if (raw === null || raw === undefined || raw === '' || (Array.isArray(raw) && raw.length === 0)) return undefined
  switch (field.kind) {
    case 'rich': {
      const text = richText(raw, mode, warnings)
      return text || undefined
    }
    case 'text':
    case 'dropdown': {
      // A slate JSON string (Testiny's rich fields) is read as plain text, never written raw; an id as its label.
      const text = testinyDocumentToPlainText(raw)
      return text ? labelOf(text, field).slice(0, 65535) : undefined
    }
    case 'user': {
      const name = userLabel(raw, users)
      return name ? name.slice(0, 65535) : undefined
    }
    case 'users': {
      const names = listItems(raw).map((v) => userLabel(v, users)).filter(Boolean)
      return names.length ? [...new Set(names)] : undefined
    }
    case 'integer':
    case 'float': {
      const n = typeof raw === 'number' ? raw : Number(String(raw).trim())
      if (!Number.isFinite(n)) {
        warnings.push(`FIELD_VALUE_DROPPED:${field.testlaneName}`)
        return undefined
      }
      return field.kind === 'integer' ? Math.trunc(n) : n
    }
    case 'duration': {
      // Testlane stores a duration as text: a number is Testiny's minutes (`30m`), anything else is kept as given.
      if (typeof raw === 'number') return Number.isFinite(raw) ? `${raw}m` : undefined
      const text = testinyDocumentToPlainText(raw).trim()
      if (/^\d+(\.\d+)?$/.test(text)) return `${text}m`
      return text ? text.slice(0, 255) : undefined
    }
    case 'boolean': {
      if (typeof raw === 'boolean') return raw
      const s = String(raw).trim().toLowerCase()
      if (['true', '1', 'yes'].includes(s)) return true
      if (['false', '0', 'no'].includes(s)) return false
      warnings.push(`FIELD_VALUE_DROPPED:${field.testlaneName}`)
      return undefined
    }
    case 'multi': {
      const values = listItems(raw)
        .map((v) => String(v).trim())
        .filter(Boolean)
        .map((v) => labelOf(v, field))
      return values.length ? [...new Set(values)] : undefined
    }
    case 'date': {
      const iso = importDate(raw) ?? (typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.trim()) ? raw.trim() : undefined)
      if (!iso) warnings.push(`FIELD_VALUE_DROPPED:${field.testlaneName}`)
      return iso ? iso.slice(0, 10) : undefined
    }
    case 'datetime': {
      const iso = importDate(raw)
      if (!iso) warnings.push(`FIELD_VALUE_DROPPED:${field.testlaneName}`)
      return iso
    }
  }
}

/** N-BUG-48: the line between Testiny's Summary and its description when a case has both. */
export const TESTINY_DESCRIPTION_LABEL = '**Testiny description:**'

export function testinyCaseToImportItem(testinyCase: TestinyTestCase, ctx: TestinyCaseContext): TestinyCaseConversion {
  const warnings: string[] = []
  const docOptions: TestinyDocumentOptions = { richText: ctx.richText, imageRef: ctx.imageRef, deferImage: ctx.deferImage }
  const optionValues: Record<string, string[]> = {}
  const id = testinyCase?.id
  if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0) {
    return { item: null, skipped: { code: 'NO_ID', message: 'The Testiny case has no id.' }, optionValues, warnings }
  }

  const template = String(testinyCase.template ?? 'STEPS').toUpperCase()
  const isText = template === 'TEXT' || template === 'BDD'
  if (template === 'BDD') warnings.push('BDD_AS_TEXT')
  else if (!isText && template !== 'STEPS') warnings.push(`UNKNOWN_TEMPLATE:${template}`)

  // Title: plain text, 1-500; a longer one is cut and kept in full at the top of the description (§3.3).
  let title = testinyDocumentToPlainText(testinyCase.title).replace(/\s+/g, ' ').trim()
  let fullTitleNote = ''
  if (!title) {
    title = `Testiny case ${id}`
    warnings.push('TITLE_MISSING')
  } else if ([...title].length > TITLE_MAX) {
    fullTitleNote = `**Full title:** ${richText(title, docOptions, warnings)}`
    title = [...title].slice(0, TITLE_MAX).join('')
    warnings.push('TITLE_TRUNCATED')
  }

  // N-BUG-48 (Noel, 2026-11-24): Testiny's Summary is Testlane's own Summary (the description); a case with both keeps
  // Testiny's description after it under a label.
  const summary = richText((testinyCase as Record<string, unknown>)[TESTINY_SUMMARY_FIELD], docOptions, warnings)
  const testinyDescription = richText(testinyCase.description, docOptions, warnings)
  const body = summary && testinyDescription ? `${summary}\n\n${TESTINY_DESCRIPTION_LABEL}\n\n${testinyDescription}` : summary || testinyDescription
  const description = [fullTitleNote, body].filter(Boolean).join('\n\n')
  const preconditions = richText(testinyCase.precondition_text, docOptions, warnings)

  // A Text item sends no `steps` key: `template: 'text'` with steps is a TEMPLATE_MISMATCH item error.
  const stepsText = isText
    ? richText(template === 'BDD' ? testinyCase.bdd_scenarios_text : testinyCase.steps_text, docOptions, warnings)
    : ''
  const expectedResultText = template === 'TEXT' ? richText(testinyCase.expected_result_text, docOptions, warnings) : ''
  const steps: CaseStepIO[] = []
  for (const row of isText ? [] : stepRows(testinyCase.content_text, warnings)) {
    const action = richText(row.action, docOptions, warnings)
    const expected = richText(row.expected, docOptions, warnings)
    if (!action && !expected) continue
    steps.push({ action: action || NO_ACTION, expectedResult: expected || null })
  }

  const priorityRaw = typeof testinyCase.priority === 'number' ? testinyCase.priority : null
  const priority = priorityRaw !== null ? (TESTINY_PRIORITY_MAP[priorityRaw] ?? TESTINY_PRIORITY_DEFAULT) : TESTINY_PRIORITY_DEFAULT

  const testinyFolderId = ctx.testinyFolderIdByCaseId.get(id)
  let folderId: string | null = null
  if (testinyFolderId !== undefined) {
    folderId = ctx.folderIdByTestinyId.get(testinyFolderId) ?? null
    if (folderId === null) warnings.push(`FOLDER_UNKNOWN:${testinyFolderId}`)
  }

  // Owner and authors: a Testlane user of the organisation by email, else a text field (§3.7).
  const fixedValues: Partial<Record<TestinyFieldSource, unknown>> = {
    testcase_type: testinyCase.testcase_type,
    priority: priorityRaw,
    // WI-186 task-03: Testiny's built-in Status and Estimate.
    status: testinyCase.status,
    estimate: testinyCase.estimate,
  }
  let assignedTo: string | undefined
  if (typeof testinyCase.owner_user_id === 'number') {
    const owner = ctx.users.get(testinyCase.owner_user_id)
    const ownerName = typeof testinyCase.$owner_name === 'string' ? testinyCase.$owner_name.trim() : ''
    if (owner?.testlaneUserId) assignedTo = owner.testlaneUserId
    else if (owner) fixedValues.owner = describeUser(testinyCase.owner_user_id, ctx.users)
    // No user list (a key that can't read users): the name the case carries.
    else if (ownerName) fixedValues.owner = ownerName
    else {
      fixedValues.owner = describeUser(testinyCase.owner_user_id, ctx.users)
      warnings.push(`OWNER_UNKNOWN:${testinyCase.owner_user_id}`)
    }
  }
  let createdBy: string | undefined
  if (typeof testinyCase.created_by === 'number') {
    const author = ctx.users.get(testinyCase.created_by)
    if (author?.testlaneUserId) createdBy = author.testlaneUserId
    else fixedValues.created_by = describeUser(testinyCase.created_by, ctx.users)
  }
  // Testlane has no "modified by" column, so the modifier is always kept in the text field.
  if (typeof testinyCase.modified_by === 'number') fixedValues.modified_by = describeUser(testinyCase.modified_by, ctx.users)

  const customFieldValues: CustomFieldValueMap = {}
  for (const field of ctx.fieldPlan.fields) {
    const raw = field.source.startsWith('cf__')
      ? (testinyCase as Record<string, unknown>)[field.source]
      : fixedValues[field.source]
    const value = fieldValue(raw, field, docOptions, warnings, ctx.users)
    if (value === undefined) continue
    if ((field.kind === 'dropdown' || (field.kind === 'user' && field.asDropdown)) && typeof value === 'string') addOption(optionValues, field, [value])
    if ((field.kind === 'multi' || field.kind === 'users') && Array.isArray(value)) addOption(optionValues, field, value as string[])
    if (!field.testlaneFieldId) {
      warnings.push(`FIELD_NOT_READY:${field.testlaneName}`)
      continue
    }
    customFieldValues[field.testlaneFieldId] = value
  }

  // D16: `cf__isautomated` is the built-in automation status, written with the case.
  let automationStatus: ImportCaseItem['automationStatus']
  if (ctx.fieldPlan.automationSource) {
    const raw = (testinyCase as Record<string, unknown>)[ctx.fieldPlan.automationSource]
    if (raw === true || raw === 'true' || raw === 1) automationStatus = 'automated'
    else if (raw === false || raw === 'false' || raw === 0) automationStatus = 'manual'
  }

  const createdAt = importDate(testinyCase.created_at)
  const updatedAt = importDate(testinyCase.modified_at)
  if (testinyCase.created_at && !createdAt) warnings.push('CREATED_AT_DROPPED')
  if (testinyCase.modified_at && !updatedAt) warnings.push('MODIFIED_AT_DROPPED')

  const item: ImportCaseItem = {
    externalSource: TESTINY_EXTERNAL_SOURCE,
    externalId: String(id),
    caseRef: `TC-${id}`,
    title,
    folderId,
    priority,
    creationSource: 'import',
    ...(isText
      ? {
          template: 'text' as const,
          ...(stepsText ? { stepsText } : {}),
          ...(expectedResultText ? { expectedResultText } : {}),
        }
      : { steps: capSteps(steps, warnings) }),
    ...(preconditions ? { preconditions } : {}),
    ...(description ? { description } : {}),
    ...(assignedTo ? { assignedTo } : {}),
    ...(Object.keys(customFieldValues).length ? { customFieldValues } : {}),
    ...(createdAt ? { createdAt } : {}),
    ...(createdBy ? { createdBy } : {}),
    ...(updatedAt ? { updatedAt } : {}),
    ...(automationStatus ? { automationStatus } : {}),
  }
  return { item, optionValues, warnings }
}

/** WI-185 task-02: the case's text fields that may hold images (descriptions, steps, Text bodies, custom fields). */
export function testinyCaseImageNodes(testinyCase: TestinyTestCase): TestinyNode[] {
  const record = testinyCase as unknown as Record<string, unknown>
  const keys = ['description', 'precondition_text', 'steps_text', 'expected_result_text', 'bdd_scenarios_text', 'content_text']
  const sources = [...keys, ...Object.keys(record).filter((k) => k.startsWith('cf__'))]
  return sources.flatMap((k) => (typeof record[k] === 'string' || (record[k] && typeof record[k] === 'object') ? testinyImageNodes(record[k]) : []))
}

