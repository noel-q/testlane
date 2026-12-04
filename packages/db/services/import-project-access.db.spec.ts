/**
 * BUG-470: Testiny connect's `projectHoldsOtherCases` and the case import by field name check the caller's create access
 * to the project before reading anything about it. The actor is the seed organisation's Administrator (who holds the
 * import permission); the project is another organisation's (`createTwoOrgs`). Writes data, so it runs only on a
 * disposable database (src/testing/disposable-db.ts). Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/import-project-access.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createTwoOrgs, type TwoOrgs } from '../src/testing/two-orgs'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

/** The seed organisation's Administrator (not a Super Admin, whose effective organisation can be switched, WI-109). */
const SEED_ORG_ADMINISTRATOR = '01SEED00000000000000000020'

describe('import routes check the project before reading it (BUG-470)', { skip }, () => {
  let two: TwoOrgs
  let start: typeof import('./TestinyImportStartService')
  let byName: typeof import('../src/import/field-names')
  let rbac: typeof import('../src/rbac/assert-min-role')
  const stamp = Date.now().toString(36)
  const fieldName = `Spec BUG-470 field ${stamp}`

  const refused = (err: unknown) => err instanceof rbac.InsufficientPermissionsError
  const item = (fields: Record<string, string>) => ({
    externalSource: 'spec-bug-470',
    externalId: `x-${stamp}`,
    title: 'Spec BUG-470 case',
    customFieldValuesByName: fields,
  })
  const fieldRows = async () =>
    Number(((await pool!.query('SELECT COUNT(*) AS n FROM custom_field_definitions WHERE name = ?', [fieldName]))[0] as Array<{ n: number }>)[0]!.n)

  before(async () => {
    start = await import('./TestinyImportStartService')
    byName = await import('../src/import/field-names')
    rbac = await import('../src/rbac/assert-min-role')
    two = await createTwoOrgs(pool!)
    const { hasImportWrite } = await import('../src/import/import-fields')
    assert.equal(await hasImportWrite(SEED_ORG_ADMINISTRATOR), true, 'the actor holds the import permission, so the checks under test are reached')
  })

  after(async () => {
    await pool!.query('DELETE FROM custom_field_definitions WHERE name = ?', [fieldName])
    await two?.cleanup()
    await pool?.end()
  })

  it("connect's read: another organisation's project is refused; its own Administrator gets the answer", async () => {
    await assert.rejects(start.projectHoldsOtherCases(SEED_ORG_ADMINISTRATOR, two.projectB), refused)
    assert.equal(await start.projectHoldsOtherCases(two.adminB, two.projectB), true, 'projectB holds caseB, not made by a Testiny import')
  })

  it("by name: another organisation's project is refused whether the name exists or not", async () => {
    await assert.rejects(
      byName.importCasesBulkByName({ actorId: SEED_ORG_ADMINISTRATOR, projectId: two.projectB, items: [item({ [fieldName]: 'a' })] }),
      refused,
    )
  })

  it('by name with createMissingFields: refused, and no field is made in either organisation', async () => {
    await assert.rejects(
      byName.importCasesBulkByName({
        actorId: SEED_ORG_ADMINISTRATOR,
        projectId: two.projectB,
        items: [item({ [fieldName]: 'a' })],
        createMissingFields: true,
        fields: [{ name: fieldName, type: 'Text' }],
      }),
      refused,
    )
    assert.equal(await fieldRows(), 0)
  })

  it('by name into a project id that does not exist: 404 PROJECT_NOT_FOUND, as the plain import answers', async () => {
    const unknown = '01ZZZZZZZZZZZZZZZZZZZZZZZZ'
    const notFound = (err: unknown) => (err as { code?: string }).code === 'PROJECT_NOT_FOUND'
    await assert.rejects(byName.importCasesBulkByName({ actorId: SEED_ORG_ADMINISTRATOR, projectId: unknown, items: [item({ [fieldName]: 'a' })] }), notFound)
    const { externalSource, externalId, title } = item({})
    await assert.rejects(byName.importCasesBulkByName({ actorId: SEED_ORG_ADMINISTRATOR, projectId: unknown, items: [{ externalSource, externalId, title }] }), notFound)
  })
})
