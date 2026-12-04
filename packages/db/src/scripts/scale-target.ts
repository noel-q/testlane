/**
 * WI-84: the scale generator writes 125,000 cases into whatever DATABASE_URL names, so it only accepts a database
 * that is clearly disposable and on this machine: a local host (`isLocalDatabaseUrl`) and a name that is a lane
 * database (`testlane_laneN`) or contains `scratch`. No override.
 */
import { databaseNameFromUrl, describeDatabaseUrl, isLocalDatabaseUrl } from '../database-url'

const ALLOWED_NAME = /^testlane_lane\d+$|scratch/i

/** The database name when the target is allowed; otherwise throws, naming host and database (never the password). */
export function checkScaleTarget(url: string): string {
  const name = databaseNameFromUrl(url)
  if (!name) throw new Error('Refusing: DATABASE_URL is not set or names no database.')
  if (!isLocalDatabaseUrl(url) || !ALLOWED_NAME.test(name)) {
    throw new Error(
      `Refusing: DATABASE_URL points at ${describeDatabaseUrl(url)}. The scale generator only writes to a database ` +
        'on this machine (localhost, 127.0.0.1 or ::1) named testlane_laneN or containing "scratch".',
    )
  }
  return name
}
