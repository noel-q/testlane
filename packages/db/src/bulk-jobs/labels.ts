/**
 * Display labels for background jobs (F8, F12). Pure: no database imports, so
 * the browser can use it too. An unknown job type or bulk action falls back to
 * a generic label instead of throwing: bulk_cases gains actions over time.
 */

export const BULK_JOB_TYPE_LABELS: Record<string, string> = {
  import_run: 'Import test cases',
  import_rollback: 'Roll back import',
  run_create: 'Create test run',
  run_duplicate: 'Duplicate test run',
  plan_set_cases: 'Update plan cases',
  bulk_cases: 'Bulk update cases',
  bulk_add_to_run: 'Add cases to run',
  project_delete: 'Delete project',
  run_purge: 'Purge test run',
  automation_ingest: 'Record automated results',
  project_clone: 'Clone project',
  milestone_report: 'Milestone report',
}

/** Lower-case verb for a bulk_cases action, or null when it isn't known. */
export function bulkActionWord(action: string | null | undefined): string | null {
  switch (action) {
    case 'archive':
      return 'archive'
    case 'unarchive':
      return 'unarchive'
    case 'assign':
      return 'assign'
    case 'move':
      return 'move'
    // bulk-actions-select-all: Delete (to the case recycle bin), Clone/Copy, and recycle-bin Restore.
    case 'recycle':
      return 'delete'
    case 'copy':
      return 'copy'
    case 'restore_recycled':
      return 'restore'
    // WI-163: a folder delete with its cases.
    case 'recycle_folder':
      return 'delete'
    case 'restore_folder':
      return 'restore'
    default:
      return null
  }
}

export function bulkJobLabel(jobType: string, action?: string | null, opts: { building?: boolean } = {}): string {
  // F1/FU-1: a plan_set_cases job that builds a new plan (payload.building).
  if (jobType === 'plan_set_cases' && opts.building) return 'Creating plan'
  if (jobType === 'bulk_cases') {
    if (action === 'recycle_folder') return 'Delete folder and its test cases'
    if (action === 'restore_folder') return "Restore folder's test cases"
    const word = bulkActionWord(action)
    return word ? `Bulk ${word} cases` : 'Bulk update cases'
  }
  return BULK_JOB_TYPE_LABELS[jobType] ?? 'Background job'
}
