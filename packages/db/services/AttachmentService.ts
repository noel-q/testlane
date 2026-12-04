/**
 * AttachmentService — polymorphic file attachments (Task 12 / audit-sweep).
 *
 * Storage (WI-92, R3 attachments in S3): file bytes live in S3 (MinIO on a
 * laptop) under an opaque key minted at creation
 * (`org/{orgId}/project/{projectId}/attachment/{id}`, see attachment-keys.ts) and
 * stored in `s3_key`. Every write goes to S3; when S3 isn't configured, uploads
 * fail closed with ATTACHMENT_STORAGE_NOT_CONFIGURED. Rows from before the move
 * still carry `content_base64` with no `s3_key` and are read from the column
 * until the `attachments:to-s3` script has moved them.
 *
 * Limits: uploads buffered through the server (legacy base64, multipart form)
 * are capped at ATTACHMENT_FORM_MAX_BYTES (25 MiB); only pre-signed uploads
 * reach ATTACHMENT_MAX_BYTES (100 MiB).
 *
 * Soft-delete only — rows stay for audit/history; list/get filter is_deleted.
 * The object is deleted with the row's soft delete. Uploads and deletes write
 * `attachment.created` / `attachment.deleted` audit rows on the owner entity.
 */

import { and, asc, eq, type SQL } from 'drizzle-orm'
import {
  attachmentsMetadata,
  defects,
  projects,
  runCaseStepSnapshots,
  testCases,
  testRunCases,
  testRuns,
  type NewAttachmentMetadata,
} from '../schema'
import { db } from '../src/index'
import {
  assertImportWrite,
  assertUsersInActorOrg,
  importAuditMetadata,
  isDuplicateKeyOn,
  parseImportDate,
  readExternalRef,
  type ExistingFlag,
  type ExternalRef,
} from '../src/import/import-fields'
import { logger } from '../src/logger'
import { assertPermission } from '../src/rbac/assert-min-role'
import { attachmentObjectKey } from '../src/storage/attachment-keys'
import {
  abortMultipart,
  completeMultipart,
  configuredBucket,
  copyObject,
  createMultipart,
  deleteObject,
  getObject,
  headObject,
  isMissingError,
  isMissingOrForbiddenError,
  presignGet,
  presignPart,
  presignPut,
  putObject,
} from '../src/storage/s3-client'
import { cfg, formatLimitMb, isS3Configured } from '../src/storage/s3-config'
import { createId } from '../src/utils/id'
import { recordAudit } from './AuditService'
import { assertRunNotBuilding } from './RecycleBinService'

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]
type Client = typeof db | Tx

/** Pre-signed uploads at or below this size are one PUT; above it, multipart. */
export const PRESIGN_SINGLE_PUT_MAX_BYTES = 32 * 1024 * 1024
/** Part size of a pre-signed multipart upload. */
export const PRESIGN_PART_BYTES = 8 * 1024 * 1024

/** Content types the content route may serve inline. SVG is excluded (scripts): it has its own path below. */
export const INLINE_IMAGE_TYPES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/bmp',
])

/**
 * WI-158b (B6): videos the content route serves with their own type, inline with `?inline=1`, so the browser's
 * player streams them (S3's pre-signed GET answers Range requests). Kept apart from the images so image-only code
 * paths don't change. Never widen this to anything scriptable.
 */
export const INLINE_VIDEO_TYPES: ReadonlySet<string> = new Set(['video/mp4', 'video/webm'])

/** SVG: previewed only through an `<img>` (Riley, 2026-11-14), never served inline from S3's origin. */
export const SVG_CONTENT_TYPE = 'image/svg+xml'

/** The largest SVG the content route streams through Testlane for a preview; a bigger one downloads as before. */
export const SVG_PREVIEW_MAX_BYTES = 5 * 1024 * 1024

/** Entity types wired in Task 12 UI (+ reserved for future use). */
export type AttachmentEntityType =
  | 'test_case'
  | 'defect'
  | 'test_run_case'
  | 'run_execution_comment'
  | 'run_step_result'

const WRITABLE_ENTITY_TYPES = new Set<AttachmentEntityType>([
  'test_case',
  'defect',
  'run_step_result',
  'test_run_case',
])

/** Owners that belong to a run: writable only while the run is active (Decision 18). */
const RUN_OWNED_TYPES = new Set<AttachmentEntityType>(['run_step_result', 'test_run_case'])

/**
 * Import-only fields an upload may carry (WI-92 external IDs; WI-94 the original
 * uploader and upload time). Any of them present needs the import permission.
 */
export type AttachmentImportFields = {
  externalSource?: string
  externalId?: string
  uploadedAt?: string
  uploadedBy?: string
}

export interface AttachmentSummary {
  id: string
  projectId: string | null
  entityType: AttachmentEntityType
  entityId: string
  filename: string
  contentType: string
  sizeBytes: number
  uploadedBy: string | null
  uploadedAt: Date
  externalSource: string | null
  externalId: string | null
}

/** A create that found its row already there (an importer's re-send): the route answers 200, not 201. */
export type AttachmentCompletion = AttachmentSummary & ExistingFlag

export type PresignedUpload =
  | { uploadId: string; url: string; method: 'PUT'; headers: { 'Content-Type': string } }
  /** The external ID is already an attachment of this project: no URL, nothing to upload (200). */
  | { existing: true; attachment: AttachmentSummary }
  | {
      uploadId: string
      multipart: { s3UploadId: string; partSize: number; parts: Array<{ partNumber: number; url: string }> }
    }

export type AttachmentContent =
  | { kind: 's3'; url: string }
  | { kind: 'legacy'; bytes: Uint8Array; contentType: string; filename: string; inline: boolean }
  /**
   * An SVG asked for with `?inline=1`, for an `<img>` preview: the bytes through Testlane, which the route serves as
   * `image/svg+xml` under `Content-Security-Policy: sandbox` with nosniff and an attachment disposition, so opened
   * directly it downloads and its scripts never run. `<img>` never runs SVG scripts either way.
   */
  | { kind: 'svg'; bytes: Uint8Array; filename: string }

export type AttachmentServiceErrorCode =
  | 'PROJECT_NOT_FOUND'
  | 'ENTITY_NOT_FOUND'
  | 'ATTACHMENT_NOT_FOUND'
  | 'FILE_TOO_LARGE'
  | 'INVALID_INPUT'
  | 'CONTENT_MISSING'
  | 'ATTACHMENT_STORAGE_NOT_CONFIGURED'
  | 'UPLOAD_NOT_FOUND'
  | 'UPLOAD_OWNER_MISMATCH'
  | 'RUN_NOT_EXECUTABLE'

export class AttachmentServiceError extends Error {
  constructor(
    message: string,
    public readonly code: AttachmentServiceErrorCode,
  ) {
    super(message)
    this.name = 'AttachmentServiceError'
  }
}

const ATTACHMENT_SUMMARY_COLUMNS = {
  id: attachmentsMetadata.id,
  projectId: attachmentsMetadata.projectId,
  entityType: attachmentsMetadata.entityType,
  entityId: attachmentsMetadata.entityId,
  filename: attachmentsMetadata.filename,
  contentType: attachmentsMetadata.contentType,
  sizeBytes: attachmentsMetadata.sizeBytes,
  uploadedBy: attachmentsMetadata.uploadedBy,
  uploadedAt: attachmentsMetadata.uploadedAt,
  externalSource: attachmentsMetadata.externalSource,
  externalId: attachmentsMetadata.externalId,
} as const

type AttachmentSummaryRow = {
  id: string
  projectId: string | null
  entityType: string
  entityId: string
  filename: string
  contentType: string
  sizeBytes: number
  uploadedBy: string | null
  uploadedAt: Date
  externalSource: string | null
  externalId: string | null
}

function toSummary(row: AttachmentSummaryRow): AttachmentSummary {
  return {
    id: row.id,
    projectId: row.projectId,
    entityType: row.entityType as AttachmentEntityType,
    entityId: row.entityId,
    filename: row.filename,
    contentType: row.contentType,
    sizeBytes: row.sizeBytes,
    uploadedBy: row.uploadedBy,
    uploadedAt: row.uploadedAt,
    externalSource: row.externalSource,
    externalId: row.externalId,
  }
}

function storageNotConfigured(): AttachmentServiceError {
  return new AttachmentServiceError(
    'Attachment storage is not configured on this server.',
    'ATTACHMENT_STORAGE_NOT_CONFIGURED',
  )
}

function assertStorageConfigured(): void {
  if (!isS3Configured()) throw storageNotConfigured()
}

function tooLarge(sizeBytes: number, limit: number): AttachmentServiceError {
  return new AttachmentServiceError(
    `File is too large (${Math.ceil(sizeBytes / (1024 * 1024))} MB). Maximum is ${formatLimitMb(limit)}.`,
    'FILE_TOO_LARGE',
  )
}

async function assertProject(projectId: string, client: Client = db): Promise<{ orgId: string }> {
  const [p] = await client
    .select({ id: projects.id, orgId: projects.orgId })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1)
  if (!p) throw new AttachmentServiceError('Project not found.', 'PROJECT_NOT_FOUND')
  return { orgId: p.orgId }
}

function runNotExecutable(): AttachmentServiceError {
  return new AttachmentServiceError(
    'This run is sealed, archived or in the recycle bin; its attachments can no longer change.',
    'RUN_NOT_EXECUTABLE',
  )
}

/** Decision 18: a run takes attachment writes while it is active and not recycled, as the screen's `canMutate`. */
function runIsWritable(run: { status: string; recycledAt: Date | null }): boolean {
  return run.status === 'active' && run.recycledAt === null
}

/** The run that owns a run-step or run-case owner in this project; null when the owner isn't there. */
async function ownerRun(
  projectId: string,
  entityType: AttachmentEntityType,
  entityId: string,
): Promise<{ id: string; status: string; recycledAt: Date | null } | null> {
  if (entityType === 'run_step_result') {
    // entityId is the (immutable) step snapshot id, not the mutable run_step_results
    // row — the snapshot exists from run creation, before any result is ever recorded,
    // so evidence can attach before the step has a P/F/B/S. Matches the audit-log
    // convention for step_result.updated entries (see ExecutionService.updateStepResult).
    const [row] = await db
      .select({ id: testRuns.id, status: testRuns.status, recycledAt: testRuns.recycledAt })
      .from(runCaseStepSnapshots)
      .innerJoin(testRunCases, eq(testRunCases.id, runCaseStepSnapshots.testRunCaseId))
      .innerJoin(testRuns, eq(testRuns.id, testRunCases.testRunId))
      .where(and(eq(runCaseStepSnapshots.id, entityId), eq(testRuns.projectId, projectId)))
      .limit(1)
    return row ?? null
  }
  if (entityType === 'test_run_case') {
    // WI-96 (R7): attachments on a run case's result; entityId is test_run_cases.id.
    const [row] = await db
      .select({ id: testRuns.id, status: testRuns.status, recycledAt: testRuns.recycledAt })
      .from(testRunCases)
      .innerJoin(testRuns, eq(testRuns.id, testRunCases.testRunId))
      .where(and(eq(testRunCases.id, entityId), eq(testRuns.projectId, projectId)))
      .limit(1)
    return row ?? null
  }
  return null
}

/**
 * The owner exists in this project. With `forWrite`, a run-owned owner's run must also
 * be active (409 RUN_NOT_EXECUTABLE), checked in the same query.
 */
async function assertEntityInProject(
  projectId: string,
  entityType: AttachmentEntityType,
  entityId: string,
  options: { forWrite?: boolean } = {},
): Promise<void> {
  if (entityType === 'test_case') {
    const [row] = await db
      .select({ id: testCases.id })
      .from(testCases)
      .where(and(eq(testCases.id, entityId), eq(testCases.projectId, projectId)))
      .limit(1)
    if (!row) throw new AttachmentServiceError('Test case not found in this project.', 'ENTITY_NOT_FOUND')
    return
  }
  if (entityType === 'defect') {
    const [row] = await db
      .select({ id: defects.id })
      .from(defects)
      .where(and(eq(defects.id, entityId), eq(defects.projectId, projectId)))
      .limit(1)
    if (!row) throw new AttachmentServiceError('Defect not found in this project.', 'ENTITY_NOT_FOUND')
    return
  }
  if (RUN_OWNED_TYPES.has(entityType)) {
    const run = await ownerRun(projectId, entityType, entityId)
    if (!run) {
      const what = entityType === 'run_step_result' ? 'Step' : 'Run case'
      throw new AttachmentServiceError(`${what} not found in this project.`, 'ENTITY_NOT_FOUND')
    }
    // A run still being built answers RUN_BUILDING; one in the bin keeps RUN_NOT_EXECUTABLE (Riley, 2026-10-14).
    if (options.forWrite) await assertRunNotBuilding(run)
    if (options.forWrite && !runIsWritable(run)) throw runNotExecutable()
    return
  }
  // Other entity types are reserved for later wiring.
  throw new AttachmentServiceError(
    `Uploads for entity type "${entityType}" are not supported yet.`,
    'INVALID_INPUT',
  )
}

function stripDataUrlPrefix(raw: string): string {
  const trimmed = raw.trim()
  const match = /^data:[^;]+;base64,(.+)$/s.exec(trimmed)
  return match ? match[1]! : trimmed
}

function estimateDecodedBytes(base64: string): number {
  // Standard base64: 4 chars → 3 bytes; trailing '=' padding adjusts.
  const len = base64.length
  if (len === 0) return 0
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0
  return Math.floor((len * 3) / 4) - padding
}

type CreateTarget = {
  actorId: string
  projectId: string
  entityType: AttachmentEntityType
  entityId: string
  filename: string
  contentType: string
}

/** The checks every create path runs: project, `attachments.create`, owner type and owner in project. */
async function assertCanCreate(input: CreateTarget): Promise<{ orgId: string; name: string; mime: string }> {
  const { actorId, projectId, entityType, entityId } = input
  const { orgId } = await assertProject(projectId)
  await assertPermission(actorId, projectId, 'attachments', 'create')

  if (!WRITABLE_ENTITY_TYPES.has(entityType)) {
    throw new AttachmentServiceError(
      `Uploads for entity type "${entityType}" are not supported yet.`,
      'INVALID_INPUT',
    )
  }
  await assertEntityInProject(projectId, entityType, entityId, { forWrite: true })

  const name = input.filename.trim()
  if (!name) throw new AttachmentServiceError('Filename is required.', 'INVALID_INPUT')
  const mime = input.contentType.trim()
  if (!mime) throw new AttachmentServiceError('Content type is required.', 'INVALID_INPUT')
  return { orgId, name: name.slice(0, 500), mime: mime.slice(0, 255) }
}

type ResolvedImport = {
  ref: ExternalRef | null
  uploadedAt?: Date
  uploadedBy?: string
  /** The import-only fields sent, in a fixed order, for the audit marker. */
  supplied: string[]
}

/**
 * The import-only fields of a create: none → nothing to check. Any present needs
 * `import.write` (never a project role); the uploader must be a user of the
 * actor's org (deactivated is fine); the date is ISO 8601 with an offset.
 */
async function resolveImportFields(actorId: string, fields: AttachmentImportFields = {}): Promise<ResolvedImport> {
  const supplied = (['uploadedAt', 'uploadedBy', 'externalSource', 'externalId'] as const).filter(
    (key) => fields[key] !== undefined,
  )
  if (supplied.length === 0) return { ref: null, supplied: [] }
  await assertImportWrite(actorId)
  const ref = readExternalRef(fields)
  if (fields.uploadedBy !== undefined) await assertUsersInActorOrg(actorId, [fields.uploadedBy])
  const uploadedAt = fields.uploadedAt !== undefined ? parseImportDate(fields.uploadedAt, 'uploadedAt') : undefined
  return { ref, uploadedAt, uploadedBy: fields.uploadedBy, supplied: [...supplied] }
}

/** The project's live attachment with this external ID (a soft delete clears the pair). */
async function findByExternalRef(projectId: string, ref: ExternalRef): Promise<AttachmentSummary | null> {
  const [row] = await db
    .select(ATTACHMENT_SUMMARY_COLUMNS)
    .from(attachmentsMetadata)
    .where(
      and(
        eq(attachmentsMetadata.projectId, projectId),
        eq(attachmentsMetadata.externalSource, ref.externalSource),
        eq(attachmentsMetadata.externalId, ref.externalId),
      ),
    )
    .limit(1)
  return row ? toSummary(row) : null
}

/** The columns an import sets on insert: the external ID and the original uploader and time. */
function importColumns(actorId: string, resolved: ResolvedImport) {
  return {
    uploadedBy: resolved.uploadedBy ?? actorId,
    ...(resolved.uploadedAt ? { uploadedAt: resolved.uploadedAt } : {}),
    ...(resolved.ref ? resolved.ref : {}),
  }
}

/**
 * BUG-576: the owner's ref for an attachment's audit row (`caseRef`; `snapshotCaseRef` and `runRef`; `defectRef`),
 * read in the row's transaction and scoped to its project, so the row still names its owner after the owner is
 * purged. Empty when the owner isn't found or the read fails: a missing label never fails the write.
 * Exported for its spec.
 */
export async function ownerAuditRef(
  client: Client,
  projectId: string | null,
  entityType: string,
  entityId: string,
): Promise<Record<string, string>> {
  if (!projectId) return {}
  try {
    if (entityType === 'test_case') {
      const [row] = await client
        .select({ caseRef: testCases.caseRef })
        .from(testCases)
        .where(and(eq(testCases.id, entityId), eq(testCases.projectId, projectId)))
        .limit(1)
      return row ? { caseRef: row.caseRef } : {}
    }
    if (entityType === 'defect') {
      const [row] = await client
        .select({ defectRef: defects.defectRef })
        .from(defects)
        .where(and(eq(defects.id, entityId), eq(defects.projectId, projectId)))
        .limit(1)
      return row ? { defectRef: row.defectRef } : {}
    }
    if (entityType === 'test_run_case') {
      const [row] = await client
        .select({ snapshotCaseRef: testRunCases.snapshotCaseRef, runRef: testRuns.runRef })
        .from(testRunCases)
        .innerJoin(testRuns, eq(testRuns.id, testRunCases.testRunId))
        .where(and(eq(testRunCases.id, entityId), eq(testRuns.projectId, projectId)))
        .limit(1)
      return row ? { snapshotCaseRef: row.snapshotCaseRef, runRef: row.runRef } : {}
    }
    if (entityType === 'run_step_result') {
      // entityId is the step snapshot's id (see ownerRun).
      const [row] = await client
        .select({ snapshotCaseRef: testRunCases.snapshotCaseRef, runRef: testRuns.runRef })
        .from(runCaseStepSnapshots)
        .innerJoin(testRunCases, eq(testRunCases.id, runCaseStepSnapshots.testRunCaseId))
        .innerJoin(testRuns, eq(testRuns.id, testRunCases.testRunId))
        .where(and(eq(runCaseStepSnapshots.id, entityId), eq(testRuns.projectId, projectId)))
        .limit(1)
      return row ? { snapshotCaseRef: row.snapshotCaseRef, runRef: row.runRef } : {}
    }
  } catch (err) {
    logger.warn('attachment audit: owner ref lookup failed', { entityType, entityId, error: String(err) })
  }
  return {}
}

/** The audit row of an upload or delete: on the owner entity, never on the attachment itself. */
async function auditAttachment(
  action: 'attachment.created' | 'attachment.deleted',
  input: {
    orgId: string | null
    projectId: string | null
    entityType: string
    entityId: string
    actorId: string
    attachmentId: string
    filename: string
    sizeBytes: number
    duplicatedFrom?: string
    /** Set when import-only fields were used: the row's actor stays the request actor. */
    imported?: ResolvedImport
    /** On a delete: the external pair the soft delete cleared, kept in the trail. */
    clearedExternalRef?: { externalSource: string; externalId: string }
  },
  tx?: Tx,
): Promise<void> {
  const metadata = {
    attachmentId: input.attachmentId,
    filename: input.filename,
    sizeBytes: input.sizeBytes,
    ...(input.duplicatedFrom ? { duplicatedFrom: input.duplicatedFrom } : {}),
    ...(input.clearedExternalRef ?? {}),
    ...(await ownerAuditRef(tx ?? db, input.projectId, input.entityType, input.entityId)),
  }
  const imported = input.imported
  await recordAudit(
    {
      orgId: input.orgId,
      projectId: input.projectId,
      entityType: input.entityType,
      entityId: input.entityId,
      action,
      actorId: input.actorId,
      metadata:
        imported && imported.supplied.length > 0
          ? importAuditMetadata(metadata, { importSupplied: imported.supplied, ...(imported.ref ?? {}) })
          : metadata,
    },
    tx,
  )
}

async function readSummary(id: string, client: Client = db): Promise<AttachmentSummary | null> {
  const [row] = await client
    .select(ATTACHMENT_SUMMARY_COLUMNS)
    .from(attachmentsMetadata)
    .where(eq(attachmentsMetadata.id, id))
    .limit(1)
  return row ? toSummary(row) : null
}

/** Inserts the row of an object already in S3 and audits it, in one transaction. */
async function insertS3Row(
  row: Omit<NewAttachmentMetadata, 'contentBase64' | 'isDeleted'> & { id: string; s3Key: string },
  actorId: string,
  client?: Tx,
  duplicatedFrom?: string,
  imported?: ResolvedImport,
): Promise<AttachmentSummary> {
  const write = async (tx: Tx) => {
    await tx.insert(attachmentsMetadata).values({ ...row, contentBase64: null, isDeleted: false })
    await auditAttachment(
      'attachment.created',
      {
        orgId: row.orgId ?? null,
        projectId: row.projectId ?? null,
        entityType: row.entityType,
        entityId: row.entityId,
        actorId,
        attachmentId: row.id,
        filename: row.filename,
        sizeBytes: row.sizeBytes,
        duplicatedFrom,
        imported,
      },
      tx,
    )
  }
  if (client) {
    await write(client)
  } else {
    await db.transaction(write)
  }
  return (await readSummary(row.id, client))!
}

async function deleteObjectQuietly(key: string, context: string, bucket?: string | null): Promise<void> {
  try {
    await deleteObject(key, bucket ?? undefined)
  } catch (err) {
    logger.warn(`[attachments] ${context}: object delete failed`, {
      key,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

/**
 * Puts bytes under a freshly minted key, then inserts the row; the object is removed if
 * the insert fails. A re-sent external ID returns the row it made (`existing`).
 */
async function storeBytes(
  input: CreateTarget & { orgId: string; name: string; mime: string; bytes: Uint8Array; resolved: ResolvedImport },
): Promise<AttachmentSummary & ExistingFlag> {
  const { resolved } = input
  const id = createId()
  const key = attachmentObjectKey(input.orgId, input.projectId, id)
  const bucket = configuredBucket()
  await putObject(key, input.bytes, input.mime)
  try {
    return await insertS3Row(
      {
        id,
        orgId: input.orgId,
        projectId: input.projectId,
        entityType: input.entityType,
        entityId: input.entityId,
        filename: input.name,
        contentType: input.mime,
        sizeBytes: input.bytes.byteLength,
        s3Bucket: bucket,
        s3Key: key,
        ...importColumns(input.actorId, resolved),
      },
      input.actorId,
      undefined,
      undefined,
      resolved,
    )
  } catch (err) {
    await deleteObjectQuietly(key, 'create rolled back')
    // Two creates with one external ID raced: the other one's row stands.
    if (resolved.ref && isDuplicateKeyOn(err, 'am_project_external_unique')) {
      const found = await findByExternalRef(input.projectId, resolved.ref)
      if (found) return { ...found, existing: true }
    }
    throw err
  }
}

/**
 * The live attachments of an owner (`entityType` + `entityId`), or of the project with an
 * external ID (WI-92 list filter; the owner then narrows it when given), oldest first (upload
 * order; N-BUG-60). The ULID `id` breaks ties between rows uploaded in the same second.
 */
export async function listAttachments(input: {
  actorId: string
  projectId: string
  entityType?: AttachmentEntityType
  entityId?: string
  externalRef?: ExternalRef
}): Promise<AttachmentSummary[]> {
  const { actorId, projectId, entityType, entityId, externalRef } = input
  await assertProject(projectId)
  await assertPermission(actorId, projectId, 'attachments', 'view')
  const owner = entityType !== undefined && entityId !== undefined
  if (!owner && !externalRef) {
    throw new AttachmentServiceError('Give entityType and entityId, or externalSource and externalId.', 'INVALID_INPUT')
  }
  if (owner) await assertEntityInProject(projectId, entityType, entityId)

  const conditions: SQL[] = [eq(attachmentsMetadata.projectId, projectId), eq(attachmentsMetadata.isDeleted, false)]
  if (owner) {
    conditions.push(eq(attachmentsMetadata.entityType, entityType), eq(attachmentsMetadata.entityId, entityId))
  }
  if (externalRef) {
    conditions.push(
      eq(attachmentsMetadata.externalSource, externalRef.externalSource),
      eq(attachmentsMetadata.externalId, externalRef.externalId),
    )
  }
  const rows = await db
    .select(ATTACHMENT_SUMMARY_COLUMNS)
    .from(attachmentsMetadata)
    .where(and(...conditions))
    .orderBy(asc(attachmentsMetadata.uploadedAt), asc(attachmentsMetadata.id))

  return rows.map(toSummary)
}

/** One attachment's metadata. The file itself comes from getAttachmentContent (the content route). */
export async function getAttachment(input: {
  actorId: string
  projectId: string
  attachmentId: string
}): Promise<AttachmentSummary> {
  const { actorId, projectId, attachmentId } = input
  await assertProject(projectId)
  await assertPermission(actorId, projectId, 'attachments', 'view')

  const [row] = await db
    .select(ATTACHMENT_SUMMARY_COLUMNS)
    .from(attachmentsMetadata)
    .where(
      and(
        eq(attachmentsMetadata.id, attachmentId),
        eq(attachmentsMetadata.projectId, projectId),
        eq(attachmentsMetadata.isDeleted, false),
      ),
    )
    .limit(1)

  if (!row) throw new AttachmentServiceError('Attachment not found.', 'ATTACHMENT_NOT_FOUND')
  return toSummary(row)
}

/**
 * The bytes of an attachment for the project-less content route: a pre-signed
 * GET for an S3 row, the decoded column for a legacy row. Inline only for the
 * image allow-list and the two video types (WI-158b); an SVG asked for inline comes
 * back as bytes for the route's sandboxed answer; everything else downloads.
 */
export async function getAttachmentContent(input: {
  actorId: string
  attachmentId: string
  inline: boolean
}): Promise<AttachmentContent> {
  const [row] = await db
    .select({
      id: attachmentsMetadata.id,
      projectId: attachmentsMetadata.projectId,
      filename: attachmentsMetadata.filename,
      contentType: attachmentsMetadata.contentType,
      sizeBytes: attachmentsMetadata.sizeBytes,
      s3Bucket: attachmentsMetadata.s3Bucket,
      s3Key: attachmentsMetadata.s3Key,
      contentBase64: attachmentsMetadata.contentBase64,
      isDeleted: attachmentsMetadata.isDeleted,
    })
    .from(attachmentsMetadata)
    .where(eq(attachmentsMetadata.id, input.attachmentId))
    .limit(1)
  // A row whose project was deleted (SET NULL) has no project to check a permission on.
  if (!row || row.isDeleted || !row.projectId) {
    throw new AttachmentServiceError('Attachment not found.', 'ATTACHMENT_NOT_FOUND')
  }
  await assertPermission(input.actorId, row.projectId, 'attachments', 'view')

  const type = row.contentType.toLowerCase()
  // WI-158b: an SVG preview never goes to S3's origin (no CSP can be set there); the route serves it sandboxed.
  if (input.inline && type === SVG_CONTENT_TYPE && row.sizeBytes <= SVG_PREVIEW_MAX_BYTES) {
    if (row.s3Key) {
      assertStorageConfigured()
      return { kind: 'svg', bytes: await getObject(row.s3Key, row.s3Bucket ?? undefined), filename: row.filename }
    }
    if (!row.contentBase64) {
      throw new AttachmentServiceError('Attachment content is missing.', 'CONTENT_MISSING')
    }
    return { kind: 'svg', bytes: new Uint8Array(Buffer.from(row.contentBase64, 'base64')), filename: row.filename }
  }
  const keepsType = INLINE_IMAGE_TYPES.has(type) || INLINE_VIDEO_TYPES.has(type)
  const inline = input.inline && keepsType
  if (row.s3Key) {
    assertStorageConfigured()
    // S3 serves from its own origin without nosniff: only allow-listed images and videos keep their type.
    const servedContentType = keepsType ? row.contentType : 'application/octet-stream'
    const url = await presignGet(
      row.s3Key,
      { filename: row.filename, inline, servedContentType },
      row.s3Bucket ?? undefined,
    )
    return { kind: 's3', url }
  }
  if (!row.contentBase64) {
    throw new AttachmentServiceError('Attachment content is missing.', 'CONTENT_MISSING')
  }
  return {
    kind: 'legacy',
    bytes: new Uint8Array(Buffer.from(row.contentBase64, 'base64')),
    contentType: row.contentType,
    filename: row.filename,
    inline,
  }
}

/**
 * Legacy JSON body: base64 bytes through the server, stored to S3. Capped at
 * ATTACHMENT_FORM_MAX_BYTES. A known external ID returns its row (`existing`), nothing stored.
 */
export async function createAttachment(
  input: CreateTarget & { contentBase64: string; import?: AttachmentImportFields },
): Promise<AttachmentSummary & ExistingFlag> {
  const checked = await assertCanCreate(input)
  const resolved = await resolveImportFields(input.actorId, input.import)
  if (resolved.ref) {
    const found = await findByExternalRef(input.projectId, resolved.ref)
    if (found) return { ...found, existing: true }
  }

  const contentBase64 = stripDataUrlPrefix(input.contentBase64)
  if (!contentBase64) {
    throw new AttachmentServiceError('File content is required.', 'INVALID_INPUT')
  }
  const limit = cfg().attachmentFormMaxBytes
  // Refuse on the estimate before decoding, so an oversized body is never decoded.
  const estimated = estimateDecodedBytes(contentBase64)
  if (estimated > limit) throw tooLarge(estimated, limit)

  const bytes = new Uint8Array(Buffer.from(contentBase64, 'base64'))
  if (bytes.byteLength <= 0) {
    throw new AttachmentServiceError('File content is empty or invalid.', 'INVALID_INPUT')
  }
  if (bytes.byteLength > limit) throw tooLarge(bytes.byteLength, limit)
  assertStorageConfigured()

  return storeBytes({ ...input, ...checked, bytes, resolved })
}

/**
 * Multipart form path: raw bytes through the server, stored to S3. Capped at
 * ATTACHMENT_FORM_MAX_BYTES. A known external ID returns its row (`existing`), nothing stored.
 */
export async function createAttachmentFromBytes(
  input: CreateTarget & { bytes: Uint8Array; import?: AttachmentImportFields },
): Promise<AttachmentSummary & ExistingFlag> {
  const checked = await assertCanCreate(input)
  const resolved = await resolveImportFields(input.actorId, input.import)
  if (resolved.ref) {
    const found = await findByExternalRef(input.projectId, resolved.ref)
    if (found) return { ...found, existing: true }
  }
  if (input.bytes.byteLength <= 0) {
    throw new AttachmentServiceError('File content is empty.', 'INVALID_INPUT')
  }
  const limit = cfg().attachmentFormMaxBytes
  if (input.bytes.byteLength > limit) throw tooLarge(input.bytes.byteLength, limit)
  assertStorageConfigured()

  return storeBytes({ ...input, ...checked, resolved })
}

/**
 * Step one of a pre-signed upload: the same checks as a create, then a URL (or
 * multipart part URLs) for an object under a freshly minted key. No row exists
 * until completePresignedUpload; `uploadId` is the attachment id. An external ID
 * the project already has answers `{ existing, attachment }` and no URL, so the
 * importer skips the bytes.
 */
export async function preparePresignedUpload(
  input: CreateTarget & { sizeBytes: number; import?: Pick<AttachmentImportFields, 'externalSource' | 'externalId'> },
): Promise<PresignedUpload> {
  const { orgId, mime } = await assertCanCreate(input)
  const resolved = await resolveImportFields(input.actorId, input.import)
  if (resolved.ref) {
    const found = await findByExternalRef(input.projectId, resolved.ref)
    if (found) return { existing: true, attachment: found }
  }
  if (!Number.isInteger(input.sizeBytes) || input.sizeBytes < 1) {
    throw new AttachmentServiceError('sizeBytes must be a positive whole number.', 'INVALID_INPUT')
  }
  const limit = cfg().attachmentMaxBytes
  if (input.sizeBytes > limit) throw tooLarge(input.sizeBytes, limit)
  assertStorageConfigured()

  const uploadId = createId()
  const key = attachmentObjectKey(orgId, input.projectId, uploadId)
  if (input.sizeBytes <= PRESIGN_SINGLE_PUT_MAX_BYTES) {
    const url = await presignPut(key, { contentType: mime, sizeBytes: input.sizeBytes })
    return { uploadId, url, method: 'PUT', headers: { 'Content-Type': mime } }
  }
  const s3UploadId = await createMultipart(key, mime)
  const count = Math.ceil(input.sizeBytes / PRESIGN_PART_BYTES)
  const parts: Array<{ partNumber: number; url: string }> = []
  for (let partNumber = 1; partNumber <= count; partNumber += 1) {
    // Every part is partSize except the last, which carries the remainder.
    const partBytes = partNumber < count ? PRESIGN_PART_BYTES : input.sizeBytes - PRESIGN_PART_BYTES * (count - 1)
    parts.push({ partNumber, url: await presignPart(key, s3UploadId, partNumber, partBytes) })
  }
  return { uploadId, multipart: { s3UploadId, partSize: PRESIGN_PART_BYTES, parts } }
}

const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/

/**
 * Step two of a pre-signed upload. Re-runs every create check (the only place
 * the owner binding is enforced: no row exists between the calls), then: a row
 * with this id already → that row (`existing`, idempotent); an external ID the
 * project already has → that row, and the object just uploaded is removed; else
 * finishes a multipart upload, checks the object is there and within the limit,
 * and inserts the row. The key is recomputed from this project and `uploadId`, so
 * a caller can only complete objects under its own project's prefix.
 */
export async function completePresignedUpload(
  input: CreateTarget & {
    uploadId: string
    s3UploadId?: string
    parts?: Array<{ partNumber: number; etag: string }>
    import?: AttachmentImportFields
  },
): Promise<AttachmentCompletion> {
  const { orgId, name, mime } = await assertCanCreate(input)
  const resolved = await resolveImportFields(input.actorId, input.import)
  const notFound = (detail?: string) =>
    new AttachmentServiceError(detail ?? 'No uploaded file was found for this upload id.', 'UPLOAD_NOT_FOUND')
  if (!ULID_RE.test(input.uploadId)) throw notFound()

  // Before completeMultipart: a second CompleteMultipartUpload on a finished upload fails with NoSuchUpload.
  // A completed row for another owner in this project is never handed back as this one's.
  const ownerMismatch = () =>
    new AttachmentServiceError(
      'This upload was already completed for a different entity.',
      'UPLOAD_OWNER_MISMATCH',
    )
  const sameOwner = (row: { entityType: string; entityId: string }) =>
    row.entityType === input.entityType && row.entityId === input.entityId
  const [existing] = await db
    .select({
      id: attachmentsMetadata.id,
      projectId: attachmentsMetadata.projectId,
      entityType: attachmentsMetadata.entityType,
      entityId: attachmentsMetadata.entityId,
      isDeleted: attachmentsMetadata.isDeleted,
    })
    .from(attachmentsMetadata)
    .where(eq(attachmentsMetadata.id, input.uploadId))
    .limit(1)
  if (existing) {
    // Another project's id, or an attachment removed since it was completed: nothing to return.
    if (existing.projectId !== input.projectId || existing.isDeleted) throw notFound()
    if (!sameOwner(existing)) throw ownerMismatch()
    return { ...(await readSummary(existing.id))!, existing: true }
  }

  assertStorageConfigured()
  const key = attachmentObjectKey(orgId, input.projectId, input.uploadId)
  const discardUpload = async (context: string) => {
    if (input.s3UploadId) {
      await abortMultipart(key, input.s3UploadId).catch(() => undefined)
    }
    await deleteObjectQuietly(key, context)
  }
  if (resolved.ref) {
    const found = await findByExternalRef(input.projectId, resolved.ref)
    if (found) {
      // The file is already here under its first upload: this one would be an orphan.
      await discardUpload('external ID re-sent')
      return { ...found, existing: true }
    }
  }

  if (input.s3UploadId) {
    if (!input.parts || input.parts.length === 0) {
      throw new AttachmentServiceError('A multipart upload needs its parts.', 'INVALID_INPUT')
    }
    try {
      await completeMultipart(
        key,
        input.s3UploadId,
        input.parts.map((p) => ({ partNumber: p.partNumber, etag: p.etag.replace(/^"|"$/g, '') })),
      )
    } catch (err) {
      const errName = (err as { name?: string } | null)?.name
      if (errName === 'NoSuchUpload' || errName === 'InvalidPart' || errName === 'InvalidPartOrder' || isMissingError(err)) {
        throw notFound(err instanceof Error ? err.message : undefined)
      }
      throw err
    }
  }

  let sizeBytes: number
  try {
    sizeBytes = (await headObject(key)).sizeBytes
  } catch (err) {
    if (isMissingOrForbiddenError(err)) throw notFound()
    throw err
  }
  const limit = cfg().attachmentMaxBytes
  if (sizeBytes > limit) {
    await deleteObjectQuietly(key, 'oversized upload')
    throw tooLarge(sizeBytes, limit)
  }
  if (sizeBytes <= 0) {
    await deleteObjectQuietly(key, 'empty upload')
    throw new AttachmentServiceError('The uploaded file is empty.', 'INVALID_INPUT')
  }

  try {
    return await insertS3Row(
      {
        id: input.uploadId,
        orgId,
        projectId: input.projectId,
        entityType: input.entityType,
        entityId: input.entityId,
        filename: name,
        contentType: mime,
        sizeBytes,
        s3Bucket: configuredBucket(),
        s3Key: key,
        ...importColumns(input.actorId, resolved),
      },
      input.actorId,
      undefined,
      undefined,
      resolved,
    )
  } catch (err) {
    // Another upload with the same external ID won the race: keep its row, drop this object.
    if (resolved.ref && isDuplicateKeyOn(err, 'am_project_external_unique')) {
      const found = await findByExternalRef(input.projectId, resolved.ref)
      if (found) {
        await deleteObjectQuietly(key, 'external ID race')
        return { ...found, existing: true }
      }
    }
    // Two completions of one upload raced: the other inserted the row. Same object, same id.
    if (isDuplicateKeyOn(err, 'PRIMARY')) {
      const summary = await readSummary(input.uploadId)
      if (summary && !sameOwner(summary)) throw ownerMismatch()
      if (summary) return { ...summary, existing: true }
    }
    throw err
  }
}

/** An attachment's object already copied to its new key, waiting for its row (see insertAttachmentDuplicate). */
export interface PreparedAttachmentDuplicate {
  id: string
  sourceId: string
  orgId: string
  projectId: string
  bucket: string
  key: string
  filename: string
  contentType: string
  sizeBytes: number
  uploadedBy: string | null
  uploadedAt: Date
}

/**
 * Step one of a copy onto another owner (SN-17's copy between projects): a new
 * id and a new key, and the object copied in S3 (a legacy source's base64 is
 * decoded and put, never copied as base64). Two rows never share a key. Runs
 * outside any transaction, so no S3 call holds row locks; the key is pushed to
 * `objectKeys` first, so the caller can delete it if its transaction rolls back.
 * The source must be in the target project's organisation.
 */
export async function prepareAttachmentDuplicate(
  sourceId: string,
  targetProjectId: string,
  options: { objectKeys?: string[] } = {},
): Promise<PreparedAttachmentDuplicate> {
  const [source] = await db
    .select()
    .from(attachmentsMetadata)
    .where(and(eq(attachmentsMetadata.id, sourceId), eq(attachmentsMetadata.isDeleted, false)))
    .limit(1)
  if (!source) throw new AttachmentServiceError('Attachment not found.', 'ATTACHMENT_NOT_FOUND')
  const { orgId } = await assertProject(targetProjectId)
  if (source.orgId !== orgId) {
    throw new AttachmentServiceError('An attachment can only be copied within its organisation.', 'INVALID_INPUT')
  }
  assertStorageConfigured()

  const id = createId()
  const key = attachmentObjectKey(orgId, targetProjectId, id)
  options.objectKeys?.push(key)
  let sizeBytes = source.sizeBytes
  if (source.s3Key) {
    await copyObject(source.s3Key, key, source.s3Bucket ?? undefined)
  } else if (source.contentBase64) {
    const bytes = new Uint8Array(Buffer.from(source.contentBase64, 'base64'))
    sizeBytes = bytes.byteLength
    await putObject(key, bytes, source.contentType)
  } else {
    throw new AttachmentServiceError('Attachment content is missing.', 'CONTENT_MISSING')
  }
  return {
    id,
    sourceId,
    orgId,
    projectId: targetProjectId,
    bucket: configuredBucket(),
    key,
    filename: source.filename,
    contentType: source.contentType,
    sizeBytes,
    uploadedBy: source.uploadedBy,
    uploadedAt: source.uploadedAt,
  }
}

/**
 * Step two of a copy: the row of a prepared duplicate on its new owner, and its
 * `attachment.created` audit row (`duplicatedFrom` = the source). Uploader and
 * upload time are kept from the source, as the row copy did. The caller has
 * already checked the actor may copy.
 */
export async function insertAttachmentDuplicate(
  prepared: PreparedAttachmentDuplicate,
  target: { entityType: AttachmentEntityType; entityId: string; actorId: string },
  tx?: Tx,
): Promise<AttachmentSummary> {
  return insertS3Row(
    {
      id: prepared.id,
      orgId: prepared.orgId,
      projectId: prepared.projectId,
      entityType: target.entityType,
      entityId: target.entityId,
      filename: prepared.filename,
      contentType: prepared.contentType,
      sizeBytes: prepared.sizeBytes,
      s3Bucket: prepared.bucket,
      s3Key: prepared.key,
      uploadedBy: prepared.uploadedBy,
      uploadedAt: prepared.uploadedAt,
    },
    target.actorId,
    tx,
    prepared.sourceId,
  )
}

/** Copies one attachment onto another owner: both steps, the object removed if the row insert fails. */
export async function duplicateAttachment(
  sourceId: string,
  target: { projectId: string; entityType: AttachmentEntityType; entityId: string; actorId: string },
): Promise<AttachmentSummary> {
  const prepared = await prepareAttachmentDuplicate(sourceId, target.projectId)
  try {
    return await insertAttachmentDuplicate(prepared, target)
  } catch (err) {
    await deleteObjectQuietly(prepared.key, 'duplicate rolled back', prepared.bucket)
    throw err
  }
}

export async function deleteAttachment(input: {
  actorId: string
  projectId: string
  attachmentId: string
}): Promise<void> {
  const { actorId, projectId, attachmentId } = input
  const { orgId } = await assertProject(projectId)
  await assertPermission(actorId, projectId, 'attachments', 'delete')

  const [existing] = await db
    .select({
      id: attachmentsMetadata.id,
      entityType: attachmentsMetadata.entityType,
      entityId: attachmentsMetadata.entityId,
      filename: attachmentsMetadata.filename,
      sizeBytes: attachmentsMetadata.sizeBytes,
      s3Bucket: attachmentsMetadata.s3Bucket,
      s3Key: attachmentsMetadata.s3Key,
      externalSource: attachmentsMetadata.externalSource,
      externalId: attachmentsMetadata.externalId,
    })
    .from(attachmentsMetadata)
    .where(
      and(
        eq(attachmentsMetadata.id, attachmentId),
        eq(attachmentsMetadata.projectId, projectId),
        eq(attachmentsMetadata.isDeleted, false),
      ),
    )
    .limit(1)
  if (!existing) throw new AttachmentServiceError('Attachment not found.', 'ATTACHMENT_NOT_FOUND')
  // Decision 18: a sealed, archived or recycled run's evidence stays as it is.
  const entityType = existing.entityType as AttachmentEntityType
  if (RUN_OWNED_TYPES.has(entityType)) {
    const run = await ownerRun(projectId, entityType, existing.entityId)
    if (run) await assertRunNotBuilding(run)
    if (run && !runIsWritable(run)) throw runNotExecutable()
  }

  await db.transaction(async (tx) => {
    await tx
      .update(attachmentsMetadata)
      .set({
        isDeleted: true,
        deletedAt: new Date(),
        deletedBy: actorId,
        // Legacy rows: drop the payload on soft-delete. S3 rows keep `s3_key`, so a
        // failed object delete below can be retried by a sweep or the import delete.
        contentBase64: null,
        // The external ID goes with it, so a re-import of the same file creates it again
        // instead of finding a removed attachment.
        externalSource: null,
        externalId: null,
      })
      .where(eq(attachmentsMetadata.id, attachmentId))
    await auditAttachment(
      'attachment.deleted',
      {
        orgId,
        projectId,
        entityType: existing.entityType,
        entityId: existing.entityId,
        actorId,
        attachmentId,
        filename: existing.filename,
        sizeBytes: existing.sizeBytes,
        ...(existing.externalSource && existing.externalId
          ? { clearedExternalRef: { externalSource: existing.externalSource, externalId: existing.externalId } }
          : {}),
      },
      tx,
    )
  })

  if (existing.s3Key) {
    if (!isS3Configured()) {
      logger.warn('[attachments] delete: S3 not configured, object kept', { attachmentId, key: existing.s3Key })
      return
    }
    await deleteObjectQuietly(existing.s3Key, `delete ${attachmentId}`, existing.s3Bucket)
  }
}
