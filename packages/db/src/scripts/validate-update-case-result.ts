/**
 * Validates ExecutionService.updateCaseResult() against a database seeded once. It never reseeds (G4):
 * it checks the seed fixtures it needs and creates a new run each pass, so it can run twice in a row.
 * Run: pnpm db:validate-update-case-result (in a lane: pnpm --filter @testlane/db validate:update-case-result)
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { config as loadEnv } from 'dotenv'
import { and, asc, count, eq, inArray } from 'drizzle-orm'
import { auditLog, projects, testPlans, testRunCases, testRuns, users } from '../../schema'
import { closeDb, getDb } from '../index'
import { ids, seedRefs } from '../seed/ids'
import { createRun } from '../../services/TestRunService'
import {
  updateCaseResult,
  UpdateCaseResultError,
} from '../../services/ExecutionService'

const monorepoRoot = path.resolve(process.cwd(), '../..')
loadEnv({ path: path.join(monorepoRoot, '.env') })
loadEnv({ path: path.join(monorepoRoot, '.env.local'), override: true })

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`Assertion failed: ${message}`)
}

/** G4: the seed fixtures this check uses, checked instead of reseeding. Writes nothing. */
async function assertSeedFixtures(): Promise<void> {
  const db = getDb()
  const missing: string[] = []
  const [project] = await db.select({ id: projects.id }).from(projects).where(eq(projects.id, seedRefs.projectId))
  if (!project) missing.push(`Demo Project ${seedRefs.projectId}`)
  const [plan] = await db.select({ id: testPlans.id }).from(testPlans).where(eq(testPlans.id, seedRefs.testPlanId))
  if (!plan) missing.push(`seed plan ${seedRefs.testPlanId}`)
  const userIds = [seedRefs.createdBy, ids.users.elena, ids.users.hana]
  const found = await db.select({ id: users.id }).from(users).where(inArray(users.id, userIds))
  if (found.length !== userIds.length) missing.push('seed users')
  if (missing.length > 0) {
    throw new Error(
      'validate-update-case-result needs a seeded database. Seed a disposable database first (a lane database, or pnpm db:seed on a new Docker volume); never reseed your live local database.' +
        `\n(missing: ${missing.join(', ')})`,
    )
  }
}

async function main(): Promise<void> {
  await assertSeedFixtures()

  const db = getDb()

  console.log('[validate] Creating run via TestRunService.create()…')
  const run = await createRun({
    projectId: seedRefs.projectId,
    testPlanId: seedRefs.testPlanId,
    createdBy: seedRefs.createdBy,
  })

  const cases = await db
    .select({
      id: testRunCases.id,
      position: testRunCases.position,
      snapshotCaseRef: testRunCases.snapshotCaseRef,
      snapshotTitle: testRunCases.snapshotTitle,
      snapshotPriority: testRunCases.snapshotPriority,
      snapshotFolderName: testRunCases.snapshotFolderName,
    })
    .from(testRunCases)
    .where(eq(testRunCases.testRunId, run.id))
    .orderBy(asc(testRunCases.position))

  assert(cases.length >= 2, 'need at least 2 run cases from seed plan')

  const casePass = cases[0]
  const caseFail = cases[1]
  const snapshotBefore = { ...casePass }

  console.log('[validate] RBAC: viewer blocked…')
  try {
    await updateCaseResult({
      projectId: seedRefs.projectId,
      testRunId: run.id,
      testRunCaseId: casePass.id,
      actorId: ids.users.hana,
      status: 'pass',
    })
    throw new Error('Expected INSUFFICIENT_PERMISSIONS for viewer')
  } catch (err) {
    assert(
      err instanceof UpdateCaseResultError &&
        err.code === 'INSUFFICIENT_PERMISSIONS',
      `viewer RBAC: ${err}`,
    )
    console.log('[validate] Viewer blocked OK')
  }

  console.log('[validate] Contributor updates case to pass…')
  const passResult = await updateCaseResult({
    projectId: seedRefs.projectId,
    testRunId: run.id,
    testRunCaseId: casePass.id,
    actorId: ids.users.elena,
    status: 'pass',
  })
  assert(passResult.status === 'pass', 'status should be pass')
  assert(passResult.executedBy === ids.users.elena, 'executed_by set')

  console.log('[validate] Contributor updates case to fail with comment…')
  const failResult = await updateCaseResult({
    projectId: seedRefs.projectId,
    testRunId: run.id,
    testRunCaseId: caseFail.id,
    actorId: ids.users.elena,
    status: 'fail',
    comment: 'Login button unresponsive after SSO redirect',
  })
  assert(failResult.status === 'fail', 'status should be fail')
  assert(
    failResult.comment === 'Login button unresponsive after SSO redirect',
    'comment should be saved',
  )

  const [casePassAfter] = await db
    .select({
      snapshotCaseRef: testRunCases.snapshotCaseRef,
      snapshotTitle: testRunCases.snapshotTitle,
      snapshotPriority: testRunCases.snapshotPriority,
      snapshotFolderName: testRunCases.snapshotFolderName,
      status: testRunCases.status,
    })
    .from(testRunCases)
    .where(eq(testRunCases.id, casePass.id))
    .limit(1)

  assert(
    casePassAfter.snapshotCaseRef === snapshotBefore.snapshotCaseRef,
    'snapshotCaseRef mutated',
  )
  assert(
    casePassAfter.snapshotTitle === snapshotBefore.snapshotTitle,
    'snapshotTitle mutated',
  )
  assert(
    casePassAfter.snapshotPriority === snapshotBefore.snapshotPriority,
    'snapshotPriority mutated',
  )
  assert(
    casePassAfter.snapshotFolderName === snapshotBefore.snapshotFolderName,
    'snapshotFolderName mutated',
  )
  assert(casePassAfter.status === 'pass', 'result status not persisted')

  const [resultAuditCount] = await db
    .select({ n: count() })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.entityType, 'test_run_case'),
        eq(auditLog.action, 'result.updated'),
      ),
    )
  assert(resultAuditCount.n >= 2, `expected >=2 result.updated audits, got ${resultAuditCount.n}`)

  console.log('[validate] Sealed run rejects updates…')
  await db
    .update(testRuns)
    .set({ status: 'sealed', sealedAt: new Date(), sealedBy: seedRefs.createdBy })
    .where(eq(testRuns.id, run.id))

  try {
    await updateCaseResult({
      projectId: seedRefs.projectId,
      testRunId: run.id,
      testRunCaseId: casePass.id,
      actorId: ids.users.elena,
      status: 'blocked',
    })
    throw new Error('Expected RUN_NOT_EXECUTABLE on sealed run')
  } catch (err) {
    assert(
      err instanceof UpdateCaseResultError &&
        err.code === 'RUN_NOT_EXECUTABLE',
      `sealed run: ${err}`,
    )
    console.log('[validate] Sealed run blocked OK')
  }

  console.log('[validate] skipped alias maps to skip…')
  await db
    .update(testRuns)
    .set({ status: 'active', sealedAt: null, sealedBy: null })
    .where(eq(testRuns.id, run.id))

  const skipResult = await updateCaseResult({
    projectId: seedRefs.projectId,
    testRunId: run.id,
    testRunCaseId: cases[2]?.id ?? caseFail.id,
    actorId: ids.users.elena,
    status: 'skipped',
  })
  assert(skipResult.status === 'skip', 'skipped should map to skip')

  console.log('[validate] All checks passed.')
}

async function run(): Promise<void> {
  try {
    await main()
  } catch (err) {
    console.error('[validate] Failed:', err instanceof Error ? err.message : err)
    process.exitCode = 1
  } finally {
    await closeDb()
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  void run()
}
