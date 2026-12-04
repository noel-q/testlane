import { drizzle, type MySql2Database } from 'drizzle-orm/mysql2'
import mysql from 'mysql2/promise'
import * as schema from '../schema'

export * from '../schema'

/**
 * The mysql2 pool + Drizzle client are stashed on globalThis so they survive
 * Next.js dev hot-reloads. Without this, every HMR re-evaluation of this module
 * would call mysql.createPool() again and leak the previous pool's open
 * connections, eventually exhausting MySQL's max_connections ("Too many
 * connections"). In production the module is evaluated once, so the global is
 * just a single shared instance.
 */
const globalForDb = globalThis as unknown as {
  __testlanePool?: mysql.Pool
  __testlaneDb?: MySql2Database<typeof schema>
}

function getDatabaseUrl(): string {
  const url = process.env.DATABASE_URL
  if (!url) {
    throw new Error('DATABASE_URL environment variable is required')
  }
  return url
}

/** Lazily initialised Drizzle client backed by a single shared mysql2 pool. */
export function getDb(): MySql2Database<typeof schema> {
  if (!globalForDb.__testlaneDb) {
    const pool = mysql.createPool({
      uri: getDatabaseUrl(),
      connectionLimit: 20,
      queueLimit: 50,
      enableKeepAlive: true,
      keepAliveInitialDelay: 10_000,
      connectTimeout: 10_000,
      timezone: 'Z',
    })
    globalForDb.__testlanePool = pool
    globalForDb.__testlaneDb = drizzle(pool, { schema, mode: 'default' })
  }
  return globalForDb.__testlaneDb
}

/** Convenience export used by application code. */
export const db = new Proxy({} as MySql2Database<typeof schema>, {
  get(_target, prop) {
    return Reflect.get(getDb(), prop)
  },
})

/**
 * Runs `fn` holding the MySQL named lock `name` (GET_LOCK), on one pooled connection
 * kept for the whole call, so another request asking for the same name waits up to
 * `waitSeconds` and then gets `onBusy()` thrown. The lock goes with the connection if
 * the process dies. `fn` uses `db` as usual; the lock only serialises callers.
 */
export async function withNamedLock<T>(
  name: string,
  waitSeconds: number,
  onBusy: () => Error,
  fn: () => Promise<T>,
): Promise<T> {
  getDb()
  const connection = await globalForDb.__testlanePool!.getConnection()
  // A connection whose lock state is unknown never goes back to the pool: destroying it
  // ends the session, and MySQL drops a session's named locks with it.
  let reusable = true
  try {
    let got: number
    try {
      const [rows] = await connection.query('SELECT GET_LOCK(?, ?) AS got', [name, waitSeconds])
      got = Number((rows as Array<{ got: number | null }>)[0]?.got)
    } catch (err) {
      reusable = false
      throw err
    }
    if (got !== 1) throw onBusy()
    try {
      return await fn()
    } finally {
      try {
        const [rows] = await connection.query('SELECT RELEASE_LOCK(?) AS released', [name])
        reusable = Number((rows as Array<{ released: number | null }>)[0]?.released) === 1
      } catch {
        reusable = false
      }
      if (!reusable) console.warn('[testlane] named lock not released cleanly; dropping its connection', { name })
    }
  } finally {
    if (reusable) connection.release()
    else connection.destroy()
  }
}

/** Verify MySQL connectivity without requiring migrated schema. */
export async function pingDatabase(): Promise<void> {
  const connection = await mysql.createConnection(getDatabaseUrl())
  try {
    await connection.query('SELECT 1')
  } finally {
    await connection.end()
  }
}

/** Close the shared pool (for graceful shutdown in tests or scripts). */
export { resolveUserById } from './auth/resolve-user'
export { getRunProjectId } from './runs/lookup'
export {
  getRunMembershipDetail,
  getRunSummary,
  getRunDetail,
  listProjectRunSummaries,
  listRunMembershipsPage,
  listPlanRunStats,
  listProjectRuns,
  locateRunMembership,
  RunReadError,
  type CaseCountSummary,
  type PlanRunStats,
  type RunDetail,
  type RunListItem,
  type RunMembershipDetail,
  type RunMembershipListItem,
  type RunMembershipsPage,
  type RunSummary,
  type RunSummaryItem,
} from './runs/read'

export async function closeDb(): Promise<void> {
  if (globalForDb.__testlanePool) {
    await globalForDb.__testlanePool.end()
    globalForDb.__testlanePool = undefined
    globalForDb.__testlaneDb = undefined
  }
}
