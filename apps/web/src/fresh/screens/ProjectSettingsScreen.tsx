'use client'

import { usePathname } from 'next/navigation'
import { AdminProjectPanel } from '../components/admin/AdminProjectPanel'
import { FreshTopbar } from '../components/FreshTopbar'
import { GuardedLink } from '../components/UnsavedChangesGuard'
import type { Project } from '../data/demo-model'
import { useFresh } from '../data/FreshProvider'
import { useRealProjectRole } from '../hooks/useRealProjectRole'
import { projectBreadcrumbs } from '../lib/project-breadcrumbs'
import { projectPath } from '../lib/project-routes'

/**
 * BUG-233: the active project's settings for anyone with projects.edit on it (a Project Administrator
 * there, an Administrator, a Super Admin). Reuses Admin › Projects' panel as a page; the server
 * checks projects.edit on every write.
 */
export function ProjectSettingsScreen() {
  const { activeProject } = useFresh()
  // BUG-280: the same project-switch guard as Test Cases, Plans and Runs (testlane-shared §3): while the URL's
  // project isn't the active one yet, the top bar only, never the previous project's name or settings.
  const pathname = usePathname()
  const urlProjectKey = pathname.split('/').filter(Boolean)[0]?.toUpperCase() ?? ''
  const projectMismatch = !!urlProjectKey && urlProjectKey !== activeProject.key.toUpperCase()

  if (projectMismatch) {
    return (
      <div className="view">
        <FreshTopbar breadcrumbs={[]} showSearch={false} />
      </div>
    )
  }

  return (
    <div className="view">
      <FreshTopbar
        breadcrumbs={projectBreadcrumbs(activeProject.key, activeProject.name, 'settings', 'Project settings')}
        showSearch={false}
      />
      {/* Keyed by project so a project switch starts from "not loaded", never the last project's role. */}
      <ProjectSettingsBody key={activeProject.id} project={activeProject} />
    </div>
  )
}

function ProjectSettingsBody({ project }: { project: Project }) {
  const { loaded, canManageProjects } = useRealProjectRole(project.id)
  if (!loaded) return null
  if (!canManageProjects) {
    return (
      <div className="screen-wrap">
        <div className="empty-state on">
          <div className="empty-card">
            <i className="ti ti-lock" />
            <div className="empty-title">You don&apos;t have access to this project&apos;s settings.</div>
            <GuardedLink href={projectPath(project.key, 'dashboard')} className="btn">
              Go to the Dashboard
            </GuardedLink>
          </div>
        </div>
      </div>
    )
  }
  return <AdminProjectPanel project={project} variant="page" />
}
