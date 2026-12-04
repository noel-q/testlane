/**
 * WI-140: who may start a project delete. Delete projects (`projects.delete`) on the org role decides, and only
 * Super Admin and Administrator roles can hold it: with ALLOW_PROJECT_DELETE on, an Administrator and a Super Admin
 * start one; an Administrator whose role has the key off, a Project Administrator and a custom role (even one storing
 * the key on) get 403; with the flag off everyone gets PROJECT_DELETE_DISABLED. Saving a custom role with the key on
 * is refused with PROJECT_DELETE_ADMIN_ONLY. Each started delete runs its job to the end, so nothing is left behind.
 * Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts).
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/project-delete-permission.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createId } from '../src/utils/id'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

after(async () => {
  await pool?.end()
})

describe('project delete permission (WI-140)', { skip }, () => {
  let svc: typeof import('./ProjectDeleteService')
  let roles: typeof import('./AdminSettingsService')
  const stamp = Date.now().toString(36)
  const ids = { admin: createId(), pa: createId(), custom: createId() }
  const role: Record<string, string> = {}
  let customRoleId = ''
  const flagBefore = process.env.ALLOW_PROJECT_DELETE

  before(async () => {
    svc = await import('./ProjectDeleteService')
    roles = await import('./AdminSettingsService')
    const [rows] = (await pool!.query('SELECT id, name FROM role_definitions WHERE org_id = ? AND is_built_in = 1', [
      SEED_ORG_ID,
    ])) as unknown as [Array<{ id: string; name: string }>]
    for (const r of rows) role[r.name] = r.id
    // A custom role whose stored map has the key on (as one copied from Project Administrator before 0072 could).
    customRoleId = createId()
    await pool!.query(
      `INSERT INTO role_definitions (id, org_id, name, description, is_project_level, is_built_in, permissions, level)
       SELECT ?, org_id, ?, 'WI-140 spec', 0, 0, JSON_SET(permissions, '$."projects.delete"', true), 3
       FROM role_definitions WHERE id = ?`,
      [customRoleId, `Spec PDP custom ${stamp}`, role['Project Administrator']],
    )
    const user = (id: string, tag: string, roleId: string) =>
      pool!.query('INSERT INTO users (id, org_id, email, name, role_definition_id, is_active) VALUES (?, ?, ?, ?, ?, 1)', [
        id,
        SEED_ORG_ID,
        `spec-pdp-${tag}-${stamp}@example.test`,
        `Spec PDP ${tag}`,
        roleId,
      ])
    await user(ids.admin, 'admin', role.Administrator!)
    await user(ids.pa, 'pa', role['Project Administrator']!)
    await user(ids.custom, 'custom', customRoleId)
  })

  after(async () => {
    process.env.ALLOW_PROJECT_DELETE = flagBefore
    // Leave the Administrator role as the migration set it, whatever a failed test left behind.
    await pool!.query(`UPDATE role_definitions SET permissions = JSON_SET(permissions, '$."projects.delete"', true) WHERE id = ?`, [
      role.Administrator,
    ])
    const [left] = (await pool!.query("SELECT id FROM projects WHERE slug LIKE ?", [`spec-pdp-%-${stamp}`])) as unknown as [
      Array<{ id: string }>,
    ]
    for (const p of left) await pool!.query('DELETE FROM projects WHERE id = ?', [p.id])
    await pool!.query('DELETE FROM users WHERE id IN (?)', [Object.values(ids)])
    await pool!.query('DELETE FROM role_definitions WHERE id = ? OR name LIKE ?', [customRoleId, `Spec PDP %${stamp}`])
  })

  /** An archived project of the seeded org with nothing in it. */
  async function archivedProject(tag: string): Promise<{ id: string; slug: string }> {
    const { createProject } = await import('./ProjectService')
    const slug = `spec-pdp-${tag}-${stamp}`
    const project = await createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug, name: slug })
    await pool!.query("UPDATE projects SET status = 'archived' WHERE id = ?", [project.id])
    return { id: project.id, slug }
  }

  /** Start the delete as `actorId`, then run its job to the end: the project is gone. */
  async function deletes(actorId: string, tag: string): Promise<void> {
    const project = await archivedProject(tag)
    assert.equal(await svc.hasProjectDelete(actorId), true)
    const { jobId } = await svc.startProjectDelete({ actorId, projectId: project.id, confirmKey: project.slug.toUpperCase() })
    const { db } = await import('../src/index')
    const { bulkJobs } = await import('../schema')
    const { eq } = await import('drizzle-orm')
    const [job] = await db.select().from(bulkJobs).where(eq(bulkJobs.id, jobId)).limit(1)
    assert.ok(job, 'the project_delete job is queued')
    await svc.runProjectDeleteJob(job, { at: Date.now() })
    const [[row]] = (await pool!.query('SELECT COUNT(*) AS n FROM projects WHERE id = ?', [project.id])) as unknown as [
      Array<{ n: number }>,
    ]
    assert.equal(Number(row!.n), 0, 'the project is gone')
  }

  /** Start the delete as `actorId`: refused with `code`, and the project stays archived. */
  async function refused(actorId: string, tag: string, code: string): Promise<void> {
    const project = await archivedProject(tag)
    await assert.rejects(
      () => svc.startProjectDelete({ actorId, projectId: project.id, confirmKey: project.slug }),
      (err: unknown) => err instanceof svc.ProjectDeleteServiceError && err.code === code,
    )
    const [[row]] = (await pool!.query('SELECT status FROM projects WHERE id = ?', [project.id])) as unknown as [
      Array<{ status: string }>,
    ]
    assert.equal(row!.status, 'archived')
  }

  it('with the flag on, an Administrator and a Super Admin delete an archived project', async () => {
    process.env.ALLOW_PROJECT_DELETE = 'true'
    await deletes(ids.admin, 'admin')
    await deletes(SEED_ADMIN_ID, 'super')
  })

  it('refuses a Project Administrator and a custom role, even one storing the key on', async () => {
    process.env.ALLOW_PROJECT_DELETE = 'true'
    assert.equal(await svc.hasProjectDelete(ids.pa), false)
    assert.equal(await svc.hasProjectDelete(ids.custom), false)
    await refused(ids.pa, 'pa', 'INSUFFICIENT_PERMISSIONS')
    await refused(ids.custom, 'custom', 'INSUFFICIENT_PERMISSIONS')
  })

  it('refuses an Administrator once a Super Admin switches the key off on their role', async () => {
    process.env.ALLOW_PROJECT_DELETE = 'true'
    const [[r]] = (await pool!.query('SELECT permissions FROM role_definitions WHERE id = ?', [role.Administrator])) as unknown as [
      Array<{ permissions: Record<string, boolean> }>,
    ]
    await roles.updateRoleDefinition({
      actorId: SEED_ADMIN_ID,
      roleId: role.Administrator!,
      patch: { permissions: { ...r!.permissions, 'projects.delete': false } },
    })
    try {
      assert.equal(await svc.hasProjectDelete(ids.admin), false)
      await refused(ids.admin, 'admin-off', 'INSUFFICIENT_PERMISSIONS')
      // The Super Admin's own role is untouched.
      assert.equal(await svc.hasProjectDelete(SEED_ADMIN_ID), true)
    } finally {
      await roles.updateRoleDefinition({
        actorId: SEED_ADMIN_ID,
        roleId: role.Administrator!,
        patch: { permissions: { ...r!.permissions, 'projects.delete': true } },
      })
    }
    assert.equal(await svc.hasProjectDelete(ids.admin), true)
  })

  it('with the flag off, refuses everyone with PROJECT_DELETE_DISABLED', async () => {
    delete process.env.ALLOW_PROJECT_DELETE
    await refused(SEED_ADMIN_ID, 'off-super', 'PROJECT_DELETE_DISABLED')
    await refused(ids.admin, 'off-admin', 'PROJECT_DELETE_DISABLED')
    await refused(ids.pa, 'off-pa', 'PROJECT_DELETE_DISABLED')
  })

  it('refuses a custom role saved with the key on (PROJECT_DELETE_ADMIN_ONLY)', async () => {
    const { allPermissions } = await import('../src/rbac/permissions')
    const base = { ...allPermissions(), 'import.write': false, 'customFields.orgWide': false }
    await assert.rejects(
      () =>
        roles.createRoleDefinition({
          actorId: SEED_ADMIN_ID,
          name: `Spec PDP new ${stamp}`,
          isProjectLevel: false,
          permissions: { ...base, 'projects.delete': true },
        }),
      (err: unknown) => err instanceof roles.AdminRoleServiceError && err.code === 'PROJECT_DELETE_ADMIN_ONLY',
    )
    await assert.rejects(
      () =>
        roles.updateRoleDefinition({
          actorId: SEED_ADMIN_ID,
          roleId: customRoleId,
          patch: { permissions: { ...base, 'projects.delete': true } },
        }),
      (err: unknown) => err instanceof roles.AdminRoleServiceError && err.code === 'PROJECT_DELETE_ADMIN_ONLY',
    )
    // Off, the same save goes through.
    const created = await roles.createRoleDefinition({
      actorId: SEED_ADMIN_ID,
      name: `Spec PDP ok ${stamp}`,
      isProjectLevel: false,
      permissions: { ...base, 'projects.delete': false },
    })
    assert.equal(created.permissions?.['projects.delete'], false)
  })
})
