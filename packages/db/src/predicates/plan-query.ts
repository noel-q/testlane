/**
 * Plan-query resolution against in-memory CasePredicateRecords.
 * Always call with mode: 'plan-parity' and emptyMeans: 'none'.
 *
 * Persisted plan `TestQuery.conditions` stays a flat list — wrap as one AND-group.
 * Results are deduplicated across query groups in first-seen order.
 */

import { evaluateFilterGroupSet, wrapFlatConditions } from './evaluate'
import { allowedFolderIdsForQuery, type FolderNode } from './folders'
import type { CasePredicateRecord } from './types'

export interface PlanQueryGroup {
  id: string
  type: 'condition' | 'folder' | 'static'
  conditions?: Array<{ field: string; operator: string; value: string }>
  folderIds?: string[]
  caseIds?: string[]
}

export interface PlanQueryResolution {
  caseIds: string[]
  byQueryId: Record<string, string[]>
}

/**
 * BUG-301: what the query editor's preview answers. `total` is the number of distinct cases and
 * `countsByQueryId[q]` each group's full count; `caseIds` and `byQueryId[q]` are cut to the first `limit` of each
 * list, and `truncated` says whether any was cut. Only the preview cuts: plan writes and runs read every id.
 */
export interface PlanQueryPreview extends PlanQueryResolution {
  total: number
  countsByQueryId: Record<string, number>
  truncated: boolean
}

export function toPlanQueryPreview(resolution: PlanQueryResolution, limit: number): PlanQueryPreview {
  let truncated = resolution.caseIds.length > limit
  const byQueryId: Record<string, string[]> = {}
  const countsByQueryId: Record<string, number> = {}
  for (const [queryId, ids] of Object.entries(resolution.byQueryId)) {
    countsByQueryId[queryId] = ids.length
    if (ids.length > limit) truncated = true
    byQueryId[queryId] = ids.length > limit ? ids.slice(0, limit) : ids
  }
  return {
    total: resolution.caseIds.length,
    countsByQueryId,
    caseIds: resolution.caseIds.length > limit ? resolution.caseIds.slice(0, limit) : resolution.caseIds,
    byQueryId,
    truncated,
  }
}

/** Case row plus folderId so folder queries can run on the same pass. */
export type PlanCaseRecord = CasePredicateRecord & { folderId?: string | null }

const PLAN_EVAL_OPTIONS = { mode: 'plan-parity' as const, emptyMeans: 'none' as const }

export function resolvePlanQueries(
  queries: PlanQueryGroup[],
  cases: PlanCaseRecord[],
  folders: FolderNode[],
): PlanQueryResolution {
  const seen = new Set<string>()
  const caseIds: string[] = []
  const byQueryId: Record<string, string[]> = {}

  for (const query of queries) {
    const matched = matchQuery(query, cases, folders)
    const groupIds: string[] = []
    for (const row of matched) {
      groupIds.push(row.id)
      if (!seen.has(row.id)) {
        seen.add(row.id)
        caseIds.push(row.id)
      }
    }
    byQueryId[query.id] = groupIds
  }

  return { caseIds, byQueryId }
}

function matchQuery(
  query: PlanQueryGroup,
  cases: PlanCaseRecord[],
  folders: FolderNode[],
): PlanCaseRecord[] {
  if (query.type === 'static') {
    const ids = new Set(query.caseIds ?? [])
    return cases.filter((c) => ids.has(c.id))
  }
  if (query.type === 'folder') {
    const allowed = allowedFolderIdsForQuery(folders, query.folderIds)
    return cases.filter((c) => allowed.has(c.folderId ?? null))
  }
  if (query.type === 'condition') {
    const conditions = query.conditions ?? []
    if (conditions.length === 0) return []
    const groupSet = wrapFlatConditions(conditions)
    return cases.filter((c) => evaluateFilterGroupSet(c, groupSet, PLAN_EVAL_OPTIONS))
  }
  return []
}
