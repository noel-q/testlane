import { LegacyRouteRedirect } from '@/fresh/components/LegacyRouteRedirect'

/** N-WI-22: `/help` (ticket emails link to `/help?tab=tickets&ticket=SUP-<n>`) opens the project's Help, query kept. */
export default function HelpPage() {
  return <LegacyRouteRedirect module="help" keepQuery />
}
