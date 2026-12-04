import { pingDatabase } from '@testlane/db'
import { countQueuedEmailMessages } from '@testlane/db/services/email'
import { loadMailConfig } from '@testlane/db/mail/transport'
import { EXPECTED_MIGRATION, readAppliedMigrationWhen } from '@testlane/db/schema-version'
import { NextResponse } from 'next/server'

export const dynamic = 'force-dynamic'

type HealthStatus = 'ok' | 'error'
type MailHealth = 'ok' | 'unconfigured'
/** `behind`: the database lacks a migration this build expects (503). `unknown`: the check itself failed. */
type SchemaHealth = 'ok' | 'behind' | 'unknown'

interface HealthResponse {
  status: 'ok' | 'degraded'
  app: HealthStatus
  mysql: HealthStatus
  /** The database's newest applied migration against the newest one this build was made with (WI-15). */
  schema: SchemaHealth
  /** Config presence only — never opens a socket (blocked port 25 must not hang LB). */
  mail: MailHealth
  /** Queue depth; -1 if the count query failed. */
  mailQueued: number
  timestamp: string
}

export async function GET(): Promise<NextResponse<HealthResponse>> {
  const timestamp = new Date().toISOString()
  let mysql: HealthStatus = 'ok'

  try {
    await pingDatabase()
  } catch (err) {
    mysql = 'error'
    // Unauthenticated route: the driver's message (host, user, errno) goes to the task log only (BUG-183).
    console.error('[testlane] health check: MySQL ping failed', err instanceof Error ? err.message : err)
  }

  // WI-15: an app rolled without its migration must not report healthy. Only after a good ping; a failure of the
  // check itself is `unknown` and leaves the HTTP status to MySQL, so this check can't take Dev down. The body never
  // carries the tag or the numbers (public route, BUG-183): they go to the task log.
  let schema: SchemaHealth = 'unknown'
  if (mysql === 'ok') {
    try {
      const applied = await readAppliedMigrationWhen()
      schema = applied >= EXPECTED_MIGRATION.when ? 'ok' : 'behind'
      if (schema === 'behind') {
        console.warn('[testlane] health check: database is behind', {
          expectedTag: EXPECTED_MIGRATION.tag,
          expectedWhen: EXPECTED_MIGRATION.when,
          applied,
        })
      }
    } catch (err) {
      console.warn('[testlane] health check: schema version unknown', {
        expectedTag: EXPECTED_MIGRATION.tag,
        expectedWhen: EXPECTED_MIGRATION.when,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  // Mail fields must never affect HTTP status or the existing `status` field —
  // an unconfigured mailer must never make ECS consider the task unhealthy.
  let mail: MailHealth = 'unconfigured'
  try {
    loadMailConfig()
    mail = 'ok'
  } catch {
    mail = 'unconfigured'
  }

  let mailQueued = -1
  try {
    mailQueued = await countQueuedEmailMessages()
  } catch {
    mailQueued = -1
  }

  const healthy = mysql === 'ok' && schema !== 'behind'
  const body: HealthResponse = {
    status: healthy ? 'ok' : 'degraded',
    app: 'ok',
    mysql,
    schema,
    mail,
    mailQueued,
    timestamp,
  }

  return NextResponse.json(body, {
    status: healthy ? 200 : 503,
  })
}
