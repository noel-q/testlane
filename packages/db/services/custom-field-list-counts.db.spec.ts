/**
 * The custom-field list counts "with values" and "missing" in the database, in a fixed number of
 * queries plus one per required field, and gives the same numbers as getFieldDefinitionImpact; it
 * counts only when asked (`counts`, Admin › Custom Fields), so the every-page sync runs no count
 * (BUG-336, the list exhausted the pool at about 70 fields).
 * Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts).
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/custom-field-list-counts.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createId } from '../src/utils/id'

const skip = skipUnlessDisposable()
let counting = false
const queries: string[] = []
const pool: mysql.Pool | undefined = skip
  ? undefined
  : installTestDb({
      logQuery(query: string) {
        if (counting) queries.push(query)
      },
    })

describe('custom-field list impact counts', { skip }, () => {
  let fields: typeof import('./CustomFieldService')
  const stamp = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`
  let orgId = ''
  let adminId = ''
  let p1 = ''
  let p2 = ''
  const ids = { text: '', multi: '', number: '' }

  async function newCase(projectId: string, title: string, archived = false): Promise<string> {
    const id = createId()
    await pool!.query(
      `INSERT INTO test_cases (id, case_ref, project_id, title, created_by, is_archived) VALUES (?, ?, ?, ?, ?, ?)`,
      [id, `S-${id.slice(-8)}`, projectId, title, adminId, archived ? 1 : 0],
    )
    return id
  }

  async function value(caseId: string, fieldId: string, column: string, stored: unknown): Promise<void> {
    await pool!.query(
      `INSERT INTO case_custom_field_values (id, case_id, field_id, ${column}) VALUES (?, ?, ?, ?)`,
      [createId(), caseId, fieldId, stored],
    )
  }

  before(async () => {
    fields = await import('./CustomFieldService')
    const orgs = await import('./OrganisationService')
    const projects = await import('./ProjectService')
    orgId = (await orgs.createOrganisation({ actorId: SEED_ADMIN_ID, name: `Spec CF ${stamp}`, slug: `spec-cf-${stamp}` })).id
    const [roles] = await pool!.query('SELECT id FROM role_definitions WHERE org_id = ? AND level = 1', [orgId])
    adminId = createId()
    await pool!.query(
      `INSERT INTO users (id, org_id, email, name, role_definition_id, is_active) VALUES (?, ?, ?, 'Spec CF Admin', ?, 1)`,
      [adminId, orgId, `spec-cf-admin-${stamp}@example.test`, (roles as Array<{ id: string }>)[0].id],
    )
    p1 = (await projects.createProject({ actorId: adminId, slug: 'p1', name: `Spec CF P1 ${stamp}` })).id
    p2 = (await projects.createProject({ actorId: adminId, slug: 'p2', name: `Spec CF P2 ${stamp}` })).id
    // A third project, so the required fields on P1 and P2 aren't "required on all projects", which
    // only a Super Admin may set (WI-167).
    await projects.createProject({ actorId: adminId, slug: 'p3', name: `Spec CF P3 ${stamp}` })

    const create = (input: Omit<import('./CustomFieldService').CreateFieldDefinitionInput, 'actorId'>) =>
      fields.createFieldDefinition({ actorId: adminId, ...input })
    ids.text = (await create({ name: 'Site', type: 'Text', required: true, projectIds: [p1, p2] })).id
    ids.multi = (await create({ name: 'Tags', type: 'Multi-Select', values: ['x', 'y'], projectIds: [p1] })).id
    ids.number = (await create({ name: 'Effort', type: 'Number (integer)', required: true, projectIds: [p1, p2] })).id
    // Effort is inactive on P2, so P2's cases never count as missing it.
    await pool!.query('UPDATE custom_field_project_assignments SET active = 0 WHERE field_id = ? AND project_id = ?', [ids.number, p2])

    const c1 = await newCase(p1, 'all filled')
    const c2 = await newCase(p1, 'blank values')
    await newCase(p1, 'no values')
    const c4 = await newCase(p1, 'archived with a value', true)
    await newCase(p1, 'archived without values', true)
    const c5 = await newCase(p2, 'p2 filled')
    await newCase(p2, 'p2 no values')
    await value(c1, ids.text, 'value_text', 'Berlin')
    await value(c1, ids.multi, 'value_json', JSON.stringify(['x']))
    await value(c1, ids.number, 'value_number', 5)
    await value(c2, ids.text, 'value_text', '   ')
    await value(c2, ids.multi, 'value_json', JSON.stringify([]))
    await value(c4, ids.text, 'value_text', 'Paris')
    await value(c5, ids.text, 'value_text', 'Rome')
    await value(c5, ids.number, 'value_number', 7)
  })

  after(async () => {
    if (orgId) {
      const { clearOrgData } = await import('../src/seed/clear')
      const { db } = await import('../src/index')
      await clearOrgData(db as never, orgId)
    }
    await pool?.end()
  })

  it('gives the same counts as getFieldDefinitionImpact', async () => {
    const list = await fields.listFieldDefinitions(adminId, undefined, { counts: true })
    const expected: Record<string, [number, number]> = {
      [ids.text]: [4, 3], // values on c1, c2, c4, c5; missing c2 (blank), the no-values case, p2's no-values case
      [ids.multi]: [2, 0], // not required
      [ids.number]: [2, 2], // values on c1, c5; P1's blank and no-values cases (P2 inactive)
    }
    for (const [fieldId, [stored, missing]] of Object.entries(expected)) {
      const row = list.find((field) => field.id === fieldId)!
      const impact = await fields.getFieldDefinitionImpact({ actorId: adminId, fieldId })
      assert.equal(row.storedCaseCount, impact.storedCaseCount, `${row.name}: with values`)
      assert.equal(row.missingRequiredCaseCount, impact.missingRequiredCaseCount, `${row.name}: missing`)
      assert.deepEqual([row.storedCaseCount, row.missingRequiredCaseCount], [stored, missing], row.name)
    }
  })

  it('runs at most 5 statements plus one per required field, with 100 more fields', async (t) => {
    for (let i = 1; i <= 100; i++) {
      await fields.createFieldDefinition({
        actorId: adminId,
        name: `Bulk ${String(i).padStart(3, '0')}`,
        type: 'Text',
        required: i % 10 === 0,
        projectIds: [p2],
      })
    }
    const required = 2 + 10 // Site, Effort and every tenth bulk field
    queries.length = 0
    counting = true
    const list = await fields.listFieldDefinitions(adminId, undefined, { counts: true })
    counting = false
    assert.equal(list.length, 103)
    t.diagnostic(`${list.length} fields, ${required} required with active projects: ${queries.length} statements (bound ${5 + required})`)
    assert.ok(queries.length <= 5 + required, `${queries.length} statements`)
    assert.equal(list.find((field) => field.name === 'Bulk 010')!.missingRequiredCaseCount, 2)
  })

  it('leaves both counts out unless asked, and runs no count query', async (t) => {
    queries.length = 0
    counting = true
    const list = await fields.listFieldDefinitions(adminId)
    counting = false
    assert.ok(list.length > 0)
    for (const row of list) {
      assert.ok(!('storedCaseCount' in row), `${row.name}: no storedCaseCount`)
      assert.ok(!('missingRequiredCaseCount' in row), `${row.name}: no missingRequiredCaseCount`)
    }
    t.diagnostic(`without counts: ${list.length} fields, ${queries.length} statements`)
    assert.equal(queries.length, 4, 'actor, fields, org projects, assignments')
    assert.ok(!queries.some((query) => /case_custom_field_values|`test_cases`/.test(query)))

    const counted = await fields.listFieldDefinitions(adminId, undefined, { counts: true })
    for (const row of counted) {
      assert.equal(typeof row.storedCaseCount, 'number', `${row.name}: storedCaseCount`)
      assert.equal(typeof row.missingRequiredCaseCount, 'number', `${row.name}: missingRequiredCaseCount`)
    }
  })
})
