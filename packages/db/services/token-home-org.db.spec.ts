/**
 * BUG-271: API tokens act in the user's home org. The request's RBAC org mode (`request-scope.ts`)
 * decides the effective org: `home` (a token) always the home org, `session` (a browser session, and
 * no scope) the org a Super Admin switched to, `org` a given org for a Super Admin. The role and
 * permission caches are keyed by mode, so a token and a session never read each other's answer.
 * Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts).
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/token-home-org.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createTwoOrgs, type TwoOrgs } from '../src/testing/two-orgs'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

// Seed users: SEED_ADMIN_ID is a Super Admin (level 0); this one is an Editor of the seed org.
const SEED_EDITOR_ID = '01SEED00000000000000000006'
const SEED_DEMO_PROJECT_ID = '01SEED00000000000000000016'

describe('API tokens act in the home org (BUG-271)', { skip }, () => {
  let rbac: typeof import('../src/rbac/assert-min-role')
  let scope: typeof import('../src/rbac/request-scope')
  let accessible: typeof import('../src/rbac/accessible-projects')
  let orgs: TwoOrgs
  const HOME = { kind: 'home' } as const
  const SESSION = { kind: 'session' } as const

  before(async () => {
    rbac = await import('../src/rbac/assert-min-role')
    scope = await import('../src/rbac/request-scope')
    accessible = await import('../src/rbac/accessible-projects')
    orgs = await createTwoOrgs(pool!)
    const svc = await import('./OrganisationService')
    await svc.setActiveOrg({ actorId: SEED_ADMIN_ID, orgId: orgs.orgB })
    scope.clearRbacTtlCache()
  })

  after(async () => {
    await pool!.query('UPDATE users SET active_org_id = NULL WHERE id = ?', [SEED_ADMIN_ID])
    scope.clearRbacTtlCache()
    await orgs?.cleanup()
    await pool?.end()
  })

  it('a switched Super Admin in a home scope works in their home org', async () => {
    await scope.runWithRbacScope(async () => {
      assert.deepEqual(scope.readRbacOrgMode(), HOME)
      const access = await rbac.getActorOrgAccess(SEED_ADMIN_ID)
      assert.equal(access?.orgId, SEED_ORG_ID)
      assert.equal(access?.homeOrgId, SEED_ORG_ID)
      const ids = await accessible.listAccessibleProjectIds(SEED_ADMIN_ID)
      assert.ok(ids.includes(SEED_DEMO_PROJECT_ID), 'home-org project listed')
      assert.ok(!ids.includes(orgs.projectB), 'org B project not listed')
      const projectOrgs = (await pool!.query('SELECT DISTINCT org_id FROM projects WHERE id IN (?)', [ids]))[0] as Array<{ org_id: string }>
      assert.deepEqual(projectOrgs.map((r) => r.org_id), [SEED_ORG_ID])
      await assert.rejects(
        () => rbac.assertPermission(SEED_ADMIN_ID, orgs.projectB, 'testCases', 'view'),
        (err: unknown) => err instanceof rbac.InsufficientPermissionsError,
      )
      await rbac.assertPermission(SEED_ADMIN_ID, SEED_DEMO_PROJECT_ID, 'testCases', 'view')
    }, HOME)
  })

  it('the same Super Admin in a session scope, or with no scope, keeps working in org B', async () => {
    const check = async () => {
      const access = await rbac.getActorOrgAccess(SEED_ADMIN_ID)
      assert.equal(access?.orgId, orgs.orgB)
      assert.equal(access?.homeOrgId, SEED_ORG_ID)
      const ids = await accessible.listAccessibleProjectIds(SEED_ADMIN_ID)
      assert.ok(ids.includes(orgs.projectB), 'org B project listed')
      assert.ok(!ids.includes(SEED_DEMO_PROJECT_ID), 'home-org project not listed')
      await rbac.assertPermission(SEED_ADMIN_ID, orgs.projectB, 'testCases', 'view')
      await assert.rejects(
        () => rbac.assertPermission(SEED_ADMIN_ID, SEED_DEMO_PROJECT_ID, 'testCases', 'view'),
        (err: unknown) => err instanceof rbac.InsufficientPermissionsError,
      )
    }
    await scope.runWithRbacScope(async () => {
      assert.deepEqual(scope.readRbacOrgMode(), SESSION)
      await check()
    })
    assert.equal(scope.hasRbacScope(), false)
    assert.deepEqual(scope.readRbacOrgMode(), SESSION)
    await check()
  })

  it('a session answer and a home answer within the TTL are cached apart', async () => {
    scope.clearRbacTtlCache()
    const sessionFirst = await scope.runWithRbacScope(() => rbac.getEffectivePermissions(SEED_ADMIN_ID, orgs.projectB))
    const homeSecond = await scope.runWithRbacScope(() => rbac.getEffectivePermissions(SEED_ADMIN_ID, orgs.projectB), HOME)
    assert.notEqual(sessionFirst, null)
    assert.equal(homeSecond, null)
    const homeFirst = await scope.runWithRbacScope(() => rbac.getEffectivePermissions(SEED_ADMIN_ID, SEED_DEMO_PROJECT_ID), HOME)
    const sessionSecond = await scope.runWithRbacScope(() => rbac.getEffectivePermissions(SEED_ADMIN_ID, SEED_DEMO_PROJECT_ID))
    assert.notEqual(homeFirst, null)
    assert.equal(sessionSecond, null)
    // Both answers sit in the TTL cache under their own keys.
    assert.notEqual(scope.rbacCacheKey(SEED_ADMIN_ID, orgs.projectB, SESSION), scope.rbacCacheKey(SEED_ADMIN_ID, orgs.projectB, HOME))
    const cached = (mode: typeof HOME | typeof SESSION, projectId: string) =>
      scope.runWithRbacScope(() => scope.readCachedPermissions(SEED_ADMIN_ID, projectId), mode)
    assert.notEqual(cached(SESSION, orgs.projectB), undefined)
    assert.equal(cached(HOME, orgs.projectB), null)
  })

  it('invalidateRbac(actor, project) clears every mode', async () => {
    scope.clearRbacTtlCache()
    await scope.runWithRbacScope(() => rbac.getEffectivePermissions(SEED_ADMIN_ID, orgs.projectB))
    await scope.runWithRbacScope(() => rbac.getEffectivePermissions(SEED_ADMIN_ID, orgs.projectB), HOME)
    const cached = (mode: typeof HOME | typeof SESSION) =>
      scope.runWithRbacScope(() => scope.readCachedPermissions(SEED_ADMIN_ID, orgs.projectB), mode)
    assert.notEqual(cached(SESSION), undefined)
    assert.notEqual(cached(HOME), undefined)
    scope.invalidateRbac(SEED_ADMIN_ID, orgs.projectB)
    assert.equal(cached(SESSION), undefined)
    assert.equal(cached(HOME), undefined)
  })

  it('invalidateRbac(actor) and invalidateProjectAccess(project) clear every mode too', async () => {
    const fill = async () => {
      scope.clearRbacTtlCache()
      await scope.runWithRbacScope(() => rbac.getEffectivePermissions(SEED_ADMIN_ID, orgs.projectB))
      await scope.runWithRbacScope(() => rbac.getEffectivePermissions(SEED_ADMIN_ID, orgs.projectB), HOME)
    }
    const cached = (mode: typeof HOME | typeof SESSION) =>
      scope.runWithRbacScope(() => scope.readCachedPermissions(SEED_ADMIN_ID, orgs.projectB), mode)
    await fill()
    scope.invalidateRbac(SEED_ADMIN_ID)
    assert.equal(cached(SESSION), undefined)
    assert.equal(cached(HOME), undefined)
    await fill()
    scope.invalidateProjectAccess(orgs.projectB)
    assert.equal(cached(SESSION), undefined)
    assert.equal(cached(HOME), undefined)
  })

  it('setRbacOrgMode overwrites the mode of an existing scope', async () => {
    await scope.runWithRbacScope(async () => {
      scope.enterRbacScope(HOME) // a store exists: no new store, mode unchanged
      assert.deepEqual(scope.readRbacOrgMode(), SESSION)
      scope.setRbacOrgMode(HOME)
      assert.equal((await rbac.getActorOrgAccess(SEED_ADMIN_ID))?.orgId, SEED_ORG_ID)
      scope.setRbacOrgMode(SESSION)
      assert.equal((await rbac.getActorOrgAccess(SEED_ADMIN_ID))?.orgId, orgs.orgB)
    })
    scope.setRbacOrgMode(HOME) // no store: no-op
    assert.deepEqual(scope.readRbacOrgMode(), SESSION)
  })

  it('an Administrator and an Editor work in their own org in every mode', async () => {
    for (const mode of [SESSION, HOME, { kind: 'org', orgId: SEED_ORG_ID } as const]) {
      await scope.runWithRbacScope(async () => {
        assert.equal((await rbac.getActorOrgAccess(orgs.adminB))?.orgId, orgs.orgB)
        assert.equal((await rbac.getActorOrgAccess(SEED_EDITOR_ID))?.orgId, SEED_ORG_ID)
      }, mode)
    }
  })

  it('an org scope puts a Super Admin in that org (task-03 uses it)', async () => {
    await pool!.query('UPDATE users SET active_org_id = NULL WHERE id = ?', [SEED_ADMIN_ID])
    scope.clearRbacTtlCache()
    try {
      await scope.runWithRbacScope(async () => {
        assert.equal((await rbac.getActorOrgAccess(SEED_ADMIN_ID))?.orgId, orgs.orgB)
        await rbac.assertPermission(SEED_ADMIN_ID, orgs.projectB, 'testCases', 'view')
      }, { kind: 'org', orgId: orgs.orgB })
    } finally {
      await pool!.query('UPDATE users SET active_org_id = ? WHERE id = ?', [orgs.orgB, SEED_ADMIN_ID])
      scope.clearRbacTtlCache()
    }
  })
})
