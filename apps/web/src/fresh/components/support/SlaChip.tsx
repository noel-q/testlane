'use client'

import type { Priority, SlaClock, TicketState } from '@testlane/db/support/contract'
import { slaChipView } from './sla-chip'

/**
 * N-WI-22: the SLA in one chip ("P2 · due in 3d 4h"). Colour comes from the server's clock state and
 * `percentUsed` (see `slaChipView`); the title says which clock it is.
 */
export function SlaChip({
  sla,
  priority,
  now,
  ticketState,
}: {
  sla: { firstResponse: SlaClock; resolution: SlaClock }
  priority: Priority
  now?: Date
  /** Closed or cancelled: the clocks have stopped and no chip shows. */
  ticketState?: TicketState
}) {
  const view = slaChipView(sla, priority, now ?? new Date(), ticketState)
  if (!view) return <span className="support-sub" data-tone="none">—</span>
  const clockName = view.clock === 'first_response' ? 'First response' : 'Resolution'
  return (
    <span className={`sla-chip sla-${view.tone}`} title={`${clockName} SLA`} data-tone={view.tone}>
      {view.label}
    </span>
  )
}
