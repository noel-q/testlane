/**
 * A user changes their own sign-in email (WI-139): the request proves the password and mails a link to
 * the new address; the confirm makes the change, ends every session and tells the old address. A taken
 * address answers like a sent one. Admin changes and every password change or reset end a pending link.
 * Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts).
 * Run from packages/db (the IAM publish is replaced by a recorder, hence the module-mocks flag):
 *   node --env-file=../../.env --experimental-test-module-mocks --import tsx --test services/email-change.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, beforeEach, describe, it, mock } from 'node:test'
import bcryptjs from 'bcryptjs'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createId } from '../src/utils/id'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

const EDITOR_ROLE = '01SEED00000000000000000703'
const PASSWORD = 'spec-current-password-1'

describe('a user changes their own sign-in email', { skip }, () => {
  let svc: typeof import('./EmailChangeService')
  let userSvc: typeof import('./UserService')
  let limits: typeof import('../src/auth/rate-limit')
  let tokenSvc: typeof import('./AuthTokenService')
  const stamp = Date.now().toString(36)
  const createdUserIds: string[] = []
  const createdEmails: string[] = []
  let otherOrgId = ''
  let otherRoleId = ''
  const published: Array<{ action: string; user: { id: string; email: string; name: string } }> = []
  const errorLines: string[] = []
  const passwordHash = bcryptjs.hashSync(PASSWORD, 4)

  async function one<T>(query: string, params: unknown[]): Promise<T | undefined> {
    const [rows] = await pool!.query(query, params)
    return (rows as T[])[0]
  }

  /** A user with a Testlane password (unless `sso`), signed in once. */
  async function makeUser(tag: string, opts: { sso?: boolean; orgId?: string; roleId?: string } = {}) {
    const id = createId()
    const email = `spec-ec-${tag}-${stamp}@example.test`
    await pool!.query(
      'INSERT INTO users (id, org_id, email, name, role_definition_id, is_active, password_hash, last_login_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)',
      [id, opts.orgId ?? SEED_ORG_ID, email, `Spec ${tag}`, opts.roleId ?? EDITOR_ROLE, opts.sso ? null : passwordHash, new Date()],
    )
    createdUserIds.push(id)
    createdEmails.push(email)
    return { id, email }
  }

  const newAddress = (tag: string) => {
    const email = `spec-ec-${tag}-new-${stamp}@example.test`
    createdEmails.push(email)
    return email
  }

  const mailTo = async (to: string, templateKey: string) => {
    const [rows] = await pool!.query(
      'SELECT subject, body_text FROM email_messages WHERE to_address = ? AND template_key = ? ORDER BY created_at',
      [to, templateKey],
    )
    return rows as Array<{ subject: string; body_text: string }>
  }

  /** The raw token from the newest confirmation mail to `to`. */
  const tokenFor = async (to: string) => {
    const mails = await mailTo(to, 'auth.email_change_confirm')
    const match = /confirm-email\?token=([^\s]+)/.exec(mails[mails.length - 1]!.body_text)
    return decodeURIComponent(match![1]!)
  }

  const auditRows = async (id: string, action: string) => {
    const [rows] = await pool!.query('SELECT actor_id, old_value, new_value FROM audit_log WHERE entity_id = ? AND action = ?', [id, action])
    return rows as Array<{ actor_id: string; old_value: unknown; new_value: unknown }>
  }
  const asObject = (v: unknown): Record<string, unknown> =>
    (typeof v === 'string' ? JSON.parse(v) : v) as Record<string, unknown>
  const userRow = (id: string) =>
    one<{ email: string; password_epoch: number }>('SELECT email, password_epoch FROM users WHERE id = ?', [id])
  const requestRows = async (id: string) => {
    const [rows] = await pool!.query('SELECT new_email, used_at FROM email_change_requests WHERE user_id = ?', [id])
    return rows as Array<{ new_email: string; used_at: Date | null }>
  }

  const rejectsWith = (p: Promise<unknown>, code: string) =>
    assert.rejects(p, (err: unknown) => (err as { code?: string }).code === code)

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
    svc = await import('./EmailChangeService')
    userSvc = await import('./UserService')
    limits = await import('../src/auth/rate-limit')
    tokenSvc = await import('./AuthTokenService')

    otherOrgId = createId()
    otherRoleId = createId()
    await pool!.query('INSERT INTO organisations (id, slug, name) VALUES (?, ?, ?)', [otherOrgId, `spec-ec-org-${stamp}`, 'Spec email change org'])
    await pool!.query(
      "INSERT INTO role_definitions (id, org_id, name, is_project_level, is_built_in, permissions, level) VALUES (?, ?, 'Editor', 0, 0, '{}', 3)",
      [otherRoleId, otherOrgId],
    )
  })

  beforeEach(() => {
    limits.clearAuthRateLimits()
  })

  after(async () => {
    mock.restoreAll()
    if (createdUserIds.length > 0) {
      await pool!.query('DELETE FROM email_messages WHERE related_entity_id IN (?) OR to_address IN (?)', [createdUserIds, createdEmails])
      await pool!.query('DELETE FROM email_change_requests WHERE user_id IN (?)', [createdUserIds])
      await pool!.query('DELETE FROM auth_tokens WHERE user_id IN (?)', [createdUserIds])
      await pool!.query('DELETE FROM audit_log WHERE entity_id IN (?)', [createdUserIds])
      await pool!.query('DELETE FROM users WHERE id IN (?)', [createdUserIds])
    }
    if (otherOrgId) {
      await pool!.query('DELETE FROM role_definitions WHERE org_id = ?', [otherOrgId])
      await pool!.query('DELETE FROM organisations WHERE id = ?', [otherOrgId])
    }
    await pool?.end()
  })

  it('(a) request mails the link and the notice, confirm changes the email once', async () => {
    const u = await makeUser('a')
    const next = newAddress('a')
    const epochBefore = (await userRow(u.id))!.password_epoch

    await svc.requestOwnEmailChange({ actorId: u.id, currentPassword: PASSWORD, newEmail: next })

    assert.equal((await requestRows(u.id)).length, 1)
    assert.equal((await mailTo(next, 'auth.email_change_confirm')).length, 1)
    const notice = await mailTo(u.email, 'auth.email_change_requested')
    assert.equal(notice.length, 1)
    assert.match(notice[0]!.body_text, new RegExp(`change your Testlane sign-in email to ${next}\\. Nothing changes unless`))
    const requested = await auditRows(u.id, 'user.email_change_requested')
    assert.equal(requested.length, 1)
    assert.deepEqual(asObject(requested[0]!.new_value), { email: next })
    assert.equal((await userRow(u.id))!.email, u.email, 'nothing changes before the confirm')

    const token = await tokenFor(next)
    assert.deepEqual(await svc.confirmOwnEmailChange({ rawToken: token }), { email: next })

    const after = (await userRow(u.id))!
    assert.equal(after.email, next)
    assert.equal(after.password_epoch, epochBefore + 1, 'every session ends')
    const changed = await auditRows(u.id, 'user.email_changed')
    assert.equal(changed.length, 1)
    assert.equal(changed[0]!.actor_id, u.id)
    assert.deepEqual(asObject(changed[0]!.old_value), { email: u.email })
    assert.deepEqual(asObject(changed[0]!.new_value), { email: next, selfService: true })
    const byYou = await mailTo(u.email, 'auth.email_changed')
    assert.equal(byYou.length, 1)
    assert.match(byYou[0]!.body_text, new RegExp(`from ${u.email} to ${next} by you at `))
    const events = published.filter((e) => e.user.id === u.id)
    assert.equal(events.length, 1)
    assert.equal(events[0]!.user.email, next)

    await rejectsWith(svc.confirmOwnEmailChange({ rawToken: token }), 'TOKEN_USED')
  })

  it('(b) a wrong password is refused and counted; 10 failures, or a 6th request, limit it', async () => {
    const u = await makeUser('b')
    await rejectsWith(svc.requestOwnEmailChange({ actorId: u.id, currentPassword: 'wrong', newEmail: newAddress('b') }), 'WRONG_PASSWORD')
    assert.equal(limits.failureCount(`emailchange:acct:${u.id}`), 1)

    limits.clearAuthRateLimits()
    for (let i = 0; i < 10; i++) limits.recordFailure(`emailchange:acct:${u.id}`)
    await assert.rejects(
      svc.requestOwnEmailChange({ actorId: u.id, currentPassword: PASSWORD, newEmail: newAddress('b2') }),
      limits.RateLimitError,
      'the right password is refused too while the account is limited',
    )

    limits.clearAuthRateLimits()
    for (let i = 0; i < 5; i++) {
      await rejectsWith(svc.requestOwnEmailChange({ actorId: u.id, currentPassword: 'wrong', newEmail: newAddress('b3') }), 'WRONG_PASSWORD')
    }
    await assert.rejects(
      svc.requestOwnEmailChange({ actorId: u.id, currentPassword: PASSWORD, newEmail: newAddress('b3') }),
      limits.RateLimitError,
    )
    assert.equal((await requestRows(u.id)).length, 0)
  })

  it('(c) an address another org uses answers like success and sends nothing', async () => {
    const u = await makeUser('c')
    const other = await makeUser('c-other', { orgId: otherOrgId, roleId: otherRoleId })

    await svc.requestOwnEmailChange({ actorId: u.id, currentPassword: PASSWORD, newEmail: other.email.toUpperCase() })

    assert.equal((await requestRows(u.id)).length, 0)
    assert.equal((await mailTo(other.email, 'auth.email_change_confirm')).length, 0)
    assert.equal((await mailTo(u.email, 'auth.email_change_requested')).length, 0)
    assert.equal((await auditRows(u.id, 'user.email_change_requested')).length, 0)
  })

  it('(d) an address taken between request and confirm is refused with the neutral message', async () => {
    const u = await makeUser('d')
    const next = newAddress('d')
    await svc.requestOwnEmailChange({ actorId: u.id, currentPassword: PASSWORD, newEmail: next })
    const token = await tokenFor(next)
    const thief = await makeUser('d-thief')
    await pool!.query('UPDATE users SET email = ? WHERE id = ?', [next, thief.id])

    await assert.rejects(svc.confirmOwnEmailChange({ rawToken: token }), (err: unknown) => {
      const e = err as { code?: string; message?: string }
      return e.code === 'EMAIL_TAKEN' && e.message === "This email can't be used. It may already belong to a Testlane account."
    })
    assert.equal((await userRow(u.id))!.email, u.email)
  })

  it('(e) an expired link answers TOKEN_EXPIRED; an unknown one INVALID_TOKEN', async () => {
    const u = await makeUser('e')
    const next = newAddress('e')
    await svc.requestOwnEmailChange({ actorId: u.id, currentPassword: PASSWORD, newEmail: next })
    const token = await tokenFor(next)
    await pool!.query('UPDATE email_change_requests SET expires_at = ? WHERE user_id = ?', [new Date(Date.now() - 25 * 3600 * 1000), u.id])

    await rejectsWith(svc.confirmOwnEmailChange({ rawToken: token }), 'TOKEN_EXPIRED')
    await rejectsWith(svc.confirmOwnEmailChange({ rawToken: 'not-a-real-token-at-all' }), 'INVALID_TOKEN')
    assert.equal((await userRow(u.id))!.email, u.email)
  })

  it('(f) the break-glass account and an SSO-only account are refused', async () => {
    await rejectsWith(
      svc.requestOwnEmailChange({ actorId: userSvc.DEMO_ADMIN_USER_ID, currentPassword: PASSWORD, newEmail: newAddress('f1') }),
      'BREAK_GLASS_PROTECTED',
    )
    const sso = await makeUser('f-sso', { sso: true })
    await assert.rejects(
      svc.requestOwnEmailChange({ actorId: sso.id, currentPassword: PASSWORD, newEmail: newAddress('f2') }),
      (err: unknown) => {
        const e = err as { code?: string; message?: string }
        return e.code === 'NO_TESTLANE_PASSWORD' && /Enterprise SSO/.test(e.message ?? '')
      },
    )
    assert.equal(limits.failureCount(`emailchange:acct:${sso.id}`), 0, 'never counted as a wrong password')
  })

  it('(g) the same address as today is SAME_EMAIL', async () => {
    const u = await makeUser('g')
    await rejectsWith(svc.requestOwnEmailChange({ actorId: u.id, currentPassword: PASSWORD, newEmail: u.email }), 'SAME_EMAIL')
  })

  it('(h) a new request ends the earlier link', async () => {
    const u = await makeUser('h')
    const first = newAddress('h1')
    await svc.requestOwnEmailChange({ actorId: u.id, currentPassword: PASSWORD, newEmail: first })
    const firstToken = await tokenFor(first)
    const second = newAddress('h2')
    await svc.requestOwnEmailChange({ actorId: u.id, currentPassword: PASSWORD, newEmail: second })

    await rejectsWith(svc.confirmOwnEmailChange({ rawToken: firstToken }), 'TOKEN_EXPIRED')
    assert.deepEqual(await svc.confirmOwnEmailChange({ rawToken: await tokenFor(second) }), { email: second })
  })

  it('(i) an administrator changing the email ends a pending link', async () => {
    const u = await makeUser('i')
    const next = newAddress('i')
    await svc.requestOwnEmailChange({ actorId: u.id, currentPassword: PASSWORD, newEmail: next })
    const token = await tokenFor(next)

    await userSvc.updateUser({ actorId: SEED_ADMIN_ID, userId: u.id, patch: { email: newAddress('i-admin') } })

    await rejectsWith(svc.confirmOwnEmailChange({ rawToken: token }), 'TOKEN_EXPIRED')
  })

  it('(j) a disable ends a pending link', async () => {
    const u = await makeUser('j')
    const next = newAddress('j')
    await svc.requestOwnEmailChange({ actorId: u.id, currentPassword: PASSWORD, newEmail: next })
    const token = await tokenFor(next)

    await userSvc.updateUser({ actorId: SEED_ADMIN_ID, userId: u.id, patch: { isActive: false } })
    await pool!.query('UPDATE users SET is_active = 1 WHERE id = ?', [u.id])

    await rejectsWith(svc.confirmOwnEmailChange({ rawToken: token }), 'TOKEN_EXPIRED')
  })

  it('(k) the confirm still succeeds when the old-address notice cannot be queued', async () => {
    const u = await makeUser('k')
    const next = newAddress('k')
    await svc.requestOwnEmailChange({ actorId: u.id, currentPassword: PASSWORD, newEmail: next })
    const token = await tokenFor(next)
    const broken = `no-at-sign-k-${stamp}`
    await pool!.query('UPDATE users SET email = ? WHERE id = ?', [broken, u.id])
    errorLines.length = 0

    assert.deepEqual(await svc.confirmOwnEmailChange({ rawToken: token }), { email: next })

    assert.equal((await userRow(u.id))!.email, next)
    const logged = errorLines.filter((l) => l.includes('email-changed notice could not be queued'))
    assert.equal(logged.length, 1)
    assert.ok(!logged[0]!.includes(broken) && !logged[0]!.includes(next), 'no address is logged')
  })

  it('(l) a confirmation mail that cannot be queued ends the request and answers MAIL_UNAVAILABLE', async () => {
    const u = await makeUser('l')
    errorLines.length = 0
    await rejectsWith(
      svc.requestOwnEmailChange({ actorId: u.id, currentPassword: PASSWORD, newEmail: `no-at-sign-l-${stamp}` }),
      'MAIL_UNAVAILABLE',
    )
    const [row] = await pool!.query('SELECT expires_at FROM email_change_requests WHERE user_id = ?', [u.id])
    const rows = row as Array<{ expires_at: Date }>
    assert.equal(rows.length, 1)
    assert.ok(rows[0]!.expires_at.getTime() <= Date.now(), 'the row is ended')
    assert.equal((await auditRows(u.id, 'user.email_change_requested')).length, 0)
    assert.equal(errorLines.filter((l) => l.includes(`no-at-sign-l-${stamp}`)).length, 0, 'no address is logged')
  })

  const NEW_PASSWORD = 'spec-new-password-12345'

  /** A pending request for a fresh user; returns the user and the link's token. */
  async function pendingChange(tag: string) {
    const u = await makeUser(tag)
    const next = newAddress(tag)
    await svc.requestOwnEmailChange({ actorId: u.id, currentPassword: PASSWORD, newEmail: next })
    return { u, token: await tokenFor(next) }
  }

  it('(m) changing your own password ends a pending link', async () => {
    const { u, token } = await pendingChange('m')

    await userSvc.changeOwnPassword({ actorId: u.id, currentPassword: PASSWORD, newPassword: NEW_PASSWORD })

    await rejectsWith(svc.confirmOwnEmailChange({ rawToken: token }), 'TOKEN_EXPIRED')
    assert.equal((await userRow(u.id))!.email, u.email)
  })

  it('(n) an administrator setting the password ends a pending link', async () => {
    const { u, token } = await pendingChange('n')

    await userSvc.setUserPassword({ actorId: SEED_ADMIN_ID, userId: u.id, password: NEW_PASSWORD })

    await rejectsWith(svc.confirmOwnEmailChange({ rawToken: token }), 'TOKEN_EXPIRED')
    assert.equal((await userRow(u.id))!.email, u.email)
    assert.equal((await auditRows(u.id, 'user.password_changed')).length, 1, 'one audit row, as before')
  })

  it('(o) a reset link being used ends a pending link and leaves the other links alone', async () => {
    const { u, token } = await pendingChange('o')
    const used = await tokenSvc.createAuthToken({ userId: u.id, purpose: 'password_reset' })
    const other = await tokenSvc.createAuthToken({ userId: u.id, purpose: 'password_reset' })

    await tokenSvc.consumeAuthToken({ rawToken: used.rawToken, newPassword: NEW_PASSWORD })

    await rejectsWith(svc.confirmOwnEmailChange({ rawToken: token }), 'TOKEN_EXPIRED')
    assert.equal((await userRow(u.id))!.email, u.email)
    const otherRow = await one<{ expires_at: Date; used_at: Date | null }>(
      'SELECT expires_at, used_at FROM auth_tokens WHERE token_hash = ?',
      [tokenSvc.hashToken(other.rawToken)],
    )
    assert.equal(otherRow!.used_at, null)
    assert.ok(otherRow!.expires_at.getTime() > Date.now(), 'the other reset link still works')
  })

  it('(p) a password change with no pending request works and writes no extra audit row', async () => {
    const u = await makeUser('p')
    const epochBefore = (await userRow(u.id))!.password_epoch

    await userSvc.changeOwnPassword({ actorId: u.id, currentPassword: PASSWORD, newPassword: NEW_PASSWORD })

    assert.equal((await userRow(u.id))!.password_epoch, epochBefore + 1)
    const [rows] = await pool!.query('SELECT action FROM audit_log WHERE entity_id = ?', [u.id])
    assert.deepEqual((rows as Array<{ action: string }>).map((r) => r.action), ['user.password_changed'])
    assert.equal((await requestRows(u.id)).length, 0)
  })
})
