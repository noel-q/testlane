/**
 * A case's Owner set through single-case create or update must be an active member of the project, the rule
 * bulk Assign already follows (BUG-300; `assertAssignableMember`, WI-48). Only a newly chosen owner is checked:
 * an owner sent back unchanged, a duplicate's or copy's carried owner, an import's owner and a restored
 * version's owner pass as before, and null (unassign) always passes. Those carried and imported owners must
 * still be users of the project's organisation, active or not (BUG-556): another organisation's user is UNKNOWN_USER.
 * Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts).
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/case-owner-member.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createId } from '../src/utils/id'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

describe('case Owner must be an active project member (BUG-300)', { skip }, () => {
  let cases: typeof import('./TestCaseService')
  let imports: typeof import('./ImportBulkService')
  const stamp = Date.now().toString(36)
  const projectId = createId()
  const ids = {
    editor: createId(), // the actor: an Editor member
    member: createId(), // an active member
    inactive: createId(), // a member whose account is deactivated
    outsider: createId(), // active, not a member
    removed: createId(), // a member who owns a case, then is removed from the project
  }
  const role: Record<string, string> = {}

  async function ownerOf(caseId: string): Promise<string | null> {
    const [rows] = await pool!.query('SELECT assigned_to FROM test_cases WHERE id = ?', [caseId])
    return (rows as Array<{ assigned_to: string | null }>)[0]?.assigned_to ?? null
  }
  async function versionCount(caseId: string): Promise<number> {
    const [rows] = await pool!.query('SELECT COUNT(*) n FROM case_versions WHERE case_id = ?', [caseId])
    return Number((rows as Array<{ n: number }>)[0]!.n)
  }
  async function caseCount(): Promise<number> {
    const [rows] = await pool!.query('SELECT COUNT(*) n FROM test_cases WHERE project_id = ?', [projectId])
    return Number((rows as Array<{ n: number }>)[0]!.n)
  }
  const notMember = (err: Error) => (err as Error & { code?: string }).code === 'ASSIGNEE_NOT_MEMBER'
  const freshScope = async () => {
    const scope = await import('../src/rbac/request-scope')
    for (const id of [...Object.values(ids), SEED_ADMIN_ID]) scope.invalidateRbac(id)
  }
  const create = (assignedTo: string | null | undefined, extra: Record<string, unknown> = {}) =>
    cases.createCase({ actorId: ids.editor, projectId, title: `Spec owner ${stamp}`, ...(assignedTo !== undefined ? { assignedTo } : {}), ...extra })
  const update = (caseId: string, patch: Record<string, unknown>) =>
    cases.updateCase({ actorId: ids.editor, projectId, caseId, patch })

  before(async () => {
    cases = await import('./TestCaseService')
    imports = await import('./ImportBulkService')
    const [rows] = await pool!.query('SELECT id, name FROM role_definitions WHERE org_id = ? AND is_built_in = 1', [SEED_ORG_ID])
    for (const r of rows as Array<{ id: string; name: string }>) role[r.name] = r.id
    await pool!.query('INSERT INTO projects (id, org_id, slug, name) VALUES (?, ?, ?, ?)', [
      projectId, SEED_ORG_ID, `spec-owner-${stamp}`, `Spec owner ${stamp}`,
    ])
    for (const [tag, id] of Object.entries(ids)) {
      await pool!.query(
        'INSERT INTO users (id, org_id, email, name, role_definition_id, is_active) VALUES (?, ?, ?, ?, ?, ?)',
        [id, SEED_ORG_ID, `spec-owner-${tag}-${stamp}@example.test`, `Spec owner ${tag}`, role.Editor, tag === 'inactive' ? 0 : 1],
      )
      if (tag !== 'outsider') {
        await pool!.query('INSERT INTO project_roles (id, project_id, user_id, role_definition_id) VALUES (?, ?, ?, ?)', [
          createId(), projectId, id, role.Editor,
        ])
      }
    }
    await freshScope()
  })

  after(async () => {
    await pool!.query('DELETE FROM test_cases WHERE project_id = ?', [projectId])
    await pool!.query('DELETE FROM project_roles WHERE project_id = ?', [projectId])
    await pool!.query('DELETE FROM audit_log WHERE project_id = ?', [projectId])
    await pool!.query('DELETE FROM projects WHERE id = ?', [projectId])
    await pool!.query('DELETE FROM users WHERE id IN (?)', [Object.values(ids)])
    await pool?.end()
  })

  it('create: a non-member or an inactive member is refused and nothing is created; a member, none or null pass', async () => {
    const before = await caseCount()
    await assert.rejects(() => create(ids.outsider), notMember)
    await assert.rejects(() => create(ids.inactive), notMember)
    assert.equal(await caseCount(), before, 'a refused create writes nothing')
    const withMember = await create(ids.member)
    assert.equal(await ownerOf(withMember.id), ids.member)
    const withNone = await create(undefined)
    assert.equal(await ownerOf(withNone.id), null)
    const withNull = await create(null)
    assert.equal(await ownerOf(withNull.id), null)
  })

  it('update: a newly chosen non-member or inactive member is refused and writes nothing; a member is stored; null unassigns', async () => {
    const c = await create(ids.member)
    const versions = await versionCount(c.id)
    await assert.rejects(() => update(c.id, { assignedTo: ids.outsider, title: 'Refused' }), notMember)
    await assert.rejects(() => update(c.id, { assignedTo: ids.inactive }), notMember)
    assert.equal(await ownerOf(c.id), ids.member)
    assert.equal(await versionCount(c.id), versions, 'a refused update writes no version row')
    await update(c.id, { assignedTo: ids.removed })
    assert.equal(await ownerOf(c.id), ids.removed)
    await update(c.id, { assignedTo: null })
    assert.equal(await ownerOf(c.id), null)
  })

  it('an owner removed from the project is kept by a title-only update and by one sending the same owner back', async () => {
    const c = await create(ids.removed)
    await pool!.query('DELETE FROM project_roles WHERE project_id = ? AND user_id = ?', [projectId, ids.removed])
    await freshScope()
    try {
      await update(c.id, { title: 'Title only' })
      assert.equal(await ownerOf(c.id), ids.removed)
      await update(c.id, { title: 'Whole case, same owner', assignedTo: ids.removed })
      assert.equal(await ownerOf(c.id), ids.removed)

      // A duplicate carries the source case's owner, removed or not.
      const dup = await create(ids.removed, { creationSource: 'duplicate' })
      assert.equal(await ownerOf(dup.id), ids.removed)
      const copy = await create(ids.removed, { creationSource: 'copy' })
      assert.equal(await ownerOf(copy.id), ids.removed)
      // A plain create or a newly chosen owner is still refused for them.
      await assert.rejects(() => create(ids.removed), notMember)
      const other = await create(ids.member)
      await assert.rejects(() => update(other.id, { assignedTo: ids.removed }), notMember)

      // A restored version's owner is the case's own history, not a new choice.
      await update(c.id, { assignedTo: ids.member })
      const [rows] = await pool!.query(
        "SELECT version_no FROM case_versions WHERE case_id = ? AND JSON_UNQUOTE(JSON_EXTRACT(snapshot, '$.assignedTo')) = ? ORDER BY version_no LIMIT 1",
        [c.id, ids.removed],
      )
      const versionNo = (rows as Array<{ version_no: number }>)[0]?.version_no
      assert.ok(versionNo, 'a version with the removed owner exists')
      await cases.restoreCaseVersion({ actorId: ids.editor, projectId, caseId: c.id, versionNo: versionNo! })
      assert.equal(await ownerOf(c.id), ids.removed)
    } finally {
      await pool!.query('INSERT INTO project_roles (id, project_id, user_id, role_definition_id) VALUES (?, ?, ?, ?)', [
        createId(), projectId, ids.removed, role.Editor,
      ])
      await freshScope()
    }
  })

  it('the import API still creates and updates a case whose owner is not a member', async () => {
    const item = { externalSource: 'spec', externalId: `owner-${stamp}`, title: 'Imported, owner outside', assignedTo: ids.outsider }
    const created = await imports.importCasesBulk({ actorId: SEED_ADMIN_ID, projectId, items: [item] })
    const first = created.items[0]!
    assert.equal(first.status, 'created', JSON.stringify(first))
    assert.equal(await ownerOf(first.id!), ids.outsider)
    await update(first.id!, { assignedTo: ids.member })
    const updated = await imports.importCasesBulk({ actorId: SEED_ADMIN_ID, projectId, items: [{ ...item, title: 'Re-imported' }] })
    assert.equal(updated.items[0]!.status, 'updated', JSON.stringify(updated.items[0]))
    assert.equal(await ownerOf(first.id!), ids.outsider)
  })

  it('ownerFromImport on the service skips the check for create and update', async () => {
    const c = await cases.createCase({ actorId: ids.editor, projectId, title: 'Owner from import', assignedTo: ids.outsider, ownerFromImport: true })
    assert.equal(await ownerOf(c.id), ids.outsider)
    const d = await create(ids.member)
    await cases.updateCase({ actorId: ids.editor, projectId, caseId: d.id, patch: { assignedTo: ids.outsider }, ownerFromImport: true })
    assert.equal(await ownerOf(d.id), ids.outsider)
  })

  // BUG-556: where BUG-300 lets a non-member through, the Owner must still be a user of the project's organisation.
  describe("an Owner from another organisation is refused where a non-member passes (BUG-556)", () => {
    let otherOrg = ''
    const otherUser = createId()
    const otherInactive = createId()
    const formerStaff = createId() // the project's own org, deactivated, not a member
    const unknownUser = (err: Error) => (err as Error & { code?: string }).code === 'UNKNOWN_USER'

    before(async () => {
      const orgs = await import('./OrganisationService')
      otherOrg = (await orgs.createOrganisation({ actorId: SEED_ADMIN_ID, name: 'Spec Owner Org', slug: `spec-owner-org-${stamp}` })).id
      const [r] = await pool!.query("SELECT id FROM role_definitions WHERE org_id = ? AND name = 'Editor'", [otherOrg])
      const otherEditor = (r as Array<{ id: string }>)[0]!.id
      await pool!.query(
        `INSERT INTO users (id, org_id, email, name, role_definition_id, is_active) VALUES
          (?, ?, ?, 'Spec other-org owner', ?, 1), (?, ?, ?, 'Spec other-org inactive owner', ?, 0), (?, ?, ?, 'Spec former staff', ?, 0)`,
        [
          otherUser, otherOrg, `spec-owner-other-${stamp}@example.test`, otherEditor,
          otherInactive, otherOrg, `spec-owner-other-inactive-${stamp}@example.test`, otherEditor,
          formerStaff, SEED_ORG_ID, `spec-owner-former-${stamp}@example.test`, role.Editor,
        ],
      )
    })

    after(async () => {
      // Before the outer after(): its pool.end() comes last.
      await pool!.query('DELETE FROM test_cases WHERE project_id = ? AND assigned_to IN (?)', [projectId, [otherUser, otherInactive, formerStaff]])
      await pool!.query('DELETE FROM users WHERE id IN (?)', [[otherUser, otherInactive, formerStaff]])
      await pool!.query('DELETE FROM audit_log WHERE org_id = ?', [otherOrg])
      await pool!.query('DELETE FROM role_definitions WHERE org_id = ?', [otherOrg])
      await pool!.query('DELETE FROM organisations WHERE id = ?', [otherOrg])
    })

    it('the bulk import gives that item UNKNOWN_USER and creates nothing for it; the other item is created', async () => {
      const before = await caseCount()
      const result = await imports.importCasesBulk({
        actorId: SEED_ADMIN_ID,
        projectId,
        items: [
          { externalSource: 'spec', externalId: `xorg-${stamp}`, title: 'Other org owner', assignedTo: otherUser },
          { externalSource: 'spec', externalId: `xorg-inactive-${stamp}`, title: 'Other org inactive owner', assignedTo: otherInactive },
          { externalSource: 'spec', externalId: `xorg-ok-${stamp}`, title: 'Own org owner', assignedTo: ids.outsider },
        ],
      })
      assert.equal(result.items[0]!.status, 'error', JSON.stringify(result.items[0]))
      assert.equal(result.items[0]!.code, 'UNKNOWN_USER')
      assert.equal(result.items[1]!.code, 'UNKNOWN_USER', JSON.stringify(result.items[1]))
      assert.equal(result.items[2]!.status, 'created', JSON.stringify(result.items[2]))
      assert.equal(await caseCount(), before + 1)
    })

    it('a re-sent imported case with that user as Owner gives the same row error and keeps the stored Owner', async () => {
      const item = { externalSource: 'spec', externalId: `xorg-resend-${stamp}`, title: 'Re-send', assignedTo: ids.outsider }
      const made = await imports.importCasesBulk({ actorId: SEED_ADMIN_ID, projectId, items: [item] })
      const id = made.items[0]!.id!
      const again = await imports.importCasesBulk({ actorId: SEED_ADMIN_ID, projectId, items: [{ ...item, title: 'Re-sent', assignedTo: otherUser }] })
      assert.equal(again.items[0]!.status, 'error', JSON.stringify(again.items[0]))
      assert.equal(again.items[0]!.code, 'UNKNOWN_USER')
      assert.equal(await ownerOf(id), ids.outsider)
      const [rows] = await pool!.query('SELECT title FROM test_cases WHERE id = ?', [id])
      assert.equal((rows as Array<{ title: string }>)[0]!.title, 'Re-send')
    })

    it('createCase refuses it for duplicate, copy, import fields and ownerFromImport, creating nothing', async () => {
      const before = await caseCount()
      await assert.rejects(() => create(otherUser, { creationSource: 'duplicate' }), unknownUser)
      await assert.rejects(() => create(otherUser, { creationSource: 'copy' }), unknownUser)
      await assert.rejects(() => create(otherUser, { ownerFromImport: true }), unknownUser)
      await assert.rejects(
        () => cases.createCase({ actorId: SEED_ADMIN_ID, projectId, title: 'Spec xorg import', assignedTo: otherUser, externalSource: 'spec', externalId: `xorg-single-${stamp}` }),
        unknownUser,
      )
      assert.equal(await caseCount(), before, 'a refused create writes nothing')
    })

    it('updateCase with ownerFromImport refuses it and leaves the Owner', async () => {
      const c = await create(ids.member)
      await assert.rejects(
        () => cases.updateCase({ actorId: ids.editor, projectId, caseId: c.id, patch: { assignedTo: otherUser, title: 'Refused' }, ownerFromImport: true }),
        unknownUser,
      )
      assert.equal(await ownerOf(c.id), ids.member)
    })

    it("a deactivated non-member of the project's own organisation still imports as Owner and carries over on duplicate and copy", async () => {
      const made = await imports.importCasesBulk({
        actorId: SEED_ADMIN_ID,
        projectId,
        items: [{ externalSource: 'spec', externalId: `former-${stamp}`, title: 'Former staff owner', assignedTo: formerStaff }],
      })
      assert.equal(made.items[0]!.status, 'created', JSON.stringify(made.items[0]))
      assert.equal(await ownerOf(made.items[0]!.id!), formerStaff)
      const dup = await create(formerStaff, { creationSource: 'duplicate' })
      assert.equal(await ownerOf(dup.id), formerStaff)
      const copy = await create(formerStaff, { creationSource: 'copy' })
      assert.equal(await ownerOf(copy.id), formerStaff)
    })
  })
})
