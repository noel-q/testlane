/**
 * Starting a Testiny import (WI-141, task-03): checks, then one `import_run` job with `source: 'testiny'` (D5) and
 * its audit row, in one transaction. Kept apart from TestinyImportService (the runner, which BulkJobService
 * dispatches to) because this one enqueues through BulkJobService.
 */

import { and, eq, isNull, ne, or } from 'drizzle-orm'
import { auditLog, folders, testCases } from '../schema'
import { db } from '../src/index'
import { logger } from '../src/logger'
import { assertNoOtherActiveImport } from '../src/bulk-jobs/job-guard'
import { encryptSecret } from '../src/mail/settings-crypto'
import { assertPermission } from '../src/rbac/assert-min-role'
import { normaliseTestinyAddress } from '../src/testiny/allowlist'
import { createTestinyClient, type TestinyClientOptions } from '../src/testiny/client'
import { assertTestinySignedIn } from '../src/testiny/connect'
import { TESTINY_RICH_TEXT_DEFAULT } from '../src/testiny/document-to-markdown'
import { TestinyError } from '../src/testiny/errors'
import { testinyFieldChoicesProblem, type TestinyImportOptions } from '../src/testiny/field-plan'
import { normaliseTestinySelection, type TestinySelection } from '../src/testiny/selection'
import type { TestinyAccountMe, TestinyProject } from '../src/testiny/types'
import { createId } from '../src/utils/id'
import { recordAudit } from './AuditService'
import { enqueueBulkJob } from './BulkJobService'
import { defaultTestinyFieldChoice, orgIdOfProject, testinyFieldPlanFor } from './TestinyFieldPlanService'
import { testinyEncryptionKey, type TestinyImportPayload, type TestinyJobOptions } from './TestinyImportService'

/**
 * WI-176 (task-03 D3): whether the project holds a case an earlier Testiny import didn't make (archived and Recycle Bin
 * cases count). The dialog ticks "Inside a new folder" by default when it does. BUG-470: the caller's create access to
 * the project is checked first.
 */
export async function projectHoldsOtherCases(actorId: string, projectId: string): Promise<boolean> {
  await assertPermission(actorId, projectId, 'testCases', 'create')
  const [other] = await db
    .select({ id: testCases.id })
    .from(testCases)
    .where(and(eq(testCases.projectId, projectId), or(isNull(testCases.externalSource), ne(testCases.externalSource, 'testiny'))))
    .limit(1)
  return Boolean(other)
}

/** BUG-430: the 409's words. */
export const testinySourceMismatchMessage = (host: string) =>
  `This project holds a Testiny import from ${host}. Import from that Testiny, or into another project.`

/** BUG-430: Testiny's organisation id from `account/me`, as a string; null when Testiny doesn't send one. */
export function testinyTenantIdOf(tenant: TestinyAccountMe['tenant']): string | null {
  if (!tenant || typeof tenant !== 'object') return null
  const id = tenant.id
  return typeof id === 'number' || (typeof id === 'string' && id.trim() !== '') ? String(id).trim() : null
}

/**
 * BUG-430 (D4): one Testiny source per project. Refused when an earlier in-app import of the project came from another
 * host, or from the same host with another tenant id (a missing tenant on either side compares the host only).
 * Projects whose Testiny cases came only from Tom's tool have no such row: allowed.
 */
export async function assertTestinySource(projectId: string, host: string, tenantId: string | null): Promise<void> {
  const earlier = await db
    .select({ metadata: auditLog.metadata })
    .from(auditLog)
    .where(and(eq(auditLog.projectId, projectId), eq(auditLog.action, 'import.testiny_started')))
  for (const { metadata } of earlier) {
    const m = (metadata ?? {}) as { testinyHost?: unknown; testinyTenantId?: unknown }
    if (typeof m.testinyHost !== 'string') continue
    const otherTenant = typeof m.testinyTenantId === 'string' || typeof m.testinyTenantId === 'number' ? String(m.testinyTenantId) : null
    const sameHost = m.testinyHost.toLowerCase() === host.toLowerCase()
    if (!sameHost || (tenantId !== null && otherTenant !== null && tenantId !== otherTenant)) {
      throw new TestinyError('TESTINY_SOURCE_MISMATCH', testinySourceMismatchMessage(m.testinyHost))
    }
  }
}

/** WI-176 (D2): the folder an import goes under is a live folder of the project. */
async function assertTargetFolder(projectId: string, folderId: string): Promise<void> {
  const [folder] = await db
    .select({ id: folders.id })
    .from(folders)
    .where(and(eq(folders.id, folderId), eq(folders.projectId, projectId), isNull(folders.recycledAt)))
    .limit(1)
  if (!folder) throw new TestinyError('FOLDER_NOT_FOUND', 'The folder to import into is not in this project, or is in the Recycle Bin.')
}

export interface StartTestinyImportInput {
  actorId: string
  projectId: string
  address: string
  apiKey: string
  testinyProjectId: number
  /** WI-175: chosen Testiny folders (with their subfolders) and/or case IDs; absent = the whole project. */
  selection?: TestinySelection
  /** WI-176: the Testlane folder the imported tree goes under; null or absent = the project root. */
  targetFolderId?: string | null
  /** WI-176: put the tree inside a new folder "<Testiny project> (Testiny)" under the target. */
  wrapInFolder?: boolean
  /** WI-177 (D1): keep IDs, create fields, rich text and field mapping; absent = the defaults. */
  options?: TestinyImportOptions
  /** BUG-469: false for a job started by a project-limited API key (set by the route, never read from the body); absent = true. */
  createUsers?: boolean
  /** BUG-570: false for a job started by a project-limited API key (set by the route, never read from the body); absent = true. */
  addFieldOptions?: boolean
}

/**
 * WI-177 (D1): the options a job keeps; undefined when they are all the defaults (the payload stays as before). BUG-469:
 * a `false` user switch adds `createUsers: false` (and is never all-defaults); true or absent adds nothing. BUG-570: the
 * same for `addFieldOptions`.
 */
function jobOptionsOf(
  options: TestinyImportOptions | undefined,
  createUsers?: boolean,
  addFieldOptions?: boolean,
): TestinyJobOptions | undefined {
  const mapping = options?.fieldMapping && Object.keys(options.fieldMapping).length > 0 ? options.fieldMapping : undefined
  // D7: the parts named in the start, as sent; a missing one keeps its default when a phase asks (`importIncludes`).
  const include = options?.include ? Object.fromEntries(Object.entries(options.include).filter(([, on]) => typeof on === 'boolean')) : {}
  const preserveIds = options?.preserveIds !== false
  const createFields = options?.createFields !== false
  const noUsers = createUsers === false
  const noOptions = addFieldOptions === false
  if (preserveIds && createFields && !mapping && Object.keys(include).length === 0 && !noUsers && !noOptions) return undefined
  return {
    preserveIds,
    createFields,
    ...(mapping ? { fieldMapping: mapping } : {}),
    ...(Object.keys(include).length > 0 ? { include } : {}),
    ...(noUsers ? { createUsers: false as const } : {}),
    ...(noOptions ? { addFieldOptions: false as const } : {}),
  }
}

/** The route has checked the session and the import permission; this checks the rest and queues the job. */
export async function startTestinyImport(
  input: StartTestinyImportInput,
  deps: Pick<TestinyClientOptions, 'fetchFn' | 'sleep' | 'logger'> = {},
): Promise<{ jobId: string; importId: string }> {
  const origin = normaliseTestinyAddress(input.address)
  const key = testinyEncryptionKey()
  if (!key) {
    throw new TestinyError('TESTINY_ENCRYPTION_KEY_INVALID', 'MAIL_SETTINGS_ENCRYPTION_KEY must be a base64-encoded 32-byte key to hold a Testiny API key.')
  }
  await assertPermission(input.actorId, input.projectId, 'testCases', 'create')
  // WI-176 (D3): any project may be the target; only one import at a time.
  await assertNoOtherActiveImport(input.projectId)
  if (input.targetFolderId) await assertTargetFolder(input.projectId, input.targetFolderId)

  // One account/me, and the project read, confirm the key sees that project (task-03; the rider's single me()).
  const client = createTestinyClient({ origin, apiKey: input.apiKey, ...deps })
  const me = await client.me()
  assertTestinySignedIn(me, { origin, logger: deps.logger })
  const testinyHost = new URL(origin).host
  const testinyTenantId = testinyTenantIdOf(me.tenant)
  await assertTestinySource(input.projectId, testinyHost, testinyTenantId)
  const found = await client.find<TestinyProject>('project', { filter: { id: input.testinyProjectId } })
  const project = (found?.data ?? []).find((p) => p?.id === input.testinyProjectId)
  if (!project) throw new TestinyError('TESTINY_PROJECT_NOT_FOUND', "This API key can't see that Testiny project.")
  // N-BUG-56: only a whole-project import is counted here. A selection's count is its case IDs, or unknown (0) while
  // it has folders, until the job reads them and sets the real total; the dialog shows no "of N" until then.
  const selection = normaliseTestinySelection(input.selection)
  let totalRows = 0
  if (!selection) {
    const counted = await client.find<unknown>('testcase', {
      filter: { project_id: input.testinyProjectId },
      idOnly: true,
      pagination: { limit: 1 },
      includeTotalCount: true,
    })
    totalRows = typeof counted?.meta?.totalCount === 'number' ? counted.meta.totalCount : 0
  } else if (selection.folderIds.length === 0) {
    totalRows = selection.caseIds.length
  }

  // WI-177 (D3): a field mapping is checked against the plan and the project's fields before anything is queued.
  const options = jobOptionsOf(input.options, input.createUsers, input.addFieldOptions)
  if (options?.fieldMapping) {
    const orgId = await orgIdOfProject(input.projectId)
    const { plan, candidates } = await testinyFieldPlanFor(client, input.testinyProjectId, input.projectId, orgId)
    const defaults = Object.fromEntries(plan.fields.map((field) => [field.source, defaultTestinyFieldChoice(field, candidates)]))
    const problem = testinyFieldChoicesProblem(plan, options.fieldMapping, candidates, defaults)
    if (problem) throw new TestinyError('FIELD_MAPPING_INVALID', problem)
  }

  const importId = createId()
  const payload: TestinyImportPayload = {
    source: 'testiny',
    importId,
    address: origin,
    apiKeyCiphertext: encryptSecret(input.apiKey, key),
    testinyProjectId: input.testinyProjectId,
    testinyProjectName: project.name ?? `Project ${input.testinyProjectId}`,
    totalRows,
    richText: input.options?.richText ?? TESTINY_RICH_TEXT_DEFAULT,
    ...(selection ? { selection } : {}),
    ...(input.targetFolderId ? { targetFolderId: input.targetFolderId } : {}),
    ...(input.wrapInFolder ? { wrapInFolder: true } : {}),
    ...(options ? { options } : {}),
  }
  const jobId = await db.transaction(async (tx) => {
    const job = await enqueueBulkJob(
      { projectId: input.projectId, actorId: input.actorId, jobType: 'import_run', ready: true, payload: payload as unknown as Record<string, unknown> },
      tx,
    )
    // The import's first audit row: under "Test cases" in the Audit Trail (entity type test_case, the import's ID).
    await recordAudit(
      {
        projectId: input.projectId,
        entityType: 'test_case',
        entityId: importId,
        action: 'import.testiny_started',
        actorId: input.actorId,
        metadata: {
          testinyHost,
          // BUG-430: the organisation, so a later import from another one is refused (null when Testiny sends none).
          testinyTenantId,
          testinyProjectId: input.testinyProjectId,
          testinyProjectName: payload.testinyProjectName,
          totalRows,
          richText: payload.richText,
          // WI-175 (D7): counts, not the lists.
          ...(selection ? { selection: { folderCount: selection.folderIds.length, caseIdCount: selection.caseIds.length } } : {}),
          // WI-177 (D6): the choices, not values.
          ...(options ? { options } : {}),
          jobId: job.id,
          importId,
        },
      },
      tx,
    )
    return job.id
  })
  logger.info('[testiny-import] queued', { projectId: input.projectId, jobId, testinyHost: new URL(origin).host, totalRows })
  return { jobId, importId }
}

