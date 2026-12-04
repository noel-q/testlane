import type { SupportStanding } from '@testlane/db/support/contract'

/** N-WI-22: "SDA" or "SE" (and "Lead") beside a flagged user's role in Admin › Users. */
export function SupportBadge({ support }: { support: SupportStanding | null | undefined }) {
  if (!support) return null
  const label = `${support.tier === 'se' ? 'SE' : 'SDA'}${support.lead ? ' · Lead' : ''}`
  return (
    <span className="admin-support-badge" title="Support desk access" data-support={label}>
      {label}
    </span>
  )
}
