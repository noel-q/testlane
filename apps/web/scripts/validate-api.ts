/**
 * HTTP API validation against the app on API_BASE_URL (default http://localhost:3000), whose database
 * was seeded once. It never reseeds (G4): it checks the seed fixtures it needs, removes what an earlier
 * pass left (only rows named VB), and puts back every seeded row it changes, so it can run twice in a row.
 * Run: pnpm start in another terminal, then pnpm api:validate (in a lane, with API_BASE_URL set to the
 * lane's port).
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { config as loadEnv } from 'dotenv'
import { and, asc, eq, inArray, isNotNull, isNull, like, not, or, sql } from 'drizzle-orm'
import { getDb, closeDb } from '@testlane/db'
import {
  bulkJobs,
  projectRoles,
  projects,
  testPlanCases,
  testPlans,
  users,
  caseCustomFieldValues,
  caseRequirements,
  customFieldDefinitions,
  customFieldProjectAssignments,
  folders,
  runCaseEvents,
  runStepResults,
  testCaseSteps,
  testCases,
  testRunCases,
  testRuns,
} from '@testlane/db/schema'
import { ids, seedRefs, readLocalSeedCredentials } from '@testlane/db/seed'
import { countCaseSelection, resolveCaseSelectionIds } from '@testlane/db/services/case-selection'

const monorepoRoot = path.resolve(process.cwd(), '../..')
loadEnv({ path: path.join(monorepoRoot, '.env') })
loadEnv({ path: path.join(monorepoRoot, '.env.local'), override: true })

const BASE_URL = process.env.API_BASE_URL ?? 'http://localhost:3000'

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`Assertion failed: ${message}`)
}

/** TEST-01 — never `.find` on a payload envelope. */
function runCasesFromDetailPayload(
  data: unknown,
): Array<{ testRunCaseId: string; comment: string | null }> {
  if (Array.isArray(data)) return data
  if (data && typeof data === 'object') {
    const rec = data as Record<string, unknown>
    for (const key of ['testRunCases', 'cases', 'items'] as const) {
      if (Array.isArray(rec[key])) {
        return rec[key] as Array<{ testRunCaseId: string; comment: string | null }>
      }
    }
  }
  const keys =
    data && typeof data === 'object' ? Object.keys(data as object).join(',') : String(data)
  throw new Error(`GET run detail did not contain a case array (keys: ${keys})`)
}

/**
 * GLOB-21 (Task 2, audit-sweep): `/api/runs/*` is real-session-only now — the
 * `x-testlane-user-id` dev header this script used to send has been retired.
 * Signs in as each seed user via NextAuth's credentials flow (CSRF token +
 * that account's own local-only password from `.seed-credentials.local.json`)
 * and reuses the resulting session cookie for every subsequent request as that
 * user, exactly like a real browser session.
 */
const SEED_USER_EMAILS: Record<string, string> = {
  [ids.users.hana]: 'hana.lindqvist@example.com',
  [ids.users.riley]: 'riley.chen@example.com',
  [ids.users.elena]: 'elena.voss@example.com',
}

const seedPasswords: Record<string, string> = readLocalSeedCredentials(Object.values(SEED_USER_EMAILS)) ?? {}

const NOT_SEEDED_MESSAGE =
  'api:validate needs a seeded database. Seed a disposable database first (a lane database, or pnpm db:seed on a new Docker volume); never reseed your live local database.'

class NotSeededError extends Error {
  constructor(detail: string) {
    super(`${NOT_SEEDED_MESSAGE}\n(${detail})`)
  }
}

const sessionCookieCache = new Map<string, string>()

function firstCookiePair(setCookieHeaders: string[]): string {
  return setCookieHeaders.map((c) => c.split(';')[0]).join('; ')
}

async function signInAs(email: string): Promise<string> {
  const password = seedPasswords[email]
  if (!password) {
    throw new Error(
      `No local seed password for ${email} in packages/db/.seed-credentials.local.json (see internal notes).`,
    )
  }

  const csrfRes = await fetch(`${BASE_URL}/api/auth/csrf`)
  const { csrfToken } = (await csrfRes.json()) as { csrfToken: string }
  const csrfCookie = firstCookiePair(csrfRes.headers.getSetCookie?.() ?? [])

  const body = new URLSearchParams({
    csrfToken,
    email,
    password,
    callbackUrl: `${BASE_URL}/`,
    json: 'true',
  })
  const signInRes = await fetch(`${BASE_URL}/api/auth/callback/credentials`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Cookie: csrfCookie,
    },
    body: body.toString(),
    redirect: 'manual',
  })

  const setCookies = signInRes.headers.getSetCookie?.() ?? []
  const sessionCookie = setCookies.find((c) => c.includes('next-auth.session-token'))
  if (!sessionCookie) {
    throw new Error(
      `Sign-in failed for ${email} (HTTP ${signInRes.status}) — no session cookie returned.`,
    )
  }
  return sessionCookie.split(';')[0]!
}

async function sessionCookieForUser(userId: string): Promise<string> {
  const cached = sessionCookieCache.get(userId)
  if (cached) return cached

  const email = SEED_USER_EMAILS[userId]
  if (!email) {
    throw new Error(
      `No known email for seed user id ${userId} — add it to SEED_USER_EMAILS.`,
    )
  }
  const cookie = await signInAs(email)
  sessionCookieCache.set(userId, cookie)
  return cookie
}

async function request(
  method: string,
  path: string,
  options: {
    userId?: string
    body?: unknown
    query?: Record<string, string>
  } = {},
): Promise<{ status: number; json: Record<string, unknown> }> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  }
  if (options.userId) {
    headers['Cookie'] = await sessionCookieForUser(options.userId)
  }

  let url = `${BASE_URL}${path}`
  if (options.query) {
    url += `?${new URLSearchParams(options.query).toString()}`
  }

  const res = await fetch(url, {
    method,
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  })

  const json = (await res.json()) as Record<string, unknown>
  return { status: res.status, json }
}

async function assertServerReady(): Promise<void> {
  let health: Response
  try {
    health = await fetch(`${BASE_URL}/api/health`)
  } catch {
    throw new Error(
      `Cannot connect to ${BASE_URL}. In another terminal run: pnpm dev\n` +
        `(If port 3000 is in use but broken, run: pnpm dev:reset && pnpm dev)`,
    )
  }

  if (!health.ok) {
    const body = await health.text()
    const brokenNext =
      body.includes('<!DOCTYPE') ||
      body.includes('vendor-chunks') ||
      body.includes('Cannot find module')
    const hint = brokenNext
      ? '\nFix: pnpm dev:reset   then   pnpm dev'
      : '\nCheck: docker compose ps   and   curl -s http://localhost:3000/api/health'
    throw new Error(
      `GET /api/health returned HTTP ${health.status} (expected 200).${hint}`,
    )
  }
}

/** G4: the seed fixtures every check relies on, checked instead of reseeding. Writes nothing. */
async function assertSeedFixtures(): Promise<void> {
  const db = getDb()
  const [project] = await db.select({ id: projects.id }).from(projects).where(eq(projects.id, seedRefs.projectId))
  if (!project) throw new NotSeededError(`no Demo Project ${seedRefs.projectId}`)
  const [plan] = await db.select({ id: testPlans.id }).from(testPlans).where(eq(testPlans.id, seedRefs.testPlanId))
  if (!plan) throw new NotSeededError(`no seed plan ${seedRefs.testPlanId}`)
  const seedUsers = await db.select({ id: users.id }).from(users).where(inArray(users.id, Object.keys(SEED_USER_EMAILS)))
  if (seedUsers.length !== Object.keys(SEED_USER_EMAILS).length) throw new NotSeededError('seed users missing')
  if (Object.values(SEED_USER_EMAILS).some((email) => !seedPasswords[email])) {
    throw new NotSeededError('packages/db/.seed-credentials.local.json is missing or lacks the seed users')
  }
  try {
    await sessionCookieForUser(seedRefs.createdBy)
  } catch (err) {
    throw new NotSeededError(err instanceof Error ? err.message : String(err))
  }
}

/** Fixture cases: the fixed VB ids, and the copies the copy checks made of the VBCPY fixtures. */
function fixtureCases() {
  return and(
    eq(testCases.projectId, seedRefs.projectId),
    or(like(testCases.id, 'VB%'), like(testCases.title, 'VBCPY fixture %')),
  )
}

function affectedRows(result: unknown): number {
  const header = (Array.isArray(result) ? result[0] : result) as { affectedRows?: number } | undefined
  return Number(header?.affectedRows ?? 0)
}

/**
 * G4: removes what an earlier pass of this script left, by the identifiers it uses only (VB ids and
 * prefixes, runs named "VB …", @example.test users), never by project or date, in foreign-key order.
 */
async function cleanupValidationFixtures(): Promise<void> {
  const db = getDb()
  const projectId = seedRefs.projectId
  const removed: Array<[string, number]> = []
  const caseIds = (await db.select({ id: testCases.id }).from(testCases).where(fixtureCases())).map((row) => row.id)
  const runIds = (
    await db
      .select({ id: testRuns.id })
      .from(testRuns)
      .where(and(eq(testRuns.projectId, projectId), like(testRuns.title, 'VB %')))
  ).map((row) => row.id)
  const userIds = (
    await db
      .select({ id: users.id })
      .from(users)
      .where(and(like(users.id, 'VB%'), like(users.email, '%@example.test')))
  ).map((row) => row.id)
  const chunks = <T,>(list: T[]) => Array.from({ length: Math.ceil(list.length / 1000) }, (_, i) => list.slice(i * 1000, i * 1000 + 1000))
  const sum = async (list: string[], remove: (chunk: string[]) => Promise<unknown>) => {
    let n = 0
    for (const chunk of chunks(list)) n += affectedRows(await remove(chunk))
    return n
  }

  removed.push(['bulk_jobs', affectedRows(await db.delete(bulkJobs).where(and(eq(bulkJobs.projectId, projectId), like(bulkJobs.id, 'VB%'))))])
  removed.push([
    'test_run_cases',
    (await sum(runIds, (chunk) => db.delete(testRunCases).where(inArray(testRunCases.testRunId, chunk)))) +
      (await sum(caseIds, (chunk) => db.delete(testRunCases).where(inArray(testRunCases.testCaseId, chunk)))),
  ])
  removed.push(['test_runs', await sum(runIds, (chunk) => db.delete(testRuns).where(inArray(testRuns.id, chunk)))])
  removed.push(['test_plan_cases', await sum(caseIds, (chunk) => db.delete(testPlanCases).where(inArray(testPlanCases.testCaseId, chunk)))])
  removed.push(['test_cases', await sum(caseIds, (chunk) => db.delete(testCases).where(inArray(testCases.id, chunk)))])
  removed.push(['folders', affectedRows(await db.delete(folders).where(and(eq(folders.projectId, projectId), like(folders.id, 'VB%'))))])
  removed.push(['case_custom_field_values', affectedRows(await db.delete(caseCustomFieldValues).where(like(caseCustomFieldValues.fieldId, 'VB%')))])
  removed.push(['custom_field_project_assignments', affectedRows(await db.delete(customFieldProjectAssignments).where(like(customFieldProjectAssignments.fieldId, 'VB%')))])
  removed.push(['custom_field_definitions', affectedRows(await db.delete(customFieldDefinitions).where(like(customFieldDefinitions.id, 'VB%')))])
  removed.push(['project_roles', await sum(userIds, (chunk) => db.delete(projectRoles).where(inArray(projectRoles.userId, chunk)))])
  removed.push(['users', await sum(userIds, (chunk) => db.delete(users).where(inArray(users.id, chunk)))])
  console.log(`[api] Clean-up of the previous pass removed: ${removed.map(([table, n]) => `${table} ${n}`).join(', ')}`)
}

type SeededCaseState = {
  id: string
  folderId: string | null
  assignedTo: string | null
  isArchived: boolean
  recycledAt: Date | null
  recycledBy: string | null
  position: number
}

/** The Demo Project's own cases (not fixtures), as a section found them. */
async function snapshotSeededCases(): Promise<SeededCaseState[]> {
  return getDb()
    .select({
      id: testCases.id,
      folderId: testCases.folderId,
      assignedTo: testCases.assignedTo,
      isArchived: testCases.isArchived,
      recycledAt: testCases.recycledAt,
      recycledBy: testCases.recycledBy,
      position: testCases.position,
    })
    .from(testCases)
    .where(and(eq(testCases.projectId, seedRefs.projectId), not(fixtureCases()!)))
}

/** Puts back every seeded case a section changed, so the next section and the next pass see the seed. */
async function restoreSeededCases(snapshot: SeededCaseState[]): Promise<void> {
  const db = getDb()
  const now = new Map((await snapshotSeededCases()).map((row) => [row.id, row]))
  let restored = 0
  for (const { id, ...state } of snapshot) {
    const current = now.get(id)
    if (
      current &&
      current.folderId === state.folderId &&
      current.assignedTo === state.assignedTo &&
      current.isArchived === state.isArchived &&
      current.recycledAt?.getTime() === state.recycledAt?.getTime() &&
      current.recycledBy === state.recycledBy &&
      current.position === state.position
    ) {
      continue
    }
    await db.update(testCases).set(state).where(eq(testCases.id, id))
    restored++
  }
  if (restored > 0) console.log(`[api] Put back ${restored} seeded case(s) this section changed.`)
}

async function main(): Promise<void> {
  console.log(`[api] Checking server at ${BASE_URL}…`)
  await assertServerReady()

  await assertSeedFixtures()
  console.log(
    '[api] Writes to the Demo Project: test runs, fixture cases, folders, users and a custom field, all named VB; removes the previous pass\'s first.',
  )
  await cleanupValidationFixtures()

  console.log('[api] POST /api/runs — viewer blocked…')
  const viewerCreate = await request('POST', '/api/runs', {
    userId: ids.users.hana,
    body: {
      projectId: seedRefs.projectId,
      testPlanId: seedRefs.testPlanId,
    },
  })
  assert(viewerCreate.status === 403, `expected 403, got ${viewerCreate.status}`)
  assert(
    (viewerCreate.json.error as { code?: string })?.code ===
      'INSUFFICIENT_PERMISSIONS',
    'expected INSUFFICIENT_PERMISSIONS',
  )

  console.log('[api] POST /api/runs — invalid payload…')
  const invalidCreate = await request('POST', '/api/runs', {
    userId: seedRefs.createdBy,
    body: { testPlanId: seedRefs.testPlanId },
  })
  assert(invalidCreate.status === 400, `expected 400, got ${invalidCreate.status}`)
  assert(
    (invalidCreate.json.error as { code?: string })?.code === 'VALIDATION_ERROR',
    'expected VALIDATION_ERROR',
  )

  console.log('[api] POST /api/runs — create run…')
  const create = await request('POST', '/api/runs', {
    userId: seedRefs.createdBy,
    body: {
      projectId: seedRefs.projectId,
      testPlanId: seedRefs.testPlanId,
    },
  })
  assert(create.status === 201, `expected 201, got ${create.status}`)
  const run = (create.json.data as { id: string; runRef: string }) ?? {}
  assert(!!run.id, 'missing run id in response')

  console.log('[api] GET /api/runs — missing projectId…')
  const listNoProject = await request('GET', '/api/runs', {
    userId: ids.users.hana,
  })
  assert(listNoProject.status === 400, `expected 400, got ${listNoProject.status}`)

  console.log('[api] GET /api/runs — viewer can list…')
  const listRes = await request('GET', '/api/runs', {
    userId: ids.users.hana,
    query: { projectId: seedRefs.projectId },
  })
  assert(listRes.status === 200, `expected 200, got ${listRes.status}`)
  const runs = (listRes.json.data as { runs?: Array<{ id: string }> })?.runs ?? []
  assert(
    runs.some((r) => r.id === run.id),
    'created run should appear in project run list',
  )

  // BUG-259: asked as an org admin, who reaches every project, so the run lookup itself answers.
  console.log('[api] GET /api/runs/:runId — cross-project blocked…')
  const wrongProject = await request('GET', `/api/runs/${run.id}`, {
    userId: seedRefs.createdBy,
    query: { projectId: ids.projects.mobile },
  })
  assert(wrongProject.status === 404, `expected 404, got ${wrongProject.status}`)
  assert(
    (wrongProject.json.error as { code?: string })?.code === 'RUN_NOT_FOUND',
    'expected RUN_NOT_FOUND',
  )

  // BUG-179: Hana has no role on Mobile App, so the project access check refuses before the run lookup.
  console.log('[api] GET /api/runs/:runId — non-member refused…')
  const nonMember = await request('GET', `/api/runs/${run.id}`, {
    userId: ids.users.hana,
    query: { projectId: ids.projects.mobile },
  })
  assert(nonMember.status === 403, `expected 403, got ${nonMember.status}`)
  const nonMemberError = nonMember.json.error as { code?: string; message?: string } | undefined
  assert(nonMemberError?.code === 'INSUFFICIENT_PERMISSIONS', 'expected INSUFFICIENT_PERMISSIONS')
  assert(
    nonMemberError?.message === 'You do not have access to this project.',
    `expected the project access message, got ${JSON.stringify(nonMemberError?.message)}`,
  )

  console.log('[api] GET /api/runs/:runId — viewer can read detail…')
  const detailRes = await request('GET', `/api/runs/${run.id}`, {
    userId: ids.users.hana,
    query: { projectId: seedRefs.projectId },
  })
  assert(detailRes.status === 200, `expected 200, got ${detailRes.status}`)
  const detail = detailRes.json.data as {
    testRunCases?: Array<{ testRunCaseId: string }>
    caseCounts?: { total: number }
  }
  assert(
    (detail.testRunCases?.length ?? 0) >= 2,
    'detail should include test run cases',
  )
  assert(!!detail.testRunCases?.[0]?.testRunCaseId, 'testRunCaseId required for result API')
  assert((detail.caseCounts?.total ?? 0) >= 2, 'caseCounts.total should match cases')

  const cases = detail.testRunCases!
  const runCaseIdFromDetail = cases[0].testRunCaseId
  assert(cases.length >= 2, 'expected at least 2 run cases')

  console.log('[api] POST result — update to pass…')
  const passRes = await request(
    'POST',
    `/api/runs/${run.id}/cases/${runCaseIdFromDetail}/result`,
    {
      userId: ids.users.elena,
      body: { status: 'pass' },
    },
  )
  assert(passRes.status === 200, `expected 200, got ${passRes.status}`)
  assert(
    (passRes.json.data as { status?: string })?.status === 'pass',
    'status should be pass',
  )

  console.log('[api] POST result — update to fail with comment…')
  const failRes = await request(
    'POST',
    `/api/runs/${run.id}/cases/${cases[1].testRunCaseId}/result`,
    {
      userId: ids.users.elena,
      body: {
        status: 'fail',
        comment: 'API validation failure note',
      },
    },
  )
  assert(failRes.status === 200, `expected 200, got ${failRes.status}`)

  console.log('[api] GET detail — comment persisted on run case…')
  const detailAfterComment = await request(
    'GET',
    `/api/runs/${run.id}`,
    {
      userId: ids.users.elena,
      query: { projectId: seedRefs.projectId },
    },
  )
  assert(detailAfterComment.status === 200, `expected 200, got ${detailAfterComment.status}`)
  const detailData = detailAfterComment.json.data
  console.log(
    '[api] GET detail shape:',
    JSON.stringify({
      dataType: typeof detailData,
      keys:
        detailData && typeof detailData === 'object' && !Array.isArray(detailData)
          ? Object.keys(detailData as object)
          : null,
      isArray: Array.isArray(detailData),
      testRunCasesIsArray:
        !!detailData &&
        typeof detailData === 'object' &&
        Array.isArray((detailData as { testRunCases?: unknown }).testRunCases),
    }),
  )
  const casesAfter = runCasesFromDetailPayload(detailData)
  const commented = casesAfter.find((c) => c.testRunCaseId === cases[1].testRunCaseId)
  assert(
    commented?.comment === 'API validation failure note',
    `expected persisted comment, got ${commented?.comment ?? 'null'}`,
  )

  console.log('[api] POST result — viewer blocked…')
  const viewerUpdate = await request(
    'POST',
    `/api/runs/${run.id}/cases/${runCaseIdFromDetail}/result`,
    {
      userId: ids.users.hana,
      body: { status: 'blocked' },
    },
  )
  assert(viewerUpdate.status === 403, `expected 403, got ${viewerUpdate.status}`)

  console.log('[api] POST result — invalid payload…')
  const invalidUpdate = await request(
    'POST',
    `/api/runs/${run.id}/cases/${runCaseIdFromDetail}/result`,
    {
      userId: ids.users.elena,
      body: { status: 'invalid_status' },
    },
  )
  assert(invalidUpdate.status === 400, `expected 400, got ${invalidUpdate.status}`)

  console.log('[api] POST result — sealed run blocked…')
  const db = getDb()
  await db
    .update(testRuns)
    .set({
      status: 'sealed',
      sealedAt: new Date(),
      sealedBy: seedRefs.createdBy,
    })
    .where(eq(testRuns.id, run.id))

  const sealedRes = await request(
    'POST',
    `/api/runs/${run.id}/cases/${runCaseIdFromDetail}/result`,
    {
      userId: ids.users.elena,
      body: { status: 'blocked' },
    },
  )
  assert(sealedRes.status === 409, `expected 409, got ${sealedRes.status}`)
  assert(
    (sealedRes.json.error as { code?: string })?.code === 'RUN_NOT_EXECUTABLE',
    'expected RUN_NOT_EXECUTABLE',
  )

  // These two change seeded cases (archive, recycle, move, assign, restore the whole bin): each puts them back.
  const seeded = await snapshotSeededCases()
  try {
    await validateBulkCases()
  } finally {
    await restoreSeededCases(seeded)
  }
  await validateBulkDelete()
  await validateBulkCopy()
  try {
    await validateCaseRecycleBin()
  } finally {
    await restoreSeededCases(seeded)
  }
  await validateAssignAndAddToRun()
  await validateCasePicker()
  await validateAddSelectionToRun()
  await validateRerun()

  console.log('[api] All checks passed.')
  console.log(`[api] Created run: ${run.runRef} (${run.id})`)
}

type BulkPreviewBody = { count: number; skipped: Array<{ reason: string; count: number; sampleCaseRefs: string[] }> }

function errorCode(json: Record<string, unknown>): string | undefined {
  return (json.error as { code?: string } | undefined)?.code
}

async function bulkJobRowCount(): Promise<number> {
  const [row] = await getDb()
    .select({ n: sql<number>`COUNT(*)` })
    .from(bulkJobs)
    .where(eq(bulkJobs.projectId, seedRefs.projectId))
  return Number(row?.n ?? 0)
}

/** BUG-166 (bulk-actions-select-all): the bulk preview and the Test Cases bulk route. */
async function validateBulkCases(): Promise<void> {
  const db = getDb()
  const projectId = seedRefs.projectId
  const bulkPath = `/api/projects/${projectId}/cases/bulk`
  const editor = seedRefs.createdBy
  const viewer = ids.users.hana

  const active = await db
    .select({ id: testCases.id, folderId: testCases.folderId })
    .from(testCases)
    .where(and(eq(testCases.projectId, projectId), eq(testCases.isArchived, false)))
  assert(active.length >= 4, `expected at least 4 active Demo Project cases, got ${active.length}`)
  const [a, b, c] = active.map((row) => row.id)

  console.log('[api] bulk preview — archive by ids…')
  const previewArchive = await request('POST', `${bulkPath}/preview`, {
    userId: editor,
    body: { action: 'archive', caseIds: [a, b] },
  })
  assert(previewArchive.status === 200, `expected 200, got ${previewArchive.status}`)
  assert((previewArchive.json.data as BulkPreviewBody).count === 2, 'archive preview should count 2')

  const archive = await request('PATCH', bulkPath, { userId: editor, body: { action: 'archive', caseIds: [a, b] } })
  assert(archive.status === 200, `expected 200, got ${archive.status}`)
  assert((archive.json.data as { count?: number }).count === 2, 'archive should change 2')

  console.log('[api] bulk unarchive by ids — a recycled id is skipped…')
  await db
    .update(testCases)
    .set({ isArchived: true, recycledAt: new Date(), recycledBy: editor })
    .where(eq(testCases.id, c))
  const previewMixed = await request('POST', `${bulkPath}/preview`, {
    userId: editor,
    body: { action: 'unarchive', caseIds: [a, c] },
  })
  assert(previewMixed.status === 200, `expected 200, got ${previewMixed.status}`)
  const mixed = previewMixed.json.data as BulkPreviewBody
  assert(mixed.count === 1, `unarchive preview should count 1, got ${mixed.count}`)
  assert(
    mixed.skipped.some((s) => s.reason === 'recycled' && s.count === 1 && s.sampleCaseRefs.length === 1),
    'unarchive preview should report the recycled case as skipped',
  )
  const unarchiveMixed = await request('PATCH', bulkPath, {
    userId: editor,
    body: { action: 'unarchive', caseIds: [a, c] },
  })
  assert(unarchiveMixed.status === 200, `expected 200, got ${unarchiveMixed.status}`)
  const mixedResult = unarchiveMixed.json.data as BulkPreviewBody
  assert(mixedResult.count === 1, `unarchive should change 1, got ${mixedResult.count}`)
  assert(mixedResult.skipped.some((s) => s.reason === 'recycled' && s.count === 1), 'unarchive should report the skip')
  const [recycledAfter] = await db
    .select({ isArchived: testCases.isArchived, recycledAt: testCases.recycledAt })
    .from(testCases)
    .where(eq(testCases.id, c))
  assert(recycledAfter?.isArchived === true && recycledAfter.recycledAt != null, 'recycled case must stay in the recycle bin')

  console.log('[api] bulk unarchive — the Archive scope…')
  const archivedBefore = await db
    .select({ id: testCases.id })
    .from(testCases)
    .where(and(eq(testCases.projectId, projectId), eq(testCases.isArchived, true), isNull(testCases.recycledAt)))
  assert(archivedBefore.length >= 1, 'expected at least one archived case (b)')
  const previewArchived = await request('POST', `${bulkPath}/preview`, {
    userId: editor,
    body: { action: 'unarchive', scope: { archived: true } },
  })
  assert(previewArchived.status === 200, `expected 200, got ${previewArchived.status}`)
  assert(
    (previewArchived.json.data as BulkPreviewBody).count === archivedBefore.length,
    'Archive scope preview should count every archived, non-recycled case',
  )
  const unarchiveScope = await request('PATCH', bulkPath, {
    userId: editor,
    body: { action: 'unarchive', scope: { archived: true } },
  })
  assert(unarchiveScope.status === 200, `expected 200, got ${unarchiveScope.status}`)
  assert(
    (unarchiveScope.json.data as BulkPreviewBody).count === archivedBefore.length,
    'Archive scope unarchive should change the previewed number',
  )
  const archivedLeft = await db
    .select({ id: testCases.id })
    .from(testCases)
    .where(and(eq(testCases.projectId, projectId), eq(testCases.isArchived, true), isNull(testCases.recycledAt)))
  assert(archivedLeft.length === 0, 'Archive should be empty after the scoped unarchive')
  const [stillRecycled] = await db
    .select({ id: testCases.id })
    .from(testCases)
    .where(and(eq(testCases.id, c), isNotNull(testCases.recycledAt)))
  assert(!!stillRecycled, 'the scoped unarchive must not touch the case recycle bin')

  console.log('[api] the Archive scope is refused for other actions and for add-to-run…')
  const archiveWithArchivedScope = await request('PATCH', bulkPath, {
    userId: editor,
    body: { action: 'archive', scope: { archived: true } },
  })
  assert(archiveWithArchivedScope.status === 400, `expected 400, got ${archiveWithArchivedScope.status}`)
  const [anyRun] = await db.select({ id: testRuns.id }).from(testRuns).where(eq(testRuns.projectId, projectId)).limit(1)
  assert(!!anyRun, 'expected a Demo Project run')
  const addArchivedScope = await request('POST', `/api/runs/${anyRun!.id}/cases`, {
    userId: editor,
    body: { projectId, scope: { archived: true } },
  })
  assert(addArchivedScope.status === 400, `add-to-run with the Archive scope: expected 400, got ${addArchivedScope.status}`)

  console.log('[api] bulk preview counts equal the number changed — move and assign, page and scope…')
  const [folder] = await db
    .select({ id: folders.id })
    .from(folders)
    .where(and(eq(folders.projectId, projectId), isNull(folders.recycledAt)))
    .limit(1)
  assert(!!folder, 'expected a Demo Project folder')
  const pageIds = active.slice(0, 3).map((row) => row.id)
  for (const body of [
    { action: 'move', caseIds: pageIds, folderId: folder!.id },
    { action: 'assign', caseIds: pageIds, assignedTo: editor },
    { action: 'assign', scope: 'project', assignedTo: editor },
    // The page move above filled this folder, so its scope is never empty.
    { action: 'move', scope: { folderId: folder!.id }, folderId: folder!.id },
  ] as const) {
    const preview = await request('POST', `${bulkPath}/preview`, { userId: editor, body })
    assert(preview.status === 200, `${body.action} preview: expected 200, got ${preview.status}`)
    const applied = await request('PATCH', bulkPath, { userId: editor, body })
    assert(applied.status === 200, `${body.action}: expected 200, got ${applied.status}`)
    const previewCount = (preview.json.data as BulkPreviewBody).count
    const changed = (applied.json.data as { count?: number }).count
    assert(previewCount === changed, `${body.action} preview ${previewCount} ≠ changed ${changed}`)
  }

  console.log('[api] bulk route — a viewer is refused before any count or job row…')
  const jobsBefore = await bulkJobRowCount()
  const viewerBulk = await request('PATCH', bulkPath, {
    userId: viewer,
    body: { action: 'archive', scope: 'project' },
  })
  assert(viewerBulk.status === 403, `expected 403, got ${viewerBulk.status}`)
  assert(errorCode(viewerBulk.json) === 'INSUFFICIENT_PERMISSIONS', 'expected INSUFFICIENT_PERMISSIONS')
  assert(!('caseCount' in ((viewerBulk.json.data as object | undefined) ?? {})), 'a refused request learns no case count')
  const viewerPreview = await request('POST', `${bulkPath}/preview`, {
    userId: viewer,
    body: { action: 'archive', scope: 'project' },
  })
  assert(viewerPreview.status === 403, `viewer preview: expected 403, got ${viewerPreview.status}`)
  assert((await bulkJobRowCount()) === jobsBefore, 'a refused bulk request must not create a job row')
  // main() puts back every seeded case this section changed (c out of the recycle bin, a and b, the moves and assigns).
}

/** Inserts plain test cases straight into the Demo Project (fixtures for the bulk checks). */
async function insertFixtureCases(prefix: string, count: number, folderId: string | null): Promise<Array<{ id: string; caseRef: string }>> {
  const db = getDb()
  const rows = Array.from({ length: count }, (_, i) => ({
    id: `${prefix}${String(i + 1).padStart(26 - prefix.length, '0')}`,
    caseRef: `${prefix.slice(0, 6)}-${i + 1}`,
    projectId: seedRefs.projectId,
    folderId,
    title: `${prefix} fixture ${i + 1}`,
    createdBy: seedRefs.createdBy,
    position: 900000 + i,
  }))
  await db.insert(testCases).values(rows)
  return rows.map((row) => ({ id: row.id, caseRef: row.caseRef }))
}

/** BUG-166 task-02: bulk Delete (`recycle`) by ids and by scope, with the run-results guard. */
async function validateBulkDelete(): Promise<void> {
  const db = getDb()
  const projectId = seedRefs.projectId
  const bulkPath = `/api/projects/${projectId}/cases/bulk`
  const editor = seedRefs.createdBy

  const [anyRun] = await db.select({ id: testRuns.id }).from(testRuns).where(eq(testRuns.projectId, projectId)).limit(1)
  assert(!!anyRun, 'expected a Demo Project run')
  const [caseResult, stepResult, clearedResult, plain, plain2] = await insertFixtureCases('VBDEL', 5, null)
  const runCase = (testCaseId: string, n: number, status: 'not_run' | 'pass') => ({
    id: `VBDELRC${String(n).padStart(19, '0')}`,
    testRunId: anyRun!.id,
    testCaseId,
    snapshotCaseRef: 'VBDEL',
    snapshotTitle: 'fixture',
    snapshotPriority: 'medium' as const,
    snapshotType: 'functional' as const,
    status,
    position: 900000 + n,
  })
  // Signal 1: a run case with a result. Signal 2: only a step result. Signal 3: a result later cleared.
  await db.insert(testRunCases).values([
    runCase(caseResult!.id, 1, 'pass'),
    runCase(stepResult!.id, 2, 'not_run'),
    runCase(clearedResult!.id, 3, 'not_run'),
  ])
  await db.transaction(async (tx) => {
    await tx.execute(sql`SET FOREIGN_KEY_CHECKS = 0`)
    await tx.insert(runStepResults).values({
      id: 'VBDELSTEP00000000000000001',
      testRunCaseId: 'VBDELRC0000000000000000002',
      stepSnapshotId: 'VBDELSNAP00000000000000001',
      status: 'pass',
    })
    await tx.execute(sql`SET FOREIGN_KEY_CHECKS = 1`)
  })
  await db.insert(runCaseEvents).values({
    id: 'VBDELEVT000000000000000001',
    testRunCaseId: 'VBDELRC0000000000000000003',
    event: 'result',
    fromStatus: 'pass',
    toStatus: 'not_run',
    at: new Date(),
  })

  console.log('[api] bulk Delete by ids — one case per results signal is kept…')
  const fixtureIds = [caseResult!.id, stepResult!.id, clearedResult!.id, plain!.id]
  const preview = await request('POST', `${bulkPath}/preview`, { userId: editor, body: { action: 'recycle', caseIds: fixtureIds } })
  assert(preview.status === 200, `recycle preview: expected 200, got ${preview.status}`)
  const p = preview.json.data as BulkPreviewBody
  assert(p.count === 1, `recycle preview should count 1, got ${p.count}`)
  const keptPreview = p.skipped.find((s) => s.reason === 'has_run_results')
  assert(keptPreview?.count === 3, `preview should keep 3, got ${keptPreview?.count}`)
  for (const ref of [caseResult!.caseRef, stepResult!.caseRef, clearedResult!.caseRef]) {
    assert(keptPreview!.sampleCaseRefs.includes(ref), `preview sample should name ${ref}`)
  }
  const recycle = await request('PATCH', bulkPath, { userId: editor, body: { action: 'recycle', caseIds: fixtureIds } })
  assert(recycle.status === 200, `recycle: expected 200, got ${recycle.status}`)
  const r = recycle.json.data as BulkPreviewBody & { changedIds?: string[] }
  assert(r.count === 1, `recycle should move 1, got ${r.count}`)
  assert(r.skipped.find((s) => s.reason === 'has_run_results')?.count === 3, 'recycle should report 3 kept')
  assert(r.changedIds?.length === 1 && r.changedIds[0] === plain!.id, 'sync recycle returns the recycled id')
  const after = await db
    .select({ id: testCases.id, recycledAt: testCases.recycledAt })
    .from(testCases)
    .where(inArray(testCases.id, fixtureIds))
  for (const row of after) {
    const shouldRecycle = row.id === plain!.id
    assert((row.recycledAt != null) === shouldRecycle, `${row.id} recycled=${row.recycledAt != null}, expected ${shouldRecycle}`)
  }

  console.log('[api] bulk Delete by ids — a case already in the recycle bin is skipped…')
  const again = await request('PATCH', bulkPath, { userId: editor, body: { action: 'recycle', caseIds: [plain!.id, plain2!.id] } })
  assert(again.status === 200, `expected 200, got ${again.status}`)
  const a = again.json.data as BulkPreviewBody
  assert(a.count === 1 && a.skipped.some((s) => s.reason === 'already_recycled' && s.count === 1), 'already-recycled id is skipped')

  console.log('[api] bulk Delete by scope — a folder subtree…')
  const scopeFolder = { id: 'VBDELFOLDER000000000000001' }
  await db.insert(folders).values({ id: scopeFolder.id, projectId, name: 'VB bulk delete', createdBy: editor })
  const scoped = await insertFixtureCases('VBDSC', 4, scopeFolder.id)
  const scopePreview = await request('POST', `${bulkPath}/preview`, { userId: editor, body: { action: 'recycle', scope: { folderId: scopeFolder.id } } })
  assert((scopePreview.json.data as BulkPreviewBody).count === 4, 'scope preview should count 4')
  const scopeRecycle = await request('PATCH', bulkPath, { userId: editor, body: { action: 'recycle', scope: { folderId: scopeFolder.id } } })
  assert(scopeRecycle.status === 200, `expected 200, got ${scopeRecycle.status}`)
  assert((scopeRecycle.json.data as BulkPreviewBody).count === 4, 'scope recycle should move 4')
  const scopedLeft = await db
    .select({ id: testCases.id })
    .from(testCases)
    .where(and(inArray(testCases.id, scoped.map((row) => row.id)), isNull(testCases.recycledAt)))
  assert(scopedLeft.length === 0, 'every case in the folder scope is recycled')

  console.log('[api] bulk Delete — a viewer is refused before any job row…')
  const jobsBefore = await bulkJobRowCount()
  const viewerRecycle = await request('PATCH', bulkPath, { userId: ids.users.hana, body: { action: 'recycle', scope: 'project' } })
  assert(viewerRecycle.status === 403, `expected 403, got ${viewerRecycle.status}`)
  const viewerPreview = await request('POST', `${bulkPath}/preview`, { userId: ids.users.hana, body: { action: 'recycle', scope: 'project' } })
  assert(viewerPreview.status === 403, `viewer recycle preview: expected 403, got ${viewerPreview.status}`)
  assert((await bulkJobRowCount()) === jobsBefore, 'a refused recycle must not create a job row')
}

/** BUG-165/166 task-03: one server copy behind Clone (preset 'clone') and Copy (preset 'copy'). */
async function validateBulkCopy(): Promise<void> {
  const db = getDb()
  const projectId = seedRefs.projectId
  const bulkPath = `/api/projects/${projectId}/cases/bulk`
  const editor = seedRefs.createdBy

  // Fixtures: a folder of 3 sources with steps, a required custom field (one source missing it),
  // tags, and a requirement link; plus a destination folder.
  const srcFolder = 'VBCPYSRCFOLDER000000000001'
  const destFolder = 'VBCPYDSTFOLDER000000000001'
  await db.insert(folders).values([
    { id: srcFolder, projectId, name: 'VB copy source', createdBy: editor },
    { id: destFolder, projectId, name: 'VB copy destination', createdBy: editor },
  ])
  const sources = await insertFixtureCases('VBCPY', 3, srcFolder)
  await db.update(testCases).set({ tags: ['vb-tag'], priority: 'high', preconditions: 'pre', description: 'desc', assignedTo: editor }).where(inArray(testCases.id, sources.map((c) => c.id)))
  await db.insert(testCaseSteps).values(
    sources.flatMap((c, i) => [1, 2].map((position) => ({
      id: `VBCPYSTEP${i}${position}`.padEnd(26, '0'),
      testCaseId: c.id,
      position,
      action: `step ${position} of ${c.caseRef}`,
      expectedResult: `expected ${position}`,
    }))),
  )
  const [org] = await db.execute(sql`SELECT org_id FROM projects WHERE id = ${projectId}`)
  const orgId = (org as unknown as Array<{ org_id: string }>)[0]!.org_id
  const fieldId = 'VBCPYFIELD0000000000000001'
  await db.insert(customFieldDefinitions).values({ id: fieldId, orgId, name: 'VB required text', type: 'text', required: true, enabled: true, inNewProjects: false, asDropdown: false })
  await db.insert(customFieldProjectAssignments).values({ id: 'VBCPYFIELDASSIGN0000000001', fieldId, projectId, active: true })
  // Sources 1 and 2 have a value; source 3 is missing the required field.
  await db.insert(caseCustomFieldValues).values(sources.slice(0, 2).map((c, i) => ({ id: `VBCPYCFV${i}`.padEnd(26, '0'), caseId: c.id, fieldId, valueText: `value ${c.caseRef}` })))
  const [requirement] = await db.execute(sql`SELECT id FROM requirements WHERE project_id = ${projectId} LIMIT 1`)
  const requirementId = (requirement as unknown as Array<{ id: string }>)[0]?.id
  assert(!!requirementId, 'expected a seeded requirement')
  await db.insert(caseRequirements).values({ id: 'VBCPYREQLINK00000000000001', testCaseId: sources[0]!.id, requirementId: requirementId! })

  const copiesOf = async (createdIds: string[]) => db.select().from(testCases).where(inArray(testCases.id, createdIds))

  console.log('[api] bulk copy — Clone by ids: own folder, "(copy)", tags kept, no requirement links…')
  const clonePreview = await request('POST', `${bulkPath}/preview`, { userId: editor, body: { action: 'copy', preset: 'clone', caseIds: sources.map((c) => c.id) } })
  assert(clonePreview.status === 200 && (clonePreview.json.data as BulkPreviewBody).count === 3, 'clone preview should count 3')
  const clone = await request('PATCH', bulkPath, { userId: editor, body: { action: 'copy', preset: 'clone', caseIds: sources.map((c) => c.id) } })
  assert(clone.status === 200, `clone: expected 200, got ${clone.status} ${JSON.stringify(clone.json)}`)
  const cloneData = clone.json.data as BulkPreviewBody & { changedIds?: string[] }
  assert(cloneData.count === 3 && cloneData.changedIds?.length === 3, 'clone should create 3 and return their ids')
  const clones = await copiesOf(cloneData.changedIds!)
  for (const copy of clones) {
    assert(copy.folderId === srcFolder, 'a clone stays in its case\'s folder')
    assert(copy.title.endsWith(' (copy)'), `clone title should end with (copy): ${copy.title}`)
    assert(JSON.stringify(copy.tags) === '["vb-tag"]', 'clone keeps tags')
    assert(copy.priority === 'high' && copy.preconditions === 'pre' && copy.description === 'desc' && copy.assignedTo === editor, 'clone keeps fields')
  }
  const cloneLinks = await db.select().from(caseRequirements).where(inArray(caseRequirements.testCaseId, cloneData.changedIds!))
  assert(cloneLinks.length === 0, 'clone drops requirement links')
  const cloneSteps = await db.select().from(testCaseSteps).where(inArray(testCaseSteps.testCaseId, cloneData.changedIds!))
  assert(cloneSteps.length === 6, `clones keep steps (6), got ${cloneSteps.length}`)
  const cloneValues = await db.select().from(caseCustomFieldValues).where(inArray(caseCustomFieldValues.caseId, cloneData.changedIds!))
  assert(cloneValues.length === 2, 'clones keep custom field values, and the source missing a required field still copies')

  console.log('[api] bulk copy — Copy by scope into a folder: original title, requirement links only with keepRequirements…')
  const copyWithReqs = await request('PATCH', bulkPath, {
    userId: editor,
    body: { action: 'copy', preset: 'copy', scope: { folderId: srcFolder }, folderId: destFolder, keepTags: false, keepRequirements: true },
  })
  assert(copyWithReqs.status === 200, `copy: expected 200, got ${copyWithReqs.status}`)
  const copyData = copyWithReqs.json.data as BulkPreviewBody & { changedIds?: string[] }
  // The source folder now holds 3 sources + 3 clones.
  assert(copyData.count === 6, `scope copy should create 6, got ${copyData.count}`)
  const copies = await copiesOf(copyData.changedIds!)
  assert(copies.every((c) => c.folderId === destFolder), 'Copy puts every copy in the chosen folder')
  assert(copies.every((c) => !c.title.endsWith(' (copy) (copy)')), 'Copy keeps the original title')
  assert(copies.every((c) => JSON.stringify(c.tags) === '[]'), 'keepTags: false drops tags')
  const copyLinks = await db.select().from(caseRequirements).where(inArray(caseRequirements.testCaseId, copyData.changedIds!))
  assert(copyLinks.length === 1, `keepRequirements copies the link once, got ${copyLinks.length}`)
  const noReqs = await request('PATCH', bulkPath, {
    userId: editor,
    body: { action: 'copy', preset: 'copy', caseIds: [sources[0]!.id], folderId: null, keepRequirements: false },
  })
  const noReqIds = (noReqs.json.data as { changedIds?: string[] }).changedIds ?? []
  assert(noReqs.status === 200 && noReqIds.length === 1, 'copy to Unfiled')
  const [unfiledCopy] = await copiesOf(noReqIds)
  assert(unfiledCopy?.folderId === null, 'folderId null copies to Unfiled')
  assert((await db.select().from(caseRequirements).where(inArray(caseRequirements.testCaseId, noReqIds))).length === 0, 'no link without keepRequirements')

  console.log('[api] bulk copy — refs are new, unique and after the project\'s existing cases…')
  const allNew = [...cloneData.changedIds!, ...copyData.changedIds!, ...noReqIds]
  const newRows = await copiesOf(allNew)
  const refs = newRows.map((r) => r.caseRef)
  assert(new Set(refs).size === refs.length, 'new refs are unique')
  const [dupes] = await db.execute(sql`SELECT case_ref, COUNT(*) AS n FROM test_cases WHERE project_id = ${projectId} GROUP BY case_ref HAVING n > 1`)
  assert((dupes as unknown as unknown[]).length === 0, 'no duplicate refs in the project')
  assert(newRows.every((r) => /^TC-\d+$/.test(r.caseRef)), 'copies get TC-n refs')

  console.log('[api] bulk copy — archived sources are skipped; a viewer is refused before any job row…')
  await db.update(testCases).set({ isArchived: true }).where(eq(testCases.id, sources[2]!.id))
  const skip = await request('PATCH', bulkPath, { userId: editor, body: { action: 'copy', preset: 'clone', caseIds: [sources[1]!.id, sources[2]!.id] } })
  const skipData = skip.json.data as BulkPreviewBody
  assert(skip.status === 200 && skipData.count === 1 && skipData.skipped.some((s) => s.reason === 'archived' && s.count === 1), 'archived source is skipped and reported')
  const jobsBefore = await bulkJobRowCount()
  const viewerCopy = await request('PATCH', bulkPath, { userId: ids.users.hana, body: { action: 'copy', preset: 'clone', scope: 'project' } })
  assert(viewerCopy.status === 403, `viewer copy: expected 403, got ${viewerCopy.status}`)
  assert((await bulkJobRowCount()) === jobsBefore, 'a refused copy must not create a job row')

  // Remove the required fixture field, so later sections can add fixture cases to runs.
  await db.delete(caseCustomFieldValues).where(eq(caseCustomFieldValues.fieldId, fieldId))
  await db.delete(customFieldProjectAssignments).where(eq(customFieldProjectAssignments.fieldId, fieldId))
  await db.delete(customFieldDefinitions).where(eq(customFieldDefinitions.id, fieldId))
}

/** WI-21 (case part), task-04: the paged case recycle bin and the chunked restore. */
async function validateCaseRecycleBin(): Promise<void> {
  const db = getDb()
  const projectId = seedRefs.projectId
  const bulkPath = `/api/projects/${projectId}/cases/bulk`
  const editor = seedRefs.createdBy

  const fixtures = await insertFixtureCases('VBBIN', 1250, null)
  await db
    .update(testCases)
    .set({ isArchived: true, recycledAt: new Date(), recycledBy: editor })
    .where(inArray(testCases.id, fixtures.map((c) => c.id)))
  const recycledNow = async () => {
    const [row] = await db
      .select({ n: sql<number>`COUNT(*)` })
      .from(testCases)
      .where(and(eq(testCases.projectId, projectId), isNotNull(testCases.recycledAt)))
    return Number(row?.n ?? 0)
  }
  const binTotal = await recycledNow()

  console.log('[api] case recycle bin — paging totals and search…')
  const page1 = await request('GET', `/api/projects/${projectId}/recycle-bin/cases`, { userId: editor, query: { page: '1', limit: '25' } })
  assert(page1.status === 200, `paged bin: expected 200, got ${page1.status}`)
  const p1 = page1.json.data as { rows: Array<{ entityId: string; name: string }>; total: number }
  assert(p1.total === binTotal && p1.rows.length === 25, `page 1: total ${p1.total} (expected ${binTotal}), rows ${p1.rows.length}`)
  const lastPage = Math.ceil(binTotal / 100)
  const last = await request('GET', `/api/projects/${projectId}/recycle-bin/cases`, { userId: editor, query: { page: String(lastPage), limit: '100' } })
  assert((last.json.data as { rows: unknown[] }).rows.length === binTotal - (lastPage - 1) * 100, 'the last page holds the rest')
  // VBBIN-1250 is no other fixture's prefix, so the search matches exactly one row.
  const search = await request('GET', `/api/projects/${projectId}/recycle-bin/cases`, { userId: editor, query: { q: fixtures[1249]!.caseRef } })
  const found = search.json.data as { rows: Array<{ entityId: string }>; total: number }
  assert(found.total === 1 && found.rows[0]?.entityId === fixtures[1249]!.id, 'search finds a case by ref')
  const shared = await request('GET', `/api/projects/${projectId}/recycle-bin`, { userId: editor })
  assert(!(shared.json.data as Array<{ entityType: string }>).some((r) => r.entityType === 'test_case'), 'the shared Recycle Bin list carries no case rows')

  console.log('[api] case recycle bin — a non-recycled id is never restored…')
  const [activeCase] = await db.select({ id: testCases.id }).from(testCases).where(and(eq(testCases.projectId, projectId), isNull(testCases.recycledAt), eq(testCases.isArchived, true))).limit(1)
  const mixedIds = [fixtures[0]!.id, ...(activeCase ? [activeCase.id] : [])]
  const mixed = await request('PATCH', bulkPath, { userId: editor, body: { action: 'restore_recycled', caseIds: mixedIds } })
  assert(mixed.status === 200, `restore by ids: expected 200, got ${mixed.status}`)
  const mixedData = mixed.json.data as BulkPreviewBody
  assert(mixedData.count === 1, `restore should restore 1, got ${mixedData.count}`)
  if (activeCase) {
    assert(mixedData.skipped.some((s) => s.reason === 'not_recycled' && s.count === 1), 'an archived, non-recycled id is skipped')
    const [still] = await db.select({ isArchived: testCases.isArchived }).from(testCases).where(eq(testCases.id, activeCase.id))
    assert(still?.isArchived === true, 'restore did not touch the non-recycled case')
  }

  console.log('[api] case recycle bin — restore of more than 1,000 picked ids runs as one chunked job…')
  const pickedIds = fixtures.slice(1, 1101).map((c) => c.id)
  const before = await recycledNow()
  const big = await request('PATCH', bulkPath, { userId: editor, body: { action: 'restore_recycled', caseIds: pickedIds } })
  assert(big.status === 202, `1,100 ids: expected 202 (job), got ${big.status}`)
  const jobId = (big.json.data as { jobId: string }).jobId
  let job: { status: string; progressPayload?: { changedCount?: number } } | undefined
  for (let i = 0; i < 120; i++) {
    const res = await request('GET', `/api/bulk-jobs/${jobId}`, { userId: editor })
    job = res.json.data as typeof job
    if (job?.status === 'succeeded' || job?.status === 'failed') break
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  assert(job?.status === 'succeeded', `restore job: ${job?.status}`)
  assert(job?.progressPayload?.changedCount === 1100, `restore job should restore 1,100, got ${job?.progressPayload?.changedCount}`)
  assert((await recycledNow()) === before - 1100, 'exactly 1,100 cases left the recycle bin')

  console.log('[api] case recycle bin — the whole-bin scope: preview count equals the number restored…')
  const remaining = await recycledNow()
  const preview = await request('POST', `${bulkPath}/preview`, { userId: editor, body: { action: 'restore_recycled', scope: { recycleBin: true } } })
  assert((preview.json.data as BulkPreviewBody).count === remaining, 'recycle-bin scope preview counts the whole bin')
  const all = await request('PATCH', bulkPath, { userId: editor, body: { action: 'restore_recycled', scope: { recycleBin: true } } })
  assert(all.status === 200 && (all.json.data as BulkPreviewBody).count === remaining, 'recycle-bin scope restores the whole bin')
  assert((await recycledNow()) === 0, 'the case recycle bin is empty')
  const wrongScope = await request('PATCH', bulkPath, { userId: editor, body: { action: 'archive', scope: { recycleBin: true } } })
  assert(wrongScope.status === 400, `the recycle-bin scope is refused for archive: got ${wrongScope.status}`)

  console.log('[api] case recycle bin — a viewer is refused before any job row…')
  await db.update(testCases).set({ isArchived: true, recycledAt: new Date(), recycledBy: editor }).where(inArray(testCases.id, fixtures.slice(0, 5).map((c) => c.id)))
  const jobsBefore = await bulkJobRowCount()
  const viewer = await request('PATCH', bulkPath, { userId: ids.users.hana, body: { action: 'restore_recycled', scope: { recycleBin: true } } })
  assert(viewer.status === 403, `viewer restore: expected 403, got ${viewer.status}`)
  assert((await bulkJobRowCount()) === jobsBefore, 'a refused restore must not create a job row')
}

/** WI-12 / WI-48 task-05: Add to run's preview, and bulk Assign by member id only. */
async function validateAssignAndAddToRun(): Promise<void> {
  const db = getDb()
  const projectId = seedRefs.projectId
  const bulkPath = `/api/projects/${projectId}/cases/bulk`
  const editor = seedRefs.createdBy

  const folder = 'VBRUNFOLDER000000000000001'
  await db.insert(folders).values({ id: folder, projectId, name: 'VB add to run', createdBy: editor })
  const cases = await insertFixtureCases('VBRUN', 6, folder)

  console.log('[api] add_to_run preview — a folder scope with cases already in the run…')
  const create = await request('POST', '/api/runs', { userId: editor, body: { projectId, name: 'VB add to run', caseIds: cases.slice(0, 2).map((c) => c.id) } })
  assert(create.status === 201, `create run: expected 201, got ${create.status}`)
  const runId = (create.json.data as { id: string }).id
  const preview = await request('POST', `${bulkPath}/preview`, { userId: editor, body: { action: 'add_to_run', runId, scope: { folderId: folder } } })
  assert(preview.status === 200, `add_to_run preview: expected 200, got ${preview.status} ${JSON.stringify(preview.json)}`)
  const p = preview.json.data as BulkPreviewBody
  assert(p.count === 4, `add_to_run preview should count 4, got ${p.count}`)
  const already = p.skipped.find((s) => s.reason === 'already_in_run')
  assert(already?.count === 2 && already.sampleCaseRefs.length === 2, 'two cases are reported as already in the run')
  const add = await request('POST', `/api/runs/${runId}/cases`, { userId: editor, body: { projectId, scope: { folderId: folder } } })
  assert(add.status === 200 || add.status === 201, `add to run: got ${add.status}`)
  assert((add.json.data as { addedCount?: number }).addedCount === p.count, 'Add to run adds exactly the previewed number')
  const archivedScope = await request('POST', `${bulkPath}/preview`, { userId: editor, body: { action: 'add_to_run', runId, scope: { archived: true } } })
  assert(archivedScope.status === 400, `add_to_run preview refuses the Archive scope: got ${archivedScope.status}`)
  const viewerPreview = await request('POST', `${bulkPath}/preview`, { userId: ids.users.hana, body: { action: 'add_to_run', runId, scope: { folderId: folder } } })
  assert(viewerPreview.status === 403, `viewer add_to_run preview: expected 403, got ${viewerPreview.status}`)

  console.log('[api] bulk assign — an assignee who is not a project member is refused…')
  const [org] = await db.execute(sql`SELECT org_id FROM users WHERE id = ${editor}`)
  const { org_id: orgId } = (org as unknown as Array<{ org_id: string }>)[0]!
  // The fixture users are Editors, never the actor's role: the actor is a Super Admin since WI-66.
  const roleId = ids.roleDefinitions.editor
  const outsider = 'VBOUTSIDER0000000000000001'
  await db.insert(users).values({ id: outsider, orgId, email: 'vb.outsider@example.test', name: 'VB Outsider', isActive: true, roleDefinitionId: roleId })
  const before = await db.select({ assignedTo: testCases.assignedTo }).from(testCases).where(eq(testCases.id, cases[0]!.id))
  const notMember = await request('PATCH', bulkPath, { userId: editor, body: { action: 'assign', caseIds: [cases[0]!.id], assignedTo: outsider } })
  assert(notMember.status === 400 && errorCode(notMember.json) === 'ASSIGNEE_NOT_MEMBER', `non-member assignee: expected 400 ASSIGNEE_NOT_MEMBER, got ${notMember.status} ${errorCode(notMember.json)}`)
  const unknown = await request('PATCH', bulkPath, { userId: editor, body: { action: 'assign', scope: 'project', assignedTo: 'VBNOSUCHUSER00000000000001' } })
  assert(unknown.status === 400, `unknown assignee: expected 400, got ${unknown.status}`)
  const after = await db.select({ assignedTo: testCases.assignedTo }).from(testCases).where(eq(testCases.id, cases[0]!.id))
  assert(after[0]?.assignedTo === before[0]?.assignedTo, 'a refused assign changes nothing')

  console.log('[api] bulk assign — two members with one display name each get their own cases…')
  const twinA = 'VBTWINA0000000000000000001'
  const twinB = 'VBTWINB0000000000000000001'
  await db.insert(users).values([
    { id: twinA, orgId, email: 'vb.twin.a@example.test', name: 'VB Twin', isActive: true, roleDefinitionId: roleId },
    { id: twinB, orgId, email: 'vb.twin.b@example.test', name: 'VB Twin', isActive: true, roleDefinitionId: roleId },
  ])
  await db.insert(projectRoles).values([
    { id: 'VBTWINAROLE000000000000001', projectId, userId: twinA, roleDefinitionId: roleId },
    { id: 'VBTWINBROLE000000000000001', projectId, userId: twinB, roleDefinitionId: roleId },
  ])
  const toA = await request('PATCH', bulkPath, { userId: editor, body: { action: 'assign', caseIds: [cases[2]!.id], assignedTo: twinA } })
  const toB = await request('PATCH', bulkPath, { userId: editor, body: { action: 'assign', caseIds: [cases[3]!.id], assignedTo: twinB } })
  assert(toA.status === 200 && toB.status === 200, 'assign to each twin')
  const twins = await db.select({ id: testCases.id, assignedTo: testCases.assignedTo }).from(testCases).where(inArray(testCases.id, [cases[2]!.id, cases[3]!.id]))
  const byId = new Map(twins.map((t) => [t.id, t.assignedTo]))
  assert(byId.get(cases[2]!.id) === twinA && byId.get(cases[3]!.id) === twinB, 'each case is assigned to the member picked, by id')
}

/** large-project-pickers task-01: the picker's listing, run-aware counts, and one CaseSelection count/resolve path. */
async function validateCasePicker(): Promise<void> {
  const db = getDb()
  const projectId = seedRefs.projectId
  const editor = seedRefs.createdBy
  const pickerPath = `/api/projects/${projectId}/cases/picker`

  const parent = 'VBPICKPARENT00000000000001'
  const child = 'VBPICKCHILD000000000000001'
  await db.insert(folders).values([
    { id: parent, projectId, name: 'VB picker parent', createdBy: editor },
    { id: child, projectId, parentId: parent, name: 'VB picker child', createdBy: editor },
  ])
  const inParent = await insertFixtureCases('VBPKPA', 3, parent)
  const inChild = await insertFixtureCases('VBPKCH', 2, child)
  const unfiled = await insertFixtureCases('VBPKUN', 2, null)
  const create = await request('POST', '/api/runs', { userId: editor, body: { projectId, name: 'VB picker run', caseIds: [inParent[0]!.id] } })
  assert(create.status === 201, `picker run: expected 201, got ${create.status}`)
  const runId = (create.json.data as { id: string }).id

  console.log('[api] picker listing — a folder\'s direct cases, a search over its subtree, Unfiled, a run left out…')
  type Page = { rows: Array<{ id: string; folderId: string | null }>; total: number; hasMore: boolean }
  const direct = await request('GET', pickerPath, { userId: editor, query: { folderId: parent } })
  assert(direct.status === 200, `picker direct: ${direct.status} ${JSON.stringify(direct.json)}`)
  const d = direct.json.data as Page
  assert(d.total === 3 && d.rows.every((r) => r.folderId === parent), `direct listing is the folder's own 3 cases, got ${d.total}`)
  const search = await request('GET', pickerPath, { userId: editor, query: { q: 'VBPK', folderId: parent } })
  assert((search.json.data as Page).total === 5, `a search within a folder covers its subtree (5), got ${(search.json.data as Page).total}`)
  const unfiledPage = await request('GET', pickerPath, { userId: editor, query: { folderId: '__unfiled__', q: 'VBPKUN' } })
  assert((unfiledPage.json.data as Page).total === 2, 'Unfiled search finds the 2 unfiled fixtures')
  const excluded = await request('GET', pickerPath, { userId: editor, query: { folderId: parent, excludeRunId: runId } })
  assert((excluded.json.data as Page).total === 2, `excludeRunId leaves out the run's case (2), got ${(excluded.json.data as Page).total}`)
  const paged = await request('GET', pickerPath, { userId: editor, query: { folderId: parent, limit: '2', offset: '0' } })
  assert((paged.json.data as Page).rows.length === 2 && (paged.json.data as Page).hasMore, 'a page of 2 of 3 says hasMore')
  const noFolder = await request('GET', pickerPath, { userId: editor })
  assert(noFolder.status === 400, `listing without a folder or search: expected 400, got ${noFolder.status}`)

  console.log('[api] picker counts — with and without a run…')
  type Counts = { folders: Array<{ id: string; direct: number; subtree: number }>; unfiled: number; total: number }
  const all = (await request('GET', `${pickerPath}/counts`, { userId: editor })).json.data as Counts
  const withRun = (await request('GET', `${pickerPath}/counts`, { userId: editor, query: { excludeRunId: runId } })).json.data as Counts
  const folderList = (await request('GET', `/api/projects/${projectId}/folders`, { userId: editor })).json.data as { folders: Array<{ id: string; caseCount: number }>; unfiledCount: number; totalCount: number }
  const p0 = all.folders.find((f) => f.id === parent)!
  const p1 = withRun.folders.find((f) => f.id === parent)!
  assert(p0.direct === 3 && p0.subtree === 5 && p1.direct === 2 && p1.subtree === 4, `parent counts 3/5 then 2/4 without the run, got ${p0.direct}/${p0.subtree}, ${p1.direct}/${p1.subtree}`)
  assert(all.total === folderList.totalCount && all.unfiled === folderList.unfiledCount, 'without a run, the totals equal GET /folders')
  assert(all.folders.every((f) => folderList.folders.find((g) => g.id === f.id)?.caseCount === f.subtree), 'without a run, every subtree count equals GET /folders')

  console.log('[api] CaseSelection — count and resolve agree; caps refused; a Viewer refused…')
  const selection = { scopes: [{ kind: 'folder' as const, folderId: parent, includeSubfolders: true }], includeIds: [unfiled[0]!.id], excludeIds: [inChild[1]!.id] }
  const preview = await request('POST', `/api/runs/${runId}/cases/preview`, { userId: editor, body: { projectId, selection } })
  assert(preview.status === 200, `selection preview: ${preview.status} ${JSON.stringify(preview.json)}`)
  const pv = preview.json.data as { selected: number; alreadyInRun: number; addable: number }
  const resolved = await resolveCaseSelectionIds(projectId, selection)
  assert(pv.selected === 5 && resolved.length === 5 && (await countCaseSelection(projectId, selection)) === 5, `folder + 1 picked − 1 unpicked = 5, got preview ${pv.selected}, resolved ${resolved.length}`)
  assert(pv.alreadyInRun === 1 && pv.addable === 4, `one already in the run, 4 addable, got ${pv.alreadyInRun}/${pv.addable}`)
  const ordered = await db
    .select({ id: testCases.id })
    .from(testCases)
    .where(inArray(testCases.id, resolved))
    .orderBy(asc(testCases.position), asc(testCases.createdAt), asc(testCases.id))
  assert(ordered.map((r) => r.id).join() === resolved.join(), 'resolved ids come back in (position, createdAt, id) order')
  const tooMany = await request('POST', `/api/runs/${runId}/cases/preview`, {
    userId: editor,
    body: { projectId, selection: { scopes: [], includeIds: Array.from({ length: 5001 }, (_, i) => `VBPICKCAP${String(i).padStart(17, '0')}`), excludeIds: [] } },
  })
  assert(tooMany.status === 400, `5,001 picked cases: expected 400, got ${tooMany.status}`)
  const viewerPreview = await request('POST', `/api/runs/${runId}/cases/preview`, { userId: ids.users.hana, body: { projectId, selection } })
  assert(viewerPreview.status === 403, `viewer selection preview: expected 403, got ${viewerPreview.status}`)
}

/** large-project-pickers task-02: adding a selection to a run — refusals before any job row, the missing-required skip, positions. */
async function validateAddSelectionToRun(): Promise<void> {
  const db = getDb()
  const projectId = seedRefs.projectId
  const editor = seedRefs.createdBy

  const folder = 'VBADDSELFOLDER000000000001'
  await db.insert(folders).values({ id: folder, projectId, name: 'VB add selection', createdBy: editor })
  const cases = await insertFixtureCases('VBADSL', 6, folder)
  const create = await request('POST', '/api/runs', { userId: editor, body: { projectId, name: 'VB add selection', caseIds: cases.slice(0, 2).map((c) => c.id) } })
  assert(create.status === 201, `add-selection run: expected 201, got ${create.status}`)
  const runId = (create.json.data as { id: string }).id
  const selection = { scopes: [{ kind: 'folder' as const, folderId: folder, includeSubfolders: false }], includeIds: [], excludeIds: [] }

  console.log('[api] add a selection — a Viewer, a sealed run and a run in the Recycle Bin are refused before any job row…')
  const jobsBefore = await bulkJobRowCount()
  const viewerAdd = await request('POST', `/api/runs/${runId}/cases`, { userId: ids.users.hana, body: { projectId, selection } })
  assert(viewerAdd.status === 403, `viewer add: expected 403, got ${viewerAdd.status}`)
  const sealedRun = await request('POST', '/api/runs', { userId: editor, body: { projectId, name: 'VB add selection sealed', caseIds: [cases[0]!.id] } })
  const sealedId = (sealedRun.json.data as { id: string }).id
  await db.update(testRuns).set({ status: 'sealed', sealedAt: new Date(), sealedBy: editor }).where(eq(testRuns.id, sealedId))
  const sealedAdd = await request('POST', `/api/runs/${sealedId}/cases`, { userId: editor, body: { projectId, selection } })
  assert(sealedAdd.status === 409 && errorCode(sealedAdd.json) === 'RUN_NOT_EXECUTABLE', `sealed run: expected 409 RUN_NOT_EXECUTABLE, got ${sealedAdd.status} ${errorCode(sealedAdd.json)}`)
  const binRun = await request('POST', '/api/runs', { userId: editor, body: { projectId, name: 'VB add selection bin', caseIds: [cases[0]!.id] } })
  const binId = (binRun.json.data as { id: string }).id
  await db.update(testRuns).set({ recycledAt: new Date(), recycledBy: editor }).where(eq(testRuns.id, binId))
  const binAdd = await request('POST', `/api/runs/${binId}/cases`, { userId: editor, body: { projectId, selection } })
  assert(binAdd.status === 409 && errorCode(binAdd.json) === 'RUN_IN_RECYCLE_BIN', `binned run: expected 409 RUN_IN_RECYCLE_BIN, got ${binAdd.status} ${errorCode(binAdd.json)}`)
  assert((await bulkJobRowCount()) === jobsBefore, 'a refused add must not create a job row')
  const twoBodies = await request('POST', `/api/runs/${runId}/cases`, { userId: editor, body: { projectId, selection, scope: 'project' } })
  assert(twoBodies.status === 400, `selection and scope together: expected 400, got ${twoBodies.status}`)

  console.log('[api] add a selection — 2 missing-required cases skipped and named, the rest added after the run\'s last position…')
  const [org] = await db.execute(sql`SELECT org_id FROM projects WHERE id = ${projectId}`)
  const orgId = (org as unknown as Array<{ org_id: string }>)[0]!.org_id
  const fieldId = 'VBADSLFIELD000000000000001'
  await db.insert(customFieldDefinitions).values({ id: fieldId, orgId, name: 'VB add selection required', type: 'text', required: true, enabled: true, inNewProjects: false, asDropdown: false })
  await db.insert(customFieldProjectAssignments).values({ id: 'VBADSLFIELDASSIGN000000001', fieldId, projectId, active: true })
  // Cases 3 and 4 have a value; 5 and 6 are missing it (1 and 2 are already in the run).
  await db.insert(caseCustomFieldValues).values(cases.slice(2, 4).map((c, i) => ({ id: `VBADSLCFV${i}`.padEnd(26, '0'), caseId: c.id, fieldId, valueText: `value ${c.caseRef}` })))
  try {
    const preview = await request('POST', `/api/runs/${runId}/cases/preview`, { userId: editor, body: { projectId, selection } })
    const pv = preview.json.data as { selected: number; alreadyInRun: number; missingRequired: { count: number; refs: string[] }; addable: number }
    assert(pv.selected === 6 && pv.alreadyInRun === 2 && pv.missingRequired.count === 2 && pv.addable === 2, `preview 6/2/2/2, got ${JSON.stringify(pv)}`)
    const add = await request('POST', `/api/runs/${runId}/cases`, { userId: editor, body: { projectId, selection } })
    assert(add.status === 200, `add selection: expected 200, got ${add.status} ${JSON.stringify(add.json)}`)
    const r = add.json.data as { addedCount: number; alreadyPresentCount: number; skippedMissingRequired: { count: number; refs: string[] }; skippedUnavailable: number }
    assert(r.addedCount === pv.addable && r.alreadyPresentCount === 2, `added ${r.addedCount} (preview ${pv.addable}), already ${r.alreadyPresentCount}`)
    assert(r.skippedMissingRequired.count === 2 && r.skippedMissingRequired.refs.sort().join() === [cases[4]!.caseRef, cases[5]!.caseRef].sort().join(), `the 2 missing-required cases are named, got ${JSON.stringify(r.skippedMissingRequired)}`)
    const rows = await db.select({ testCaseId: testRunCases.testCaseId, position: testRunCases.position }).from(testRunCases).where(eq(testRunCases.testRunId, runId)).orderBy(asc(testRunCases.position))
    assert(rows.map((row) => row.position).join() === '0,1,2,3', `positions 0-3 with the added cases after the first 2 (BUG-194), got ${rows.map((row) => row.position).join()}`)
    assert(rows.slice(2).map((row) => row.testCaseId).join() === [cases[2]!.id, cases[3]!.id].join(), 'the added cases come after the run\'s first cases, in selection order')
    const again = await request('POST', `/api/runs/${runId}/cases`, { userId: editor, body: { projectId, selection } })
    const r2 = again.json.data as { addedCount: number; alreadyPresentCount: number }
    assert(r2.addedCount === 0 && r2.alreadyPresentCount === 4, `adding again adds 0, 4 already present, got ${JSON.stringify(r2)}`)
  } finally {
    await db.delete(caseCustomFieldValues).where(eq(caseCustomFieldValues.fieldId, fieldId))
    await db.delete(customFieldProjectAssignments).where(eq(customFieldProjectAssignments.fieldId, fieldId))
    await db.delete(customFieldDefinitions).where(eq(customFieldDefinitions.id, fieldId))
  }
}

/** large-project-pickers task-05: the re-run preview and a re-run built on the server from its source run. */
async function validateRerun(): Promise<void> {
  const db = getDb()
  const projectId = seedRefs.projectId
  const editor = seedRefs.createdBy
  const folder = 'VBRERUNFOLDER0000000000001'
  await db.insert(folders).values({ id: folder, projectId, name: 'VB re-run', createdBy: editor })
  const cases = await insertFixtureCases('VBRERN', 8, folder)
  const create = await request('POST', '/api/runs', { userId: editor, body: { projectId, name: 'VB re-run source', caseIds: cases.map((c) => c.id) } })
  assert(create.status === 201, `re-run source: expected 201, got ${create.status}`)
  const sourceId = (create.json.data as { id: string }).id
  const members = await db.select({ id: testRunCases.id, testCaseId: testRunCases.testCaseId }).from(testRunCases).where(eq(testRunCases.testRunId, sourceId)).orderBy(asc(testRunCases.position))
  const memberOf = (i: number) => members.find((m) => m.testCaseId === cases[i]!.id)!.id
  // Cases 0-2 failed, 3 blocked, 4 passed, 5 not run; 6 archived (failed), 7 in the recycle bin (blocked). Assignees on 0 and 3.
  const setStatus = (i: number, status: 'fail' | 'blocked' | 'pass') => db.update(testRunCases).set({ status }).where(eq(testRunCases.id, memberOf(i)))
  for (const i of [0, 1, 2, 6]) await setStatus(i, 'fail')
  for (const i of [3, 7]) await setStatus(i, 'blocked')
  await setStatus(4, 'pass')
  await db.update(testRunCases).set({ assignedTo: ids.users.elena }).where(inArray(testRunCases.id, [memberOf(0), memberOf(3)]))
  await db.update(testCases).set({ isArchived: true }).where(eq(testCases.id, cases[6]!.id))
  await db.update(testCases).set({ isArchived: true, recycledAt: new Date(), recycledBy: editor }).where(eq(testCases.id, cases[7]!.id))

  console.log('[api] re-run preview — counts available members by status, and the unavailable ones…')
  const preview = await request('GET', `/api/runs/${sourceId}/rerun-preview`, { userId: editor, query: { projectId } })
  assert(preview.status === 200, `rerun-preview: ${preview.status} ${JSON.stringify(preview.json)}`)
  const pv = preview.json.data as { byStatus: Record<string, number>; unavailable: { archived: number; recycled: number; sampleRefs: string[] }; total: number }
  assert(pv.byStatus.fail === 3 && pv.byStatus.blocked === 1 && pv.byStatus.pass === 1 && pv.byStatus.not_run === 1 && pv.total === 8, `byStatus ${JSON.stringify(pv.byStatus)} total ${pv.total}`)
  assert(pv.unavailable.archived === 1 && pv.unavailable.recycled === 1 && pv.unavailable.sampleRefs.length === 2, `unavailable ${JSON.stringify(pv.unavailable)}`)

  console.log('[api] members listing — several statuses at once, and each case\'s availability…')
  const listed = await request('GET', `/api/runs/${sourceId}/cases`, { userId: editor, query: { projectId, result: 'fail,blocked' } })
  type Member = { testRunCaseId: string; status: string; caseAvailable: boolean; caseArchived: boolean; caseRecycled: boolean }
  const rows = (listed.json.data as { memberships: Member[]; total: number })
  assert(rows.total === 6, `fail,blocked lists 6 members (2 unavailable), got ${rows.total}`)
  assert(rows.memberships.filter((m) => !m.caseAvailable).length === 2 && rows.memberships.some((m) => m.caseRecycled) && rows.memberships.some((m) => m.caseArchived && !m.caseRecycled), 'unavailable members say why')

  console.log('[api] re-run — statuses, an exclude, an include, Keep assignees saved…')
  const rerun = (body: Record<string, unknown>) => request('POST', '/api/runs', { userId: editor, body: { projectId, name: 'VB re-run', rerun: { sourceRunId: sourceId, keepAssignees: true, ...body } } })
  const a = await rerun({ statuses: ['fail', 'blocked'], excludeTestRunCaseIds: [memberOf(1)], includeTestRunCaseIds: [memberOf(5)] })
  assert(a.status === 201, `re-run: expected 201, got ${a.status} ${JSON.stringify(a.json)}`)
  const created = a.json.data as { id: string; caseCount: number; parentRunId: string | null }
  assert(created.caseCount === 4 && created.parentRunId === sourceId, `fail+blocked (0,2,3) − 1 + not run 5 = 4 cases with the source as parent, got ${created.caseCount}, ${created.parentRunId}`)
  const newRows = await db.select({ testCaseId: testRunCases.testCaseId, assignedTo: testRunCases.assignedTo, position: testRunCases.position }).from(testRunCases).where(eq(testRunCases.testRunId, created.id)).orderBy(asc(testRunCases.position))
  assert(newRows.map((r) => r.testCaseId).join() === [0, 2, 3, 5].map((i) => cases[i]!.id).join(), 'the re-run carries cases 0, 2, 3 and 5, in the source run\'s order')
  const assigned = new Map(newRows.map((r) => [r.testCaseId, r.assignedTo]))
  assert(assigned.get(cases[0]!.id) === ids.users.elena && assigned.get(cases[3]!.id) === ids.users.elena, 'Keep assignees copies the source members\' assignees (BUG-192)')
  const b = await rerun({ statuses: ['fail'], keepAssignees: false })
  assert(b.status === 201 && (b.json.data as { caseCount: number }).caseCount === 3, `Failed only: 3 (the archived failed case left out), got ${b.status} ${JSON.stringify(b.json.data)}`)
  const mixed = await request('POST', '/api/runs', { userId: editor, body: { projectId, rerun: { sourceRunId: sourceId, keepAssignees: true, statuses: ['fail'] }, caseIds: [cases[0]!.id] } })
  assert(mixed.status === 400, `rerun with caseIds: expected 400, got ${mixed.status}`)

  console.log('[api] re-run — a Viewer, a source in the Recycle Bin and a source still being built are refused…')
  // "Being built" is a run in the bin that a queued or running run_create job owns (assertRunNotBuilding).
  const buildingJob = 'VBRERUNBUILDJOB00000000001'
  await db.insert(bulkJobs).values({ id: buildingJob, projectId, actorId: editor, jobType: 'run_create', payload: {}, status: 'queued', ready: false })
  const jobsBefore = await bulkJobRowCount()
  const viewer = await request('POST', '/api/runs', { userId: ids.users.hana, body: { projectId, rerun: { sourceRunId: sourceId, keepAssignees: true, statuses: ['fail'] } } })
  assert(viewer.status === 403, `viewer re-run: expected 403, got ${viewer.status}`)
  await db.update(testRuns).set({ recycledAt: new Date(), recycledBy: editor }).where(eq(testRuns.id, sourceId))
  const binned = await rerun({ statuses: ['fail'] })
  assert(binned.status === 409 && errorCode(binned.json) === 'RUN_IN_RECYCLE_BIN', `binned source: expected 409 RUN_IN_RECYCLE_BIN, got ${binned.status} ${errorCode(binned.json)}`)
  await db.update(testRuns).set({ status: 'archived' }).where(eq(testRuns.id, sourceId))
  await db.update(bulkJobs).set({ resultEntityId: sourceId }).where(eq(bulkJobs.id, buildingJob))
  const building = await rerun({ statuses: ['fail'] })
  assert(building.status === 409 && errorCode(building.json) === 'RUN_BUILDING', `building source: expected 409 RUN_BUILDING, got ${building.status} ${errorCode(building.json)}`)
  assert((await bulkJobRowCount()) === jobsBefore, 'a refused re-run leaves no job row')
  await db.delete(bulkJobs).where(eq(bulkJobs.id, buildingJob))
  await db.update(testRuns).set({ status: 'active', recycledAt: null, recycledBy: null }).where(eq(testRuns.id, sourceId))
}

async function run(): Promise<void> {
  try {
    await main()
  } catch (err) {
    console.error('[api] Failed:', err instanceof Error ? err.message : err)
    process.exitCode = 1
  } finally {
    await closeDb()
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  void run()
}
