/** How Testlane signs in to Jira (WI-75): email + API token, or a service account's OAuth 2.0 client. */
export type JiraAuth =
  | { kind: 'basic'; email: string; apiToken: string }
  | { kind: 'oauth'; clientId: string; clientSecret: string }

/**
 * Credentials for Jira Cloud — never send to the browser. `siteUrl` is the Jira site (browse
 * links); `apiBaseUrl` is where REST calls go: the site itself, or the api.atlassian.com gateway
 * (`/ex/jira/<cloudId>`) for OAuth and scoped service-account tokens.
 */
export interface JiraCredentials {
  siteUrl: string
  apiBaseUrl: string
  auth: JiraAuth
}

export interface JiraProjectSummary {
  id: string
  key: string
  name: string
}

export interface JiraIssueSummary {
  id: string
  key: string
  summary: string
  status: string
  browseUrl: string
  issueType?: string
  priority?: string
  assignee?: string
  updated?: string
  /** WI-154: `fields.status.statusCategory.key` as Jira sends it (`new`, `indeterminate`, `done`). */
  statusCategory?: string
  /** WI-154: `fields.issuetype.hierarchyLevel` (−1 sub-task, 0 standard, 1 and up epic and above). */
  issueTypeLevel?: number
  /** Plain-text Jira description when fetched. */
  description?: string
}

export interface JiraIssueType {
  id: string
  name: string
  /** BUG-385: from Jira's create metadata; a sub-task needs a parent, so the Create form doesn't offer it. */
  subtask?: boolean
  /** BUG-385: -1 sub-task, 0 standard, 1 and up epic and above; only 0 (or absent) is offered. */
  hierarchyLevel?: number
}

export interface JiraCreatedIssue {
  id: string
  key: string
  self: string
  browseUrl: string
}

export type JiraErrorCode =
  | 'JIRA_NOT_CONFIGURED'
  | 'JIRA_AUTH_FAILED'
  | 'JIRA_FORBIDDEN'
  | 'JIRA_NOT_FOUND'
  | 'JIRA_CREATE_FAILED'
  | 'JIRA_SEARCH_FAILED'
  | 'JIRA_ASSIGNEE_LOOKUP_FAILED'
  | 'JIRA_CONNECTION_FAILED'
  | 'JIRA_PROJECTS_FAILED'
  | 'JIRA_ISSUE_TYPES_FAILED'
  /** N-BUG-36: a malformed project key, refused before any Jira call. */
  | 'VALIDATION_ERROR'

export interface CreateJiraIssueInput {
  projectKey: string
  issueType: string
  /** BUG-385: the chosen type's id; when set, Jira is asked to create by id, not by name. */
  issueTypeId?: string
  summary: string
  description?: string
  assigneeAccountId?: string
  assigneeEmail?: string
  labels?: string[]
  /** Due date as YYYY-MM-DD. When omitted, today + JIRA_DUE_DAYS (default 7). */
  dueDate?: string
}

/** Server-side adapter surface — real HTTP or explicit mock. */
export interface JiraAdapter {
  testConnection(): Promise<{ displayName: string; accountId: string }>
  listProjects(): Promise<JiraProjectSummary[]>
  listIssueTypes(projectKey: string): Promise<JiraIssueType[]>
  searchIssues(projectKey: string, term: string, maxResults?: number): Promise<JiraIssueSummary[]>
  /** Batched JQL `key in (...)` — missing keys are omitted, not an error. */
  getIssuesByKeys(issueKeys: string[]): Promise<JiraIssueSummary[]>
  getIssue(issueKey: string): Promise<JiraIssueSummary>
  createIssue(input: CreateJiraIssueInput): Promise<JiraCreatedIssue>
}
