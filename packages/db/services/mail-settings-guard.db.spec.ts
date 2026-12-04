/**
 * Only a Super Admin saves the mail server settings or sends a test email (BUG-286, any
 * Administrator could repoint the organisation's mail server and read a peer's reset email).
 * Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts).
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/mail-settings-guard.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createId } from '../src/utils/id'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

describe('mail settings need a Super Admin (BUG-286)', { skip }, () => {
  let svc: typeof import('./AdminMailSettingsService')
  const stamp = Date.now().toString(36)
  const orgId = createId()
  const superRoleId = createId()
  const adminRoleId = createId()
  const superAdminId = createId()
  const adminId = createId()
  const savedHost = process.env.SMTP_HOST

  async function one<T>(query: string, params: unknown[]): Promise<T | undefined> {
    const [rows] = await pool!.query(query, params)
    return (rows as T[])[0]
  }
  async function rejects(fn: () => Promise<unknown>, code: string, message: string) {
    await assert.rejects(fn, (err: unknown) => {
      const e = err as { code?: string; message?: string }
      return e.code === code && e.message === message
    })
  }
  const settingsRow = () =>
    one<{ host: string | null; port: number | null; enabled: number; updated_by: string | null }>(
      'SELECT host, port, enabled, updated_by FROM mail_settings WHERE org_id = ?',
      [orgId],
    )
  const auditCount = async () =>
    (await one<{ n: number }>(
      "SELECT COUNT(*) AS n FROM audit_log WHERE org_id = ? AND action = 'mail_settings.updated'",
      [orgId],
    ))!.n

  before(async () => {
    process.env.SMTP_HOST = process.env.SMTP_HOST || 'env.smtp.test'
    svc = await import('./AdminMailSettingsService')
    await pool!.query('INSERT INTO organisations (id, slug, name) VALUES (?, ?, ?)', [orgId, `spec-mail-guard-${stamp}`, 'Spec mail guard'])
    await pool!.query(
      "INSERT INTO role_definitions (id, org_id, name, is_project_level, is_built_in, permissions, level) VALUES (?, ?, 'Super Admin', 0, 1, '{}', 0), (?, ?, 'Administrator', 0, 1, '{}', 1)",
      [superRoleId, orgId, adminRoleId, orgId],
    )
    await pool!.query(
      "INSERT INTO users (id, org_id, email, name, role_definition_id, is_active) VALUES (?, ?, ?, 'Spec super', ?, 1), (?, ?, ?, 'Spec admin', ?, 1)",
      [superAdminId, orgId, `spec-mail-super-${stamp}@example.test`, superRoleId, adminId, orgId, `spec-mail-admin-${stamp}@example.test`, adminRoleId],
    )
  })

  after(async () => {
    if (savedHost === undefined) delete process.env.SMTP_HOST
    else process.env.SMTP_HOST = savedHost
    await pool!.query('DELETE FROM audit_log WHERE org_id = ?', [orgId])
    await pool!.query('DELETE FROM mail_settings WHERE org_id = ?', [orgId])
    await pool!.query('DELETE FROM users WHERE id IN (?, ?)', [superAdminId, adminId])
    await pool!.query('DELETE FROM role_definitions WHERE org_id = ?', [orgId])
    await pool!.query('DELETE FROM organisations WHERE id = ?', [orgId])
    await pool?.end()
  })

  it('refuses an Administrator saving the settings, and changes nothing', async () => {
    const before = await settingsRow()
    const auditBefore = await auditCount()
    await rejects(
      () => svc.updateAdminMailSettings({ actorId: adminId, patch: { host: 'smtp.invalid', port: 2525, enabled: true } }),
      'INSUFFICIENT_PERMISSIONS',
      'Only a Super Admin can change the mail server settings.',
    )
    assert.deepEqual(await settingsRow(), before)
    assert.equal(await auditCount(), auditBefore)
  })

  it('still lets an Administrator read the settings', async () => {
    const settings = await svc.getAdminMailSettings(adminId)
    assert.equal(typeof settings.enabled, 'boolean')
  })

  it("lets a Super Admin save, and audits the new values but never the password", async () => {
    const saved = await svc.updateAdminMailSettings({
      actorId: superAdminId,
      patch: { host: 'localhost', port: 1025, encryption: 'none', fromAddress: 'spec-from@example.test', enabled: true, password: 'spec-secret-value' },
    })
    assert.equal(saved.host, 'localhost')
    const row = await one<{ new_value: string | Record<string, unknown> }>(
      "SELECT new_value FROM audit_log WHERE org_id = ? AND action = 'mail_settings.updated' ORDER BY created_at DESC LIMIT 1",
      [orgId],
    )
    const newValue = typeof row!.new_value === 'string' ? JSON.parse(row!.new_value) : row!.new_value
    assert.equal(newValue.host, 'localhost')
    assert.equal(newValue.port, 1025)
    assert.equal(newValue.encryption, 'none')
    assert.equal(newValue.enabled, true)
    assert.equal(newValue.credentialChanged, true)
    assert.ok(!('password' in newValue) && !('passwordCiphertext' in newValue))
    assert.ok(!JSON.stringify(newValue).includes('spec-secret-value'))
  })

  it('refuses an Administrator a test send but not Verify connection', async () => {
    await rejects(
      () => svc.loadAdminMailConfigForTestSend(adminId),
      'INSUFFICIENT_PERMISSIONS',
      'Only a Super Admin can send a test email.',
    )
    const config = await svc.loadAdminMailConfig(adminId)
    assert.equal(config.host, 'localhost')
    const superConfig = await svc.loadAdminMailConfigForTestSend(superAdminId)
    assert.equal(superConfig.host, 'localhost')
  })
})
