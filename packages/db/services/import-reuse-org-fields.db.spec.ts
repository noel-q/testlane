/**
 * An import reuses an org custom field of the same name and type instead of creating a copy per
 * project, and its rollback only takes that field off the project (BUG-336, D1).
 * Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts).
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/import-reuse-org-fields.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createId } from '../src/utils/id'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

describe('imports reuse org custom fields', { skip }, () => {
  let fields: typeof import('./CustomFieldService')
  let jobs: typeof import('./BulkJobService')
  let sessions: typeof import('./ImportSessionService')
  let createProject: typeof import('./ProjectService').createProject
  const stamp = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`
  const jobIds: string[] = []
  let orgId = ''
  let adminId = ''
  let projectA = ''
  const ids = { summary: '', area: '', legacy: '' }

  async function rows<T>(query: string, params: unknown[]): Promise<T[]> {
    const [result] = await pool!.query(query, params)
    return result as T[]
  }
  const definitionsNamed = (name: string) =>
    rows<{ id: string; type: string }>(
      'SELECT id, type FROM custom_field_definitions WHERE org_id = ? AND LOWER(TRIM(name)) = LOWER(?)',
      [orgId, name],
    )
  const assignedProjects = async (fieldId: string) =>
    (await rows<{ project_id: string }>('SELECT project_id FROM custom_field_project_assignments WHERE field_id = ?', [fieldId]))
      .map((row) => row.project_id)
      .sort()

  async function newProject(tag: string): Promise<string> {
    return (await createProject({ actorId: adminId, slug: `${tag}${stamp}`.slice(0, 20), name: `Spec reuse ${tag} ${stamp}` })).id
  }

  /** A one-batch CSV import of two rows into `projectId`, with one staged field per definition. */
  async function importInto(
    projectId: string,
    staged: Array<{ key: string; name: string; type: import('./CustomFieldService').FrontendCustomFieldType; values?: string[]; cells: [string, string] }>,
  ) {
    const { importId } = await sessions.createImportSession({
      actorId: adminId,
      projectId,
      expectedBatchCount: 1,
      newCustomFields: staged.map((field) => ({
        mappingKey: field.key,
        name: field.name,
        type: field.type,
        required: false,
        ...(field.values ? { values: field.values } : {}),
      })),
    })
    await sessions.applyImportBatch({
      actorId: adminId,
      projectId,
      importId,
      batchIndex: 0,
      rows: [0, 1].map((i) => ({
        title: `Row ${i}`,
        customFieldValues: Object.fromEntries(staged.map((field) => [field.key, field.cells[i]])),
      })),
    })
    const snapshot = sessions.snapshotImportSession(importId).resolvedFields
    return {
      importId,
      targets: sessions.getImportRollbackTargets(importId, projectId, adminId)!,
      fieldIdByKey: snapshot.stagedFieldIdByKey,
      errors: snapshot.stagedFieldErrorByKey,
    }
  }

  async function rollBack(projectId: string, importId: string, targets: import('./ImportSessionService').ImportRollbackTargets) {
    const job = await jobs.enqueueBulkJob({
      projectId,
      actorId: adminId,
      jobType: 'import_rollback',
      payload: { importId, scope: 'cases', ...targets },
    })
    jobIds.push(job.id)
    await jobs.drainBulkJobs({ limit: 20 })
    return (await rows<{ status: string }>('SELECT status FROM bulk_jobs WHERE id = ?', [job.id]))[0]!.status
  }

  before(async () => {
    fields = await import('./CustomFieldService')
    jobs = await import('./BulkJobService')
    sessions = await import('./ImportSessionService')
    createProject = (await import('./ProjectService')).createProject
    const orgs = await import('./OrganisationService')
    orgId = (await orgs.createOrganisation({ actorId: SEED_ADMIN_ID, name: `Spec reuse ${stamp}`, slug: `spec-reuse-${stamp}` })).id
    const [role] = await rows<{ id: string }>('SELECT id FROM role_definitions WHERE org_id = ? AND level = 1', [orgId])
    adminId = createId()
    await pool!.query(
      `INSERT INTO users (id, org_id, email, name, role_definition_id, is_active) VALUES (?, ?, ?, 'Spec Reuse Admin', ?, 1)`,
      [adminId, orgId, `spec-reuse-admin-${stamp}@example.test`, role!.id],
    )
    projectA = await newProject('a')
    // A second project, so Summary (required on project A) isn't "required on all projects", which
    // only a Super Admin may set (WI-167).
    await newProject('x')
    const create = (input: Omit<import('./CustomFieldService').CreateFieldDefinitionInput, 'actorId'>) =>
      fields.createFieldDefinition({ actorId: adminId, ...input })
    ids.summary = (await create({ name: 'Summary', type: 'Text', required: true, projectIds: [projectA] })).id
    ids.area = (await create({ name: 'Area', type: 'Multi-Select', values: ['Web'], projectIds: [projectA] })).id
    ids.legacy = (await create({ name: 'Legacy', type: 'Text', enabled: false, projectIds: [projectA] })).id
  })

  after(async () => {
    if (jobIds.length > 0) await pool!.query('DELETE FROM bulk_jobs WHERE id IN (?)', [jobIds])
    if (orgId) {
      const { clearOrgData } = await import('../src/seed/clear')
      const { db } = await import('../src/index')
      await clearOrgData(db as never, orgId)
    }
    await pool?.end()
  })

  it('a same-name field of another type is not reused: a new definition is made', async () => {
    const projectC = await newProject('c')
    const imported = await importInto(projectC, [{ key: 'new:summary', name: 'summary ', type: 'Number (integer)', cells: ['1', '2'] }])
    const numberId = imported.fieldIdByKey['new:summary']!
    assert.notEqual(numberId, ids.summary)
    assert.deepEqual((await definitionsNamed('Summary')).map((row) => row.type).sort(), ['number_integer', 'text'])
    assert.deepEqual(imported.targets.createdFieldIds, [numberId])
    assert.equal(await rollBack(projectC, imported.importId, imported.targets), 'succeeded')
    assert.equal((await definitionsNamed('Summary')).length, 1, 'the created number field is deleted again')
  })

  it("assigns the org's field to the empty project, and a rollback only unassigns it", async () => {
    const projectB = await newProject('b')
    const imported = await importInto(projectB, [
      { key: 'new:summary', name: 'Summary', type: 'Text', cells: ['Berlin', 'Paris'] },
      { key: 'new:area', name: 'Area', type: 'Multi-Select', values: ['Web', 'Mobile'], cells: ['Web', 'Mobile'] },
      { key: 'new:legacy', name: 'Legacy', type: 'Text', cells: ['old', 'older'] },
    ])
    assert.deepEqual(imported.errors, {})
    assert.equal(imported.fieldIdByKey['new:summary'], ids.summary, 'Summary reused')
    assert.equal(imported.fieldIdByKey['new:area'], ids.area, 'Area reused')
    const newLegacy = imported.fieldIdByKey['new:legacy']!
    assert.notEqual(newLegacy, ids.legacy, 'a disabled field is never reused')
    assert.equal((await definitionsNamed('Summary')).length, 1, 'one Summary, not one per project')
    assert.deepEqual(await assignedProjects(ids.summary), [projectA, projectB].sort())
    const [summary] = await rows<{ required: number }>('SELECT required FROM custom_field_definitions WHERE id = ?', [ids.summary])
    assert.equal(summary!.required, 1, "the org field's Required setting is kept")
    const [area] = await rows<{ options_json: string[] }>('SELECT options_json FROM custom_field_definitions WHERE id = ?', [ids.area])
    assert.deepEqual(area!.options_json, ['Web', 'Mobile'], "the import's values become options")
    const [values] = await rows<{ n: number }>(
      'SELECT COUNT(*) n FROM case_custom_field_values v JOIN test_cases c ON c.id = v.case_id WHERE c.project_id = ? AND v.field_id IN (?)',
      [projectB, [ids.summary, ids.area]],
    )
    assert.equal(Number(values!.n), 4)
    assert.deepEqual([...imported.targets.createdFieldIds].sort(), [ids.summary, ids.area, newLegacy].sort())

    assert.equal(await rollBack(projectB, imported.importId, imported.targets), 'succeeded')
    assert.equal((await definitionsNamed('Summary')).length, 1, "A's Summary still exists")
    assert.deepEqual(await assignedProjects(ids.summary), [projectA], 'and is still on A, not on B')
    assert.deepEqual(await assignedProjects(ids.area), [projectA])
    assert.equal((await definitionsNamed('Legacy')).length, 1, 'the new Legacy is deleted, the disabled one stays')
  })
})
