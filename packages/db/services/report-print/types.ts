/**
 * The PDF report's options and data (WI-160, PDF export that matches Testiny's).
 *
 * The report is a print document, as Testiny's is: HTML with print CSS, saved
 * as PDF through the browser's print dialog. These are the options Testiny's
 * "Create test run report" dialog offers, plus Testlane's audit trail.
 *
 * Keep in step with the client copy, apps/web/src/fresh/data/report-options.ts
 * (the web app can't import this folder), and with `reportOptionsSchema` in
 * apps/web/src/lib/api/schemas.ts.
 */

export type ReportFilterField =
  | 'type'
  | 'priority'
  | 'automationStatus'
  | 'folder'
  | 'testedBy'
  | 'result'
  | 'defectCount'
  | 'commentCount'
  | `customField:${string}`

export interface ReportFilterCondition {
  field: ReportFilterField
  op: 'eq' | 'ne'
  /** Counts as decimal strings; ids for folder, tested by; enum values otherwise. */
  value: string
}

export interface RunReportDetailOptions {
  includePassed: boolean
  resultCommentsAndAttachments: boolean
  resultHistory: boolean
  caseContent: boolean
  folders: boolean
  /** 'type' | 'priority' | 'automationStatus' | 'tags' | 'customField:<id>' */
  additionalFields: string[]
  caseAttachments: boolean
  linkedRequirements: boolean
  linkedDefects: boolean
}

export interface RunReportOptions {
  /** [] = All test results; at most 10 conditions, combined with AND. */
  filter: ReportFilterCondition[]
  runDescription: boolean
  /** At most 5,000 characters. */
  additionalDescription: string | null
  notPassedSummary: boolean
  requirementsSummary: boolean
  defectsSummary: boolean
  casesWithoutRequirements: boolean
  caseDetails: boolean
  details: RunReportDetailOptions
  /** Testlane only. */
  auditTrail: boolean
  linksClickable: boolean
}

/** The plan report: the run report's options plus the plan's own. */
export interface PlanReportOptions extends RunReportOptions {
  planDescription: boolean
}

export const DEFAULT_RUN_REPORT_OPTIONS: RunReportOptions = {
  filter: [],
  runDescription: true,
  additionalDescription: null,
  notPassedSummary: true,
  requirementsSummary: true,
  defectsSummary: true,
  casesWithoutRequirements: true,
  caseDetails: true,
  details: {
    includePassed: true,
    resultCommentsAndAttachments: true,
    resultHistory: false,
    caseContent: false,
    folders: true,
    additionalFields: [],
    caseAttachments: false,
    linkedRequirements: true,
    linkedDefects: true,
  },
  auditTrail: false,
  linksClickable: true,
}

export const DEFAULT_PLAN_REPORT_OPTIONS: PlanReportOptions = {
  ...DEFAULT_RUN_REPORT_OPTIONS,
  planDescription: true,
}

/** Case details a report may list (Planner, 2026-11-12: about 200 printed pages). */
export const REPORT_CASE_CAP = 5000

/** Options as the request sends them: anything missing takes Testiny's default. */
export type PartialRunReportOptions = Partial<Omit<RunReportOptions, 'details'>> & {
  details?: Partial<RunReportDetailOptions>
}

export function resolvePlanReportOptions(
  input: (PartialRunReportOptions & { planDescription?: boolean }) | undefined | null,
): PlanReportOptions {
  return { ...resolveRunReportOptions(input), planDescription: input?.planDescription ?? true }
}

export function resolveRunReportOptions(input: PartialRunReportOptions | undefined | null): RunReportOptions {
  const d = DEFAULT_RUN_REPORT_OPTIONS
  if (!input) return { ...d, details: { ...d.details } }
  return {
    filter: input.filter ?? d.filter,
    runDescription: input.runDescription ?? d.runDescription,
    additionalDescription: input.additionalDescription ?? d.additionalDescription,
    notPassedSummary: input.notPassedSummary ?? d.notPassedSummary,
    requirementsSummary: input.requirementsSummary ?? d.requirementsSummary,
    defectsSummary: input.defectsSummary ?? d.defectsSummary,
    casesWithoutRequirements: input.casesWithoutRequirements ?? d.casesWithoutRequirements,
    caseDetails: input.caseDetails ?? d.caseDetails,
    details: { ...d.details, ...(input.details ?? {}) },
    auditTrail: input.auditTrail ?? d.auditTrail,
    linksClickable: input.linksClickable ?? d.linksClickable,
  }
}

// ── The loaded data the renderer prints (render.ts never touches the database) ──

export type RunCaseStatus = 'pass' | 'fail' | 'blocked' | 'skip' | 'not_run'

export interface StatusCounts {
  total: number
  passed: number
  failed: number
  blocked: number
  skipped: number
  notRun: number
}

export interface ReportDefectLink {
  /** The defect's database id (its Testlane page), when it is a Testlane defect. */
  defectId: string | null
  ref: string
  title: string
  status: string
  /** Jira (external) URL, when the defect has one. */
  externalUrl: string | null
  reporter: string
  linkedAt: Date | null
}

export interface ReportRequirementLink {
  requirementId: string
  ref: string
  title: string
  status: string
  externalUrl: string | null
}

export interface ReportComment {
  text: string
  author: string
  at: Date | null
}

export interface ReportCaseContent {
  template: 'steps' | 'text' | string
  preconditions: string | null
  stepsText: string | null
  expectedResultText: string | null
  steps: { action: string; expectedResult: string | null; result: RunCaseStatus | string }[]
}

export interface ReportHistoryEntry {
  runRef: string
  status: RunCaseStatus | string
  testedBy: string
  testedAt: Date | null
}

export interface ReportCase {
  testRunCaseId: string
  testCaseId: string
  caseRef: string
  title: string
  status: RunCaseStatus | string
  testedBy: string
  testedAt: Date | null
  folderId: string | null
  defects: ReportDefectLink[]
  requirements: ReportRequirementLink[]
  /** Result comments: the run case's result note and its execution comments. */
  comments: ReportComment[]
  /** Result and step attachment file names. */
  resultAttachments: string[]
  content: ReportCaseContent | null
  history: ReportHistoryEntry[]
  /** Additional fields, in the order asked for. */
  fields: { label: string; value: string }[]
  caseAttachments: string[]
}

export interface ReportAuditEvent {
  at: Date
  by: string
  caseRef: string
  from: string
  to: string
  event: string
}

export interface ReportRun {
  id: string
  runRef: string
  title: string
  description: string | null
  status: string
  createdAt: Date
  createdBy: string
  closedAt: Date | null
}

export interface RunReportData {
  orgName: string
  projectName: string
  projectKey: string
  generatedAt: Date
  generatedBy: string
  run: ReportRun
  /** The whole run's counts: the donut is the run's, not the filtered set's (as Testiny's). */
  counts: StatusCounts
  /** The scoped and filtered cases, in run order. */
  cases: ReportCase[]
  /** Folder id → its path, root first. */
  folderPaths: Map<string, string[]>
  audit: ReportAuditEvent[] | null
}

export interface PlanReportData {
  orgName: string
  projectName: string
  projectKey: string
  generatedAt: Date
  generatedBy: string
  plan: {
    id: string
    planRef: string
    title: string
    description: string | null
    createdAt: Date
    createdBy: string
  }
  /** The chosen runs, oldest first, each with its own counts and cases. */
  runs: RunReportData[]
}

export interface RenderContext {
  timeZone: string
  /** The app's address for links, without a trailing slash. */
  baseUrl: string
}
