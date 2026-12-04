/**
 * Only a strictly higher role changes an administrator's email; the old address is told and the
 * user's sessions end (BUG-270, an Administrator could take over a peer Administrator). The same rule
 * for an administrator's password, role and API tokens acting as them (BUG-270, task-02). A taken
 * address answers one neutral message, whichever org has it (BUG-279, task-03).
 * Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts).
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/user-email-change.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createId } from '../src/utils/id'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

const SUPER_ADMIN_ROLE = '01SEED00000000000000000700'
const ADMINISTRATOR_ROLE = '01SEED00000000000000000701'
const EDITOR_ROLE = '01SEED00000000000000000703'
const VIEWER_ROLE = '01SEED00000000000000000706'

const stamp = Date.now().toString(36)
const createdUserIds: string[] = []

async function one<T>(query: string, params: unknown[]): Promise<T | undefined> {
  const [rows] = await pool!.query(query, params)
  return (rows as T[])[0]
}

async function rejects(fn: () => Promise<unknown>, code: string, message?: string) {
  await assert.rejects(fn, (err: unknown) => {
    const e = err as { code?: string; message?: string }
    return e.code === code && (message === undefined || e.message === message)
  })
}

/** A user in the seed org; `signedIn` sets `last_login_at`. */
async function makeUser(tag: string, roleDefinitionId: string, signedIn = true): Promise<{ id: string; email: string }> {
  const id = createId()
  const email = `spec-${tag}-${stamp}@example.test`
  await pool!.query(
    'INSERT INTO users (id, org_id, email, name, role_definition_id, is_active, last_login_at) VALUES (?, ?, ?, ?, ?, 1, ?)',
    [id, SEED_ORG_ID, email, `Spec ${tag}`, roleDefinitionId, signedIn ? new Date() : null],
  )
  createdUserIds.push(id)
  return { id, email }
}

const epoch = async (id: string) =>
  (await one<{ password_epoch: number }>('SELECT password_epoch FROM users WHERE id = ?', [id]))!.password_epoch
const emailOf = async (id: string) => (await one<{ email: string }>('SELECT email FROM users WHERE id = ?', [id]))!.email
const noticesTo = async (address: string) =>
  (await one<{ n: number }>(
    "SELECT COUNT(*) AS n FROM email_messages WHERE to_address = ? AND template_key = 'auth.email_changed'",
    [address],
  ))!.n
const roleOf = async (id: string) =>
  (await one<{ role_definition_id: string }>('SELECT role_definition_id FROM users WHERE id = ?', [id]))!.role_definition_id
const apiKeysActingAs = async (id: string) =>
  (await one<{ n: number }>('SELECT COUNT(*) AS n FROM api_keys WHERE user_id = ?', [id]))!.n
const auditCount = async (id: string, action: string) =>
  (await one<{ n: number }>('SELECT COUNT(*) AS n FROM audit_log WHERE entity_id = ? AND action = ?', [id, action]))!.n

const createdOrgIds: string[] = []
const createdRoleIds: string[] = []

after(async () => {
  if (!pool) return
  const [invited] = await pool.query('SELECT id FROM users WHERE email LIKE ?', [`spec-%-${stamp}@example.test`])
  for (const row of invited as { id: string }[]) if (!createdUserIds.includes(row.id)) createdUserIds.push(row.id)
  if (createdUserIds.length > 0) {
    await pool.query('DELETE FROM email_messages WHERE related_entity_id IN (?)', [createdUserIds])
    await pool.query('DELETE FROM api_keys WHERE user_id IN (?) OR created_by IN (?)', [createdUserIds, createdUserIds])
    await pool.query('DELETE FROM auth_tokens WHERE user_id IN (?)', [createdUserIds])
    await pool.query('DELETE FROM audit_log WHERE actor_id IN (?) OR entity_id IN (?)', [createdUserIds, createdUserIds])
    await pool.query('DELETE FROM users WHERE id IN (?)', [createdUserIds])
  }
  if (createdRoleIds.length > 0) await pool.query('DELETE FROM role_definitions WHERE id IN (?)', [createdRoleIds])
  if (createdOrgIds.length > 0) await pool.query('DELETE FROM organisations WHERE id IN (?)', [createdOrgIds])
  await pool.end()
})

describe('email changes on administrators (BUG-270, task-01)', { skip }, () => {
  let svc: typeof import('./UserService')
  let adminA: { id: string; email: string }
  let adminB: { id: string; email: string }
  let super1: { id: string; email: string }
  let super2: { id: string; email: string }
  let editor: { id: string; email: string }
  let neverSignedIn: { id: string; email: string }

  before(async () => {
    svc = await import('./UserService')
    adminA = await makeUser('admin-a', ADMINISTRATOR_ROLE)
    adminB = await makeUser('admin-b', ADMINISTRATOR_ROLE)
    super1 = await makeUser('super-1', SUPER_ADMIN_ROLE)
    super2 = await makeUser('super-2', SUPER_ADMIN_ROLE)
    editor = await makeUser('editor', EDITOR_ROLE)
    neverSignedIn = await makeUser('invited', EDITOR_ROLE, false)
  })

  it("refuses an Administrator changing a peer Administrator's email, and changes nothing", async () => {
    const tokenId = createId()
    await pool!.query(
      "INSERT INTO auth_tokens (id, user_id, token_hash, purpose, expires_at) VALUES (?, ?, ?, 'password_reset', ?)",
      [tokenId, adminB.id, `spec${stamp}`.padEnd(64, '0'), new Date(Date.now() + 3_600_000)],
    )
    const epochBefore = await epoch(adminB.id)
    await rejects(
      () => svc.updateUser({ actorId: adminA.id, userId: adminB.id, patch: { email: `a+b-${stamp}@example.test` } }),
      'ROLE_ABOVE_ACTOR',
      "Only a Super Admin can change an administrator's email.",
    )
    assert.equal(await emailOf(adminB.id), adminB.email)
    assert.equal(await epoch(adminB.id), epochBefore)
    assert.equal(await auditCount(adminB.id, 'user.email_changed'), 0)
    const token = await one<{ used_at: Date | null }>('SELECT used_at FROM auth_tokens WHERE id = ?', [tokenId])
    assert.equal(token?.used_at, null)
  })

  it("refuses a Super Admin changing another Super Admin's email", async () => {
    await rejects(
      () => svc.updateUser({ actorId: super1.id, userId: super2.id, patch: { email: `s1-s2-${stamp}@example.test` } }),
      'ROLE_ABOVE_ACTOR',
      "A Super Admin's email can't be changed here.",
    )
    assert.equal(await emailOf(super2.id), super2.email)
  })

  it("lets a Super Admin change an Administrator's email: sessions end, the old address is told", async () => {
    const epochBefore = await epoch(adminB.id)
    const next = `admin-b-new-${stamp}@example.test`
    await svc.updateUser({ actorId: super1.id, userId: adminB.id, patch: { email: next } })
    assert.equal(await emailOf(adminB.id), next)
    assert.equal(await epoch(adminB.id), epochBefore + 1)
    assert.equal(await noticesTo(adminB.email), 1)
    assert.equal(await noticesTo(next), 0)
    const notice = await one<{ subject: string; body_text: string }>(
      "SELECT subject, body_text FROM email_messages WHERE to_address = ? AND template_key = 'auth.email_changed'",
      [adminB.email],
    )
    assert.equal(notice?.subject, 'Your Testlane sign-in email was changed')
    assert.match(notice!.body_text, new RegExp(`from ${adminB.email} to ${next} by Spec super-1 at `))
    adminB.email = next
  })

  it("lets an Administrator change a signed-in Editor's email, with the notice", async () => {
    const epochBefore = await epoch(editor.id)
    const next = `editor-new-${stamp}@example.test`
    await svc.updateUser({ actorId: adminA.id, userId: editor.id, patch: { email: next } })
    assert.equal(await epoch(editor.id), epochBefore + 1)
    assert.equal(await noticesTo(editor.email), 1)
    editor.email = next
  })

  it('sends no notice when the user has never signed in', async () => {
    const next = `invited-new-${stamp}@example.test`
    await svc.updateUser({ actorId: adminA.id, userId: neverSignedIn.id, patch: { email: next } })
    assert.equal(await emailOf(neverSignedIn.id), next)
    assert.equal(await noticesTo(neverSignedIn.email), 0)
  })

  it('leaves the sessions alone on a rename', async () => {
    const epochBefore = await epoch(adminB.id)
    await svc.updateUser({ actorId: adminA.id, userId: adminB.id, patch: { name: 'Spec admin-b renamed' } })
    assert.equal(await epoch(adminB.id), epochBefore)
  })
})

describe('password, role and API tokens on administrators (BUG-270, task-02)', { skip }, () => {
  let svc: typeof import('./UserService')
  let keys: typeof import('./AdminSettingsService')
  let adminA: { id: string; email: string }
  let adminB: { id: string; email: string }
  let super1: { id: string; email: string }
  let super2: { id: string; email: string }
  let editor: { id: string; email: string }

  before(async () => {
    svc = await import('./UserService')
    keys = await import('./AdminSettingsService')
    adminA = await makeUser('t2-admin-a', ADMINISTRATOR_ROLE)
    adminB = await makeUser('t2-admin-b', ADMINISTRATOR_ROLE)
    super1 = await makeUser('t2-super-1', SUPER_ADMIN_ROLE)
    super2 = await makeUser('t2-super-2', SUPER_ADMIN_ROLE)
    editor = await makeUser('t2-editor', EDITOR_ROLE)
  })

  it('refuses an Administrator setting a peer Administrator\'s password, role or a token acting as them', async () => {
    const epochBefore = await epoch(adminB.id)
    await rejects(
      () => svc.setUserPassword({ actorId: adminA.id, userId: adminB.id }),
      'ROLE_ABOVE_ACTOR',
      "Only a Super Admin can set an administrator's password.",
    )
    assert.equal(await epoch(adminB.id), epochBefore)
    await rejects(
      () => svc.updateUser({ actorId: adminA.id, userId: adminB.id, patch: { roleDefinitionId: EDITOR_ROLE } }),
      'ROLE_ABOVE_ACTOR',
      "Only a Super Admin can change an administrator's role.",
    )
    assert.equal(await roleOf(adminB.id), ADMINISTRATOR_ROLE)
    await rejects(
      () => keys.createApiKey({ actorId: adminA.id, name: 'spec', userId: adminB.id }),
      'ROLE_ABOVE_ACTOR',
      'Only a Super Admin can create an API token acting as an administrator.',
    )
    assert.equal(await apiKeysActingAs(adminB.id), 0)
  })

  it('does not count sending the current role as a role change', async () => {
    await svc.updateUser({ actorId: adminA.id, userId: adminB.id, patch: { roleDefinitionId: ADMINISTRATOR_ROLE } })
    assert.equal(await roleOf(adminB.id), ADMINISTRATOR_ROLE)
  })

  it('lets a Super Admin do all three to an Administrator', async () => {
    const epochBefore = await epoch(adminB.id)
    const result = await svc.setUserPassword({ actorId: super1.id, userId: adminB.id })
    assert.ok(result.plaintextPassword.length >= 12)
    assert.equal(await epoch(adminB.id), epochBefore + 1)
    await svc.updateUser({ actorId: super1.id, userId: adminB.id, patch: { roleDefinitionId: EDITOR_ROLE } })
    assert.equal(await roleOf(adminB.id), EDITOR_ROLE)
    await svc.updateUser({ actorId: super1.id, userId: adminB.id, patch: { roleDefinitionId: ADMINISTRATOR_ROLE } })
    assert.equal(await roleOf(adminB.id), ADMINISTRATOR_ROLE)
    await keys.createApiKey({ actorId: super1.id, name: 'spec', userId: adminB.id })
    assert.equal(await apiKeysActingAs(adminB.id), 1)
  })

  it("refuses a Super Admin setting another Super Admin's password, role or a token acting as them", async () => {
    await rejects(
      () => svc.setUserPassword({ actorId: super1.id, userId: super2.id }),
      'ROLE_ABOVE_ACTOR',
      "A Super Admin's password can't be set here. They can use Forgot password.",
    )
    await rejects(
      () => svc.updateUser({ actorId: super1.id, userId: super2.id, patch: { roleDefinitionId: ADMINISTRATOR_ROLE } }),
      'ROLE_ABOVE_ACTOR',
      "A Super Admin's role can't be changed here.",
    )
    assert.equal(await roleOf(super2.id), SUPER_ADMIN_ROLE)
    await rejects(
      () => keys.createApiKey({ actorId: super1.id, name: 'spec', userId: super2.id }),
      'ROLE_ABOVE_ACTOR',
      "An API token can't be created acting as another Super Admin.",
    )
  })

  it('lets an Administrator set their own password', async () => {
    const epochBefore = await epoch(adminA.id)
    await svc.setUserPassword({ actorId: adminA.id, userId: adminA.id })
    assert.equal(await epoch(adminA.id), epochBefore + 1)
  })

  it('lets an Administrator do all three to an Editor', async () => {
    const epochBefore = await epoch(editor.id)
    await svc.setUserPassword({ actorId: adminA.id, userId: editor.id })
    assert.equal(await epoch(editor.id), epochBefore + 1)
    await svc.updateUser({ actorId: adminA.id, userId: editor.id, patch: { roleDefinitionId: VIEWER_ROLE } })
    assert.equal(await roleOf(editor.id), VIEWER_ROLE)
    await keys.createApiKey({ actorId: adminA.id, name: 'spec', userId: editor.id })
    assert.equal(await apiKeysActingAs(editor.id), 1)
  })
})

describe('a taken email answers one neutral message (BUG-279, task-03)', { skip }, () => {
  const NEUTRAL = "This email can't be used. It may already belong to a Testlane account."
  let svc: typeof import('./UserService')
  let adminA: { id: string; email: string }
  let editor: { id: string; email: string }
  let sameOrgUser: { id: string; email: string }
  const otherOrgEmail = `spec-other-org-${stamp}@example.test`

  before(async () => {
    svc = await import('./UserService')
    adminA = await makeUser('t3-admin-a', ADMINISTRATOR_ROLE)
    editor = await makeUser('t3-editor', EDITOR_ROLE)
    sameOrgUser = await makeUser('t3-same-org', VIEWER_ROLE)
    const otherOrgId = createId()
    const otherRoleId = createId()
    const otherUserId = createId()
    await pool!.query('INSERT INTO organisations (id, slug, name) VALUES (?, ?, ?)', [otherOrgId, `spec-org-${stamp}`, 'Spec other org'])
    createdOrgIds.push(otherOrgId)
    await pool!.query(
      "INSERT INTO role_definitions (id, org_id, name, is_project_level, is_built_in, permissions, level) VALUES (?, ?, 'Viewer', 0, 0, '{}', 6)",
      [otherRoleId, otherOrgId],
    )
    createdRoleIds.push(otherRoleId)
    await pool!.query(
      "INSERT INTO users (id, org_id, email, name, role_definition_id, is_active) VALUES (?, ?, ?, 'Spec other-org user', ?, 1)",
      [otherUserId, otherOrgId, otherOrgEmail, otherRoleId],
    )
    createdUserIds.push(otherUserId)
  })

  it('an email change to an address in the same org or another org gets the same answer', async () => {
    for (const email of [sameOrgUser.email, otherOrgEmail]) {
      await rejects(() => svc.updateUser({ actorId: adminA.id, userId: editor.id, patch: { email } }), 'EMAIL_TAKEN', NEUTRAL)
    }
    assert.equal(await emailOf(editor.id), editor.email)
  })

  it('an invite to an address in the same org or another org gets the same answer and creates nobody', async () => {
    for (const email of [sameOrgUser.email, otherOrgEmail]) {
      await rejects(
        () => svc.createUser({ actorId: adminA.id, email, name: 'Spec taken', roleDefinitionId: EDITOR_ROLE, silentInvite: true }),
        'EMAIL_TAKEN',
        NEUTRAL,
      )
      const n = (await one<{ n: number }>('SELECT COUNT(*) AS n FROM users WHERE email = ?', [email]))!.n
      assert.equal(n, 1)
    }
  })
})
