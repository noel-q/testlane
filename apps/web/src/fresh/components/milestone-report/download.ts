'use client'

import { getMilestoneReport, milestoneReportDownloadUrl } from '@/lib/testlane/milestone-report-client'

export const MILESTONE_REPORT_EXPIRED_MESSAGE = 'This report has expired. Generate it again.'

export type MilestoneReportDownloadOutcome = 'started' | 'expired' | 'not_ready'

/**
 * PRJA-4345: download a milestone report by navigating to Testlane's download route (a 302 to the file), never by
 * fetching the file into memory. The report's view is read first (a small JSON answer) so an expired or unfinished
 * report says so instead of opening the route's 410 or 409 answer.
 */
export async function downloadMilestoneReport(projectId: string, reportId: string): Promise<MilestoneReportDownloadOutcome> {
  const report = await getMilestoneReport(projectId, reportId)
  if (report.expired) return 'expired'
  if (report.status !== 'succeeded') return 'not_ready'
  const link = document.createElement('a')
  link.href = milestoneReportDownloadUrl(projectId, reportId)
  link.download = report.fileName
  link.rel = 'noopener'
  document.body.appendChild(link)
  link.click()
  link.remove()
  return 'started'
}
