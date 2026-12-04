import { ZodError } from 'zod'
import {
  RunCreationError,
  RunUpdateError,
  type RunCreationErrorCode,
  type RunUpdateErrorCode,
} from '@testlane/db/services/test-run'
import {
  UpdateCaseResultError,
  type UpdateCaseResultErrorCode,
} from '@testlane/db/services/execution'
import { RunCommentServiceError, type RunCommentServiceErrorCode } from '@testlane/db/services/run-comment'
import { MilestoneServiceError, type MilestoneServiceErrorCode } from '@testlane/db/services/milestone'
import { RunReadError, type RunReadErrorCode } from '@testlane/db/services/run-read'
import { UserServiceError, type UserServiceErrorCode } from '@testlane/db/services/user'
import { SupportServiceError, type SupportServiceErrorCode } from '@testlane/db/services/support'
import { SUPPORT_ERROR_STATUS } from '@testlane/db/support/contract'
import {
  ProjectServiceError,
  type ProjectServiceErrorCode,
} from '@testlane/db/services/project'
import {
  TestCaseServiceError,
  type TestCaseServiceErrorCode,
} from '@testlane/db/services/test-case'
import {
  CaseSelectionServiceError,
  type CaseSelectionServiceErrorCode,
} from '@testlane/db/services/case-selection'
import {
  RequirementServiceError,
  type RequirementServiceErrorCode,
} from '@testlane/db/services/requirement'
import {
  PlanBuildingError,
  TestPlanServiceError,
  type TestPlanServiceErrorCode,
} from '@testlane/db/services/test-plan'
import {
  DashboardServiceError,
  type DashboardServiceErrorCode,
} from '@testlane/db/services/dashboard'
import {
  DefectServiceError,
  type DefectServiceErrorCode,
} from '@testlane/db/services/defect'
import {
  ProjectCloneError,
  type ProjectCloneErrorCode,
} from '@testlane/db/services/project-clone'
import {
  OrganisationServiceError,
  type OrganisationServiceErrorCode,
} from '@testlane/db/services/organisation'
import {
  AdminApiKeyServiceError,
  AdminRoleServiceError,
  type AdminApiKeyServiceErrorCode,
  type AdminRoleServiceErrorCode,
} from '@testlane/db/services/admin-settings'
import {
  AdminMailSettingsServiceError,
  type AdminMailSettingsErrorCode,
} from '@testlane/db/services/admin-mail-settings'
import {
  EmailTemplateOverridesServiceError,
  type EmailTemplateOverridesErrorCode,
} from '@testlane/db/services/email-template-overrides'
import {
  AdminJiraIntegrationError,
  type AdminJiraIntegrationErrorCode,
} from '@testlane/db/services/admin-jira-integration'
import {
  AutomationSettingsError,
  type AutomationSettingsErrorCode,
} from '@testlane/db/services/automation-settings'
import { ReplyServiceError } from '@testlane/db/services/reply'
import {
  ScheduledRunServiceError,
  type ScheduledRunServiceErrorCode,
} from '@testlane/db/services/scheduled-run'
import {
  SavedFilterServiceError,
  type SavedFilterServiceErrorCode,
} from '@testlane/db/services/saved-filter'
import {
  DashboardLayoutServiceError,
  type DashboardLayoutServiceErrorCode,
} from '@testlane/db/services/dashboard-layout'
import {
  DashboardPresetServiceError,
  type DashboardPresetServiceErrorCode,
} from '@testlane/db/services/dashboard-preset'
import {
  AttachmentServiceError,
  type AttachmentServiceErrorCode,
} from '@testlane/db/services/attachment'
import {
  ReportShareServiceError,
  type ReportShareServiceErrorCode,
} from '@testlane/db/services/report-share'
import {
  ReportServiceError,
  type ReportServiceErrorCode,
} from '@testlane/db/services/report'
import {
  SavedReportServiceError,
  type SavedReportServiceErrorCode,
} from '@testlane/db/services/saved-report'
import {
  EmailServiceError,
  type EmailServiceErrorCode,
} from '@testlane/db/services/email'
import {
  AuthTokenServiceError,
  type AuthTokenServiceErrorCode,
} from '@testlane/db/services/auth-token'
import { ApiRateLimitError } from '@testlane/db/auth/api-rate-limit'
import { RateLimitError } from '@testlane/db/auth/rate-limit'
import { EmailChangeServiceError, type EmailChangeServiceErrorCode } from '@testlane/db/services/email-change'
import { UserAvatarServiceError, type UserAvatarServiceErrorCode } from '@testlane/db/services/user-avatar'
import {
  CustomFieldServiceError,
  type CustomFieldServiceErrorCode,
} from '@testlane/db/services/custom-field'
import {
  WorkspaceResetError,
  type WorkspaceResetErrorCode,
} from '@testlane/db/services/workspace-reset'
import {
  ImportSessionServiceError,
  type ImportSessionErrorCode,
} from '@testlane/db/services/import-session'
import {
  RecycleBinServiceError,
  type RecycleBinServiceErrorCode,
} from '@testlane/db/services/recycle-bin'
import {
  BulkJobServiceError,
  type BulkJobServiceErrorCode,
} from '@testlane/db/services/bulk-job'
import {
  ImportReportServiceError,
  type ImportReportServiceErrorCode,
} from '@testlane/db/services/import-report'
import {
  NotificationServiceError,
  type NotificationServiceErrorCode,
} from '@testlane/db/services/notification'
import { AccessibleProjectsError } from '@testlane/db/rbac/accessible-projects'
import { InsufficientPermissionsError } from '@testlane/db/rbac/assert-min-role'
import { ImportFieldError } from '@testlane/db/import/import-fields'
import { PayloadTooLargeError } from './read-json-limited'
import { RoleAboveActorError, RoleEditRefusedError } from '@testlane/db/rbac/assert-role-ceiling'
import { JobInProgressError } from '@testlane/db/bulk-jobs/job-guard'
import { ReportParseError } from '@testlane/db/automation/formats'
import { AutomationIngestError } from '@testlane/db/services/automation-ingest'
import { jsonError, newRequestId } from './response'
import { SessionRequiredError, TokenScopeError } from './session'
import {
  ProjectImportDeleteError,
  type ProjectImportDeleteErrorCode,
} from '@testlane/db/services/project-import-delete'
import { ProjectArchiveError, type ProjectArchiveErrorCode } from '@testlane/db/services/project-archive'
import { ProjectDeleteServiceError, type ProjectDeleteServiceErrorCode } from '@testlane/db/services/project-delete'
import { TestinyError, type TestinyErrorCode } from '@testlane/db/testiny/connect'

const RUN_CREATION_STATUS: Record<RunCreationErrorCode, number> = {
  INSUFFICIENT_PERMISSIONS: 403,
  PLAN_NOT_FOUND: 404,
  PLAN_ARCHIVED: 409,
  PLAN_EMPTY: 400,
  CASES_NOT_IN_PLAN: 400,
  CASES_UNAVAILABLE: 400,
  INVALID_ASSIGNEES: 400,
  DUPLICATE_RUN_REF: 409,
  REF_COUNTER_TIMEOUT: 503,
  TRANSACTION_FAILED: 500,
  // RUNS-14 (addCasesToRun)
  RUN_NOT_FOUND: 404,
  RUN_NOT_EXECUTABLE: 409,
  MILESTONE_NOT_FOUND: 404,
  MILESTONE_CLOSED: 409,
}

const RUN_UPDATE_STATUS: Record<RunUpdateErrorCode, number> = {
  RUN_NOT_FOUND: 404,
  RUN_NOT_CLOSED: 409,
  RUN_ARCHIVED: 409,
  TRANSACTION_FAILED: 500,
  MILESTONE_NOT_FOUND: 404,
  RUN_REOPEN_FORBIDDEN: 403,
  MILESTONE_CLOSED: 409,
}

const RUN_READ_STATUS: Record<RunReadErrorCode, number> = {
  INSUFFICIENT_PERMISSIONS: 403,
  RUN_NOT_FOUND: 404,
  MEMBERSHIP_NOT_FOUND: 404,
  CASE_NOT_IN_RUN: 404,
}

const UPDATE_RESULT_STATUS: Record<UpdateCaseResultErrorCode, number> = {
  INSUFFICIENT_PERMISSIONS: 403,
  RUN_NOT_FOUND: 404,
  CASE_NOT_FOUND: 404,
  STEP_NOT_FOUND: 404,
  RUN_NOT_EXECUTABLE: 409,
  INVALID_STATUS: 400,
  TRANSACTION_FAILED: 500,
  RESULT_HISTORY_EXISTS: 409,
  RESULT_EDIT_FORBIDDEN: 403,
}

const MILESTONE_SERVICE_STATUS: Record<MilestoneServiceErrorCode, number> = {
  PROJECT_NOT_FOUND: 404,
  MILESTONE_NOT_FOUND: 404,
  INSUFFICIENT_PERMISSIONS: 403,
  VALIDATION_ERROR: 400,
  TRANSACTION_FAILED: 500,
  MILESTONE_CLOSED: 409,
  MILESTONE_NOT_CLOSED: 409,
  MILESTONE_REOPEN_FORBIDDEN: 403,
  RUN_NOT_FOUND: 404,
}

const RUN_COMMENT_SERVICE_STATUS: Record<RunCommentServiceErrorCode, number> = {
  RUN_NOT_FOUND: 404,
  CASE_NOT_FOUND: 404,
  COMMENT_NOT_FOUND: 404,
  RUN_NOT_EXECUTABLE: 409,
  INSUFFICIENT_PERMISSIONS: 403,
  TRANSACTION_FAILED: 500,
}

const USER_SERVICE_STATUS: Record<UserServiceErrorCode, number> = {
  INSUFFICIENT_PERMISSIONS: 403,
  EMAIL_TAKEN: 409,
  USER_NOT_FOUND: 404,
  ROLE_NOT_FOUND: 404,
  LAST_ADMIN: 409,
  SELF_REMOVAL: 409,
  BREAK_GLASS_PROTECTED: 409,
  INVALID_PASSWORD: 400,
  WRONG_PASSWORD: 400,
  NON_SSO_EMAIL_WHILE_SSO_ENFORCED: 400,
  USER_INACTIVE: 409,
  ALREADY_SIGNED_IN: 409,
  TOKEN_ROLE_CEILING: 403,
  NO_TESTLANE_PASSWORD: 409,
  // BUG-331: Reassign's check-first refusal, and a reassign that stopped part-way (409, so its message reaches the dialog).
  ASSIGNEE_NOT_MEMBER: 400,
  REASSIGN_INCOMPLETE: 409,
}

const PROJECT_SERVICE_STATUS: Record<ProjectServiceErrorCode, number> = {
  INSUFFICIENT_PERMISSIONS: 403,
  DUPLICATE_SLUG: 409,
  PROJECT_NOT_FOUND: 404,
  ROLE_NOT_FOUND: 404,
  USER_NOT_FOUND: 404,
  DEFECT_INTAKE_UNAVAILABLE: 503,
  TOKEN_ROLE_CEILING: 403,
  LAST_PROJECT_MANAGER: 409,
  PROJECT_NOT_ACTIVE: 409,
}

// Note: TestCaseService relies on the shared assertMinProjectRole() for RBAC
// (throws InsufficientPermissionsError, handled generically below) rather than
// its own INSUFFICIENT_PERMISSIONS code — every operation is project-scoped.
const TEST_CASE_SERVICE_STATUS: Record<TestCaseServiceErrorCode, number> = {
  VERSION_NOT_FOUND: 404,
  INVALID_INPUT: 400,
  PROJECT_NOT_FOUND: 404,
  FOLDER_NOT_FOUND: 404,
  CASE_NOT_FOUND: 404,
  STEP_NOT_FOUND: 404,
  DUPLICATE_CASE_REF: 409,
  CASE_HAS_RESULTS: 409,
  CASE_IN_CLOSED_RUN: 409,
  ASSIGNEE_NOT_MEMBER: 400,
  CASE_REF_MISMATCH: 400,
  TEMPLATE_MISMATCH: 400,
  REF_COUNTER_TIMEOUT: 503,
  TRANSACTION_FAILED: 500,
}

// Note: RequirementService relies on the shared assertMinProjectRole() for RBAC
// (throws InsufficientPermissionsError, handled generically below), same as
// TestCaseService/TestPlanService.
const REQUIREMENT_SERVICE_STATUS: Record<RequirementServiceErrorCode, number> = {
  PROJECT_NOT_FOUND: 404,
  CASE_NOT_FOUND: 404,
  REQUIREMENT_NOT_FOUND: 404,
  LINK_NOT_FOUND: 404,
  DUPLICATE_REQUIREMENT_REF: 409,
  REF_COUNTER_TIMEOUT: 503,
  TRANSACTION_FAILED: 500,
}

const TEST_PLAN_SERVICE_STATUS: Record<TestPlanServiceErrorCode, number> = {
  PROJECT_NOT_FOUND: 404,
  PLAN_NOT_FOUND: 404,
  PLAN_IN_RECYCLE_BIN: 409,
  PLAN_NOT_ARCHIVED: 409,
  CASES_UNAVAILABLE: 400,
  DUPLICATE_PLAN_REF: 409,
  REF_COUNTER_TIMEOUT: 503,
  INVALID_ASSIGNEES: 400,
  TRANSACTION_FAILED: 500,
}

const DASHBOARD_SERVICE_STATUS: Record<DashboardServiceErrorCode, number> = {
  PROJECT_NOT_FOUND: 404,
}

// Note: DefectService relies on the shared assertMinProjectRole() for RBAC
// (throws InsufficientPermissionsError, handled generically below), same as
// TestCaseService/TestPlanService.
const DEFECT_SERVICE_STATUS: Record<DefectServiceErrorCode, number> = {
  PROJECT_NOT_FOUND: 404,
  RUN_NOT_FOUND: 404,
  CASE_NOT_FOUND: 404,
  LINK_NOT_FOUND: 404,
  ALREADY_UNLINKED: 409,
  DEFECT_NOT_FOUND: 404,
  DUPLICATE_DEFECT_REF: 409,
  REF_COUNTER_TIMEOUT: 503,
  TRANSACTION_FAILED: 500,
  VALIDATION_ERROR: 400,
}

const PROJECT_CLONE_STATUS: Record<ProjectCloneErrorCode, number> = {
  PROJECT_NOT_FOUND: 404,
  INSUFFICIENT_PERMISSIONS: 403,
  DUPLICATE_SLUG: 409,
}

const ADMIN_ROLE_SERVICE_STATUS: Record<AdminRoleServiceErrorCode, number> = {
  INSUFFICIENT_PERMISSIONS: 403,
  ROLE_NOT_FOUND: 404,
  DUPLICATE_ROLE_NAME: 409,
  BUILT_IN_IMMUTABLE: 409,
  ROLE_IN_USE: 409,
  IMPORT_ADMIN_ONLY: 400,
  PROJECT_DELETE_ADMIN_ONLY: 400,
  ORG_WIDE_FIELDS_ADMIN_ONLY: 400,
}

const PROJECT_IMPORT_DELETE_STATUS: Record<ProjectImportDeleteErrorCode, number> = {
  PROJECT_NOT_FOUND: 404,
  CONFIRM_SLUG_MISMATCH: 400,
  PROJECT_NOT_IMPORT_CREATED: 409,
  PROJECT_HAS_OTHER_ACTIVITY: 409,
  NOT_A_REHEARSAL_PROJECT: 409,
  ATTACHMENT_STORAGE_NOT_CONFIGURED: 503,
  IMPORT_DELETE_IN_PROGRESS: 409,
  PROJECT_HAS_RUNNING_JOBS: 409,
  PROJECT_CHANGED_DURING_DELETE: 409,
  CASES_IN_OTHER_PROJECT_RUNS: 409,
}

// WI-141: the Testiny import. Off (no TESTINY_ALLOWED_HOSTS) reads as a missing route; Testiny's own failures are 502.
const TESTINY_STATUS: Record<TestinyErrorCode, number> = {
  TESTINY_DISABLED: 404,
  TESTINY_INVALID_ADDRESS: 400,
  TESTINY_HOST_NOT_ALLOWED: 400,
  TESTINY_AUTH_FAILED: 400,
  // BUG-386: not Testiny's answer (a firewall or proxy), like the other upstream failures.
  TESTINY_ACCESS_BLOCKED: 502,
  // BUG-388: the key is fine; Testiny won't show it one record.
  TESTINY_READ_DENIED: 400,
  TESTINY_RATE_LIMITED: 503,
  TESTINY_UNAVAILABLE: 502,
  TESTINY_UNEXPECTED_RESPONSE: 502,
  TESTINY_REQUEST_FAILED: 502,
  TESTINY_PROJECT_NOT_FOUND: 400,
  // BUG-388: Connect couldn't list a project-limited key's projects; the dialog asks for one.
  TESTINY_PROJECT_REQUIRED: 400,
  // WI-176: no longer thrown by the start; kept for old clients.
  PROJECT_NOT_EMPTY: 409,
  // BUG-430: one Testiny source per project.
  TESTINY_SOURCE_MISMATCH: 409,
  // WI-176: the folder to import into isn't in the project (or is in the Recycle Bin).
  FOLDER_NOT_FOUND: 400,
  FIELD_MAPPING_INVALID: 400,
  TESTINY_ENCRYPTION_KEY_INVALID: 500,
  // WI-185: raised inside the import job for one file (a warning there), never by a route.
  TESTINY_FILE_REFUSED: 502,
  TESTINY_FILE_TOO_LARGE: 502,
}

// WI-102: archive and restore a project.
const PROJECT_ARCHIVE_STATUS: Record<ProjectArchiveErrorCode, number> = {
  INSUFFICIENT_PERMISSIONS: 403,
  PROJECT_NOT_FOUND: 404,
  PROJECT_STATUS_CONFLICT: 409,
  PROJECT_HAS_RUNNING_JOBS: 409,
}

// WI-102: a Super Admin deletes an archived project (off: 404, the same for everyone).
const PROJECT_DELETE_STATUS: Record<ProjectDeleteServiceErrorCode, number> = {
  PROJECT_DELETE_DISABLED: 404,
  INSUFFICIENT_PERMISSIONS: 403,
  PROJECT_NOT_FOUND: 404,
  PROJECT_NOT_ARCHIVED: 409,
  CONFIRM_KEY_MISMATCH: 400,
}

const ORGANISATION_SERVICE_STATUS: Record<OrganisationServiceErrorCode, number> = {
  INSUFFICIENT_PERMISSIONS: 403,
  ORG_NOT_FOUND: 404,
  ORG_SLUG_TAKEN: 409,
  ORG_HAS_SUPER_ADMIN: 409,
  INVALID_INPUT: 400,
}

const ADMIN_API_KEY_SERVICE_STATUS: Record<AdminApiKeyServiceErrorCode, number> = {
  INSUFFICIENT_PERMISSIONS: 403,
  API_KEY_NOT_FOUND: 404,
  USER_NOT_FOUND: 404,
  API_KEY_REVOKED: 409,
  INVALID_EXPIRY: 400,
  API_KEY_LIMIT: 409,
  API_KEY_PROJECT_NOT_ACCESSIBLE: 400,
  VALIDATION_ERROR: 400,
}

const ADMIN_MAIL_SETTINGS_STATUS: Record<AdminMailSettingsErrorCode, number> = {
  INSUFFICIENT_PERMISSIONS: 403,
  MAIL_SETTINGS_ENCRYPTION_KEY_INVALID: 503,
  MAIL_SETTINGS_INVALID: 400,
}

const EMAIL_TEMPLATE_OVERRIDES_STATUS: Record<EmailTemplateOverridesErrorCode, number> = {
  INSUFFICIENT_PERMISSIONS: 403,
  INVALID_TEMPLATE_KEY: 400,
  VALIDATION_ERROR: 400,
}

const AUTOMATION_SETTINGS_STATUS: Record<AutomationSettingsErrorCode, number> = {
  INSUFFICIENT_PERMISSIONS: 403,
  PROJECT_NOT_FOUND: 404,
  RUN_NOT_FOUND: 404,
  NOT_AUTOMATED: 409,
  AUTOMATION_SETTINGS_VALIDATION: 400,
}

const ADMIN_JIRA_INTEGRATION_STATUS: Record<AdminJiraIntegrationErrorCode, number> = {
  INSUFFICIENT_PERMISSIONS: 403,
  JIRA_INTEGRATION_NOT_FOUND: 404,
  JIRA_INTEGRATION_ENCRYPTION_KEY_INVALID: 503,
  JIRA_INTEGRATION_VALIDATION: 400,
}

const SCHEDULED_RUN_SERVICE_STATUS: Record<ScheduledRunServiceErrorCode, number> = {
  PROJECT_NOT_FOUND: 404,
  PLAN_NOT_FOUND: 404,
  SCHEDULE_NOT_FOUND: 404,
  INVALID_INPUT: 400,
  INVALID_ASSIGNEES: 400,
  TRANSACTION_FAILED: 500,
}

const SAVED_FILTER_SERVICE_STATUS: Record<SavedFilterServiceErrorCode, number> = {
  PROJECT_NOT_FOUND: 404,
  FILTER_NOT_FOUND: 404,
  INVALID_INPUT: 400,
}

const DASHBOARD_LAYOUT_SERVICE_STATUS: Record<DashboardLayoutServiceErrorCode, number> = {
  PROJECT_NOT_FOUND: 404,
  INVALID_INPUT: 400,
}

const DASHBOARD_PRESET_SERVICE_STATUS: Record<DashboardPresetServiceErrorCode, number> = {
  PROJECT_NOT_FOUND: 404,
  PRESET_NOT_FOUND: 404,
  INVALID_INPUT: 400,
}

const ATTACHMENT_SERVICE_STATUS: Record<AttachmentServiceErrorCode, number> = {
  PROJECT_NOT_FOUND: 404,
  ENTITY_NOT_FOUND: 404,
  ATTACHMENT_NOT_FOUND: 404,
  FILE_TOO_LARGE: 413,
  INVALID_INPUT: 400,
  CONTENT_MISSING: 404,
  ATTACHMENT_STORAGE_NOT_CONFIGURED: 503,
  UPLOAD_NOT_FOUND: 409,
  UPLOAD_OWNER_MISMATCH: 409,
  RUN_NOT_EXECUTABLE: 409,
}

/** WI-119: profile photos; storage unset is the attachments' 503. */
const USER_AVATAR_SERVICE_STATUS: Record<UserAvatarServiceErrorCode, number> = {
  USER_NOT_FOUND: 404,
  AVATAR_NOT_FOUND: 404,
  AVATAR_TOO_LARGE: 413,
  AVATAR_UNSUPPORTED_TYPE: 415,
  ATTACHMENT_STORAGE_NOT_CONFIGURED: 503,
}

const REPORT_SHARE_SERVICE_STATUS: Record<ReportShareServiceErrorCode, number> = {
  PROJECT_NOT_FOUND: 404,
  SHARE_NOT_FOUND: 404,
  SHARE_EXPIRED: 410,
  SHARE_REVOKED: 410,
  INVALID_INPUT: 400,
}

const SAVED_REPORT_SERVICE_STATUS: Record<SavedReportServiceErrorCode, number> = {
  PROJECT_NOT_FOUND: 404,
  SAVED_REPORT_NOT_FOUND: 404,
  SAVED_REPORT_SCOPE_NOT_FOUND: 404,
  INVALID_INPUT: 400,
}

const REPORT_SERVICE_STATUS: Record<ReportServiceErrorCode, number> = {
  PROJECT_NOT_FOUND: 404,
  RUN_NOT_FOUND: 404,
  ARTIFACT_NOT_FOUND: 404,
  PLAN_NOT_FOUND: 404,
  INVALID_INPUT: 400,
  REPORT_TOO_LARGE: 422,
}

const EMAIL_SERVICE_STATUS: Record<EmailServiceErrorCode, number> = {
  INVALID_RECIPIENT: 400,
  INVALID_HEADER: 400,
  MAIL_NOT_CONFIGURED: 503,
  MESSAGE_NOT_FOUND: 404,
}

const CUSTOM_FIELD_SERVICE_STATUS: Record<CustomFieldServiceErrorCode, number> = {
  INSUFFICIENT_PERMISSIONS: 403,
  FIELD_NOT_FOUND: 404,
  CASE_NOT_FOUND: 404,
  PROJECT_NOT_FOUND: 404,
  DUPLICATE_FIELD_NAME: 409,
  TYPE_MISMATCH: 409,
  INVALID_INPUT: 400,
  FIELD_NOT_ASSIGNED: 400,
  REQUIRED_FIELD_MISSING: 400,
  FIELD_HAS_VALUES: 409,
}

const WORKSPACE_RESET_STATUS: Record<WorkspaceResetErrorCode, number> = {
  RESET_DISABLED: 403,
  PROJECT_NOT_FOUND: 404,
  MULTIPLE_ORGS: 409,
  CASES_IN_OTHER_PROJECT_RUNS: 409,
  // BUG-169
  PROJECT_HAS_RUNNING_JOBS: 409,
  RESET_COUNTS_CHANGED: 409,
  SEED_ORG_MISSING: 409,
}

const IMPORT_SESSION_STATUS: Record<ImportSessionErrorCode, number> = {
  IMPORT_SESSION_NOT_FOUND: 404,
  IMPORT_SESSION_CLOSED: 409,
  IMPORT_BATCH_TOO_LARGE: 400,
  IMPORT_PROJECT_NOT_EMPTY: 409,
  INSUFFICIENT_PERMISSIONS: 403,
  INVALID_INPUT: 400,
  PROJECT_NOT_FOUND: 404,
}

/** WI-139: a user's own email change; the token codes answer as the reset route's. */
const EMAIL_CHANGE_STATUS: Record<EmailChangeServiceErrorCode, number> = {
  BREAK_GLASS_PROTECTED: 409,
  USER_NOT_FOUND: 404,
  NO_TESTLANE_PASSWORD: 409,
  WRONG_PASSWORD: 400,
  SAME_EMAIL: 400,
  NON_SSO_EMAIL_WHILE_SSO_ENFORCED: 400,
  MAIL_UNAVAILABLE: 503,
  INVALID_TOKEN: 400,
  TOKEN_USED: 409,
  TOKEN_EXPIRED: 410,
}

const AUTH_TOKEN_STATUS: Record<AuthTokenServiceErrorCode, number> = {
  INVALID_TOKEN: 400,
  TOKEN_USED: 409,
  TOKEN_EXPIRED: 410,
  INVALID_PASSWORD: 400,
  USER_NOT_FOUND: 404,
  BREAK_GLASS_PROTECTED: 409,
  ORG_INACTIVE: 403,
}

/** large-project-pickers task-01: a selection over its caps, or a picker listing with no folder or search. */
const CASE_SELECTION_SERVICE_STATUS: Record<CaseSelectionServiceErrorCode, number> = {
  INVALID_SELECTION: 400,
  FOLDER_REQUIRED: 400,
}

const RECYCLE_BIN_SERVICE_STATUS: Record<RecycleBinServiceErrorCode, number> = {
  NOT_RECYCLED: 400,
  NOT_IN_RECYCLE_BIN: 400,
  ALREADY_RECYCLED: 409,
  RUN_IN_RECYCLE_BIN: 409,
  RUN_BUILDING: 409,
  RUN_PURGING: 409,
  RUN_PINNED: 409,
  MILESTONE_CLOSED: 409,
}

const BULK_JOB_SERVICE_STATUS: Record<BulkJobServiceErrorCode, number> = {
  JOB_NOT_FOUND: 404,
  FORBIDDEN: 403,
  INVALID_INPUT: 400,
  PROJECT_NOT_FOUND: 404,
  PROJECT_NOT_ACTIVE: 409,
}

const IMPORT_REPORT_SERVICE_STATUS: Record<ImportReportServiceErrorCode, number> = {
  INSUFFICIENT_PERMISSIONS: 403,
  REPORT_NOT_FOUND: 404,
}

const NOTIFICATION_SERVICE_STATUS: Record<NotificationServiceErrorCode, number> = {
  NOTIFICATION_NOT_FOUND: 404,
}

/** N-WI-22: the support ticket codes, from the contract module (one table for the service, routes and clients). */
const SUPPORT_SERVICE_STATUS: Record<SupportServiceErrorCode, number> = SUPPORT_ERROR_STATUS

/**
 * WI-99: the bulk import routes' error mapper. A body over the size cap is 413 PAYLOAD_TOO_LARGE. A validation error also lists each issue with its full path
 * (`["items", 3, "externalId"]`), so the importer learns which item of the batch to fix; `flatten()` keeps only
 * the first segment. Everything else is handleRouteError.
 */
export function handleBulkRouteError(err: unknown): ReturnType<typeof handleRouteError> {
  if (err instanceof PayloadTooLargeError) {
    return jsonError('PAYLOAD_TOO_LARGE', err.message, 413)
  }
  if (err instanceof ZodError) {
    return jsonError('VALIDATION_ERROR', 'Request validation failed', 400, {
      ...err.flatten(),
      issues: err.issues.map((issue) => ({ path: issue.path, message: issue.message })),
    })
  }
  return handleRouteError(err)
}

/**
 * VF-40: the automation results route. A report that can't be read (INVALID_REPORT, UNSUPPORTED_FORMAT) and one
 * the ingest refuses whole (EMPTY_REPORT, REPORT_TOO_LARGE, VALIDATION_ERROR, ATTACHMENTS_NEED_SMALL_POST) are 400
 * with their code; RUN_BUSY (WI-158a) and FOLDER_RECYCLED (BUG-366) are 409; the rest as the bulk routes. Also the
 * run complete route's.
 */
export function handleAutomationRouteError(err: unknown): ReturnType<typeof handleRouteError> {
  if (err instanceof ReportParseError || err instanceof AutomationIngestError) {
    // WI-158a (A8): another shard holds the run key's lock past the wait. BUG-366: the pipeline's folder is in the bin.
    const conflict = err.code === 'RUN_BUSY' || err.code === 'FOLDER_RECYCLED'
    return jsonError(err.code, err.message, conflict ? 409 : 400)
  }
  return handleBulkRouteError(err)
}

export function handleRouteError(err: unknown) {
  if (err instanceof ZodError) {
    return jsonError('VALIDATION_ERROR', 'Request validation failed', 400, err.flatten())
  }

  // request.json() throws SyntaxError on a malformed body (BUG-183). A JSON.parse
  // failure on stored data inside a service also lands here; accepted for now.
  if (err instanceof SyntaxError) {
    return jsonError('INVALID_JSON', 'Request body is not valid JSON.', 400)
  }

  if (err instanceof RunReadError) {
    const status = RUN_READ_STATUS[err.code] ?? 500
    return jsonError(err.code, err.message, status)
  }

  if (err instanceof RunCreationError) {
    const status = RUN_CREATION_STATUS[err.code] ?? 500
    return jsonError(err.code, err.message, status)
  }

  if (err instanceof RunUpdateError) {
    const status = RUN_UPDATE_STATUS[err.code] ?? 500
    return jsonError(err.code, err.message, status)
  }

  if (err instanceof MilestoneServiceError) {
    const status = MILESTONE_SERVICE_STATUS[err.code] ?? 500
    return jsonError(err.code, err.message, status)
  }

  if (err instanceof RunCommentServiceError) {
    const status = RUN_COMMENT_SERVICE_STATUS[err.code] ?? 500
    return jsonError(err.code, err.message, status)
  }

  if (err instanceof UpdateCaseResultError) {
    const status = UPDATE_RESULT_STATUS[err.code] ?? 500
    return jsonError(err.code, err.message, status)
  }

  if (err instanceof UserServiceError) {
    const status = USER_SERVICE_STATUS[err.code] ?? 500
    return jsonError(err.code, err.message, status)
  }

  if (err instanceof AuthTokenServiceError) {
    const status = AUTH_TOKEN_STATUS[err.code] ?? 500
    return jsonError(err.code, err.message, status)
  }

  if (err instanceof EmailChangeServiceError) {
    const status = EMAIL_CHANGE_STATUS[err.code] ?? 500
    return jsonError(err.code, err.message, status)
  }

  // WI-189: a valid API token over its budget also says when to retry.
  if (err instanceof ApiRateLimitError) {
    const response = jsonError('RATE_LIMITED', err.message, 429)
    response.headers.set('Retry-After', String(err.retryAfterSeconds))
    return response
  }

  if (err instanceof RateLimitError) {
    return jsonError('RATE_LIMITED', err.message, 429)
  }

  if (err instanceof ProjectServiceError) {
    const status = PROJECT_SERVICE_STATUS[err.code] ?? 500
    return jsonError(err.code, err.message, status)
  }

  if (err instanceof TestCaseServiceError) {
    const status = TEST_CASE_SERVICE_STATUS[err.code] ?? 500
    return jsonError(err.code, err.message, status)
  }

  if (err instanceof CaseSelectionServiceError) {
    const status = CASE_SELECTION_SERVICE_STATUS[err.code] ?? 500
    return jsonError(err.code, err.message, status)
  }

  if (err instanceof RequirementServiceError) {
    const status = REQUIREMENT_SERVICE_STATUS[err.code] ?? 500
    return jsonError(err.code, err.message, status)
  }

  if (err instanceof TestPlanServiceError) {
    const status = TEST_PLAN_SERVICE_STATUS[err.code] ?? 500
    return jsonError(err.code, err.message, status)
  }

  if (err instanceof DashboardServiceError) {
    const status = DASHBOARD_SERVICE_STATUS[err.code] ?? 500
    return jsonError(err.code, err.message, status)
  }

  if (err instanceof DefectServiceError) {
    const status = DEFECT_SERVICE_STATUS[err.code] ?? 500
    return jsonError(err.code, err.message, status)
  }

  if (err instanceof ProjectCloneError) {
    const status = PROJECT_CLONE_STATUS[err.code] ?? 500
    return jsonError(err.code, err.message, status)
  }

  if (err instanceof AdminRoleServiceError) {
    const status = ADMIN_ROLE_SERVICE_STATUS[err.code] ?? 500
    return jsonError(err.code, err.message, status)
  }

  if (err instanceof OrganisationServiceError) {
    const status = ORGANISATION_SERVICE_STATUS[err.code] ?? 500
    return jsonError(err.code, err.message, status)
  }

  if (err instanceof AdminApiKeyServiceError) {
    const status = ADMIN_API_KEY_SERVICE_STATUS[err.code] ?? 500
    return jsonError(err.code, err.message, status)
  }

  if (err instanceof AdminMailSettingsServiceError) {
    const status = ADMIN_MAIL_SETTINGS_STATUS[err.code] ?? 500
    return jsonError(err.code, err.message, status)
  }

  if (err instanceof EmailTemplateOverridesServiceError) {
    const status = EMAIL_TEMPLATE_OVERRIDES_STATUS[err.code] ?? 500
    return jsonError(err.code, err.message, status)
  }

  if (err instanceof AutomationSettingsError) {
    const status = AUTOMATION_SETTINGS_STATUS[err.code] ?? 500
    return jsonError(err.code, err.message, status)
  }

  if (err instanceof AdminJiraIntegrationError) {
    const status = ADMIN_JIRA_INTEGRATION_STATUS[err.code] ?? 500
    return jsonError(err.code, err.message, status)
  }

  if (err instanceof ReplyServiceError) {
    return jsonError(err.code, err.message, 403)
  }

  if (err instanceof ScheduledRunServiceError) {
    const status = SCHEDULED_RUN_SERVICE_STATUS[err.code] ?? 500
    return jsonError(err.code, err.message, status)
  }

  if (err instanceof SavedFilterServiceError) {
    const status = SAVED_FILTER_SERVICE_STATUS[err.code] ?? 500
    return jsonError(err.code, err.message, status)
  }

  if (err instanceof DashboardLayoutServiceError) {
    const status = DASHBOARD_LAYOUT_SERVICE_STATUS[err.code] ?? 500
    return jsonError(err.code, err.message, status)
  }

  if (err instanceof DashboardPresetServiceError) {
    const status = DASHBOARD_PRESET_SERVICE_STATUS[err.code] ?? 500
    return jsonError(err.code, err.message, status)
  }

  if (err instanceof AttachmentServiceError) {
    const status = ATTACHMENT_SERVICE_STATUS[err.code] ?? 500
    return jsonError(err.code, err.message, status)
  }

  if (err instanceof UserAvatarServiceError) {
    const status = USER_AVATAR_SERVICE_STATUS[err.code] ?? 500
    return jsonError(err.code, err.message, status)
  }

  if (err instanceof ReportShareServiceError) {
    const status = REPORT_SHARE_SERVICE_STATUS[err.code] ?? 500
    return jsonError(err.code, err.message, status)
  }

  if (err instanceof SavedReportServiceError) {
    const status = SAVED_REPORT_SERVICE_STATUS[err.code] ?? 500
    return jsonError(err.code, err.message, status)
  }

  if (err instanceof ReportServiceError) {
    const status = REPORT_SERVICE_STATUS[err.code] ?? 500
    return jsonError(err.code, err.message, status)
  }

  if (err instanceof EmailServiceError) {
    const status = EMAIL_SERVICE_STATUS[err.code] ?? 500
    return jsonError(err.code, err.message, status)
  }

  if (err instanceof CustomFieldServiceError) {
    const status = CUSTOM_FIELD_SERVICE_STATUS[err.code] ?? 500
    return jsonError(err.code, err.message, status, err.details)
  }

  if (err instanceof WorkspaceResetError) {
    const status = WORKSPACE_RESET_STATUS[err.code] ?? 500
    return jsonError(err.code, err.message, status, err.details)
  }

  if (err instanceof ImportSessionServiceError) {
    const status = IMPORT_SESSION_STATUS[err.code] ?? 500
    return jsonError(err.code, err.message, status)
  }

  if (err instanceof RecycleBinServiceError) {
    const status = RECYCLE_BIN_SERVICE_STATUS[err.code] ?? 500
    return jsonError(err.code, err.message, status)
  }

  if (err instanceof BulkJobServiceError) {
    const status = BULK_JOB_SERVICE_STATUS[err.code] ?? 500
    return jsonError(err.code, err.message, status)
  }

  if (err instanceof ImportReportServiceError) {
    const status = IMPORT_REPORT_SERVICE_STATUS[err.code] ?? 500
    return jsonError(err.code, err.message, status)
  }

  if (err instanceof NotificationServiceError) {
    const status = NOTIFICATION_SERVICE_STATUS[err.code] ?? 500
    return jsonError(err.code, err.message, status)
  }

  if (err instanceof SupportServiceError) {
    const status = SUPPORT_SERVICE_STATUS[err.code] ?? 500
    return jsonError(err.code, err.message, status, err.details)
  }

  // Fix (Phase 2): assertMinProjectRole() (reused directly by several services,
  // e.g. ProjectService.assignProjectRole, TestCaseService) throws this plain
  // error class, which previously had no branch here and fell through to a
  // misleading 500 INTERNAL_ERROR instead of a 403.
  if (err instanceof RoleAboveActorError) {
    return jsonError(err.code, err.message, 403)
  }

  // WI-88: BUILT_IN_ROLE_LOCKED and OWN_ROLE_PERMISSION_REMOVAL from the role routes.
  if (err instanceof RoleEditRefusedError) {
    return jsonError(err.code, err.message, 403)
  }

  // WI-91: delete a failed import; a refusal for other activity names the actors.
  if (err instanceof ProjectImportDeleteError) {
    return jsonError(err.code, err.message, PROJECT_IMPORT_DELETE_STATUS[err.code] ?? 500, err.details)
  }

  if (err instanceof ProjectDeleteServiceError) {
    return jsonError(err.code, err.message, PROJECT_DELETE_STATUS[err.code] ?? 500)
  }

  if (err instanceof ProjectArchiveError) {
    return jsonError(err.code, err.message, PROJECT_ARCHIVE_STATUS[err.code] ?? 500)
  }

  if (err instanceof TestinyError) {
    if (err.code === 'TESTINY_DISABLED') return jsonError('NOT_FOUND', 'Not found.', 404)
    return jsonError(err.code, err.message, TESTINY_STATUS[err.code] ?? 500)
  }

  // F1/FU-1: a plan its job is still building (409, beside RUN_BUILDING).
  if (err instanceof PlanBuildingError) {
    return jsonError(err.code, err.message, 409)
  }

  // BUG-227: work a background job is still doing is off limits (testlane-shared.mdc §1).
  if (err instanceof JobInProgressError) {
    return jsonError(err.code, err.message, 409)
  }

  // WI-98: an API token on a route that needs a browser session (tokens can't manage tokens).
  if (err instanceof SessionRequiredError) {
    return jsonError(err.code, err.message, 403)
  }

  // WI-188: an API key used beyond its access level or project limit.
  if (err instanceof TokenScopeError) {
    return jsonError(err.code, err.message, 403)
  }

  if (err instanceof InsufficientPermissionsError) {
    return jsonError('INSUFFICIENT_PERMISSIONS', err.message, 403)
  }

  // WI-90: a bad import-only value (unknown author, bad date, bad external reference).
  if (err instanceof ImportFieldError) {
    return jsonError(err.code, err.message, 400)
  }

  if (err instanceof AccessibleProjectsError) {
    return jsonError('INSUFFICIENT_PERMISSIONS', err.message, 403)
  }

  if (err instanceof Error && err.message === 'UNAUTHORIZED') {
    return jsonError(
      'UNAUTHORIZED',
      'No active session',
      401,
    )
  }

  if (isPoolExhaustionError(err)) {
    return jsonError('TESTLANE_BUSY', 'Testlane is busy — please retry in a moment', 503)
  }

  // Unmapped: the detail goes to the server log only, never the response (BUG-183).
  // The stack names the route module; errorId ties a user's report to the log line. It is the response's
  // request ID too (N-WI-22), so `details.errorId` equals `error.requestId` and the `X-Request-Id` header.
  const errorId = newRequestId()
  console.error('[testlane] unhandled route error', {
    errorId,
    name: err instanceof Error ? err.name : typeof err,
    message: err instanceof Error ? err.message : String(err),
    stack: err instanceof Error ? err.stack : undefined,
  })
  return jsonError(
    'INTERNAL_ERROR',
    'Something went wrong. Try again, or report it with the time it happened.',
    500,
    { errorId },
    errorId,
  )
}

function isPoolExhaustionError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false
  const rec = err as { code?: unknown; errno?: unknown; message?: unknown }
  const code = typeof rec.code === 'string' ? rec.code : ''
  const message =
    typeof rec.message === 'string'
      ? rec.message
      : err instanceof Error
        ? err.message
        : ''
  return (
    code === 'ER_CON_COUNT_ERROR' ||
    code === 'PROTOCOL_ENQUEUE_HANDSHAKE_TWICE' ||
    rec.errno === 1040 ||
    rec.errno === 1203 ||
    /queue limit reached/i.test(message)
  )
}
