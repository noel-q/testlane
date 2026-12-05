/**
 * WorkspaceResetService.ts
 * Testlane — Service layer
 *
 * "Reset workspace" (Riley's 2026-07-10 ask): wipe every project under the
 * seed org and re-insert the default baseline — Demo Project (DP, fully
 * seeded) plus five empty projects (Web App, Mobile App, Admin Portal, Payments API, Billing) and
 * the 8 seed users. This is exactly what `pnpm db:seed` does, exposed to the
 * app so the UI can offer a reset without shell access. Everything not in
 * the seed — user-created projects, clones, cases, runs, audit rows — is
 * destroyed; that is the point.
 *
 * Global admin+ only. Local-dev / demo tool: a production system would never
 * ship this endpoint.
 */

import { and, eq, inArray, notInArray, or, sql } from 'drizzle-orm'
import type { MySql2Database } from 'drizzle-orm/mysql2'
import { bulkJobs, folders, organisations, projects, testCases, testPlans, testRuns, users } from '../schema'
import type * as schema from '../schema'
import { db } from '../src/index'
import { jsonText } from '../src/bulk-jobs/json-fields'
import { logger } from '../src/logger'
import { InsufficientPermissionsError, getActorOrgAccess, isOrgAdminLevel } from '../src/rbac/assert-min-role'
import { clearProjectContentData, clearSeedData, ContentHeldElsewhereError, SEED_USER_IDS } from '../src/seed/clear'
import { insertDemoProjectSeed, upsertDemoProjectRefCounters } from '../src/seed/demo-project-seed'
import { insertRequirementsDefectsSeed } from '../src/seed/requirements-defects-seed'
import { insertSeedData } from '../src/seed/insert'
import { ids, SEED_ORG_SLUG } from '../src/seed/ids'
import { chunk } from '../src/utils/chunk'
import { recordAudit } from './AuditService'

export type WorkspaceResetErrorCode =
  | 'RESET_DISABLED'
  | 'PROJECT_NOT_FOUND'
  | 'MULTIPLE_ORGS'
  | 'CASES_IN_OTHER_PROJECT_RUNS'
  | 'PROJECT_HAS_RUNNING_JOBS'
  | 'RESET_COUNTS_CHANGED'
  | 'SEED_ORG_MISSING'

export class WorkspaceResetError extends Error {
  constructor(
    message: string,
    public readonly code: WorkspaceResetErrorCode,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message)
    this.name = 'WorkspaceResetError'
  }
}

/** BUG-169: which reset. `full` reseeds the seed org; `test-data` clears the org's content; a project reset one project. */
export type WorkspaceResetScope = 'full' | 'test-data' | { projectId: string }

/** BUG-169: what a reset would destroy, counted on the server before every confirmation and again before the clear. */
export interface WorkspaceResetCounts {
  /** Full reset only: the seed org's projects. 0 otherwise. */
  projects: number
  testCases: number
  testRuns: number
  testPlans: number
  folders: number
  /** Full reset only: the seed org's users other than the seed users. 0 otherwise. */
  users: number
}

const RESET_COUNT_KEYS: Array<keyof WorkspaceResetCounts> = ['projects', 'testCases', 'testRuns', 'testPlans', 'folders', 'users']

/**
 * Single source of truth for the reset opt-in (GAP-07). Deliberately opt-in —
 * keep ALLOW_WORKSPACE_RESET absent from production deployment config.
 * Read by assertWorkspaceResetAllowed() (the gate) and by the availability
 * endpoint that hides the client-side UI (VF-28), so the button and the server
 * can never disagree.
 */
export function isWorkspaceResetAllowed(): boolean {
  return process.env.ALLOW_WORKSPACE_RESET === 'true'
}

async function assertWorkspaceResetAllowed(actorId: string): Promise<{ orgId: string; isSuperAdmin: boolean }> {
  // Deliberately opt-in. Keep this absent from production deployment config.
  if (!isWorkspaceResetAllowed()) {
    throw new WorkspaceResetError(
      'Workspace reset is disabled in this environment.',
      'RESET_DISABLED',
    )
  }

  const actor = await getActorOrgAccess(actorId)
  if (!actor?.isActive || !isOrgAdminLevel(actor.level)) {
    throw new InsufficientPermissionsError(
      'Only global administrators can reset the workspace.',
    )
  }
  // WI-109: the scoped resets act on the org the admin is working in.
  return { orgId: actor.orgId, isSuperAdmin: actor.isSuperAdmin }
}

/**
 * BUG-169: the gates a reset runs, then the project set it clears; the preview and each reset build it here, so they
 * can't count one set and clear another. Full: every project of the seed org (archived included; Super Admin, one org,
 * the seed org present). Test data: the effective org's `active` projects. Project: that project, `active`, in the org.
 */
async function resolveResetSet(
  actorId: string,
  scope: WorkspaceResetScope,
): Promise<{ orgId: string; projectIds: string[] }> {
  const actor = await assertWorkspaceResetAllowed(actorId)
  if (scope === 'full') {
    // WI-109: clearing and reseeding everything is a platform action, and only while one org exists.
    if (!actor.isSuperAdmin) {
      throw new InsufficientPermissionsError('Only Super Admins can reset the whole workspace.')
    }
    const [orgCount] = await db.select({ n: sql<number>`COUNT(*)` }).from(organisations)
    if (Number(orgCount?.n ?? 0) > 1) {
      throw new WorkspaceResetError(
        'Workspace reset is only available while Testlane has one organisation.',
        'MULTIPLE_ORGS',
      )
    }
    const [seedOrg] = await db
      .select({ id: organisations.id })
      .from(organisations)
      .where(eq(organisations.slug, SEED_ORG_SLUG))
      .limit(1)
    if (!seedOrg) {
      throw new WorkspaceResetError(
        'The seed organisation is missing, so a full reset would create a second organisation. Use pnpm db:seed instead.',
        'SEED_ORG_MISSING',
      )
    }
    const rows = await db.select({ id: projects.id }).from(projects).where(eq(projects.orgId, seedOrg.id))
    return { orgId: seedOrg.id, projectIds: rows.map((row) => row.id) }
  }
  if (scope === 'test-data') {
    // Rider (2026-10-28): an archived project keeps its content until restored; a deleting one belongs to its job.
    const rows = await db
      .select({ id: projects.id })
      .from(projects)
      .where(and(eq(projects.orgId, actor.orgId), eq(projects.status, 'active')))
    return { orgId: actor.orgId, projectIds: rows.map((row) => row.id) }
  }
  const [project] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.id, scope.projectId), eq(projects.orgId, actor.orgId), eq(projects.status, 'active')))
    .limit(1)
  if (!project) {
    throw new WorkspaceResetError('Project not found.', 'PROJECT_NOT_FOUND')
  }
  return { orgId: actor.orgId, projectIds: [project.id] }
}

/**
 * testlane-shared.mdc §1: no reset while a bulk job is queued or running on a project in the set, or writing into one
 * from another project (SN-17 transfers, as `countRunningJobs` counts them). One query per 1,000 projects.
 */
async function assertNoRunningJobsInSet(projectIds: string[]): Promise<void> {
  let jobs = 0
  for (const part of chunk(projectIds)) {
    const [row] = await db
      .select({ n: sql<number>`COUNT(*)` })
      .from(bulkJobs)
      .where(
        and(
          or(inArray(bulkJobs.projectId, part), inArray(jsonText(bulkJobs.payload, '$.targetProjectId'), part)),
          inArray(bulkJobs.status, ['queued', 'running']),
        ),
      )
    jobs += Number(row?.n ?? 0)
  }
  if (jobs > 0) {
    throw new WorkspaceResetError(
      'A background job is queued or running on a project this reset would clear; try again once it has finished.',
      'PROJECT_HAS_RUNNING_JOBS',
      { jobs },
    )
  }
}

async function countInProjects(
  table: typeof testCases | typeof testRuns | typeof testPlans | typeof folders,
  projectIds: string[],
): Promise<number> {
  let total = 0
  for (const part of chunk(projectIds)) {
    const [row] = await db.select({ n: sql<number>`COUNT(*)` }).from(table).where(inArray(table.projectId, part))
    total += Number(row?.n ?? 0)
  }
  return total
}

/** BUG-169: set-based `count(*)`s, one per table, over the reset's own project set. */
async function countResetSet(
  scope: WorkspaceResetScope,
  set: { orgId: string; projectIds: string[] },
): Promise<WorkspaceResetCounts> {
  const [testCaseCount, testRunCount, testPlanCount, folderCount] = await Promise.all([
    countInProjects(testCases, set.projectIds),
    countInProjects(testRuns, set.projectIds),
    countInProjects(testPlans, set.projectIds),
    countInProjects(folders, set.projectIds),
  ])
  let userCount = 0
  if (scope === 'full') {
    // The full reset keeps the seed users (their audit rows stay attached) and deletes the org's other users.
    const [row] = await db
      .select({ n: sql<number>`COUNT(*)` })
      .from(users)
      .where(and(eq(users.orgId, set.orgId), notInArray(users.id, [...SEED_USER_IDS])))
    userCount = Number(row?.n ?? 0)
  }
  return {
    projects: scope === 'full' ? set.projectIds.length : 0,
    testCases: testCaseCount,
    testRuns: testRunCount,
    testPlans: testPlanCount,
    folders: folderCount,
    users: userCount,
  }
}

/**
 * BUG-169: what the reset would destroy, after the same gates and running-job check the reset runs. The confirmation
 * shows these numbers, and the reset refuses unless they still match (`RESET_COUNTS_CHANGED`).
 */
export async function previewWorkspaceReset(
  actorId: string,
  scope: WorkspaceResetScope,
): Promise<WorkspaceResetCounts> {
  const set = await resolveResetSet(actorId, scope)
  await assertNoRunningJobsInSet(set.projectIds)
  return countResetSet(scope, set)
}

/** Gates, running jobs, then a fresh count that must equal what the person confirmed. */
async function assertResetConfirmed(
  actorId: string,
  scope: WorkspaceResetScope,
  confirmedCounts: WorkspaceResetCounts,
): Promise<{ orgId: string; projectIds: string[]; counts: WorkspaceResetCounts }> {
  const set = await resolveResetSet(actorId, scope)
  await assertNoRunningJobsInSet(set.projectIds)
  const counts = await countResetSet(scope, set)
  if (RESET_COUNT_KEYS.some((key) => counts[key] !== confirmedCounts[key])) {
    throw new WorkspaceResetError(
      'The data changed since the confirmation was shown. Check the new numbers and confirm again.',
      'RESET_COUNTS_CHANGED',
      { counts },
    )
  }
  return { ...set, counts }
}

/**
 * BUG-213, BUG-214: after a reset clears it, the Demo Project comes back as the full seed makes it: its content, its
 * requirements and defects (without their audit rows: a reset keeps the Audit Trail), and its five ref counters.
 */
async function reseedDemoProjectContent(typedDb: MySql2Database<typeof schema>): Promise<void> {
  await insertDemoProjectSeed(typedDb, { contentOnly: true })
  await insertRequirementsDefectsSeed(typedDb, { withAudit: false })
  await upsertDemoProjectRefCounters(typedDb)
}

function typedDatabase(): MySql2Database<typeof schema> {
  return db as unknown as MySql2Database<typeof schema>
}

/**
 * BUG-252: the clear refuses, before deleting anything, when another project's runs or plans still
 * hold cases it would delete; that refusal reaches the caller as a 409.
 */
async function refuseHeldElsewhere<T>(clear: () => Promise<T>): Promise<T> {
  try {
    return await clear()
  } catch (err) {
    if (err instanceof ContentHeldElsewhereError) {
      throw new WorkspaceResetError(err.message, 'CASES_IN_OTHER_PROJECT_RUNS')
    }
    throw err
  }
}

export async function resetWorkspace(actorId: string, confirmedCounts: WorkspaceResetCounts): Promise<void> {
  const { counts } = await assertResetConfirmed(actorId, 'full', confirmedCounts)

  logger.info('[WorkspaceResetService] resetting workspace to seed defaults', { actorId, counts })
  const typedDb = typedDatabase()
  // BUG-169: the org's Audit Trail stays, attached to the kept org row and seed users.
  await refuseHeldElsewhere(() => clearSeedData(typedDb, { keepAuditTrail: true }))
  await insertSeedData(typedDb)
  logger.info('[WorkspaceResetService] workspace reset complete', { actorId, counts })

  // AUDIT-16/17: recorded after insertSeedData, as the last step of the reset. The clear keeps the Audit Trail
  // (BUG-169), so earlier rows stay too; the reseed upserts the org and seed users they point at.
  await recordAudit({
    orgId: ids.org,
    entityType: 'system',
    entityId: ids.org,
    action: 'workspace.reset',
    actorId,
  })
}

export async function resetProjectData(
  actorId: string,
  projectId: string,
  confirmedCounts: WorkspaceResetCounts,
): Promise<void> {
  const { orgId, counts } = await assertResetConfirmed(actorId, { projectId }, confirmedCounts)

  logger.info('[WorkspaceResetService] resetting project content', { actorId, projectId, counts })
  const typedDb = typedDatabase()
  await refuseHeldElsewhere(() => clearProjectContentData(typedDb, [projectId]))
  if (projectId === ids.projects.demo) {
    await reseedDemoProjectContent(typedDb)
  }

  await recordAudit({
    orgId,
    projectId,
    entityType: 'project',
    entityId: projectId,
    action: 'project.data_reset',
    actorId,
  })
  logger.info('[WorkspaceResetService] project content reset complete', { actorId, projectId, counts })
}

export async function resetTestData(actorId: string, confirmedCounts: WorkspaceResetCounts): Promise<void> {
  const { orgId, projectIds, counts } = await assertResetConfirmed(actorId, 'test-data', confirmedCounts)

  logger.info('[WorkspaceResetService] resetting test data across projects', {
    actorId,
    projectCount: projectIds.length,
    counts,
  })
  const typedDb = typedDatabase()
  // BUG-169: the org's Audit Trail is kept.
  await refuseHeldElsewhere(() => clearProjectContentData(typedDb, projectIds))
  if (projectIds.includes(ids.projects.demo)) {
    await reseedDemoProjectContent(typedDb)
  }

  await recordAudit({
    orgId,
    entityType: 'system',
    entityId: orgId,
    action: 'workspace.test_data_reset',
    actorId,
  })
  logger.info('[WorkspaceResetService] test data reset complete', {
    actorId,
    projectCount: projectIds.length,
    counts,
  })
}
