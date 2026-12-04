import type { ReactNode } from 'react'
import { getServerSession } from 'next-auth/next'
import { redirect } from 'next/navigation'
import { getSupportActor } from '@testlane/db/services/support'
import { authOptions } from '@/lib/auth/auth-options'
import { SupportShell } from '@/fresh/components/support/SupportShell'
import { SupportRecorderInstaller } from '@/fresh/components/support/SupportRecorderInstaller'
import { ReportIssueHost } from '@/fresh/components/support/ReportIssueDialog'
import { UnsavedChangesProvider } from '@/fresh/components/UnsavedChangesGuard'
import { FreshProvider } from '@/fresh/data/FreshProvider'
import '@/fresh/styles/fresh.css'
import '@/fresh/styles/admin.css'
import '@/fresh/styles/support-report.css'
import '@/fresh/styles/support.css'

/**
 * N-WI-22: the support desk, outside any project (not under `(app)`, whose `[projectKey]` shell
 * would read `support` as a project key). The gate is on the server, like /admin's: an active user with the
 * support flag, or an active Super Admin (who always counts as support, Noel 2026-11-25; `effectiveSupport`).
 * An org role alone never lets anyone in.
 */
export default async function SupportLayout({ children }: { children: ReactNode }) {
  const session = await getServerSession(authOptions)
  if (!session?.user) {
    redirect('/login?callbackUrl=%2Fsupport')
  }
  const actor = await getSupportActor(session.user.id)
  if (!actor?.support) {
    redirect('/admin-forbidden')
  }

  return (
    // allowNoProjects: support works across orgs and needs no project.
    <FreshProvider allowNoProjects>
      <UnsavedChangesProvider>
        {/* N-BUG-76: Report an issue (the user menu, an error toast's "Report this") opens here too. */}
        <SupportRecorderInstaller />
        <SupportShell>{children}</SupportShell>
        <ReportIssueHost />
      </UnsavedChangesProvider>
    </FreshProvider>
  )
}
