/**
 * N-WI-22 (support desk): what the SLA chip says and its colour, from the server's clocks only.
 * The chip shows the clock that matters: first response until it is met, then resolution. Colour
 * comes from the server's `state` and `percentUsed`, never recomputed here: neutral below 75,
 * amber at 75 or more, red when breached. "Due in" is calendar time to `dueAt`, for display, whatever kind
 * of target the server counted (business hours, or P1's calendar hours): the chip never works out a due time.
 * A closed or cancelled ticket's clocks have stopped, so it has no chip (`slaChipView` returns null).
 */
import type { Priority, SlaClock, TicketState } from '@testlane/db/support/contract'

export type SlaTone = 'neutral' | 'amber' | 'red'
export type SlaChipView = { label: string; tone: SlaTone; clock: 'first_response' | 'resolution' }

export const SLA_AMBER_PERCENT = 75

/** "3d 4h", "2h 15m", "40m": calendar time, largest two units, zero parts dropped. */
export function formatSpan(ms: number): string {
  const totalMin = Math.max(0, Math.floor(ms / 60_000))
  const d = Math.floor(totalMin / (24 * 60))
  const h = Math.floor((totalMin % (24 * 60)) / 60)
  const m = totalMin % 60
  if (d > 0) return h > 0 ? `${d}d ${h}h` : `${d}d`
  if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`
  return `${Math.max(m, 1)}m`
}

export function slaTone(clock: SlaClock): SlaTone {
  if (clock.state === 'breached') return 'red'
  if (clock.state === 'met' || clock.state === 'none') return 'neutral'
  if (clock.percentUsed !== null && clock.percentUsed >= SLA_AMBER_PERCENT) return 'amber'
  return 'neutral'
}

export function slaChipView(
  sla: { firstResponse: SlaClock; resolution: SlaClock },
  priority: Priority,
  now: Date,
  ticketState?: TicketState,
): SlaChipView | null {
  if (ticketState === 'closed' || ticketState === 'cancelled') return null
  // The first response is done once staff replied, on time (`met`) or late (`breached` with `metAt` set).
  const firstDone = sla.firstResponse.metAt !== null || sla.firstResponse.state === 'met' || sla.resolution.state === 'met'
  const which = firstDone ? 'resolution' : 'first_response'
  const clock = firstDone ? sla.resolution : sla.firstResponse
  const tone = slaTone(clock)
  let text: string
  switch (clock.state) {
    case 'none':
      text = 'no target'
      break
    case 'paused':
      text = 'paused'
      break
    case 'met':
      text = 'met'
      break
    case 'breached':
      text = clock.dueAt ? `${formatSpan(now.getTime() - new Date(clock.dueAt).getTime())} overdue` : 'overdue'
      break
    case 'running': {
      if (!clock.dueAt) {
        text = 'no target'
        break
      }
      const left = new Date(clock.dueAt).getTime() - now.getTime()
      text = left > 0 ? `due in ${formatSpan(left)}` : 'due now'
      break
    }
  }
  return { label: `${priority} · ${text}`, tone, clock: which }
}
