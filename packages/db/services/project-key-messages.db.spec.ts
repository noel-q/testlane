/**
 * The taken-key messages (BUG-321's wording): create, rename and clone with a key another project holds answer
 * 409 DUPLICATE_SLUG naming the key and, where the caller may see it, whether an archived or a being-deleted
 * project holds it. Clone tells only organisation admins (BUG-420); anyone else gets the plain message.
 * Asserts the code, the key and the state words, not whole sentences (WI-157).
 * Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts).
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/project-key-messages.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createId } from '../src/utils/id'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

const ARCHIVED = 'archived project'
const DELETING = 'being deleted'
const PLAIN = 'already exists'

describe('taken-key messages', { skip }, () => {
  let projects: typeof import('./ProjectService')
  let clone: typeof import('./ProjectCloneService')
  const stamp = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`
  const slugs = { archived: `spec-arch-${stamp}`, deleting: `spec-del-${stamp}`, active: `spec-act-${stamp}` }
  const ids = { archived: '', deleting: '', active: '', source: '', renamed: '' }
  const memberId = createId()
  const createdIds: string[] = []

  /** Rejects with DUPLICATE_SLUG, the upper-case key and `words`; the other state words absent. */
  async function refused(call: Promise<unknown>, slug: string, words: string) {
    await assert.rejects(call, (err: Error & { code?: string }) => {
      assert.equal(err.code, 'DUPLICATE_SLUG')
      assert.ok(err.message.includes(slug.toUpperCase()), `names the key: ${err.message}`)
      assert.ok(err.message.includes(words), `says "${words}": ${err.message}`)
      for (const other of [ARCHIVED, DELETING, PLAIN].filter((w) => w !== words)) {
        assert.ok(!err.message.includes(other), `doesn't say "${other}": ${err.message}`)
      }
      return true
    })
  }

  before(async () => {
    projects = await import('./ProjectService')
    clone = await import('./ProjectCloneService')
    const { archiveProject } = await import('./ProjectArchiveService')
    const make = async (slug: string) => {
      const id = (await projects.createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug, name: slug })).id
      createdIds.push(id)
      return id
    }
    ids.archived = await make(slugs.archived)
    await archiveProject({ actorId: SEED_ADMIN_ID, projectId: ids.archived })
    ids.deleting = await make(slugs.deleting)
    // The project delete job sets this while it runs; set it directly, never run a real delete here.
    await pool!.query("UPDATE projects SET status = 'deleting' WHERE id = ?", [ids.deleting])
    ids.active = await make(slugs.active)
    ids.source = await make(`spec-src-${stamp}`)
    ids.renamed = await make(`spec-ren-${stamp}`)
    // A Viewer of the org who views the clone source through a project role: not an organisation admin.
    const [viewer] = (await pool!.query(
      "SELECT id FROM role_definitions WHERE org_id = ? AND name = 'Viewer' AND is_built_in = 1",
      [SEED_ORG_ID],
    )) as unknown as [Array<{ id: string }>]
    await pool!.query(
      'INSERT INTO users (id, org_id, email, name, role_definition_id, is_active) VALUES (?, ?, ?, ?, ?, 1)',
      [memberId, SEED_ORG_ID, `spec-keys-member-${stamp}@example.test`, 'Spec keys member', viewer[0].id],
    )
    await pool!.query('INSERT INTO project_roles (id, project_id, user_id, role_definition_id) VALUES (?, ?, ?, ?)', [
      createId(),
      ids.source,
      memberId,
      viewer[0].id,
    ])
  })

  after(async () => {
    await pool!.query('DELETE FROM project_roles WHERE project_id IN (?) OR user_id = ?', [createdIds, memberId])
    await pool!.query('DELETE FROM audit_log WHERE project_id IN (?)', [createdIds])
    await pool!.query('DELETE FROM projects WHERE id IN (?)', [createdIds])
    await pool!.query('DELETE FROM users WHERE id = ?', [memberId])
    await pool?.end()
  })

  describe('create (WI-157)', () => {
    const createWith = (slug: string) =>
      projects.createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug, name: `Spec create ${slug}` })

    it('an archived project\'s key', () => refused(createWith(slugs.archived), slugs.archived, ARCHIVED))
    it('a being-deleted project\'s key', () => refused(createWith(slugs.deleting), slugs.deleting, DELETING))
    it('an active project\'s key', () => refused(createWith(slugs.active), slugs.active, PLAIN))
  })

  describe('rename (WI-157)', () => {
    // Today's rule (BUG-416 parked): any caller with projects.edit is told the holder's state.
    const renameTo = (slug: string) =>
      projects.renameProject({ actorId: SEED_ADMIN_ID, projectId: ids.renamed, slug, name: `Spec rename ${stamp}` })

    it('to an archived project\'s key', () => refused(renameTo(slugs.archived), slugs.archived, ARCHIVED))
    it('to a being-deleted project\'s key', () => refused(renameTo(slugs.deleting), slugs.deleting, DELETING))
    it('to an active project\'s key', () => refused(renameTo(slugs.active), slugs.active, PLAIN))
  })

  describe('clone (BUG-420)', () => {
    const cloneAs = (actorId: string, slug: string) => clone.cloneProject({ actorId, sourceProjectId: ids.source, slug, name: `Spec clone ${stamp}` })

    it('tells an organisation admin an archived or a being-deleted project holds the key', async () => {
      await refused(cloneAs(SEED_ADMIN_ID, slugs.archived), slugs.archived, ARCHIVED)
      await refused(cloneAs(SEED_ADMIN_ID, slugs.deleting), slugs.deleting, DELETING)
    })

    it('gives a member who isn\'t an organisation admin the plain message', async () => {
      await refused(cloneAs(memberId, slugs.archived), slugs.archived, PLAIN)
      await refused(cloneAs(memberId, slugs.deleting), slugs.deleting, PLAIN)
    })

    it('gives both the plain message for an active project\'s key', async () => {
      await refused(cloneAs(SEED_ADMIN_ID, slugs.active), slugs.active, PLAIN)
      await refused(cloneAs(memberId, slugs.active), slugs.active, PLAIN)
    })
  })
})
