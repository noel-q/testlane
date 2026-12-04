/**
 * WI-171: Admin › Custom Fields' search and filters (filterCustomFields).
 * Run: pnpm --filter @testlane/web run test:custom-field-filters
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { AdminCustomField } from '@/fresh/data/demo-model'
import {
  customFieldFiltersActive,
  filterCustomFields,
  isOnEveryActiveProject,
  NO_CUSTOM_FIELD_FILTERS,
  type CustomFieldFilters,
} from './custom-field-filters'

type Field = Pick<AdminCustomField, 'name' | 'type' | 'required' | 'inNewProjects' | 'projectIds'>
const ACTIVE = ['p1', 'p2', 'p3']

const onAll: Field = { name: 'Browser', type: 'Multi-Select', required: true, inNewProjects: false, projectIds: 'all' }
const handOnAll: Field = { name: 'Region', type: 'Text', required: true, inNewProjects: false, projectIds: ['p3', 'p1', 'p2', 'archived'] }
const missingOne: Field = { name: 'Build number', type: 'Number (integer)', required: true, inNewProjects: false, projectIds: ['p1', 'p2'] }
const onNone: Field = { name: 'Signature', type: 'Text', required: true, inNewProjects: false, projectIds: [] }
const auto: Field = { name: 'Component', type: 'Multi-Select', required: false, inNewProjects: true, projectIds: 'all' }
const plain: Field = { name: 'Notes', type: 'Multi-Line Text', required: false, inNewProjects: false, projectIds: ['p1'] }
const FIELDS = [onAll, handOnAll, missingOne, onNone, auto, plain]

const names = (fields: Field[]) => fields.map((f) => f.name)
const run = (filters: Partial<CustomFieldFilters>, active = ACTIVE) =>
  names(filterCustomFields(FIELDS, { ...NO_CUSTOM_FIELD_FILTERS, ...filters }, active))

describe('filterCustomFields (WI-171)', () => {
  it('no filters keeps every field', () => {
    assert.deepEqual(run({}), names(FIELDS))
    assert.equal(customFieldFiltersActive(NO_CUSTOM_FIELD_FILTERS), false)
  })

  it('search matches the name or the type label, case-insensitive, trimmed', () => {
    assert.deepEqual(run({ search: '  bUILD ' }), ['Build number'])
    assert.deepEqual(run({ search: 'multi-select' }), ['Browser', 'Component'])
    assert.deepEqual(run({ search: 'line' }), ['Notes'])
    assert.deepEqual(run({ search: 'nothing like it' }), [])
    assert.equal(customFieldFiltersActive({ ...NO_CUSTOM_FIELD_FILTERS, search: 'x' }), true)
  })

  it('Required on all projects: "all", or every active id held (an archived one extra is fine)', () => {
    assert.deepEqual(run({ required: 'all' }), ['Browser', 'Region'])
  })

  it('Required on some projects: required and not on every active project, a required field on no project included', () => {
    assert.deepEqual(run({ required: 'some' }), ['Build number', 'Signature'])
  })

  it('Not required', () => {
    assert.deepEqual(run({ required: 'none' }), ['Component', 'Notes'])
  })

  it('New projects: added automatically or not', () => {
    assert.deepEqual(run({ newProjects: 'auto' }), ['Component'])
    assert.deepEqual(run({ newProjects: 'manual' }), ['Browser', 'Region', 'Build number', 'Signature', 'Notes'])
  })

  it('filters combine', () => {
    assert.deepEqual(run({ required: 'none', newProjects: 'auto' }), ['Component'])
    assert.deepEqual(run({ required: 'all', search: 'reg' }), ['Region'])
    assert.deepEqual(run({ required: 'all', newProjects: 'auto' }), [])
  })

  it('an empty active list: only "all" counts as every project', () => {
    assert.deepEqual(run({ required: 'all' }, []), ['Browser'])
    assert.deepEqual(run({ required: 'some' }, []), ['Region', 'Build number', 'Signature'])
    assert.equal(isOnEveryActiveProject({ projectIds: [] }, []), false)
    assert.equal(isOnEveryActiveProject({ projectIds: 'all' }, []), true)
  })

  it('isOnEveryActiveProject: a field missing one active id is not on every project', () => {
    assert.equal(isOnEveryActiveProject(missingOne, ACTIVE), false)
    assert.equal(isOnEveryActiveProject(handOnAll, ACTIVE), true)
  })
})
