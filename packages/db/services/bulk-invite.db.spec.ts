/**
 * Bulk invite from a spreadsheet (WI-111): validate mode answers every row's status and writes nothing; commit
 * creates the users, their project access and audit rows, carrying on past a refused row. With BUG-284 (a single
 * invite stores the email lowercased).
 * Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts).
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/bulk-invite.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import bcryptjs from 'bcryptjs'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createId } from '../src/utils/id'
import type { BulkInviteRow } from './UserBulkInviteService'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

describe('bulk invite users', { skip }, () => {
  let svc: typeof import('./UserBulkInviteService')
  let users: typeof import('./UserService')
  const stamp = Date.now().toString(36)
  const projectP = createId()
  const projectQ = createId()
  const keyP = `SPEC-BI-P-${stamp}`.toUpperCase()
  const keyQ = `SPEC-BI-Q-${stamp}`.toUpperCase()
  const limitedRoleId = createId() // Administrator level, without import.write
  const customRoleId = createId() // a custom role carrying import.write
  const ids = { admin: createId(), editor: createId(), limited: createId() }
  const role: Record<string, string> = {}
  const email = (tag: string) => `spec-bi-${tag}-${stamp}@example.test`
  const takenEmail = email('editor')

  async function one<T>(query: string, params: unknown[] = []): Promise<T | undefined> {
    const [rows] = await pool!.query(query, params)
    return (rows as T[])[0]
  }
  const counts = async () =>
    one<{ u: number; pr: number; al: number }>(
      'SELECT (SELECT COUNT(*) FROM users) u, (SELECT COUNT(*) FROM project_roles) pr, (SELECT COUNT(*) FROM audit_log) al',
    )
  const row = (index: number, tag: string, extra: Partial<BulkInviteRow> = {}): BulkInviteRow => ({
    index,
    email: email(tag),
    firstName: 'Spec',
    lastName: tag,
    ...extra,
  })
  const freshScope = async () => {
    const scope = await import('../src/rbac/request-scope')
    for (const id of Object.values(ids)) scope.invalidateRbac(id)
  }

  before(async () => {
    svc = await import('./UserBulkInviteService')
    users = await import('./UserService')
    const [rows] = await pool!.query('SELECT id, name FROM role_definitions WHERE org_id = ? AND is_built_in = 1', [SEED_ORG_ID])
    for (const r of rows as Array<{ id: string; name: string }>) role[r.name] = r.id
    const [adminRole] = (await pool!.query('SELECT permissions FROM role_definitions WHERE id = ?', [role.Administrator]))[0] as Array<{
      permissions: unknown
    }>
    const adminPermissions = typeof adminRole!.permissions === 'string' ? JSON.parse(adminRole!.permissions) : adminRole!.permissions
    await pool!.query(
      'INSERT INTO role_definitions (id, org_id, name, is_project_level, is_built_in, permissions, level) VALUES (?, ?, ?, 0, 0, ?, 1), (?, ?, ?, 0, 0, ?, 3)',
      [
        limitedRoleId,
        SEED_ORG_ID,
        `Spec limited admin ${stamp}`,
        JSON.stringify({ ...adminPermissions, 'import.write': false }),
        customRoleId,
        SEED_ORG_ID,
        `Spec importer ${stamp}`,
        JSON.stringify({ 'testCases.view': true, 'import.write': true }),
      ],
    )
    await pool!.query('INSERT INTO projects (id, org_id, slug, name) VALUES (?, ?, ?, ?), (?, ?, ?, ?)', [
      projectP,
      SEED_ORG_ID,
      keyP.toLowerCase(),
      `Spec P ${stamp}`,
      projectQ,
      SEED_ORG_ID,
      keyQ.toLowerCase(),
      `Spec Q ${stamp}`,
    ])
    const user = (id: string, tag: string, roleId: string) =>
      pool!.query('INSERT INTO users (id, org_id, email, name, role_definition_id, is_active) VALUES (?, ?, ?, ?, ?, 1)', [
        id,
        SEED_ORG_ID,
        email(tag),
        `Spec BI ${tag}`,
        roleId,
      ])
    await user(ids.admin, 'admin', role.Administrator!)
    await user(ids.editor, 'editor', role.Editor!)
    await user(ids.limited, 'limited', limitedRoleId)
  })

  after(async () => {
    const pattern = `spec-bi-%-${stamp}@example.test`
    await pool!.query('DELETE FROM email_messages WHERE to_address LIKE ?', [pattern])
    await pool!.query('DELETE FROM audit_log WHERE project_id IN (?)', [[projectP, projectQ]])
    await pool!.query('DELETE FROM project_roles WHERE project_id IN (?)', [[projectP, projectQ]])
    await pool!.query(
      "DELETE a FROM audit_log a JOIN users u ON u.id = a.entity_id WHERE a.entity_type = 'user' AND u.email LIKE ?",
      [pattern],
    )
    await pool!.query('DELETE FROM users WHERE email LIKE ?', [pattern])
    await pool!.query('DELETE FROM projects WHERE id IN (?)', [[projectP, projectQ]])
    await pool!.query('DELETE FROM role_definitions WHERE id IN (?)', [[limitedRoleId, customRoleId]])
    await pool?.end()
  })

  it('refuses a non-admin before any row, and creates nobody', async () => {
    await freshScope()
    const before = await counts()
    await assert.rejects(
      () => svc.bulkInviteUsers({ actorId: ids.editor, validateOnly: false, silentInvite: true, rows: [row(1, 'by-editor')] }),
      (err: Error & { code?: string }) => err.code === 'INSUFFICIENT_PERMISSIONS',
    )
    assert.deepEqual(await counts(), before)
  })

  it('validate mode answers every row and writes nothing', async () => {
    await freshScope()
    const [active] = await pool!.query("SELECT slug FROM projects WHERE org_id = ? AND status = 'active'", [SEED_ORG_ID])
    const everyKey = (active as Array<{ slug: string }>).map((p) => p.slug.toUpperCase()).sort((a, b) => a.localeCompare(b))
    const before = await counts()
    const result = await svc.bulkInviteUsers({
      actorId: ids.admin,
      validateOnly: true,
      silentInvite: false,
      rows: [
        row(2, 'ok', { email: `  Spec-BI-OK-${stamp}@Example.TEST `, role: 'editor', projects: [keyP.toLowerCase(), keyQ] }),
        row(3, 'bad', { email: 'not-an-email' }),
        row(4, 'noname', { lastName: '  ' }),
        row(5, 'dup'),
        row(6, 'dup', { firstName: 'Again' }),
        row(7, 'taken', { email: takenEmail.toUpperCase() }),
        row(8, 'nobody', { role: 'Nobody' }),
        row(9, 'super', { role: 'Super Admin' }),
        row(10, 'nope', { projects: ['NOPE', keyP, 'ALSO-NOPE'] }),
        row(11, 'star', { projects: ['*'] }),
        row(12, 'admin-keys', { role: 'Administrator', projects: [keyP] }),
        row(13, 'blank-role', { role: '' }),
      ],
    })
    assert.equal(result.mode, 'validate')
    assert.deepEqual(await counts(), before, 'validate wrote nothing')
    const byIndex = new Map(result.items.map((item) => [item.index, item]))
    assert.deepEqual(result.items.map((i) => i.index), [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13], 'request order')
    const ok = byIndex.get(2)!
    assert.equal(ok.status, 'ok')
    assert.equal(ok.email, `spec-bi-ok-${stamp}@example.test`, 'trimmed and lowercased')
    assert.equal(ok.roleName, 'Editor')
    assert.deepEqual(ok.projectKeys, [keyP, keyQ])
    const code = (index: number) => byIndex.get(index)?.code
    assert.equal(code(3), 'INVALID_EMAIL')
    assert.equal(code(4), 'MISSING_NAME')
    assert.equal(byIndex.get(5)!.status, 'ok', 'the first row with the address stays ok')
    assert.equal(code(6), 'DUPLICATE_IN_FILE')
    assert.equal(code(7), 'EMAIL_TAKEN')
    assert.equal(byIndex.get(7)!.message, "This email can't be used. It may already belong to a Testlane account.")
    assert.equal(code(8), 'ROLE_NOT_FOUND')
    assert.equal(code(9), 'ROLE_ABOVE_ACTOR')
    assert.equal(code(10), 'PROJECT_NOT_FOUND')
    assert.match(byIndex.get(10)!.message!, /NOPE, ALSO-NOPE/)
    assert.equal(byIndex.get(11)!.status, 'ok')
    assert.deepEqual(byIndex.get(11)!.projectKeys, everyKey, '* is every active project in the org')
    assert.equal(byIndex.get(12)!.status, 'ok')
    assert.deepEqual(byIndex.get(12)!.projectKeys, [])
    assert.equal(byIndex.get(12)!.projectsIgnored, true)
    assert.equal(byIndex.get(13)!.roleName, 'Editor', 'a blank role is Editor')
    assert.deepEqual(
      { total: result.total, ok: result.ok, created: result.created, errors: result.errors },
      { total: 12, ok: 5, created: 0, errors: 7 },
    )
  })

  it('validate mode: a role carrying a permission you lack, and a non-SSO address while SSO is on', async () => {
    await freshScope()
    const saved = { cas: process.env.CAS_ENABLED, domains: process.env.SSO_DOMAINS }
    const result = await svc.bulkInviteUsers({
      actorId: ids.limited,
      validateOnly: true,
      silentInvite: false,
      rows: [row(2, 'custom', { role: `Spec importer ${stamp}` })],
    })
    assert.equal(result.items[0]!.code, 'ROLE_ABOVE_ACTOR', 'the single invite answers ROLE_ABOVE_ACTOR for this too')
    assert.equal(result.items[0]!.message, "Cannot grant permissions you don't hold.")
    try {
      process.env.CAS_ENABLED = '1'
      process.env.SSO_DOMAINS = JSON.stringify(['example.com'])
      const sso = await svc.bulkInviteUsers({
        actorId: ids.admin,
        validateOnly: true,
        silentInvite: false,
        rows: [row(2, 'gmail', { email: `spec-bi-gmail-${stamp}@gmail.com` }), row(3, 'tp', { email: `spec-bi-tp-${stamp}@example.com` })],
      })
      assert.equal(sso.items[0]!.code, 'NON_SSO_EMAIL_WHILE_SSO_ENFORCED')
      assert.equal(sso.items[1]!.status, 'ok')
    } finally {
      if (saved.cas === undefined) delete process.env.CAS_ENABLED
      else process.env.CAS_ENABLED = saved.cas
      if (saved.domains === undefined) delete process.env.SSO_DOMAINS
      else process.env.SSO_DOMAINS = saved.domains
    }
  })

  it('commit creates the users, their project access and audit rows, and carries on past a taken email', async () => {
    await freshScope()
    const result = await svc.bulkInviteUsers({
      actorId: ids.admin,
      validateOnly: false,
      silentInvite: false,
      rows: [
        row(2, 'c1', { email: `Spec-BI-C1-${stamp}@Example.test`, projects: [keyP, keyQ.toLowerCase()] }),
        row(3, 'taken', { email: takenEmail }),
        row(4, 'c3', { role: 'Viewer', projects: ['NOPE', keyP] }),
      ],
    })
    assert.equal(result.mode, 'commit')
    assert.deepEqual({ created: result.created, errors: result.errors }, { created: 2, errors: 1 })
    const [c1, taken, c3] = result.items
    assert.equal(taken!.status, 'error')
    assert.equal(taken!.code, 'EMAIL_TAKEN')
    assert.equal(c1!.status, 'created')
    assert.equal(c1!.inviteEmail, 'queued')
    assert.equal(c1!.temporaryPassword, undefined, 'no password when the invite email was queued')
    assert.deepEqual(c1!.projectKeys, [keyP, keyQ])
    const stored = await one<{ id: string; email: string; role_definition_id: string }>(
      'SELECT id, email, role_definition_id FROM users WHERE id = ?',
      [c1!.id],
    )
    assert.equal(stored!.email, email('c1'), 'stored lowercased')
    const [grants] = await pool!.query('SELECT project_id, role_definition_id FROM project_roles WHERE user_id = ? ORDER BY project_id', [c1!.id])
    assert.deepEqual(
      (grants as Array<{ project_id: string; role_definition_id: string }>).map((g) => g.role_definition_id),
      [role.Editor, role.Editor],
      'the org role is the project role',
    )
    const audit = await one<{ actor_id: string; metadata: unknown }>(
      "SELECT actor_id, metadata FROM audit_log WHERE entity_type = 'user' AND entity_id = ? AND action = 'user.invited'",
      [c1!.id],
    )
    const metadata = typeof audit!.metadata === 'string' ? JSON.parse(audit!.metadata) : audit!.metadata
    assert.equal(audit!.actor_id, ids.admin)
    assert.equal((metadata as { bulkInvite?: boolean }).bulkInvite, true)
    const mail = await one<{ n: number }>("SELECT COUNT(*) n FROM email_messages WHERE to_address = ?", [email('c1')])
    assert.equal(mail!.n, 1, 'the invite email is queued')
    assert.equal(c3!.status, 'created', 'an unknown project key leaves the row created')
    assert.deepEqual(c3!.projectKeys, [keyP])
    assert.deepEqual(c3!.projectErrors?.map((e) => [e.key, e.code]), [['NOPE', 'PROJECT_NOT_FOUND']])
  })

  it('commit with silent invite returns a working one-time password and sends no email', async () => {
    await freshScope()
    const result = await svc.bulkInviteUsers({
      actorId: ids.admin,
      validateOnly: false,
      silentInvite: true,
      rows: [row(2, 'silent')],
    })
    const [item] = result.items
    assert.equal(item!.status, 'created')
    assert.equal(item!.inviteEmail, 'not_sent')
    assert.ok(item!.temporaryPassword, 'password returned')
    const stored = await one<{ password_hash: string }>('SELECT password_hash FROM users WHERE id = ?', [item!.id])
    assert.equal(await bcryptjs.compare(item!.temporaryPassword!, stored!.password_hash), true, 'the async hash verifies')
    const mail = await one<{ n: number }>('SELECT COUNT(*) n FROM email_messages WHERE to_address = ?', [email('silent')])
    assert.equal(mail!.n, 0)
    const audit = await one<{ metadata: unknown }>(
      "SELECT metadata FROM audit_log WHERE entity_type = 'user' AND entity_id = ? AND action = 'user.invited'",
      [item!.id],
    )
    const metadata = (typeof audit!.metadata === 'string' ? JSON.parse(audit!.metadata) : audit!.metadata) as Record<string, unknown>
    assert.equal(metadata.silentInvite, true)
    assert.equal(metadata.bulkInvite, true)
  })

  it('BUG-284: a single invite stores, audits and mails the email lowercased', async () => {
    await freshScope()
    const result = await users.createUser({
      actorId: ids.admin,
      email: `  Spec-BI-Mixed-${stamp}@Example.TEST`,
      name: 'Spec mixed',
      roleDefinitionId: role.Viewer!,
    })
    assert.equal(result.user.email, email('mixed'))
    const audit = await one<{ new_value: unknown; metadata: unknown }>(
      "SELECT new_value, metadata FROM audit_log WHERE entity_type = 'user' AND entity_id = ? AND action = 'user.invited'",
      [result.user.id],
    )
    const newValue = (typeof audit!.new_value === 'string' ? JSON.parse(audit!.new_value) : audit!.new_value) as { email: string }
    assert.equal(newValue.email, email('mixed'))
    const metadata = (typeof audit!.metadata === 'string' ? JSON.parse(audit!.metadata) : audit!.metadata) as Record<string, unknown>
    assert.equal(metadata.bulkInvite, undefined, 'a single invite is not marked bulk')
    const mail = await one<{ n: number }>('SELECT COUNT(*) n FROM email_messages WHERE to_address = ?', [email('mixed')])
    assert.equal(mail!.n, 1)
  })
})
