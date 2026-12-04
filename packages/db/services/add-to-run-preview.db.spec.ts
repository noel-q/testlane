/**
 * BUG-423 (the Add cases popup greys out Add with no visible reason) and BUG-483 (on an automated run the
 * popup warns about cases Add takes): the add-to-run preview names the blocked cases with their empty
 * required fields, returns every blocked id when asked, agrees with addCasesToRun, and reports none blocked
 * on an automated run. Creates its own org, project, fields, cases and runs and removes them. The two required
 * fields are made by a Super Admin of the spec's org: only a holder of Manage custom fields for all projects may
 * make a field required on every project, and the org's one project is every project (WI-167, WI-202; BUG-550).
 * Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts). Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/add-to-run-preview.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createId } from '../src/utils/id'
import type { CaseSelection } from './CaseSelectionService'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()
/** The spec's own org: everything it makes sits under it, and the last describe checks it is gone. */
let orgId = ''
let projectId = ''

after(async () => {
  await pool?.end()
})

describe('the add-to-run preview names the blocked cases (BUG-423, BUG-483)', { skip }, () => {
  let runs: typeof import('./TestRunService')
  let fields: typeof import('./CustomFieldService')
  const stamp = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`
  let adminId = ''
  /** BUG-550: makes the two required fields (WI-167 refuses the Administrator); everything else acts as adminId. */
  let superAdminId = ''
  let folderId = ''
  const ids = { text: '', multi: '' }
  const c: string[] = []
  let manualPreview = ''
  let manualAdd = ''
  let automated = ''
  let selection: CaseSelection

  async function newCase(title: string, position: number): Promise<string> {
    const id = createId()
    await pool!.query(
      `INSERT INTO test_cases (id, case_ref, project_id, folder_id, title, created_by, position) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [id, `S-${id.slice(-8)}`, projectId, folderId, title, adminId, position],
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
    runs = await import('./TestRunService')
    fields = await import('./CustomFieldService')
    const orgs = await import('./OrganisationService')
    const projects = await import('./ProjectService')
    const cases = await import('./TestCaseService')
    orgId = (await orgs.createOrganisation({ actorId: SEED_ADMIN_ID, name: `Spec ATR ${stamp}`, slug: `spec-atr-${stamp}` })).id
    const [roles] = await pool!.query('SELECT id FROM role_definitions WHERE org_id = ? AND level = 1', [orgId])
    const [saRoles] = await pool!.query('SELECT id FROM role_definitions WHERE org_id = ? AND level = 0 AND is_built_in = 1', [orgId])
    adminId = createId()
    superAdminId = createId()
    await pool!.query(
      `INSERT INTO users (id, org_id, email, name, role_definition_id, is_active) VALUES
         (?, ?, ?, 'Spec ATR Admin', ?, 1), (?, ?, ?, 'Spec ATR Super Admin', ?, 1)`,
      [
        adminId, orgId, `spec-atr-admin-${stamp}@example.test`, (roles as Array<{ id: string }>)[0].id,
        superAdminId, orgId, `spec-atr-sa-${stamp}@example.test`, (saRoles as Array<{ id: string }>)[0].id,
      ],
    )
    projectId = (await projects.createProject({ actorId: adminId, slug: 'atr', name: `Spec ATR ${stamp}` })).id
    ids.text = (await fields.createFieldDefinition({ actorId: superAdminId, name: 'Regulatory Ref', type: 'Text', required: true, projectIds: [projectId] })).id
    ids.multi = (
      await fields.createFieldDefinition({
        actorId: superAdminId,
        name: 'Owner team',
        type: 'Multi-Select',
        values: ['x', 'y'],
        required: true,
        projectIds: [projectId],
      })
    ).id
    folderId = (await cases.createFolder({ actorId: adminId, projectId, name: 'Preview folder' })).id

    c.push(await newCase('all filled', 1))
    c.push(await newCase('spaces-only text', 2))
    c.push(await newCase('no values', 3))
    c.push(await newCase('empty multi', 4))
    c.push(await newCase('also filled', 5))
    await value(c[0]!, ids.text, 'value_text', 'R-1')
    await value(c[0]!, ids.multi, 'value_json', JSON.stringify(['x']))
    await value(c[1]!, ids.text, 'value_text', '   ')
    await value(c[1]!, ids.multi, 'value_json', JSON.stringify(['y']))
    await value(c[3]!, ids.text, 'value_text', 'R-4')
    await value(c[3]!, ids.multi, 'value_json', JSON.stringify([]))
    await value(c[4]!, ids.text, 'value_text', 'R-5')
    await value(c[4]!, ids.multi, 'value_json', JSON.stringify(['x', 'y']))

    // Each run starts with the filled first case, so "already in the run" is the same in all three.
    const newRun = async (name: string) => (await runs.createRun({ projectId, createdBy: adminId, name, caseIds: [c[0]!] })).id
    manualPreview = await newRun('Manual preview')
    manualAdd = await newRun('Manual add')
    automated = await newRun('Automated')
    await pool!.query('UPDATE test_runs SET is_automated = 1 WHERE id = ?', [automated])
    selection = { scopes: [{ kind: 'folder', folderId, includeSubfolders: true }], includeIds: [], excludeIds: [] }
  })

  after(async () => {
    if (orgId) {
      const { clearOrgData } = await import('../src/seed/clear')
      const { db } = await import('../src/index')
      await clearOrgData(db as never, orgId)
    }
  })

  const preview = (runId: string, blockedIds?: boolean) =>
    runs.previewAddSelectionToRun({ actorId: adminId, projectId, runId, selection, ...(blockedIds ? { blockedIds } : {}) })

  it('manual run: the preview agrees with addCasesToRun on a copy of the same selection', async () => {
    const before = await preview(manualPreview)
    assert.equal(before.selected, 5)
    assert.equal(before.alreadyInRun, 1)
    assert.equal(before.missingRequired.count, 3)
    assert.equal(before.addable, 1)
    const added = await runs.addCasesToRun({ actorId: adminId, projectId, runId: manualAdd, selection })
    assert.equal(added.skippedMissingRequired.count, before.missingRequired.count)
    assert.equal(added.addedCount, before.addable)
    assert.deepEqual([...added.skippedMissingRequired.refs].sort(), [...before.missingRequired.refs].sort())
  })

  it('names each blocked case once, in run order, with exactly its empty fields in field order', async () => {
    const result = await preview(manualPreview)
    const order = (await fields.loadAssignedFields(projectId)).map((field) => field.name)
    const inFieldOrder = (names: string[]) => order.filter((name) => names.includes(name))
    assert.deepEqual(
      result.missingRequired.cases.map((row) => ({ id: row.id, title: row.title, fields: row.fields })),
      [
        // A spaces-only Text value counts as empty.
        { id: c[1], title: 'spaces-only text', fields: ['Regulatory Ref'] },
        { id: c[2], title: 'no values', fields: inFieldOrder(['Regulatory Ref', 'Owner team']) },
        { id: c[3], title: 'empty multi', fields: ['Owner team'] },
      ],
    )
    assert.equal(result.missingRequired.cases[0]!.caseRef, `S-${c[1]!.slice(-8)}`)
    assert.deepEqual(result.missingRequired.refs, result.missingRequired.cases.map((row) => row.caseRef))
  })

  it('returns every blocked id with blockedIds, and no ids without it', async () => {
    const without = await preview(manualPreview)
    assert.equal(without.missingRequired.ids, undefined)
    assert.equal('ids' in without.missingRequired, false)
    const withIds = await preview(manualPreview, true)
    assert.deepEqual(withIds.missingRequired.ids, [c[1], c[2], c[3]])
    assert.equal(withIds.missingRequired.count, without.missingRequired.count)
  })

  it('automated run: nothing is blocked and Add takes every case not in the run (BUG-483)', async () => {
    const result = await preview(automated, true)
    assert.equal(result.missingRequired.count, 0)
    assert.deepEqual(result.missingRequired.cases, [])
    assert.deepEqual(result.missingRequired.ids, [])
    assert.equal(result.addable, result.selected - result.alreadyInRun)
    assert.equal(result.addable, 4)
    const added = await runs.addCasesToRun({ actorId: adminId, projectId, runId: automated, selection })
    assert.equal(added.addedCount, result.addable)
    assert.equal(added.skippedMissingRequired.count, 0)
  })
})

describe('the add-to-run preview spec cleans up after itself', { skip }, () => {
  it('leaves no org, project, run, case or field behind', async () => {
    assert.ok(orgId && projectId, 'the spec above made its org and project')
    const count = async (text: string, params: unknown[]) =>
      Number(((await pool!.query(text, params))[0] as Array<{ n: number }>)[0]!.n)
    assert.equal(await count('SELECT COUNT(*) AS n FROM organisations WHERE id = ?', [orgId]), 0)
    assert.equal(await count('SELECT COUNT(*) AS n FROM projects WHERE id = ?', [projectId]), 0)
    assert.equal(await count('SELECT COUNT(*) AS n FROM test_runs WHERE project_id = ?', [projectId]), 0)
    assert.equal(await count('SELECT COUNT(*) AS n FROM test_cases WHERE project_id = ?', [projectId]), 0)
    assert.equal(await count('SELECT COUNT(*) AS n FROM custom_field_definitions WHERE org_id = ?', [orgId]), 0)
  })
})
