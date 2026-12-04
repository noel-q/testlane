/**
 * WI-158b (part 1): Admin › Automation's client, over `GET /api/admin/automation` and its three PATCH routes
 * (Super Admin only, B1), and the run pin (`PUT`/`DELETE /api/runs/:runId/pin`, B5).
 */
import type { ApiErrorBody, ApiSuccessBody } from '@/lib/api/types'
import { TestlaneApiError } from './project-client'
import { testlaneFetch } from './fetch'

/** `off` keeps automated runs; the others are days. */
export type AutomationRetention = 'off' | '7' | '30' | '90' | '365'
export type AutomationSourceRetention = AutomationRetention | 'inherit'

export const AUTOMATION_RETENTION_OPTIONS: ReadonlyArray<{ value: AutomationRetention; label: string }> = [
  { value: 'off', label: 'Off (keep automated runs)' },
  { value: '7', label: '7 days' },
  { value: '30', label: '30 days' },
  { value: '90', label: '90 days' },
  { value: '365', label: '1 year' },
]

/** A period as a table cell says it: "Off", "30 days", "1 year". */
export function automationRetentionLabel(value: AutomationRetention): string {
  if (value === 'off') return 'Off'
  if (value === '365') return '1 year'
  return `${value} days`
}

export interface AutomationSourceClient {
  projectId: string
  projectKey: string
  projectName: string
  name: string
  displayName: string | null
  retention: AutomationSourceRetention
  runCount: number
  lastRunAt: string | null
}

export interface AutomationFieldClient {
  name: string
  displayName: string | null
  projects: Array<{ id: string; key: string }>
}

export interface AutomationAdminViewClient {
  settings: { retentionDays: AutomationRetention }
  sources: AutomationSourceClient[]
  fields: AutomationFieldClient[]
}

async function parseResponse<T>(res: Response): Promise<T> {
  const json = (await res.json()) as ApiSuccessBody<T> | ApiErrorBody
  if (!res.ok) {
    const err = 'error' in json ? json.error : { code: 'UNKNOWN', message: res.statusText }
    throw new TestlaneApiError(err.code, err.message)
  }
  return (json as ApiSuccessBody<T>).data
}

function patch(path: string, body: unknown): Promise<Response> {
  return testlaneFetch(path, {
    method: 'PATCH',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

export async function fetchAutomationAdminView(): Promise<AutomationAdminViewClient> {
  return parseResponse(await testlaneFetch('/api/admin/automation', { credentials: 'same-origin' }))
}

export async function saveAutomationRetention(retentionDays: AutomationRetention): Promise<AutomationRetention> {
  const data = await parseResponse<{ settings: { retentionDays: AutomationRetention } }>(
    await patch('/api/admin/automation/settings', { retentionDays }),
  )
  return data.settings.retentionDays
}

export async function saveAutomationSource(body: {
  projectId: string
  name: string
  displayName: string | null
  retention: AutomationSourceRetention
}): Promise<AutomationSourceClient> {
  const data = await parseResponse<{ source: AutomationSourceClient }>(await patch('/api/admin/automation/sources', body))
  return data.source
}

export async function saveAutomationField(body: { name: string; displayName: string | null }): Promise<AutomationFieldClient> {
  const data = await parseResponse<{ field: AutomationFieldClient }>(await patch('/api/admin/automation/fields', body))
  return data.field
}

/** B5: pin (`true`) or unpin an automated run; needs `testRuns.edit`. */
export async function setRunPinned(
  projectId: string,
  runId: string,
  pinned: boolean,
): Promise<{ runId: string; pinnedAt: string | null; pinnedBy: string | null }> {
  return parseResponse(
    await testlaneFetch(`/api/runs/${encodeURIComponent(runId)}/pin?projectId=${encodeURIComponent(projectId)}`, {
      method: pinned ? 'PUT' : 'DELETE',
      credentials: 'same-origin',
    }),
  )
}
