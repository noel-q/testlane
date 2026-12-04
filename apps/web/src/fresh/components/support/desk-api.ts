/**
 * N-WI-22 (support desk): the desk's one door to the ticket API. Everything comes from the typed client
 * (`@/lib/testlane/support-client`), which re-exports the contract's shapes and constants
 * (`@testlane/db/support/contract`). Nothing else in the desk names a URL.
 */
import type { SupportStanding, Ticket } from '@/lib/testlane/support-client'

export * from '@/lib/testlane/support-client'

/** `me.support` and a user row's `support`: null when the user isn't support staff. */
export type UserSupport = SupportStanding | null
export type TicketAllowed = Ticket['allowed']
