import {
  resolvePlanQueries,
  type PlanCaseRecord,
} from '@testlane/db/predicates'
import type { CaseTemplate } from '@testlane/db/case-template'
import type { RolePermissions } from './rbac'
import type { PlanReportOptions, RunReportOptions } from './report-options'

export type { CaseTemplate }

export type ExecStatus = 'Not run' | 'Passed' | 'Failed' | 'Blocked' | 'Skipped'
export type CasePriority = 'Critical' | 'High' | 'Medium' | 'Low'

/** Legacy lowercase status used by dashboard pills */
export type ResultStatus = 'pass' | 'fail' | 'blocked' | 'not_run' | 'skip'
export type Priority = 'critical' | 'high' | 'medium' | 'low'

export interface StepComment {
  id: string
  author: string
  createdAt: string
  body: string
}

export interface CaseStep {
  id: string
  action: string
  expected: string
  comments: StepComment[]
}

export interface CaseComment {
  id: string
  author: string
  createdAt: string
  body: string
}

export type ProjectPolicyValue = 'inherit' | 'unlimited' | 'never' | 'admins_only'
export type ProjectReportLogoValue = 'inherit' | 'override'

export interface ProjectSettings {
  allowReopeningTestRuns: ProjectPolicyValue
  allowReopeningMilestones: ProjectPolicyValue
  allowEditingTestResults: ProjectPolicyValue
  reportLogo: ProjectReportLogoValue
}

export const DEFAULT_PROJECT_SETTINGS: ProjectSettings = {
  allowReopeningTestRuns: 'inherit',
  allowReopeningMilestones: 'inherit',
  allowEditingTestResults: 'inherit',
  reportLogo: 'inherit',
}

export interface Project {
  id: string
  name: string
  key: string
  description?: string
  /** When `'demo'`, project shows seeded dashboard UI and was created from the immutable demo template. */
  seedTemplate?: 'demo'
  /**
   * `'real'` = backed by an actual row in the real DB `projects` table (id is
   * the real ULID, registered via FreshProvider's REGISTER_REAL_PROJECTS on
   * mount from GET /api/projects — see project-client.ts). `'local'`/undefined
   * = a purely client-side/localStorage project with no backend row. Real
   * projects can't be renamed/deleted from this UI (no backend support for
   * that yet) — ProjectSwitcher.tsx hides those actions when this is 'real'.
   */
  source?: 'real' | 'local'
  /**
   * IDs from `adminSettings.customFields` that are active for this project.
   * Server-authoritative for real projects (`custom_field_project_assignments.active`);
   * not persisted in localStorage from schema v31.
   */
  activeCustomFieldIds: string[]
  /** Per-project overrides for org-level policies; omitted fields default to inherit in UI. */
  projectSettings?: ProjectSettings
  createdAt: string
}

export interface Case {
  id: string
  /** Project-scoped human-readable ID, e.g. TC-00001. Assigned on creation. */
  caseKey?: string
  projectId: string
  title: string
  folderId?: string | null
  priority: CasePriority
  type: string
  preconditions?: string
  steps: CaseStep[]
  generalComments: CaseComment[]
  tags?: string[]
  updatedAt: string
  createdAt?: string
  /** WI-94: who created the case, from the server read (null when unknown); fetched, not persisted (PERF-3a). */
  createdBy?: string | null
  createdByName?: string | null
  createdByIsActive?: boolean | null
  /** The owner's display name, for the list, filters and display; the owner itself is `assigneeId`. */
  assignee?: string
  /**
   * WI-72: the owner's user id (the server's `assignedTo`). Owner drop-downs and saves use it, never the
   * name (two members can share a display name). Absent or '' = unassigned.
   */
  assigneeId?: string
  /**
   * WI-135: the server's template. 'steps' = the step rows; 'text' = one Steps block and one Expected
   * result block (`stepsText` / `expectedResultText`) and no steps. Always set by realCaseToLocal;
   * read a missing value as 'steps'.
   */
  template?: CaseTemplate
  stepsText?: string
  expectedResultText?: string
  /** Free-text references (issue links, doc links, etc.). */
  references?: string
  /** One-line summary / description. */
  summary?: string
  /** Values for active custom fields. Key = AdminCustomField.id */
  customFieldValues?: Record<string, string | boolean | string[]>
  /** Linked local requirement entity ids. */
  requirementIds?: string[]
  /** Design-time linked defect entity ids (NEW-17). */
  defectIds?: string[]
  /** v19 — manual sort position (project-wide float; rows sort ascending in
   * Manual order mode). Local-only: the server's position column isn't wired
   * (int, always 0 on create); carried across syncs via
   * mergeLocalOnlyCaseFields. */
  position?: number
  /** v19 — when set, case is hidden from library views (still resolvable in
   * historical runs). Server-authoritative: mapped from `is_archived` on sync;
   * archive/unarchive PATCH the real flag. */
  archivedAt?: string
  /** VF-18 — recycle-bin state, distinct from archivedAt (see recycleCase()/
   * restoreCase() vs. the older bulkUpdateCases 'archive'/'unarchive'). Additive;
   * no schema bump, matching the existing convention for optional server-backed
   * fields (e.g. lastResult). */
  recycledAt?: string
  /** Server automationStatus (CASE-04). Defaults to manual when unset. */
  automationStatus?: 'manual' | 'automated' | 'semi_automated'
  /**
   * Maintained last-execution result from `test_cases.last_result`.
   * Additive; no schema bump — optional until the server page includes it.
   */
  lastResult?: ResultStatus
}

export interface Folder {
  id: string
  projectId: string
  name: string
  parentId?: string | null
  /** Server-authoritative descendant case count. */
  caseCount?: number
}

export type QueryOperator = 'contains' | 'not_contains' | 'equals' | 'not_equals'
export type QueryField = 'title' | 'priority' | 'type' | 'assignee' | 'tags' | 'caseKey'

export interface QueryCondition {
  field: QueryField
  operator: QueryOperator
  value: string
}

export interface TestQuery {
  id: string
  /** Human-readable name for this query group, e.g. "High Priority Cases". */
  title: string
  /** 'condition' = field/operator/value filter; 'folder' = folder-based; 'static' = explicit case list. */
  type: 'condition' | 'folder' | 'static'
  /** For type='condition': all conditions must match (AND logic). */
  conditions?: QueryCondition[]
  /** For type='folder': folder IDs whose cases are included (descendants included). */
  folderIds?: string[]
  /** For type='static': explicit internal Case.id values selected by the user. */
  caseIds?: string[]
}

export interface TestPlan {
  id: string
  /** Project-scoped human-readable key, e.g. TP-00001. */
  planKey: string
  projectId: string
  title: string
  description?: string
  /** Server user id for the plan creator, when known. */
  createdBy?: string | null
  /** WI-106: the creator's name and active flag from the plan read (fetched, not persisted: PERF-3a). */
  createdByName?: string | null
  createdByIsActive?: boolean | null
  createdAt: string
  queries: TestQuery[]
  /**
   * Last case ids the server resolved for this plan (from `test_plan_cases`).
   * Absent on demo-only plans and on a real plan that has not been synced yet.
   * The overview count reads this instead of re-evaluating `queries` in the
   * browser. Not authored data — a cache of the server's answer.
   */
  resolvedCaseIds?: string[]
  /**
   * BUG-216: the server's count of the plan's resolved cases (`caseCount` on every plan the client receives). Plan
   * writes answer with this count and no list, so after an edit it is the only number the client has. Fetched-only,
   * like `createdByName`: plans are not persisted, so no schema version change.
   */
  resolvedCaseCount?: number
  /**
   * BUG-301: a real plan with no stored query whose case ids haven't loaded yet (the list carries counts only);
   * `ensurePlanCaseIds` fills its static group and clears this. While set, nothing may save the plan's queries.
   */
  caseIdsPending?: boolean
  /** VF-18 — first added by the recycle bin; plans had no client-side status
   * concept before this. Undefined means active (the historical default,
   * matching every plan that existed before this field did). */
  status?: 'draft' | 'active' | 'archived'
  /** VF-18 — recycle-bin state. Set when Delete moves the plan to the Recycle Bin. */
  recycledAt?: string
}

export type ScheduleCadence = 'once' | 'daily' | 'weekly' | 'monthly'

/**
 * v17 — a scheduled run definition (close-out Area F). Firing is SIMULATED
 * client-side: due schedules spawn runs when the user presses "Check for due
 * runs" (or on Plans-screen load) — there is no real background job here.
 */
export interface ScheduledRun {
  id: string
  projectId: string
  name: string
  planId: string
  cadence: ScheduleCadence
  /** ISO timestamp of the next simulated fire. */
  nextRunAt: string
  /** The default assignee's display name (display only). */
  defaultAssignee?: string
  /** v41 (WI-72): the default assignee's user id, what the panel offers and saves. Absent = none. */
  defaultAssigneeId?: string
  active: boolean
  createdAt: string
  /** Run ids spawned by this schedule (most recent last). */
  spawnedRunIds: string[]
}

/**
 * v17 — saved filters (close-out Area K). Deliberately a parallel type rather
 * than `TestQuery`/`QueryCondition`: the Test Cases filter panel filters on the
 * derived last-execution status (not a `Case` field, so `QueryField` cannot
 * express it), and the Test Runs filter shape (result/assignee/priority/type +
 * quick tab + search) does not map onto `QueryCondition` at all. Scoped per
 * project. Persistence: MySQL `saved_filters` via SavedFilterService and
 * `/api/projects/:id/saved-filters` (FreshProvider `saveFilter` /
 * `fetchRealSavedFilters`). Wiring is live — not deferred.
 */
export type SavedFilterSurface = 'testcases' | 'testruns'

export interface SavedCaseFilterPayload {
  statusChip: string
  /** First group, kept for older readers. Do not remove. */
  conditions: { field: string; operator: string; value: string }[]
  /** Optional OR-of-AND groups. Absent on filters saved before FLT-01. */
  groups?: { conditions: { field: string; operator: string; value: string }[] }[]
  keyword: string
}

export interface SavedRunFilterPayload {
  quickTab: string
  result: string
  assignee: string
  priority: string
  type: string
  search: string
}

export interface SavedFilter {
  id: string
  projectId: string
  surface: SavedFilterSurface
  name: string
  createdAt: string
  caseFilter?: SavedCaseFilterPayload
  runFilter?: SavedRunFilterPayload
}

export type RequirementStatus = 'Draft' | 'Approved' | 'Implemented' | 'Obsolete'
export type DefectStatus = 'Open' | 'In progress' | 'Resolved' | 'Closed'
export type DefectSeverity = 'critical' | 'high' | 'medium' | 'low'

export interface Requirement {
  id: string
  /** Project-scoped display key, e.g. REQ-00001 */
  requirementKey: string
  projectId: string
  title: string
  description?: string
  status: RequirementStatus
  source: 'Local' | 'Jira'
  externalKey?: string | null
  externalUrl?: string | null
  externalSummary?: string | null
  externalStatus?: string | null
  externalType?: string | null
  externalPriority?: string | null
  externalAssignee?: string | null
  /** BUG-387: when the issue last changed in Jira, live from the last list load; never stored. */
  externalUpdatedAt?: string | null
  /** WI-154: Jira's status category key (`new`, `indeterminate`, `done`); null for rows not loaded from Jira. */
  externalStatusCategory?: string | null
  /** WI-154: Jira's issue type hierarchy level (−1 sub-task, 0 standard, 1+ epic). */
  externalTypeLevel?: number | null
  lastSyncedAt?: string | null
  createdBy?: string | null
  createdAt: string
}

export interface Defect {
  id: string
  /** Project-scoped display key, e.g. DEF-00001 */
  defectKey: string
  projectId: string
  title: string
  description?: string
  severity: DefectSeverity
  status: DefectStatus
  source: 'Local' | 'Jira'
  createdAt: string
  /** Server createdBy user id (DFCT-06). */
  createdBy?: string | null
  /** Optional external tracker key (e.g. Jira PROJ-123). */
  externalKey?: string | null
  /** Optional deep link into the external tracker. */
  externalUrl?: string | null
  externalSummary?: string | null
  externalStatus?: string | null
  externalType?: string | null
  externalPriority?: string | null
  externalAssignee?: string | null
  /** BUG-387: when the issue last changed in Jira, live from the last list load; never stored. */
  externalUpdatedAt?: string | null
  /** WI-154: Jira's status category key (`new`, `indeterminate`, `done`); null for rows not loaded from Jira. */
  externalStatusCategory?: string | null
  /** WI-154: Jira's issue type hierarchy level (−1 sub-task, 0 standard, 1+ epic). */
  externalTypeLevel?: number | null
  lastSyncedAt?: string | null
  /** Design-time linked test case ids (NEW-17). */
  caseIds?: string[]
  /** BUG-243: execution links from the server's defect list (real projects only; not persisted). */
  runLinks?: DefectRunLink[]
}

export interface DefectRunLink {
  runId: string
  runRef: string
  runTitle: string
  testRunCaseId: string
  caseId: string
  caseRef: string
  caseTitle: string
  status: ExecStatus
}

export type ReportScopeType = 'project' | 'plan' | 'run'

/** A saved Reports-page view: control-bar state persisted per project (Area A). */
export interface SavedReport {
  id: string
  projectId: string
  name: string
  /** WI-212: optional plain-text description (at most 1,000 characters); unset when none. */
  description?: string
  scopeType: ReportScopeType
  /** Plan id (scopeType 'plan') or run id (scopeType 'run'). Unset for 'project'. */
  scopeId?: string
  /** Number of most-recent runs (sprint buckets) included in the range. */
  rangeRuns: number
  /** Whether "Compare vs previous sprint" is enabled. */
  compare: boolean
  createdAt: string
  /**
   * N-WI-9: server flags for a real project's saved report. Absent on the browser-only demo project, where a
   * report counts as the user's own, editable and private.
   */
  isShared?: boolean
  isMine?: boolean
  canEdit?: boolean
  /** The creator's name; null once the creator's account is removed. */
  createdByName?: string | null
}

/** 'excel' is no longer offered; kept only for history entries created before WI-28. */
export type ExportFormatChoice = 'pdf' | 'excel' | 'csv'
/** What the prototype actually produces client-side (labelled honestly in the UI). */
export type ExportArtifactKind = 'csv' | 'html'
export type ExportSectionKey =
  | 'summary'
  | 'perCase'
  | 'stepDetail'
  | 'defects'
  | 'requirements'
  | 'auditTrail'

/** WI-160: 'plan' is the test plan report (server-built PDF only; never the browser builder). */
export type ExportEntryPoint = 'run' | 'dashboard' | 'audit' | 'reports' | 'plan'

/**
 * Export history entry (Area B). Only metadata + a regeneration spec are
 * persisted — the generated file lives in an in-memory blob URL and expires
 * on reload (surfaced honestly as "Expired" with a Re-generate action).
 */
export interface ExportArtifact {
  id: string
  projectId: string
  fileName: string
  formatChoice: ExportFormatChoice
  artifactKind: ExportArtifactKind
  scopeLabel: string
  sections: ExportSectionKey[]
  createdAt: string
  sizeBytes: number
  regen: {
    entry: ExportEntryPoint
    runId?: string
    /** Case ids captured for filter/selection scopes at generation time. */
    caseIds?: string[]
    /** WI-160 (schema 39): the PDF report's options, so Re-generate rebuilds the same report. */
    reportOptions?: RunReportOptions | PlanReportOptions
    /** WI-160 (schema 39): the viewer's time zone the PDF's dates printed in. */
    timeZone?: string
    /** WI-160 (schema 39): the plan report's plan and chosen runs. */
    planId?: string
    runIds?: string[]
    /** BUG-580 (schema 44): a Reports export's scope and range, so Re-generate prints the same runs. */
    reportScope?: ExportReportScope
  }
}

/** BUG-580: the Reports screen's scope and range, sent with a Reports export (the server resolves its runs). */
export interface ExportReportScope {
  scopeType: ReportScopeType
  scopeId?: string
  rangeRuns: number
}

export interface CaseExecution {
  status: ExecStatus
  assignee?: string
  stepResults: Record<string, ExecStatus>
  /** Defect entity ids (local demo) or legacy external keys (e.g. DEF-4419). */
  defects?: string[]
  resultNotes?: string
  testedAt?: string
  testedBy?: string
  /** WI-158a: the result's duration in ms when the automation ingest wrote it; not shown yet (WI-158b). */
  durationMs?: number | null
}

export interface ExecutionLogEntry {
  id: string
  caseId: string
  at: string
  by: string
  /** True when the named actor is a deactivated user (SN-15). */
  byInactive?: boolean
  from: ExecStatus
  to: ExecStatus
  event?: 'created'
}

export interface DemoRun {
  id: string
  projectId: string
  /** Project-scoped display id for URLs, e.g. "00001" */
  runKey: string
  name: string
  description?: string
  planId?: string
  planName?: string
  due?: string
  /** Server createdBy user id for the run creator, when known. */
  createdBy?: string | null
  /** Resolved creator display name from the server, when known. */
  createdByName?: string | null
  createdAt: string
  sealed: boolean
  /** When set, run is hidden from the default picker list */
  archivedAt?: string
  /** VF-18 — set only when this run was archived after the recycle bin
   * shipped; see updateRun()'s conditional audit-action comment. */
  recycledAt?: string
  /** v18 — re-run lineage pointer to the source run's id (close-out Area C).
   * Local-only: not persisted server-side; carried across syncs via
   * mergeLocalOnlyRunFields. */
  rerunOf?: string
  caseOrder: string[]
  /** Snapshot display fields from the run (title/key/priority/type). Lets the
   * run case list render without fetching every live case. */
  caseIndex?: Record<string, { caseKey: string; title: string; priority: CasePriority; type: string }>
  executions: Record<string, CaseExecution>
  executionLog?: ExecutionLogEntry[]
  /** Run-level team members (Task 9 extension) — server-backed for real runs, absent for local/demo runs. */
  assignees?: { userId: string; name: string }[]
}

export const DEMO_SCHEMA_VERSION = 45

/** Cap stored versions per case to bound localStorage growth (Area L). */
export const CASE_VERSION_CAP = 50

export interface CaseVersionChange {
  field: string
  from: string
  to: string
}

/**
 * v19 — one entry per saved case edit: a human-readable diff plus a pre-edit
 * snapshot of the editable content fields (never identity fields), so a
 * version can be restored outright. Local-only at prototype fidelity.
 */
export interface CaseVersion {
  id: string
  caseId: string
  /** Server version_no when synced from MySQL; omit for local-only entries. */
  versionNo?: number
  editedAt: string
  editedBy: string
  changes: CaseVersionChange[]
  snapshot: {
    title: string
    summary?: string
    preconditions?: string
    references?: string
    priority: CasePriority
    type: string
    template?: CaseTemplate
    stepsText?: string
    expectedResultText?: string
    assignee?: string
    tags?: string[]
    steps: CaseStep[]
    customFieldValues?: Record<string, string | boolean | string[]>
  }
}

/** Format a per-project run counter as a 5-digit key (00001 … 99999). */
export function formatRunKey(n: number): string {
  return n.toString().padStart(5, '0')
}

/** Format a per-project case counter as a 5-digit key, e.g. TC-00001. */
export function formatCaseKey(n: number): string {
  return `TC-${n.toString().padStart(5, '0')}`
}

/** Format a per-project plan counter as a 5-digit key, e.g. TP-00001. */
export function formatPlanKey(n: number): string {
  return `TP-${n.toString().padStart(5, '0')}`
}

/** Format a per-project requirement counter as a 5-digit key, e.g. REQ-00001. */
export function formatRequirementKey(n: number): string {
  return `REQ-${n.toString().padStart(5, '0')}`
}

/** Format a per-project defect counter as a 5-digit key, e.g. DEF-00001. */
export function formatDefectKey(n: number): string {
  return `DEF-${n.toString().padStart(5, '0')}`
}

/** Strip TP- prefix for use in URL slugs, e.g. TP-00001 → 00001. */
export function planKeyToSlug(planKey: string): string {
  return planKey.replace(/^TP-/i, '')
}

/** Restore TP- prefix from a URL slug, e.g. 00001 → TP-00001. Real-backend
 * plans use the server's `PLAN-<nnn>` ref as their planKey (which passes
 * through planKeyToSlug unchanged) — recognise it here instead of mangling it
 * into `TP-PLAN-<nnn>`. */
export function slugToPlanKey(slug: string): string {
  return /^TP-/i.test(slug) || /^PLAN-/i.test(slug) ? slug : `TP-${slug}`
}

export const DEFAULT_SEED_PROJECT_ID = 'proj-core'
export const DEFAULT_SEED_PROJECT_KEY = 'DP'

/** Prefix for cloned demo projects (DP1, DP2, …). Initial seed uses `DP` exactly. */
export const CLONED_DEMO_KEY_PREFIX = 'DP'

/** @deprecated Pre-v2 shape; used only during migration */
export interface LegacyDemoState {
  module?: string
  folders: Folder[]
  cases: Case[]
  runs: DemoRun[]
  currentRunId?: string
  nextCaseNum?: number
  schemaVersion?: number
  projectsById?: Record<string, Project>
  activeProjectId?: string
  currentRunIdByProject?: Record<string, string>
  nextCaseNumByProject?: Record<string, number>
  nextRunNumByProject?: Record<string, number>
}

export interface AdminApiKey {
  id: string
  name: string
  maskedKey: string
  project: string
  permissions: string
  expiration: string
  createdAt: number
  userId: string
}

export type AdminUserStatus = 'Active' | 'Pending invite' | 'Silent created' | 'Disabled'

export interface AdminUser {
  id: string
  firstName: string
  lastName: string
  /** Display name — kept for backwards compatibility in audit strings. */
  name: string
  email: string
  role: string
  status: AdminUserStatus
  lastLoginAt: number
  /** Project keys, or `__all__` for all projects. */
  projectAccess: string[]
  /** v42 (WI-119): where to fetch the user's profile photo, from `GET /api/users`; absent or null = initials. */
  avatarUrl?: string | null
}

export interface AdminRole {
  id: string
  name: string
  description: string
  userCount: number
  isProjectLevel: boolean
  isBuiltIn: boolean
  permissions: RolePermissions
}

export interface AdminCustomField {
  id: string
  name: string
  type:
    | 'Text'
    | 'Multi-Line Text'
    | 'Number (integer)'
    | 'Number (float)'
    | 'URL'
    | 'Boolean'
    | 'Multi-Select'
    | 'Date'
    | 'Date & Time'
    | 'Duration'
  required: boolean
  enabled: boolean
  inNewProjects: boolean
  /** Which projects may activate this field. `all`: every project the organisation has when saved; new projects only via `inNewProjects`. */
  projectIds: string[] | 'all'
  /** Options for Multi-Select, or Text when rendered as a dropdown. */
  values?: string[]
  /** Text-only: render one configured value in a select instead of free text. */
  asDropdown?: boolean
  /** Project-scoped reads only: whether this assignment is active. */
  active?: boolean
  storedCaseCount?: number
  missingRequiredCaseCount?: number
}

export interface AuditLogEntry {
  id: string
  timestamp: number
  area: 'Data' | 'Settings'
  byUser: string
  operation: 'Create' | 'Update' | 'Delete'
  details: string
}

export interface AdminSettings {
  profile: {
    displayName: string
    language: string
    regionalFormat: string
    theme: 'Light' | 'Dark' | 'System'
  }
  account: {
    firstName: string
    lastName: string
    twoFactorMethods: { method: string; active: boolean }[]
  }
  organization: {
    fullName: string
    allowReopeningTestRuns: string
    allowReopeningMilestones: string
    allowEditingTestResults: string
    oauthEnabled: boolean
  }
  apiKeys: AdminApiKey[]
  users: AdminUser[]
  roles: AdminRole[]
  customFields: AdminCustomField[]
  // WI-158b: Admin › Automation's settings are server data (`GET /api/admin/automation`), not kept here.
  auditLog: AuditLogEntry[]
}

export interface DemoState {
  schemaVersion: number
  projectsById: Record<string, Project>
  activeProjectId: string
  folders: Folder[]
  cases: Case[]
  runs: DemoRun[]
  currentRunIdByProject: Record<string, string>
  nextCaseNumByProject: Record<string, number>
  nextRunNumByProject: Record<string, number>
  adminSettings: AdminSettings
  /** Demo actor for RBAC — persisted in localStorage. */
  currentActorUserId: string
  plansById: Record<string, TestPlan>
  nextPlanNumByProject: Record<string, number>
  requirementsById: Record<string, Requirement>
  defectsById: Record<string, Defect>
  nextRequirementNumByProject: Record<string, number>
  nextDefectNumByProject: Record<string, number>
  /** v15 — saved Reports-page views, keyed by SavedReport.id. */
  savedReportsById: Record<string, SavedReport>
  /** v15 — export history (metadata only; artifacts are session blob URLs). */
  exportsById: Record<string, ExportArtifact>
  /** v16 — dashboard metric-card layout per demo actor (Area J). */
  dashboardLayoutByActor: Record<string, DashboardLayout>
  /** v17 — scheduled runs (simulated client-side firing, Area F). */
  scheduledRunsById: Record<string, ScheduledRun>
  /** v17 — saved filters for the Test Cases / Test Runs surfaces (Area K). */
  savedFiltersById: Record<string, SavedFilter>
  /** v19 — real per-case edit history, keyed by case id (Area L). */
  caseVersionsById: Record<string, CaseVersion[]>
}

export interface DashboardGridItem {
  i: string
  x: number
  y: number
  w: number
  h: number
  minW: number
  minH: number
}

/** v16/v24 — per-actor dashboard customisation and snap-grid positions. */
export interface DashboardLayout {
  order: string[]
  hidden: string[]
  grid: DashboardGridItem[]
}

export interface RunSummary {
  total: number
  passed: number
  failed: number
  blocked: number
  skipped: number
  notRun: number
}

export const EXEC_STATUS_LABEL: Record<ExecStatus, string> = {
  'Not run': 'Not run',
  Passed: 'Passed',
  Failed: 'Failed',
  Blocked: 'Blocked',
  Skipped: 'Skipped',
}

export const EXEC_TO_LEGACY: Record<ExecStatus, ResultStatus> = {
  'Not run': 'not_run',
  Passed: 'pass',
  Failed: 'fail',
  Blocked: 'blocked',
  Skipped: 'skip',
}

export const LEGACY_TO_EXEC: Record<ResultStatus, ExecStatus> = {
  not_run: 'Not run',
  pass: 'Passed',
  fail: 'Failed',
  blocked: 'Blocked',
  skip: 'Skipped',
}

export const PRIORITY_TO_LEGACY: Record<CasePriority, Priority> = {
  Critical: 'critical',
  High: 'high',
  Medium: 'medium',
  Low: 'low',
}

export const LEGACY_TO_PRIORITY: Record<Priority, CasePriority> = {
  critical: 'Critical',
  high: 'High',
  medium: 'Medium',
  low: 'Low',
}

let idCounter = 0

export function newId(prefix: string): string {
  idCounter += 1
  return `${prefix}-${Date.now()}-${idCounter}`
}

export function commentCount(c: Case): number {
  const stepComments = c.steps.reduce((n, s) => n + s.comments.length, 0)
  return stepComments + c.generalComments.length
}

export function runSummary(run: DemoRun): RunSummary {
  const counts: RunSummary = {
    total: run.caseOrder.length,
    passed: 0,
    failed: 0,
    blocked: 0,
    skipped: 0,
    notRun: 0,
  }
  for (const caseId of run.caseOrder) {
    const ex = run.executions[caseId]
    const status = ex?.status ?? 'Not run'
    if (status === 'Passed') counts.passed += 1
    else if (status === 'Failed') counts.failed += 1
    else if (status === 'Blocked') counts.blocked += 1
    else if (status === 'Skipped') counts.skipped += 1
    else counts.notRun += 1
  }
  return counts
}

export function folderDescendantIds(folders: Folder[], folderId: string | null): Set<string | null> {
  const ids = new Set<string | null>([folderId])
  if (folderId === null) return ids
  let changed = true
  while (changed) {
    changed = false
    for (const f of folders) {
      if (f.parentId != null && ids.has(f.parentId) && !ids.has(f.id)) {
        ids.add(f.id)
        changed = true
      }
    }
  }
  return ids
}

export function casesInFolder(cases: Case[], folders: Folder[], folderId: string | null): Case[] {
  if (folderId === '__unfiled__') {
    return cases.filter((c) => c.folderId == null || c.folderId === undefined)
  }
  const allowed = folderDescendantIds(folders, folderId)
  return cases.filter((c) => allowed.has(c.folderId ?? null))
}

function caseToPredicateRecord(c: Case): PlanCaseRecord {
  return {
    id: c.id,
    title: c.title,
    caseKey: c.caseKey ?? c.id,
    priority: c.priority,
    type: c.type,
    assignee: c.assignee ?? '',
    tags: c.tags ?? [],
    folderId: c.folderId ?? null,
  }
}

/**
 * Resolve all case IDs referenced by a plan's query groups.
 * Delegates to the shared predicate module (`@testlane/db/predicates`) with
 * mode: 'plan-parity' and emptyMeans: 'none'. Returns cases in first-seen
 * order, deduplicated.
 */
export function resolvePlanCases(plan: TestPlan, cases: Case[], folders: Folder[]): Case[] {
  const { caseIds } = resolvePlanQueries(
    plan.queries,
    cases.map(caseToPredicateRecord),
    folders.map((f) => ({ id: f.id, parentId: f.parentId ?? null })),
  )
  const byId = new Map(cases.map((c) => [c.id, c]))
  return caseIds.map((id) => byId.get(id)).filter((c): c is Case => c != null)
}

export function folderLabel(folders: Folder[], folderId: string | null | undefined): string {
  if (!folderId) return 'No folder'
  return folders.find((f) => f.id === folderId)?.name ?? 'No folder'
}

export function parseTagsCsv(value: string): string[] {
  return value.split(',').map((part) => part.trim()).filter(Boolean)
}

export const TYPE_PLACEHOLDER_TAGS = [
  'Functional (placeholder)',
  'Integration (placeholder)',
  'Security (placeholder)',
  'Smoke (placeholder)',
] as const

export function stepResultCounts(
  steps: { id: string }[],
  stepResults: Record<string, ExecStatus>,
): { pass: number; fail: number; blocked: number; notrun: number } {
  const counts = { pass: 0, fail: 0, blocked: 0, notrun: 0 }
  for (const step of steps) {
    const sr = stepResults[step.id] ?? 'Not run'
    if (sr === 'Passed') counts.pass += 1
    else if (sr === 'Failed') counts.fail += 1
    else if (sr === 'Blocked') counts.blocked += 1
    else counts.notrun += 1
  }
  return counts
}

export function formatRelativeTime(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime()
  const mins = Math.floor(diff / 60000)
  if (mins < 2) return 'just now'
  if (mins < 60) return `${mins}m ago`
  const hrs = Math.floor(mins / 60)
  if (hrs < 24) return `${hrs}h ago`
  const days = Math.floor(hrs / 24)
  return `${days}d ago`
}

/** Collect unique defect ids linked to a test case across run executions. */
export function defectIdsForCaseFromRuns(runs: DemoRun[], caseId: string): string[] {
  const ids = new Set<string>()
  for (const run of runs) {
    const ex = run.executions[caseId]
    for (const id of ex?.defects ?? []) ids.add(id)
  }
  return [...ids]
}

/** Run keys that link a defect to a case via execution (NEW-17 source labels). */
export function runKeysForCaseDefect(runs: DemoRun[], caseId: string, defectId: string): string[] {
  const keys: string[] = []
  for (const run of runs) {
    const ex = run.executions[caseId]
    if (ex?.defects?.includes(defectId)) keys.push(run.runKey)
  }
  return keys
}
