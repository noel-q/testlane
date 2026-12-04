/**
 * A schedule's default assignee (BUG-552) and a plan's owner and assignees (BUG-557) come from the project's org,
 * the run-assignee rule (WI-109): another org's user, and an inactive user of the org, are refused with
 * INVALID_ASSIGNEES on create (plans: small and building) and on edit, writing nothing; a member of the org and a
 * Super Admin from another home org pass; only newly chosen users are checked, so a schedule or plan whose user was
 * later deactivated still saves.
 * Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts). Uses DP; removes every
 * schedule, plan and user it makes.
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/assignees-org.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createId } from '../src/utils/id'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

const DP = '01SEED00000000000000000016'
const SEED_EDITOR_ID = '01SEED00000000000000000006' // Owen, a DP member

describe('schedule and plan users in the project org (BUG-552, BUG-557)', { skip }, () => {
  let schedules: typeof import('./ScheduledRunService')
  let plans: typeof import('./TestPlanService')
  let orgs: typeof import('./OrganisationService')
  const stamp = Date.now().toString(36)
  let otherOrg = ''
  const otherUser = createId()
  const otherSuperAdmin = createId()
  const inactiveOrgUser = createId()
  const leaverOrgUser = createId() // active when chosen, deactivated later
  const madeSchedules: string[] = []
  const madePlans: string[] = []
  const title = (what: string) => `Spec assignees-org ${what} ${stamp}`

  async function rows<T>(query: string, params: unknown[]): Promise<T[]> {
    const [result] = await pool!.query(query, params)
    return result as T[]
  }
  async function count(query: string, params: unknown[]): Promise<number> {
    const [r] = await rows<{ n: number }>(query, params)
    return Number(r.n)
  }
  const invalid = (err: unknown) => (err as { code?: string }).code === 'INVALID_ASSIGNEES'
  const scheduleCount = () => count('SELECT COUNT(*) n FROM scheduled_runs WHERE project_id = ?', [DP])
  const planCount = () => count('SELECT COUNT(*) n FROM test_plans WHERE project_id = ?', [DP])
  const auditCount = () => count('SELECT COUNT(*) n FROM audit_log WHERE project_id = ?', [DP])
  const jobCount = () => count('SELECT COUNT(*) n FROM bulk_jobs WHERE project_id = ?', [DP])

  async function makeSchedule(defaultAssignee: string | null): Promise<string> {
    const s = await schedules.createScheduledRun({
      actorId: SEED_ADMIN_ID,
      projectId: DP,
      name: title('schedule'),
      cadence: 'weekly',
      nextFireAt: new Date(Date.now() + 30 * 86_400_000),
      defaultAssignee,
      active: false,
    })
    madeSchedules.push(s.id)
    return s.id
  }
  async function makePlan(input: { ownerId?: string; assigneeIds?: string[] }): Promise<string> {
    const p = await plans.createPlan({ actorId: SEED_ADMIN_ID, projectId: DP, title: title('plan'), ...input })
    madePlans.push(p.id)
    return p.id
  }

  before(async () => {
    schedules = await import('./ScheduledRunService')
    plans = await import('./TestPlanService')
    orgs = await import('./OrganisationService')
    otherOrg = (await orgs.createOrganisation({ actorId: SEED_ADMIN_ID, name: 'Spec Plan Assignee Org', slug: `spec-plan-assign-${stamp}` })).id
    const role = async (org: string, name: string) =>
      (await rows<{ id: string }>('SELECT id FROM role_definitions WHERE org_id = ? AND name = ?', [org, name]))[0].id
    await pool!.query(
      `INSERT INTO users (id, org_id, email, name, role_definition_id, is_active) VALUES
        (?, ?, ?, 'Spec other-org user', ?, 1),
        (?, ?, ?, 'Spec other-org Super Admin', ?, 1),
        (?, ?, ?, 'Spec inactive org user', ?, 0),
        (?, ?, ?, 'Spec leaver org user', ?, 1)`,
      [
        otherUser, otherOrg, `spec-plan-assign-user-${stamp}@example.test`, await role(otherOrg, 'Editor'),
        otherSuperAdmin, otherOrg, `spec-plan-assign-sa-${stamp}@example.test`, await role(otherOrg, 'Super Admin'),
        inactiveOrgUser, SEED_ORG_ID, `spec-plan-assign-inactive-${stamp}@example.test`, await role(SEED_ORG_ID, 'Editor'),
        leaverOrgUser, SEED_ORG_ID, `spec-plan-assign-leaver-${stamp}@example.test`, await role(SEED_ORG_ID, 'Editor'),
      ],
    )
  })

  after(async () => {
    try {
      if (madeSchedules.length > 0) {
        await pool!.query('DELETE FROM scheduled_runs WHERE id IN (?)', [madeSchedules])
        await pool!.query('DELETE FROM audit_log WHERE entity_id IN (?)', [madeSchedules])
      }
      if (madePlans.length > 0) {
        await pool!.query('DELETE FROM test_plans WHERE id IN (?)', [madePlans])
        await pool!.query('DELETE FROM audit_log WHERE entity_id IN (?)', [madePlans])
      }
    } finally {
      // Always runs, so a failed setup never leaves the org or users behind, or the pool open.
      await pool!.query('DELETE FROM users WHERE id IN (?)', [[otherUser, otherSuperAdmin, inactiveOrgUser, leaverOrgUser]])
      await pool!.query('DELETE FROM audit_log WHERE org_id = ?', [otherOrg])
      await pool!.query('DELETE FROM role_definitions WHERE org_id = ?', [otherOrg])
      await pool!.query('DELETE FROM organisations WHERE id = ?', [otherOrg])
      await pool?.end()
    }
  })

  it("BUG-552: refuses another org's user and an inactive org user as a schedule's default assignee on create, writing nothing", async () => {
    const [schedulesBefore, auditBefore] = [await scheduleCount(), await auditCount()]
    for (const id of [otherUser, inactiveOrgUser]) {
      await assert.rejects(() => makeSchedule(id), invalid)
    }
    assert.equal(await scheduleCount(), schedulesBefore)
    assert.equal(await auditCount(), auditBefore)
  })

  it("BUG-552: refuses another org's user and an inactive org user as a schedule's default assignee on edit, leaving it unchanged", async () => {
    const id = await makeSchedule(SEED_EDITOR_ID)
    const auditBefore = await auditCount()
    for (const bad of [otherUser, inactiveOrgUser]) {
      await assert.rejects(
        () => schedules.updateScheduledRun({ actorId: SEED_ADMIN_ID, projectId: DP, scheduleId: id, patch: { defaultAssignee: bad, name: 'changed' } }),
        invalid,
      )
    }
    const [row] = await rows<{ default_assignee: string | null; name: string }>('SELECT default_assignee, name FROM scheduled_runs WHERE id = ?', [id])
    assert.equal(row.default_assignee, SEED_EDITOR_ID)
    assert.equal(row.name, title('schedule'))
    assert.equal(await auditCount(), auditBefore)
  })

  it('BUG-552: a member, a Super Admin of another home org and null pass as default assignee', async () => {
    const id = await makeSchedule(otherSuperAdmin)
    const made = await rows<{ default_assignee: string | null }>('SELECT default_assignee FROM scheduled_runs WHERE id = ?', [id])
    assert.equal(made[0].default_assignee, otherSuperAdmin)
    const toMember = await schedules.updateScheduledRun({ actorId: SEED_ADMIN_ID, projectId: DP, scheduleId: id, patch: { defaultAssignee: SEED_EDITOR_ID } })
    assert.equal(toMember.defaultAssignee, SEED_EDITOR_ID)
    const cleared = await schedules.updateScheduledRun({ actorId: SEED_ADMIN_ID, projectId: DP, scheduleId: id, patch: { defaultAssignee: null } })
    assert.equal(cleared.defaultAssignee, null)
    const none = await makeSchedule(null)
    assert.ok(none)
  })

  it("BUG-557: refuses another org's user and an inactive org user as a plan's owner or assignee on create, writing nothing", async () => {
    const [plansBefore, auditBefore] = [await planCount(), await auditCount()]
    for (const bad of [otherUser, inactiveOrgUser]) {
      await assert.rejects(() => makePlan({ ownerId: bad }), invalid)
      await assert.rejects(() => makePlan({ assigneeIds: [SEED_EDITOR_ID, bad] }), invalid)
    }
    assert.equal(await planCount(), plansBefore)
    assert.equal(await auditCount(), auditBefore)
  })

  it('BUG-557: a building create refuses them before its transaction, queuing no job', async () => {
    const [plansBefore, auditBefore, jobsBefore] = [await planCount(), await auditCount(), await jobCount()]
    let enqueued = 0
    const enqueue = async () => {
      enqueued += 1
      return { id: 'never' }
    }
    for (const bad of [otherUser, inactiveOrgUser]) {
      await assert.rejects(() => plans.createBuildingPlan({ actorId: SEED_ADMIN_ID, projectId: DP, title: title('building'), ownerId: bad }, enqueue), invalid)
      await assert.rejects(
        () => plans.createBuildingPlan({ actorId: SEED_ADMIN_ID, projectId: DP, title: title('building'), assigneeIds: [bad] }, enqueue),
        invalid,
      )
    }
    assert.equal(enqueued, 0)
    assert.equal(await planCount(), plansBefore)
    assert.equal(await auditCount(), auditBefore)
    assert.equal(await jobCount(), jobsBefore)
  })

  it("BUG-557: refuses them as a plan's new owner or a new assignee on edit, leaving the plan unchanged", async () => {
    const id = await makePlan({ assigneeIds: [SEED_EDITOR_ID] })
    const before = (await rows<{ owner_id: string; assignee_ids: string; title: string }>('SELECT owner_id, assignee_ids, title FROM test_plans WHERE id = ?', [id]))[0]
    const auditBefore = await auditCount()
    for (const bad of [otherUser, inactiveOrgUser]) {
      await assert.rejects(() => plans.updatePlan({ actorId: SEED_ADMIN_ID, projectId: DP, planId: id, patch: { ownerId: bad, title: 'changed' } }), invalid)
      await assert.rejects(
        () => plans.updatePlan({ actorId: SEED_ADMIN_ID, projectId: DP, planId: id, patch: { assigneeIds: [SEED_EDITOR_ID, bad, bad] } }),
        invalid,
      )
    }
    const afterRow = (await rows<{ owner_id: string; assignee_ids: string; title: string }>('SELECT owner_id, assignee_ids, title FROM test_plans WHERE id = ?', [id]))[0]
    assert.deepEqual(afterRow, before)
    assert.equal(await auditCount(), auditBefore)
  })

  it('BUG-557: members and a Super Admin of another home org pass; an omitted owner defaults to the actor; duplicates are fine', async () => {
    const id = await makePlan({ ownerId: SEED_EDITOR_ID, assigneeIds: [otherSuperAdmin, SEED_EDITOR_ID, SEED_EDITOR_ID] })
    const made = await plans.getPlanSummary(SEED_ADMIN_ID, DP, id)
    assert.equal(made.ownerId, SEED_EDITOR_ID)
    const defaulted = await makePlan({})
    const [row] = await rows<{ owner_id: string }>('SELECT owner_id FROM test_plans WHERE id = ?', [defaulted])
    assert.equal(row.owner_id, SEED_ADMIN_ID)
    const edited = await plans.updatePlan({ actorId: SEED_ADMIN_ID, projectId: DP, planId: id, patch: { ownerId: otherSuperAdmin, assigneeIds: [SEED_ADMIN_ID] } })
    assert.equal(edited.ownerId, otherSuperAdmin)
  })

  it('BUG-552, BUG-557: a schedule or plan whose user was later deactivated still saves a title-only edit and its stored value', async () => {
    const scheduleId = await makeSchedule(leaverOrgUser)
    const planId = await makePlan({ ownerId: leaverOrgUser, assigneeIds: [leaverOrgUser, SEED_EDITOR_ID] })
    await pool!.query('UPDATE users SET is_active = 0 WHERE id = ?', [leaverOrgUser])

    await schedules.updateScheduledRun({ actorId: SEED_ADMIN_ID, projectId: DP, scheduleId, patch: { name: title('schedule renamed') } })
    const kept = await schedules.updateScheduledRun({ actorId: SEED_ADMIN_ID, projectId: DP, scheduleId, patch: { defaultAssignee: leaverOrgUser, active: false } })
    assert.equal(kept.defaultAssignee, leaverOrgUser)

    await plans.updatePlan({ actorId: SEED_ADMIN_ID, projectId: DP, planId, patch: { title: title('plan renamed') } })
    const keptPlan = await plans.updatePlan({
      actorId: SEED_ADMIN_ID,
      projectId: DP,
      planId,
      patch: { ownerId: leaverOrgUser, assigneeIds: [leaverOrgUser] },
    })
    assert.equal(keptPlan.ownerId, leaverOrgUser)
    assert.deepEqual(keptPlan.assigneeIds, [leaverOrgUser])
  })
})
