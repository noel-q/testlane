/**
 * AutomationIngestService — VF-40 (Automated results ingestion API, AUT-01/AUT-02): a CI pipeline's parsed test
 * report becomes an automated run in the project, a case per test (created once in `Automated/<source>`, then
 * found again by a hash of its identity) and a result per test.
 *
 * Like the bulk import endpoints, nothing wraps the whole request in a transaction: each case create, the run
 * create or extend, and each result go through their own services, so a failure midway leaves a consistent run
 * with fewer results, and re-posting the same report completes it. A test that can't be recorded is reported
 * in `errors` and never fails the rest.
 */

import { createHash } from 'node:crypto'
import { and, desc, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm'
import { bulkJobs, folders, testCases, testRunCases, testRuns } from '../schema'
import { db, withNamedLock } from '../src/index'
import { ACTIVE_JOB_STATUSES } from '../src/bulk-jobs/job-guard'
import type { ParsedReport, ParsedTest, ReportFormat } from '../src/automation/formats'
import {
  AUTOMATION_ENVIRONMENT_FIELD,
  AUTOMATION_EXTERNAL_SOURCE,
  AUTOMATION_MAX_TESTS,
  AUTOMATION_ROOT_FOLDER_ID,
  AUTOMATION_ROOT_FOLDER_NAME,
  AUTOMATION_RUN_NAME_MAX,
  AUTOMATION_SYNC_MAX_TESTS,
  RUN_ENVIRONMENT_MAX,
} from '../src/automation/limits'
import { assertPermission } from '../src/rbac/assert-min-role'
import { runPolicyRefusal } from '../src/runs/run-policy'
import { chunk as chunkArray } from '../src/utils/chunk'
import { preparePresignedUpload } from './AttachmentService'
import { recordAudit } from './AuditService'
import { findCaseIdsMissingRequiredFields } from './CustomFieldService'
import { createId } from '../src/utils/id'
import { recordImportedResult, type AttemptInput } from './ExecutionService'
import { itemError } from './ImportBulkService'
import { createCase, createFolder } from './TestCaseService'
import {
  addCasesToRun,
  assertCanAddToRun,
  assertRunMilestone,
  createRun,
  findLiveAddToRunJob,
  RunCreationError,
  updateRun,
} from './TestRunService'
import { isMilestoneClosed } from './MilestoneService'

export type AutomationIngestErrorCode =
  | 'EMPTY_REPORT'
  | 'REPORT_TOO_LARGE'
  | 'RUN_BUSY'
  | 'VALIDATION_ERROR'
  | 'ATTACHMENTS_NEED_SMALL_POST'
  | 'FOLDER_RECYCLED'

export class AutomationIngestError extends Error {
  readonly code: AutomationIngestErrorCode

  constructor(message: string, code: AutomationIngestErrorCode) {
    super(message)
    this.name = 'AutomationIngestError'
    this.code = code
  }
}

/** WI-158a (A1): a text report (JUnit) or the JSON body. */
export type IngestFormat = ReportFormat | 'json'

/** WI-158a (A6): `automated` makes and finds the pipeline's own cases; `cases` writes into existing cases by key. */
export type IngestTarget = 'automated' | 'cases'

/** WI-158a (A7 to A10): the JSON body's `run` options other than the title (`runName`). */
export interface IngestRunOptions {
  id?: string
  key?: string[]
  titlePattern?: string
  milestoneId?: string
  complete?: boolean
}

export interface IngestReportInput {
  actorId: string
  projectId: string
  /** The pipeline's name (`my-api-tests`), checked by the route. */
  source: string
  /** The run title to reuse or create; a new run named after the source and time when omitted. */
  runName?: string
  format: IngestFormat
  /** WI-158a: `automated` when omitted (JUnit posts always). */
  target?: IngestTarget
  /** WI-158a: JSON only; empty for JUnit. */
  runOptions?: IngestRunOptions
  /** The `field.<name>` map; empty when none was sent. */
  fields: Record<string, string>
  report: ParsedReport
  now?: Date
}

export interface IngestTestError {
  /** WI-158a (A12): the result's position in the posted `results` (JSON) or in the parsed report (JUnit), 0-based. */
  index: number
  /** The test as a person reads it: `classname › name`. */
  test: string
  code: string
  message: string
}

/** WI-158a (A12): a result written, so a pipeline can reach its run case through the run-case routes. */
export interface IngestWrittenResult {
  index: number
  testRunCaseId: string
  caseRef: string
}

export interface IngestRunAnswer {
  id: string
  runRef: string
  title: string
  created: boolean
  /**
   * WI-158a (A10): `run.milestoneId` was sent but the post joined a run, which keeps its own milestone. N-WI-21
   * task-02: also when the milestone is closed: the new run is made with no milestone (`milestoneClosed`).
   */
  milestoneIgnored?: boolean
  /** N-WI-21 task-02: `run.milestoneId` names a closed milestone, so the new run has none; the results are kept. */
  milestoneClosed?: boolean
  /** WI-158a (A9): `run.complete: true` closed the run after its results. */
  completed?: boolean
}

/**
 * The results a post counted. BUG-456 (E3): `notRun` counts the tests the run never started (Playwright); they record
 * no result, so `notRun` is never part of "results written". Always present, 0 when none.
 */
export interface IngestResultCounts {
  pass: number
  fail: number
  blocked: number
  skip: number
  notRun: number
}

export const NOT_RUN_REASON = 'The run stopped before this test.'

/** BUG-456 (E2): a test the run never started; its run case stays (or is added) Not run. */
export interface IngestNotRunTest {
  index: number
  classname: string
  name: string
  testRunCaseId: string
  reason: string
}

export interface IngestReportResult {
  run: IngestRunAnswer
  source: string
  format: IngestFormat
  tests: { total: number; duplicates: number; unnamed: number }
  cases: { created: number; existing: number }
  results: IngestResultCounts
  /** One per result written, in report order. Not kept by the job (read the run's cases instead). */
  written: IngestWrittenResult[]
  /** BUG-456 (E3): the never-started tests, in report order; only when there is at least one. Not kept by the job. */
  notRun?: IngestNotRunTest[]
  errors: IngestTestError[]
  /** WI-158a (A11): one per declared file, in order; only when the post declared any. */
  attachments?: IngestAttachmentSlot[]
}

/**
 * WI-158a (A11): where to upload one declared file and how to finish it, or why not. The pipeline PUTs the bytes to
 * `upload.url` (or each multipart part), then posts `complete.body` to `complete.path`.
 */
export type IngestAttachmentSlot =
  | {
      index: number
      refId: string | null
      file: string
      testRunCaseId: string
      upload: Awaited<ReturnType<typeof preparePresignedUpload>>
      complete: {
        method: 'POST'
        path: string
        body: {
          entityType: 'test_run_case'
          entityId: string
          filename: string
          contentType: string
          upload: { uploadId: string }
        }
      }
    }
  | { index: number; refId: string | null; file: string; error: { code: string; message: string } }

/** A report time this far ahead of the server is not trusted as the execution time. */
const FUTURE_TOLERANCE_MS = 5 * 60 * 1000
const CASE_TITLE_MAX = 500

/**
 * D9: the case's external id, sha256 of source, classname and name (64 lowercase hex, `external_id`'s width).
 * WI-158a (A3): a JSON result with a key is sha256 of "key", the source and the key instead.
 */
export function automationTestId(source: string, test: Pick<ParsedTest, 'classname' | 'name' | 'key'>): string {
  if (test.key !== undefined) {
    return createHash('sha256').update(`key\u0001${source}\u0000${test.key}`).digest('hex')
  }
  return createHash('sha256').update(`${source}\u0000${test.classname}\u0000${test.name}`).digest('hex')
}

export function automationTestLabel(test: Pick<ParsedTest, 'classname' | 'name' | 'key'>): string {
  const name = test.name || test.key || ''
  return test.classname ? `${test.classname} › ${name}` : name
}

/** A3: a keyed JSON result's new case is titled its title, else its key; any other test `classname › name`. */
function caseTitle(test: ParsedTest): string {
  const chars = Array.from(test.key !== undefined ? test.name || test.key : automationTestLabel(test))
  return chars.length > CASE_TITLE_MAX ? `${chars.slice(0, CASE_TITLE_MAX - 1).join('')}…` : chars.join('')
}

function pad(n: number): string {
  return String(n).padStart(2, '0')
}

/** D2: `my-api-tests 2026-10-28 14:05 UTC`. */
export function defaultAutomatedRunTitle(source: string, at: Date): string {
  return `${source} ${at.getUTCFullYear()}-${pad(at.getUTCMonth() + 1)}-${pad(at.getUTCDate())} ${pad(at.getUTCHours())}:${pad(at.getUTCMinutes())} UTC`
}

/** D3: may this actor post automated results to this project? Checked by the route before the body is read. */
export async function assertCanIngest(actorId: string, projectId: string): Promise<void> {
  await assertPermission(actorId, projectId, 'testRuns', 'create')
  await assertPermission(actorId, projectId, 'testRuns', 'execute')
  await assertPermission(actorId, projectId, 'testCases', 'create')
}

/**
 * BUG-366: a `target: "automated"` post is refused whole (409 FOLDER_RECYCLED) while the folder its cases go into is in
 * the Recycle Bin: the source folder (`Automated/<source>`, wherever it now sits) when it exists, else `Automated`
 * itself, where the source folder would be made. Read-only, so it runs before anything is written or queued. A folder
 * that doesn't exist (never made, or purged) is made by the post as before.
 */
export async function assertAutomationFoldersLive(projectId: string, source: string): Promise<void> {
  const sourceRef = `${AUTOMATION_ROOT_FOLDER_ID}:${source}`
  const rows = await db
    .select({ id: folders.id, name: folders.name, externalId: folders.externalId, recycledAt: folders.recycledAt })
    .from(folders)
    .where(
      and(
        eq(folders.projectId, projectId),
        eq(folders.externalSource, AUTOMATION_EXTERNAL_SOURCE),
        inArray(folders.externalId, [AUTOMATION_ROOT_FOLDER_ID, sourceRef]),
      ),
    )
  // External ids compare as the `_ci` unique index does.
  const find = (ref: string) => rows.find((row) => row.externalId !== null && row.externalId.toLowerCase() === ref.toLowerCase())
  const sourceFolder = find(sourceRef)
  if (sourceFolder) {
    if (sourceFolder.recycledAt) {
      throw new AutomationIngestError(
        `The folder "${sourceFolder.name}" that this pipeline's test cases go into is in the Recycle Bin. ` +
          'Restore it in Test Cases, then post the report again.',
        'FOLDER_RECYCLED',
      )
    }
    return
  }
  const root = find(AUTOMATION_ROOT_FOLDER_ID)
  if (root?.recycledAt) {
    throw new AutomationIngestError(
      `The folder "${root.name}", where this pipeline's folder would be made, is in the Recycle Bin. ` +
        'Restore it in Test Cases, then post the report again.',
      'FOLDER_RECYCLED',
    )
  }
}

/**
 * D1: `Automated` then `Automated/<source>`, created on first use and found again by their external ref. BUG-366: refused
 * first, before any write, while the folder the cases go into is in the Recycle Bin.
 */
export async function ensureAutomationFolders(actorId: string, projectId: string, source: string): Promise<string> {
  await assertAutomationFoldersLive(projectId, source)
  const root = await createFolder({
    actorId,
    projectId,
    name: AUTOMATION_ROOT_FOLDER_NAME,
    parentId: null,
    automationRef: { externalSource: AUTOMATION_EXTERNAL_SOURCE, externalId: AUTOMATION_ROOT_FOLDER_ID },
  })
  const folder = await createFolder({
    actorId,
    projectId,
    name: source,
    parentId: root.id,
    automationRef: { externalSource: AUTOMATION_EXTERNAL_SOURCE, externalId: `${AUTOMATION_ROOT_FOLDER_ID}:${source}` },
  })
  return folder.id
}

type ExistingCase = { id: string; externalId: string | null; recycledAt: Date | null; isArchived: boolean }

/** The project's automated cases with these ids (archived and recycled included), by lowercase external id. */
async function loadCasesByTestId(projectId: string, testIds: string[]): Promise<Map<string, ExistingCase>> {
  const byId = new Map<string, ExistingCase>()
  for (const ids of chunkArray(testIds)) {
    const rows = await db
      .select({ id: testCases.id, externalId: testCases.externalId, recycledAt: testCases.recycledAt, isArchived: testCases.isArchived })
      .from(testCases)
      .where(
        and(
          eq(testCases.projectId, projectId),
          eq(testCases.externalSource, AUTOMATION_EXTERNAL_SOURCE),
          inArray(testCases.externalId, ids),
        ),
      )
    for (const row of rows) if (row.externalId) byId.set(row.externalId.toLowerCase(), row)
  }
  return byId
}

/** D2: the newest active, not recycled automated run of this source with exactly this title. */
async function findReusableRun(
  projectId: string,
  source: string,
  title: string,
): Promise<{ id: string; runRef: string; title: string } | null> {
  const [row] = await db
    .select({ id: testRuns.id, runRef: testRuns.runRef, title: testRuns.title })
    .from(testRuns)
    .where(
      and(
        eq(testRuns.projectId, projectId),
        eq(testRuns.isAutomated, true),
        eq(testRuns.automationSource, source),
        eq(testRuns.title, title),
        eq(testRuns.status, 'active'),
        isNull(testRuns.recycledAt),
      ),
    )
    .orderBy(desc(testRuns.createdAt))
    .limit(1)
  return row ?? null
}

/** WI-158a (A12): the test's position in what was posted (set by `indexTests`), else its place in this list. */
function indexOf(test: ParsedTest, position: number): number {
  return test.index ?? position
}

type JoinableRun = { id: string; runRef: string; title: string; isAutomated: boolean }

/**
 * WI-158a (A7): the newest active, not recycled run of the project with exactly this title (the column's collation:
 * case-insensitive), manual or automated, any source. A run a job is still building is hidden (archived and in the
 * bin until it is done, BUILDING_RUN), so it is never found: a post then makes a new run. Shared with
 * `GET /api/runs?title=`.
 */
export async function findRunByTitle(projectId: string, title: string): Promise<JoinableRun | null> {
  const [row] = await db
    .select({ id: testRuns.id, runRef: testRuns.runRef, title: testRuns.title, isAutomated: testRuns.isAutomated })
    .from(testRuns)
    .where(and(eq(testRuns.projectId, projectId), eq(testRuns.title, title.trim()), eq(testRuns.status, 'active'), isNull(testRuns.recycledAt)))
    .orderBy(desc(testRuns.createdAt), desc(testRuns.id))
    .limit(1)
  return row ?? null
}

/**
 * WI-158a (A7): `run.id` names a run this post may add cases to: in the project (404 RUN_NOT_FOUND), not being built
 * or in the bin (409 RUN_BUILDING, RUN_IN_RECYCLE_BIN), active (409 RUN_NOT_EXECUTABLE), no add-to-run job on it
 * (409 JOB_IN_PROGRESS). Checked before anything is written.
 */
export async function assertJoinableRun(actorId: string, projectId: string, runOptions: IngestRunOptions | undefined): Promise<void> {
  if (runOptions?.id) await assertCanAddToRun(actorId, projectId, runOptions.id)
}

/**
 * WI-158a: the run options' whole-post refusals, before anything is written: `run.id` with `run.key` (400), a key
 * name not in `fields` (400), `run.id` not joinable (assertJoinableRun), `run.milestoneId` not of this project
 * (404 MILESTONE_NOT_FOUND, A10).
 */
export async function assertRunOptions(
  input: Pick<IngestReportInput, 'actorId' | 'projectId' | 'source' | 'runOptions' | 'fields'>,
): Promise<void> {
  const options = input.runOptions ?? {}
  if (options.id && options.key) {
    throw new AutomationIngestError('Send run.id or run.key, not both.', 'VALIDATION_ERROR')
  }
  runKeyOf(input)
  await assertJoinableRun(input.actorId, input.projectId, options)
  // N-WI-21 task-02: a closed milestone never refuses a post (the run is made without it), only another project's.
  if (options.milestoneId) await assertRunMilestone(input.projectId, options.milestoneId, { allowClosed: true })
}

type KeyedRun = JoinableRun & { status: string; recycledAt: Date | null }

/** The run holding this key (any state), or null. */
async function loadRunByKey(projectId: string, runKey: string): Promise<KeyedRun | null> {
  const [row] = await db
    .select({
      id: testRuns.id,
      runRef: testRuns.runRef,
      title: testRuns.title,
      isAutomated: testRuns.isAutomated,
      status: testRuns.status,
      recycledAt: testRuns.recycledAt,
    })
    .from(testRuns)
    .where(and(eq(testRuns.projectId, projectId), eq(testRuns.externalSource, AUTOMATION_EXTERNAL_SOURCE), eq(testRuns.externalId, runKey)))
    .limit(1)
  return row ?? null
}

/** A9: the run no longer answers to its key, so the next post with the same values makes a new run. */
async function clearRunKeyRef(runId: string): Promise<void> {
  // Never a Testiny-imported run's ref.
  await db
    .update(testRuns)
    .set({ externalSource: null, externalId: null })
    .where(and(eq(testRuns.id, runId), eq(testRuns.externalSource, AUTOMATION_EXTERNAL_SOURCE)))
}

/**
 * A8: the active run holding this key. A run found by the key that is no longer active (closed, archived, in the
 * bin, being built) gives its key up (idempotent: only while it is not active), and null is returned.
 */
async function findRunByKey(projectId: string, runKey: string): Promise<JoinableRun | null> {
  const run = await loadRunByKey(projectId, runKey)
  if (!run) return null
  if (run.status === 'active' && !run.recycledAt) return run
  await db
    .update(testRuns)
    .set({ externalSource: null, externalId: null })
    .where(
      and(
        eq(testRuns.id, run.id),
        eq(testRuns.externalSource, AUTOMATION_EXTERNAL_SOURCE),
        or(ne(testRuns.status, 'active'), sql`${testRuns.recycledAt} IS NOT NULL`),
      ),
    )
  return null
}

async function loadRunById(projectId: string, runId: string): Promise<JoinableRun | null> {
  const [row] = await db
    .select({ id: testRuns.id, runRef: testRuns.runRef, title: testRuns.title, isAutomated: testRuns.isAutomated })
    .from(testRuns)
    .where(and(eq(testRuns.id, runId), eq(testRuns.projectId, projectId)))
    .limit(1)
  return row ?? null
}

function testError(test: ParsedTest, position: number, code: string, message: string): IngestTestError {
  return { index: indexOf(test, position), test: automationTestLabel(test), code, message }
}

/** A service's error for one test, as the bulk endpoints report an item (INTERNAL for anything unexpected). */
function serviceTestError(test: ParsedTest, position: number, projectId: string, source: string, err: unknown): IngestTestError {
  const outcome = itemError(indexOf(test, position), err, { projectId, source, test: automationTestLabel(test) })
  return testError(test, position, outcome.code ?? 'INTERNAL', outcome.message ?? '')
}

/**
 * WI-158a (A12): every test carries its position in the report, so a job's chunk reports the same index the request
 * would. A JSON result already has its position in the posted `results` (before de-duplication).
 */
export function indexTests(report: ParsedReport): ParsedReport {
  return { ...report, tests: report.tests.map((test, position) => (test.index === undefined ? { ...test, index: position } : test)) }
}

/**
 * WI-158a (A10): `%{name}` replaced by the field's value (an unknown name is empty), whitespace collapsed, trimmed, cut
 * to 500 characters.
 */
export function expandTitlePattern(pattern: string, fields: Record<string, string>): string {
  const expanded = pattern.replace(/%\{([^}]*)\}/g, (_, name: string) => fields[name.trim()] ?? '').replace(/\s+/g, ' ').trim()
  return Array.from(expanded).slice(0, AUTOMATION_RUN_NAME_MAX).join('')
}

/**
 * WI-158a (A8): a run key's identity, sha256 hex of the source and the key's `name=value` pairs, names sorted. Stored
 * as the run's external ref (`external_source = 'automation'`). Every name must be in `fields`.
 */
export function runKeyHash(source: string, keyNames: string[], fields: Record<string, string>): string {
  const missing = keyNames.filter((name) => fields[name] === undefined)
  if (missing.length > 0) {
    throw new AutomationIngestError(`run.key names ${missing.join(', ')}, which is not in fields.`, 'VALIDATION_ERROR')
  }
  const pairs = [...new Set(keyNames)].sort().map((name) => `${name}=${fields[name]}`)
  return createHash('sha256').update(`${source}\u0000${pairs.join('\u0000')}`).digest('hex')
}

/** The post's run key hash, or null when it names its run another way. */
export function runKeyOf(input: Pick<IngestReportInput, 'source' | 'runOptions' | 'fields'>): string | null {
  const key = input.runOptions?.key
  return key && key.length > 0 ? runKeyHash(input.source, key, input.fields) : null
}

const RUN_LOCK_WAIT_SECONDS = 30

/**
 * The run key's lock name. MySQL caps a lock name at 64 characters, so the project and key hash are hashed again:
 * `automation-run:` and 48 hex characters of sha256(projectId, runKey), 63 in all.
 */
export function runKeyLockName(projectId: string, runKey: string): string {
  return `automation-run:${createHash('sha256').update(`${projectId}:${runKey}`).digest('hex').slice(0, 48)}`
}

/**
 * WI-158a (A8): shards of one run key take turns finding or making the run and adding their cases (a second shard
 * waits up to 30 s, then 409 RUN_BUSY). Results are written outside it. Posts without a key take no lock.
 */
export async function withRunKeyLock<T>(projectId: string, runKey: string | null, fn: () => Promise<T>): Promise<T> {
  if (!runKey) return fn()
  return withNamedLock(
    runKeyLockName(projectId, runKey),
    RUN_LOCK_WAIT_SECONDS,
    () => new AutomationIngestError('Another post is adding cases to this run; post again.', 'RUN_BUSY'),
    fn,
  )
}

/** What a post settles before any write: the run's title, whether a named run may be reused, the result time. */
export interface IngestPlan {
  /** The run title a post looks for (`run`), and a new run's title when no pattern applies. */
  title: string
  /**
   * WI-158a (A10): a new run's title: `run.titlePattern` expanded from the fields, else `run`, else the default.
   * Absent on a job queued before it (then `title`).
   */
  newRunTitle?: string
  /** `run` was given: reuse the newest active automated run of the source with this title. */
  reuse: boolean
  executedAt: Date
  /** The `field.<name>` map, or null when none was sent. */
  fields: Record<string, string> | null
  environment: string | null
}

export function planIngest(
  input: Pick<IngestReportInput, 'source' | 'runName' | 'fields' | 'report' | 'now' | 'runOptions'>,
): IngestPlan {
  const now = input.now ?? new Date()
  const { startedAt } = input.report
  const named = input.runName?.trim()
  const environment = input.fields[AUTOMATION_ENVIRONMENT_FIELD]
  const title = named || defaultAutomatedRunTitle(input.source, startedAt ?? now)
  const pattern = input.runOptions?.titlePattern ? expandTitlePattern(input.runOptions.titlePattern, input.fields) : ''
  return {
    title,
    newRunTitle: pattern || title,
    // A8: with run.key the key finds the run; the title only names a new one.
    reuse: Boolean(named) && !input.runOptions?.key,
    executedAt: startedAt && startedAt.getTime() <= now.getTime() + FUTURE_TOLERANCE_MS ? startedAt : now,
    fields: Object.keys(input.fields).length > 0 ? input.fields : null,
    environment: environment ? Array.from(environment).slice(0, RUN_ENVIRONMENT_MAX).join('') : null,
  }
}

/** The whole-report refusals: no test, or more than a report may hold. */
export function assertReportSize(testCount: number): void {
  if (testCount === 0) {
    throw new AutomationIngestError('The report has no test with a name.', 'EMPTY_REPORT')
  }
  if (testCount > AUTOMATION_MAX_TESTS) {
    throw new AutomationIngestError(
      `The report has ${testCount} tests; at most ${AUTOMATION_MAX_TESTS} are taken per report. Split it.`,
      'REPORT_TOO_LARGE',
    )
  }
}

export interface EnsureCasesResult {
  /** The case of each test that can take a result, by the test's index in `tests`. */
  caseIdByIndex: Map<number, string>
  created: number
  existing: number
  errors: IngestTestError[]
}

/**
 * D9: each test's case, found by its hash or created in the source folder. A recycled or archived case is an
 * error for its test (RECYCLED, CASE_ARCHIVED), as is a create that fails; the rest go on.
 */
export async function ensureCases(input: {
  actorId: string
  projectId: string
  source: string
  folderId: string
  tests: ParsedTest[]
}): Promise<EnsureCasesResult> {
  const { actorId, projectId, source, folderId, tests } = input
  const testIds = tests.map((test) => automationTestId(source, test))
  const existingCases = await loadCasesByTestId(projectId, testIds)
  const out: EnsureCasesResult = { caseIdByIndex: new Map(), created: 0, existing: 0, errors: [] }
  for (const [index, test] of tests.entries()) {
    const found = existingCases.get(testIds[index])
    if (found) {
      out.existing += 1
      if (found.recycledAt) {
        out.errors.push(testError(test, index, 'RECYCLED', 'This test\'s case is in the Recycle Bin. Restore it and post the report again.'))
      } else if (found.isArchived) {
        out.errors.push(testError(test, index, 'CASE_ARCHIVED', 'This test\'s case is archived. Unarchive it and post the report again.'))
      } else {
        out.caseIdByIndex.set(index, found.id)
      }
      continue
    }
    try {
      const created = await createCase({
        actorId,
        projectId,
        folderId,
        title: caseTitle(test),
        description:
          test.key !== undefined
            ? `Automated test\nSource: ${source}\nKey: ${test.key}${test.classname ? `\nPath: ${test.classname}` : ''}\nName: ${test.name}`
            : `Automated test\nSource: ${source}\nClass: ${test.classname}\nName: ${test.name}`,
        type: 'functional',
        tags: ['automated'],
        automationStatus: 'automated',
        creationSource: 'import',
        automationRef: { externalSource: AUTOMATION_EXTERNAL_SOURCE, externalId: testIds[index] },
      })
      // A concurrent post of the same report, or an earlier attempt of the same job, made it first.
      if (created.existing) out.existing += 1
      else out.created += 1
      out.caseIdByIndex.set(index, created.id)
    } catch (err) {
      out.errors.push(serviceTestError(test, index, projectId, source, err))
    }
  }
  return out
}

type CaseByKey = { id: string; caseRef: string; recycledAt: Date | null; isArchived: boolean }

/**
 * WI-158a (A6), `target=cases`: each result's key is a case key of this project (`TC-1234`), matched as the column
 * does (case-insensitive), one query per 1,000 keys. Not found → CASE_NOT_FOUND; recycled → RECYCLED; archived →
 * CASE_ARCHIVED. No case is ever created, moved or edited for this target.
 */
export async function resolveCasesByKey(input: { projectId: string; tests: ParsedTest[] }): Promise<EnsureCasesResult> {
  const { projectId, tests } = input
  const keys = [...new Set(tests.flatMap((test) => (test.key ? [test.key.trim()] : [])))]
  const byKey = new Map<string, CaseByKey>()
  for (const part of chunkArray(keys)) {
    const rows = await db
      .select({ id: testCases.id, caseRef: testCases.caseRef, recycledAt: testCases.recycledAt, isArchived: testCases.isArchived })
      .from(testCases)
      // WI-116: a case a job is still building isn't found (rather than "in the Recycle Bin").
      .where(and(eq(testCases.projectId, projectId), inArray(testCases.caseRef, part), isNull(testCases.buildingJobId)))
    for (const row of rows) byKey.set(row.caseRef.toLowerCase(), row)
  }
  const out: EnsureCasesResult = { caseIdByIndex: new Map(), created: 0, existing: 0, errors: [] }
  for (const [index, test] of tests.entries()) {
    const found = test.key ? byKey.get(test.key.trim().toLowerCase()) : undefined
    if (!found) {
      out.errors.push(testError(test, index, 'CASE_NOT_FOUND', `No case with the key ${test.key ?? '(none)'} in this project. Check the key and post the results again.`))
      continue
    }
    out.existing += 1
    if (found.recycledAt) {
      out.errors.push(testError(test, index, 'RECYCLED', `Case ${found.caseRef} is in the Recycle Bin. Restore it and post the results again.`))
    } else if (found.isArchived) {
      out.errors.push(testError(test, index, 'CASE_ARCHIVED', `Case ${found.caseRef} is archived. Unarchive it and post the results again.`))
    } else {
      out.caseIdByIndex.set(index, found.id)
    }
  }
  return out
}

/**
 * WI-158a: each test's case, by target. `automated` finds or creates the pipeline's own cases (in `folderId`, the
 * source's folder); `cases` finds existing cases by key. A result's key is hashed only for `automated` (A3), here.
 */
export async function casesForTests(input: {
  actorId: string
  projectId: string
  source: string
  target: IngestTarget
  folderId: string | null
  tests: ParsedTest[]
}): Promise<EnsureCasesResult> {
  if (input.target === 'cases') return resolveCasesByKey(input)
  if (!input.folderId) throw new Error('An automated post needs its source folder.')
  return ensureCases({ ...input, folderId: input.folderId })
}

/**
 * A3 (WI-158a): the cases a joined run refused for unfilled required fields: their tests get REQUIRED_FIELDS_UNFILLED
 * and no result (so addCasesToRun's quiet skip never reads as a vague CASES_UNAVAILABLE).
 */
export function dropRefusedCases(cases: EnsureCasesResult, refusedCaseIds: string[], tests: ParsedTest[]): void {
  if (refusedCaseIds.length === 0) return
  const refused = new Set(refusedCaseIds)
  for (const [index, caseId] of [...cases.caseIdByIndex.entries()]) {
    if (!refused.has(caseId)) continue
    cases.caseIdByIndex.delete(index)
    cases.errors.push(
      testError(tests[index], index, 'REQUIRED_FIELDS_UNFILLED', "Fill this case's required fields, or add it to the run in Testlane, then post again."),
    )
  }
}

/**
 * D2: the named run when `plan.reuse` and one is active, else a new automated run with these cases (at most
 * AUTOMATION_SYNC_MAX_TESTS, so createRun's one-transaction path). A reused run gets `plan.fields` when sent.
 */
export async function findOrCreateRun(input: {
  actorId: string
  projectId: string
  source: string
  plan: IngestPlan
  caseIds: string[]
  target?: IngestTarget
  runOptions?: IngestRunOptions
  /** WI-158a (A8): the post's run key hash (runKeyOf), or null. */
  runKey?: string | null
}): Promise<{ run: IngestRunAnswer; refusedCaseIds: string[] }> {
  const { actorId, projectId, source, plan, caseIds } = input
  const target = input.target ?? 'automated'
  const runKey = input.runKey ?? null
  const milestoneId = input.runOptions?.milestoneId
  // A8: with a key, finding or making the run and adding this post's cases happen under the key's lock.
  return withRunKeyLock(projectId, runKey, async () => {
    // A7: run.id, else run.key, else the title (an automated run of this source; any run for target=cases), else new.
    let joined: JoinableRun | null = null
    if (input.runOptions?.id) {
      joined = await loadRunById(projectId, input.runOptions.id)
      // assertJoinableRun checked it before anything was written; addCasesToRun checks it again.
      if (!joined) await assertCanAddToRun(actorId, projectId, input.runOptions.id)
    } else if (runKey) {
      joined = await findRunByKey(projectId, runKey)
    } else if (plan.reuse) {
      joined =
        target === 'cases'
          ? await findRunByTitle(projectId, plan.title)
          : await findReusableRun(projectId, source, plan.title).then((run) => (run ? { ...run, isAutomated: true } : null))
    }
    if (!joined) {
      // N-WI-21 task-02: a closed milestone (closed before or after the post was accepted) is dropped, never a lost
      // post: the run is made with no milestone and the answer says so.
      let runMilestoneId = milestoneId && !(await isMilestoneClosed(milestoneId)) ? milestoneId : undefined
      const newRun = () =>
        createRun({
          projectId,
          createdBy: actorId,
          name: plan.newRunTitle ?? plan.title,
          ...(plan.environment ? { environment: plan.environment } : {}),
          // A10: a new run only, checked by createRun (assertRunMilestone).
          ...(runMilestoneId ? { milestoneId: runMilestoneId } : {}),
          caseIds,
          automation: { source, fields: plan.fields },
          ...(runKey ? { automationRef: { externalSource: AUTOMATION_EXTERNAL_SOURCE, externalId: runKey } } : {}),
        })
      let created: Awaited<ReturnType<typeof createRun>>
      try {
        created = await newRun()
      } catch (err) {
        // Closed between the read above and createRun's own check: once more, without it.
        if (!(err instanceof RunCreationError && err.code === 'MILESTONE_CLOSED' && runMilestoneId)) throw err
        runMilestoneId = undefined
        created = await newRun()
      }
      const milestoneClosed = !!milestoneId && !runMilestoneId
      if (!created.existing) {
        return {
          run: {
            id: created.id,
            runRef: created.runRef,
            title: plan.newRunTitle ?? plan.title,
            created: true,
            ...(milestoneClosed ? { milestoneIgnored: true, milestoneClosed: true } : {}),
          },
          refusedCaseIds: [],
        }
      }
      // A run with this key already existed (createRun's re-send path): join it.
      joined = await loadRunById(projectId, created.id)
      if (!joined) throw new Error('The keyed run vanished.')
    }
    const refusedCaseIds = await addMissingCases({ actorId, projectId, runId: joined.id, caseIds })
    // VF-40: a joined automated run's fields are replaced when sent; a run a person made keeps its own.
    if (plan.fields && joined.isAutomated) {
      await db.update(testRuns).set({ automationFields: plan.fields }).where(eq(testRuns.id, joined.id))
    }
    return {
      run: { id: joined.id, runRef: joined.runRef, title: joined.title, created: false, ...(milestoneId ? { milestoneIgnored: true } : {}) },
      refusedCaseIds,
    }
  })
}

export type CompleteRunOutcome =
  | { outcome: 'completed'; id: string; runRef: string; title: string }
  | { outcome: 'alreadyClosed'; id: string }
  | { outcome: 'notFound'; id: string }
  | { outcome: 'refused'; id: string; code: string; message: string }

/**
 * WI-158a (A9): close one run (`updateRun` to sealed, which checks `testRuns.edit`) and clear its key, so the next
 * post with the same key values makes a new run. A run already closed or archived only loses its key (never
 * unarchived); a run a job is still building or filling is refused (JOB_IN_PROGRESS). One
 * `run.automation_completed` audit row per run closed, besides updateRun's own.
 */
export async function completeAutomationRun(input: {
  actorId: string
  projectId: string
  runId: string
  by: 'runIds' | 'key' | 'post'
  source?: string
  /** The ingest job closing its own run after its last chunk. */
  exceptJobId?: string
}): Promise<CompleteRunOutcome> {
  const { actorId, projectId, runId } = input
  const [run] = await db
    .select({
      id: testRuns.id,
      runRef: testRuns.runRef,
      title: testRuns.title,
      status: testRuns.status,
      recycledAt: testRuns.recycledAt,
      automationSource: testRuns.automationSource,
    })
    .from(testRuns)
    .where(and(eq(testRuns.id, runId), eq(testRuns.projectId, projectId)))
    .limit(1)
  if (!run) return { outcome: 'notFound', id: runId }
  const busy = { outcome: 'refused' as const, id: runId, code: 'JOB_IN_PROGRESS', message: 'A job is still filling this run. Complete it once the job has finished.' }
  if (run.status === 'archived' && run.recycledAt) return busy
  const [ingestJob] = await db
    .select({ id: bulkJobs.id })
    .from(bulkJobs)
    .where(
      and(
        eq(bulkJobs.projectId, projectId),
        eq(bulkJobs.jobType, 'automation_ingest'),
        eq(bulkJobs.resultEntityId, runId),
        inArray(bulkJobs.status, [...ACTIVE_JOB_STATUSES]),
        ...(input.exceptJobId ? [ne(bulkJobs.id, input.exceptJobId)] : []),
      ),
    )
    .limit(1)
  if (ingestJob || (await findLiveAddToRunJob(projectId, runId))) return busy
  if (run.status !== 'active') {
    await clearRunKeyRef(runId)
    return { outcome: 'alreadyClosed', id: runId }
  }
  try {
    await updateRun({ projectId, runId, actorId, status: 'sealed' })
  } catch (err) {
    const code = (err as { code?: unknown }).code
    return {
      outcome: 'refused',
      id: runId,
      code: typeof code === 'string' ? code : 'INTERNAL',
      message: err instanceof Error ? err.message : String(err),
    }
  }
  await clearRunKeyRef(runId)
  await recordAudit({
    projectId,
    entityType: 'test_run',
    entityId: runId,
    action: 'run.automation_completed',
    actorId,
    metadata: { source: input.source ?? run.automationSource, by: input.by },
  })
  return { outcome: 'completed', id: runId, runRef: run.runRef, title: run.title }
}

export interface CompleteRunsResult {
  completed: Array<{ id: string; runRef: string; title: string }>
  alreadyClosed: string[]
  notFound: Array<string | Record<string, string>>
  refused: Array<{ id: string; code: string; message: string }>
}

/**
 * WI-158a (A9): `POST /api/projects/{projectId}/automation/runs/complete`: the runs named by id (up to 100), or the
 * one run holding a source's key values.
 */
export async function completeAutomationRuns(input: {
  actorId: string
  projectId: string
  runIds?: string[]
  source?: string
  key?: Record<string, string>
}): Promise<CompleteRunsResult> {
  const { actorId, projectId } = input
  await assertCanIngest(actorId, projectId)
  const out: CompleteRunsResult = { completed: [], alreadyClosed: [], notFound: [], refused: [] }
  const targets: Array<{ runId: string; by: 'runIds' | 'key' }> = []
  if (input.key && input.source) {
    const run = await loadRunByKey(projectId, runKeyHash(input.source, Object.keys(input.key), input.key))
    if (run) targets.push({ runId: run.id, by: 'key' })
    else out.notFound.push(input.key)
  }
  for (const runId of [...new Set(input.runIds ?? [])]) targets.push({ runId, by: 'runIds' })
  for (const { runId, by } of targets) {
    const result = await completeAutomationRun({ actorId, projectId, runId, by, source: input.source })
    if (result.outcome === 'completed') out.completed.push({ id: result.id, runRef: result.runRef, title: result.title })
    else if (result.outcome === 'alreadyClosed') out.alreadyClosed.push(result.id)
    else if (result.outcome === 'notFound') out.notFound.push(result.id)
    else out.refused.push({ id: result.id, code: result.code, message: result.message })
  }
  return out
}

/**
 * Adds the cases not yet in the run (one membership query per 1,000 ids). Idempotent. WI-158a (A6): in a run that is
 * not automated, a case with an unfilled required field is not added and is returned, so its test can say why.
 */
export async function addMissingCases(input: { actorId: string; projectId: string; runId: string; caseIds: string[] }): Promise<string[]> {
  const { actorId, projectId, runId, caseIds } = input
  const members = new Set<string>()
  for (const ids of chunkArray(caseIds)) {
    const rows = await db
      .select({ testCaseId: testRunCases.testCaseId })
      .from(testRunCases)
      .where(and(eq(testRunCases.testRunId, runId), inArray(testRunCases.testCaseId, ids)))
    for (const row of rows) members.add(row.testCaseId)
  }
  const missing = caseIds.filter((id) => !members.has(id))
  if (missing.length === 0) return []
  const [run] = await db.select({ isAutomated: testRuns.isAutomated }).from(testRuns).where(eq(testRuns.id, runId)).limit(1)
  const refused = run && !run.isAutomated ? await findCaseIdsMissingRequiredFields(projectId, missing) : []
  const refusedSet = new Set(refused)
  const toAdd = missing.filter((id) => !refusedSet.has(id))
  if (toAdd.length > 0) await addCasesToRun({ actorId, projectId, runId, caseIds: toAdd })
  return refused
}

export interface WriteResultsResult {
  results: IngestResultCounts
  written: IngestWrittenResult[]
  notRun: IngestNotRunTest[]
  errors: IngestTestError[]
}

/**
 * WI-158b (C1, C2): a test's tries then the test itself, as the run case's next attempts. A try without its own time
 * takes the test's, then the report's.
 */
export function attemptsOf(test: ParsedTest, reportExecutedAt: Date): AttemptInput[] {
  const finalAt = test.executedAt ?? reportExecutedAt
  const tries = (test.tries ?? []).map((t) => ({
    status: t.status,
    durationMs: t.durationMs ?? null,
    comment: t.comment,
    executedAt: t.executedAt ?? finalAt,
    steps: t.steps ?? null,
  }))
  return [...tries, { status: test.status, durationMs: test.durationMs ?? null, comment: test.comment, executedAt: finalAt, steps: test.steps ?? null }]
}

/**
 * D11: one result per test that has a case, each in its own transaction (recordImportedResult). WI-158a: a test's
 * own time (JSON `ts`) wins over the report's. BUG-356: a post into its own pipeline's run (automated, same source)
 * overwrites; into any other run, a recorded result follows "Allow editing test results", refused per test.
 */
export async function writeResults(input: {
  actorId: string
  projectId: string
  source: string
  run: Pick<IngestReportResult['run'], 'id' | 'runRef'>
  tests: ParsedTest[]
  caseIdByIndex: Map<number, string>
  executedAt: Date
  /** WI-158b (C1): one id per post (the job's id for a queued post), stored on every attempt it writes. */
  postId: string
}): Promise<WriteResultsResult> {
  const { actorId, projectId, source, run, tests, caseIdByIndex, executedAt, postId } = input
  const [runRow] = await db
    .select({ isAutomated: testRuns.isAutomated, automationSource: testRuns.automationSource })
    .from(testRuns)
    .where(eq(testRuns.id, run.id))
    .limit(1)
  const recordedRefusal =
    runRow?.isAutomated && runRow.automationSource === source
      ? null
      : await runPolicyRefusal(actorId, projectId, 'allowEditingTestResults')
  const caseIds = [...new Set(caseIdByIndex.values())]
  const runCaseByCase = new Map<string, { id: string; caseRef: string }>()
  for (const ids of chunkArray(caseIds)) {
    const rows = await db
      .select({ id: testRunCases.id, testCaseId: testRunCases.testCaseId, caseRef: testRunCases.snapshotCaseRef })
      .from(testRunCases)
      .where(and(eq(testRunCases.testRunId, run.id), inArray(testRunCases.testCaseId, ids)))
    for (const row of rows) runCaseByCase.set(row.testCaseId, { id: row.id, caseRef: row.caseRef })
  }

  const out: WriteResultsResult = {
    results: { pass: 0, fail: 0, blocked: 0, skip: 0, notRun: 0 },
    written: [],
    notRun: [],
    errors: [],
  }
  for (const [index, test] of tests.entries()) {
    const caseId = caseIdByIndex.get(index)
    if (!caseId) continue
    const runCase = runCaseByCase.get(caseId)
    if (!runCase) {
      out.errors.push(testError(test, index, 'CASES_UNAVAILABLE', 'This test\'s case could not be added to the run. Post the report again.'))
      continue
    }
    // BUG-456 (E2): a never-started test writes nothing: its run case keeps its result, or stays Not run when new.
    if (test.notRun) {
      out.results.notRun += 1
      out.notRun.push({ index: indexOf(test, index), classname: test.classname, name: test.name, testRunCaseId: runCase.id, reason: NOT_RUN_REASON })
      continue
    }
    try {
      await recordImportedResult({
        projectId,
        testRunId: run.id,
        runRef: run.runRef,
        actorId,
        item: {
          testRunCaseId: runCase.id,
          status: test.status,
          comment: test.comment,
          executedAt: test.executedAt ?? executedAt,
          executedBy: actorId,
          // A4: the result's own duration (JUnit time, JSON duration), or null.
          durationMs: test.durationMs ?? null,
          attempts: attemptsOf(test, executedAt),
          postId,
        },
        // BUG-356: a post into its own pipeline's run overwrites; into any other run a recorded result follows the
        // run policy.
        recordedRefusal,
      })
      out.results[test.status] += 1
      out.written.push({ index: indexOf(test, index), testRunCaseId: runCase.id, caseRef: runCase.caseRef })
    } catch (err) {
      out.errors.push(serviceTestError(test, index, projectId, source, err))
    }
  }
  return out
}

const CONTENT_TYPE_BY_EXTENSION: Record<string, string> = {
  mp4: 'video/mp4',
  webm: 'video/webm',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  txt: 'text/plain',
  log: 'text/plain',
  json: 'application/json',
  zip: 'application/zip',
}

/** A11: the declared type, else one from the extension, else `application/octet-stream`. */
export function attachmentContentType(file: string, declared: string | null): string {
  if (declared?.trim()) return declared.trim()
  const dot = file.lastIndexOf('.')
  const ext = dot >= 0 ? file.slice(dot + 1).toLowerCase() : ''
  return CONTENT_TYPE_BY_EXTENSION[ext] ?? 'application/octet-stream'
}

/** A11: whether any test of a report declares a file (such a post must be recorded in the request). */
export function declaresAttachments(tests: ParsedTest[]): boolean {
  return tests.some((test) => (test.attachments?.length ?? 0) > 0)
}

/**
 * WI-158a (A11): an upload slot per declared file of a written result, through the attachments' own pre-signed
 * upload (its permission, owner and size checks). A refusal is that file's error, never the result's; a file of a
 * result that wasn't written gets RESULT_NOT_WRITTEN. The URLs are bearers until they expire: never logged.
 */
export async function prepareAttachmentSlots(input: {
  actorId: string
  projectId: string
  tests: ParsedTest[]
  written: IngestWrittenResult[]
}): Promise<IngestAttachmentSlot[]> {
  const { actorId, projectId, tests, written } = input
  const runCaseByIndex = new Map(written.map((w) => [w.index, w.testRunCaseId]))
  const slots: IngestAttachmentSlot[] = []
  for (const [position, test] of tests.entries()) {
    const index = indexOf(test, position)
    for (const declared of test.attachments ?? []) {
      const base = { index, refId: declared.refId, file: declared.file }
      const testRunCaseId = runCaseByIndex.get(index)
      if (!testRunCaseId) {
        slots.push({ ...base, error: { code: 'RESULT_NOT_WRITTEN', message: 'Its result was not written (see errors), so the file has nowhere to go.' } })
        continue
      }
      const contentType = attachmentContentType(declared.file, declared.contentType)
      try {
        const upload = await preparePresignedUpload({
          actorId,
          projectId,
          entityType: 'test_run_case',
          entityId: testRunCaseId,
          filename: declared.file,
          contentType,
          sizeBytes: declared.size,
        })
        const uploadId = 'uploadId' in upload ? upload.uploadId : ''
        slots.push({
          ...base,
          testRunCaseId,
          upload,
          complete: {
            method: 'POST',
            path: `/api/projects/${projectId}/attachments`,
            body: { entityType: 'test_run_case', entityId: testRunCaseId, filename: declared.file, contentType, upload: { uploadId } },
          },
        })
      } catch (err) {
        const code = (err as { code?: unknown }).code
        slots.push({
          ...base,
          error: { code: typeof code === 'string' ? code : 'INTERNAL', message: err instanceof Error ? err.message : String(err) },
        })
      }
    }
  }
  return slots
}

/** One `run.automation_ingested` audit row per post (counts only). */
export async function writeIngestAudit(input: {
  actorId: string
  projectId: string
  summary: Pick<IngestReportResult, 'run' | 'source' | 'format' | 'tests' | 'cases' | 'results'> & { errorCount: number }
  target?: IngestTarget
}): Promise<void> {
  const { actorId, projectId, summary } = input
  await recordAudit({
    projectId,
    entityType: 'test_run',
    entityId: summary.run.id,
    action: 'run.automation_ingested',
    actorId,
    metadata: {
      source: summary.source,
      format: summary.format,
      target: input.target ?? 'automated',
      runCreated: summary.run.created,
      tests: summary.tests.total,
      casesCreated: summary.cases.created,
      results: summary.results,
      errors: summary.errorCount,
    },
  })
}

/** A report of at most AUTOMATION_SYNC_MAX_TESTS tests, in the request. A larger one is queued by the route. */
export async function ingestReport(input: IngestReportInput): Promise<IngestReportResult> {
  const { actorId, projectId, source, format } = input
  const report = indexTests(input.report)

  await assertCanIngest(actorId, projectId)
  assertReportSize(report.tests.length)
  if (report.tests.length > AUTOMATION_SYNC_MAX_TESTS) {
    throw new AutomationIngestError(
      `The report has ${report.tests.length} tests; at most ${AUTOMATION_SYNC_MAX_TESTS} are taken in one request. ` +
        'A larger report is recorded by a background job.',
      'REPORT_TOO_LARGE',
    )
  }
  const plan = planIngest({ ...input, report })
  const target = input.target ?? 'automated'
  await assertRunOptions(input)
  const runKey = runKeyOf(input)

  // WI-158a: target=cases never creates folders or cases.
  const folderId = target === 'automated' ? await ensureAutomationFolders(actorId, projectId, source) : null
  const cases = await casesForTests({ actorId, projectId, source, target, folderId, tests: report.tests })
  const found = await findOrCreateRun({
    actorId,
    projectId,
    source,
    plan,
    caseIds: [...new Set(cases.caseIdByIndex.values())],
    target,
    runOptions: input.runOptions,
    runKey,
  })
  dropRefusedCases(cases, found.refusedCaseIds, report.tests)
  const run = found.run
  const written = await writeResults({
    actorId,
    projectId,
    source,
    run,
    tests: report.tests,
    caseIdByIndex: cases.caseIdByIndex,
    executedAt: plan.executedAt,
    postId: createId(),
  })

  // A11: the declared files' upload slots, while the run is still active.
  const attachments = declaresAttachments(report.tests)
    ? await prepareAttachmentSlots({ actorId, projectId, tests: report.tests, written: written.written })
    : undefined

  // A9: run.complete closes the run once its results are in.
  if (input.runOptions?.complete) {
    const closed = await completeAutomationRun({ actorId, projectId, runId: run.id, by: 'post', source })
    run.completed = closed.outcome === 'completed' || closed.outcome === 'alreadyClosed'
  }

  const errors = [...cases.errors, ...written.errors]
  const summary: IngestReportResult = {
    run,
    source,
    format,
    tests: { total: report.tests.length, duplicates: report.duplicates, unnamed: report.unnamed },
    cases: { created: cases.created, existing: cases.existing },
    results: written.results,
    written: written.written,
    ...(written.notRun.length > 0 ? { notRun: written.notRun } : {}),
    errors,
    ...(attachments ? { attachments } : {}),
  }
  await writeIngestAudit({ actorId, projectId, summary: { ...summary, errorCount: errors.length }, target })
  return summary
}
