/**
 * MOCK Jira adapter — returns fixture data only, not real Atlassian API behaviour.
 * Used for local development and automated smoke tests when no service account exists.
 * Set TESTLANE_JIRA_USE_MOCK=1 to force this adapter in API routes.
 */

import type {
  CreateJiraIssueInput,
  JiraAdapter,
  JiraCreatedIssue,
  JiraIssueSummary,
  JiraIssueType,
  JiraProjectSummary,
} from './types'

const MOCK_PROJECTS: JiraProjectSummary[] = [
  { id: 'mock-proj-1', key: 'MOCK', name: 'Mock Jira Project' },
  { id: 'mock-proj-2', key: 'DEMO', name: 'Demo Sandbox' },
]

const MOCK_ISSUE_TYPES: JiraIssueType[] = [
  { id: 'mock-bug', name: 'Bug', subtask: false, hierarchyLevel: 0 },
  { id: 'mock-story', name: 'Story', subtask: false, hierarchyLevel: 0 },
  { id: 'mock-task', name: 'Task', subtask: false, hierarchyLevel: 0 },
  // BUG-385: two types the Create form must not offer.
  { id: 'mock-subtask', name: 'Sub-task', subtask: true, hierarchyLevel: -1 },
  { id: 'mock-epic', name: 'Epic', subtask: false, hierarchyLevel: 1 },
]

const MOCK_ISSUES: JiraIssueSummary[] = [
  {
    id: 'mock-issue-1',
    key: 'MOCK-101',
    // BUG-387: when the issue last changed in Jira (fixed, so the lane shows a real date).
    updated: '2026-10-01T09:00:00.000+0000',
    summary: 'Mock requirement — login validation',
    status: 'Open',
    statusCategory: 'new',
    issueType: 'Story',
    issueTypeLevel: 0,
    priority: 'High',
    browseUrl: 'https://mock.atlassian.net/browse/MOCK-101',
  },
  {
    id: 'mock-issue-2',
    key: 'MOCK-102',
    // BUG-387: when the issue last changed in Jira (fixed, so the lane shows a real date).
    updated: '2026-10-02T09:00:00.000+0000',
    summary: 'Mock defect — export timeout',
    status: 'In Progress',
    statusCategory: 'indeterminate',
    issueType: 'Bug',
    issueTypeLevel: 0,
    priority: 'High',
    browseUrl: 'https://mock.atlassian.net/browse/MOCK-102',
  },
  {
    id: 'mock-issue-demo-1',
    key: 'DEMO-1',
    // BUG-387: when the issue last changed in Jira (fixed, so the lane shows a real date).
    updated: '2026-10-03T09:00:00.000+0000',
    summary: 'Users must be able to log in with a valid email and password',
    status: 'Done',
    statusCategory: 'done',
    issueType: 'Story',
    issueTypeLevel: 0,
    priority: 'High',
    browseUrl: 'https://mock.atlassian.net/browse/DEMO-1',
  },
  {
    id: 'mock-issue-demo-2',
    key: 'DEMO-2',
    // BUG-387: when the issue last changed in Jira (fixed, so the lane shows a real date).
    updated: '2026-10-04T09:00:00.000+0000',
    summary: 'Accounts must lock after repeated failed login attempts',
    status: 'Done',
    statusCategory: 'done',
    issueType: 'Story',
    issueTypeLevel: 0,
    priority: 'Highest',
    browseUrl: 'https://mock.atlassian.net/browse/DEMO-2',
  },
  {
    id: 'mock-issue-demo-3',
    key: 'DEMO-3',
    // BUG-387: when the issue last changed in Jira (fixed, so the lane shows a real date).
    updated: '2026-10-05T09:00:00.000+0000',
    summary: 'Users must be able to reset a forgotten password via email',
    status: 'Approved',
    statusCategory: 'done',
    issueType: 'Story',
    issueTypeLevel: 0,
    priority: 'Medium',
    browseUrl: 'https://mock.atlassian.net/browse/DEMO-3',
  },
  {
    id: 'mock-issue-demo-4',
    key: 'DEMO-4',
    // BUG-387: when the issue last changed in Jira (fixed, so the lane shows a real date).
    updated: '2026-10-06T09:00:00.000+0000',
    summary: 'Checkout must support saved payment methods',
    status: 'To Do',
    statusCategory: 'new',
    issueType: 'Task',
    issueTypeLevel: 0,
    priority: 'Medium',
    browseUrl: 'https://mock.atlassian.net/browse/DEMO-4',
  },
  {
    id: 'mock-issue-demo-5',
    key: 'DEMO-5',
    // BUG-387: when the issue last changed in Jira (fixed, so the lane shows a real date).
    updated: '2026-10-07T09:00:00.000+0000',
    summary: 'Promo code field accepts expired codes without an error',
    status: 'Open',
    statusCategory: 'new',
    issueType: 'Bug',
    issueTypeLevel: 0,
    priority: 'High',
    browseUrl: 'https://mock.atlassian.net/browse/DEMO-5',
  },
  {
    id: 'mock-issue-demo-6',
    key: 'DEMO-6',
    // BUG-387: when the issue last changed in Jira (fixed, so the lane shows a real date).
    updated: '2026-10-08T09:00:00.000+0000',
    summary: 'Password reset email is occasionally delayed beyond 5 minutes',
    status: 'In Progress',
    statusCategory: 'indeterminate',
    issueType: 'Bug',
    issueTypeLevel: 0,
    priority: 'Medium',
    browseUrl: 'https://mock.atlassian.net/browse/DEMO-6',
  },
  {
    id: 'mock-issue-demo-7',
    key: 'DEMO-7',
    // BUG-387: when the issue last changed in Jira (fixed, so the lane shows a real date).
    updated: '2026-10-09T09:00:00.000+0000',
    summary: 'Account lockout message does not state the remaining cooldown time',
    status: 'Done',
    statusCategory: 'done',
    issueType: 'Bug',
    issueTypeLevel: 0,
    priority: 'Low',
    browseUrl: 'https://mock.atlassian.net/browse/DEMO-7',
  },
  {
    // WI-154: a sub-task (hierarchy level −1), so the sub-task icon shows locally.
    id: 'mock-issue-3',
    key: 'MOCK-103',
    // BUG-387: when the issue last changed in Jira (fixed, so the lane shows a real date).
    updated: '2026-10-10T09:00:00.000+0000',
    summary: 'Mock sub-task — retry the export once',
    status: 'To Do',
    statusCategory: 'new',
    issueType: 'Sub-task',
    issueTypeLevel: -1,
    priority: 'Low',
    browseUrl: 'https://mock.atlassian.net/browse/MOCK-103',
  },
]

let mockIssueCounter = 200

/** Clearly labelled mock — never use in production against real Jira data. */
export function createMockJiraAdapter(): JiraAdapter {
  return {
    async testConnection() {
      return { displayName: 'Mock Jira Service Account', accountId: 'mock-account-id' }
    },
    async listProjects() {
      return [...MOCK_PROJECTS]
    },
    async listIssueTypes() {
      return [...MOCK_ISSUE_TYPES]
    },
    async searchIssues(projectKey: string, term: string) {
      const needle = term.trim().toLowerCase()
      return MOCK_ISSUES.filter((i) => {
        const inProject =
          i.key.startsWith(`${projectKey}-`) ||
          i.key.startsWith('MOCK-') ||
          i.key.startsWith('DEMO-')
        if (!inProject) return false
        if (!needle) return true
        return i.summary.toLowerCase().includes(needle) || i.key.toLowerCase().includes(needle)
      })
    },
    async getIssuesByKeys(issueKeys: string[]) {
      const wanted = new Set(issueKeys.map((k) => k.trim()))
      return MOCK_ISSUES.filter((i) => wanted.has(i.key)).map((i) => ({ ...i }))
    },
    async getIssue(issueKey: string) {
      const found = MOCK_ISSUES.find((i) => i.key === issueKey)
      if (found) return { ...found }
      return {
        id: `mock-${issueKey}`,
        key: issueKey,
        summary: `Mock issue ${issueKey}`,
        status: 'Open',
        issueType: 'Task',
        browseUrl: `https://mock.atlassian.net/browse/${issueKey}`,
      }
    },
    async createIssue(input: CreateJiraIssueInput): Promise<JiraCreatedIssue> {
      mockIssueCounter += 1
      const key = `${input.projectKey}-${mockIssueCounter}`
      const created: JiraCreatedIssue = {
        id: `mock-created-${mockIssueCounter}`,
        key,
        self: `https://mock.atlassian.net/rest/api/3/issue/mock-created-${mockIssueCounter}`,
        browseUrl: `https://mock.atlassian.net/browse/${key}`,
      }
      MOCK_ISSUES.unshift({
        id: created.id,
        key: created.key,
        summary: input.summary,
        status: 'Open',
        statusCategory: 'new',
        updated: new Date().toISOString(),
        issueTypeLevel: MOCK_ISSUE_TYPES.find((t) => t.id === input.issueTypeId)?.hierarchyLevel ?? 0,
        // BUG-385: the name of the type whose id was sent, as Jira would answer.
        issueType: input.issueTypeId
          ? MOCK_ISSUE_TYPES.find((t) => t.id === input.issueTypeId)?.name ?? input.issueType
          : input.issueType,
        browseUrl: created.browseUrl,
      })
      return created
    },
  }
}
