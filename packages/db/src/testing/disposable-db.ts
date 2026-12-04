/**
 * Shared setup for specs that write to a real database. They run only on a
 * disposable one: DATABASE_URL must name a lane database (`testlane_laneN`) or one
 * ending in `_test`; a spec skips everywhere else, so it can never touch a live
 * local database (testlane-shared.mdc §3).
 */
import type { Logger } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/mysql2'
import mysql from 'mysql2/promise'
import * as schema from '../../schema'

/** Seeded org and Super Admin (`src/seed`). */
export const SEED_ORG_ID = '01SEED00000000000000000001'
export const SEED_ADMIN_ID = '01SEED00000000000000000002'

export function databaseName(): string {
  try {
    return new URL(process.env.DATABASE_URL ?? '').pathname.replace(/^\//, '')
  } catch {
    return ''
  }
}

/** `false` on a disposable database, else the reason to skip (node:test `skip`). */
export function skipUnlessDisposable(): false | string {
  const name = databaseName()
  return /^testlane_lane\d+$/.test(name) || /_test$/.test(name)
    ? false
    : `DATABASE_URL names "${name}", not a disposable database`
}

/**
 * Install the shared client before any service touches it (services read it
 * lazily from globalThis), optionally with a query logger. Returns the pool for
 * direct SQL and for `end()` in `after`.
 */
export function installTestDb(logger?: Logger): mysql.Pool {
  const pool = mysql.createPool({ uri: process.env.DATABASE_URL, connectionLimit: 5, timezone: 'Z' })
  const globalForDb = globalThis as unknown as { __testlanePool?: mysql.Pool; __testlaneDb?: unknown }
  globalForDb.__testlanePool = pool
  globalForDb.__testlaneDb = drizzle(pool, { schema, mode: 'default', ...(logger ? { logger } : {}) })
  return pool
}
