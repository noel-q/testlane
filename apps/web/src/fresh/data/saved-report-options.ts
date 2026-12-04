/**
 * Options shared by the Reports control bar and the saved-report dialog (WI-212, WI-213), so both list the same ranges.
 */

/** A Reports view's range: the most recent N runs, or every run (0). */
export const RANGE_OPTIONS: ReadonlyArray<{ value: number; label: string }> = [
  { value: 3, label: 'Last 3 runs' },
  { value: 6, label: 'Last 6 runs' },
  { value: 12, label: 'Last 12 runs' },
  { value: 0, label: 'All runs' },
]

/** WI-212: a saved report's description limit (the server's `saved_reports.description` is varchar(1000)). */
export const SAVED_REPORT_DESCRIPTION_MAX = 1000

/** WI-212: the description counter appears once the text is this close to the limit. */
export const SAVED_REPORT_DESCRIPTION_COUNTER_FROM = 800
