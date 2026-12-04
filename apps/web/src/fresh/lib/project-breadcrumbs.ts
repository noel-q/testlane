import type { Breadcrumb } from '../components/FreshTopbar'
import type { ModuleSlug } from './project-routes'
import { projectPath } from './project-routes'

/**
 * Standard project trail. Last crumb is the current page (unlinked).
 * Every earlier crumb uses `projectPath` — never string-concatenated, never a hardcoded DP.
 */
export function projectBreadcrumbs(
  projectKey: string,
  projectName: string,
  module: ModuleSlug,
  moduleLabel: string,
  entityLabel?: string,
): Breadcrumb[] {
  const dashboardHref = projectPath(projectKey, 'dashboard')
  if (module === 'dashboard' && !entityLabel) {
    return [{ label: 'Dashboard' }]
  }
  const crumbs: Breadcrumb[] = [
    { label: 'Dashboard', href: dashboardHref },
    { label: projectName, href: dashboardHref },
  ]
  if (entityLabel) {
    crumbs.push({ label: moduleLabel, href: projectPath(projectKey, module) })
    crumbs.push({ label: entityLabel })
  } else {
    crumbs.push({ label: moduleLabel })
  }
  return crumbs
}
