import {
  getActiveJiraIntegrationForProject,
  getProjectJiraIntegrationStatus,
  resolveJiraCredentialsForIntegration,
  type ProjectJiraItemType,
  type ProjectJiraIntegrationStatus,
} from '@testlane/db/services/admin-jira-integration'
import { resolveJiraAdapter } from './adapter'
import type { JiraAdapter } from './types'

export interface ResolvedProjectJiraAdapter {
  status: ProjectJiraIntegrationStatus
  adapter: JiraAdapter | null
  mockMode: boolean
}

export async function resolveProjectJiraAdapter(
  projectId: string,
  itemType: ProjectJiraItemType,
): Promise<ResolvedProjectJiraAdapter> {
  const status = await getProjectJiraIntegrationStatus(projectId)
  const mockMode = process.env.TESTLANE_JIRA_USE_MOCK === '1'

  if (!status.configured || !status.active) {
    return { status, adapter: null, mockMode }
  }
  if (itemType === 'requirements' && !status.enabledForRequirements) {
    return { status, adapter: null, mockMode }
  }
  if (itemType === 'defects' && !status.enabledForDefects) {
    return { status, adapter: null, mockMode }
  }

  const active = await getActiveJiraIntegrationForProject(projectId)
  if (!active) {
    return { status, adapter: null, mockMode }
  }

  const credentials = await resolveJiraCredentialsForIntegration(active.integration)
  return {
    status,
    adapter: resolveJiraAdapter(credentials, process.env),
    mockMode,
  }
}
