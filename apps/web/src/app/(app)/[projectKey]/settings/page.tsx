import '@/fresh/styles/admin.css'
import { ProjectSettingsScreen } from '@/fresh/screens/ProjectSettingsScreen'

/**
 * BUG-233: the active project's settings as a page in the main app, for anyone with projects.edit on
 * the project. Administrators also reach every project's settings from Admin › Projects (CONSOL-01).
 */
export default function ProjectSettingsPage() {
  return <ProjectSettingsScreen />
}
