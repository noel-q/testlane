/**
 * Local validation script for EmailService outbox (Mail Phase 1)
 * Run: ALLOW_MAIL_OUTBOX_VALIDATION=true pnpm db:validate-mail-outbox
 *
 * Requires Mailpit (docker compose up -d mailpit) and SMTP_* / MAIL_* env
 * pointing at it. Asserts enqueue → drain → sent, failure retries, suppression,
 * and audit rows without bodies. The script mutates mail/outbox data and refuses
 * production or non-dev/test database targets.
 */
import path from 'node:path'
import { config as loadEnv } from 'dotenv'
import { and, eq, inArray, like } from 'drizzle-orm'
import { auditLog, emailMessages, mailSettings } from '../../schema'
import { closeDb, getDb } from '../index'
import {
  drainOutbox,
  enqueueEmail,
  getEmailMessage,
  suppressEmail,
} from '../../services/EmailService'

const monorepoRoot = path.resolve(process.cwd(), '../..')
loadEnv({ path: path.join(monorepoRoot, '.env') })
loadEnv({ path: path.join(monorepoRoot, '.env.local'), override: true })

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`Assertion failed: ${message}`)
}

function assertSafeValidationTarget(): void {
  if (process.env.ALLOW_MAIL_OUTBOX_VALIDATION !== 'true') {
    throw new Error(
      'Refusing destructive mail validation: set ALLOW_MAIL_OUTBOX_VALIDATION=true explicitly.',
    )
  }
  if (process.env.NODE_ENV === 'production') {
    throw new Error(
      'Refusing destructive mail validation while NODE_ENV=production.',
    )
  }

  const rawDatabaseUrl = process.env.DATABASE_URL
  if (!rawDatabaseUrl) {
    throw new Error('Refusing mail validation: DATABASE_URL is unset.')
  }

  let target: URL
  try {
    target = new URL(rawDatabaseUrl)
  } catch {
    throw new Error('Refusing mail validation: DATABASE_URL is malformed.')
  }

  const databaseName = target.pathname.replace(/^\//, '')
  const isLoopback = ['127.0.0.1', 'localhost', '::1'].includes(target.hostname)
  const isNamedDevTarget = /(?:^|[_-])(dev|test|local)(?:$|[_-])/i.test(
    databaseName,
  )
  if (!isLoopback && !isNamedDevTarget) {
    throw new Error(
      `Refusing mail validation against non-dev/test database host "${target.hostname}".`,
    )
  }
}

async function mailpitMessageCount(): Promise<number> {
  const res = await fetch('http://127.0.0.1:8025/api/v1/messages')
  assert(res.ok, `Mailpit API ${res.status}`)
  const body = (await res.json()) as { total?: number; messages?: unknown[] }
  return body.total ?? body.messages?.length ?? 0
}

async function run(): Promise<void> {
  assertSafeValidationTarget()
  const db = getDb()
  const recipient = `mail-phase1-validate-${Date.now()}@example.com`

  console.log('[validate] Happy path: enqueue → drain → sent…')
  const beforeCount = await mailpitMessageCount()
  const enqueued = await enqueueEmail({
    to: recipient,
    subject: 'Testlane mail outbox diagnostic',
    bodyText: 'Phase 1 diagnostic body — no secrets.',
    templateKey: 'diagnostic',
    relatedEntityType: 'system',
    actorId: null,
  })
  assert(enqueued.status === 'queued', `expected queued, got ${enqueued.status}`)

  const queuedRow = await getEmailMessage(enqueued.id)
  assert(queuedRow !== null, 'queued row missing')
  assert(queuedRow!.status === 'queued', 'status not queued')
  assert(queuedRow!.attempts === 0, 'attempts should be 0 before drain')
  assert(queuedRow!.messageId === null, 'messageId should be null before send')

  const drain1 = await drainOutbox({ limit: 10 })
  assert(drain1.configured === true, 'drain must be configured')
  assert(drain1.sent >= 1, `expected ≥1 sent, got ${JSON.stringify(drain1)}`)

  const sentRow = await getEmailMessage(enqueued.id)
  assert(sentRow !== null, 'sent row missing')
  assert(sentRow!.status === 'sent', `expected sent, got ${sentRow!.status}`)
  assert(sentRow!.attempts === 1, `expected attempts=1, got ${sentRow!.attempts}`)
  assert(!!sentRow!.messageId, 'messageId must be set after send')
  assert(!!sentRow!.sentAt, 'sentAt must be set')
  assert(sentRow!.lockedAt === null && sentRow!.lockedBy === null, 'lease must clear')

  const afterCount = await mailpitMessageCount()
  assert(afterCount === beforeCount + 1, `Mailpit count ${beforeCount} → ${afterCount}`)
  console.log('[validate] Happy path OK; Mailpit +1')

  console.log('[validate] Failure path: unreachable host, three drains…')
  // Task-02 lets enabled DB settings override env. Disable the singleton only
  // for this deliberate env-fallback failure test, then restore it.
  const [dbMailSettings] = await db
    .select({ id: mailSettings.id, enabled: mailSettings.enabled })
    .from(mailSettings)
    .limit(1)
  const prevHost = process.env.SMTP_HOST
  const prevPort = process.env.SMTP_PORT
  const g = globalThis as unknown as {
    __testlaneMailTransport?: { close: () => void }
    __testlaneMailTransportKey?: string
  }
  let failEnq: Awaited<ReturnType<typeof enqueueEmail>>
  try {
    if (dbMailSettings?.enabled) {
      await db
        .update(mailSettings)
        .set({ enabled: false })
        .where(eq(mailSettings.id, dbMailSettings.id))
    }
    process.env.SMTP_HOST = '127.0.0.1'
    process.env.SMTP_PORT = '1' // closed port

    // Clear cached transporter so changed host/port are picked up.
    if (g.__testlaneMailTransport) {
      g.__testlaneMailTransport.close()
      g.__testlaneMailTransport = undefined
      g.__testlaneMailTransportKey = undefined
    }

    const failTo = `mail-phase1-fail-${Date.now()}@example.com`
    failEnq = await enqueueEmail({
      to: failTo,
      subject: 'Testlane mail failure diagnostic',
      bodyText: 'should fail',
      templateKey: 'diagnostic',
    })

    for (let i = 1; i <= 3; i++) {
      const t0 = Date.now()
      const d = await drainOutbox({ limit: 50 })
      const elapsed = Date.now() - t0
      assert(elapsed < 60_000, `drain ${i} took ${elapsed}ms — unbounded hang?`)
      const row = await getEmailMessage(failEnq.id)
      assert(row !== null, 'fail row missing')
      if (i < 3) {
        assert(row!.status === 'queued', `drain ${i}: expected requeue, got ${row!.status}`)
        assert(row!.attempts === i, `drain ${i}: attempts=${row!.attempts}`)
        assert(!!row!.lastError, `drain ${i}: lastError empty`)
      } else {
        assert(row!.status === 'failed', `drain 3: expected failed, got ${row!.status}`)
        assert(row!.attempts === 3, `drain 3: attempts=${row!.attempts}`)
        assert(!!row!.lastError && row!.lastError !== 'undefined', 'terminal lastError useless')
      }
      assert(d.configured === true, `drain ${i} configured`)
      console.log(`[validate] failure drain ${i} OK in ${elapsed}ms`)
    }
  } finally {
    process.env.SMTP_HOST = prevHost
    process.env.SMTP_PORT = prevPort
    if (dbMailSettings?.enabled) {
      await db
        .update(mailSettings)
        .set({ enabled: true })
        .where(eq(mailSettings.id, dbMailSettings.id))
    }
    if (g.__testlaneMailTransport) {
      g.__testlaneMailTransport.close()
      g.__testlaneMailTransport = undefined
      g.__testlaneMailTransportKey = undefined
    }
  }

  console.log('[validate] Suppression…')
  const suppressedAddr = `mail-phase1-suppressed-${Date.now()}@example.com`
  await suppressEmail({ email: suppressedAddr, reason: 'manual', notes: 'validate' })
  const countBeforeSupp = await mailpitMessageCount()
  const suppEnq = await enqueueEmail({
    to: suppressedAddr,
    subject: 'should be suppressed',
    bodyText: 'no send',
    templateKey: 'diagnostic',
  })
  assert(suppEnq.status === 'suppressed', `expected suppressed, got ${suppEnq.status}`)
  const drainSupp = await drainOutbox({ limit: 10 })
  const suppRow = await getEmailMessage(suppEnq.id)
  assert(suppRow!.status === 'suppressed', 'suppressed row must stay suppressed')
  const countAfterSupp = await mailpitMessageCount()
  assert(
    countAfterSupp === countBeforeSupp,
    `Mailpit must not receive suppressed mail (${countBeforeSupp} → ${countAfterSupp}); drain=${JSON.stringify(drainSupp)}`,
  )
  console.log('[validate] Suppression OK')

  console.log('[validate] Audit rows (no bodies)…')
  const auditRows = await db
    .select({
      action: auditLog.action,
      entityId: auditLog.entityId,
      newValue: auditLog.newValue,
      metadata: auditLog.metadata,
    })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.entityType, 'email_message'),
        inArray(auditLog.entityId, [enqueued.id, failEnq.id, suppEnq.id]),
      ),
    )

  const actions = new Set(auditRows.map((r) => r.action))
  assert(actions.has('email.queued'), 'missing email.queued')
  assert(actions.has('email.sent'), 'missing email.sent')
  assert(actions.has('email.failed'), 'missing email.failed')

  for (const row of auditRows) {
    const blob = JSON.stringify({ n: row.newValue, m: row.metadata })
    assert(!blob.includes('Phase 1 diagnostic body'), 'body leaked into audit')
    assert(!blob.includes('should fail'), 'body leaked into audit')
    assert(!blob.includes('no send'), 'body leaked into audit')
  }
  console.log(`[validate] Audit OK (${auditRows.length} rows)`)

  // Touch email_messages so the script proves the table is readable
  const [any] = await db
    .select({ id: emailMessages.id })
    .from(emailMessages)
    .where(like(emailMessages.templateKey, 'diagnostic'))
    .limit(1)
  assert(!!any, 'diagnostic template rows missing')
}

async function main(): Promise<void> {
  try {
    await run()
    console.log('[validate] mail outbox OK')
  } catch (err) {
    console.error('[validate] FAILED', err)
    process.exitCode = 1
  } finally {
    await closeDb()
  }
}

void main()
