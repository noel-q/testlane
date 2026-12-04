/**
 * WI-119: a user's own profile photo against the database and the lane's S3 bucket (MinIO).
 * Upload, replace (the old object is deleted), remove (column null, object gone), the type and
 * size refusals, who may read it (same org, Super Admin; another org gets 404), the audit rows,
 * and `avatarUrl` on the three reads. Writes data and objects, so it runs only on a disposable
 * database with its S3 bucket (src/testing/disposable-db.ts).
 * Run from packages/db: pnpm test:user-avatar-db
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createId } from '../src/utils/id'

const disposable = skipUnlessDisposable()
const skip = disposable || (!process.env.S3_ATTACHMENTS_BUCKET ? 'S3_ATTACHMENTS_BUCKET is unset' : false)
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

after(async () => {
  await pool?.end()
})

const SEED_VIEWER_ROLE = '01SEED00000000000000000706'
const SEED_ADMIN_ROLE = '01SEED00000000000000000701'

/** A tiny but real header for each type; the service only reads the first bytes. */
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46])
const WEBP = new Uint8Array([...'RIFF'].map((c) => c.charCodeAt(0)).concat([4, 0, 0, 0], [...'WEBPVP8 '].map((c) => c.charCodeAt(0))))

describe('profile photos (WI-119)', { skip }, () => {
  let svc: typeof import('./UserAvatarService')
  let s3: typeof import('../src/storage/s3-client')
  const stamp = Date.now().toString(36)
  const ownerId = createId()
  const colleagueId = createId()
  const adminId = createId()
  const otherOrgId = createId()
  const otherViewerRoleId = createId()
  const otherSuperRoleId = createId()
  const outsiderId = createId()
  const outsideSuperAdminId = createId()
  const projectId = createId()

  async function avatarKey(userId: string): Promise<string | null> {
    const [rows] = await pool!.query('SELECT avatar_key AS k FROM users WHERE id = ?', [userId])
    return (rows as Array<{ k: string | null }>)[0]!.k
  }
  async function objectsOf(userId: string, orgId = SEED_ORG_ID): Promise<string[]> {
    return (await s3.listObjects(`org/${orgId}/user/${userId}/avatar/`)).map((o) => o.key)
  }
  async function rejects(fn: () => Promise<unknown>, code: string) {
    await assert.rejects(fn, (err: unknown) => (err as { code?: string }).code === code)
  }
  const user = (id: string, orgId: string, role: string, name: string) =>
    pool!.query('INSERT INTO users (id, org_id, email, name, role_definition_id, is_active) VALUES (?, ?, ?, ?, ?, 1)', [
      id,
      orgId,
      `spec-avatar-${name.toLowerCase().replace(/\W+/g, '-')}-${stamp}@example.test`,
      `Spec ${name} ${stamp}`,
      role,
    ])

  before(async () => {
    svc = await import('./UserAvatarService')
    s3 = await import('../src/storage/s3-client')
    await user(ownerId, SEED_ORG_ID, SEED_VIEWER_ROLE, 'Owner')
    await user(colleagueId, SEED_ORG_ID, SEED_VIEWER_ROLE, 'Colleague')
    await user(adminId, SEED_ORG_ID, SEED_ADMIN_ROLE, 'Admin')
    await pool!.query('INSERT INTO organisations (id, slug, name) VALUES (?, ?, ?)', [otherOrgId, `spec-avatar-org-${stamp}`, 'Spec avatar org'])
    await pool!.query(
      "INSERT INTO role_definitions (id, org_id, name, is_project_level, is_built_in, permissions, level) VALUES (?, ?, 'Viewer', 0, 0, '{}', 6), (?, ?, 'Super Admin', 0, 0, '{}', 0)",
      [otherViewerRoleId, otherOrgId, otherSuperRoleId, otherOrgId],
    )
    await user(outsiderId, otherOrgId, otherViewerRoleId, 'Outsider')
    await user(outsideSuperAdminId, otherOrgId, otherSuperRoleId, 'Super')
    await pool!.query("INSERT INTO projects (id, org_id, slug, name, status, created_by) VALUES (?, ?, ?, 'Spec avatar', 'active', ?)", [
      projectId,
      SEED_ORG_ID,
      `spec-avatar-${stamp}`,
      adminId,
    ])
    await pool!.query('INSERT INTO project_roles (id, project_id, user_id, role_definition_id) VALUES (?, ?, ?, ?), (?, ?, ?, ?)', [
      createId(),
      projectId,
      ownerId,
      SEED_VIEWER_ROLE,
      createId(),
      projectId,
      adminId,
      SEED_ADMIN_ROLE,
    ])
  })

  after(async () => {
    for (const [id, org] of [[ownerId, SEED_ORG_ID], [colleagueId, SEED_ORG_ID]] as const) {
      for (const key of await objectsOf(id, org)) await s3.deleteObject(key).catch(() => {})
    }
    const ids = [ownerId, colleagueId, adminId, outsiderId, outsideSuperAdminId]
    await pool!.query('DELETE FROM audit_log WHERE entity_id IN (?) OR project_id = ?', [ids, projectId])
    await pool!.query('DELETE FROM project_roles WHERE project_id = ?', [projectId])
    await pool!.query('DELETE FROM projects WHERE id = ?', [projectId])
    await pool!.query('DELETE FROM users WHERE id IN (?)', [ids])
    await pool!.query('DELETE FROM role_definitions WHERE org_id = ?', [otherOrgId])
    await pool!.query('DELETE FROM organisations WHERE id = ?', [otherOrgId])
  })

  it('an upload stores one object under the owner, sets the column and answers the read route', async () => {
    const { avatarUrl } = await svc.setOwnAvatar({ actorId: ownerId, bytes: JPEG })
    const key = await avatarKey(ownerId)
    assert.ok(key?.startsWith(`org/${SEED_ORG_ID}/user/${ownerId}/avatar/`), key ?? 'null')
    assert.equal(avatarUrl, `/api/users/${ownerId}/avatar?v=${key!.split('/').pop()}`)
    assert.ok(!avatarUrl.includes('org/'), 'the key never leaves the service')
    assert.deepEqual(await objectsOf(ownerId), [key])
    assert.equal((await s3.headObject(key!)).contentType, 'image/jpeg')
  })

  it('a replacement answers a new URL and deletes the first object; PNG and WebP keep their type', async () => {
    const first = await avatarKey(ownerId)
    const { avatarUrl } = await svc.setOwnAvatar({ actorId: ownerId, bytes: PNG })
    const second = await avatarKey(ownerId)
    assert.notEqual(second, first)
    assert.ok(avatarUrl.endsWith(second!.split('/').pop()!))
    assert.deepEqual(await objectsOf(ownerId), [second])
    assert.equal((await s3.headObject(second!)).contentType, 'image/png')
    await svc.setOwnAvatar({ actorId: ownerId, bytes: WEBP })
    const third = await avatarKey(ownerId)
    assert.deepEqual(await objectsOf(ownerId), [third])
    assert.equal((await s3.headObject(third!)).contentType, 'image/webp')
  })

  it('two uploads at once leave exactly one object, the one the column names', async () => {
    await Promise.all([
      svc.setOwnAvatar({ actorId: ownerId, bytes: JPEG }),
      svc.setOwnAvatar({ actorId: ownerId, bytes: PNG }),
    ])
    assert.deepEqual(await objectsOf(ownerId), [await avatarKey(ownerId)])
  })

  it('refuses SVG, GIF and text with 415 AVATAR_UNSUPPORTED_TYPE and over 2 MB with AVATAR_TOO_LARGE, storing nothing', async () => {
    const before = await avatarKey(ownerId)
    const encode = (text: string) => new TextEncoder().encode(text)
    for (const bytes of [encode('<svg xmlns="http://www.w3.org/2000/svg"/>'), encode('GIF89a....'), encode('not a png at all')]) {
      await rejects(() => svc.setOwnAvatar({ actorId: ownerId, bytes }), 'AVATAR_UNSUPPORTED_TYPE')
    }
    const big = new Uint8Array(svc.AVATAR_MAX_BYTES + 1)
    big.set(JPEG)
    await rejects(() => svc.setOwnAvatar({ actorId: ownerId, bytes: big }), 'AVATAR_TOO_LARGE')
    assert.equal(await avatarKey(ownerId), before)
    assert.deepEqual(await objectsOf(ownerId), [before])
  })

  it('the owner, a colleague and a Super Admin of another org get a pre-signed GET; another org gets 404', async () => {
    const key = (await avatarKey(ownerId))!
    for (const actorId of [ownerId, colleagueId, outsideSuperAdminId]) {
      const { url } = await svc.getAvatarRedirect({ actorId, userId: ownerId })
      const parsed = new URL(url)
      assert.ok(parsed.pathname.endsWith(key), 'signed for the stored key')
      assert.ok(parsed.searchParams.get('response-content-disposition')?.startsWith('inline;'))
      const res = await fetch(url)
      assert.equal(res.status, 200)
      assert.equal((await res.arrayBuffer()).byteLength > 0, true)
    }
    await rejects(() => svc.getAvatarRedirect({ actorId: outsiderId, userId: ownerId }), 'USER_NOT_FOUND')
    await rejects(() => svc.getAvatarRedirect({ actorId: colleagueId, userId: createId() }), 'USER_NOT_FOUND')
  })

  it('a user without a photo answers AVATAR_NOT_FOUND', async () => {
    await rejects(() => svc.getAvatarRedirect({ actorId: ownerId, userId: colleagueId }), 'AVATAR_NOT_FOUND')
  })

  it('the three reads carry avatarUrl, never the key', async () => {
    const users = await import('./UserService')
    const projects = await import('./ProjectService')
    const key = (await avatarKey(ownerId))!
    const expected = `/api/users/${ownerId}/avatar?v=${key.split('/').pop()}`
    assert.equal((await users.getUserProfile(ownerId))!.avatarUrl, expected)
    const listed = (await users.listUsers(adminId)).find((u) => u.id === ownerId)!
    assert.equal(listed.avatarUrl, expected)
    assert.equal((listed as unknown as Record<string, unknown>).avatarKey, undefined)
    assert.equal((await users.listUsers(adminId)).find((u) => u.id === colleagueId)!.avatarUrl, null)
    assert.equal((await users.getUserSummary(ownerId)).avatarUrl, expected)
    const members = await projects.listProjectMembersForManagement({ actorId: adminId, projectId })
    const member = members.members.find((m) => m.id === ownerId)!
    assert.equal(member.avatarUrl, expected)
    assert.equal((member as unknown as Record<string, unknown>).avatarKey, undefined)
  })

  it('remove clears the column and deletes the object; removing again writes nothing', async () => {
    assert.deepEqual(await svc.removeOwnAvatar({ actorId: ownerId }), { avatarUrl: null })
    assert.equal(await avatarKey(ownerId), null)
    assert.deepEqual(await objectsOf(ownerId), [])
    const [rowsBefore] = await pool!.query("SELECT COUNT(*) AS n FROM audit_log WHERE entity_id = ? AND action = 'user.avatar_changed'", [ownerId])
    await svc.removeOwnAvatar({ actorId: ownerId })
    const [rowsAfter] = await pool!.query("SELECT COUNT(*) AS n FROM audit_log WHERE entity_id = ? AND action = 'user.avatar_changed'", [ownerId])
    assert.equal((rowsAfter as Array<{ n: number }>)[0]!.n, (rowsBefore as Array<{ n: number }>)[0]!.n)
  })

  it('audits each change as user.avatar_changed by the user, with only whether there was a photo', async () => {
    const [rows] = await pool!.query(
      "SELECT actor_id, org_id, old_value, new_value, metadata FROM audit_log WHERE entity_type = 'user' AND entity_id = ? AND action = 'user.avatar_changed' ORDER BY created_at, id",
      [ownerId],
    )
    const list = rows as Array<{ actor_id: string; org_id: string; old_value: unknown; new_value: unknown; metadata: unknown }>
    // JPEG, PNG, WebP, the two at once, then the removal.
    assert.equal(list.length, 6)
    const parse = (v: unknown) => (typeof v === 'string' ? JSON.parse(v) : v)
    for (const row of list) {
      assert.equal(row.actor_id, ownerId)
      assert.equal(row.org_id, SEED_ORG_ID)
      assert.deepEqual(parse(row.metadata), { selfService: true })
      assert.ok(!JSON.stringify(row).includes('avatar/'), 'no key in the audit row')
    }
    assert.deepEqual([parse(list[0]!.old_value), parse(list[0]!.new_value)], [{ hasPhoto: false }, { hasPhoto: true }])
    assert.deepEqual([parse(list[5]!.old_value), parse(list[5]!.new_value)], [{ hasPhoto: true }, { hasPhoto: false }])
  })

  it('with storage not configured, an upload answers ATTACHMENT_STORAGE_NOT_CONFIGURED and stores nothing', async () => {
    const saved = process.env.S3_ATTACHMENTS_BUCKET
    process.env.S3_ATTACHMENTS_BUCKET = ''
    try {
      await rejects(() => svc.setOwnAvatar({ actorId: colleagueId, bytes: JPEG }), 'ATTACHMENT_STORAGE_NOT_CONFIGURED')
    } finally {
      process.env.S3_ATTACHMENTS_BUCKET = saved
    }
    assert.equal(await avatarKey(colleagueId), null)
  })

  it('a deactivated user cannot change a photo', async () => {
    await pool!.query('UPDATE users SET is_active = 0 WHERE id = ?', [colleagueId])
    try {
      await rejects(() => svc.setOwnAvatar({ actorId: colleagueId, bytes: JPEG }), 'USER_NOT_FOUND')
    } finally {
      await pool!.query('UPDATE users SET is_active = 1 WHERE id = ?', [colleagueId])
    }
    assert.deepEqual(await objectsOf(colleagueId), [])
  })
})
