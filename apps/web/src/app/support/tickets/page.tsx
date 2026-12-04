import { Suspense } from 'react'
import { SupportTicketList } from '@/fresh/components/support/SupportTicketList'

export default function SupportTicketsPage() {
  return (
    <Suspense fallback={null}>
      <SupportTicketList />
    </Suspense>
  )
}
