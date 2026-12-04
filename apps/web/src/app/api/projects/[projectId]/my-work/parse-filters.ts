import type { MyWorkCaseRow } from '@testlane/db/services/test-run'

export const VALID_MY_WORK_STATUSES: ReadonlySet<MyWorkCaseRow['status']> = new Set([
  'not_run',
  'pass',
  'fail',
  'blocked',
  'skip',
])

export function parseMyWorkListFilters(url: URL) {
  const assigneeUserId = url.searchParams.get('assigneeUserId') ?? undefined
  const statusParam = url.searchParams.get('status')
  const status =
    statusParam && VALID_MY_WORK_STATUSES.has(statusParam as MyWorkCaseRow['status'])
      ? (statusParam as MyWorkCaseRow['status'])
      : undefined
  const runId = url.searchParams.get('runId') ?? undefined
  const completedParam = url.searchParams.get('completed')
  const completed =
    completedParam === 'true' ? true : completedParam === 'false' ? false : undefined
  const includeClosed = url.searchParams.get('includeClosed') === 'true'
  const q = url.searchParams.get('q') ?? undefined
  return { assigneeUserId, status, runId, completed, includeClosed, q }
}
