import {
  createJiraIssueWithCredentials,
  getJiraIssue,
  listJiraIssueTypes,
  listJiraProjects,
  searchJiraIssues,
  getJiraIssuesByKeys,
  testJiraConnection,
  type FetchFn,
} from './client'
import { createMockJiraAdapter } from './mock-adapter'
import type { CreateJiraIssueInput, JiraAdapter, JiraCredentials } from './types'

export function createHttpJiraAdapter(
  credentials: JiraCredentials,
  fetchFn: FetchFn = fetch,
): JiraAdapter {
  return {
    testConnection: () => testJiraConnection(credentials, fetchFn),
    listProjects: () => listJiraProjects(credentials, fetchFn),
    listIssueTypes: (projectKey) => listJiraIssueTypes(credentials, projectKey, fetchFn),
    searchIssues: (projectKey, term, maxResults) =>
      searchJiraIssues(credentials, projectKey, term, maxResults, fetchFn),
    getIssuesByKeys: (issueKeys) => getJiraIssuesByKeys(credentials, issueKeys, fetchFn),
    getIssue: (issueKey) => getJiraIssue(credentials, issueKey, fetchFn),
    createIssue: (input: CreateJiraIssueInput) =>
      createJiraIssueWithCredentials(credentials, input, fetchFn),
  }
}

/** When TESTLANE_JIRA_USE_MOCK=1, returns the labelled mock adapter regardless of credentials. */
export function resolveJiraAdapter(
  credentials: JiraCredentials | null,
  env: NodeJS.ProcessEnv = process.env,
): JiraAdapter {
  if (env.TESTLANE_JIRA_USE_MOCK === '1') {
    return createMockJiraAdapter()
  }
  if (!credentials) {
    return createMockJiraAdapter()
  }
  return createHttpJiraAdapter(credentials)
}
