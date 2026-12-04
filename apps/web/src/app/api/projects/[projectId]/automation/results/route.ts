import { parseReport, ReportParseError, type ParsedReport, type ReportFormat } from '@testlane/db/automation/formats'
import { parseJsonResults } from '@testlane/db/automation/json'
import { assertCanIngest, ingestReport, type IngestReportInput } from '@testlane/db/services/automation-ingest'
import { enqueueAutomationIngest, isLargeReport } from '@testlane/db/services/automation-ingest-job'
import { scheduleBulkJobDrain } from '@/lib/api/kick-bulk-jobs'
import { resolveSessionActor } from '@/lib/api/session'
import { readTextWithLimit } from '@/lib/api/read-json-limited'
import { handleAutomationRouteError } from '@/lib/api/errors'
import {
  automationJsonBodySchema,
  isJsonAutomationQuery,
  normaliseAutomationJsonBody,
  parseAutomationResultsQuery,
} from '@/lib/api/schemas'
import { jsonSuccess } from '@/lib/api/response'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ projectId: string }>
}

/**
 * VF-40 (AUT-01, AUT-02): a CI pipeline posts its test report (the body, as the framework wrote it) and Testlane
 * records an automated run: a case per test in `Automated/<source>`, a result per test. Needs the project
 * permissions to create runs, execute them and create cases. Up to 500 tests answer 200 with the summary; a
 * larger report (to 10,000) answers 202 with a job to poll (`GET /api/bulk-jobs/{jobId}`).
 *
 * WI-158a (A1): `?format=json` takes a JSON body instead (`source`, `target`, `run`, `fields`, `results`), read into
 * the same parsed report, so the rest of the path is shared.
 */
export async function POST(request: Request, context: RouteContext) {
  try {
    const actor = await resolveSessionActor(request)
    const { projectId } = await context.params
    const searchParams = new URL(request.url).searchParams
    const json = isJsonAutomationQuery(searchParams)
    const query = json ? null : parseAutomationResultsQuery(searchParams)
    // D3: the permission checks before the body is read.
    await assertCanIngest(actor.id, projectId)
    const text = await readTextWithLimit(request)
    let input: IngestReportInput
    if (query) {
      input = {
        actorId: actor.id,
        projectId,
        source: query.source,
        runName: query.run,
        // parseReport refuses any other format (UNSUPPORTED_FORMAT).
        format: query.format as ReportFormat,
        target: 'automated',
        runOptions: {},
        fields: query.fields,
        report: parseReport(query.format, text),
      }
    } else {
      const body = normaliseAutomationJsonBody(automationJsonBodySchema.parse(parseJsonBody(text)))
      input = {
        actorId: actor.id,
        projectId,
        source: body.source,
        runName: body.runName,
        format: 'json',
        target: body.target,
        runOptions: body.runOptions,
        fields: body.fields,
        report: parseJsonResults(body.input, new Date()),
      }
    }
    const report: ParsedReport = input.report
    if (isLargeReport(report.tests.length)) {
      const { jobId } = await enqueueAutomationIngest(input)
      scheduleBulkJobDrain()
      return jsonSuccess(
        {
          jobId,
          status: 'queued',
          tests: { total: report.tests.length, duplicates: report.duplicates, unnamed: report.unnamed },
        },
        202,
      )
    }
    return jsonSuccess(await ingestReport(input))
  } catch (err) {
    return handleAutomationRouteError(err)
  }
}

function parseJsonBody(text: string): unknown {
  try {
    return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text)
  } catch (err) {
    if (err instanceof SyntaxError) throw new ReportParseError('INVALID_REPORT', 'The body is not valid JSON.')
    throw err
  }
}
