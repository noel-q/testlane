/**
 * WI-188 (API keys carry an access level, read, write or run results, and can be limited to projects), task-02:
 * a project-limited key's projects sit in the RBAC request scope for the key's user. The three project access
 * functions refuse other projects before any cache, `listAccessibleProjectIds` keeps only listed ones, and a
 * job poll of another project's job is 404. Session answers and limited answers never bleed into each other.
 * Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts).
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/token-scope.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createId } from '../src/utils/id'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

describe('project-limited API keys in the RBAC scope (WI-188)', { skip }, () => {
  let rbac: typeof import('../src/rbac/assert-min-role')
  let scope: typeof import('../src/rbac/request-scope')
  let accessible: typeof import('../src/rbac/accessible-projects')
  let jobs: typeof import('./BulkJobService')
  const stamp = Date.now().toString(36)
  const editorRole = '01SEED00000000000000000703'
  const editor = createId()
  const [p1, p2] = [createId(), createId()]
  const [job1, job2] = [createId(), createId()]
  const limitTo = (ids: string[]) => scope.setRbacTokenProjects({ actorId: editor, projectIds: ids })

  before(async () => {
    rbac = await import('../src/rbac/assert-min-role')
    scope = await import('../src/rbac/request-scope')
    accessible = await import('../src/rbac/accessible-projects')
    jobs = await import('./BulkJobService')
    for (const [id, slug] of [[p1, `spec-ts-1-${stamp}`], [p2, `spec-ts-2-${stamp}`]]) {
      await pool!.query("INSERT INTO projects (id, org_id, slug, name, status, created_by) VALUES (?, ?, ?, ?, 'active', ?)", [id, SEED_ORG_ID, slug, slug, SEED_ADMIN_ID])
    }
    await pool!.query(
      "INSERT INTO users (id, org_id, email, name, role_definition_id, is_active) VALUES (?, ?, ?, 'Spec TS Editor', ?, 1)",
      [editor, SEED_ORG_ID, `spec-ts-editor-${stamp}@example.test`, editorRole],
    )
    for (const p of [p1, p2]) {
      await pool!.query('INSERT INTO project_roles (id, project_id, user_id, role_definition_id) VALUES (?, ?, ?, ?)', [createId(), p, editor, editorRole])
    }
    for (const [id, p] of [[job1, p1], [job2, p2]]) {
      await pool!.query("INSERT INTO bulk_jobs (id, project_id, actor_id, job_type, payload, status) VALUES (?, ?, ?, 'run_purge', '{}', 'succeeded')", [id, p, editor])
    }
    scope.clearRbacTtlCache()
  })

  after(async () => {
    scope.clearRbacTtlCache()
    await pool!.query('DELETE FROM bulk_jobs WHERE id IN (?)', [[job1, job2]])
    await pool!.query('DELETE FROM project_roles WHERE user_id = ?', [editor])
    await pool!.query('DELETE FROM users WHERE id = ?', [editor])
    await pool!.query('DELETE FROM projects WHERE id IN (?)', [[p1, p2]])
    await pool?.end()
  })

  it('a listed project passes, another throws, and the list keeps only listed projects', async () => {
    await scope.runWithRbacScope(async () => {
      limitTo([p1])
      await rbac.assertPermission(editor, p1, 'testCases', 'view')
      await assert.rejects(() => rbac.assertPermission(editor, p2, 'testCases', 'view'), rbac.InsufficientPermissionsError)
      assert.equal(await rbac.getEffectiveProjectRole(editor, p2), null)
      assert.equal(await rbac.getEffectiveProjectLevel(editor, p2), null)
      assert.notEqual(await rbac.getEffectiveProjectLevel(editor, p1), null)
      assert.deepEqual(await accessible.listAccessibleProjectIds(editor), [p1])
    }, { kind: 'home' })
  })

  it('no cache bleed: a session answer just before and just after stands; the limited answer is never served from it', async () => {
    scope.clearRbacTtlCache()
    const before = await scope.runWithRbacScope(() => rbac.getEffectivePermissions(editor, p2))
    assert.notEqual(before, null, 'session scope: p2 reachable (and now in the TTL cache)')
    const limited = await scope.runWithRbacScope(async () => {
      limitTo([p1])
      return rbac.getEffectivePermissions(editor, p2)
    }, { kind: 'home' })
    assert.equal(limited, null, 'limited scope: p2 refused although the TTL cache holds an answer')
    const afterwards = await scope.runWithRbacScope(() => rbac.getEffectivePermissions(editor, p2))
    assert.notEqual(afterwards, null, 'session scope again: p2 still reachable')
    const ids = await scope.runWithRbacScope(() => accessible.listAccessibleProjectIds(editor))
    assert.ok(ids.includes(p1) && ids.includes(p2))
  })

  it("the limit applies to the key's user only: checks for another user in the same request aren't narrowed", async () => {
    await scope.runWithRbacScope(async () => {
      limitTo([p1])
      assert.notEqual(await rbac.getEffectivePermissions(SEED_ADMIN_ID, p2), null)
      assert.equal(scope.readRbacTokenProjects(SEED_ADMIN_ID), null)
    }, { kind: 'home' })
  })

  it('a job poll of an unlisted project is 404, a listed one answers', async () => {
    await scope.runWithRbacScope(async () => {
      limitTo([p1])
      assert.equal((await jobs.getBulkJob(job1, editor)).id, job1)
      await assert.rejects(() => jobs.getBulkJob(job2, editor), (e: unknown) => (e as { code?: string }).code === 'JOB_NOT_FOUND')
    }, { kind: 'home' })
  })

  it('a limited key whose projects are all gone reaches nothing', async () => {
    await scope.runWithRbacScope(async () => {
      limitTo([])
      assert.deepEqual(await accessible.listAccessibleProjectIds(editor), [])
      assert.equal(await rbac.getEffectivePermissions(editor, p1), null)
    }, { kind: 'home' })
  })

  it('cleared, or after the scope ends, nothing is limited', async () => {
    await scope.runWithRbacScope(async () => {
      limitTo([p1])
      scope.setRbacTokenProjects(null)
      await rbac.assertPermission(editor, p2, 'testCases', 'view')
    })
    assert.equal(scope.hasRbacScope(), false)
    assert.equal(scope.readRbacTokenProjects(editor), null)
    assert.equal(scope.isOutsideTokenProjects(editor, p2), false)
    await rbac.assertPermission(editor, p2, 'testCases', 'view')
    assert.equal((await accessible.listAccessibleProjectIds(editor)).includes(p2), true)
  })
})
