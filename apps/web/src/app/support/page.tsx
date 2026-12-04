import { redirect } from 'next/navigation'

export default function SupportIndexPage() {
  redirect('/support/tickets?queue=new')
}
