/**
 * WI-209: the hand-kept half of the public v1 API's OpenAPI spec (`docs/product/openapi-v1.yaml`, written by
 * `pnpm api:openapi`). Per operation: its summary and description, the query parameters the reference documents, the
 * request example, each success status with its `data` schema and example, and the error statuses. Request bodies and
 * query parameter schemas come from the Zod schemas in `build-spec.ts`; nothing here is copied from them.
 *
 * Everything is taken from `docs/product/api-reference-v1.md` (its real calls, ids shortened to `01J…`) and the
 * services' return types. Objects stay open (no `additionalProperties: false`): v1 changes only by adding fields, and
 * callers ignore fields they don't know. A `required` list names only fields the reference shows in every answer.
 */

export type JsonSchema = { [key: string]: unknown }

/** v1's 22 operations, `METHOD path` with the path as the spec writes it. `build-spec.ts` refuses a list that differs from `public-api-routes.json`. */
export const OPERATION_KEYS = [
  'GET /me',
  'GET /projects',
  'GET /projects/{projectId}/folders',
  'GET /projects/{projectId}/milestones',
  'GET /projects/{projectId}/cases',
  'GET /runs',
  'POST /runs',
  'GET /runs/{runId}',
  'PATCH /runs/{runId}',
  'GET /runs/{runId}/cases',
  'POST /runs/{runId}/cases',
  'POST /runs/{runId}/cases/{runCaseId}/result',
  'GET /runs/{runId}/cases/{runCaseId}/comments',
  'GET /runs/{runId}/cases/{runCaseId}/attempts',
  'POST /runs/{runId}/cases/{runCaseId}/comments',
  'POST /runs/{runId}/import/results',
  'POST /runs/{runId}/cases/{runCaseId}/defects',
  'POST /projects/{projectId}/attachments/uploads',
  'POST /projects/{projectId}/attachments',
  'POST /projects/{projectId}/automation/results',
  'POST /projects/{projectId}/automation/runs/complete',
  'GET /bulk-jobs/{jobId}',
] as const

export type OperationKey = (typeof OPERATION_KEYS)[number]

export type SuccessStatus = '200' | '201' | '202'
export type ErrorStatus = '400' | '401' | '403' | '404' | '409' | '411' | '413' | '429' | '500' | '503'

export interface SuccessDoc {
  description: string
  /** The `data` member's schema; the generator wraps it in `{ data: … }`. */
  data: JsonSchema
  example?: unknown
}

export interface OperationDoc {
  operationId: string
  tag: string
  summary: string
  description: string
  /** The query parameters the reference documents, in its order, each with its note. Schemas come from the route's Zod query schema. */
  query?: Readonly<Record<string, string>>
  requestExample?: unknown
  success: Partial<Record<SuccessStatus, SuccessDoc>>
  errors: readonly ErrorStatus[]
}

// --- schema helpers ----------------------------------------------------------------------------------------------

const str: JsonSchema = { type: 'string' }
const nstr: JsonSchema = { type: ['string', 'null'] }
const int: JsonSchema = { type: 'integer' }
const nint: JsonSchema = { type: ['integer', 'null'] }
const nnum: JsonSchema = { type: ['number', 'null'] }
const bool: JsonSchema = { type: 'boolean' }
const nbool: JsonSchema = { type: ['boolean', 'null'] }
const date: JsonSchema = { type: 'string', format: 'date-time' }
const ndate: JsonSchema = { type: ['string', 'null'], format: 'date-time' }

function obj(properties: Record<string, JsonSchema>, required: readonly string[] = [], extra: JsonSchema = {}): JsonSchema {
  return { type: 'object', properties, ...(required.length > 0 ? { required: [...required] } : {}), ...extra }
}
function nullable(schema: JsonSchema): JsonSchema {
  return { anyOf: [schema, { type: 'null' }] }
}
function arr(items: JsonSchema): JsonSchema {
  return { type: 'array', items }
}
function oneOfValues(values: readonly string[], description?: string): JsonSchema {
  return { type: 'string', enum: [...values], ...(description ? { description } : {}) }
}
function ref(name: string): JsonSchema {
  return { $ref: `#/components/schemas/${name}` }
}

const RESULT_STATUS = ['not_run', 'pass', 'fail', 'blocked', 'skip'] as const
const RUN_STATUS = ['active', 'sealed', 'archived'] as const
const PRIORITY = ['critical', 'high', 'medium', 'low'] as const
const CASE_TYPE = ['functional', 'smoke', 'regression', 'integration', 'security'] as const

const runStatus = oneOfValues(RUN_STATUS, '`sealed` is closed.')
const resultStatus = oneOfValues(RESULT_STATUS)
const nextOffset = nullable(obj({ offset: int }, ['offset']))

// --- shared components -------------------------------------------------------------------------------------------

/** `components.schemas`: the shapes more than one operation answers with. */
export const SHARED_SCHEMAS: Record<string, JsonSchema> = {
  ApiErrorBody: obj(
    {
      error: obj(
        {
          code: { type: 'string', description: 'A code you can rely on, for example `VALIDATION_ERROR`.' },
          message: { type: 'string', description: 'A message you can show or log.' },
          details: {
            description:
              'With validation errors, `fieldErrors` names each wrong field (some endpoints add `issues`, a list of `{ path, message }`). A 500 carries `errorId`, the same value as `requestId`.',
          },
          requestId: {
            type: 'string',
            description: 'Identifies this failed request (12 hex characters), also sent as the `X-Request-Id` header. Quote it when you report the problem.',
          },
        },
        ['code', 'message'],
      ),
    },
    ['error'],
  ),
  CaseCounts: obj(
    { total: int, passed: int, failed: int, blocked: int, skipped: int, notRun: int },
    ['total', 'passed', 'failed', 'blocked', 'skipped', 'notRun'],
  ),
  Job: obj(
    {
      jobId: { type: 'string', description: 'Poll it with `GET /bulk-jobs/{jobId}`.' },
      status: oneOfValues(['queued', 'running']),
      caseCount: int,
    },
    ['jobId', 'status', 'caseCount'],
  ),
  RunCaseComment: obj(
    {
      id: str,
      testRunCaseId: str,
      authorId: nstr,
      authorName: nstr,
      authorIsActive: nbool,
      content: str,
      createdAt: date,
      updatedAt: date,
      isDeleted: bool,
      externalSource: nstr,
      externalId: nstr,
    },
    ['id', 'testRunCaseId', 'authorId', 'authorName', 'authorIsActive', 'content', 'createdAt', 'updatedAt', 'isDeleted', 'externalSource', 'externalId'],
  ),
  Attachment: obj(
    {
      id: str,
      projectId: nstr,
      entityType: oneOfValues(['test_case', 'defect', 'test_run_case', 'run_execution_comment', 'run_step_result']),
      entityId: str,
      filename: str,
      contentType: str,
      sizeBytes: int,
      uploadedBy: nstr,
      uploadedAt: date,
      externalSource: nstr,
      externalId: nstr,
    },
    ['id', 'projectId', 'entityType', 'entityId', 'filename', 'contentType', 'sizeBytes', 'uploadedBy', 'uploadedAt', 'externalSource', 'externalId'],
  ),
}

/** `components.responses`: one per error status, every one the shared `ApiErrorBody`. */
export const ERROR_RESPONSES: Record<ErrorStatus, { name: string; description: string; example: unknown }> = {
  '400': {
    name: 'BadRequest',
    description:
      '`VALIDATION_ERROR` (a missing or wrong field or parameter; `details` says which), `INVALID_JSON` (the body is not valid JSON), or a code particular to the endpoint (its description lists them).',
    example: {
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Request validation failed',
        details: { formErrors: [], fieldErrors: { name: ['String must contain at least 1 character(s)'] } },
      },
    },
  },
  '401': {
    name: 'Unauthorized',
    description: '`UNAUTHORIZED`: no key, an unknown, revoked or expired key, or the key\'s user is deactivated. A key in a URL or a cookie is ignored.',
    example: { error: { code: 'UNAUTHORIZED', message: 'No active session' } },
  },
  '403': {
    name: 'Forbidden',
    description:
      '`INSUFFICIENT_PERMISSIONS`: the key\'s user lacks the permission, or can\'t reach the project. `TOKEN_SCOPE`: beyond the key\'s access level or project limit ("This API key is read only.", "This API key can only upload runs and results.", "This API key can only close a run, not change it otherwise.", "This API key can only attach files to run results." or "This API key is limited to some projects and can\'t use this endpoint."); don\'t retry, use a key with the right access.',
    example: { error: { code: 'TOKEN_SCOPE', message: 'This API key is read only.' } },
  },
  '404': {
    name: 'NotFound',
    description: 'Not there, or not in this project: `PROJECT_NOT_FOUND`, `RUN_NOT_FOUND`, `CASE_NOT_FOUND`, `MILESTONE_NOT_FOUND`, `PLAN_NOT_FOUND`, `JOB_NOT_FOUND` and the codes the endpoint lists.',
    example: { error: { code: 'RUN_NOT_FOUND', message: 'Test run not found: 01J…' } },
  },
  '409': {
    name: 'Conflict',
    description:
      '`RUN_NOT_EXECUTABLE` (the run is closed or archived), `RUN_BUILDING` (still being built in the background), `RUN_IN_RECYCLE_BIN`, `JOB_IN_PROGRESS` (a background job is already working on it), `RUN_BUSY` (another report is being written into the same run; try again) and the codes the endpoint lists.',
    example: {
      error: {
        code: 'RUN_NOT_EXECUTABLE',
        message: "Cannot update results on run with status 'sealed'. Only active runs accept result changes.",
      },
    },
  },
  '411': {
    name: 'LengthRequired',
    description: '`LENGTH_REQUIRED`: a `multipart/form-data` upload must send `Content-Length`.',
    example: { error: { code: 'LENGTH_REQUIRED', message: 'A multipart upload must send Content-Length.' } },
  },
  '413': {
    name: 'PayloadTooLarge',
    description: '`PAYLOAD_TOO_LARGE` (the body is over 20 MB) or `FILE_TOO_LARGE` (an attachment is over its limit).',
    example: { error: { code: 'PAYLOAD_TOO_LARGE', message: 'The request body is over 20 MB.' } },
  },
  '429': {
    name: 'RateLimited',
    description:
      '`RATE_LIMITED`: too many calls (1,200 a minute per key, 600 of them writes; 3,000 a minute per network address). Wait for `Retry-After`, then retry.',
    example: { error: { code: 'RATE_LIMITED', message: 'Too many requests for this API key. Try again in 58 seconds.' } },
  },
  '500': {
    name: 'InternalError',
    description: '`INTERNAL_ERROR`: Testlane failed; quote `requestId` (the same as `details.errorId`).',
    example: {
      error: { code: 'INTERNAL_ERROR', message: 'Something went wrong. Try again, or report it with the time it happened.', details: { errorId: '3f9c2a1b04d7' }, requestId: '3f9c2a1b04d7' },
    },
  },
  '503': {
    name: 'ServiceUnavailable',
    description: '`TESTLANE_BUSY`: Testlane is overloaded for a moment; retry after a few seconds, backing off.',
    example: { error: { code: 'TESTLANE_BUSY', message: 'Testlane is busy — please retry in a moment' } },
  },
}

// --- per-operation shapes ----------------------------------------------------------------------------------------

const project = obj(
  {
    id: str,
    slug: { type: 'string', description: 'The project key shown in Testlane is the slug in capitals.' },
    name: str,
    description: nstr,
    status: { type: 'string', description: '`active` or `archived` (a project being built or deleted shows `building` or `deleting`).' },
    settings: { type: ['object', 'null'], additionalProperties: { type: 'string' } },
    externalSource: nstr,
    externalId: nstr,
    createdByImport: bool,
  },
  ['id', 'slug', 'name', 'description', 'status', 'settings', 'externalSource', 'externalId', 'createdByImport'],
)

const folder = obj(
  {
    id: str,
    projectId: str,
    parentId: nstr,
    name: str,
    description: nstr,
    position: int,
    externalSource: nstr,
    externalId: nstr,
    caseCount: int,
  },
  ['id', 'projectId', 'parentId', 'name', 'description', 'position', 'externalSource', 'externalId', 'caseCount'],
)

const milestoneRuns = obj(
  {
    total: int,
    manual: int,
    automated: { type: 'integer', description: 'Runs posted by the automation ingest.' },
  },
  ['total', 'manual', 'automated'],
  { description: 'Runs linked to the milestone; recycled runs left out, archived ones counted.' },
)

const milestone = obj(
  {
    id: str,
    projectId: str,
    ref: { type: 'string', description: 'The milestone ID people see (`MS-14`), unique in the project.' },
    title: str,
    description: nstr,
    startAt: { type: ['string', 'null'], format: 'date-time', description: 'Start date-time (UTC).' },
    dueAt: { type: ['string', 'null'], format: 'date-time', description: 'Due date-time (UTC).' },
    dueDate: { type: ['string', 'null'], format: 'date', description: 'The UTC date of `dueAt`.' },
    status: oneOfValues(['active', 'closed'], 'Derived: `closed` once the milestone is closed.'),
    closedAt: ndate,
    closedBy: nstr,
    closedByName: nstr,
    createdBy: nstr,
    createdByName: nstr,
    createdAt: date,
    updatedAt: date,
    externalSource: nstr,
    externalId: nstr,
    runs: milestoneRuns,
    runCount: { type: 'integer', description: 'Same as `runs.total`.' },
  },
  [
    'id', 'projectId', 'ref', 'title', 'description', 'startAt', 'dueAt', 'dueDate', 'status', 'closedAt', 'closedBy',
    'closedByName', 'createdBy', 'createdByName', 'createdAt', 'updatedAt', 'externalSource', 'externalId', 'runs',
    'runCount',
  ],
)

const testCase = obj(
  {
    id: str,
    caseRef: { type: 'string', description: 'The key people see in Testlane (`TC-1`); the CI report endpoint finds cases by it.' },
    projectId: str,
    folderId: nstr,
    title: str,
    priority: oneOfValues(PRIORITY),
    type: oneOfValues(CASE_TYPE),
    lastResult: resultStatus,
    lastExecutedAt: ndate,
    externalSource: nstr,
    externalId: nstr,
    automationStatus: oneOfValues(['manual', 'automated', 'semi_automated']),
    tags: arr(str),
    preconditions: nstr,
    description: nstr,
    template: oneOfValues(['steps', 'text']),
    stepsText: nstr,
    expectedResultText: nstr,
    steps: arr(obj({ id: str, position: int, action: str, expectedResult: nstr })),
    assignedTo: nstr,
    assignedToName: nstr,
    isArchived: bool,
    createdBy: nstr,
    createdByName: nstr,
    createdAt: date,
    updatedAt: date,
  },
  ['id', 'caseRef', 'title'],
)

const runListItem = obj(
  {
    id: str,
    runRef: str,
    title: str,
    description: nstr,
    status: runStatus,
    environment: nstr,
    testPlanId: nstr,
    milestoneId: nstr,
    parentRunId: nstr,
    dueDate: ndate,
    createdBy: nstr,
    createdByName: nstr,
    createdAt: date,
    updatedAt: date,
    externalSource: nstr,
    externalId: nstr,
    isAutomated: bool,
    automationSource: nstr,
    caseCounts: ref('CaseCounts'),
  },
  ['id', 'runRef', 'title', 'status', 'environment', 'milestoneId', 'createdBy', 'createdByName', 'createdAt', 'externalSource', 'externalId', 'isAutomated', 'caseCounts'],
)

const createdRun = obj(
  {
    id: str,
    runRef: str,
    title: str,
    status: runStatus,
    caseCount: int,
    stepCount: int,
    environment: nstr,
    createdAt: date,
    testPlanId: nstr,
    projectId: str,
    parentRunId: nstr,
    externalSource: nstr,
    externalId: nstr,
  },
  ['id', 'runRef', 'title', 'status', 'caseCount', 'stepCount', 'environment', 'createdAt', 'testPlanId', 'projectId', 'parentRunId', 'externalSource', 'externalId'],
)

const runStep = obj({ stepSnapshotId: str, originalStepId: nstr, position: int, status: resultStatus })

const runDetail = obj(
  {
    id: str,
    runRef: str,
    title: str,
    status: runStatus,
    environment: nstr,
    createdBy: nstr,
    createdByName: nstr,
    createdAt: date,
    testPlanId: nstr,
    milestoneId: nstr,
    projectId: str,
    externalSource: nstr,
    externalId: nstr,
    isAutomated: bool,
    automationSource: nstr,
    caseCounts: ref('CaseCounts'),
    testRunCases: arr(
      obj(
        {
          testRunCaseId: { type: 'string', description: 'Needed to record a result.' },
          originalTestCaseId: str,
          caseRef: str,
          title: str,
          priority: oneOfValues(PRIORITY),
          type: oneOfValues(CASE_TYPE),
          status: resultStatus,
          comment: nstr,
          executedBy: nstr,
          executedByName: nstr,
          executedAt: ndate,
          durationMs: nint,
          attemptCount: int,
          position: int,
          steps: arr(runStep),
        },
        ['testRunCaseId', 'originalTestCaseId', 'caseRef'],
      ),
    ),
  },
  ['id', 'runRef', 'title', 'status', 'environment', 'createdByName', 'milestoneId', 'projectId', 'isAutomated', 'caseCounts', 'testRunCases'],
)

const updatedRun = obj(
  {
    id: str,
    runRef: str,
    projectId: str,
    status: runStatus,
    title: str,
    description: nstr,
    dueDate: ndate,
    sealedAt: ndate,
    sealedBy: nstr,
    milestoneId: nstr,
  },
  ['id', 'runRef', 'projectId', 'status', 'title', 'description', 'dueDate', 'sealedAt', 'sealedBy', 'milestoneId'],
)

const runDefect = obj(
  {
    id: str,
    testRunCaseId: str,
    caseRef: nstr,
    defectId: nstr,
    defectRef: str,
    defectUrl: nstr,
    title: nstr,
    status: nstr,
    issueType: nstr,
  },
  ['id', 'defectRef'],
)

const membership = obj(
  {
    testRunCaseId: { type: 'string', description: 'Needed to record a result.' },
    testCaseId: str,
    caseRef: str,
    title: str,
    folderId: nstr,
    folderName: nstr,
    priority: oneOfValues(PRIORITY),
    type: oneOfValues(CASE_TYPE),
    status: resultStatus,
    comment: nstr,
    assignedTo: nstr,
    assignedToName: nstr,
    executedBy: nstr,
    executedByName: nstr,
    executedAt: ndate,
    durationMs: nint,
    attemptCount: int,
    updatedAt: date,
    position: int,
    defects: arr(runDefect),
  },
  ['testRunCaseId', 'caseRef', 'title', 'status'],
)

const attempt = obj(
  {
    attemptNo: int,
    status: oneOfValues(['pass', 'fail', 'blocked', 'skip']),
    durationMs: nnum,
    comment: nstr,
    steps: arr(
      obj(
        { title: str, status: { type: ['string', 'null'], enum: ['pass', 'fail', 'skip', 'blocked', null] }, durationMs: nnum, error: nstr },
        ['title', 'status', 'durationMs', 'error'],
      ),
    ),
    executedAt: date,
    executedBy: nullable(obj({ id: str, name: str }, ['id', 'name'])),
    postId: { type: 'string', description: 'Shared by the tries of one post.' },
  },
  ['attemptNo', 'status', 'durationMs', 'comment', 'steps', 'executedAt', 'executedBy', 'postId'],
)

const defectLink = obj(
  {
    id: str,
    testRunCaseId: str,
    defectRef: str,
    defectId: nstr,
    defectUrl: nstr,
    linkedBy: nstr,
    linkedAt: date,
    unlinkedAt: ndate,
    unlinkedBy: nstr,
  },
  ['id', 'testRunCaseId', 'defectRef', 'defectId', 'defectUrl', 'linkedBy', 'linkedAt', 'unlinkedAt', 'unlinkedBy'],
)

const upload = {
  anyOf: [
    obj(
      {
        uploadId: str,
        url: { type: 'string', description: '`PUT` the file\'s bytes here, with exactly `headers` and no API key.' },
        method: { type: 'string', const: 'PUT' },
        headers: { type: 'object', additionalProperties: { type: 'string' } },
      },
      ['uploadId', 'url', 'method', 'headers'],
    ),
    obj(
      {
        uploadId: str,
        multipart: obj(
          {
            s3UploadId: { type: 'string', description: 'Send it back in step 3.' },
            partSize: int,
            parts: arr(obj({ partNumber: int, url: str }, ['partNumber', 'url'])),
          },
          ['s3UploadId', 'partSize', 'parts'],
        ),
      },
      ['uploadId', 'multipart'],
    ),
  ],
  description: 'Files over 32 MB get `multipart` instead of `url`: one link per part.',
} satisfies JsonSchema

const reportRun = obj(
  {
    id: str,
    runRef: str,
    title: str,
    created: bool,
    completed: bool,
    milestoneIgnored: {
      type: 'boolean',
      description: '`run.milestoneId` was sent but not used: the post joined a run (it keeps its own milestone), or the milestone is closed.',
    },
    milestoneClosed: {
      type: 'boolean',
      description: '`run.milestoneId` names a closed milestone, so the new run has no milestone. The results are kept.',
    },
  },
  ['id', 'runRef', 'title', 'created'],
)
const reportResults = obj(
  { pass: int, fail: int, blocked: int, skip: int, notRun: int },
  ['pass', 'fail', 'blocked', 'skip', 'notRun'],
)

const report = obj(
  {
    run: reportRun,
    source: str,
    format: oneOfValues(['junit', 'playwright', 'json']),
    tests: obj({ total: int, duplicates: int, unnamed: int }, ['total', 'duplicates', 'unnamed']),
    cases: obj({ created: int, existing: int }, ['created', 'existing']),
    results: { ...reportResults, description: 'The results written by status, plus `notRun`: Playwright tests that never started.' },
    written: arr(obj({ index: int, testRunCaseId: str, caseRef: str }, ['index', 'testRunCaseId', 'caseRef'])),
    notRun: {
      ...arr(obj({ index: int, classname: str, name: str, testRunCaseId: str, reason: str }, ['index', 'testRunCaseId', 'reason'])),
      description: 'Only when at least one Playwright test never started.',
    },
    errors: arr(obj({ index: int, test: str, code: str, message: str }, ['index', 'code', 'message'])),
    attachments: { type: 'array', description: 'Only when the results declared files: where to upload each one.' },
  },
  ['run', 'cases', 'results', 'written', 'errors'],
)

const bulkJob = obj(
  {
    id: str,
    jobType: { type: 'string', description: 'For example `run_create`, `bulk_add_to_run` or `automation_ingest`.' },
    status: oneOfValues(['queued', 'running', 'succeeded', 'failed']),
    ready: bool,
    resultEntityId: { type: ['string', 'null'], description: 'The run, once the job has made it.' },
    lastError: nstr,
    progressPayload: { type: ['object', 'null'] },
    startedAt: ndate,
    finishedAt: ndate,
    createdAt: date,
  },
  ['id', 'jobType', 'status', 'ready', 'resultEntityId', 'lastError', 'progressPayload'],
)

// --- reference examples ------------------------------------------------------------------------------------------

const ID = '01J…'

const exampleComment = {
  id: ID,
  testRunCaseId: ID,
  authorId: ID,
  authorName: 'Service User',
  authorIsActive: true,
  content: 'Gateway timed out after 30 s; see the attached video.',
  createdAt: '2026-11-12T23:53:53.000Z',
  updatedAt: '2026-11-12T23:53:53.000Z',
  isDeleted: false,
  externalSource: null,
  externalId: null,
}

const exampleCounts = { total: 3, passed: 0, failed: 0, blocked: 0, skipped: 0, notRun: 3 }

const exampleAttachment = {
  id: ID,
  projectId: ID,
  entityType: 'test_run_case',
  entityId: ID,
  filename: 'checkout.mp4',
  contentType: 'video/mp4',
  sizeBytes: 40,
  uploadedBy: ID,
  uploadedAt: '2026-11-12T23:53:53.000Z',
  externalSource: null,
  externalId: null,
}

// --- the 22 operations -------------------------------------------------------------------------------------------

const READ = ['401', '403', '429', '500', '503'] as const

export const OPERATIONS: Record<OperationKey, OperationDoc> = {
  'GET /me': {
    operationId: 'getMe',
    tag: 'Keys',
    summary: 'Check a key',
    description:
      'Who the key acts as, its organisation, and the key\'s own access and projects (`apiKey.projectIds` is `null` for a key that reaches all its user\'s projects). Access: any. Needs: nothing.',
    success: {
      '200': {
        description: 'The key\'s user and the key.',
        data: obj(
          {
            id: str,
            name: str,
            email: str,
            role: { type: 'string', description: 'The organisation role\'s name.' },
            roleLevel: int,
            roleDefinitionId: str,
            orgId: str,
            canImport: { type: 'boolean', description: 'Holds the import permission (organisation administrators).' },
            hasPassword: bool,
            homeOrgId: str,
            isSuperAdmin: bool,
            org: nullable(obj({ id: str, slug: str, name: str }, ['id', 'slug', 'name'])),
            canCreateApiTokens: bool,
            canSetOrgWideFieldSettings: bool,
            avatarUrl: nstr,
            avatarUploadsEnabled: bool,
            pdfRowCap: { type: 'integer', description: 'The organisation\'s PDF export row limit: the most rows one list PDF (Audit Trail, Users) holds.' },
            apiKey: obj(
              {
                access: oneOfValues(['write', 'read', 'results'], '`write` is Full, `read` is Read only, `results` is Run results.'),
                projectIds: { type: ['array', 'null'], items: { type: 'string' }, description: '`null` when the key reaches all its user\'s projects.' },
              },
              ['access', 'projectIds'],
            ),
          },
          ['id', 'name', 'email', 'role', 'roleLevel', 'roleDefinitionId', 'orgId', 'canImport', 'hasPassword', 'homeOrgId', 'isSuperAdmin', 'org', 'canCreateApiTokens'],
        ),
        example: {
          id: ID,
          name: 'Service User',
          email: 'ci@example.com',
          role: 'Viewer',
          roleLevel: 6,
          roleDefinitionId: ID,
          orgId: ID,
          canImport: false,
          hasPassword: true,
          homeOrgId: ID,
          isSuperAdmin: false,
          org: { id: ID, slug: 'testlane-dev', name: 'Testlane Development Organisation' },
          canCreateApiTokens: false,
          apiKey: { access: 'results', projectIds: [ID] },
        },
      },
    },
    errors: ['401', '429', '500', '503'],
  },

  'GET /projects': {
    operationId: 'listProjects',
    tag: 'Projects',
    summary: 'List projects',
    description: 'The projects the key reaches. Not paged. Access: any. Needs: nothing.',
    query: {
      permission: 'Only active projects where the key\'s user holds this permission, for example `testRuns.create`.',
      externalSource: 'Both or neither: the project with that external id.',
      externalId: 'Both or neither: the project with that external id.',
    },
    success: {
      '200': {
        description: 'The projects.',
        data: obj({ projects: arr(project) }, ['projects']),
        example: {
          projects: [
            {
              id: ID,
              slug: 'api-demo',
              name: 'API Demo',
              description: null,
              status: 'active',
              settings: null,
              externalSource: null,
              externalId: null,
              createdByImport: false,
            },
          ],
        },
      },
    },
    errors: ['400', ...READ],
  },

  'GET /projects/{projectId}/folders': {
    operationId: 'listFolders',
    tag: 'Projects',
    summary: 'List folders',
    description: 'A project\'s folders, for creating a run from a folder. Not paged. Access: any. Needs: View test cases.',
    query: {
      externalSource: 'Both or neither: the folder with that external id.',
      externalId: 'Both or neither: the folder with that external id.',
    },
    success: {
      '200': {
        description: 'The folders, with the number of cases in no folder and in all.',
        data: obj({ folders: arr(folder), unfiledCount: int, totalCount: int }, ['folders', 'unfiledCount', 'totalCount']),
        example: {
          folders: [
            {
              id: ID,
              projectId: ID,
              parentId: null,
              name: 'Checkout',
              description: null,
              position: 0,
              externalSource: null,
              externalId: null,
              caseCount: 3,
            },
          ],
          unfiledCount: 0,
          totalCount: 3,
        },
      },
    },
    errors: ['400', ...READ.slice(0, 2), '404', ...READ.slice(2)],
  },

  'GET /projects/{projectId}/milestones': {
    operationId: 'listMilestones',
    tag: 'Projects',
    summary: 'List milestones',
    description:
      'A project\'s milestones, for linking a run. Not paged. With no `sort`, dated ones come first by due date, then by title. `counts` covers the whole project, whatever the filters. Access: any. Needs: View test runs.',
    query: {
      status: '`open` (not closed) or `closed`; all when left out.',
      q: 'Part of the title or the ID (`MS-14`), any case.',
      sort: 'Order; empty values last in both directions.',
      order: 'With `sort`; `asc` when left out.',
      externalSource: 'Both or neither: the milestone with that external id.',
      externalId: 'Both or neither: the milestone with that external id.',
    },
    success: {
      '200': {
        description: 'The milestones.',
        data: obj(
          {
            milestones: arr(milestone),
            counts: obj({ all: int, open: int, closed: int }, ['all', 'open', 'closed'], {
              description: 'The project\'s milestones by status, ignoring `status` and `q`.',
            }),
          },
          ['milestones', 'counts'],
        ),
        example: {
          milestones: [
            {
              id: ID,
              projectId: ID,
              ref: 'MS-14',
              title: 'Release 4.2',
              description: null,
              startAt: '2026-12-01T09:00:00.000Z',
              dueAt: '2026-12-31T17:00:00.000Z',
              dueDate: '2026-12-31',
              status: 'active',
              closedAt: null,
              closedBy: null,
              closedByName: null,
              createdBy: ID,
              createdByName: 'Service User',
              createdAt: '2026-11-12T23:53:48.000Z',
              updatedAt: '2026-11-12T23:53:48.000Z',
              externalSource: null,
              externalId: null,
              runs: { total: 3, manual: 2, automated: 1 },
              runCount: 3,
            },
          ],
          counts: { all: 1, open: 1, closed: 0 },
        },
      },
    },
    errors: ['400', ...READ.slice(0, 2), '404', ...READ.slice(2)],
  },

  'GET /projects/{projectId}/cases': {
    operationId: 'listCases',
    tag: 'Projects',
    summary: 'Find cases',
    description:
      'A project\'s test cases: by folder, keyword or external id. Paged by `offset`: while `hasMore` is true, send the same request with `next`\'s parameters added. Each case has more fields than the required ones (steps, description, owner, dates). Access: any. Needs: View test cases.',
    query: {
      folderId: 'One folder\'s cases. `__unfiled__` is the cases in no folder, which the app calls No folder.',
      keyword: 'Matches the title and text.',
      externalSource: 'Both or neither: the case with that external id; other filters are ignored and the answer isn\'t paged.',
      externalId: 'Both or neither: the case with that external id; other filters are ignored and the answer isn\'t paged.',
      statusChip: 'By last result.',
      includeArchived: 'Archived cases too.',
      sortBy: 'Order.',
      sortDir: 'Order.',
      limit: '1-500; 100 when left out.',
      offset: 'From `next.offset`.',
    },
    success: {
      '200': {
        description: 'One page of cases.',
        data: obj({ cases: arr(testCase), hasMore: bool, next: nextOffset, total: int }, ['cases', 'hasMore', 'next', 'total']),
        example: {
          cases: [
            {
              id: ID,
              caseRef: 'TC-1',
              projectId: ID,
              folderId: ID,
              title: 'Pay by card',
              priority: 'medium',
              type: 'functional',
              lastResult: 'not_run',
              lastExecutedAt: null,
              externalSource: null,
              externalId: null,
              automationStatus: 'manual',
              tags: [],
            },
            { id: ID, caseRef: 'TC-2', title: 'Pay by invoice' },
          ],
          hasMore: true,
          next: { offset: 2 },
          total: 3,
        },
      },
    },
    errors: ['400', ...READ.slice(0, 2), '404', ...READ.slice(2)],
  },

  'GET /runs': {
    operationId: 'listRuns',
    tag: 'Runs',
    summary: 'List runs',
    description:
      'A project\'s runs, newest first. Paged by cursor: while `hasMore` is true, send the same request with `next`\'s `before` and `beforeId` added. Each run also carries its cases and recent events. Access: any. Needs: View test runs. A project the key can\'t reach is 403 `INSUFFICIENT_PERMISSIONS`.',
    query: {
      projectId: 'The project.',
      status: '`sealed` is closed.',
      title: 'Only runs with exactly this title.',
      externalSource: 'Both or neither: the run with that external id.',
      externalId: 'Both or neither: the run with that external id.',
      limit: '1-100; 20 when left out.',
      before: 'From `next`.',
      beforeId: 'From `next`.',
    },
    success: {
      '200': {
        description: 'One page of runs.',
        data: obj(
          { runs: arr(runListItem), hasMore: bool, next: nullable(obj({ before: date, beforeId: str }, ['before', 'beforeId'])) },
          ['runs', 'hasMore', 'next'],
        ),
        example: {
          runs: [
            {
              id: ID,
              runRef: 'RUN-0001',
              title: 'Nightly 2026-11-12',
              status: 'active',
              environment: 'staging',
              milestoneId: ID,
              createdBy: ID,
              createdByName: 'Service User',
              createdAt: '2026-11-12T23:53:53.000Z',
              externalSource: null,
              externalId: null,
              isAutomated: false,
              caseCounts: exampleCounts,
            },
          ],
          hasMore: false,
          next: null,
        },
      },
    },
    errors: ['400', ...READ],
  },

  'POST /runs': {
    operationId: 'createRun',
    tag: 'Runs',
    summary: 'Create a run',
    description:
      'A new run from case ids (`caseIds`), a folder (`folderId`) or a plan (`testPlanId`): send one of the three. `externalSource` and `externalId` go together and need the import permission; a repeat returns the first run (200). A run of 1,000 cases or more is built in the background: 202 with a job to poll. The other import-only fields (`authorId`, `createdAt`, `updatedAt`) and `parentRunId`, `duplicateOf` and `rerun` are for imports and the app. Access: Full or Run results. Needs: Create test runs. Particular errors: 400 `PLAN_EMPTY` (no cases, folder or plan), 400 `CASES_UNAVAILABLE`, 404 `MILESTONE_NOT_FOUND`, 404 `PLAN_NOT_FOUND`, 409 `MILESTONE_CLOSED` (the milestone is closed).',
    requestExample: { projectId: ID, name: 'Nightly 2026-11-12', environment: 'staging', caseIds: [ID, ID], milestoneId: ID },
    success: {
      '201': {
        description: 'The new run.',
        data: createdRun,
        example: {
          id: ID,
          runRef: 'RUN-0001',
          title: 'Nightly 2026-11-12',
          status: 'active',
          caseCount: 2,
          stepCount: 0,
          environment: 'staging',
          createdAt: '2026-11-12T23:53:53.098Z',
          testPlanId: null,
          projectId: ID,
          parentRunId: null,
          externalSource: null,
          externalId: null,
        },
      },
      '200': { description: 'A repeat with the same external id: the first run.', data: createdRun },
      '202': { description: 'A run of 1,000 cases or more, built by a background job.', data: ref('Job') },
    },
    errors: ['400', '401', '403', '404', '409', '429', '500', '503'],
  },

  'GET /runs/{runId}': {
    operationId: 'getRun',
    tag: 'Runs',
    summary: 'Get one run',
    description:
      'One run with every case in it. For a large run, page through `GET /runs/{runId}/cases` instead. Access: any. Needs: View test runs. A run in another project is 404 `RUN_NOT_FOUND`.',
    query: { projectId: 'The run\'s project.' },
    success: {
      '200': {
        description: 'The run.',
        data: runDetail,
        example: {
          id: ID,
          runRef: 'RUN-0001',
          title: 'Nightly 2026-11-12',
          status: 'active',
          environment: 'staging',
          createdByName: 'Service User',
          milestoneId: ID,
          projectId: ID,
          isAutomated: false,
          caseCounts: exampleCounts,
          testRunCases: [{ testRunCaseId: ID, originalTestCaseId: ID, caseRef: 'TC-1' }],
        },
      },
    },
    errors: ['400', ...READ.slice(0, 2), '404', ...READ.slice(2)],
  },

  'PATCH /runs/{runId}': {
    operationId: 'updateRun',
    tag: 'Runs',
    summary: 'Close a run',
    description:
      'Closes a run (`status: "sealed"`; results can\'t change after), renames it or links a milestone. Access: Full, or Run results to close only (`status: "sealed"` and nothing else, and not an archived run: on an archived run that is Unarchive). `sealedAt`, `sealedBy` and `updatedAt` are import-only, and only with `status: "sealed"`. Needs: Edit test runs. Particular errors: 409 `RUN_BUILDING`, 409 `RUN_IN_RECYCLE_BIN`, 403 `RUN_REOPEN_FORBIDDEN` (the project doesn\'t allow reopening runs), 404 `MILESTONE_NOT_FOUND`, 409 `MILESTONE_CLOSED` (reopening a run whose milestone is closed, or moving a run out of or into a closed milestone).',
    requestExample: { projectId: ID, status: 'sealed' },
    success: {
      '200': {
        description: 'The run as it is now.',
        data: updatedRun,
        example: {
          id: ID,
          runRef: 'RUN-0001',
          projectId: ID,
          status: 'sealed',
          title: 'Nightly 2026-11-12',
          description: null,
          dueDate: null,
          sealedAt: '2026-11-12T23:53:53.306Z',
          sealedBy: ID,
          milestoneId: ID,
        },
      },
    },
    errors: ['400', '401', '403', '404', '409', '429', '500', '503'],
  },

  'GET /runs/{runId}/cases': {
    operationId: 'listRunCases',
    tag: 'Runs',
    summary: 'List a run\'s cases',
    description:
      'The run\'s cases with each one\'s `testRunCaseId` (needed to record a result) and current result. Paged by `offset`: while `hasMore` is true, send the same request with `next`\'s parameters added. Access: any. Needs: View test runs.',
    query: {
      projectId: 'The run\'s project.',
      result: '`not_run`, `pass`, `fail`, `blocked`, `skip`, or a comma-separated list of them.',
      q: 'Search titles.',
      limit: '1-250; 250 when left out.',
      offset: 'From `next.offset`.',
    },
    success: {
      '200': {
        description: 'One page of the run\'s cases.',
        data: obj(
          {
            memberships: arr(membership),
            total: int,
            hasMore: bool,
            next: nextOffset,
            folderCounts: { type: 'object', additionalProperties: { type: 'integer' }, description: 'Cases per folder id.' },
            unfiledCount: int,
          },
          ['memberships', 'total', 'hasMore', 'next', 'folderCounts', 'unfiledCount'],
        ),
        example: {
          memberships: [
            {
              testRunCaseId: ID,
              testCaseId: ID,
              caseRef: 'TC-1',
              title: 'Pay by card',
              folderName: 'Checkout',
              status: 'not_run',
              comment: null,
              executedBy: null,
              executedAt: null,
              durationMs: null,
              defects: [],
            },
            { testRunCaseId: ID, caseRef: 'TC-2', title: 'Pay by invoice', status: 'not_run' },
          ],
          total: 3,
          hasMore: true,
          next: { offset: 2 },
          folderCounts: { [ID]: 3 },
          unfiledCount: 0,
        },
      },
    },
    errors: ['400', ...READ.slice(0, 2), '404', ...READ.slice(2)],
  },

  'POST /runs/{runId}/cases': {
    operationId: 'addRunCases',
    tag: 'Runs',
    summary: 'Add cases to a run',
    description:
      'Adds cases to an active run: send `caseIds`, or `scope` (`"project"` or `{ "folderId": id }`); `selection` is the app\'s. Cases already in the run are skipped. Adding 1,000 cases or more answers 202 with a job. Access: Full or Run results. Needs: Create test runs. Particular errors: 409 `RUN_NOT_EXECUTABLE` (the run is closed), 409 `RUN_BUILDING`, 409 `JOB_IN_PROGRESS`, 404 `RUN_NOT_FOUND`.',
    requestExample: { projectId: ID, caseIds: [ID] },
    success: {
      '200': {
        description: 'What was added.',
        data: obj(
          {
            addedCount: int,
            stepCount: int,
            alreadyPresentCount: int,
            skippedMissingRequired: obj({ count: int, refs: arr(str) }, ['count', 'refs']),
            skippedUnavailable: int,
          },
          ['addedCount', 'stepCount', 'alreadyPresentCount', 'skippedMissingRequired', 'skippedUnavailable'],
        ),
        example: { addedCount: 1, stepCount: 0, alreadyPresentCount: 0, skippedMissingRequired: { count: 0, refs: [] }, skippedUnavailable: 0 },
      },
      '202': { description: '1,000 cases or more, added by a background job.', data: ref('Job') },
    },
    errors: ['400', '401', '403', '404', '409', '429', '500', '503'],
  },

  'POST /runs/{runId}/cases/{runCaseId}/result': {
    operationId: 'recordResult',
    tag: 'Results',
    summary: 'Record one result',
    description:
      'Records or clears one case\'s result, as the key\'s user, now. `not_run` clears it. Send only `comment` (no `status`) to change the note alone: the result, who recorded it, when, and an automated result\'s duration stay as they were. `executedAt` and `executedBy` are import-only and go together. Access: Full or Run results. Needs: Execute test runs. Particular errors: 409 `RUN_NOT_EXECUTABLE` (the run is closed), 404 `CASE_NOT_FOUND`, 403 `RESULT_EDIT_FORBIDDEN` (the project doesn\'t allow changing a recorded result).',
    requestExample: { status: 'fail', comment: 'Card declined: expected 200, got 502' },
    success: {
      '200': {
        description: 'The result.',
        data: obj(
          {
            testRunCaseId: str,
            testRunId: str,
            projectId: str,
            status: resultStatus,
            comment: nstr,
            executedBy: nstr,
            executedAt: ndate,
            updatedAt: date,
          },
          ['testRunCaseId', 'testRunId', 'projectId', 'status', 'comment', 'executedBy', 'executedAt', 'updatedAt'],
        ),
        example: {
          testRunCaseId: ID,
          testRunId: ID,
          projectId: ID,
          status: 'fail',
          comment: 'Card declined: expected 200, got 502',
          executedBy: ID,
          executedAt: '2026-11-12T23:53:53.191Z',
          updatedAt: '2026-11-12T23:53:53.191Z',
        },
      },
    },
    errors: ['400', '401', '403', '404', '409', '429', '500', '503'],
  },

  'GET /runs/{runId}/cases/{runCaseId}/comments': {
    operationId: 'listResultComments',
    tag: 'Results',
    summary: 'Read a result\'s comments',
    description: 'A result\'s comments, oldest first. Not paged. Access: any. Needs: View test runs. Particular errors: 404 `RUN_NOT_FOUND`, 404 `CASE_NOT_FOUND`.',
    success: {
      '200': {
        description: 'The comments.',
        data: obj({ comments: arr(ref('RunCaseComment')) }, ['comments']),
        example: { comments: [exampleComment] },
      },
    },
    errors: [...READ.slice(0, 2), '404', ...READ.slice(2)],
  },

  'GET /runs/{runId}/cases/{runCaseId}/attempts': {
    operationId: 'listResultAttempts',
    tag: 'Results',
    summary: 'Read a result\'s attempts',
    description:
      'Every try a CI post recorded for a result, newest first: a retried test\'s earlier tries, then each later post\'s. The newest try sets the result when it is posted; a person can set the result afterwards, which adds no attempt. At most 100 a page; pass `before` from `next` for older ones. Access: any. Needs: View test runs. Particular errors: 404 `RUN_NOT_FOUND`, 404 `MEMBERSHIP_NOT_FOUND`.',
    query: {
      projectId: 'The run\'s project.',
      before: 'An attempt number, from `next.before`.',
    },
    success: {
      '200': {
        description: 'One page of tries.',
        data: obj({ attempts: arr(attempt), next: nullable(obj({ before: int }, ['before'])) }, ['attempts', 'next']),
        example: {
          attempts: [
            {
              attemptNo: 2,
              status: 'pass',
              durationMs: 1200,
              comment: null,
              steps: [],
              executedAt: '2026-11-13T03:58:27.000Z',
              executedBy: { id: ID, name: 'CI Pipeline' },
              postId: ID,
            },
            {
              attemptNo: 1,
              status: 'fail',
              durationMs: null,
              comment: 'boom',
              steps: [
                { title: 'open', status: 'pass', durationMs: null, error: null },
                { title: 'click', status: 'fail', durationMs: null, error: null },
              ],
              executedAt: '2026-11-13T03:58:27.000Z',
              executedBy: { id: ID, name: 'CI Pipeline' },
              postId: ID,
            },
          ],
          next: null,
        },
      },
    },
    errors: ['400', ...READ.slice(0, 2), '404', ...READ.slice(2)],
  },

  'POST /runs/{runId}/cases/{runCaseId}/comments': {
    operationId: 'addResultComment',
    tag: 'Results',
    summary: 'Add a comment to a result',
    description:
      'Adds a comment to a result, for example a stack trace. `externalSource` and `externalId` go together and need the import permission; a repeat returns the first comment (200). `createdAt` and `authorId` are import-only. Access: Full or Run results. Needs: Execute test runs. Particular errors: 409 `RUN_NOT_EXECUTABLE`, 409 `RUN_BUILDING`, 404 `CASE_NOT_FOUND`.',
    requestExample: { content: 'Gateway timed out after 30 s; see the attached video.' },
    success: {
      '201': { description: 'The new comment.', data: ref('RunCaseComment'), example: exampleComment },
      '200': { description: 'A repeat with the same external id: the first comment.', data: ref('RunCaseComment') },
    },
    errors: ['400', '401', '403', '404', '409', '429', '500', '503'],
  },

  'POST /runs/{runId}/import/results': {
    operationId: 'importResults',
    tag: 'Results',
    summary: 'Record many results',
    description:
      'Records up to 500 results in one call, with who ran each and when. One outcome per item: an item onto a result already recorded answers `RESULT_EDIT_FORBIDDEN` when the project\'s Allow editing test results policy doesn\'t let you change it; that item writes nothing and the others go on. Access: Full or Run results. Needs: the import permission (organisation administrators only) and Execute test runs; without it, post a test report instead (`POST /projects/{projectId}/automation/results`). Particular errors: 403 `INSUFFICIENT_PERMISSIONS` (no import permission), 409 `RUN_NOT_EXECUTABLE`, 404 `RUN_NOT_FOUND`, 413 `PAYLOAD_TOO_LARGE`.',
    requestExample: {
      items: [{ testRunCaseId: ID, status: 'pass', executedAt: '2026-11-12T21:05:00Z', executedBy: ID, comment: 'Recorded by the nightly job' }],
    },
    success: {
      '200': {
        description: 'The counts and one outcome per item.',
        data: obj(
          {
            total: int,
            created: int,
            updated: int,
            existing: int,
            errors: int,
            items: arr(
              obj(
                { index: int, status: oneOfValues(['created', 'updated', 'existing', 'error']), id: str, code: str, message: str },
                ['index', 'status'],
              ),
            ),
          },
          ['total', 'created', 'updated', 'existing', 'errors', 'items'],
        ),
        example: { total: 1, created: 0, updated: 1, existing: 0, errors: 0, items: [{ index: 0, status: 'updated', id: ID }] },
      },
    },
    errors: ['400', '401', '403', '404', '409', '413', '429', '500', '503'],
  },

  'POST /runs/{runId}/cases/{runCaseId}/defects': {
    operationId: 'linkDefect',
    tag: 'Results',
    summary: 'Link a Jira issue to a result',
    description:
      'Links an issue, by its key (`defectRef`, for example `PAY-311`) with an optional link, to a result. Every call adds a link (201); sending it twice makes two. `defectId` is the app\'s. Access: Full or Run results. Needs: Edit defects. Particular errors: 404 `RUN_NOT_FOUND`, 404 `CASE_NOT_FOUND`, 409 `RUN_BUILDING`.',
    requestExample: { projectId: ID, defectRef: 'PAY-311', defectUrl: 'https://example.atlassian.net/browse/PAY-311' },
    success: {
      '201': {
        description: 'The new link.',
        data: defectLink,
        example: {
          id: ID,
          testRunCaseId: ID,
          defectRef: 'PAY-311',
          defectId: null,
          defectUrl: 'https://example.atlassian.net/browse/PAY-311',
          linkedBy: ID,
          linkedAt: '2026-11-12T23:53:53.000Z',
          unlinkedAt: null,
          unlinkedBy: null,
        },
      },
    },
    errors: ['400', '401', '403', '404', '409', '429', '500', '503'],
  },

  'POST /projects/{projectId}/attachments/uploads': {
    operationId: 'requestAttachmentUpload',
    tag: 'Attachments',
    summary: 'Attach a file: ask for an upload',
    description:
      'Step 1 of 3: Testlane answers with a link to upload the file to. Step 2: `PUT` the file\'s bytes to `url`, with exactly the `headers` given and no API key; the link works for a limited time (15 minutes by default), for that size and type only. Files over 32 MB get `multipart` instead: `PUT` each part (`partSize` bytes, the last the rest) to its link with no headers, and keep each answer\'s `ETag`. Step 3: `POST /projects/{projectId}/attachments`. A Run results key attaches only to results (`test_run_case`, `run_step_result`); `test_case` and `defect` need a Full key. With an external id the project already has: 200 with that attachment. Access: Full or Run results. Needs: Upload attachments. Particular errors: 413 `FILE_TOO_LARGE`, 409 `RUN_NOT_EXECUTABLE` (the run is closed).',
    requestExample: { entityType: 'test_run_case', entityId: ID, filename: 'checkout.mp4', contentType: 'video/mp4', sizeBytes: 40 },
    success: {
      '201': {
        description: 'Where to upload the file.',
        data: upload,
        example: { uploadId: ID, url: 'https://…', method: 'PUT', headers: { 'Content-Type': 'video/mp4' } },
      },
      '200': {
        description: 'An external id the project already has: its attachment, and nothing to upload.',
        data: obj({ existing: { type: 'boolean', const: true }, attachment: ref('Attachment') }, ['existing', 'attachment']),
      },
    },
    errors: ['400', '401', '403', '404', '409', '413', '429', '500', '503'],
  },

  'POST /projects/{projectId}/attachments': {
    operationId: 'createAttachment',
    tag: 'Attachments',
    summary: 'Attach a file: complete the upload',
    description:
      'Step 3 of 3: makes the uploaded file an attachment. JSON: the fields from step 1 and `upload.uploadId` (for a multipart upload also `upload.s3UploadId` and every part with its `ETag`; without `s3UploadId` the parts are never joined and the answer is 409 `UPLOAD_NOT_FOUND`). Completing the same upload again answers 200 with the same attachment. Small files can instead be sent whole as `multipart/form-data` (`entityType`, `entityId`, `file`; `filename` and `contentType` default to the file\'s), which must send `Content-Length` (411 without it). The JSON `contentBase64` body is deprecated. A Run results key attaches only to results. Access: Full or Run results. Needs: Upload attachments. Particular errors: 409 `UPLOAD_NOT_FOUND`, 413 `FILE_TOO_LARGE`, 411 `LENGTH_REQUIRED`.',
    requestExample: { entityType: 'test_run_case', entityId: ID, filename: 'checkout.mp4', contentType: 'video/mp4', upload: { uploadId: ID } },
    success: {
      '201': { description: 'The new attachment.', data: ref('Attachment'), example: exampleAttachment },
      '200': { description: 'The upload was already completed, or a repeat with the same external id: the attachment it made.', data: ref('Attachment') },
    },
    errors: ['400', '401', '403', '404', '409', '411', '413', '429', '500', '503'],
  },

  'POST /projects/{projectId}/automation/results': {
    operationId: 'postTestReport',
    tag: 'CI reports',
    summary: 'Post a test report',
    description:
      'One call per test run: Testlane makes (or reuses) a run, finds or creates a case for each test, and records every result. By default each test becomes a case in the project\'s `Automated/<source>` folder, found again by its name on the next report; with `target: "cases"` (JSON) each result names an existing case by its key. Up to 500 tests answer 200 with the run and the counts; 501 to 10,000 answer 202 with a job to poll; more is refused. The body can be up to 20 MB.\n\nThe body goes with `format`: JUnit XML (`application/xml`, the default) or a Playwright JSON report (`application/json`, `format=playwright`) take `source`, `run` and up to 20 `field.<name>=<value>` environment fields in the query (for example `field.env_name=staging`; OpenAPI can\'t describe a parameter name with a prefix, so these aren\'t listed as parameters); `format=json` takes only `format` in the query and everything else in a strict JSON body (an unknown field is a 400 naming it). Access: Full or Run results. Needs: Create test runs, Execute test runs and Create test cases. Particular errors: 400 `INVALID_REPORT` (the report can\'t be read), 400 `EMPTY_REPORT`, 400 `REPORT_TOO_LARGE` (a JUnit report over 10,000 tests), 409 `RUN_BUSY`, 409 `FOLDER_RECYCLED` (the pipeline\'s folder is in the Recycle Bin), 413 `PAYLOAD_TOO_LARGE`.',
    query: {
      format: '`junit` (the default): a JUnit XML body. `playwright`: Playwright\'s JSON report (`--reporter=json`), sent as it is. `json`: Testlane\'s JSON body, with nothing else in the query.',
      source: 'Required unless `format=json`. 1-32 of `a-z`, `0-9`, `-`, `_`: names the pipeline and its folder.',
      run: 'The run\'s title; a run with that title is reused.',
    },
    requestExample: {
      source: 'checkout-ui',
      run: { title: 'Build 1234', key: ['build'] },
      fields: { build: '1234', env_name: 'staging' },
      results: [
        { title: 'pays by card', path: ['CheckoutSpec'], status: 'passed', duration: 1.2 },
        { title: 'applies a discount', path: ['CheckoutSpec'], status: 'failed', error: 'expected 10% off' },
      ],
    },
    success: {
      '200': {
        description: 'Up to 500 tests: the run and the counts. `written` gives each test\'s `testRunCaseId`, for comments and attachments.',
        data: report,
        example: {
          run: { id: ID, runRef: 'RUN-0003', title: 'Build 1234', created: true },
          source: 'checkout-ui',
          format: 'json',
          tests: { total: 2, duplicates: 0, unnamed: 0 },
          cases: { created: 0, existing: 2 },
          results: { pass: 1, fail: 1, blocked: 0, skip: 0, notRun: 0 },
          written: [
            { index: 0, testRunCaseId: ID, caseRef: 'TC-4' },
            { index: 1, testRunCaseId: ID, caseRef: 'TC-5' },
          ],
          errors: [],
        },
      },
      '202': {
        description: '501 to 10,000 tests: a job to poll with `GET /bulk-jobs/{jobId}`.',
        data: obj(
          {
            jobId: str,
            status: { type: 'string', const: 'queued' },
            tests: obj({ total: int, duplicates: int, unnamed: int }, ['total', 'duplicates', 'unnamed']),
          },
          ['jobId', 'status', 'tests'],
        ),
        example: { jobId: ID, status: 'queued', tests: { total: 501, duplicates: 0, unnamed: 0 } },
      },
    },
    errors: ['400', '401', '403', '404', '409', '413', '429', '500', '503'],
  },

  'POST /projects/{projectId}/automation/runs/complete': {
    operationId: 'completeRuns',
    tag: 'CI reports',
    summary: 'Close runs by key',
    description:
      'Closes the runs a pipeline posted to, by their run key (`source` and `key`) or by id (`runIds`, 1-100), once the last shard is in. A run that can\'t be closed lands in `refused` with its code; the others still close. Access: Full or Run results. Needs: the same as posting a report, plus Edit test runs. Particular errors: 413 `PAYLOAD_TOO_LARGE`.',
    requestExample: { source: 'checkout-ui', key: { build: '1234' } },
    success: {
      '200': {
        description: 'What happened to each run.',
        data: obj(
          {
            completed: arr(obj({ id: str, runRef: str, title: str }, ['id', 'runRef', 'title'])),
            alreadyClosed: arr(str),
            notFound: { type: 'array', items: { anyOf: [{ type: 'string' }, { type: 'object' }] }, description: 'A run id, or the key that found no run.' },
            refused: arr(obj({ id: str, code: str, message: str }, ['id', 'code', 'message'])),
          },
          ['completed', 'alreadyClosed', 'notFound', 'refused'],
        ),
        example: { completed: [{ id: ID, runRef: 'RUN-0003', title: 'Build 1234' }], alreadyClosed: [], notFound: [], refused: [] },
      },
    },
    errors: ['400', '401', '403', '404', '409', '413', '429', '500', '503'],
  },

  'GET /bulk-jobs/{jobId}': {
    operationId: 'getBulkJob',
    tag: 'Jobs',
    summary: 'Poll a background job',
    description:
      'The state of a large run create, a large add to a run or a large test report. Poll every few seconds until `status` is `succeeded` or `failed`; `resultEntityId` is the run. Access: any. Needs: the key\'s user started the job (another user\'s job is 404 `JOB_NOT_FOUND`).',
    success: {
      '200': {
        description: 'The job.',
        data: bulkJob,
        example: {
          id: ID,
          jobType: 'automation_ingest',
          status: 'succeeded',
          ready: true,
          resultEntityId: ID,
          lastError: null,
          progressPayload: {
            phase: 'done',
            processed: 501,
            total: 501,
            run: { id: ID, title: 'Big suite', runRef: 'RUN-0004', created: true },
            tests: { total: 501, unnamed: 0, duplicates: 0 },
            cases: { created: 501, existing: 0 },
            results: { fail: 0, pass: 501, skip: 0, blocked: 0, notRun: 0 },
          },
        },
      },
    },
    errors: [...READ.slice(0, 2), '404', ...READ.slice(2)],
  },
}

/** Tags in the order the reference's pages take them. */
export const TAGS: readonly { name: string; description: string }[] = [
  { name: 'Keys', description: 'Who a key acts as and what it may do.' },
  { name: 'Projects', description: 'Projects, folders, milestones and cases.' },
  { name: 'Runs', description: 'Create, read, extend and close test runs.' },
  { name: 'Results', description: 'Record results, comments, attempts and Jira links.' },
  { name: 'Attachments', description: 'Attach files to results.' },
  { name: 'CI reports', description: 'Post a whole test report in one call, and close runs by key.' },
  { name: 'Jobs', description: 'Poll a background job.' },
]
