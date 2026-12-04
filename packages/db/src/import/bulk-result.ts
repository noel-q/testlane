/**
 * The per-item outcome of a bulk import call (WI-99, Testiny import R10) and the batch summary. Service-internal:
 * `ImportBulkService` re-exports the types for the routes.
 */

export type BulkItemStatus = 'created' | 'updated' | 'existing' | 'error'

export interface BulkItemResult {
  /** The item's position in the request (0-based), so the importer can match outcomes to what it sent. */
  index: number
  status: BulkItemStatus
  id?: string
  caseRef?: string
  externalId?: string
  /** WI-151: a work item's internal ref (`REQ-<n>`, `DEF-<n>`). */
  ref?: string
  /** WI-151: on `existing` work items, what found the row that was already there. */
  matchedBy?: 'externalId' | 'externalKey'
  /** On `error`: the service's code (`FOLDER_NOT_FOUND`, `UNKNOWN_USER`, …) or `INTERNAL`. */
  code?: string
  message?: string
}

export interface BulkSummary {
  total: number
  created: number
  updated: number
  existing: number
  errors: number
  items: BulkItemResult[]
}

/** The counts per status, and the items in index order. */
export function summarize(items: ReadonlyArray<BulkItemResult>): BulkSummary {
  const sorted = [...items].sort((a, b) => a.index - b.index)
  const count = (status: BulkItemStatus) => sorted.filter((item) => item.status === status).length
  return {
    total: sorted.length,
    created: count('created'),
    updated: count('updated'),
    existing: count('existing'),
    errors: count('error'),
    items: sorted,
  }
}
