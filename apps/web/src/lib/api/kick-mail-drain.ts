import { after } from 'next/server'
import { kickDrainOutbox } from '@testlane/db/services/email'

/**
 * Send queued email after the HTTP response is sent (N-WI-1).
 * One-shot kick, not a timer: drains coalesce inside EmailService, and the
 * scheduler tick's mail.drain job stays the retry and catch-up path.
 * Call only after the service call that queued the email succeeded.
 */
export function scheduleMailDrain(): void {
  after(() => kickDrainOutbox())
}
