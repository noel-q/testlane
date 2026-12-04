import type { ReactNode } from 'react'
import { getServerSession } from 'next-auth/next'
import { redirect } from 'next/navigation'
import { getActorOrgAccess } from '@testlane/db/rbac/assert-min-role'
import { authOptions } from '@/lib/auth/auth-options'
import { AccountShell } from '@/fresh/components/account/AccountShell'
import { SupportRecorderInstaller } from '@/fresh/components/support/SupportRecorderInstaller'
import { ReportIssueHost } from '@/fresh/components/support/ReportIssueDialog'
import { UnsavedChangesProvider } from '@/fresh/components/UnsavedChangesGuard'
import { FreshProvider } from '@/fresh/data/FreshProvider'
import '@/fresh/styles/fresh.css'
import '@/fresh/styles/admin.css'
import '@/fresh/styles/support-report.css'

/**
 * BUG-232: My Profile and My Account, for every signed-in, active user whatever their role.
 * The middleware already sends a signed-out visitor to /login with this path as callbackUrl;
 * this is the server-side backstop. The Admin gate (app/admin/layout.tsx) is unchanged.
 */
export default async function AccountLayout({ children }: { children: ReactNode }) {
  const session = await getServerSession(authOptions)
  if (!session?.user) {
    redirect('/login?callbackUrl=%2Faccount')
  }
  const access = await getActorOrgAccess(session.user.id)
  if (!access?.isActive) {
    redirect('/login')
  }

  return (
    // allowNoProjects: a user on no project still reaches their own profile and account (BUG-232).
    <FreshProvider allowNoProjects>
      <UnsavedChangesProvider>
        {/* N-BUG-76: Report an issue (the user menu, an error toast's "Report this") opens here too. */}
        <SupportRecorderInstaller />
        <AccountShell>{children}</AccountShell>
        <ReportIssueHost />
      </UnsavedChangesProvider>
    </FreshProvider>
  )
}
