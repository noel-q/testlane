import { getServerSession } from 'next-auth/next'
import { redirect } from 'next/navigation'
import { getActorOrgAccess } from '@testlane/db/rbac/assert-min-role'
import { authOptions } from '@/lib/auth/auth-options'
import { AdminAutomationPageContent } from '@/fresh/components/admin/pages/AdminAutomationPageContent'

/** WI-113: Automation is for Super Admins only, checked here and not only by the hidden link. */
export default async function AdminAutomationPage() {
  const session = await getServerSession(authOptions)
  if (!session?.user) redirect('/login?callbackUrl=%2Fadmin%2Fautomation')
  const access = await getActorOrgAccess(session.user.id)
  if (!access?.isActive || !access.isSuperAdmin) redirect('/admin-forbidden')
  return <AdminAutomationPageContent />
}
