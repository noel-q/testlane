/**
 * Local database backups (G2, local part): a gzipped mysqldump before anything destructive, and on demand.
 *
 * Local only: every entry point refuses a DATABASE_URL whose host isn't this machine (no override). Files go to
 * `~/Documents/Testlane-backups/<database>/` (or `$TESTLANE_BACKUP_DIR/<database>/`), never /tmp and never the repo.
 * The dump runs through a host `mysqldump`/`mysql` when on PATH, otherwise `docker exec -i testlane-mysql …`
 * (the container from docker-compose.yml; not `docker compose exec`, which finds no service from a lane
 * worktree). The password reaches the child as MYSQL_PWD, never on a command line.
 *
 * BUG-329: a URL on 127.0.0.1 may be a tunnel to another server, and the container fallback reaches the container's own
 * server whatever the URL says. So every backup and restore first checks that its tool reaches the server and database
 * the app reaches, and a restore or a manual backup also needs RESTORE_TARGET=<@@hostname>/<database>.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import zlib from 'node:zlib'
import { sql } from 'drizzle-orm'
import { databaseNameFromUrl, describeDatabaseUrl, isLocalDatabaseUrl } from '../database-url'
import { getDb } from '../index'
import { readDatabaseTarget, type DatabaseTarget } from '../seed/seed-target'
import { assertRestoreTargetConfirmed, assertToolReachesSameServer } from './backup-target'

export type BackupReason = 'manual' | 'pre-seed' | 'pre-migrate' | 'pre-restore'

/** Automatic backups kept per database; `manual` ones are never pruned. */
export const AUTOMATIC_BACKUPS_KEPT = 10

const DOCKER_CONTAINER = 'testlane-mysql'
const BACKUP_FILE = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-(manual|pre-seed|pre-migrate|pre-restore)\.sql\.gz$/

interface LocalTarget {
  database: string
  host: string
  port: string
  user: string
  password: string
}

/** The parsed local target, or an error naming host and database (never the password). */
export function localTarget(url = process.env.DATABASE_URL ?? ''): LocalTarget {
  if (!isLocalDatabaseUrl(url)) {
    throw new Error(
      `Refusing: backups and restores are local only, and DATABASE_URL points at ${describeDatabaseUrl(url)}. ` +
        'There is no override.',
    )
  }
  const parsed = new URL(url)
  const database = databaseNameFromUrl(url)
  if (!database) throw new Error('Refusing: DATABASE_URL names no database.')
  return {
    database,
    host: parsed.hostname.replace(/^\[(.*)\]$/, '$1'),
    port: parsed.port || '3306',
    user: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password),
  }
}

export function backupDirectory(database: string): string {
  const root = process.env.TESTLANE_BACKUP_DIR || path.join(os.homedir(), 'Documents', 'Testlane-backups')
  return path.join(root, database)
}

function onPath(command: string): boolean {
  return spawnSync(command, ['--version'], { stdio: 'ignore' }).status === 0
}

/** Spawns a MySQL client tool on the host, or inside the testlane-mysql container when the host has none. */
function spawnMysqlTool(tool: 'mysqldump' | 'mysql', target: LocalTarget, args: string[]): ChildProcess {
  const env = { ...process.env, MYSQL_PWD: target.password }
  if (onPath(tool)) {
    return spawn(tool, ['-h', target.host, '-P', target.port, '-u', target.user, ...args], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
  }
  // Inside the container MySQL listens on its own 3306, whatever port the host maps it to.
  return spawn(
    'docker',
    ['exec', '-i', '-e', 'MYSQL_PWD', DOCKER_CONTAINER, tool, '-h', '127.0.0.1', '-P', '3306', '-u', target.user, ...args],
    { env, stdio: ['pipe', 'pipe', 'pipe'] },
  )
}

function exited(child: ChildProcess, label: string): Promise<void> {
  let stderr = ''
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString()
  })
  return new Promise((resolve, reject) => {
    child.on('error', (err) => reject(new Error(`${label} could not start: ${err.message}`)))
    child.on('close', (code) => {
      // mysqldump and mysql warn about the password on stderr even with MYSQL_PWD on some versions: ignore warnings.
      const problems = stderr
        .split('\n')
        .filter((line) => line.trim() && !/^(mysqldump|mysql): \[Warning\]/.test(line.trim()))
      if (code === 0) resolve()
      else reject(new Error(`${label} exited with code ${code}${problems.length ? `: ${problems.join(' | ')}` : ''}`))
    })
  })
}

/** BUG-329: `SELECT @@hostname, DATABASE()` through the tool itself, which may reach another server than the app. */
async function readToolTarget(target: LocalTarget): Promise<DatabaseTarget> {
  const child = spawnMysqlTool('mysql', target, ['-N', '-B', '-e', 'SELECT @@hostname, DATABASE()', target.database])
  child.stdin?.end()
  let stdout = ''
  child.stdout?.on('data', (chunk: Buffer) => {
    stdout += chunk.toString()
  })
  await exited(child, 'mysql')
  const [serverHostname = '', database = ''] = stdout.trim().split('\t')
  return { serverHostname, database }
}

/**
 * BUG-329: the app's reading of DATABASE_URL's server and database, after checking the tool reaches the same one
 * (refusing, naming both, when it doesn't).
 */
async function assertToolReachesDatabaseUrl(target: LocalTarget): Promise<DatabaseTarget> {
  const app = await readDatabaseTarget(getDb() as never)
  const tool = await readToolTarget(target)
  assertToolReachesSameServer({ app, tool, url: process.env.DATABASE_URL ?? '' })
  return app
}

/** Project and case counts of the DATABASE_URL database; null when it holds no Testlane tables. */
export async function currentCounts(): Promise<{ projects: number; cases: number } | null> {
  try {
    const [rows] = (await getDb().execute(
      sql`SELECT (SELECT COUNT(*) FROM projects) AS projects, (SELECT COUNT(*) FROM test_cases) AS cases`,
    )) as unknown as [Array<{ projects: number | string; cases: number | string }>]
    return { projects: Number(rows[0]?.projects ?? 0), cases: Number(rows[0]?.cases ?? 0) }
  } catch {
    return null
  }
}

/** BUG-329: RESTORE_TARGET must name the app's server and database exactly. */
async function assertTargetNamed(app: DatabaseTarget, action: 'restore' | 'backup'): Promise<void> {
  const counts = await currentCounts()
  assertRestoreTargetConfirmed({
    url: process.env.DATABASE_URL ?? '',
    ...app,
    projectCount: counts?.projects ?? 0,
    caseCount: counts?.cases ?? 0,
    action,
  })
}

/** The `RESTORE_TARGET` value for the DATABASE_URL database, for a refusal or a preview to print. */
export async function restoreTargetValue(): Promise<string> {
  const app = await readDatabaseTarget(getDb() as never)
  return `${app.serverHostname}/${app.database}`
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`
}

/** Deletes the oldest automatic backups past AUTOMATIC_BACKUPS_KEPT. Never a `manual` one or a foreign file. */
export function pruneAutomaticBackups(directory: string): string[] {
  const automatic = fs
    .readdirSync(directory)
    .filter((name) => BACKUP_FILE.test(name) && !name.endsWith('-manual.sql.gz'))
    .sort()
    .reverse()
  const pruned = automatic.slice(AUTOMATIC_BACKUPS_KEPT)
  for (const name of pruned) fs.unlinkSync(path.join(directory, name))
  return pruned
}

/**
 * Writes `<UTC timestamp>-<reason>.sql.gz` for the local database in DATABASE_URL, streamed through gzip (never
 * held in memory), prints its path and size, prunes old automatic backups and returns the path. Throws, leaving no
 * partial file, when the database isn't local or the dump fails.
 */
export async function backupLocalDatabase(
  reason: BackupReason,
  /** Set only by restoreLocalDatabase, which checked the tool and the target just before its `pre-restore` backup. */
  options: { targetChecked?: boolean } = {},
): Promise<string> {
  const target = localTarget()
  if (!options.targetChecked) {
    // BUG-329: a manual backup names its target; every backup checks its tool reaches DATABASE_URL's server.
    if (reason === 'manual') await assertTargetNamed(await readDatabaseTarget(getDb() as never), 'backup')
    await assertToolReachesDatabaseUrl(target)
  }
  const directory = backupDirectory(target.database)
  fs.mkdirSync(directory, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const file = path.join(directory, `${stamp}-${reason}.sql.gz`)
  const partial = `${file}.partial`

  const dump = spawnMysqlTool('mysqldump', target, [
    '--single-transaction',
    '--no-tablespaces',
    '--routines',
    '--triggers',
    '--set-gtid-purged=OFF',
    target.database,
  ])
  dump.stdin?.end()
  try {
    await Promise.all([
      pipeline(dump.stdout!, zlib.createGzip(), fs.createWriteStream(partial, { mode: 0o600 })),
      exited(dump, 'mysqldump'),
    ])
    fs.renameSync(partial, file)
  } catch (err) {
    fs.rmSync(partial, { force: true })
    throw err
  }

  const size = fs.statSync(file).size
  console.log(`[backup] ${reason} backup of ${target.database}: ${file} (${formatSize(size)})`)
  if (reason !== 'manual') {
    for (const name of pruneAutomaticBackups(directory)) console.log(`[backup] Pruned old automatic backup ${name}`)
  }
  return file
}

/** Streams a `.sql.gz` (or plain `.sql`) backup into the local database, after a `pre-restore` backup of it. */
export async function restoreLocalDatabase(file: string): Promise<void> {
  const target = localTarget()
  if (!fs.existsSync(file)) throw new Error(`No such backup file: ${file}`)
  // BUG-329: before anything is written, the pre-restore backup included.
  await assertTargetNamed(await readDatabaseTarget(getDb() as never), 'restore')
  await assertToolReachesDatabaseUrl(target)
  await backupLocalDatabase('pre-restore', { targetChecked: true })

  const client = spawnMysqlTool('mysql', target, [target.database])
  const source = fs.createReadStream(file)
  await Promise.all([
    file.endsWith('.gz') ? pipeline(source, zlib.createGunzip(), client.stdin!) : pipeline(source, client.stdin!),
    exited(client, 'mysql'),
  ])
  console.log(`[backup] Restored ${path.basename(file)} into ${target.database}.`)
}

/**
 * True when the journal holds a migration newer than the newest one the database recorded, or the database has
 * no migrations table yet. Uses the same "largest journal `when`" as /api/health (WI-15).
 */
export async function hasPendingMigrations(): Promise<boolean> {
  const { EXPECTED_MIGRATION, readAppliedMigrationWhen } = await import('../schema-version')
  try {
    return EXPECTED_MIGRATION.when > (await readAppliedMigrationWhen())
  } catch (err) {
    const code = (err as { code?: string; cause?: { code?: string } }).code ?? (err as { cause?: { code?: string } }).cause?.code
    if (code === 'ER_NO_SUCH_TABLE' || (err instanceof Error && err.message.includes('has no applied migration'))) {
      return true
    }
    throw err
  }
}
