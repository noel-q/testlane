/**
 * Bulk field edit (WI-136): `set_fields` sets priority, type, tags or a custom field on many cases. Each changed case
 * gets a version (priority, type, tags) and a `case.updated` row; a case already holding the values gets nothing; the
 * preview's count equals the edit's. Writes data, so it runs only on a disposable database
 * (src/testing/disposable-db.ts), and removes the project and fields it made. Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/bulk-field-edit.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

describe('bulk field edit: set_fields (WI-136)', { skip }, () => {
  let cases: typeof import('./TestCaseService')
  let fields: typeof import('./CustomFieldService')
  let projectId = ''
  const fieldIds: string[] = []
  const stamp = Date.now().toString(36)

  before(async () => {
    cases = await import('./TestCaseService')
    fields = await import('./CustomFieldService')
    const { createProject } = await import('./ProjectService')
    const slug = `spec-bfe-${stamp}`
    projectId = (await createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug, name: slug })).id
  })

  after(async () => {
    if (pool && projectId) {
      const [rows] = await pool.query('SELECT id FROM test_cases WHERE project_id = ?', [projectId])
      const caseIds = (rows as Array<{ id: string }>).map((r) => r.id)
      if (caseIds.length > 0) {
        await pool.query('DELETE FROM case_custom_field_values WHERE case_id IN (?)', [caseIds])
        await pool.query('DELETE FROM case_versions WHERE case_id IN (?)', [caseIds])
        await pool.query('DELETE FROM test_case_steps WHERE test_case_id IN (?)', [caseIds])
        await pool.query('DELETE FROM test_cases WHERE id IN (?)', [caseIds])
      }
      if (fieldIds.length > 0) {
        await pool.query('DELETE FROM custom_field_project_assignments WHERE field_id IN (?)', [fieldIds])
        await pool.query('DELETE FROM custom_field_definitions WHERE id IN (?)', [fieldIds])
      }
      await pool.query('DELETE FROM audit_log WHERE project_id = ? OR (entity_type = ? AND entity_id IN (?))', [projectId, 'custom_field', fieldIds.length ? fieldIds : ['-']])
      await pool.query('DELETE FROM ref_counters WHERE project_id = ?', [projectId])
      await pool.query('DELETE FROM project_roles WHERE project_id = ?', [projectId])
      await pool.query('DELETE FROM projects WHERE id = ?', [projectId])
    }
    await pool?.end()
  })

  const create = async (title: string, extra: Partial<Parameters<typeof cases.createCase>[0]> = {}) =>
    (await cases.createCase({ actorId: SEED_ADMIN_ID, projectId, title, steps: [{ action: 'a', expectedResult: 'b' }], creationSource: 'quick_create', ...extra })).id
  const edit = (caseIds: string[], set: import('./TestCaseService').CaseFieldSet) =>
    cases.setFieldsBulk({ actorId: SEED_ADMIN_ID, projectId, caseIds, set })
  const preview = (caseIds: string[], set: import('./TestCaseService').CaseFieldSet) =>
    cases.previewBulkCases({ actorId: SEED_ADMIN_ID, projectId, action: 'set_fields', caseIds, set })
  const q = async <T>(query: string, params: unknown[]) => (await pool!.query(query, params))[0] as T[]
  const counts = async (ids: string[]) => ({
    versions: Number((await q<{ n: number }>('SELECT COUNT(*) n FROM case_versions WHERE case_id IN (?)', [ids]))[0]!.n),
    audits: Number((await q<{ n: number }>("SELECT COUNT(*) n FROM audit_log WHERE project_id = ? AND action IN ('case.updated', 'case.bulk_edit')", [projectId]))[0]!.n),
  })

  it('priority on three cases, one already high: two versions, two case.updated rows, one summary; preview agrees', async () => {
    const [a, b, c] = [await create('p a'), await create('p b', { priority: 'high' }), await create('p c')]
    const before = await counts([a, b, c])
    const pv = await preview([a, b, c], { priority: 'high' })
    assert.deepEqual({ count: pv.count, unchanged: pv.unchanged, skipped: pv.skipped }, { count: 2, unchanged: 1, skipped: [] })
    assert.deepEqual(await counts([a, b, c]), before, 'the preview writes nothing')
    const result = await edit([a, b, c], { priority: 'high' })
    assert.equal(result.count, 2)
    assert.equal(result.unchanged, 1)
    assert.deepEqual(new Set(result.changedIds), new Set([a, c]))
    const versions = await q<{ case_id: string; changes: Array<{ field: string; to: string }>; steps: number }>(
      "SELECT case_id, changes, JSON_LENGTH(snapshot, '$.steps') steps FROM case_versions WHERE case_id IN (?)",
      [[a, b, c]],
    )
    assert.deepEqual(versions.map((v) => v.case_id).sort(), [a, c].sort())
    assert.ok(versions.every((v) => v.changes.some((ch) => ch.field === 'priority' && ch.to === 'high') && Number(v.steps) === 1))
    const audits = await q<{ entity_id: string; old_value: unknown; new_value: unknown; metadata: { source: string } }>(
      "SELECT entity_id, old_value, new_value, metadata FROM audit_log WHERE project_id = ? AND action = 'case.updated' AND entity_id IN (?)",
      [projectId, [a, b, c]],
    )
    assert.deepEqual(audits.map((r) => r.entity_id).sort(), [a, c].sort())
    assert.ok(audits.every((r) => JSON.stringify(r.old_value) === '{"priority":"medium"}' && JSON.stringify(r.new_value) === '{"priority":"high"}' && r.metadata.source === 'bulk_edit'))
    const [summary] = await q<{ new_value: { count: number; unchanged: number } }>(
      "SELECT new_value FROM audit_log WHERE project_id = ? AND action = 'case.bulk_edit' ORDER BY created_at DESC LIMIT 1",
      [projectId],
    )
    assert.equal(summary!.new_value.count, 2)
    assert.equal(summary!.new_value.unchanged, 1)
  })

  it('tags: add (deduplicated, order kept), remove of a missing tag is unchanged, replace [] clears, NULL reads as empty', async () => {
    const x = await create('t x', { tags: ['x'] })
    const nul = await create('t null')
    await pool!.query('UPDATE test_cases SET tags = NULL WHERE id = ?', [nul])
    assert.equal((await preview([x, nul], { tags: { mode: 'add', values: ['smoke', 'smoke', 'x'] } })).count, 2)
    await edit([x, nul], { tags: { mode: 'add', values: ['smoke', 'smoke', 'x'] } })
    const tagsOf = async (id: string) => (await q<{ tags: string[] }>('SELECT tags FROM test_cases WHERE id = ?', [id]))[0]!.tags
    assert.deepEqual(await tagsOf(x), ['x', 'smoke'])
    assert.deepEqual(await tagsOf(nul), ['smoke', 'x'])
    const [v] = await q<{ changes: Array<{ field: string; from: string; to: string }> }>('SELECT changes FROM case_versions WHERE case_id = ?', [x])
    assert.deepEqual(v!.changes, [{ field: 'tags', from: 'x', to: 'x, smoke' }])
    const removeMissing = await edit([x], { tags: { mode: 'remove', values: ['absent'] } })
    assert.deepEqual([removeMissing.count, removeMissing.unchanged], [0, 1])
    assert.equal((await preview([x, nul], { tags: { mode: 'replace', values: [] } })).count, 2)
    await edit([x, nul], { tags: { mode: 'replace', values: [] } })
    assert.deepEqual(await tagsOf(x), [])
    const order = await create('t order', { tags: ['b', 'a'] })
    assert.equal((await preview([order], { tags: { mode: 'replace', values: ['a', 'b'] } })).count, 1, 'replace counts another order as a change')
  })

  it('custom fields: set with and without a stored row (one row, one value column); clearing a required field is refused, nothing written', async () => {
    const text = await fields.createFieldDefinition({ actorId: SEED_ADMIN_ID, name: `Spec BFE text ${stamp}`, type: 'Text', asDropdown: true, values: ['One', 'Two'], projectIds: [projectId] })
    const required = await fields.createFieldDefinition({ actorId: SEED_ADMIN_ID, name: `Spec BFE req ${stamp}`, type: 'Number (integer)', required: true, projectIds: [projectId] })
    fieldIds.push(text.id, required.id)
    const withRow = await create('cf with', { customFieldValues: { [text.id]: 'One' } })
    const without = await create('cf without')
    assert.equal((await preview([withRow, without], { customField: { fieldId: text.id, value: 'Two' } })).count, 2)
    const result = await edit([withRow, without], { customField: { fieldId: text.id, value: 'Two' } })
    assert.equal(result.count, 2)
    const rows = await q<{ case_id: string; value_text: string | null; value_number: string | null; value_boolean: number | null; value_json: unknown }>(
      'SELECT case_id, value_text, value_number, value_boolean, value_json FROM case_custom_field_values WHERE field_id = ? AND case_id IN (?)',
      [text.id, [withRow, without]],
    )
    assert.equal(rows.length, 2)
    assert.ok(rows.every((r) => r.value_text === 'Two' && r.value_number === null && r.value_boolean === null && r.value_json === null))
    const again = await edit([withRow, without], { customField: { fieldId: text.id, value: 'Two' } })
    assert.deepEqual([again.count, again.unchanged], [0, 2])
    await assert.rejects(edit([withRow], { customField: { fieldId: text.id, value: 'Three' } }), (err: Error & { code?: string }) => err.code === 'INVALID_INPUT')
    const before = await counts([withRow, without])
    await assert.rejects(edit([withRow], { customField: { fieldId: required.id, value: null } }), (err: Error & { code?: string }) => err.code === 'REQUIRED_FIELD_MISSING')
    assert.deepEqual(await counts([withRow, without]), before)
    await assert.rejects(edit([withRow], { customField: { fieldId: '01ZZZZZZZZZZZZZZZZZZZZZZZZ', value: 'x' } }), (err: Error & { code?: string }) => err.code === 'FIELD_NOT_ASSIGNED')
  })

  it('picked archived and recycled ids are skipped; the rest change; the Archive scope is refused', async () => {
    const [live, archived, recycled] = [await create('s live'), await create('s archived'), await create('s recycled')]
    await cases.bulkUpdateCases({ actorId: SEED_ADMIN_ID, projectId, action: 'archive', caseIds: [archived] })
    await cases.recycleCasesBulk({ actorId: SEED_ADMIN_ID, projectId, caseIds: [recycled] })
    const pv = await preview([live, archived, recycled], { type: 'regression' })
    const result = await edit([live, archived, recycled], { type: 'regression' })
    assert.equal(result.count, 1)
    assert.equal(pv.count, result.count)
    assert.deepEqual(result.skipped.map((s) => s.reason).sort(), ['archived', 'recycled'])
    await assert.rejects(
      cases.setFieldsBulk({ actorId: SEED_ADMIN_ID, projectId, scope: { archived: true }, set: { type: 'smoke' } }),
      (err: Error & { code?: string }) => err.code === 'INVALID_INPUT',
    )
  })

  it('a scope: the preview count matches the active cases not already of the type', async () => {
    const [{ n }] = await q<{ n: number }>("SELECT COUNT(*) n FROM test_cases WHERE project_id = ? AND is_archived = 0 AND type <> 'smoke'", [projectId])
    const pv = await cases.previewBulkCases({ actorId: SEED_ADMIN_ID, projectId, action: 'set_fields', scope: 'project', set: { type: 'smoke' } })
    assert.equal(pv.count, Number(n))
    const result = await cases.setFieldsBulk({ actorId: SEED_ADMIN_ID, projectId, scope: 'project', set: { type: 'smoke' } })
    assert.equal(result.count, Number(n))
  })
})
