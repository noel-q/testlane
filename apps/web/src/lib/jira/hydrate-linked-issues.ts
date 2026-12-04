/**
 * VF-33k — overlay Jira summary/status onto local mirror rows.
 *
 * Local `requirements`/`defects` rows stay as join-table anchors. List reads
 * still start from those rows (pagination, FKs) but displayed title/status
 * come from a batched `key in (...)` JQL lookup when Jira is configured.
 * If Jira is down or unscoped, the last cached external_* fields are kept.
 */

import { resolveProjectJiraAdapter } from './resolve-project-adapter'
import type { JiraIssueSummary } from './types'
import type { ProjectJiraItemType } from '@testlane/db/services/admin-jira-integration'

export async function hydrateLinkedIssueSnapshots(
  projectId: string,
  itemType: ProjectJiraItemType,
  keys: Array<string | null | undefined>,
): Promise<Map<string, JiraIssueSummary>> {
  const unique = [...new Set(keys.map((k) => k?.trim()).filter((k): k is string => Boolean(k)))]
  if (unique.length === 0) return new Map()

  try {
    const resolved = await resolveProjectJiraAdapter(projectId, itemType)
    if (!resolved.adapter) return new Map()
    const issues = await resolved.adapter.getIssuesByKeys(unique)
    return new Map(issues.map((issue) => [issue.key, issue]))
  } catch {
    return new Map()
  }
}

// The pure overlay and cache-patch helpers live in a module without database imports, so they can be unit tested.
export {
  applyJiraSnapshot,
  snapshotCachePatch,
  snapshotCachePatchIfChanged,
  type JiraMirrorCachePatch,
} from './jira-snapshot'
