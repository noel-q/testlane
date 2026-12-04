import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { config as loadEnv } from 'dotenv'
import { sql } from 'drizzle-orm'
import { projects, testCases } from '../../schema'
import { backupLocalDatabase } from '../backup/local-backup'
import { isLocalDatabaseUrl } from '../database-url'
import { closeDb, getDb } from '../index'
import { clearSeedData } from './clear'
import { ids, seedRefs, SEED_ORG_SLUG } from './ids'
import { insertSeedData } from './insert'
import { assertSeedTargetConfirmed, readDatabaseTarget } from './seed-target'

const monorepoRoot = path.resolve(process.cwd(), '../..')
loadEnv({ path: path.join(monorepoRoot, '.env') })
loadEnv({ path: path.join(monorepoRoot, '.env.local'), override: true })

function assertLocalDatabase(): void {
  const url = process.env.DATABASE_URL ?? ''
  if (!isLocalDatabaseUrl(url) && process.env.ALLOW_REMOTE_SEED !== 'true') {
    throw new Error(
      'Seed is restricted to local databases (127.0.0.1 / localhost). ' +
        'Set ALLOW_REMOTE_SEED=true to override.',
    )
  }
}

export { ids, seedRefs, SEED_ORG_SLUG } from './ids'
export { SEED_EMAILS } from './insert'
export { loadOrCreateLocalSeedCredentials, readLocalSeedCredentials } from './local-credentials'

/**
 * `clearSeedData` deletes every project in the seed org, including clones
 * and import sandboxes. Refuse unless the DB is empty or the operator set
 * ALLOW_DESTRUCTIVE_SEED=true. Returns the counts it read (G2: a populated
 * database is backed up before it is cleared).
 */
async function assertDestructiveSeedAllowed(): Promise<{ projectCount: number; caseCount: number }> {
  const db = getDb()
  const [{ caseCount }] = await db.select({ caseCount: sql<number>`count(*)` }).from(testCases)
  const [{ projectCount }] = await db.select({ projectCount: sql<number>`count(*)` }).from(projects)
  const cases = Number(caseCount)
  const projectRows = Number(projectCount)
  if ((cases === 0 && projectRows === 0) || process.env.ALLOW_DESTRUCTIVE_SEED === 'true') {
    return { projectCount: projectRows, caseCount: cases }
  }
  throw new Error(
    `Refusing to seed: this database already has ${projectRows} project(s) and ${cases} test case(s). ` +
      'pnpm db:seed wipes the entire seed org (every project, including clones); with the flag set it takes a local backup first. ' +
      'Re-run with ALLOW_DESTRUCTIVE_SEED=true only if you intend to destroy that data.',
  )
}

export async function runSeed(): Promise<void> {
  assertLocalDatabase()
  const db = getDb()
  const { projectCount, caseCount } = await assertDestructiveSeedAllowed()
  // WI-56: a seed that clears data, or reaches a remote server, must name that exact server and database.
  assertSeedTargetConfirmed({
    url: process.env.DATABASE_URL ?? '',
    ...(await readDatabaseTarget(db)),
    projectCount,
    caseCount,
  })

  // G2: a database that holds data is backed up before it is cleared; if the backup fails, nothing is cleared.
  if (projectCount > 0 || caseCount > 0) {
    if (process.env.SKIP_BACKUP === 'true') {
      console.warn('[seed] !!! SKIP_BACKUP=true: clearing a database that holds data WITHOUT a backup. !!!')
    } else {
      await backupLocalDatabase('pre-seed')
    }
  }

  console.log(`[seed] Clearing existing "${SEED_ORG_SLUG}" data…`)
  await clearSeedData(db)

  console.log('[seed] Inserting development data…')
  const seedPasswords = await insertSeedData(db)

  console.log('[seed] Done.')
  console.log('')
  console.log('Organisation:', SEED_ORG_SLUG)
  console.log(
    'Users: 11 (Noel, Riley, Elena, Devon, Owen, Sam, Hana, Tom, Grace, Isaac + break-glass Testlane Admin)',
  )
  console.log('Projects: Demo Project (DP, seeded) + Web App, Mobile App, Admin Portal, Payments API, Billing (empty)')
  console.log(
    'Demo Project (slug "dp"):',
    ids.projects.demo,
    '— 4 folders, 14 cases (1-8 steps each), 2 plans, 4 runs (2 sealed/historical, 1 in-progress, 1 not-started). Every seed user has a project role. Default landing project.',
  )
  console.log('')
  console.log('TestRunService.create() inputs:')
  console.log('  projectId:', seedRefs.projectId)
  console.log('  testPlanId:', seedRefs.testPlanId)
  console.log('  createdBy:', seedRefs.createdBy, '(Riley Chen, Super Admin)')
  console.log('')
  console.log('Local dev login — per-account passwords (also in packages/db/.seed-credentials.local.json):')
  console.log(
    `  noel.quadri@example.com (Noel Quadri, Super Admin) — password: ${seedPasswords['noel.quadri@example.com']}`,
  )
  console.log(
    `  riley.chen@example.com (Riley Chen, Super Admin) — password: ${seedPasswords['riley.chen@example.com']}`,
  )
  console.log(
    `  elena.voss@example.com (Elena Voss, contributor — Editor) — password: ${seedPasswords['elena.voss@example.com']}`,
  )
  console.log(
    `  devon.reyes@example.com (Devon Reyes, contributor — Run Executor) — password: ${seedPasswords['devon.reyes@example.com']}`,
  )
  console.log(
    `  owen.marsh@example.com (Owen Marsh, contributor — Run Executor) — password: ${seedPasswords['owen.marsh@example.com']}`,
  )
  console.log(
    `  sam.okafor@example.com (Sam Okafor, contributor — Editor) — password: ${seedPasswords['sam.okafor@example.com']}`,
  )
  console.log(
    `  hana.lindqvist@example.com (Hana Lindqvist, viewer — Viewer) — password: ${seedPasswords['hana.lindqvist@example.com']}`,
  )
  console.log(
    `  tom.bright@example.com (Tom Bright, contributor — Run Manager) — password: ${seedPasswords['tom.bright@example.com']}`,
  )
  console.log(
    `  grace.holloway@example.com (Grace Holloway, Administrator) — password: ${seedPasswords['grace.holloway@example.com']}`,
  )
  console.log(
    `  isaac.brandt@example.com (Isaac Brandt, contributor — Editor) — password: ${seedPasswords['isaac.brandt@example.com']}`,
  )
  console.log('')
  console.log('Break-glass Testlane Admin (password from DEMO_USER_PASSWORD / .env.example local default; not in .seed-credentials.local.json):')
  console.log(
    `  demo@example.com (Testlane Admin, Super Admin) — password: ${seedPasswords['demo@example.com']}`,
  )
}

async function main(): Promise<void> {
  try {
    await runSeed()
  } catch (err) {
    console.error('[seed] Failed:', err instanceof Error ? err.message : err)
    process.exitCode = 1
  } finally {
    await closeDb()
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  void main()
}
