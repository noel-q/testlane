/**
 * TestCaseService.ts
 * Testlane — Service layer
 *
 * Test Cases + Folders (Phase 2 of mvp-backend). Modeled directly on
 * TestRunService.ts's three-phase shape (pre-validation -> transaction ->
 * post-commit side effects), reusing assertMinProjectRole() from
 * ../src/rbac/assert-min-role for RBAC rather than reimplementing role math.
 *
 * Deliberate scope/format decisions (see internal notes for the full
 * write-up — flagged here so they aren't silently re-derived or contradicted
 * later):
 *   - Case ref format: 'TC-' + a plain integer (e.g. 'TC-1005'), matching the
 *     seed data's existing convention (packages/db/src/seed/insert.ts already
 *     hands out TC-1001..TC-1004 per project and reserves the ref_counters
 *     starting point) — NOT the frontend demo's zero-padded 'TC-00001'
 *     (apps/web/src/fresh/data/demo-model.ts's formatCaseKey), which is a
 *     separate, purely-client-side convention for the localStorage prototype.
 *   - Custom fields (mvp-custom-fields) and Requirements linking are
 *     explicitly OUT of scope here: no custom_field_values or requirements
 *     tables exist in schema.ts, and mvp-custom-fields is excluded from this
 *     whole branch. CasesScreen.tsx's Custom Fields / Requirements tabs stay
 *     on localStorage/FreshProvider when that screen is wired in a later step.
 *   - Folders: only create + list are implemented, matching every folder
 *     operation that exists in the frontend today (FreshProvider has no
 *     rename/delete/reorder for folders at all) — not getting ahead of the UI.
 *   - "Delete" is implemented as recycle (is_archived = true plus recycledAt /
 *     recycledBy), per schema.ts's own documented invariant that test_cases
 *     are "never hard-deleted, only archived." Distinct from the older bulk
 *     Archive/Unarchive path (bulkUpdateCases), which does not enter the
 *     recycle bin. This differs from the frontend prototype's deleteCase(),
 *     which removes the case from local state entirely — worth knowing when
 *     CasesScreen.tsx is wired to this API.
 *   - ref_counters is not a Drizzle-migration-managed table (see
 *     TestRunService.ts's own comment) — it only exists once the seed script
 *     has run at least once in a given environment (ensureRefCountersTable()
 *     in packages/db/src/seed/insert.ts). Not fixed in this phase; documented
 *     as a known pre-existing gap.
 */

import { and, asc, desc, eq, gt, gte, inArray, isNotNull, isNull, like, lt, ne, notInArray, or } from 'drizzle-orm'
import { sql, type SQL } from 'drizzle-orm'
import {
  attachmentsMetadata,
  auditLog,
  caseCustomFieldValues,
  caseComments,
  caseRequirements,
  caseVersions,
  customFieldProjectAssignments,
  folders,
  projectRoles,
  projects,
  recentViews,
  runCaseEvents,
  runCaseStepSnapshots,
  runExecutionComments,
  runStepResults,
  testCaseSteps,
  testCases,
  testRunCases,
  testRuns,
  testPlanCases,
  users,
  type CaseTemplate,
  type CaseVersionChange,
  type CaseVersionSnapshot,
  type NewCaseComment,
  type NewCaseVersion,
  type NewFolder,
  type NewTestCase,
  type NewTestCaseStep,
} from '../schema'
import { db } from '../src/index'
import { logger } from '../src/logger'
import { assertPermission, assertSuperAdminForPurge, getActorOrgAccess } from '../src/rbac/assert-min-role'
import type { PermissionAction } from '../src/rbac/permissions'
import { projectOrgUsers } from '../src/rbac/project-org-users'
import { chunk as chunkArray, MAX_IN_LIST } from '../src/utils/chunk'
import { createId } from '../src/utils/id'
import { parseCaseRef } from '../src/import/case-ref'
import {
  assertImportWrite,
  assertUsersInActorOrg,
  importAuditMetadata,
  isDuplicateKeyOn,
  parseImportDate,
  readExternalRef,
  readImportDates,
  suppliedImportFields,
  unknownUserError,
  type ExistingFlag,
  type ExternalRef,
} from '../src/import/import-fields'
import { deleteObjects } from '../src/storage/s3-client'
import { deleteAttachmentObjectsForRows } from '../src/storage/attachment-objects'
import { pickAuditOldValue, recordAudit, recordAuditMany, type RecordAuditInput } from './AuditService'
import { buildingCaseValues, buildingFolderValues, revealBuiltBy } from '../src/bulk-jobs/building'
import { insertAttachmentDuplicate, prepareAttachmentDuplicate, type PreparedAttachmentDuplicate } from './AttachmentService'
import {
  collectAndDeleteAttachmentRows,
  isTruePurgeEnabled,
  RecycleBinServiceError,
  RECYCLE_BIN_LISTERS,
  PAGED_RECYCLE_BIN_LISTERS,
  type RecycleBinRow,
  type PurgeResult,
} from './RecycleBinService'
import {
  appendImportFieldOptions,
  CustomFieldServiceError,
  isMissingFieldValue,
  isRequiredOnWrite,
  isStoredValueFilledForType,
  storedValueFilledSql,
  validateFieldValue,
  type CustomFieldType,
  ensureFieldExists,
  listAssignedFieldDefinitions,
  listCaseIdsMissingRequiredFields,
  loadAssignedFields,
  prepareFieldValueRowsForProject,
  validateRequiredFieldsForCase,
  type AdminCustomFieldSummary,
  type AssignedFieldRow,
  type CustomFieldInputValue,
  type CustomFieldValueMap,
  type FrontendCustomFieldType,
} from './CustomFieldService'
import { loadRequirementIdsByCase } from './RequirementService'
import { loadDefectIdsByCase } from './DefectService'
import {
  IMPORT_CASE_TYPES,
  IMPORT_PRIORITIES,
  decideImportTemplate,
  normalizeImportPreconditions,
  normalizeImportText,
  parseAutomationStatus,
  parseImportTemplate,
  parseExternalId,
  parseImportTags,
  parseMarkedSteps,
  splitFolderPath,
} from '../src/import/migration'
import { seedFolderPathCache } from '../src/import/folder-paths'
import { FOLDER_NAME_MAX } from '../src/import/limits'
import {
  assertNoJobOnFolders,
  assertNoJobOnFolderTree,
  assertNoJobOnReadScopes,
  heldFolderIds,
} from '../src/bulk-jobs/job-guard'
import {
  customFieldsToFilterDefs,
  filterGroupSetToSql,
  getCaseField,
  MAX_CUSTOM_FIELD_CONDITIONS,
  MAX_MULTI_ENUM_VALUES,
  parseMultiNeedles,
  type FilterGroupSet,
} from '../src/predicates'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type CasePriority = 'critical' | 'high' | 'medium' | 'low'
export type CaseType = 'functional' | 'smoke' | 'regression' | 'integration' | 'security'

export interface FolderSummary {
  id: string
  projectId: string
  parentId: string | null
  name: string
  description: string | null
  position: number
  /** Non-archived cases in this folder and all descendants. */
  caseCount: number
  /** WI-90: the importer's source id; null when the folder wasn't imported. */
  externalSource: string | null
  externalId: string | null
}

export interface CaseStepIO {
  id?: string
  action: string
  expectedResult?: string | null
}

export interface CaseSummary {
  id: string
  caseRef: string
  projectId: string
  folderId: string | null
  title: string
  priority: CasePriority
  type: CaseType
  assignedTo: string | null
  assignedToName: string | null
  isArchived: boolean
  recycledAt: Date | null
  position: number
  stepCount: number
  createdAt: Date
  updatedAt: Date
  /** Maintained last-execution result. Not authoritative — test_run_cases is. */
  lastResult: 'not_run' | 'pass' | 'fail' | 'blocked' | 'skip'
  lastExecutedAt: Date | null
  /** WI-90: the importer's source id; null when the case wasn't imported. */
  externalSource: string | null
  externalId: string | null
}

/**
 * A comment on a test-case definition (new-tables candidate, Phase C).
 * `testCaseStepId` null => general/case-level comment; non-null => step comment
 * (the single-table-with-nullable-step-FK design). The client
 * (case-client.ts realCaseToLocal) splits these into Case.generalComments and
 * per-step CaseStep.comments, resolving authorId -> display name.
 */
export interface CaseCommentIO {
  id: string
  testCaseStepId: string | null
  authorId: string | null
  authorName: string | null
  body: string
  createdAt: Date
  /** WI-90: the importer's source id; null when the comment wasn't imported. */
  externalSource: string | null
  externalId: string | null
}

export interface CaseDetail extends CaseSummary {
  preconditions: string | null
  description: string | null
  /** WI-135: 'text' = no step rows; the two bodies hold the content. 'steps' = NULL bodies. */
  template: CaseTemplate
  stepsText: string | null
  expectedResultText: string | null
  automationStatus: 'manual' | 'automated' | 'semi_automated'
  tags: string[]
  createdBy: string | null
  /** WI-94: the creator's name and whether they're active, looked up by id (an imported author may be a deactivated non-member). */
  createdByName: string | null
  createdByIsActive: boolean | null
  steps: Array<{ id: string; position: number; action: string; expectedResult: string | null }>
  comments: CaseCommentIO[]
  /** Linked requirement ids (new-tables candidate, Phase D). */
  requirementIds: string[]
  /** Design-time linked defect ids (NEW-17). */
  defectIds: string[]
}

export interface CreateFolderInput {
  actorId: string
  projectId: string
  name: string
  parentId?: string | null
  /** BUG-227: the import job creating folders under ones it holds itself. */
  exceptJobId?: string
  /**
   * WI-116, internal: the CSV import job building this folder hidden (`buildingFolderValues`). Its own building
   * folders are accepted as the parent. Never from a request body.
   */
  buildingJobId?: string
  description?: string
  /** WI-90: import-only; needs the import permission. */
  externalSource?: string
  externalId?: string
  /** WI-94: import-only original author (a user of the org, active or not) and dates (ISO 8601 strings). */
  createdBy?: string
  createdAt?: string
  updatedAt?: string
  /** WI-100: order among siblings (not import-only); 0 when omitted, as before. */
  position?: number
  /**
   * VF-40, internal: set by `AutomationIngestService` only, never read from a request body; takes
   * `externalSource`/`externalId`'s place in the lookup and the row, with no import gate.
   */
  automationRef?: ExternalRef
}

export interface UpdateFolderInput {
  actorId: string
  projectId: string
  folderId: string
  /** WI-100: `position` (order among siblings) is settable; no screen uses it yet. */
  patch: Partial<Pick<FolderSummary, 'name' | 'parentId' | 'position'>>
}

export interface DeleteFolderInput {
  actorId: string
  projectId: string
  folderId: string
}

export interface RecycleFolderResult {
  recycledFolderCount: number
  /** Cases moved to No folder: every case with "keep"; with "delete", those with run results and those already binned. */
  unfiledCaseCount: number
  /** WI-163: cases sent to the case recycle bin with the folder ("delete"); 0 with "keep". */
  recycledCaseCount: number
  /** WI-163, "delete": of unfiledCaseCount, the library cases kept because they have run results; 0 with "keep". */
  keptCaseCount: number
}

/**
 * WI-163: what a folder delete does with the subtree's cases. `keep` moves them to No folder (the behaviour before
 * WI-163, and the default for every caller that doesn't ask); `delete` sends them to the case recycle bin with the
 * folder, keeping their `folder_id` so restoring the folder brings them back, except cases with run results (VF-19),
 * which move to No folder.
 */
export type FolderRecycleCases = 'keep' | 'delete'

/** WI-163: the server's counts for the folder delete dialog. Subtree-wide; cases already in the bin are left out. */
export interface FolderRecyclePreview {
  /** Live subfolders at any depth. */
  subfolderCount: number
  /** Cases a delete acts on: every case in the subtree not in the case recycle bin, archived included. */
  caseCount: number
  archivedCount: number
  /** Of caseCount, those with recorded run results: "delete" moves them to No folder instead. */
  withResultsCount: number
}

export interface RestoreFolderResult {
  restoredFolderCount: number
  /** WI-163: cases deleted with the folder that came back into it (0 when a job restores them: see pendingCaseIds). */
  restoredCaseCount: number
  /** WI-163, `deferCases`: the folders this restore brought back, whose binned cases a restore_folder job restores. */
  restoredFolderIds: string[]
  /** BUG-499, `deferCases`: the restore_folder job queued in the same transaction as the folders. */
  job?: { id: string; status: 'queued' }
}

/** WI-163: a restored case whose folder is in the folder recycle bin (or gone) comes back to No folder. */
export interface RestoreCaseResult {
  movedToNoFolder: boolean
}

export interface ListCasesInput {
  actorId: string
  projectId: string
  /** Folder ULID, `__unfiled__`, or `__archived__` (archived-only list). */
  folderId?: string
  includeArchived?: boolean
  limit?: number
  offset?: number
  filter?: FilterGroupSet
  keyword?: string
  statusChip?: 'all' | 'pass' | 'fail' | 'blocked' | 'not_run' | 'skip'
  missingRequiredFields?: boolean
  /** N-BUG-18: only cases linked to this requirement. A requirement from another project matches nothing. */
  linkedToRequirement?: string
  /** N-BUG-18: only cases not linked to this requirement (the Link test cases search). */
  notLinkedToRequirement?: string
  /** When set, overrides the default position, createdAt order. */
  sortBy?: 'title' | 'priority' | 'updatedAt'
  sortDir?: 'asc' | 'desc'
  /**
   * WI-90: only the case with this import id. ANDed to the project and the recycled exclusion only: every other
   * filter, and the default archived exclusion, is ignored (the importer finds its own archived case).
   */
  externalRef?: ExternalRef
}

export interface CreateCaseInput {
  actorId: string
  projectId: string
  folderId?: string | null
  title: string
  priority?: CasePriority
  type?: CaseType
  preconditions?: string
  description?: string
  tags?: string[]
  assignedTo?: string | null
  steps?: CaseStepIO[]
  /** WI-135: absent = 'steps'. A Text case takes no `steps`; a Steps case takes no bodies (TEMPLATE_MISMATCH). */
  template?: CaseTemplate
  stepsText?: string | null
  expectedResultText?: string | null
  customFieldValues?: CustomFieldValueMap
  /**
   * Quick Create / Duplicate / Copy / CSV import (Riley, 2026-09-17 / BUG-52,
   * Noel 2026-09-21): these flows may omit required custom fields at create
   * time. The case is barred from a run until those fields are filled. Full
   * create omits this and keeps write-time enforcement. Not written to the
   * case row or the audit payload today.
   */
  creationSource?: 'quick_create' | 'duplicate' | 'copy' | 'import'
  /** WI-90: import-only; needs the import permission. */
  externalSource?: string
  externalId?: string
  /**
   * A ref already minted for this case (the import's fallback path, WI-50).
   * Used as given; `ref_counters` is not touched.
   */
  caseRef?: string
  /**
   * WI-93: import-only `TC-<n>` from the API's `caseRef` (needs the import permission). Refused with
   * DUPLICATE_CASE_REF when taken; the project's counter is kept above it, in the create's transaction.
   */
  importCaseRef?: string
  /** WI-94: import-only original author (a user of the org, active or not) and dates (ISO 8601 strings). */
  createdBy?: string
  createdAt?: string
  updatedAt?: string
  /** WI-99: create the case archived (the bulk import's archived Testiny cases, Q20). Not in the single create body. */
  isArchived?: boolean
  /** WI-99, internal: the project's assigned custom fields, loaded once for a batch. */
  preloadedFields?: AssignedFieldRow[]
  /** BUG-264: the import job creating this case; its own held folders don't refuse it. */
  exceptJobId?: string
  /**
   * WI-116, internal: the CSV import job building this case hidden (`buildingCaseValues`, the per-row fallback). Its
   * own building folders are accepted. Never from a request body.
   */
  buildingJobId?: string
  /**
   * VF-40, internal: set by `AutomationIngestService` only, never read from a request body; takes
   * `externalSource`/`externalId`'s place in the lookup and the row, with no import gate.
   */
  automationRef?: ExternalRef
  /** Written on create; `manual` when omitted (N-BUG-8's fix direction; the import fallback is unchanged). Also the Testiny import's built-in status (WI-141 D16). */
  automationStatus?: 'manual' | 'automated' | 'semi_automated'
  /**
   * BUG-300, internal (never from a request body): the owner comes from an import (`ImportBulkService`), so
   * it may be a user who isn't a project member; the new-owner membership check is skipped.
   */
  ownerFromImport?: boolean
}

export interface ImportCaseRow {
  title: string
  folder?: string
  preconditions?: string
  /** WI-146: normalised as Preconditions are; blank is no description. */
  description?: string
  /** WI-146: tags separated by `;` (`parseImportTags`). */
  tags?: string
  steps?: string
  expectedResult?: string
  /** WI-135: the row's Template cell (`Steps` / `Text`); without one, decideImportTemplate picks. */
  template?: string
  priority?: string
  type?: string
  /** Raw CSV cells keyed by an assigned field id or staged mapping key. */
  customFieldValues?: Record<string, string>
  externalId?: string
  assignedTo?: string
  automationStatus?: string
}

export interface ImportNewCustomField {
  /** Stable request-local key also used in each row's customFieldValues. */
  mappingKey: string
  name: string
  type: FrontendCustomFieldType
  required?: boolean
  values?: string[]
  asDropdown?: boolean
}

export interface ResolvedImportFields {
  fieldById: Map<string, AdminCustomFieldSummary>
  stagedFieldIdByKey: Map<string, string>
  stagedFieldErrorByKey: Map<string, string>
  /** Fields this import created (not reused ones): rollback removes them (WI-03). */
  createdFieldIds: string[]
}

export interface ImportCasesInput {
  actorId: string
  projectId: string
  rows: ImportCaseRow[]
  newCustomFields?: ImportNewCustomField[]
  /** When set (session batches), skip per-call field lookup / ensure. */
  resolvedFields?: ResolvedImportFields
  /** Session-frozen assignment/required/type snapshot for every batch. */
  assignedFields?: import('./CustomFieldService').AssignedFieldRow[]
  importId?: string
  batchIndex?: number
  /** Added to 1-based row indexes so batch errors cite the source CSV line. */
  rowNumberOffset?: number
  migrationMode?: boolean
  splitMarkedSteps?: boolean
  /** WI-135: the CSV is in Testiny's export layout (`isTestinyCsvLayout`): rows without a Template follow the `[N]` rule. */
  testinyCsvLayout?: boolean
  folderIdByPath?: Map<string, string>
  /** True when the session already seeded `folderIdByPath`: skip the per-batch folder read (WI-58). */
  foldersSeeded?: boolean
  /**
   * Session-wide `folderId\u0000title` keys (everyday mode), loaded once and
   * added to by every batch, instead of re-reading the project's titles (WI-58).
   */
  occupied?: Set<string>
  /**
   * Called inside the transaction that writes the batch's cases, with what the
   * batch did, so a caller can record it atomically with the cases (WI-41).
   * When no such transaction commits (fallback, nothing to write) it runs once
   * at the end, in a small transaction of its own.
   */
  onCommit?: (tx: ImportTx, result: ImportCasesResult) => Promise<void>
  /** BUG-227: the import job running this batch; its own folders don't refuse it. */
  exceptJobId?: string
  /**
   * WI-116: the CSV import job running this batch. Its folders and cases are written hidden (the building marker)
   * and shown when the job succeeds (`revealBuiltBy`). Set only by `applyImportBatch` for a job's chunk; never
   * derived from `exceptJobId`.
   */
  buildingJobId?: string
}

export type ImportTx = Parameters<Parameters<typeof db.transaction>[0]>[0]

export interface ImportCasesResult {
  created: number
  foldersCreated: string[]
  /** Case ids written by this call. Session rollback uses these; finalise omits them. */
  createdCaseIds?: string[]
  /** Folder ids created by this call, not folders that already existed. */
  createdFolderIds?: string[]
  errors: Array<{
    row: number
    message: string
    title?: string
    folder?: string
    externalId?: string
  }>
  fallbackRowCount?: number
  totalSteps?: number
}

export interface UpdateCaseInput {
  actorId: string
  projectId: string
  caseId: string
  patch: Partial<{
    folderId: string | null
    title: string
    priority: CasePriority
    type: CaseType
    preconditions: string | null
    description: string | null
    tags: string[]
    assignedTo: string | null
    isArchived: boolean
    steps: CaseStepIO[]
    /** WI-135: a change of template is the switch (step rows deleted / bodies nulled); see updateCase. */
    template: CaseTemplate
    stepsText: string | null
    expectedResultText: string | null
    customFieldValues: CustomFieldValueMap
    /**
     * WI-99: import-only (the import permission): the case's `updated_at` after this write (ISO 8601), set in
     * the same UPDATE so MySQL's ON UPDATE doesn't replace it. Not versioned.
     */
    updatedAt: string
    /** WI-141 D16: the built-in automation status, as the Testiny import writes it. */
    automationStatus: CaseDetail['automationStatus']
  }>
  /** WI-141: the import job writing this case; its own held folders don't refuse a move into them. */
  exceptJobId?: string
  /** WI-99, internal (never from a request body): skip required custom fields, as a create with `creationSource`. */
  skipRequiredCheck?: boolean
  /** WI-99, internal: the project's assigned custom fields, loaded once for a batch. */
  preloadedFields?: AssignedFieldRow[]
  /** WI-99, internal: the bulk import's audit marker for this write (the item's external ID and fields). */
  importAudit?: { importSupplied: string[]; externalSource?: string; externalId?: string }
  /**
   * BUG-300, internal (never from a request body): the owner comes from an import (`ImportBulkService`), so
   * it may be a user who isn't a project member; the new-owner membership check is skipped.
   */
  ownerFromImport?: boolean
  /**
   * BUG-300, internal (never from a request body): the owner comes from one of the case's own saved
   * versions (`restoreCaseVersion`), not a new choice, so restoring is never refused for an owner who
   * has since left the project; the new-owner membership check is skipped.
   */
  ownerFromVersion?: boolean
}

export interface MoveCaseToProjectInput {
  actorId: string
  sourceProjectId: string
  targetProjectId: string
  caseId: string
  folderId?: string | null
}

export interface ArchiveCaseInput {
  actorId: string
  projectId: string
  caseId: string
}

export interface AddCaseCommentInput {
  actorId: string
  projectId: string
  caseId: string
  /** null/undefined => a general (case-level) comment; a step id => step comment. */
  stepId?: string | null
  body: string
  /** WI-90: import-only; needs the import permission. */
  externalSource?: string
  externalId?: string
  /** WI-94: import-only original author (a user of the org, active or not) and time (ISO 8601 string). */
  authorId?: string
  createdAt?: string
}

export interface ReorderCasesInput {
  actorId: string
  projectId: string
  /** The dragged cases. They keep their current relative order (BUG-188). */
  movedCaseIds: string[]
  /** Land just before this case; or after `afterCaseId`; neither = end of the list. */
  beforeCaseId?: string | null
  afterCaseId?: string | null
  /** Folder the moved cases adopt (cross-folder drag); null = Unfiled; omitted = unchanged. */
  targetFolderId?: string | null
}

/** Whole project, or a folder subtree (`folderId: null` = Unfiled). */
export type CaseBulkScope = 'project' | { folderId: string | null }

/**
 * Scopes the Test Cases bulk route accepts (BUG-166). `{ archived: true }` is every
 * archived, non-recycled case in the project (the Archive view), for `unarchive` only.
 * Kept apart from CaseBulkScope, which add-to-run, run create and plans also read.
 */
export type CaseBulkActionScope = CaseBulkScope | { archived: true } | { recycleBin: true }

export type CaseBulkAction =
  | 'archive'
  | 'unarchive'
  | 'assign'
  | 'move'
  | 'recycle'
  | 'copy'
  | 'restore_recycled'
  | 'set_fields'

/** Actions that commit per chunk, so a retried job resumes after the last committed chunk. */
export type ChunkedCaseBulkAction = 'recycle' | 'copy' | 'restore_recycled' | 'set_fields'

/** Clone = a copy in each case's own folder, titled "… (copy)"; Copy = into one chosen folder (BUG-165). */
export type CaseCopyPreset = 'clone' | 'copy'

/** Cases a bulk action leaves alone, by reason, with up to 10 sample refs. */
export interface BulkCasesSkipped {
  reason: string
  count: number
  sampleCaseRefs: string[]
}

export interface BulkCasesResult {
  count: number
  /** set_fields (WI-136): selected cases that already held the value and were left alone. */
  unchanged?: number
  skipped: BulkCasesSkipped[]
  /** Sync results only (under one chunk): the ids the action changed. */
  changedIds?: string[]
}

export interface BulkCasesInput {
  actorId: string
  projectId: string
  caseIds?: string[]
  scope?: CaseBulkActionScope
  action: CaseBulkAction
  assignedTo?: string | null
  /** Destination folder for `move`. Null = Unfiled. */
  folderId?: string | null
  onChunk?: (done: number, total: number) => Promise<void>
}

const BULK_AUDIT_DETAIL_CAP = 100


export function normalizeCaseBulkScope(
  scope: 'project' | { folderId: string | null },
): CaseBulkScope {
  if (scope === 'project') return 'project'
  if (!scope.folderId || scope.folderId === '__unfiled__') return { folderId: null }
  return { folderId: scope.folderId }
}

export function folderIdForScope(scope: CaseBulkScope): string | null | undefined {
  return scope === 'project' ? undefined : scope.folderId
}

export async function resolveCaseBulkScope(
  projectId: string,
  scope: CaseBulkScope,
): Promise<string[]> {
  return listActiveCaseIds(projectId, folderIdForScope(scope))
}

export async function countCaseBulkScope(
  projectId: string,
  scope: CaseBulkScope,
): Promise<number> {
  return countActiveCases(projectId, folderIdForScope(scope))
}

export function isArchivedBulkScope(scope: CaseBulkActionScope | undefined): scope is { archived: true } {
  return typeof scope === 'object' && scope !== null && 'archived' in scope
}

/** The whole case recycle bin (WI-21), for `restore_recycled` only. */
export function isRecycleBinBulkScope(scope: CaseBulkActionScope | undefined): scope is { recycleBin: true } {
  return typeof scope === 'object' && scope !== null && 'recycleBin' in scope
}

/** Scopes over library (active) cases: everything except the Archive and recycle-bin scopes. */
export function isLibraryBulkScope(scope: CaseBulkActionScope | undefined): scope is CaseBulkScope {
  return scope !== undefined && !isArchivedBulkScope(scope) && !isRecycleBinBulkScope(scope)
}

export function normalizeCaseBulkActionScope(
  scope: 'project' | { folderId: string | null } | { archived: true } | { recycleBin: true },
): CaseBulkActionScope {
  if (typeof scope === 'object' && 'archived' in scope) return { archived: true }
  if (typeof scope === 'object' && 'recycleBin' in scope) return { recycleBin: true }
  return normalizeCaseBulkScope(scope)
}

function recycledCaseConditions(projectId: string) {
  // WI-116: a case a job is still building is in no bin.
  return and(eq(testCases.projectId, projectId), isNotNull(testCases.recycledAt), isNull(testCases.buildingJobId))
}

/** Every case in the project's case recycle bin, newest first (the paged list's order). */
export async function listRecycledCaseIds(projectId: string): Promise<string[]> {
  const rows = await db
    .select({ id: testCases.id })
    .from(testCases)
    .where(recycledCaseConditions(projectId))
    .orderBy(desc(testCases.recycledAt), desc(testCases.id))
  return rows.map((row) => row.id)
}

export async function countRecycledCases(projectId: string): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`COUNT(*)` })
    .from(testCases)
    .where(recycledCaseConditions(projectId))
  return Number(row?.n ?? 0)
}

/** Every archived case still out of the case recycle bin (the Archive view). */
function archivedCaseConditions(projectId: string) {
  return and(
    eq(testCases.projectId, projectId),
    eq(testCases.isArchived, true),
    isNull(testCases.recycledAt),
  )
}

export async function listArchivedCaseIds(projectId: string): Promise<string[]> {
  const rows = await db
    .select({ id: testCases.id })
    .from(testCases)
    .where(archivedCaseConditions(projectId))
    .orderBy(asc(testCases.position), asc(testCases.createdAt))
  return rows.map((row) => row.id)
}

export async function countArchivedCases(projectId: string): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`COUNT(*)` })
    .from(testCases)
    .where(archivedCaseConditions(projectId))
  return Number(row?.n ?? 0)
}

export async function resolveCaseBulkActionScope(
  projectId: string,
  scope: CaseBulkActionScope,
): Promise<string[]> {
  if (isArchivedBulkScope(scope)) return listArchivedCaseIds(projectId)
  if (isRecycleBinBulkScope(scope)) return listRecycledCaseIds(projectId)
  return resolveCaseBulkScope(projectId, scope)
}

/** COUNT(*) twin of resolveCaseBulkActionScope: enqueue-vs-sync only, never a confirmation number. */
export async function countCaseBulkActionScope(
  projectId: string,
  scope: CaseBulkActionScope,
): Promise<number> {
  if (isArchivedBulkScope(scope)) return countArchivedCases(projectId)
  if (isRecycleBinBulkScope(scope)) return countRecycledCases(projectId)
  return countCaseBulkScope(projectId, scope)
}

const BULK_ACTION_PERMISSION: Record<CaseBulkAction, PermissionAction> = {
  archive: 'edit',
  unarchive: 'edit',
  assign: 'edit',
  move: 'edit',
  recycle: 'delete',
  copy: 'create',
  restore_recycled: 'edit',
  set_fields: 'edit',
}

/**
 * The bulk route's own check, run before it counts a scope or queues a job, so a
 * refused request learns no case count and leaves no job row (BUG-181). The services
 * check again when the work runs.
 */
export async function assertBulkCasesAccess(
  actorId: string,
  projectId: string,
  action: CaseBulkAction,
): Promise<void> {
  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'testCases', BULK_ACTION_PERMISSION[action])
}

/**
 * BUG-181: the import rollback route's check, run before it reads an import's
 * targets or queues a job; the same check `recycleImportedCases` makes when the
 * job runs.
 */
export async function assertCanRollbackImport(actorId: string, projectId: string): Promise<void> {
  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'testCases', 'delete')
}

/**
 * WI-48: a bulk assignee must be an active member of the project (a `project_roles`
 * row), the same pool the Assign menu lists. Null (unassign) is always allowed.
 */
/**
 * BUG-556: where BUG-300 lets a non-member be a case's Owner (an import, a duplicate or copy), the Owner must
 * still be a user of the project's organisation, active or not (imports bring former staff), or a Super Admin.
 * Else UNKNOWN_USER, the code an unknown import `createdBy` gets.
 */
async function assertOwnerInProjectOrg(projectId: string, ownerId: string): Promise<void> {
  const found = await projectOrgUsers(projectId, [ownerId], { activeOnly: false })
  if (found.length === 0) throw unknownUserError(ownerId)
}

export async function assertAssignableMember(projectId: string, assignedTo: string | null | undefined): Promise<void> {
  if (!assignedTo) return
  const [member] = await db
    .select({ userId: projectRoles.userId })
    .from(projectRoles)
    .innerJoin(users, eq(users.id, projectRoles.userId))
    .where(and(eq(projectRoles.projectId, projectId), eq(projectRoles.userId, assignedTo), eq(users.isActive, true)))
    .limit(1)
  if (!member) {
    throw new TestCaseServiceError('The assignee is not an active member of this project.', 'ASSIGNEE_NOT_MEMBER')
  }
}

function assertScopeAllowedForAction(action: CaseBulkAction, scope: CaseBulkActionScope | undefined): void {
  if (isArchivedBulkScope(scope) && action !== 'unarchive') {
    throw new TestCaseServiceError('The Archive scope is only for unarchive.', 'INVALID_INPUT')
  }
  if (isRecycleBinBulkScope(scope) !== (action === 'restore_recycled') && scope !== undefined) {
    throw new TestCaseServiceError('The recycle-bin scope is only for restore_recycled, which takes no other scope.', 'INVALID_INPUT')
  }
}

function sampleRefs(refs: string[]): string[] {
  return refs.slice(0, 10)
}

/**
 * Resolves what a bulk action will act on and what it will skip. The preview and the
 * action both call this, so the confirmation's number is the number changed. Recycle's
 * run-results check runs per chunk on top of this (findCaseIdsWithRecordedResults).
 */
export async function resolveBulkCandidates(input: {
  projectId: string
  action: CaseBulkAction
  caseIds?: string[]
  scope?: CaseBulkActionScope
}): Promise<{ targetIds: string[]; skipped: BulkCasesSkipped[] }> {
  const { projectId, action } = input
  const hasIds = Array.isArray(input.caseIds) && input.caseIds.length > 0
  const hasScope = input.scope !== undefined
  if (hasIds === hasScope) {
    throw new TestCaseServiceError('Exactly one of caseIds or scope is required.', 'INVALID_INPUT')
  }
  assertScopeAllowedForAction(action, input.scope)

  if (hasScope) {
    const targetIds = await resolveCaseBulkActionScope(projectId, input.scope as CaseBulkActionScope)
    return { targetIds, skipped: [] }
  }

  const caseIds = [...new Set(input.caseIds as string[])]
  const found: Array<{
    id: string
    caseRef: string
    recycledAt: Date | null
    isArchived: boolean
    position: number
    buildingJobId: string | null
  }> = []
  for (const chunk of chunkArray(caseIds, MAX_IN_LIST)) {
    const part = await db
      .select({
        id: testCases.id,
        caseRef: testCases.caseRef,
        recycledAt: testCases.recycledAt,
        isArchived: testCases.isArchived,
        position: testCases.position,
        buildingJobId: testCases.buildingJobId,
      })
      .from(testCases)
      .where(and(eq(testCases.projectId, projectId), inArray(testCases.id, chunk)))
    found.push(...part)
  }
  if (found.length !== caseIds.length) {
    throw new TestCaseServiceError('One or more test cases were not found.', 'CASE_NOT_FOUND')
  }

  if (action === 'copy' || action === 'set_fields') {
    // Only library cases are copied or edited, in position order, as a scope resolves them.
    const ordered = [...found].sort((a, b) => a.position - b.position)
    const recycled = ordered.filter((row) => row.recycledAt != null)
    const archived = ordered.filter((row) => row.recycledAt == null && row.isArchived)
    const skipped: BulkCasesSkipped[] = []
    if (recycled.length > 0) {
      skipped.push({ reason: 'recycled', count: recycled.length, sampleCaseRefs: sampleRefs(recycled.map((row) => row.caseRef)) })
    }
    if (archived.length > 0) {
      skipped.push({ reason: 'archived', count: archived.length, sampleCaseRefs: sampleRefs(archived.map((row) => row.caseRef)) })
    }
    return { targetIds: ordered.filter((row) => !row.isArchived && row.recycledAt == null).map((row) => row.id), skipped }
  }

  if (action === 'restore_recycled') {
    // Restore never touches a case that isn't in the recycle bin (WI-116: nor one a job is still building).
    const notRecycled = found.filter((row) => row.recycledAt == null || row.buildingJobId != null)
    const notRecycledIds = new Set(notRecycled.map((row) => row.id))
    return {
      targetIds: caseIds.filter((id) => !notRecycledIds.has(id)),
      skipped: notRecycled.length
        ? [{ reason: 'not_recycled', count: notRecycled.length, sampleCaseRefs: sampleRefs(notRecycled.map((row) => row.caseRef)) }]
        : [],
    }
  }

  if (action === 'unarchive' || action === 'recycle') {
    // Unarchive never takes a case out of the case recycle bin; recycle skips cases already in it.
    const recycled = found.filter((row) => row.recycledAt != null)
    if (recycled.length > 0) {
      const recycledIds = new Set(recycled.map((row) => row.id))
      return {
        targetIds: caseIds.filter((id) => !recycledIds.has(id)),
        skipped: [
          {
            reason: action === 'recycle' ? 'already_recycled' : 'recycled',
            count: recycled.length,
            sampleCaseRefs: sampleRefs(recycled.map((row) => row.caseRef)),
          },
        ],
      }
    }
  }
  return { targetIds: caseIds, skipped: [] }
}

/**
 * Set-based twin of findRunsWithRecordedResults for many cases: the ids among `caseIds`
 * with a recorded result in any run of this project, by the same three signals (a run
 * case not `not_run`, a step result not `not_run`, or a `result` event, i.e. a result
 * later cleared).
 */
export async function findCaseIdsWithRecordedResults(
  projectId: string,
  caseIds: string[],
): Promise<Set<string>> {
  const hits = new Set<string>()
  for (const chunk of chunkArray([...new Set(caseIds)], MAX_IN_LIST)) {
    const inProject = and(eq(testRuns.projectId, projectId), inArray(testRunCases.testCaseId, chunk))
    const caseResults = await db
      .selectDistinct({ caseId: testRunCases.testCaseId })
      .from(testRunCases)
      .innerJoin(testRuns, eq(testRunCases.testRunId, testRuns.id))
      .where(and(inProject, ne(testRunCases.status, 'not_run')))
    const stepResults = await db
      .selectDistinct({ caseId: testRunCases.testCaseId })
      .from(runStepResults)
      .innerJoin(testRunCases, eq(runStepResults.testRunCaseId, testRunCases.id))
      .innerJoin(testRuns, eq(testRunCases.testRunId, testRuns.id))
      .where(and(inProject, ne(runStepResults.status, 'not_run')))
    const resultEvents = await db
      .selectDistinct({ caseId: testRunCases.testCaseId })
      .from(runCaseEvents)
      .innerJoin(testRunCases, eq(runCaseEvents.testRunCaseId, testRunCases.id))
      .innerJoin(testRuns, eq(testRunCases.testRunId, testRuns.id))
      .where(and(inProject, eq(runCaseEvents.event, 'result')))
    for (const row of [...caseResults, ...stepResults, ...resultEvents]) hits.add(row.caseId)
  }
  return hits
}

async function caseRefsFor(projectId: string, caseIds: string[], limit: number): Promise<string[]> {
  if (caseIds.length === 0 || limit <= 0) return []
  const rows = await db
    .select({ caseRef: testCases.caseRef })
    .from(testCases)
    .where(and(eq(testCases.projectId, projectId), inArray(testCases.id, caseIds.slice(0, limit))))
    .orderBy(asc(testCases.position))
  return rows.map((row) => row.caseRef)
}

/** POST …/cases/bulk/preview: what the bulk action would change. Writes nothing. */
export async function previewBulkCases(input: {
  actorId: string
  projectId: string
  action: CaseBulkAction
  caseIds?: string[]
  scope?: CaseBulkActionScope
  assignedTo?: string | null
  /** set_fields (WI-136): the edit whose changes are counted. */
  set?: CaseFieldSet
}): Promise<BulkCasesResult> {
  await assertBulkCasesAccess(input.actorId, input.projectId, input.action)
  if (input.action === 'assign') await assertAssignableMember(input.projectId, input.assignedTo)
  if (input.action === 'set_fields') {
    if (!input.set) throw new TestCaseServiceError('set is required for set_fields.', 'INVALID_INPUT')
    const prepared = await assertSetFieldsValid(input.projectId, input.set)
    // D4: a folder scope on a folder a job holds is refused, as the edit itself would be (picked ids pass).
    if (isLibraryBulkScope(input.scope) && input.scope !== 'project') {
      await assertNoJobOnFolders({ projectId: input.projectId, folderIds: [input.scope.folderId] })
    }
    return previewSetFields(input.projectId, input.caseIds, input.scope, prepared)
  }
  const plan = await resolveBulkCandidates(input)
  if (input.action === 'recycle') {
    const withResults = await findCaseIdsWithRecordedResults(input.projectId, plan.targetIds)
    const kept = plan.targetIds.filter((id) => withResults.has(id))
    const skipped = [...plan.skipped]
    if (kept.length > 0) {
      skipped.push({
        reason: 'has_run_results',
        count: kept.length,
        sampleCaseRefs: await caseRefsFor(input.projectId, kept, 10),
      })
    }
    return { count: plan.targetIds.length - kept.length, skipped }
  }
  return { count: plan.targetIds.length, skipped: plan.skipped }
}

// ---------------------------------------------------------------------------
// Bulk field edit (WI-136): set_fields
// ---------------------------------------------------------------------------

/** What `set_fields` sets on every case (the route's `set`, `BulkCasesSet`). At least one key. */
export interface CaseFieldSet {
  priority?: CasePriority
  type?: CaseType
  tags?: { mode: 'add' | 'remove' | 'replace'; values: string[] }
  customField?: { fieldId: string; value: CustomFieldInputValue }
}

type StoredFieldValue = {
  valueText: string | null
  valueNumber: string | null
  valueBoolean: boolean | null
  valueJson: string[] | null
}

/** A checked edit: tags deduplicated, the custom field loaded, its value typed (null = a clear). */
export interface PreparedFieldSet {
  set: CaseFieldSet
  tags?: { mode: 'add' | 'remove' | 'replace'; values: string[] }
  field?: AssignedFieldRow
  fieldValue?: StoredFieldValue | null
}

/**
 * The edit checked once, before any count, job row or write (D3): a custom field must be assigned to the project
 * and active, its value valid for its type and options, and a required field can't be cleared. Other required fields
 * are not re-checked (a bulk edit never fails for an unrelated empty field; BUG-52 keeps such cases out of runs).
 */
export async function assertSetFieldsValid(projectId: string, set: CaseFieldSet): Promise<PreparedFieldSet> {
  if (set.priority === undefined && set.type === undefined && !set.tags && !set.customField) {
    throw new TestCaseServiceError('set needs at least one of priority, type, tags or customField.', 'INVALID_INPUT')
  }
  const prepared: PreparedFieldSet = { set }
  if (set.tags) {
    const values = [...new Set(set.tags.values.map((value) => value.trim()))]
    if (values.some((value) => value.length === 0 || value.length > 100) || values.length > 50) {
      throw new TestCaseServiceError('Tags must be 1 to 100 characters, at most 50 of them.', 'INVALID_INPUT')
    }
    if (set.tags.mode !== 'replace' && values.length === 0) {
      throw new TestCaseServiceError('Tags to add or remove must not be empty.', 'INVALID_INPUT')
    }
    prepared.tags = { mode: set.tags.mode, values }
  }
  if (set.customField) {
    const field = (await loadAssignedFields(projectId)).find((row) => row.id === set.customField!.fieldId)
    if (!field || !field.assignmentActive || !field.enabled) {
      throw new CustomFieldServiceError('This custom field is not active on this project.', 'FIELD_NOT_ASSIGNED', {
        fieldId: set.customField.fieldId,
      })
    }
    if (isMissingFieldValue(set.customField.value) && isRequiredOnWrite(field)) {
      throw new CustomFieldServiceError(`Required custom field missing: ${field.name}.`, 'REQUIRED_FIELD_MISSING', {
        fields: [{ id: field.id, name: field.name }],
      })
    }
    prepared.field = field
    prepared.fieldValue = validateFieldValue(field, set.customField.value)
  }
  return prepared
}

/** SQL: a stored value row `v` equals the new typed value, for the field's current type. */
function storedValueEqualsSql(type: CustomFieldType, value: StoredFieldValue): SQL {
  switch (type) {
    case 'number_integer':
    case 'number_float':
      return sql`${caseCustomFieldValues.valueNumber} = CAST(${value.valueNumber} AS DECIMAL(20,6))`
    case 'boolean':
      return sql`${caseCustomFieldValues.valueBoolean} = ${value.valueBoolean}`
    case 'multi_select': {
      const list = JSON.stringify(value.valueJson ?? [])
      return sql`(JSON_CONTAINS(${caseCustomFieldValues.valueJson}, CAST(${list} AS JSON)) AND JSON_CONTAINS(CAST(${list} AS JSON), ${caseCustomFieldValues.valueJson}))`
    }
    default:
      return sql`BINARY ${caseCustomFieldValues.valueText} = BINARY ${value.valueText}`
  }
}

/**
 * SQL on a `test_cases` row: the edit would change this case (D8). Several keys are ORed; a case already holding
 * every value is unchanged. Tags read NULL as empty (BUG-176); `replace` compares order too.
 */
function setFieldsChangeSql(prepared: PreparedFieldSet): SQL {
  const parts: SQL[] = []
  const { set, tags, field, fieldValue } = prepared
  if (set.priority !== undefined) parts.push(sql`${testCases.priority} <> ${set.priority}`)
  if (set.type !== undefined) parts.push(sql`${testCases.type} <> ${set.type}`)
  if (tags) {
    const current = sql`COALESCE(${testCases.tags}, JSON_ARRAY())`
    const has = (value: string) => sql`JSON_CONTAINS(${current}, JSON_QUOTE(${value}))`
    if (tags.mode === 'add') parts.push(sql`NOT (${sql.join(tags.values.map(has), sql` AND `)})`)
    else if (tags.mode === 'remove') parts.push(sql`(${sql.join(tags.values.map(has), sql` OR `)})`)
    else parts.push(sql`NOT (${current} = CAST(${JSON.stringify(tags.values)} AS JSON))`)
  }
  if (field) {
    const type = field.type as CustomFieldType
    const storedRow = (condition: SQL) =>
      sql`EXISTS (SELECT 1 FROM ${caseCustomFieldValues} WHERE ${caseCustomFieldValues.caseId} = ${testCases.id} AND ${caseCustomFieldValues.fieldId} = ${field.id} AND ${condition})`
    const filled = storedValueFilledSql(type)
    // Setting: changed unless a filled row already holds the value. Clearing: changed when a filled row exists.
    parts.push(fieldValue ? sql`NOT ${storedRow(sql`${filled} AND ${storedValueEqualsSql(type, fieldValue)}`)}` : storedRow(filled))
  }
  return sql`(${sql.join(parts, sql` OR `)})`
}

/** Preview of set_fields: how many of the selected library cases the edit would change, counted in SQL. */
async function previewSetFields(
  projectId: string,
  caseIds: string[] | undefined,
  scope: CaseBulkActionScope | undefined,
  prepared: PreparedFieldSet,
): Promise<BulkCasesResult> {
  const changes = setFieldsChangeSql(prepared)
  if (scope !== undefined) {
    assertScopeAllowedForAction('set_fields', scope)
    if (!isLibraryBulkScope(scope)) throw new TestCaseServiceError('This scope is not for set_fields.', 'INVALID_INPUT')
    const conditions = await activeCaseConditions(projectId, folderIdForScope(scope))
    if (!conditions) return { count: 0, unchanged: 0, skipped: [] }
    const [row] = await db
      .select({ total: sql<number>`COUNT(*)`, changed: sql<number>`COALESCE(SUM(${changes}), 0)` })
      .from(testCases)
      .where(and(...conditions))
    const total = Number(row?.total ?? 0)
    const changed = Number(row?.changed ?? 0)
    return { count: changed, unchanged: total - changed, skipped: [] }
  }
  const plan = await resolveBulkCandidates({ projectId, action: 'set_fields', caseIds })
  let changed = 0
  for (const chunk of chunkArray(plan.targetIds, MAX_IN_LIST)) {
    const [row] = await db
      .select({ n: sql<number>`COUNT(*)` })
      .from(testCases)
      .where(and(eq(testCases.projectId, projectId), inArray(testCases.id, chunk), changes))
    changed += Number(row?.n ?? 0)
  }
  return { count: changed, unchanged: plan.targetIds.length - changed, skipped: plan.skipped }
}

/** A stored value as the single edit's audit row shows it (the field's current type). */
function decodeFieldValue(type: CustomFieldType, row: StoredFieldValue | null | undefined): CustomFieldInputValue {
  if (!row || !isStoredValueFilledForType(type, row)) return null
  switch (type) {
    case 'number_integer':
    case 'number_float':
      return Number(row.valueNumber)
    case 'boolean':
      return row.valueBoolean
    case 'multi_select':
      return row.valueJson
    default:
      return row.valueText
  }
}

/** JS twin of setFieldsChangeSql's custom-field part: the stored row already holds the new value (or is empty for a clear). */
function storedValueMatches(type: CustomFieldType, row: StoredFieldValue | undefined, value: StoredFieldValue | null): boolean {
  const filled = !!row && isStoredValueFilledForType(type, row)
  if (!value) return !filled
  if (!filled) return false
  switch (type) {
    case 'number_integer':
    case 'number_float':
      return Number(row!.valueNumber) === Number(value.valueNumber)
    case 'boolean':
      return row!.valueBoolean === value.valueBoolean
    case 'multi_select': {
      const a = new Set(row!.valueJson ?? [])
      const b = new Set(value.valueJson ?? [])
      return a.size === b.size && [...a].every((item) => b.has(item))
    }
    default:
      return row!.valueText === value.valueText
  }
}

/** A case's tags after the edit (D7): add appends what it lacks, remove drops, replace sets exactly. */
function nextTags(current: string[], tags: NonNullable<PreparedFieldSet['tags']>): string[] {
  if (tags.mode === 'add') return [...current, ...tags.values.filter((value) => !current.includes(value))]
  if (tags.mode === 'remove') return current.filter((value) => !tags.values.includes(value))
  return [...tags.values]
}

function sameList(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((value, i) => value === b[i])
}


export interface CaseVersionIO {
  id: string
  caseId: string
  versionNo: number
  snapshot?: CaseVersionSnapshot
  changes: CaseVersionChange[]
  createdBy: string | null
  createdByName: string | null
  createdAt: Date
}

/** Versions kept per case, newest first (also the Testiny history phase's limit, WI-174). */
export const CASE_VERSION_CAP = 50

/** Fields whose change merits a case_versions row (not folder/archive/position alone). */
const VERSIONED_PATCH_KEYS = [
  'title',
  'priority',
  'type',
  'preconditions',
  'description',
  'tags',
  'assignedTo',
  'steps',
  'template',
  'stepsText',
  'expectedResultText',
] as const

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type TestCaseServiceErrorCode =
  | 'PROJECT_NOT_FOUND'
  | 'FOLDER_NOT_FOUND'
  | 'CASE_NOT_FOUND'
  | 'STEP_NOT_FOUND'
  | 'VERSION_NOT_FOUND'
  | 'DUPLICATE_CASE_REF'
  | 'REF_COUNTER_TIMEOUT'
  | 'TRANSACTION_FAILED'
  | 'INVALID_INPUT'
  | 'CASE_HAS_RESULTS'
  /** G7: a purge of a case that sits in a Closed or Archived run (it would change that run's totals). */
  | 'CASE_IN_CLOSED_RUN'
  | 'ASSIGNEE_NOT_MEMBER'
  /** WI-99: a bulk import update's `caseRef` is not the existing case's ref. */
  | 'CASE_REF_MISMATCH'
  /** WI-135: step rows on a Text case, or Text bodies on a Steps case. */
  | 'TEMPLATE_MISMATCH'

export class TestCaseServiceError extends Error {
  constructor(
    message: string,
    public readonly code: TestCaseServiceErrorCode,
  ) {
    super(message)
    this.name = 'TestCaseServiceError'
  }
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function isDuplicateKeyError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'errno' in err &&
    (err as { errno: number }).errno === 1062
  )
}

function isLockTimeoutError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'errno' in err &&
    (err as { errno: number }).errno === 1205
  )
}

async function assertProjectExists(projectId: string): Promise<void> {
  const [project] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1)
  if (!project) {
    throw new TestCaseServiceError('Project not found.', 'PROJECT_NOT_FOUND')
  }
}

/**
 * Atomically generate the next case_ref for a project. Uses a single
 * INSERT … ON DUPLICATE KEY UPDATE + LAST_INSERT_ID() so InnoDB holds the
 * counter row for one statement instead of the whole createCase transaction.
 * entity_type stays exactly 'case' (BUG-09/GAP-04).
 *
 * Must be called inside a db.transaction() callback.
 */
async function generateCaseRef(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  projectId: string,
): Promise<string> {
  await tx.execute(sql`
    INSERT INTO ref_counters (project_id, entity_type, next_value)
    VALUES (${projectId}, 'case', LAST_INSERT_ID(1) + 1)
    ON DUPLICATE KEY UPDATE next_value = LAST_INSERT_ID(next_value) + 1
  `)

  const lid = await tx.execute(sql`SELECT LAST_INSERT_ID() AS next_value`)
  const rows = lid[0] as unknown as Array<{ next_value: number | bigint | string }>
  const currentRef = Number(rows[0]?.next_value)

  if (!Number.isFinite(currentRef) || currentRef < 1) {
    throw new TestCaseServiceError(
      'Failed to initialise ref counter — counter row missing.',
      'REF_COUNTER_TIMEOUT',
    )
  }

  return `TC-${currentRef}`
}

/**
 * Reserve a contiguous block of case refs for a bulk import transaction.
 * The counter update stays under the same per-project row lock used by
 * generateCaseRef(), but one lock/read/update serves the whole chunk.
 */
async function generateCaseRefBlock(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  projectId: string,
  count: number,
): Promise<number> {
  await tx.execute(sql`
    INSERT INTO ref_counters (project_id, entity_type, next_value)
    VALUES (${projectId}, 'case', 1)
    ON DUPLICATE KEY UPDATE next_value = next_value + 0
  `)

  const counterResult = await tx.execute(sql`
    SELECT next_value
    FROM ref_counters
    WHERE project_id = ${projectId} AND entity_type = 'case'
    FOR UPDATE
  `)

  const rows = counterResult[0] as unknown as Array<{ next_value: number }>
  const counterRow = rows[0]
  if (!counterRow) {
    throw new TestCaseServiceError(
      'Failed to initialise ref counter — counter row missing.',
      'REF_COUNTER_TIMEOUT',
    )
  }

  const startingRef = counterRow.next_value
  await tx.execute(sql`
    UPDATE ref_counters
    SET next_value = next_value + ${count}
    WHERE project_id = ${projectId} AND entity_type = 'case'
  `)
  return startingRef
}

/** Short dedicated transaction so the data write does not hold FOR UPDATE. */
async function mintCaseRefBlock(projectId: string, count: number): Promise<number> {
  return db.transaction(async (tx) => generateCaseRefBlock(tx, projectId, count))
}

/** After a migration import, organic creates continue at max(imported)+1. */
export async function setCaseRefNextValue(projectId: string, nextValue: number): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(sql`
      INSERT INTO ref_counters (project_id, entity_type, next_value)
      VALUES (${projectId}, 'case', ${nextValue})
      ON DUPLICATE KEY UPDATE next_value = GREATEST(next_value, ${nextValue})
    `)
  })
}

/**
 * Users' names by id. The ids come from the project's own rows, so there is no org filter: a
 * Super Admin's name shows in any org they work in (WI-109).
 */
async function loadUserNamesById(
  userIds: Array<string | null | undefined>,
): Promise<Map<string, string>> {
  const unique = [...new Set(userIds.filter((id): id is string => !!id))]
  if (unique.length === 0) return new Map()
  const userRows = await db
    .select({ id: users.id, name: users.name })
    .from(users)
    .where(inArray(users.id, unique))
  return new Map(userRows.map((u) => [u.id, u.name]))
}

/** Users' names and active flags by id, in one query (assignees and case creators); no org filter, as above. */
async function loadUsersById(
  userIds: Array<string | null | undefined>,
): Promise<Map<string, { name: string; isActive: boolean }>> {
  const unique = [...new Set(userIds.filter((id): id is string => !!id))]
  if (unique.length === 0) return new Map()
  const userRows = await db
    .select({ id: users.id, name: users.name, isActive: users.isActive })
    .from(users)
    .where(inArray(users.id, unique))
  return new Map(userRows.map((u) => [u.id, { name: u.name, isActive: u.isActive }]))
}

/** WI-94: `createdByName` / `createdByIsActive` for a case; both null when there is no creator or the user row is gone. */
function creatorFields(
  createdBy: string | null,
  people: Map<string, { name: string; isActive: boolean }>,
): { createdByName: string | null; createdByIsActive: boolean | null } {
  const person = createdBy ? people.get(createdBy) : undefined
  return { createdByName: person?.name ?? null, createdByIsActive: person ? person.isActive : null }
}

function toCaseSummary(
  row: typeof testCases.$inferSelect,
  stepCount: number,
  assignedToName: string | null = null,
): CaseSummary {
  return {
    id: row.id,
    caseRef: row.caseRef,
    projectId: row.projectId,
    folderId: row.folderId,
    title: row.title,
    priority: row.priority as CasePriority,
    type: row.type as CaseType,
    assignedTo: row.assignedTo,
    assignedToName,
    isArchived: row.isArchived,
    recycledAt: row.recycledAt ?? null,
    position: row.position,
    stepCount,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    lastResult: row.lastResult,
    lastExecutedAt: row.lastExecutedAt,
    externalSource: row.externalSource,
    externalId: row.externalId,
  }
}

/**
 * Batch-load case comments for a set of case ids, grouped by case id and
 * ordered oldest-first. One query for the whole set (no N+1) — the sync path
 * from listCases uses this to attach comments to each returned CaseDetail.
 */
async function loadCaseComments(caseIds: string[]): Promise<Map<string, CaseCommentIO[]>> {
  const byCase = new Map<string, CaseCommentIO[]>()
  if (caseIds.length === 0) return byCase
  const rows = await db
    .select({
      id: caseComments.id,
      testCaseId: caseComments.testCaseId,
      testCaseStepId: caseComments.testCaseStepId,
      authorId: caseComments.authorId,
      authorName: users.name,
      body: caseComments.body,
      createdAt: caseComments.createdAt,
      externalSource: caseComments.externalSource,
      externalId: caseComments.externalId,
    })
    .from(caseComments)
    .leftJoin(users, eq(users.id, caseComments.authorId))
    .where(inArray(caseComments.testCaseId, caseIds))
    .orderBy(caseComments.createdAt)
  for (const r of rows) {
    const list = byCase.get(r.testCaseId) ?? []
    list.push({
      id: r.id,
      testCaseStepId: r.testCaseStepId,
      authorId: r.authorId,
      authorName: r.authorName,
      body: r.body,
      createdAt: r.createdAt,
      externalSource: r.externalSource,
      externalId: r.externalId,
    })
    byCase.set(r.testCaseId, list)
  }
  return byCase
}

// ---------------------------------------------------------------------------
// Folders
// ---------------------------------------------------------------------------

export async function listFolders(
  actorId: string,
  projectId: string,
  filter?: { externalRef?: ExternalRef },
): Promise<{ folders: FolderSummary[]; unfiledCount: number; totalCount: number }> {
  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'testCases', 'view')
  return loadFolderSummaries(projectId, filter?.externalRef)
}

/** WI-127: one folder as the app's tree and pickers read it (`GET …/folders?view=tree`). */
export interface FolderTreeRow {
  id: string
  parentId: string | null
  name: string
  /** Non-archived cases in this folder and all descendants, as `FolderSummary.caseCount`. */
  caseCount: number
}

/**
 * WI-127: the project's live folders with only what the tree reads, in the default view's order. The counts are
 * the default view's (`folderCaseTotals`).
 */
export async function listFolderTree(
  actorId: string,
  projectId: string,
): Promise<{ folders: FolderTreeRow[]; unfiledCount: number; totalCount: number }> {
  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'testCases', 'view')
  const [rows, direct] = await Promise.all([
    db
      .select({ id: folders.id, parentId: folders.parentId, name: folders.name })
      .from(folders)
      .where(and(eq(folders.projectId, projectId), isNull(folders.recycledAt)))
      .orderBy(asc(folders.position), asc(folders.name), asc(folders.id)),
    loadDirectCaseCounts(projectId),
  ])
  const { totals, unfiledCount, totalCount } = folderCaseTotals(rows, direct)
  return {
    folders: rows.map((row) => ({ ...row, caseCount: totals.get(row.id) ?? 0 })),
    unfiledCount,
    totalCount,
  }
}

/**
 * WI-127: every live folder's subtree case count, keyed by folder id, for the refresh after a case or folder
 * change (`GET …/folders?view=counts`). The same numbers as the default view's `caseCount`.
 */
export async function listFolderCounts(
  actorId: string,
  projectId: string,
): Promise<{ counts: Record<string, number>; unfiledCount: number; totalCount: number }> {
  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'testCases', 'view')
  const [rows, direct] = await Promise.all([
    db
      .select({ id: folders.id, parentId: folders.parentId })
      .from(folders)
      .where(and(eq(folders.projectId, projectId), isNull(folders.recycledAt))),
    loadDirectCaseCounts(projectId),
  ])
  const { totals, unfiledCount, totalCount } = folderCaseTotals(rows, direct)
  return { counts: Object.fromEntries(totals), unfiledCount, totalCount }
}

/** Non-archived cases per folder id (`null` = No folder), one grouped query. */
async function loadDirectCaseCounts(projectId: string): Promise<Array<{ folderId: string | null; n: number }>> {
  return db
    .select({
      folderId: testCases.folderId,
      n: sql<number>`COUNT(*)`,
    })
    .from(testCases)
    .where(and(eq(testCases.projectId, projectId), eq(testCases.isArchived, false)))
    .groupBy(testCases.folderId)
}

/**
 * Subtree case totals for the given live folders (WI-127: one computation for the default, tree and counts
 * views). A case in a folder missing from `rows` (recycled) counts in `totalCount` only, as before.
 */
function folderCaseTotals(
  rows: ReadonlyArray<{ id: string; parentId: string | null }>,
  counts: ReadonlyArray<{ folderId: string | null; n: number }>,
): { totals: Map<string, number>; unfiledCount: number; totalCount: number } {
  const direct = new Map<string, number>()
  let unfiledCount = 0
  let totalCount = 0
  for (const row of counts) {
    const n = Number(row.n ?? 0)
    totalCount += n
    if (!row.folderId) {
      unfiledCount = n
      continue
    }
    direct.set(row.folderId, n)
  }
  const parentById = new Map(rows.map((folder) => [folder.id, folder.parentId ?? null]))
  const totals = new Map<string, number>()
  for (const folder of rows) {
    totals.set(folder.id, direct.get(folder.id) ?? 0)
  }
  for (const folder of rows) {
    const mine = direct.get(folder.id) ?? 0
    let parentId = parentById.get(folder.id) ?? null
    while (parentId) {
      totals.set(parentId, (totals.get(parentId) ?? 0) + mine)
      parentId = parentById.get(parentId) ?? null
    }
  }
  return { totals, unfiledCount, totalCount }
}

/**
 * The project's live folders with their case counts. WI-90: with `externalRef`, only the folder with that
 * import id is returned; the counts are the project's as without the filter.
 */
async function loadFolderSummaries(
  projectId: string,
  externalRef?: ExternalRef,
): Promise<{ folders: FolderSummary[]; unfiledCount: number; totalCount: number }> {
  const [rows, counts] = await Promise.all([
    db
      .select({
        id: folders.id,
        projectId: folders.projectId,
        parentId: folders.parentId,
        name: folders.name,
        description: folders.description,
        position: folders.position,
        externalSource: folders.externalSource,
        externalId: folders.externalId,
      })
      .from(folders)
      .where(and(eq(folders.projectId, projectId), isNull(folders.recycledAt)))
      // WI-100: siblings by position, then name (positions are all 0 until set, so name order as before).
      .orderBy(asc(folders.position), asc(folders.name), asc(folders.id)),
    loadDirectCaseCounts(projectId),
  ])
  const { totals, unfiledCount, totalCount } = folderCaseTotals(rows, counts)

  const shown = externalRef
    ? rows.filter((row) => row.externalSource === externalRef.externalSource && sameExternalId(row.externalId, externalRef.externalId))
    : rows
  return {
    folders: shown.map((row) => ({ ...row, caseCount: totals.get(row.id) ?? 0 })),
    unfiledCount,
    totalCount,
  }
}

/** WI-90: external ids compare as the `_ci` unique index does (case-insensitively). */
function sameExternalId(a: string | null, b: string): boolean {
  return a !== null && a.toLowerCase() === b.toLowerCase()
}

/** WI-90: the project's folder with this import id (recycled included, as the unique index), as a summary. */
async function findFolderByExternalRef(projectId: string, ref: ExternalRef): Promise<FolderSummary | null> {
  const [row] = await db
    .select()
    .from(folders)
    .where(and(eq(folders.projectId, projectId), eq(folders.externalSource, ref.externalSource), eq(folders.externalId, ref.externalId)))
    .limit(1)
  if (!row) return null
  const live = row.recycledAt ? undefined : (await loadFolderSummaries(projectId)).folders.find((f) => f.id === row.id)
  return (
    live ?? {
      id: row.id,
      projectId: row.projectId,
      parentId: row.parentId,
      name: row.name,
      description: row.description,
      position: row.position,
      caseCount: 0,
      externalSource: row.externalSource,
      externalId: row.externalId,
    }
  )
}

export async function createFolder(input: CreateFolderInput): Promise<FolderSummary & ExistingFlag> {
  const { actorId, projectId, name, parentId, description } = input
  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'testCases', 'create')
  // BUG-227: not under a folder a background job is still working on (a move would take the
  // new folder across without its cases); an import job's own folders pass (exceptJobId).
  await assertNoJobOnFolders({ projectId, folderIds: [parentId], exceptJobId: input.exceptJobId })
  const ref = input.automationRef ?? readExternalRef(input)
  const importSupplied = suppliedImportFields(input, ['createdAt', 'createdBy', 'updatedAt', 'externalSource', 'externalId'])
  if (importSupplied.length > 0) await assertImportWrite(actorId)
  // WI-94: an import's original author and dates, written as given.
  const importDates = readImportDates(input)
  if (input.createdBy !== undefined) await assertUsersInActorOrg(actorId, [input.createdBy])
  // WI-90: a re-sent create with the same import id returns the folder it made.
  if (ref) {
    const found = await findFolderByExternalRef(projectId, ref)
    if (found) return { ...found, existing: true }
  }
  if (Array.from(name).length > FOLDER_NAME_MAX) {
    throw new TestCaseServiceError(`Folder name must be ${FOLDER_NAME_MAX} characters or fewer.`, 'INVALID_INPUT')
  }

  if (parentId) {
    const [parent] = await db
      .select({ id: folders.id })
      .from(folders)
      .where(and(eq(folders.id, parentId), eq(folders.projectId, projectId), liveOrBuiltBy(folders, input.buildingJobId)))
      .limit(1)
    if (!parent) {
      throw new TestCaseServiceError('Parent folder not found.', 'FOLDER_NOT_FOUND')
    }
  }

  const newFolder: NewFolder = {
    id: createId(),
    projectId,
    parentId: parentId ?? null,
    name,
    description: description ?? null,
    createdBy: input.createdBy ?? actorId,
    ...(input.position !== undefined ? { position: input.position } : {}),
    ...importDates,
    ...(ref ?? {}),
    ...(input.buildingJobId ? buildingFolderValues(input.buildingJobId) : {}),
  }

  try {
    await db.insert(folders).values(newFolder)
  } catch (err: unknown) {
    // WI-90: a concurrent create with the same import id won the race; return its folder.
    if (ref && isDuplicateKeyOn(err, 'folder_project_external_unique')) {
      const found = await findFolderByExternalRef(projectId, ref)
      if (found) return { ...found, existing: true }
    }
    throw err
  }

  await recordAudit({
    projectId,
    entityType: 'folder',
    entityId: newFolder.id as string,
    action: 'folder.created',
    actorId,
    newValue: { name, parentId: newFolder.parentId ?? null },
    ...(input.automationRef
      ? { metadata: { automation: true, ...input.automationRef } }
      : importSupplied.length > 0
        ? { metadata: importAuditMetadata(undefined, { importSupplied, ...(ref ?? {}) }) }
        : {}),
  })

  return {
    id: newFolder.id as string,
    projectId,
    parentId: newFolder.parentId ?? null,
    name,
    description: newFolder.description ?? null,
    position: input.position ?? 0,
    caseCount: 0,
    externalSource: ref?.externalSource ?? null,
    externalId: ref?.externalId ?? null,
  }
}

export async function updateFolder(input: UpdateFolderInput): Promise<FolderSummary> {
  const { actorId, projectId, folderId, patch } = input
  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'testCases', 'edit')
  // BUG-227: a folder a background job is still filling can't be renamed or moved, nor moved
  // under one (a move job would take it across while its cases stay behind).
  await assertNoJobOnFolders({ projectId, folderIds: [folderId, patch.parentId] })

  const [existing] = await db
    .select()
    .from(folders)
    .where(and(eq(folders.id, folderId), eq(folders.projectId, projectId), isNull(folders.recycledAt)))
    .limit(1)
  if (!existing) {
    throw new TestCaseServiceError('Folder not found.', 'FOLDER_NOT_FOUND')
  }

  if (patch.parentId === folderId) {
    throw new TestCaseServiceError('A folder cannot be moved into itself.', 'INVALID_INPUT')
  }
  if (patch.parentId) {
    const projectFolders = await db
      .select({ id: folders.id, parentId: folders.parentId })
      .from(folders)
      .where(and(eq(folders.projectId, projectId), isNull(folders.recycledAt)))
    const byId = new Map(projectFolders.map((folder) => [folder.id, folder]))
    if (!byId.has(patch.parentId)) {
      throw new TestCaseServiceError('Parent folder not found.', 'FOLDER_NOT_FOUND')
    }
    let cursor: string | null = patch.parentId
    while (cursor) {
      if (cursor === folderId) {
        throw new TestCaseServiceError(
          'A folder cannot be moved into one of its descendants.',
          'INVALID_INPUT',
        )
      }
      cursor = byId.get(cursor)?.parentId ?? null
    }
  }

  const next = {
    ...(patch.name !== undefined ? { name: patch.name } : {}),
    ...(patch.parentId !== undefined ? { parentId: patch.parentId } : {}),
    ...(patch.position !== undefined ? { position: patch.position } : {}),
  }
  if (Object.keys(next).length === 0) {
    return {
      id: existing.id,
      projectId: existing.projectId,
      parentId: existing.parentId,
      name: existing.name,
      description: existing.description,
      position: existing.position,
      caseCount: 0,
      externalSource: existing.externalSource,
      externalId: existing.externalId,
    }
  }

  await db.transaction(async (tx) => {
    await tx.update(folders).set(next).where(eq(folders.id, folderId))
    await recordAudit(
      {
        projectId,
        entityType: 'folder',
        entityId: folderId,
        action: 'folder.updated',
        actorId,
        oldValue: { name: existing.name, parentId: existing.parentId, position: existing.position },
        newValue: next,
      },
      tx,
    )
  })

  return {
    id: existing.id,
    projectId: existing.projectId,
    parentId: patch.parentId !== undefined ? patch.parentId : existing.parentId,
    name: patch.name ?? existing.name,
    description: existing.description,
    position: patch.position ?? existing.position,
    caseCount: 0,
    externalSource: existing.externalSource,
    externalId: existing.externalId,
  }
}

export async function recycleFolder(
  input: DeleteFolderInput & {
    /** The rollback job recycling its own import's folders. */
    exceptJobId?: string
    /** WI-163: what happens to the subtree's cases; `keep` when omitted. */
    cases?: FolderRecycleCases
  },
): Promise<RecycleFolderResult> {
  const { actorId, projectId, folderId } = input
  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'testCases', 'delete')
  // BUG-227: not while a background job works on the folder or any folder under it.
  await assertNoJobOnFolderTree({ projectId, folderId, exceptJobId: input.exceptJobId })

  const [existing] = await db
    .select({ id: folders.id, name: folders.name, parentId: folders.parentId })
    .from(folders)
    .where(and(eq(folders.id, folderId), eq(folders.projectId, projectId), isNull(folders.recycledAt)))
    .limit(1)
  if (!existing) {
    throw new TestCaseServiceError('Folder not found.', 'FOLDER_NOT_FOUND')
  }

  // VF-17 — cascade the subtree. Cases are never deleted, at any depth:
  // 1. schema.ts documents test cases as never hard-deleted — only archived.
  // 2. If folder recycle cannot destroy a case, it cannot destroy a run's
  //    recorded results, attachments, or execution comments (VF-19).
  // 3. An orphaned case defaults to Unfiled immediately at recycle time;
  //    restore does not re-file them. The user moves them afterwards.
  const subtreeIds = await resolveFolderAndDescendantIds(projectId, folderId)
  // Review fix (Riley, 2026-11-14): cases are unfiled or binned only in the folders this delete recycles. A subfolder
  // already in the bin keeps its cases' folder link, so the cases deleted with it come back when the parent (and so
  // that subfolder) is restored.
  const liveSubtreeIds = await liveFolderIds(subtreeIds)
  const recycledAt = new Date()

  if ((input.cases ?? 'keep') === 'delete') {
    // WI-163: the subtree's cases go to the case recycle bin with the folder, in this one transaction (under
    // BULK_JOB_SYNC_THRESHOLD; the route queues a recycle_folder job above it). Same set as previewFolderRecycle.
    const candidateIds = await folderRecycleCandidateIds(projectId, liveSubtreeIds)
    const withResults = await findCaseIdsWithRecordedResults(projectId, candidateIds)
    const toRecycle = candidateIds.filter((id) => !withResults.has(id))
    return db.transaction(async (tx) => {
      // 1. Cases already in the bin lose their folder, as before WI-163: only cases this delete bins keep one.
      const binnedUnfiled = await unfileBinnedCasesInFolders(tx, projectId, liveSubtreeIds)
      // 2. Before step 3, or its unfile would catch the cases meant for the bin.
      let recycledCaseCount = 0
      for (const chunk of chunkArray(toRecycle, MAX_IN_LIST)) {
        const changed = await recycleCasesKeepingArchived(tx, projectId, chunk, recycledAt, actorId)
        recycledCaseCount += changed
        if (changed > 0) {
          await recordAudit(
            {
              projectId,
              entityType: 'test_case',
              entityId: chunk[0]!,
              action: 'case.bulk_recycled',
              actorId,
              newValue: { count: changed },
              metadata: { caseIds: chunk, source: 'folder_delete', folderId },
            },
            tx,
          )
        }
      }
      // 3-4. The cases left (they have run results) move to No folder; the folders go to the bin.
      return finishFolderRecycle(tx, {
        actorId,
        projectId,
        folder: existing,
        subtreeIds,
        caseFolderIds: liveSubtreeIds,
        recycledAt,
        unfiledBefore: binnedUnfiled,
        recycledCaseCount,
        cases: 'delete',
      })
    })
  }

  return db.transaction(async (tx) => {
    // Every case in the subtree's live folders, archived and binned included, moves to No folder (VF-17).
    const [countRow] = await tx
      .select({ n: sql<number>`count(*)` })
      .from(testCases)
      .where(inArray(testCases.folderId, liveSubtreeIds))
    const unfiledCaseCount = Number(countRow?.n ?? 0)

    await tx.update(testCases).set({ folderId: null }).where(inArray(testCases.folderId, liveSubtreeIds))
    return finishFolderRecycle(tx, {
      actorId,
      projectId,
      folder: existing,
      subtreeIds,
      caseFolderIds: liveSubtreeIds,
      recycledAt,
      unfiledBefore: unfiledCaseCount,
      recycledCaseCount: 0,
      cases: 'keep',
    })
  })
}

/**
 * WI-163: the cases a folder delete acts on, by id: every case filed in the subtree that isn't in the case recycle
 * bin, archived included. previewFolderRecycle counts this set, and the inline and job paths recycle it, so the
 * dialog's numbers are what happens.
 */
async function folderRecycleCandidateIds(projectId: string, subtreeIds: string[]): Promise<string[]> {
  const rows = await db
    .select({ id: testCases.id })
    .from(testCases)
    .where(and(eq(testCases.projectId, projectId), inArray(testCases.folderId, subtreeIds), isNull(testCases.recycledAt)))
  return rows.map((row) => row.id)
}

/**
 * Of `folderIds`, those not in the folder recycle bin. A folder delete acts on the cases of these only: a subfolder
 * deleted earlier keeps its cases as that delete left them (review fix, Riley 2026-11-14). The folder itself is
 * live, so this is never empty.
 */
async function liveFolderIds(folderIds: string[]): Promise<string[]> {
  if (folderIds.length === 0) return []
  const rows = await db
    .select({ id: folders.id })
    .from(folders)
    .where(and(inArray(folders.id, folderIds), isNull(folders.recycledAt)))
  return rows.map((row) => row.id)
}

/** WI-163 step 1: cases already in the case recycle bin, filed in these folders, lose their folder. */
async function unfileBinnedCasesInFolders(
  tx: Pick<typeof db, 'update'>,
  projectId: string,
  folderIds: string[],
): Promise<number> {
  const result = await tx
    .update(testCases)
    .set({ folderId: null })
    .where(
      and(
        eq(testCases.projectId, projectId),
        inArray(testCases.folderId, folderIds),
        isNotNull(testCases.recycledAt),
        isNull(testCases.buildingJobId),
      ),
    )
  return affectedRowCount(result)
}

/**
 * Steps 3-4 of a folder delete, inside its transaction: what is still filed in the subtree and not binned moves to
 * No folder (with "keep" the caller already moved everything), the folders go to the folder recycle bin, and one
 * `folder.recycled` audit row records both counts.
 */
async function finishFolderRecycle(
  tx: Tx,
  input: {
    actorId: string
    projectId: string
    folder: { id: string; name: string; parentId: string | null }
    subtreeIds: string[]
    /** The subtree's folders not already in the bin: the only ones whose cases step 3 moves to No folder. */
    caseFolderIds: string[]
    recycledAt: Date
    unfiledBefore: number
    recycledCaseCount: number
    cases: FolderRecycleCases
  },
): Promise<RecycleFolderResult> {
  const { actorId, projectId, folder, subtreeIds, recycledAt, recycledCaseCount, cases } = input
  let unfiledCaseCount = input.unfiledBefore
  let keptCaseCount = 0
  if (cases === 'delete') {
    const left = await tx
      .update(testCases)
      .set({ folderId: null })
      .where(
        and(eq(testCases.projectId, projectId), inArray(testCases.folderId, input.caseFolderIds), isNull(testCases.recycledAt)),
      )
    keptCaseCount = affectedRowCount(left)
    unfiledCaseCount += keptCaseCount
  }
  const cascadedFolderIds = subtreeIds.filter((id) => id !== folder.id)
  // WI-116: never stamp a folder a job is still building (the job guard keeps it out; defensive).
  await tx
    .update(folders)
    .set({ recycledAt, recycledBy: actorId })
    .where(and(inArray(folders.id, subtreeIds), isNull(folders.buildingJobId)))
  await recordAudit(
    {
      projectId,
      entityType: 'folder',
      entityId: folder.id,
      action: 'folder.recycled',
      actorId,
      oldValue: { name: folder.name, parentId: folder.parentId },
      metadata: {
        name: folder.name,
        parentId: folder.parentId,
        cascadedFolderIds,
        cascadedFolderCount: cascadedFolderIds.length,
        unfiledCaseCount,
        recycledCaseCount,
        cases,
      },
    },
    tx,
  )
  return { recycledFolderCount: subtreeIds.length, unfiledCaseCount, recycledCaseCount, keptCaseCount }
}

/**
 * WI-163 (and BUG-484, the dialog under-counting a large folder): the folder delete dialog's counts, from the server.
 * Same permission as the delete.
 */
export async function previewFolderRecycle(input: DeleteFolderInput): Promise<FolderRecyclePreview> {
  const { actorId, projectId, folderId } = input
  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'testCases', 'delete')
  const [existing] = await db
    .select({ id: folders.id })
    .from(folders)
    .where(and(eq(folders.id, folderId), eq(folders.projectId, projectId), isNull(folders.recycledAt)))
    .limit(1)
  if (!existing) {
    throw new TestCaseServiceError('Folder not found.', 'FOLDER_NOT_FOUND')
  }
  const subtreeIds = await resolveFolderAndDescendantIds(projectId, folderId)
  const [subfolders] = await db
    .select({ n: sql<number>`count(*)` })
    .from(folders)
    .where(and(inArray(folders.id, subtreeIds), ne(folders.id, folderId), isNull(folders.recycledAt)))
  const liveSubtreeIds = await liveFolderIds(subtreeIds)
  const rows = await db
    .select({ id: testCases.id, isArchived: testCases.isArchived })
    .from(testCases)
    .where(and(eq(testCases.projectId, projectId), inArray(testCases.folderId, liveSubtreeIds), isNull(testCases.recycledAt)))
  const withResults = await findCaseIdsWithRecordedResults(
    projectId,
    rows.map((row) => row.id),
  )
  return {
    subfolderCount: Number(subfolders?.n ?? 0),
    caseCount: rows.length,
    archivedCount: rows.filter((row) => row.isArchived).length,
    withResultsCount: withResults.size,
  }
}

/**
 * WI-163: the first run of a `recycle_folder` job. Checks the delete as recycleFolder does (the job's own hold on
 * the subtree passes), moves the subtree's already-binned cases to No folder (step 1, once, before any chunk) and
 * returns the cases to recycle: the same set as previewFolderRecycle.
 */
export async function planFolderRecycleJob(input: DeleteFolderInput & { exceptJobId: string }): Promise<{
  candidateIds: string[]
  binnedUnfiled: number
}> {
  const { actorId, projectId, folderId, exceptJobId } = input
  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'testCases', 'delete')
  await assertNoJobOnFolderTree({ projectId, folderId, exceptJobId })
  const [existing] = await db
    .select({ id: folders.id })
    .from(folders)
    .where(and(eq(folders.id, folderId), eq(folders.projectId, projectId), isNull(folders.recycledAt)))
    .limit(1)
  if (!existing) {
    throw new TestCaseServiceError('Folder not found.', 'FOLDER_NOT_FOUND')
  }
  const liveSubtreeIds = await liveFolderIds(await resolveFolderAndDescendantIds(projectId, folderId))
  const binnedUnfiled = await db.transaction((tx) => unfileBinnedCasesInFolders(tx, projectId, liveSubtreeIds))
  const candidateIds = await folderRecycleCandidateIds(projectId, liveSubtreeIds)
  return { candidateIds, binnedUnfiled }
}

/**
 * WI-163: the rest of a `recycle_folder` job. Step 2 recycles the planned cases chunk by chunk (Bulk Delete's runner:
 * cases with run results are kept, a retry resumes after the last committed chunk); steps 3-4 run in one final
 * transaction. A retry that finds the folder already in the bin has nothing left to do. If the job fails for good,
 * the cases it recycled stay in the bin with their folder still live, so Restore puts them back in place.
 */
export async function runFolderRecycleJob(
  input: ChunkedBulkInput & { folderId: string; jobId: string; binnedUnfiled: number },
): Promise<BulkCasesResult & { folder: RecycleFolderResult | null }> {
  const { actorId, projectId, folderId, jobId } = input
  const result: BulkCasesResult =
    (input.resume?.candidateIds.length ?? 0) > 0
      ? await recycleCasesBulk({ ...input, auditSource: 'folder_delete' })
      : { count: 0, skipped: [] }
  const [existing] = await db
    .select({ id: folders.id, name: folders.name, parentId: folders.parentId, recycledAt: folders.recycledAt })
    .from(folders)
    .where(and(eq(folders.id, folderId), eq(folders.projectId, projectId)))
    .limit(1)
  if (!existing) {
    throw new TestCaseServiceError('Folder not found.', 'FOLDER_NOT_FOUND')
  }
  if (existing.recycledAt) return { ...result, folder: null }
  await assertNoJobOnFolderTree({ projectId, folderId, exceptJobId: jobId })
  const subtreeIds = await resolveFolderAndDescendantIds(projectId, folderId)
  const caseFolderIds = await liveFolderIds(subtreeIds)
  const folder = await db.transaction((tx) =>
    finishFolderRecycle(tx, {
      actorId,
      projectId,
      folder: existing,
      subtreeIds,
      caseFolderIds,
      recycledAt: new Date(),
      unfiledBefore: input.binnedUnfiled,
      recycledCaseCount: result.count,
      cases: 'delete',
    }),
  )
  return { ...result, folder }
}

export async function restoreFolder(
  input: DeleteFolderInput & {
    /**
     * WI-163: restore the folders only and leave the cases deleted with them to a restore_folder job (the route, at
     * BULK_JOB_SYNC_THRESHOLD or more). Otherwise they come back in this request. BUG-499: the callback queues that
     * job inside this restore's transaction, before the folders are un-binned, so the folders and the job commit
     * together; if it throws (a project archived meanwhile: PROJECT_NOT_ACTIVE), nothing is restored.
     */
    deferCases?: (tx: ImportTx, restoredFolderIds: string[]) => Promise<{ id: string; status: 'queued' }>
  },
): Promise<RestoreFolderResult> {
  const { actorId, projectId, folderId } = input
  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'testCases', 'edit')

  const [existing] = await db
    .select({ id: folders.id, name: folders.name, parentId: folders.parentId, recycledAt: folders.recycledAt, buildingJobId: folders.buildingJobId })
    .from(folders)
    .where(and(eq(folders.id, folderId), eq(folders.projectId, projectId)))
    .limit(1)
  if (!existing) {
    throw new TestCaseServiceError('Folder not found.', 'FOLDER_NOT_FOUND')
  }
  // WI-116: a folder a job is still building is in no bin.
  if (!existing.recycledAt || existing.buildingJobId) {
    throw new RecycleBinServiceError('This folder is not in the recycle bin.', 'NOT_RECYCLED')
  }
  // BUG-264: not back into (or as) a folder a job still holds.
  await assertNoJobOnFolders({ projectId, folderIds: [folderId, existing.parentId] })

  const subtreeIds = await resolveFolderAndDescendantIds(projectId, folderId)
  const recycledSubtreeRows = await db
    .select({ id: folders.id })
    .from(folders)
    .where(and(inArray(folders.id, subtreeIds), sql`${folders.recycledAt} IS NOT NULL`, isNull(folders.buildingJobId)))
  const recycledSubtreeIds = recycledSubtreeRows.map((r) => r.id)

  // WI-163: the cases deleted with these folders: binned and still filed in one of them. A folder delete moves the
  // cases already in the bin to No folder, and a single restore while the folder is binned does too, so this is
  // exactly that set. Cases the delete kept (moved to No folder) stay there.
  const caseIds = input.deferCases ? [] : await binnedCaseIdsInFolders(projectId, recycledSubtreeIds)

  const { restoredCaseCount, job } = await db.transaction(async (tx) => {
    // BUG-499: the job first (it takes the project's lock and checks the project is active, BUG-324), then the folders.
    const job = input.deferCases ? await input.deferCases(tx, recycledSubtreeIds) : undefined
    // Folders first, so the cases see a live folder and keep it (a binned or missing one sends them to No folder).
    if (recycledSubtreeIds.length > 0) {
      await tx
        .update(folders)
        .set({ recycledAt: null, recycledBy: null })
        .where(inArray(folders.id, recycledSubtreeIds))
    }
    let restored = 0
    for (const chunk of chunkArray(caseIds, MAX_IN_LIST)) {
      const changed = await restoreCasesKeepingArchived(tx, projectId, chunk)
      restored += changed
      if (changed > 0) {
        await recordAudit(
          {
            projectId,
            entityType: 'test_case',
            entityId: chunk[0]!,
            action: 'case.bulk_restored',
            actorId,
            newValue: { count: changed },
            metadata: { caseIds: chunk, source: 'folder_restore', folderId },
          },
          tx,
        )
      }
    }
    await recordAudit(
      {
        projectId,
        entityType: 'folder',
        entityId: folderId,
        action: 'folder.restored',
        actorId,
        metadata: {
          name: existing.name,
          restoredFolderIds: recycledSubtreeIds,
          restoredCaseCount: restored,
          ...(job ? { casesByJob: true, jobId: job.id } : {}),
        },
      },
      tx,
    )
    return { restoredCaseCount: restored, job }
  })

  return {
    restoredFolderCount: recycledSubtreeIds.length,
    restoredCaseCount,
    restoredFolderIds: recycledSubtreeIds,
    ...(job ? { job } : {}),
  }
}

/** WI-163: binned cases filed in one of `folderIds` (the cases a folder delete sent to the bin with them). */
async function binnedCaseIdsInFolders(projectId: string, folderIds: string[]): Promise<string[]> {
  if (folderIds.length === 0) return []
  const ids: string[] = []
  for (const part of chunkArray(folderIds, MAX_IN_LIST)) {
    const rows = await db
      .select({ id: testCases.id })
      .from(testCases)
      .where(
        and(
          eq(testCases.projectId, projectId),
          inArray(testCases.folderId, part),
          isNotNull(testCases.recycledAt),
          isNull(testCases.buildingJobId),
        ),
      )
    ids.push(...rows.map((row) => row.id))
  }
  return ids
}

/**
 * WI-163: how many cases restoring this folder brings back (the route's inline-or-job choice). Same checks as
 * restoreFolder's reads: the folder is in this project and in the bin.
 */
export async function countFolderRestoreCases(input: DeleteFolderInput): Promise<number> {
  const { actorId, projectId, folderId } = input
  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'testCases', 'edit')
  const [existing] = await db
    .select({ id: folders.id, recycledAt: folders.recycledAt, buildingJobId: folders.buildingJobId })
    .from(folders)
    .where(and(eq(folders.id, folderId), eq(folders.projectId, projectId)))
    .limit(1)
  if (!existing) {
    throw new TestCaseServiceError('Folder not found.', 'FOLDER_NOT_FOUND')
  }
  if (!existing.recycledAt || existing.buildingJobId) {
    throw new RecycleBinServiceError('This folder is not in the recycle bin.', 'NOT_RECYCLED')
  }
  const subtreeIds = await resolveFolderAndDescendantIds(projectId, folderId)
  const recycled = await db
    .select({ id: folders.id })
    .from(folders)
    .where(and(inArray(folders.id, subtreeIds), isNotNull(folders.recycledAt), isNull(folders.buildingJobId)))
  return (await binnedCaseIdsInFolders(projectId, recycled.map((row) => row.id))).length
}

/**
 * WI-163: the first run of a restore_folder job: the binned cases filed in the folders the restore brought back
 * (`restoredFolderIds`, written by the route; now live, held by the job).
 */
export async function planFolderRestoreJob(input: {
  actorId: string
  projectId: string
  folderIds: string[]
}): Promise<string[]> {
  await assertProjectExists(input.projectId)
  await assertPermission(input.actorId, input.projectId, 'testCases', 'edit')
  return binnedCaseIdsInFolders(input.projectId, input.folderIds)
}

// ---------------------------------------------------------------------------
// Cases — reads
// ---------------------------------------------------------------------------

/**
 * Recursively resolve a folder id to itself + every descendant folder id.
 * Mirrors the frontend prototype's casesInFolder() forward-parentId-chain
 * walk (apps/web/src/fresh/data/demo-model.ts) so folder-scoped listing
 * behaves identically once CasesScreen.tsx is wired to this API.
 */
export async function resolveFolderAndDescendantIds(
  projectId: string,
  folderId: string,
): Promise<string[]> {
  const allFolders = await db
    .select({ id: folders.id, parentId: folders.parentId })
    .from(folders)
    .where(eq(folders.projectId, projectId))

  const childrenByParent = new Map<string, string[]>()
  for (const f of allFolders) {
    if (!f.parentId) continue
    const list = childrenByParent.get(f.parentId) ?? []
    list.push(f.id)
    childrenByParent.set(f.parentId, list)
  }

  const result: string[] = []
  const queue = [folderId]
  while (queue.length > 0) {
    const current = queue.shift() as string
    result.push(current)
    const children = childrenByParent.get(current) ?? []
    queue.push(...children)
  }
  return result
}

/**
 * IDs only — one indexed project-scoped query. Callers must already have
 * authorized the enclosing operation. `folderId` of `__unfiled__` or `null`
 * means folder_id IS NULL; omit it for every non-archived case in the project.
 */
/**
 * The library (active) cases of a project or of a folder subtree (`null` / `'__unfiled__'` = Unfiled), as
 * conditions on `test_cases`; null when the folder has no subtree (nothing matches).
 */
async function activeCaseConditions(projectId: string, folderId?: string | null): Promise<SQL[] | null> {
  const conditions = [eq(testCases.projectId, projectId), eq(testCases.isArchived, false)]
  if (folderId === '__unfiled__' || folderId === null) {
    conditions.push(sql`${testCases.folderId} IS NULL`)
  } else if (folderId) {
    const folderIds = await resolveFolderAndDescendantIds(projectId, folderId)
    if (folderIds.length === 0) return null
    conditions.push(inArray(testCases.folderId, folderIds))
  }
  return conditions
}

export async function listActiveCaseIds(
  projectId: string,
  folderId?: string | null,
): Promise<string[]> {
  const conditions = await activeCaseConditions(projectId, folderId)
  if (!conditions) return []
  const rows = await db
    .select({ id: testCases.id })
    .from(testCases)
    .where(and(...conditions))
    .orderBy(asc(testCases.position), asc(testCases.createdAt))
  return rows.map((row) => row.id)
}

/** COUNT(*) equivalent of listActiveCaseIds — used for enqueue-vs-sync. */
export async function countActiveCases(
  projectId: string,
  folderId?: string | null,
): Promise<number> {
  const conditions = await activeCaseConditions(projectId, folderId)
  if (!conditions) return 0
  const [row] = await db
    .select({ n: sql<number>`COUNT(*)` })
    .from(testCases)
    .where(and(...conditions))
  return Number(row?.n ?? 0)
}

/**
 * Test Cases' keyword search: title or case key contains the text, case-insensitive, with `\ % _` taken
 * literally. One condition shared by listCases and the case picker (large-project-pickers task-01), so
 * "select all N results" selects exactly the rows shown. `keyword` is already trimmed and non-empty.
 */
export function caseKeywordCondition(keyword: string): SQL {
  const like = `%${keyword.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')}%`.toLowerCase()
  return sql`(LOWER(${testCases.title}) LIKE ${like} OR LOWER(${testCases.caseRef}) LIKE ${like})`
}

function linkedCaseIdsSubquery(requirementId: string) {
  return db
    .select({ id: caseRequirements.testCaseId })
    .from(caseRequirements)
    .where(eq(caseRequirements.requirementId, requirementId))
}

/**
 * List cases for a project. Callers may request a bounded page for phased
 * loading; omitting limit preserves the original unbounded response for
 * exports and other full-list callers. CasesScreen now fetches the visible
 * page on demand (PERF-3a) — it no longer drains every page into memory.
 *
 * Returns full CaseDetail rows (steps, tags, preconditions, description)
 * rather than thin summaries — changed during the Cases screen-wiring pass:
 * the screen renders step content and tag chips directly from its in-memory
 * case list, so a summary-only list would force an N+1 per-case detail fetch
 * on every project load. One extra step-rows query here (which the previous
 * step-*count* implementation already paid) is far cheaper.
 */
export async function listCases(
  requested: ListCasesInput,
): Promise<{ cases: CaseDetail[]; hasMore: boolean; next: { offset: number } | null; total: number }> {
  const externalRef = requested.externalRef
  const input: ListCasesInput = externalRef
    ? {
        actorId: requested.actorId,
        projectId: requested.projectId,
        includeArchived: true,
        limit: requested.limit,
        offset: requested.offset,
        externalRef,
      }
    : requested
  const { actorId, projectId, folderId, includeArchived } = input
  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'testCases', 'view')

  const conditions = [eq(testCases.projectId, projectId), isNull(testCases.recycledAt)]
  if (externalRef) {
    conditions.push(eq(testCases.externalSource, externalRef.externalSource), eq(testCases.externalId, externalRef.externalId))
  }
  // Recycle-bin rows never appear here (they have their own lister). `__archived__`
  // is archived-only and non-recycled; otherwise honour includeArchived (default: hide archived).
  if (folderId === '__archived__') {
    conditions.push(eq(testCases.isArchived, true))
  } else if (!includeArchived) {
    conditions.push(eq(testCases.isArchived, false))
  }

  let folderIds: string[] | undefined
  if (folderId && folderId !== '__archived__') {
    if (folderId === '__unfiled__') {
      folderIds = undefined // handled by a separate null check below
    } else {
      folderIds = await resolveFolderAndDescendantIds(projectId, folderId)
    }
  }

  if (folderId === '__unfiled__') {
    conditions.push(sql`${testCases.folderId} IS NULL`)
  } else if (folderIds) {
    conditions.push(inArray(testCases.folderId, folderIds))
  }

  if (input.statusChip && input.statusChip !== 'all') {
    conditions.push(eq(testCases.lastResult, input.statusChip))
  }

  if (input.missingRequiredFields) {
    const missingIds = await listCaseIdsMissingRequiredFields(projectId)
    if (missingIds.length === 0) {
      return { cases: [], hasMore: false, next: null, total: 0 }
    }
    conditions.push(inArray(testCases.id, missingIds))
  }

  const keyword = input.keyword?.trim()
  if (keyword) conditions.push(caseKeywordCondition(keyword))

  // N-BUG-18: filter by id only, so the project, recycled and archived conditions above still decide which cases count.
  if (input.linkedToRequirement) {
    conditions.push(inArray(testCases.id, linkedCaseIdsSubquery(input.linkedToRequirement)))
  }
  if (input.notLinkedToRequirement) {
    conditions.push(notInArray(testCases.id, linkedCaseIdsSubquery(input.notLinkedToRequirement)))
  }

  const needsAssigneeJoin = Boolean(
    input.filter?.groups.some((g) => g.conditions.some((c) => c.field === 'assignee')),
  )

  const customFieldIds = [
    ...new Set(
      (input.filter?.groups ?? []).flatMap((g) =>
        g.conditions.map((c) => c.field).filter((id) => !getCaseField(id)),
      ),
    ),
  ]
  if (customFieldIds.length > MAX_CUSTOM_FIELD_CONDITIONS) {
    throw new TestCaseServiceError(
      `At most ${MAX_CUSTOM_FIELD_CONDITIONS} custom-field conditions are allowed.`,
      'INVALID_INPUT',
    )
  }
  let extraFields = undefined
  if (customFieldIds.length > 0) {
    const assigned = await listAssignedFieldDefinitions(actorId, projectId)
    const byId = new Map(assigned.map((f) => [f.id, f]))
    const missing = customFieldIds.filter((id) => !byId.has(id))
    if (missing.length > 0) {
      throw new TestCaseServiceError(`Unknown filter field: ${missing[0]}`, 'INVALID_INPUT')
    }
    extraFields = customFieldsToFilterDefs(customFieldIds.map((id) => byId.get(id)!))
    // BUG-177: each Multi-Select value is one JSON_CONTAINS in an OR; keep that OR bounded.
    const multiIds = new Set(extraFields.filter((f) => f.type === 'multiEnum').map((f) => f.id))
    for (const cond of input.filter!.groups.flatMap((g) => g.conditions)) {
      if (multiIds.has(cond.field) && new Set(parseMultiNeedles(cond.value)).size > MAX_MULTI_ENUM_VALUES) {
        throw new TestCaseServiceError(
          `At most ${MAX_MULTI_ENUM_VALUES} values are allowed in one Multi-Select filter condition.`,
          'INVALID_INPUT',
        )
      }
    }
  }

  const predicateSql = input.filter
    ? filterGroupSetToSql(
        input.filter,
        {
          title: testCases.title,
          caseKey: testCases.caseRef,
          caseId: testCases.id,
          priority: testCases.priority,
          type: testCases.type,
          assignee: needsAssigneeJoin ? users.name : testCases.assignedTo,
          tags: testCases.tags,
          status: testCases.lastResult,
        },
        { mode: 'cases', emptyMeans: 'all', extraFields },
      )
    : undefined
  if (predicateSql) conditions.push(predicateSql)

  const where = and(...conditions)

  const countQuery = needsAssigneeJoin
    ? db.select({ n: sql<number>`count(*)` }).from(testCases).leftJoin(users, eq(testCases.assignedTo, users.id)).where(where)
    : db.select({ n: sql<number>`count(*)` }).from(testCases).where(where)
  const [countRow] = await countQuery
  const total = Number(countRow?.n ?? 0)

  // Default stays position, createdAt (then id, so ties have one order: BUG-188's
  // move renumbers ties around its anchor in this same order).
  // Priority uses MySQL ENUM declaration order (critical < high < medium < low),
  // matching the client PRIORITY_RANK ascending order.
  const dir = input.sortDir === 'desc' ? desc : asc
  const orderByClauses =
    input.sortBy === 'title'
      ? [dir(testCases.title), asc(testCases.id)]
      : input.sortBy === 'priority'
        ? [dir(testCases.priority), asc(testCases.position), asc(testCases.id)]
        : input.sortBy === 'updatedAt'
          ? [dir(testCases.updatedAt), asc(testCases.id)]
          : [asc(testCases.position), asc(testCases.createdAt), asc(testCases.id)]

  const selectQuery = needsAssigneeJoin
    ? db.select({ case: testCases }).from(testCases).leftJoin(users, eq(testCases.assignedTo, users.id)).where(where).orderBy(...orderByClauses)
    : db.select().from(testCases).where(where).orderBy(...orderByClauses)

  const rawRows =
    input.limit === undefined
      ? await selectQuery
      : await selectQuery.limit(input.limit).offset(input.offset ?? 0)
  const rows = needsAssigneeJoin
    ? (rawRows as { case: typeof testCases.$inferSelect }[]).map((r) => r.case)
    : (rawRows as (typeof testCases.$inferSelect)[])

  if (rows.length === 0) return { cases: [], hasMore: false, next: null, total }

  const stepRows = await db
    .select()
    .from(testCaseSteps)
    .where(
      inArray(
        testCaseSteps.testCaseId,
        rows.map((r) => r.id),
      ),
    )
    .orderBy(testCaseSteps.position)
  const stepsByCase = new Map<string, typeof stepRows>()
  for (const s of stepRows) {
    const list = stepsByCase.get(s.testCaseId) ?? []
    list.push(s)
    stepsByCase.set(s.testCaseId, list)
  }

  // Attach case comments in one extra batch query (no N+1) — same reasoning as
  // the step-rows batch above. General (step id null) + step comments come back
  // together; the client splits them per the single-table design.
  const commentsByCase = await loadCaseComments(rows.map((r) => r.id))

  // Attach linked requirement ids in one extra batch query (no N+1) — same
  // reasoning as the step-rows / comments batches above.
  const requirementIdsByCase = await loadRequirementIdsByCase(rows.map((r) => r.id))
  const defectIdsByCase = await loadDefectIdsByCase(rows.map((r) => r.id))
  const people = await loadUsersById(rows.flatMap((r) => [r.assignedTo, r.createdBy]))

  const cases = rows.map((row) => {
    const steps = stepsByCase.get(row.id) ?? []
    return {
      ...toCaseSummary(
        row,
        steps.length,
        row.assignedTo ? (people.get(row.assignedTo)?.name ?? null) : null,
      ),
      preconditions: row.preconditions,
      description: row.description,
      template: row.template,
      stepsText: row.stepsText,
      expectedResultText: row.expectedResultText,
      automationStatus: row.automationStatus as CaseDetail['automationStatus'],
      tags: (row.tags as string[]) ?? [],
      createdBy: row.createdBy,
      ...creatorFields(row.createdBy, people),
      steps: steps.map((s) => ({
        id: s.id,
        position: s.position,
        action: s.action,
        expectedResult: s.expectedResult,
      })),
      comments: commentsByCase.get(row.id) ?? [],
      requirementIds: requirementIdsByCase.get(row.id) ?? [],
      defectIds: defectIdsByCase.get(row.id) ?? [],
    }
  })
  // BUG-433: more pages only when this page ends before the total (a full last page has none). Without a limit
  // the offset isn't applied, so the page is everything.
  const end = (input.limit === undefined ? 0 : input.offset ?? 0) + rows.length
  const hasMore = input.limit !== undefined && end < total
  return {
    cases,
    hasMore,
    /** WI-190: the query parameters of the next page, or null on the last. */
    next: hasMore ? { offset: end } : null,
    total,
  }
}

export async function getCase(
  actorId: string,
  projectId: string,
  caseId: string,
): Promise<CaseDetail> {
  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'testCases', 'view')

  const [row] = await db
    .select()
    .from(testCases)
    // WI-116: a case a job is still building isn't there yet.
    .where(and(eq(testCases.id, caseId), eq(testCases.projectId, projectId), isNull(testCases.buildingJobId)))
    .limit(1)

  if (!row) {
    throw new TestCaseServiceError('Test case not found.', 'CASE_NOT_FOUND')
  }

  const stepRows = await db
    .select()
    .from(testCaseSteps)
    .where(eq(testCaseSteps.testCaseId, caseId))
    .orderBy(testCaseSteps.position)

  const commentsByCase = await loadCaseComments([caseId])
  const requirementIdsByCase = await loadRequirementIdsByCase([caseId])
  const defectIdsByCase = await loadDefectIdsByCase([caseId])
  const people = await loadUsersById([row.assignedTo, row.createdBy])

  return {
    ...toCaseSummary(
      row,
      stepRows.length,
      row.assignedTo ? (people.get(row.assignedTo)?.name ?? null) : null,
    ),
    preconditions: row.preconditions,
    description: row.description,
    template: row.template,
    stepsText: row.stepsText,
    expectedResultText: row.expectedResultText,
    automationStatus: row.automationStatus as CaseDetail['automationStatus'],
    tags: (row.tags as string[]) ?? [],
    createdBy: row.createdBy,
    ...creatorFields(row.createdBy, people),
    steps: stepRows.map((s) => ({
      id: s.id,
      position: s.position,
      action: s.action,
      expectedResult: s.expectedResult,
    })),
    comments: commentsByCase.get(caseId) ?? [],
    requirementIds: requirementIdsByCase.get(caseId) ?? [],
    defectIds: defectIdsByCase.get(caseId) ?? [],
  }
}

// ---------------------------------------------------------------------------
// Cases — writes
// ---------------------------------------------------------------------------

/** WI-93: an import's explicit case ref is already used in the project. */
function takenCaseRefError(ref: string): TestCaseServiceError {
  return new TestCaseServiceError(`Case reference ${ref} already exists in this project.`, 'DUPLICATE_CASE_REF')
}

/** WI-99: the project's case with this import id: its id, ref and recycle state (archived and recycled included). */
export async function findCaseByExternalRef(
  projectId: string,
  ref: ExternalRef,
): Promise<{ id: string; caseRef: string; recycledAt: Date | null } | null> {
  const [row] = await db
    .select({ id: testCases.id, caseRef: testCases.caseRef, recycledAt: testCases.recycledAt })
    .from(testCases)
    .where(and(eq(testCases.projectId, projectId), eq(testCases.externalSource, ref.externalSource), eq(testCases.externalId, ref.externalId)))
    .limit(1)
  return row ?? null
}

/** WI-90: the id of the project's case with this import id (archived and recycled included, as the unique index). */
async function findCaseIdByExternalRef(projectId: string, ref: ExternalRef): Promise<string | null> {
  const [row] = await db
    .select({ id: testCases.id })
    .from(testCases)
    .where(and(eq(testCases.projectId, projectId), eq(testCases.externalSource, ref.externalSource), eq(testCases.externalId, ref.externalId)))
    .limit(1)
  return row?.id ?? null
}

/** WI-135: a Text body counts as sent when it holds text; null and '' are stored as NULL. */
function textBody(value: string | null | undefined): string | null {
  return value == null || value === '' ? null : value
}

/** WI-135 (D3): a Text case has no step rows; a Steps case has no Text bodies. */
function assertTemplateContent(
  template: CaseTemplate,
  stepCount: number,
  stepsText: string | null | undefined,
  expectedResultText: string | null | undefined,
): void {
  if (template === 'text' && stepCount > 0) {
    throw new TestCaseServiceError(
      'A Text case has no step rows; send stepsText and expectedResultText instead.',
      'TEMPLATE_MISMATCH',
    )
  }
  if (template === 'steps' && (textBody(stepsText) !== null || textBody(expectedResultText) !== null)) {
    throw new TestCaseServiceError('stepsText and expectedResultText need template: text.', 'TEMPLATE_MISMATCH')
  }
}

export async function createCase(input: CreateCaseInput): Promise<CaseDetail & ExistingFlag> {
  const {
    actorId,
    projectId,
    folderId,
    title,
    priority = 'medium',
    type = 'functional',
    preconditions,
    description,
    tags = [],
    assignedTo,
    steps = [],
    template = 'steps',
    customFieldValues = {},
  } = input

  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'testCases', 'create')
  assertTemplateContent(template, steps.length, input.stepsText, input.expectedResultText)
  const externalRef = input.automationRef ?? readExternalRef(input)
  const importSupplied = [
    ...(input.importCaseRef !== undefined ? ['caseRef'] : []),
    ...suppliedImportFields(input, ['createdAt', 'createdBy', 'updatedAt', 'externalSource', 'externalId']),
  ]
  if (importSupplied.length > 0) await assertImportWrite(actorId)
  // BUG-300: a newly chosen owner must be an active project member, as bulk Assign requires (WI-48).
  // A duplicate or copy carries its source case's owner, and an import its own, so those may be non-members,
  // active or not, but must still be users of the project's organisation (BUG-556): else UNKNOWN_USER.
  const ownerCarriedOver =
    input.creationSource === 'duplicate' ||
    input.creationSource === 'copy' ||
    importSupplied.length > 0 ||
    input.ownerFromImport === true
  if (!ownerCarriedOver) await assertAssignableMember(projectId, assignedTo)
  else if (assignedTo != null) await assertOwnerInProjectOrg(projectId, assignedTo)
  // WI-94: an import's original author and dates, written as given.
  const importDates = readImportDates(input)
  if (input.createdBy !== undefined) await assertUsersInActorOrg(actorId, [input.createdBy])
  // WI-90: a re-sent create with the same import id returns the case it made, in the getCase shape.
  if (externalRef) {
    const foundId = await findCaseIdByExternalRef(projectId, externalRef)
    if (foundId) return { ...(await getCase(actorId, projectId, foundId)), existing: true }
  }
  // WI-93: an import's own ref. Recycled and archived cases still own theirs.
  let importRef: { ref: string; number: number } | null = null
  if (input.importCaseRef !== undefined) {
    const parsed = parseCaseRef(input.importCaseRef)
    if (!parsed.ok) throw new TestCaseServiceError(parsed.error, 'INVALID_INPUT')
    importRef = { ref: parsed.ref, number: parsed.number }
    const [taken] = await db
      .select({ id: testCases.id })
      .from(testCases)
      .where(and(eq(testCases.projectId, projectId), eq(testCases.caseRef, importRef.ref)))
      .limit(1)
    if (taken) throw takenCaseRefError(importRef.ref)
  }

  if (folderId) {
    const [folder] = await db
      .select({ id: folders.id })
      .from(folders)
      .where(and(eq(folders.id, folderId), eq(folders.projectId, projectId), liveOrBuiltBy(folders, input.buildingJobId)))
      .limit(1)
    if (!folder) {
      throw new TestCaseServiceError('Folder not found.', 'FOLDER_NOT_FOUND')
    }
  }
  // BUG-264 (testlane-shared.mdc §1): not into a folder a copy, move or import job still fills; its own writes pass.
  await assertNoJobOnFolders({ projectId, folderIds: [folderId], exceptJobId: input.exceptJobId })

  const newCaseId = createId()
  const customFieldRows = await prepareFieldValueRowsForProject(
    projectId,
    newCaseId,
    customFieldValues,
    { skipRequiredCheck: input.creationSource != null, preloadedFields: input.preloadedFields },
  )

  const insertedSteps: NewTestCaseStep[] = steps.map((s, i) => ({
    id: createId(),
    testCaseId: newCaseId,
    position: i + 1,
    action: s.action,
    expectedResult: s.expectedResult ?? null,
  }))

  let caseRef: string
  try {
    caseRef = await db.transaction(async (tx) => {
      let ref: string
      if (importRef) {
        // Before the insert, on this transaction: an organic create can't mint this number in between.
        await tx.execute(sql`
          INSERT INTO ref_counters (project_id, entity_type, next_value)
          VALUES (${projectId}, 'case', ${importRef.number + 1})
          ON DUPLICATE KEY UPDATE next_value = GREATEST(next_value, ${importRef.number + 1})
        `)
        ref = importRef.ref
      } else {
        ref = input.caseRef ?? (await generateCaseRef(tx, projectId))
      }

      const [maxPosRow] = await tx
        .select({ maxPos: sql<number>`COALESCE(MAX(${testCases.position}), 0)` })
        .from(testCases)
        .where(eq(testCases.projectId, projectId))
      const nextPosition = Number(maxPosRow?.maxPos ?? 0) + 1

      const newCase: NewTestCase = {
        id: newCaseId,
        caseRef: ref,
        projectId,
        folderId: folderId ?? null,
        title,
        priority,
        type,
        preconditions: preconditions ?? null,
        description: description ?? null,
        template,
        stepsText: template === 'text' ? textBody(input.stepsText) : null,
        expectedResultText: template === 'text' ? textBody(input.expectedResultText) : null,
        tags,
        assignedTo: assignedTo ?? null,
        createdBy: input.createdBy ?? actorId,
        position: nextPosition,
        ...(input.automationStatus ? { automationStatus: input.automationStatus } : {}),
        ...(input.isArchived ? { isArchived: true } : {}),
        ...importDates,
        ...(externalRef ?? {}),
        ...(input.buildingJobId ? buildingCaseValues(input.buildingJobId) : {}),
      }
      await tx.insert(testCases).values(newCase)
      if (customFieldRows.length > 0) {
        await tx.insert(caseCustomFieldValues).values(customFieldRows)
      }

      if (insertedSteps.length > 0) {
        await tx.insert(testCaseSteps).values(insertedSteps)
      }

      await recordAudit(
        {
          projectId,
          entityType: 'test_case',
          entityId: newCaseId,
          action: 'case.created',
          actorId,
          newValue: { caseRef: ref, title, priority, type, folderId: folderId ?? null },
          ...(input.automationRef
            ? { metadata: { automation: true, ...input.automationRef } }
            : importSupplied.length > 0
              ? { metadata: importAuditMetadata(undefined, { importSupplied, ...(externalRef ?? {}) }) }
              : {}),
        },
        tx,
      )

      return ref
    })
  } catch (err: unknown) {
    if (isLockTimeoutError(err)) {
      throw new TestCaseServiceError(
        'Timed out acquiring the case reference counter lock. Try again.',
        'REF_COUNTER_TIMEOUT',
      )
    }
    // WI-90: a concurrent create with the same import id won the race; return its case, not a ref conflict.
    if (externalRef && isDuplicateKeyOn(err, 'tc_project_external_unique')) {
      const foundId = await findCaseIdByExternalRef(projectId, externalRef)
      if (foundId) return { ...(await getCase(actorId, projectId, foundId)), existing: true }
    }
    // WI-93: an explicit ref taken between the pre-check and the insert.
    if (importRef && isDuplicateKeyOn(err, 'tc_project_ref_unique')) throw takenCaseRefError(importRef.ref)
    if (isDuplicateKeyError(err)) {
      throw new TestCaseServiceError('Duplicate case reference conflict. Try again.', 'DUPLICATE_CASE_REF')
    }
    const message = err instanceof Error ? err.message : String(err)
    logger.error('[TestCaseService] createCase transaction failed', { projectId, error: message })
    throw new TestCaseServiceError(`Case creation failed: ${message}`, 'TRANSACTION_FAILED')
  }

  logger.info('[TestCaseService] case created', { caseId: newCaseId, caseRef, projectId })

  const [row] = await db
    .select()
    .from(testCases)
    .where(and(eq(testCases.id, newCaseId), eq(testCases.projectId, projectId)))
    .limit(1)
  if (!row) {
    throw new TestCaseServiceError('Test case not found after create.', 'CASE_NOT_FOUND')
  }

  const creator = await loadUsersById([row.createdBy])

  return {
    ...toCaseSummary(row, insertedSteps.length),
    preconditions: row.preconditions,
    description: row.description,
    template: row.template,
    stepsText: row.stepsText,
    expectedResultText: row.expectedResultText,
    automationStatus: row.automationStatus as CaseDetail['automationStatus'],
    tags: (row.tags as string[]) ?? [],
    createdBy: row.createdBy,
    ...creatorFields(row.createdBy, creator),
    steps: insertedSteps.map((s) => ({
      id: s.id!,
      position: s.position,
      action: s.action,
      expectedResult: s.expectedResult ?? null,
    })),
    comments: [],
    requirementIds: [],
    defectIds: [],
  }
}

const TRUE_IMPORT_LITERALS = new Set(['true', 'yes', 'y', '1', 'on'])
const FALSE_IMPORT_LITERALS = new Set(['false', 'no', 'n', '0', 'off'])

function convertImportedCustomFieldValue(
  field: Pick<AdminCustomFieldSummary, 'name' | 'type'>,
  rawValue: string,
): CustomFieldInputValue {
  const value = rawValue.trim()
  if (!value) return field.type === 'Multi-Select' ? [] : ''
  switch (field.type) {
    case 'Boolean': {
      const normalized = value.toLowerCase()
      if (TRUE_IMPORT_LITERALS.has(normalized)) return true
      if (FALSE_IMPORT_LITERALS.has(normalized)) return false
      throw new TestCaseServiceError(
        `Invalid boolean "${rawValue}" for custom field "${field.name}". Use true/false, yes/no, y/n, 1/0, or on/off.`,
        'INVALID_INPUT',
      )
    }
    case 'Number (integer)': {
      if (!/^[+-]?\d+$/.test(value)) {
        throw new TestCaseServiceError(`Invalid integer "${rawValue}" for custom field "${field.name}".`, 'INVALID_INPUT')
      }
      const number = Number(value)
      if (!Number.isSafeInteger(number)) {
        throw new TestCaseServiceError(`Invalid integer "${rawValue}" for custom field "${field.name}".`, 'INVALID_INPUT')
      }
      return number
    }
    case 'Number (float)': {
      const number = Number(value)
      if (!Number.isFinite(number)) {
        throw new TestCaseServiceError(`Invalid number "${rawValue}" for custom field "${field.name}".`, 'INVALID_INPUT')
      }
      return number
    }
    case 'Multi-Select':
      return value
        .split(';')
        .map((item) => item.trim())
        .filter(Boolean)
    default:
      return value
  }
}

/**
 * Resolve / ensure staged custom fields once per import session (or once per
 * legacy single-shot call). Session batches reuse the returned maps.
 */
export async function resolveImportCustomFields(input: {
  actorId: string
  projectId: string
  newCustomFields?: ImportNewCustomField[]
}): Promise<ResolvedImportFields> {
  const { actorId, projectId, newCustomFields = [] } = input
  const assignedFields = await listAssignedFieldDefinitions(actorId, projectId)
  const fieldById = new Map(assignedFields.map((field) => [field.id, field]))
  const [project] = await db
    .select({ orgId: projects.orgId })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1)
  if (!project) {
    throw new TestCaseServiceError('Project not found.', 'PROJECT_NOT_FOUND')
  }
  const stagedFieldIdByKey = new Map<string, string>()
  const stagedFieldErrorByKey = new Map<string, string>()
  const resolvedDefinitionBySignature = new Map<
    string,
    { field?: AdminCustomFieldSummary; error?: string }
  >()
  const definitionByKey = new Map<string, ImportNewCustomField>()
  const createdFieldIds: string[] = []

  for (const definition of newCustomFields) {
    const previous = definitionByKey.get(definition.mappingKey)
    if (
      previous &&
      (previous.name !== definition.name ||
        previous.type !== definition.type ||
        (previous.required ?? false) !== (definition.required ?? false))
    ) {
      stagedFieldErrorByKey.set(
        definition.mappingKey,
        `Staged custom field key "${definition.mappingKey}" has conflicting definitions.`,
      )
      continue
    }
    definitionByKey.set(definition.mappingKey, definition)
  }

  for (const definition of definitionByKey.values()) {
    if (stagedFieldErrorByKey.has(definition.mappingKey)) continue
    const signature = `${definition.name}\u0000${definition.type}`
    let resolved = resolvedDefinitionBySignature.get(signature)
    if (!resolved) {
      try {
        const { created, assigned, ...field } = await ensureFieldExists({
          actorId,
          projectId,
          orgId: project.orgId,
          name: definition.name,
          type: definition.type,
          required: definition.required ?? false,
          enabled: true,
          inNewProjects: false,
          projectIds: [projectId],
          values: definition.values,
          asDropdown: definition.asDropdown,
        })
        // A reused org field (BUG-336) gains the staged field's options, as a new one would start with them.
        if (assigned && definition.values?.length && (field.type === 'Multi-Select' || field.asDropdown)) {
          await appendImportFieldOptions({ actorId, projectId, additions: [{ fieldId: field.id, values: definition.values }] })
          field.values = Array.from(new Set([...(field.values ?? []), ...definition.values.map((value) => value.trim()).filter(Boolean)]))
        }
        resolved = { field }
        fieldById.set(field.id, field)
        // Put on the project by this import (created, or an org field assigned), never a name comparison.
        if (created || assigned) createdFieldIds.push(field.id)
      } catch (err) {
        // BUG-558 (D5): the org-wide refusal doesn't name a field, and each row shows it as is: name it, as the
        // by-name import does.
        resolved = {
          error:
            err instanceof CustomFieldServiceError && err.code === 'INSUFFICIENT_PERMISSIONS'
              ? `Custom field "${definition.name}" not created: ${err.message}`
              : err instanceof Error
                ? err.message
                : String(err),
        }
      }
      resolvedDefinitionBySignature.set(signature, resolved)
    }
    if (resolved.field) {
      stagedFieldIdByKey.set(definition.mappingKey, resolved.field.id)
    } else {
      stagedFieldErrorByKey.set(
        definition.mappingKey,
        resolved.error ?? `Could not resolve custom field "${definition.name}".`,
      )
    }
  }

  return { fieldById, stagedFieldIdByKey, stagedFieldErrorByKey, createdFieldIds }
}

/**
 * Create-only CSV import. One request is one data transaction: refs are minted
 * in a short transaction first, then cases/steps/values write without holding
 * `ref_counters` FOR UPDATE. A failed write falls back to per-row createCase
 * and reports fallbackRowCount. Import does not write case_versions.
 */
/**
 * `folderId\u0000title` for every non-archived case: the everyday import's duplicate guard. WI-116: with
 * `buildingJobId`, the job's own hidden cases count too, so a resumed chunk never re-creates a row an earlier attempt
 * of the same job wrote.
 */
async function loadOccupiedCaseKeys(projectId: string, buildingJobId?: string): Promise<Set<string>> {
  const existingCases = await db
    .select({ folderId: testCases.folderId, title: testCases.title })
    .from(testCases)
    .where(
      and(
        eq(testCases.projectId, projectId),
        buildingJobId
          ? or(eq(testCases.isArchived, false), eq(testCases.buildingJobId, buildingJobId))
          : eq(testCases.isArchived, false),
      ),
    )
  const occupied = new Set<string>()
  for (const row of existingCases) {
    occupied.add(`${row.folderId ?? '__unfiled__'}\u0000${row.title}`)
  }
  return occupied
}

/**
 * Read the project's folders and (everyday mode) case titles once for a whole
 * import session, so a batch costs its inserts and nothing proportional to the
 * project (WI-58). Folders are merged into `folderIdByPath`; paths the session
 * already holds win.
 */
export async function loadImportLookups(input: {
  actorId: string
  projectId: string
  migrationMode: boolean
  folderIdByPath: Map<string, string>
  /**
   * WI-116: the CSV import job. Its own hidden folders are seeded with the live ones (a folder a chunk made before it
   * failed is in no chunk result, and `listFolders` leaves it out), and its hidden cases count as occupied.
   */
  buildingJobId?: string
}): Promise<{ occupied: Set<string> | null }> {
  const { folders: existingFolders } = await listFolders(input.actorId, input.projectId)
  const building = input.buildingJobId
    ? await db
        .select({ id: folders.id, name: folders.name, parentId: folders.parentId, position: folders.position })
        .from(folders)
        .where(and(eq(folders.projectId, input.projectId), eq(folders.buildingJobId, input.buildingJobId)))
    : []
  seedFolderPathCache(input.folderIdByPath, [...existingFolders, ...building])
  return { occupied: input.migrationMode ? null : await loadOccupiedCaseKeys(input.projectId, input.buildingJobId) }
}

/** WI-116: a live row, or one the given job is still building (its own folders); nothing else recycled. */
function liveOrBuiltBy(table: typeof folders, buildingJobId: string | undefined): SQL | undefined {
  return buildingJobId ? or(isNull(table.recycledAt), eq(table.buildingJobId, buildingJobId)) : isNull(table.recycledAt)
}

export async function importCases(input: ImportCasesInput): Promise<ImportCasesResult> {
  const {
    actorId,
    projectId,
    rows,
    newCustomFields = [],
    resolvedFields: preResolved,
    assignedFields: sessionAssignedFields,
    importId,
    batchIndex,
    rowNumberOffset = 0,
    migrationMode = false,
    splitMarkedSteps = true,
    testinyCsvLayout = false,
    folderIdByPath,
    foldersSeeded = false,
    occupied: sessionOccupied,
    onCommit,
  } = input
  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'testCases', 'create')

  const errors: ImportCasesResult['errors'] = []
  const invalidRows = new Set<number>()
  const { fieldById, stagedFieldIdByKey, stagedFieldErrorByKey } =
    preResolved ??
    (await resolveImportCustomFields({ actorId, projectId, newCustomFields }))

  const normalizedRows = rows.map((row, index) => {
    const rowNumber = rowNumberOffset + index + 1
    const title = row.title.trim()
    const folder = row.folder?.trim() || undefined
    const steps = row.steps?.trim() || undefined
    const expectedResult = row.expectedResult?.trim() || undefined
    const priorityText = row.priority?.trim().toLowerCase()
    const typeText = row.type?.trim().toLowerCase()
    // WI-135: a Text row keeps its Steps and Expected Result cells whole, as its two blocks.
    const parsedTemplate = parseImportTemplate(row.template)
    const template = decideImportTemplate(parsedTemplate.value, splitMarkedSteps, steps, testinyCsvLayout)
    const parsedSteps =
      template === 'text'
        ? { steps: [], error: undefined }
        : splitMarkedSteps
          ? parseMarkedSteps(steps, expectedResult)
          : { steps: steps ? [{ action: steps, expectedResult: expectedResult || null }] : [], error: undefined }
    const parsedAutomation = parseAutomationStatus(row.automationStatus)
    const parsedTags = parseImportTags(row.tags)
    const parsedId = migrationMode ? parseExternalId(row.externalId) : {}

    if (!title) {
      invalidRows.add(index)
      errors.push({ row: rowNumber, message: 'Title is required.' })
    }
    if (priorityText && !(IMPORT_PRIORITIES as readonly string[]).includes(priorityText)) {
      invalidRows.add(index)
      errors.push({
        row: rowNumber,
        message: `Unknown priority "${row.priority}". Use Critical, High, Medium, or Low.`,
      })
    }
    if (typeText && !(IMPORT_CASE_TYPES as readonly string[]).includes(typeText)) {
      invalidRows.add(index)
      errors.push({
        row: rowNumber,
        message: `Unknown type "${row.type}". Use Functional, Smoke, Regression, Integration, or Security.`,
      })
    }
    if (parsedTemplate.error) {
      invalidRows.add(index)
      errors.push({ row: rowNumber, message: parsedTemplate.error })
    }
    if (parsedSteps.error) {
      invalidRows.add(index)
      errors.push({ row: rowNumber, message: parsedSteps.error })
    }
    if (parsedAutomation.error) {
      invalidRows.add(index)
      errors.push({ row: rowNumber, message: parsedAutomation.error })
    }
    if (parsedTags.error) {
      invalidRows.add(index)
      errors.push({ row: rowNumber, message: parsedTags.error })
    }
    if (parsedId.error) {
      invalidRows.add(index)
      errors.push({ row: rowNumber, message: parsedId.error })
    }
    // Refuse before resolveFolderId runs, so no parent folder is created for a row that fails (WI-05).
    const longSegment = folder
      ? splitFolderPath(folder).find((segment) => Array.from(segment).length > FOLDER_NAME_MAX)
      : undefined
    if (longSegment) {
      invalidRows.add(index)
      errors.push({
        row: rowNumber,
        message: `Folder name "${Array.from(longSegment).slice(0, 40).join('')}…" is longer than ${FOLDER_NAME_MAX} characters.`,
      })
    }

    const customFieldValues: CustomFieldValueMap = {}
    for (const [mappingKey, rawValue] of Object.entries(row.customFieldValues ?? {})) {
      const stagedError = stagedFieldErrorByKey.get(mappingKey)
      if (stagedError) {
        invalidRows.add(index)
        errors.push({ row: rowNumber, message: stagedError })
        continue
      }
      const fieldId = stagedFieldIdByKey.get(mappingKey) ?? mappingKey
      const field = fieldById.get(fieldId)
      if (!field) {
        invalidRows.add(index)
        errors.push({
          row: rowNumber,
          message: `Custom field "${mappingKey}" is not assigned to this project.`,
        })
        continue
      }
      try {
        customFieldValues[fieldId] = convertImportedCustomFieldValue(field, rawValue)
      } catch (err) {
        invalidRows.add(index)
        errors.push({
          row: rowNumber,
          message: err instanceof Error ? err.message : String(err),
        })
      }
    }

    return {
      title,
      folder,
      preconditions: normalizeImportPreconditions(row.preconditions),
      description: normalizeImportPreconditions(row.description),
      tags: parsedTags.value,
      steps,
      expectedResult,
      parsedSteps: parsedSteps.steps,
      template,
      stepsText: template === 'text' && steps ? normalizeImportText(steps).trim() || null : null,
      expectedResultText: template === 'text' && expectedResult ? normalizeImportText(expectedResult).trim() || null : null,
      priority: priorityText as CasePriority | undefined,
      type: typeText as CaseType | undefined,
      customFieldValues,
      externalId: parsedId.id,
      assignedTo: row.assignedTo?.trim() || undefined,
      automationStatus: parsedAutomation.value,
    }
  })

  const pathCache = folderIdByPath ?? new Map<string, string>()
  if (!foldersSeeded) {
    const { folders: existingFolders } = await listFolders(actorId, projectId)
    if (pathCache.size === 0) {
      // Every existing folder's full path, so "A > B" finds an existing B, not only A (BUG-189).
      seedFolderPathCache(pathCache, existingFolders)
    }
  }
  const foldersCreated: string[] = []
  const createdFolderIds: string[] = []
  const createdCaseIds: string[] = []

  async function resolveFolderId(folderName: string | undefined, rowIndex: number): Promise<string | undefined> {
    if (!folderName) return undefined
    const segments = splitFolderPath(folderName)
    if (segments.length === 0) return undefined
    let parentId: string | undefined
    let pathSoFar = ''
    for (const segment of segments) {
      pathSoFar = pathSoFar ? `${pathSoFar} > ${segment}` : segment
      const cached = pathCache.get(pathSoFar)
      if (cached) {
        parentId = cached
        continue
      }
      try {
        const created = await createFolder({
          actorId,
          projectId,
          name: segment,
          parentId: parentId ?? null,
          exceptJobId: input.exceptJobId,
          ...(input.buildingJobId ? { buildingJobId: input.buildingJobId } : {}),
        })
        pathCache.set(pathSoFar, created.id)
        foldersCreated.push(pathSoFar)
        createdFolderIds.push(created.id)
        parentId = created.id
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        invalidRows.add(rowIndex)
        errors.push({
          row: rowNumberOffset + rowIndex + 1,
          message: `Could not create folder "${pathSoFar}": ${message}`,
        })
        return undefined
      }
    }
    return parentId
  }

  // Everyday imports keep the create-only (folder, title) safety net, including
  // repeats already accepted in this batch. Migration mode skips it: source
  // caseRef is the identifier, and repeated titles are legitimate (BUG-100).
  const occupied =
    sessionOccupied ?? (migrationMode ? new Set<string>() : await loadOccupiedCaseKeys(projectId, input.buildingJobId))

  const importCandidates: Array<{
    index: number
    row: (typeof normalizedRows)[number]
    folderId: string | undefined
  }> = []
  // BUG-264: the folders a job still fills, read once per batch, on the first row with a folder.
  let heldForBatch: Set<string> | null = null
  for (const [index, row] of normalizedRows.entries()) {
    if (invalidRows.has(index)) continue
    const folderId = await resolveFolderId(row.folder, index)
    if (invalidRows.has(index)) continue
    if (folderId) {
      heldForBatch ??= await heldFolderIds(projectId, { exceptJobId: input.exceptJobId })
      if (heldForBatch.has(folderId)) {
        errors.push({
          row: rowNumberOffset + index + 1,
          message: `Folder "${row.folder}" is still being filled by a background job. Try again when it finishes.`,
        })
        invalidRows.add(index)
        continue
      }
    }
    if (!migrationMode) {
      const collisionKey = `${folderId ?? '__unfiled__'}\u0000${row.title}`
      if (occupied.has(collisionKey)) {
        errors.push({
          row: rowNumberOffset + index + 1,
          message: `A test case named "${row.title}" already exists in ${row.folder ? `folder "${row.folder}"` : 'No folder'}.`,
        })
        invalidRows.add(index)
        continue
      }
      occupied.add(collisionKey)
    }
    importCandidates.push({ index, row, folderId })
  }

  const preparedRows: Array<{
    index: number
    row: (typeof normalizedRows)[number]
    folderId: string | undefined
    caseId: string
    customFieldRows: Awaited<ReturnType<typeof prepareFieldValueRowsForProject>>
    steps: CaseStepIO[]
  }> = []

  // Prefer the import-session snapshot so every batch of one CSV uses the
  // same assignment/required/type picture. Fall back to a live load only for
  // single-request imports that are not session-batched.
  const assignedFieldsForBatch = sessionAssignedFields ?? (await loadAssignedFields(projectId))
  // Same rule as createCase: any creationSource skips write-time required
  // checks. Import always sets one; full create does not.
  const importCreationSource = 'import' as const
  for (const candidate of importCandidates) {
    const { index, row, folderId } = candidate
    const caseId = createId()
    try {
      const customFieldRows = await prepareFieldValueRowsForProject(
        projectId,
        caseId,
        row.customFieldValues,
        {
          preloadedFields: assignedFieldsForBatch,
          skipRequiredCheck: importCreationSource != null,
        },
      )
      const steps: CaseStepIO[] = row.parsedSteps
      preparedRows.push({ index, row, folderId, caseId, customFieldRows, steps })
    } catch (err) {
      errors.push({
        row: rowNumberOffset + index + 1,
        message: err instanceof Error ? err.message : String(err),
      })
    }
  }

  let created = 0
  let fallbackRowCount = 0
  let totalSteps = 0
  let resultCommitted = false

  function buildResult(pending?: { caseIds: string[]; steps: number }): ImportCasesResult {
    return {
      created: created + (pending?.caseIds.length ?? 0),
      foldersCreated: [...foldersCreated],
      createdCaseIds: [...createdCaseIds, ...(pending?.caseIds ?? [])],
      createdFolderIds: [...createdFolderIds],
      errors: errors.map((error) => {
        const index = error.row - rowNumberOffset - 1
        const normalized = normalizedRows[index]
        const raw = rows[index]
        const title = (normalized?.title || raw?.title || '').trim() || undefined
        const folder = (normalized?.folder || raw?.folder || '').trim() || undefined
        const externalId =
          normalized?.externalId != null
            ? String(normalized.externalId)
            : (raw?.externalId || '').trim() || undefined
        return {
          ...error,
          ...(title ? { title } : {}),
          ...(folder ? { folder } : {}),
          ...(externalId ? { externalId } : {}),
        }
      }),
      fallbackRowCount,
      totalSteps: totalSteps + (pending?.steps ?? 0),
    }
  }

  if (preparedRows.length > 0) {
    const firstRef = migrationMode ? 0 : await mintCaseRefBlock(projectId, preparedRows.length)
    try {
      await db.transaction(async (tx) => {
        const [maxPosRow] = await tx
          .select({ maxPos: sql<number>`COALESCE(MAX(${testCases.position}), 0)` })
          .from(testCases)
          .where(eq(testCases.projectId, projectId))
        const firstPosition = Number(maxPosRow?.maxPos ?? 0) + 1

        const caseRows: NewTestCase[] = preparedRows.map(({ row, folderId, caseId }, index) => ({
          id: caseId,
          caseRef: migrationMode && row.externalId != null ? `TC-${row.externalId}` : `TC-${firstRef + index}`,
          projectId,
          folderId: folderId ?? null,
          title: row.title,
          priority: row.priority ?? 'medium',
          type: row.type ?? 'functional',
          preconditions: row.preconditions ?? null,
          description: row.description ?? null,
          template: row.template,
          stepsText: row.stepsText,
          expectedResultText: row.expectedResultText,
          tags: row.tags,
          assignedTo: row.assignedTo ?? null,
          createdBy: actorId,
          automationStatus: row.automationStatus ?? 'manual',
          position: firstPosition + index,
          // WI-116: a CSV import job's cases stay hidden until the job succeeds.
          ...(input.buildingJobId ? buildingCaseValues(input.buildingJobId) : {}),
        }))
        await tx.insert(testCases).values(caseRows)

        const customFieldRows = preparedRows.flatMap((item) => item.customFieldRows)
        if (customFieldRows.length > 0) {
          await tx.insert(caseCustomFieldValues).values(customFieldRows)
        }

        const stepRows: NewTestCaseStep[] = preparedRows.flatMap(({ caseId, steps }) =>
          steps.map((step, index) => ({
            id: createId(),
            testCaseId: caseId,
            position: index + 1,
            action: step.action,
            expectedResult: step.expectedResult ?? null,
          })),
        )
        if (stepRows.length > 0) {
          await tx.insert(testCaseSteps).values(stepRows)
        }

        const refs = preparedRows.map(({ row }, index) =>
          migrationMode && row.externalId != null ? `TC-${row.externalId}` : `TC-${firstRef + index}`,
        )
        await recordAudit(
          {
            projectId,
            entityType: 'project',
            entityId: projectId,
            action: 'case.imported',
            actorId,
            newValue: {
              created: preparedRows.length,
              folderCount: foldersCreated.length,
              firstCaseRef: refs[0],
              lastCaseRef: refs[refs.length - 1],
              ...(importId ? { importId } : {}),
              ...(batchIndex != null ? { batchIndex } : {}),
              ...(migrationMode ? { migrationMode: true } : {}),
            },
          },
          tx,
        )
        if (onCommit) {
          await onCommit(
            tx,
            buildResult({
              caseIds: preparedRows.map((item) => item.caseId),
              steps: preparedRows.reduce((sum, item) => sum + item.steps.length, 0),
            }),
          )
        }
      })
      resultCommitted = true
      created += preparedRows.length
      createdCaseIds.push(...preparedRows.map((item) => item.caseId))
      totalSteps += preparedRows.reduce((sum, item) => sum + item.steps.length, 0)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      const fallbackIndexes = preparedRows.map((item) => rowNumberOffset + item.index + 1)
      if (migrationMode) {
        logger.warn('[TestCaseService] migration import write failed; not falling back (IDs must be preserved)', {
          projectId,
          importId,
          batchIndex,
          chunkSize: preparedRows.length,
          error: message,
        })
        for (const { index } of preparedRows) {
          errors.push({
            row: rowNumberOffset + index + 1,
            message: `Migration batch write failed: ${message}`,
          })
        }
      } else {
      logger.warn('[TestCaseService] bulk import write failed; falling back to per-row writes', {
        projectId,
        importId,
        batchIndex,
        chunkSize: preparedRows.length,
        fallbackRows: fallbackIndexes,
        error: message,
      })
      // Created rows take the minted block's refs in order, so a fallback batch
      // leaves no gap (WI-50); a row that fails here too passes its ref on.
      const fallbackRefs: string[] = []
      for (const { index, row, folderId } of preparedRows) {
        const caseRef = `TC-${firstRef + fallbackRefs.length}`
        try {
          const createdCase = await createCase({
            actorId,
            projectId,
            folderId,
            title: row.title,
            priority: row.priority,
            type: row.type,
            preconditions: row.preconditions,
            steps: row.parsedSteps,
            template: row.template,
            stepsText: row.stepsText,
            expectedResultText: row.expectedResultText,
            customFieldValues: row.customFieldValues,
            creationSource: importCreationSource,
            caseRef,
            exceptJobId: input.exceptJobId,
            ...(input.buildingJobId ? { buildingJobId: input.buildingJobId } : {}),
          })
          createdCaseIds.push(createdCase.id)
          fallbackRefs.push(caseRef)
          created += 1
          fallbackRowCount += 1
          totalSteps += row.parsedSteps.length
        } catch (rowError) {
          errors.push({
            row: rowNumberOffset + index + 1,
            message: rowError instanceof Error ? rowError.message : String(rowError),
          })
        }
      }
      if (fallbackRefs.length > 0) {
        await recordAudit({
          projectId,
          entityType: 'project',
          entityId: projectId,
          action: 'case.imported',
          actorId,
          newValue: {
            created: fallbackRefs.length,
            folderCount: foldersCreated.length,
            firstCaseRef: fallbackRefs[0],
            lastCaseRef: fallbackRefs[fallbackRefs.length - 1],
            fallback: true,
            ...(importId ? { importId } : {}),
            ...(batchIndex != null ? { batchIndex } : {}),
          },
        })
      }
      }
    }
  }

  if (onCommit && !resultCommitted) {
    // The fallback writes each row in createCase's own transaction, and a batch
    // with nothing to write has no transaction at all: record the result now.
    // A restart between the last row and this write re-runs the batch, which
    // then reports those rows as already existing; the window is this one write.
    await db.transaction(async (tx) => {
      await onCommit(tx, buildResult())
    })
  }
  return buildResult()
}

/**
 * BUG-199: write a case's step list, keeping the rows of steps still there. Reads the current
 * steps with a locking read (a second save of the case waits). Each incoming step keeps a
 * current step's ID: first by ID (one of this case's steps, first occurrence only), then by
 * exact `action` and `expectedResult` (NULL equals empty) against the first current step not
 * yet kept, in list order. Never by position. Unmatched current steps are deleted (their
 * comments become general comments), changed kept steps updated, the rest inserted.
 */
async function saveStepsInPlace(
  tx: Tx,
  caseId: string,
  steps: Array<{ id?: string; action: string; expectedResult?: string | null }>,
): Promise<void> {
  const current = await tx
    .select({
      id: testCaseSteps.id,
      position: testCaseSteps.position,
      action: testCaseSteps.action,
      expectedResult: testCaseSteps.expectedResult,
    })
    .from(testCaseSteps)
    .where(eq(testCaseSteps.testCaseId, caseId))
    .orderBy(asc(testCaseSteps.position))
    .for('update')
  const byId = new Map(current.map((row) => [row.id, row]))
  const kept = new Set<string>()
  const assigned: Array<string | null> = steps.map((step) => {
    if (step.id && byId.has(step.id) && !kept.has(step.id)) {
      kept.add(step.id)
      return step.id
    }
    return null
  })
  const sameText = (a: string | null | undefined, b: string | null | undefined) => (a ?? '') === (b ?? '')
  steps.forEach((step, i) => {
    if (assigned[i]) return
    const match = current.find(
      (row) => !kept.has(row.id) && row.action === step.action && sameText(row.expectedResult, step.expectedResult),
    )
    if (match) {
      kept.add(match.id)
      assigned[i] = match.id
    }
  })

  const keptIds = [...kept]
  await tx
    .delete(testCaseSteps)
    .where(
      keptIds.length > 0
        ? and(eq(testCaseSteps.testCaseId, caseId), notInArray(testCaseSteps.id, keptIds))
        : eq(testCaseSteps.testCaseId, caseId),
    )
  const inserts: NewTestCaseStep[] = []
  for (const [i, step] of steps.entries()) {
    const position = i + 1
    const expectedResult = step.expectedResult ?? null
    const id = assigned[i]
    if (!id) {
      inserts.push({ id: createId(), testCaseId: caseId, position, action: step.action, expectedResult })
      continue
    }
    const row = byId.get(id)!
    if (row.position !== position || row.action !== step.action || row.expectedResult !== expectedResult) {
      await tx
        .update(testCaseSteps)
        .set({ position, action: step.action, expectedResult })
        .where(and(eq(testCaseSteps.id, id), eq(testCaseSteps.testCaseId, caseId)))
    }
  }
  if (inserts.length > 0) await tx.insert(testCaseSteps).values(inserts)
}

/**
 * Whole-object-shaped update, matching the frontend prototype's replaceCase()
 * (its only save path — there is no granular per-field patch in the UI
 * today). Steps, if provided, become the case's step list: each is matched to
 * a current step by ID, then by exact text (BUG-199); kept steps are updated in
 * place, unmatched current steps deleted, new ones inserted.
 */
export async function updateCase(input: UpdateCaseInput): Promise<CaseDetail> {
  const { actorId, projectId, caseId, patch } = input
  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'testCases', 'edit')

  const [existing] = await db
    .select()
    .from(testCases)
    // WI-116: a case a job is still building isn't there yet.
    .where(and(eq(testCases.id, caseId), eq(testCases.projectId, projectId), isNull(testCases.buildingJobId)))
    .limit(1)
  if (!existing) {
    throw new TestCaseServiceError('Test case not found.', 'CASE_NOT_FOUND')
  }
  // BUG-300: only a newly chosen owner must be an active project member (bulk Assign's rule, WI-48). A
  // save that sends the stored owner back (a whole-case save from the editor) is never refused, even
  // when that owner has since left the project; null (unassign) always passes. Before any write.
  if (
    'assignedTo' in patch &&
    patch.assignedTo != null &&
    patch.assignedTo !== existing.assignedTo &&
    !input.ownerFromVersion
  ) {
    // BUG-556: an import's owner may be a non-member, but must be a user of the project's organisation.
    if (input.ownerFromImport) await assertOwnerInProjectOrg(projectId, patch.assignedTo)
    else await assertAssignableMember(projectId, patch.assignedTo)
  }

  if (patch.folderId) {
    const [folder] = await db
      .select({ id: folders.id })
      .from(folders)
      .where(and(eq(folders.id, patch.folderId), eq(folders.projectId, projectId), isNull(folders.recycledAt)))
      .limit(1)
    if (!folder) {
      throw new TestCaseServiceError('Folder not found.', 'FOLDER_NOT_FOUND')
    }
  }
  // BUG-264: filing a case into or out of a folder a job still holds waits; content edits don't.
  if (patch.folderId !== undefined && (patch.folderId ?? null) !== (existing.folderId ?? null)) {
    await assertNoJobOnFolders({ projectId, folderIds: [existing.folderId, patch.folderId], exceptJobId: input.exceptJobId })
  }

  const {
    steps: patchSteps,
    customFieldValues,
    updatedAt: importUpdatedAtRaw,
    template: patchTemplate,
    stepsText: patchStepsText,
    expectedResultText: patchExpectedResultText,
    ...otherFields
  } = patch
  // WI-135 (D3): the patch's template, else the row's. A change of template is the switch: to Text
  // deletes the step rows (their comments become general comments, saveStepsInPlace) and writes the
  // bodies sent; to Steps nulls both bodies and saves the steps sent. Nothing converts content here.
  const template = patchTemplate ?? existing.template
  const switching = template !== existing.template
  assertTemplateContent(template, patchSteps?.length ?? 0, patchStepsText, patchExpectedResultText)
  const steps = template === 'text' ? (switching ? [] : undefined) : patchSteps
  const templateFields: Partial<Pick<typeof testCases.$inferInsert, 'template' | 'stepsText' | 'expectedResultText'>> =
    template === 'text'
      ? {
          ...(patchTemplate !== undefined ? { template } : {}),
          ...(switching || patchStepsText !== undefined ? { stepsText: textBody(patchStepsText) } : {}),
          ...(switching || patchExpectedResultText !== undefined
            ? { expectedResultText: textBody(patchExpectedResultText) }
            : {}),
        }
      : {
          ...(patchTemplate !== undefined ? { template } : {}),
          ...(switching || patchStepsText !== undefined ? { stepsText: null } : {}),
          ...(switching || patchExpectedResultText !== undefined ? { expectedResultText: null } : {}),
        }
  const caseFields = { ...otherFields, ...templateFields }
  // WI-99: an import keeps its own updated_at through this write.
  if (importUpdatedAtRaw !== undefined) await assertImportWrite(actorId)
  const importUpdatedAt = importUpdatedAtRaw !== undefined ? parseImportDate(importUpdatedAtRaw, 'updatedAt') : undefined
  const importSupplied = [...(input.importAudit?.importSupplied ?? []), ...(importUpdatedAt ? ['updatedAt'] : [])]
  const customFieldRows =
    customFieldValues !== undefined
      ? await prepareFieldValueRowsForProject(projectId, caseId, customFieldValues, {
          skipRequiredCheck: input.skipRequiredCheck,
          preloadedFields: input.preloadedFields,
        })
      : undefined
  if (customFieldRows === undefined && !input.skipRequiredCheck) {
    await validateRequiredFieldsForCase(projectId, caseId, input.preloadedFields)
  }
  const shouldVersion = VERSIONED_PATCH_KEYS.some((k) => k in patch)

  let existingSteps: Array<{ id: string; action: string; expectedResult: string | null }> = []
  if (shouldVersion) {
    existingSteps = await db
      .select({
        id: testCaseSteps.id,
        action: testCaseSteps.action,
        expectedResult: testCaseSteps.expectedResult,
      })
      .from(testCaseSteps)
      .where(eq(testCaseSteps.testCaseId, caseId))
      .orderBy(asc(testCaseSteps.position))
  }

  try {
    await db.transaction(async (tx) => {
      if (shouldVersion) {
        await captureCaseVersion(tx, {
          caseId,
          actorId,
          before: existing,
          beforeSteps: existingSteps,
          // What this write actually does (a switch to Text removes the steps), not what was sent.
          patch: { ...patch, ...templateFields, steps },
        })
      }

      if (Object.keys(caseFields).length > 0 || importUpdatedAt) {
        await tx
          .update(testCases)
          .set({ ...caseFields, ...(importUpdatedAt ? { updatedAt: importUpdatedAt } : {}) })
          .where(eq(testCases.id, caseId))
      }

      // BUG-199: case_comments.test_case_step_id and run_case_step_snapshots.original_step_id
      // point at step IDs with ON DELETE SET NULL, and the importer re-sends steps without IDs,
      // so steps are matched and updated in place; only steps really removed are deleted.
      if (steps) await saveStepsInPlace(tx, caseId, steps)

      // NEW-12: the previous custom-field ids, read before the delete, for oldValue.
      const previousCustomFieldIds =
        customFieldRows !== undefined
          ? (
              await tx
                .select({ fieldId: caseCustomFieldValues.fieldId })
                .from(caseCustomFieldValues)
                .where(eq(caseCustomFieldValues.caseId, caseId))
            ).map((row) => row.fieldId)
          : undefined

      if (customFieldRows !== undefined) {
        await tx.delete(caseCustomFieldValues).where(eq(caseCustomFieldValues.caseId, caseId))
        if (customFieldRows.length > 0) {
          await tx.insert(caseCustomFieldValues).values(customFieldRows)
        }
      }

      await recordAudit(
        {
          projectId,
          entityType: 'test_case',
          entityId: caseId,
          action: 'case.updated',
          actorId,
          oldValue: {
            ...pickAuditOldValue(existing, Object.keys(caseFields)),
            ...(previousCustomFieldIds !== undefined ? { customFieldIds: previousCustomFieldIds } : {}),
          },
          newValue: {
            ...caseFields,
            ...(customFieldRows !== undefined
              ? { customFieldIds: customFieldRows.map((row) => row.fieldId) }
              : {}),
            ...(importUpdatedAt ? { updatedAt: importUpdatedAt } : {}),
          },
          metadata:
            importSupplied.length > 0
              ? importAuditMetadata(
                  { caseRef: existing.caseRef },
                  {
                    importSupplied,
                    externalSource: input.importAudit?.externalSource,
                    externalId: input.importAudit?.externalId,
                  },
                )
              : { caseRef: existing.caseRef },
        },
        tx,
      )
    })
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err)
    logger.error('[TestCaseService] updateCase transaction failed', { caseId, error: message })
    throw new TestCaseServiceError(`Case update failed: ${message}`, 'TRANSACTION_FAILED')
  }

  return getCase(actorId, projectId, caseId)
}

export async function moveCaseToProject(input: MoveCaseToProjectInput): Promise<CaseDetail> {
  const { actorId, sourceProjectId, targetProjectId, caseId, folderId } = input
  if (sourceProjectId === targetProjectId) {
    return updateCase({
      actorId,
      projectId: sourceProjectId,
      caseId,
      patch: { folderId: folderId ?? null },
    })
  }

  await assertProjectExists(sourceProjectId)
  await assertProjectExists(targetProjectId)
  await assertPermission(actorId, sourceProjectId, 'testCases', 'edit')
  await assertPermission(actorId, targetProjectId, 'testCases', 'create')

  const [existing] = await db
    .select()
    .from(testCases)
    .where(and(eq(testCases.id, caseId), eq(testCases.projectId, sourceProjectId)))
    .limit(1)
  if (!existing) {
    throw new TestCaseServiceError('Test case not found.', 'CASE_NOT_FOUND')
  }

  if (folderId) {
    const [targetFolder] = await db
      .select({ id: folders.id })
      .from(folders)
      .where(and(eq(folders.id, folderId), eq(folders.projectId, targetProjectId), isNull(folders.recycledAt)))
      .limit(1)
    if (!targetFolder) {
      throw new TestCaseServiceError('Destination folder not found.', 'FOLDER_NOT_FOUND')
    }
  }
  // BUG-264: held folders are per project (a transfer into the target counts there), so one check each.
  await assertNoJobOnFolders({ projectId: sourceProjectId, folderIds: [existing.folderId] })
  await assertNoJobOnFolders({ projectId: targetProjectId, folderIds: [folderId] })

  try {
    await db.transaction(async (tx) => {
      const caseRef = await generateCaseRef(tx, targetProjectId)
      const [maxPosRow] = await tx
        .select({ maxPos: sql<number>`COALESCE(MAX(${testCases.position}), 0)` })
        .from(testCases)
        .where(eq(testCases.projectId, targetProjectId))
      const position = Number(maxPosRow?.maxPos ?? 0) + 1

      // Project-owned links cannot follow a case into a different project.
      // Historical run snapshots keep their testCaseId link and immutable
      // snapshot fields; plan membership and requirement links are removed.
      await tx.delete(testPlanCases).where(eq(testPlanCases.testCaseId, caseId))
      await tx.delete(caseRequirements).where(eq(caseRequirements.testCaseId, caseId))

      // Custom field values are keyed by org-scoped field definitions but are
      // only meaningful where that field is assigned to a project. Without
      // this, a moved case keeps stale values for fields the target project
      // never assigned, which (a) silently reappear if the same field id is
      // later assigned there and (b) make the very next unrelated edit of
      // this case fail with FIELD_NOT_ASSIGNED, because
      // prepareFieldValueRowsForProject re-validates every stored value's
      // field id against the *target* project's assignments on every save.
      const targetAssignedFieldRows = await tx
        .select({ fieldId: customFieldProjectAssignments.fieldId })
        .from(customFieldProjectAssignments)
        .where(eq(customFieldProjectAssignments.projectId, targetProjectId))
      const targetAssignedFieldIds = targetAssignedFieldRows.map((row) => row.fieldId)
      await tx
        .delete(caseCustomFieldValues)
        .where(
          targetAssignedFieldIds.length > 0
            ? and(
                eq(caseCustomFieldValues.caseId, caseId),
                notInArray(caseCustomFieldValues.fieldId, targetAssignedFieldIds),
              )
            : eq(caseCustomFieldValues.caseId, caseId),
        )
      await tx
        .update(attachmentsMetadata)
        // WI-92: the import pair stays with the source project, as the case's own does, so
        // the move can't collide on am_project_external_unique in the target.
        .set({ projectId: targetProjectId, externalSource: null, externalId: null })
        .where(
          and(
            eq(attachmentsMetadata.entityType, 'test_case'),
            eq(attachmentsMetadata.entityId, caseId),
          ),
        )
      await tx
        .update(testCases)
        .set({
          projectId: targetProjectId,
          folderId: folderId ?? null,
          caseRef,
          position,
          // WI-90: the import id stays with the source project; the trail keeps it (moved_out oldValue).
          externalSource: null,
          externalId: null,
        })
        .where(eq(testCases.id, caseId))
      // WI-90 decision 9: the case's comments leave their import ids behind too.
      await tx
        .update(caseComments)
        .set({ externalSource: null, externalId: null })
        .where(and(eq(caseComments.testCaseId, caseId), isNotNull(caseComments.externalId)))

      await recordAudit(
        {
          projectId: sourceProjectId,
          entityType: 'test_case',
          entityId: caseId,
          action: 'case.moved_out',
          actorId,
          oldValue: {
            caseRef: existing.caseRef,
            folderId: existing.folderId,
            ...(existing.externalId !== null
              ? { externalSource: existing.externalSource, externalId: existing.externalId }
              : {}),
          },
          newValue: { targetProjectId, caseRef, folderId: folderId ?? null },
        },
        tx,
      )
      await recordAudit(
        {
          projectId: targetProjectId,
          entityType: 'test_case',
          entityId: caseId,
          action: 'case.moved_in',
          actorId,
          oldValue: { sourceProjectId, caseRef: existing.caseRef },
          newValue: { caseRef, folderId: folderId ?? null },
        },
        tx,
      )
    })
  } catch (err: unknown) {
    if (isLockTimeoutError(err)) {
      throw new TestCaseServiceError(
        'Timed out acquiring the destination case reference counter lock. Try again.',
        'REF_COUNTER_TIMEOUT',
      )
    }
    if (isDuplicateKeyError(err)) {
      throw new TestCaseServiceError(
        'Duplicate destination case reference conflict. Try again.',
        'DUPLICATE_CASE_REF',
      )
    }
    if (err instanceof TestCaseServiceError) throw err
    const message = err instanceof Error ? err.message : String(err)
    logger.error('[TestCaseService] moveCaseToProject transaction failed', {
      caseId,
      sourceProjectId,
      targetProjectId,
      error: message,
    })
    throw new TestCaseServiceError(`Case move failed: ${message}`, 'TRANSACTION_FAILED')
  }

  return getCase(actorId, targetProjectId, caseId)
}

export interface CaseExecutionReference {
  runRef: string
  runName: string
  runStatus: string
}

/**
 * VF-19 — a test case referenced by a run that has recorded results must not be
 * deletable. Deleting one takes the formal run's evidence with it, and the
 * attachments and execution comments hanging off those results are not
 * reconstructible. Move (moveCaseToProject / folder move) and Archive remain
 * available; deletion does not.
 * Returns the runs that protect the case — empty means deletion is allowed.
 * `allProjects` (true purge only, G7): every run that holds the case, in any
 * project, since a moved case keeps its memberships in the old project's runs.
 */
export async function findRunsWithRecordedResults(
  projectId: string,
  caseId: string,
  client: Pick<typeof db, 'select'> = db,
  options: { allProjects?: boolean } = {},
): Promise<CaseExecutionReference[]> {
  const runCases = await client
    .select({
      id: testRunCases.id,
      status: testRunCases.status,
      runRef: testRuns.runRef,
      runName: testRuns.title,
      runStatus: testRuns.status,
    })
    .from(testRunCases)
    .innerJoin(testRuns, eq(testRunCases.testRunId, testRuns.id))
    .where(
      options.allProjects
        ? eq(testRunCases.testCaseId, caseId)
        : and(eq(testRunCases.testCaseId, caseId), eq(testRuns.projectId, projectId)),
    )

  if (runCases.length === 0) return []

  const toRefs = (rows: typeof runCases): CaseExecutionReference[] => {
    const seen = new Set<string>()
    const out: CaseExecutionReference[] = []
    for (const row of rows) {
      if (seen.has(row.runRef)) continue
      seen.add(row.runRef)
      out.push({ runRef: row.runRef, runName: row.runName, runStatus: row.runStatus })
    }
    return out
  }

  const withCaseResult = runCases.filter((rc) => rc.status !== 'not_run')
  if (withCaseResult.length > 0) {
    return toRefs(withCaseResult)
  }

  const runCaseIds = runCases.map((rc) => rc.id)

  const [stepHit] = await client
    .select({ testRunCaseId: runStepResults.testRunCaseId })
    .from(runStepResults)
    .where(and(inArray(runStepResults.testRunCaseId, runCaseIds), ne(runStepResults.status, 'not_run')))
    .limit(1)
  if (stepHit) {
    const hit = runCases.find((rc) => rc.id === stepHit.testRunCaseId)
    return hit ? toRefs([hit]) : []
  }

  const [eventHit] = await client
    .select({ testRunCaseId: runCaseEvents.testRunCaseId })
    .from(runCaseEvents)
    .where(and(inArray(runCaseEvents.testRunCaseId, runCaseIds), eq(runCaseEvents.event, 'result')))
    .limit(1)
  if (eventHit) {
    const hit = runCases.find((rc) => rc.id === eventHit.testRunCaseId)
    return hit ? toRefs([hit]) : []
  }

  return []
}

/**
 * "Delete" = recycle (is_archived = true + recycledAt/recycledBy). Distinct
 * from bulkUpdateCases' 'archive' action (the older Archive/Unarchive
 * feature, which stays untouched). schema.ts documents test_cases as never
 * hard-deleted — VF-19's CASE_HAS_RESULTS guard still applies: a case with
 * recorded run results cannot be recycled. Exceptions: G7's purge, and a case a
 * background job was still building when it failed for good, which was never
 * visible and is deleted (WI-116, discardBuiltBy in src/bulk-jobs/building.ts).
 */
export async function recycleCase(
  input: ArchiveCaseInput & { /** The rollback job recycling its own import's cases. */ exceptJobId?: string },
): Promise<void> {
  const { actorId, projectId, caseId } = input
  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'testCases', 'delete')

  const [existing] = await db
    .select({
      id: testCases.id,
      caseRef: testCases.caseRef,
      folderId: testCases.folderId,
      isArchived: testCases.isArchived,
      recycledAt: testCases.recycledAt,
    })
    .from(testCases)
    .where(and(eq(testCases.id, caseId), eq(testCases.projectId, projectId)))
    .limit(1)
  if (!existing) {
    throw new TestCaseServiceError('Test case not found.', 'CASE_NOT_FOUND')
  }
  // BUG-174: a second Delete would overwrite archivedBeforeRecycle with true.
  if (existing.recycledAt) {
    throw new RecycleBinServiceError('This case is already in the Recycle Bin.', 'ALREADY_RECYCLED')
  }
  // BUG-283: not out of a folder a job still holds (Unfiled passes).
  await assertNoJobOnFolders({ projectId, folderIds: [existing.folderId], exceptJobId: input.exceptJobId })

  const protectedBy = await findRunsWithRecordedResults(projectId, caseId)
  if (protectedBy.length > 0) {
    throw new TestCaseServiceError(
      `${existing.caseRef} has recorded results in ${protectedBy.length} test run(s) ` +
        `(${protectedBy.map((r) => r.runRef).join(', ')}) and cannot be deleted. ` +
        `Move it to another folder or project, or archive it instead.`,
      'CASE_HAS_RESULTS',
    )
  }

  const recycledAt = new Date()
  const result = await db
    .update(testCases)
    .set({ isArchived: true, recycledAt, recycledBy: actorId, archivedBeforeRecycle: existing.isArchived })
    .where(and(eq(testCases.id, caseId), isNull(testCases.recycledAt)))
  // Recycled between the read and the write: no change, so no audit row (as recycleRun).
  if (affectedRowCount(result) === 0) {
    throw new RecycleBinServiceError('This case is already in the Recycle Bin.', 'ALREADY_RECYCLED')
  }

  await recordAudit({
    projectId,
    entityType: 'test_case',
    entityId: caseId,
    action: 'case.recycled',
    actorId,
    metadata: { caseRef: existing.caseRef },
  })
}

const IMPORT_RECYCLE_CHUNK = 100

/**
 * Bulk recycle that keeps each case's archived state for restore (BUG-174).
 * Two statements on purpose: Drizzle writes a SET clause in schema column
 * order and MySQL applies it left to right, so `archived_before_recycle =
 * is_archived` in the same UPDATE as `is_archived = true` would copy true for
 * a live case. Call inside a transaction. Returns the rows recycled.
 */
async function recycleCasesKeepingArchived(
  tx: Pick<typeof db, 'update'>,
  projectId: string,
  caseIds: string[],
  recycledAt: Date,
  actorId: string,
): Promise<number> {
  const inBin = and(eq(testCases.projectId, projectId), inArray(testCases.id, caseIds), isNull(testCases.recycledAt))
  await tx
    .update(testCases)
    .set({ archivedBeforeRecycle: sql`${testCases.isArchived}` })
    .where(inBin)
  const result = await tx.update(testCases).set({ isArchived: true, recycledAt, recycledBy: actorId }).where(inBin)
  return affectedRowCount(result)
}

/**
 * Bulk restore that returns each case to its archived state before Delete
 * (BUG-174), in two statements for the same SET-order reason as
 * recycleCasesKeepingArchived. Call inside a transaction. Returns the rows
 * restored.
 */
async function restoreCasesKeepingArchived(
  tx: Pick<typeof db, 'update' | 'select'>,
  projectId: string,
  caseIds: string[],
): Promise<number> {
  // Never touches a case that isn't in the recycle bin, whatever resolved it (WI-116: nor one a job is building).
  const inBin = and(
    eq(testCases.projectId, projectId),
    inArray(testCases.id, caseIds),
    isNotNull(testCases.recycledAt),
    isNull(testCases.buildingJobId),
  )
  await unfileRestoredCasesWithoutLiveFolder(tx, projectId, caseIds)
  await tx
    .update(testCases)
    .set({ isArchived: sql`COALESCE(${testCases.archivedBeforeRecycle}, false)` })
    .where(inBin)
  const result = await tx
    .update(testCases)
    .set({ recycledAt: null, recycledBy: null, archivedBeforeRecycle: null })
    .where(inBin)
  return affectedRowCount(result)
}

/**
 * WI-163: binned cases among `caseIds` whose folder is in the folder recycle bin, or gone, lose it before a restore,
 * so they come back to No folder instead of into a folder nobody can see. A case deleted with its folder keeps its
 * `folder_id` while both are binned; restoring the folder first (restoreFolder) brings it back into the folder.
 * Returns the ids moved to No folder.
 */
async function unfileRestoredCasesWithoutLiveFolder(
  tx: Pick<typeof db, 'update' | 'select'>,
  projectId: string,
  caseIds: string[],
): Promise<string[]> {
  if (caseIds.length === 0) return []
  const filed = await tx
    .select({ id: testCases.id, folderId: testCases.folderId })
    .from(testCases)
    .where(
      and(
        eq(testCases.projectId, projectId),
        inArray(testCases.id, caseIds),
        isNotNull(testCases.recycledAt),
        isNull(testCases.buildingJobId),
        isNotNull(testCases.folderId),
      ),
    )
  if (filed.length === 0) return []
  const folderIds = [...new Set(filed.map((row) => row.folderId as string))]
  const live = await tx
    .select({ id: folders.id })
    .from(folders)
    .where(and(inArray(folders.id, folderIds), isNull(folders.recycledAt)))
  const liveIds = new Set(live.map((row) => row.id))
  const orphanIds = filed.filter((row) => !liveIds.has(row.folderId as string)).map((row) => row.id)
  if (orphanIds.length > 0) {
    await tx
      .update(testCases)
      .set({ folderId: null })
      .where(and(eq(testCases.projectId, projectId), inArray(testCases.id, orphanIds), isNotNull(testCases.recycledAt)))
  }
  return orphanIds
}

/**
 * Chunked recycle for import rollback (BUG-123). Permission is asserted once.
 * Cases with no run membership (the common import-rollback case) get a bulk
 * UPDATE + one audit row per chunk. Cases that already appear in a run fall
 * back to recycleCase so VF-19's recorded-results guard still applies.
 */
export async function recycleImportedCases(input: {
  actorId: string
  projectId: string
  caseIds: string[]
  onChunk?: (done: number, total: number) => Promise<void>
  /** The rollback job recycling its own import's cases. */
  exceptJobId?: string
}): Promise<{ recycledCaseCount: number }> {
  const { actorId, projectId, caseIds, onChunk, exceptJobId } = input
  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'testCases', 'delete')
  if (caseIds.length === 0) return { recycledCaseCount: 0 }
  // BUG-283: refuse before anything is written while another job holds a folder these cases are in.
  await assertNoJobOnReadScopes({ projectId, projectWide: false, folderIds: [], folderTrees: [], caseIds, exceptJobId })

  let recycledCaseCount = 0
  const recycledAt = new Date()
  for (let offset = 0; offset < caseIds.length; offset += IMPORT_RECYCLE_CHUNK) {
    const chunk = caseIds.slice(offset, offset + IMPORT_RECYCLE_CHUNK)
    const runHits = await db
      .select({ testCaseId: testRunCases.testCaseId })
      .from(testRunCases)
      .innerJoin(testRuns, eq(testRunCases.testRunId, testRuns.id))
      .where(and(eq(testRuns.projectId, projectId), inArray(testRunCases.testCaseId, chunk)))
    const inARun = new Set(runHits.map((row) => row.testCaseId))
    const bulkIds = chunk.filter((id) => !inARun.has(id))
    const guardedIds = chunk.filter((id) => inARun.has(id))

    if (bulkIds.length > 0) {
      // Cases already in the bin (deleted by the user, or by an earlier attempt of this job) don't change and
      // don't count.
      const changed = await db.transaction((tx) => recycleCasesKeepingArchived(tx, projectId, bulkIds, recycledAt, actorId))
      recycledCaseCount += changed
      if (changed > 0) {
        await recordAudit({
          projectId,
          entityType: 'test_case',
          entityId: bulkIds[0]!,
          action: 'case.bulk_recycled',
          actorId,
          newValue: { count: changed },
          metadata: { caseIds: bulkIds, source: 'import_rollback' },
        })
      }
    }

    for (const caseId of guardedIds) {
      try {
        await recycleCase({ actorId, projectId, caseId, exceptJobId })
        recycledCaseCount += 1
      } catch (err) {
        if (err instanceof TestCaseServiceError && err.code === 'CASE_HAS_RESULTS') {
          logger.warn('[TestCaseService] import rollback skipped case with recorded results', {
            caseId,
          })
          continue
        }
        // Already in the bin (deleted by the user, or recycled by an earlier attempt): nothing to do, not counted.
        if (err instanceof RecycleBinServiceError && err.code === 'ALREADY_RECYCLED') continue
        throw err
      }
    }

    if (onChunk) await onChunk(Math.min(offset + chunk.length, caseIds.length), caseIds.length)
  }

  return { recycledCaseCount }
}

/**
 * VF-18 — restore a case from the recycle bin. Distinct from bulkUpdateCases'
 * 'unarchive' action (the older, separate Archive/Unarchive feature, which
 * stays untouched): this clears recycledAt/recycledBy and is blocked once
 * retention has expired, where the old unarchive path is not and never was.
 * The case returns to the archived state it had when deleted
 * (archivedBeforeRecycle; NULL, from before that column, means live).
 */
export async function restoreCase(input: ArchiveCaseInput): Promise<RestoreCaseResult> {
  const { actorId, projectId, caseId } = input
  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'testCases', 'edit')

  const [existing] = await db
    .select({
      id: testCases.id,
      caseRef: testCases.caseRef,
      folderId: testCases.folderId,
      recycledAt: testCases.recycledAt,
      archivedBeforeRecycle: testCases.archivedBeforeRecycle,
      buildingJobId: testCases.buildingJobId,
    })
    .from(testCases)
    .where(and(eq(testCases.id, caseId), eq(testCases.projectId, projectId)))
    .limit(1)
  if (!existing) {
    throw new TestCaseServiceError('Test case not found.', 'CASE_NOT_FOUND')
  }
  // WI-116: a case a job is still building is in no bin.
  if (!existing.recycledAt || existing.buildingJobId) {
    throw new RecycleBinServiceError('This case is not in the recycle bin.', 'NOT_RECYCLED')
  }
  // BUG-264: not back into a folder a job still holds.
  await assertNoJobOnFolders({ projectId, folderIds: [existing.folderId] })

  // WI-163: deleted with its folder, which is still in the bin (or gone): back to No folder.
  const movedToNoFolder = await db.transaction(async (tx) => {
    const unfiled = await unfileRestoredCasesWithoutLiveFolder(tx, projectId, [caseId])
    // BUG-174: an archived case that was deleted goes back to the Archived view.
    await tx
      .update(testCases)
      .set({
        isArchived: existing.archivedBeforeRecycle ?? false,
        recycledAt: null,
        recycledBy: null,
        archivedBeforeRecycle: null,
      })
      .where(eq(testCases.id, caseId))
    return unfiled.length > 0
  })

  await recordAudit({
    projectId,
    entityType: 'test_case',
    entityId: caseId,
    action: 'case.restored',
    actorId,
    metadata: { caseRef: existing.caseRef, ...(movedToNoFolder ? { movedToNoFolder: true } : {}) },
  })
  return { movedToNoFolder }
}

// ---------------------------------------------------------------------------
// Case comments (new-tables candidate, Phase C)
// ---------------------------------------------------------------------------

/** WI-90: the case's comment with this import id, as returned by addCaseComment. */
async function findCaseCommentByExternalRef(caseId: string, ref: ExternalRef): Promise<CaseCommentIO | null> {
  const [row] = await db
    .select({
      id: caseComments.id,
      testCaseStepId: caseComments.testCaseStepId,
      authorId: caseComments.authorId,
      authorName: users.name,
      body: caseComments.body,
      createdAt: caseComments.createdAt,
      externalSource: caseComments.externalSource,
      externalId: caseComments.externalId,
    })
    .from(caseComments)
    .leftJoin(users, eq(users.id, caseComments.authorId))
    .where(and(eq(caseComments.testCaseId, caseId), eq(caseComments.externalSource, ref.externalSource), eq(caseComments.externalId, ref.externalId)))
    .limit(1)
  return row ?? null
}

/**
 * Add a comment to a test-case definition. `stepId` null/undefined creates a
 * general (case-level) comment; a step id creates a comment on that step (the
 * single-table-with-nullable-step-FK design). Author is the session actor —
 * callers do not pass an author id. Contributor+ (same RBAC as every case
 * write). Writes a `case_comment.created` audit row inside the tx.
 */
export async function addCaseComment(input: AddCaseCommentInput): Promise<CaseCommentIO & ExistingFlag> {
  const { actorId, projectId, caseId, stepId, body } = input
  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'testCases', 'edit')
  const ref = readExternalRef(input)
  const importSupplied = suppliedImportFields(input, ['createdAt', 'authorId', 'externalSource', 'externalId'])
  if (importSupplied.length > 0) await assertImportWrite(actorId)
  // WI-94: an import's original author and time. `case_comments` has no updated_at.
  const importDates = readImportDates({ createdAt: input.createdAt })
  if (input.authorId !== undefined) await assertUsersInActorOrg(actorId, [input.authorId])
  const authorId = input.authorId ?? actorId

  const [existingCase] = await db
    .select({ id: testCases.id })
    .from(testCases)
    .where(and(eq(testCases.id, caseId), eq(testCases.projectId, projectId)))
    .limit(1)
  if (!existingCase) {
    throw new TestCaseServiceError('Test case not found.', 'CASE_NOT_FOUND')
  }
  // WI-90: a re-sent create with the same import id returns the comment it made.
  if (ref) {
    const found = await findCaseCommentByExternalRef(caseId, ref)
    if (found) return { ...found, existing: true }
  }

  if (stepId) {
    const [step] = await db
      .select({ id: testCaseSteps.id })
      .from(testCaseSteps)
      .where(and(eq(testCaseSteps.id, stepId), eq(testCaseSteps.testCaseId, caseId)))
      .limit(1)
    if (!step) {
      throw new TestCaseServiceError('Test case step not found.', 'STEP_NOT_FOUND')
    }
  }

  const newCommentId = createId()
  const createdAt = importDates.createdAt ?? new Date()

  try {
    await db.transaction(async (tx) => {
      const row: NewCaseComment = {
        id: newCommentId,
        testCaseId: caseId,
        testCaseStepId: stepId ?? null,
        authorId,
        body,
        createdAt,
        ...(ref ?? {}),
      }
      await tx.insert(caseComments).values(row)

      await recordAudit(
        {
          projectId,
          entityType: 'test_case',
          entityId: caseId,
          action: 'case_comment.created',
          actorId,
          newValue: { commentId: newCommentId, testCaseStepId: stepId ?? null, body },
          ...(importSupplied.length > 0 ? { metadata: importAuditMetadata(undefined, { importSupplied, ...(ref ?? {}) }) } : {}),
        },
        tx,
      )
    })
  } catch (err: unknown) {
    // WI-90: a concurrent create with the same import id won the race; return its comment.
    if (ref && isDuplicateKeyOn(err, 'cc_case_external_unique')) {
      const found = await findCaseCommentByExternalRef(caseId, ref)
      if (found) return { ...found, existing: true }
    }
    const message = err instanceof Error ? err.message : String(err)
    logger.error('[TestCaseService] addCaseComment transaction failed', { caseId, error: message })
    throw new TestCaseServiceError(`Case comment creation failed: ${message}`, 'TRANSACTION_FAILED')
  }

  logger.info('[TestCaseService] case comment created', { commentId: newCommentId, caseId, projectId })

  const authorNames = await loadUserNamesById([authorId])

  return {
    id: newCommentId,
    testCaseStepId: stepId ?? null,
    authorId,
    authorName: authorNames.get(authorId) ?? null,
    body,
    createdAt,
    externalSource: ref?.externalSource ?? null,
    externalId: ref?.externalId ?? null,
  }
}

// ---------------------------------------------------------------------------
// Reorder / bulk / versions (mvp-completion task-01)
// ---------------------------------------------------------------------------

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

type VersionStep = { id: string; action: string; expectedResult: string | null }

/** A case's content before an edit, as a version stores it (shared by the single edit and the bulk edit, WI-136). */
export function buildCaseVersionSnapshot(before: typeof testCases.$inferSelect, beforeSteps: VersionStep[]): CaseVersionSnapshot {
  return {
    title: before.title,
    description: before.description,
    summary: before.description,
    preconditions: before.preconditions,
    priority: before.priority,
    type: before.type,
    assignedTo: before.assignedTo,
    tags: (before.tags as string[]) ?? [],
    steps: beforeSteps.map((s) => ({
      id: s.id,
      action: s.action,
      expected: s.expectedResult ?? '',
      expectedResult: s.expectedResult,
    })),
    template: before.template,
    stepsText: before.stepsText,
    expectedResultText: before.expectedResultText,
  }
}

/** The fields an edit changes, as a version's `changes` list (shared by the single and the bulk edit, WI-136). */
export function buildCaseVersionChanges(
  before: typeof testCases.$inferSelect,
  beforeSteps: VersionStep[],
  patch: UpdateCaseInput['patch'],
): CaseVersionChange[] {
  const changes: CaseVersionChange[] = []
  const push = (field: string, from: string, to: string) => {
    if (from !== to) changes.push({ field, from, to })
  }
  if (patch.title !== undefined) push('title', before.title, patch.title)
  if (patch.description !== undefined) {
    push('summary', before.description ?? '', patch.description ?? '')
  }
  if (patch.preconditions !== undefined) {
    push('preconditions', before.preconditions ?? '', patch.preconditions ?? '')
  }
  if (patch.priority !== undefined) push('priority', before.priority, patch.priority)
  if (patch.type !== undefined) push('type', before.type, patch.type)
  if (patch.assignedTo !== undefined) {
    push('assignee', before.assignedTo ?? '', patch.assignedTo ?? '')
  }
  if (patch.tags !== undefined) {
    push('tags', ((before.tags as string[]) ?? []).join(', '), patch.tags.join(', '))
  }
  if (patch.steps !== undefined) {
    const beforeText = beforeSteps.map((s) => s.action).join('\n')
    const afterText = patch.steps.map((s) => s.action).join('\n')
    push('steps', beforeText, afterText)
  }
  if (patch.template !== undefined) push('template', before.template, patch.template)
  if (patch.stepsText !== undefined) push('steps text', before.stepsText ?? '', patch.stepsText ?? '')
  if (patch.expectedResultText !== undefined) {
    push('expected result text', before.expectedResultText ?? '', patch.expectedResultText ?? '')
  }
  return changes
}

async function captureCaseVersion(
  tx: Tx,
  args: {
    caseId: string
    actorId: string
    before: typeof testCases.$inferSelect
    beforeSteps: VersionStep[]
    patch: UpdateCaseInput['patch']
  },
): Promise<void> {
  const { caseId, actorId, before, beforeSteps, patch } = args
  const snapshot = buildCaseVersionSnapshot(before, beforeSteps)
  const changes = buildCaseVersionChanges(before, beforeSteps, patch)
  if (changes.length === 0) return

  const [latest] = await tx
    .select({ versionNo: caseVersions.versionNo })
    .from(caseVersions)
    .where(eq(caseVersions.caseId, caseId))
    .orderBy(desc(caseVersions.versionNo))
    .limit(1)
  const versionNo = (latest?.versionNo ?? 0) + 1

  const row: NewCaseVersion = {
    id: createId(),
    caseId,
    versionNo,
    snapshot,
    changes,
    createdBy: actorId,
  }
  await tx.insert(caseVersions).values(row)

  const all = await tx
    .select({ id: caseVersions.id, versionNo: caseVersions.versionNo })
    .from(caseVersions)
    .where(eq(caseVersions.caseId, caseId))
    .orderBy(desc(caseVersions.versionNo))
  if (all.length > CASE_VERSION_CAP) {
    const dropIds = all.slice(CASE_VERSION_CAP).map((r) => r.id)
    await tx.delete(caseVersions).where(inArray(caseVersions.id, dropIds))
  }
}

/**
 * Move the dragged cases to just before (or after) an anchor case, or to the
 * end of the list (BUG-188). Order is project-wide: listCases sorts by
 * (position, createdAt, id) across folders. Drags in one project take turns:
 * the transaction's first statement locks the project row (FOR UPDATE), before
 * the moved cases and the anchor are read (BUG-188/FU-1). Room is made on
 * whichever side of the anchor's position holds fewer cases, in one UPDATE:
 * the tail (every case after it) shifts up, or the head (every case before it)
 * shifts down, so positions may go below 0. The moved cases then fill the gap,
 * keeping their current relative order. Cases that share the anchor's position
 * are renumbered in the same step (only those), in (createdAt, id) order.
 * Archived cases share the position space and shift with the rest. Every
 * range is a plain position range on `tc_project_archived_pos_idx`. One
 * transaction; `O(moved + ties)` statements plus a few, and at most about
 * half the project's rows shift (a drag near either end writes a handful).
 */
export async function reorderCases(input: ReorderCasesInput): Promise<void> {
  const { actorId, projectId, targetFolderId } = input
  const movedIds = [...new Set(input.movedCaseIds)]

  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'testCases', 'edit')

  if (movedIds.length === 0) {
    throw new TestCaseServiceError('movedCaseIds must not be empty.', 'INVALID_INPUT')
  }
  if (movedIds.length > MAX_IN_LIST) {
    throw new TestCaseServiceError(`Move at most ${MAX_IN_LIST} cases at once.`, 'INVALID_INPUT')
  }
  if (input.beforeCaseId && input.afterCaseId) {
    throw new TestCaseServiceError('Give beforeCaseId or afterCaseId, not both.', 'INVALID_INPUT')
  }
  const anchorId = input.beforeCaseId ?? input.afterCaseId ?? null
  if (anchorId && movedIds.includes(anchorId)) {
    throw new TestCaseServiceError('A case cannot be moved next to itself.', 'INVALID_INPUT')
  }

  if (targetFolderId) {
    const [folder] = await db
      .select({ id: folders.id })
      .from(folders)
      .where(and(eq(folders.id, targetFolderId), eq(folders.projectId, projectId), isNull(folders.recycledAt)))
      .limit(1)
    if (!folder) {
      throw new TestCaseServiceError('Folder not found.', 'FOLDER_NOT_FOUND')
    }
  }

  type SortKey = { id: string; position: number; createdAt: Date }
  // Cases that only shift to make room weren't edited: keep their updated_at
  // (the column's ON UPDATE would otherwise stamp every one of them).
  const keepUpdatedAt = sql`${testCases.updatedAt}`
  const sortKey = { id: testCases.id, position: testCases.position, createdAt: testCases.createdAt }
  const after = (k: SortKey) =>
    sql`(${testCases.position}, ${testCases.createdAt}, ${testCases.id}) > (${k.position}, ${k.createdAt}, ${k.id})`
  // Both archived values, so MySQL range-scans (project_id, is_archived,
  // position) instead of the primary key (archived cases share the order).
  const inProject = and(eq(testCases.projectId, projectId), inArray(testCases.isArchived, [false, true]))

  const started = Date.now()
  let side: 'head' | 'tail' | 'end' = 'end'
  try {
    await db.transaction(async (tx) => {
      // Drags in one project take turns (BUG-188/FU-1): lock before reading.
      await tx.execute(sql`SELECT id FROM projects WHERE id = ${projectId} FOR UPDATE`)
      const moved: SortKey[] = await tx
        .select(sortKey)
        .from(testCases)
        .where(and(eq(testCases.projectId, projectId), inArray(testCases.id, movedIds)))
        .orderBy(asc(testCases.position), asc(testCases.createdAt), asc(testCases.id))
      if (moved.length !== movedIds.length) {
        const found = new Set(moved.map((m) => m.id))
        throw new TestCaseServiceError(
          `Test case not found: ${movedIds.find((id) => !found.has(id))}`,
          'CASE_NOT_FOUND',
        )
      }
      const notMoved = notInArray(testCases.id, movedIds)

      // The case the moved ones land before (an "after" anchor means before
      // the next case that isn't moving); none = the end of the list.
      let before: SortKey | null = null
      if (anchorId) {
        const [anchor] = await tx
          .select(sortKey)
          .from(testCases)
          .where(and(eq(testCases.id, anchorId), eq(testCases.projectId, projectId)))
          .limit(1)
        if (!anchor) {
          throw new TestCaseServiceError(`Test case not found: ${anchorId}`, 'CASE_NOT_FOUND')
        }
        if (input.beforeCaseId) {
          before = anchor
        } else {
          const [next] = await tx
            .select(sortKey)
            .from(testCases)
            .where(and(inProject, gte(testCases.position, anchor.position), notMoved, after(anchor)))
            .orderBy(asc(testCases.position), asc(testCases.createdAt), asc(testCases.id))
            .limit(1)
          before = next ?? null
        }
      }

      let start: number
      if (before) {
        const p = before.position
        // Cases sharing the anchor's position (the anchor among them) are
        // renumbered with the shift, in (createdAt, id) order; the moved
        // cases go just before the anchor.
        const ties: SortKey[] = await tx
          .select(sortKey)
          .from(testCases)
          .where(and(inProject, eq(testCases.position, p), notMoved))
          .orderBy(asc(testCases.createdAt), asc(testCases.id))
        const anchorAt = ties.findIndex((t) => t.id === before!.id)
        const countWhere = async (range: SQL) => {
          const [row] = await tx
            .select({ n: sql<number>`COUNT(*)` })
            .from(testCases)
            .where(and(inProject, range))
          return Number(row?.n ?? 0)
        }
        const headCount = await countWhere(lt(testCases.position, p))
        const tailCount = await countWhere(gt(testCases.position, p))
        // Room for the moved cases plus the ties' own spread around p.
        const room = ties.length - 1 + moved.length
        let base: number
        if (tailCount <= headCount) {
          side = 'tail'
          base = p
          await tx
            .update(testCases)
            .set({ position: sql`${testCases.position} + ${room}`, updatedAt: keepUpdatedAt })
            .where(and(inProject, gt(testCases.position, p), notMoved))
        } else {
          // Positions may go below 0 (signed int); new cases still go last.
          side = 'head'
          base = p - room
          await tx
            .update(testCases)
            .set({ position: sql`${testCases.position} - ${room}`, updatedAt: keepUpdatedAt })
            .where(and(inProject, lt(testCases.position, p), notMoved))
        }
        // The ties fill base … base+room, leaving a gap of moved.length just
        // before the anchor; the anchor alone, head side, keeps its position.
        for (let i = 0; i < ties.length; i++) {
          const to = base + i + (i >= anchorAt ? moved.length : 0)
          if (to !== p) {
            await tx
              .update(testCases)
              .set({ position: to, updatedAt: keepUpdatedAt })
              .where(eq(testCases.id, ties[i]!.id))
          }
        }
        start = base + anchorAt
      } else {
        const [maxRow] = await tx
          .select({ max: sql<number | null>`MAX(${testCases.position})` })
          .from(testCases)
          .where(and(eq(testCases.projectId, projectId), notMoved))
        start = maxRow?.max == null ? 0 : Number(maxRow.max) + 1
      }

      for (let i = 0; i < moved.length; i++) {
        const set: { position: number; folderId?: string | null } = { position: start + i }
        if (targetFolderId !== undefined) set.folderId = targetFolderId
        await tx.update(testCases).set(set).where(eq(testCases.id, moved[i]!.id))
      }

      await recordAudit(
        {
          projectId,
          entityType: 'test_case',
          entityId: projectId,
          action: 'case.reordered',
          actorId,
          newValue: {
            movedCaseIds: moved.map((m) => m.id),
            beforeCaseId: input.beforeCaseId ?? null,
            afterCaseId: input.afterCaseId ?? null,
            targetFolderId: targetFolderId ?? null,
          },
        },
        tx,
      )
    })
  } catch (err: unknown) {
    if (err instanceof TestCaseServiceError) throw err
    const message = err instanceof Error ? err.message : String(err)
    logger.error('[TestCaseService] reorderCases failed', { projectId, error: message })
    throw new TestCaseServiceError(`Case reorder failed: ${message}`, 'TRANSACTION_FAILED')
  }

  logger.info('[TestCaseService] cases moved', {
    projectId,
    count: movedIds.length,
    side,
    elapsedMs: Date.now() - started,
  })
}

export async function bulkUpdateCases(input: BulkCasesInput): Promise<BulkCasesResult> {
  const { actorId, projectId, action, assignedTo, onChunk } = input
  await assertBulkCasesAccess(actorId, projectId, action)

  if (action === 'assign' && assignedTo === undefined) {
    throw new TestCaseServiceError('assignedTo is required for assign.', 'INVALID_INPUT')
  }
  if (action === 'assign') await assertAssignableMember(projectId, assignedTo)
  if (action === 'move' && input.folderId === undefined) {
    throw new TestCaseServiceError('folderId is required for move (null for No folder).', 'INVALID_INPUT')
  }

  if (action === 'recycle' || action === 'copy' || action === 'restore_recycled' || action === 'set_fields') {
    throw new TestCaseServiceError(`Bulk ${action} has its own chunked service.`, 'INVALID_INPUT')
  }
  const plan = await resolveBulkCandidates({ projectId, action, caseIds: input.caseIds, scope: input.scope })
  const { skipped } = plan
  const caseIds = plan.targetIds

  if (caseIds.length === 0) {
    if (skipped.length > 0) return { count: 0, skipped }
    throw new TestCaseServiceError('No matching test cases in this scope.', 'INVALID_INPUT')
  }

  if (action === 'move' && input.folderId) {
    const [folder] = await db
      .select({ id: folders.id })
      .from(folders)
      .where(
        and(
          eq(folders.id, input.folderId),
          eq(folders.projectId, projectId),
          isNull(folders.recycledAt),
        ),
      )
      .limit(1)
    if (!folder) {
      throw new TestCaseServiceError('Folder not found.', 'FOLDER_NOT_FOUND')
    }
  }

  const rows: Array<{ id: string; caseRef: string; title: string }> = []
  for (const chunk of chunkArray(caseIds, MAX_IN_LIST)) {
    const part = await db
      .select({ id: testCases.id, caseRef: testCases.caseRef, title: testCases.title })
      .from(testCases)
      .where(and(eq(testCases.projectId, projectId), inArray(testCases.id, chunk)))
    rows.push(...part)
  }
  if (rows.length !== caseIds.length) {
    throw new TestCaseServiceError('One or more test cases were not found.', 'CASE_NOT_FOUND')
  }

  const patch =
    action === 'archive'
      ? { isArchived: true }
      : action === 'unarchive'
        ? { isArchived: false }
        : action === 'move'
          ? { folderId: input.folderId ?? null }
          : { assignedTo: assignedTo ?? null }

  const auditDetail = rows.slice(0, BULK_AUDIT_DETAIL_CAP)

  try {
    await db.transaction(async (tx) => {
      let done = 0
      for (const chunk of chunkArray(caseIds, MAX_IN_LIST)) {
        const where = and(eq(testCases.projectId, projectId), inArray(testCases.id, chunk))
        await tx
          .update(testCases)
          .set(patch)
          // Unarchive never takes a case out of the case recycle bin, whatever resolved it.
          .where(action === 'unarchive' ? and(where, isNull(testCases.recycledAt)) : where)
        done += chunk.length
        if (onChunk) await onChunk(done, caseIds.length)
      }

      await recordAudit(
        {
          projectId,
          entityType: 'test_case',
          entityId: caseIds[0],
          action: `case.bulk_${action}`,
          actorId,
          newValue: {
            count: rows.length,
            ...(input.scope ? { scope: input.scope } : {}),
            ...(skipped.length > 0 ? { skipped: skipped.map((s) => ({ reason: s.reason, count: s.count })) } : {}),
            ...(rows.length <= BULK_AUDIT_DETAIL_CAP
              ? {
                  caseIds,
                  caseRefs: rows.map((r) => r.caseRef),
                  titles: rows.map((r) => r.title),
                }
              : {
                  caseRefs: auditDetail.map((r) => r.caseRef),
                  titles: auditDetail.map((r) => r.title),
                }),
            ...patch,
          },
        },
        tx,
      )
    })
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err)
    logger.error('[TestCaseService] bulkUpdateCases failed', { projectId, action, error: message })
    throw new TestCaseServiceError(`Bulk case update failed: ${message}`, 'TRANSACTION_FAILED')
  }

  logger.info('[TestCaseService] bulk cases updated', { projectId, action, count: caseIds.length })
  return { count: caseIds.length, skipped }
}

function affectedRowCount(result: unknown): number {
  const header = Array.isArray(result) ? result[0] : result
  if (header && typeof header === 'object' && 'affectedRows' in header) {
    return Number((header as { affectedRows: number }).affectedRows) || 0
  }
  return 0
}

/** Totals a chunk-committing bulk job carries across a retry (BUG-166). */
export interface BulkChunkProgress {
  committedChunks: number
  /** Cases the action changed so far. */
  changed: number
  /** Cases deliberately left alone so far (recycle: they have run results). */
  kept: number
  keptRefs: string[]
}

/** What a retried job hands back: the candidates resolved on its first run, and its totals. */
export interface BulkChunkResume {
  candidateIds: string[]
  skipped: BulkCasesSkipped[]
  progress: BulkChunkProgress
}

export interface ChunkedBulkInput {
  actorId: string
  projectId: string
  caseIds?: string[]
  scope?: CaseBulkActionScope
  resume?: BulkChunkResume
  /**
   * Runs inside each chunk's transaction, so a job's progress commits with its chunk and a
   * retry never redoes a committed chunk.
   */
  onChunkCommitted?: (tx: Tx, progress: BulkChunkProgress, total: number) => Promise<void>
  /**
   * WI-116: the job running this copy. Its copies are written hidden (buildingCaseValues) and shown all at once,
   * with the summary audit row, after the last chunk (revealBuiltBy). Unset (inline copies): nothing changes.
   */
  buildingJobId?: string
}

export const EMPTY_BULK_CHUNK_PROGRESS: BulkChunkProgress = { committedChunks: 0, changed: 0, kept: 0, keptRefs: [] }

const BULK_KEPT_REFS_CAP = 50

/**
 * Bulk Delete (BUG-166): recycle a page, folder subtree, Unfiled or the whole project.
 * Cases with recorded run results are kept (VF-19's three signals), the rest go to the
 * case recycle bin. One transaction per chunk of MAX_IN_LIST, one
 * `case.bulk_recycled` audit row per chunk and a `case.bulk_delete` summary row.
 */
export async function recycleCasesBulk(
  input: ChunkedBulkInput & {
    /** WI-163: a folder delete's job recycles through this runner; its audit rows say so. */
    auditSource?: 'bulk_delete' | 'folder_delete'
  },
): Promise<BulkCasesResult> {
  const auditSource = input.auditSource ?? 'bulk_delete'
  const { actorId, projectId } = input
  await assertBulkCasesAccess(actorId, projectId, 'recycle')

  const resume: BulkChunkResume =
    input.resume ??
    (await resolveBulkCandidates({ projectId, action: 'recycle', caseIds: input.caseIds, scope: input.scope })
      .then((plan) => ({ candidateIds: plan.targetIds, skipped: plan.skipped, progress: { ...EMPTY_BULK_CHUNK_PROGRESS } })))
  const { candidateIds, skipped } = resume
  if (candidateIds.length === 0) {
    if (skipped.length > 0) return { count: 0, skipped }
    throw new TestCaseServiceError('No matching test cases in this scope.', 'INVALID_INPUT')
  }

  let progress: BulkChunkProgress = { ...resume.progress, keptRefs: [...resume.progress.keptRefs] }
  const chunks = chunkArray(candidateIds, MAX_IN_LIST)
  const changedIds: string[] | undefined = chunks.length === 1 && !input.resume ? [] : undefined

  for (let index = progress.committedChunks; index < chunks.length; index += 1) {
    const chunk = chunks[index]!
    const withResults = await findCaseIdsWithRecordedResults(projectId, chunk)
    const toRecycle = chunk.filter((id) => !withResults.has(id))
    const keptIds = chunk.filter((id) => withResults.has(id))
    const keptRefs = await caseRefsFor(projectId, keptIds, BULK_KEPT_REFS_CAP - progress.keptRefs.length)
    const recycledAt = new Date()
    try {
      progress = await db.transaction(async (tx) => {
        let changed = 0
        if (toRecycle.length > 0) {
          changed = await recycleCasesKeepingArchived(tx, projectId, toRecycle, recycledAt, actorId)
          await recordAudit(
            {
              projectId,
              entityType: 'test_case',
              entityId: toRecycle[0]!,
              action: 'case.bulk_recycled',
              actorId,
              newValue: { count: changed },
              metadata: { caseIds: toRecycle, source: auditSource },
            },
            tx,
          )
        }
        const next: BulkChunkProgress = {
          committedChunks: index + 1,
          changed: progress.changed + changed,
          kept: progress.kept + keptIds.length,
          keptRefs: [...progress.keptRefs, ...keptRefs].slice(0, BULK_KEPT_REFS_CAP),
        }
        if (input.onChunkCommitted) await input.onChunkCommitted(tx, next, candidateIds.length)
        return next
      })
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err)
      logger.error('[TestCaseService] recycleCasesBulk chunk failed', { projectId, chunk: index, error: message })
      throw new TestCaseServiceError(
        `Bulk delete stopped after ${progress.changed} cases were moved to the recycle bin: ${message}`,
        'TRANSACTION_FAILED',
      )
    }
    changedIds?.push(...toRecycle)
  }

  await recordAudit({
    projectId,
    entityType: 'test_case',
    entityId: candidateIds[0]!,
    action: 'case.bulk_delete',
    actorId,
    newValue: { recycledCount: progress.changed, keptCount: progress.kept, keptCaseRefs: progress.keptRefs },
    metadata: { source: auditSource, ...(input.scope ? { scope: input.scope } : {}) },
  })

  logger.info('[TestCaseService] bulk recycle', { projectId, recycled: progress.changed, kept: progress.kept })
  const allSkipped = [...skipped]
  if (progress.kept > 0) {
    allSkipped.push({ reason: 'has_run_results', count: progress.kept, sampleCaseRefs: progress.keptRefs.slice(0, 10) })
  }
  return { count: progress.changed, skipped: allSkipped, ...(changedIds ? { changedIds } : {}) }
}

/**
 * Restore from the case recycle bin in bulk (WI-21, case part): a page, more than 1,000
 * picked ids, or the whole bin (`{ recycleBin: true }`). Same result as restoreCase:
 * back in the library (or the Archived view, if archived before Delete), recycledAt/recycledBy cleared. No retention check (purge-final
 * removes retention). One transaction and one `case.bulk_restored` audit row per chunk.
 */
export async function restoreRecycledCasesBulk(
  input: ChunkedBulkInput & {
    /** WI-163: a folder restore's job restores through this runner; its audit rows say so. */
    auditSource?: 'bulk_restore' | 'folder_restore'
  },
): Promise<BulkCasesResult> {
  const { actorId, projectId } = input
  const auditSource = input.auditSource ?? 'bulk_restore'
  await assertBulkCasesAccess(actorId, projectId, 'restore_recycled')

  const resume: BulkChunkResume =
    input.resume ??
    (await resolveBulkCandidates({ projectId, action: 'restore_recycled', caseIds: input.caseIds, scope: input.scope })
      .then((plan) => ({ candidateIds: plan.targetIds, skipped: plan.skipped, progress: { ...EMPTY_BULK_CHUNK_PROGRESS } })))
  const { candidateIds, skipped } = resume
  if (candidateIds.length === 0) {
    if (skipped.length > 0) return { count: 0, skipped }
    throw new TestCaseServiceError('The case recycle bin is empty.', 'INVALID_INPUT')
  }

  let progress: BulkChunkProgress = { ...resume.progress, keptRefs: [...resume.progress.keptRefs] }
  const chunks = chunkArray(candidateIds, MAX_IN_LIST)
  const changedIds: string[] | undefined = chunks.length === 1 && !input.resume ? [] : undefined

  for (let index = progress.committedChunks; index < chunks.length; index += 1) {
    const chunk = chunks[index]!
    try {
      progress = await db.transaction(async (tx) => {
        const changed = await restoreCasesKeepingArchived(tx, projectId, chunk)
        await recordAudit(
          {
            projectId,
            entityType: 'test_case',
            entityId: chunk[0]!,
            action: 'case.bulk_restored',
            actorId,
            newValue: { count: changed },
            metadata: { caseIds: chunk, source: auditSource },
          },
          tx,
        )
        const next: BulkChunkProgress = {
          committedChunks: index + 1,
          changed: progress.changed + changed,
          kept: progress.kept + (chunk.length - changed),
          keptRefs: progress.keptRefs,
        }
        if (input.onChunkCommitted) await input.onChunkCommitted(tx, next, candidateIds.length)
        return next
      })
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err)
      logger.error('[TestCaseService] restoreRecycledCasesBulk chunk failed', { projectId, chunk: index, error: message })
      throw new TestCaseServiceError(
        `Restore stopped after ${progress.changed} cases were restored: ${message}`,
        'TRANSACTION_FAILED',
      )
    }
    changedIds?.push(...chunk)
  }

  await recordAudit({
    projectId,
    entityType: 'test_case',
    entityId: candidateIds[0]!,
    action: 'case.bulk_restore',
    actorId,
    newValue: { restoredCount: progress.changed },
    metadata: { source: auditSource, ...(input.scope ? { scope: input.scope } : {}) },
  })

  logger.info('[TestCaseService] bulk restore from recycle bin', { projectId, restored: progress.changed })
  const allSkipped = [...skipped]
  if (progress.kept > 0) allSkipped.push({ reason: 'not_recycled', count: progress.kept, sampleCaseRefs: [] })
  return { count: progress.changed, skipped: allSkipped, ...(changedIds ? { changedIds } : {}) }
}

/**
 * Bulk field edit (WI-136): priority, type, tags and/or one custom field on picked library cases or a scope. One
 * transaction per chunk of MAX_IN_LIST; a retried job continues after the last committed chunk (BUG-166). Each
 * changed case gets what a single edit gives it: a `case_versions` row for priority, type and tags (snapshot with its
 * steps) and a `case.updated` audit row (`metadata.source: 'bulk_edit'`); a case already holding the values gets
 * nothing and is counted `unchanged` (carried in the chunk progress's `kept`). One `case.bulk_edit` summary row.
 */
export async function setFieldsBulk(input: ChunkedBulkInput & { set: CaseFieldSet }): Promise<BulkCasesResult> {
  const { actorId, projectId } = input
  await assertBulkCasesAccess(actorId, projectId, 'set_fields')
  // Every run, a job's too: a field deactivated since the request fails the job before it writes (Pitfalls).
  const prepared = await assertSetFieldsValid(projectId, input.set)
  const { set, tags, field, fieldValue } = prepared
  const fieldType = field?.type as CustomFieldType | undefined

  const resume: BulkChunkResume =
    input.resume ??
    (await resolveBulkCandidates({ projectId, action: 'set_fields', caseIds: input.caseIds, scope: input.scope })
      .then((plan) => ({ candidateIds: plan.targetIds, skipped: plan.skipped, progress: { ...EMPTY_BULK_CHUNK_PROGRESS } })))
  const { candidateIds, skipped } = resume
  if (candidateIds.length === 0) {
    if (skipped.length > 0) return { count: 0, unchanged: 0, skipped }
    throw new TestCaseServiceError('No matching test cases in this scope.', 'INVALID_INPUT')
  }

  let progress: BulkChunkProgress = { ...resume.progress, keptRefs: [...resume.progress.keptRefs] }
  const chunks = chunkArray(candidateIds, MAX_IN_LIST)
  const changedIds: string[] | undefined = chunks.length === 1 && !input.resume ? [] : undefined
  const sample: Array<{ caseRef: string; title: string }> = []

  for (let index = progress.committedChunks; index < chunks.length; index += 1) {
    const chunk = chunks[index]!
    try {
      const done = await db.transaction(async (tx) => {
        // Library rows only: a case archived since the candidates were resolved is left alone.
        const rows = await tx
          .select()
          .from(testCases)
          .where(and(eq(testCases.projectId, projectId), inArray(testCases.id, chunk), eq(testCases.isArchived, false)))
        const storedByCase = new Map<string, StoredFieldValue>()
        if (field) {
          const stored = await tx
            .select({
              caseId: caseCustomFieldValues.caseId,
              valueText: caseCustomFieldValues.valueText,
              valueNumber: caseCustomFieldValues.valueNumber,
              valueBoolean: caseCustomFieldValues.valueBoolean,
              valueJson: caseCustomFieldValues.valueJson,
            })
            .from(caseCustomFieldValues)
            .where(and(eq(caseCustomFieldValues.fieldId, field.id), inArray(caseCustomFieldValues.caseId, chunk)))
          for (const row of stored) storedByCase.set(row.caseId, row)
        }

        type CaseEdit = { row: (typeof rows)[number]; patch: UpdateCaseInput['patch']; field: boolean }
        const edits: CaseEdit[] = []
        for (const row of rows) {
          const patch: UpdateCaseInput['patch'] = {}
          if (set.priority !== undefined && row.priority !== set.priority) patch.priority = set.priority
          if (set.type !== undefined && row.type !== set.type) patch.type = set.type
          if (tags) {
            const current = (row.tags as string[] | null) ?? []
            const next = nextTags(current, tags)
            if (!sameList(current, next)) patch.tags = next
          }
          const fieldChanges = !!field && !storedValueMatches(fieldType!, storedByCase.get(row.id), fieldValue ?? null)
          if (Object.keys(patch).length > 0 || fieldChanges) edits.push({ row, patch, field: fieldChanges })
        }

        const idsWhere = (key: 'priority' | 'type') => edits.filter((e) => e.patch[key] !== undefined).map((e) => e.row.id)
        const priorityIds = idsWhere('priority')
        if (priorityIds.length > 0) await tx.update(testCases).set({ priority: set.priority! }).where(inArray(testCases.id, priorityIds))
        const typeIds = idsWhere('type')
        if (typeIds.length > 0) await tx.update(testCases).set({ type: set.type! }).where(inArray(testCases.id, typeIds))
        const tagEdits = edits.filter((e) => e.patch.tags !== undefined)
        if (tagEdits.length > 0) {
          const whens = tagEdits.map((e) => sql`WHEN ${e.row.id} THEN CAST(${JSON.stringify(e.patch.tags)} AS JSON)`)
          await tx
            .update(testCases)
            .set({ tags: sql`CASE ${testCases.id} ${sql.join(whens, sql` `)} END` })
            .where(inArray(testCases.id, tagEdits.map((e) => e.row.id)))
        }
        const fieldIds = edits.filter((e) => e.field).map((e) => e.row.id)
        if (field && fieldIds.length > 0) {
          if (fieldValue) {
            // Every value column named, three of them NULL, so exactly one stays populated (schema invariant).
            await tx
              .insert(caseCustomFieldValues)
              .values(fieldIds.map((caseId) => ({ id: createId(), caseId, fieldId: field.id, ...fieldValue })))
              .onDuplicateKeyUpdate({
                set: {
                  valueText: sql`VALUES(${caseCustomFieldValues.valueText})`,
                  valueNumber: sql`VALUES(${caseCustomFieldValues.valueNumber})`,
                  valueBoolean: sql`VALUES(${caseCustomFieldValues.valueBoolean})`,
                  valueJson: sql`VALUES(${caseCustomFieldValues.valueJson})`,
                },
              })
          } else {
            await tx
              .delete(caseCustomFieldValues)
              .where(and(eq(caseCustomFieldValues.fieldId, field.id), inArray(caseCustomFieldValues.caseId, fieldIds)))
          }
        }

        // Versions for priority, type and tags: one grouped read, one insert, one prune (keeps the newest CASE_VERSION_CAP).
        const versioned = edits.filter((e) => Object.keys(e.patch).length > 0)
        if (versioned.length > 0) {
          const versionedIds = versioned.map((e) => e.row.id)
          const steps = await tx
            .select({ id: testCaseSteps.id, testCaseId: testCaseSteps.testCaseId, action: testCaseSteps.action, expectedResult: testCaseSteps.expectedResult })
            .from(testCaseSteps)
            .where(inArray(testCaseSteps.testCaseId, versionedIds))
            .orderBy(asc(testCaseSteps.testCaseId), asc(testCaseSteps.position))
          const stepsByCase = new Map<string, VersionStep[]>()
          for (const step of steps) {
            const list = stepsByCase.get(step.testCaseId) ?? []
            list.push(step)
            stepsByCase.set(step.testCaseId, list)
          }
          const latest = await tx
            .select({ caseId: caseVersions.caseId, max: sql<number>`MAX(${caseVersions.versionNo})` })
            .from(caseVersions)
            .where(inArray(caseVersions.caseId, versionedIds))
            .groupBy(caseVersions.caseId)
          const latestByCase = new Map(latest.map((row) => [row.caseId, Number(row.max)]))
          const versionRows: NewCaseVersion[] = versioned.map((e) => {
            const beforeSteps = stepsByCase.get(e.row.id) ?? []
            return {
              id: createId(),
              caseId: e.row.id,
              versionNo: (latestByCase.get(e.row.id) ?? 0) + 1,
              snapshot: buildCaseVersionSnapshot(e.row, beforeSteps),
              changes: buildCaseVersionChanges(e.row, beforeSteps, e.patch),
              createdBy: actorId,
            }
          })
          await tx.insert(caseVersions).values(versionRows)
          const prune = versionRows.filter((row) => row.versionNo > CASE_VERSION_CAP)
          if (prune.length > 0) {
            const limits = prune.map((row) => sql`WHEN ${row.caseId} THEN ${row.versionNo - CASE_VERSION_CAP}`)
            await tx
              .delete(caseVersions)
              .where(
                and(
                  inArray(caseVersions.caseId, prune.map((row) => row.caseId)),
                  sql`${caseVersions.versionNo} <= CASE ${caseVersions.caseId} ${sql.join(limits, sql` `)} END`,
                ),
              )
          }
        }

        // One case.updated row per changed case; oldValue has exactly newValue's keys (NEW-12).
        await recordAuditMany(
          edits.map((e) => {
            const keys = Object.keys(e.patch)
            const oldValue: Record<string, unknown> = {
              ...pickAuditOldValue(e.row, keys),
              ...(e.patch.tags !== undefined ? { tags: (e.row.tags as string[] | null) ?? [] } : {}),
            }
            const newValue: Record<string, unknown> = { ...e.patch }
            if (e.field) {
              oldValue.customFields = { [field!.id]: decodeFieldValue(fieldType!, storedByCase.get(e.row.id)) }
              newValue.customFields = { [field!.id]: decodeFieldValue(fieldType!, fieldValue ?? null) }
            }
            return {
              projectId,
              entityType: 'test_case',
              entityId: e.row.id,
              action: 'case.updated',
              actorId,
              oldValue,
              newValue,
              metadata: { caseRef: e.row.caseRef, source: 'bulk_edit', ...(e.field ? { fieldName: field!.name } : {}) },
            }
          }),
          tx,
        )

        const next: BulkChunkProgress = {
          committedChunks: index + 1,
          changed: progress.changed + edits.length,
          // set_fields: `kept` carries the cases already holding the values (unchanged).
          kept: progress.kept + (chunk.length - edits.length),
          keptRefs: progress.keptRefs,
        }
        if (input.onChunkCommitted) await input.onChunkCommitted(tx, next, candidateIds.length)
        return { next, changed: edits.map((e) => e.row) }
      })
      progress = done.next
      changedIds?.push(...done.changed.map((row) => row.id))
      for (const row of done.changed) {
        if (sample.length < BULK_AUDIT_DETAIL_CAP) sample.push({ caseRef: row.caseRef, title: row.title })
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err)
      logger.error('[TestCaseService] setFieldsBulk chunk failed', { projectId, chunk: index, error: message })
      throw new TestCaseServiceError(
        `Bulk edit stopped after ${progress.changed} cases were updated: ${message}`,
        'TRANSACTION_FAILED',
      )
    }
  }

  await recordAudit({
    projectId,
    entityType: 'test_case',
    entityId: candidateIds[0]!,
    action: 'case.bulk_edit',
    actorId,
    newValue: {
      count: progress.changed,
      unchanged: progress.kept,
      set: {
        ...(set.priority !== undefined ? { priority: set.priority } : {}),
        ...(set.type !== undefined ? { type: set.type } : {}),
        ...(tags ? { tags } : {}),
        ...(field ? { customField: { fieldId: field.id, fieldName: field.name, value: decodeFieldValue(fieldType!, fieldValue ?? null) } } : {}),
      },
      ...(input.scope ? { scope: input.scope } : {}),
      ...(skipped.length > 0 ? { skipped: skipped.map((s) => ({ reason: s.reason, count: s.count })) } : {}),
      caseRefs: sample.map((row) => row.caseRef),
      titles: sample.map((row) => row.title),
    },
    metadata: { source: 'bulk_edit' },
  })

  logger.info('[TestCaseService] bulk field edit', { projectId, changed: progress.changed, unchanged: progress.kept })
  return { count: progress.changed, unchanged: progress.kept, skipped, ...(changedIds ? { changedIds } : {}) }
}

export interface CopyCasesBulkInput extends ChunkedBulkInput {
  preset: CaseCopyPreset
  /** Copy only: destination folder (null = Unfiled). Clone keeps each case's own folder. */
  folderId?: string | null
  /** Copy only; Clone always keeps tags. */
  keepTags?: boolean
  /** Copy only; Clone never keeps requirement links. */
  keepRequirements?: boolean
}

const COPY_TITLE_SUFFIX = ' (copy)'
const TITLE_MAX = 500
const COPY_INSERT_BATCH = 1000

function cloneTitle(title: string): string {
  const room = TITLE_MAX - COPY_TITLE_SUFFIX.length
  return `${title.length > room ? title.slice(0, room) : title}${COPY_TITLE_SUFFIX}`
}

async function insertInBatches<T>(rows: T[], insert: (batch: T[]) => Promise<unknown>): Promise<void> {
  for (const batch of chunkArray(rows, COPY_INSERT_BATCH)) await insert(batch)
}

/**
 * One server copy behind Clone and Copy (BUG-165, BUG-166). Copies title, priority, type,
 * preconditions, description, assignee, steps and the project's custom field values
 * (no required-field check, as `creationSource: 'copy'`); tags and requirement links per
 * the preset. Never comments, attachments, run or plan membership, versions or defect
 * links. Refs are reserved per chunk; copies are appended after the project's last
 * position in source order. One transaction and one `case.bulk_copied` audit row per chunk.
 */
export async function copyCasesBulk(input: CopyCasesBulkInput): Promise<BulkCasesResult> {
  const { actorId, projectId, preset } = input
  await assertBulkCasesAccess(actorId, projectId, 'copy')
  const targetFolderId = preset === 'copy' ? (input.folderId ?? null) : undefined
  if (preset === 'copy' && input.folderId === undefined) {
    throw new TestCaseServiceError('folderId is required for copy (null for No folder).', 'INVALID_INPUT')
  }
  if (targetFolderId) {
    const [folder] = await db
      .select({ id: folders.id })
      .from(folders)
      .where(and(eq(folders.id, targetFolderId), eq(folders.projectId, projectId), isNull(folders.recycledAt)))
      .limit(1)
    if (!folder) throw new TestCaseServiceError('Folder not found.', 'FOLDER_NOT_FOUND')
  }
  const keepTags = preset === 'clone' || input.keepTags !== false
  const keepRequirements = preset === 'copy' && input.keepRequirements === true

  const resume: BulkChunkResume =
    input.resume ??
    (await resolveBulkCandidates({ projectId, action: 'copy', caseIds: input.caseIds, scope: input.scope })
      .then((plan) => ({ candidateIds: plan.targetIds, skipped: plan.skipped, progress: { ...EMPTY_BULK_CHUNK_PROGRESS } })))
  const { candidateIds, skipped } = resume
  if (candidateIds.length === 0) {
    if (skipped.length > 0) return { count: 0, skipped }
    throw new TestCaseServiceError('No matching test cases in this scope.', 'INVALID_INPUT')
  }

  const assignedFieldIds = (await loadAssignedFields(projectId)).map((field) => field.id)
  let progress: BulkChunkProgress = { ...resume.progress, keptRefs: [...resume.progress.keptRefs] }
  const chunks = chunkArray(candidateIds, MAX_IN_LIST)
  const createdIds: string[] | undefined = chunks.length === 1 && !input.resume ? [] : undefined

  for (let index = progress.committedChunks; index < chunks.length; index += 1) {
    const chunk = chunks[index]!
    const sourceRows = await db
      .select()
      .from(testCases)
      .where(and(eq(testCases.projectId, projectId), inArray(testCases.id, chunk)))
    const byId = new Map(sourceRows.map((row) => [row.id, row]))
    // A source archived, recycled or gone since it was resolved is left out (and counted).
    const sources = chunk
      .map((id) => byId.get(id))
      .filter((row): row is NonNullable<typeof row> => !!row && !row.isArchived && row.recycledAt == null)
    const vanished = chunk.length - sources.length
    const sourceIds = sources.map((row) => row.id)

    const steps = sourceIds.length
      ? await db.select().from(testCaseSteps).where(inArray(testCaseSteps.testCaseId, sourceIds)).orderBy(asc(testCaseSteps.position))
      : []
    const fieldValues = sourceIds.length && assignedFieldIds.length
      ? await db
          .select()
          .from(caseCustomFieldValues)
          .where(and(inArray(caseCustomFieldValues.caseId, sourceIds), inArray(caseCustomFieldValues.fieldId, assignedFieldIds)))
      : []
    const requirementLinks = sourceIds.length && keepRequirements
      ? await db.select().from(caseRequirements).where(inArray(caseRequirements.testCaseId, sourceIds))
      : []

    const firstRef = sources.length ? await mintCaseRefBlock(projectId, sources.length) : 0
    try {
      progress = await db.transaction(async (tx) => {
        const newIdBySource = new Map<string, string>()
        const mapping: Array<{ from: string; to: string }> = []
        if (sources.length > 0) {
          const [maxPosRow] = await tx
            .select({ maxPos: sql<number>`COALESCE(MAX(${testCases.position}), 0)` })
            .from(testCases)
            .where(eq(testCases.projectId, projectId))
          const basePosition = Number(maxPosRow?.maxPos ?? 0)
          const newRows: NewTestCase[] = sources.map((src, i) => {
            const id = createId()
            const caseRef = `TC-${firstRef + i}`
            newIdBySource.set(src.id, id)
            mapping.push({ from: src.caseRef, to: caseRef })
            return {
              id,
              caseRef,
              projectId,
              folderId: preset === 'clone' ? src.folderId : (targetFolderId ?? null),
              title: preset === 'clone' ? cloneTitle(src.title) : src.title,
              priority: src.priority,
              type: src.type,
              preconditions: src.preconditions,
              description: src.description,
              // WI-135: a copy keeps the template and both Text blocks (a Text case has no steps to copy).
              template: src.template,
              stepsText: src.stepsText,
              expectedResultText: src.expectedResultText,
              tags: keepTags ? ((src.tags as string[] | null) ?? []) : [],
              assignedTo: src.assignedTo,
              createdBy: actorId,
              position: basePosition + i + 1,
              // WI-116: a job's copies stay hidden until the job reveals them.
              ...(input.buildingJobId ? buildingCaseValues(input.buildingJobId) : {}),
            }
          })
          await insertInBatches(newRows, (batch) => tx.insert(testCases).values(batch))
          const newSteps: NewTestCaseStep[] = steps.map((step) => ({
            id: createId(),
            testCaseId: newIdBySource.get(step.testCaseId)!,
            position: step.position,
            action: step.action,
            expectedResult: step.expectedResult,
          }))
          await insertInBatches(newSteps, (batch) => tx.insert(testCaseSteps).values(batch))
          const newValues = fieldValues.map((value) => ({
            id: createId(),
            caseId: newIdBySource.get(value.caseId)!,
            fieldId: value.fieldId,
            valueText: value.valueText,
            valueNumber: value.valueNumber,
            valueBoolean: value.valueBoolean,
            valueJson: value.valueJson,
          }))
          await insertInBatches(newValues, (batch) => tx.insert(caseCustomFieldValues).values(batch))
          const newLinks = requirementLinks.map((link) => ({
            id: createId(),
            testCaseId: newIdBySource.get(link.testCaseId)!,
            requirementId: link.requirementId,
          }))
          await insertInBatches(newLinks, (batch) => tx.insert(caseRequirements).values(batch))
          await recordAudit(
            {
              projectId,
              entityType: 'test_case',
              entityId: newIdBySource.get(sources[0]!.id)!,
              action: 'case.bulk_copied',
              actorId,
              newValue: {
                count: newRows.length,
                preset,
                ...(preset === 'copy' ? { folderId: targetFolderId ?? null } : {}),
                copies: mapping.slice(0, BULK_AUDIT_DETAIL_CAP),
              },
              metadata: { source: preset === 'clone' ? 'bulk_clone' : 'bulk_copy' },
            },
            tx,
          )
        }
        const next: BulkChunkProgress = {
          committedChunks: index + 1,
          changed: progress.changed + sources.length,
          kept: progress.kept + vanished,
          keptRefs: progress.keptRefs,
        }
        if (input.onChunkCommitted) await input.onChunkCommitted(tx, next, candidateIds.length)
        if (createdIds) createdIds.push(...newIdBySource.values())
        return next
      })
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err)
      logger.error('[TestCaseService] copyCasesBulk chunk failed', { projectId, chunk: index, error: message })
      // WI-116: a job's copies are hidden until it completes, so none is "copied" yet.
      throw new TestCaseServiceError(
        input.buildingJobId
          ? `Copy stopped after ${progress.changed} of ${candidateIds.length} cases: ${message}`
          : `Copy stopped after ${progress.changed} cases were copied: ${message}`,
        'TRANSACTION_FAILED',
      )
    }
  }

  const summary: RecordAuditInput = {
    projectId,
    entityType: 'test_case',
    entityId: candidateIds[0]!,
    action: preset === 'clone' ? 'case.bulk_clone' : 'case.bulk_copy',
    actorId,
    newValue: {
      copiedCount: progress.changed,
      ...(progress.kept > 0 ? { skippedCount: progress.kept } : {}),
      ...(preset === 'copy' ? { folderId: targetFolderId ?? null, keepTags, keepRequirements } : {}),
    },
    metadata: { source: preset === 'clone' ? 'bulk_clone' : 'bulk_copy', ...(input.scope ? { scope: input.scope } : {}) },
  }
  if (input.buildingJobId) {
    const jobId = input.buildingJobId
    // WI-116: every copy appears at once, with the summary row. A retry after this commit reveals nothing and
    // writes no second summary.
    await db.transaction(async (tx) => {
      const shown = await revealBuiltBy(jobId, tx)
      if (shown.cases > 0 || progress.changed === 0) await recordAudit(summary, tx)
    })
  } else {
    await recordAudit(summary)
  }

  logger.info('[TestCaseService] bulk copy', { projectId, preset, copied: progress.changed })
  const allSkipped = [...skipped]
  if (progress.kept > 0) allSkipped.push({ reason: 'vanished', count: progress.kept, sampleCaseRefs: [] })
  return { count: progress.changed, skipped: allSkipped, ...(createdIds ? { changedIds: createdIds } : {}) }
}

function toCaseVersionIO(
  row: typeof caseVersions.$inferSelect,
  createdByName: string | null = null,
): CaseVersionIO {
  return {
    id: row.id,
    caseId: row.caseId,
    versionNo: row.versionNo,
    snapshot: row.snapshot as CaseVersionSnapshot,
    changes: (row.changes as CaseVersionChange[]) ?? [],
    createdBy: row.createdBy,
    createdByName,
    createdAt: row.createdAt,
  }
}

export async function listCaseVersions(
  actorId: string,
  projectId: string,
  caseId: string,
): Promise<CaseVersionIO[]> {
  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'testCases', 'view')

  const [existing] = await db
    .select({ id: testCases.id })
    .from(testCases)
    .where(and(eq(testCases.id, caseId), eq(testCases.projectId, projectId)))
    .limit(1)
  if (!existing) {
    throw new TestCaseServiceError('Test case not found.', 'CASE_NOT_FOUND')
  }

  const rows = await db
    .select({
      id: caseVersions.id,
      caseId: caseVersions.caseId,
      versionNo: caseVersions.versionNo,
      snapshot: caseVersions.snapshot,
      changes: caseVersions.changes,
      createdBy: caseVersions.createdBy,
      createdByName: users.name,
      createdAt: caseVersions.createdAt,
    })
    .from(caseVersions)
    .leftJoin(users, eq(users.id, caseVersions.createdBy))
    .where(eq(caseVersions.caseId, caseId))
    .orderBy(desc(caseVersions.versionNo))
    .limit(CASE_VERSION_CAP)

  const snapshotAssigneeIds = rows.flatMap((row) => {
    const snap = row.snapshot as CaseVersionSnapshot | null
    return snap?.assignedTo ? [snap.assignedTo] : []
  })
  const snapshotAssigneeNames = await loadUserNamesById(snapshotAssigneeIds)

  return rows.map((row) => {
    const snap = row.snapshot as CaseVersionSnapshot | undefined
    const enrichedSnap =
      snap?.assignedTo && !snap.assignee
        ? { ...snap, assignee: snapshotAssigneeNames.get(snap.assignedTo) ?? undefined }
        : snap
    return {
      ...toCaseVersionIO(
        {
          ...row,
          snapshot: enrichedSnap ?? row.snapshot,
        } as typeof caseVersions.$inferSelect,
        row.createdByName,
      ),
    }
  })
}

/** All versions for every case in a project (used by FreshProvider sync). */
export async function listCaseVersionsForProject(
  actorId: string,
  projectId: string,
): Promise<CaseVersionIO[]> {
  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'testCases', 'view')

  const caseRows = await db
    .select({ id: testCases.id })
    .from(testCases)
    .where(eq(testCases.projectId, projectId))
  if (caseRows.length === 0) return []

  const rows = await db
    .select({
      version: caseVersions,
      createdByName: users.name,
    })
    .from(caseVersions)
    .leftJoin(users, eq(users.id, caseVersions.createdBy))
    .where(
      inArray(
        caseVersions.caseId,
        caseRows.map((c) => c.id),
      ),
    )
    .orderBy(desc(caseVersions.versionNo))

  const snapshotAssigneeIds = rows.flatMap(({ version: row }) => {
    const snap = row.snapshot as CaseVersionSnapshot | null
    return snap?.assignedTo ? [snap.assignedTo] : []
  })
  const snapshotAssigneeNames = await loadUserNamesById(snapshotAssigneeIds)

  return rows.map(({ version: row, createdByName }) => {
    const snap = row.snapshot as CaseVersionSnapshot | undefined
    const enrichedSnap =
      snap?.assignedTo && !snap.assignee
        ? { ...snap, assignee: snapshotAssigneeNames.get(snap.assignedTo) ?? undefined }
        : snap
    return toCaseVersionIO(
      {
        ...row,
        snapshot: enrichedSnap ?? row.snapshot,
      } as typeof caseVersions.$inferSelect,
      createdByName,
    )
  })
}

/**
 * Apply a prior snapshot as a new edit (also captures a version of the
 * pre-restore state via updateCase).
 */
export async function restoreCaseVersion(input: {
  actorId: string
  projectId: string
  caseId: string
  versionNo: number
}): Promise<CaseDetail> {
  const { actorId, projectId, caseId, versionNo } = input
  await assertProjectExists(projectId)
  await assertPermission(actorId, projectId, 'testCases', 'edit')

  const [existing] = await db
    .select({ id: testCases.id })
    .from(testCases)
    .where(and(eq(testCases.id, caseId), eq(testCases.projectId, projectId)))
    .limit(1)
  if (!existing) {
    throw new TestCaseServiceError('Test case not found.', 'CASE_NOT_FOUND')
  }

  const [version] = await db
    .select()
    .from(caseVersions)
    .where(and(eq(caseVersions.caseId, caseId), eq(caseVersions.versionNo, versionNo)))
    .limit(1)
  if (!version) {
    throw new TestCaseServiceError('Case version not found.', 'VERSION_NOT_FOUND')
  }

  const snap = version.snapshot as CaseVersionSnapshot
  // WI-135 (D4): a snapshot written before the template column is a Steps case.
  const template = snap.template ?? 'steps'
  const steps = (snap.steps ?? []).map((s) => ({
    id: s.id,
    action: s.action,
    expectedResult: s.expectedResult ?? s.expected ?? null,
  }))

  const updated = await updateCase({
    actorId,
    projectId,
    caseId,
    // BUG-300: the version's owner is the case's own history, not a new choice.
    ownerFromVersion: true,
    patch: {
      title: snap.title,
      description: snap.description ?? snap.summary ?? null,
      preconditions: snap.preconditions ?? null,
      priority: snap.priority as CasePriority,
      type: snap.type as CaseType,
      tags: snap.tags ?? [],
      assignedTo: snap.assignedTo ?? null,
      template,
      ...(template === 'text'
        ? { stepsText: snap.stepsText ?? null, expectedResultText: snap.expectedResultText ?? null }
        : { steps }),
    },
  })

  await recordAudit({
    projectId,
    entityType: 'test_case',
    entityId: caseId,
    action: 'case.version_restored',
    actorId,
    newValue: { versionNo },
  })

  return updated
}

/** Purge with ALLOW_TRUE_PURGE off (G7, D-b): the case stays archived and only
 * the recycle bin's restore offer ends. On, purgeCaseNow deletes it instead. */
async function clearCaseRecycleOffer(
  row: { id: string; projectId: string; caseRef: string },
  actorId: string | null,
): Promise<void> {
  await db
    .update(testCases)
    .set({ recycledAt: null, recycledBy: null })
    .where(eq(testCases.id, row.id))
  await recordAudit({
    projectId: row.projectId,
    entityType: 'test_case',
    entityId: row.id,
    action: 'case.purged',
    actorId,
    metadata: { caseRef: row.caseRef },
  })
}

function distinctRunRefs(rows: { runRef: string }[]): string {
  return [...new Set(rows.map((r) => r.runRef))].join(', ')
}

/**
 * Manual purge (Super Admin, any time while the case is in the bin). With
 * ALLOW_TRUE_PURGE the case is deleted with everything that hangs off it and
 * its attachment files, and removed from Active runs and from
 * plans; a case with run results, or in a Closed or Archived run, is refused
 * (Archive is its final state). Off: the restore offer ends (G7, D-b).
 */
export async function purgeCaseNow(actorId: string, projectId: string, caseId: string): Promise<PurgeResult> {
  await assertPermission(actorId, projectId, 'testCases', 'purge')
  await assertSuperAdminForPurge(actorId)
  const [row] = await db
    .select({
      id: testCases.id,
      projectId: testCases.projectId,
      caseRef: testCases.caseRef,
      recycledAt: testCases.recycledAt,
      buildingJobId: testCases.buildingJobId,
    })
    .from(testCases)
    .where(and(eq(testCases.id, caseId), eq(testCases.projectId, projectId)))
    .limit(1)
  // WI-116: a case a job is still building is in no bin.
  if (!row?.recycledAt || row.buildingJobId) {
    throw new RecycleBinServiceError('This case is not in the recycle bin.', 'NOT_IN_RECYCLE_BIN')
  }
  if (!isTruePurgeEnabled()) {
    await clearCaseRecycleOffer(row, actorId)
    return { entityType: 'test_case', purgedCount: 1, deleted: false }
  }

  const objects = await db.transaction(async (tx) => {
    const [locked] = await tx
      .select({
        id: testCases.id,
        caseRef: testCases.caseRef,
        title: testCases.title,
        recycledAt: testCases.recycledAt,
        buildingJobId: testCases.buildingJobId,
      })
      .from(testCases)
      .where(and(eq(testCases.id, caseId), eq(testCases.projectId, projectId)))
      .for('update')
    if (!locked?.recycledAt || locked.buildingJobId) {
      throw new RecycleBinServiceError('This case is not in the recycle bin.', 'NOT_IN_RECYCLE_BIN')
    }
    // Under the lock, so a result recorded meanwhile can't slip through; in every
    // project's runs, since the purge deletes the case's memberships in all of them.
    const protectedBy = await findRunsWithRecordedResults(projectId, caseId, tx, { allProjects: true })
    if (protectedBy.length > 0) {
      throw new TestCaseServiceError(
        `${locked.caseRef} has recorded results in ${distinctRunRefs(protectedBy)} and can't be purged. ` +
          `Restore it and archive it instead.`,
        'CASE_HAS_RESULTS',
      )
    }
    const memberships = await tx
      .select({ id: testRunCases.id, runId: testRuns.id, runRef: testRuns.runRef, runStatus: testRuns.status })
      .from(testRunCases)
      .innerJoin(testRuns, eq(testRunCases.testRunId, testRuns.id))
      .where(eq(testRunCases.testCaseId, caseId))
    const closed = memberships.filter((m) => m.runStatus === 'sealed' || m.runStatus === 'archived')
    if (closed.length > 0) {
      throw new TestCaseServiceError(
        `${locked.caseRef} is part of closed or archived runs (${distinctRunRefs(closed)}) and can't be purged ` +
          `without changing their totals. Restore it and archive it instead.`,
        'CASE_IN_CLOSED_RUN',
      )
    }

    // Attachment rows first: their owner ids go with the run cases' cascade.
    const runCaseIds = memberships.map((m) => m.id)
    const snapshotIds: string[] = []
    const commentIds: string[] = []
    for (const ids of chunkArray(runCaseIds, MAX_IN_LIST)) {
      const snaps = await tx
        .select({ id: runCaseStepSnapshots.id })
        .from(runCaseStepSnapshots)
        .where(inArray(runCaseStepSnapshots.testRunCaseId, ids))
      snapshotIds.push(...snaps.map((r) => r.id))
      const comments = await tx
        .select({ id: runExecutionComments.id })
        .from(runExecutionComments)
        .where(inArray(runExecutionComments.testRunCaseId, ids))
      commentIds.push(...comments.map((r) => r.id))
    }
    const attachments = await collectAndDeleteAttachmentRows(tx, [
      { entityType: 'test_case', ids: [caseId] },
      { entityType: 'test_run_case', ids: runCaseIds },
      { entityType: 'run_step_result', ids: snapshotIds },
      { entityType: 'run_execution_comment', ids: commentIds },
    ])
    for (const ids of chunkArray(runCaseIds, MAX_IN_LIST)) {
      await tx.delete(testRunCases).where(inArray(testRunCases.id, ids))
    }
    const planRows = await tx
      .selectDistinct({ planId: testPlanCases.testPlanId })
      .from(testPlanCases)
      .where(eq(testPlanCases.testCaseId, caseId))
    await tx.delete(testPlanCases).where(eq(testPlanCases.testCaseId, caseId))
    await tx.delete(recentViews).where(and(eq(recentViews.entityType, 'test_case'), eq(recentViews.entityId, caseId)))
    // Steps, versions, comments, links and field values cascade.
    await tx.delete(testCases).where(eq(testCases.id, caseId))
    await recordAudit(
      {
        projectId,
        entityType: 'test_case',
        entityId: caseId,
        action: 'case.purged',
        actorId,
        metadata: {
          caseRef: locked.caseRef,
          title: locked.title,
          removedFromRunIds: [...new Set(memberships.map((m) => m.runId))],
          removedFromPlanIds: planRows.map((r) => r.planId),
          attachmentCount: attachments.rowCount,
        },
      },
      tx,
    )
    return attachments.objects
  })
  // After the commit: a rolled-back purge never loses a file.
  await deleteAttachmentObjectsForRows(objects)
  return { entityType: 'test_case', purgedCount: 1, deleted: true }
}

export async function listCasesInRecycleBin(projectId: string): Promise<RecycleBinRow[]> {
  const rows = await db
    .select({
      id: testCases.id,
      caseRef: testCases.caseRef,
      title: testCases.title,
      recycledAt: testCases.recycledAt,
      recycledBy: testCases.recycledBy,
    })
    .from(testCases)
    .where(recycledCaseConditions(projectId))
  return rows
    .filter((r): r is typeof r & { recycledAt: Date } => r.recycledAt !== null)
    .map((r) => ({
      entityType: 'test_case' as const,
      entityId: r.id,
      projectId,
      name: `${r.caseRef} — ${r.title}`,
      recycledAt: r.recycledAt,
      recycledBy: r.recycledBy,
    }))
}

/**
 * One page of the case recycle bin, newest first, with the bin's total (WI-21). `q`
 * matches the case ref or title. The shared Recycle Bin list no longer carries case rows.
 */
export async function listCasesInRecycleBinPage(
  projectId: string,
  options: { offset: number; limit: number; q?: string },
): Promise<{ rows: RecycleBinRow[]; total: number }> {
  const q = options.q?.trim()
  const where = q
    ? and(recycledCaseConditions(projectId), or(like(testCases.caseRef, `%${q}%`), like(testCases.title, `%${q}%`)))
    : recycledCaseConditions(projectId)
  const [totalRow] = await db.select({ n: sql<number>`COUNT(*)` }).from(testCases).where(where)
  const rows = await db
    .select({
      id: testCases.id,
      caseRef: testCases.caseRef,
      title: testCases.title,
      recycledAt: testCases.recycledAt,
      recycledBy: testCases.recycledBy,
    })
    .from(testCases)
    .where(where)
    .orderBy(desc(testCases.recycledAt), desc(testCases.id))
    .limit(options.limit)
    .offset(options.offset)
  return {
    total: Number(totalRow?.n ?? 0),
    rows: rows
      .filter((r): r is typeof r & { recycledAt: Date } => r.recycledAt !== null)
      .map((r) => ({
        entityType: 'test_case' as const,
        entityId: r.id,
        projectId,
        name: `${r.caseRef} — ${r.title}`,
        recycledAt: r.recycledAt,
        recycledBy: r.recycledBy,
        })),
  }
}

RECYCLE_BIN_LISTERS.push(listCasesInRecycleBin)
// Case rows are paged on their own endpoint (listCasesInRecycleBinPage), not in the shared list.
PAGED_RECYCLE_BIN_LISTERS.add(listCasesInRecycleBin)

/**
 * Deletes the recycled rows of a folder's subtree (G7). A live folder under a
 * deleted one (moved in after the recycle) is re-parented to the purged root's
 * own parent, since folders.parent_id has no foreign key and it would vanish
 * from the tree.
 */
async function purgeRecycledFolderSubtree(
  root: { id: string; projectId: string; name: string; parentId: string | null },
  actorId: string | null,
): Promise<number> {
  const subtreeIds = await resolveFolderAndDescendantIds(root.projectId, root.id)
  return db.transaction(async (tx) => {
    const subtree: { id: string; parentId: string | null; recycledAt: Date | null; buildingJobId: string | null }[] = []
    for (const ids of chunkArray(subtreeIds, MAX_IN_LIST)) {
      subtree.push(
        ...(await tx
          .select({ id: folders.id, parentId: folders.parentId, recycledAt: folders.recycledAt, buildingJobId: folders.buildingJobId })
          .from(folders)
          .where(inArray(folders.id, ids))
          .for('update')),
      )
    }
    // WI-116: a folder a job is still building is in no bin: never purged, kept like a live one.
    const purgedIds = subtree.filter((f) => f.recycledAt !== null && f.buildingJobId === null).map((f) => f.id)
    if (purgedIds.length === 0) return 0
    const purged = new Set(purgedIds)
    const reparentedFolderIds = subtree
      .filter((f) => !purged.has(f.id) && f.parentId !== null && purged.has(f.parentId))
      .map((f) => f.id)
    for (const ids of chunkArray(reparentedFolderIds, MAX_IN_LIST)) {
      await tx.update(folders).set({ parentId: root.parentId }).where(inArray(folders.id, ids))
    }
    for (const ids of chunkArray(purgedIds, MAX_IN_LIST)) {
      await tx.delete(folders).where(inArray(folders.id, ids))
    }
    await recordAudit(
      {
        projectId: root.projectId,
        entityType: 'folder',
        entityId: root.id,
        action: 'folder.purged',
        actorId,
        metadata: {
          name: root.name,
          purgedFolderIds: purgedIds,
          purgedFolderCount: purgedIds.length,
          reparentedFolderIds,
        },
      },
      tx,
    )
    return purgedIds.length
  })
}

/** Manual purge. Only a folder already in the recycle bin. Deletes the recycled subtree. */
export async function purgeFolderNow(actorId: string, projectId: string, folderId: string): Promise<PurgeResult> {
  await assertPermission(actorId, projectId, 'testCases', 'purge')
  await assertSuperAdminForPurge(actorId)
  // BUG-227: not while a background job works on the folder or any folder under it.
  await assertNoJobOnFolderTree({ projectId, folderId })
  const [row] = await db
    .select({
      id: folders.id,
      projectId: folders.projectId,
      name: folders.name,
      parentId: folders.parentId,
      recycledAt: folders.recycledAt,
      buildingJobId: folders.buildingJobId,
    })
    .from(folders)
    .where(and(eq(folders.id, folderId), eq(folders.projectId, projectId)))
    .limit(1)
  // WI-116: a folder a job is still building is in no bin.
  if (!row?.recycledAt || row.buildingJobId) {
    throw new RecycleBinServiceError('This folder is not in the recycle bin.', 'NOT_IN_RECYCLE_BIN')
  }
  const purgedCount = await purgeRecycledFolderSubtree(row, actorId)
  return { entityType: 'folder', purgedCount, deleted: true }
}

export async function listFoldersInRecycleBin(projectId: string): Promise<RecycleBinRow[]> {
  const rows = await db
    .select({
      id: folders.id,
      name: folders.name,
      parentId: folders.parentId,
      recycledAt: folders.recycledAt,
      recycledBy: folders.recycledBy,
    })
    .from(folders)
    // WI-116: a folder a job is still building is in no bin.
    .where(and(eq(folders.projectId, projectId), sql`${folders.recycledAt} IS NOT NULL`, isNull(folders.buildingJobId)))
  const recycledIds = new Set(rows.map((r) => r.id))
  // Subtree roots only — a recycled folder whose parent is absent or not
  // itself recycled. Recycling cascades the whole subtree, so listing every
  // row would show redundant nested entries for one action.
  const roots = rows.filter((r) => !r.parentId || !recycledIds.has(r.parentId))
  const rootIds = roots.map((r) => r.id)

  const childrenByParent = new Map<string, string[]>()
  for (const row of rows) {
    if (!row.parentId || !recycledIds.has(row.parentId)) continue
    const list = childrenByParent.get(row.parentId) ?? []
    list.push(row.id)
    childrenByParent.set(row.parentId, list)
  }
  function recycledDescendantCount(rootId: string): number {
    let count = 0
    const queue = [...(childrenByParent.get(rootId) ?? [])]
    while (queue.length > 0) {
      const current = queue.shift() as string
      count += 1
      queue.push(...(childrenByParent.get(current) ?? []))
    }
    return count
  }

  const unfiledByRoot = new Map<string, number>()
  const recycledCasesByRoot = new Map<string, number>()
  if (rootIds.length > 0) {
    const auditRows = await db
      .select({ entityId: auditLog.entityId, metadata: auditLog.metadata, createdAt: auditLog.createdAt })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.projectId, projectId),
          eq(auditLog.action, 'folder.recycled'),
          inArray(auditLog.entityId, rootIds),
        ),
      )
      .orderBy(desc(auditLog.createdAt))
    for (const row of auditRows) {
      if (unfiledByRoot.has(row.entityId)) continue
      const metadata = row.metadata as { unfiledCaseCount?: unknown; recycledCaseCount?: unknown } | null
      const n = metadata && typeof metadata.unfiledCaseCount === 'number' ? metadata.unfiledCaseCount : 0
      unfiledByRoot.set(row.entityId, n)
      // WI-163: cases deleted with the folder (absent on rows written before it: 0).
      const recycled = metadata && typeof metadata.recycledCaseCount === 'number' ? metadata.recycledCaseCount : 0
      recycledCasesByRoot.set(row.entityId, recycled)
    }
  }

  return roots
    .filter((r): r is typeof r & { recycledAt: Date } => r.recycledAt !== null)
    .map((r) => ({
      entityType: 'folder' as const,
      entityId: r.id,
      projectId,
      name: r.name,
      recycledAt: r.recycledAt,
      recycledBy: r.recycledBy,
      cascadedFolderCount: recycledDescendantCount(r.id),
      unfiledCaseCount: unfiledByRoot.get(r.id) ?? 0,
      recycledCaseCount: recycledCasesByRoot.get(r.id) ?? 0,
    }))
}

RECYCLE_BIN_LISTERS.push(listFoldersInRecycleBin)


// ---------------------------------------------------------------------------
// Copy and move between projects (SN-17)
// ---------------------------------------------------------------------------

export type CaseTransferKind = 'copy' | 'move'

/** A transfer's totals, carried across a job retry like BulkChunkProgress. */
export interface TransferChunkProgress extends BulkChunkProgress {
  /** Custom field values left behind: their field isn't assigned in the target project. */
  fieldValuesDropped: number
  /** The distinct fields those values belong to. */
  droppedFieldIds: string[]
  /** Assignees who aren't active members of the target project, cleared. */
  assigneesCleared: number
  /** Attachments duplicated (copy) or re-homed (move). */
  attachments: number
  /** The first case written in the target, for the target's summary audit row. */
  firstTargetId?: string
  /** Move with folders: source cases left pointing at a moved folder, made Unfiled. */
  unfiledLeftBehind: number
}

export function emptyTransferProgress(): TransferChunkProgress {
  return {
    ...EMPTY_BULK_CHUNK_PROGRESS,
    keptRefs: [],
    fieldValuesDropped: 0,
    droppedFieldIds: [],
    assigneesCleared: 0,
    attachments: 0,
    unfiledLeftBehind: 0,
  }
}

/** A folder subtree transfer: each source folder's id in the target (a move keeps the ids). */
export interface CaseTransferFolderPlan {
  folderMap: Record<string, string>
  topFolderId: string
}

/** What a retried job hands back: the candidates, the folder plan and the totals so far. */
export interface CaseTransferResume {
  candidateIds: string[]
  skipped: BulkCasesSkipped[]
  progress: TransferChunkProgress
  folders?: CaseTransferFolderPlan
}

export interface CaseTransferInput {
  actorId: string
  /** The source project. */
  projectId: string
  targetProjectId: string
  /** Where loose cases land, or the parent a folder subtree goes under. Null = Unfiled, or the root. */
  targetFolderId: string | null
  caseIds?: string[]
  scope?: CaseBulkScope
  /** `scope` is one folder's subtree and its folders come too (copy: recreated; move: moved). */
  withFolders?: boolean
  resume?: CaseTransferResume
  /**
   * Run in the request, with no retry to follow: a failed folder copy removes the folders it
   * created, and a failed folder move unfiles the source cases it stranded, before throwing.
   */
  inline?: boolean
  /** Runs in the transaction that copies or moves the folders, before any case is written. */
  onPlanCommitted?: (tx: Tx, resume: CaseTransferResume) => Promise<void>
  onChunkCommitted?: (tx: Tx, progress: TransferChunkProgress, total: number) => Promise<void>
  /**
   * WI-116, copy only: the job running this copy. Its folders and cases are written hidden and shown all at once,
   * with the summary audit rows, after the last chunk. Unset (inline copies): nothing changes.
   */
  buildingJobId?: string
}

export interface CaseTransferSummary {
  targetProjectId: string
  fieldValuesDropped: number
  fieldsDropped: number
  assigneesCleared: number
  attachments: number
  folders: number
  topFolderId?: string
  /** Move with folders: archived or recycled cases left in the source, made Unfiled. */
  unfiledLeftBehind?: number
}

export interface CaseTransferResult extends BulkCasesResult {
  transfer: CaseTransferSummary
}

const TRANSFER_PERMISSION: Record<CaseTransferKind, PermissionAction> = { copy: 'view', move: 'edit' }
const FOLDER_COPY_SUFFIX = ' (copy)'

/**
 * SN-17: copy needs testCases.view on the source, move needs testCases.edit there (as the
 * single move), and both need testCases.create on the target. Both projects must be in the
 * actor's organisation: assertPermission resolves a role by project id alone.
 */
export async function assertCaseTransferAccess(
  actorId: string,
  sourceProjectId: string,
  targetProjectId: string,
  kind: CaseTransferKind,
): Promise<void> {
  const rows = await db
    .select({ id: projects.id, orgId: projects.orgId })
    .from(projects)
    .where(inArray(projects.id, [...new Set([sourceProjectId, targetProjectId])]))
  const source = rows.find((row) => row.id === sourceProjectId)
  const target = rows.find((row) => row.id === targetProjectId)
  if (!source) throw new TestCaseServiceError('Project not found.', 'PROJECT_NOT_FOUND')
  // WI-109: the effective org (a Super Admin's switched org).
  const actor = await getActorOrgAccess(actorId)
  if (!target || !actor || target.orgId !== source.orgId || actor.orgId !== source.orgId) {
    throw new TestCaseServiceError('Destination project not found.', 'PROJECT_NOT_FOUND')
  }
  await assertPermission(actorId, sourceProjectId, 'testCases', TRANSFER_PERMISSION[kind])
  await assertPermission(actorId, targetProjectId, 'testCases', 'create')
}

async function assertTransferTargetFolder(projectId: string, folderId: string | null, client: typeof db | Tx = db): Promise<void> {
  if (!folderId) return
  const [folder] = await client
    .select({ id: folders.id })
    .from(folders)
    .where(and(eq(folders.id, folderId), eq(folders.projectId, projectId), isNull(folders.recycledAt)))
    .limit(1)
  if (!folder) throw new TestCaseServiceError('Destination folder not found.', 'FOLDER_NOT_FOUND')
}

/** The pool the Assign menu lists (assertAssignableMember): active project members. */
async function activeMemberIds(projectId: string): Promise<Set<string>> {
  const rows = await db
    .select({ userId: projectRoles.userId })
    .from(projectRoles)
    .innerJoin(users, eq(users.id, projectRoles.userId))
    .where(and(eq(projectRoles.projectId, projectId), eq(users.isActive, true)))
  return new Set(rows.map((row) => row.userId))
}

function transferFolderId(input: Pick<CaseTransferInput, 'withFolders' | 'scope' | 'caseIds'>): string | null {
  if (!input.withFolders) return null
  const scope = input.scope
  if ((input.caseIds?.length ?? 0) > 0 || !scope || scope === 'project' || !scope.folderId) {
    throw new TestCaseServiceError('A folder copy or move takes one folder as its scope.', 'INVALID_INPUT')
  }
  return scope.folderId
}

/** The folder and its live descendants, parents before children. */
async function loadFolderSubtree(
  projectId: string,
  folderId: string,
  client: typeof db | Tx = db,
): Promise<Array<typeof folders.$inferSelect>> {
  const rows = await client
    .select()
    .from(folders)
    .where(and(eq(folders.projectId, projectId), isNull(folders.recycledAt)))
  const top = rows.find((row) => row.id === folderId)
  if (!top) throw new TestCaseServiceError('Folder not found.', 'FOLDER_NOT_FOUND')
  const childrenByParent = new Map<string, typeof rows>()
  for (const row of rows) {
    if (!row.parentId) continue
    const list = childrenByParent.get(row.parentId) ?? []
    list.push(row)
    childrenByParent.set(row.parentId, list)
  }
  const ordered = [top]
  for (let i = 0; i < ordered.length; i += 1) {
    const children = (childrenByParent.get(ordered[i]!.id) ?? []).sort((a, b) => a.position - b.position)
    ordered.push(...children)
  }
  return ordered
}

/** " (2)", " (3)"… after a name a sibling already has, within the column's length. */
function uniqueSiblingName(base: string, taken: Set<string>): string {
  const fit = (name: string, suffix: string) => `${name.slice(0, FOLDER_NAME_MAX - suffix.length)}${suffix}`
  const first = fit(base, '')
  if (!taken.has(first)) return first
  for (let n = 2; ; n += 1) {
    const candidate = fit(base, ` (${n})`)
    if (!taken.has(candidate)) return candidate
  }
}

/**
 * The live folders directly under `parentId` (null = the root) in a project, and (BUG-567) the ones another job is
 * still building there: hidden, but about to appear, so a copy or move never takes a name a copy is about to reveal.
 * A folder in the Recycle Bin doesn't count.
 */
async function siblingFolders(tx: Tx, projectId: string, parentId: string | null) {
  return tx
    .select({ id: folders.id, name: folders.name, position: folders.position })
    .from(folders)
    .where(
      and(
        eq(folders.projectId, projectId),
        parentId ? eq(folders.parentId, parentId) : isNull(folders.parentId),
        or(isNull(folders.recycledAt), isNotNull(folders.buildingJobId)),
      ),
    )
}

/**
 * Recreates a folder subtree under `targetParentId`: names, descriptions and child
 * positions kept, the top folder appended after its new siblings. Within one project the
 * top folder is named "<name> (copy)", as case Clone and role Duplicate name theirs.
 */
async function copyFolderSubtree(
  tx: Tx,
  input: {
    actorId: string
    sourceProjectId: string
    targetProjectId: string
    targetParentId: string | null
    subtree: Array<typeof folders.$inferSelect>
    /** WI-116: the job copying them; the folders are written hidden. */
    buildingJobId?: string
  },
): Promise<CaseTransferFolderPlan> {
  const [top, ...rest] = input.subtree
  if (!top) throw new TestCaseServiceError('Folder not found.', 'FOLDER_NOT_FOUND')
  const siblings = await siblingFolders(tx, input.targetProjectId, input.targetParentId)
  const baseName = input.sourceProjectId === input.targetProjectId ? `${top.name}${FOLDER_COPY_SUFFIX}` : top.name
  const folderMap: Record<string, string> = {}
  for (const folder of input.subtree) folderMap[folder.id] = createId()
  const rows: NewFolder[] = [
    {
      id: folderMap[top.id]!,
      projectId: input.targetProjectId,
      parentId: input.targetParentId,
      name: uniqueSiblingName(baseName, new Set(siblings.map((row) => row.name))),
      description: top.description,
      position: siblings.reduce((max, row) => Math.max(max, row.position), -1) + 1,
      createdBy: input.actorId,
    },
    ...rest.map((folder) => ({
      id: folderMap[folder.id]!,
      projectId: input.targetProjectId,
      parentId: folderMap[folder.parentId ?? ''] ?? null,
      name: folder.name,
      description: folder.description,
      position: folder.position,
      createdBy: input.actorId,
    })),
  ].map((row) => (input.buildingJobId ? { ...row, ...buildingFolderValues(input.buildingJobId) } : row))
  await insertInBatches(rows, (batch) => tx.insert(folders).values(batch))
  return { folderMap, topFolderId: folderMap[top.id]! }
}

/**
 * Puts the attachment rows of the copies in place (WI-92). The objects were
 * already copied to their new keys by prepareAttachmentDuplicate, before the
 * chunk's transaction, so no S3 call holds its row locks; only rows and audit
 * rows are written here.
 */
async function insertAttachmentCopies(
  tx: Tx,
  actorId: string,
  copies: Array<{ prepared: PreparedAttachmentDuplicate; entityId: string }>,
): Promise<void> {
  for (const copy of copies) {
    await insertAttachmentDuplicate(copy.prepared, { entityType: 'test_case', entityId: copy.entityId, actorId }, tx)
  }
}

function transferSummary(
  targetProjectId: string,
  progress: TransferChunkProgress,
  folders?: CaseTransferFolderPlan,
): CaseTransferSummary {
  return {
    targetProjectId,
    fieldValuesDropped: progress.fieldValuesDropped,
    fieldsDropped: progress.droppedFieldIds.length,
    assigneesCleared: progress.assigneesCleared,
    attachments: progress.attachments,
    folders: folders ? Object.keys(folders.folderMap).length : 0,
    ...(folders ? { topFolderId: folders.topFolderId } : {}),
    ...(progress.unfiledLeftBehind > 0 ? { unfiledLeftBehind: progress.unfiledLeftBehind } : {}),
  }
}

function copyResume(resume: CaseTransferResume): CaseTransferResume {
  return {
    ...resume,
    progress: {
      ...emptyTransferProgress(),
      ...resume.progress,
      keptRefs: [...(resume.progress.keptRefs ?? [])],
      droppedFieldIds: [...(resume.progress.droppedFieldIds ?? [])],
    },
  }
}

/** Removes a folder tree an inline copy created before its cases failed (children first). */
async function removeCopiedFolders(input: {
  actorId: string
  targetProjectId: string
  plan: CaseTransferFolderPlan
  reason: string
}): Promise<void> {
  const created = Object.values(input.plan.folderMap)
  await db.transaction(async (tx) => {
    for (const id of [...created].reverse()) {
      await tx.delete(folders).where(and(eq(folders.id, id), eq(folders.projectId, input.targetProjectId)))
    }
    await recordAudit(
      {
        projectId: input.targetProjectId,
        entityType: 'folder',
        entityId: input.plan.topFolderId,
        action: 'folder.copy_rolled_back',
        actorId: input.actorId,
        newValue: { folderCount: created.length },
        metadata: { folderIds: created, reason: input.reason.slice(0, 500) },
      },
      tx,
    )
  })
}

/**
 * SN-17: unfiles a project's cases still filed in folders that are in another project. In
 * the source: cases filed in a moved folder after the move was planned (BUG-228: inside the
 * last chunk's transaction), or those an older job's move didn't reach. In the target
 * (BUG-228): the cases a move had already taken when it stopped for good, its folders still
 * in the source. `exceptCaseIds` are left alone (a retry still has to move them into their
 * own folders). One `case.bulk_unfiled` audit row, in `projectId`, when any are changed.
 */
export async function unfileStrandedCases(
  input: {
    actorId: string
    projectId: string
    folderIds: string[]
    exceptCaseIds?: Set<string>
    reason: 'late_filed' | 'move_failed' | 'retry'
  },
  inTx?: Tx,
): Promise<number> {
  const client = inTx ?? db
  const stranded: string[] = []
  for (const chunk of chunkArray(input.folderIds, MAX_IN_LIST)) {
    const rows = await client
      .select({ id: testCases.id })
      .from(testCases)
      .innerJoin(folders, eq(folders.id, testCases.folderId))
      .where(and(eq(testCases.projectId, input.projectId), inArray(testCases.folderId, chunk), ne(folders.projectId, input.projectId)))
    for (const row of rows) if (!input.exceptCaseIds?.has(row.id)) stranded.push(row.id)
  }
  if (stranded.length === 0) return 0
  let changed = 0
  const write = async (tx: Tx) => {
    for (const chunk of chunkArray(stranded, MAX_IN_LIST)) {
      const result = await tx
        .update(testCases)
        .set({ folderId: null })
        .where(and(eq(testCases.projectId, input.projectId), inArray(testCases.id, chunk)))
      changed += affectedRowCount(result)
    }
    await recordAudit(
      {
        projectId: input.projectId,
        entityType: 'test_case',
        entityId: stranded[0]!,
        action: 'case.bulk_unfiled',
        actorId: input.actorId,
        newValue: { count: changed, reason: input.reason },
        metadata: { source: 'move_to_project', caseIds: stranded },
      },
      tx,
    )
  }
  if (inTx) await write(inTx)
  else await db.transaction(write)
  return changed
}

/**
 * BUG-228: whether a folder move's subtree is already in the target. A job planned before
 * the folders moved with the last chunk moved them in its plan transaction; a new job moves
 * them with its last chunk. Either way, where the top folder is decides which repairs apply.
 */
export async function transferFoldersAlreadyMoved(plan: CaseTransferFolderPlan, targetProjectId: string): Promise<boolean> {
  const [top] = await db.select({ projectId: folders.projectId }).from(folders).where(eq(folders.id, plan.topFolderId)).limit(1)
  return top?.projectId === targetProjectId
}

/**
 * SN-17: copy cases, a scoped selection or a folder subtree into a folder of any project
 * the actor can create cases in (the same project too, for a folder copy). Copies title,
 * priority, type, automation status, preconditions, description, tags, steps, custom field
 * values for fields assigned in the target (others dropped and counted), attachments
 * (duplicated) and the assignee when they're an active member of the target (else cleared
 * and counted). Never requirement, defect or Jira links, comments, versions, or run and
 * plan membership. Chunked like copyCasesBulk, one transaction per chunk; audited in both
 * projects with the id mapping.
 */
export async function copyCasesToProject(input: CaseTransferInput): Promise<CaseTransferResult> {
  const { actorId, projectId, targetProjectId } = input
  const sameProject = projectId === targetProjectId
  await assertCaseTransferAccess(actorId, projectId, targetProjectId, 'copy')
  await assertTransferTargetFolder(targetProjectId, input.targetFolderId)
  const topFolderId = transferFolderId(input)

  let resume: CaseTransferResume
  if (input.resume) {
    resume = copyResume(input.resume)
  } else {
    const plan = await resolveBulkCandidates({ projectId, action: 'copy', caseIds: input.caseIds, scope: input.scope })
    const planned: CaseTransferResume = { candidateIds: plan.targetIds, skipped: plan.skipped, progress: emptyTransferProgress() }
    if (planned.candidateIds.length === 0 && !topFolderId) {
      if (planned.skipped.length > 0) {
        return { count: 0, skipped: planned.skipped, transfer: transferSummary(targetProjectId, planned.progress) }
      }
      throw new TestCaseServiceError('No matching test cases in this scope.', 'INVALID_INPUT')
    }
    const subtree = topFolderId ? await loadFolderSubtree(projectId, topFolderId) : []
    resume = !topFolderId && !input.onPlanCommitted ? planned : await db.transaction(async (tx) => {
      const next: CaseTransferResume = { ...planned }
      if (topFolderId) {
        next.folders = await copyFolderSubtree(tx, {
          actorId,
          sourceProjectId: projectId,
          targetProjectId,
          targetParentId: input.targetFolderId,
          subtree,
          buildingJobId: input.buildingJobId,
        })
        const detail = { sourceProjectId: projectId, targetProjectId, folderMap: next.folders.folderMap }
        if (!sameProject) {
          await recordAudit(
            {
              projectId,
              entityType: 'folder',
              entityId: topFolderId,
              action: 'folder.copied_out',
              actorId,
              newValue: { targetProjectId, folderCount: subtree.length },
              metadata: detail,
            },
            tx,
          )
        }
        await recordAudit(
          {
            projectId: targetProjectId,
            entityType: 'folder',
            entityId: next.folders.topFolderId,
            action: sameProject ? 'folder.copied' : 'folder.copied_in',
            actorId,
            newValue: { sourceFolderId: topFolderId, folderCount: subtree.length },
            metadata: detail,
          },
          tx,
        )
      }
      if (input.onPlanCommitted) await input.onPlanCommitted(tx, next)
      return next
    })
  }

  const { candidateIds, skipped } = resume
  const targetFieldIds = new Set((await loadAssignedFields(targetProjectId)).map((field) => field.id))
  const members = await activeMemberIds(targetProjectId)
  const folderFor = (sourceFolderId: string | null): string | null =>
    resume.folders ? (resume.folders.folderMap[sourceFolderId ?? ''] ?? resume.folders.topFolderId) : input.targetFolderId
  let progress = resume.progress
  const chunks = chunkArray(candidateIds, MAX_IN_LIST)
  const createdIds: string[] | undefined = chunks.length <= 1 && !input.resume ? [] : undefined
  const source = sameProject ? 'folder_copy' : 'copy_to_project'

  for (let index = progress.committedChunks; index < chunks.length; index += 1) {
    const chunk = chunks[index]!
    const sourceRows = await db
      .select()
      .from(testCases)
      .where(and(eq(testCases.projectId, projectId), inArray(testCases.id, chunk)))
    const byId = new Map(sourceRows.map((row) => [row.id, row]))
    // A source archived, recycled or gone since it was resolved is left out (and counted).
    const sources = chunk
      .map((id) => byId.get(id))
      .filter((row): row is NonNullable<typeof row> => !!row && !row.isArchived && row.recycledAt == null)
    const vanished = chunk.length - sources.length
    const sourceIds = sources.map((row) => row.id)

    const steps = sourceIds.length
      ? await db.select().from(testCaseSteps).where(inArray(testCaseSteps.testCaseId, sourceIds)).orderBy(asc(testCaseSteps.position))
      : []
    const fieldValues = sourceIds.length
      ? await db.select().from(caseCustomFieldValues).where(inArray(caseCustomFieldValues.caseId, sourceIds))
      : []
    const keptValues = fieldValues.filter((value) => targetFieldIds.has(value.fieldId))
    const droppedValues = fieldValues.filter((value) => !targetFieldIds.has(value.fieldId))
    const attachments = sourceIds.length
      ? await db
          .select({ id: attachmentsMetadata.id, entityId: attachmentsMetadata.entityId })
          .from(attachmentsMetadata)
          .where(
            and(
              eq(attachmentsMetadata.entityType, 'test_case'),
              inArray(attachmentsMetadata.entityId, sourceIds),
              eq(attachmentsMetadata.isDeleted, false),
            ),
          )
      : []
    // Requirements belong to a project: a copy within it keeps its links, as the client folder copy did.
    const requirementLinks = sameProject && sourceIds.length
      ? await db.select().from(caseRequirements).where(inArray(caseRequirements.testCaseId, sourceIds))
      : []

    const firstRef = sources.length ? await mintCaseRefBlock(targetProjectId, sources.length) : 0
    const copiedObjectKeys: string[] = []
    try {
      // The files first, each under its own new key, outside the transaction (WI-92);
      // the catch below deletes them if the chunk then rolls back.
      const preparedAttachments: Array<{ prepared: PreparedAttachmentDuplicate; sourceEntityId: string }> = []
      for (const row of attachments) {
        preparedAttachments.push({
          prepared: await prepareAttachmentDuplicate(row.id, targetProjectId, { objectKeys: copiedObjectKeys }),
          sourceEntityId: row.entityId,
        })
      }
      progress = await db.transaction(async (tx) => {
        const newIdBySource = new Map<string, string>()
        const refs: Array<{ from: string; to: string }> = []
        let assigneesCleared = 0
        if (sources.length > 0) {
          const [maxPosRow] = await tx
            .select({ maxPos: sql<number>`COALESCE(MAX(${testCases.position}), 0)` })
            .from(testCases)
            .where(eq(testCases.projectId, targetProjectId))
          const basePosition = Number(maxPosRow?.maxPos ?? 0)
          const newRows: NewTestCase[] = sources.map((src, i) => {
            const id = createId()
            const caseRef = `TC-${firstRef + i}`
            newIdBySource.set(src.id, id)
            refs.push({ from: src.caseRef, to: caseRef })
            const keepAssignee = !!src.assignedTo && members.has(src.assignedTo)
            if (src.assignedTo && !keepAssignee) assigneesCleared += 1
            return {
              id,
              caseRef,
              projectId: targetProjectId,
              folderId: folderFor(src.folderId),
              title: src.title,
              priority: src.priority,
              type: src.type,
              automationStatus: src.automationStatus,
              preconditions: src.preconditions,
              description: src.description,
              // WI-135: a copy keeps the template and both Text blocks (a Text case has no steps to copy).
              template: src.template,
              stepsText: src.stepsText,
              expectedResultText: src.expectedResultText,
              tags: (src.tags as string[] | null) ?? [],
              assignedTo: keepAssignee ? src.assignedTo : null,
              createdBy: actorId,
              position: basePosition + i + 1,
              // WI-116: a job's copies stay hidden until the job reveals them.
              ...(input.buildingJobId ? buildingCaseValues(input.buildingJobId) : {}),
            }
          })
          await insertInBatches(newRows, (batch) => tx.insert(testCases).values(batch))
          const newSteps: NewTestCaseStep[] = steps.map((step) => ({
            id: createId(),
            testCaseId: newIdBySource.get(step.testCaseId)!,
            position: step.position,
            action: step.action,
            expectedResult: step.expectedResult,
          }))
          await insertInBatches(newSteps, (batch) => tx.insert(testCaseSteps).values(batch))
          const newValues = keptValues.map((value) => ({
            id: createId(),
            caseId: newIdBySource.get(value.caseId)!,
            fieldId: value.fieldId,
            valueText: value.valueText,
            valueNumber: value.valueNumber,
            valueBoolean: value.valueBoolean,
            valueJson: value.valueJson,
          }))
          await insertInBatches(newValues, (batch) => tx.insert(caseCustomFieldValues).values(batch))
          await insertAttachmentCopies(
            tx,
            actorId,
            preparedAttachments.map((copy) => ({ prepared: copy.prepared, entityId: newIdBySource.get(copy.sourceEntityId)! })),
          )
          const newLinks = requirementLinks.map((link) => ({
            id: createId(),
            testCaseId: newIdBySource.get(link.testCaseId)!,
            requirementId: link.requirementId,
          }))
          await insertInBatches(newLinks, (batch) => tx.insert(caseRequirements).values(batch))

          const idMap = Object.fromEntries(newIdBySource)
          const copies = refs.slice(0, BULK_AUDIT_DETAIL_CAP)
          const firstNewId = newIdBySource.get(sources[0]!.id)!
          if (sameProject) {
            await recordAudit(
              {
                projectId,
                entityType: 'test_case',
                entityId: firstNewId,
                action: 'case.bulk_copied',
                actorId,
                newValue: { count: newRows.length, copies },
                metadata: { source, idMap },
              },
              tx,
            )
          } else {
            await recordAudit(
              {
                projectId,
                entityType: 'test_case',
                entityId: sources[0]!.id,
                action: 'case.bulk_copied_out',
                actorId,
                newValue: { count: newRows.length, targetProjectId, copies },
                metadata: { source, targetProjectId, idMap },
              },
              tx,
            )
            await recordAudit(
              {
                projectId: targetProjectId,
                entityType: 'test_case',
                entityId: firstNewId,
                action: 'case.bulk_copied_in',
                actorId,
                newValue: { count: newRows.length, sourceProjectId: projectId, copies },
                metadata: { source, sourceProjectId: projectId, idMap },
              },
              tx,
            )
          }
        }
        const droppedFieldIds = new Set(progress.droppedFieldIds)
        for (const value of droppedValues) droppedFieldIds.add(value.fieldId)
        const next: TransferChunkProgress = {
          committedChunks: index + 1,
          changed: progress.changed + sources.length,
          kept: progress.kept + vanished,
          keptRefs: progress.keptRefs,
          fieldValuesDropped: progress.fieldValuesDropped + droppedValues.length,
          droppedFieldIds: [...droppedFieldIds],
          assigneesCleared: progress.assigneesCleared + assigneesCleared,
          attachments: progress.attachments + attachments.length,
          firstTargetId: progress.firstTargetId ?? (sources[0] ? newIdBySource.get(sources[0].id) : undefined),
          unfiledLeftBehind: progress.unfiledLeftBehind,
        }
        if (input.onChunkCommitted) await input.onChunkCommitted(tx, next, candidateIds.length)
        if (createdIds) createdIds.push(...newIdBySource.values())
        return next
      })
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err)
      logger.error('[TestCaseService] copyCasesToProject chunk failed', { projectId, targetProjectId, chunk: index, error: message })
      // The chunk's rows rolled back (or were never written); the objects its attachment copies wrote did not.
      if (copiedObjectKeys.length > 0) {
        const cleanup = await deleteObjects(copiedObjectKeys).catch(() => ({ deleted: 0, failedKeys: copiedObjectKeys }))
        for (const key of cleanup.failedKeys) logger.warn('[TestCaseService] copy rollback: object delete failed', { key })
        logger.info('[TestCaseService] copy rollback: attachment objects deleted', {
          targetProjectId,
          deleted: cleanup.deleted,
          failed: cleanup.failedKeys.length,
        })
      }
      // An inline folder copy is all-or-nothing: no empty copied tree is left behind.
      if (input.inline && !input.resume && resume.folders && progress.changed === 0) {
        await removeCopiedFolders({ actorId, targetProjectId, plan: resume.folders, reason: message })
        throw new TestCaseServiceError(`Copy failed and nothing was copied: ${message}`, 'TRANSACTION_FAILED')
      }
      throw new TestCaseServiceError(
        input.buildingJobId
          ? `Copy stopped after ${progress.changed} of ${candidateIds.length} cases: ${message}`
          : `Copy stopped after ${progress.changed} cases were copied: ${message}`,
        'TRANSACTION_FAILED',
      )
    }
  }

  const summary = transferSummary(targetProjectId, progress, resume.folders)
  const totals = {
    copiedCount: progress.changed,
    ...(progress.kept > 0 ? { skippedCount: progress.kept } : {}),
    fieldValuesDropped: summary.fieldValuesDropped,
    fieldsDropped: summary.fieldsDropped,
    assigneesCleared: summary.assigneesCleared,
    attachmentsCopied: summary.attachments,
    foldersCopied: summary.folders,
  }
  const scopeDetail = input.scope ? { scope: input.scope } : {}
  // Summary rows name a case in their own project, as copyCasesBulk's does (a folder when none was copied).
  const sourceEntity = candidateIds[0]
    ? { entityType: 'test_case', entityId: candidateIds[0] }
    : { entityType: 'folder', entityId: topFolderId ?? projectId }
  const targetEntity = progress.firstTargetId
    ? { entityType: 'test_case', entityId: progress.firstTargetId }
    : { entityType: 'folder', entityId: summary.topFolderId ?? targetProjectId }
  const writeSummaries = async (tx?: Tx) => {
    if (sameProject) {
      await recordAudit(
        {
          projectId,
          ...targetEntity,
          action: 'case.bulk_copy',
          actorId,
          newValue: { ...totals, folderId: summary.topFolderId ?? input.targetFolderId },
          metadata: { source, ...scopeDetail },
        },
        tx,
      )
    } else {
      await recordAudit(
        {
          projectId,
          ...sourceEntity,
          action: 'case.bulk_copy_out',
          actorId,
          newValue: { ...totals, targetProjectId, targetFolderId: input.targetFolderId },
          metadata: { source, ...scopeDetail },
        },
        tx,
      )
      await recordAudit(
        {
          projectId: targetProjectId,
          ...targetEntity,
          action: 'case.bulk_copy_in',
          actorId,
          newValue: { ...totals, sourceProjectId: projectId, folderId: summary.topFolderId ?? input.targetFolderId },
          metadata: { source, ...scopeDetail },
        },
        tx,
      )
    }
  }
  if (input.buildingJobId) {
    const jobId = input.buildingJobId
    // WI-116: the copied folders and cases appear at once, with the summary rows. A retry after this commit reveals
    // nothing and writes no second summary.
    await db.transaction(async (tx) => {
      const shown = await revealBuiltBy(jobId, tx)
      if (shown.cases + shown.folders > 0 || (progress.changed === 0 && !resume.folders)) await writeSummaries(tx)
    })
  } else {
    await writeSummaries()
  }

  logger.info('[TestCaseService] copy to project', { projectId, targetProjectId, copied: progress.changed })
  const allSkipped = [...skipped]
  if (progress.kept > 0) allSkipped.push({ reason: 'vanished', count: progress.kept, sampleCaseRefs: [] })
  return {
    count: progress.changed,
    skipped: allSkipped,
    ...(createdIds ? { changedIds: createdIds } : {}),
    transfer: summary,
  }
}

/**
 * POST …/cases/bulk/preview for a copy to another project or a folder copy (SN-17): the
 * transfer's own permissions, the same resolver as the transfer. Writes nothing.
 */
export async function previewCaseTransfer(input: {
  actorId: string
  projectId: string
  targetProjectId: string
  kind: CaseTransferKind
  caseIds?: string[]
  scope?: CaseBulkScope
  withFolders?: boolean
}): Promise<BulkCasesResult & { archivedLeftBehind?: number; recycledLeftBehind?: number }> {
  await assertCaseTransferAccess(input.actorId, input.projectId, input.targetProjectId, input.kind)
  const topFolderId = transferFolderId(input)
  const plan =
    input.kind === 'move'
      ? await resolveMoveCandidates(input)
      : await resolveBulkCandidates({ projectId: input.projectId, action: 'copy', caseIds: input.caseIds, scope: input.scope })
  if (input.kind !== 'move' || !topFolderId) return { count: plan.targetIds.length, skipped: plan.skipped }
  // A folder move leaves its archived and recycled cases in this project, Unfiled.
  const folderIds = (await loadFolderSubtree(input.projectId, topFolderId)).map((folder) => folder.id)
  let archivedLeftBehind = 0
  let recycledLeftBehind = 0
  for (const chunk of chunkArray(folderIds, MAX_IN_LIST)) {
    const [row] = await db
      .select({
        archived: sql<number>`SUM(CASE WHEN ${testCases.recycledAt} IS NULL THEN 1 ELSE 0 END)`,
        recycled: sql<number>`SUM(CASE WHEN ${testCases.recycledAt} IS NOT NULL THEN 1 ELSE 0 END)`,
      })
      .from(testCases)
      // WI-116: a case a job is still building isn't counted.
      .where(
        and(
          eq(testCases.projectId, input.projectId),
          inArray(testCases.folderId, chunk),
          eq(testCases.isArchived, true),
          isNull(testCases.buildingJobId),
        ),
      )
    archivedLeftBehind += Number(row?.archived ?? 0)
    recycledLeftBehind += Number(row?.recycled ?? 0)
  }
  return { count: plan.targetIds.length, skipped: plan.skipped, archivedLeftBehind, recycledLeftBehind }
}

/**
 * What a move to another project acts on: the bulk resolver's ids or library scope, less
 * any case in the recycle bin, which stays with its own project.
 */
async function resolveMoveCandidates(input: {
  projectId: string
  caseIds?: string[]
  scope?: CaseBulkScope
}): Promise<{ targetIds: string[]; skipped: BulkCasesSkipped[] }> {
  const plan = await resolveBulkCandidates({ projectId: input.projectId, action: 'move', caseIds: input.caseIds, scope: input.scope })
  if (input.scope !== undefined) return plan
  const leftOut: Array<{ id: string; caseRef: string; buildingJobId: string | null }> = []
  for (const chunk of chunkArray(plan.targetIds, MAX_IN_LIST)) {
    leftOut.push(
      ...(await db
        .select({ id: testCases.id, caseRef: testCases.caseRef, buildingJobId: testCases.buildingJobId })
        .from(testCases)
        .where(and(eq(testCases.projectId, input.projectId), inArray(testCases.id, chunk), isNotNull(testCases.recycledAt)))),
    )
  }
  if (leftOut.length === 0) return plan
  const leftOutIds = new Set(leftOut.map((row) => row.id))
  // WI-116: a case a job is still building is left out too, but isn't counted as recycled.
  const recycled = leftOut.filter((row) => row.buildingJobId === null)
  return {
    targetIds: plan.targetIds.filter((id) => !leftOutIds.has(id)),
    skipped:
      recycled.length > 0
        ? [...plan.skipped, { reason: 'recycled', count: recycled.length, sampleCaseRefs: sampleRefs(recycled.map((row) => row.caseRef)) }]
        : plan.skipped,
  }
}

/**
 * Moves a folder subtree into another project, ids kept: the top folder goes under
 * `targetParentId` after its new siblings (" (2)"… on a name clash), children keep their
 * positions. Cases the move won't carry (archived or in the recycle bin) are made Unfiled
 * in the source, as recycling a folder does (VF-17); recycled subfolders stay in the
 * source's recycle bin and restore at its root.
 */
async function moveFolderSubtree(
  tx: Tx,
  input: {
    sourceProjectId: string
    targetProjectId: string
    targetParentId: string | null
    subtree: Array<typeof folders.$inferSelect>
  },
): Promise<{ plan: CaseTransferFolderPlan; unfiled: number }> {
  const [top] = input.subtree
  if (!top) throw new TestCaseServiceError('Folder not found.', 'FOLDER_NOT_FOUND')
  const subtreeIds = input.subtree.map((folder) => folder.id)
  const siblings = await siblingFolders(tx, input.targetProjectId, input.targetParentId)
  for (const chunk of chunkArray(subtreeIds, MAX_IN_LIST)) {
    await tx
      .update(folders)
      // WI-90: import ids stay with the source project, as moveCaseToProject does for a case.
      .set({ projectId: input.targetProjectId, externalSource: null, externalId: null })
      .where(and(eq(folders.projectId, input.sourceProjectId), inArray(folders.id, chunk)))
  }
  await tx
    .update(folders)
    .set({
      parentId: input.targetParentId,
      name: uniqueSiblingName(top.name, new Set(siblings.map((row) => row.name))),
      position: siblings.reduce((max, row) => Math.max(max, row.position), -1) + 1,
    })
    .where(eq(folders.id, top.id))
  let unfiled = 0
  for (const chunk of chunkArray(subtreeIds, MAX_IN_LIST)) {
    await tx
      .update(folders)
      .set({ parentId: null })
      .where(and(eq(folders.projectId, input.sourceProjectId), inArray(folders.parentId, chunk), isNotNull(folders.recycledAt)))
    const result = await tx
      .update(testCases)
      .set({ folderId: null })
      // WI-116: a case a job is still building isn't touched or counted (the job guard keeps its folders unmoved).
      .where(
        and(
          eq(testCases.projectId, input.sourceProjectId),
          inArray(testCases.folderId, chunk),
          eq(testCases.isArchived, true),
          isNull(testCases.buildingJobId),
        ),
      )
    unfiled += affectedRowCount(result)
  }
  return { plan: { folderMap: Object.fromEntries(subtreeIds.map((id) => [id, id])), topFolderId: top.id }, unfiled }
}

const MOVE_UPDATE_BATCH = 250

/**
 * SN-17: move cases, a scoped selection or a folder subtree into a folder of another
 * project, by moveCaseToProject's rules in bulk: a new ref in the target, positions
 * appended, plan membership and requirement links removed, custom field values for fields
 * not assigned in the target dropped, attachments re-homed, run snapshots untouched. The
 * assignee stays only if an active member of the target. One transaction per chunk, so a
 * case is always wholly in one project; `case.moved_out` / `case.moved_in` per chunk with
 * the id list and the old and new refs, and a summary row in each project.
 *
 * BUG-228: a folder subtree moves in the last chunk's transaction (alone, when there are no
 * cases), so until then the source keeps the folder with every case not yet moved, and the
 * target shows the folder only once it is complete. Cases moved by earlier chunks sit in the
 * target filed under folders still in the source. A job planned before this change moved its
 * folders first; it finishes the old way (`transferFoldersAlreadyMoved`).
 */
export async function moveCasesToProject(
  input: CaseTransferInput,
  // A test seam only (BUG-419): awaited after each chunk's early reads, before its transaction. The route and the job
  // never pass it.
  hooks?: { beforeChunkWrite?: () => Promise<void> },
): Promise<CaseTransferResult> {
  const { actorId, projectId, targetProjectId } = input
  if (projectId === targetProjectId) {
    throw new TestCaseServiceError('Choose another project to move test cases to.', 'INVALID_INPUT')
  }
  await assertCaseTransferAccess(actorId, projectId, targetProjectId, 'move')
  await assertTransferTargetFolder(targetProjectId, input.targetFolderId)
  const topFolderId = transferFolderId(input)
  const source = 'move_to_project'

  let resume: CaseTransferResume
  if (input.resume) {
    resume = copyResume(input.resume)
  } else {
    const plan = await resolveMoveCandidates({ projectId, caseIds: input.caseIds, scope: input.scope })
    const planned: CaseTransferResume = { candidateIds: plan.targetIds, skipped: plan.skipped, progress: emptyTransferProgress() }
    if (planned.candidateIds.length === 0 && !topFolderId) {
      if (planned.skipped.length > 0) {
        return { count: 0, skipped: planned.skipped, transfer: transferSummary(targetProjectId, planned.progress) }
      }
      throw new TestCaseServiceError('No matching test cases in this scope.', 'INVALID_INPUT')
    }
    const subtree = topFolderId ? await loadFolderSubtree(projectId, topFolderId) : []
    const next: CaseTransferResume = {
      ...planned,
      // Folder ids don't change on a move: the plan is the identity map, the folders move last.
      ...(topFolderId ? { folders: { folderMap: Object.fromEntries(subtree.map((f) => [f.id, f.id])), topFolderId } } : {}),
    }
    resume = !input.onPlanCommitted ? next : await db.transaction(async (tx) => {
      await input.onPlanCommitted!(tx, next)
      return next
    })
  }
  // A job planned before BUG-228's fix (or one whose last chunk committed) has its folders in the target.
  const foldersMovedFirst = resume.folders && input.resume ? await transferFoldersAlreadyMoved(resume.folders, targetProjectId) : false
  let foldersPending = !!resume.folders && !foldersMovedFirst

  /**
   * BUG-228: the folder subtree goes to the target, in the transaction of the last chunk.
   * The target parent is checked again; cases filed into the moving folders since the plan
   * (and archived ones, which a move never takes) are made Unfiled in the source.
   * Returns how many source cases that left behind, Unfiled.
   */
  const moveFoldersLast = async (tx: Tx): Promise<number> => {
    const plan = resume.folders!
    await assertTransferTargetFolder(targetProjectId, input.targetFolderId, tx)
    const subtree = await loadFolderSubtree(projectId, plan.topFolderId, tx)
    const moved = await moveFolderSubtree(tx, { sourceProjectId: projectId, targetProjectId, targetParentId: input.targetFolderId, subtree })
    const folderIds = [...new Set([...Object.keys(plan.folderMap), ...subtree.map((folder) => folder.id)])]
    const lateFiled = await unfileStrandedCases({ actorId, projectId, folderIds, reason: 'late_filed' }, tx)
    const detail = { sourceProjectId: projectId, targetProjectId, folderIds: subtree.map((folder) => folder.id), unfiledCaseCount: moved.unfiled }
    await recordAudit(
      {
        projectId,
        entityType: 'folder',
        entityId: plan.topFolderId,
        action: 'folder.moved_out',
        actorId,
        oldValue: { name: subtree[0]!.name, parentId: subtree[0]!.parentId },
        newValue: { targetProjectId, parentId: input.targetFolderId, folderCount: subtree.length },
        metadata: detail,
      },
      tx,
    )
    await recordAudit(
      {
        projectId: targetProjectId,
        entityType: 'folder',
        entityId: plan.topFolderId,
        action: 'folder.moved_in',
        actorId,
        newValue: { sourceProjectId: projectId, parentId: input.targetFolderId, folderCount: subtree.length },
        metadata: detail,
      },
      tx,
    )
    return moved.unfiled + lateFiled
  }

  const { candidateIds, skipped } = resume
  const targetFieldIds = [...new Set((await loadAssignedFields(targetProjectId)).map((field) => field.id))]
  const members = await activeMemberIds(targetProjectId)
  const folderFor = (sourceFolderId: string | null): string | null =>
    resume.folders ? (resume.folders.folderMap[sourceFolderId ?? ''] ?? resume.folders.topFolderId) : input.targetFolderId
  let progress = resume.progress
  const chunks = chunkArray(candidateIds, MAX_IN_LIST)
  const movedIds: string[] | undefined = chunks.length <= 1 && !input.resume ? [] : undefined

  for (let index = progress.committedChunks; index < chunks.length; index += 1) {
    const chunk = chunks[index]!
    const sourceRows = await db
      .select({
        id: testCases.id,
        caseRef: testCases.caseRef,
        folderId: testCases.folderId,
        assignedTo: testCases.assignedTo,
        recycledAt: testCases.recycledAt,
        externalSource: testCases.externalSource,
        externalId: testCases.externalId,
      })
      .from(testCases)
      .where(and(eq(testCases.projectId, projectId), inArray(testCases.id, chunk)))
    const byId = new Map(sourceRows.map((row) => [row.id, row]))
    // A case recycled or gone since it was resolved stays where it is (and is counted).
    const sources = chunk
      .map((id) => byId.get(id))
      .filter((row): row is NonNullable<typeof row> => !!row && row.recycledAt == null)
    const vanished = chunk.length - sources.length
    const sourceIds = sources.map((row) => row.id)
    const droppedValues = sourceIds.length
      ? await db
          .select({ id: caseCustomFieldValues.id, fieldId: caseCustomFieldValues.fieldId })
          .from(caseCustomFieldValues)
          .where(
            targetFieldIds.length > 0
              ? and(inArray(caseCustomFieldValues.caseId, sourceIds), notInArray(caseCustomFieldValues.fieldId, targetFieldIds))
              : inArray(caseCustomFieldValues.caseId, sourceIds),
          )
      : []
    const [attachmentRow] = sourceIds.length
      ? await db
          .select({ n: sql<number>`COUNT(*)` })
          .from(attachmentsMetadata)
          .where(
            and(
              eq(attachmentsMetadata.entityType, 'test_case'),
              inArray(attachmentsMetadata.entityId, sourceIds),
              eq(attachmentsMetadata.isDeleted, false),
            ),
          )
      : []
    const attachmentCount = Number(attachmentRow?.n ?? 0)

    const firstRef = sources.length ? await mintCaseRefBlock(targetProjectId, sources.length) : 0
    await hooks?.beforeChunkWrite?.()
    try {
      progress = await db.transaction(async (tx) => {
        const refs: Array<{ from: string; to: string }> = []
        const refMap: Record<string, [string, string]> = {}
        let assigneesCleared = 0
        if (sources.length > 0) {
          const [maxPosRow] = await tx
            .select({ maxPos: sql<number>`COALESCE(MAX(${testCases.position}), 0)` })
            .from(testCases)
            .where(eq(testCases.projectId, targetProjectId))
          const basePosition = Number(maxPosRow?.maxPos ?? 0)
          // BUG-419: each case's assignee as it is now, read and locked in this chunk's transaction (only the chunk's
          // ids, at most MAX_IN_LIST), not from the read before it: an assign made meanwhile (Reassign, bulk Assign, the
          // case panel; BUG-264 allows them in a held folder) is kept, or cleared by the usual rule, never reverted.
          const assigneeNow = new Map(
            (
              await tx
                .select({ id: testCases.id, assignedTo: testCases.assignedTo })
                .from(testCases)
                .where(and(eq(testCases.projectId, projectId), inArray(testCases.id, sourceIds)))
                .for('update')
            ).map((row) => [row.id, row.assignedTo]),
          )
          const moves = sources.map((src, i) => {
            const caseRef = `TC-${firstRef + i}`
            refs.push({ from: src.caseRef, to: caseRef })
            refMap[src.id] = [src.caseRef, caseRef]
            const assignedTo = assigneeNow.get(src.id) ?? null
            const keepAssignee = !!assignedTo && members.has(assignedTo)
            if (assignedTo && !keepAssignee) assigneesCleared += 1
            return {
              id: src.id,
              caseRef,
              position: basePosition + i + 1,
              folderId: folderFor(src.folderId),
              assignedTo: keepAssignee ? assignedTo : null,
            }
          })

          // Project-owned links can't follow a case into another project (moveCaseToProject).
          await tx.delete(testPlanCases).where(inArray(testPlanCases.testCaseId, sourceIds))
          await tx.delete(caseRequirements).where(inArray(caseRequirements.testCaseId, sourceIds))
          for (const batch of chunkArray(droppedValues.map((value) => value.id), MAX_IN_LIST)) {
            await tx.delete(caseCustomFieldValues).where(inArray(caseCustomFieldValues.id, batch))
          }
          await tx
            .update(attachmentsMetadata)
            // WI-92: import pairs stay with the source project (moveCaseToProject).
            .set({ projectId: targetProjectId, externalSource: null, externalId: null })
            .where(and(eq(attachmentsMetadata.entityType, 'test_case'), inArray(attachmentsMetadata.entityId, sourceIds)))
          for (const batch of chunkArray(moves, MOVE_UPDATE_BATCH)) {
            const column = (pick: (move: (typeof moves)[number]) => string | number | null) =>
              sql.join([sql`CASE id`, ...batch.map((move) => sql` WHEN ${move.id} THEN ${pick(move)}`), sql` END`], sql``)
            const result = await tx.execute(sql`
              UPDATE test_cases
              SET project_id = ${targetProjectId},
                case_ref = ${column((move) => move.caseRef)},
                position = ${column((move) => move.position)},
                folder_id = ${column((move) => move.folderId)},
                assigned_to = ${column((move) => move.assignedTo)},
                external_source = NULL,
                external_id = NULL
              WHERE project_id = ${projectId}
                AND id IN (${sql.join(batch.map((move) => sql`${move.id}`), sql`, `)})
            `)
            if (affectedRowCount(result) !== batch.length) {
              throw new Error('a case changed project while it was being moved')
            }
          }
          // WI-90 decision 9: the moved cases' comments leave their import ids behind too.
          for (const batch of chunkArray(sourceIds, MAX_IN_LIST)) {
            await tx
              .update(caseComments)
              .set({ externalSource: null, externalId: null })
              .where(and(inArray(caseComments.testCaseId, batch), isNotNull(caseComments.externalId)))
          }

          const detail = { caseIds: sourceIds, refMap }
          const sample = refs.slice(0, BULK_AUDIT_DETAIL_CAP)
          // WI-90: the move clears import ids; the moved_out row keeps them so they stay findable.
          const clearedExternalIds = sources
            .filter((src) => src.externalId !== null)
            .map((src) => ({ caseId: src.id, externalSource: src.externalSource, externalId: src.externalId }))
          await recordAudit(
            {
              projectId,
              entityType: 'test_case',
              entityId: sourceIds[0]!,
              action: 'case.moved_out',
              actorId,
              newValue: { count: sources.length, targetProjectId, moves: sample },
              metadata: { source, targetProjectId, ...detail, ...(clearedExternalIds.length ? { clearedExternalIds } : {}) },
            },
            tx,
          )
          await recordAudit(
            {
              projectId: targetProjectId,
              entityType: 'test_case',
              entityId: sourceIds[0]!,
              action: 'case.moved_in',
              actorId,
              newValue: { count: sources.length, sourceProjectId: projectId, moves: sample },
              metadata: { source, sourceProjectId: projectId, ...detail },
            },
            tx,
          )
        }
        // BUG-228: the last chunk takes the folders across with it.
        const leftBehind = foldersPending && index === chunks.length - 1 ? await moveFoldersLast(tx) : 0
        const droppedFieldIds = new Set(progress.droppedFieldIds)
        for (const value of droppedValues) droppedFieldIds.add(value.fieldId)
        const next: TransferChunkProgress = {
          committedChunks: index + 1,
          changed: progress.changed + sources.length,
          kept: progress.kept + vanished,
          keptRefs: progress.keptRefs,
          fieldValuesDropped: progress.fieldValuesDropped + droppedValues.length,
          droppedFieldIds: [...droppedFieldIds],
          assigneesCleared: progress.assigneesCleared + assigneesCleared,
          attachments: progress.attachments + attachmentCount,
          firstTargetId: progress.firstTargetId ?? sourceIds[0],
          unfiledLeftBehind: progress.unfiledLeftBehind + leftBehind,
        }
        if (input.onChunkCommitted) await input.onChunkCommitted(tx, next, candidateIds.length)
        if (movedIds) movedIds.push(...sourceIds)
        return next
      })
      if (index === chunks.length - 1) foldersPending = false
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err)
      logger.error('[TestCaseService] moveCasesToProject chunk failed', { projectId, targetProjectId, chunk: index, error: message })
      // In the request there's no retry. The folders never left the source (BUG-228), so the
      // cases already moved are made Unfiled in the target (a job repairs when it fails for good).
      const unfiled = input.inline && resume.folders && foldersPending && progress.changed > 0
        ? await unfileStrandedCases({ actorId, projectId: targetProjectId, folderIds: Object.keys(resume.folders.folderMap), reason: 'move_failed' })
        : 0
      const [target] = unfiled > 0 ? await db.select({ name: projects.name }).from(projects).where(eq(projects.id, targetProjectId)).limit(1) : []
      throw new TestCaseServiceError(
        `Move stopped after ${progress.changed} cases were moved: ${message.replace(/\.$/, '')}.` +
          (unfiled > 0 ? ` They are in No folder in ${target?.name ?? 'the destination project'}.` : ''),
        'TRANSACTION_FAILED',
      )
    }
  }

  // No cases to carry (an empty folder, or only archived ones): the folders move on their own.
  if (foldersPending) {
    const leftBehind = await db.transaction((tx) => moveFoldersLast(tx))
    progress = { ...progress, unfiledLeftBehind: progress.unfiledLeftBehind + leftBehind }
  }
  if (resume.folders) {
    // A case created into a moving folder while its last chunk committed (createCase checks the
    // folder, then waits on the folder row's lock) stays behind, Unfiled. For an older job, whose
    // folders moved first, this is the whole late-filing pass.
    const lateFiled = await unfileStrandedCases({
      actorId,
      projectId,
      folderIds: Object.keys(resume.folders.folderMap),
      reason: 'late_filed',
    })
    progress = { ...progress, unfiledLeftBehind: progress.unfiledLeftBehind + lateFiled }
  }

  const summary = transferSummary(targetProjectId, progress, resume.folders)
  const totals = {
    movedCount: progress.changed,
    ...(progress.kept > 0 ? { skippedCount: progress.kept } : {}),
    fieldValuesDropped: summary.fieldValuesDropped,
    fieldsDropped: summary.fieldsDropped,
    assigneesCleared: summary.assigneesCleared,
    attachmentsMoved: summary.attachments,
    foldersMoved: summary.folders,
    ...(summary.unfiledLeftBehind ? { unfiledLeftBehind: summary.unfiledLeftBehind } : {}),
  }
  const scopeDetail = input.scope ? { scope: input.scope } : {}
  const entity = candidateIds[0]
    ? { entityType: 'test_case', entityId: candidateIds[0] }
    : { entityType: 'folder', entityId: topFolderId ?? targetProjectId }
  await recordAudit({
    projectId,
    ...entity,
    action: 'case.bulk_move_out',
    actorId,
    newValue: { ...totals, targetProjectId, targetFolderId: input.targetFolderId },
    metadata: { source, ...scopeDetail },
  })
  await recordAudit({
    projectId: targetProjectId,
    ...entity,
    action: 'case.bulk_move_in',
    actorId,
    newValue: { ...totals, sourceProjectId: projectId, folderId: summary.topFolderId ?? input.targetFolderId },
    metadata: { source, ...scopeDetail },
  })

  logger.info('[TestCaseService] move to project', { projectId, targetProjectId, moved: progress.changed })
  const allSkipped = [...skipped]
  if (progress.kept > 0) allSkipped.push({ reason: 'vanished', count: progress.kept, sampleCaseRefs: [] })
  return {
    count: progress.changed,
    skipped: allSkipped,
    ...(movedIds ? { changedIds: movedIds } : {}),
    transfer: summary,
  }
}
