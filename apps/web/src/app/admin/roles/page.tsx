import { Suspense } from 'react'
import { AdminRolesPageContent } from '@/fresh/components/admin/pages/AdminRolesPageContent'

export default function AdminRolesPage() {
  // The page reads `?role=` with useSearchParams, which needs a Suspense boundary for the static build.
  return (
    <Suspense fallback={null}>
      <AdminRolesPageContent />
    </Suspense>
  )
}
