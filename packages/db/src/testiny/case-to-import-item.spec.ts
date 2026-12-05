/**
 * A Testiny case to an `ImportCaseItem` (WI-141, D6-D8). The case fixtures are made up; their shapes, above all the
 * STEPS `content_text` rows, are **assumed** from Testiny's CLI 1.42.2 model until real records confirm them.
 * Run from packages/db: pnpm test:testiny
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import { MAX_CASE_STEPS } from '../import/limits'
import {
  matchTestinyUsers,
  testinyCaseToImportItem,
  TESTINY_DESCRIPTION_LABEL,
  TESTINY_PRIORITY_MAP,
  type TestinyCaseContext,
  usersFromProfiles,
} from './case-to-import-item'
import { planTestinyFields, type TestinyFieldPlan } from './field-plan'
import type { TestinyCustomField, TestinyTestCase } from './types'

const fixture = <T>(name: string): T => JSON.parse(readFileSync(new URL(`./__fixtures__/${name}`, import.meta.url), 'utf8'))
const fieldId = (name: string) => `F_${name.replace(/\W+/g, '_').toUpperCase()}`

/** The plan with every field already created on the project (task-03 fills the ids). */
function readyPlan(): TestinyFieldPlan {
  const plan = planTestinyFields(fixture<TestinyCustomField[]>('custom-fields.json'), [])
  return { ...plan, fields: plan.fields.map((f) => ({ ...f, testlaneFieldId: fieldId(f.testlaneName) })) }
}

const users = matchTestinyUsers(
  [
    { id: 11, email: 'Owner@Example.com', first_name: 'Olu', last_name: 'Owner' },
    { id: 12, email: 'editor@example.com', first_name: 'Eda', last_name: 'Editor' },
    { id: 99, email: 'gone@example.com', first_name: 'Former', last_name: 'Staff' },
  ],
  [
    { id: 'U_OWNER', email: 'owner@example.com' },
    { id: 'U_EDITOR', email: 'EDITOR@example.com' },
  ],
)

const ctx = (overrides: Partial<TestinyCaseContext> = {}): TestinyCaseContext => ({
  folderIdByTestinyId: new Map([[7, 'FOLDER_LOGIN']]),
  testinyFolderIdByCaseId: new Map([
    [4021, 7],
    [4023, 8],
  ]),
  users,
  fieldPlan: readyPlan(),
  richText: 'basic',
  ...overrides,
})

const stepsCase = () => fixture<TestinyTestCase>('case-steps.json')

describe('a STEPS case', () => {
  const result = testinyCaseToImportItem(stepsCase(), ctx())
  const item = result.item!

  it('keeps the Testiny id as the external ID and TC-<id>, as an import', () => {
    assert.equal(item.externalSource, 'testiny')
    assert.equal(item.externalId, '4021')
    assert.equal(item.caseRef, 'TC-4021')
    assert.equal(item.creationSource, 'import')
    assert.equal(item.title, 'Sign in with a valid account')
    assert.equal(item.folderId, 'FOLDER_LOGIN')
  })

  it('converts preconditions and steps, with (no action) for a blank action', () => {
    assert.equal(item.preconditions, 'A **registered** user exists. See [the help page](https://example.com/help).')
    assert.equal(item.steps!.length, 3)
    assert.equal(
      item.steps![0].action,
      'Open the sign-in page and enter:\n\n**Field** | **Value**\nUser name | qa\\_user\nRole | Reviewer | Approver\n\n\\[image: login-form.png]',
    )
    assert.equal(item.steps![0].expectedResult, 'The form shows **both** fields.')
    assert.deepEqual(item.steps![2], { action: '(no action)', expectedResult: 'A welcome message shows.' })
    assert.ok(result.warnings.includes('IMAGE_NOT_IMPORTED'))
  })

  it('maps the matched owner and author to Testlane users and keeps the dates', () => {
    assert.equal(item.assignedTo, 'U_OWNER')
    assert.equal(item.createdBy, 'U_OWNER')
    assert.equal(item.createdAt, '2025-03-04T09:15:00.000Z')
    assert.equal(item.updatedAt, '2025-06-01T12:00:00.000Z')
    const values = item.customFieldValues!
    assert.equal(values[fieldId('Testiny Owner')], undefined)
    assert.equal(values[fieldId('Testiny Created By')], undefined)
    // Testlane has no "modified by" column: always kept as text.
    assert.equal(values[fieldId('Testiny Modified By')], 'Eda Editor <editor@example.com>')
    assert.equal(values[fieldId('Testiny Type')], 'FUNCTIONAL')
    assert.equal(values[fieldId('Testiny Priority')], 1)
    assert.equal(item.priority, 'high')
  })

  it('writes GFM tables with the full setting', () => {
    const full = testinyCaseToImportItem(stepsCase(), ctx({ richText: 'full' })).item!
    assert.match(full.steps![0].action, /\| Field \| Value \|\n\| --- \| --- \|\n\| User name \| qa\\_user \|/)
  })
})

describe('Text and BDD cases', () => {
  it('imports a TEXT case as a Text case with both bodies, never as steps', () => {
    const result = testinyCaseToImportItem(fixture<TestinyTestCase>('case-text.json'), ctx())
    const item = result.item!
    assert.equal(result.skipped, undefined)
    assert.equal(item.template, 'text')
    assert.equal(item.stepsText, 'Open Reports and export the audit report.')
    assert.equal(item.expectedResultText, 'A PDF downloads.')
    assert.equal('steps' in item, false, 'a Text item sends no steps key (TEMPLATE_MISMATCH otherwise)')
    assert.equal(item.caseRef, 'TC-4022')
    assert.deepEqual(result.warnings, [])
  })

  it('carries rich text in the bodies with the full setting', () => {
    const body = JSON.stringify({
      t: 'slate',
      v: 1,
      c: [
        { t: 'p', children: [{ text: 'Check ' }, { text: 'this', underlined: true }] },
        { t: 't', children: [{ t: 'tr', children: [{ t: 'td', children: [{ text: 'A' }] }, { t: 'td', children: [{ text: 'B' }] }] }] },
      ],
    })
    const item = testinyCaseToImportItem({ id: 6, title: 'Rich', template: 'TEXT', steps_text: body }, ctx({ richText: 'full' })).item!
    assert.match(item.stepsText!, /Check <u>this<\/u>/)
    // Headerless: the table starts with the delimiter row (rich-text-tables' syntax).
    assert.match(item.stepsText!, /\| --- \| --- \|\n\| A \| B \|/)
    assert.equal(item.expectedResultText, undefined)
  })

  it('imports a TEXT case with empty bodies as a Text case with none', () => {
    const item = testinyCaseToImportItem({ id: 7, title: 'Empty', template: 'TEXT' }, ctx()).item!
    assert.equal(item.template, 'text')
    assert.equal('steps' in item, false)
    assert.equal(item.stepsText, undefined)
    assert.equal(item.expectedResultText, undefined)
  })

  it('imports a BDD case as a Text case with its scenarios in stepsText and a warning', () => {
    const result = testinyCaseToImportItem({ id: 5, title: 'Gherkin', template: 'BDD', bdd_scenarios_text: 'Given x' }, ctx())
    const item = result.item!
    assert.equal(item.template, 'text')
    assert.equal(item.stepsText, 'Given x')
    assert.equal('steps' in item, false)
    assert.deepEqual(result.warnings, ['BDD_AS_TEXT'])
  })

  it('keeps a STEPS case as steps with no template key', () => {
    const item = testinyCaseToImportItem(stepsCase(), ctx()).item!
    assert.equal(item.template, undefined)
    assert.ok(item.steps!.length > 0)
  })
})

describe('steps', () => {
  const manySteps = (n: number) =>
    JSON.stringify(Array.from({ length: n }, (_, i) => ({ step: `Step ${i + 1}`, expected: i % 2 ? `Result ${i + 1}` : '' })))

  it(`${MAX_CASE_STEPS + 3} steps give ${MAX_CASE_STEPS}, the extra ones numbered in the last action, with a warning`, () => {
    const result = testinyCaseToImportItem({ id: 9, title: 'Long', content_text: manySteps(MAX_CASE_STEPS + 3) }, ctx())
    const steps = result.item!.steps!
    assert.equal(steps.length, MAX_CASE_STEPS)
    assert.equal(steps[MAX_CASE_STEPS - 2].action, 'Step 499')
    console.log(`last action: ${JSON.stringify(steps[MAX_CASE_STEPS - 1].action)}`)
    assert.equal(steps[MAX_CASE_STEPS - 1].action, '500. Step 500\nExpected: Result 500\n501. Step 501\n502. Step 502\nExpected: Result 502\n503. Step 503')
    assert.equal(steps[MAX_CASE_STEPS - 1].expectedResult, null)
    assert.ok(result.warnings.includes(`STEPS_MERGED:${MAX_CASE_STEPS + 3}`))
  })

  it(`${MAX_CASE_STEPS} steps are kept as they are (WI-51: 128 and more no longer merge)`, () => {
    const result = testinyCaseToImportItem({ id: 9, title: 'Max', content_text: manySteps(MAX_CASE_STEPS) }, ctx())
    assert.equal(result.item!.steps!.length, MAX_CASE_STEPS)
    assert.equal(result.item!.steps![MAX_CASE_STEPS - 1].action, 'Step 500')
    assert.ok(!result.warnings.some((w) => w.startsWith('STEPS_MERGED')))
  })

  it('reads step nodes in a document and a two-column table, and drops empty rows', () => {
    const nodes = {
      t: 'slate',
      children: [
        { t: 'step', children: [{ t: 'step-action', children: [{ text: 'Do A' }] }, { t: 'step-expected', children: [{ text: 'A done' }] }] },
        { t: 'step', children: [{ t: 'step-action', children: [{ text: '' }] }, { t: 'step-expected', children: [{ text: '' }] }] },
      ],
    }
    assert.deepEqual(testinyCaseToImportItem({ id: 1, title: 't', content_text: nodes }, ctx()).item!.steps, [
      { action: 'Do A', expectedResult: 'A done' },
    ])
    const table = {
      t: 'slate',
      children: [
        {
          t: 'table',
          children: [
            { t: 'row', children: [{ t: 'cell', children: [{ text: 'Step' }] }, { t: 'cell', children: [{ text: 'Expected result' }] }] },
            { t: 'row', children: [{ t: 'cell', children: [{ text: 'Click' }] }, { t: 'cell', children: [{ text: 'Opens' }] }] },
          ],
        },
      ],
    }
    assert.deepEqual(testinyCaseToImportItem({ id: 2, title: 't', content_text: table }, ctx()).item!.steps, [
      { action: 'Click', expectedResult: 'Opens' },
    ])
  })

  it('an unrecognised shape becomes one step with STEPS_SHAPE_UNKNOWN; no content gives no steps', () => {
    const odd = testinyCaseToImportItem({ id: 3, title: 't', content_text: 'just some text' }, ctx())
    assert.deepEqual(odd.item!.steps, [{ action: 'just some text', expectedResult: null }])
    assert.ok(odd.warnings.includes('STEPS_SHAPE_UNKNOWN'))
    assert.deepEqual(testinyCaseToImportItem({ id: 4, title: 't' }, ctx()).item!.steps, [])
  })
})

describe('a step table\'s first row', () => {
  const table = (...rows: Array<[string, string]>) =>
    JSON.stringify({ t: 'slate', v: 1, c: [{ t: 't', columns: 2, children: rows.map(([a, e]) => ({ t: 'tr', children: [{ t: 'td', children: [{ t: 'p', children: [{ text: a }] }] }, { t: 'td', children: [{ t: 'p', children: [{ text: e }] }] }] })) }] })

  it('is a step, even when it reads "Step 1" / "Result 1" (Testiny\'s tables have no header row)', () => {
    const item = testinyCaseToImportItem({ id: 20, title: 't', content_text: table(['Step 1', 'Result 1'], ['Step 2', 'Result 2']) }, ctx()).item!
    assert.deepEqual(item.steps!.map((s) => s.action), ['Step 1', 'Step 2'])
  })

  it('is dropped only when it is bare labels', () => {
    const item = testinyCaseToImportItem({ id: 21, title: 't', content_text: table(['Step', 'Expected result'], ['Open', 'Opens']) }, ctx()).item!
    assert.deepEqual(item.steps, [{ action: 'Open', expectedResult: 'Opens' }])
  })
})

describe('owner, priority and title', () => {
  it('an unmatched owner and author go to the text fields, with no assignedTo or createdBy', () => {
    const item = testinyCaseToImportItem(fixture<TestinyTestCase>('case-fields.json'), ctx()).item!
    assert.equal(item.assignedTo, undefined)
    assert.equal(item.createdBy, undefined)
    assert.equal(item.customFieldValues![fieldId('Testiny Owner')], 'Former Staff <gone@example.com>')
    assert.equal(item.customFieldValues![fieldId('Testiny Created By')], 'Former Staff <gone@example.com>')
    const unknown = testinyCaseToImportItem({ id: 6, title: 't', owner_user_id: 500 }, ctx())
    assert.equal(unknown.item!.customFieldValues![fieldId('Testiny Owner')], 'Testiny user 500')
    assert.ok(unknown.warnings.includes('OWNER_UNKNOWN:500'))
  })

  it('with no user list, the owner is the name the case carries ($owner_name), with no warning', () => {
    const named = testinyCaseToImportItem({ id: 7, title: 't', owner_user_id: 501, $owner_name: 'Pat Lee' }, ctx())
    assert.equal(named.item!.customFieldValues![fieldId('Testiny Owner')], 'Pat Lee')
    assert.ok(!named.warnings.some((w) => w.startsWith('OWNER_UNKNOWN')))
  })

  it('priority 1/2/3/other/null → high/medium/low/medium/medium, raw kept', () => {
    const cases: Array<[number | null, string]> = [[1, 'high'], [2, 'medium'], [3, 'low'], [7, 'medium'], [null, 'medium']]
    for (const [raw, expected] of cases) {
      const item = testinyCaseToImportItem({ id: 8, title: 't', priority: raw }, ctx()).item!
      assert.equal(item.priority, expected, `priority ${raw}`)
      assert.equal(item.customFieldValues?.[fieldId('Testiny Priority')], raw ?? undefined)
    }
    assert.deepEqual(TESTINY_PRIORITY_MAP, { 1: 'high', 2: 'medium', 3: 'low' })
  })

  it('a title over 500 characters is cut, and kept in full at the top of the description', () => {
    const long = `${'Long title '.repeat(50)}end`
    const result = testinyCaseToImportItem({ id: 10, title: long }, ctx())
    assert.equal([...result.item!.title].length, 500)
    assert.equal(result.item!.description, `**Full title:** ${long}`)
    assert.ok(result.warnings.includes('TITLE_TRUNCATED'))
  })

  it('a case without an id is skipped; an unknown folder is unfiled with a warning', () => {
    assert.equal(testinyCaseToImportItem({ title: 'no id' }, ctx()).skipped?.code, 'NO_ID')
    const r = testinyCaseToImportItem(fixture<TestinyTestCase>('case-fields.json'), ctx())
    assert.equal(r.item!.folderId, null)
    assert.ok(r.warnings.includes('FOLDER_UNKNOWN:8'))
  })
})

describe('Status and Estimate (WI-186, task-03)', () => {
  it('writes Status as given and Estimate in minutes as <n>m, or as given', () => {
    const convert = (extra: Record<string, unknown>) => testinyCaseToImportItem({ ...stepsCase(), ...extra } as TestinyTestCase, ctx())
    const ready = convert({ status: 'Ready', estimate: 30 })
    assert.equal(ready.item!.customFieldValues![fieldId('Status')], 'Ready')
    assert.equal(ready.item!.customFieldValues![fieldId('Estimate')], '30m')
    assert.deepEqual(ready.optionValues.Status, ['Ready'])
    assert.equal(convert({ estimate: '45' }).item!.customFieldValues![fieldId('Estimate')], '45m')
    assert.equal(convert({ estimate: '1h 30m' }).item!.customFieldValues![fieldId('Estimate')], '1h 30m')
    const none = convert({ status: null, estimate: '' })
    assert.equal(none.item!.customFieldValues![fieldId('Status')], undefined)
    assert.equal(none.item!.customFieldValues![fieldId('Estimate')], undefined)
  })
})

describe('custom fields, each type', () => {
  const result = testinyCaseToImportItem(fixture<TestinyTestCase>('case-fields.json'), ctx())
  const values = result.item!.customFieldValues!

  it('converts each value by its field type', () => {
    assert.equal(values[fieldId('Summary (Testiny)')], undefined)
    assert.equal(result.item!.description, 'Checks the *happy* path.', "N-BUG-48: Testiny's Summary is the case's own Summary")
    assert.equal(values[fieldId('References')], 'REQ-1, REQ-2')
    assert.equal(values[fieldId('URS IDs')], 'URS-9')
    assert.equal(values[fieldId('Review Comments')], undefined)
    assert.equal(values[fieldId('Automation Ref')], 'auto/login.spec.ts')
    assert.equal(values[fieldId('TestRail ID')], 'C1234')
    assert.equal(values[fieldId('Release Tag')], 'T2')
    assert.deepEqual(values[fieldId('Payments API Tags')], ['EF-A', 'EF-B'])
    assert.equal(values[fieldId('Estimate (hours)')], 3.5)
    assert.equal(values[fieldId('Device count')], 4)
    assert.equal(values[fieldId('Needs review')], false)
    assert.equal(values[fieldId('Due date')], '2025-07-01')
    assert.equal(values[fieldId('Last run')], '2025-07-02T10:30:00.000Z')
    assert.deepEqual(values[fieldId('Platforms')], ['iOS', 'Android'])
    assert.equal(values[fieldId('Risk class')], 'High')
    assert.equal(values[fieldId('Testiny Type')], 'Smoke & Sanity')
  })

  it('collects dropdown and multi-select values for the options, and the automation status apart', () => {
    assert.deepEqual(result.optionValues, {
      'Testiny Type': ['Smoke & Sanity'],
      'Payments API Tags': ['EF-A', 'EF-B'],
      Platforms: ['iOS', 'Android'],
      'Risk class': ['High'],
    })
    assert.equal(result.item!.automationStatus, 'automated')
  })

  it('a field not created yet is left out with FIELD_NOT_READY', () => {
    const plan = planTestinyFields(fixture<TestinyCustomField[]>('custom-fields.json'), [])
    const r = testinyCaseToImportItem(fixture<TestinyTestCase>('case-fields.json'), ctx({ fieldPlan: plan }))
    assert.equal(r.item!.customFieldValues, undefined)
    assert.ok(r.warnings.includes('FIELD_NOT_READY:Release Tag'))
  })

  it('a value that does not fit its type is dropped with a warning, not thrown', () => {
    const r = testinyCaseToImportItem({ id: 11, title: 't', cf__devicecount: 'many', cf__needsreview: 'maybe' }, ctx())
    assert.ok(r.warnings.includes('FIELD_VALUE_DROPPED:Device count'))
    assert.ok(r.warnings.includes('FIELD_VALUE_DROPPED:Needs review'))
    assert.equal(r.item!.customFieldValues?.[fieldId('Device count')], undefined)
  })
})

describe('N-BUG-48: Summary into the description', () => {
  const summary = JSON.stringify({ t: 'slate', children: [{ t: 'p', children: [{ text: 'What this case checks.' }] }] })
  const description = JSON.stringify({ t: 'slate', children: [{ t: 'p', children: [{ text: 'Older notes.' }] }] })
  const convert = (extra: Record<string, unknown>) => testinyCaseToImportItem({ id: 31, title: 'S', ...extra } as TestinyTestCase, ctx()).item!

  it('with both: the summary, a blank line, **Testiny description:**, then the description', () => {
    assert.equal(convert({ cf__summary: summary, description }).description, `What this case checks.\n\n${TESTINY_DESCRIPTION_LABEL}\n\nOlder notes.`)
    assert.equal(TESTINY_DESCRIPTION_LABEL, '**Testiny description:**')
  })

  it('with only one: just that one, no label; with neither: no description', () => {
    assert.equal(convert({ cf__summary: summary }).description, 'What this case checks.')
    assert.equal(convert({ description }).description, 'Older notes.')
    assert.equal(convert({}).description, undefined)
  })

  it('a cut title\'s full-title note stays first', () => {
    const item = convert({ title: 'T'.repeat(600), cf__summary: summary, description })
    assert.match(item.description!, /^\*\*Full title:\*\* T+\n\nWhat this case checks\.\n\n\*\*Testiny description:\*\*\n\nOlder notes\.$/)
  })

  it('writes no Summary custom field', () => {
    const values = convert({ cf__summary: summary }).customFieldValues ?? {}
    assert.ok(!Object.keys(values).some((k) => /SUMMARY/.test(k)), Object.keys(values).join())
  })
})

describe('N-BUG-47: labels and user fields', () => {
  const extra: TestinyCustomField[] = [
    { table: 'testcases', name: 'qareviewer', display_name: 'QA Reviewer', type: 'user' },
    { table: 'testcases', name: 'watchers', display_name: 'Watchers', type: 'userlist' },
    { table: 'testcases', name: 'approver', display_name: 'Approver', type: 'string', options: { fixedValues: [{ value: 228, displayValue: 'Jane Doe' }, { value: 229, displayValue: 'Raj Patel' }] } },
    { table: 'testcases', name: 'regions', display_name: 'Regions', type: 'list', options: { fixedValues: [{ value: 1, displayValue: 'EMEA' }, { value: 2, displayValue: 'APAC' }] } },
  ]
  const plan = (() => {
    const p = planTestinyFields([...fixture<TestinyCustomField[]>('custom-fields.json'), ...extra], [])
    return { ...p, fields: p.fields.map((f) => ({ ...f, testlaneFieldId: fieldId(f.testlaneName) })) }
  })()
  const convert = (values: Record<string, unknown>) => testinyCaseToImportItem({ id: 41, title: 'L', ...values } as TestinyTestCase, ctx({ fieldPlan: plan }))

  it('a dropdown holding 228 is "Jane Doe", and its options are labels', () => {
    const r = convert({ cf__approver: 228 })
    assert.equal(r.item!.customFieldValues![fieldId('Approver')], 'Jane Doe')
    assert.deepEqual(r.optionValues.Approver, ['Jane Doe'])
    assert.deepEqual(plan.fields.find((f) => f.testlaneName === 'Approver')!.options, ['Jane Doe', 'Raj Patel'])
    assert.equal(convert({ cf__approver: '229' }).item!.customFieldValues![fieldId('Approver')], 'Raj Patel')
  })

  it('a multi-select of ids is a list of labels; an unlisted value stays as given', () => {
    const r = convert({ cf__regions: [1, 2, 7] })
    assert.deepEqual(r.item!.customFieldValues![fieldId('Regions')], ['EMEA', 'APAC', '7'])
    assert.equal(convert({ cf__approver: 300 }).item!.customFieldValues![fieldId('Approver')], '300')
  })

  it("a user field holding a Testiny user id is that user's name, never name <email>; else email, else Testiny user <id>", () => {
    assert.equal(convert({ cf__qareviewer: 12 }).item!.customFieldValues![fieldId('QA Reviewer')], 'Eda Editor')
    assert.equal(convert({ cf__qareviewer: '11' }).item!.customFieldValues![fieldId('QA Reviewer')], 'Olu Owner')
    assert.equal(convert({ cf__qareviewer: 4040 }).item!.customFieldValues![fieldId('QA Reviewer')], 'Testiny user 4040')
    const emailOnly = matchTestinyUsers([{ id: 5, email: 'solo@example.com' }], [])
    const r = testinyCaseToImportItem({ id: 42, title: 'E', cf__qareviewer: 5 } as TestinyTestCase, ctx({ fieldPlan: plan, users: emailOnly }))
    assert.equal(r.item!.customFieldValues![fieldId('QA Reviewer')], 'solo@example.com')
  })

  it('a user-list field is a list of names, its options the names', () => {
    const r = convert({ cf__watchers: [11, 12, 4040] })
    assert.deepEqual(r.item!.customFieldValues![fieldId('Watchers')], ['Olu Owner', 'Eda Editor', 'Testiny user 4040'])
    assert.deepEqual(r.optionValues.Watchers, ['Olu Owner', 'Eda Editor', 'Testiny user 4040'])
  })

  it('Testiny Owner, Created By and Modified By keep name <email>', () => {
    const r = convert({ modified_by: 12 })
    assert.equal(r.item!.customFieldValues![fieldId('Testiny Modified By')], 'Eda Editor <editor@example.com>')
  })
})

describe('matchTestinyUsers', () => {
  it('matches by email, case-insensitive', () => {
    assert.deepEqual(users.get(11), { name: 'Olu Owner', email: 'Owner@Example.com', testlaneUserId: 'U_OWNER' })
    assert.equal(users.get(12)!.testlaneUserId, 'U_EDITOR')
    assert.equal(users.get(99)!.testlaneUserId, null)
  })
})

describe('usersFromProfiles (BUG-389)', () => {
  it("keys by user_id, never the profile's own id", () => {
    const users = usersFromProfiles([{ id: 7001, user_id: 11, email: 'Owner@Example.com', first_name: 'Olu', last_name: 'Owner' }])
    assert.deepEqual(users, [{ id: 11, email: 'Owner@Example.com', first_name: 'Olu', last_name: 'Owner' }])
    assert.ok(!users.some((u) => u.id === 7001))
  })

  it('skips a row without a numeric user_id', () => {
    assert.deepEqual(usersFromProfiles([{ id: 7002, email: 'x@example.com' }, { id: 7003, user_id: '12' as unknown as number }]), [])
  })

  it('names from first_name/last_name, else display_name, else name', () => {
    assert.deepEqual(usersFromProfiles([{ user_id: 1, last_name: 'Only' }])[0], { id: 1, email: null, first_name: null, last_name: 'Only' })
    assert.deepEqual(usersFromProfiles([{ user_id: 2, display_name: 'Pat Lee', name: 'ignored' }])[0], { id: 2, email: null, first_name: 'Pat Lee', last_name: null })
    assert.deepEqual(usersFromProfiles([{ user_id: 3, name: 'Sam Roe' }])[0], { id: 3, email: null, first_name: 'Sam Roe', last_name: null })
  })

  it('fed to matchTestinyUsers, matches by email', () => {
    const map = matchTestinyUsers(usersFromProfiles([{ id: 7001, user_id: 11, email: 'OWNER@example.com', first_name: 'Olu', last_name: 'Owner' }]), [{ id: 'U_OWNER', email: 'owner@example.com' }])
    assert.deepEqual(map.get(11), { name: 'Olu Owner', email: 'OWNER@example.com', testlaneUserId: 'U_OWNER' })
    assert.equal(map.get(7001), undefined)
  })
})
