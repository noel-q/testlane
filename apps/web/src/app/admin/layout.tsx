import type { ReactNode } from 'react'
import { getServerSession } from 'next-auth/next'
import { redirect } from 'next/navigation'
import { getActorOrgAccess, isOrgAdminLevel } from '@testlane/db/rbac/assert-min-role'
import { authOptions } from '@/lib/auth/auth-options'
import { AdminShell } from '@/fresh/components/admin/AdminShell'
import { SupportRecorderInstaller } from '@/fresh/components/support/SupportRecorderInstaller'
import { ReportIssueHost } from '@/fresh/components/support/ReportIssueDialog'
import { UnsavedChangesProvider } from '@/fresh/components/UnsavedChangesGuard'
import { FreshProvider } from '@/fresh/data/FreshProvider'
import '@/fresh/styles/fresh.css'
import '@/fresh/styles/admin.css'
import '@/fresh/styles/support-report.css'

/** ADMN-16/18: role-gate the whole /admin/* tree — Administrator-or-better via role_definitions.level. */
export default async function AdminLayout({ children }: { children: ReactNode }) {
  const session = await getServerSession(authOptions)
  if (!session?.user) {
    redirect('/login?callbackUrl=%2Fadmin')
  }
  const access = await getActorOrgAccess(session.user.id)
  if (!access?.isActive || !isOrgAdminLevel(access.level)) {
    redirect('/admin-forbidden')
  }

  return (
    <FreshProvider>
      <UnsavedChangesProvider>
        {/* N-BUG-76: Report an issue (the user menu, an error toast's "Report this") opens here too. */}
        <SupportRecorderInstaller />
        <AdminShell>{children}</AdminShell>
        <ReportIssueHost />
      </UnsavedChangesProvider>
    </FreshProvider>
  )
}
