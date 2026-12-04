/**
 * schedule-client.ts — real-backend scheduled runs (mvp-completion task-02).
 */

import type { ScheduleCadence, ScheduledRun } from '@/fresh/data/demo-model'
import type { ApiErrorBody, ApiSuccessBody } from '@/lib/api/types'
import { TestlaneApiError } from './project-client'
import { testlaneFetch } from './fetch'

async function parseResponse<T>(res: Response): Promise<T> {
  const json = (await res.json()) as ApiSuccessBody<T> | ApiErrorBody
  if (!res.ok) {
    const err = 'error' in json ? json.error : { code: 'UNKNOWN', message: res.statusText }
    throw new TestlaneApiError(err.code, err.message)
  }
  return (json as ApiSuccessBody<T>).data
}

export interface RealScheduledRun {
  id: string
  projectId: string
  testPlanId: string | null
  name: string
  cadence: ScheduleCadence
  nextFireAt: string
  lastFiredAt: string | null
  defaultAssignee: string | null
  defaultAssigneeName: string | null
  active: boolean
  spawnedRunIds: string[]
  createdBy: string | null
  createdAt: string
}

export function realScheduleToLocal(s: RealScheduledRun): ScheduledRun {
  return {
    id: s.id,
    projectId: s.projectId,
    name: s.name,
    planId: s.testPlanId ?? '',
    cadence: s.cadence,
    nextRunAt: s.nextFireAt,
    defaultAssignee: s.defaultAssigneeName ?? undefined,
    // WI-72: the id is what the panel offers and saves.
    defaultAssigneeId: s.defaultAssignee ?? undefined,
    active: s.active,
    createdAt: s.createdAt,
    spawnedRunIds: s.spawnedRunIds ?? [],
  }
}

export async function fetchRealScheduledRuns(projectId: string): Promise<RealScheduledRun[]> {
  const data = await parseResponse<{ schedules: RealScheduledRun[] }>(
    await testlaneFetch(`/api/projects/${projectId}/scheduled-runs`, { credentials: 'same-origin' }),
  )
  return data.schedules
}

export async function createRealScheduledRun(
  projectId: string,
  body: {
    name: string
    testPlanId?: string | null
    cadence: ScheduleCadence
    nextFireAt: string
    defaultAssignee?: string | null
    active?: boolean
  },
): Promise<RealScheduledRun> {
  return parseResponse<RealScheduledRun>(
    await testlaneFetch(`/api/projects/${projectId}/scheduled-runs`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )
}

export async function updateRealScheduledRun(
  projectId: string,
  scheduleId: string,
  patch: Partial<{
    name: string
    cadence: ScheduleCadence
    nextFireAt: string
    defaultAssignee: string | null
    active: boolean
  }>,
): Promise<RealScheduledRun> {
  return parseResponse<RealScheduledRun>(
    await testlaneFetch(`/api/projects/${projectId}/scheduled-runs/${scheduleId}`, {
      method: 'PATCH',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    }),
  )
}

export async function deleteRealScheduledRun(projectId: string, scheduleId: string): Promise<void> {
  await parseResponse<{ ok: boolean }>(
    await testlaneFetch(`/api/projects/${projectId}/scheduled-runs/${scheduleId}`, {
      method: 'DELETE',
      credentials: 'same-origin',
    }),
  )
}

/**
 * Ask the server to create any runs this project's schedules owe now (WI-39).
 * It claims them at once and creates the runs after answering.
 */
export async function fireDueRealScheduledRuns(projectId: string): Promise<{ claimed: string[] }> {
  return parseResponse<{ claimed: string[] }>(
    await testlaneFetch(`/api/projects/${projectId}/scheduled-runs/fire-due`, {
      method: 'POST',
      credentials: 'same-origin',
    }),
  )
}
