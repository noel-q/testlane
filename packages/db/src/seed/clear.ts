import { and, eq, inArray, ne, notInArray, sql } from 'drizzle-orm'
import type { MySql2Database } from 'drizzle-orm/mysql2'
import {
  apiKeys,
  attachmentsMetadata,
  auditLog,
  caseCustomFieldValues,
  customFieldDefinitions,
  customFieldProjectAssignments,
  dashboardLayoutPresets,
  emailTemplateOverrides,
  jiraIntegrations,
  mailSettings,
  dashboardLayouts,
  defects,
  reportShares,
  savedReports,
  folders,
  organisations,
  projectRoles,
  requirements,
  roleDefinitions,
  scheduledRuns,
  projects,
  runAssignees,
  runCaseStepSnapshots,
  runDefectLinks,
  runExecutionComments,
  runStepResults,
  testCaseSteps,
  testCases,
  testPlanCases,
  testPlans,
  testRunCases,
  testRuns,
  milestones,
  milestoneReports,
  users,
} from '../../schema'
import type * as schema from '../../schema'
import { ids, SEED_ORG_SLUG } from './ids'
import { buildBuiltinRoleRows } from './admin-seed'
import { logger } from '../logger'
import { deleteInChunks, drainInPages, forEachChunk } from '../utils/chunk'
import { deleteProjectAttachmentObjects } from '../storage/attachment-objects'
import { deleteProjectMilestoneReportObjects } from '../../services/milestone-report/objects'

/** Rows a single DELETE or UPDATE changed (mysql2 ResultSetHeader). */
function affectedRows(result: unknown): number {
  const header = Array.isArray(result) ? result[0] : result
  return Number((header as { affectedRows?: number } | undefined)?.affectedRows ?? 0)
}

/** Rows per `DELETE … LIMIT` batch where the parent key is enough (plan cases). */
const DELETE_BATCH = 5000

/**
 * Clear every project's test content: runs and everything under them, schedules,
 * plans, cases, requirements, defects, folders, attachments, report shares,
 * dashboard layouts and ref counters. Projects, memberships and custom-field
 * assignments stay.
 *
 * F1: no statement binds more than MAX_IN_LIST ids, so a project of 125,000
 * cases resets instead of overflowing the stack. There is no transaction around
 * the whole reset (G8): each step deletes children before parents, page by
 * page, so a reset that stops part-way leaves nothing pointing at a deleted row
 * and simply running it again finishes the job.
 *
 * BUG-252: a case moved to another project (SN-17) stays in its old project's
 * runs, so the clear runs in two phases across the whole set: every project's
 * runs and plans first (the only rows pointing into test_cases with RESTRICT),
 * then, project by project, the rest. When a project outside the set still
 * holds one of these cases in a run or plan, it throws ContentHeldElsewhereError
 * before deleting anything, rather than deleting another project's run history.
 */
export type ClearContentOptions = {
  /**
   * WI-91 (delete a failed import): stop at the next run chunk, run-case page,
   * plan-case batch or case page once `Date.now()` passes this, after at least one
   * unit of work (counting `workDone`). A parent (runs, plans, cases) is never
   * deleted after its children stopped part-way. Rerun to continue.
   */
  deadlineMs?: number
  /** Work already done by the caller in this call, so the first checkpoint may stop. */
  workDone?: boolean
  /**
   * WI-102 (a Super Admin's project delete): when any attachment object fails to delete,
   * keep every `attachments_metadata` row and throw ObjectsNotDeletedError, so a retry can
   * still reach those files. Off by default: Workspace Reset and WI-91 delete the rows anyway.
   */
  keepRowsWhenObjectsFail?: boolean
}

export type ClearContentObjects = { deleted: number; failed: number; failedKeys: string[] }

export type ClearContentResult = { done: boolean; counts: Record<string, number>; objects: ClearContentObjects }

/** Thrown at a checkpoint past the deadline and caught in clearProjectContentData: never escapes. */
class DeadlineReached extends Error {}

export async function clearProjectContentData(
  db: MySql2Database<typeof schema>,
  projectIds: string[],
  options: ClearContentOptions = {},
): Promise<ClearContentResult> {
  const counts: Record<string, number> = {}
  const objects: ClearContentObjects = { deleted: 0, failed: 0, failedKeys: [] }
  const state = { worked: options.workDone ?? false }
  // BUG-252: refuse before the first delete when a project outside the set still holds these cases.
  const holders = await findProjectsHoldingContent(db, projectIds)
  if (holders.length > 0) throw new ContentHeldElsewhereError(holders)
  try {
    // Phase 1 for every project before phase 2 for any: a case moved between projects (SN-17) stays in its old
    // project's runs, so its new project's cases can only go once every project's runs are gone.
    for (const projectId of projectIds) {
      await clearProjectRunsAndPlans(db, projectId, options, counts, state)
    }
    for (const projectId of projectIds) {
      await clearProjectRest(db, projectId, options, counts, state, objects)
    }
    return { done: true, counts, objects }
  } catch (err) {
    if (err instanceof DeadlineReached) return { done: false, counts, objects }
    throw err
  }
}

/** Project names listed in the refusal before "and N more". */
const HOLDER_NAMES_SHOWN = 5

/** The holding projects as a refusal names them: the first five, then "and N more" (BUG-252; BUG-258 reuses it). */
export function holderNamesText(projectNames: string[]): string {
  const shown = projectNames.slice(0, HOLDER_NAMES_SHOWN).join(', ')
  const more = projectNames.length > HOLDER_NAMES_SHOWN ? ` and ${projectNames.length - HOLDER_NAMES_SHOWN} more` : ''
  return `${shown}${more}`
}

/** WI-102: attachment objects that failed to delete; their rows were kept (`keepRowsWhenObjectsFail`). */
export class ObjectsNotDeletedError extends Error {
  constructor(
    readonly failed: number,
    readonly failedKeys: string[],
  ) {
    super(`${failed} ${failed === 1 ? "file couldn't" : "files couldn't"} be deleted from storage.`)
    this.name = 'ObjectsNotDeletedError'
  }
}

/**
 * BUG-252: thrown by clearProjectContentData, before it deletes anything, when runs or plans of
 * projects outside the set still hold cases of a project in it (a case moved by SN-17 keeps its
 * old project's run history). Deleting those cases would break the other project's runs.
 */
export class ContentHeldElsewhereError extends Error {
  readonly projectNames: string[]

  constructor(projectNames: string[]) {
    super(
      `Some of this project's cases are still in test runs or plans of other projects (${holderNamesText(projectNames)}). ` +
        'Reset those projects\' data first, or use Reset test data.',
    )
    this.name = 'ContentHeldElsewhereError'
    this.projectNames = projectNames
  }
}

/**
 * BUG-252: names of projects outside `projectIds` whose runs or plans hold a case of a project in
 * `projectIds`. One grouped query per chunk for run cases and one for plan cases; only the few
 * holding project ids come back. Exported for the import delete's early refusal (BUG-258).
 */
export async function findProjectsHoldingContent(
  db: MySql2Database<typeof schema>,
  projectIds: string[],
): Promise<string[]> {
  const started = Date.now()
  const inSet = new Set(projectIds)
  const holderIds = new Set<string>()
  await forEachChunk(projectIds, async (part) => {
    const viaRuns = await db
      .select({ projectId: testRuns.projectId })
      .from(testRunCases)
      .innerJoin(testRuns, eq(testRuns.id, testRunCases.testRunId))
      .innerJoin(testCases, eq(testCases.id, testRunCases.testCaseId))
      .where(and(inArray(testCases.projectId, part), ne(testRuns.projectId, testCases.projectId)))
      .groupBy(testRuns.projectId)
    const viaPlans = await db
      .select({ projectId: testPlans.projectId })
      .from(testPlanCases)
      .innerJoin(testPlans, eq(testPlans.id, testPlanCases.testPlanId))
      .innerJoin(testCases, eq(testCases.id, testPlanCases.testCaseId))
      .where(and(inArray(testCases.projectId, part), ne(testPlans.projectId, testCases.projectId)))
      .groupBy(testPlans.projectId)
    for (const row of [...viaRuns, ...viaPlans]) {
      if (!inSet.has(row.projectId)) holderIds.add(row.projectId)
    }
  })
  const names =
    holderIds.size === 0
      ? []
      : (await db.select({ name: projects.name }).from(projects).where(inArray(projects.id, [...holderIds])))
          .map((r) => r.name)
          .sort((a, b) => a.localeCompare(b))
  logger.info('[clear] held-elsewhere check', { projects: projectIds.length, holders: names.length, elapsedMs: Date.now() - started })
  return names
}

/** The per-project counters, checkpoint and log lines one phase of the clear shares. */
function projectClearContext(
  projectId: string,
  options: ClearContentOptions,
  counts: Record<string, number>,
  state: { worked: boolean },
) {
  const started = Date.now()
  const add = (table: string, n: number) => {
    counts[table] = (counts[table] ?? 0) + n
  }
  /**
   * A checkpoint: past the deadline, and once this call has deleted something, leave now
   * (the sentinel skips every parent delete still ahead). Work counts only after rows
   * are deleted, so every call makes progress, even with a zero budget.
   */
  const checkpoint = (where: string) => {
    if (options.deadlineMs !== undefined && state.worked && Date.now() >= options.deadlineMs) {
      logger.info('[clear] pass stopped at the deadline', { projectId, at: where, elapsedMs: Date.now() - started, rows: counts })
      throw new DeadlineReached()
    }
  }
  const worked = () => {
    state.worked = true
  }
  const done = (table: string) =>
    logger.info('[clear] project content table cleared', {
      projectId,
      table,
      rows: counts[table] ?? 0,
      elapsedMs: Date.now() - started,
    })
  // A line every 20,000 rows of the two big tables, so a slow reset shows where it is.
  const nextProgress: Record<string, number> = {}
  const progress = (table: string) => {
    const at = (nextProgress[table] ??= 20_000)
    if ((counts[table] ?? 0) < at) return
    nextProgress[table] = at + 20_000
    logger.info('[clear] project content progress', {
      projectId,
      table,
      rows: counts[table],
      elapsedMs: Date.now() - started,
    })
  }

  return { started, add, checkpoint, worked, done, progress }
}

/** Phase 1 (BUG-252): the project's runs and plans, the two tables that point into test_cases with RESTRICT. */
async function clearProjectRunsAndPlans(
  db: MySql2Database<typeof schema>,
  projectId: string,
  options: ClearContentOptions,
  counts: Record<string, number>,
  state: { worked: boolean },
): Promise<void> {
  const { add, checkpoint, worked, done, progress } = projectClearContext(projectId, options, counts, state)

  // Runs, a chunk of runs at a time; their run-cases a page at a time.
  const runIds = (
    await db.select({ id: testRuns.id }).from(testRuns).where(eq(testRuns.projectId, projectId))
  ).map((r) => r.id)
  await forEachChunk(runIds, async (runPart) => {
    checkpoint('run chunk')
    await drainInPages(
      async (size) =>
        (
          await db
            .select({ id: testRunCases.id })
            .from(testRunCases)
            .where(inArray(testRunCases.testRunId, runPart))
            .limit(size)
        ).map((c) => c.id),
      async (page) => {
        checkpoint('run-case page')
        add('run_execution_comments', affectedRows(await db.delete(runExecutionComments).where(inArray(runExecutionComments.testRunCaseId, page))))
        add('run_defect_links', affectedRows(await db.delete(runDefectLinks).where(inArray(runDefectLinks.testRunCaseId, page))))
        add('run_step_results', affectedRows(await db.delete(runStepResults).where(inArray(runStepResults.testRunCaseId, page))))
        add('run_case_step_snapshots', affectedRows(await db.delete(runCaseStepSnapshots).where(inArray(runCaseStepSnapshots.testRunCaseId, page))))
        // run_case_events cascade with their run-case.
        add('test_run_cases', affectedRows(await db.delete(testRunCases).where(inArray(testRunCases.id, page))))
        worked()
        progress('test_run_cases')
      },
    )
    add('run_assignees', affectedRows(await db.delete(runAssignees).where(inArray(runAssignees.testRunId, runPart))))
    add('test_runs', affectedRows(await db.delete(testRuns).where(inArray(testRuns.id, runPart))))
    worked()
  })
  for (const table of ['run_execution_comments', 'run_defect_links', 'run_step_results', 'run_case_step_snapshots', 'test_run_cases', 'run_assignees', 'test_runs']) {
    done(table)
  }

  // Plans: their case rows in bounded batches by plan id, then the plans.
  const planIds = (
    await db.select({ id: testPlans.id }).from(testPlans).where(eq(testPlans.projectId, projectId))
  ).map((p) => p.id)
  await forEachChunk(planIds, async (planPart) => {
    for (;;) {
      checkpoint('plan-case batch')
      const n = affectedRows(
        await db.execute(
          sql`DELETE FROM test_plan_cases WHERE test_plan_id IN (${sql.join(
            planPart.map((id) => sql`${id}`),
            sql`, `,
          )}) LIMIT ${DELETE_BATCH}`,
        ),
      )
      add('test_plan_cases', n)
      if (n > 0) worked()
      if (n < DELETE_BATCH) break
    }
    add('test_plans', affectedRows(await db.delete(testPlans).where(inArray(testPlans.id, planPart))))
    worked()
  })
  done('test_plan_cases')
  done('test_plans')
}

/** Phase 2 (BUG-252): everything else, once no project's runs or plans point at these cases. */
async function clearProjectRest(
  db: MySql2Database<typeof schema>,
  projectId: string,
  options: ClearContentOptions,
  counts: Record<string, number>,
  state: { worked: boolean },
  objectTotals: ClearContentObjects,
): Promise<void> {
  const { started, add, checkpoint, worked, done, progress } = projectClearContext(projectId, options, counts, state)

  // N-BUG-80: the project's milestone reports, files first (once a row is gone its key is gone), then the rows, so a
  // reset leaves no report beside a new MS-1. One pass, no checkpoint: rows live 90 days, so a project has few.
  // Without S3 only the rows go.
  const reportObjects = await deleteProjectMilestoneReportObjects(projectId, { db })
  logger.info('[clear] milestone report objects deleted', {
    projectId,
    objects: reportObjects.objects,
    deleted: reportObjects.deleted,
    failed: reportObjects.failedKeys.length,
  })
  objectTotals.deleted += reportObjects.deleted
  objectTotals.failed += reportObjects.failedKeys.length
  objectTotals.failedKeys.push(...reportObjects.failedKeys)
  if (options.keepRowsWhenObjectsFail && reportObjects.failedKeys.length > 0) {
    throw new ObjectsNotDeletedError(reportObjects.failedKeys.length, reportObjects.failedKeys)
  }
  add('milestone_reports', affectedRows(await db.delete(milestoneReports).where(eq(milestoneReports.projectId, projectId))))
  done('milestone_reports')

  // WI-100: the project's milestones (kept rows would survive "Reset this project's data"); runs reference
  // them with SET NULL, so after the runs is as good as before.
  add('milestones', affectedRows(await db.delete(milestones).where(eq(milestones.projectId, projectId))))
  done('milestones')

  add('scheduled_runs', affectedRows(await db.delete(scheduledRuns).where(eq(scheduledRuns.projectId, projectId))))
  done('scheduled_runs')

  // Cases a page at a time. last_result lives on test_cases and is dropped
  // with the row. No LastResultService recompute: these cases are hard-deleted.
  // Comments, versions and requirement and defect links cascade with the case.
  await drainInPages(
    async (size) =>
      (
        await db
          .select({ id: testCases.id })
          .from(testCases)
          .where(eq(testCases.projectId, projectId))
          .limit(size)
      ).map((c) => c.id),
    async (page) => {
      checkpoint('case page')
      add('case_custom_field_values', affectedRows(await db.delete(caseCustomFieldValues).where(inArray(caseCustomFieldValues.caseId, page))))
      add('test_case_steps', affectedRows(await db.delete(testCaseSteps).where(inArray(testCaseSteps.testCaseId, page))))
      add('test_cases', affectedRows(await db.delete(testCases).where(inArray(testCases.id, page))))
      worked()
      progress('test_cases')
    },
  )
  done('case_custom_field_values')
  done('test_case_steps')
  done('test_cases')

  // Deleted by project id, so no id list.
  // BE-01: requirements/defects have onDelete:'restrict' FKs to projects, so
  // they must be cleared before a full reset deletes the projects. Scoped
  // resets also treat both as project test content.
  add('requirements', affectedRows(await db.delete(requirements).where(eq(requirements.projectId, projectId))))
  add('defects', affectedRows(await db.delete(defects).where(eq(defects.projectId, projectId))))
  add('folders', affectedRows(await db.delete(folders).where(eq(folders.projectId, projectId))))
  // WI-92: the files go before their rows; once the rows are gone the keys are gone.
  // Skipped (nothing deleted) where S3 isn't configured, e.g. a seed on a laptop without MinIO.
  const { failedKeys, ...objects } = await deleteProjectAttachmentObjects(db, projectId)
  logger.info('[clear] attachment objects deleted', { projectId, ...objects })
  objectTotals.deleted += objects.deleted
  objectTotals.failed += objects.failed
  objectTotals.failedKeys.push(...failedKeys)
  if (options.keepRowsWhenObjectsFail && objects.failed > 0) throw new ObjectsNotDeletedError(objects.failed, failedKeys)
  add('attachments_metadata', affectedRows(await db.delete(attachmentsMetadata).where(eq(attachmentsMetadata.projectId, projectId))))
  add('report_shares', affectedRows(await db.delete(reportShares).where(eq(reportShares.projectId, projectId))))
  add('saved_reports', affectedRows(await db.delete(savedReports).where(eq(savedReports.projectId, projectId))))
  // GAP-08: dashboard layouts/presets are leaf tables (nothing FKs to them),
  // so they must be deleted explicitly here — a full reset only clears them
  // incidentally via the projects cascade, and the two scoped resets (which
  // never delete projects) wouldn't clear them at all otherwise.
  add('dashboard_layouts', affectedRows(await db.delete(dashboardLayouts).where(eq(dashboardLayouts.projectId, projectId))))
  add('dashboard_layout_presets', affectedRows(await db.delete(dashboardLayoutPresets).where(eq(dashboardLayoutPresets.projectId, projectId))))
  add('ref_counters', affectedRows(await db.execute(sql`DELETE FROM ref_counters WHERE project_id = ${projectId}`)))

  logger.info('[clear] project content cleared', { projectId, elapsedMs: Date.now() - started, rows: counts })
}

/** BUG-169: the seed users' fixed ids. A full Workspace Reset keeps these rows, so their audit rows stay attached. */
export const SEED_USER_IDS: readonly string[] = Object.values(ids.users)

export interface ClearOrgOptions {
  /**
   * BUG-169, the full Workspace Reset only (`pnpm db:seed` and the two-org fixture leave it off): keep the org's
   * Audit Trail attached. The org row, its built-in roles and the seed users stay (fixed ids, which the reseed then
   * upserts); everything else the clear deletes goes as before, the org's other users included. Kept audit rows lose
   * `project_id` (every project goes), and those of deleted users lose `actor_id`, as before.
   */
  keepAuditTrail?: boolean
}

export async function clearSeedData(
  db: MySql2Database<typeof schema>,
  options: ClearOrgOptions = {},
): Promise<void> {
  const [org] = await db
    .select({ id: organisations.id })
    .from(organisations)
    .where(eq(organisations.slug, SEED_ORG_SLUG))
    .limit(1)

  if (!org) return
  await clearOrgData(db, org.id, options)
}

/**
 * Delete one organisation and everything clearSeedData has always cleared with it: its projects'
 * content, memberships, audit rows, API keys, users, roles, custom fields and the org row. Shared
 * by the seed reset and the two-org test fixture (WI-109 task-09). With `keepAuditTrail` (BUG-169)
 * the audit rows, the org row, its built-in roles and the seed users stay.
 */
export async function clearOrgData(
  db: MySql2Database<typeof schema>,
  orgId: string,
  options: ClearOrgOptions = {},
): Promise<void> {
  const org = { id: orgId }
  const orgProjects = await db
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.orgId, org.id))

  const projectIds = orgProjects.map((p) => p.id)
  if (options.keepAuditTrail) {
    await clearOrgKeepingAuditTrail(db, org.id, projectIds)
    return
  }
  if (projectIds.length === 0) {
    await db.delete(users).where(eq(users.orgId, org.id))
    await db.delete(organisations).where(eq(organisations.id, org.id))
    return
  }

  await clearProjectContentData(db, projectIds)

  await deleteInChunks(projectIds, (part) =>
    db.delete(customFieldProjectAssignments).where(inArray(customFieldProjectAssignments.projectId, part)),
  )
  await deleteInChunks(projectIds, (part) =>
    db.delete(projectRoles).where(inArray(projectRoles.projectId, part)),
  )
  await db.delete(auditLog).where(eq(auditLog.orgId, org.id))

  await deleteInChunks(projectIds, (part) => db.delete(projects).where(inArray(projects.id, part)))
  // Admin-panel org-scoped data (Phase G). users.role_definition_id is
  // ON DELETE restrict (0049), so users go before role_definitions.
  await db.delete(apiKeys).where(eq(apiKeys.orgId, org.id))
  // users.role_definition_id is ON DELETE restrict (0049), so users must go
  // before role_definitions.
  await db.delete(users).where(eq(users.orgId, org.id))
  await db.delete(roleDefinitions).where(eq(roleDefinitions.orgId, org.id))
  await db.delete(customFieldDefinitions).where(eq(customFieldDefinitions.orgId, org.id))
  await db.delete(organisations).where(eq(organisations.id, org.id))
}

/**
 * BUG-169: clearOrgData's deletes, but the audit rows stay attached: the `SET NULL` foreign keys would detach them
 * from a deleted org row or user, so the org row, its built-in roles and the seed users are kept. The org's settings
 * that go with the org row today (`ON DELETE CASCADE`: mail settings, email template overrides, Jira integrations)
 * are deleted here instead, so the reseed still starts from the defaults.
 */
async function clearOrgKeepingAuditTrail(
  db: MySql2Database<typeof schema>,
  orgId: string,
  projectIds: string[],
): Promise<void> {
  if (projectIds.length > 0) {
    await clearProjectContentData(db, projectIds)
    await deleteInChunks(projectIds, (part) =>
      db.delete(customFieldProjectAssignments).where(inArray(customFieldProjectAssignments.projectId, part)),
    )
    await deleteInChunks(projectIds, (part) => db.delete(projectRoles).where(inArray(projectRoles.projectId, part)))
    await deleteInChunks(projectIds, (part) => db.delete(projects).where(inArray(projects.id, part)))
  }
  await db.delete(apiKeys).where(eq(apiKeys.orgId, orgId))
  // Before the users: these rows can name the user who last saved them.
  await db.delete(mailSettings).where(eq(mailSettings.orgId, orgId))
  await db.delete(emailTemplateOverrides).where(eq(emailTemplateOverrides.orgId, orgId))
  await db.delete(jiraIntegrations).where(eq(jiraIntegrations.orgId, orgId))
  await db.delete(users).where(and(eq(users.orgId, orgId), notInArray(users.id, [...SEED_USER_IDS])))
  // users.role_definition_id is ON DELETE restrict: a seed user on a custom role goes back to a built-in one
  // before the custom roles go (the reseed then sets the role the seed gives it).
  const builtInRoleIds = buildBuiltinRoleRows(orgId).map((row) => row.id as string)
  await db
    .update(users)
    .set({ roleDefinitionId: ids.roleDefinitions.viewer })
    .where(and(eq(users.orgId, orgId), notInArray(users.roleDefinitionId, builtInRoleIds)))
  await db.delete(roleDefinitions).where(and(eq(roleDefinitions.orgId, orgId), notInArray(roleDefinitions.id, builtInRoleIds)))
  await db.delete(customFieldDefinitions).where(eq(customFieldDefinitions.orgId, orgId))
}
