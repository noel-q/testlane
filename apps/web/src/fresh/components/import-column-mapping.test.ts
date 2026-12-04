/**
 * Unit tests for the CSV import wizard's column mapping (WI-146): the custom-field-by-name rule and the owner match.
 * Run: pnpm --filter @testlane/web test:import-mapping
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  applyFieldNameMappings,
  initialMappings,
  mappingsByFieldName,
  matchOwnerToMember,
  type MappableField,
} from './import-column-mapping'

const area: MappableField = { id: 'F_AREA', name: 'Area', type: 'Text' }
const points: MappableField = { id: 'F_POINTS', name: 'Points', type: 'Number (integer)' }
const severityField: MappableField = { id: 'F_SEV', name: 'Severity', type: 'Text' }
const platforms: MappableField = { id: 'F_PLAT', name: 'Platforms', type: 'Multi-Select', values: ['Web', 'iOS'] }

const targets = (mappings: Array<{ target: string }>) => mappings.map((mapping) => mapping.target)

describe('mappingsByFieldName', () => {
  it('maps an assigned field, an org field and a built-in alias', () => {
    const mapped = mappingsByFieldName(['Title', 'Area', 'Points', 'Severity'], [area], [area, points])
    assert.deepEqual(targets(mapped), ['title', 'custom:F_AREA', 'create-custom-field', 'priority'])
    assert.deepEqual(mapped[2].newField, {
      mappingKey: 'new:2',
      name: 'Points',
      type: 'Number (integer)',
      required: false,
    })
  })

  it('gives a header equal to a built-in alias and a field to the built-in while it is free', () => {
    assert.deepEqual(targets(mappingsByFieldName(['Severity'], [severityField], [])), ['priority'])
    assert.deepEqual(
      targets(mappingsByFieldName(['Priority', 'Severity'], [severityField], [])),
      ['priority', 'custom:F_SEV'],
    )
  })

  it('matches names trimmed and in any case, one column per field', () => {
    assert.deepEqual(targets(mappingsByFieldName([' area ', 'AREA'], [area], [])), ['custom:F_AREA', 'skip'])
  })

  it('copies an org option field with its options', () => {
    const [mapped] = mappingsByFieldName(['platforms'], [], [platforms])
    assert.equal(mapped.target, 'create-custom-field')
    assert.deepEqual(mapped.newField, {
      mappingKey: 'new:0',
      name: 'Platforms',
      type: 'Multi-Select',
      required: false,
      values: ['Web', 'iOS'],
    })
  })

  it('reads Description and Tags exactly, never loosely', () => {
    assert.deepEqual(targets(initialMappings(['Description', 'Tags', 'Labels', 'Summary'])), [
      'description',
      'tags',
      'skip',
      'skip',
    ])
    assert.deepEqual(targets(initialMappings(['Stage', 'Percentage'])), ['skip', 'skip'])
  })

  it('reads every header task-02 exports as its built-in', () => {
    const header = [
      'Test case ID',
      'Title',
      'Folder',
      'Template',
      'Priority',
      'Type',
      'Automation status',
      'Owner',
      'Tags',
      'Description',
      'Preconditions',
      'Steps',
      'Expected Result',
    ]
    assert.deepEqual(targets(mappingsByFieldName(header, [], [])), [
      'externalId',
      'title',
      'folder',
      'template',
      'priority',
      'type',
      'automationStatus',
      'owner',
      'tags',
      'description',
      'preconditions',
      'steps',
      'expectedResult',
    ])
  })

  it('gives exactly initialMappings when there are no fields', () => {
    const headers = ['Name', 'Expected', 'Expected', 'Suite name', 'Case Id', 'Whatever', '']
    assert.deepEqual(mappingsByFieldName(headers, [], []), initialMappings(headers))
  })
})

describe('applyFieldNameMappings', () => {
  it('changes only columns still on their first mapping', () => {
    const headers = ['Title', 'Area', 'Points']
    const current = initialMappings(headers)
    current[1] = { header: 'Area', target: 'preconditions' }
    const next = applyFieldNameMappings(current, headers, [area, points], [])
    assert.deepEqual(targets(next), ['title', 'preconditions', 'custom:F_POINTS'])
  })

  it('returns the same array when nothing matches', () => {
    const headers = ['Title', 'Steps']
    const current = initialMappings(headers)
    assert.equal(applyFieldNameMappings(current, headers, [area], [points]), current)
  })
})

describe('matchOwnerToMember', () => {
  const members = [
    { id: 'U1', name: 'Ann Lee', email: 'ann@example.com' },
    { id: 'U2', name: 'Bob Day', email: 'bob@example.com' },
    { id: 'U3', name: 'Sam Roe', email: 'sam1@example.com' },
    { id: 'U4', name: 'Sam Roe', email: 'sam2@example.com' },
  ]

  it('matches an email in any case', () => {
    assert.equal(matchOwnerToMember(' ANN@Example.com ', members), 'U1')
  })

  it('matches one member by exact display name', () => {
    assert.equal(matchOwnerToMember('bob day', members), 'U2')
  })

  it('leaves an unknown or ambiguous owner unassigned', () => {
    assert.equal(matchOwnerToMember('Nobody', members), undefined)
    assert.equal(matchOwnerToMember('Sam Roe', members), undefined)
    assert.equal(matchOwnerToMember('', members), undefined)
  })
})
