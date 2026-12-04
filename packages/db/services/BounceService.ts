/**
 * BounceService.ts
 * Testlane — Mail Phase 4a
 *
 * IMAP poll of the dedicated bounce mailbox. Parses DSNs / complaint reports,
 * correlates Original-Message-ID → email_messages.message_id, marks the row,
 * and (for hard bounce / complaint only) calls suppressEmail.
 *
 * Soft bounces / delays are recorded on the row but never suppress.
 *
 * Idempotency: primary = IMAP \Seen after processing; secondary = skip when
 * email_messages.bounced_at is already set (covers re-fetch if \Seen failed).
 *
 * Kept as a sibling of EmailService rather than growing that file — inbound
 * IMAP/MIME is a different concern from the outbox drain.
 */

import { ImapFlow } from 'imapflow'
import { eq, or } from 'drizzle-orm'
import { simpleParser, type ParsedMail, type Attachment } from 'mailparser'
import { emailMessages } from '../schema'
import { db } from '../src/index'
import { logger } from '../src/logger'
import {
  BounceConfigError,
  loadBounceImapConfig,
  type BounceImapConfig,
} from '../src/mail/bounce-config'
import { normaliseEmail, suppressEmail, auditEmail } from './EmailService'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type BounceKind = 'hard_bounce' | 'soft_bounce' | 'complaint'

export interface BounceScanResult {
  configured: boolean
  scanned: number
  hardBounces: number
  complaints: number
  softBounces: number
  unmatched: number
  skipped: number
  errors: number
}

type ClassifiedReport =
  | {
      kind: BounceKind
      originalMessageId: string | null
      recipient: string | null
    }
  | { kind: 'ignored' }
  | { kind: 'unparseable' }

// ---------------------------------------------------------------------------
// Message-ID normalisation
// ---------------------------------------------------------------------------

/** Strip whitespace and surrounding angle brackets for comparison. */
export function normaliseMessageId(raw: string): string {
  return raw.trim().replace(/^<|>$/g, '').trim().toLowerCase()
}

function messageIdCandidates(raw: string): string[] {
  const normalised = normaliseMessageId(raw)
  if (!normalised) return []
  const withBrackets = `<${normalised}>`
  // nodemailer may store either form; keep both plus the raw trim.
  return Array.from(new Set([normalised, withBrackets, raw.trim()]))
}

// ---------------------------------------------------------------------------
// DSN / ARF parsing
// ---------------------------------------------------------------------------

function attachmentText(att: Attachment): string {
  if (!att.content) return ''
  if (Buffer.isBuffer(att.content)) return att.content.toString('utf8')
  if (typeof att.content === 'string') return att.content
  return ''
}

function parseDsnFields(text: string): {
  action: string | null
  status: string | null
  recipient: string | null
  originalMessageId: string | null
} {
  let action: string | null = null
  let status: string | null = null
  let recipient: string | null = null
  let originalMessageId: string | null = null

  for (const line of text.split(/\r?\n/)) {
    const idx = line.indexOf(':')
    if (idx <= 0) continue
    const key = line.slice(0, idx).trim().toLowerCase()
    const value = line.slice(idx + 1).trim()
    if (!value) continue

    if (key === 'action') action = value.toLowerCase()
    else if (key === 'status') status = value
    else if (key === 'final-recipient' || key === 'original-recipient') {
      // "rfc822; user@example.com" or bare address
      const semi = value.indexOf(';')
      const addr = (semi >= 0 ? value.slice(semi + 1) : value).trim()
      if (addr && !recipient) recipient = addr
    } else if (key === 'original-message-id') {
      originalMessageId = value
    }
  }

  return { action, status, recipient, originalMessageId }
}

function parseArfFields(text: string): {
  feedbackType: string | null
  recipient: string | null
  originalMessageId: string | null
} {
  let feedbackType: string | null = null
  let recipient: string | null = null
  let originalMessageId: string | null = null

  for (const line of text.split(/\r?\n/)) {
    const idx = line.indexOf(':')
    if (idx <= 0) continue
    const key = line.slice(0, idx).trim().toLowerCase()
    const value = line.slice(idx + 1).trim()
    if (!value) continue

    if (key === 'feedback-type') feedbackType = value.toLowerCase()
    else if (key === 'original-rcpt-to' || key === 'original-recipient') {
      const semi = value.indexOf(';')
      const addr = (semi >= 0 ? value.slice(semi + 1) : value).trim()
      if (addr && !recipient) recipient = addr
    } else if (key === 'original-mail-from') {
      // ignore envelope from
    } else if (key === 'message-id' || key === 'original-message-id') {
      originalMessageId = value
    }
  }

  return { feedbackType, recipient, originalMessageId }
}

function extractEmbeddedMessageId(parsed: ParsedMail): string | null {
  // message/rfc822 attachment — mailparser may nest as attachment with .message
  for (const att of parsed.attachments ?? []) {
    const ct = (att.contentType || '').toLowerCase()
    if (ct === 'message/rfc822' || ct === 'text/rfc822-headers') {
      const text = attachmentText(att)
      const m = text.match(/^message-id:\s*(.+)$/im)
      if (m?.[1]) return m[1].trim()
    }
  }
  return null
}

function isPermanentFailureStatus(status: string | null): boolean {
  if (!status) return false
  // RFC 3463: class.subject.detail — class 5 = permanent
  return /^5(\.|$)/.test(status.trim())
}

function isTransientFailureStatus(status: string | null): boolean {
  if (!status) return false
  return /^4(\.|$)/.test(status.trim())
}

/**
 * Classify a parsed inbound message as hard bounce, soft bounce, complaint,
 * ignored (not a report), or unparseable (looks like a report but incomplete).
 */
export function classifyBounceMessage(parsed: ParsedMail): ClassifiedReport {
  const contentType = String(parsed.headers.get('content-type') ?? '').toLowerCase()
  const attachments = parsed.attachments ?? []

  // --- Abuse Reporting Format (complaint / FBL) ---
  const feedbackAtt = attachments.find((a) =>
    (a.contentType || '').toLowerCase().includes('feedback-report'),
  )
  if (
    feedbackAtt ||
    contentType.includes('report-type=feedback-report') ||
    contentType.includes('report-type="feedback-report"')
  ) {
    const fields = parseArfFields(
      feedbackAtt ? attachmentText(feedbackAtt) : parsed.text || '',
    )
    const originalMessageId =
      fields.originalMessageId || extractEmbeddedMessageId(parsed)
    return {
      kind: 'complaint',
      originalMessageId,
      recipient: fields.recipient,
    }
  }

  // --- Delivery Status Notification ---
  const dsnAtt = attachments.find((a) =>
    (a.contentType || '').toLowerCase().includes('delivery-status'),
  )
  const looksLikeDsn =
    Boolean(dsnAtt) ||
    contentType.includes('report-type=delivery-status') ||
    contentType.includes('report-type="delivery-status"') ||
    contentType.includes('multipart/report')

  if (!looksLikeDsn) {
    // Some testlanes send a plain text bounce without multipart/report.
    const text = parsed.text || ''
    if (
      /\bAction:\s*failed\b/i.test(text) ||
      /\bStatus:\s*5\./i.test(text) ||
      /\bAction:\s*delayed\b/i.test(text)
    ) {
      const fields = parseDsnFields(text)
      return classifyFromDsnFields(fields, extractEmbeddedMessageId(parsed))
    }
    return { kind: 'ignored' }
  }

  const fields = parseDsnFields(
    dsnAtt ? attachmentText(dsnAtt) : parsed.text || '',
  )
  const originalMessageId =
    fields.originalMessageId || extractEmbeddedMessageId(parsed)
  return classifyFromDsnFields({ ...fields, originalMessageId }, null)
}

function classifyFromDsnFields(
  fields: {
    action: string | null
    status: string | null
    recipient: string | null
    originalMessageId: string | null
  },
  fallbackMessageId: string | null,
): ClassifiedReport {
  const originalMessageId = fields.originalMessageId || fallbackMessageId
  const action = fields.action

  if (action === 'failed' || isPermanentFailureStatus(fields.status)) {
    return {
      kind: 'hard_bounce',
      originalMessageId,
      recipient: fields.recipient,
    }
  }

  if (
    action === 'delayed' ||
    action === 'expanded' ||
    action === 'testlaneed' ||
    action === 'delivered' ||
    isTransientFailureStatus(fields.status)
  ) {
    return {
      kind: 'soft_bounce',
      originalMessageId,
      recipient: fields.recipient,
    }
  }

  // Looks like a DSN but we couldn't classify — treat as unparseable.
  if (action || fields.status) {
    return { kind: 'unparseable' }
  }
  return { kind: 'ignored' }
}

// ---------------------------------------------------------------------------
// Correlation + apply
// ---------------------------------------------------------------------------

async function findMessageBySmtpId(smtpMessageId: string) {
  const candidates = messageIdCandidates(smtpMessageId)
  if (candidates.length === 0) return null

  const [row] = await db
    .select({
      id: emailMessages.id,
      orgId: emailMessages.orgId,
      toAddress: emailMessages.toAddress,
      messageId: emailMessages.messageId,
      bouncedAt: emailMessages.bouncedAt,
      bounceType: emailMessages.bounceType,
      templateKey: emailMessages.templateKey,
    })
    .from(emailMessages)
    .where(
      or(...candidates.map((c) => eq(emailMessages.messageId, c))),
    )
    .limit(1)

  return row ?? null
}

async function applyBounce(input: {
  kind: BounceKind
  smtpMessageId: string | null
  recipient: string | null
}): Promise<
  | 'hard_bounce'
  | 'complaint'
  | 'soft_bounce'
  | 'unmatched'
  | 'skipped'
> {
  if (!input.smtpMessageId) return 'unmatched'

  const row = await findMessageBySmtpId(input.smtpMessageId)
  if (!row) return 'unmatched'

  // App-level idempotency: already correlated — do not re-suppress / re-count.
  if (row.bouncedAt) return 'skipped'

  const now = new Date()
  await db
    .update(emailMessages)
    .set({
      bouncedAt: now,
      bounceType: input.kind,
    })
    .where(eq(emailMessages.id, row.id))

  const recipientRaw = input.recipient || row.toAddress
  const recipient = normaliseEmail(recipientRaw)

  if (input.kind === 'hard_bounce') {
    await suppressEmail({
      email: recipient,
      reason: 'hard_bounce',
      notes: `DSN hard bounce for email_messages.id=${row.id}`,
      createdBy: null,
    })
    await auditEmail({
      action: 'email.bounced',
      messageId: row.id,
      orgId: row.orgId,
      actorId: null,
      newValue: {
        templateKey: row.templateKey,
        to: row.toAddress,
        status: 'sent',
        bounceType: 'hard_bounce',
        suppressed: true,
      },
      metadata: {
        reason: 'hard_bounce',
        // SMTP Message-ID presence only — never the raw id or DSN body.
        correlated: true,
      },
    })
    return 'hard_bounce'
  }

  if (input.kind === 'complaint') {
    await suppressEmail({
      email: recipient,
      reason: 'complaint',
      notes: `Complaint/FBL for email_messages.id=${row.id}`,
      createdBy: null,
    })
    await auditEmail({
      action: 'email.bounced',
      messageId: row.id,
      orgId: row.orgId,
      actorId: null,
      newValue: {
        templateKey: row.templateKey,
        to: row.toAddress,
        status: 'sent',
        bounceType: 'complaint',
        suppressed: true,
      },
      metadata: {
        reason: 'complaint',
        correlated: true,
      },
    })
    return 'complaint'
  }

  // soft_bounce — record only, never suppress
  return 'soft_bounce'
}

// ---------------------------------------------------------------------------
// Scan entry point
// ---------------------------------------------------------------------------

export async function scanBounces(
  configOverride?: BounceImapConfig,
): Promise<BounceScanResult> {
  const empty = (): BounceScanResult => ({
    configured: false,
    scanned: 0,
    hardBounces: 0,
    complaints: 0,
    softBounces: 0,
    unmatched: 0,
    skipped: 0,
    errors: 0,
  })

  let config: BounceImapConfig
  try {
    const loaded = configOverride ?? loadBounceImapConfig()
    if (!loaded) return empty()
    config = loaded
  } catch (err) {
    if (err instanceof BounceConfigError) throw err
    throw err
  }

  const result: BounceScanResult = {
    configured: true,
    scanned: 0,
    hardBounces: 0,
    complaints: 0,
    softBounces: 0,
    unmatched: 0,
    skipped: 0,
    errors: 0,
  }

  const client = new ImapFlow({
    host: config.host,
    port: config.port,
    secure: config.secure,
    auth: { user: config.user, pass: config.password },
    logger: false,
  })

  try {
    await client.connect()
    const lock = await client.getMailboxLock(config.mailbox)
    try {
      // Collect first — IMAP forbids overlapping commands while a FETCH
      // iterator is open (messageFlagsAdd inside the loop → hang / "Connection
      // not available" on GreenMail and many servers).
      const pending: Array<{ uid: number; source: Buffer }> = []
      for await (const msg of client.fetch(
        { seen: false },
        { source: true, uid: true },
      )) {
        if (msg.uid == null) continue
        pending.push({
          uid: msg.uid,
          source: msg.source
            ? Buffer.isBuffer(msg.source)
              ? msg.source
              : Buffer.from(msg.source)
            : Buffer.alloc(0),
        })
      }

      for (const msg of pending) {
        result.scanned += 1
        const { uid } = msg
        try {
          if (!msg.source.length) {
            result.errors += 1
            logger.warn('mail:bounce: message had no source', { uid })
            await client.messageFlagsAdd({ uid }, ['\\Seen'], { uid: true })
            continue
          }

          const parsed = await simpleParser(msg.source)
          const classified = classifyBounceMessage(parsed)

          if (classified.kind === 'ignored') {
            // Phase 4b: leave non-DSN/ARF unseen so reply scan can claim
            // reply+token@ messages in the shared bounce mailbox. Do not mark
            // \Seen here — that would steal replies from the reply path.
            continue
          }

          if (classified.kind === 'unparseable') {
            result.unmatched += 1
            logger.warn('mail:bounce: unparseable DSN', { uid })
            await client.messageFlagsAdd({ uid }, ['\\Seen'], { uid: true })
            continue
          }

          const outcome = await applyBounce({
            kind: classified.kind,
            smtpMessageId: classified.originalMessageId,
            recipient: classified.recipient,
          })

          if (outcome === 'hard_bounce') result.hardBounces += 1
          else if (outcome === 'complaint') result.complaints += 1
          else if (outcome === 'soft_bounce') result.softBounces += 1
          else if (outcome === 'unmatched') {
            result.unmatched += 1
            logger.warn('mail:bounce: unmatched Message-ID', {
              uid,
              kind: classified.kind,
              // Never log the raw Message-ID string into audit; warn log is
              // operator-only and omits recipient / body on purpose.
              hasMessageId: Boolean(classified.originalMessageId),
            })
          } else if (outcome === 'skipped') result.skipped += 1

          await client.messageFlagsAdd({ uid }, ['\\Seen'], { uid: true })
        } catch (err) {
          result.errors += 1
          logger.error('mail:bounce: failed processing message', {
            uid,
            reason: err instanceof Error ? err.message : String(err),
          })
          // Still mark seen to avoid a poison-pill loop; operator can re-queue
          // by clearing \Seen if they need a retry.
          try {
            await client.messageFlagsAdd({ uid }, ['\\Seen'], { uid: true })
          } catch {
            /* ignore */
          }
        }
      }
    } finally {
      lock.release()
    }
  } finally {
    try {
      await client.logout()
    } catch {
      client.close()
    }
  }

  return result
}
