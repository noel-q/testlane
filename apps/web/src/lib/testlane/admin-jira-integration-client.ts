import type { ApiErrorBody, ApiSuccessBody } from '@/lib/api/types'
import { TestlaneApiError } from './project-client'
import { testlaneFetch } from './fetch'

export interface JiraProjectScopeClient {
  projectId: string
  projectKey: string
  projectName: string
  enabledForDefects: boolean
  enabledForRequirements: boolean
}

export type JiraAuthMethodClient = 'api_token' | 'oauth'

export interface AdminJiraIntegrationClient {
  id: string
  name: string
  active: boolean
  readOnly: boolean
  jiraSiteUrl: string
  /** WI-75: the sign-in method Testlane uses; both methods' details stay stored. */
  authMethod: JiraAuthMethodClient
  jiraEmail: string | null
  hasApiToken: boolean
  tokenUnreadable?: boolean
  apiTokenScoped: boolean
  jiraCloudId: string | null
  oauthClientId: string | null
  hasOAuthSecret: boolean
  oauthSecretUnreadable?: boolean
  projectScopes: JiraProjectScopeClient[]
  createdAt: string
  updatedAt: string
}

export interface UpsertAdminJiraIntegrationClientBody {
  id?: string
  name: string
  active: boolean
  readOnly: boolean
  jiraSiteUrl: string
  authMethod: JiraAuthMethodClient
  apiTokenScoped?: boolean
  jiraCloudId?: string
  jiraEmail?: string
  /** Omit to keep the stored token. */
  apiToken?: string
  oauthClientId?: string
  /** Omit to keep the stored secret. */
  oauthClientSecret?: string
  projectScopes: Array<{
    projectId: string
    enabledForDefects: boolean
    enabledForRequirements: boolean
  }>
}

async function parseResponse<T>(res: Response): Promise<T> {
  const json = (await res.json()) as ApiSuccessBody<T> | ApiErrorBody
  if (!res.ok) {
    const err = 'error' in json ? json.error : { code: 'UNKNOWN', message: res.statusText }
    throw new TestlaneApiError(err.code, err.message)
  }
  return (json as ApiSuccessBody<T>).data
}

export async function fetchAdminJiraIntegration(): Promise<{
  integration: AdminJiraIntegrationClient | null
  projectScopeTemplate: JiraProjectScopeClient[]
}> {
  return parseResponse<{
    integration: AdminJiraIntegrationClient | null
    projectScopeTemplate: JiraProjectScopeClient[]
  }>(await testlaneFetch('/api/admin/jira-integration', { credentials: 'same-origin' }))
}

export async function saveAdminJiraIntegration(
  body: UpsertAdminJiraIntegrationClientBody,
): Promise<AdminJiraIntegrationClient> {
  const data = await parseResponse<{ integration: AdminJiraIntegrationClient }>(
    await testlaneFetch('/api/admin/jira-integration', {
      method: 'PUT',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )
  return data.integration
}

export async function deleteAdminJiraIntegration(integrationId: string): Promise<void> {
  await parseResponse<{ deleted: boolean }>(
    await testlaneFetch(`/api/admin/jira-integration?id=${encodeURIComponent(integrationId)}`, {
      method: 'DELETE',
      credentials: 'same-origin',
    }),
  )
}

/** A blank secret with `integrationId` tests the stored one (same site only). */
export async function testAdminJiraConnection(body: {
  integrationId?: string
  authMethod: JiraAuthMethodClient
  jiraSiteUrl: string
  apiTokenScoped?: boolean
  jiraCloudId?: string
  jiraEmail?: string
  apiToken?: string
  oauthClientId?: string
  oauthClientSecret?: string
}): Promise<{ displayName: string; accountId: string; cloudId: string | null; mock?: boolean }> {
  return parseResponse(
    await testlaneFetch('/api/admin/jira-integration/test', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )
}
