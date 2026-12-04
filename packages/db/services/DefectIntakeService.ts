/**
 * DefectIntakeService.ts
 * Testlane — Mail Phase 4c
 *
 * IMAP poll of the shared bounce mailbox (MAIL_BOUNCE_IMAP_*). DSN/ARF left
 * for BounceService; reply+ left for ReplyService; defect+<token>@ creates a
 * real defects row via createDefect() when the From: address maps to an
 * active user with project access, any role.
 *
 * Authorisation boundary is the recipient token (which project). Sender is
 * only used to resolve actorId — never for project scoping, never a fallback
 * system actor.
 */

import { ImapFlow } from 'imapflow'
import { and, eq } from 'drizzle-orm'
import { simpleParser, type ParsedMail, type AddressObject } from 'mailparser'
import { organisations, projects, users } from '../schema'
import { db } from '../src/index'
import { logger } from '../src/logger'
import {
  BounceConfigError,
  loadBounceImapConfig,
  type BounceImapConfig,
} from '../src/mail/bounce-config'
import { getEffectiveProjectLevel } from '../src/rbac/assert-min-role'
import { createId } from '../src/utils/id'
import { recordAudit } from './AuditService'
import { classifyBounceMessage } from './BounceService'
import { createDefect } from './DefectService'
import { normaliseEmail } from './EmailService'
import { REPLY_BODY_TEXT_MAX, extractReplyToken } from './ReplyService'

export type DefectIntakeRejectReason =
  | 'unknown_token'
  | 'unrecognised_sender'
  | 'insufficient_role'
  | 'malformed_address'
  | 'missing_from'

export interface DefectIntakeScanResult {
  configured: boolean
  scanned: number
  created: number
  rejected: number
  /** BUG-317: mail for an archived or deleting project, left unread until the project is restored. */
  held: number
  skippedDsn: number
  skippedReply: number
  skippedOther: number
  errors: number
}

const DEFECT_LOCAL_RE = /^defect\+([^@\s]+)@/i
const TITLE_MAX = 500

/** Extract opaque project intake token from a To/Delivered-To style address. */
export function extractDefectIntakeToken(address: string): string | null {
  const normalised = address.trim().toLowerCase()
  const angle = normalised.match(/<([^>]+)>/)
  const bare = angle?.[1] ?? normalised
  const m = bare.match(DEFECT_LOCAL_RE)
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

/** Hard cut at varchar(500) — no word-boundary hunt (titles are short). */
export function cappedDefectTitle(subject: string | undefined): string {
  const raw = (subject || '').replace(/\0/g, '').trim() || '(no subject)'
  if (raw.length <= TITLE_MAX) return raw
  return raw.slice(0, TITLE_MAX)
}

/** Same cap + truncation marker as ReplyService body storage. */
export function cappedDefectDescription(parsed: ParsedMail): string {
  const raw = (parsed.text || '').replace(/\0/g, '').trim()
  if (raw.length <= REPLY_BODY_TEXT_MAX) return raw
  return `${raw.slice(0, REPLY_BODY_TEXT_MAX)}\n…[truncated]`
}

/**
 * Rejected intake audit — reason + project id when known. Never logs From:
 * address or body (avoids leaking whether an address maps to a real user via
 * a richer audit row than the reason alone requires).
 */
export async function auditDefectIntakeRejected(input: {
  reason: DefectIntakeRejectReason
  projectId: string | null
  orgId: string | null
  /** Presence only — never the raw token string. */
  hasToken: boolean
}): Promise<void> {
  await recordAudit({
    orgId: input.orgId,
    projectId: input.projectId,
    entityType: 'project',
    entityId: input.projectId ?? createId(),
    action: 'email.defect_intake_rejected',
    actorId: null,
    newValue: {
      reason: input.reason,
      hasToken: input.hasToken,
    },
    metadata: {
      // Token / sender address omitted on purpose.
      channel: 'defect_intake',
    },
  })
}

/**
 * WI-89: the organisation an unknown-token rejection belongs to, so its admins see it. `MAIL_BOUNCE_ORG_SLUG` (the org
 * that owns the shared mailbox) wins when set; else the only active organisation; else null, with a warning. Never
 * widens an admin view to rows with no organisation.
 */
export async function resolveIntakeOrgId(): Promise<string | null> {
  const slug = process.env.MAIL_BOUNCE_ORG_SLUG?.trim()
  if (slug) {
    const [org] = await db
      .select({ id: organisations.id })
      .from(organisations)
      .where(and(eq(organisations.slug, slug), eq(organisations.isActive, true)))
      .limit(1)
    if (org) return org.id
    logger.warn('mail:defect-intake: MAIL_BOUNCE_ORG_SLUG names no active organisation; rejection has no organisation', {
      reason: 'unknown_token',
    })
    return null
  }
  const active = await db
    .select({ id: organisations.id })
    .from(organisations)
    .where(eq(organisations.isActive, true))
    .limit(2)
  if (active.length === 1) return active[0].id
  logger.warn('mail:defect-intake: rejection has no organisation', { reason: 'unknown_token' })
  return null
}

async function findProjectByIntakeToken(token: string) {
  const [row] = await db
    .select({
      id: projects.id,
      orgId: projects.orgId,
      status: projects.status,
      defectIntakeToken: projects.defectIntakeToken,
    })
    .from(projects)
    // Any status: an archived or deleting project's mail is held, not rejected (BUG-317); see intakeTarget.
    .where(eq(projects.defectIntakeToken, token))
    .limit(1)
  return row ?? null
}

export type IntakeTarget =
  | { kind: 'project'; project: { id: string; orgId: string } }
  | { kind: 'held' }
  | { kind: 'unknown' }

/**
 * Where a defect+ mail goes (BUG-317). An active project takes it; an archived or deleting one takes no writes (WI-102),
 * so the mail is held, unread, until a restore; a token of no project (a deleted one included) is unknown. The scan's
 * only way to a project, so it never creates a defect in one that isn't active.
 */
export async function intakeTarget(token: string): Promise<IntakeTarget> {
  const project = await findProjectByIntakeToken(token)
  if (!project) return { kind: 'unknown' }
  if (project.status !== 'active') return { kind: 'held' }
  return { kind: 'project', project: { id: project.id, orgId: project.orgId } }
}

async function findActiveUserIdByEmail(email: string): Promise<string | null> {
  const [row] = await db
    .select({ id: users.id, isActive: users.isActive })
    .from(users)
    .where(eq(users.email, email))
    .limit(1)
  if (!row?.isActive) return null
  return row.id
}

/**
 * Shared mailbox with BounceService / ReplyService (MAIL_BOUNCE_IMAP_*).
 * Three-way routing by recipient / content — see scanReplies / scanBounces.
 */
export async function scanDefectIntake(
  configOverride?: BounceImapConfig,
): Promise<DefectIntakeScanResult> {
  const empty = (): DefectIntakeScanResult => ({
    configured: false,
    scanned: 0,
    created: 0,
    rejected: 0,
    held: 0,
    skippedDsn: 0,
    skippedReply: 0,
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

  const result: DefectIntakeScanResult = {
    configured: true,
    scanned: 0,
    created: 0,
    rejected: 0,
    held: 0,
    skippedDsn: 0,
    skippedReply: 0,
    skippedOther: 0,
    errors: 0,
  }

  // WI-89: resolved once per scan, on the first unknown-token rejection.
  let intakeOrgId: Promise<string | null> | undefined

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
          if (bounceKind.kind !== 'ignored') {
            // DSN/ARF (and unparseable report-ish) — leave for BounceService.
            result.skippedDsn += 1
            continue
          }

          const recipients = collectRecipientAddresses(parsed)
          let replyToken: string | null = null
          let defectToken: string | null = null
          for (const addr of recipients) {
            if (!replyToken) replyToken = extractReplyToken(addr)
            if (!defectToken) defectToken = extractDefectIntakeToken(addr)
          }

          if (replyToken && !defectToken) {
            // Pure reply+ — leave unseen for ReplyService.
            result.skippedReply += 1
            continue
          }

          if (!defectToken) {
            result.skippedOther += 1
            logger.warn('mail:defect-intake: no defect+ token in recipients', { uid })
            await client.messageFlagsAdd({ uid }, ['\\Seen'], { uid: true })
            continue
          }

          // Prefer defect+ when both somehow present (intake is the dedicated path).
          const target = await intakeTarget(defectToken)
          if (target.kind === 'held') {
            // No flag, no audit row: the first scan after the restore takes it.
            result.held += 1
            continue
          }
          if (target.kind === 'unknown') {
            result.rejected += 1
            logger.warn('mail:defect-intake: unknown_token', {
              uid,
              hasToken: true,
            })
            intakeOrgId ??= resolveIntakeOrgId()
            await auditDefectIntakeRejected({
              reason: 'unknown_token',
              projectId: null,
              orgId: await intakeOrgId,
              hasToken: true,
            })
            await client.messageFlagsAdd({ uid }, ['\\Seen'], { uid: true })
            continue
          }
          const { project } = target

          const fromAddress = senderAddress(parsed)
          if (!fromAddress) {
            result.rejected += 1
            logger.warn('mail:defect-intake: missing_from', {
              uid,
              projectId: project.id,
            })
            await auditDefectIntakeRejected({
              reason: 'missing_from',
              projectId: project.id,
              orgId: project.orgId,
              hasToken: true,
            })
            await client.messageFlagsAdd({ uid }, ['\\Seen'], { uid: true })
            continue
          }

          const actorId = await findActiveUserIdByEmail(fromAddress)
          if (!actorId) {
            result.rejected += 1
            // Do not log the From: address — reason alone is enough for ops.
            logger.warn('mail:defect-intake: unrecognised_sender', {
              uid,
              projectId: project.id,
            })
            await auditDefectIntakeRejected({
              reason: 'unrecognised_sender',
              projectId: project.id,
              orgId: project.orgId,
              hasToken: true,
            })
            await client.messageFlagsAdd({ uid }, ['\\Seen'], { uid: true })
            continue
          }

          const level = await getEffectiveProjectLevel(actorId, project.id)
          if (level === null) {
            result.rejected += 1
            logger.warn('mail:defect-intake: insufficient_role', {
              uid,
              projectId: project.id,
              // Level only — no email.
              level,
            })
            await auditDefectIntakeRejected({
              reason: 'insufficient_role',
              projectId: project.id,
              orgId: project.orgId,
              hasToken: true,
            })
            await client.messageFlagsAdd({ uid }, ['\\Seen'], { uid: true })
            continue
          }

          const title = cappedDefectTitle(parsed.subject)
          const description = cappedDefectDescription(parsed)

          await createDefect({
            actorId,
            projectId: project.id,
            title,
            description: description || null,
          })

          result.created += 1
          await client.messageFlagsAdd({ uid }, ['\\Seen'], { uid: true })
        } catch (err) {
          result.errors += 1
          logger.error('mail:defect-intake: failed processing message', {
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
    if (result.held > 0) logger.info('mail:defect-intake: held for inactive projects', { held: result.held })
  } finally {
    try {
      await client.logout()
    } catch {
      client.close()
    }
  }

  return result
}
