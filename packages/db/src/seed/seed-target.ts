/**
 * WI-56: the seed only destroys the database the operator meant. A tunnel to a remote server listens on 127.0.0.1,
 * so no URL test tells it from the local Docker database; the server's own `@@hostname` does. A seed that will
 * clear a database holding data, or that targets a remote URL, refuses unless SEED_TARGET names
 * `<@@hostname>/<database>` exactly. An empty local database needs nothing new.
 */
import { sql } from 'drizzle-orm'
import type { MySql2Database } from 'drizzle-orm/mysql2'
import { describeDatabaseUrl, isLocalDatabaseUrl } from '../database-url'

export interface DatabaseTarget {
  serverHostname: string
  database: string
}

export async function readDatabaseTarget(db: MySql2Database<Record<string, unknown>>): Promise<DatabaseTarget> {
  const [rows] = (await db.execute(sql`SELECT @@hostname AS serverHostname, DATABASE() AS db`)) as unknown as [
    Array<{ serverHostname: string; db: string | null }>,
  ]
  return { serverHostname: String(rows[0]?.serverHostname ?? ''), database: String(rows[0]?.db ?? '') }
}

export function assertSeedTargetConfirmed(input: {
  url: string
  serverHostname: string
  database: string
  projectCount: number
  caseCount: number
  seedTarget?: string
}): void {
  const { url, serverHostname, database, projectCount, caseCount } = input
  const seedTarget = input.seedTarget ?? process.env.SEED_TARGET
  const holdsData = projectCount > 0 || caseCount > 0
  const remote = !isLocalDatabaseUrl(url)
  if (!holdsData && !remote) return
  const expected = `${serverHostname}/${database}`
  if (seedTarget === expected) return
  const why = [holdsData ? 'it would clear a database that holds data' : null, remote ? 'DATABASE_URL is not local' : null]
    .filter(Boolean)
    .join(' and ')
  throw new Error(
    `Refusing to seed: ${why}. DATABASE_URL points at ${describeDatabaseUrl(url)}; that server calls itself ` +
      `"${serverHostname}" and the database holds ${projectCount} project(s) and ${caseCount} test case(s). ` +
      (seedTarget ? `SEED_TARGET is "${seedTarget}", which doesn't match. ` : '') +
      `If this is exactly the database you mean to wipe, set SEED_TARGET=${expected}`,
  )
}
