/**
 * WI-188 (API keys carry an access level, read, write or run results, and can be limited to projects), task-01:
 * both create functions store the access level and the project list, validate each project against the key's
 * user (D5), list and audit both. Enforcement is task-02.
 * Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts).
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/api-key-scopes.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createId } from '../src/utils/id'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

describe('API key access and projects (WI-188)', { skip }, () => {
  let svc: typeof import('./AdminSettingsService')
  const stamp = Date.now().toString(36)
  const editorRole = '01SEED00000000000000000703'
  const editorId = createId()
  const [p1, p2, p3, archived, gone] = [createId(), createId(), createId(), createId(), createId()]
  const otherOrg = createId()
  const otherProject = createId()
  const keys: string[] = []

  async function rejects(fn: () => Promise<unknown>, code: string) {
    await assert.rejects(fn, (err: unknown) => (err as { code?: string }).code === code)
  }
  const auditOf = async (keyId: string) => {
    const [rows] = await pool!.query("SELECT new_value FROM audit_log WHERE entity_id = ? AND action = 'api_key.created'", [keyId])
    const raw = (rows as Array<{ new_value: unknown }>)[0]?.new_value
    return (typeof raw === 'string' ? JSON.parse(raw) : raw) as Record<string, unknown>
  }

  before(async () => {
    svc = await import('./AdminSettingsService')
    await pool!.query('INSERT INTO organisations (id, slug, name) VALUES (?, ?, ?)', [otherOrg, `spec-aks-${stamp}`, `Spec AKS ${stamp}`])
    const project = (id: string, org: string, slug: string, status = 'active') =>
      pool!.query("INSERT INTO projects (id, org_id, slug, name, status, created_by) VALUES (?, ?, ?, ?, ?, ?)", [id, org, slug, slug, status, SEED_ADMIN_ID])
    await project(p1, SEED_ORG_ID, `spec-aks-1-${stamp}`)
    await project(p2, SEED_ORG_ID, `spec-aks-2-${stamp}`)
    await project(p3, SEED_ORG_ID, `spec-aks-3-${stamp}`)
    await project(gone, SEED_ORG_ID, `spec-aks-gone-${stamp}`)
    await project(archived, SEED_ORG_ID, `spec-aks-arch-${stamp}`, 'archived')
    await project(otherProject, otherOrg, `spec-aks-other-${stamp}`)
    await pool!.query(
      "INSERT INTO users (id, org_id, email, name, role_definition_id, is_active) VALUES (?, ?, ?, 'Spec AKS Editor', ?, 1)",
      [editorId, SEED_ORG_ID, `spec-aks-editor-${stamp}@example.test`, editorRole],
    )
    for (const p of [p1, p2, gone, archived]) {
      await pool!.query('INSERT INTO project_roles (id, project_id, user_id, role_definition_id) VALUES (?, ?, ?, ?)', [createId(), p, editorId, editorRole])
    }
  })

  after(async () => {
    await pool!.query('UPDATE users SET active_org_id = NULL WHERE id = ?', [SEED_ADMIN_ID])
    if (keys.length) {
      await pool!.query('DELETE FROM audit_log WHERE entity_id IN (?)', [keys])
      await pool!.query('DELETE FROM api_keys WHERE id IN (?)', [keys])
    }
    await pool!.query('DELETE FROM project_roles WHERE user_id = ?', [editorId])
    await pool!.query('DELETE FROM users WHERE id = ?', [editorId])
    await pool!.query('DELETE FROM projects WHERE id IN (?)', [[p1, p2, p3, archived, gone, otherProject]])
    await pool!.query('DELETE FROM organisations WHERE id = ?', [otherOrg])
    await pool?.end()
  })

  it('a key made with no access or projects is write, all projects (keys made before WI-188 read the same)', async () => {
    const key = await svc.createApiKey({ actorId: SEED_ADMIN_ID, name: `spec aks plain ${stamp}`, userId: SEED_ADMIN_ID })
    keys.push(key.id)
    assert.equal(key.access, 'write')
    assert.equal(key.projectIds, null)
    const [rows] = await pool!.query('SELECT access, project_limited FROM api_keys WHERE id = ?', [key.id])
    assert.deepEqual((rows as Array<{ access: string; project_limited: number }>)[0], { access: 'write', project_limited: 0 })
    const audit = await auditOf(key.id)
    assert.equal(audit.access, 'write')
    assert.equal(audit.projectIds, null)
  })

  it('a read key limited to two projects the user reaches lists both, in the create answer, the list and the audit row', async () => {
    const key = await svc.createApiKey({ actorId: SEED_ADMIN_ID, name: `spec aks read ${stamp}`, userId: editorId, access: 'read', projectIds: [p1, p2] })
    keys.push(key.id)
    assert.equal(key.access, 'read')
    assert.deepEqual([...key.projectIds!].sort(), [p1, p2].sort())
    const listed = (await svc.listApiKeys(SEED_ADMIN_ID)).find((k) => k.id === key.id)
    assert.equal(listed?.access, 'read')
    assert.deepEqual([...listed!.projectIds!].sort(), [p1, p2].sort())
    const audit = await auditOf(key.id)
    assert.equal(audit.access, 'read')
    assert.deepEqual([...(audit.projectIds as string[])].sort(), [p1, p2].sort())
  })

  it("refuses a project of another org, an archived project and one the key's user isn't a member of", async () => {
    for (const bad of [otherProject, archived, p3]) {
      await rejects(
        () => svc.createApiKey({ actorId: SEED_ADMIN_ID, name: `spec aks bad ${stamp}`, userId: editorId, projectIds: [p1, bad] }),
        'API_KEY_PROJECT_NOT_ACCESSIBLE',
      )
    }
    const [rows] = await pool!.query('SELECT COUNT(*) AS n FROM api_keys WHERE name = ?', [`spec aks bad ${stamp}`])
    assert.equal(Number((rows as Array<{ n: number }>)[0].n), 0, 'nothing was written')
  })

  it("validates against the key's user, not the admin minting it", async () => {
    // The Super Admin reaches p3 (org admin), the Editor doesn't.
    await rejects(
      () => svc.createApiKey({ actorId: SEED_ADMIN_ID, name: `spec aks user ${stamp}`, userId: editorId, projectIds: [p3] }),
      'API_KEY_PROJECT_NOT_ACCESSIBLE',
    )
    const own = await svc.createApiKey({ actorId: SEED_ADMIN_ID, name: `spec aks admin-self ${stamp}`, userId: SEED_ADMIN_ID, projectIds: [p3] })
    keys.push(own.id)
    assert.deepEqual(own.projectIds, [p3])
  })

  it('51 projects, a duplicate, or an unknown access level is a validation error', async () => {
    const many = Array.from({ length: 51 }, () => createId())
    await rejects(() => svc.createApiKey({ actorId: SEED_ADMIN_ID, name: 'x', userId: SEED_ADMIN_ID, projectIds: many }), 'VALIDATION_ERROR')
    await rejects(() => svc.createApiKey({ actorId: SEED_ADMIN_ID, name: 'x', userId: SEED_ADMIN_ID, projectIds: [p1, p1] }), 'VALIDATION_ERROR')
    await rejects(() => svc.createApiKey({ actorId: SEED_ADMIN_ID, name: 'x', userId: SEED_ADMIN_ID, projectIds: [] }), 'VALIDATION_ERROR')
    await rejects(
      () => svc.createApiKey({ actorId: SEED_ADMIN_ID, name: 'x', userId: SEED_ADMIN_ID, access: 'admin' as never }),
      'VALIDATION_ERROR',
    )
  })

  it('an own key takes access and projects too, checked in the home org even while a Super Admin is switched', async () => {
    await pool!.query('UPDATE users SET active_org_id = ? WHERE id = ?', [otherOrg, SEED_ADMIN_ID])
    try {
      await rejects(
        () => svc.createOwnApiKey({ actorId: SEED_ADMIN_ID, name: `spec aks own-other ${stamp}`, projectIds: [otherProject] }),
        'API_KEY_PROJECT_NOT_ACCESSIBLE',
      )
      const own = await svc.createOwnApiKey({ actorId: SEED_ADMIN_ID, name: `spec aks own ${stamp}`, access: 'results', projectIds: [p1] })
      keys.push(own.id)
      assert.equal(own.access, 'results')
      assert.deepEqual(own.projectIds, [p1])
      const listed = (await svc.listOwnApiKeys(SEED_ADMIN_ID)).find((k) => k.id === own.id)
      assert.equal(listed?.access, 'results')
      assert.deepEqual(listed?.projectIds, [p1])
    } finally {
      await pool!.query('UPDATE users SET active_org_id = NULL WHERE id = ?', [SEED_ADMIN_ID])
    }
  })

  it('deleting a project drops it from the key; a key whose every project is gone stays limited', async () => {
    const key = await svc.createApiKey({ actorId: SEED_ADMIN_ID, name: `spec aks gone ${stamp}`, userId: editorId, projectIds: [gone] })
    keys.push(key.id)
    assert.deepEqual(key.projectIds, [gone])
    await pool!.query('DELETE FROM project_roles WHERE project_id = ?', [gone])
    await pool!.query('DELETE FROM projects WHERE id = ?', [gone])
    const listed = (await svc.listApiKeys(SEED_ADMIN_ID)).find((k) => k.id === key.id)
    assert.deepEqual(listed?.projectIds, [], 'limited to nothing, never null (all projects)')
    const [rows] = await pool!.query('SELECT project_limited FROM api_keys WHERE id = ?', [key.id])
    assert.equal((rows as Array<{ project_limited: number }>)[0].project_limited, 1)
  })

  it('revoking keeps access and projects in the answer', async () => {
    const key = await svc.createApiKey({ actorId: SEED_ADMIN_ID, name: `spec aks revoke ${stamp}`, userId: editorId, access: 'read', projectIds: [p2] })
    keys.push(key.id)
    const revoked = await svc.revokeApiKey({ actorId: SEED_ADMIN_ID, keyId: key.id })
    assert.equal(revoked.status, 'revoked')
    assert.equal(revoked.access, 'read')
    assert.deepEqual(revoked.projectIds, [p2])
  })
})
