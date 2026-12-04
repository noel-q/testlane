/**
 * The PDF report's options (WI-160, PDF export that matches Testiny's), for the
 * Create report dialog and the export history.
 *
 * A client copy of packages/db/services/report-print/types.ts (the web app can't
 * import that folder): keep the two in step, and `runReportOptionsSchema` in
 * apps/web/src/lib/api/schemas.ts with them.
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
  filter: ReportFilterCondition[]
  runDescription: boolean
  additionalDescription: string | null
  notPassedSummary: boolean
  requirementsSummary: boolean
  defectsSummary: boolean
  casesWithoutRequirements: boolean
  caseDetails: boolean
  details: RunReportDetailOptions
  auditTrail: boolean
  linksClickable: boolean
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

/** The plan report: the run report's options plus the plan's own. */
export interface PlanReportOptions extends RunReportOptions {
  planDescription: boolean
}

export const MAX_FILTER_CONDITIONS = 10
export const MAX_ADDITIONAL_DESCRIPTION = 5000

/** The viewer's IANA time zone, sent with every PDF request (dates print in it). */
export function viewerTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}
