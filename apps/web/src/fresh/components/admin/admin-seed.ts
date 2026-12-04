/** Integrations seed data — static; not stored in AdminSettings. */
export const ADMIN_CONFIGURED_INTEGRATIONS = [
  { type: 'Jira', name: 'Jira (default)', active: true, projects: 'All Projects', itemTypes: 'Defects, Requirements' },
] as const

/** WI-22: Jira is the one integration. WI-113: the GitLab and GitHub "Coming soon" tiles went too. */
export const ADMIN_NATIVE_INTEGRATIONS = ['Jira'] as const

export const INTEGRATION_COLORS: Record<string, string> = {
  Jira: '#0052CC',
}
