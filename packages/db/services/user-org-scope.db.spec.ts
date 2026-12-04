/**
 * User management stays inside the actor's own org (WI-52).
 * Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts).
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/user-org-scope.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createId } from '../src/utils/id'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

describe('user management in the actor own org', { skip }, () => {
  let svc: typeof import('./UserService')
  const stamp = Date.now().toString(36)
  const otherOrgId = createId()
  const otherRoleId = createId()
  const otherUserId = createId()
  const createdEmails: string[] = []

  async function one<T>(query: string, params: unknown[]): Promise<T | undefined> {
    const [rows] = await pool!.query(query, params)
    return (rows as T[])[0]
  }
  const seedViewerRoleId = async () =>
    (await one<{ id: string }>(
      "SELECT id FROM role_definitions WHERE org_id = ? AND name = 'Viewer' AND is_built_in = 1",
      [SEED_ORG_ID],
    ))!.id
  async function rejects(fn: () => Promise<unknown>, code: string) {
    await assert.rejects(fn, (err: unknown) => (err as { code?: string }).code === code)
  }

  before(async () => {
    svc = await import('./UserService')
    await pool!.query('INSERT INTO organisations (id, slug, name) VALUES (?, ?, ?)', [otherOrgId, `spec-org-${stamp}`, 'Spec other org'])
    await pool!.query(
      "INSERT INTO role_definitions (id, org_id, name, is_project_level, is_built_in, permissions, level) VALUES (?, ?, 'Viewer', 0, 0, '{}', 6)",
      [otherRoleId, otherOrgId],
    )
    await pool!.query(
      "INSERT INTO users (id, org_id, email, name, role_definition_id, is_active) VALUES (?, ?, ?, 'Spec other-org user', ?, 1)",
      [otherUserId, otherOrgId, `spec-other-${stamp}@example.test`, otherRoleId],
    )
  })

  after(async () => {
    await pool!.query('DELETE FROM users WHERE id = ?', [otherUserId])
    if (createdEmails.length > 0) await pool!.query('DELETE FROM users WHERE email IN (?)', [createdEmails])
    await pool!.query('DELETE FROM role_definitions WHERE id = ?', [otherRoleId])
    await pool!.query('DELETE FROM organisations WHERE id = ?', [otherOrgId])
    await pool?.end()
  })

  it("createUser refuses another org's id with 403 and creates nobody", async () => {
    const email = `spec-cross-${stamp}@example.test`
    await rejects(
      () => svc.createUser({ actorId: SEED_ADMIN_ID, orgId: otherOrgId, email, name: 'Cross', roleDefinitionId: otherRoleId, silentInvite: true }),
      'INSUFFICIENT_PERMISSIONS',
    )
    assert.equal(await one('SELECT id FROM users WHERE email = ?', [email]), undefined)
  })

  it("createUser with no orgId, or the actor's own, creates the user in the actor's org", async () => {
    const roleDefinitionId = await seedViewerRoleId()
    for (const [tag, orgId] of [['none', undefined], ['own', SEED_ORG_ID]] as const) {
      const email = `spec-${tag}-${stamp}@example.test`
      createdEmails.push(email)
      await svc.createUser({ actorId: SEED_ADMIN_ID, orgId, email, name: `Spec ${tag}`, roleDefinitionId, silentInvite: true })
      const row = await one<{ org_id: string }>('SELECT org_id FROM users WHERE email = ?', [email])
      assert.equal(row?.org_id, SEED_ORG_ID)
    }
  })

  it('updateUser, setUserPassword and the holdings pair treat another org user as not found', async () => {
    const before = await one<{ name: string; password_hash: string | null }>('SELECT name, password_hash FROM users WHERE id = ?', [otherUserId])
    assert.ok(before, 'the other-org user exists')
    await rejects(() => svc.updateUser({ actorId: SEED_ADMIN_ID, userId: otherUserId, patch: { name: 'Renamed' } }), 'USER_NOT_FOUND')
    await rejects(() => svc.setUserPassword({ actorId: SEED_ADMIN_ID, userId: otherUserId }), 'USER_NOT_FOUND')
    await rejects(() => svc.getUserHoldings({ actorId: SEED_ADMIN_ID, userId: otherUserId }), 'USER_NOT_FOUND')
    await rejects(() => svc.reassignUserHoldings({ actorId: SEED_ADMIN_ID, fromUserId: otherUserId, toUserId: SEED_ADMIN_ID }), 'USER_NOT_FOUND')
    await rejects(() => svc.reassignUserHoldings({ actorId: SEED_ADMIN_ID, fromUserId: SEED_ADMIN_ID, toUserId: otherUserId }), 'USER_NOT_FOUND')
    const afterRow = await one<{ name: string; password_hash: string | null }>('SELECT name, password_hash FROM users WHERE id = ?', [otherUserId])
    assert.deepEqual(afterRow, before)
  })
})
