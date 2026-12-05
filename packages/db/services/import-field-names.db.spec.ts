/**
 * WI-177 (task-02, D2): the bulk case import takes custom-field values by field name, and creates the missing fields it
 * is asked to (never required), as the CSV dialog does. Writes data, so it runs only on a disposable database
 * (src/testing/disposable-db.ts).
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/import-field-names.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

describe('bulk case import: values by field name (WI-177)', { skip }, () => {
  const stamp = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`
  let names: typeof import('../src/import/field-names')
  let fields: typeof import('./CustomFieldService')
  let projectId = ''
  let tagId = ''
  // Stamped: an organisation field named plain "Release Tag" would change the Testiny import spec's defaults.
  const TAG = `Release Tag ${stamp}`

  async function rows<T>(query: string, params: unknown[]): Promise<T[]> {
    const [result] = await pool!.query(query, params)
    return result as T[]
  }
  /** A case's value in the field named `field`, by the case's external ID. */
  async function valueOf(externalId: string, field: string): Promise<string | null> {
    const [found] = await rows<{ v: string | null }>(
      `SELECT COALESCE(v.value_text, CAST(v.value_json AS CHAR)) AS v FROM test_cases c
         JOIN case_custom_field_values v ON v.case_id = c.id JOIN custom_field_definitions d ON d.id = v.field_id
        WHERE c.project_id = ? AND c.external_id = ? AND d.name = ?`,
      [projectId, externalId, field],
    )
    return found?.v ?? null
  }
  const item = (externalId: string, extra: Record<string, unknown> = {}) => ({
    externalSource: 'spec',
    externalId,
    title: `By name ${externalId}`,
    ...extra,
  })

  before(async () => {
    names = await import('../src/import/field-names')
    fields = await import('./CustomFieldService')
    const { createProject } = await import('./ProjectService')
    projectId = (await createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug: `spec-by-name-${stamp}`, name: `Spec by name ${stamp}` })).id
    tagId = (await fields.createFieldDefinition({ actorId: SEED_ADMIN_ID, name: TAG, type: 'Text', projectIds: [projectId] })).id
  })

  after(async () => {
    await pool?.end()
  })

  it('writes a value given by field name, case-insensitively', async () => {
    const summary = await names.importCasesBulkByName({
      actorId: SEED_ADMIN_ID,
      projectId,
      items: [item('n1', { customFieldValuesByName: { [TAG]: 'x' } }), item('n2', { customFieldValuesByName: { [` ${TAG.toLowerCase()} `]: 'y' } })],
    })
    console.log(`by name: ${JSON.stringify(summary)}`)
    assert.deepEqual([summary.created, summary.errors], [2, 0])
    assert.equal(await valueOf('n1', TAG), 'x')
    assert.equal(await valueOf('n2', TAG), 'y')
  })

  it("an unknown name is that item's FIELD_NOT_FOUND; the other items are written, in request order", async () => {
    const summary = await names.importCasesBulkByName({
      actorId: SEED_ADMIN_ID,
      projectId,
      items: [item('u1', { customFieldValuesByName: { [TAG]: 'a' } }), item('u2', { customFieldValuesByName: { Nowhere: 'b' } }), item('u3')],
    })
    console.log(`unknown: ${JSON.stringify(summary.items)}`)
    assert.deepEqual(summary.items.map((r) => [r.index, r.status]), [[0, 'created'], [1, 'error'], [2, 'created']])
    assert.deepEqual([summary.items[1]!.code, summary.items[1]!.message, summary.items[1]!.externalId], ['FIELD_NOT_FOUND', 'No field named "Nowhere" on this project.', 'u2'])
    assert.equal((await rows('SELECT id FROM test_cases WHERE project_id = ? AND external_id = ?', [projectId, 'u2'])).length, 0)
  })

  it('createMissingFields with a fields entry creates the field (not required), adds its options and writes the values', async () => {
    const summary = await names.importCasesBulkByName({
      actorId: SEED_ADMIN_ID,
      projectId,
      createMissingFields: true,
      fields: [
        { name: `Legacy area ${stamp}`, type: 'Text' },
        { name: `Suite ${stamp}`, type: 'Text', asDropdown: true, options: ['10.9'] },
      ],
      items: [
        item('c1', { customFieldValuesByName: { [`Legacy area ${stamp}`]: 'North', [`Suite ${stamp}`]: '11.0' } }),
        item('c2', { customFieldValuesByName: { [`Suite ${stamp}`]: '10.9' } }),
      ],
    })
    console.log(`create: ${JSON.stringify(summary)}`)
    assert.deepEqual([summary.created, summary.errors], [2, 0])
    const [area] = await rows<{ required: number }>('SELECT required FROM custom_field_definitions WHERE org_id = ? AND name = ?', [SEED_ORG_ID, `Legacy area ${stamp}`])
    assert.equal(Number(area!.required), 0, 'never required')
    const [suite] = await rows<{ options_json: string[] | string }>('SELECT options_json FROM custom_field_definitions WHERE org_id = ? AND name = ?', [SEED_ORG_ID, `Suite ${stamp}`])
    const options = typeof suite!.options_json === 'string' ? JSON.parse(suite!.options_json) : suite!.options_json
    assert.deepEqual([...options].sort(), ['10.9', '11.0'])
    assert.equal(await valueOf('c1', `Legacy area ${stamp}`), 'North')
    assert.equal(await valueOf('c2', `Suite ${stamp}`), '10.9')

    // Without createMissingFields, a listed field that doesn't exist is still FIELD_NOT_FOUND.
    const off = await names.importCasesBulkByName({
      actorId: SEED_ADMIN_ID,
      projectId,
      fields: [{ name: `Unmade ${stamp}`, type: 'Text' }],
      items: [item('c3', { customFieldValuesByName: { [`Unmade ${stamp}`]: 'z' } })],
    })
    assert.equal(off.items[0]!.code, 'FIELD_NOT_FOUND')
  })

  it('the ULID map wins over a name for the same field; ULID-only items behave as before', async () => {
    const summary = await names.importCasesBulkByName({
      actorId: SEED_ADMIN_ID,
      projectId,
      items: [item('w1', { customFieldValues: { [tagId]: 'by id' }, customFieldValuesByName: { [TAG]: 'by name' } })],
    })
    assert.equal(summary.created, 1)
    assert.equal(await valueOf('w1', TAG), 'by id')
    const plain = await names.importCasesBulkByName({ actorId: SEED_ADMIN_ID, projectId, items: [item('w2', { customFieldValues: { [tagId]: 'plain' } })] })
    assert.deepEqual([plain.created, plain.errors], [1, 0])
    assert.equal(await valueOf('w2', TAG), 'plain')
  })
})
