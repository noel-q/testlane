/**
 * WI-141: the Import dialog's Testiny source. The API key goes only in the Connect, folders, fields and Start request
 * bodies; nothing here keeps it.
 */

import type { TestinyInclude } from '@testlane/db/testiny/include'
import type { ApiErrorBody, ApiSuccessBody } from '@/lib/api/types'
import { TestlaneApiError } from './project-client'
import { testlaneFetch } from './fetch'

/** Connect reads a case count per Testiny project, so it can take longer than a plain write. */
const TESTINY_CONNECT_TIMEOUT_MS = 90_000
const TESTINY_START_TIMEOUT_MS = 60_000

export interface TestinyConnection {
  testinyUser: { email: string | null }
  organisation: string | null
  projects: Array<{ id: number; name: string; key: string | null; caseCount: number | null }>
  /** WI-176: whether the Testlane project holds cases an earlier Testiny import didn't make. */
  target?: { hasOtherCases: boolean }
}

/** WI-175: one Testiny folder; `parentId` null at the top level. */
export interface TestinyFolder {
  id: number
  title: string
  parentId: number | null
}

/** WI-177: what the import does with one Testiny field. */
export type TestinyFieldChoice =
  | { action: 'create'; name?: string }
  | { action: 'existing'; testlaneFieldId: string }
  | { action: 'skip' }

/** WI-177: one planned Testiny field, with the import's default choice. */
export interface TestinyPlannedField {
  source: string
  testinyName: string
  testinyType: string
  testlaneName: string
  testlaneType: string
  asDropdown: boolean
  choice: TestinyFieldChoice
}

/** WI-177: a Testlane field an `existing` choice may name; `onProject` false is an organisation field the import assigns. */
export interface TestinyTestlaneField {
  id: string
  name: string
  type: string
  asDropdown: boolean
  onProject: boolean
}

export interface TestinyFieldPlan {
  fields: TestinyPlannedField[]
  testlaneFields: TestinyTestlaneField[]
  /** WI-177: the project has a "Testiny ID" field, or the organisation one it can lend. */
  hasTestinyIdField?: boolean
}

/** WI-177: the start's options; each absent one keeps its default. */
export interface TestinyImportOptions {
  preserveIds?: boolean
  createFields?: boolean
  fieldMapping?: Record<string, TestinyFieldChoice>
  /** WI-177 (D7): the parts to bring over; a missing one keeps its default. */
  include?: TestinyInclude
}

export interface TestinyStartBody {
  address: string
  apiKey: string
  testinyProjectId: number
  /** WI-175: chosen folders (with their subfolders) and/or case IDs; absent = the whole project. */
  selection?: { folderIds?: number[]; caseIds?: number[] }
  /** WI-176: the Testlane folder the tree goes under; null = the project root. */
  targetFolderId?: string | null
  /** WI-176: inside a new folder "<Testiny project> (Testiny)". */
  wrapInFolder?: boolean
  /** WI-177: keep IDs, create fields and the field mapping. */
  options?: TestinyImportOptions
}

async function parseResponse<T>(res: Response): Promise<T> {
  const json = (await res.json()) as ApiSuccessBody<T> | ApiErrorBody
  if (!res.ok) {
    const err = 'error' in json ? json.error : { code: 'UNKNOWN', message: res.statusText }
    throw new TestlaneApiError(err.code, err.message)
  }
  return (json as ApiSuccessBody<T>).data
}

/** Whether this Testlane allows any Testiny host (`TESTINY_ALLOWED_HOSTS`); false when the check fails. */
export async function getTestinyImportEnabled(projectId: string): Promise<boolean> {
  try {
    const res = await testlaneFetch(`/api/projects/${projectId}/import/testiny/enabled`, { method: 'GET' })
    return (await parseResponse<{ enabled: boolean }>(res)).enabled === true
  } catch {
    return false
  }
}

export async function connectTestiny(
  projectId: string,
  body: { address: string; apiKey: string; project?: string },
): Promise<TestinyConnection> {
  return parseResponse<TestinyConnection>(
    await testlaneFetch(`/api/projects/${projectId}/import/testiny/connect`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      timeoutMs: TESTINY_CONNECT_TIMEOUT_MS,
    }),
  )
}

/** WI-175: the Testiny project's folders, for the Choose cases step. The key goes in the body only. */
export async function listTestinyFolders(
  projectId: string,
  body: { address: string; apiKey: string; testinyProjectId: number },
): Promise<TestinyFolder[]> {
  const result = await parseResponse<{ folders: TestinyFolder[] }>(
    await testlaneFetch(`/api/projects/${projectId}/import/testiny/folders`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      timeoutMs: TESTINY_CONNECT_TIMEOUT_MS,
    }),
  )
  return result.folders
}

/** WI-177: the fields the import would write, for the Fields step. The key goes in the body only. */
export async function listTestinyFields(
  projectId: string,
  body: { address: string; apiKey: string; testinyProjectId: number },
): Promise<TestinyFieldPlan> {
  return parseResponse<TestinyFieldPlan>(
    await testlaneFetch(`/api/projects/${projectId}/import/testiny/fields`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      timeoutMs: TESTINY_CONNECT_TIMEOUT_MS,
    }),
  )
}

export async function startTestinyImport(
  projectId: string,
  body: TestinyStartBody,
): Promise<{ jobId: string; importId: string }> {
  return parseResponse<{ jobId: string; importId: string }>(
    await testlaneFetch(`/api/projects/${projectId}/import/testiny/start`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      timeoutMs: TESTINY_START_TIMEOUT_MS,
    }),
  )
}
