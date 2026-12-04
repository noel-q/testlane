/**
 * A saved user edit commits whole: the role and active-state audit row joins the transaction and
 * holds only those fields (BUG-297), and mail after the commit is best-effort, so a save whose
 * notice can't be queued still answers success and still tells IAM (BUG-290).
 * Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts).
 * Run from packages/db (the IAM publish is replaced by a recorder, hence the module-mocks flag):
 *   node --env-file=../../.env --experimental-test-module-mocks --import tsx --test services/user-update-commit.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it, mock } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createId } from '../src/utils/id'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

const EDITOR_ROLE = '01SEED00000000000000000703'
const VIEWER_ROLE = '01SEED00000000000000000706'

describe('a saved user edit commits whole', { skip }, () => {
  let userSvc: typeof import('./UserService')
  const stamp = Date.now().toString(36)
  const createdUserIds: string[] = []
  /** Every IAM provisioning publish, recorded instead of sent. */
  const published: Array<{ action: string; user: { id: string; email: string; name: string } }> = []
  /** Every console.error line, so a test can check no address was logged. */
  const errorLines: string[] = []

  async function one<T>(query: string, params: unknown[]): Promise<T | undefined> {
    const [rows] = await pool!.query(query, params)
    return (rows as T[])[0]
  }

  /** A user in the seed org; `signedIn` sets `last_login_at`. */
  async function makeUser(tag: string, roleDefinitionId: string, signedIn = false): Promise<{ id: string; email: string }> {
    const id = createId()
    const email = `spec-upd-${tag}-${stamp}@example.test`
    await pool!.query(
      'INSERT INTO users (id, org_id, email, name, role_definition_id, is_active, last_login_at) VALUES (?, ?, ?, ?, ?, 1, ?)',
      [id, SEED_ORG_ID, email, `Spec ${tag}`, roleDefinitionId, signedIn ? new Date() : null],
    )
    createdUserIds.push(id)
    return { id, email }
  }

  /** Make the stored address one `enqueueEmail` refuses (INVALID_RECIPIENT). */
  async function breakEmail(id: string, tag: string): Promise<string> {
    const broken = `no-at-sign-${tag}-${stamp}`
    await pool!.query('UPDATE users SET email = ? WHERE id = ?', [broken, id])
    return broken
  }

  const auditRows = async (id: string, action: string) => {
    const [rows] = await pool!.query(
      'SELECT old_value, new_value FROM audit_log WHERE entity_id = ? AND action = ?',
      [id, action],
    )
    return rows as Array<{ old_value: unknown; new_value: unknown }>
  }
  const asObject = (v: unknown): Record<string, unknown> =>
    (typeof v === 'string' ? JSON.parse(v) : v) as Record<string, unknown>
  const isActive = async (id: string) =>
    Boolean((await one<{ is_active: number }>('SELECT is_active FROM users WHERE id = ?', [id]))!.is_active)
  const eventsFor = (id: string) => published.filter((e) => e.user.id === id)

  before(async () => {
    mock.module('../src/provisioning/provisioning-service.ts', {
      namedExports: {
        publish: async (event: { action: string; user: { id: string; email: string; name: string } }) => {
          published.push(event)
          return { status: 'disabled' }
        },
      },
    })
    mock.method(console, 'error', (...args: unknown[]) => {
      errorLines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '))
    })
    userSvc = await import('./UserService')
  })

  after(async () => {
    mock.restoreAll()
    if (createdUserIds.length > 0) {
      await pool!.query('DELETE FROM email_messages WHERE related_entity_id IN (?)', [createdUserIds])
      await pool!.query('DELETE FROM auth_tokens WHERE user_id IN (?)', [createdUserIds])
      await pool!.query('DELETE FROM audit_log WHERE entity_id IN (?)', [createdUserIds])
      await pool!.query('DELETE FROM users WHERE id IN (?)', [createdUserIds])
    }
    await pool?.end()
  })

  it('(a) a disable whose mail cannot be queued still saves, audits and tells IAM', async () => {
    const { id } = await makeUser('a', EDITOR_ROLE)
    const broken = await breakEmail(id, 'a')
    errorLines.length = 0

    await userSvc.updateUser({ actorId: SEED_ADMIN_ID, userId: id, patch: { isActive: false } })

    assert.equal(await isActive(id), false)
    const rows = await auditRows(id, 'user.disabled')
    assert.equal(rows.length, 1)
    assert.deepEqual(asObject(rows[0].new_value), { isActive: false })
    assert.equal(eventsFor(id).length, 1)
    const logged = errorLines.filter((l) => l.includes('account-disabled email could not be queued'))
    assert.equal(logged.length, 1)
    assert.ok(!logged[0].includes(broken), 'the address is never logged')
  })

  it('(b) an email change whose old-address notice cannot be queued still saves and tells IAM the new address', async () => {
    const { id } = await makeUser('b', EDITOR_ROLE, true)
    const broken = await breakEmail(id, 'b')
    const next = `spec-upd-b-new-${stamp}@example.test`
    errorLines.length = 0

    await userSvc.updateUser({ actorId: SEED_ADMIN_ID, userId: id, patch: { email: next } })

    const stored = await one<{ email: string }>('SELECT email FROM users WHERE id = ?', [id])
    assert.equal(stored!.email, next)
    assert.equal((await auditRows(id, 'user.email_changed')).length, 1)
    const events = eventsFor(id)
    assert.equal(events.length, 1)
    assert.equal(events[0].user.email, next)
    const logged = errorLines.filter((l) => l.includes('email-changed notice could not be queued'))
    assert.equal(logged.length, 1)
    assert.ok(!logged[0].includes(broken) && !logged[0].includes(next), 'no address is logged')
  })

  it('(c) a role change writes one row holding only the role; with an email change, one row each', async () => {
    const alone = await makeUser('c1', EDITOR_ROLE)
    await userSvc.updateUser({ actorId: SEED_ADMIN_ID, userId: alone.id, patch: { roleDefinitionId: VIEWER_ROLE } })
    const roleRows = await auditRows(alone.id, 'user.role_updated')
    assert.equal(roleRows.length, 1)
    assert.deepEqual(asObject(roleRows[0].new_value), { roleDefinitionId: VIEWER_ROLE })
    assert.deepEqual(asObject(roleRows[0].old_value), { roleDefinitionId: EDITOR_ROLE })

    const both = await makeUser('c2', EDITOR_ROLE)
    const next = `spec-upd-c2-new-${stamp}@example.test`
    await userSvc.updateUser({
      actorId: SEED_ADMIN_ID,
      userId: both.id,
      patch: { roleDefinitionId: VIEWER_ROLE, email: next, name: 'Spec c2 renamed' },
    })
    const bothRole = await auditRows(both.id, 'user.role_updated')
    assert.equal(bothRole.length, 1)
    const newValue = asObject(bothRole[0].new_value)
    assert.deepEqual(newValue, { roleDefinitionId: VIEWER_ROLE })
    assert.ok(!('email' in newValue) && !('name' in newValue))
    assert.equal((await auditRows(both.id, 'user.email_changed')).length, 1)
    assert.equal((await auditRows(both.id, 'user.name_changed')).length, 1)
  })

  it('(d) Remove on an active user writes one user.removed row and leaves the user inactive', async () => {
    const { id } = await makeUser('d', EDITOR_ROLE)
    await userSvc.deleteUser({ actorId: SEED_ADMIN_ID, userId: id })
    assert.equal(await isActive(id), false)
    assert.equal((await auditRows(id, 'user.removed')).length, 1)
  })

  it('(e) with a valid address, a disable still queues the account-disabled email', async () => {
    const { id } = await makeUser('e', EDITOR_ROLE)
    await userSvc.updateUser({ actorId: SEED_ADMIN_ID, userId: id, patch: { isActive: false } })
    const queued = await one<{ n: number }>(
      "SELECT COUNT(*) AS n FROM email_messages WHERE related_entity_id = ? AND template_key = 'auth.account_disabled'",
      [id],
    )
    assert.equal(Number(queued!.n), 1)
    assert.equal((await auditRows(id, 'user.disabled')).length, 1)
  })
})
