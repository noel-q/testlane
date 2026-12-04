import { SupportTicketPage } from '@/fresh/components/support/SupportTicketPage'

type PageProps = { params: Promise<{ ticketRef: string }> }

export default async function SupportTicketRoute({ params }: PageProps) {
  const { ticketRef } = await params
  return <SupportTicketPage ticketRef={decodeURIComponent(ticketRef)} />
}
