/**
 * ProjectCloneService.ts
 * Testlane — Service layer
 *
 * Deep-clones a project's folders/cases/steps/plans/plan-cases/runs/run-cases/
 * step-snapshots/step-results/defect-links/run-assignees/run-case-events into a
 * brand new project row, with fresh IDs throughout (mvp-backend "wire everything"
 * session — backs the "Create Demo Project" button in ProjectSwitcher.tsx,
 * Riley's ask for an on-demand fresh copy of the seeded Demo Project).
 *
 * Deliberately generic (clone ANY project by id), not demo-project-specific —
 * the frontend just always passes the real Demo Project's id as the source.
 *
 * Scope decisions:
 *   - Any active user can clone a project they can view (`projects.view` on
 *     the source, BUG-180; not gated to global admin like `createProject()` —
 *     cloning read-only demo content is lower-stakes and meant to be
 *     self-serve). The cloning actor is granted an 'admin'
 *     project_roles row on the new project so it's visible to them even if
 *     they aren't a global admin (contributor/viewer accounts otherwise only
 *     see projects with an explicit project_roles row — see
 *     ProjectService.listProjects()).
 *   - Ref strings (case_ref/run_ref/plan_ref) are copied as-is into the new
 *     project — they're only unique per (project_id, ref), not globally (see
 *     schema.ts's `*_project_ref_unique` constraints), so reusing the same
 *     strings in a fresh project is safe.
 *   - `audit_log` and `run_execution_comments` are NOT cloned — supplementary
 *     history, not needed for the new copy to be a fully explorable/workable
 *     project on its own. `defects` are also NOT cloned (BE-02 follow-up —
 *     defect entities have their own ref-counter/audit surface and cloning
 *     them well means remapping run_defect_links back onto cloned defects,
 *     a bigger lift deferred past this hardening pass); run_defect_links'
 *     internal defect_id FK is dropped to null on clone (defect_ref, the
 *     display text, is preserved) so the copy never references the SOURCE
 *     project's defect rows.
 *   - BE-02 hardening: case_versions, case_comments, case_requirements +
 *     requirements, scheduled_runs, and saved_filters are now cloned too
 *     (previously silently dropped). scheduled_runs clones
 *     are deliberately created with `active: false` and `spawnedRunIds: []`
 *     — nextFireAt is copied verbatim from the source and could already be
 *     due, which would otherwise auto-fire a run in the brand new project
 *     the moment the next due-check runs; re-activating is a deliberate
 *     follow-up action on the copy, not an automatic side effect of cloning.
 *     saved_filters' `filterState` JSON is copied as-is without remapping
 *     any case/folder ids it might reference — a best-effort clone; a stale
 *     reference just resolves to "no matches" in the copy rather than
 *     erroring.
 *   - GAP-08: dashboard_layouts is deliberately NOT cloned (it briefly was,
 *     as part of the BE-02 pass above) — the clone should start on the
 *     default dashboard layout, not inherit the source project's
 *     customisation. dashboard_layout_presets was never cloned either, so
 *     this makes the two consistent.
 *   - BUG-239: a case can leave the source (SN-17's move) while the source's
 *     runs keep it as history. A run case or plan case whose case is no
 *     longer in the source, with its snapshots, step results, defect links
 *     and events, is left out of the copy, and so is a requirement link to a
 *     requirement that isn't the source's. They're counted on the
 *     `project.cloned` audit row (`skipped`) and logged. They are never
 *     borrowed: `test_case_id` is NOT NULL with ON DELETE RESTRICT, so the copy
 *     would point at another project's case (an access leak, and it would
 *     block deleting that case). A rerun's `parent_run_id` maps to the copy's
 *     run (null when it isn't in the copy), and plan query ids that aren't in
 *     the copy are dropped.
 *   - ref_counters for the new project are seeded to continue right after
 *     the highest cloned case/run/plan/requirement number, so future creates
 *     via TestCaseService/TestPlanService/TestRunService/RequirementService
 *     don't collide with the cloned refs. `defect` isn't seeded here since
 *     defects aren't cloned — DefectService's ref-minting self-initialises
 *     the counter at 1 on first use in the new project regardless.
 *   - BUG-274 (cloning a very large project loads it all into memory and writes
 *     it in one transaction), with WI-116 (copies, clones and imports stay
 *     hidden until their job finishes): the clone is built in steps that work
 *     a chunk at a time, walking each big source table by id: the base (the
 *     project row as `building`, its member, field assignments and the small
 *     tables, with their id maps), then cases, plan cases, run cases, plan
 *     queries and last results, then the last step (ref counters, `active`,
 *     audit rows). A case's copy is found by its ref in the new project
 *     (`tc_project_ref_unique`), so no phase holds a whole table's id map. A
 *     source of fewer than BULK_JOB_SYNC_THRESHOLD cases runs every step in one
 *     transaction in the request (`cloneProject`); a larger one is a
 *     `project_clone` job (`cloneProjectOrQueue`, `runProjectCloneJob`) that
 *     commits each chunk and keeps its place in its progress; a clone job that
 *     fails for good hands the half-built project to a `project_delete` job
 *     (`failProjectClonesOf`).
 */

import { and, asc, eq, gt, inArray, isNull, sql } from 'drizzle-orm'
import {
  auditLog,
  bulkJobs,
  caseCustomFieldValues,
  caseComments,
  caseRequirements,
  caseVersions,
  customFieldProjectAssignments,
  folders,
  projectRoles,
  projects,
  requirements,
  runAssignees,
  runCaseEvents,
  runCaseStepSnapshots,
  runDefectLinks,
  runStepResults,
  savedFilters,
  scheduledRuns,
  testCaseSteps,
  testCases,
  testPlanCases,
  testPlans,
  testRunCases,
  testRuns,
  type BulkJob,
  type NewCaseComment,
  type NewCaseCustomFieldValue,
  type NewCaseRequirement,
  type NewCaseVersion,
  type NewFolder,
  type NewProjectRole,
  type NewRequirement,
  type NewRunAssignee,
  type NewRunCaseEvent,
  type NewRunCaseStepSnapshot,
  type NewRunDefectLink,
  type NewRunStepResult,
  type NewSavedFilter,
  type NewScheduledRun,
  type NewTestCase,
  type NewTestCaseStep,
  type NewTestPlan,
  type NewTestPlanCase,
  type NewTestRun,
  type NewTestRunCase,
  type TestQueryDefinition,
} from '../schema'
import { db } from '../src/index'
import { assertPermission, getActorOrgAccess, InsufficientPermissionsError, isOrgAdminLevel } from '../src/rbac/assert-min-role'
import { isBulkJobStopping } from '../src/bulk-jobs/stop'
import { jsonText } from '../src/bulk-jobs/json-fields'
import { TerminalJobError } from '../src/bulk-jobs/terminal-error'
import { logger } from '../src/logger'
import { lookupBuiltinRoleDefinitionId } from '../src/rbac/lookup-builtin-role'
import { invalidateProjectAccess } from '../src/rbac/request-scope'
import { insertInChunks, MAX_IN_LIST, selectInChunks } from '../src/utils/chunk'
import { createId } from '../src/utils/id'
import { recordAudit } from './AuditService'
import { BULK_JOB_SYNC_THRESHOLD, enqueueBulkJob } from './BulkJobService'
import { recomputeLastResults } from './LastResultService'
import { duplicateSlugMessage, loadMemberIdentity, type ProjectSummary } from './ProjectService'

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

export interface CloneProjectInput {
  actorId: string
  sourceProjectId: string
  /** Optional overrides — a reasonable default slug/name is generated if omitted. */
  slug?: string
  name?: string
}

export type ProjectCloneErrorCode = 'PROJECT_NOT_FOUND' | 'INSUFFICIENT_PERMISSIONS' | 'DUPLICATE_SLUG'

export class ProjectCloneError extends Error {
  constructor(
    message: string,
    public readonly code: ProjectCloneErrorCode,
  ) {
    super(message)
    this.name = 'ProjectCloneError'
  }
}

function isDuplicateKeyError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'errno' in err &&
    (err as { errno: number }).errno === 1062
  )
}

/** Rows one clone chunk reads from a big table (cases, plan cases, run cases). */
export const CLONE_CHUNK = MAX_IN_LIST

/** The steps after the base, in order; `finish` is the last transaction. */
export const CLONE_PHASES = ['cases', 'plan_cases', 'run_cases', 'plan_queries', 'last_results'] as const
export type ClonePhase = (typeof CLONE_PHASES)[number]
export type CloneCursor = { phase: ClonePhase | 'finish'; after: string }

/** BUG-239: rows left out because their case (or requirement) isn't the source's. */
export interface CloneSkipped {
  runCases: number
  planCases: number
  requirementLinks: number
}

/** What the base step wrote: the new project and the small tables' id maps (kept in a clone job's payload). */
export interface ResolvedClone {
  newProjectId: string
  slug: string
  name: string
  folderMap: Record<string, string>
  requirementMap: Record<string, string>
  planMap: Record<string, string>
  runMap: Record<string, string>
}

type CloneSource = typeof projects.$inferSelect

interface CloneContext {
  source: CloneSource
  actorId: string
  maps: ResolvedClone
}

// ---------------------------------------------------------------------------
// Checks and the new project's key
// ---------------------------------------------------------------------------

/** The checks every clone makes first: an active actor, read access to the source (BUG-180), the effective org. */
async function checkCloneSource(input: { actorId: string; sourceProjectId: string }) {
  // WI-109: the effective org (a Super Admin's switched org).
  const actor = await getActorOrgAccess(input.actorId)
  if (!actor?.isActive) {
    throw new ProjectCloneError('Insufficient permissions for this action.', 'INSUFFICIENT_PERMISSIONS')
  }
  // BUG-180: read access to the source before anything of it is read.
  try {
    await assertPermission(input.actorId, input.sourceProjectId, 'projects', 'view')
  } catch (err) {
    if (err instanceof InsufficientPermissionsError) {
      throw new ProjectCloneError('Insufficient permissions for this action.', 'INSUFFICIENT_PERMISSIONS')
    }
    throw err
  }
  const [source] = await db
    .select()
    .from(projects)
    .where(and(eq(projects.id, input.sourceProjectId), eq(projects.orgId, actor.orgId)))
    .limit(1)
  if (!source) {
    throw new ProjectCloneError('Source project not found.', 'PROJECT_NOT_FOUND')
  }
  return { actor, source }
}

/** Keys queued or running clone jobs of the org will take (their project row may not exist yet). */
async function keysReservedByCloneJobs(orgId: string): Promise<Set<string>> {
  const rows = await db
    .select({ slug: jsonText(bulkJobs.payload, '$.slug') })
    .from(bulkJobs)
    .innerJoin(projects, eq(projects.id, bulkJobs.projectId))
    .where(
      and(eq(projects.orgId, orgId), eq(bulkJobs.jobType, 'project_clone'), inArray(bulkJobs.status, ['queued', 'running'])),
    )
  return new Set(rows.map((row) => row.slug).filter((slug): slug is string => !!slug))
}

/** The new project's slug and name: the caller's, or the next `<source slug><n>` and "<source name> <n>". */
async function resolveCloneKey(source: CloneSource, input: CloneProjectInput): Promise<{ slug: string; name: string }> {
  // Sequential clone slugs: dp2, dp3, ... (keys DP2, DP3, ...) instead of a
  // random suffix — matches the old local clones' DP1/DP2 naming. A building
  // project's slug is taken like any other; a queued clone job's is reserved.
  let slug = input.slug
  if (!slug) {
    const existing = await db
      .select({ slug: projects.slug })
      .from(projects)
      .where(eq(projects.orgId, source.orgId))
    const taken = new Set([...existing.map((p) => p.slug), ...(await keysReservedByCloneJobs(source.orgId))])
    let n = 2
    while (taken.has(`${source.slug}${n}`)) n += 1
    slug = `${source.slug}${n}`
  }
  // "Demo Project 2" for slug dp2, etc.; generic "(copy)" when the slug was
  // caller-supplied and doesn't follow the sequential pattern.
  const seqMatch = slug.startsWith(source.slug) ? slug.slice(source.slug.length) : ''
  const name =
    input.name ?? (/^\d+$/.test(seqMatch) ? `${source.name} ${seqMatch}` : `${source.name} (copy)`)
  return { slug, name }
}

async function duplicateSlugError(orgId: string, slug: string, actorLevel: number): Promise<ProjectCloneError> {
  // BUG-420: the same words as create and rename. Only an organisation admin learns that an archived or
  // being-deleted project holds the key: anyone who can view the source may clone (BUG-416).
  return new ProjectCloneError(
    await duplicateSlugMessage(orgId, slug, { revealStatus: isOrgAdminLevel(actorLevel) }),
    'DUPLICATE_SLUG',
  )
}

/** BUG-274: the source's cases a clone copies (every one but those a job is still building), one COUNT. */
export async function countSourceCases(projectId: string): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`COUNT(*)` })
    .from(testCases)
    .where(and(eq(testCases.projectId, projectId), isNull(testCases.buildingJobId)))
  return Number(row?.n ?? 0)
}

// ---------------------------------------------------------------------------
// The steps
// ---------------------------------------------------------------------------

/**
 * The base: the project row (`building`: hidden and refused everywhere until the last step), the cloner's
 * Administrator grant, the custom-field assignments and the small tables (folders, requirements, plans, runs and
 * their assignees, scheduled runs, saved filters), with fresh ids. A plan's static case ids stay the source's until
 * the `plan_queries` phase maps them.
 */
async function writeCloneBase(
  tx: Tx,
  input: { source: CloneSource; actorId: string; slug: string; name: string },
): Promise<ResolvedClone> {
  const { source, actorId } = input
  const sourceProjectId = source.id
  const newProjectId = createId()
  const sourceFolders = await tx
    .select()
    .from(folders)
    .where(and(eq(folders.projectId, sourceProjectId), isNull(folders.recycledAt)))
  const sourcePlans = await tx.select().from(testPlans).where(eq(testPlans.projectId, sourceProjectId))
  const sourceRuns = await tx
    .select()
    .from(testRuns)
    .where(eq(testRuns.projectId, sourceProjectId))
    .orderBy(asc(testRuns.createdAt))
  const sourceRunAssignees = await tx
    .select({ assignee: runAssignees })
    .from(runAssignees)
    .innerJoin(testRuns, eq(testRuns.id, runAssignees.testRunId))
    .where(eq(testRuns.projectId, sourceProjectId))
  const sourceRequirements = await tx.select().from(requirements).where(eq(requirements.projectId, sourceProjectId))
  const sourceScheduledRuns = await tx.select().from(scheduledRuns).where(eq(scheduledRuns.projectId, sourceProjectId))
  const sourceSavedFilters = await tx.select().from(savedFilters).where(eq(savedFilters.projectId, sourceProjectId))
  const sourceCustomFieldAssignments = await tx
    .select({ fieldId: customFieldProjectAssignments.fieldId, active: customFieldProjectAssignments.active })
    .from(customFieldProjectAssignments)
    .where(eq(customFieldProjectAssignments.projectId, sourceProjectId))

  const folderMap = Object.fromEntries(sourceFolders.map((f) => [f.id, createId()]))
  const planMap = Object.fromEntries(sourcePlans.map((p) => [p.id, createId()]))
  const runMap = Object.fromEntries(sourceRuns.map((r) => [r.id, createId()]))
  const requirementMap = Object.fromEntries(sourceRequirements.map((r) => [r.id, createId()]))

  const newFolders: NewFolder[] = sourceFolders.map((f) => ({
    ...f,
    id: folderMap[f.id]!,
    projectId: newProjectId,
    parentId: f.parentId ? folderMap[f.parentId] ?? null : null,
    // WI-90: a clone never carries the source's import ids.
    externalSource: null,
    externalId: null,
  }))

  const newPlans: NewTestPlan[] = sourcePlans.map((p) => ({
    ...p,
    id: planMap[p.id]!,
    projectId: newProjectId,
    // GAP-01 Option (a): the query definition references source case/folder ids
    // (static caseIds / folder folderIds); remap them to the clone's fresh ids
    // so the copied plan resolves to the same cases. Folder ids now; case ids in
    // the `plan_queries` phase, once the cases exist. The '__unfiled__' sentinel
    // and condition groups (field/operator/value, no ids) pass through as-is.
    queryDefinition: p.queryDefinition
      ? p.queryDefinition.map((q) => ({
          ...q,
          // BUG-239: an id that isn't in the copy is dropped, never passed through.
          ...(q.folderIds
            ? { folderIds: q.folderIds.flatMap((id) => (id === '__unfiled__' ? [id] : folderMap[id] ? [folderMap[id]!] : [])) }
            : {}),
        }))
      : null,
    externalSource: null,
    externalId: null,
  }))

  const newRuns: NewTestRun[] = sourceRuns.map((r) => ({
    ...r,
    id: runMap[r.id]!,
    projectId: newProjectId,
    testPlanId: r.testPlanId ? planMap[r.testPlanId] ?? null : null,
    // BUG-239: a rerun points at the copy's parent run, never the source's.
    parentRunId: r.parentRunId ? runMap[r.parentRunId] ?? null : null,
    // WI-100: milestones are not cloned, and a clone can't point at the source project's.
    milestoneId: null,
    externalSource: null,
    externalId: null,
    // VF-40: set by the automation ingest only; a clone's runs are not automated.
    isAutomated: false,
    automationSource: null,
    automationFields: null,
    // WI-158b: only automated runs carry a pin.
    pinnedAt: null,
    pinnedBy: null,
  }))

  const newRunAssignees: NewRunAssignee[] = sourceRunAssignees.map(({ assignee: a }) => ({
    ...a,
    id: createId(),
    testRunId: runMap[a.testRunId]!,
  }))

  const newRequirements: NewRequirement[] = sourceRequirements.map((r) => ({
    ...r,
    id: requirementMap[r.id]!,
    projectId: newProjectId,
    // WI-151: a clone never carries the source's import ids.
    externalSource: null,
    externalId: null,
  }))

  const newScheduledRuns: NewScheduledRun[] = sourceScheduledRuns.map((sr) => ({
    ...sr,
    id: createId(),
    projectId: newProjectId,
    testPlanId: sr.testPlanId ? planMap[sr.testPlanId] ?? null : null,
    // Deliberately inactive on clone — see file header for why.
    active: false,
    spawnedRunIds: [],
  }))

  const newSavedFilters: NewSavedFilter[] = sourceSavedFilters.map((f) => ({
    ...f,
    id: createId(),
    projectId: newProjectId,
  }))

  const actorRoleRow: NewProjectRole = {
    id: createId(),
    projectId: newProjectId,
    userId: actorId,
    roleDefinitionId: await lookupBuiltinRoleDefinitionId(source.orgId, 'Administrator'),
    grantedBy: actorId,
  }

  await tx.insert(projects).values({
    id: newProjectId,
    orgId: source.orgId,
    slug: input.slug,
    name: input.name,
    description: source.description,
    status: 'building',
    createdBy: actorId,
  })
  await tx.insert(projectRoles).values(actorRoleRow)
  // BUG-250: every row list goes in statements of INSERT_CHUNK rows, so a large project never binds all its rows at once.
  await insertInChunks(
    tx,
    customFieldProjectAssignments,
    sourceCustomFieldAssignments.map((assignment) => ({
      id: createId(),
      fieldId: assignment.fieldId,
      projectId: newProjectId,
      active: assignment.active,
    })),
  )
  await insertInChunks(tx, folders, newFolders)
  await insertInChunks(tx, requirements, newRequirements)
  await insertInChunks(tx, testPlans, newPlans)
  await insertInChunks(tx, testRuns, newRuns)
  await insertInChunks(tx, runAssignees, newRunAssignees)
  await insertInChunks(tx, scheduledRuns, newScheduledRuns)
  await insertInChunks(tx, savedFilters, newSavedFilters)
  return { newProjectId, slug: input.slug, name: input.name, folderMap, requirementMap, planMap, runMap }
}

/** New case ids by ref, in the new project (refs are copied as-is and unique per project). */
async function newCaseIdsByRef(tx: Tx, newProjectId: string, refs: string[]): Promise<Map<string, string>> {
  const rows = await selectInChunks([...new Set(refs)], (part) =>
    tx
      .select({ id: testCases.id, caseRef: testCases.caseRef })
      .from(testCases)
      .where(and(eq(testCases.projectId, newProjectId), inArray(testCases.caseRef, part))),
  )
  return new Map(rows.map((row) => [row.caseRef, row.id]))
}

type ChunkResult = { next: string | null; rows: number; skipped: CloneSkipped }

const noneSkipped = (): CloneSkipped => ({ runCases: 0, planCases: 0, requirementLinks: 0 })

/** Cases with their steps, field values, versions, comments and requirement links: one chunk by case id. */
async function cloneCasesChunk(tx: Tx, ctx: CloneContext, after: string): Promise<ChunkResult> {
  const { maps } = ctx
  // WI-116: never a case a job is still building in the source (it would stay hidden in the clone for good).
  const sourceCases = await tx
    .select()
    .from(testCases)
    .where(and(eq(testCases.projectId, ctx.source.id), isNull(testCases.buildingJobId), gt(testCases.id, after)))
    .orderBy(asc(testCases.id))
    .limit(CLONE_CHUNK)
  const skipped = noneSkipped()
  if (sourceCases.length === 0) return { next: null, rows: 0, skipped }
  const ids = sourceCases.map((c) => c.id)
  const caseIdMap = new Map(ids.map((id) => [id, createId()]))
  const steps = await tx.select().from(testCaseSteps).where(inArray(testCaseSteps.testCaseId, ids))
  const stepIdMap = new Map(steps.map((step) => [step.id, createId()]))
  const values = await tx.select().from(caseCustomFieldValues).where(inArray(caseCustomFieldValues.caseId, ids))
  const versions = await tx.select().from(caseVersions).where(inArray(caseVersions.caseId, ids))
  const comments = await tx.select().from(caseComments).where(inArray(caseComments.testCaseId, ids))
  const links = await tx.select().from(caseRequirements).where(inArray(caseRequirements.testCaseId, ids))
  // BUG-239: a link to a requirement that isn't the source's is left out (and counted).
  const keptLinks = links.filter((link) => maps.requirementMap[link.requirementId])
  skipped.requirementLinks = links.length - keptLinks.length

  const newCases: NewTestCase[] = sourceCases.map((c) => ({
    ...c,
    id: caseIdMap.get(c.id)!,
    projectId: maps.newProjectId,
    folderId: c.folderId ? maps.folderMap[c.folderId] ?? null : null,
    externalSource: null,
    externalId: null,
  }))
  const newSteps: NewTestCaseStep[] = steps.map((s) => ({ ...s, id: stepIdMap.get(s.id)!, testCaseId: caseIdMap.get(s.testCaseId)! }))
  const newValues: NewCaseCustomFieldValue[] = values.map((v) => ({ ...v, id: createId(), caseId: caseIdMap.get(v.caseId)! }))
  const newVersions: NewCaseVersion[] = versions.map((v) => ({ ...v, id: createId(), caseId: caseIdMap.get(v.caseId)! }))
  const newComments: NewCaseComment[] = comments.map((c) => ({
    ...c,
    id: createId(),
    testCaseId: caseIdMap.get(c.testCaseId)!,
    testCaseStepId: c.testCaseStepId ? stepIdMap.get(c.testCaseStepId) ?? null : null,
    externalSource: null,
    externalId: null,
  }))
  const newLinks: NewCaseRequirement[] = keptLinks.map((link) => ({
    ...link,
    id: createId(),
    testCaseId: caseIdMap.get(link.testCaseId)!,
    requirementId: maps.requirementMap[link.requirementId]!,
  }))
  await insertInChunks(tx, testCases, newCases)
  await insertInChunks(tx, caseCustomFieldValues, newValues)
  await insertInChunks(tx, testCaseSteps, newSteps)
  await insertInChunks(tx, caseVersions, newVersions)
  await insertInChunks(tx, caseComments, newComments)
  await insertInChunks(tx, caseRequirements, newLinks)
  return { next: sourceCases.length < CLONE_CHUNK ? null : ids[ids.length - 1]!, rows: sourceCases.length, skipped }
}

/** Plan cases: one chunk by plan-case id; the case found by its ref in the new project. */
async function clonePlanCasesChunk(tx: Tx, ctx: CloneContext, after: string): Promise<ChunkResult> {
  const { maps } = ctx
  const rows = await tx
    .select({ planCase: testPlanCases, caseRef: testCases.caseRef, caseProjectId: testCases.projectId, caseBuilding: testCases.buildingJobId })
    .from(testPlanCases)
    .innerJoin(testPlans, eq(testPlans.id, testPlanCases.testPlanId))
    .leftJoin(testCases, eq(testCases.id, testPlanCases.testCaseId))
    .where(and(eq(testPlans.projectId, ctx.source.id), gt(testPlanCases.id, after)))
    .orderBy(asc(testPlanCases.id))
    .limit(CLONE_CHUNK)
  const skipped = noneSkipped()
  if (rows.length === 0) return { next: null, rows: 0, skipped }
  // A plan created after the base isn't in the copy. BUG-239: a case no longer in the source is left out (and counted).
  const inCopy = rows.filter((row) => maps.planMap[row.planCase.testPlanId])
  const inSource = inCopy.filter((row) => row.caseProjectId === ctx.source.id && row.caseBuilding === null && row.caseRef)
  const byRef = await newCaseIdsByRef(tx, maps.newProjectId, inSource.map((row) => row.caseRef!))
  // A case created in the source after the cases phase has no copy: its plan case is left out too (and counted),
  // never written with a missing case (the clone isn't a snapshot; the source stays editable while it runs).
  const kept = inSource.filter((row) => byRef.has(row.caseRef!))
  skipped.planCases = inCopy.length - kept.length
  const newPlanCases: NewTestPlanCase[] = kept.map(({ planCase, caseRef }) => ({
    ...planCase,
    id: createId(),
    testPlanId: maps.planMap[planCase.testPlanId]!,
    testCaseId: byRef.get(caseRef!)!,
  }))
  await insertInChunks(tx, testPlanCases, newPlanCases)
  return { next: rows.length < CLONE_CHUNK ? null : rows[rows.length - 1]!.planCase.id, rows: rows.length, skipped }
}

/** New step ids for source step ids: the same position in the copy of the same case (found by its ref). */
async function newStepIds(tx: Tx, ctx: CloneContext, sourceStepIds: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  for (let i = 0; i < sourceStepIds.length; i += MAX_IN_LIST) {
    const part = sourceStepIds.slice(i, i + MAX_IN_LIST)
    const [rows] = (await tx.execute(sql`
      SELECT s.id AS src, MIN(ns.id) AS dst
        FROM test_case_steps s
        JOIN test_cases c ON c.id = s.test_case_id AND c.project_id = ${ctx.source.id}
        JOIN test_cases nc ON nc.project_id = ${ctx.maps.newProjectId} AND nc.case_ref = c.case_ref
        JOIN test_case_steps ns ON ns.test_case_id = nc.id AND ns.position = s.position
       WHERE s.id IN (${sql.join(part.map((id) => sql`${id}`), sql`, `)})
       GROUP BY s.id
    `)) as unknown as [Array<{ src: string; dst: string }>]
    for (const row of rows) out.set(row.src, row.dst)
  }
  return out
}

/** Run cases with their step snapshots, step results, defect links and events: one chunk by run-case id. */
async function cloneRunCasesChunk(tx: Tx, ctx: CloneContext, after: string): Promise<ChunkResult> {
  const { maps } = ctx
  const rows = await tx
    .select({ runCase: testRunCases, caseRef: testCases.caseRef, caseProjectId: testCases.projectId, caseBuilding: testCases.buildingJobId })
    .from(testRunCases)
    .innerJoin(testRuns, eq(testRuns.id, testRunCases.testRunId))
    .leftJoin(testCases, eq(testCases.id, testRunCases.testCaseId))
    .where(and(eq(testRuns.projectId, ctx.source.id), gt(testRunCases.id, after)))
    .orderBy(asc(testRunCases.id))
    .limit(CLONE_CHUNK)
  const skipped = noneSkipped()
  if (rows.length === 0) return { next: null, rows: 0, skipped }
  const inCopy = rows.filter((row) => maps.runMap[row.runCase.testRunId])
  // BUG-239: a run case whose case left the source is left out with its children (and counted).
  const inSource = inCopy.filter((row) => row.caseProjectId === ctx.source.id && row.caseBuilding === null && row.caseRef)
  const byRef = await newCaseIdsByRef(tx, maps.newProjectId, inSource.map((row) => row.caseRef!))
  // A case created in the source after the cases phase has no copy: its run case is left out with every child row
  // (snapshots, results, defect links, events are all keyed off the kept run cases below), and counted.
  const kept = inSource.filter((row) => byRef.has(row.caseRef!))
  skipped.runCases = inCopy.length - kept.length
  const runCaseIdMap = new Map(kept.map((row) => [row.runCase.id, createId()]))
  const keptIds = [...runCaseIdMap.keys()]
  const snapshots = keptIds.length
    ? await selectInChunks(keptIds, (part) => tx.select().from(runCaseStepSnapshots).where(inArray(runCaseStepSnapshots.testRunCaseId, part)))
    : []
  const snapshotIdMap = new Map(snapshots.map((s) => [s.id, createId()]))
  const stepIdMap = await newStepIds(tx, ctx, [...new Set(snapshots.map((s) => s.originalStepId).filter((id): id is string => !!id))])
  const results = keptIds.length
    ? await selectInChunks(keptIds, (part) => tx.select().from(runStepResults).where(inArray(runStepResults.testRunCaseId, part)))
    : []
  const defectLinks = keptIds.length
    ? await selectInChunks(keptIds, (part) => tx.select().from(runDefectLinks).where(inArray(runDefectLinks.testRunCaseId, part)))
    : []
  const events = keptIds.length
    ? await selectInChunks(keptIds, (part) => tx.select().from(runCaseEvents).where(inArray(runCaseEvents.testRunCaseId, part)))
    : []

  const newRunCases: NewTestRunCase[] = kept.map(({ runCase, caseRef }) => ({
    ...runCase,
    id: runCaseIdMap.get(runCase.id)!,
    testRunId: maps.runMap[runCase.testRunId]!,
    testCaseId: byRef.get(caseRef!)!,
  }))
  const newSnapshots: NewRunCaseStepSnapshot[] = snapshots.map((s) => ({
    ...s,
    id: snapshotIdMap.get(s.id)!,
    testRunCaseId: runCaseIdMap.get(s.testRunCaseId)!,
    originalStepId: s.originalStepId ? stepIdMap.get(s.originalStepId) ?? null : null,
  }))
  const newResults: NewRunStepResult[] = results
    .filter((r) => snapshotIdMap.has(r.stepSnapshotId))
    .map((r) => ({
      ...r,
      id: createId(),
      testRunCaseId: runCaseIdMap.get(r.testRunCaseId)!,
      stepSnapshotId: snapshotIdMap.get(r.stepSnapshotId)!,
    }))
  const newDefectLinks: NewRunDefectLink[] = defectLinks.map((d) => ({
    ...d,
    id: createId(),
    testRunCaseId: runCaseIdMap.get(d.testRunCaseId)!,
    // Phase E: `defects` entities are not cloned, so drop any internal FK to avoid the clone referencing the
    // SOURCE project's defect row. defect_ref (the DEF-<n> key) is preserved, so the chip renders as a plain ref.
    defectId: null,
  }))
  const newEvents: NewRunCaseEvent[] = events.map((e) => ({ ...e, id: createId(), testRunCaseId: runCaseIdMap.get(e.testRunCaseId)! }))
  await insertInChunks(tx, testRunCases, newRunCases)
  await insertInChunks(tx, runCaseStepSnapshots, newSnapshots)
  await insertInChunks(tx, runStepResults, newResults)
  await insertInChunks(tx, runDefectLinks, newDefectLinks)
  await insertInChunks(tx, runCaseEvents, newEvents)
  return { next: rows.length < CLONE_CHUNK ? null : rows[rows.length - 1]!.runCase.id, rows: rows.length, skipped }
}

/** A plan's static case ids, mapped to the copy's by ref: one plan per chunk. */
async function clonePlanQueriesChunk(tx: Tx, ctx: CloneContext, after: string): Promise<ChunkResult> {
  const [plan] = await tx
    .select({ id: testPlans.id, queryDefinition: testPlans.queryDefinition })
    .from(testPlans)
    .where(and(eq(testPlans.projectId, ctx.maps.newProjectId), gt(testPlans.id, after)))
    .orderBy(asc(testPlans.id))
    .limit(1)
  const skipped = noneSkipped()
  if (!plan) return { next: null, rows: 0, skipped }
  const queries = plan.queryDefinition
  if (queries?.some((q) => q.caseIds?.length)) {
    const mapped: TestQueryDefinition[] = []
    for (const q of queries) {
      if (!q.caseIds) {
        mapped.push(q)
        continue
      }
      const refs = await selectInChunks(q.caseIds, (part) =>
        tx
          .select({ id: testCases.id, caseRef: testCases.caseRef })
          .from(testCases)
          .where(and(eq(testCases.projectId, ctx.source.id), isNull(testCases.buildingJobId), inArray(testCases.id, part))),
      )
      const refById = new Map(refs.map((row) => [row.id, row.caseRef]))
      const byRef = await newCaseIdsByRef(tx, ctx.maps.newProjectId, refs.map((row) => row.caseRef))
      // BUG-239: an id that isn't in the copy is dropped, never passed through.
      mapped.push({ ...q, caseIds: q.caseIds.flatMap((id) => {
        const ref = refById.get(id)
        const copy = ref ? byRef.get(ref) : undefined
        return copy ? [copy] : []
      }) })
    }
    await tx.update(testPlans).set({ queryDefinition: mapped, updatedAt: sql`${testPlans.updatedAt}` }).where(eq(testPlans.id, plan.id))
  }
  return { next: plan.id, rows: 1, skipped }
}

/** The copy's maintained last results, a chunk of its cases at a time. */
async function cloneLastResultsChunk(tx: Tx, ctx: CloneContext, after: string): Promise<ChunkResult> {
  const rows = await tx
    .select({ id: testCases.id })
    .from(testCases)
    .where(and(eq(testCases.projectId, ctx.maps.newProjectId), gt(testCases.id, after)))
    .orderBy(asc(testCases.id))
    .limit(CLONE_CHUNK)
  if (rows.length === 0) return { next: null, rows: 0, skipped: noneSkipped() }
  await recomputeLastResults(tx, rows.map((row) => row.id))
  return { next: rows.length < CLONE_CHUNK ? null : rows[rows.length - 1]!.id, rows: rows.length, skipped: noneSkipped() }
}

function cloneChunk(tx: Tx, ctx: CloneContext, phase: ClonePhase, after: string): Promise<ChunkResult> {
  switch (phase) {
    case 'cases':
      return cloneCasesChunk(tx, ctx, after)
    case 'plan_cases':
      return clonePlanCasesChunk(tx, ctx, after)
    case 'run_cases':
      return cloneRunCasesChunk(tx, ctx, after)
    case 'plan_queries':
      return clonePlanQueriesChunk(tx, ctx, after)
    case 'last_results':
      return cloneLastResultsChunk(tx, ctx, after)
  }
}

function nextCursor(cursor: CloneCursor, result: ChunkResult): CloneCursor {
  if (result.next !== null) return { phase: cursor.phase, after: result.next }
  const index = CLONE_PHASES.indexOf(cursor.phase as ClonePhase)
  return { phase: CLONE_PHASES[index + 1] ?? 'finish', after: '' }
}

function addSkipped(into: CloneSkipped, more: CloneSkipped): CloneSkipped {
  return {
    runCases: into.runCases + more.runCases,
    planCases: into.planCases + more.planCases,
    requirementLinks: into.requirementLinks + more.requirementLinks,
  }
}

/**
 * The last step: ref counters from the copy's highest refs (read with SQL), `active`, and the `project.cloned` and
 * `project_member.added` audit rows. A no-op once the project is active (a retry after it committed).
 */
async function finishClone(tx: Tx, ctx: CloneContext, skipped: CloneSkipped): Promise<boolean> {
  const { maps, source, actorId } = ctx
  const id = maps.newProjectId
  const [locked] = await tx.select({ status: projects.status }).from(projects).where(eq(projects.id, id)).for('update').limit(1)
  if (locked?.status !== 'building') return false
  // BUG-250: the highest number of each ref (`TC-1042` → 1042), counted by MySQL, never spread into arguments.
  const highest = (column: string, table: string) =>
    sql.raw(`(SELECT COALESCE(MAX(CAST(REGEXP_SUBSTR(${column}, '[0-9]+') AS UNSIGNED)), 0) + 1 FROM ${table} WHERE project_id = `)
  await tx.execute(sql`
    INSERT INTO ref_counters (project_id, entity_type, next_value)
    VALUES (${id}, 'case', ${highest('case_ref', 'test_cases')}${id})),
           (${id}, 'run', ${highest('run_ref', 'test_runs')}${id})),
           (${id}, 'plan', ${highest('plan_ref', 'test_plans')}${id})),
           (${id}, 'requirement', ${highest('requirement_ref', 'requirements')}${id}))
  `)
  await tx.update(projects).set({ status: 'active' }).where(eq(projects.id, id))
  const cloner = await loadMemberIdentity(actorId)
  const [role] = await tx
    .select({ roleDefinitionId: projectRoles.roleDefinitionId })
    .from(projectRoles)
    .where(and(eq(projectRoles.projectId, id), eq(projectRoles.userId, actorId)))
    .limit(1)
  // AUDIT-16/17: the clone-creation event itself is audited even though
  // audit_log is deliberately NOT cloned from the source (see file header).
  await recordAudit(
    {
      orgId: source.orgId,
      projectId: id,
      entityType: 'project',
      entityId: id,
      action: 'project.cloned',
      actorId,
      newValue: { slug: maps.slug, name: maps.name, sourceProjectId: source.id, skipped },
    },
    tx,
  )
  // BUG-182/FU-1: the cloner's Administrator grant is in the trail like any other grant.
  await recordAudit(
    {
      orgId: source.orgId,
      projectId: id,
      entityType: 'project_member',
      entityId: actorId,
      action: 'project_member.added',
      actorId,
      oldValue: null,
      newValue: { roleDefinitionId: role?.roleDefinitionId ?? null, roleName: 'Administrator' },
      metadata: cloner,
    },
    tx,
  )
  return true
}

function logSkipped(sourceProjectId: string, newProjectId: string, skipped: CloneSkipped): void {
  if (skipped.runCases > 0 || skipped.planCases > 0 || skipped.requirementLinks > 0) {
    logger.warn('[ProjectCloneService] clone skipped rows whose case left the source project', {
      sourceProjectId,
      newProjectId,
      ...skipped,
    })
  }
}

// ---------------------------------------------------------------------------
// In the request: every step in one transaction
// ---------------------------------------------------------------------------

/** Clones the project in one transaction, in the request (below BULK_JOB_SYNC_THRESHOLD cases: Create Demo Project). */
export async function cloneProject(input: CloneProjectInput): Promise<ProjectSummary> {
  const { actorId } = input
  const { actor, source } = await checkCloneSource(input)
  const { slug, name } = await resolveCloneKey(source, input)
  let maps: ResolvedClone
  let skipped = noneSkipped()
  try {
    maps = await db.transaction(async (tx) => {
      const base = await writeCloneBase(tx, { source, actorId, slug, name })
      const ctx: CloneContext = { source, actorId, maps: base }
      let cursor: CloneCursor = { phase: CLONE_PHASES[0], after: '' }
      while (cursor.phase !== 'finish') {
        const result = await cloneChunk(tx, ctx, cursor.phase, cursor.after)
        skipped = addSkipped(skipped, result.skipped)
        cursor = nextCursor(cursor, result)
      }
      await finishClone(tx, ctx, skipped)
      return base
    })
  } catch (err: unknown) {
    if (isDuplicateKeyError(err)) throw await duplicateSlugError(source.orgId, slug, actor.level)
    throw err
  }
  logSkipped(source.id, maps.newProjectId, skipped)

  const [row] = await db.select().from(projects).where(eq(projects.id, maps.newProjectId)).limit(1)
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: row.description,
    status: row.status,
    externalSource: row.externalSource,
    externalId: row.externalId,
    createdByImport: row.createdByImport,
  }
}

// ---------------------------------------------------------------------------
// BUG-274: as a background job
// ---------------------------------------------------------------------------

export interface ProjectClonePayload {
  sourceProjectId: string
  slug: string
  name: string
  /** For the progress message and a failure's title. */
  sourceName: string
  /** Written with the base, in its transaction: a retry skips the base. */
  resolvedClone?: ResolvedClone
}

export interface ProjectCloneProgress {
  phase: ClonePhase | 'finish' | 'done' | 'base'
  cursor?: CloneCursor
  skipped?: CloneSkipped
  processed?: number
  total?: number
  message?: string
}

export type CloneOrQueueResult =
  | { kind: 'cloned'; project: ProjectSummary }
  | { kind: 'queued'; jobId: string; status: 'queued'; caseCount: number }

/**
 * `POST /api/projects/{id}/clone`: below BULK_JOB_SYNC_THRESHOLD source cases the clone is made in the request;
 * from it, the same checks first (the actor, read access, the org, a free key), then a `project_clone` job on the
 * SOURCE project (so the jobs panel names it, and archive or delete of the source waits for it).
 */
export async function cloneProjectOrQueue(input: CloneProjectInput): Promise<CloneOrQueueResult> {
  const { actor, source } = await checkCloneSource(input)
  const caseCount = await countSourceCases(source.id)
  if (caseCount < BULK_JOB_SYNC_THRESHOLD) return { kind: 'cloned', project: await cloneProject(input) }
  const { slug, name } = await resolveCloneKey(source, input)
  const [holder] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.orgId, source.orgId), eq(projects.slug, slug)))
    .limit(1)
  if (holder || (await keysReservedByCloneJobs(source.orgId)).has(slug)) {
    throw await duplicateSlugError(source.orgId, slug, actor.level)
  }
  const payload: ProjectClonePayload = { sourceProjectId: source.id, slug, name, sourceName: source.name }
  const job = await enqueueBulkJob({
    projectId: source.id,
    actorId: input.actorId,
    jobType: 'project_clone',
    payload: payload as unknown as Record<string, unknown>,
  })
  logger.info('[project-clone] queued', { sourceProjectId: source.id, jobId: job.id, caseCount })
  return { kind: 'queued', jobId: job.id, status: job.status, caseCount }
}

/** A clone job hands the drain back after this long (BUG-318), with its place kept. */
const CLONE_SLICE_MS = 4 * 60 * 1000

function cloneMessage(sourceName: string): string {
  return `Cloning ${sourceName}… The new project appears when the clone completes.`
}

/** Test hooks for the DB spec: `afterChunk` runs after each committed chunk (throw to stop the job there). */
export interface ProjectCloneJobHooks {
  afterChunk?: (cursor: CloneCursor) => void | Promise<void>
}

/**
 * The `project_clone` job (dispatchJob). The first run writes the base and keeps its maps in the payload, in one
 * transaction; every chunk then commits with the job's cursor, so a retry continues after the last committed chunk;
 * the last transaction makes the project active. The job's reads and writes go to the database directly: nothing
 * here asks for permission on the new project, which refuses everyone while it is `building`.
 */
export async function runProjectCloneJob(
  row: BulkJob,
  beat: () => Promise<void>,
  hooks: ProjectCloneJobHooks = {},
): Promise<{ resultEntityId?: string; progress: ProjectCloneProgress; continueLater?: true }> {
  const payload = row.payload as unknown as ProjectClonePayload
  const actorId = row.actorId ?? ''
  const message = cloneMessage(payload.sourceName)
  const saved = (row.progressPayload ?? {}) as unknown as Partial<ProjectCloneProgress>
  let progress: ProjectCloneProgress = { ...saved, phase: saved.phase ?? 'base', message }
  const refusal = (err: unknown): never => {
    if (err instanceof ProjectCloneError) throw new TerminalJobError(err.message)
    throw err
  }
  let maps = payload.resolvedClone
  let source: CloneSource
  if (!maps) {
    const checked = await checkCloneSource({ actorId, sourceProjectId: payload.sourceProjectId }).catch(refusal)
    source = checked.source
    const total = (await countSourceCases(source.id)) + (await countSourceRunCases(source.id))
    try {
      maps = await db.transaction(async (tx) => {
        const base = await writeCloneBase(tx, { source, actorId, slug: payload.slug, name: payload.name })
        progress = { phase: 'cases', cursor: { phase: 'cases', after: '' }, skipped: noneSkipped(), processed: 0, total, message }
        await tx
          .update(bulkJobs)
          .set({
            payload: { ...payload, resolvedClone: base } as unknown as Record<string, unknown>,
            resultEntityId: base.newProjectId,
            progressPayload: progress as unknown as Record<string, unknown>,
            lockedAt: new Date(),
          })
          .where(eq(bulkJobs.id, row.id))
        return base
      })
    } catch (err) {
      if (isDuplicateKeyError(err)) {
        throw new TerminalJobError(await duplicateSlugMessage(source.orgId, payload.slug, { revealStatus: false }))
      }
      throw err
    }
  } else {
    const [found] = await db.select().from(projects).where(eq(projects.id, payload.sourceProjectId)).limit(1)
    if (!found) throw new TerminalJobError('The source project is gone.')
    source = found
  }
  const ctx: CloneContext = { source, actorId, maps }
  const [target] = await db.select({ status: projects.status }).from(projects).where(eq(projects.id, maps.newProjectId)).limit(1)
  if (!target) throw new TerminalJobError('The new project is gone.')
  if (target.status === 'active') {
    return { resultEntityId: maps.newProjectId, progress: { ...progress, phase: 'done', message: `Cloned ${payload.sourceName} as ${maps.name}` } }
  }
  if (target.status !== 'building') throw new TerminalJobError(`The new project is ${target.status}, not being built.`)

  const started = Date.now()
  let cursor: CloneCursor = progress.cursor ?? { phase: 'cases', after: '' }
  let skipped = progress.skipped ?? noneSkipped()
  while (cursor.phase !== 'finish') {
    await beat()
    const at = cursor
    const done = await db.transaction(async (tx) => {
      const result = await cloneChunk(tx, ctx, at.phase as ClonePhase, at.after)
      const next: ProjectCloneProgress = {
        ...progress,
        phase: nextCursor(at, result).phase,
        cursor: nextCursor(at, result),
        skipped: addSkipped(skipped, result.skipped),
        processed: (progress.processed ?? 0) + (at.phase === 'cases' || at.phase === 'run_cases' ? result.rows : 0),
      }
      // In the chunk's transaction, as runChunkedBulkCasesJob writes its progress: a retry never redoes a chunk.
      await tx.update(bulkJobs).set({ progressPayload: next as unknown as Record<string, unknown>, lockedAt: new Date() }).where(eq(bulkJobs.id, row.id))
      return next
    })
    progress = done
    cursor = done.cursor!
    skipped = done.skipped!
    await hooks.afterChunk?.(at)
    // BUG-318: a bounded slice, then the drain gets the worker back; BUG-339: at once when the server is stopping.
    if (cursor.phase !== 'finish' && (isBulkJobStopping() || Date.now() - started > CLONE_SLICE_MS)) {
      return { resultEntityId: maps.newProjectId, progress, continueLater: true }
    }
  }
  await db.transaction((tx) => finishClone(tx, ctx, skipped))
  // An access answer cached while it was building is a refusal: drop it.
  invalidateProjectAccess(maps.newProjectId)
  logSkipped(source.id, maps.newProjectId, skipped)
  logger.info('[project-clone] cloned', { sourceProjectId: source.id, newProjectId: maps.newProjectId, jobId: row.id })
  return {
    resultEntityId: maps.newProjectId,
    progress: { ...progress, phase: 'done', processed: progress.total, message: `Cloned ${payload.sourceName} as ${maps.name}` },
  }
}

async function countSourceRunCases(projectId: string): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`COUNT(*)` })
    .from(testRunCases)
    .innerJoin(testRuns, eq(testRuns.id, testRunCases.testRunId))
    .where(eq(testRuns.projectId, projectId))
  return Number(row?.n ?? 0)
}

/**
 * Clone jobs that failed for good (the drain's catch and the lease sweep): a half-built project goes to `deleting`
 * and a `project_delete` job removes it, queued here directly (not through startProjectDelete: its flag, Super Admin
 * and archived checks are for a person's delete; a clone's leftovers must go wherever it ran). The job's message
 * says so, written after. BUG-546: a project already `active` means `finishClone` committed, so the clone did finish:
 * the job is set succeeded, as its own success write would have (both callers notify after this, so the bell gets a
 * success with the project link). Never throws: the drain carries on.
 */
export async function failProjectClonesOf(jobIds: string[]): Promise<void> {
  if (jobIds.length === 0) return
  try {
    const rows = await db
      .select({
        id: bulkJobs.id,
        actorId: bulkJobs.actorId,
        progressPayload: bulkJobs.progressPayload,
        newProjectId: jsonText(bulkJobs.payload, '$.resolvedClone.newProjectId'),
        sourceName: jsonText(bulkJobs.payload, '$.sourceName'),
        cloneName: jsonText(bulkJobs.payload, '$.resolvedClone.name'),
      })
      .from(bulkJobs)
      .where(and(inArray(bulkJobs.id, jobIds), eq(bulkJobs.jobType, 'project_clone')))
    for (const row of rows) {
      try {
        const removing = row.newProjectId ? await queueCloneRemoval(row.newProjectId, row.actorId, row.id) : false
        const progress = (row.progressPayload ?? {}) as Record<string, unknown>
        let message = removing ? 'Clone failed; the partial copy is being removed.' : 'Clone failed; nothing was created.'
        if (!removing && row.newProjectId) {
          // BUG-546: read apart from queueCloneRemoval, which only reports that the project isn't building.
          const [project] = await db.select({ status: projects.status }).from(projects).where(eq(projects.id, row.newProjectId)).limit(1)
          if (project?.status === 'active') {
            await db
              .update(bulkJobs)
              .set({
                status: 'succeeded',
                lastError: null,
                resultEntityId: row.newProjectId,
                progressPayload: {
                  ...progress,
                  phase: 'done',
                  ...(typeof progress.total === 'number' ? { processed: progress.total } : {}),
                  message: `Cloned ${row.sourceName ?? 'the project'} as ${row.cloneName ?? 'a new project'}`,
                },
              })
              .where(and(eq(bulkJobs.id, row.id), eq(bulkJobs.status, 'failed')))
            logger.info('[project-clone] a clone that failed after finishing counts as succeeded', { jobId: row.id, newProjectId: row.newProjectId })
            continue
          }
          if (project) message = 'Clone failed after the project was created.'
        }
        await db
          .update(bulkJobs)
          .set({ progressPayload: { ...progress, message } })
          .where(eq(bulkJobs.id, row.id))
      } catch (err) {
        logger.error('[project-clone] handing a failed clone to its delete failed', {
          jobId: row.id,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
  } catch (err) {
    logger.error('[project-clone] failed-clone cleanup failed', { jobIds, error: err instanceof Error ? err.message : String(err) })
  }
}

/** BUG-563: how many stuck clone removals one drain queues again at most, and how long after the last one failed. */
const CLONE_REMOVAL_RETRIES_PER_DRAIN = 5
const CLONE_REMOVAL_RETRY_HOURS = 24

/**
 * BUG-563: half-built clones whose removal failed (`restoreDeletingProject` put them back to `building`): a project in
 * `building` whose newest `project_delete` job carries a `cloneJobId`, failed, and finished more than a day ago. A newer
 * delete job of any status rules the project out, so one queued or running is never doubled; a clone still being built
 * has no failed delete, so it never qualifies. Oldest first, at most 5. Reads two JSON paths, never a whole payload.
 * Reads indexes only: failed delete jobs by `bj_status_finished_at_idx` (a range, failed and over a day old), the
 * project by its key, newer deletes by `bj_project_id_idx`. Exported for the spec's EXPLAIN.
 */
export function failedCloneRemovalsQuery() {
  return sql`
    SELECT j.project_id AS projectId,
           JSON_UNQUOTE(JSON_EXTRACT(j.payload, '$.cloneJobId')) AS cloneJobId,
           NULLIF(JSON_UNQUOTE(JSON_EXTRACT(j.payload, '$.actorId')), '') AS actorId
      FROM projects p
      JOIN bulk_jobs j ON j.project_id = p.id AND j.job_type = 'project_delete'
     WHERE p.status = 'building'
       AND j.status = 'failed'
       AND j.finished_at < (NOW() - INTERVAL ${sql.raw(String(CLONE_REMOVAL_RETRY_HOURS))} HOUR)
       AND JSON_EXTRACT(j.payload, '$.cloneJobId') IS NOT NULL
       AND NOT EXISTS (
             SELECT 1 FROM bulk_jobs n
              WHERE n.project_id = j.project_id
                AND n.job_type = 'project_delete'
                AND n.id > j.id
           )
     ORDER BY j.finished_at
     LIMIT ${sql.raw(String(CLONE_REMOVAL_RETRIES_PER_DRAIN))}
  `
}

/**
 * BUG-563: every drain, after BUG-319's recovery, queues the removal of a failed clone again once its last removal
 * failed more than a day ago (`failedCloneRemovalsQuery`), so whatever refused it (cases held elsewhere, files with no
 * storage configured) only delays it. Each retry writes `project.delete_started`, and a failure `project.delete_failed`
 * again. From a project's third failed removal on, each retry logs an error so an operator can look. Once its failed
 * delete is purged (14 days) the project is no longer found and stays hidden. Never throws: logs and carries on.
 * Returns how many removals it queued.
 */
export async function retryFailedCloneRemovals(): Promise<number> {
  let queued = 0
  try {
    const result = await db.execute(failedCloneRemovalsQuery())
    const rows = (Array.isArray(result) ? result[0] : result) as unknown as Array<{
      projectId: string
      cloneJobId: string
      actorId: string | null
    }>
    for (const row of rows) {
      try {
        const [failures] = await db
          .select({ n: sql<number>`COUNT(*)`.mapWith(Number) })
          .from(auditLog)
          .where(
            and(
              eq(auditLog.entityType, 'project'),
              eq(auditLog.entityId, row.projectId),
              eq(auditLog.action, 'project.delete_failed'),
              sql`JSON_UNQUOTE(JSON_EXTRACT(${auditLog.metadata}, '$.reason')) = 'clone_failed'`,
            ),
          )
        if ((failures?.n ?? 0) >= 3) {
          logger.error('[project-clone] a failed clone\'s removal keeps failing; retrying it again', {
            projectId: row.projectId,
            cloneJobId: row.cloneJobId,
            failures: failures?.n ?? 0,
          })
        }
        if (await queueCloneRemoval(row.projectId, row.actorId, row.cloneJobId)) queued += 1
      } catch (err) {
        logger.error('[project-clone] retrying a failed clone\'s removal failed', {
          projectId: row.projectId,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
  } catch (err) {
    logger.error('[project-clone] looking for failed clone removals to retry failed', {
      error: err instanceof Error ? err.message : String(err),
    })
  }
  return queued
}

/** The half-built project to `deleting` and its `project_delete` job, in one transaction. False when nothing is left. */
async function queueCloneRemoval(projectId: string, actorId: string | null, cloneJobId: string): Promise<boolean> {
  const queued = await db.transaction(async (tx) => {
    const [project] = await tx.select().from(projects).where(eq(projects.id, projectId)).for('update').limit(1)
    if (!project || project.status !== 'building') return null
    await tx.update(projects).set({ status: 'deleting' }).where(eq(projects.id, projectId))
    const actor = actorId ?? project.createdBy ?? ''
    await recordAudit(
      {
        orgId: project.orgId,
        projectId: null,
        entityType: 'project',
        entityId: project.id,
        action: 'project.delete_started',
        actorId: actorId,
        metadata: { name: project.name, slug: project.slug, reason: 'clone_failed', cloneJobId },
      },
      tx,
    )
    const job = await enqueueBulkJob(
      {
        projectId: project.id,
        actorId: actor,
        jobType: 'project_delete',
        // BUG-563: marks it a clone removal, so a removal that fails puts the project back to `building`.
        payload: { projectId: project.id, name: project.name, slug: project.slug, actorId: actor, cloneJobId },
      },
      tx,
    )
    return job.id
  })
  if (!queued) return false
  invalidateProjectAccess(projectId)
  logger.info('[project-clone] the failed clone goes to a project_delete job', { projectId, cloneJobId, deleteJobId: queued })
  return true
}
