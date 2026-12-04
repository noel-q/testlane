/**
 * jira-client.ts — browser client for Jira create + admin status.
 * Session-cookie auth (same-origin). Secrets never leave the server.
 */

import type { ApiErrorBody, ApiSuccessBody } from '@/lib/api/types'
import type { RealRequirement } from './requirement-client'
import type { RealDefect } from './defect-client'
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

export interface JiraPublicStatus {
  configured: boolean
  baseUrl: string | null
  projectKey: string | null
  issueType: string | null
  emailConfigured?: boolean
  tokenConfigured?: boolean
}

export interface CreateJiraIssueClientBody {
  summary: string
  description?: string
  assigneeEmail?: string
  assigneeAccountId?: string
  defectId?: string
  testRunId?: string
  testCaseId?: string
  testRunCaseId?: string
}

export interface CreateJiraIssueResult {
  issue: { id: string; key: string; browseUrl: string }
  defect: {
    id: string
    defectRef: string
    externalKey: string | null
    externalUrl: string | null
  } | null
  link: { id: string; defectRef: string; defectUrl: string | null } | null
}

export interface ProjectJiraStatus {
  configured: boolean
  active: boolean
  readOnly: boolean
  enabledForDefects: boolean
  enabledForRequirements: boolean
  integrationId: string | null
  integrationName: string | null
  jiraSiteUrl: string | null
  mockMode?: boolean
  source?: 'database' | 'environment'
}

/** Project-scoped integration gate (viewer+). No secrets. */
export async function fetchProjectJiraStatus(projectId: string): Promise<ProjectJiraStatus> {
  return parseResponse(
    await testlaneFetch(`/api/projects/${projectId}/jira/status`, { credentials: 'same-origin' }),
  )
}

export async function fetchProjectJiraProjects(
  projectId: string,
  itemType: 'requirements' | 'defects',
): Promise<Array<{ id: string; key: string; name: string }>> {
  const data = await parseResponse<{ projects: Array<{ id: string; key: string; name: string }> }>(
    await testlaneFetch(
      `/api/projects/${projectId}/jira/projects?itemType=${itemType}`,
      { credentials: 'same-origin' },
    ),
  )
  return data.projects
}

/** BUG-385: the standard issue types a Jira project can create, in Jira's order. */
export async function fetchProjectJiraIssueTypes(
  projectId: string,
  itemType: 'requirements' | 'defects',
  projectKey: string,
): Promise<Array<{ id: string; name: string }>> {
  const data = await parseResponse<{ issueTypes: Array<{ id: string; name: string }> }>(
    await testlaneFetch(
      `/api/projects/${projectId}/jira/issue-types?itemType=${itemType}&projectKey=${encodeURIComponent(projectKey)}`,
      { credentials: 'same-origin' },
    ),
  )
  return data.issueTypes
}

export async function fetchProjectJiraSearch(
  projectId: string,
  itemType: 'requirements' | 'defects',
  projectKey: string,
  term: string,
): Promise<Array<{ key: string; summary: string; status: string; browseUrl: string; issueType?: string; issueTypeLevel?: number }>> {
  const params = new URLSearchParams({
    itemType,
    projectKey,
    term,
  })
  const data = await parseResponse<{
    issues: Array<{ key: string; summary: string; status: string; browseUrl: string; issueType?: string; issueTypeLevel?: number }>
  }>(
    await testlaneFetch(`/api/projects/${projectId}/jira/search?${params.toString()}`, {
      credentials: 'same-origin',
    }),
  )
  return data.issues
}

export async function linkJiraRequirement(
  projectId: string,
  issueKey: string,
  caseId?: string,
): Promise<{ requirementId: string; requirement?: RealRequirement }> {
  const data = await parseResponse<{
    requirement: RealRequirement
    link: { requirementId: string } | null
  }>(
    await testlaneFetch(`/api/projects/${projectId}/jira/requirements`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'link',
        ...(caseId ? { caseId } : {}),
        issueKey,
      }),
    }),
  )
  return { requirementId: data.requirement.id, requirement: data.requirement }
}

/** @deprecated Prefer linkJiraRequirement — kept for existing case-tab call sites. */
export async function linkJiraRequirementFromCase(
  projectId: string,
  caseId: string,
  issueKey: string,
): Promise<{ requirementId: string }> {
  return linkJiraRequirement(projectId, issueKey, caseId)
}

export async function createJiraRequirement(
  projectId: string,
  body: {
    caseId?: string
    jiraProjectKey: string
    issueType: string
    /** BUG-385: Jira creates by this id; `issueType` is its name. */
    issueTypeId?: string
    summary: string
    description?: string
    labels?: string[]
    dueDate?: string
  },
): Promise<{ requirementId: string; requirement?: RealRequirement }> {
  const data = await parseResponse<{
    requirement: RealRequirement
  }>(
    await testlaneFetch(`/api/projects/${projectId}/jira/requirements`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'create', ...body }),
    }),
  )
  return { requirementId: data.requirement.id, requirement: data.requirement }
}

/** @deprecated Prefer createJiraRequirement — kept for existing case-tab call sites. */
export async function createJiraRequirementFromCase(
  projectId: string,
  body: {
    caseId: string
    jiraProjectKey: string
    issueType: string
    /** BUG-385: Jira creates by this id; `issueType` is its name. */
    issueTypeId?: string
    summary: string
    description?: string
  },
): Promise<{ requirementId: string }> {
  return createJiraRequirement(projectId, body)
}

export async function refreshJiraRequirement(
  projectId: string,
  requirementId: string,
  issueKey: string,
): Promise<void> {
  await parseResponse(
    await testlaneFetch(`/api/projects/${projectId}/jira/requirements/${requirementId}/refresh`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ issueKey }),
    }),
  )
}

export async function linkJiraDefect(
  projectId: string,
  issueKey: string,
  runContext?: { testRunId: string; testCaseId: string },
): Promise<{ defectId: string; defect?: RealDefect }> {
  const data = await parseResponse<{
    defect: RealDefect
  }>(
    await testlaneFetch(`/api/projects/${projectId}/jira/defects`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'link',
        ...(runContext
          ? { testRunId: runContext.testRunId, testCaseId: runContext.testCaseId }
          : {}),
        issueKey,
      }),
    }),
  )
  return { defectId: data.defect.id, defect: data.defect }
}

/** @deprecated Prefer linkJiraDefect — kept for existing run-tab call sites. */
export async function linkJiraDefectFromRun(
  projectId: string,
  testRunId: string,
  testCaseId: string,
  issueKey: string,
): Promise<{ defectId: string }> {
  return linkJiraDefect(projectId, issueKey, { testRunId, testCaseId })
}

export async function unlinkDefectFromRun(
  projectId: string,
  testRunId: string,
  testRunCaseId: string,
  linkId: string,
): Promise<void> {
  await parseResponse<{ ok: boolean }>(
    await testlaneFetch(
      `/api/runs/${testRunId}/cases/${testRunCaseId}/defects/${linkId}?projectId=${encodeURIComponent(projectId)}`,
      { method: 'DELETE', credentials: 'same-origin' },
    ),
  )
}

export async function createJiraDefect(
  projectId: string,
  body: {
    testRunId?: string
    testCaseId?: string
    jiraProjectKey: string
    issueType: string
    /** BUG-385: Jira creates by this id; `issueType` is its name. */
    issueTypeId?: string
    summary: string
    description?: string
    labels?: string[]
    dueDate?: string
  },
): Promise<{ defectId: string; defect?: RealDefect }> {
  const data = await parseResponse<{
    defect: RealDefect
  }>(
    await testlaneFetch(`/api/projects/${projectId}/jira/defects`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'create', ...body }),
    }),
  )
  return { defectId: data.defect.id, defect: data.defect }
}

/** @deprecated Prefer createJiraDefect — kept for existing run-tab call sites. */
export async function createJiraDefectFromRun(
  projectId: string,
  body: {
    testRunId: string
    testCaseId: string
    jiraProjectKey: string
    issueType: string
    /** BUG-385: Jira creates by this id; `issueType` is its name. */
    issueTypeId?: string
    summary: string
    description?: string
  },
): Promise<{ defectId: string }> {
  return createJiraDefect(projectId, body)
}

export async function refreshJiraDefect(
  projectId: string,
  defectId: string,
  issueKey: string,
): Promise<void> {
  await parseResponse(
    await testlaneFetch(`/api/projects/${projectId}/jira/defects/${defectId}/refresh`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ issueKey }),
    }),
  )
}

export async function fetchAdminJiraStatus(): Promise<JiraPublicStatus> {
  return parseResponse<JiraPublicStatus>(
    await testlaneFetch('/api/admin/integrations/jira', { credentials: 'same-origin' }),
  )
}

export async function createJiraIssueForProject(
  projectId: string,
  body: CreateJiraIssueClientBody,
): Promise<CreateJiraIssueResult> {
  return parseResponse<CreateJiraIssueResult>(
    await testlaneFetch(`/api/projects/${projectId}/jira/issues`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )
}
