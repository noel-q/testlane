import type { DefectStatus } from '@/lib/testlane/mock-data'
import type { ExecStatus, ResultStatus } from './demo-model'

/** Display label for the internal `ResultStatus` (legacy/lowercase) spelling. */
export const RESULT_STATUS_LABEL: Record<ResultStatus, string> = {
  pass:    'Pass',
  fail:    'Fail',
  blocked: 'Blocked',
  not_run: 'Not run',
  skip:    'Skipped',
}

/** Display label for the `ExecStatus` (title-case) spelling. */
export const RESULT_STATUS_LABEL_BY_EXEC: Record<ExecStatus, string> = {
  'Not run': 'Not run',
  Passed:    'Pass',
  Failed:    'Fail',
  Blocked:   'Blocked',
  Skipped:   'Skipped',
}

/** Canonical display order for status filters, chips and legends. */
export const RESULT_STATUS_ORDER: ResultStatus[] = ['pass', 'fail', 'blocked', 'not_run', 'skip']

/** `{ value, label }` pairs in canonical order — what a `<select>` or chip row consumes. */
export const RESULT_STATUS_CHOICES: { value: ResultStatus; label: string }[] =
  RESULT_STATUS_ORDER.map((value) => ({ value, label: RESULT_STATUS_LABEL[value] }))

/** Display label for defect workflow status (`DefectStatus` from `@/lib/testlane/mock-data`). */
export const DEFECT_STATUS_LABEL: Record<DefectStatus, string> = {
  open:        'Open',
  in_progress: 'In progress',
  resolved:    'Resolved',
  closed:      'Closed',
}

export const DEFECT_STATUS_ORDER: DefectStatus[] = ['open', 'in_progress', 'resolved', 'closed']
