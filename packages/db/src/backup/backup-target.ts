/**
 * BUG-329: a restore, or a manual backup, only acts on the database the operator named. A tunnel to a remote server
 * listens on 127.0.0.1, so `localTarget()`'s URL test can't tell it from the local Docker database; the server's own
 * `@@hostname` can (WI-56's `SEED_TARGET`, `seed-target.ts`). And the dump and restore tools connect on their own: when
 * the host has no MySQL client they run inside the testlane-mysql container, which reaches the container's server
 * whatever DATABASE_URL says, so the tool's reading must match the app's. Pure: no database access here.
 */
import { describeDatabaseUrl } from '../database-url'
import type { DatabaseTarget } from '../seed/seed-target'

export function assertRestoreTargetConfirmed(input: {
  url: string
  serverHostname: string
  database: string
  projectCount: number
  caseCount: number
  restoreTarget?: string
  /** What the operator asked for: a restore (default) or a manual backup. */
  action?: 'restore' | 'backup'
}): void {
  const { url, serverHostname, database, projectCount, caseCount } = input
  const restoreTarget = input.restoreTarget ?? process.env.RESTORE_TARGET
  const expected = `${serverHostname}/${database}`
  if (restoreTarget === expected) return
  const what =
    input.action === 'backup'
      ? `back up: a manual backup must name the database it reads`
      : `restore: a restore overwrites the database it names`
  throw new Error(
    `Refusing to ${what}. DATABASE_URL points at ${describeDatabaseUrl(url)}; that server calls itself ` +
      `"${serverHostname}" and the database ${database} holds ${projectCount} project(s) and ${caseCount} test case(s). ` +
      (restoreTarget ? `RESTORE_TARGET is "${restoreTarget}", which doesn't match. ` : '') +
      `If this is exactly the database you mean, set RESTORE_TARGET=${expected}`,
  )
}

/** The dump or restore tool must reach the server and database DATABASE_URL reaches; both readings are named. */
export function assertToolReachesSameServer(input: { app: DatabaseTarget; tool: DatabaseTarget; url: string }): void {
  const { app, tool, url } = input
  if (app.serverHostname === tool.serverHostname && app.database === tool.database) return
  throw new Error(
    `Refusing: the MySQL client tool reaches "${tool.serverHostname}/${tool.database}", but DATABASE_URL ` +
      `(${describeDatabaseUrl(url)}) reaches "${app.serverHostname}/${app.database}". A backup or restore through that ` +
      'tool would act on a different database. Install a MySQL client that reaches the same server, or fix DATABASE_URL.',
  )
}
