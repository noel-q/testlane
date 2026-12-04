/**
 * Compare live password hashes for seed accounts against the passwords a fresh
 * seed run would use (packages/db/.seed-credentials.local.json + DEMO_USER_PASSWORD
 * for demo@example.com).
 *
 * Reports match / mismatch / missing only — never prints plaintext passwords or
 * hash values.
 *
 * Run: pnpm db:verify-seed-passwords
 * Optional: SEED_CREDENTIALS_PATH=/path/to/map.json for a non-local credentials file
 *           (e.g. a QA-side copy kept outside the repo).
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { config as loadEnv } from 'dotenv'
import bcryptjs from 'bcryptjs'
import { inArray } from 'drizzle-orm'
import { users } from '../../schema'
import { closeDb, getDb } from '../index'
import { SEED_EMAILS } from '../seed/insert'
import {
  assertProductionDemoPasswordSafe,
  LOCAL_DEMO_ADMIN_PASSWORD_DEFAULT,
} from '../auth/demo-password-guard'
import { isLocalDatabaseUrl } from '../database-url'

const monorepoRoot = path.resolve(process.cwd(), '../..')
loadEnv({ path: path.join(monorepoRoot, '.env') })
loadEnv({ path: path.join(monorepoRoot, '.env.local'), override: true })

const DEFAULT_CREDENTIALS_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../.seed-credentials.local.json',
)

type RowResult = {
  email: string
  status: 'match' | 'mismatch' | 'missing_user' | 'missing_password' | 'no_hash'
}

function resolveDemoAdminPassword(): string {
  assertProductionDemoPasswordSafe()
  const fromEnv = process.env.DEMO_USER_PASSWORD
  if (fromEnv && fromEnv.length > 0) return fromEnv
  if (isLocalDatabaseUrl(process.env.DATABASE_URL ?? '')) return LOCAL_DEMO_ADMIN_PASSWORD_DEFAULT
  throw new Error(
    'DEMO_USER_PASSWORD is unset and DATABASE_URL is not local — cannot verify demo@example.com.',
  )
}

function loadExpectedPasswords(): Record<string, string> {
  const credentialsPath = process.env.SEED_CREDENTIALS_PATH ?? DEFAULT_CREDENTIALS_PATH
  if (!fs.existsSync(credentialsPath)) {
    throw new Error(
      `Credentials file not found at ${credentialsPath}. Run pnpm db:seed locally first, or set SEED_CREDENTIALS_PATH.`,
    )
  }
  const parsed = JSON.parse(fs.readFileSync(credentialsPath, 'utf8')) as unknown
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Credentials file at ${credentialsPath} is not a JSON object.`)
  }
  const map = { ...(parsed as Record<string, string>) }
  map['demo@example.com'] = resolveDemoAdminPassword()
  return map
}

async function main(): Promise<void> {
  const expected = loadExpectedPasswords()
  const emails = [...SEED_EMAILS, 'demo@example.com'] as string[]
  const db = getDb()

  try {
    const rows = await db
      .select({
        email: users.email,
        passwordHash: users.passwordHash,
      })
      .from(users)
      .where(inArray(users.email, emails))

    const byEmail = new Map(rows.map((r) => [r.email.toLowerCase(), r]))
    const results: RowResult[] = []

    for (const email of emails) {
      const password = expected[email]
      if (!password || typeof password !== 'string') {
        results.push({ email, status: 'missing_password' })
        continue
      }
      const row = byEmail.get(email.toLowerCase())
      if (!row) {
        results.push({ email, status: 'missing_user' })
        continue
      }
      if (!row.passwordHash) {
        results.push({ email, status: 'no_hash' })
        continue
      }
      const ok = bcryptjs.compareSync(password, row.passwordHash)
      results.push({ email, status: ok ? 'match' : 'mismatch' })
    }

    const mismatched = results.filter((r) => r.status !== 'match')
    console.log('[verify-seed-passwords] Compared', results.length, 'seed accounts against live hashes.')
    for (const r of results) {
      const mark = r.status === 'match' ? 'OK' : 'DRIFT'
      console.log(`  ${mark}  ${r.email}  (${r.status})`)
    }

    if (mismatched.length > 0) {
      console.error(
        `\n[verify-seed-passwords] ${mismatched.length} account(s) do not match the expected seed password. ` +
          'Re-seed the target DB, or re-issue the password via Admin → Users (coordinate for shared QA).',
      )
      process.exitCode = 1
      return
    }
    console.log('\n[verify-seed-passwords] All seed accounts match.')
  } finally {
    await closeDb()
  }
}

main().catch((err) => {
  console.error('[verify-seed-passwords] Failed:', err instanceof Error ? err.message : err)
  process.exitCode = 1
  void closeDb()
})
