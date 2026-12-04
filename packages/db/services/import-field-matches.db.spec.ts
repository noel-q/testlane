/**
 * WI-149: before a CSV import, `previewImportFields` says which existing field each staged "Create new custom
 * field…" column will use: one on the project (`on_project`), an org field on another project (`org_field`, with its
 * options and a count of its other projects), a same-name field of another type (`type_mismatch`) or none
 * (`create`). It shares `planImportField` with `ensureFieldExists`, so the import lands on the same fields, and it
 * writes nothing.
 * Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts).
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/import-field-matches.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createId } from '../src/utils/id'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

describe('import field matches (WI-149)', { skip }, () => {
  let fields: typeof import('./CustomFieldService')
  const stamp = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`
  let orgId = ''
  let adminId = ''
  let outsiderId = ''
  let editorId = ''
  let otherOrgId = ''
  let projectOther = ''
  let projectHere = ''
  const ids = { onProject: '', orgField: '', typed: '' }

  async function count(query: string, params: unknown[]): Promise<number> {
    const [result] = await pool!.query(query, params)
    return Number((result as Array<{ n: number }>)[0]!.n)
  }
  const tableCounts = async () => ({
    definitions: await count('SELECT COUNT(*) n FROM custom_field_definitions WHERE org_id = ?', [orgId]),
    assignments: await count(
      'SELECT COUNT(*) n FROM custom_field_project_assignments a JOIN custom_field_definitions d ON d.id = a.field_id WHERE d.org_id = ?',
      [orgId],
    ),
    audit: await count('SELECT COUNT(*) n FROM audit_log WHERE org_id = ?', [orgId]),
  })

  const staged = [
    { mappingKey: 'new:a', name: 'Component', type: 'Multi-Select' as const },
    { mappingKey: 'new:b', name: 'platform', type: 'Multi-Select' as const },
    { mappingKey: 'new:c', name: 'Build', type: 'Number (integer)' as const },
    { mappingKey: 'new:d', name: `Brand new ${stamp}`, type: 'Text' as const },
  ]

  before(async () => {
    fields = await import('./CustomFieldService')
    const projects = await import('./ProjectService')
    const orgs = await import('./OrganisationService')
    orgId = (await orgs.createOrganisation({ actorId: SEED_ADMIN_ID, name: `Spec matches ${stamp}`, slug: `spec-matches-${stamp}` })).id
    const role = async (level: number) =>
      (await (pool!.query('SELECT id FROM role_definitions WHERE org_id = ? AND level = ? AND is_built_in = 1', [orgId, level]) as Promise<[Array<{ id: string }>, unknown]>))[0][0]!.id
    adminId = createId()
    outsiderId = createId()
    await pool!.query(
      `INSERT INTO users (id, org_id, email, name, role_definition_id, is_active) VALUES
         (?, ?, ?, 'Spec Matches Admin', ?, 1), (?, ?, ?, 'Spec Matches Viewer', ?, 1)`,
      [adminId, orgId, `spec-matches-admin-${stamp}@example.test`, await role(1), outsiderId, orgId, `spec-matches-viewer-${stamp}@example.test`, await role(6)],
    )
    projectOther = (await projects.createProject({ actorId: adminId, slug: `mo${stamp}`.slice(0, 20), name: `Spec matches other ${stamp}` })).id
    projectHere = (await projects.createProject({ actorId: adminId, slug: `mh${stamp}`.slice(0, 20), name: `Spec matches here ${stamp}` })).id
    // BUG-558: a third active project the required org field never reaches, so putting it on projectHere doesn't make it
    // required on every active project (an Administrator's import would be refused, which isn't what this spec checks).
    await projects.createProject({ actorId: adminId, slug: `mx${stamp}`.slice(0, 20), name: `Spec matches spare ${stamp}` })
    const create = (input: Omit<import('./CustomFieldService').CreateFieldDefinitionInput, 'actorId'>) =>
      fields.createFieldDefinition({ actorId: adminId, ...input })
    ids.onProject = (await create({ name: 'Component', type: 'Multi-Select', values: ['X'], projectIds: [projectHere] })).id
    ids.orgField = (await create({ name: 'Platform', type: 'Multi-Select', values: ['A', 'B'], required: true, projectIds: [projectOther] })).id
    ids.typed = (await create({ name: 'Build', type: 'Text', projectIds: [projectHere] })).id
    // WI-146: an importer below org Admin (Editor, a member of projectHere only), and another org with a same-name field.
    editorId = createId()
    await pool!.query(
      `INSERT INTO users (id, org_id, email, name, role_definition_id, is_active) VALUES (?, ?, ?, 'Spec Matches Editor', ?, 1)`,
      [editorId, orgId, `spec-matches-editor-${stamp}@example.test`, await role(3)],
    )
    await pool!.query('INSERT INTO project_roles (id, project_id, user_id, role_definition_id) VALUES (?, ?, ?, ?)', [
      createId(), projectHere, editorId, await role(3),
    ])
    otherOrgId = (await orgs.createOrganisation({ actorId: SEED_ADMIN_ID, name: `Spec matches far ${stamp}`, slug: `spec-far-${stamp}` })).id
    await pool!.query(
      `INSERT INTO custom_field_definitions (id, org_id, name, type, required, enabled, in_new_projects, options_json, as_dropdown)
       VALUES (?, ?, ?, 'number_integer', 0, 1, 0, NULL, 0), (?, ?, ?, 'text', 0, 1, 0, NULL, 0)`,
      [createId(), otherOrgId, `Far only ${stamp}`, createId(), otherOrgId, 'Platform'],
    )
  })

  after(async () => {
    const { clearOrgData } = await import('../src/seed/clear')
    const { db } = await import('../src/index')
    if (orgId) await clearOrgData(db as never, orgId)
    if (otherOrgId) await clearOrgData(db as never, otherOrgId)
    await pool?.end()
  })

  it('answers on_project, org_field (options, Required, 1 other project), type_mismatch and create, and writes nothing', async () => {
    const before = await tableCounts()
    const matches = await fields.previewImportFields({ actorId: adminId, projectId: projectHere, fields: staged })
    assert.deepEqual(await tableCounts(), before, 'no definition, assignment or audit row written')
    const byKey = Object.fromEntries(matches.map((match) => [match.mappingKey, match]))
    assert.equal(byKey['new:a']!.outcome, 'on_project')
    assert.equal(byKey['new:a']!.fieldId, ids.onProject)
    assert.equal(byKey['new:a']!.otherProjectCount, 0)
    assert.deepEqual(
      { ...byKey['new:b'] },
      {
        mappingKey: 'new:b',
        outcome: 'org_field',
        fieldId: ids.orgField,
        name: 'Platform',
        type: 'Multi-Select',
        asDropdown: false,
        options: ['A', 'B'],
        required: true,
        otherProjectCount: 1,
      },
      'an org field on another project, with its options and a count, never the project',
    )
    assert.equal(byKey['new:c']!.outcome, 'type_mismatch')
    assert.equal(byKey['new:c']!.fieldId, ids.typed)
    assert.deepEqual({ ...byKey['new:d'] }, { mappingKey: 'new:d', outcome: 'create' })
  })

  it('ensureFieldExists lands on the same fields for on_project and org_field', async () => {
    const common = { actorId: adminId, orgId, projectId: projectHere, required: false, enabled: true, inNewProjects: false, projectIds: [projectHere] }
    const onProject = await fields.ensureFieldExists({ ...common, name: 'Component', type: 'Multi-Select' })
    assert.equal(onProject.id, ids.onProject)
    assert.deepEqual([onProject.created, onProject.assigned], [false, false])
    const orgField = await fields.ensureFieldExists({ ...common, name: 'platform', type: 'Multi-Select' })
    assert.equal(orgField.id, ids.orgField)
    assert.deepEqual([orgField.created, orgField.assigned], [false, true])
    await assert.rejects(
      () => fields.ensureFieldExists({ ...common, name: 'Build', type: 'Number (integer)' }),
      (err: unknown) => (err as { code?: string }).code === 'TYPE_MISMATCH',
    )
    // After the import assigned it, the same staged column now reads on_project.
    const [again] = await fields.previewImportFields({ actorId: adminId, projectId: projectHere, fields: [staged[1]!] })
    assert.equal(again!.outcome, 'on_project')
    assert.equal(again!.otherProjectCount, 1)
  })

  it('is refused like an import session for a user who may not create cases there', async () => {
    await assert.rejects(
      () => fields.previewImportFields({ actorId: outsiderId, projectId: projectHere, fields: staged }),
      // The same refusal the session route gives (`assertPermission`: 403 INSUFFICIENT_PERMISSIONS at the route).
      (err: unknown) => err instanceof Error && err.name === 'InsufficientPermissionsError',
    )
  })

  it('WI-146: finds the org fields named like the headers for an importer below Admin, only those, only this org', async () => {
    const before = await tableCounts()
    const found = await fields.findImportOrgFieldsByName({
      actorId: editorId,
      projectId: projectHere,
      names: [' platform ', 'COMPONENT', 'Nothing by this name', `Far only ${stamp}`, 'Title', ''],
    })
    assert.deepEqual(await tableCounts(), before, 'writes nothing')
    const byName = Object.fromEntries(found.map((field) => [field.name, field]))
    assert.deepEqual(Object.keys(byName).sort(), ['Component', 'Platform'], 'only headers that name a field of this org')
    assert.deepEqual(
      { ...byName.Platform },
      { fieldId: ids.orgField, name: 'Platform', type: 'Multi-Select', asDropdown: false, options: ['A', 'B'] },
      'this org\'s Platform (on another project), with its type and options, never the other org\'s or any project',
    )
    assert.equal(byName.Component!.fieldId, ids.onProject)
    assert.ok(!found.some((field) => field.name === 'Build'), 'a field whose name is not a header never comes back')
  })

  it('WI-146: refuses the header lookup like an import session', async () => {
    await assert.rejects(
      () => fields.findImportOrgFieldsByName({ actorId: outsiderId, projectId: projectHere, names: ['Platform'] }),
      (err: unknown) => err instanceof Error && err.name === 'InsufficientPermissionsError',
    )
  })
})
