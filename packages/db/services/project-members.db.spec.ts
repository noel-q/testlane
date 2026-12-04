/**
 * Project Administrators manage their own project's members (WI-126): the members and candidates
 * reads, the existing write rules as they apply to a Project Administrator, and the last-manager guard,
 * including two step-downs at once (BUG-267: the count runs under a lock on the project row), and grants
 * and role edits that race a change to the roles they check (BUG-161/FU-3).
 * Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts).
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/project-members.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createTwoOrgs, type TwoOrgs } from '../src/testing/two-orgs'
import { createId } from '../src/utils/id'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

describe('project members for Project Administrators', { skip }, () => {
  let svc: typeof import('./ProjectService')
  let roles: typeof import('./AdminSettingsService')
  let orgs: TwoOrgs
  const stamp = Date.now().toString(36)
  const projectP = createId() // the Project Administrator's project
  const projectQ = createId() // where they are only an Editor
  const projectR = createId() // managed only by orgPa, through their project role
  const projectS = createId() // managed by grantA through custom role roleA (BUG-161/FU-3)
  const customRoleId = createId()
  const roleA = createId() // Edit projects and Edit test runs
  const roleX = createId() // Edit test runs, which grantA may give while roleA holds it
  const roleEdited = createId() // edited twice at once
  const ids = {
    pa: createId(), // Viewer in the org, Project Administrator on P, Editor on Q
    pa2: createId(), // a second non-admin who can be made Project Administrator on P
    member: createId(), // a Viewer to add
    admin: createId(), // an Administrator who is a member of P
    adminOut: createId(), // an Administrator who isn't a member
    orgPa: createId(), // Project Administrator as their org role, and on R
    grantA: createId(), // a Viewer who manages S through roleA
    grantX: createId(), // a Viewer member of S
    superAdmin: createId(), // a Super Admin of the seeded org
  }
  const permsA = { 'projects.view': true, 'projects.edit': true, 'testRuns.view': true, 'testRuns.edit': true }
  const permsATrimmed = { ...permsA, 'testRuns.edit': false }
  const permsX = { 'projects.view': true, 'testRuns.view': true, 'testRuns.edit': true }
  const permsEdited = { 'testCases.view': true }
  const role: Record<string, string> = {}

  async function one<T>(query: string, params: unknown[]): Promise<T | undefined> {
    const [rows] = await pool!.query(query, params)
    return (rows as T[])[0]
  }
  async function rejects(fn: () => Promise<unknown>, test: string | ((err: Error) => boolean)) {
    await assert.rejects(fn, (err: Error) =>
      typeof test === 'string' ? (err as Error & { code?: string }).code === test : test(err),
    )
  }
  const auditCount = async (userId: string) =>
    (await one<{ n: number }>(
      "SELECT COUNT(*) n FROM audit_log WHERE project_id = ? AND entity_type = 'project_member' AND entity_id = ?",
      [projectP, userId],
    ))!.n
  const membership = async (projectId: string, userId: string) =>
    (await one<{ role_definition_id: string }>(
      'SELECT role_definition_id FROM project_roles WHERE project_id = ? AND user_id = ?',
      [projectId, userId],
    ))?.role_definition_id
  const grant = (projectId: string, userId: string, roleDefinitionId: string) =>
    pool!.query(
      'INSERT INTO project_roles (id, project_id, user_id, role_definition_id) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE role_definition_id = VALUES(role_definition_id)',
      [createId(), projectId, userId, roleDefinitionId],
    )
  const freshScope = async () => {
    // The services cache RBAC answers per request; each call below is its own "request".
    const scope = await import('../src/rbac/request-scope')
    for (const id of Object.values(ids)) scope.invalidateRbac(id)
  }

  before(async () => {
    svc = await import('./ProjectService')
    roles = await import('./AdminSettingsService')
    orgs = await createTwoOrgs(pool!)
    const [rows] = await pool!.query('SELECT id, name FROM role_definitions WHERE org_id = ? AND is_built_in = 1', [SEED_ORG_ID])
    for (const r of rows as Array<{ id: string; name: string }>) role[r.name] = r.id
    await pool!.query(
      "INSERT INTO role_definitions (id, org_id, name, is_project_level, is_built_in, permissions, level) VALUES (?, ?, ?, 1, 0, ?, 3)",
      [customRoleId, SEED_ORG_ID, `Spec importer ${stamp}`, JSON.stringify({ 'testCases.view': true, 'import.write': true })],
    )
    await pool!.query(
      "INSERT INTO role_definitions (id, org_id, name, is_project_level, is_built_in, permissions, level) VALUES (?, ?, ?, 1, 0, ?, 3), (?, ?, ?, 1, 0, ?, 3), (?, ?, ?, 1, 0, ?, 3)",
      [
        roleA, SEED_ORG_ID, `Spec grant A ${stamp}`, JSON.stringify(permsA),
        roleX, SEED_ORG_ID, `Spec grant X ${stamp}`, JSON.stringify(permsX),
        roleEdited, SEED_ORG_ID, `Spec edited ${stamp}`, JSON.stringify(permsEdited),
      ],
    )
    await pool!.query(
      'INSERT INTO projects (id, org_id, slug, name) VALUES (?, ?, ?, ?), (?, ?, ?, ?), (?, ?, ?, ?), (?, ?, ?, ?)',
      [
        projectP, SEED_ORG_ID, `spec-p-${stamp}`, `Spec P ${stamp}`,
        projectQ, SEED_ORG_ID, `spec-q-${stamp}`, `Spec Q ${stamp}`,
        projectR, SEED_ORG_ID, `spec-r-${stamp}`, `Spec R ${stamp}`,
        projectS, SEED_ORG_ID, `spec-s-${stamp}`, `Spec S ${stamp}`,
      ],
    )
    const user = (id: string, tag: string, roleName: string) =>
      pool!.query(
        'INSERT INTO users (id, org_id, email, name, role_definition_id, is_active) VALUES (?, ?, ?, ?, ?, 1)',
        [id, SEED_ORG_ID, `spec-pm-${tag}-${stamp}@example.test`, `Spec PM ${tag}`, role[roleName]],
      )
    await user(ids.pa, 'pa', 'Viewer')
    await user(ids.pa2, 'pa2', 'Viewer')
    await user(ids.member, 'member', 'Viewer')
    await user(ids.admin, 'admin', 'Administrator')
    await user(ids.adminOut, 'admin-out', 'Administrator')
    await user(ids.orgPa, 'org-pa', 'Project Administrator')
    await user(ids.grantA, 'grant-a', 'Viewer')
    await user(ids.grantX, 'grant-x', 'Viewer')
    await user(ids.superAdmin, 'super-admin', 'Super Admin')
    await grant(projectP, ids.pa, role['Project Administrator']!)
    await grant(projectQ, ids.pa, role.Editor!)
    await grant(projectP, ids.pa2, role.Viewer!)
    await grant(projectP, ids.admin, role.Viewer!)
    await grant(projectR, ids.orgPa, role['Project Administrator']!)
    await grant(projectS, ids.grantA, roleA)
    await grant(projectS, ids.grantX, role.Viewer!)
  })

  after(async () => {
    await pool!.query('DELETE FROM project_roles WHERE project_id IN (?)', [[projectP, projectQ, projectR, projectS]])
    await pool!.query('DELETE FROM audit_log WHERE project_id IN (?)', [[projectP, projectQ, projectR, projectS]])
    await pool!.query('DELETE FROM projects WHERE id IN (?)', [[projectP, projectQ, projectR, projectS]])
    await pool!.query('DELETE FROM users WHERE id IN (?)', [Object.values(ids)])
    await pool!.query("DELETE FROM audit_log WHERE entity_type = 'role_definition' AND entity_id = ?", [roleEdited])
    await pool!.query('DELETE FROM role_definitions WHERE id IN (?)', [[customRoleId, roleA, roleX, roleEdited]])
    await orgs?.cleanup()
    await pool?.end()
  })

  it('a Project Administrator adds, changes and removes a member, each audited', async () => {
    await freshScope()
    await svc.assignProjectRole({ actorId: ids.pa, projectId: projectP, userId: ids.member, roleDefinitionId: role.Viewer! })
    await freshScope()
    await svc.assignProjectRole({ actorId: ids.pa, projectId: projectP, userId: ids.member, roleDefinitionId: role.Editor! })
    assert.equal(await membership(projectP, ids.member), role.Editor)
    await freshScope()
    await svc.unassignProjectRole({ actorId: ids.pa, projectId: projectP, userId: ids.member })
    assert.equal(await membership(projectP, ids.member), undefined)
    const [rows] = await pool!.query(
      "SELECT action, actor_id FROM audit_log WHERE project_id = ? AND entity_id = ? ORDER BY id",
      [projectP, ids.member],
    )
    assert.deepEqual(
      (rows as Array<{ action: string; actor_id: string }>).map((r) => [r.action, r.actor_id]),
      [['project_member.added', ids.pa], ['project_member.role_changed', ids.pa], ['project_member.removed', ids.pa]],
    )
  })

  it('refuses the project where they are an Editor, roles above them, an Administrator member and another org', async () => {
    await freshScope()
    const before = await auditCount(ids.member)
    await rejects(
      () => svc.assignProjectRole({ actorId: ids.pa, projectId: projectQ, userId: ids.member, roleDefinitionId: role.Viewer! }),
      (err) => err.name === 'InsufficientPermissionsError',
    )
    await rejects(
      () => svc.assignProjectRole({ actorId: ids.pa, projectId: projectP, userId: ids.member, roleDefinitionId: role.Administrator! }),
      'ROLE_ABOVE_ACTOR',
    )
    await rejects(
      () => svc.assignProjectRole({ actorId: ids.pa, projectId: projectP, userId: ids.admin, roleDefinitionId: role.Editor! }),
      'ROLE_ABOVE_ACTOR',
    )
    await rejects(() => svc.unassignProjectRole({ actorId: ids.pa, projectId: projectP, userId: ids.admin }), 'ROLE_ABOVE_ACTOR')
    await rejects(
      () => svc.assignProjectRole({ actorId: ids.pa, projectId: projectP, userId: orgs.editorB, roleDefinitionId: role.Viewer! }),
      'USER_NOT_FOUND',
    )
    assert.equal(await auditCount(ids.member), before)
    assert.equal(await membership(projectP, ids.admin), role.Viewer)
  })

  it('refuses removing or demoting yourself as the last manager, until another member can manage', async () => {
    await freshScope()
    const auditBefore = await auditCount(ids.pa)
    const read = await svc.listProjectMembersForManagement({ actorId: ids.pa, projectId: projectP })
    assert.equal(read.actorIsLastManager, true)
    await rejects(() => svc.unassignProjectRole({ actorId: ids.pa, projectId: projectP, userId: ids.pa }), 'LAST_PROJECT_MANAGER')
    await rejects(
      () => svc.assignProjectRole({ actorId: ids.pa, projectId: projectP, userId: ids.pa, roleDefinitionId: role.Editor! }),
      'LAST_PROJECT_MANAGER',
    )
    assert.equal(await membership(projectP, ids.pa), role['Project Administrator'])
    assert.equal(await auditCount(ids.pa), auditBefore, 'a refusal writes no audit row')

    await grant(projectP, ids.pa2, role['Project Administrator']!)
    await freshScope()
    assert.equal((await svc.listProjectMembersForManagement({ actorId: ids.pa, projectId: projectP })).actorIsLastManager, false)
    await svc.assignProjectRole({ actorId: ids.pa, projectId: projectP, userId: ids.pa, roleDefinitionId: role.Editor! })
    assert.equal(await membership(projectP, ids.pa), role.Editor)
    // Put things back: pa is Project Administrator again and pa2 a Viewer.
    await grant(projectP, ids.pa, role['Project Administrator']!)
    await grant(projectP, ids.pa2, role.Viewer!)
  })

  /** Run `statement` in a transaction of its own and keep it open, as a parallel write would; commit to let go. */
  async function hold(statement: string, params: unknown[]) {
    const conn = await pool!.getConnection()
    await conn.beginTransaction()
    await conn.query(statement, params)
    return async () => {
      await conn.commit()
      conn.release()
    }
  }
  const holdProjectRow = (projectId: string) => hold('SELECT id FROM projects WHERE id = ? FOR UPDATE', [projectId])

  /** Start `calls` while `held` holds its rows: none settles within 300 ms, then they run once it commits. */
  async function settleAfter(release: () => Promise<void>, calls: Array<() => Promise<unknown>>) {
    const settled = calls.map(() => false)
    const results = Promise.allSettled(calls.map((call, i) => call().finally(() => { settled[i] = true })))
    await sleep(300)
    assert.deepEqual(settled, calls.map(() => false), 'every call waits for the held rows')
    await release()
    return results
  }

  /** Both step-downs wait for the project row, then one wins and the other gets 409. */
  async function raceUnderLock(calls: Array<() => Promise<void>>) {
    const outcomes = await settleAfter(await holdProjectRow(projectP), calls)
    assert.equal(outcomes.filter((o) => o.status === 'fulfilled').length, 1, 'one succeeds')
    const refused = outcomes.find((o): o is PromiseRejectedResult => o.status === 'rejected')
    assert.equal((refused?.reason as { code?: string })?.code, 'LAST_PROJECT_MANAGER')
  }

  const managersOfP = async () => {
    const [rows] = await pool!.query(
      'SELECT user_id FROM project_roles WHERE project_id = ? AND user_id IN (?) AND role_definition_id = ?',
      [projectP, [ids.pa, ids.pa2], role['Project Administrator']],
    )
    return (rows as Array<{ user_id: string }>).map((r) => r.user_id)
  }

  it('two Project Administrators stepping down at once: one succeeds, one gets 409 (BUG-267)', async () => {
    await grant(projectP, ids.pa2, role['Project Administrator']!)
    await freshScope()
    await raceUnderLock([
      () => svc.unassignProjectRole({ actorId: ids.pa, projectId: projectP, userId: ids.pa }),
      () => svc.unassignProjectRole({ actorId: ids.pa2, projectId: projectP, userId: ids.pa2 }),
    ])
    assert.equal((await managersOfP()).length, 1, 'one manager left')

    // One removal and one demotion to Editor.
    await grant(projectP, ids.pa, role['Project Administrator']!)
    await grant(projectP, ids.pa2, role['Project Administrator']!)
    await freshScope()
    await raceUnderLock([
      () => svc.unassignProjectRole({ actorId: ids.pa, projectId: projectP, userId: ids.pa }),
      () => svc.assignProjectRole({ actorId: ids.pa2, projectId: projectP, userId: ids.pa2, roleDefinitionId: role.Editor! }),
    ])
    assert.equal((await managersOfP()).length, 1, 'one manager left')

    // Put things back: pa is Project Administrator again and pa2 a Viewer.
    await grant(projectP, ids.pa, role['Project Administrator']!)
    await grant(projectP, ids.pa2, role.Viewer!)
  })

  it('an org-role Project Administrator steps down to Editor and keeps managing; removing themselves is still refused', async () => {
    await freshScope()
    const read = await svc.listProjectMembersForManagement({ actorId: ids.orgPa, projectId: projectR })
    assert.equal(read.assignableRoles.find((r) => r.name === 'Editor')?.keepsActorManaging, true)
    assert.equal(read.assignableRoles.find((r) => r.name === 'Editor')?.canManageProject, false)
    await svc.assignProjectRole({ actorId: ids.orgPa, projectId: projectR, userId: ids.orgPa, roleDefinitionId: role.Editor! })
    assert.equal(await membership(projectR, ids.orgPa), role.Editor)
    await freshScope()
    await rejects(() => svc.unassignProjectRole({ actorId: ids.orgPa, projectId: projectR, userId: ids.orgPa }), 'LAST_PROJECT_MANAGER')
    assert.equal(await membership(projectR, ids.orgPa), role.Editor)

    // A Viewer-org-role Project Administrator loses Edit projects as an Editor.
    await freshScope()
    const paRead = await svc.listProjectMembersForManagement({ actorId: ids.pa, projectId: projectP })
    assert.equal(paRead.assignableRoles.find((r) => r.name === 'Editor')?.keepsActorManaging, false)
    assert.equal(paRead.assignableRoles.find((r) => r.name === 'Project Administrator')?.keepsActorManaging, true)
    await grant(projectR, ids.orgPa, role['Project Administrator']!)
  })

  it('a grant waits for a trim of the actor\'s own role, then is refused; without the trim it succeeds (BUG-161/FU-3)', async () => {
    await freshScope()
    const grantX = () =>
      svc.assignProjectRole({ actorId: ids.grantA, projectId: projectS, userId: ids.grantX, roleDefinitionId: roleX })
    const trim = await hold('UPDATE role_definitions SET permissions = ? WHERE id = ?', [JSON.stringify(permsATrimmed), roleA])
    const [outcome] = await settleAfter(trim, [grantX])
    assert.equal(outcome!.status, 'rejected')
    assert.equal(((outcome as PromiseRejectedResult).reason as { code?: string }).code, 'ROLE_ABOVE_ACTOR')
    assert.equal(await membership(projectS, ids.grantX), role.Viewer, 'membership unchanged')

    await pool!.query('UPDATE role_definitions SET permissions = ? WHERE id = ?', [JSON.stringify(permsA), roleA])
    await freshScope()
    await grantX()
    assert.equal(await membership(projectS, ids.grantX), roleX)
    await grant(projectS, ids.grantX, role.Viewer!)
  })

  it('a grant waits for a parallel demotion of the actor to Editor, then is refused; without it the grant succeeds (BUG-309)', async () => {
    await grant(projectP, ids.pa2, role['Project Administrator']!) // another manager, so only Edit projects decides
    await freshScope()
    const addedRows = async () =>
      (await one<{ n: number }>(
        "SELECT COUNT(*) n FROM audit_log WHERE project_id = ? AND entity_id = ? AND action = 'project_member.added'",
        [projectP, ids.member],
      ))!.n
    const addedBefore = await addedRows()
    const grantMember = () =>
      svc.assignProjectRole({ actorId: ids.pa, projectId: projectP, userId: ids.member, roleDefinitionId: role.Viewer! })
    // A member write: the project row first, as assignProjectRole takes it, then the demotion.
    const conn = await pool!.getConnection()
    await conn.beginTransaction()
    await conn.query('SELECT id FROM projects WHERE id = ? FOR UPDATE', [projectP])
    await conn.query('UPDATE project_roles SET role_definition_id = ? WHERE project_id = ? AND user_id = ?', [role.Editor, projectP, ids.pa])
    const [outcome] = await settleAfter(async () => {
      await conn.commit()
      conn.release()
    }, [grantMember])
    assert.equal(outcome!.status, 'rejected')
    assert.equal(((outcome as PromiseRejectedResult).reason as { code?: string }).code, 'INSUFFICIENT_PERMISSIONS')
    assert.equal(await membership(projectP, ids.member), undefined, 'no row for the member')
    assert.equal(await addedRows(), addedBefore, 'no added audit row')

    await grant(projectP, ids.pa, role['Project Administrator']!)
    await freshScope()
    await grantMember()
    assert.equal(await membership(projectP, ids.member), role.Viewer)
    // Put things back: the member leaves P and pa2 is a Viewer again.
    await pool!.query('DELETE FROM project_roles WHERE project_id = ? AND user_id = ?', [projectP, ids.member])
    await grant(projectP, ids.pa2, role.Viewer!)
  })

  it('two adds of one member at once write one row and one added audit row (BUG-161/FU-3)', async () => {
    await freshScope()
    const add = () => svc.assignProjectRole({ actorId: ids.adminOut, projectId: projectS, userId: ids.member, roleDefinitionId: role.Viewer! })
    const outcomes = await settleAfter(await holdProjectRow(projectS), [add, add])
    assert.deepEqual(outcomes.map((o) => o.status), ['fulfilled', 'fulfilled'])
    const rows = await one<{ n: number }>('SELECT COUNT(*) n FROM project_roles WHERE project_id = ? AND user_id = ?', [projectS, ids.member])
    assert.equal(rows!.n, 1)
    const added = await one<{ n: number }>(
      "SELECT COUNT(*) n FROM audit_log WHERE project_id = ? AND entity_id = ? AND action = 'project_member.added'",
      [projectS, ids.member],
    )
    assert.equal(added!.n, 1)
  })

  it('two edits of one role at once: the later audit row starts from the earlier one\'s result (BUG-161/FU-3)', async () => {
    await freshScope()
    const edit = (key: string) => () =>
      roles.updateRoleDefinition({ actorId: ids.superAdmin, roleId: roleEdited, patch: { permissions: { ...permsEdited, [key]: true } } })
    const held = await hold('SELECT id FROM role_definitions WHERE id = ? FOR UPDATE', [roleEdited])
    const outcomes = await settleAfter(held, [edit('defects.edit'), edit('requirements.edit')])
    assert.deepEqual(outcomes.map((o) => o.status), ['fulfilled', 'fulfilled'])
    const [rows] = await pool!.query(
      "SELECT old_value, new_value FROM audit_log WHERE entity_type = 'role_definition' AND entity_id = ? AND action = 'role.updated'",
      [roleEdited],
    )
    type Perms = Record<string, boolean>
    const audit = (rows as Array<{ old_value: { permissions: Perms }; new_value: { permissions: Perms } }>).map((r) => ({
      before: r.old_value.permissions,
      after: r.new_value.permissions,
    }))
    assert.equal(audit.length, 2)
    const later = audit.find((a) => a.before['defects.edit'] || a.before['requirements.edit'])
    assert.ok(later, 'one edit started from the other\'s result, not from the role as first read')
    const earlier = audit.find((a) => a !== later)!
    assert.deepEqual(later.before, earlier.after)
    const stored = await one<{ permissions: Perms }>('SELECT permissions FROM role_definitions WHERE id = ?', [roleEdited])
    assert.deepEqual(stored!.permissions, later.after)
  })

  it('two Super Admins each switched into the other\'s organisation edit its Super Admin role at once: both succeed (BUG-311)', async () => {
    type Perms = Record<string, boolean>
    const roleSeed = role['Super Admin']!
    const roleB = (await one<{ role_definition_id: string }>('SELECT role_definition_id FROM users WHERE id = ?', [orgs.superAdminB]))!
      .role_definition_id
    const [savedRows] = await pool!.query('SELECT id, CAST(permissions AS CHAR) AS raw FROM role_definitions WHERE id IN (?)', [[roleSeed, roleB]])
    const saved = savedRows as Array<{ id: string; raw: string }>
    const scope = await import('../src/rbac/request-scope')
    try {
      await pool!.query('UPDATE users SET active_org_id = ? WHERE id = ?', [orgs.orgB, ids.superAdmin])
      await pool!.query('UPDATE users SET active_org_id = ? WHERE id = ?', [SEED_ORG_ID, orgs.superAdminB])
      await freshScope()
      scope.invalidateRbac(orgs.superAdminB)
      const permsOf = (id: string) => JSON.parse(saved.find((r) => r.id === id)!.raw) as Perms
      const held = await hold('SELECT id FROM role_definitions WHERE id IN (?, ?) FOR UPDATE', [roleSeed, roleB])
      const outcomes = await settleAfter(held, [
        () => roles.updateRoleDefinition({ actorId: ids.superAdmin, roleId: roleB, patch: { permissions: permsOf(roleB) } }),
        () => roles.updateRoleDefinition({ actorId: orgs.superAdminB, roleId: roleSeed, patch: { permissions: permsOf(roleSeed) } }),
      ])
      assert.deepEqual(
        outcomes.map((o) => (o.status === 'fulfilled' ? 'fulfilled' : (o.reason as { code?: string }).code ?? String(o.reason))),
        ['fulfilled', 'fulfilled'],
      )
      const audits = async (roleId: string, actorId: string) =>
        (await one<{ n: number }>(
          "SELECT COUNT(*) n FROM audit_log WHERE entity_type = 'role_definition' AND entity_id = ? AND action = 'role.updated' AND actor_id = ?",
          [roleId, actorId],
        ))!.n
      assert.equal(await audits(roleB, ids.superAdmin), 1)
      assert.equal(await audits(roleSeed, orgs.superAdminB), 1)
    } finally {
      await pool!.query('UPDATE users SET active_org_id = NULL WHERE id IN (?)', [[ids.superAdmin, orgs.superAdminB]])
      for (const r of saved) await pool!.query('UPDATE role_definitions SET permissions = CAST(? AS JSON) WHERE id = ?', [r.raw, r.id])
      await pool!.query(
        "DELETE FROM audit_log WHERE entity_type = 'role_definition' AND entity_id IN (?) AND actor_id IN (?)",
        [[roleSeed, roleB], [ids.superAdmin, orgs.superAdminB]],
      )
      await freshScope()
      scope.invalidateRbac(orgs.superAdminB)
    }
  })

  it('lets an Administrator remove their own project role', async () => {
    await freshScope()
    await svc.unassignProjectRole({ actorId: ids.admin, projectId: projectP, userId: ids.admin })
    assert.equal(await membership(projectP, ids.admin), undefined)
    await grant(projectP, ids.admin, role.Viewer!)
  })

  it('candidates leave out other orgs, members and Administrators, and match q on email', async () => {
    await freshScope()
    const all = await svc.searchProjectMemberCandidates({ actorId: ids.pa, projectId: projectP, q: '', limit: 50 })
    const found = await svc.searchProjectMemberCandidates({ actorId: ids.pa, projectId: projectP, q: `SPEC-PM-`, limit: 50 })
    const emails = found.map((u) => u.email)
    assert.ok(emails.includes(`spec-pm-member-${stamp}@example.test`), 'the Viewer who is not a member')
    for (const left of ['pa', 'pa2', 'admin', 'admin-out']) {
      assert.ok(!emails.includes(`spec-pm-${left}-${stamp}@example.test`), `${left} left out`)
    }
    const allIds = all.map((u) => u.id).concat(found.map((u) => u.id))
    for (const other of [orgs.adminB, orgs.editorB, orgs.superAdminB]) assert.ok(!allIds.includes(other))
    assert.deepEqual(Object.keys(found[0]!).sort(), ['email', 'id', 'name'])
    const byEmail = await svc.searchProjectMemberCandidates({ actorId: ids.pa, projectId: projectP, q: `member-${stamp}@example`, limit: 5 })
    assert.deepEqual(byEmail.map((u) => u.id), [ids.member])
    const wildcard = await svc.searchProjectMemberCandidates({ actorId: ids.pa, projectId: projectP, q: '%', limit: 5 })
    assert.deepEqual(wildcard, [])
  })

  it('members and assignableRoles follow the role ceiling', async () => {
    await freshScope()
    const read = await svc.listProjectMembersForManagement({ actorId: ids.pa, projectId: projectP })
    const byId = new Map(read.members.map((m) => [m.id, m]))
    assert.equal(byId.get(ids.admin)?.manageable, false)
    assert.equal(byId.get(ids.pa2)?.manageable, true)
    assert.equal(byId.get(ids.pa)?.isSelf, true)
    assert.equal(byId.get(ids.pa)?.roleDefinitionId, role['Project Administrator'])
    const names = read.assignableRoles.map((r) => r.name)
    assert.ok(!names.includes('Administrator') && !names.includes('Super Admin'))
    assert.ok(!read.assignableRoles.some((r) => r.id === customRoleId), 'a custom role with a key they lack')
    assert.deepEqual(names.slice(0, 5), ['Project Administrator', 'Editor', 'Run Manager', 'Run Executor', 'Viewer'])
    assert.equal(read.assignableRoles.find((r) => r.name === 'Project Administrator')?.canManageProject, true)
    assert.equal(read.assignableRoles.find((r) => r.name === 'Editor')?.canManageProject, false)

    await freshScope()
    await rejects(() => svc.listProjectMembersForManagement({ actorId: ids.pa, projectId: projectQ }), (err) => err.name === 'InsufficientPermissionsError')
    await rejects(() => svc.searchProjectMemberCandidates({ actorId: ids.pa, projectId: projectQ, q: '', limit: 5 }), (err) => err.name === 'InsufficientPermissionsError')
  })
})
