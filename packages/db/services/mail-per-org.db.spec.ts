/**
 * Mail per org (WI-109 task-06): the drain sends each org's mail through that org's settings,
 * an org with incomplete settings waits without blocking the others, and Outgoing email and
 * replies are listed per org. The !119 review adds: an org whose password can't be decrypted
 * waits too, a broken org with more mail than the claim limit doesn't starve the others, settings
 * with another host don't inherit the env credentials, and a same-length password change gets a
 * new transport. Sends go to a stub transport that records the config it was given.
 * Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts).
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/mail-per-org.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createId } from '../src/utils/id'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

describe('mail per org', { skip }, () => {
  let email: typeof import('./EmailService')
  let replies: typeof import('./ReplyService')
  let orgs: typeof import('./OrganisationService')
  let mailSettings: typeof import('./AdminMailSettingsService')
  let transport: typeof import('../src/mail/transport')
  const stamp = Date.now().toString(36)
  const savedEnv = {
    host: process.env.SMTP_HOST,
    port: process.env.SMTP_PORT,
    from: process.env.MAIL_FROM,
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS,
  }
  let goodOrg = ''
  let brokenOrg = ''
  let lockedOrg = ''
  let sameHostOrg = ''
  const laterIds: string[] = []
  const goodAdmin = createId()
  const ids: Record<string, string> = {}
  const replyIds: string[] = []
  const sentVia = new Map<string, string>()

  function restoreEnv(name: string, value: string | undefined) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }

  async function enqueueFor(key: string, orgId: string | null): Promise<string> {
    const { id } = await email.enqueueEmail({
      to: `spec-mail-${key}-${stamp}@example.test`,
      subject: `Spec ${key}`,
      bodyText: 'spec',
      templateKey: 'spec.mail_per_org',
      orgId,
    })
    laterIds.push(id)
    return id
  }

  function stubTransport(record: Map<string, string>) {
    return (config: { host: string; port: number }) => ({
      sendMail: async (msg: { to?: unknown }) => {
        record.set(String(msg.to), `${config.host}:${config.port}`)
        return { messageId: `<spec-${createId()}@test>` } as never
      },
    })
  }

  async function one<T>(query: string, params: unknown[]): Promise<T> {
    const [rows] = await pool!.query(query, params)
    return (rows as T[])[0]
  }

  before(async () => {
    process.env.SMTP_HOST = 'env.smtp.test'
    process.env.SMTP_PORT = '25'
    process.env.MAIL_FROM = 'env@example.test'
    email = await import('./EmailService')
    replies = await import('./ReplyService')
    orgs = await import('./OrganisationService')
    mailSettings = await import('./AdminMailSettingsService')
    transport = await import('../src/mail/transport')
    goodOrg = (await orgs.createOrganisation({ actorId: SEED_ADMIN_ID, name: 'Spec Mail Good', slug: `spec-mail-good-${stamp}` })).id
    brokenOrg = (await orgs.createOrganisation({ actorId: SEED_ADMIN_ID, name: 'Spec Mail Broken', slug: `spec-mail-bad-${stamp}` })).id
    lockedOrg = (await orgs.createOrganisation({ actorId: SEED_ADMIN_ID, name: 'Spec Mail Locked', slug: `spec-mail-locked-${stamp}` })).id
    sameHostOrg = (await orgs.createOrganisation({ actorId: SEED_ADMIN_ID, name: 'Spec Mail Same Host', slug: `spec-mail-same-${stamp}` })).id
    await pool!.query(
      'INSERT INTO mail_settings (id, org_id, host, port, enabled) VALUES (?, ?, ?, 2525, 1), (?, ?, ?, NULL, 1)',
      [createId(), goodOrg, 'org.smtp.test', createId(), brokenOrg, ''],
    )
    // A stored password that can't be decrypted (MAIL_SETTINGS_ENCRYPTION_KEY_INVALID), and a row on
    // the platform host (the env's, in another case) that sets only the port.
    await pool!.query(
      'INSERT INTO mail_settings (id, org_id, host, port, password_ciphertext, enabled) VALUES (?, ?, ?, 2525, ?, 1), (?, ?, ?, 2526, NULL, 1)',
      [createId(), lockedOrg, 'locked.smtp.test', 'not-a-ciphertext', createId(), sameHostOrg, 'ENV.smtp.test'],
    )
    const [adminRole] = (await pool!.query("SELECT id FROM role_definitions WHERE org_id = ? AND name = 'Administrator'", [goodOrg]))[0] as Array<{ id: string }>
    await pool!.query(
      "INSERT INTO users (id, org_id, email, name, role_definition_id, is_active) VALUES (?, ?, ?, 'Spec mail admin', ?, 1)",
      [goodAdmin, goodOrg, `spec-mail-admin-${stamp}@example.test`, adminRole.id],
    )
    for (const [key, orgId] of [['main', SEED_ORG_ID], ['good', goodOrg], ['broken', brokenOrg], ['system', null]] as const) {
      ids[key] = (await email.enqueueEmail({
        to: `spec-mail-${key}-${stamp}@example.test`,
        subject: `Spec ${key}`,
        bodyText: 'spec',
        templateKey: 'spec.mail_per_org',
        orgId,
      })).id
    }
  })

  after(async () => {
    process.env.SMTP_HOST = savedEnv.host
    process.env.SMTP_PORT = savedEnv.port
    process.env.MAIL_FROM = savedEnv.from
    restoreEnv('SMTP_USER', savedEnv.user)
    restoreEnv('SMTP_PASS', savedEnv.pass)
    const allOrgs = [goodOrg, brokenOrg, lockedOrg, sameHostOrg]
    if (laterIds.length) await pool!.query('DELETE FROM email_messages WHERE id IN (?)', [laterIds])
    if (replyIds.length) await pool!.query('DELETE FROM email_replies WHERE id IN (?)', [replyIds])
    await pool!.query('DELETE FROM email_messages WHERE id IN (?)', [Object.values(ids)])
    await pool!.query('DELETE FROM audit_log WHERE org_id IN (?)', [allOrgs])
    await pool!.query('DELETE FROM users WHERE id = ?', [goodAdmin])
    await pool!.query('DELETE FROM mail_settings WHERE org_id IN (?)', [allOrgs])
    await pool!.query('DELETE FROM role_definitions WHERE org_id IN (?)', [allOrgs])
    await pool!.query('DELETE FROM organisations WHERE id IN (?)', [allOrgs])
    await pool?.end()
  })

  it("sends each org's mail through its own settings; an incomplete org waits, unbilled", async () => {
    const result = await email.drainOutbox({
      limit: 50,
      transportFor: (config) => ({
        sendMail: async (msg: { to?: unknown }) => {
          sentVia.set(String(msg.to), `${config.host}:${config.port}`)
          return { messageId: `<spec-${createId()}@test>` } as never
        },
      }),
    })
    assert.equal(result.configured, true)
    assert.equal(sentVia.get(`spec-mail-good-${stamp}@example.test`), 'org.smtp.test:2525')
    assert.equal(sentVia.get(`spec-mail-main-${stamp}@example.test`), 'env.smtp.test:25')
    assert.equal(sentVia.get(`spec-mail-system-${stamp}@example.test`), 'env.smtp.test:25')
    assert.equal(sentVia.has(`spec-mail-broken-${stamp}@example.test`), false)
    const broken = await one<{ status: string; attempts: number; locked_by: string | null }>(
      'SELECT status, attempts, locked_by FROM email_messages WHERE id = ?',
      [ids.broken],
    )
    assert.deepEqual(broken, { status: 'queued', attempts: 0, locked_by: null })
    for (const key of ['main', 'good', 'system']) {
      const row = await one<{ status: string }>('SELECT status FROM email_messages WHERE id = ?', [ids[key]])
      assert.equal(row.status, 'sent', key)
    }
  })

  it('Outgoing email lists one org; a Super Admin also sees system mail', async () => {
    const mine = await email.getEmailQueueSummary({ orgId: goodOrg, includeSystem: false })
    const recentIds = mine.recent.map((r) => r.id)
    assert.ok(recentIds.includes(ids.good))
    assert.ok(!recentIds.includes(ids.main) && !recentIds.includes(ids.system) && !recentIds.includes(ids.broken))
    assert.equal(mine.counts.sent, 1)
    const withSystem = await email.getEmailQueueSummary({ orgId: goodOrg, includeSystem: true })
    assert.ok(withSystem.recent.map((r) => r.id).includes(ids.system))
  })

  it("replies list per org, through the reply's message", async () => {
    for (const key of ['good', 'main']) {
      const id = createId()
      replyIds.push(id)
      await pool!.query(
        'INSERT INTO email_replies (id, email_message_id, from_address, subject, body_text, received_at) VALUES (?, ?, ?, ?, ?, NOW())',
        [id, ids[key], `reply-${key}@example.test`, `Re: ${key}`, 'reply'],
      )
    }
    const list = await replies.listEmailReplies(goodAdmin, { limit: 100 })
    const fromIds = list.items.map((r) => r.emailMessageId)
    assert.ok(fromIds.includes(ids.good))
    assert.ok(!fromIds.includes(ids.main))
    assert.equal(list.total, 1)
  })
  it("a re-claim never takes a row this drain already tried (BUG-257)", async () => {
    // The good org's row is older than the broken org's new rows, so the first claim (limit 3) holds
    // the old broken row from the first case, this row and one new broken row. The broken org's rows
    // go back and the drain claims again: that claim must not retry the row that just failed.
    const savedMax = process.env.MAIL_MAX_ATTEMPTS
    process.env.MAIL_MAX_ATTEMPTS = '5'
    const failingTo = `spec-mail-flaky-${stamp}@example.test`
    const failingId = await enqueueFor('flaky', goodOrg)
    const brokenIds = [await enqueueFor('flaky-broken-0', brokenOrg), await enqueueFor('flaky-broken-1', brokenOrg)]
    const tries = new Map<string, number>()
    try {
      const queuedBefore = await one<{ n: number }>("SELECT COUNT(*) AS n FROM email_messages WHERE status = 'queued' AND id < ?", [failingId])
      assert.equal(Number(queuedBefore.n), 1, 'only the first case\'s broken row is older and queued')
      await email.drainOutbox({
        limit: 3,
        transportFor: () => ({
          sendMail: async (msg: { to?: unknown }) => {
            const to = String(msg.to)
            tries.set(to, (tries.get(to) ?? 0) + 1)
            if (to === failingTo) throw new Error('421 try again later')
            return { messageId: `<spec-${createId()}@test>` } as never
          },
        }),
      })
      assert.equal(tries.get(failingTo), 1)
      const row = await one<{ status: string; attempts: number }>('SELECT status, attempts FROM email_messages WHERE id = ?', [failingId])
      assert.deepEqual(row, { status: 'queued', attempts: 1 })
    } finally {
      if (savedMax === undefined) delete process.env.MAIL_MAX_ATTEMPTS
      else process.env.MAIL_MAX_ATTEMPTS = savedMax
      // Leave the later cases the queue they expect.
      await pool!.query('DELETE FROM email_messages WHERE id IN (?)', [[failingId, ...brokenIds]])
    }
  })

  it("an org whose stored password can't be decrypted waits, unbilled, and the others send", async () => {
    const lockedId = await enqueueFor('locked', lockedOrg)
    const goodId = await enqueueFor('good-2', goodOrg)
    const sent = new Map<string, string>()
    const result = await email.drainOutbox({ limit: 50, transportFor: stubTransport(sent) })
    assert.equal(result.configured, true)
    assert.equal(sent.has(`spec-mail-locked-${stamp}@example.test`), false)
    assert.equal(sent.get(`spec-mail-good-2-${stamp}@example.test`), 'org.smtp.test:2525')
    const locked = await one<{ status: string; attempts: number; locked_by: string | null }>(
      'SELECT status, attempts, locked_by FROM email_messages WHERE id = ?',
      [lockedId],
    )
    assert.deepEqual(locked, { status: 'queued', attempts: 0, locked_by: null })
    assert.equal((await one<{ status: string }>('SELECT status FROM email_messages WHERE id = ?', [goodId])).status, 'sent')
    // With the env settings incomplete, the check for "any mail can be sent" skips that row too.
    process.env.SMTP_HOST = ''
    try {
      assert.equal((await mailSettings.anyMailConfigComplete()).ok, true)
    } finally {
      process.env.SMTP_HOST = 'env.smtp.test'
    }
  })

  it('a broken org with more mail than the claim limit does not starve another org', async () => {
    // The broken org's rows are older (ULIDs sort by time), so they fill the first claim.
    for (let i = 0; i < 4; i++) await enqueueFor(`starve-${i}`, brokenOrg)
    const goodId = await enqueueFor('after-broken', goodOrg)
    const sent = new Map<string, string>()
    const result = await email.drainOutbox({ limit: 3, transportFor: stubTransport(sent) })
    assert.equal(sent.get(`spec-mail-after-broken-${stamp}@example.test`), 'org.smtp.test:2525')
    assert.equal((await one<{ status: string }>('SELECT status FROM email_messages WHERE id = ?', [goodId])).status, 'sent')
    assert.ok(result.requeued >= 3, `requeued ${result.requeued}`)
    const waiting = await one<{ n: number }>(
      "SELECT COUNT(*) AS n FROM email_messages WHERE org_id = ? AND status = 'queued' AND attempts = 0",
      [brokenOrg],
    )
    assert.equal(Number(waiting.n), 5)
  })

  it('settings with another host never inherit the env SMTP_USER and SMTP_PASS; the platform host does', async () => {
    process.env.SMTP_USER = 'env-user'
    process.env.SMTP_PASS = 'env-pass'
    try {
      const other = await mailSettings.loadMailConfigForOrg(goodOrg)
      assert.equal(other.host, 'org.smtp.test')
      assert.equal(other.auth, null)
      const sameHost = await mailSettings.loadMailConfigForOrg(sameHostOrg)
      assert.equal(sameHost.port, 2526)
      assert.deepEqual(sameHost.auth, { user: 'env-user', pass: 'env-pass' })
      const system = await mailSettings.loadMailConfigForOrg(null)
      assert.deepEqual(system.auth, { user: 'env-user', pass: 'env-pass' })
    } finally {
      restoreEnv('SMTP_USER', savedEnv.user)
      restoreEnv('SMTP_PASS', savedEnv.pass)
    }
  })

  it('a changed password of the same length gets a new transport', () => {
    const base = transport.loadMailConfig({ SMTP_HOST: 'cache.smtp.test', SMTP_PORT: '25', MAIL_FROM: 'c@example.test', SMTP_USER: 'u', SMTP_PASS: 'aaaa' })
    const changed = { ...base, auth: { user: 'u', pass: 'bbbb' } }
    const first = transport.getMailTransport(base)
    assert.equal(transport.getMailTransport({ ...base }), first)
    const second = transport.getMailTransport(changed)
    assert.notEqual(second, first)
    first.close()
    second.close()
  })
})
