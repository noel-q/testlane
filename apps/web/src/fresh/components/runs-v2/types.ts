import type { ExecStatus } from '../../data/demo-model'
import type {
  RealCaseResultStatus,
  RealRunMembershipListItem,
  RealRunStatus,
  RealRunSummaryItem,
} from '@/lib/testlane/run-client'

export const RUN_PAGE_SIZES = [50, 100, 250] as const
export type RunPageSize = (typeof RUN_PAGE_SIZES)[number]
export type QuickResult = 'all' | Exclude<RealCaseResultStatus, 'skipped'>

export interface RunsV2Filters {
  quickStatus: QuickResult
  result: '' | Exclude<RealCaseResultStatus, 'skipped'>
  assignedTo: '' | string | '__unassigned__'
  priority: '' | RealRunMembershipListItem['priority']
  type: '' | RealRunMembershipListItem['type']
  q: string
}

export const EMPTY_RUN_FILTERS: RunsV2Filters = {
  quickStatus: 'all',
  result: '',
  assignedTo: '',
  priority: '',
  type: '',
  q: '',
}

export interface RunBrowserState {
  runs: RealRunSummaryItem[]
  loading: boolean
  error: string | null
  hasMore: boolean
}

/** WI-158b (P17): the run browser's "All · Automated · Manual" filter. */
export type RunBrowserKind = 'all' | 'automated' | 'manual'

/** WI-158b: the browser's filter as `fetchRealRunSummaries` options; Source only applies to Automated. */
export function runBrowserFilterOptions(kind: RunBrowserKind, source: string): { automated?: boolean; source?: string } {
  if (kind === 'manual') return { automated: false }
  if (kind === 'automated') return source ? { automated: true, source } : { automated: true }
  return {}
}

export function runStateGroup(status: RealRunStatus): 'active' | 'closed' | 'archived' {
  if (status === 'active') return 'active'
  if (status === 'sealed') return 'closed'
  return 'archived'
}

export const RUN_GROUP_LABELS: Record<ReturnType<typeof runStateGroup>, string> = {
  active: 'Active',
  closed: 'Closed',
  archived: 'Archived',
}

/** DemoRun / report rows carry `sealed` + `archivedAt`, not `RealRunStatus`. */
export function runStateGroupFromFlags(run: {
  sealed: boolean
  archivedAt?: string | null
}): ReturnType<typeof runStateGroup> {
  if (run.archivedAt) return runStateGroup('archived')
  if (run.sealed) return runStateGroup('sealed')
  return runStateGroup('active')
}

export function runGroupLabelFromFlags(run: {
  sealed: boolean
  archivedAt?: string | null
}): string {
  return RUN_GROUP_LABELS[runStateGroupFromFlags(run)]
}

export const EXEC_TO_QUICK: Record<ExecStatus, QuickResult> = {
  Passed: 'pass',
  Failed: 'fail',
  Blocked: 'blocked',
  Skipped: 'skip',
  'Not run': 'not_run',
}

export const QUICK_TO_EXEC: Record<Exclude<QuickResult, 'all'>, ExecStatus> = {
  pass: 'Passed',
  fail: 'Failed',
  blocked: 'Blocked',
  skip: 'Skipped',
  not_run: 'Not run',
}

export function runStatusPill(status: RealRunStatus): string {
  if (status === 'sealed') return 'p-closed'
  if (status === 'archived') return 'p-notrun'
  return 'p-act'
}

export function runStatusLabel(status: RealRunStatus): string {
  if (status === 'sealed') return 'Closed'
  if (status === 'archived') return 'Archived'
  return 'Active'
}
