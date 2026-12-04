/**
 * Generate a large project for scale checks (F1, `scale-chunking`).
 *
 * Run from packages/db, against a disposable database only:
 *   DATABASE_URL=mysql://…@127.0.0.1:3306/testlane_lane5_scratch pnpm --filter @testlane/db generate:scale-project
 *   pnpm --filter @testlane/db generate:scale-project   (from a lane worktree, whose .env names testlane_laneN)
 *
 * It refuses, before connecting and with no override, unless DATABASE_URL's host
 * is this machine (localhost, 127.0.0.1 or ::1) and the database is a lane
 * database (`testlane_laneN`) or its name contains `scratch` (WI-84,
 * `checkScaleTarget`). `--i-know-this-is-disposable` is still accepted but no
 * longer needed, and lets nothing else through. Never point it at your live
 * local database (BUG-160).
 *
 * Defaults: 125,000 cases across three folder levels (5 × 5 × 5), 3 steps
 * each; 10 runs, two active ones holding 70,000 run-cases each plus 8 small
 * ones (4 active, 4 sealed), with step snapshots, 'created' events and some
 * results; one static plan of 100,000 cases; one custom field with values on
 * 10,000 cases; 50 requirements and 50 defects. The project goes in the seed
 * org, because the resets act only on seed-org projects.
 *
 * Flags (all optional): --cases N, --steps N, --big-runs N, --big-run-cases N,
 * --small-runs N, --small-run-cases N, --plan-cases N, --name "…", --slug …
 */
import path from 'node:path'
import { config as loadEnv } from 'dotenv'
import { and, eq, sql } from 'drizzle-orm'
import {
  auditLog,
  caseCustomFieldValues,
  customFieldDefinitions,
  customFieldProjectAssignments,
  defects,
  folders,
  projectRoles,
  projects,
  requirements,
  roleDefinitions,
  runAssignees,
  runCaseEvents,
  runCaseStepSnapshots,
  runStepResults,
  testCaseSteps,
  testCases,
  testPlanCases,
  testPlans,
  testRunCases,
  testRuns,
  type NewRunCaseEvent,
  type NewRunCaseStepSnapshot,
  type NewRunStepResult,
  type NewTestCase,
  type NewTestCaseStep,
  type NewTestRunCase,
} from '../../schema'
import { closeDb, getDb } from '../index'
import { ids } from '../seed/ids'
import { createId } from '../utils/id'
import { chunk } from '../utils/chunk'
import { checkScaleTarget } from './scale-target'

const monorepoRoot = path.resolve(process.cwd(), '../..')
loadEnv({ path: path.join(monorepoRoot, '.env') })
loadEnv({ path: path.join(monorepoRoot, '.env.local'), override: true })

/** Rows per generated INSERT; a dev script, so larger than the services' 100. */
const GEN_BATCH = 500

function flag(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : undefined
}

function intFlag(name: string, fallback: number): number {
  const raw = flag(name)
  if (raw === undefined) return fallback
  const n = Number.parseInt(raw, 10)
  if (!Number.isFinite(n) || n < 0) throw new Error(`--${name} must be a whole number, got ${raw}`)
  return n
}

function assertDisposable(): string {
  if (process.argv.includes('--i-know-this-is-disposable')) {
    console.log('[scale] --i-know-this-is-disposable is no longer needed: the target rule alone decides (WI-84).')
  }
  return checkScaleTarget(process.env.DATABASE_URL ?? '')
}

async function insertBatched<T>(rows: T[], insert: (part: T[]) => Promise<unknown>): Promise<void> {
  for (const part of chunk(rows, GEN_BATCH)) await insert(part)
}

const PRIORITIES = ['critical', 'high', 'medium', 'low'] as const
const TYPES = ['functional', 'smoke', 'regression', 'integration', 'security'] as const
const RESULTS = ['pass', 'fail', 'blocked', 'skip'] as const

async function main(): Promise<void> {
  const dbName = assertDisposable()
  const caseCount = intFlag('cases', 125_000)
  const stepsPerCase = intFlag('steps', 3)
  const bigRuns = intFlag('big-runs', 2)
  const bigRunCases = Math.min(intFlag('big-run-cases', 70_000), caseCount)
  const smallRuns = intFlag('small-runs', 8)
  const smallRunCases = Math.min(intFlag('small-run-cases', 500), caseCount)
  const planCases = Math.min(intFlag('plan-cases', 100_000), caseCount)
  const stamp = Date.now().toString(36)
  const name = flag('name') ?? `Scale ${Math.round(caseCount / 1000)}k ${stamp}`
  const slug = flag('slug') ?? `scale-${stamp}`

  const db = getDb()
  const started = Date.now()
  const log = (msg: string) =>
    console.log(`[generate-scale-project] ${((Date.now() - started) / 1000).toFixed(1)}s ${msg}`)
  log(`database ${dbName}: ${caseCount} cases, ${bigRuns}×${bigRunCases} + ${smallRuns}×${smallRunCases} run-cases, plan ${planCases}`)

  const creator = ids.users.demoAdmin
  const people = [ids.users.riley, ids.users.elena, ids.users.devon, ids.users.owen, ids.users.noel]
  const [adminRole] = await db
    .select({ id: roleDefinitions.id })
    .from(roleDefinitions)
    .where(and(eq(roleDefinitions.orgId, ids.org), eq(roleDefinitions.name, 'Project Administrator')))
    .limit(1)
  if (!adminRole) throw new Error('Seed org has no "Project Administrator" role: seed this database first.')

  const projectId = createId()
  await db.insert(projects).values({ id: projectId, orgId: ids.org, slug, name, status: 'active', createdBy: creator })
  // The creation row a real create writes: the rehearsal flag reads the slug at creation from it.
  await db.insert(auditLog).values({
    id: createId(),
    orgId: ids.org,
    projectId,
    entityType: 'project',
    entityId: projectId,
    action: 'project.created',
    actorId: creator,
    newValue: { slug, name },
  })
  await db.insert(projectRoles).values(
    [creator, ...people].map((userId) => ({
      id: createId(),
      projectId,
      userId,
      roleDefinitionId: adminRole.id,
      grantedBy: creator,
    })),
  )
  log(`project ${name} (${slug}) ${projectId}`)

  // Folders: 5 roots × 5 children × 5 grandchildren; cases go in the 125 leaves.
  const folderRows: Array<typeof folders.$inferInsert> = []
  const leaves: Array<{ id: string; name: string }> = []
  for (let a = 0; a < 5; a++) {
    const rootId = createId()
    folderRows.push({ id: rootId, projectId, parentId: null, name: `Area ${a + 1}`, position: a, createdBy: creator })
    for (let b = 0; b < 5; b++) {
      const midId = createId()
      folderRows.push({ id: midId, projectId, parentId: rootId, name: `Module ${a + 1}.${b + 1}`, position: b, createdBy: creator })
      for (let c = 0; c < 5; c++) {
        const leafId = createId()
        const leafName = `Feature ${a + 1}.${b + 1}.${c + 1}`
        folderRows.push({ id: leafId, projectId, parentId: midId, name: leafName, position: c, createdBy: creator })
        leaves.push({ id: leafId, name: leafName })
      }
    }
  }
  await insertBatched(folderRows, (part) => db.insert(folders).values(part))
  log(`${folderRows.length} folders`)

  // Cases, in position order; leaf folders hold consecutive ranges.
  type CaseInfo = { id: string; ref: string; title: string; priority: (typeof PRIORITIES)[number]; type: (typeof TYPES)[number]; folder: string; stepIds: string[] }
  const cases: CaseInfo[] = []
  const perLeaf = Math.ceil(caseCount / leaves.length)
  let caseBatch: NewTestCase[] = []
  let stepBatch: NewTestCaseStep[] = []
  for (let i = 0; i < caseCount; i++) {
    const leaf = leaves[Math.min(Math.floor(i / perLeaf), leaves.length - 1)]!
    const id = createId()
    const info: CaseInfo = {
      id,
      ref: `TC-${i + 1}`,
      title: `Scale case ${i + 1}`,
      priority: PRIORITIES[i % PRIORITIES.length]!,
      type: TYPES[i % TYPES.length]!,
      folder: leaf.name,
      stepIds: [],
    }
    caseBatch.push({
      id,
      caseRef: info.ref,
      projectId,
      folderId: leaf.id,
      title: info.title,
      priority: info.priority,
      type: info.type,
      tags: i % 10 === 0 ? ['scale'] : [],
      assignedTo: i % 3 === 0 ? people[i % people.length]! : null,
      createdBy: creator,
      position: i,
    })
    for (let s = 0; s < stepsPerCase; s++) {
      const stepId = createId()
      info.stepIds.push(stepId)
      stepBatch.push({ id: stepId, testCaseId: id, position: s + 1, action: `Step ${s + 1} of case ${i + 1}`, expectedResult: 'Works' })
    }
    cases.push(info)
    if (caseBatch.length >= GEN_BATCH) {
      await db.insert(testCases).values(caseBatch)
      caseBatch = []
      await insertBatched(stepBatch, (part) => db.insert(testCaseSteps).values(part))
      stepBatch = []
    }
    if ((i + 1) % 25_000 === 0) log(`${i + 1} cases`)
  }
  if (caseBatch.length) await db.insert(testCases).values(caseBatch)
  if (stepBatch.length) await insertBatched(stepBatch, (part) => db.insert(testCaseSteps).values(part))
  log(`${caseCount} cases, ${caseCount * stepsPerCase} steps`)

  // One custom field, values on the first 10,000 cases.
  const fieldId = createId()
  await db.insert(customFieldDefinitions).values({ id: fieldId, orgId: ids.org, name: `Scale note ${stamp}`, type: 'text', required: false, enabled: true })
  await db.insert(customFieldProjectAssignments).values({ id: createId(), fieldId, projectId, active: true })
  await insertBatched(
    cases.slice(0, 10_000).map((c) => ({ id: createId(), caseId: c.id, fieldId, valueText: `note ${c.ref}` })),
    (part) => db.insert(caseCustomFieldValues).values(part),
  )
  log('custom field values')

  await insertBatched(
    Array.from({ length: 50 }, (_, i) => ({ id: createId(), requirementRef: `REQ-${i + 1}`, projectId, title: `Scale requirement ${i + 1}`, createdBy: creator })),
    (part) => db.insert(requirements).values(part),
  )
  await insertBatched(
    Array.from({ length: 50 }, (_, i) => ({ id: createId(), defectRef: `DEF-${i + 1}`, projectId, title: `Scale defect ${i + 1}`, createdBy: creator })),
    (part) => db.insert(defects).values(part),
  )

  // Static plan.
  let planId: string | null = null
  if (planCases > 0) {
    planId = createId()
    await db.insert(testPlans).values({ id: planId, planRef: 'PLAN-001', projectId, title: `Scale plan ${planCases}`, status: 'active', createdBy: creator, ownerId: creator })
    await insertBatched(
      cases.slice(0, planCases).map((c, position) => ({ id: createId(), testPlanId: planId!, testCaseId: c.id, position, addedBy: creator })),
      (part) => db.insert(testPlanCases).values(part),
    )
    log(`plan of ${planCases} cases`)
  }

  // Runs.
  const runSpecs: Array<{ title: string; status: 'active' | 'sealed'; cases: CaseInfo[] }> = []
  for (let r = 0; r < bigRuns; r++) {
    // Overlapping windows, so two big runs share cases.
    const start = Math.min(r * Math.floor((caseCount - bigRunCases) / Math.max(bigRuns - 1, 1)), caseCount - bigRunCases)
    runSpecs.push({ title: `Scale run ${r + 1} (${bigRunCases})`, status: 'active', cases: cases.slice(start, start + bigRunCases) })
  }
  for (let r = 0; r < smallRuns; r++) {
    const start = (r * 997) % Math.max(caseCount - smallRunCases, 1)
    runSpecs.push({ title: `Small run ${r + 1}`, status: r % 2 === 0 ? 'active' : 'sealed', cases: cases.slice(start, start + smallRunCases) })
  }

  const now = new Date()
  for (let r = 0; r < runSpecs.length; r++) {
    const spec = runSpecs[r]!
    const runId = createId()
    const sealed = spec.status === 'sealed'
    await db.insert(testRuns).values({
      id: runId,
      runRef: `RUN-${String(r + 1).padStart(4, '0')}`,
      projectId,
      testPlanId: null,
      title: spec.title,
      status: spec.status,
      createdBy: creator,
      sealedAt: sealed ? now : null,
      sealedBy: sealed ? creator : null,
    })
    await db.insert(runAssignees).values(people.slice(0, 2).map((userId) => ({ id: createId(), testRunId: runId, userId })))

    let runCaseRows: NewTestRunCase[] = []
    let snapshotRows: NewRunCaseStepSnapshot[] = []
    let eventRows: NewRunCaseEvent[] = []
    let stepResultRows: NewRunStepResult[] = []
    const flush = async () => {
      await insertBatched(runCaseRows, (part) => db.insert(testRunCases).values(part))
      await insertBatched(snapshotRows, (part) => db.insert(runCaseStepSnapshots).values(part))
      await insertBatched(eventRows, (part) => db.insert(runCaseEvents).values(part))
      await insertBatched(stepResultRows, (part) => db.insert(runStepResults).values(part))
      runCaseRows = []
      snapshotRows = []
      eventRows = []
      stepResultRows = []
    }
    for (let p = 0; p < spec.cases.length; p++) {
      const c = spec.cases[p]!
      const runCaseId = createId()
      // Sealed runs are fully executed; active ones about one case in five.
      const executed = sealed || p % 5 === 0
      const status = executed ? RESULTS[p % RESULTS.length]! : 'not_run'
      runCaseRows.push({
        id: runCaseId,
        testRunId: runId,
        testCaseId: c.id,
        snapshotCaseRef: c.ref,
        snapshotTitle: c.title,
        snapshotPriority: c.priority,
        snapshotType: c.type,
        snapshotFolderName: c.folder,
        snapshotTags: [],
        assignedTo: p % 4 === 0 ? people[p % people.length]! : null,
        status,
        executedBy: executed ? creator : null,
        executedAt: executed ? now : null,
        position: p,
      })
      eventRows.push({ id: createId(), testRunCaseId: runCaseId, actorId: creator, event: 'created', fromStatus: null, toStatus: 'not_run', at: now })
      if (executed) {
        eventRows.push({ id: createId(), testRunCaseId: runCaseId, actorId: creator, event: 'result', fromStatus: 'not_run', toStatus: status, at: now })
      }
      for (let s = 0; s < c.stepIds.length; s++) {
        const snapshotId = createId()
        snapshotRows.push({ id: snapshotId, testRunCaseId: runCaseId, originalStepId: c.stepIds[s]!, position: s + 1, action: `Step ${s + 1}`, expectedResult: 'Works' })
        // Step results on executed run-cases among the first 25,000 of each run.
        if (executed && p < 25_000) {
          stepResultRows.push({ id: createId(), testRunCaseId: runCaseId, stepSnapshotId: snapshotId, status, executedBy: creator, executedAt: now })
        }
      }
      if (runCaseRows.length >= 5_000) await flush()
    }
    await flush()
    log(`run ${r + 1}/${runSpecs.length} "${spec.title}" ${spec.status}, ${spec.cases.length} run-cases`)
  }

  await db.execute(sql`
    INSERT INTO ref_counters (project_id, entity_type, next_value) VALUES
      (${projectId}, 'case', ${caseCount + 1}),
      (${projectId}, 'run', ${runSpecs.length + 1}),
      (${projectId}, 'plan', ${planId ? 2 : 1}),
      (${projectId}, 'requirement', 51),
      (${projectId}, 'defect', 51)
  `)

  log('done')
  console.log(JSON.stringify({ projectId, slug, name, planId, cases: caseCount, runs: runSpecs.length }))
}

main()
  .catch((err) => {
    console.error('[generate-scale-project] failed:', err)
    process.exitCode = 1
  })
  .finally(() => closeDb())
