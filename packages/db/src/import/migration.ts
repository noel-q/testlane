import type { CaseTemplate } from '../case-template'
import { MAX_CASE_STEPS, MAX_CASE_STEPS_MESSAGE } from './limits'

/** Testiny CF-12 Type options (raw stored value → display). Default is Manual. */
export const TESTINY_TYPE_OPTIONS: Array<{ raw: string; label: string }> = [
  { raw: 'ACCEPTANCE', label: 'Acceptance' },
  { raw: 'ACCESSIBILITY', label: 'Accessibility' },
  { raw: 'FUNCTIONAL', label: 'Functional' },
  { raw: 'OTHER', label: 'Other' },
  { raw: 'PERFORMANCE', label: 'Performance' },
  { raw: 'REGRESSION', label: 'Regression' },
  { raw: 'SECURITY', label: 'Security' },
  { raw: 'SANITY', label: 'Sanity' },
  { raw: 'USABILITY', label: 'Usability' },
  { raw: 'Risk Assessment', label: 'Risk Assessment' },
  { raw: 'Manual', label: 'Manual' },
  { raw: 'Ignored', label: 'Ignored' },
  { raw: 'Automated', label: 'Automated' },
  { raw: 'Batch Script', label: 'Batch Script' },
  { raw: 'Compatibility', label: 'Compatibility' },
  { raw: 'Integration', label: 'Integration' },
  { raw: 'Ready for automation', label: 'Ready for automation' },
  { raw: 'Regulatory_21CFRPART11', label: 'Regulatory_21CFRPART11' },
  { raw: 'To be reviewed', label: 'To be reviewed' },
  { raw: 'UAT', label: 'UAT' },
  { raw: 'N/A', label: 'N/A' },
  { raw: 'Will be covered', label: 'Will be covered' },
  { raw: 'Obsolete', label: 'Obsolete' },
  { raw: 'New Release', label: 'New Release' },
  { raw: 'Smoke & Sanity', label: 'Smoke & Sanity' },
  { raw: 'Checklist', label: 'Checklist' },
]

export const TESTINY_TYPE_VALUES = TESTINY_TYPE_OPTIONS.map((option) => option.raw)
export const TESTINY_TYPE_DEFAULT = 'Manual'

/** Built-in case priority values accepted by CSV import (BUG-124). */
export const IMPORT_PRIORITIES = ['critical', 'high', 'medium', 'low'] as const
export type ImportPriority = (typeof IMPORT_PRIORITIES)[number]
export const IMPORT_PRIORITY_OPTIONS: Array<{ value: ImportPriority; label: string }> = [
  { value: 'critical', label: 'Critical' },
  { value: 'high', label: 'High' },
  { value: 'medium', label: 'Medium' },
  { value: 'low', label: 'Low' },
]

/** Built-in case type values accepted by CSV import (BUG-124). */
export const IMPORT_CASE_TYPES = [
  'functional',
  'smoke',
  'regression',
  'integration',
  'security',
] as const
export type ImportCaseType = (typeof IMPORT_CASE_TYPES)[number]
export const IMPORT_CASE_TYPE_OPTIONS: Array<{ value: ImportCaseType; label: string }> = [
  { value: 'functional', label: 'Functional' },
  { value: 'smoke', label: 'Smoke' },
  { value: 'regression', label: 'Regression' },
  { value: 'integration', label: 'Integration' },
  { value: 'security', label: 'Security' },
]

export function isImportPriority(value: string): value is ImportPriority {
  return (IMPORT_PRIORITIES as readonly string[]).includes(value)
}

export function isImportCaseType(value: string): value is ImportCaseType {
  return (IMPORT_CASE_TYPES as readonly string[]).includes(value)
}

export function normalizeImportText(value: string): string {
  return value.replace(/\r\n/g, '\n').replace(/\u00a0/g, ' ')
}

/** Preconditions get the same cleanup as Steps and Expected Results (BUG-172). */
export function normalizeImportPreconditions(raw: string | undefined): string | undefined {
  return raw ? normalizeImportText(raw).trim() || undefined : undefined
}

/**
 * A CSV Folder cell's path, root first. `>` separates folders; WI-146: a backslash directly before `>` makes it part of
 * the name (`Area \> One > Sub` is `Sub` inside a folder named `Area > One`), and loses that one backslash.
 */
export function splitFolderPath(folder: string): string[] {
  return normalizeImportText(folder)
    .split(/\s*(?<!\\)>\s*/)
    .map((segment) => segment.replace(/\\>/g, '>').trim())
    .filter(Boolean)
}

export function parseExternalId(raw: string | undefined): { id?: number; error?: string } {
  const text = (raw ?? '').trim()
  if (!text) return { error: 'Migration import requires a numeric test case id.' }
  if (!/^\d+$/.test(text)) return { error: `Test case id "${raw}" is not a positive integer.` }
  const id = Number(text)
  if (!Number.isSafeInteger(id) || id < 1) return { error: `Test case id "${raw}" is not a positive integer.` }
  return { id }
}

export function parseAutomationStatus(
  raw: string | undefined,
): { value?: 'manual' | 'automated' | 'semi_automated'; error?: string } {
  if (raw == null || raw.trim() === '') return {}
  const text = raw.trim().toLowerCase()
  if (text === 'true' || text === 'yes' || text === 'y' || text === '1' || text === 'automated') {
    return { value: 'automated' }
  }
  if (text === 'false' || text === 'no' || text === 'n' || text === '0' || text === 'manual') {
    return { value: 'manual' }
  }
  if (text === 'semi_automated' || text === 'semi-automated') {
    return { value: 'semi_automated' }
  }
  return { error: `Unknown automation value "${raw}". Use true/false or automated/manual.` }
}

/** The case schema's limit on one tag (`schemas.ts`, `tags`). */
export const IMPORT_TAG_MAX = 100

/**
 * WI-146: a CSV row's Tags cell. Tags are separated by `;` (as Multi-Select values are), each trimmed; blanks and
 * repeats (the first is kept) are dropped. A tag over 100 characters is a row error.
 */
export function parseImportTags(raw: string | undefined): { value: string[]; error?: string } {
  if (raw == null || raw.trim() === '') return { value: [] }
  const tags: string[] = []
  for (const part of normalizeImportText(raw).split(';')) {
    const tag = part.trim()
    if (!tag || tags.includes(tag)) continue
    const chars = Array.from(tag)
    if (chars.length > IMPORT_TAG_MAX) {
      return { value: [], error: `Tag "${chars.slice(0, 40).join('')}…" is longer than ${IMPORT_TAG_MAX} characters.` }
    }
    tags.push(tag)
  }
  return { value: tags }
}

/** WI-135: a CSV row's Template cell. Blank = no value (decideImportTemplate picks the template). */
export function parseImportTemplate(raw: string | undefined): { value?: CaseTemplate; error?: string } {
  if (raw == null || raw.trim() === '') return {}
  const text = raw.trim().toLowerCase()
  if (text === 'steps' || text === 'text') return { value: text }
  return { error: `Unknown template "${raw}". Use Steps or Text.` }
}

/**
 * WI-135: Testiny's own CSV export layout (its header has `testcase_id`, `steps` and `expected_results`). Only
 * that layout has Text cases without a template column, so only it gets decideImportTemplate's `[N]` rule.
 */
export function isTestinyCsvLayout(headers: string[]): boolean {
  const names = new Set(headers.map((header) => header.trim().toLowerCase().replace(/[^a-z0-9]/g, '')))
  return names.has('testcaseid') && names.has('steps') && names.has('expectedresults')
}

/**
 * WI-135: the one rule for an imported row's template (everyday import, session batches and job chunks).
 * A Template value wins. Without one, a CSV in Testiny's export layout (it has no template column) makes a
 * Steps case only when the `[N]` split is on and the Steps cell carries markers (a marker problem stays
 * parseMarkedSteps' row error), else a Text case holding its cells whole, so no TEXT case is squeezed into
 * one step. Every other CSV imports as before: a Steps case (Riley, 2026-10-30).
 */
export function decideImportTemplate(
  parsedValue: CaseTemplate | undefined,
  splitMarkedSteps: boolean,
  stepsCell: string | undefined,
  testinyCsvLayout = false,
): CaseTemplate {
  if (parsedValue) return parsedValue
  if (!testinyCsvLayout) return 'steps'
  const stepsText = stepsCell ? normalizeImportText(stepsCell).trim() : ''
  return splitMarkedSteps && stepsText && splitMarkedCell(stepsText) !== 'plain' ? 'steps' : 'text'
}

export function parseMarkedSteps(
  stepsCell: string | undefined,
  expectedCell: string | undefined,
): { steps: Array<{ action: string; expectedResult: string | null }>; error?: string } {
  const stepsText = stepsCell ? normalizeImportText(stepsCell).trim() : ''
  const expectedText = expectedCell ? normalizeImportText(expectedCell).trim() : ''
  if (!stepsText && expectedText) {
    return { steps: [], error: 'Expected Result requires a Steps value.' }
  }
  if (!stepsText) return { steps: [] }

  const stepMap = splitMarkedCell(stepsText)
  const expectedMap = expectedText ? splitMarkedCell(expectedText) : null
  if (stepMap === 'plain' && (expectedMap === null || expectedMap === 'plain')) {
    return {
      steps: [{ action: unescapeMarkers(stepsText), expectedResult: expectedText ? unescapeMarkers(expectedText) : null }],
    }
  }
  if (expectedMap === 'plain') {
    return { steps: [], error: 'Steps use [N] markers but Expected Result is plain text' }
  }
  if (stepMap === 'plain') {
    return { steps: [], error: 'Expected Result uses [N] markers but Steps is plain text' }
  }
  if (!(stepMap instanceof Map)) {
    return { steps: [], error: markerProblemMessage('Steps', stepMap) }
  }
  if (expectedMap && !(expectedMap instanceof Map)) {
    return { steps: [], error: markerProblemMessage('Expected Result', expectedMap) }
  }
  const stepKeys = Array.from(stepMap.keys()).sort((a, b) => a - b)
  if (stepKeys.length === 0 || stepKeys[0] !== 1 || stepKeys.some((key, index) => key !== index + 1)) {
    return {
      steps: [],
      error: `Steps: markers must run [1]…[N] with no gaps; found ${formatMarkers(stepKeys)}`,
    }
  }
  // WI-51: one cell of [N] markers must not make more steps than a case can hold (the row fails, nothing written).
  if (stepKeys.length > MAX_CASE_STEPS) {
    return { steps: [], error: MAX_CASE_STEPS_MESSAGE }
  }
  if (expectedMap) {
    const expectedKeys = Array.from(expectedMap.keys()).sort((a, b) => a - b)
    const missing = stepKeys.filter((key) => !expectedMap.has(key))
    const extra = expectedKeys.filter((key) => !stepMap.has(key))
    if (missing.length > 0 || extra.length > 0) {
      const parts: string[] = []
      if (missing.length > 0) parts.push(`no marker for step ${formatMarkers(missing)}`)
      if (extra.length > 0) parts.push(`${formatMarkers(extra)} has no matching step`)
      return { steps: [], error: `Expected Result: ${parts.join('; ')}` }
    }
  }
  const parsedSteps = stepKeys.map((key) => {
    const raw = stepMap.get(key) ?? ''
    const split = splitInlineExpected(raw)
    const expected = expectedMap?.get(key)
    return {
      action: unescapeMarkers(split.action),
      // WI-146: an empty `[k]` is no expected result (null), as an export writes a step without one.
      expectedResult:
        expected !== undefined
          ? unescapeMarkers(expected) || null
          : split.expectedResult && unescapeMarkers(split.expectedResult),
      hadInlineExpected: INLINE_EXPECTED_MARKER.test(raw),
    }
  })
  const inlineExpectedCount = parsedSteps.filter((step) => step.hadInlineExpected).length
  if (inlineExpectedCount > 0 && inlineExpectedCount !== stepKeys.length) {
    console.warn(
      `[testlane import] [Expected] markers (${inlineExpectedCount}) do not match [N] steps (${stepKeys.length}); unpaired steps keep a blank Expected Result.`,
    )
  }
  return {
    steps: parsedSteps.map(({ action, expectedResult }) => ({ action, expectedResult })),
  }
}

/**
 * WI-146: a backslash directly before `[<digits>]` or `[Expected]` makes it literal text, not a marker. The split and
 * the `'plain'` test skip escaped markers; each part then loses that one backslash (`\[2]` → `[2]`,
 * `\\[2]` → `\[2]`).
 */
const STEP_MARKER = /(?<!\\)\[\d+\]/
const STEP_MARKER_SPLIT = /(?<!\\)(?=\[\d+\])/
const INLINE_EXPECTED_MARKER = /(?<!\\)\[Expected\]/i
const ESCAPED_MARKER = /\\(\[(?:\d+|Expected)\])/gi

function unescapeMarkers(text: string): string {
  return text.replace(ESCAPED_MARKER, '$1')
}

/** Split a per-[N] step segment on an inline `[Expected]` marker. */
function splitInlineExpected(text: string): { action: string; expectedResult: string | null } {
  const match = text.match(/^(.*?)(?<!\\)\[Expected\]\s*([\s\S]*)$/i)
  if (!match) return { action: text.trim(), expectedResult: null }
  return {
    action: match[1].trim(),
    expectedResult: match[2].trim() || null,
  }
}

export type MarkerProblem = { kind: 'preamble'; text: string } | { kind: 'duplicate'; n: number }

function formatMarkers(keys: number[]): string {
  return keys.map((key) => `[${key}]`).join(', ')
}

/** Name the first bad marker so the row can be fixed by hand (WI-02); the parser stays strict. */
function markerProblemMessage(cell: 'Steps' | 'Expected Result', problem: MarkerProblem): string {
  if (problem.kind === 'duplicate') return `${cell}: marker [${problem.n}] appears twice`
  const text = Array.from(problem.text)
  const preview = text.length > 40 ? `${text.slice(0, 40).join('')}…` : problem.text
  return `${cell}: text before the first [N] marker: "${preview}"`
}

export function splitMarkedCell(text: string): Map<number, string> | 'plain' | MarkerProblem {
  if (!STEP_MARKER.test(text)) return 'plain'
  const parts = text.split(STEP_MARKER_SPLIT).map((part) => part.trim()).filter(Boolean)
  const map = new Map<number, string>()
  for (const part of parts) {
    const match = part.match(/^\[(\d+)\]\s*([\s\S]*)$/)
    if (!match) return { kind: 'preamble', text: part }
    const index = Number(match[1])
    if (map.has(index)) return { kind: 'duplicate', n: index }
    map.set(index, match[2].trim())
  }
  return map
}
