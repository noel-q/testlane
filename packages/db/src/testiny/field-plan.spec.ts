/**
 * Which Testlane fields a Testiny import writes (WI-141, D8; `testiny-import-api.md` §3.7). Fixture field list
 * `custom-fields.json` is made up, its shape **assumed** from Testiny's CLI 1.42.2 model.
 * Run from packages/db: pnpm test:testiny
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import { TESTINY_TYPE_VALUES } from '../import/migration'
import {
  applyTestinyFieldChoices,
  planTestinyFields,
  testlaneFieldAccepts,
  testlaneTypeForTestinyType,
  TESTINY_CUSTOM_FIELD_NAMES,
  testinyFieldChoicesProblem,
  type TestlaneFieldCandidate,
} from './field-plan'
import type { TestinyCustomField } from './types'

const fields: TestinyCustomField[] = JSON.parse(
  readFileSync(new URL('./__fixtures__/custom-fields.json', import.meta.url), 'utf8'),
)

/** Tom's guide, §3.7: Testiny field → Testlane field name and type. */
const SECTION_3_7 = [
  ['cf__references', 'References', 'Multi-Line Text'],
  ['cf__reviewcomments', 'Review Comments', 'Multi-Line Text'],
  ['cf__ursids', 'URS IDs', 'Multi-Line Text'],
  ['cf__automationref', 'Automation Ref', 'Text'],
  ['cf__testrailid', 'TestRail ID', 'Text'],
  ['cf__releasetag', 'Release Tag', 'Text'],
  ['cf__paymentstags', 'Payments API Tags', 'Multi-Select'],
  ['testcase_type', 'Testiny Type', 'Text'],
  ['priority', 'Testiny Priority', 'Number (integer)'],
  ['owner', 'Testiny Owner', 'Text'],
  ['created_by', 'Testiny Created By', 'Text'],
  ['modified_by', 'Testiny Modified By', 'Text'],
] as const

describe('planTestinyFields', () => {
  const plan = planTestinyFields(fields, [])

  it('maps every §3.7 Testiny field to the Testlane name Tom\'s guide gives', () => {
    const rows = SECTION_3_7.map(([source, name, type]) => {
      const planned = plan.fields.find((f) => f.source === source)
      return `| ${source} | ${planned?.testlaneName} | ${planned?.testlaneType} | ${planned?.testlaneName === name && planned?.testlaneType === type ? 'same' : 'DIFFERENT'} |`
    })
    console.log(['| Testiny | Testlane name | Testlane type | vs §3.7 |', '| --- | --- | --- | --- |', ...rows, '| cf__isautomated | built-in automation_status | - | same |'].join('\n'))
    for (const [source, name, type] of SECTION_3_7) {
      const planned = plan.fields.find((f) => f.source === source)
      assert.ok(planned, `${source} is planned`)
      assert.equal(planned.testlaneName, name)
      assert.equal(planned.testlaneType, type)
    }
    assert.equal(plan.automationSource, 'cf__isautomated')
    assert.ok(!plan.fields.some((f) => f.source === 'cf__isautomated'))
    assert.equal(Object.keys(TESTINY_CUSTOM_FIELD_NAMES).length, 7)
  })

  it('N-BUG-48: plans no Summary field (it is the case\'s own Summary), and still plans References', () => {
    assert.ok(!plan.fields.some((f) => f.source === 'cf__summary'))
    assert.ok(!plan.fields.some((f) => /^summary/i.test(f.testlaneName)), plan.fields.map((f) => f.testlaneName).join())
    assert.equal(plan.fields.find((f) => f.source === 'cf__references')!.testlaneName, 'References')
  })

  it('N-BUG-53: names Testiny\'s type "Testiny Type", never "Type"', () => {
    assert.equal(plan.fields.find((f) => f.source === 'testcase_type')!.testlaneName, 'Testiny Type')
    assert.ok(!plan.fields.some((f) => f.testlaneName === 'Type'))
  })

  it('makes Type a dropdown with the 26 Testiny type options', () => {
    const type = plan.fields.find((f) => f.source === 'testcase_type')!
    assert.equal(type.asDropdown, true)
    assert.deepEqual(type.options, TESTINY_TYPE_VALUES)
    assert.equal(type.options.length, 26)
  })

  it('WI-186: always plans Status (a dropdown, with Testiny\'s own values when it lists them) and Estimate (Duration)', () => {
    const status = plan.fields.find((f) => f.source === 'status')!
    assert.deepEqual([status.testlaneName, status.testlaneType, status.asDropdown, status.kind], ['Status', 'Text', true, 'dropdown'])
    assert.deepEqual(status.options, [])
    const estimate = plan.fields.find((f) => f.source === 'estimate')!
    assert.deepEqual([estimate.testlaneName, estimate.testlaneType, estimate.kind], ['Estimate', 'Duration', 'duration'])
    const listed = planTestinyFields(
      [
        ...fields,
        { table: 'testcases', name: 'status', type: 'string', is_builtin: true, options: { fixedValues: [{ value: 'DRAFT' }, { value: 'READY' }] } },
        { table: 'testruns', name: 'status', type: 'string', is_builtin: true, options: { fixedValues: [{ value: 'OPEN' }] } },
      ],
      [],
    )
    assert.deepEqual(listed.fields.find((f) => f.source === 'status')!.options, ['DRAFT', 'READY'])
    assert.ok(!listed.fields.some((f) => f.source === 'cf__status'), 'the built-in stays a fixed source, never a custom field')
  })

  it('maps every other case field by its display name and type', () => {
    const byName = Object.fromEntries(plan.fields.map((f) => [f.testlaneName, [f.testlaneType, f.asDropdown, f.kind]]))
    assert.deepEqual(byName['Estimate (hours)'], ['Number (float)', false, 'float'])
    assert.deepEqual(byName['Device count'], ['Number (integer)', false, 'integer'])
    assert.deepEqual(byName['Needs review'], ['Boolean', false, 'boolean'])
    assert.deepEqual(byName['Due date'], ['Date', false, 'date'])
    assert.deepEqual(byName['Last run'], ['Date & Time', false, 'datetime'])
    assert.deepEqual(byName.Platforms, ['Multi-Select', false, 'multi'])
    assert.deepEqual(byName['Risk class'], ['Text', true, 'dropdown'])
    assert.deepEqual(plan.fields.find((f) => f.testlaneName === 'Risk class')!.options, ['Low', 'High'])
    assert.deepEqual(plan.fields.find((f) => f.testlaneName === 'Payments API Tags')!.options, ['EF-A', 'EF-B', 'EF-C'])
  })

  it('makes an unknown type Text with a warning, and skips other tables', () => {
    assert.deepEqual(plan.fields.find((f) => f.testlaneName === 'Weird')!.testlaneType, 'Text')
    assert.ok(plan.warnings.includes('UNKNOWN_FIELD_TYPE:cf__weird:GEOLOCATION'))
    assert.ok(!plan.fields.some((f) => f.testlaneName === 'Run note'))
  })

  it('never plans a required field, and creates every field when the project has none', () => {
    assert.ok(plan.fields.every((f) => !('required' in f)))
    assert.ok(plan.fields.every((f) => f.testlaneFieldId === undefined))
  })

  it('reuses a project field of the same name (case-insensitive) and warns on a type mismatch', () => {
    const reused = planTestinyFields(fields, [
      { id: 'F_TYPE', name: 'testiny type', type: 'Text', asDropdown: true },
      { id: 'F_REFS', name: 'References', type: 'Text' },
    ])
    assert.equal(reused.fields.find((f) => f.source === 'testcase_type')!.testlaneFieldId, 'F_TYPE')
    assert.equal(reused.fields.find((f) => f.source === 'cf__references')!.testlaneFieldId, 'F_REFS')
    assert.ok(reused.warnings.includes('FIELD_TYPE_MISMATCH:References'))
    assert.ok(!reused.warnings.includes('FIELD_TYPE_MISMATCH:Testiny Type'))
  })

  it('N-BUG-52: a second field with the same Testlane name is renamed "<name> (<Testiny name>)" with a note, not dropped', () => {
    const clash = planTestinyFields([{ table: 'testcase', name: 'owner2', display_name: 'Testiny Owner', type: 'STRING' }], [])
    assert.ok(clash.warnings.includes('FIELD_RENAMED:cf__owner2:Testiny Owner (owner2)'))
    assert.equal(clash.fields.filter((f) => f.testlaneName === 'Testiny Owner').length, 1)
    assert.equal(clash.fields.find((f) => f.source === 'cf__owner2')!.testlaneName, 'Testiny Owner (owner2)')
    assert.deepEqual(clash.notes, [
      { source: 'cf__owner2', kind: 'renamed', title: 'Testiny Owner', message: 'Warning: Testiny field "Testiny Owner" is imported as "Testiny Owner (owner2)": another field already has that name.' },
    ])
  })

  it('N-BUG-52: two Testiny fields named "Status" beside the fixed Status give "Status (webstatus)"; a third clash on that name is dropped with a note', () => {
    const plan2 = planTestinyFields(
      [
        { table: 'testcases', name: 'webstatus', display_name: 'Status', type: 'string' },
        { table: 'testcases', name: 'webstatus2', display_name: 'Status (webstatus)', type: 'string' },
      ],
      [],
    )
    assert.equal(plan2.fields.find((f) => f.source === 'status')!.testlaneName, 'Status')
    assert.equal(plan2.fields.find((f) => f.source === 'cf__webstatus')!.testlaneName, 'Status (webstatus)')
    // The second's own name is taken by the first's new one; its renamed name is free.
    assert.equal(plan2.fields.find((f) => f.source === 'cf__webstatus2')!.testlaneName, 'Status (webstatus) (webstatus2)')
    const dropped = planTestinyFields(
      [
        { table: 'testcases', name: 'a', display_name: 'Status (b)', type: 'string' },
        { table: 'testcases', name: 'b', display_name: 'Status', type: 'string' },
        { table: 'testcases', name: 'b2', display_name: 'status (b)', type: 'string' },
      ],
      [],
    )
    assert.ok(!dropped.fields.some((f) => f.source === 'cf__b'), 'Status and "Status (b)" are both taken')
    assert.ok(dropped.warnings.includes('FIELD_NAME_TAKEN:cf__b:Status'))
    assert.deepEqual(
      dropped.notes.find((n) => n.source === 'cf__b'),
      { source: 'cf__b', kind: 'dropped', title: 'Status', message: 'Warning: Testiny field "Status" not imported: other fields already have the names "Status" and "Status (b)".' },
    )
  })

  it('N-BUG-52: an unknown type is a note as well as a warning', () => {
    assert.ok(plan.notes.some((n) => n.source === 'cf__weird' && n.kind === 'unknown-type' && n.message.includes('(GEOLOCATION), so it is imported as Text')))
  })

  it('N-BUG-47: a dropdown and a multi-select whose values are ids get their labels as options and a value → label map', () => {
    const labelled = planTestinyFields(
      [
        { table: 'testcases', name: 'qareviewerpick', display_name: 'Reviewer pick', type: 'string', options: { fixedValues: [{ value: 228, displayValue: 'Jane Doe' }, { value: 229, displayValue: 'Raj Patel' }, { value: 230 }] } },
        { table: 'testcases', name: 'regions', display_name: 'Regions', type: 'list', options: { fixedValues: [{ value: 1, displayValue: 'EMEA' }, { value: 2, displayValue: 'APAC' }] } },
        { table: 'testcases', name: 'status', type: 'string', is_builtin: true, options: { fixedValues: [{ value: 5, displayValue: 'Ready' }] } },
      ],
      [],
    )
    const pick = labelled.fields.find((f) => f.source === 'cf__qareviewerpick')!
    assert.deepEqual([pick.kind, pick.options, pick.labels], ['dropdown', ['Jane Doe', 'Raj Patel', '230'], { '228': 'Jane Doe', '229': 'Raj Patel' }])
    const regions = labelled.fields.find((f) => f.source === 'cf__regions')!
    assert.deepEqual([regions.kind, regions.options, regions.labels], ['multi', ['EMEA', 'APAC'], { '1': 'EMEA', '2': 'APAC' }])
    const status = labelled.fields.find((f) => f.source === 'status')!
    assert.deepEqual([status.options, status.labels], [['Ready'], { '5': 'Ready' }])
    assert.equal(labelled.fields.find((f) => f.source === 'testcase_type')!.labels, undefined, 'Testiny Type keeps its own mapping')
  })

  it('N-BUG-47 (inferred types): user, userlist, multiuser and users are user fields; integer and string never are', () => {
    // Assumed type strings, to confirm against a real instance (the Fields step shows each field's type).
    for (const type of ['user', 'USER', 'user_id', 'userref']) assert.deepEqual([testlaneTypeForTestinyType(type)!.testlaneType, testlaneTypeForTestinyType(type)!.kind], ['Text', 'user'], type)
    for (const type of ['userlist', 'user_list', 'multiuser', 'multi-user', 'users']) assert.deepEqual([testlaneTypeForTestinyType(type)!.testlaneType, testlaneTypeForTestinyType(type)!.kind], ['Multi-Select', 'users'], type)
    assert.equal(testlaneTypeForTestinyType('integer')!.kind, 'integer')
    assert.equal(testlaneTypeForTestinyType('string')!.kind, 'text')
  })
})

describe('testlaneTypeForTestinyType', () => {
  it('reads Testiny type names loosely', () => {
    assert.equal(testlaneTypeForTestinyType('rich_text')!.testlaneType, 'Multi-Line Text')
    assert.equal(testlaneTypeForTestinyType('multi-select')!.testlaneType, 'Multi-Select')
    assert.equal(testlaneTypeForTestinyType('date_time')!.testlaneType, 'Date & Time')
    assert.equal(testlaneTypeForTestinyType(undefined)!.known, false)
  })
})

describe('applyTestinyFieldChoices (WI-177)', () => {
  const plan = planTestinyFields(fields, [])
  const TAG: TestlaneFieldCandidate = { id: '01TAGFIELD0000000000000000', name: 'Tag', type: 'Text', onProject: true }
  const CHOICE: TestlaneFieldCandidate = { id: '01CHOICEFIELD0000000000000', name: 'Suite', type: 'Text', asDropdown: true, onProject: false }
  const NOTES: TestlaneFieldCandidate = { id: '01NOTESFIELD00000000000000', name: 'Notes', type: 'Multi-Line Text', onProject: true }
  const COUNT: TestlaneFieldCandidate = { id: '01COUNTFIELD00000000000000', name: 'Count', type: 'Number (integer)', onProject: true }
  const candidates = [TAG, CHOICE, NOTES, COUNT]
  const source = (p: typeof plan, s: string) => p.fields.find((f) => f.source === s)

  it('without options the plan is unchanged', () => {
    assert.deepEqual(applyTestinyFieldChoices(plan, undefined, candidates), { plan, skipped: [] })
  })

  it('existing points the source at that field, converted for its type; skip drops it; create renames it', () => {
    const { plan: chosen, skipped } = applyTestinyFieldChoices(
      plan,
      { fieldMapping: { cf__releasetag: { action: 'existing', testlaneFieldId: TAG.id }, cf__reviewcomments: { action: 'skip' }, cf__testrailid: { action: 'create', name: '  Legacy ID ' } } },
      candidates,
    )
    assert.deepEqual(skipped, [])
    const tag = source(chosen, 'cf__releasetag')!
    assert.deepEqual([tag.testlaneFieldId, tag.testlaneName, tag.kind, tag.mapped], [TAG.id, 'Tag', 'text', { onProject: true }])
    assert.equal(source(chosen, 'cf__reviewcomments'), undefined)
    assert.equal(source(chosen, 'cf__testrailid')!.testlaneName, 'Legacy ID')
    assert.equal(chosen.fields.length, plan.fields.length - 1)
  })

  it('a text value into a dropdown field is a dropdown value; a rich one into Multi-Line Text stays rich', () => {
    const { plan: chosen } = applyTestinyFieldChoices(
      plan,
      { fieldMapping: { cf__automationref: { action: 'existing', testlaneFieldId: CHOICE.id }, cf__reviewcomments: { action: 'existing', testlaneFieldId: NOTES.id } } },
      candidates,
    )
    assert.deepEqual([source(chosen, 'cf__automationref')!.kind, source(chosen, 'cf__automationref')!.mapped], ['dropdown', { onProject: false }])
    assert.equal(source(chosen, 'cf__reviewcomments')!.kind, 'rich')
  })

  it('createFields false drops every create, stated or default, and lists it; a default existing stays', () => {
    const { plan: chosen, skipped } = applyTestinyFieldChoices(
      plan,
      { createFields: false, fieldMapping: { cf__releasetag: { action: 'existing', testlaneFieldId: TAG.id }, cf__testrailid: { action: 'create', name: 'Legacy ID' } } },
      candidates,
      new Set(['testcase_type']),
    )
    assert.deepEqual(chosen.fields.map((f) => f.source).sort(), ['cf__releasetag', 'testcase_type'])
    assert.ok(skipped.every((s) => s.reason === 'creating-off'))
    assert.ok(skipped.some((s) => s.source === 'cf__testrailid' && s.testlaneName === 'Legacy ID'))
    assert.equal(skipped.length, plan.fields.length - 2)
  })

  it('an existing field no longer there is left out and listed', () => {
    const { skipped } = applyTestinyFieldChoices(plan, { fieldMapping: { cf__releasetag: { action: 'existing', testlaneFieldId: '01GONE0000000000000000000' } } }, candidates)
    assert.deepEqual(skipped, [{ source: 'cf__releasetag', testlaneName: 'Release Tag', reason: 'field-gone' }])
  })
})

describe('testinyFieldChoicesProblem (WI-177, D3)', () => {
  const plan = planTestinyFields(fields, [])
  const TAG: TestlaneFieldCandidate = { id: '01TAGFIELD0000000000000000', name: 'Tag', type: 'Text', onProject: true }
  const COUNT: TestlaneFieldCandidate = { id: '01COUNTFIELD00000000000000', name: 'Count', type: 'Number (integer)', onProject: true }
  const check = (mapping: Parameters<typeof testinyFieldChoicesProblem>[1]) => testinyFieldChoicesProblem(plan, mapping, [TAG, COUNT])

  it('accepts a compatible mapping, and no mapping', () => {
    assert.equal(check(undefined), null)
    assert.equal(check({ cf__releasetag: { action: 'existing', testlaneFieldId: TAG.id }, priority: { action: 'existing', testlaneFieldId: COUNT.id }, owner: { action: 'skip' } }), null)
  })

  it('names the source of each problem', () => {
    assert.equal(check({ cf__nothere: { action: 'skip' } }), '"cf__nothere" isn\'t a field of this Testiny project.')
    assert.equal(check({ priority: { action: 'existing', testlaneFieldId: TAG.id } }), 'priority: "Tag" (Text) can\'t hold Number (integer) values.')
    assert.equal(check({ cf__releasetag: { action: 'existing', testlaneFieldId: '01GONE0000000000000000000' } }), 'cf__releasetag: the chosen Testlane field isn\'t on this project.')
    assert.match(check({ cf__releasetag: { action: 'existing', testlaneFieldId: TAG.id }, owner: { action: 'existing', testlaneFieldId: TAG.id } })!, /^owner: "Tag" is already chosen for cf__releasetag/)
    assert.match(check({ cf__releasetag: { action: 'create', name: 'Same' }, owner: { action: 'create', name: 'same' } })!, /^owner: another field \(cf__releasetag\)/)
  })

  it("counts the defaults of the sources the mapping leaves out, naming the source it moved", () => {
    const defaults = { cf__releasetag: { action: 'existing' as const, testlaneFieldId: TAG.id } }
    assert.match(
      testinyFieldChoicesProblem(plan, { owner: { action: 'existing', testlaneFieldId: TAG.id } }, [TAG, COUNT], defaults)!,
      /^owner: "Tag" is already chosen for cf__releasetag/,
    )
    assert.match(
      testinyFieldChoicesProblem(plan, { owner: { action: 'create', name: 'release tag' } }, [TAG, COUNT], { cf__releasetag: { action: 'create', name: 'Release Tag' } })!,
      /^owner: another field \(cf__releasetag\)/,
    )
    // Moving the default's own source elsewhere frees its field.
    assert.equal(
      testinyFieldChoicesProblem(plan, { owner: { action: 'existing', testlaneFieldId: TAG.id }, cf__releasetag: { action: 'skip' } }, [TAG, COUNT], defaults),
      null,
    )
  })

  it('refuses the "Testiny ID" field as a target, existing or by a new field\'s name', () => {
    const ID: TestlaneFieldCandidate = { id: '01TESTINYIDFIELD0000000000', name: 'Testiny ID', type: 'Text', onProject: true }
    const expected = 'cf__releasetag: "Testiny ID" holds each case\'s Testiny ID, which the import writes there, so another field can\'t go into it.'
    assert.equal(testinyFieldChoicesProblem(plan, { cf__releasetag: { action: 'existing', testlaneFieldId: ID.id } }, [TAG, COUNT, ID]), expected)
    assert.equal(testinyFieldChoicesProblem(plan, { cf__releasetag: { action: 'create', name: ' testiny id ' } }, [TAG, COUNT, ID]), expected)
  })

  it('text-like kinds go into Text or Multi-Line Text; others need the same type', () => {
    const summary = plan.fields.find((f) => f.source === 'cf__references')!
    const priority = plan.fields.find((f) => f.source === 'priority')!
    assert.equal(testlaneFieldAccepts(summary, { type: 'Text' }), true)
    assert.equal(testlaneFieldAccepts(priority, { type: 'Text' }), false)
    assert.equal(testlaneFieldAccepts(priority, { type: 'Number (integer)' }), true)
  })
})
