/**
 * EmailService.ts
 * Testlane — Service layer (Mail Phase 1)
 *
 * Outbox enqueue + drain for outbound mail. Nothing user-facing ships here —
 * Phase 3 owns notification templates; Phase 2 owns auth tokens / password
 * flows; Phase 4a owns bounce-driven suppressions (BounceService).
 *
 * Honest limits of status='sent':
 *   1. Means the relay accepted the message — not delivery, not "not junk".
 *   2. Hard/soft bounces after acceptance are recorded on the row (bouncedAt);
 *      status stays 'sent'.
 *   3. Lease reclaim can re-send an already-accepted message: at-least-once,
 *      not exactly-once.
 *
 * Enqueue is one INSERT (+ at most one indexed suppression SELECT). Drain never
 * holds a pooled DB connection across an SMTP call (BUG-28 shape).
 */

import { hostname } from 'node:os'
import { randomBytes } from 'node:crypto'
import { and, desc, eq, inArray, isNull, or, sql } from 'drizzle-orm'
import {
  emailMessages,
  emailSuppressions,
  type EmailMessage,
  type EmailMessageStatus,
} from '../schema'
import { db } from '../src/index'
import { logger } from '../src/logger'
import type { Transporter } from 'nodemailer'
import {
  getMailTransport,
  MailConfigError,
  readMaxAttempts,
  type MailConfig,
} from '../src/mail/transport'
import { createDrainKick } from '../src/mail/drain-kick'
import { isSchedulerJobDisabled } from '../src/scheduler/disabled-jobs'
import { createId } from '../src/utils/id'
import {
  AdminMailSettingsServiceError,
  anyMailConfigComplete,
  loadMailConfigForOrg,
} from './AdminMailSettingsService'
import { recordAudit } from './AuditService'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type EmailServiceErrorCode =
  | 'INVALID_RECIPIENT'
  | 'INVALID_HEADER'
  | 'MAIL_NOT_CONFIGURED'
  | 'MESSAGE_NOT_FOUND'

export class EmailServiceError extends Error {
  constructor(
    message: string,
    public readonly code: EmailServiceErrorCode,
  ) {
    super(message)
    this.name = 'EmailServiceError'
  }
}

export interface EnqueueEmailInput {
  to: string
  subject: string
  bodyText: string
  bodyHtml?: string
  templateKey: string
  orgId?: string | null
  relatedEntityType?: string | null
  relatedEntityId?: string | null
  /** Enqueuing user, or null for system-initiated mail. Goes to audit actor_id. */
  actorId?: string | null
}

export interface DrainResult {
  configured: boolean
  claimed: number
  sent: number
  failed: number
  requeued: number
  reclaimed: number
  /** Queued over 24 hours: marked failed, never sent (N-WI-1). */
  expired: number
}

/** A queued message older than this is never sent (N-WI-1). */
export const STALE_QUEUED_HOURS = 24
export const STALE_QUEUED_ERROR = 'Not sent: waited more than 24 hours in the queue'

export interface EmailMessageRow {
  id: string
  orgId: string | null
  toAddress: string
  fromAddress: string
  replyTo: string | null
  replyToken: string | null
  subject: string
  templateKey: string
  relatedEntityType: string | null
  relatedEntityId: string | null
  status: EmailMessageStatus
  attempts: number
  lastError: string | null
  messageId: string | null
  lockedAt: Date | null
  lockedBy: string | null
  sentAt: Date | null
  createdAt: Date
  updatedAt: Date
}

const EMAIL_MESSAGE_LIST_COLUMNS = {
  id: emailMessages.id,
  orgId: emailMessages.orgId,
  toAddress: emailMessages.toAddress,
  fromAddress: emailMessages.fromAddress,
  replyTo: emailMessages.replyTo,
  replyToken: emailMessages.replyToken,
  subject: emailMessages.subject,
  templateKey: emailMessages.templateKey,
  relatedEntityType: emailMessages.relatedEntityType,
  relatedEntityId: emailMessages.relatedEntityId,
  status: emailMessages.status,
  attempts: emailMessages.attempts,
  lastError: emailMessages.lastError,
  messageId: emailMessages.messageId,
  lockedAt: emailMessages.lockedAt,
  lockedBy: emailMessages.lockedBy,
  sentAt: emailMessages.sentAt,
  createdAt: emailMessages.createdAt,
  updatedAt: emailMessages.updatedAt,
} as const

/** Template keys that get a unique reply+token@ Reply-To (Phase 4b). */
const REPLY_CORRELATED_TEMPLATE_KEYS = new Set([
  'auth.invite',
  'auth.password_reset',
  'auth.password_changed',
  'auth.password_expiry_warning',
  'auth.account_disabled',
  'report.share',
])

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function isDuplicateKeyError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'errno' in err &&
    (err as { errno: number }).errno === 1062
  )
}

function containsHeaderInjection(value: string): boolean {
  return value.includes('\r') || value.includes('\n')
}

function domainFromAddress(raw: string | undefined | null): string | null {
  const v = raw?.trim() ?? ''
  const at = v.lastIndexOf('@')
  if (at <= 0 || at === v.length - 1) return null
  return v.slice(at + 1).toLowerCase()
}

/**
 * Reply-To domain for plus-addressing.
 * Prefer MAIL_REPLY_DOMAIN when the catch-all lives on a dedicated subdomain;
 * otherwise reuse the domain already configured on MAIL_REPLY_TO / MAIL_FROM.
 */
export function resolveReplyDomain(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const explicit = env.MAIL_REPLY_DOMAIN?.trim().toLowerCase()
  if (explicit) return explicit
  return (
    domainFromAddress(env.MAIL_REPLY_TO) ||
    domainFromAddress(env.MAIL_FROM ?? env.SMTP_FROM)
  )
}

/** Opaque base64url token — not the ULID id, not hashed (see schema comment). */
export function generateReplyToken(): string {
  return randomBytes(18).toString('base64url')
}

export function buildReplyToAddress(token: string, domain: string): string {
  return `reply+${token}@${domain}`
}

/**
 * Mail Phase 4c — same opacity as reply tokens (18-byte base64url). Reuses
 * generateReplyToken rather than a second RNG helper: both are long-lived
 * opaque lookup keys, not auth secrets hashed at rest.
 */
export function generateDefectIntakeToken(): string {
  return generateReplyToken()
}

export function buildDefectIntakeAddress(token: string, domain: string): string {
  return `defect+${token}@${domain}`
}

function usesPerMessageReplyTo(templateKey: string): boolean {
  return REPLY_CORRELATED_TEMPLATE_KEYS.has(templateKey)
}

function resolveFromAddresses(input?: {
  templateKey?: string
}): {
  from: string
  replyTo: string | null
  replyToken: string | null
} {
  const from =
    (process.env.MAIL_FROM ?? process.env.SMTP_FROM)?.trim() ||
    'testlane-notify@example.com'
  if (!(process.env.MAIL_FROM ?? process.env.SMTP_FROM)?.trim()) {
    logger.info(
      'mail: MAIL_FROM unset — enqueue falling back to testlane-notify@example.com',
    )
  }

  const globalReplyToRaw = process.env.MAIL_REPLY_TO?.trim() ?? ''
  const globalReplyTo = globalReplyToRaw.length > 0 ? globalReplyToRaw : null

  // diagnostic / unknown keys: keep global MAIL_REPLY_TO — no reply correlation.
  if (!input?.templateKey || !usesPerMessageReplyTo(input.templateKey)) {
    return { from, replyTo: globalReplyTo, replyToken: null }
  }

  const domain = resolveReplyDomain()
  if (!domain) {
    logger.warn(
      'mail: reply domain unset — falling back to MAIL_REPLY_TO for correlated template',
      { templateKey: input.templateKey },
    )
    return { from, replyTo: globalReplyTo, replyToken: null }
  }

  const replyToken = generateReplyToken()
  const replyTo = buildReplyToAddress(replyToken, domain)
  return { from, replyTo, replyToken }
}

function defaultWorkerId(): string {
  const raw = `${hostname()}:${process.pid}`
  return raw.length <= 64 ? raw : raw.slice(0, 64)
}

function truncateError(message: string): string {
  return message.length <= 2000 ? message : message.slice(0, 2000)
}

function affectedRows(result: unknown): number {
  // mysql2 / drizzle execute result shapes vary — ResultSetHeader or [ResultSetHeader, …]
  if (Array.isArray(result)) {
    const header = result[0] as { affectedRows?: number } | undefined
    return header?.affectedRows ?? 0
  }
  if (typeof result === 'object' && result !== null && 'affectedRows' in result) {
    return (result as { affectedRows: number }).affectedRows ?? 0
  }
  return 0
}

// Never put bodyText, bodyHtml, or any URL from a body into an audit row.
// audit_log is readable at /admin/audit-trail; from Phase 3 onward those bodies
// contain single-use invite and password-reset tokens — a token in the audit
// log is a bearer credential sitting in an admin screen.
// Phase 4a also forbids DSN payloads and bounce mailbox contents here.
export async function auditEmail(input: {
  action:
    | 'email.queued'
    | 'email.sent'
    | 'email.failed'
    | 'email.bounced'
    | 'email.replied'
    | 'email.expired'
  messageId: string
  orgId: string | null
  actorId: string | null
  newValue: Record<string, unknown>
  metadata?: Record<string, unknown>
}): Promise<void> {
  await recordAudit({
    orgId: input.orgId,
    projectId: null,
    entityType: 'email_message',
    entityId: input.messageId,
    action: input.action,
    actorId: input.actorId,
    newValue: input.newValue,
    metadata: input.metadata ?? null,
  })
}

// ---------------------------------------------------------------------------
// Suppression (Part C)
// ---------------------------------------------------------------------------

/** Lowercase + trim. Never compare or store a raw address. */
export function normaliseEmail(raw: string): string {
  return raw.trim().toLowerCase()
}

export async function isSuppressed(email: string): Promise<boolean> {
  const normalised = normaliseEmail(email)
  const [row] = await db
    .select({ id: emailSuppressions.id })
    .from(emailSuppressions)
    .where(eq(emailSuppressions.email, normalised))
    .limit(1)
  return Boolean(row)
}

/**
 * Phase 4 calls this from bounce handling. Phase 1 exposes it for operator use
 * and for the validation script; nothing in the app calls it automatically.
 */
export async function suppressEmail(input: {
  email: string
  reason: 'hard_bounce' | 'complaint' | 'manual'
  notes?: string
  createdBy?: string | null
}): Promise<void> {
  const email = normaliseEmail(input.email)
  try {
    await db.insert(emailSuppressions).values({
      id: createId(),
      email,
      reason: input.reason,
      notes: input.notes ?? null,
      createdBy: input.createdBy ?? null,
    })
  } catch (err) {
    if (isDuplicateKeyError(err)) return
    throw err
  }
}

// ---------------------------------------------------------------------------
// Enqueue (Part D1)
// ---------------------------------------------------------------------------

export async function enqueueEmail(
  input: EnqueueEmailInput,
): Promise<{ id: string; status: 'queued' | 'suppressed' }> {
  if (
    containsHeaderInjection(input.to) ||
    containsHeaderInjection(input.subject)
  ) {
    throw new EmailServiceError(
      'Header fields must not contain CR or LF.',
      'INVALID_HEADER',
    )
  }

  const to = normaliseEmail(input.to)
  const at = to.indexOf('@')
  if (
    at <= 0 ||
    at !== to.lastIndexOf('@') ||
    at === to.length - 1 ||
    to.length > 320
  ) {
    throw new EmailServiceError(
      'Recipient address is invalid.',
      'INVALID_RECIPIENT',
    )
  }

  const { from, replyTo, replyToken } = resolveFromAddresses({
    templateKey: input.templateKey,
  })
  if (replyTo && containsHeaderInjection(replyTo)) {
    throw new EmailServiceError(
      'Header fields must not contain CR or LF.',
      'INVALID_HEADER',
    )
  }

  const id = createId()
  const suppressed = await isSuppressed(to)
  const status = suppressed ? ('suppressed' as const) : ('queued' as const)

  await db.insert(emailMessages).values({
    id,
    orgId: input.orgId ?? null,
    toAddress: to,
    fromAddress: from,
    replyTo,
    replyToken,
    subject: input.subject,
    bodyText: input.bodyText,
    bodyHtml: input.bodyHtml ?? null,
    templateKey: input.templateKey,
    relatedEntityType: input.relatedEntityType ?? null,
    relatedEntityId: input.relatedEntityId ?? null,
    status,
    attempts: 0,
  })

  await auditEmail({
    action: 'email.queued',
    messageId: id,
    orgId: input.orgId ?? null,
    actorId: input.actorId ?? null,
    newValue: {
      templateKey: input.templateKey,
      to,
      status,
    },
  })

  return { id, status }
}

// ---------------------------------------------------------------------------
// Drain (Part D2)
// ---------------------------------------------------------------------------

export async function drainOutbox(input?: {
  limit?: number
  workerId?: string
  /** false: don't log "SMTP config incomplete" (the kick logs it once per process). */
  logUnconfigured?: boolean
  /** The transport for a config; tests pass a stub. Defaults to the pooled getMailTransport. */
  transportFor?: (config: MailConfig) => Pick<Transporter, 'sendMail'>
}): Promise<DrainResult> {
  const limit = Math.min(Math.max(input?.limit ?? 10, 1), 50)
  // Unique per call so concurrent drains from the same process cannot
  // SELECT each other's claimed rows (locked_by = hostname:pid alone races).
  const workerId = (
    input?.workerId ?? `${defaultWorkerId()}:${createId()}`
  ).slice(0, 64)
  const transportFor = input?.transportFor ?? getMailTransport
  const notConfigured: DrainResult = {
    configured: false,
    claimed: 0,
    sent: 0,
    failed: 0,
    requeued: 0,
    reclaimed: 0,
    expired: 0,
  }

  // WI-109: each message goes out with its own org's settings. Skip (as before) only when
  // nothing could be sent at all: the env settings and every org's row are incomplete.
  const anyConfig = await anyMailConfigComplete()
  if (!anyConfig.ok) {
    if (input?.logUnconfigured !== false) {
      logger.error('mail: drain skipped — SMTP config incomplete', { missing: anyConfig.missing })
    }
    return notConfigured
  }
  const maxAttempts = readMaxAttempts(process.env) ?? 3

  // Reclaim stale leases (container killed mid-send).
  const reclaimQueued = await db.execute(sql`
    UPDATE email_messages
       SET status = 'queued', locked_at = NULL, locked_by = NULL
     WHERE status = 'sending'
       AND locked_at < (NOW() - INTERVAL 5 MINUTE)
       AND attempts < ${maxAttempts}
  `)
  const reclaimFailed = await db.execute(sql`
    UPDATE email_messages
       SET status = 'failed',
           locked_at = NULL,
           locked_by = NULL,
           last_error = 'Lease expired while sending'
     WHERE status = 'sending'
       AND locked_at < (NOW() - INTERVAL 5 MINUTE)
       AND attempts >= ${maxAttempts}
  `)
  const reclaimed = affectedRows(reclaimQueued) + affectedRows(reclaimFailed)

  const expired = await expireStaleQueued()

  let claimedCount = 0
  let sent = 0
  let failed = 0
  let requeued = 0
  let unconfiguredRows = 0
  // WI-109 (review of !119): orgs whose settings were found incomplete (or unreadable) this run.
  // Later claims skip them, so an org with more queued mail than the limit can't starve the rest.
  // A re-claim also never takes a row this call already handled (BUG-257): a temporary failure is
  // back in `queued` with a low id, and would otherwise be tried twice in one run.
  const skipOrgs = new Set<string | null>()
  const handledIds: string[] = []
  let budget = limit

  while (budget > 0) {
    // Atomic claim: MySQL UPDATE … ORDER BY … LIMIT is atomic per row, so a row
    // can be claimed by exactly one worker. Do NOT SELECT-then-UPDATE (races) and
    // do NOT SELECT … FOR UPDATE across an SMTP call (BUG-28 pool-hold shape).
    // attempts increments at claim time, not at failure, so a worker that dies
    // mid-send still burns an attempt. The age guard means a stale row is never
    // claimed, even when more are stale than one expire batch covers (N-WI-1).
    await db.execute(sql`
      UPDATE email_messages
         SET status = 'sending',
             locked_at = NOW(),
             locked_by = ${workerId},
             attempts = attempts + 1
       WHERE status = 'queued'
         AND created_at >= (NOW() - INTERVAL ${STALE_QUEUED_HOURS} HOUR)
         ${skipOrgsClause(skipOrgs)}
         ${handledIdsClause(handledIds)}
       ORDER BY id
       LIMIT ${budget}
    `)

    const claimed = await db
      .select()
      .from(emailMessages)
      .where(
        and(eq(emailMessages.lockedBy, workerId), eq(emailMessages.status, 'sending')),
      )
    if (claimed.length === 0) break
    claimedCount += claimed.length

    // WI-109: group after claiming; each org's config is loaded once per claim.
    const groups = new Map<string | null, EmailMessage[]>()
    for (const row of claimed) {
      const list = groups.get(row.orgId) ?? []
      list.push(row)
      groups.set(row.orgId, list)
    }

    let skippedThisClaim = 0
    for (const [orgId, rows] of groups) {
      let config: MailConfig
      try {
        config = await loadMailConfigForOrg(orgId)
      } catch (err) {
        const missing = mailConfigProblem(err)
        if (!missing) throw err
        // One org's incomplete or unreadable settings don't block the others: its rows go back to
        // queued, lock released and the claim's attempt refunded, so it doesn't burn retries.
        await db
          .update(emailMessages)
          .set({ status: 'queued', lockedAt: null, lockedBy: null, attempts: sql`GREATEST(${emailMessages.attempts} - 1, 0)` })
          .where(and(eq(emailMessages.lockedBy, workerId), inArray(emailMessages.id, rows.map((r) => r.id))))
        logger.error('mail: org settings incomplete; its messages stay queued', { orgId, missing })
        skipOrgs.add(orgId)
        requeued += rows.length
        unconfiguredRows += rows.length
        skippedThisClaim += rows.length
        continue
      }
      handledIds.push(...rows.map((r) => r.id))
      const outcome = await sendClaimedRows(rows, transportFor(config), config.maxAttempts)
      sent += outcome.sent
      failed += outcome.failed
      requeued += outcome.requeued
    }

    budget -= claimed.length - skippedThisClaim
    // Claim again only when this claim gave rows back to a newly skipped org.
    if (skippedThisClaim === 0) break
  }

  return {
    // False only when nothing could be sent for configuration reasons.
    configured: !(claimedCount > 0 && unconfiguredRows === claimedCount),
    claimed: claimedCount,
    sent,
    failed,
    requeued,
    reclaimed,
    expired,
  }
}

/**
 * Why an org's mail can't be sent at all: its merged settings are incomplete (MailConfigError) or
 * its stored password can't be decrypted (`MAIL_SETTINGS_ENCRYPTION_KEY_INVALID`). Null for any
 * other error, which the drain rethrows.
 */
function mailConfigProblem(err: unknown): string[] | null {
  if (err instanceof MailConfigError) return err.missing
  if (err instanceof AdminMailSettingsServiceError && err.code === 'MAIL_SETTINGS_ENCRYPTION_KEY_INVALID') {
    return ['MAIL_SETTINGS_ENCRYPTION_KEY']
  }
  return null
}

/** BUG-257: the claim's filter for rows this drain already handled; at most the claim limit (50). Empty when none. */
function handledIdsClause(handledIds: string[]) {
  if (handledIds.length === 0) return sql``
  return sql`AND id NOT IN (${sql.join(handledIds.map((id) => sql`${id}`), sql`, `)})`
}

/** The claim's filter for orgs skipped this run (null is system mail). Empty when none. */
function skipOrgsClause(skipOrgs: Set<string | null>) {
  if (skipOrgs.size === 0) return sql``
  const orgIds = [...skipOrgs].filter((id): id is string => id !== null)
  const parts = []
  if (skipOrgs.has(null)) parts.push(sql`AND org_id IS NOT NULL`)
  if (orgIds.length > 0) {
    parts.push(sql`AND (org_id IS NULL OR org_id NOT IN (${sql.join(orgIds.map((id) => sql`${id}`), sql`, `)}))`)
  }
  return sql.join(parts, sql` `)
}

/** Send one org's claimed rows through its transport; each row's outcome is written and audited. */
async function sendClaimedRows(
  claimed: EmailMessage[],
  transport: Pick<Transporter, 'sendMail'>,
  maxAttempts: number,
): Promise<{ sent: number; failed: number; requeued: number }> {
  let sent = 0
  let failed = 0
  let requeued = 0

  const results = await Promise.allSettled(
    claimed.map(async (row) => {
      try {
        const info = await transport.sendMail({
          from: row.fromAddress,
          to: row.toAddress,
          ...(row.replyTo ? { replyTo: row.replyTo } : {}),
          subject: row.subject,
          text: row.bodyText,
          html: row.bodyHtml ?? undefined,
        })

        await db
          .update(emailMessages)
          .set({
            status: 'sent',
            messageId: info.messageId ?? null,
            sentAt: new Date(),
            lastError: null,
            lockedAt: null,
            lockedBy: null,
          })
          .where(eq(emailMessages.id, row.id))

        await auditEmail({
          action: 'email.sent',
          messageId: row.id,
          orgId: row.orgId,
          actorId: null,
          newValue: {
            templateKey: row.templateKey,
            to: row.toAddress,
            status: 'sent',
            messageId: info.messageId ?? null,
            attempt: row.attempts,
          },
        })
        return 'sent' as const
      } catch (err) {
        const message = truncateError(
          err instanceof Error ? err.message : 'Unknown SMTP error',
        )
        const terminal = row.attempts >= maxAttempts
        const nextStatus = terminal ? ('failed' as const) : ('queued' as const)

        await db
          .update(emailMessages)
          .set({
            status: nextStatus,
            lastError: message,
            lockedAt: null,
            lockedBy: null,
          })
          .where(eq(emailMessages.id, row.id))

        await auditEmail({
          action: 'email.failed',
          messageId: row.id,
          orgId: row.orgId,
          actorId: null,
          newValue: {
            templateKey: row.templateKey,
            to: row.toAddress,
            status: nextStatus,
            attempt: row.attempts,
            error: message,
          },
          metadata: { attempt: row.attempts },
        })

        logger.error('mail: send failed', {
          emailMessageId: row.id,
          attempts: row.attempts,
          code: nextStatus,
        })

        return nextStatus === 'failed' ? ('failed' as const) : ('requeued' as const)
      }
    }),
  )

  for (const r of results) {
    if (r.status === 'fulfilled') {
      if (r.value === 'sent') sent += 1
      else if (r.value === 'failed') failed += 1
      else requeued += 1
    } else {
      // Promise itself rejected — count as failed attempt bookkeeping already
      // attempted inside; still tally so the DrainResult is honest.
      failed += 1
      logger.error('mail: drain row handler threw', {
        reason: r.reason instanceof Error ? r.reason.message : String(r.reason),
      })
    }
  }
  return { sent, failed, requeued }
}

/**
 * Never send email that waited too long (N-WI-1): queued rows older than
 * STALE_QUEUED_HOURS on the database clock become `failed`, one
 * `email.expired` audit row each. The UPDATE is guarded on status = 'queued'
 * so a row another worker just claimed is left alone.
 */
async function expireStaleQueued(): Promise<number> {
  const stale = await db
    .select({
      id: emailMessages.id,
      orgId: emailMessages.orgId,
      toAddress: emailMessages.toAddress,
      templateKey: emailMessages.templateKey,
    })
    .from(emailMessages)
    .where(
      and(
        eq(emailMessages.status, 'queued'),
        sql`${emailMessages.createdAt} < (NOW() - INTERVAL ${STALE_QUEUED_HOURS} HOUR)`,
      ),
    )
    .orderBy(emailMessages.id)
    .limit(500)
  if (stale.length === 0) return 0

  let expired = 0
  for (const row of stale) {
    const result = await db.execute(sql`
      UPDATE email_messages
         SET status = 'failed',
             last_error = ${STALE_QUEUED_ERROR},
             locked_at = NULL,
             locked_by = NULL
       WHERE id = ${row.id}
         AND status = 'queued'
    `)
    if (affectedRows(result) === 0) continue
    expired += 1
    await auditEmail({
      action: 'email.expired',
      messageId: row.id,
      orgId: row.orgId,
      actorId: null,
      newValue: {
        templateKey: row.templateKey,
        to: row.toAddress,
        status: 'failed',
        error: STALE_QUEUED_ERROR,
      },
    })
  }
  if (expired > 0) {
    logger.warn('mail: queued email expired without sending', { expired })
  }
  return expired
}

// ---------------------------------------------------------------------------
// Send on queue (N-WI-1)
// ---------------------------------------------------------------------------

/** `mail.drain` in SCHEDULER_DISABLED_JOBS stops every send: tick, kick and admin button. */
export function isMailSendingDisabled(): boolean {
  return isSchedulerJobDisabled('mail.drain')
}

let unconfiguredLogged = false

const kickDrain = createDrainKick({
  drain: async () => {
    const result = await drainOutbox({ limit: 50, logUnconfigured: false })
    if (!result.configured && !unconfiguredLogged) {
      unconfiguredLogged = true
      logger.error('mail: queued email not sent — SMTP config incomplete (logged once per process)')
    }
  },
  isDisabled: isMailSendingDisabled,
  onError: (err) => {
    logger.error('mail: drain kick failed', {
      error: err instanceof Error ? err.message : String(err),
    })
  },
})

/**
 * Drain the outbox now, from a route's after() callback (scheduleMailDrain in
 * apps/web). One drain at a time per process; kicks during a drain coalesce
 * into one more run. Never throws. enqueueEmail itself never kicks: it also
 * runs from CLI scripts and specs, where nothing must be sent.
 */
export function kickDrainOutbox(): Promise<void> {
  return kickDrain()
}

// ---------------------------------------------------------------------------
// Reads (no bodies — Phase 3 tokens must not leak via list APIs)
// ---------------------------------------------------------------------------

export async function getEmailMessage(id: string): Promise<EmailMessageRow | null> {
  const [row] = await db
    .select(EMAIL_MESSAGE_LIST_COLUMNS)
    .from(emailMessages)
    .where(eq(emailMessages.id, id))
    .limit(1)
  return row ?? null
}

export async function listRecentEmailMessages(input?: {
  status?: EmailMessageStatus
  limit?: number
}): Promise<EmailMessageRow[]> {
  const limit = Math.min(Math.max(input?.limit ?? 50, 1), 200)
  const conditions = input?.status ? [eq(emailMessages.status, input.status)] : []

  return db
    .select(EMAIL_MESSAGE_LIST_COLUMNS)
    .from(emailMessages)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(desc(emailMessages.id))
    .limit(limit)
}

export async function countQueuedEmailMessages(): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)` })
    .from(emailMessages)
    .where(eq(emailMessages.status, 'queued'))
  return Number(row?.n ?? 0)
}

export interface EmailQueueSummary {
  counts: Record<EmailMessageStatus, number>
  /** Queued over 24 hours: the next drain marks them failed instead of sending. */
  staleQueued: number
  sendingDisabled: boolean
  /** The 20 newest rows of every status; never bodies or reply tokens. */
  recent: Array<{
    id: string
    toAddress: string
    templateKey: string
    status: EmailMessageStatus
    attempts: number
    lastError: string | null
    createdAt: Date
    /** When it was sent; null until then. */
    sentAt: Date | null
  }>
}

/** Admin, Email "Outgoing email" (N-WI-1). Counts and recent rows, no bodies. */
/**
 * Admin › Email › Outgoing email (N-WI-1). WI-109: only the given org's messages; with
 * `includeSystem` (Super Admins) also the messages with no org (system mail).
 */
export async function getEmailQueueSummary(scope: { orgId: string; includeSystem: boolean }): Promise<EmailQueueSummary> {
  const inScope = scope.includeSystem
    ? or(eq(emailMessages.orgId, scope.orgId), isNull(emailMessages.orgId))
    : eq(emailMessages.orgId, scope.orgId)
  const counts: Record<EmailMessageStatus, number> = {
    queued: 0,
    sending: 0,
    sent: 0,
    failed: 0,
    suppressed: 0,
  }
  const grouped = await db
    .select({ status: emailMessages.status, n: sql<number>`count(*)` })
    .from(emailMessages)
    .where(inScope)
    .groupBy(emailMessages.status)
  for (const row of grouped) {
    if (row.status in counts) counts[row.status] = Number(row.n)
  }

  const [staleRow] = await db
    .select({ n: sql<number>`count(*)` })
    .from(emailMessages)
    .where(
      and(
        inScope,
        eq(emailMessages.status, 'queued'),
        sql`${emailMessages.createdAt} < (NOW() - INTERVAL ${STALE_QUEUED_HOURS} HOUR)`,
      ),
    )

  const recent = await db
    .select({
      id: emailMessages.id,
      toAddress: emailMessages.toAddress,
      templateKey: emailMessages.templateKey,
      status: emailMessages.status,
      attempts: emailMessages.attempts,
      lastError: emailMessages.lastError,
      createdAt: emailMessages.createdAt,
      sentAt: emailMessages.sentAt,
    })
    .from(emailMessages)
    .where(inScope)
    .orderBy(desc(emailMessages.createdAt), desc(emailMessages.id))
    .limit(20)

  return {
    counts,
    staleQueued: Number(staleRow?.n ?? 0),
    sendingDisabled: isMailSendingDisabled(),
    recent,
  }
}

/** @internal — exposed for tests that need a typed EmailMessage shape. */
export type { EmailMessage }
