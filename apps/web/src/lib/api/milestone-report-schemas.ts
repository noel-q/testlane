/**
 * PRJA-4345 (milestone report generation): the request schemas and the error mapping of the
 * /api/projects/[projectId]/milestone-reports routes. Kept apart from `schemas.ts` and `errors.ts`, whose report
 * enums the Reports branches (WI-212 to WI-218) edit. The options are WI-160's `runReportOptionsSchema`, unchanged.
 */

import { z } from 'zod'
import {
  MilestoneReportServiceError,
  MILESTONE_REPORT_ERROR_STATUS,
  type MilestoneReportConfig,
} from '@testlane/db/services/milestone-report'
import { handleRouteError } from './errors'
import { jsonError } from './response'
import { runReportOptionsSchema } from './schemas'

const id26 = z.string().min(1).max(26)

export const milestoneReportConfigSchema = z
  .object({
    milestoneId: id26,
    runIds: z.array(id26).min(1).max(500),
    format: z.enum(['pdf', 'docx', 'xlsx', 'csv', 'html']),
    options: runReportOptionsSchema.omit({ planDescription: true }).optional(),
    timeZone: z.string().max(64).optional(),
  })
  .strict()

export type MilestoneReportConfigBody = z.infer<typeof milestoneReportConfigSchema>

/**
 * The body as the service's config. A filter's `field` is any string here; the service checks it names something in
 * the project (400 INVALID_INPUT otherwise), as the run report's export does.
 */
export function parseMilestoneReportConfig(body: unknown): MilestoneReportConfig {
  return milestoneReportConfigSchema.parse(body) as MilestoneReportConfig
}

export const milestoneReportListQuerySchema = z.object({
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(50).optional(),
})

/** The service's codes with their statuses (403, 404, 409, 410, 422, 503); everything else as every route. */
export function handleMilestoneReportRouteError(err: unknown) {
  if (err instanceof MilestoneReportServiceError) {
    return jsonError(err.code, err.message, MILESTONE_REPORT_ERROR_STATUS[err.code] ?? 500)
  }
  return handleRouteError(err)
}
