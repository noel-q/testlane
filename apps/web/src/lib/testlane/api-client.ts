import {
  TESTLANE_CREATE_ACTOR_ID,
  TESTLANE_DEV_ACTOR_ID,
  TESTLANE_PROJECT_ID,
  TESTLANE_TEST_PLAN_ID,
  TESTLANE_USER_HEADER,
} from './config'
import type { ApiErrorBody, ApiSuccessBody } from '@/lib/api/types'
import type {
  CaseResultStatusInput,
  CreateRunResult,
  RunDetail,
  RunListItem,
} from './types'
import { testlaneFetch } from './fetch'

export class TestlaneApiError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    /** The error's request ID (`error.requestId`, also the `X-Request-Id` header; N-WI-22). */
    public readonly requestId?: string,
  ) {
    super(message)
    this.name = 'TestlaneApiError'
  }
}

async function parseResponse<T>(res: Response): Promise<T> {
  const json = (await res.json()) as ApiSuccessBody<T> | ApiErrorBody
  if (!res.ok) {
    const err = 'error' in json ? json.error : { code: 'UNKNOWN', message: res.statusText }
    throw new TestlaneApiError(
      err.code,
      err.message,
      ('requestId' in err ? err.requestId : undefined) ?? res.headers.get('X-Request-Id') ?? undefined,
    )
  }
  return (json as ApiSuccessBody<T>).data
}

function actorHeaders(actorId = TESTLANE_DEV_ACTOR_ID): HeadersInit {
  return {
    [TESTLANE_USER_HEADER]: actorId,
  }
}

export interface CreateRunOptions {
  name?: string
  environment?: string
}

export async function createRun(
  options: CreateRunOptions = {},
): Promise<CreateRunResult> {
  const body: Record<string, string> = {
    projectId: TESTLANE_PROJECT_ID,
    testPlanId: TESTLANE_TEST_PLAN_ID,
  }
  const name = options.name?.trim()
  const environment = options.environment?.trim()
  if (name) body.name = name
  if (environment) body.environment = environment

  return parseResponse<CreateRunResult>(
    await testlaneFetch('/api/runs', {
      method: 'POST',
      headers: {
        ...actorHeaders(TESTLANE_CREATE_ACTOR_ID),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    }),
  )
}

export async function fetchRunList(
  projectId = TESTLANE_PROJECT_ID,
  limit = 20,
): Promise<RunListItem[]> {
  const params = new URLSearchParams({
    projectId,
    limit: String(limit),
  })
  const data = await parseResponse<{ runs: RunListItem[] }>(
    await testlaneFetch(`/api/runs?${params}`, { headers: actorHeaders() }),
  )
  return data.runs
}

export async function fetchRunDetail(
  runId: string,
  projectId = TESTLANE_PROJECT_ID,
): Promise<RunDetail> {
  const params = new URLSearchParams({ projectId })
  return parseResponse<RunDetail>(
    await testlaneFetch(`/api/runs/${runId}?${params}`, { headers: actorHeaders() }),
  )
}

export interface UpdateCaseResultOptions {
  comment?: string | null
}

export async function updateCaseResult(
  runId: string,
  testRunCaseId: string,
  status: CaseResultStatusInput,
  options: UpdateCaseResultOptions = {},
): Promise<void> {
  const body: { status: CaseResultStatusInput; comment?: string | null } = {
    status,
  }
  if (options.comment !== undefined) {
    body.comment = options.comment
  }

  await parseResponse<unknown>(
    await testlaneFetch(`/api/runs/${runId}/cases/${testRunCaseId}/result`, {
      method: 'POST',
      headers: {
        ...actorHeaders(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    }),
  )
}
