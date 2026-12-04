/**
 * ReplyService.ts
 * Testlane — Mail Phase 4b (log-only replies)
 *
 * IMAP poll of the shared bounce mailbox (same MAIL_BOUNCE_IMAP_* config).
 * DSN/ARF messages are left unseen for BounceService; everything else is
 * considered for reply+<token>@ correlation.
 *
 * Persistence into email_replies + admin list (Part C). Audit in Part D.
 */

import { ImapFlow } from 'imapflow'
import { desc, eq, isNull, or, sql } from 'drizzle-orm'
import { simpleParser, type ParsedMail, type AddressObject } from 'mailparser'
import { emailMessages, emailReplies } from '../schema'
import { db } from '../src/index'
import { logger } from '../src/logger'
import {
  BounceConfigError,
  loadBounceImapConfig,
  type BounceImapConfig,
} from '../src/mail/bounce-config'
import { createId } from '../src/utils/id'
import { classifyBounceMessage } from './BounceService'
import { auditEmail, normaliseEmail } from './EmailService'
import { getActorOrgAccess, isOrgAdminLevel } from '../src/rbac/assert-min-role'

/** Plain-text body cap for log-only storage. */
export const REPLY_BODY_TEXT_MAX = 8_000

export class ReplyServiceError extends Error {
  constructor(
    message: string,
    public readonly code: 'INSUFFICIENT_PERMISSIONS',
  ) {
    super(message)
    this.name = 'ReplyServiceError'
  }
}

async function assertGlobalAdmin(actorId: string): Promise<{ orgId: string; isSuperAdmin: boolean }> {
  const actor = await getActorOrgAccess(actorId)

  if (!actor?.isActive || !isOrgAdminLevel(actor.level)) {
    throw new ReplyServiceError(
      'Insufficient permissions for this action.',
      'INSUFFICIENT_PERMISSIONS',
    )
  }
  return { orgId: actor.orgId, isSuperAdmin: actor.isSuperAdmin }
}

export interface ReplyScanResult {
  configured: boolean
  scanned: number
  captured: number
  unmatched: number
  skippedDsn: number
  skippedOther: number
  errors: number
}

export interface CapturedReplyDraft {
  emailMessageId: string
  orgId: string | null
  relatedEntityType: string | null
  relatedEntityId: string | null
  templateKey: string
  replyToken: string
  fromAddress: string
  subject: string
  bodyText: string
}

export type ReplyCaptureHandler = (draft: CapturedReplyDraft) => Promise<void>

/** Persist a correlated reply (log-only — no entity side effects). */
export async function persistCapturedReply(
  draft: CapturedReplyDraft,
): Promise<{ id: string }> {
  const id = createId()
  await db.insert(emailReplies).values({
    id,
    emailMessageId: draft.emailMessageId,
    fromAddress: draft.fromAddress,
    subject: draft.subject,
    bodyText: draft.bodyText,
    receivedAt: new Date(),
  })

  // Never put reply body / subject text into audit — ids and entity refs only.
  await auditEmail({
    action: 'email.replied',
    messageId: draft.emailMessageId,
    orgId: draft.orgId,
    actorId: null,
    newValue: {
      templateKey: draft.templateKey,
      status: 'replied',
      replyId: id,
      relatedEntityType: draft.relatedEntityType,
      relatedEntityId: draft.relatedEntityId,
    },
    metadata: {
      // Token presence only — not the token string (same caution as bounce).
      hasReplyToken: Boolean(draft.replyToken),
      fromAddress: draft.fromAddress,
    },
  })

  return { id }
}

export interface EmailReplyListItem {
  id: string
  emailMessageId: string
  fromAddress: string
  subject: string
  bodyText: string
  receivedAt: Date
  templateKey: string | null
  relatedEntityType: string | null
  relatedEntityId: string | null
  originalToAddress: string | null
}

/**
 * Admin list — same global-admin gate as Admin → Email settings
 * (resolveSessionActor + service assertGlobalAdmin). Replies are org-mail
 * forensics, not project-scoped.
 */
export async function listEmailReplies(
  actorId: string,
  input?: { limit?: number; offset?: number },
): Promise<{ items: EmailReplyListItem[]; total: number }> {
  const { orgId, isSuperAdmin } = await assertGlobalAdmin(actorId)
  const limit = Math.min(Math.max(input?.limit ?? 50, 1), 100)
  const offset = Math.max(input?.offset ?? 0, 0)
  // WI-109: replies to the org's own mail (through the reply's message); Super Admins also see system mail's.
  const inScope = isSuperAdmin
    ? or(eq(emailMessages.orgId, orgId), isNull(emailMessages.orgId))
    : eq(emailMessages.orgId, orgId)

  const [countRow] = await db
    .select({ total: sql<number>`count(*)` })
    .from(emailReplies)
    .innerJoin(emailMessages, eq(emailReplies.emailMessageId, emailMessages.id))
    .where(inScope)
  const total = Number(countRow?.total ?? 0)

  const rows = await db
    .select({
      id: emailReplies.id,
      emailMessageId: emailReplies.emailMessageId,
      fromAddress: emailReplies.fromAddress,
      subject: emailReplies.subject,
      bodyText: emailReplies.bodyText,
      receivedAt: emailReplies.receivedAt,
      templateKey: emailMessages.templateKey,
      relatedEntityType: emailMessages.relatedEntityType,
      relatedEntityId: emailMessages.relatedEntityId,
      originalToAddress: emailMessages.toAddress,
    })
    .from(emailReplies)
    .innerJoin(emailMessages, eq(emailReplies.emailMessageId, emailMessages.id))
    .where(inScope)
    .orderBy(desc(emailReplies.receivedAt), desc(emailReplies.id))
    .limit(limit)
    .offset(offset)

  return { items: rows, total }
}

const REPLY_LOCAL_RE = /^reply\+([^@\s]+)@/i

/** Extract opaque token from a To/Delivered-To style address. */
export function extractReplyToken(address: string): string | null {
  const normalised = address.trim().toLowerCase()
  // Angle-bracket form: Name <reply+tok@domain>
  const angle = normalised.match(/<([^>]+)>/)
  const bare = angle?.[1] ?? normalised
  const m = bare.match(REPLY_LOCAL_RE)
  return m?.[1] ?? null
}

function addressList(value: AddressObject | AddressObject[] | undefined): string[] {
  if (!value) return []
  const list = Array.isArray(value) ? value : [value]
  const out: string[] = []
  for (const item of list) {
    for (const a of item.value ?? []) {
      if (a.address) out.push(a.address)
    }
  }
  return out
}

function addressesFromUnknown(raw: unknown): string[] {
  if (!raw) return []
  if (typeof raw === 'string') return [raw]
  if (typeof raw === 'object' && raw !== null && 'value' in raw) {
    const value = (raw as { value?: Array<{ address?: string }> }).value
    if (Array.isArray(value)) {
      return value.map((a) => a.address).filter((a): a is string => Boolean(a))
    }
  }
  if (Array.isArray(raw)) {
    return raw.flatMap((v) => addressesFromUnknown(v))
  }
  return []
}

function collectRecipientAddresses(parsed: ParsedMail): string[] {
  const headers = parsed.headers
  const extras: string[] = []
  for (const key of ['delivered-to', 'x-original-to', 'envelope-to'] as const) {
    extras.push(...addressesFromUnknown(headers.get(key)))
  }
  return [
    ...addressList(parsed.to),
    ...addressList(parsed.cc),
    ...extras,
  ]
}

function senderAddress(parsed: ParsedMail): string | null {
  const from = addressList(parsed.from)
  if (from[0]) return normaliseEmail(from[0])
  return null
}

function cappedBodyText(parsed: ParsedMail): string {
  const raw = (parsed.text || '').replace(/\0/g, '').trim()
  if (raw.length <= REPLY_BODY_TEXT_MAX) return raw
  return `${raw.slice(0, REPLY_BODY_TEXT_MAX)}\n…[truncated]`
}

async function findMessageByReplyToken(token: string) {
  const [row] = await db
    .select({
      id: emailMessages.id,
      orgId: emailMessages.orgId,
      relatedEntityType: emailMessages.relatedEntityType,
      relatedEntityId: emailMessages.relatedEntityId,
      templateKey: emailMessages.templateKey,
      replyToken: emailMessages.replyToken,
    })
    .from(emailMessages)
    .where(eq(emailMessages.replyToken, token))
    .limit(1)
  return row ?? null
}

/**
 * Shared mailbox with BounceService (MAIL_BOUNCE_IMAP_*).
 * Why shared: one catch-all inbox already receives both DSNs and human replies
 * in plus-addressing setups; a second mailbox would duplicate IMAP secrets for
 * little gain. Distinction is by content (DSN/ARF vs everything else).
 */
export async function scanReplies(
  configOverride?: BounceImapConfig,
  onCapture?: ReplyCaptureHandler,
): Promise<ReplyScanResult> {
  const empty = (): ReplyScanResult => ({
    configured: false,
    scanned: 0,
    captured: 0,
    unmatched: 0,
    skippedDsn: 0,
    skippedOther: 0,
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

  const result: ReplyScanResult = {
    configured: true,
    scanned: 0,
    captured: 0,
    unmatched: 0,
    skippedDsn: 0,
    skippedOther: 0,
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
            await client.messageFlagsAdd({ uid }, ['\\Seen'], { uid: true })
            continue
          }

          const parsed = await simpleParser(msg.source)
          const bounceKind = classifyBounceMessage(parsed)
          if (bounceKind.kind !== 'ignored' && bounceKind.kind !== 'unparseable') {
            // Real DSN/ARF — leave unseen for BounceService.
            result.skippedDsn += 1
            continue
          }
          // unparseable multipart/report-ish noise: leave for bounce path too
          if (bounceKind.kind === 'unparseable') {
            result.skippedDsn += 1
            continue
          }

          const recipients = collectRecipientAddresses(parsed)
          let token: string | null = null
          for (const addr of recipients) {
            token = extractReplyToken(addr)
            if (token) break
          }

          if (!token) {
            // Phase 4c: leave defect+ messages unseen for DefectIntakeService.
            // Marking \Seen here would steal intake mail from the shared mailbox.
            const hasDefectIntake = recipients.some((addr) => {
              const normalised = addr.trim().toLowerCase()
              const angle = normalised.match(/<([^>]+)>/)
              const bare = angle?.[1] ?? normalised
              return /^defect\+[^@\s]+@/i.test(bare)
            })
            if (hasDefectIntake) {
              result.skippedOther += 1
              continue
            }
            result.skippedOther += 1
            logger.warn('mail:reply: no reply+ token in recipients', { uid })
            await client.messageFlagsAdd({ uid }, ['\\Seen'], { uid: true })
            continue
          }

          const row = await findMessageByReplyToken(token)
          if (!row) {
            result.unmatched += 1
            logger.warn('mail:reply: unmatched reply token', {
              uid,
              hasToken: true,
            })
            await client.messageFlagsAdd({ uid }, ['\\Seen'], { uid: true })
            continue
          }

          const fromAddress = senderAddress(parsed)
          if (!fromAddress) {
            result.errors += 1
            logger.warn('mail:reply: missing From', { uid })
            await client.messageFlagsAdd({ uid }, ['\\Seen'], { uid: true })
            continue
          }

          const draft: CapturedReplyDraft = {
            emailMessageId: row.id,
            orgId: row.orgId,
            relatedEntityType: row.relatedEntityType,
            relatedEntityId: row.relatedEntityId,
            templateKey: row.templateKey,
            replyToken: token,
            fromAddress,
            subject: (parsed.subject || '').slice(0, 998),
            bodyText: cappedBodyText(parsed),
          }

          if (onCapture) {
            await onCapture(draft)
          } else {
            await persistCapturedReply(draft)
          }

          result.captured += 1
          await client.messageFlagsAdd({ uid }, ['\\Seen'], { uid: true })
        } catch (err) {
          result.errors += 1
          logger.error('mail:reply: failed processing message', {
            uid,
            reason: err instanceof Error ? err.message : String(err),
          })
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
