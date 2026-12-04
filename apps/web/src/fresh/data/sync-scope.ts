export const PROJECT_SYNC_DOMAINS = [
  'folders',
  'cases',
  'plans',
  'runs',
  'requirements',
  'defects',
  'scheduledRuns',
  'savedFilters',
  'savedReports',
  'dashboardLayout',
] as const

export type ProjectSyncDomain = (typeof PROJECT_SYNC_DOMAINS)[number]

// Cases and folders supply project-wide counts, pickers, and navigation context
// throughout the fresh shell, so every project screen gets them in wave 1.
const ALWAYS_EAGER_DOMAINS: readonly ProjectSyncDomain[] = ['folders', 'cases']

// This map follows the first route segment after /:projectKey. Deep links such
// as /testcases/tc/:caseKey, /plans/tp/:planKey, and /testruns/tr/:runKey keep
// the same screen key. Entries include data read by the screen's detail panels,
// saved-filter controls, and derived selectors, not only its initial list.
export const SCREEN_SYNC_DOMAINS: Readonly<
  Record<string, readonly ProjectSyncDomain[]>
> = {
  dashboard: ['plans', 'runs', 'defects', 'dashboardLayout'],
  testcases: [
    'plans',
    'runs',
    'requirements',
    'defects',
    'savedFilters',
  ],
  testruns: ['plans', 'runs', 'requirements', 'defects', 'savedFilters'],
  plans: ['plans', 'runs', 'defects', 'scheduledRuns'],
  requirements: ['runs', 'requirements', 'defects'],
  defects: ['runs', 'defects'],
  reports: ['plans', 'runs', 'requirements', 'defects', 'savedReports'],
  mywork: ['plans', 'runs', 'defects'],
  audit: [],
  settings: [],
  milestones: [],
  integrations: [],
  help: [],
}

export function projectScreenFromPathname(pathname: string): string | undefined {
  return pathname.split('/').filter(Boolean)[1]
}

export function eagerProjectSyncDomains(pathname: string): ProjectSyncDomain[] {
  const screen = projectScreenFromPathname(pathname)
  const scoped = screen ? SCREEN_SYNC_DOMAINS[screen] : undefined
  return [...new Set([...ALWAYS_EAGER_DOMAINS, ...(scoped ?? [])])]
}
