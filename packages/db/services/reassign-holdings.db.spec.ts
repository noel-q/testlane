/**
 * Reassigning a removed user's work (Admin › User Management › Reassign…).
 * BUG-333, BUG-335, BUG-334: Closed and Archived runs (and the Recycle Bin) keep their run cases and their team slot
 * with the original user; the preview counts exactly what moves and what stays. BUG-408: so does all work in an
 * archived or deleting project, and library cases in the case Recycle Bin.
 * The spec makes its own project, users R (removed) and T (target), cases and runs, with the app's own services for
 * the run states (Close, Archive, Delete). Writes data, so it runs only on a disposable database
 * (src/testing/disposable-db.ts). Run from packages/db: pnpm test:reassign-db
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createId } from '../src/utils/id'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

describe('reassign a removed user (BUG-331 to BUG-335)', { skip }, () => {
  let users: typeof import('./UserService')
  let runs: typeof import('./TestRunService')
  const stamp = Date.now().toString(36)
  const projectIds: string[] = []
  const userIds: string[] = []
  const role: Record<string, string> = {}

  const query = async <T>(text: string, params: unknown[]): Promise<T[]> => (await pool!.query(text, params))[0] as T[]
  const count = async (text: string, params: unknown[]) => Number((await query<{ c: number }>(text, params))[0]!.c)

  /** A user of the seed org (Viewer at org level, as invited users are), active. */
  async function newUser(tag: string): Promise<string> {
    const id = createId()
    userIds.push(id)
    await pool!.query('INSERT INTO users (id, org_id, email, name, role_definition_id, is_active) VALUES (?, ?, ?, ?, ?, 1)', [
      id,
      SEED_ORG_ID,
      `spec-reassign-${tag}-${stamp}@example.test`,
      `Spec Reassign ${tag}`,
      role.Viewer,
    ])
    return id
  }
  const member = (projectId: string, userId: string, roleName = 'Editor') =>
    pool!.query('INSERT INTO project_roles (id, project_id, user_id, role_definition_id) VALUES (?, ?, ?, ?)', [
      createId(),
      projectId,
      userId,
      role[roleName],
    ])
  const setActive = (userId: string, active: boolean) => pool!.query('UPDATE users SET is_active = ? WHERE id = ?', [active ? 1 : 0, userId])

  /** A project with `caseCount` cases, made by the spec. */
  async function newProject(tag: string, caseCount: number): Promise<{ id: string; key: string; cases: string[] }> {
    const { createProject } = await import('./ProjectService')
    const { createCase } = await import('./TestCaseService')
    const slug = `spec-rh-${tag}-${stamp}`
    const id = (await createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug, name: slug })).id
    projectIds.push(id)
    const cases: string[] = []
    for (let i = 0; i < caseCount; i += 1) cases.push((await createCase({ actorId: SEED_ADMIN_ID, projectId: id, title: `RH ${tag} ${i}` })).id)
    return { id, key: slug.toUpperCase(), cases }
  }

  /** A run of `caseIds` whose run cases are all assigned to `assignee`, with `team` as its run team. */
  async function newRun(projectId: string, name: string, caseIds: string[], assignee: string, team: string[]): Promise<string> {
    const run = await runs.createRun({ projectId, createdBy: SEED_ADMIN_ID, name, caseIds, assigneeIds: team })
    await pool!.query('UPDATE test_run_cases SET assigned_to = ? WHERE test_run_id = ?', [assignee, run.id])
    return run.id
  }
  const close = (projectId: string, runId: string) => runs.updateRun({ actorId: SEED_ADMIN_ID, projectId, runId, status: 'sealed' })
  const archive = async (projectId: string, runId: string) => {
    await close(projectId, runId)
    await runs.updateRun({ actorId: SEED_ADMIN_ID, projectId, runId, status: 'archived' })
  }
  const recycle = (projectId: string, runId: string) => runs.recycleRun({ actorId: SEED_ADMIN_ID, projectId, runId })

  const runCasesOf = (runId: string, userId: string) =>
    count('SELECT COUNT(*) AS c FROM test_run_cases WHERE test_run_id = ? AND assigned_to = ?', [runId, userId])
  const teamOf = async (runId: string) =>
    (await query<{ user_id: string }>('SELECT user_id FROM run_assignees WHERE test_run_id = ?', [runId])).map((r) => r.user_id).sort()

  before(async () => {
    users = await import('./UserService')
    runs = await import('./TestRunService')
    for (const r of await query<{ id: string; name: string }>('SELECT id, name FROM role_definitions WHERE org_id = ?', [SEED_ORG_ID])) {
      role[r.name] = r.id
    }
  })

  after(async () => {
    if (projectIds.length > 0) {
      const { clearProjectContentData } = await import('../src/seed/clear')
      const { db } = await import('../src/index')
      await clearProjectContentData(db as never, projectIds)
      await pool!.query('DELETE FROM bulk_jobs WHERE project_id IN (?)', [projectIds])
      await pool!.query('DELETE FROM test_runs WHERE project_id IN (?)', [projectIds])
      await pool!.query('DELETE FROM test_cases WHERE project_id IN (?)', [projectIds])
      await pool!.query('DELETE FROM audit_log WHERE project_id IN (?)', [projectIds])
      await pool!.query('DELETE FROM ref_counters WHERE project_id IN (?)', [projectIds])
      await pool!.query('DELETE FROM project_roles WHERE project_id IN (?)', [projectIds])
      await pool!.query('DELETE FROM projects WHERE id IN (?)', [projectIds])
    }
    if (userIds.length > 0) {
      await pool!.query("DELETE FROM audit_log WHERE entity_type = 'user' AND entity_id IN (?)", [userIds])
      await pool!.query('DELETE FROM users WHERE id IN (?)', [userIds])
    }
    await pool?.end()
  })

  describe('Closed and Archived runs keep their people; the preview counts what moves (BUG-333, BUG-335, BUG-334)', () => {
    it('moves A1, A2 and A2’s team slot only; C, X and B keep their cases and team slots; a second pass moves 0', async () => {
      const p = await newProject('states', 4)
      const r = await newUser('r')
      const t = await newUser('t')
      for (const u of [r, t]) await member(p.id, u)
      const [c0, c1, c2] = p.cases
      // Three library cases on R.
      await pool!.query('UPDATE test_cases SET assigned_to = ? WHERE id IN (?)', [r, [c0, c1, c2]])
      const a1 = await newRun(p.id, 'A1 active', [c0!, c1!], r, [])
      const a2 = await newRun(p.id, 'A2 active', [c0!, c1!], r, [r])
      const c = await newRun(p.id, 'C closed', [c0!, c1!], r, [r])
      const x = await newRun(p.id, 'X archived', [c0!, c1!], r, [r])
      const b = await newRun(p.id, 'B recycled', [c0!, c1!], r, [r])
      await close(p.id, c)
      await archive(p.id, x)
      await recycle(p.id, b)
      await setActive(r, false) // removed

      const preview = await users.getUserHoldings({ actorId: SEED_ADMIN_ID, userId: r })
      assert.deepEqual(preview, {
        libraryCaseCount: 3,
        libraryCaseKeptCount: 0,
        runCaseCount: 4,
        runMembershipCount: 1,
        runCaseKeptCount: 6,
        runMembershipKeptCount: 3,
      })

      const result = await users.reassignUserHoldings({ actorId: SEED_ADMIN_ID, fromUserId: r, toUserId: t })
      assert.equal(result.libraryCasesReassigned, 3)
      assert.equal(result.libraryCasesKept, 0)
      assert.equal(result.runCasesReassigned, 4)
      assert.equal(result.runMembershipsReassigned, 1)
      assert.deepEqual(
        [...result.skippedSealedRuns].sort((m, n) => m.runId.localeCompare(n.runId)),
        [
          { runId: c, caseCount: 2, status: 'sealed' },
          { runId: x, caseCount: 2, status: 'archived' },
        ].sort((m, n) => m.runId.localeCompare(n.runId)),
      )

      // What SQL shows equals what the result says.
      assert.equal(await count('SELECT COUNT(*) AS c FROM test_cases WHERE project_id = ? AND assigned_to = ?', [p.id, t]), 3)
      assert.equal(await runCasesOf(a1, t), 2)
      assert.equal(await runCasesOf(a2, t), 2)
      assert.deepEqual(await teamOf(a2), [t])
      for (const kept of [c, x, b]) {
        assert.equal(await runCasesOf(kept, r), 2, 'the kept run’s cases stay on R')
        assert.deepEqual(await teamOf(kept), [r], 'the kept run’s team still names R')
      }

      const again = await users.getUserHoldings({ actorId: SEED_ADMIN_ID, userId: r })
      assert.deepEqual(again, { libraryCaseCount: 0, libraryCaseKeptCount: 0, runCaseCount: 0, runMembershipCount: 0, runCaseKeptCount: 6, runMembershipKeptCount: 3 })
      const second = await users.reassignUserHoldings({ actorId: SEED_ADMIN_ID, fromUserId: r, toUserId: t })
      assert.equal(second.libraryCasesReassigned + second.runCasesReassigned + second.runMembershipsReassigned, 0)
    })
  })

  describe('the team swap validates only the user it adds (BUG-332)', () => {
    it('a team [R, D] with D disabled becomes [D, T]; a team already holding T keeps one T; one audit row each', async () => {
      const p = await newProject('team', 1)
      const r = await newUser('r2')
      const t = await newUser('t2')
      const d = await newUser('d2')
      for (const u of [r, t, d]) await member(p.id, u)
      const withD = await newRun(p.id, 'Team with D', [p.cases[0]!], t, [r, d])
      const withT = await newRun(p.id, 'Team with T', [p.cases[0]!], t, [r, t])
      await setActive(d, false) // a disabled co-member
      await setActive(r, false) // removed

      const result = await users.reassignUserHoldings({ actorId: SEED_ADMIN_ID, fromUserId: r, toUserId: t })
      assert.equal(result.runMembershipsReassigned, 2)
      assert.deepEqual(await teamOf(withD), [d, t].sort(), 'D stays, T takes R’s slot')
      assert.deepEqual(await teamOf(withT), [t], 'T once, R gone')

      const audit = await query<{ old_value: unknown; new_value: unknown }>(
        "SELECT old_value, new_value FROM audit_log WHERE entity_id = ? AND action = 'run.assignees_changed' ORDER BY created_at DESC LIMIT 1",
        [withD],
      )
      const json = (v: unknown) => (typeof v === 'string' ? JSON.parse(v) : v) as { assigneeIds: string[] }
      assert.deepEqual(json(audit[0]!.old_value).assigneeIds.sort(), [r, d].sort())
      assert.deepEqual(json(audit[0]!.new_value).assigneeIds.sort(), [d, t].sort())
    })

    it('without the flag (the service default), setRunAssignees refuses a team holding a disabled user', async () => {
      const p = await newProject('team-edit', 1)
      const t = await newUser('t3')
      const d = await newUser('d3')
      for (const u of [t, d]) await member(p.id, u)
      const run = await newRun(p.id, 'Edit run team', [p.cases[0]!], t, [d])
      await setActive(d, false)
      await assert.rejects(
        runs.setRunAssignees({ actorId: SEED_ADMIN_ID, projectId: p.id, runId: run, assigneeIds: [d, t] }),
        (err: unknown) => (err as { code?: string }).code === 'INVALID_ASSIGNEES',
      )
      assert.deepEqual(await teamOf(run), [d])
    })

    it('a team save keeps a member disabled since and adds an active one (BUG-404)', async () => {
      const p = await newProject('team-keep', 1)
      const d = await newUser('b404d')
      const t = await newUser('b404t')
      const u = await newUser('b404u')
      const x = await newUser('b404x')
      for (const id of [d, t, u, x]) await member(p.id, id)
      const run = await newRun(p.id, 'Team keeps D', [p.cases[0]!], t, [d, t])
      await setActive(d, false)
      await setActive(x, false)

      const result = await runs.setRunAssignees({
        actorId: SEED_ADMIN_ID,
        projectId: p.id,
        runId: run,
        assigneeIds: [d, t, u],
        validateOnlyAdded: true,
      })
      assert.deepEqual(await teamOf(run), [d, t, u].sort())
      assert.ok(result.assignees.some((a) => a.userId === d && a.name === 'Spec Reassign b404d'), 'D comes back with its name')
      const audit = await query<{ old_value: unknown; new_value: unknown }>(
        "SELECT old_value, new_value FROM audit_log WHERE entity_id = ? AND action = 'run.assignees_changed'",
        [run],
      )
      const json = (v: unknown) => (typeof v === 'string' ? JSON.parse(v) : v) as { assigneeIds: string[] }
      assert.equal(audit.length, 1)
      assert.deepEqual(json(audit[0]!.old_value).assigneeIds.sort(), [d, t].sort())
      assert.deepEqual(json(audit[0]!.new_value).assigneeIds.sort(), [d, t, u].sort())

      // Adding a disabled user who isn't on the team is still refused, naming only them.
      await assert.rejects(
        runs.setRunAssignees({ actorId: SEED_ADMIN_ID, projectId: p.id, runId: run, assigneeIds: [d, x], validateOnlyAdded: true }),
        (err: unknown) => {
          const e = err as { code?: string; message?: string }
          return e.code === 'INVALID_ASSIGNEES' && !!e.message?.includes(x) && !e.message.includes(d)
        },
      )
      assert.deepEqual(await teamOf(run), [d, t, u].sort())
    })

    it('with the flag, an inactive target is still refused', async () => {
      const p = await newProject('team-target', 1)
      const r = await newUser('r4')
      const t = await newUser('t4')
      for (const u of [r, t]) await member(p.id, u)
      const run = await newRun(p.id, 'Inactive target', [p.cases[0]!], r, [r])
      await setActive(t, false)
      await assert.rejects(
        runs.setRunAssignees({ actorId: SEED_ADMIN_ID, projectId: p.id, runId: run, assigneeIds: [t], validateOnlyAdded: true }),
        (err: unknown) => (err as { code?: string }).code === 'INVALID_ASSIGNEES',
      )
      assert.deepEqual(await teamOf(run), [r])
    })
  })

  describe('work in archived or deleting projects, and cases in the Recycle Bin, stay with the user (BUG-408)', () => {
    it('moves only the active project’s live work; the preview and the result count the rest as kept; no 403', async () => {
      const p1 = await newProject('active', 3)
      const p2 = await newProject('archived', 2)
      const p3 = await newProject('deleting', 2)
      const r = await newUser('r7')
      const t = await newUser('t7')
      for (const p of [p1, p2, p3]) await member(p.id, r)
      await member(p1.id, t) // T is a member of the active project only
      // R holds one library case and one Active run (a run case and a team slot) in each project, and a case in P1's bin.
      await pool!.query('UPDATE test_cases SET assigned_to = ? WHERE id IN (?)', [r, [p1.cases[0], p1.cases[2], p2.cases[0], p3.cases[0]]])
      const run1 = await newRun(p1.id, 'P1 active', [p1.cases[1]!], r, [r])
      const run2 = await newRun(p2.id, 'P2 active', [p2.cases[1]!], r, [r])
      const run3 = await newRun(p3.id, 'P3 active', [p3.cases[1]!], r, [r])
      const { recycleCase } = await import('./TestCaseService')
      await recycleCase({ actorId: SEED_ADMIN_ID, projectId: p1.id, caseId: p1.cases[2]! })
      const { archiveProject } = await import('./ProjectArchiveService')
      await archiveProject({ actorId: SEED_ADMIN_ID, projectId: p2.id })
      // The project delete job sets `deleting` while it runs; set it directly here, as the job would.
      await pool!.query("UPDATE projects SET status = 'deleting' WHERE id = ?", [p3.id])
      await setActive(r, false) // removed

      // (1) The preview: only P1's live case and P1's run work move.
      const preview = await users.getUserHoldings({ actorId: SEED_ADMIN_ID, userId: r })
      assert.deepEqual(preview, {
        libraryCaseCount: 1,
        libraryCaseKeptCount: 3,
        runCaseCount: 1,
        runMembershipCount: 1,
        runCaseKeptCount: 2,
        runMembershipKeptCount: 2,
      })

      // (2) The move succeeds (no 403, no ASSIGNEE_NOT_MEMBER) and moves only P1's live work.
      const result = await users.reassignUserHoldings({ actorId: SEED_ADMIN_ID, fromUserId: r, toUserId: t })
      assert.equal(result.libraryCasesReassigned, 1)
      assert.equal(result.runCasesReassigned, 1)
      assert.equal(result.runMembershipsReassigned, 1)
      // (3) The kept library count is the preview's.
      assert.equal(result.libraryCasesKept, 3)
      assert.deepEqual(result.skippedSealedRuns, [], 'runs in non-active projects are not listed as Closed or Archived runs')

      const assigneeOf = async (caseId: string) =>
        (await query<{ assigned_to: string | null }>('SELECT assigned_to FROM test_cases WHERE id = ?', [caseId]))[0]!.assigned_to
      assert.equal(await assigneeOf(p1.cases[0]!), t, 'P1’s live case moved')
      assert.equal(await assigneeOf(p1.cases[2]!), r, 'the Recycle Bin case stays')
      assert.equal(await assigneeOf(p2.cases[0]!), r, 'the archived project’s case stays')
      assert.equal(await assigneeOf(p3.cases[0]!), r, 'the deleting project’s case stays')
      assert.equal(await runCasesOf(run1, t), 1)
      assert.deepEqual(await teamOf(run1), [t])
      for (const kept of [run2, run3]) {
        assert.equal(await runCasesOf(kept, r), 1, 'a non-active project’s run cases stay on R')
        assert.deepEqual(await teamOf(kept), [r], 'a non-active project’s run team still names R')
      }

      const [row] = await query<{ new_value: unknown }>(
        "SELECT new_value FROM audit_log WHERE entity_type = 'user' AND entity_id = ? AND action = 'user.reassigned'",
        [r],
      )
      const audit = (typeof row!.new_value === 'string' ? JSON.parse(row!.new_value) : row!.new_value) as Record<string, unknown>
      assert.equal(audit.libraryCasesKept, 3, 'the audit row carries the kept count')
    })
  })

  describe('the result reports every kind of kept work, from the rows it moves (BUG-418)', () => {
    const userReassignedRows = async (userId: string) =>
      (
        await query<{ new_value: unknown }>(
          "SELECT new_value FROM audit_log WHERE entity_type = 'user' AND entity_id = ? AND action = 'user.reassigned' ORDER BY created_at, id",
          [userId],
        )
      ).map((row) => (typeof row.new_value === 'string' ? JSON.parse(row.new_value) : row.new_value) as Record<string, unknown>)

    it('the run kept counts equal the preview’s, for every kept reason; the audit row carries them; kept rows stay on R', async () => {
      const p1 = await newProject('kept', 2)
      const p2 = await newProject('kept-archived', 1)
      const r = await newUser('r8')
      const t = await newUser('t8')
      for (const u of [r, t]) await member(p1.id, u)
      await member(p2.id, r)
      const [c0, c1] = p1.cases
      const active = await newRun(p1.id, 'A active', [c0!, c1!], r, [r])
      const closed = await newRun(p1.id, 'C closed', [c0!, c1!], r, [r])
      const archived = await newRun(p1.id, 'X archived', [c0!, c1!], r, [r])
      const binned = await newRun(p1.id, 'B recycled', [c0!, c1!], r, [r])
      const building = await newRun(p1.id, 'G building', [c0!], r, [r])
      const inArchivedProject = await newRun(p2.id, 'Q active, archived project', [p2.cases[0]!], r, [r])
      await close(p1.id, closed)
      await archive(p1.id, archived)
      await recycle(p1.id, binned)
      // A run still being built is archived with recycled_at set and no recycled_by (TestRunService BUILDING_RUN).
      await pool!.query("UPDATE test_runs SET status = 'archived', recycled_at = NOW(), recycled_by = NULL WHERE id = ?", [building])
      const { archiveProject } = await import('./ProjectArchiveService')
      await archiveProject({ actorId: SEED_ADMIN_ID, projectId: p2.id })
      await setActive(r, false)

      const preview = await users.getUserHoldings({ actorId: SEED_ADMIN_ID, userId: r })
      assert.deepEqual(
        { runCaseCount: preview.runCaseCount, runMembershipCount: preview.runMembershipCount },
        { runCaseCount: 2, runMembershipCount: 1 },
      )
      const result = await users.reassignUserHoldings({ actorId: SEED_ADMIN_ID, fromUserId: r, toUserId: t })
      // (1) Every kept reason, as the preview counts them: C 2 + X 2 + B 2 + G 1 + Q 1 run cases; 5 team slots.
      assert.deepEqual(
        { runCasesKept: result.runCasesKept, runMembershipsKept: result.runMembershipsKept },
        { runCasesKept: preview.runCaseKeptCount, runMembershipsKept: preview.runMembershipKeptCount },
        'the result’s run kept counts are the preview’s',
      )
      assert.deepEqual({ runCasesKept: result.runCasesKept, runMembershipsKept: result.runMembershipsKept }, { runCasesKept: 8, runMembershipsKept: 5 })
      assert.equal(result.runCasesReassigned, 2)
      assert.equal(result.runMembershipsReassigned, 1)
      // skippedSealedRuns keeps its meaning: Closed and Archived runs of active projects only.
      assert.deepEqual(
        [...result.skippedSealedRuns].sort((m, n) => m.runId.localeCompare(n.runId)),
        [
          { runId: closed, caseCount: 2, status: 'sealed' },
          { runId: archived, caseCount: 2, status: 'archived' },
        ].sort((m, n) => m.runId.localeCompare(n.runId)),
      )
      // Nothing that isn't movable was written.
      assert.equal(await runCasesOf(active, t), 2)
      assert.deepEqual(await teamOf(active), [t])
      for (const [kept, n] of [[closed, 2], [archived, 2], [binned, 2], [building, 1], [inArchivedProject, 1]] as const) {
        assert.equal(await runCasesOf(kept, r), n, 'a kept run’s cases stay on R')
        assert.deepEqual(await teamOf(kept), [r], 'a kept run’s team still names R')
      }
      // (2) The audit row carries both.
      const [audit] = await userReassignedRows(r)
      assert.equal(audit?.runCasesKept, 8)
      assert.equal(audit?.runMembershipsKept, 5)
    })

    it('a project archived while the Reassign runs is counted once: kept, not neither', async () => {
      const p1 = await newProject('race-a1', 1)
      const p3 = await newProject('race-a3', 2)
      const r = await newUser('r9')
      const t = await newUser('t9')
      for (const p of [p1, p3]) for (const u of [r, t]) await member(p.id, u)
      await pool!.query('UPDATE test_cases SET assigned_to = ? WHERE id IN (?)', [r, [...p1.cases, ...p3.cases]])
      await setActive(r, false)
      const total = await count('SELECT COUNT(*) AS c FROM test_cases WHERE assigned_to = ?', [r])
      const { archiveProject } = await import('./ProjectArchiveService')

      const result = await users.reassignUserHoldings(
        { actorId: SEED_ADMIN_ID, fromUserId: r, toUserId: t },
        { beforeStep: async (step) => { if (step === 'library') await archiveProject({ actorId: SEED_ADMIN_ID, projectId: p3.id }) } },
      )
      // (3) Every library case is either moved or kept, once.
      assert.deepEqual(
        { reassigned: result.libraryCasesReassigned, kept: result.libraryCasesKept, sum: result.libraryCasesReassigned + result.libraryCasesKept },
        { reassigned: 1, kept: 2, sum: total },
      )
      assert.equal(await count('SELECT COUNT(*) AS c FROM test_cases WHERE project_id = ? AND assigned_to = ?', [p3.id, r]), 2, 'P3’s cases stay on R')
    })

    it('a project restored while the Reassign runs is counted once: moved, not also kept', async () => {
      const p1 = await newProject('race-r1', 1)
      const p3 = await newProject('race-r3', 2)
      const r = await newUser('r10')
      const t = await newUser('t10')
      for (const p of [p1, p3]) for (const u of [r, t]) await member(p.id, u)
      await pool!.query('UPDATE test_cases SET assigned_to = ? WHERE id IN (?)', [r, [...p1.cases, ...p3.cases]])
      const { archiveProject, restoreProject } = await import('./ProjectArchiveService')
      await archiveProject({ actorId: SEED_ADMIN_ID, projectId: p3.id })
      await setActive(r, false)
      const total = await count('SELECT COUNT(*) AS c FROM test_cases WHERE assigned_to = ?', [r])

      const result = await users.reassignUserHoldings(
        { actorId: SEED_ADMIN_ID, fromUserId: r, toUserId: t },
        { beforeStep: async (step) => { if (step === 'library') await restoreProject({ actorId: SEED_ADMIN_ID, projectId: p3.id }) } },
      )
      assert.deepEqual(
        { reassigned: result.libraryCasesReassigned, kept: result.libraryCasesKept, sum: result.libraryCasesReassigned + result.libraryCasesKept },
        { reassigned: 3, kept: 0, sum: total },
      )
      assert.equal(await count('SELECT COUNT(*) AS c FROM test_cases WHERE project_id = ? AND assigned_to = ?', [p3.id, t]), 2, 'P3’s cases moved to T')
    })
  })

  describe('check first, record what moved, safe to repeat (BUG-331)', () => {
    type Holdings = { library: number; runCases: number; team: number }
    const holdingsOf = async (userId: string, projectIds: string[]): Promise<Holdings> => ({
      library: await count('SELECT COUNT(*) AS c FROM test_cases WHERE assigned_to = ? AND project_id IN (?)', [userId, projectIds]),
      runCases: await count(
        'SELECT COUNT(*) AS c FROM test_run_cases rc JOIN test_runs r ON r.id = rc.test_run_id WHERE rc.assigned_to = ? AND r.project_id IN (?)',
        [userId, projectIds],
      ),
      team: await count(
        'SELECT COUNT(*) AS c FROM run_assignees ra JOIN test_runs r ON r.id = ra.test_run_id WHERE ra.user_id = ? AND r.project_id IN (?)',
        [userId, projectIds],
      ),
    })
    const reassignedRows = async (userId: string) =>
      (
        await query<{ new_value: unknown }>(
          "SELECT new_value FROM audit_log WHERE entity_type = 'user' AND entity_id = ? AND action = 'user.reassigned' ORDER BY created_at, id",
          [userId],
        )
      ).map((row) => (typeof row.new_value === 'string' ? JSON.parse(row.new_value) : row.new_value) as Record<string, unknown>)

    it('a target who is not a member of every project is refused up front, naming it; nothing moves, no audit row', async () => {
      const p1 = await newProject('member-in', 2)
      const p2 = await newProject('member-out', 2)
      const r = await newUser('r5')
      const t = await newUser('t5')
      await member(p1.id, r)
      await member(p2.id, r)
      await member(p1.id, t) // T is not a member of P2
      await pool!.query('UPDATE test_cases SET assigned_to = ? WHERE id IN (?)', [r, [p1.cases[0], p2.cases[0]]])
      await newRun(p1.id, 'P1 active', [p1.cases[1]!], r, [r])
      await newRun(p2.id, 'P2 active', [p2.cases[1]!], r, [r])
      await setActive(r, false)
      const before = { r: await holdingsOf(r, [p1.id, p2.id]), t: await holdingsOf(t, [p1.id, p2.id]) }

      await assert.rejects(users.reassignUserHoldings({ actorId: SEED_ADMIN_ID, fromUserId: r, toUserId: t }), (err: unknown) => {
        const e = err as { code?: string; message?: string }
        return (
          e.code === 'ASSIGNEE_NOT_MEMBER' &&
          e.message === `The target user is not an active member of: ${p2.key}. Add them to those projects first, then reassign.`
        )
      })
      assert.deepEqual({ r: await holdingsOf(r, [p1.id, p2.id]), t: await holdingsOf(t, [p1.id, p2.id]) }, before, 'nothing moved')
      assert.deepEqual(await reassignedRows(r), [], 'no user.reassigned row')
    })

    it('a failure after the check records what moved (partial) and says so; running again finishes, moving nothing twice', async () => {
      const p = await newProject('partial', 2)
      const r = await newUser('r6')
      const t = await newUser('t6')
      for (const u of [r, t]) await member(p.id, u)
      await pool!.query('UPDATE test_cases SET assigned_to = ? WHERE id IN (?)', [r, p.cases])
      const run = await newRun(p.id, 'Partial active', p.cases, r, [r])
      await setActive(r, false)

      await assert.rejects(
        users.reassignUserHoldings(
          { actorId: SEED_ADMIN_ID, fromUserId: r, toUserId: t },
          {
            beforeStep: async (step) => {
              if (step === 'memberships') throw new Error('spec: stopped before the team step')
            },
          },
        ),
        (err: unknown) => {
          const e = err as { code?: string; message?: string }
          return (
            e.code === 'REASSIGN_INCOMPLETE' &&
            e.message ===
              'Reassigned 2 library cases, 2 run cases and 0 team memberships, then stopped: spec: stopped before the team step. Run Reassign again to finish; what already moved stays moved.'
          )
        },
      )
      assert.deepEqual(await holdingsOf(t, [p.id]), { library: 2, runCases: 2, team: 0 })
      assert.deepEqual(await teamOf(run), [r])
      const [partial] = await reassignedRows(r)
      assert.equal(partial?.partial, true)
      assert.equal(partial?.failedStep, 'memberships')
      assert.equal(partial?.libraryCasesReassigned, 2)
      assert.equal(partial?.runCasesReassigned, 2)
      assert.equal(partial?.runMembershipsReassigned, 0)
      assert.equal(partial?.error, 'spec: stopped before the team step')
      assert.equal(partial?.toUserId, t)

      const second = await users.reassignUserHoldings({ actorId: SEED_ADMIN_ID, fromUserId: r, toUserId: t })
      assert.deepEqual(
        [second.libraryCasesReassigned, second.runCasesReassigned, second.runMembershipsReassigned],
        [0, 0, 1],
        'only what was left',
      )
      assert.deepEqual(await holdingsOf(t, [p.id]), { library: 2, runCases: 2, team: 1 }, 'nothing twice')
      assert.deepEqual(await holdingsOf(r, [p.id]), { library: 0, runCases: 0, team: 0 })
      const rows = await reassignedRows(r)
      assert.equal(rows.length, 2)
      assert.equal(rows[1]?.partial, undefined, 'a success writes the row as before')
      assert.equal(rows[1]?.runMembershipsReassigned, 1)
    })
  })
  describe('Reassign and cross-project Moves take turns (BUG-419)', () => {
    /** A cross-project move job out of `projectId`, inserted as a row the drain never claims (no app server runs). */
    async function moveJob(projectId: string, targetProjectId: string, status = 'queued'): Promise<string> {
      const id = createId()
      await pool!.query(
        `INSERT INTO bulk_jobs (id, project_id, actor_id, job_type, payload, status, ready, attempts)
         VALUES (?, ?, ?, 'bulk_cases', ?, ?, 1, 0)`,
        [id, projectId, SEED_ADMIN_ID, JSON.stringify({ action: 'move', scope: 'project', targetProjectId, folderId: null }), status],
      )
      return id
    }
    const reassignedCount = async (userId: string) =>
      count("SELECT COUNT(*) AS c FROM audit_log WHERE entity_type = 'user' AND entity_id = ? AND action = 'user.reassigned'", [userId])
    const assigneeOf = async (caseId: string) =>
      (await query<{ assigned_to: string | null; project_id: string }>('SELECT assigned_to, project_id FROM test_cases WHERE id = ?', [caseId]))[0]!

    it('(1) is refused while a move job runs out of a project where the user holds cases; nothing moves; then succeeds', async () => {
      const p1 = await newProject('mv-src', 2)
      const p4 = await newProject('mv-dst', 1)
      const r = await newUser('r11')
      const t = await newUser('t11')
      for (const u of [r, t]) await member(p1.id, u)
      await member(p4.id, t)
      await pool!.query('UPDATE test_cases SET assigned_to = ? WHERE id IN (?)', [r, p1.cases])
      await setActive(r, false)
      const job = await moveJob(p1.id, p4.id)

      await assert.rejects(users.reassignUserHoldings({ actorId: SEED_ADMIN_ID, fromUserId: r, toUserId: t }), (err: unknown) => {
        const e = err as { code?: string; message?: string }
        return (
          e.code === 'JOB_IN_PROGRESS' &&
          e.message === `A background move of test cases in ${p1.key} is still running. Try again when it finishes.`
        )
      })
      assert.equal(await count('SELECT COUNT(*) AS c FROM test_cases WHERE project_id = ? AND assigned_to = ?', [p1.id, r]), 2, 'nothing moved')
      assert.equal(await reassignedCount(r), 0, 'no user.reassigned row')

      await pool!.query("UPDATE bulk_jobs SET status = 'succeeded' WHERE id = ?", [job])
      const result = await users.reassignUserHoldings({ actorId: SEED_ADMIN_ID, fromUserId: r, toUserId: t })
      assert.equal(result.libraryCasesReassigned, 2)
      assert.equal(await count('SELECT COUNT(*) AS c FROM test_cases WHERE project_id = ? AND assigned_to = ?', [p1.id, t]), 2)
    })

    it('(2) a move job in a project where the user holds nothing, or a move within one project, does not refuse', async () => {
      const p1 = await newProject('mv-own', 1)
      const p2 = await newProject('mv-other', 1)
      const r = await newUser('r12')
      const t = await newUser('t12')
      for (const u of [r, t]) await member(p1.id, u)
      await pool!.query('UPDATE test_cases SET assigned_to = ? WHERE id IN (?)', [r, p1.cases])
      await setActive(r, false)
      await moveJob(p2.id, p1.id) // out of P2, where R holds nothing
      await moveJob(p1.id, p1.id) // not cross-project
      const result = await users.reassignUserHoldings({ actorId: SEED_ADMIN_ID, fromUserId: r, toUserId: t })
      assert.equal(result.libraryCasesReassigned, 1)
    })

    it('(3) an assign made between a move chunk’s read and its write survives the move', async () => {
      const p1 = await newProject('mv-race-src', 1)
      const p4 = await newProject('mv-race-dst', 1)
      const r = await newUser('r13')
      const t = await newUser('t13')
      for (const u of [r, t]) await member(p1.id, u)
      await member(p4.id, t)
      const c = p1.cases[0]!
      await pool!.query('UPDATE test_cases SET assigned_to = ? WHERE id = ?', [r, c])
      await setActive(r, false)
      const cases = await import('./TestCaseService')
      const moved = await cases.moveCasesToProject(
        { actorId: SEED_ADMIN_ID, projectId: p1.id, targetProjectId: p4.id, targetFolderId: null, caseIds: [c], inline: true },
        {
          beforeChunkWrite: async () => {
            await cases.bulkUpdateCases({ actorId: SEED_ADMIN_ID, projectId: p1.id, caseIds: [c], action: 'assign', assignedTo: t })
          },
        },
      )
      assert.deepEqual(await assigneeOf(c), { assigned_to: t, project_id: p4.id }, 'C is in P4, on T')
      assert.equal(moved.transfer.assigneesCleared, 0)
    })

    it('(4) the same with T not a member of the target: the move clears it by its usual rule', async () => {
      const p1 = await newProject('mv-clear-src', 1)
      const p4 = await newProject('mv-clear-dst', 1)
      const r = await newUser('r14')
      const t = await newUser('t14')
      for (const u of [r, t]) await member(p1.id, u)
      const c = p1.cases[0]!
      await pool!.query('UPDATE test_cases SET assigned_to = ? WHERE id = ?', [r, c])
      await setActive(r, false)
      const cases = await import('./TestCaseService')
      const moved = await cases.moveCasesToProject(
        { actorId: SEED_ADMIN_ID, projectId: p1.id, targetProjectId: p4.id, targetFolderId: null, caseIds: [c], inline: true },
        {
          beforeChunkWrite: async () => {
            await cases.bulkUpdateCases({ actorId: SEED_ADMIN_ID, projectId: p1.id, caseIds: [c], action: 'assign', assignedTo: t })
          },
        },
      )
      assert.deepEqual(await assigneeOf(c), { assigned_to: null, project_id: p4.id }, 'C is in P4, Unassigned')
      assert.equal(moved.transfer.assigneesCleared, 1)
    })
  })
})
