/**
 * WI-146: the cases CSV builder, fed back through the CSV import's own functions, gives the same case back.
 * Run from packages/db:
 *   node --import tsx --test src/export/cases-csv.spec.ts
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  isTestinyCsvLayout,
  normalizeImportPreconditions,
  parseAutomationStatus,
  parseExternalId,
  parseImportTags,
  parseImportTemplate,
  parseMarkedSteps,
  splitFolderPath,
} from '../import/migration'
import { unguardCsvCell } from '../utils/csv'
import {
  CASES_CSV_BUILT_IN_HEADERS,
  casesCsvHeader,
  casesCsvRow,
  type CasesCsvCase,
  type CasesCsvField,
} from './cases-csv'

/** RFC 4180 lines → cells (quoted cells may hold commas, quotes and line breaks). */
function parseCsv(text: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"'
        i++
      } else if (ch === '"') quoted = false
      else cell += ch
    } else if (ch === '"') quoted = true
    else if (ch === ',') {
      row.push(cell)
      cell = ''
    } else if (ch === '\r' && text[i + 1] === '\n') {
      row.push(cell)
      rows.push(row)
      row = []
      cell = ''
      i++
    } else cell += ch
  }
  if (cell || row.length > 0) {
    row.push(cell)
    rows.push(row)
  }
  return rows
}

const fields: CasesCsvField[] = [
  { id: 'F_TEXT', name: 'Area', type: 'Text' },
  { id: 'F_MULTI', name: 'Platforms', type: 'Multi-Select' },
  { id: 'F_INT', name: 'Points', type: 'Number (integer)' },
  { id: 'F_FLOAT', name: 'Weight', type: 'Number (float)' },
  { id: 'F_BOOL', name: 'Regulated', type: 'Boolean' },
  { id: 'F_DATE', name: 'Due', type: 'Date' },
]

const base: CasesCsvCase = {
  caseRef: 'TC-1',
  title: 'Base',
  template: 'steps',
  priority: 'medium',
  type: 'functional',
  automationStatus: 'manual',
  ownerEmail: null,
  tags: [],
  description: null,
  preconditions: null,
  stepsText: null,
  expectedResultText: null,
  steps: [],
  customValues: {},
}

/** What the import makes of one exported row (the server's parsing, after the wizard's trim and unguard). */
function reimport(line: string[]) {
  const header = [...CASES_CSV_BUILT_IN_HEADERS, ...fields.map((field) => field.name)]
  const cell = (name: string) => unguardCsvCell((line[header.indexOf(name)] ?? '').trim())
  const template = parseImportTemplate(cell('Template'))
  const steps = template.value === 'text' ? null : parseMarkedSteps(cell('Steps') || undefined, cell('Expected Result') || undefined)
  return {
    id: parseExternalId(cell('Test case ID')).id,
    title: cell('Title'),
    folder: splitFolderPath(cell('Folder')),
    template: template.value,
    priority: cell('Priority').toLowerCase(),
    type: cell('Type').toLowerCase(),
    automation: parseAutomationStatus(cell('Automation status')).value,
    owner: cell('Owner'),
    tags: parseImportTags(cell('Tags')).value,
    description: normalizeImportPreconditions(cell('Description')) ?? null,
    preconditions: normalizeImportPreconditions(cell('Preconditions')) ?? null,
    steps: steps?.steps ?? null,
    stepsError: steps?.error,
    stepsText: template.value === 'text' ? cell('Steps') || null : null,
    expectedText: template.value === 'text' ? cell('Expected Result') || null : null,
    custom: Object.fromEntries(fields.map((field) => [field.name, cell(field.name)])),
  }
}

const roundTrip = (row: CasesCsvCase, folder: string[] = []) => {
  const text = casesCsvHeader(fields) + casesCsvRow(row, folder, fields)
  const rows = parseCsv(text)
  assert.equal(rows.length, 2)
  return { header: rows[0]!, out: reimport(rows[1]!), text }
}

describe('cases CSV export (WI-146)', () => {
  it('writes the import headers, built-ins first, then fields by name; not Testiny layout', () => {
    const { header } = roundTrip(base)
    assert.deepEqual(header, [...CASES_CSV_BUILT_IN_HEADERS, 'Area', 'Platforms', 'Points', 'Weight', 'Regulated', 'Due'])
    assert.equal(isTestinyCsvLayout(header), false)
  })

  it('round-trips a Steps case with [2], \\[3] and [Expected] in an action and one empty expected result', () => {
    const row: CasesCsvCase = {
      ...base,
      caseRef: 'TC-42',
      title: 'Checkout',
      priority: 'high',
      type: 'regression',
      automationStatus: 'semi_automated',
      ownerEmail: 'ann@example.com',
      steps: [
        { action: 'Open item [2] and press \\[3]', expectedResult: 'Shows [Expected] text' },
        { action: 'Pay', expectedResult: null },
        { action: 'Done', expectedResult: 'Receipt' },
      ],
    }
    const { out } = roundTrip(row)
    assert.equal(out.stepsError, undefined)
    assert.deepEqual(out.steps, row.steps)
    assert.equal(out.id, 42)
    assert.equal(out.template, 'steps')
    assert.equal(out.priority, 'high')
    assert.equal(out.type, 'regression')
    assert.equal(out.automation, 'semi_automated')
    assert.equal(out.owner, 'ann@example.com')
  })

  it('always marks a one-step case, even one whose action holds [2]', () => {
    const row = { ...base, steps: [{ action: 'Press [2]', expectedResult: null }] }
    const { out } = roundTrip(row)
    assert.deepEqual(out.steps, row.steps)
  })

  it('round-trips a Text case with both blocks whole', () => {
    const row: CasesCsvCase = {
      ...base,
      template: 'text',
      stepsText: '- open [1] the page\n- [Expected] stays',
      expectedResultText: '= it works, "quoted"',
    }
    const { out } = roundTrip(row)
    assert.equal(out.template, 'text')
    assert.equal(out.stepsText, row.stepsText)
    assert.equal(out.expectedText, row.expectedResultText)
  })

  it('round-trips Markdown preconditions, a description and tags', () => {
    const row = { ...base, preconditions: '- a\n- b', description: '+ plus line\nsecond', tags: ['smoke', 'login'] }
    const { out, text } = roundTrip(row)
    assert.ok(text.includes(`"'- a\n- b"`), 'the formula guard stays in the file')
    assert.equal(out.preconditions, '- a\n- b')
    assert.equal(out.description, '+ plus line\nsecond')
    assert.deepEqual(out.tags, ['smoke', 'login'])
  })

  it('round-trips a folder named Area > One under its parent', () => {
    const { out } = roundTrip(base, ['Root', 'Area > One', 'Sub'])
    assert.deepEqual(out.folder, ['Root', 'Area > One', 'Sub'])
    assert.deepEqual(roundTrip(base, []).out.folder, [])
  })

  it('writes one value of each custom-field type as the import reads it', () => {
    const row = {
      ...base,
      customValues: { F_TEXT: '=North', F_MULTI: ['Web', 'iOS'], F_INT: '5', F_FLOAT: '1.5', F_BOOL: false, F_DATE: '2026-11-15' },
    }
    const { out } = roundTrip(row)
    assert.deepEqual(out.custom, { Area: '=North', Platforms: 'Web; iOS', Points: '5', Weight: '1.5', Regulated: 'false', Due: '2026-11-15' })
    assert.deepEqual(roundTrip(base).out.custom, { Area: '', Platforms: '', Points: '', Weight: '', Regulated: '', Due: '' })
  })

  it('leaves the ID blank for a key of another shape', () => {
    assert.equal(roundTrip({ ...base, caseRef: 'CASE-9' }).out.id, undefined)
  })
})
