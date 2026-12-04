/**
 * VF-33k, BUG-191, WI-154: the pure part of overlaying a Jira snapshot onto a cached requirement or defect row, and
 * of deciding whether the cache needs a write. No database or network import, so it can be unit tested on its own;
 * `hydrate-linked-issues.ts` re-exports it.
 */

import type { JiraIssueSummary } from './types'

/**
 * BUG-387: Jira's `updated` (sent as `2026-11-04T10:15:30.000+0000`) as an ISO string, or null when it is missing or
 * doesn't parse. Carried live on each list load; never stored or compared (a comment in Jira changes it, BUG-191).
 */
export function normaliseJiraUpdated(value: string | null | undefined): string | null {
  if (!value?.trim()) return null
  const at = new Date(value.trim())
  return Number.isNaN(at.getTime()) ? null : at.toISOString()
}

export function applyJiraSnapshot<
  T extends {
    title: string
    description?: string | null
    externalKey: string | null
    externalUrl: string | null
    externalSummary: string | null
    externalStatus: string | null
    externalType?: string | null
    externalPriority?: string | null
    externalAssignee?: string | null
    externalStatusCategory?: string | null
    externalTypeLevel?: number | null
  },
>(row: T, issue: JiraIssueSummary | undefined): T & { externalUpdatedAt: string | null } {
  if (!issue) {
    return {
      ...row,
      title: row.externalSummary || row.title,
      // BUG-387: Jira didn't answer for this row, so there is no "last changed in Jira" to show.
      externalUpdatedAt: null,
    }
  }
  return {
    ...row,
    title: issue.summary,
    description: issue.description ?? row.description ?? null,
    externalSummary: issue.summary,
    externalStatus: issue.status,
    externalUrl: issue.browseUrl || row.externalUrl,
    externalType: issue.issueType ?? null,
    externalPriority: issue.priority ?? null,
    externalAssignee: issue.assignee ?? null,
    // WI-154: what Jira answered, null included, like the names above.
    externalStatusCategory: issue.statusCategory ?? null,
    externalTypeLevel: issue.issueTypeLevel ?? null,
    externalUpdatedAt: normaliseJiraUpdated(issue.updated),
  }
}

export type JiraMirrorCachePatch = {
  id: string
  title: string
  description: string | null
  externalSummary: string | null
  externalStatus: string | null
  externalType: string | null
  externalPriority: string | null
  externalAssignee: string | null
  /** WI-154: Jira's status category key (`new`, `indeterminate`, `done`). */
  externalStatusCategory: string | null
  /** WI-154: Jira's issue type hierarchy level (−1 sub-task, 0 standard, 1+ epic). */
  externalTypeLevel: number | null
}

export function snapshotCachePatch<
  T extends {
    id: string
    title: string
    description?: string | null
    externalSummary: string | null
    externalStatus: string | null
    externalType?: string | null
    externalPriority?: string | null
    externalAssignee?: string | null
    externalStatusCategory?: string | null
    externalTypeLevel?: number | null
  },
>(row: T): JiraMirrorCachePatch {
  return {
    id: row.id,
    title: row.title,
    description: row.description ?? null,
    externalSummary: row.externalSummary,
    externalStatus: row.externalStatus,
    externalType: row.externalType ?? null,
    externalPriority: row.externalPriority ?? null,
    externalAssignee: row.externalAssignee ?? null,
    externalStatusCategory: row.externalStatusCategory ?? null,
    externalTypeLevel: row.externalTypeLevel ?? null,
  }
}

const SNAPSHOT_CACHE_FIELDS = [
  'title',
  'description',
  'externalSummary',
  'externalStatus',
  'externalType',
  'externalPriority',
  'externalAssignee',
  'externalStatusCategory',
  'externalTypeLevel',
] as const

type SnapshotCacheFields = {
  [K in (typeof SNAPSHOT_CACHE_FIELDS)[number]]?: string | number | null
}

/**
 * BUG-191: the cache patch for `hydrated`, or null when the stored row already holds the same
 * snapshot, so list loads write only rows Jira changed. `stored.title` must be the raw column,
 * not the list DTO's derived title, and `stored` must carry every cached field (WI-154's two included),
 * or every load sees a change.
 */
export function snapshotCachePatchIfChanged<
  T extends Parameters<typeof snapshotCachePatch>[0],
>(stored: SnapshotCacheFields, hydrated: T): JiraMirrorCachePatch | null {
  const patch = snapshotCachePatch(hydrated)
  const changed = SNAPSHOT_CACHE_FIELDS.some((field) => (stored[field] ?? null) !== patch[field])
  return changed ? patch : null
}
