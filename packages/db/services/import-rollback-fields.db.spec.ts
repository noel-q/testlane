/**
 * Import rollback removes the custom fields the import created (WI-03), and counts the definitions it deleted and
 * the fields it only took off the project apart (BUG-354).
 * Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts).
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/import-rollback-fields.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createId } from '../src/utils/id'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

describe('import rollback and custom fields', { skip }, () => {
  let jobs: typeof import('./BulkJobService')
  let sessions: typeof import('./ImportSessionService')
  let createProject: typeof import('./ProjectService').createProject
  const jobIds: string[] = []
  const stamp = Date.now().toString(36)

  async function count(query: string, params: unknown[]): Promise<number> {
    const [rows] = await pool!.query(query, params)
    return Number((rows as Array<{ n: number }>)[0].n)
  }
  const definitionCount = (fieldId: string) =>
    count('SELECT COUNT(*) n FROM custom_field_definitions WHERE id = ?', [fieldId])
  const assigned = (fieldId: string, projectId: string) =>
    count('SELECT COUNT(*) n FROM custom_field_project_assignments WHERE field_id = ? AND project_id = ?', [fieldId, projectId])
  const valueRows = (fieldId: string) => count('SELECT COUNT(*) n FROM case_custom_field_values WHERE field_id = ?', [fieldId])

  before(async () => {
    jobs = await import('./BulkJobService')
    sessions = await import('./ImportSessionService')
    createProject = (await import('./ProjectService')).createProject
  })

  after(async () => {
    if (jobIds.length > 0) await pool!.query('DELETE FROM bulk_jobs WHERE id IN (?)', [jobIds])
    await pool?.end()
  })

  async function newProject(tag: string): Promise<string> {
    const slug = `spec-${tag}-${stamp}-${Math.random().toString(36).slice(2, 6)}`
    return (await createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug, name: slug })).id
  }

  /** Import two rows mapping one column to a staged field, then return what rollback needs. */
  async function importWithField(projectId: string, fieldName: string) {
    const { importId } = await sessions.createImportSession({
      actorId: SEED_ADMIN_ID,
      projectId,
      expectedBatchCount: 1,
      newCustomFields: [{ mappingKey: 'new:site', name: fieldName, type: 'Text', required: false }],
    })
    await sessions.applyImportBatch({
      actorId: SEED_ADMIN_ID,
      projectId,
      importId,
      batchIndex: 0,
      rows: [
        { title: 'One', customFieldValues: { 'new:site': 'Berlin' } },
        { title: 'Two', customFieldValues: { 'new:site': 'Paris' } },
      ],
    })
    const targets = sessions.getImportRollbackTargets(importId, projectId, SEED_ADMIN_ID)!
    const fieldId = sessions.snapshotImportSession(importId).resolvedFields.stagedFieldIdByKey['new:site']
    return { importId, targets, fieldId }
  }

  async function rollBack(projectId: string, importId: string, targets: import('./ImportSessionService').ImportRollbackTargets) {
    const job = await jobs.enqueueBulkJob({
      projectId,
      actorId: SEED_ADMIN_ID,
      jobType: 'import_rollback',
      payload: { importId, scope: 'cases', ...targets },
    })
    jobIds.push(job.id)
    await jobs.drainBulkJobs({ limit: 20 })
    const [rows] = await pool!.query('SELECT status, progress_payload p FROM bulk_jobs WHERE id = ?', [job.id])
    return (rows as Array<{
      status: string
      p: { removedFieldCount?: number; deletedFieldCount?: number; unassignedFieldCount?: number }
    }>)[0]
  }

  it('removes a field the import created, with its values', async () => {
    const projectId = await newProject('created')
    const { importId, targets, fieldId } = await importWithField(projectId, `Site ${stamp} a`)
    assert.deepEqual(targets.createdFieldIds, [fieldId])
    assert.equal(await valueRows(fieldId), 2)
    const job = await rollBack(projectId, importId, targets)
    assert.equal(job.status, 'succeeded')
    assert.equal(job.p.removedFieldCount, 1)
    assert.equal(job.p.deletedFieldCount, 1)
    assert.equal(job.p.unassignedFieldCount, 0)
    assert.equal(await definitionCount(fieldId), 0)
    assert.equal(await valueRows(fieldId), 0, 'value rows cascade with the definition')
  })

  it('leaves a field the import reused untouched', async () => {
    const projectId = await newProject('reused')
    const name = `Site ${stamp} b`
    const first = await importWithField(projectId, name)
    const second = await importWithField(projectId, name)
    assert.equal(second.fieldId, first.fieldId, 'the second import reused the field')
    assert.deepEqual(second.targets.createdFieldIds, [])
    const job = await rollBack(projectId, second.importId, second.targets)
    assert.equal(job.p.deletedFieldCount, 0)
    assert.equal(job.p.unassignedFieldCount, 0)
    assert.equal(job.p.removedFieldCount, 0)
    assert.equal(await definitionCount(first.fieldId), 1)
    assert.equal(await assigned(first.fieldId, projectId), 1)
  })

  it('only unassigns a created field that a second project now uses', async () => {
    const projectId = await newProject('shared')
    const otherProjectId = await newProject('other')
    const { importId, targets, fieldId } = await importWithField(projectId, `Site ${stamp} c`)
    await pool!.query(
      'INSERT INTO custom_field_project_assignments (id, field_id, project_id, active) VALUES (?, ?, ?, 1)',
      [createId(), fieldId, otherProjectId],
    )
    const job = await rollBack(projectId, importId, targets)
    assert.equal(job.p.deletedFieldCount, 0)
    assert.equal(job.p.unassignedFieldCount, 1)
    assert.equal(job.p.removedFieldCount, 1)
    assert.equal(await definitionCount(fieldId), 1)
    assert.equal(await assigned(fieldId, otherProjectId), 1)
    assert.equal(await assigned(fieldId, projectId), 0)
  })

  it('counts a reused org field apart from a new one (BUG-354): 1 deleted, 1 taken off, 2 removed', async () => {
    const projectA = await newProject('org-a')
    const projectB = await newProject('org-b')
    const reusedName = `Platform ${stamp} d`
    // A's field, made by an import into A (kept there: A's import is never rolled back).
    const onA = await importWithField(projectA, reusedName)
    const { importId } = await sessions.createImportSession({
      actorId: SEED_ADMIN_ID,
      projectId: projectB,
      expectedBatchCount: 1,
      newCustomFields: [
        { mappingKey: 'new:platform', name: reusedName, type: 'Text', required: false },
        { mappingKey: 'new:build', name: `Build ${stamp} d`, type: 'Text', required: false },
      ],
    })
    await sessions.applyImportBatch({
      actorId: SEED_ADMIN_ID,
      projectId: projectB,
      importId,
      batchIndex: 0,
      rows: [{ title: 'B one', customFieldValues: { 'new:platform': 'Linux', 'new:build': '42' } }],
    })
    const keys = sessions.snapshotImportSession(importId).resolvedFields.stagedFieldIdByKey
    assert.equal(keys['new:platform'], onA.fieldId, "B's import reused A's field (BUG-336)")
    const targets = sessions.getImportRollbackTargets(importId, projectB, SEED_ADMIN_ID)!
    const job = await rollBack(projectB, importId, targets)
    assert.equal(job.status, 'succeeded')
    assert.equal(job.p.deletedFieldCount, 1)
    assert.equal(job.p.unassignedFieldCount, 1)
    assert.equal(job.p.removedFieldCount, 2)
    assert.equal(await definitionCount(keys['new:build']), 0, 'the new field is deleted')
    assert.equal(await definitionCount(onA.fieldId), 1, "A's field keeps its definition")
    assert.equal(await assigned(onA.fieldId, projectA), 1, "and its assignment to A")
    assert.equal(await assigned(onA.fieldId, projectB), 0)
  })
})
