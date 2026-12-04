/**
 * The invite details lookup and the invite accept (N-WI-3), the one-second fix in
 * endUnusedInviteTokens, and a disabled user's links (BUG-261).
 * Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts).
 * Run from packages/db (the IAM publish is replaced by a recorder, hence the module-mocks flag):
 *   node --env-file=../../.env --experimental-test-module-mocks --import tsx --test services/auth-token-invite.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it, mock } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createId } from '../src/utils/id'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

describe('invite details and invite accept', { skip }, () => {
  let tokens: typeof import('./AuthTokenService')
  let userSvc: typeof import('./UserService')
  const stamp = Date.now().toString(36)
  const otherOrgId = createId()
  const otherAdminRoleId = createId()
  const otherUserId = createId()
  const createdEmails: string[] = []
  let viewerId = ''
  let adminId = ''
  let viewerProjects: string[] = []
  /** Every IAM provisioning publish, recorded instead of sent (task-03). */
  const published: Array<{ action: string; user: { id: string; name: string } }> = []
  const nameEvents = (userId: string) => published.filter((e) => e.action === 'access.updated' && e.user.id === userId)

  async function one<T>(query: string, params: unknown[]): Promise<T | undefined> {
    const [rows] = await pool!.query(query, params)
    return (rows as T[])[0]
  }
  async function rejects(fn: () => Promise<unknown>, code: string) {
    await assert.rejects(fn, (err: unknown) => (err as { code?: string }).code === code)
  }
  const roleId = async (name: string) =>
    (await one<{ id: string }>(
      'SELECT id FROM role_definitions WHERE org_id = ? AND name = ? AND is_built_in = 1',
      [SEED_ORG_ID, name],
    ))!.id
  async function invite(tag: string, role: string): Promise<string> {
    const email = `spec-invite-${tag}-${stamp}@example.test`
    createdEmails.push(email)
    const { user } = await userSvc.createUser({
      actorId: SEED_ADMIN_ID,
      email,
      name: `Spec ${tag} Person`,
      roleDefinitionId: await roleId(role),
      silentInvite: true,
    })
    return user.id
  }
  const tokenRow = (raw: string) =>
    one<{ used_at: Date | null; expires_at: Date }>(
      'SELECT used_at, expires_at FROM auth_tokens WHERE token_hash = SHA2(?, 256)',
      [raw],
    )

  before(async () => {
    mock.module('../src/provisioning/provisioning-service.ts', {
      namedExports: {
        publish: async (event: { action: string; user: { id: string; name: string } }) => {
          published.push(event)
          return { status: 'disabled' }
        },
      },
    })
    tokens = await import('./AuthTokenService')
    userSvc = await import('./UserService')
    adminId = await invite('admin', 'Administrator')
    viewerId = await invite('viewer', 'Viewer')
    const projects = await pool!.query(
      "SELECT id, name FROM projects WHERE org_id = ? AND status = 'active' ORDER BY name LIMIT 2",
      [SEED_ORG_ID],
    )
    const rows = projects[0] as Array<{ id: string; name: string }>
    viewerProjects = rows.map((r) => r.name)
    const viewerRole = await roleId('Viewer')
    for (const p of rows) {
      await pool!.query(
        'INSERT INTO project_roles (id, project_id, user_id, role_definition_id, granted_by) VALUES (?, ?, ?, ?, ?)',
        [createId(), p.id, viewerId, viewerRole, SEED_ADMIN_ID],
      )
    }

    // A second org with its first Administrator, invited by the seeded Super Admin (WI-109).
    await pool!.query('INSERT INTO organisations (id, slug, name) VALUES (?, ?, ?)', [otherOrgId, `spec-inv-org-${stamp}`, 'Spec invite org'])
    await pool!.query(
      "INSERT INTO role_definitions (id, org_id, name, is_project_level, is_built_in, permissions, level) VALUES (?, ?, 'Administrator', 0, 1, '{}', 1)",
      [otherAdminRoleId, otherOrgId],
    )
    await pool!.query(
      "INSERT INTO users (id, org_id, email, name, role_definition_id, is_active) VALUES (?, ?, ?, 'Spec Other Admin', ?, 1)",
      [otherUserId, otherOrgId, `spec-inv-other-${stamp}@example.test`, otherAdminRoleId],
    )
    await pool!.query(
      "INSERT INTO audit_log (id, org_id, entity_type, entity_id, action, actor_id) VALUES (?, ?, 'user', ?, 'user.invited', ?)",
      [createId(), otherOrgId, otherUserId, SEED_ADMIN_ID],
    )
  })

  after(async () => {
    await pool!.query('DELETE FROM audit_log WHERE entity_id = ?', [otherUserId])
    await pool!.query('DELETE FROM users WHERE id = ?', [otherUserId])
    if (createdEmails.length > 0) await pool!.query('DELETE FROM users WHERE email IN (?)', [createdEmails])
    await pool!.query('DELETE FROM role_definitions WHERE id = ?', [otherAdminRoleId])
    await pool!.query('DELETE FROM organisations WHERE id = ?', [otherOrgId])
    await pool?.end()
  })

  it('returns what the inviter entered, and leaves the token unused', async () => {
    const { rawToken, expiresAt } = await tokens.createAuthToken({ userId: viewerId, purpose: 'invite' })
    const details = await tokens.getInviteDetails(rawToken)
    const inviter = await one<{ name: string }>('SELECT name FROM users WHERE id = ?', [SEED_ADMIN_ID])
    assert.equal(details.email, `spec-invite-viewer-${stamp}@example.test`)
    assert.equal(details.name, 'Spec viewer Person')
    assert.equal(details.orgName, 'Testlane Development Organisation')
    assert.equal(details.roleName, 'Viewer')
    assert.deepEqual(details.projectAccess, viewerProjects)
    assert.equal(details.invitedBy, inviter!.name)
    assert.equal(Math.round(details.expiresAt.getTime() / 1000), Math.round(expiresAt.getTime() / 1000))
    assert.equal((await tokenRow(rawToken))!.used_at, null)

    const admin = await tokens.createAuthToken({ userId: adminId, purpose: 'invite' })
    assert.equal((await tokens.getInviteDetails(admin.rawToken)).projectAccess, 'all')
  })

  it('answers INVALID_TOKEN for a reset or unknown token, TOKEN_USED and TOKEN_EXPIRED', async () => {
    const reset = await tokens.createAuthToken({ userId: viewerId, purpose: 'password_reset' })
    await rejects(() => tokens.getInviteDetails(reset.rawToken), 'INVALID_TOKEN')
    await rejects(() => tokens.getInviteDetails(`unknown-${stamp}-token-value`), 'INVALID_TOKEN')

    const used = await tokens.createAuthToken({ userId: viewerId, purpose: 'invite' })
    await pool!.query('UPDATE auth_tokens SET used_at = UTC_TIMESTAMP() WHERE token_hash = SHA2(?, 256)', [used.rawToken])
    await rejects(() => tokens.getInviteDetails(used.rawToken), 'TOKEN_USED')

    const expired = await tokens.createAuthToken({ userId: viewerId, purpose: 'invite' })
    await pool!.query('UPDATE auth_tokens SET expires_at = ? WHERE token_hash = SHA2(?, 256)', [new Date(Date.now() - 60_000), expired.rawToken])
    await rejects(() => tokens.getInviteDetails(expired.rawToken), 'TOKEN_EXPIRED')
  })

  it('endUnusedInviteTokens leaves expiresAt at least a second in the past', async () => {
    const { rawToken } = await tokens.createAuthToken({ userId: viewerId, purpose: 'invite' })
    const before = Date.now()
    await tokens.endUnusedInviteTokens(viewerId)
    const calledAt = Date.now()
    const stored = (await tokenRow(rawToken))!.expires_at.getTime()
    // Set to the call time minus 1,000 ms; the column rounds to whole seconds, so what is
    // stored is 500 to 1,500 ms before the call: always in the past, never in the future.
    assert.ok(stored <= calledAt - 500, `expires_at ${new Date(stored).toISOString()}, called ${new Date(calledAt).toISOString()}`)
    assert.ok(stored >= before - 1500)
    await rejects(() => tokens.getInviteDetails(rawToken), 'TOKEN_EXPIRED')
  })

  it('refuses an inactive org with ORG_INACTIVE until it is reactivated', async () => {
    const { rawToken } = await tokens.createAuthToken({ userId: otherUserId, purpose: 'invite' })
    const details = await tokens.getInviteDetails(rawToken)
    assert.equal(details.orgName, 'Spec invite org')
    assert.equal(details.projectAccess, 'all')

    await pool!.query('UPDATE organisations SET is_active = 0 WHERE id = ?', [otherOrgId])
    const hashBefore = await one<{ password_hash: string | null }>('SELECT password_hash FROM users WHERE id = ?', [otherUserId])
    await rejects(() => tokens.getInviteDetails(rawToken), 'ORG_INACTIVE')
    await rejects(() => tokens.consumeAuthToken({ rawToken, newPassword: 'spec-password-123' }), 'ORG_INACTIVE')
    assert.deepEqual(await one('SELECT password_hash FROM users WHERE id = ?', [otherUserId]), hashBefore)
    assert.equal((await tokenRow(rawToken))!.used_at, null)

    await pool!.query('UPDATE organisations SET is_active = 1 WHERE id = ?', [otherOrgId])
    assert.equal((await tokens.consumeAuthToken({ rawToken, newPassword: 'spec-password-123' })).purpose, 'invite')
    assert.notEqual((await tokenRow(rawToken))!.used_at, null)
  })

  it('applies a new name on invite accept only, audited as nameChanged', async () => {
    const { rawToken } = await tokens.createAuthToken({ userId: adminId, purpose: 'invite' })
    await tokens.consumeAuthToken({ rawToken, newPassword: 'spec-password-123', name: '  Spec Renamed  ' })
    assert.equal((await one<{ name: string }>('SELECT name FROM users WHERE id = ?', [adminId]))!.name, 'Spec Renamed')
    const audit = await one<{ new_value: Record<string, unknown> }>(
      "SELECT new_value FROM audit_log WHERE entity_id = ? AND action = 'user.password_changed' ORDER BY id DESC LIMIT 1",
      [adminId],
    )
    assert.equal(audit!.new_value.nameChanged, true)
    assert.equal(JSON.stringify(audit!.new_value).includes('Renamed'), false)

    const reset = await tokens.createAuthToken({ userId: adminId, purpose: 'password_reset' })
    await tokens.consumeAuthToken({ rawToken: reset.rawToken, newPassword: 'spec-password-456', name: 'Ignored Name' })
    assert.equal((await one<{ name: string }>('SELECT name FROM users WHERE id = ?', [adminId]))!.name, 'Spec Renamed')
  })

  it('applies a 255-character name on accept and tells IAM (task-03)', async () => {
    const userId = await invite('long', 'Viewer')
    const { rawToken } = await tokens.createAuthToken({ userId, purpose: 'invite' })
    const longName = `${'Annabel '.repeat(31)}Leeeeee`.slice(0, 255)
    assert.equal(longName.length, 255)
    await tokens.consumeAuthToken({ rawToken, newPassword: 'spec-password-123', name: longName })
    assert.equal((await one<{ name: string }>('SELECT name FROM users WHERE id = ?', [userId]))!.name, longName)
    const audit = await one<{ new_value: Record<string, unknown> }>(
      "SELECT new_value FROM audit_log WHERE entity_id = ? AND action = 'user.password_changed' ORDER BY id DESC LIMIT 1",
      [userId],
    )
    assert.equal(audit!.new_value.nameChanged, true)
    assert.deepEqual(nameEvents(userId).map((e) => e.user.name), [longName])
  })

  it('treats a whitespace-only difference as no name change (task-03)', async () => {
    const userId = await invite('spaces', 'Viewer')
    await pool!.query("UPDATE users SET name = 'Ann  Lee' WHERE id = ?", [userId])
    const { rawToken } = await tokens.createAuthToken({ userId, purpose: 'invite' })
    await tokens.consumeAuthToken({ rawToken, newPassword: 'spec-password-123', name: ' Ann Lee ' })
    assert.equal((await one<{ name: string }>('SELECT name FROM users WHERE id = ?', [userId]))!.name, 'Ann  Lee')
    const audit = await one<{ new_value: Record<string, unknown> }>(
      "SELECT new_value FROM audit_log WHERE entity_id = ? AND action = 'user.password_changed' ORDER BY id DESC LIMIT 1",
      [userId],
    )
    assert.equal('nameChanged' in audit!.new_value, false)
    assert.deepEqual(nameEvents(userId), [])
  })

  it("ends a disabled user's links for good and never re-enables them (BUG-261)", async () => {
    const inv = await tokens.createAuthToken({ userId: viewerId, purpose: 'invite' })
    const reset = await tokens.createAuthToken({ userId: viewerId, purpose: 'password_reset' })
    await userSvc.updateUser({ actorId: SEED_ADMIN_ID, userId: viewerId, patch: { isActive: false } })
    await rejects(() => tokens.getInviteDetails(inv.rawToken), 'TOKEN_EXPIRED')
    await rejects(() => tokens.consumeAuthToken({ rawToken: inv.rawToken, newPassword: 'spec-password-123' }), 'TOKEN_EXPIRED')
    await rejects(() => tokens.consumeAuthToken({ rawToken: reset.rawToken, newPassword: 'spec-password-123' }), 'TOKEN_EXPIRED')
    assert.equal((await one<{ is_active: number }>('SELECT is_active FROM users WHERE id = ?', [viewerId]))!.is_active, 0)

    // A link minted while disabled is refused too, without re-enabling the account.
    const late = await tokens.createAuthToken({ userId: viewerId, purpose: 'invite' })
    await rejects(() => tokens.consumeAuthToken({ rawToken: late.rawToken, newPassword: 'spec-password-123' }), 'TOKEN_EXPIRED')
    assert.equal((await one<{ is_active: number }>('SELECT is_active FROM users WHERE id = ?', [viewerId]))!.is_active, 0)

    await userSvc.updateUser({ actorId: SEED_ADMIN_ID, userId: viewerId, patch: { isActive: true } })
    await rejects(() => tokens.getInviteDetails(inv.rawToken), 'TOKEN_EXPIRED')
    await rejects(() => tokens.consumeAuthToken({ rawToken: reset.rawToken, newPassword: 'spec-password-123' }), 'TOKEN_EXPIRED')
  })
})
