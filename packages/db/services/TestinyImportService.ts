/**
 * The Testiny import job (WI-141, task-03): an `import_run` bulk job whose payload says `source: 'testiny'`
 * (D5). One dispatch is a slice: fields, then the folder tree, then cases page by page through `importCasesBulk`
 * (D6), the same service Tom's tool uses, so a page re-sent after a crash comes back `existing`/`updated`, never
 * duplicated. A slice gives the drain back after 2,000 cases or 4 minutes (D9, `continueLater`); every phase
 * resumes from what progress says it finished. The API key travels in the payload only, encrypted (D1), and is
 * wiped when the job ends (`wipeTestinyKeyOf`, called by the drain).
 */

import { and, eq, inArray, or, sql } from 'drizzle-orm'
import { bulkJobChunks, bulkJobs, folders, projects, testCases, users, type BulkJob } from '../schema'
import { db } from '../src/index'
import { logger } from '../src/logger'
import { isBulkJobStopping } from '../src/bulk-jobs/stop'
import { TerminalJobError } from '../src/bulk-jobs/terminal-error'
import { createId } from '../src/utils/id'
import { decryptSecret } from '../src/mail/settings-crypto'
import { isImportWarningMessage, type ImportErrorRow } from '../src/import/error-csv'
import { recordImportCreatedCases } from '../src/import/created-cases'
import { CREATED_ENTITY_KINDS, legacyCreatedEntityIds, recordImportCreatedEntities } from '../src/import/created-entities'
import { MAX_CASE_STEPS } from '../src/import/limits'
import { normaliseTestinyAddress } from '../src/testiny/allowlist'
import { matchTestinyUsers, testinyCaseImageNodes, testinyCaseToImportItem, usersFromProfiles, type TestinyUserRef } from '../src/testiny/case-to-import-item'
import { isS3Configured } from '../src/storage/s3-config'
import { createTestinyClient, type TestinyClient, type TestinyClientOptions } from '../src/testiny/client'
import { testinyDocumentToMarkdown, TESTINY_RICH_TEXT_DEFAULT, type RichTextMode } from '../src/testiny/document-to-markdown'
import { TestinyError } from '../src/testiny/errors'
import { applyTestinyFieldChoices, TESTINY_ID_FIELD_NAME, type TestinyFieldChoice, type TestinyFieldPlan } from '../src/testiny/field-plan'
import { importIncludes, type TestinyInclude } from '../src/testiny/include'
import { nextSelectedIds, selectedTestinyFolders } from '../src/testiny/selection'
import type { TestinyTestCase, TestinyTestCaseFolder, TestinyUserProfile } from '../src/testiny/types'
import { appendImportFieldOptions, CustomFieldServiceError, ensureFieldExists, loadAssignedFields } from './CustomFieldService'
import { importCasesBulk, type ImportCaseItem } from './ImportBulkService'
import { recordImportReportSafe, type ImportReportOutcome } from './ImportReportService'
import { createFolder } from './TestCaseService'
import { defaultExistingSources, testinyFieldPlanFor, textFieldExistsFor } from './TestinyFieldPlanService'
import { testlaneCasesOf, type PendingCreates, type TestinyPhaseContext } from './testiny-import/phase-context'
import { imageBlobId, recordCaseImagesPage, runImagesPhase, storedImageRefs } from './testiny-import/images-phase'
import { runAttachmentsPhase, TestinyStorageUnavailableError } from './testiny-import/attachments-phase'
import { runCommentsPhase } from './testiny-import/comments-phase'
import { runMilestonesPhase } from './testiny-import/milestones-phase'
import { ORDER_UNFILED_KEY, recordCaseOrderPage, runOrderPhase, type CaseOrderEntry } from './testiny-import/order-phase'
import { runPlansPhase } from './testiny-import/plans-phase'
import { testinyUserCreator } from './testiny-import/users-step'
import { runWorkItemsPhase } from './testiny-import/work-items-phase'
import { runHistoryPhase } from './testiny-import/history-phase'

export interface TestinyImportPayload {
  source: 'testiny'
  importId: string
  /** The Testiny origin, already checked against `TESTINY_ALLOWED_HOSTS` at the start (and again per slice). */
  address: string
  /** `encryptSecret` of the API key with `MAIL_SETTINGS_ENCRYPTION_KEY`; removed when the job ends (D1). */
  apiKeyCiphertext?: string
  testinyProjectId: number
  testinyProjectName: string
  /** Connect's case count; the case phase refreshes `total` from Testiny's own count. */
  totalRows: number
  richText: RichTextMode
  /**
   * WI-175: what to import when it isn't the whole project: Testiny folders (each with its subtree) and case IDs,
   * sorted and de-duplicated by the start. Absent on whole-project imports and on jobs started before it.
   */
  selection?: { folderIds: number[]; caseIds: number[] }
  /** WI-176 (D2): the Testlane folder the tree goes under; absent = the project root. */
  targetFolderId?: string
  /** WI-176 (D2): the tree goes inside a new folder "<Testiny project> (Testiny)" under the target. */
  wrapInFolder?: true
  /**
   * WI-177 (D1, D6): the start's choices (not values). Absent on jobs started before it and on starts without options:
   * keep Testiny's IDs, create missing fields, the plan's own choice for every source.
   */
  options?: TestinyJobOptions
}

/** WI-177: the import options a job keeps (`richText` is the payload's own field). */
export interface TestinyJobOptions {
  preserveIds: boolean
  createFields: boolean
  fieldMapping?: Record<string, TestinyFieldChoice>
  /** D7: the parts the user chose to bring over or leave out; a missing key is that part's default. */
  include?: TestinyInclude
  /** BUG-469: the job was started by a project-limited API key, so it makes no users; absent = it may. */
  createUsers?: false
  /**
   * BUG-570: the job was started by a project-limited API key, so it adds no options to the organisation's fields: a value
   * not already in its field's list is left off the case, with an `OPTION_NOT_ADDED` warning; absent = it may.
   */
  addFieldOptions?: false
}

/**
 * WI-177 (D7): whether this job brings `part` over (the start's choice, else the default: every part on, history included).
 * Every phase that can be left out (comments, links, plans, milestones, attachments, history) asks here.
 */
export { importIncludes }

/**
 * WI-186: `workItems`, then the phases after it (WI-187: `plans`, then `milestones`, after `order`; WI-185: `attachments`
 * and `images` after `comments`; WI-174: `history`, last), run once every case is written. */
export type TestinyImportPhase = 'fields' | 'folders' | 'mapping' | 'cases' | 'workItems' | 'comments' | 'attachments' | 'images' | 'order' | 'plans' | 'milestones' | 'history' | 'done'

/** The phases after the cases, in order: a slice that starts in one of them skips the folder map and the cases. */
const AFTER_CASES: readonly TestinyImportPhase[] = ['workItems', 'comments', 'attachments', 'images', 'order', 'plans', 'milestones', 'history']

/** What the job writes to `progress_payload` (the browser polls it: no key, no per-case objects). */
export interface TestinyImportProgress {
  phase: TestinyImportPhase
  processed: number
  total: number
  created: number
  updated: number
  existing: number
  errorCount: number
  warningCount: number
  /** The largest Testiny case ID whose page committed: the next slice reads after it (D13). */
  lastDoneId: number
  /** Testiny folder ID → Testlane folder ID. Named for the held-folder guard, which reads its values (D14). */
  folderIdByPath: Record<string, string>
  createdFolderIds: string[]
  /** Paths of the folders this import created ("Sign-in / Passwords"), for the dialog's result screen. */
  foldersCreated: string[]
  /** BUG-346: created case ids are in import_created_cases, written after each page, not here. */
  createdFieldIds: string[]
  /** Every case error, and the first 1,000 warnings, for the Import history report. */
  errors: ImportErrorRow[]
  /**
   * BUG-348: the page being sent, noted before it goes: the cases it held that the project didn't have yet. Cleared by
   * the save that moves `lastDoneId` past it. A crash in between leaves it, and the resumed slice re-sends that page
   * first (keyset after `lastDoneId`, D13): a case of it that comes back updated or existing was written by the cut
   * attempt, so it counts as created. Never sent to the browser (not in `BULK_JOB_PROGRESS_KEYS`).
   */
  pendingPage?: { afterId: number; newExternalIds: string[] }
  /**
   * BUG-347: when the current Testiny outage began (ms). Set when a slice yields because Testiny isn't answering;
   * cleared once a page commits or a phase completes. Never sent to the browser (not in `BULK_JOB_PROGRESS_KEYS`).
   */
  outageSince?: number
  /**
   * BUG-373: the page size read from Testiny's `account/me` by the first slice that needed it, so later slices don't
   * ask again. Never sent to the browser (not in `BULK_JOB_PROGRESS_KEYS`). Absent on jobs started before it.
   */
  pageSize?: number
  /**
   * BUG-462: this job was part-way through its cases when the links-and-comments update (WI-186) deployed, so the case
   * pages it committed before then have no order rows and get no links, comments or order. Set once, when such a saved
   * progress is first read; the job's end adds one warning saying a re-run brings them. Never sent to the browser.
   */
  pagesBeforeUpdate?: true
  /**
   * WI-175 (D4): a selected import's folders whose cases are read whole in the mapping phase (the chosen folders and
   * their subfolders, not the ancestors on their path). Set by the folders phase. Never sent to the browser.
   */
  mapFolderIds?: number[]
  /** WI-186 task-01: links written by the `workItems` phase, per kind (sent to the browser). */
  requirementsLinked: number
  defectsLinked: number
  /** WI-186 task-01: the next case page (its order row, `orderPages`) whose work items the `workItems` phase links. */
  workItemsPage: number
  /** WI-186 task-02: case comments the `comments` phase created, and its cursor (as `workItemsPage`). */
  commentsImported: number
  commentsPage: number
  /**
   * WI-185 task-01 (D6): files the `attachments` phase stored, files it left out with a warning (sent to the browser),
   * and its cursor (as `commentsPage`).
   */
  attachmentsDone: number
  attachmentsSkipped: number
  attachmentsPage: number
  /** WI-185 task-02 (D3): cases the `images` phase re-sent with their images linked (sent to the browser), and its cursor. */
  imagesLinked: number
  imagesPage: number
  /**
   * N-BUG-58: cases whose inline images stayed markers because the import doesn't store images (attachments left out,
   * or no file storage); one summary row says so when the cases phase ends, instead of a row per case.
   */
  imagesLeftOut?: number
  /**
   * WI-186 task-03: case pages whose Testiny order is noted in the job's chunk rows (the next page's row number), and the
   * last folder the `order` phase finished. Never sent to the browser.
   */
  orderPages: number
  orderAfterFolder: string
  /** WI-186 task-04: Testiny users this import made as deactivated Testlane users (sent to the browser). */
  usersCreated: number
  /** WI-187: plans and milestones the phases created (sent to the browser), and the last Testiny plan id done. */
  plansImported: number
  milestonesImported: number
  plansAfterId: number
  // BUG-466 (part 2, D2): the plans, milestones, requirements and defects this import created are rows in
  // `import_created_entities` (`ctx.recordCreated`), no longer `createdPlanIds` and the like here (claimProgress).
  /**
   * BUG-466 (D4): the Testiny ids a phase is about to create that the project doesn't hold yet, saved before the create
   * and cleared by the phase's next save after it. A crash in between leaves it, and the resumed slice that finds one of
   * these ids already in the project counts it as created (as `pendingPage` does for cases). Never sent to the browser.
   */
  pendingCreates?: PendingCreates
  /** WI-174: the last created case (in id order) whose history is written; the history phase resumes after it. */
  historyAfterId?: string
  /** WI-174: case versions written from Testiny's edit history (sent to the browser; the result screen shows it). */
  historyVersions?: number
  /** WI-174: created cases the history phase has looked at, for the progress line. */
  historyCases?: number
  /** WI-174: Testiny has answered a history read, so a later 404 is one case gone, not a missing route. */
  historyRouteSeen?: boolean
  richText: RichTextMode
  message: string
}

/** D9. Mutable so the db spec can make a 600-case import yield; nothing else changes them. */
export const testinyImportLimits: {
  sliceCases: number
  sliceMs: number
  clientDeps?: Pick<TestinyClientOptions, 'fetchFn' | 'sleep' | 'logger'>
  /** Specs only (BUG-348): the next page writes this many of its cases, then throws, as a crash mid-page would. */
  cutPageAfter?: number
  /** BUG-347: how long Testiny may go without answering before the import stops for good. */
  outageBudgetMs: number
} = { sliceCases: 2_000, sliceMs: 4 * 60_000, outageBudgetMs: 30 * 60_000 }

/** "30 minutes", or the seconds a spec's shortened budget is. */
function describeOutageBudget(ms: number): string {
  if (ms >= 60_000) {
    const minutes = Math.round(ms / 60_000)
    return `${minutes} minute${minutes === 1 ? '' : 's'}`
  }
  const seconds = Math.max(1, Math.round(ms / 1000))
  return `${seconds} second${seconds === 1 ? '' : 's'}`
}

/** A time as the app writes it in lists: `HH:MM UTC`. */
function utcTime(ms: number): string {
  return `${new Date(ms).toISOString().slice(11, 16)} UTC`
}

const WARNING_ROWS_KEPT = 1_000
const FOLDER_PROGRESS_EVERY = 25

/** N-BUG-58: the one row for inline images an import that doesn't store images left as markers. */
export function testinyImagesLeftOutMessage(cases: number, why: 'attachments' | 'storage'): string {
  const reason = why === 'attachments' ? 'because "Attachments and inline images" was left out' : "because file storage isn't set up on this Testlane"
  return `Warning: Inline images in ${cases.toLocaleString('en-US')} ${cases === 1 ? 'case' : 'cases'} weren't imported ${reason}; each shows as [image: file name].`
}

/** N-BUG-46: the job error's longest line; `last_error` is TEXT, but a person reads it. */
const JOB_ERROR_MAX = 1_000

/**
 * N-BUG-46: a Testiny error the import doesn't handle, rewrapped with the phase it failed in and the cases done:
 * `<message> (phase: cases, after 1,500 cases)`. Keeps `code`, `upstreamStatus` and `reason`, which callers read.
 */
export function withImportPosition(err: TestinyError, progress: { phase?: string; processed?: number }): TestinyError {
  const done = progress.processed ?? 0
  const where = ` (phase: ${progress.phase ?? 'unknown'}, after ${done.toLocaleString('en-US')} ${done === 1 ? 'case' : 'cases'})`
  const message = `${err.message.slice(0, JOB_ERROR_MAX - where.length)}${where}`
  const wrapped = new TestinyError(err.code, message, err.upstreamStatus, err.reason)
  wrapped.stack = err.stack
  return wrapped
}

export const TESTINY_KEY_REFUSED_MESSAGE = 'Testiny refused the API key; it may have expired. Start the import again with a new key.'
/** BUG-386: a firewall, proxy or login page refused a request mid-import; the key was never checked. */
export const TESTINY_ACCESS_BLOCKED_JOB_MESSAGE = (status?: number) =>
  `Something between Testlane and Testiny started refusing requests${status ? ` (HTTP ${status})` : ''}, so the import stopped. Start it again once Testlane's server can reach Testiny.`

/** BUG-388: `TESTINY_READ_DENIED` mid-import, reworded from the client's message (not "may have expired"). */
export function testinyReadDeniedJobMessage(clientMessage: string): string {
  const record = /can't read Testiny ([\w-]+) (\d+)/.exec(clientMessage)
  return record
    ? `This API key can't read Testiny ${record[1]} ${record[2]}, so the import stopped. Start it again with a key that can read it.`
    : "This API key isn't allowed to read something Testiny holds, so the import stopped. Start it again with a key that can read it."
}

/** `MAIL_SETTINGS_ENCRYPTION_KEY` as the Jira integration parses it (`AdminJiraIntegrationService.ts`). */
export function testinyEncryptionKey(): Buffer | null {
  const encoded = process.env.MAIL_SETTINGS_ENCRYPTION_KEY?.trim() ?? ''
  if (!encoded || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return null
  const key = Buffer.from(encoded, 'base64')
  return key.length === 32 ? key : null
}

function readKey(payload: TestinyImportPayload): string {
  const key = testinyEncryptionKey()
  if (!payload.apiKeyCiphertext || !key) {
    throw new TerminalJobError('The import has no usable Testiny API key any more. Start the import again.')
  }
  try {
    return decryptSecret(payload.apiKeyCiphertext, key)
  } catch {
    throw new TerminalJobError('The import has no usable Testiny API key any more. Start the import again.')
  }
}

function emptyProgress(payload: TestinyImportPayload): TestinyImportProgress {
  return {
    phase: 'fields',
    processed: 0,
    total: payload.totalRows,
    created: 0,
    updated: 0,
    existing: 0,
    errorCount: 0,
    warningCount: 0,
    lastDoneId: 0,
    folderIdByPath: {},
    createdFolderIds: [],
    foldersCreated: [],
    createdFieldIds: [],
    errors: [],
    requirementsLinked: 0,
    defectsLinked: 0,
    workItemsPage: 0,
    commentsImported: 0,
    commentsPage: 0,
    attachmentsDone: 0,
    attachmentsSkipped: 0,
    attachmentsPage: 0,
    imagesLinked: 0,
    imagesPage: 0,
    orderPages: 0,
    orderAfterFolder: '',
    usersCreated: 0,
    plansImported: 0,
    milestonesImported: 0,
    plansAfterId: 0,
    richText: payload.richText ?? TESTINY_RICH_TEXT_DEFAULT,
    message: 'Reading custom fields from Testiny…',
  }
}

/** The progress the claimed row carries: where the last slice stopped. Never written back as is (purge-final task-04). */
function readProgress(row: BulkJob, payload: TestinyImportPayload): TestinyImportProgress {
  const saved = row.progressPayload as (Partial<TestinyImportProgress> & Record<string, unknown>) | null
  if (!saved || typeof saved !== 'object' || !saved.phase) return emptyProgress(payload)
  // BUG-346: a job saved before the fix kept its created ids here; they move to import_created_cases (claimProgress).
  // BUG-466 (part 2): the same for its created plan, milestone, requirement and defect ids (import_created_entities).
  const {
    createdCaseIds: _legacyIds,
    createdPlanIds: _legacyPlans,
    createdMilestoneIds: _legacyMilestones,
    createdRequirementIds: _legacyRequirements,
    createdDefectIds: _legacyDefects,
    ...rest
  } = saved
  const progress = { ...emptyProgress(payload), ...rest } as TestinyImportProgress
  // BUG-462: saved before WI-186 (no `orderPages` key; a new job's is 0 until its first page) after committing a page.
  if (!('orderPages' in saved) && (saved.lastDoneId ?? 0) > 0) progress.pagesBeforeUpdate = true
  return progress
}

/**
 * The progress a slice starts from. A job that was running at the deploy still has `createdCaseIds` in its saved
 * progress: they go into import_created_cases first, and the next save drops them from the progress (BUG-346). Its
 * `createdPlanIds`, `createdMilestoneIds`, `createdRequirementIds` and `createdDefectIds` go into
 * import_created_entities the same way, before `readProgress` drops them (BUG-466 part 2, D2).
 */
async function claimProgress(row: BulkJob, payload: TestinyImportPayload): Promise<TestinyImportProgress> {
  const legacy = (row.progressPayload as { createdCaseIds?: unknown } | null)?.createdCaseIds
  if (Array.isArray(legacy) && legacy.length > 0) {
    await recordImportCreatedCases(db, row.id, legacy.filter((id): id is string => typeof id === 'string'))
  }
  const legacyEntities = legacyCreatedEntityIds(row.progressPayload)
  for (const kind of CREATED_ENTITY_KINDS) {
    if (legacyEntities[kind].length > 0) await recordImportCreatedEntities(db, row.id, kind, legacyEntities[kind])
  }
  return readProgress(row, payload)
}

async function saveProgress(jobId: string, progress: TestinyImportProgress, lastBeat: { at: number }): Promise<void> {
  lastBeat.at = Date.now()
  await db.update(bulkJobs).set({ progressPayload: progress as unknown as Record<string, unknown>, lockedAt: new Date() }).where(eq(bulkJobs.id, jobId))
}

/** The plan with each field's Testlane ID, matched by name to the fields now on the project; a mapped field keeps its own. */
async function readyFieldPlan(plan: TestinyFieldPlan, projectId: string): Promise<TestinyFieldPlan> {
  const assigned = await loadAssignedFields(projectId)
  const idByName = new Map(assigned.map((field) => [field.name.trim().toLowerCase(), field.id]))
  return {
    ...plan,
    fields: plan.fields.map((field) => {
      if (field.mapped) return field
      const id = idByName.get(field.testlaneName.toLowerCase())
      return id ? { ...field, testlaneFieldId: id } : field
    }),
  }
}

async function orgOfProject(projectId: string): Promise<string> {
  const [project] = await db.select({ orgId: projects.orgId }).from(projects).where(eq(projects.id, projectId)).limit(1)
  if (!project) throw new TerminalJobError('The Testlane project no longer exists.')
  return project.orgId
}

/**
 * WI-177 (D4): the report row of a planned field the import leaves out. It names the field: the result screen groups
 * the row-0 rows into one entry under the first title.
 */
export const TESTINY_FIELD_NOT_IMPORTED = {
  'creating-off': (field: string) => `Warning: Field "${field}" not imported: creating fields was off.`,
  'field-gone': (field: string) => `Warning: Field "${field}" not imported: the Testlane field chosen for it is no longer on this project.`,
} as const

/**
 * The plan with the start's choices applied (WI-177, D6). The plan is rebuilt on every slice, so the fields phase and
 * each cases slice both come here.
 */
async function chosenFieldPlan(
  client: TestinyClient,
  payload: TestinyImportPayload,
  projectId: string,
  orgId: string,
): Promise<ReturnType<typeof applyTestinyFieldChoices>> {
  const { plan, candidates } = await testinyFieldPlanFor(client, payload.testinyProjectId, projectId, orgId)
  return applyTestinyFieldChoices(plan, payload.options, candidates, defaultExistingSources(plan, candidates))
}

/**
 * D8: create the fields the project lacks (never required); a field that can't be made is a report row. WI-177: a
 * source mapped to an existing field isn't created (an organisation field is assigned to the project first); a source
 * left out (D4) is a warning row.
 */
async function runFieldsPhase(input: {
  client: TestinyClient
  payload: TestinyImportPayload
  projectId: string
  actorId: string
  progress: TestinyImportProgress
}): Promise<void> {
  const { client, payload, projectId, actorId, progress } = input
  const orgId = await orgOfProject(projectId)
  const { plan, skipped } = await chosenFieldPlan(client, payload, projectId, orgId)
  const seen = new Set(progress.errors.map((e) => `${e.row}\u0000${e.title ?? ''}\u0000${e.message}`))
  for (const left of skipped) {
    const message = TESTINY_FIELD_NOT_IMPORTED[left.reason](left.testlaneName)
    if (seen.has(`0\u0000${left.testlaneName}\u0000${message}`)) continue
    progress.errors.push({ row: 0, title: left.testlaneName, message })
    progress.warningCount += 1
  }
  // N-BUG-52: a field the plan renamed for a clash, dropped, or read as Text is a row, never silent. A renamed or
  // retyped source the user then left out or mapped elsewhere has nothing to report.
  const planned = new Map(plan.fields.map((f) => [f.source as string, f]))
  for (const note of plan.notes) {
    if (note.kind !== 'dropped') {
      const field = planned.get(note.source)
      if (!field || field.mapped) continue
    }
    if (seen.has(`0\u0000${note.title}\u0000${note.message}`)) continue
    seen.add(`0\u0000${note.title}\u0000${note.message}`)
    progress.errors.push({ row: 0, title: note.title, message: note.message })
    progress.warningCount += 1
  }
  for (const field of plan.fields) {
    if (field.mapped?.onProject) continue
    try {
      const ensured = await ensureFieldExists({
        actorId,
        projectId,
        orgId,
        name: field.testlaneName,
        type: field.testlaneType,
        required: false,
        enabled: true,
        inNewProjects: false,
        projectIds: [projectId],
        values: !field.mapped && field.options.length > 0 ? field.options : undefined,
        asDropdown: field.asDropdown,
      })
      // Created, or an org field assigned to the project (BUG-336): the rollback takes it off again.
      if ((ensured.created || ensured.assigned) && !progress.createdFieldIds.includes(ensured.id)) progress.createdFieldIds.push(ensured.id)
    } catch (err) {
      if (!(err instanceof CustomFieldServiceError)) throw err
      progress.errors.push({ row: 0, title: field.testlaneName, message: `Custom field not created (${err.code}): ${err.message}` })
      progress.errorCount += 1
    }
  }
}

/** D14: parents before children, siblings in Testiny's order; resumable (a folder in `folderIdByPath` is done). */
async function runFoldersPhase(input: {
  client: TestinyClient
  payload: TestinyImportPayload
  row: BulkJob
  actorId: string
  progress: TestinyImportProgress
  lastBeat: { at: number }
}): Promise<void> {
  const { client, payload, row, actorId, progress, lastBeat } = input
  // BUG-347: Testiny answered, so an outage this phase met is over.
  const answered = async () => {
    if (!progress.outageSince) return
    delete progress.outageSince
    progress.message = 'Creating folders…'
    await saveProgress(row.id, progress, lastBeat)
  }
  const all: TestinyTestCaseFolder[] = []
  for await (const page of client.findAll<TestinyTestCaseFolder>('testcase-folder', { filter: { project_id: payload.testinyProjectId } })) {
    all.push(...page.items.filter((folder) => typeof folder?.id === 'number'))
    await answered()
  }
  const ids = new Set(all.map((folder) => folder.id as number))
  const parentOf = (folder: TestinyTestCaseFolder): number =>
    // A top-level folder's parent is 0 on a self-hosted Testiny Server; a parent outside the project is treated as top level.
    typeof folder.testcase_folder_parent_id === 'number' && ids.has(folder.testcase_folder_parent_id) ? folder.testcase_folder_parent_id : 0

  // WI-175 (D2): a selected import makes only the chosen folders, their subfolders, the folders of cases chosen by ID,
  // and the ancestors of all of these.
  let wanted: Set<number> | undefined
  if (payload.selection) {
    const byId = payload.selection.caseIds.length > 0 ? await readChosenCaseFolders(client, payload, row.id, progress.pageSize ?? (await client.pageSize()), answered) : new Map<number, number>()
    const nodes = all.map((folder) => {
      const parent = parentOf(folder)
      return { id: folder.id as number, parentId: parent === 0 ? null : parent }
    })
    const selected = selectedTestinyFolders(nodes, payload.selection.folderIds, [...new Set(byId.values())])
    wanted = selected.createIds
    progress.mapFolderIds = selected.mapFolderIds
  }
  const childrenOf = new Map<number, TestinyTestCaseFolder[]>()
  for (const folder of all) {
    if (wanted && !wanted.has(folder.id as number)) continue
    const parent = parentOf(folder)
    childrenOf.set(parent, [...(childrenOf.get(parent) ?? []), folder])
  }
  const folderCount = wanted ? wanted.size : all.length
  for (const siblings of childrenOf.values()) {
    siblings.sort((a, b) => (a.sort_index ?? 0) - (b.sort_index ?? 0) || (a.id as number) - (b.id as number))
  }

  // WI-176 (D2): the tree's root is the project's, the chosen folder, or a new "<project> (Testiny)" folder under it.
  let rootId: string | null = payload.targetFolderId ?? null
  let rootPath = ''
  if (payload.wrapInFolder) {
    const name = `${payload.testinyProjectName.trim().slice(0, 240) || `Testiny project ${payload.testinyProjectId}`} (Testiny)`
    const key = wrapFolderKey(payload)
    let wrapId = progress.folderIdByPath[key]
    if (!wrapId) {
      const created = await createFolder({
        actorId,
        projectId: row.projectId,
        name,
        parentId: rootId,
        externalSource: 'testiny',
        externalId: key,
        exceptJobId: row.id,
      })
      wrapId = created.id
      progress.folderIdByPath[key] = wrapId
      if (!created.existing) {
        progress.createdFolderIds.push(wrapId)
        progress.foldersCreated.push(name)
      }
      await saveProgress(row.id, progress, lastBeat)
    }
    rootId = wrapId
    rootPath = name
  }

  let sinceSave = 0
  const queue: Array<{ parent: number; testlaneParentId: string | null; path: string }> = [{ parent: 0, testlaneParentId: rootId, path: rootPath }]
  while (queue.length > 0) {
    const { parent, testlaneParentId, path: parentPath } = queue.shift()!
    for (const [rank, folder] of (childrenOf.get(parent) ?? []).entries()) {
      const testinyId = folder.id as number
      const name = (folder.title ?? '').trim().slice(0, 255) || `Testiny folder ${testinyId}`
      const path = parentPath ? `${parentPath} / ${name}` : name
      let testlaneId = progress.folderIdByPath[String(testinyId)]
      if (!testlaneId) {
        const description = testinyDocumentToMarkdown(folder.description, { richText: progress.richText }).text
        const created = await createFolder({
          actorId,
          projectId: row.projectId,
          name,
          parentId: testlaneParentId,
          // Sibling rank, not Testiny's sort_index, which can be far outside an int (seen: -938,246,027,330).
          position: rank,
          ...(description ? { description } : {}),
          externalSource: 'testiny',
          externalId: String(testinyId),
          exceptJobId: row.id,
        })
        testlaneId = created.id
        progress.folderIdByPath[String(testinyId)] = testlaneId
        if (!created.existing) {
          progress.createdFolderIds.push(testlaneId)
          progress.foldersCreated.push(path)
        }
        if (++sinceSave >= FOLDER_PROGRESS_EVERY) {
          sinceSave = 0
          progress.message = `Creating folders… ${Object.keys(progress.folderIdByPath).length} of ${folderCount}`
          await saveProgress(row.id, progress, lastBeat)
        }
      }
      queue.push({ parent: testinyId, testlaneParentId: testlaneId, path })
    }
  }
}

/** WI-148: a `bulk_job_chunks` row of a Testiny import's case-to-folder map: one Testiny folder's cases. */
const CASE_FOLDER_KIND = 'testiny-case-folder'

type CaseFolderMap = { map: Map<number, number>; read: Set<number> }

/**
 * WI-148: the case-to-folder map this import has read so far, from its own `bulk_job_chunks` rows (kept between slices,
 * deleted with the job). Only rows of this kind: `appendBulkJobChunk` accepts a chunk on any queued `import_run`.
 */
async function loadCaseFolderMap(jobId: string): Promise<CaseFolderMap> {
  const rows = await db
    .select({ payload: bulkJobChunks.payload })
    .from(bulkJobChunks)
    .where(and(eq(bulkJobChunks.jobId, jobId), sql`JSON_UNQUOTE(JSON_EXTRACT(${bulkJobChunks.payload}, '$.kind')) = ${CASE_FOLDER_KIND}`))
  const out: CaseFolderMap = { map: new Map(), read: new Set() }
  for (const { payload } of rows) {
    const { testinyFolderId, caseIds } = payload as { testinyFolderId?: unknown; caseIds?: unknown }
    if (typeof testinyFolderId !== 'number' || !Array.isArray(caseIds)) continue
    out.read.add(testinyFolderId)
    for (const caseId of caseIds) if (typeof caseId === 'number') out.map.set(caseId, testinyFolderId)
  }
  return out
}

/**
 * D14, WI-148: Testiny case → Testiny folder, from the testcase/testcase_folder mapping, one ID-only find per folder,
 * for the folders `known` hasn't read yet. Each folder's row is written once its pages are read, so a stop keeps
 * what was read. `onPage` returning `'stop'` ends the read early with false: the map is incomplete, so the caller
 * hands the job back and the next slice reads only the folders still missing.
 */
async function readCaseFolderMap(
  client: TestinyClient,
  payload: TestinyImportPayload,
  jobId: string,
  folderIds: number[],
  known: CaseFolderMap,
  onPage: () => Promise<'stop' | void>,
): Promise<boolean> {
  for (const [chunkIndex, folderId] of folderIds.entries()) {
    if (known.read.has(folderId)) continue
    const body = {
      filter: { project_id: payload.testinyProjectId },
      map: { entities: ['testcase', 'testcase_folder'], ids: [{ testcase_folder_id: folderId }] },
      idOnly: true,
    }
    const caseIds: number[] = []
    let total: number | undefined
    let fetched = 0
    let stop = false
    for await (const page of client.findAll<{ id?: number; testcase_folder_testcase_values?: { testcase_id?: number; testcase_folder_id?: number } }>('testcase', body)) {
      if (page.offset === 0) total = page.totalCount
      fetched += page.items.length
      for (const item of page.items) {
        const caseId = item.testcase_folder_testcase_values?.testcase_id ?? item.id
        if (typeof caseId === 'number') caseIds.push(caseId)
      }
      if ((await onPage()) === 'stop') {
        stop = true
        break
      }
    }
    // A stop after the folder's last page still keeps the folder (its total says it was complete).
    const complete = !stop || (total !== undefined && fetched >= total)
    if (complete) {
      const row = { kind: CASE_FOLDER_KIND, testinyFolderId: folderId, caseIds }
      await db
        .insert(bulkJobChunks)
        .values({ id: createId(), jobId, chunkIndex, payload: row, status: 'done' })
        .onDuplicateKeyUpdate({ set: { payload: row, status: 'done' } })
      known.read.add(folderId)
      for (const caseId of caseIds) known.map.set(caseId, folderId)
    }
    if (stop) return false
  }
  return true
}

/** WI-175: a `bulk_job_chunks` row of a selected import: the Testiny folders of one page of the cases chosen by ID. */
const CHOSEN_CASE_FOLDER_KIND = 'testiny-chosen-case-folder'
/** Its `chunk_index`, above any folder row's (those count up from 0, one per Testiny folder). */
const CHOSEN_CASE_CHUNK_BASE = 2_000_000_000

/**
 * WI-175 (D2, D4): Testiny case → Testiny folder for the cases chosen by ID, read with the testcase/testcase_folder map
 * filtered by `id in` one page of IDs at a time; a case in no folder has no row (Unfiled, D3). Each page's pairs are
 * kept in the job's chunk rows, so a resumed folders phase reads only the pages still missing.
 */
async function readChosenCaseFolders(
  client: TestinyClient,
  payload: TestinyImportPayload,
  jobId: string,
  pageSize: number,
  onPage: () => Promise<void>,
): Promise<Map<number, number>> {
  const out = await loadChosenCaseFolders(jobId)
  const caseIds = payload.selection?.caseIds ?? []
  for (let chunk = 0; chunk * pageSize < caseIds.length; chunk++) {
    if (out.chunks.has(chunk)) continue
    const ids = caseIds.slice(chunk * pageSize, (chunk + 1) * pageSize)
    const wanted = new Set(ids)
    const pairs: Array<[number, number]> = []
    const body = {
      filter: { project_id: payload.testinyProjectId, id: { op: 'in', value: ids } },
      map: { entities: ['testcase', 'testcase_folder'] },
      idOnly: true,
    }
    for await (const page of client.findAll<{ id?: number; testcase_folder_testcase_values?: { testcase_id?: number; testcase_folder_id?: number } }>('testcase', body, { pageSize })) {
      for (const item of page.items) {
        const caseId = item.testcase_folder_testcase_values?.testcase_id ?? item.id
        const folderId = item.testcase_folder_testcase_values?.testcase_folder_id
        if (typeof caseId === 'number' && typeof folderId === 'number' && wanted.has(caseId)) pairs.push([caseId, folderId])
      }
      await onPage()
    }
    const row = { kind: CHOSEN_CASE_FOLDER_KIND, chunk, pairs }
    await db
      .insert(bulkJobChunks)
      .values({ id: createId(), jobId, chunkIndex: CHOSEN_CASE_CHUNK_BASE + chunk, payload: row, status: 'done' })
      .onDuplicateKeyUpdate({ set: { payload: row, status: 'done' } })
    out.chunks.add(chunk)
    for (const [caseId, folderId] of pairs) out.map.set(caseId, folderId)
  }
  return out.map
}

async function loadChosenCaseFolders(jobId: string): Promise<{ map: Map<number, number>; chunks: Set<number> }> {
  const rows = await db
    .select({ payload: bulkJobChunks.payload })
    .from(bulkJobChunks)
    .where(and(eq(bulkJobChunks.jobId, jobId), sql`JSON_UNQUOTE(JSON_EXTRACT(${bulkJobChunks.payload}, '$.kind')) = ${CHOSEN_CASE_FOLDER_KIND}`))
  const out = { map: new Map<number, number>(), chunks: new Set<number>() }
  for (const { payload } of rows) {
    const { chunk, pairs } = payload as { chunk?: unknown; pairs?: unknown }
    if (typeof chunk !== 'number' || !Array.isArray(pairs)) continue
    out.chunks.add(chunk)
    for (const pair of pairs) {
      if (Array.isArray(pair) && typeof pair[0] === 'number' && typeof pair[1] === 'number') out.map.set(pair[0], pair[1])
    }
  }
  return out
}

type TestinyUserRow = { id?: number; email?: string | null; first_name?: string | null; last_name?: string | null }

/** Every page of one users find, with `findAll`'s paging (an `omitForbidden` body pages by the window, task-02). */
async function readAll<T>(client: TestinyClient, entity: string, body: Parameters<TestinyClient['findAll']>[1]): Promise<T[]> {
  const out: T[] = []
  for await (const page of client.findAll<T>(entity, body)) out.push(...page.items)
  return out
}

const isTestinyError = (err: unknown, code: string, status?: number): err is TestinyError =>
  err instanceof TestinyError && err.code === code && (status === undefined || err.upstreamStatus === status)

/**
 * Testiny users with emails, to match owners and authors to Testlane users (BUG-389). a self-hosted Testiny Server has no
 * `user/find` (404 `API_ROUTE_NOT_FOUND`); its users are read from `user-profile/find`, keyed by `user_id` (the id a
 * case's `owner_user_id` and `created_by` carry), never the profile's own `id`. In order: user profiles with
 * `omitForbidden` and `includeDeleted`; on a 400 (Testiny rejecting the body), once more with `omitForbidden` only;
 * on a 404 (a Testiny with the CLI's route instead), `user/find` as before. Anything else it can't read gives an
 * empty list, and the converter keeps each case's `$owner_name`. A refused key, a block, a rate limit or an outage
 * is still thrown.
 */
async function readTestinyUsers(client: TestinyClient): Promise<TestinyUserRow[]> {
  let route = 'user-profile/find'
  try {
    let users: TestinyUserRow[]
    try {
      users = usersFromProfiles(await readAll<TestinyUserProfile>(client, 'user-profile', { omitForbidden: true, includeDeleted: true }))
    } catch (err) {
      if (isTestinyError(err, 'TESTINY_REQUEST_FAILED', 400)) {
        users = usersFromProfiles(await readAll<TestinyUserProfile>(client, 'user-profile', { omitForbidden: true }))
      } else if (isTestinyError(err, 'TESTINY_UNEXPECTED_RESPONSE', 404)) {
        route = 'user/find'
        users = await readAll<TestinyUserRow>(client, 'user', {})
      } else {
        throw err
      }
    }
    logger.info('[testiny-import] users read', { route, users: users.length })
    return users
  } catch (err) {
    if (
      err instanceof TestinyError &&
      err.code !== 'TESTINY_AUTH_FAILED' &&
      err.code !== 'TESTINY_ACCESS_BLOCKED' &&
      err.code !== 'TESTINY_RATE_LIMITED' &&
      err.code !== 'TESTINY_UNAVAILABLE'
    ) {
      logger.warn('[testiny-import] users not readable; owners kept by name', { route, code: err.code, status: err.upstreamStatus })
      return []
    }
    throw err
  }
}

/** Testiny user id → the user, matched to the organisation's users by email (active or not). */
async function testinyUserMap(client: TestinyClient, orgId: string): Promise<Map<number, TestinyUserRef>> {
  const testlaneUsers = await db.select({ id: users.id, email: users.email }).from(users).where(eq(users.orgId, orgId))
  return matchTestinyUsers(await readTestinyUsers(client), testlaneUsers)
}

/** BUG-462: the warning row a job that ran across the WI-186 deploy ends with. */
export const TESTINY_PAGES_BEFORE_UPDATE_WARNING =
  "Warning: Cases imported before Testlane was updated during this import didn't get their requirement and defect links, comments or Testiny's order. Run the same import again to bring them."

/**
 * A report warning added once (a re-sent page answers the same row again), counted in `warningCount`; rows past the
 * first 1,000 warnings are counted, not kept. Built from the progress as it is now.
 */
function warningAdder(progress: TestinyImportProgress): TestinyPhaseContext['warn'] {
  const seen = new Set(progress.errors.map((e) => `${e.row}\u0000${e.message}`))
  let warningRowsKept = progress.errors.filter((e) => isImportWarningMessage(e.message)).length
  return (warning) => {
    const key = `${warning.row}\u0000${warning.message}`
    if (seen.has(key)) return
    progress.warningCount += 1
    if (warningRowsKept < WARNING_ROWS_KEPT) {
      warningRowsKept += 1
      addReportRow(progress, seen, warning)
    } else {
      seen.add(key)
    }
  }
}

/** A converter warning in words, for the Import history report. */
export function describeTestinyWarning(code: string): string {
  const [name, detail] = code.split(/:(.*)/s)
  switch (name) {
    case 'STEPS_MERGED':
      return `It had ${detail} steps; the ones past ${MAX_CASE_STEPS} were merged, numbered, into the last step.`
    case 'OWNER_UNKNOWN':
      return `Its owner (Testiny user ${detail}) wasn't found; kept as "Testiny user ${detail}" in Testiny Owner.`
    case 'IMAGE_NOT_IMPORTED':
      return 'Its images weren\'t imported; each shows as [image: file name].'
    case 'FIELD_VALUE_DROPPED':
      return `A value of "${detail}" couldn't be read and was left out.`
    case 'FIELD_NOT_READY':
      return `Custom field "${detail}" doesn't exist on the project, so its value was left out.`
    case 'FOLDER_UNKNOWN':
      return `Its Testiny folder ${detail} wasn't imported; the case is in No folder.`
    case 'TITLE_TRUNCATED':
      return 'Its title was cut to 500 characters; the full title is at the top of the description.'
    case 'TITLE_MISSING':
      return 'It had no title; it was named after its Testiny ID.'
    case 'STEPS_SHAPE_UNKNOWN':
      return 'Its steps weren\'t in a form Testlane reads; they were kept as one step.'
    case 'CASE_REF_TAKEN': {
      const [testinyRef, newRef] = (detail ?? '').split('>')
      return `${testinyRef} is taken in this project; the case got ${newRef}.`
    }
    case 'BDD_AS_TEXT':
      return 'It was a BDD case; it was imported as a Text case with its scenarios in Steps.'
    case 'HISTORY_NOT_IMPORTED':
      return "Its Testiny edit history couldn't be read, so it has no earlier versions."
    case 'HISTORY_TRIMMED':
      return `It had more Testiny edits than Testlane keeps versions; the newest ${detail} came across.`
    case 'HISTORY_UNAVAILABLE':
      return "Testiny didn't answer the edit-history request (HTTP 404), so no case has earlier versions."
    default:
      return `Warning: ${code}`
  }
}

/**
 * Adds a report row once: a page re-sent after a crash comes back with the same rows (same row number and message),
 * which must not be counted twice. Returns whether it was new.
 */
function addReportRow(progress: TestinyImportProgress, seen: Set<string>, row: ImportErrorRow): boolean {
  const key = `${row.row}\u0000${row.message}`
  if (seen.has(key)) return false
  seen.add(key)
  progress.errors.push(row)
  return true
}

/**
 * BUG-348: the Testiny ids of a page the project doesn't hold yet (index `tc_project_external_unique`). A recycled
 * case counts as held: `importCasesBulk` finds it too and answers RECYCLED.
 */
async function newCasesOf(projectId: string, page: TestinyTestCase[]): Promise<string[]> {
  const ids = page.map((c) => String(c.id))
  const held = await db
    .select({ externalId: testCases.externalId })
    .from(testCases)
    .where(and(eq(testCases.projectId, projectId), eq(testCases.externalSource, 'testiny'), inArray(testCases.externalId, ids)))
  const heldIds = new Set(held.map((r) => r.externalId))
  return ids.filter((id) => !heldIds.has(id))
}

/** WI-176 (D1): the Text field a case's Testiny ID goes into when the case can't keep `TC-<id>` (defined with the plan). */
export { TESTINY_ID_FIELD_NAME }

/** Per slice: the "Testiny ID" field once it has been made or found (`null`: it can't be made). */
type RefContext = { orgId: string; testinyIdFieldId?: string | null }

/**
 * WI-176 (D1): one read for the page's keys: which of its `TC-<id>` refs another case of the project holds (archived
 * and Recycle Bin cases count, as `createCase` checks), and the key each Testiny case the project already holds has.
 * A ref held by the case with that same Testiny ID (a page re-sent after a crash) is not taken.
 */
async function readPageRefs(projectId: string, items: ImportCaseItem[]): Promise<{ takenByOther: Set<string>; heldRef: Map<string, string> }> {
  const refs = items.flatMap((item) => (item.caseRef ? [item.caseRef] : []))
  const externalIds = items.map((item) => item.externalId)
  const found = await db
    .select({ caseRef: testCases.caseRef, externalSource: testCases.externalSource, externalId: testCases.externalId })
    .from(testCases)
    .where(
      and(
        eq(testCases.projectId, projectId),
        or(
          refs.length > 0 ? inArray(testCases.caseRef, refs) : sql`FALSE`,
          and(eq(testCases.externalSource, 'testiny'), inArray(testCases.externalId, externalIds)),
        ),
      ),
    )
  const takenByOther = new Set<string>()
  const heldRef = new Map<string, string>()
  for (const r of found) {
    if (r.externalSource === 'testiny' && r.externalId && externalIds.includes(r.externalId)) heldRef.set(r.externalId, r.caseRef)
    const own = r.externalSource === 'testiny' && r.externalId !== null && r.caseRef === `TC-${r.externalId}`
    if (!own) takenByOther.add(r.caseRef)
  }
  return { takenByOther, heldRef }
}

/** WI-176 (D1): the "Testiny ID" Text field, made or reused the first time a page needs it. */
async function testinyIdField(row: BulkJob, actorId: string, progress: TestinyImportProgress, refCtx: RefContext): Promise<string | null> {
  if (refCtx.testinyIdFieldId !== undefined) return refCtx.testinyIdFieldId
  // WI-177 (D4): with creating fields off, only a "Testiny ID" field the project has, or the organisation can lend, is used.
  const createOff = (row.payload as unknown as TestinyImportPayload).options?.createFields === false
  if (createOff && !(await textFieldExistsFor(row.projectId, refCtx.orgId, TESTINY_ID_FIELD_NAME))) {
    const message = TESTINY_FIELD_NOT_IMPORTED['creating-off'](TESTINY_ID_FIELD_NAME)
    if (!progress.errors.some((e) => e.row === 0 && e.title === TESTINY_ID_FIELD_NAME && e.message === message)) {
      progress.errors.push({ row: 0, title: TESTINY_ID_FIELD_NAME, message })
      progress.warningCount += 1
    }
    refCtx.testinyIdFieldId = null
    return null
  }
  try {
    const ensured = await ensureFieldExists({
      actorId,
      projectId: row.projectId,
      orgId: refCtx.orgId,
      name: TESTINY_ID_FIELD_NAME,
      type: 'Text',
      required: false,
      enabled: true,
      inNewProjects: false,
      projectIds: [row.projectId],
    })
    if ((ensured.created || ensured.assigned) && !progress.createdFieldIds.includes(ensured.id)) progress.createdFieldIds.push(ensured.id)
    refCtx.testinyIdFieldId = ensured.id
  } catch (err) {
    if (!(err instanceof CustomFieldServiceError)) throw err
    const message = `Custom field not created (${err.code}): ${err.message}`
    if (!progress.errors.some((e) => e.row === 0 && e.message === message)) {
      progress.errors.push({ row: 0, title: TESTINY_ID_FIELD_NAME, message })
      progress.errorCount += 1
    }
    refCtx.testinyIdFieldId = null
  }
  return refCtx.testinyIdFieldId
}

/** WI-185 task-02: inline images come over when attachments are included and this Testlane has file storage. */
function importsImages(payload: TestinyImportPayload): boolean {
  return importIncludes(payload, 'attachments') && isS3Configured()
}

/**
 * WI-185 task-02 (D3): the cases phase's conversion context, rebuilt for the images phase, which re-sends cases after
 * the cases phase's slice is gone: the folder maps from the job's chunk rows, the field plan and the users.
 */
async function caseContextAfterCases(input: {
  client: TestinyClient
  payload: TestinyImportPayload
  row: BulkJob
  progress: TestinyImportProgress
  users: Map<number, TestinyUserRef>
}) {
  const { client, payload, row, progress, users } = input
  const caseFolder = (await loadCaseFolderMap(row.id)).map
  if (payload.selection && payload.selection.caseIds.length > 0) {
    for (const [caseId, folderId] of (await loadChosenCaseFolders(row.id)).map) caseFolder.set(caseId, folderId)
  }
  const orgId = await orgOfProject(row.projectId)
  const fieldPlan = await readyFieldPlan((await chosenFieldPlan(client, payload, row.projectId, orgId)).plan, row.projectId)
  const folderIds = Object.values(progress.folderIdByPath)
  const folderRows = folderIds.length
    ? await db.select({ id: folders.id, name: folders.name }).from(folders).where(and(eq(folders.projectId, row.projectId), inArray(folders.id, folderIds)))
    : []
  return {
    refCtx: { orgId } as RefContext,
    folderNames: new Map(folderRows.map((f) => [f.id, f.name])),
    ctxBase: {
      folderIdByTestinyId: new Map(testinyFolderIdsOf(progress).map((id) => [id, progress.folderIdByPath[String(id)]!])),
      testinyFolderIdByCaseId: caseFolder,
      users,
      fieldPlan,
    },
  }
}

/**
 * BUG-570 (D2): for a job a project-limited key started, which may not change the organisation's fields. For each field
 * with additions and a list of its own, every value not in the list (compared after `trim()`, as
 * `appendImportFieldOptions` does) is taken off every item: a dropdown loses its value, a multi-select keeps only its
 * listed ones, and with nothing left the item has no value for the field. One `OPTION_NOT_ADDED` warning per field and
 * value (row 0, so a re-sent or later page doesn't repeat it). A field with no list (empty `optionsJson`) takes any value
 * and is left alone. Reads the project's fields once, and only when there are additions.
 */
async function dropUnlistedOptionValues(input: {
  projectId: string
  additions: Array<{ fieldId: string; values: string[] }>
  items: ImportCaseItem[]
  warn: TestinyPhaseContext['warn']
}): Promise<void> {
  const fields = new Map((await loadAssignedFields(input.projectId)).map((field) => [field.id, field]))
  for (const addition of input.additions) {
    const field = fields.get(addition.fieldId)
    const listed = new Set(field?.optionsJson ?? [])
    if (!field || listed.size === 0) continue
    const unlisted = new Set(addition.values.map((value) => value.trim()).filter((value) => value && !listed.has(value)))
    if (unlisted.size === 0) continue
    const keep = (value: unknown) => typeof value !== 'string' || !unlisted.has(value.trim())
    for (const item of input.items) {
      const values = item.customFieldValues
      if (!values || !(addition.fieldId in values)) continue
      const current = values[addition.fieldId]
      const next = Array.isArray(current) ? current.filter(keep) : keep(current) ? current : undefined
      if (next === undefined || (Array.isArray(next) && next.length === 0)) delete values[addition.fieldId]
      else values[addition.fieldId] = next
    }
    for (const value of unlisted) {
      input.warn({
        row: 0,
        message:
          `Warning: OPTION_NOT_ADDED: "${value}" isn't an option of the Testlane field "${field.name}" and wasn't added: this ` +
          "import was started with an API key limited to some projects, which can't change the organisation's fields. " +
          'Its cases were imported without that value.',
      })
    }
  }
}

/** One page of cases: convert, add dropdown options, write through `importCasesBulk`, fold the outcome. */
async function importPage(input: {
  page: TestinyTestCase[]
  row: BulkJob
  actorId: string
  progress: TestinyImportProgress
  ctxBase: { folderIdByTestinyId: Map<number, string>; testinyFolderIdByCaseId: Map<number, number>; users: Map<number, TestinyUserRef>; fieldPlan: TestinyFieldPlan }
  folderNames: Map<string, string>
  /** BUG-348: the page's cases that weren't in the project before it was first sent. */
  newExternalIds: ReadonlySet<string>
  refCtx: RefContext
  /** WI-177 (D5): false: no case is sent with `TC-<id>`; each keeps its Testiny ID in "Testiny ID". */
  preserveIds: boolean
  /** WI-185 task-02: inline images come over (attachments included, file storage set up). */
  images: boolean
  /** BUG-570: false for a job a project-limited key started: no option is added to a field's list. */
  addFieldOptions: boolean
  /**
   * WI-185 task-02 (D3): the images phase re-sending cases with their images linked: no count, row number or warning
   * row of the cases phase changes; a case the update refuses is one warning row.
   */
  relink?: boolean
}): Promise<{ createdIds: string[]; order: CaseOrderEntry[]; deferredImages: number[] }> {
  const { page, row, actorId, progress, ctxBase, folderNames, newExternalIds, refCtx, preserveIds, images, addFieldOptions, relink } = input
  const createdIds: string[] = []
  // WI-186 task-03: each written case's Testiny order, for the `order` phase (never Testiny's raw value in `position`).
  const caseOrder: CaseOrderEntry[] = []
  let items: ImportCaseItem[] = []
  let meta: Array<{ rowNo: number; title: string; externalId: string; folder?: string; warnings: string[]; refTaken?: string; folderKey: string; sortIndex: number }> = []
  const options = new Map<string, Set<string>>()
  const seen = new Set(progress.errors.map((e) => `${e.row}\u0000${e.message}`))
  let rowNo = progress.processed
  // WI-185 task-02: images already stored on the page's cases are linked now (a re-run's text is then unchanged, so
  // no new version); one still to store keeps its marker until the images phase (`IMAGE_DEFERRED`, no report row).
  // Task-05 B (Riley, 2026-11-13): stored images are linked whatever `include.attachments` says or whether file storage
  // is set up (one query, no download), so a re-run never turns an image back into a marker; only storing and deferring
  // new ones needs `images`.
  const deferredImages: number[] = []
  const withImages = page
    .filter((c) => typeof c.id === 'number')
    .map((c) => ({ testinyId: c.id as number, blobIds: testinyCaseImageNodes(c).map(imageBlobId).filter((b): b is number => b !== undefined) }))
    .filter((c) => c.blobIds.length > 0)
  const held = withImages.length > 0 ? await testlaneCasesOf(row.projectId, withImages.map((c) => String(c.testinyId))) : new Map<string, string>()
  const imageRef = await storedImageRefs(row.projectId, withImages.filter((c) => held.has(String(c.testinyId))))

  for (const testinyCase of page) {
    rowNo += 1
    const conversion = testinyCaseToImportItem(testinyCase, {
      ...ctxBase,
      richText: progress.richText,
      imageRef: (node) => imageRef.get(`${testinyCase.id}|${imageBlobId(node)}`),
      ...(images ? { deferImage: (node) => !relink && imageBlobId(node) !== undefined } : {}),
    })
    const externalId = typeof testinyCase.id === 'number' ? String(testinyCase.id) : undefined
    const title = String(testinyCase.title ?? '').slice(0, 200) || undefined
    if (!conversion.item) {
      if (addReportRow(progress, seen, { row: rowNo, message: conversion.skipped?.message ?? 'The case could not be read.', title, externalId })) {
        progress.errorCount += 1
      }
      continue
    }
    for (const [name, values] of Object.entries(conversion.optionValues)) {
      const set = options.get(name) ?? new Set<string>()
      for (const v of values) set.add(v)
      options.set(name, set)
    }
    items.push(conversion.item)
    meta.push({
      rowNo,
      title: conversion.item.title,
      externalId: conversion.item.externalId,
      folder: conversion.item.folderId ? folderNames.get(conversion.item.folderId) : undefined,
      warnings: conversion.warnings,
      folderKey: conversion.item.folderId ?? ORDER_UNFILED_KEY,
      sortIndex: typeof testinyCase.sort_index === 'number' && Number.isFinite(testinyCase.sort_index) ? testinyCase.sort_index : 0,
    })
  }

  // WI-176 (D1): a case the project already holds keeps its key (sending `TC-<id>` to one with another key is
  // CASE_REF_MISMATCH); a new case whose `TC-<id>` another case holds gets the project's next key, with a warning.
  // Either way, a key other than `TC-<id>` keeps the Testiny ID in the "Testiny ID" field.
  if (items.length > 0 && !preserveIds) {
    // WI-177 (D5): a new case gets the project's next key, a held one keeps its own; every one keeps its Testiny ID.
    for (const item of items) delete item.caseRef
    const fieldId = await testinyIdField(row, actorId, progress, refCtx)
    if (fieldId) for (const item of items) item.customFieldValues = { ...(item.customFieldValues ?? {}), [fieldId]: item.externalId }
  } else if (items.length > 0) {
    const refs = await readPageRefs(row.projectId, items)
    const needsId: ImportCaseItem[] = []
    for (const [i, item] of items.entries()) {
      const testinyRef = item.caseRef
      if (!newExternalIds.has(item.externalId)) {
        delete item.caseRef
        const current = refs.heldRef.get(item.externalId)
        if (current !== undefined && current !== testinyRef) needsId.push(item)
      } else if (testinyRef && refs.takenByOther.has(testinyRef)) {
        delete item.caseRef
        meta[i]!.refTaken = testinyRef
        needsId.push(item)
      }
    }
    const fieldId = needsId.length > 0 ? await testinyIdField(row, actorId, progress, refCtx) : null
    if (fieldId) for (const item of needsId) item.customFieldValues = { ...(item.customFieldValues ?? {}), [fieldId]: item.externalId }
    // The cases that keep `TC-<id>` go first, so the keys handed out after them are above every ID of the page.
    const order = items.map((_, i) => i).sort((a, b) => Number(items[b]!.caseRef !== undefined) - Number(items[a]!.caseRef !== undefined) || a - b)
    items = order.map((i) => items[i]!)
    meta = order.map((i) => meta[i]!)
  }

  // D8: dropdown options are the union of values seen, added before the cases that use them. BUG-570: a job a
  // project-limited key started adds none; a value not already in its field's list is left off the cases instead.
  const additions = ctxBase.fieldPlan.fields
    .filter((field) => field.testlaneFieldId && options.has(field.testlaneName))
    .map((field) => ({ fieldId: field.testlaneFieldId!, values: [...options.get(field.testlaneName)!] }))
  if (additions.length > 0) {
    if (addFieldOptions) await appendImportFieldOptions({ actorId, projectId: row.projectId, additions })
    else await dropUnlistedOptionValues({ projectId: row.projectId, additions, items, warn: warningAdder(progress) })
  }

  if (items.length > 0) {
    let warningRowsKept = progress.errors.filter((e) => isImportWarningMessage(e.message)).length
    const cut = testinyImportLimits.cutPageAfter
    if (cut !== undefined && cut < items.length) {
      testinyImportLimits.cutPageAfter = undefined
      await importCasesBulk({ actorId, projectId: row.projectId, items: items.slice(0, cut), exceptJobId: row.id })
      throw new Error(`The page was cut after ${cut} of its cases (spec knob).`)
    }
    const summary = await importCasesBulk({ actorId, projectId: row.projectId, items, exceptJobId: row.id })
    if (relink) {
      for (const result of summary.items) {
        const m = meta[result.index]
        if (result.status !== 'error') continue
        warningAdder(progress)({ row: 0, message: `Warning: IMAGE_NOT_IMPORTED: the case's images weren't linked: ${result.code ?? 'ERROR'}: ${result.message ?? 'Not written.'}`, title: m.title, externalId: m.externalId })
      }
      return { createdIds, order: caseOrder, deferredImages }
    }
    for (const result of summary.items) {
      const m = meta[result.index]
      if (result.status === 'error') {
        const added = addReportRow(progress, seen, { row: m.rowNo, message: `${result.code ?? 'ERROR'}: ${result.message ?? 'Not written.'}`, title: m.title, folder: m.folder, externalId: m.externalId })
        if (added) progress.errorCount += 1
        continue
      }
      if (result.id) caseOrder.push([m.folderKey, result.id, Number(m.externalId), m.sortIndex])
      if (m.warnings.includes('IMAGE_DEFERRED')) deferredImages.push(Number(m.externalId))
      // BUG-348: a new case of this page that comes back updated or existing was written by an attempt a crash cut short.
      const madeByThisImport = result.status !== 'created' && newExternalIds.has(m.externalId)
      if (result.status === 'created' || madeByThisImport) {
        progress.created += 1
        if (result.id) createdIds.push(result.id)
      } else if (result.status === 'updated') progress.updated += 1
      else progress.existing += 1
      const warnings = m.refTaken && result.caseRef ? [`CASE_REF_TAKEN:${m.refTaken}>${result.caseRef}`, ...m.warnings] : m.warnings
      // N-BUG-58: with images not stored, a case's images are counted for one summary row, not a row per case.
      if (!images && !relink && warnings.includes('IMAGE_NOT_IMPORTED')) progress.imagesLeftOut = (progress.imagesLeftOut ?? 0) + 1
      for (const warning of warnings) {
        // WI-185 task-02: the images phase stores and links these, and reports any it can't.
        if (warning === 'IMAGE_DEFERRED') continue
        if (!images && !relink && warning === 'IMAGE_NOT_IMPORTED') continue
        const message = `Warning: ${describeTestinyWarning(warning)}`
        if (seen.has(`${m.rowNo}\u0000${message}`)) continue
        progress.warningCount += 1
        if (warningRowsKept < WARNING_ROWS_KEPT) {
          warningRowsKept += 1
          addReportRow(progress, seen, { row: m.rowNo, message, title: m.title, folder: m.folder, externalId: m.externalId })
        } else {
          seen.add(`${m.rowNo}\u0000${message}`)
        }
      }
    }
  }
  if (!relink) progress.processed = rowNo
  return { createdIds, order: caseOrder, deferredImages }
}

/** WI-176: the `folderIdByPath` key, and the folder's external ID, of the "<project> (Testiny)" folder. */
function wrapFolderKey(payload: TestinyImportPayload): string {
  return `project:${payload.testinyProjectId}`
}

/** The numeric keys of `folderIdByPath` (Testiny folder IDs); other keys name folders the job made itself. */
function testinyFolderIdsOf(progress: TestinyImportProgress): number[] {
  return Object.keys(progress.folderIdByPath).filter((k) => /^\d+$/.test(k)).map(Number)
}

/** One page of the cases phase: the cases read, the chosen IDs Testiny didn't return, the keyset's new position. */
interface CasePage {
  cases: TestinyTestCase[]
  missingIds: number[]
  lastId: number
  /** Whether a page may follow this one. */
  more: boolean
  /** Testiny's count of the whole project, on a whole-project import's first page. */
  total?: number
}

/** D13: a whole project's cases, keyset after `afterId`. */
async function* projectCasePages(client: TestinyClient, payload: TestinyImportPayload, afterId: number, pageSize: number): AsyncGenerator<CasePage> {
  const filter: Record<string, unknown> = { project_id: payload.testinyProjectId }
  if (afterId > 0) filter.id = { op: 'gt', value: afterId }
  for await (const page of client.findAll<TestinyTestCase>('testcase', { filter, omitLargeValues: false }, { pageSize })) {
    const cases = page.items.filter((c) => typeof c?.id === 'number')
    yield {
      cases,
      missingIds: [],
      lastId: Math.max(afterId, ...cases.map((c) => c.id as number)),
      // A full page may have more after it; a short one is the last.
      more: page.items.length >= pageSize,
      total: afterId === 0 && page.offset === 0 && typeof page.totalCount === 'number' ? page.totalCount : undefined,
    }
  }
}

/**
 * WI-175 (D4): a selected import's cases, a page of the chosen IDs at a time in ascending order, each read with
 * `id in` that page's IDs, so D13's keyset resume holds. The keyset moves past every ID asked for, read or not.
 */
async function* selectedCasePages(
  client: TestinyClient,
  payload: TestinyImportPayload,
  sortedIds: number[],
  afterId: number,
  pageSize: number,
): AsyncGenerator<CasePage> {
  let after = afterId
  for (;;) {
    const ids = nextSelectedIds(sortedIds, after, pageSize)
    if (ids.length === 0) return
    const cases: TestinyTestCase[] = []
    const filter = { project_id: payload.testinyProjectId, id: { op: 'in', value: ids } }
    for await (const page of client.findAll<TestinyTestCase>('testcase', { filter, omitLargeValues: false }, { pageSize })) {
      cases.push(...page.items.filter((c) => typeof c?.id === 'number'))
    }
    const read = new Set(cases.map((c) => c.id as number))
    after = ids[ids.length - 1]!
    yield { cases, missingIds: ids.filter((id) => !read.has(id)), lastId: after, more: nextSelectedIds(sortedIds, after, 1).length > 0 }
  }
}

/** WI-175: a case chosen by ID that Testiny didn't return is a report row (counted once, as a re-sent page's rows are). */
function reportMissingCases(progress: TestinyImportProgress, missingIds: number[]): void {
  if (missingIds.length === 0) return
  const seen = new Set(progress.errors.map((e) => `${e.row}\u0000${e.message}`))
  for (const id of missingIds) {
    progress.processed += 1
    const row = { row: progress.processed, message: `Testiny case ${id} wasn't found in this Testiny project, or this API key can't read it.`, externalId: String(id) }
    if (addReportRow(progress, seen, row)) progress.errorCount += 1
  }
}

/**
 * BUG-364: thrown by the client's wait hook when the server is stopping: the slice ends at that wait. Not a
 * `TestinyError`, so neither `readTestinyUsers` nor the fields phase swallows it.
 */
class SliceStop extends Error {
  constructor() {
    super('The server is stopping; the slice ends at this wait.')
    this.name = 'SliceStop'
  }
}

/**
 * One slice of a Testiny import (dispatchJob). Returns `continueLater` when the slice's budget is spent. `beat` renews
 * the drain's leases; the client calls it before every wait for Testiny (BUG-364).
 */
export async function runTestinyImportJob(
  row: BulkJob,
  lastBeat: { at: number },
  beat: () => Promise<void>,
): Promise<TestinyImportProgress & { continueLater?: true }> {
  const payload = row.payload as unknown as TestinyImportPayload
  const actorId = row.actorId
  if (!actorId) throw new TerminalJobError('The import has no user to act as.')
  const started = Date.now()
  const apiKey = readKey(payload)
  let origin: string
  try {
    origin = normaliseTestinyAddress(payload.address)
  } catch (err) {
    throw new TerminalJobError(err instanceof Error ? err.message : 'The Testiny address is no longer allowed.')
  }
  const progress = await claimProgress(row, payload)
  const client = createTestinyClient({
    origin,
    apiKey,
    ...testinyImportLimits.clientDeps,
    // BUG-373: account/me is read once per import (for the page size), not once per slice.
    pageSize: progress.pageSize,
    // BUG-364: a run of 429s waits up to 20 minutes inside one request, longer than the 10-minute lease: renew it
    // before every wait. A stopping server (a deploy) ends the slice at the wait instead of being killed in it.
    onWait: async () => {
      if (isBulkJobStopping()) throw new SliceStop()
      await beat()
    },
  })

  try {
    // Kept with the next progress save; a refusal here ends the job like any other read.
    progress.pageSize ??= await client.pageSize()
    if (progress.phase === 'fields') {
      await runFieldsPhase({ client, payload, projectId: row.projectId, actorId, progress })
      delete progress.outageSince
      progress.phase = 'folders'
      progress.message = 'Creating folders…'
      await saveProgress(row.id, progress, lastBeat)
    }
    if (progress.phase === 'folders') {
      await runFoldersPhase({ client, payload, row, actorId, progress, lastBeat })
      delete progress.outageSince
      progress.phase = 'mapping'
      await saveProgress(row.id, progress, lastBeat)
    }
    if (progress.phase === 'done') return progress

    // WI-186: the slice's budget, shared by the cases and every phase after them.
    let sliceCases = 0
    const spend = (cases: number) => {
      sliceCases += cases
      return sliceCases >= testinyImportLimits.sliceCases || Date.now() - started >= testinyImportLimits.sliceMs || isBulkJobStopping()
    }
    // Testiny's users, matched to Testlane's by email: read once per slice, by the cases or the first phase after them.
    let userMap: Map<number, TestinyUserRef> | undefined
    // WI-186 task-04 (review fix): the Testiny users a page references who aren't in the org are made as they are met.
    let createUsers: ((ids: Array<number | null | undefined>) => Promise<number>) | undefined
    const loadUsers = async () => {
      if (!userMap) {
        const orgId = await orgOfProject(row.projectId)
        userMap = await testinyUserMap(client, orgId)
        createUsers = testinyUserCreator({
          actorId,
          orgId,
          users: userMap,
          // BUG-469: a job queued before this change has no key and keeps making users, as it would have.
          createUsers: payload.options?.createUsers !== false,
          warn: (message) => warningAdder(progress)({ row: 0, message }),
        })
      }
      return userMap
    }
    const ensureUsers = async (ids: Array<number | null | undefined>) => {
      await loadUsers()
      progress.usersCreated += await createUsers!(ids)
    }

    if (!AFTER_CASES.includes(progress.phase)) {
      // Each slice rebuilds what isn't kept in progress (the browser polls it): the users and the field plan with its
      // Testlane IDs. The case → folder map is read from Testiny once per import and kept in the job's chunk rows (WI-148).
      progress.phase = 'mapping'
      // Numeric order fixes each folder's chunk row; the folder set is fixed once the folders phase is done. A selected
      // import reads whole only the chosen folders and their subfolders (WI-175, D4), not the ancestors on their path.
      const selection = payload.selection
      const testinyFolderIds = selection ? [...(progress.mapFolderIds ?? [])] : testinyFolderIdsOf(progress).sort((a, b) => a - b)
      const known = await loadCaseFolderMap(row.id)
      const reading = testinyFolderIds.some((id) => !known.read.has(id))
      // BUG-347: during an outage the progress line keeps saying so until the import gets past it.
      if (reading && !progress.outageSince) progress.message = 'Reading which folder each case is in…'
      await saveProgress(row.id, progress, lastBeat)
      if (reading) {
        const complete = await readCaseFolderMap(client, payload, row.id, testinyFolderIds, known, async () => {
          // BUG-347: a mapping page came back, so an outage this phase met is over.
          if (progress.outageSince) {
            delete progress.outageSince
            progress.message = 'Reading which folder each case is in…'
            await saveProgress(row.id, progress, lastBeat)
          }
          // BUG-339: the server is stopping. A large project's map takes many pages, so give the job back here rather
          // than run past the 30 s ECS allows; the folders read so far are kept, and the next slice reads the rest
          // (phase stays 'mapping').
          if (isBulkJobStopping()) return 'stop'
          if (Date.now() - lastBeat.at > 15_000) await saveProgress(row.id, progress, lastBeat)
        })
        if (!complete) return { ...progress, continueLater: true }
      }
      const caseFolder = known.map
      const orgId = await orgOfProject(row.projectId)
      const refCtx: RefContext = { orgId }
      // WI-175: the cases chosen by ID, with the folders the folders phase read for them.
      if (selection && selection.caseIds.length > 0) {
        for (const [caseId, folderId] of (await loadChosenCaseFolders(row.id)).map) caseFolder.set(caseId, folderId)
      }
      // D4, D6: a selected import's cases, ascending (the keyset the cases phase pages), and its total.
      const selectedIds = selection ? [...new Set([...known.map.keys(), ...selection.caseIds])].sort((a, b) => a - b) : undefined
      if (selectedIds) progress.total = selectedIds.length
      const caseUsers = await loadUsers()
      const fieldPlan = await readyFieldPlan((await chosenFieldPlan(client, payload, row.projectId, orgId)).plan, row.projectId)
      const folderIds = Object.values(progress.folderIdByPath)
      const folderRows = folderIds.length
        ? await db.select({ id: folders.id, name: folders.name }).from(folders).where(and(eq(folders.projectId, row.projectId), inArray(folders.id, folderIds)))
        : []
      const ctxBase = {
        folderIdByTestinyId: new Map(testinyFolderIdsOf(progress).map((id) => [id, progress.folderIdByPath[String(id)]!])),
        testinyFolderIdByCaseId: caseFolder,
        users: caseUsers,
        fieldPlan,
      }

      delete progress.outageSince
      progress.phase = 'cases'
      progress.message = 'Importing test cases…'
      const pageSize = await client.pageSize()
      // D13: keyset paging after the last committed page, so a resumed slice never re-reads committed pages.
      const pages = selectedIds
        ? selectedCasePages(client, payload, selectedIds, progress.lastDoneId, pageSize)
        : projectCasePages(client, payload, progress.lastDoneId, pageSize)
      for await (const page of pages) {
        if (page.total !== undefined) progress.total = page.total
        const cases = page.cases
        if (cases.length === 0 && page.missingIds.length === 0) break
        // BUG-348: note the page's new cases before it is sent, unless this is the page a crash cut short (keep that note).
        let pending = progress.pendingPage
        if (pending?.afterId !== progress.lastDoneId) {
          pending = { afterId: progress.lastDoneId, newExternalIds: cases.length > 0 ? await newCasesOf(row.projectId, cases) : [] }
          progress.pendingPage = pending
          await saveProgress(row.id, progress, lastBeat)
        }
        const newExternalIds = new Set(pending.newExternalIds)
        // The page's owners and authors who aren't in the org yet, made before the page is converted (task-04).
        await ensureUsers(cases.flatMap((c) => [c.owner_user_id, c.created_by]))
        const { createdIds, order, deferredImages } = await importPage({ page: cases, row, actorId, progress, ctxBase, folderNames: new Map(folderRows.map((f) => [f.id, f.name])), newExternalIds, refCtx, preserveIds: payload.options?.preserveIds !== false, images: importsImages(payload), addFieldOptions: payload.options?.addFieldOptions !== false })
        reportMissingCases(progress, page.missingIds)
        // BUG-346: the page's created ids in one statement, before the save that moves `lastDoneId` past the page.
        await recordImportCreatedCases(db, row.id, createdIds)
        // WI-186 task-03: the page's order row; a page re-sent after a crash overwrites its own row (same number).
        await recordCaseOrderPage(row.id, progress.orderPages, order)
        // WI-185 task-02 (D3): the page's cases with an image still to store, for the images phase.
        await recordCaseImagesPage(row.id, progress.orderPages, deferredImages)
        progress.orderPages += 1
        progress.lastDoneId = Math.max(progress.lastDoneId, page.lastId)
        delete progress.pendingPage
        delete progress.outageSince
        progress.message = `Importing test cases… ${progress.processed} of ${progress.total}`
        await saveProgress(row.id, progress, lastBeat)
        // BUG-339: a stopping server ends the slice after this committed page; the next process resumes after it (D13).
        const spent = spend(cases.length)
        if (spent && page.more) return { ...progress, continueLater: true }
      }
      // Every case is written: the phases after them (WI-186).
      delete progress.outageSince
      // N-BUG-58: one row for the images left out, written even past the per-case row cap.
      if (progress.imagesLeftOut) {
        const message = testinyImagesLeftOutMessage(progress.imagesLeftOut, importIncludes(payload, 'attachments') ? 'storage' : 'attachments')
        if (addReportRow(progress, new Set(progress.errors.map((e) => `${e.row}\u0000${e.message}`)), { row: 0, message })) progress.warningCount += 1
      }
      progress.phase = 'workItems'
      progress.message = 'Linking requirements and defects…'
      await saveProgress(row.id, progress, lastBeat)
    }

    const users = await loadUsers()
    let selectedSet: Set<number> | undefined
    const phaseCtx: TestinyPhaseContext = {
      client,
      row,
      actorId,
      progress,
      users,
      save: async () => {
        delete progress.outageSince
        await saveProgress(row.id, progress, lastBeat)
      },
      warn: warningAdder(progress),
      recordCreated: (kind, id) => recordImportCreatedEntities(db, row.id, kind, [id]),
      ensureUsers,
      spend,
      selectedCaseIds: async () => {
        if (!payload.selection) return null
        selectedSet ??= new Set([...(await loadCaseFolderMap(row.id)).map.keys(), ...payload.selection.caseIds])
        return selectedSet
      },
    }
    if (progress.phase === 'workItems') {
      // WI-177 (D7; Riley's ask, 2026-11-13): `include.links: false` skips the links.
      if (importIncludes(payload, 'links') && (await runWorkItemsPhase(phaseCtx, payload.testinyProjectId)) === 'yield') {
        await phaseCtx.save()
        return { ...progress, continueLater: true }
      }
      progress.phase = 'comments'
      progress.message = 'Importing case comments…'
      await phaseCtx.save()
    }
    if (progress.phase === 'comments') {
      // WI-177 (D7; Riley's ask, 2026-11-13): `include.comments: false` writes no comment, and so makes no user for a
      // comment author.
      if (importIncludes(payload, 'comments') && (await runCommentsPhase(phaseCtx, payload.testinyProjectId)) === 'yield') {
        await phaseCtx.save()
        return { ...progress, continueLater: true }
      }
      progress.phase = 'attachments'
      progress.message = 'Importing attachments…'
      await phaseCtx.save()
    }
    if (progress.phase === 'attachments') {
      // WI-185 (D1); WI-177 (D7; Riley's ask, 2026-11-13): `include.attachments: false` brings no file.
      if (importIncludes(payload, 'attachments') && (await runAttachmentsPhase(phaseCtx, payload.testinyProjectId)) === 'yield') {
        await phaseCtx.save()
        return { ...progress, continueLater: true }
      }
      progress.phase = 'images'
      progress.message = 'Linking images…'
      await phaseCtx.save()
    }
    if (progress.phase === 'images') {
      // WI-185 task-02 (D3): the cases with an image still to store, once their files are in; left out with attachments.
      let caseCtx: Awaited<ReturnType<typeof caseContextAfterCases>> | undefined
      const resend = async (cases: TestinyTestCase[]) => {
        caseCtx ??= await caseContextAfterCases({ client, payload, row, progress, users })
        await importPage({
          page: cases,
          row,
          actorId,
          progress,
          ...caseCtx,
          newExternalIds: new Set(),
          preserveIds: payload.options?.preserveIds !== false,
          images: true,
          addFieldOptions: payload.options?.addFieldOptions !== false,
          relink: true,
        })
      }
      if (importsImages(payload) && (await runImagesPhase(phaseCtx, payload.testinyProjectId, resend)) === 'yield') {
        await phaseCtx.save()
        return { ...progress, continueLater: true }
      }
      progress.phase = 'order'
      progress.message = "Putting cases in Testiny's order…"
      await phaseCtx.save()
    }
    if (progress.phase === 'order') {
      if ((await runOrderPhase(phaseCtx)) === 'yield') {
        await phaseCtx.save()
        return { ...progress, continueLater: true }
      }
      // WI-187: the plans list the imported cases, so they come after the cases' own phases.
      progress.phase = 'plans'
      progress.message = 'Importing test plans…'
      await phaseCtx.save()
    }
    if (progress.phase === 'plans') {
      // WI-177 (D7; Riley's ask, 2026-11-13): `include.plans: false` skips the plans.
      if (importIncludes(payload, 'plans') && (await runPlansPhase(phaseCtx, payload.testinyProjectId)) === 'yield') {
        await phaseCtx.save()
        return { ...progress, continueLater: true }
      }
      progress.phase = 'milestones'
      progress.message = 'Importing milestones…'
      await phaseCtx.save()
    }
    if (progress.phase === 'milestones') {
      // WI-177 (D7; Riley's ask, 2026-11-13): `include.milestones: false` skips the milestones.
      if (importIncludes(payload, 'milestones') && (await runMilestonesPhase(phaseCtx, payload.testinyProjectId)) === 'yield') {
        await phaseCtx.save()
        return { ...progress, continueLater: true }
      }
      // WI-174: each created case's Testiny edit history, last, so every other phase's writes are in place first.
      progress.phase = 'history'
      progress.message = "Bringing each case's edit history from Testiny…"
      await phaseCtx.save()
    }
    if (progress.phase === 'history') {
      // WI-177 (D7) and WI-174 (D-F, Riley 2026-11-12: on by default): `include.history: false` skips it.
      const outcome = importIncludes(payload, 'history')
        ? await runHistoryPhase(phaseCtx, payload.testinyProjectId, { richText: progress.richText, describeWarning: describeTestinyWarning, warningRowsCap: WARNING_ROWS_KEPT })
        : 'done'
      if (outcome === 'yield') {
        await phaseCtx.save()
        return { ...progress, continueLater: true }
      }
    }
  } catch (err) {
    // BUG-364: the server is stopping and the slice was waiting for Testiny. Nothing is half-written (a wait comes
    // before an answer, never inside a page's writes): save and hand the job back, as BUG-339's stop does at a page.
    if (err instanceof SliceStop) {
      await saveProgress(row.id, progress, lastBeat)
      return { ...progress, continueLater: true }
    }
    // WI-185 (D3): file storage failing a file's PUT three times waits like a Testiny outage, on the same budget.
    if (err instanceof TestinyStorageUnavailableError) {
      const since = progress.outageSince ?? Date.now()
      if (Date.now() - since >= testinyImportLimits.outageBudgetMs) {
        throw new TerminalJobError(
          `File storage has not answered for ${describeOutageBudget(testinyImportLimits.outageBudgetMs)}. Start the import again when it is back.`,
        )
      }
      progress.outageSince = since
      progress.message = `File storage isn't answering (since ${utcTime(since)}); the import carries on when it does.`
      await saveProgress(row.id, progress, lastBeat)
      return { ...progress, continueLater: true }
    }
    // BUG-347: Testiny not answering (after the client's own retries) hands the slice back without spending an attempt,
    // so passing outages never add up to the drain's three; only 30 minutes without an answer ends the import.
    if (err instanceof TestinyError && (err.code === 'TESTINY_UNAVAILABLE' || err.code === 'TESTINY_RATE_LIMITED')) {
      const since = progress.outageSince ?? Date.now()
      if (Date.now() - since >= testinyImportLimits.outageBudgetMs) {
        throw new TerminalJobError(
          `Testiny at ${origin} has not answered for ${describeOutageBudget(testinyImportLimits.outageBudgetMs)}. Start the import again when it is back.`,
        )
      }
      progress.outageSince = since
      // A 429 that outlasted the client's 20 waits is Testiny limiting requests, not Testiny gone.
      progress.message =
        err.code === 'TESTINY_RATE_LIMITED'
          ? `Testiny is limiting requests (since ${utcTime(since)}); the import carries on as soon as it can.`
          : `Testiny isn't answering (since ${utcTime(since)}); the import carries on when it does.`
      // The drain never writes the claimed row's progress for a yield: save what this slice did (folders included).
      await saveProgress(row.id, progress, lastBeat)
      return { ...progress, continueLater: true }
    }
    if (err instanceof TestinyError && err.code === 'TESTINY_AUTH_FAILED') throw new TerminalJobError(TESTINY_KEY_REFUSED_MESSAGE)
    // BUG-386: a block rarely clears on its own (not BUG-347's outage wait); BUG-388: a record the key can't read.
    if (err instanceof TestinyError && err.code === 'TESTINY_ACCESS_BLOCKED') {
      throw new TerminalJobError(TESTINY_ACCESS_BLOCKED_JOB_MESSAGE(err.upstreamStatus))
    }
    if (err instanceof TestinyError && err.code === 'TESTINY_READ_DENIED') throw new TerminalJobError(testinyReadDeniedJobMessage(err.message))
    // N-BUG-46: any other refusal (a 400 on a case page) names the phase and how far the import got, so the job's
    // row says where it stopped. Same code and status, so the drain's three attempts (and resume) are unchanged.
    if (err instanceof TestinyError) throw withImportPosition(err, progress)
    throw err
  }

  // BUG-462: a job running across the WI-186 deploy says which of its cases missed the phases after them.
  if (progress.pagesBeforeUpdate) warningAdder(progress)({ row: 0, message: TESTINY_PAGES_BEFORE_UPDATE_WARNING })
  progress.phase = 'done'
  const settingNote = progress.richText === 'basic' ? ' Formatting was imported with the basic rich-text setting.' : ''
  const versions = progress.historyVersions ?? 0
  const historyNote = importIncludes(payload, 'history')
    ? ` ${versions.toLocaleString('en-US')} earlier ${versions === 1 ? 'version' : 'versions'} came from Testiny's edit history.`
    : ''
  progress.message =
    (progress.errorCount > 0 ? 'Import finished — some cases need attention.' : 'Import complete.') + settingNote + historyNote
  await saveProgress(row.id, progress, lastBeat)
  // A re-run updates rather than creates: written cases, not created ones, decide whether it failed. Warning rows
  // alone end "Completed with warnings"; Partial is for failed cases (Riley, decision 1, 2026-11-02).
  const written = progress.created + progress.updated + progress.existing
  await recordImportReportSafe({
    importSessionId: payload.importId,
    projectId: row.projectId,
    actorId: row.actorId,
    jobId: row.id,
    createdCount: progress.created,
    // BUG-349: the job's own totals, so Import history tells warnings and updated cases from failures.
    warningCount: progress.warningCount,
    updatedCount: progress.updated,
    errors: progress.errors,
    folderCount: progress.createdFolderIds.length,
    sourceRowCount: progress.total,
    outcome: testinyImportOutcome(progress.errorCount, progress.warningCount, written),
  })
  logger.info('[testiny-import] finished', {
    jobId: row.id,
    projectId: row.projectId,
    created: progress.created,
    updated: progress.updated,
    existing: progress.existing,
    errors: progress.errorCount,
    warnings: progress.warningCount,
    historyVersions: progress.historyVersions ?? 0,
  })
  return progress
}

/** Errors decide Partial or Failed; warnings alone are Completed with warnings; neither is Success. */
export function testinyImportOutcome(errorCount: number, warningCount: number, written: number): ImportReportOutcome {
  if (errorCount > 0) return written > 0 ? 'partial' : 'failed'
  return warningCount > 0 ? 'completed_with_warnings' : 'success'
}

export function isTestinyImportPayload(payload: unknown): payload is TestinyImportPayload {
  return Boolean(payload && typeof payload === 'object' && (payload as { source?: unknown }).source === 'testiny')
}

/** D1: removes the key's ciphertext from these jobs' payloads (success, failed for good, or swept). Never throws. */
export async function wipeTestinyKeyOf(jobIds: string[]): Promise<void> {
  if (jobIds.length === 0) return
  try {
    await db.execute(sql`
      UPDATE bulk_jobs
         SET payload = JSON_REMOVE(payload, '$.apiKeyCiphertext')
       WHERE job_type = 'import_run'
         AND JSON_EXTRACT(payload, '$.apiKeyCiphertext') IS NOT NULL
         AND ${inArray(bulkJobs.id, jobIds)}
    `)
  } catch (err) {
    logger.error('[testiny-import] could not wipe the API key of a finished job', {
      jobIds,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

/** A Testiny import that failed for good: its Import history entry from the progress it wrote. Never throws. */
export async function recordFailedTestinyImportReport(jobId: string): Promise<void> {
  try {
    const [job] = await db.select().from(bulkJobs).where(eq(bulkJobs.id, jobId)).limit(1)
    if (!job || !isTestinyImportPayload(job.payload)) return
    const progress = readProgress(job, job.payload)
    await recordImportReportSafe({
      importSessionId: job.payload.importId,
      projectId: job.projectId,
      actorId: job.actorId,
      jobId: job.id,
      outcome: 'failed',
      createdCount: progress.created,
      warningCount: progress.warningCount,
      updatedCount: progress.updated,
      errors: progress.errors,
      folderCount: progress.createdFolderIds.length,
      sourceRowCount: progress.total,
    })
  } catch (err) {
    logger.error('[testiny-import] could not record the failed import report', {
      jobId,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}
