/**
 * Local-only randomly generated seed passwords.
 *
 * Persisted to packages/db/.seed-credentials.local.json (git-ignored).
 * Generated once; subsequent seeds re-read and preserve existing entries,
 * only adding newly missing emails.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { generatePassword } from '../auth/generate-password'

const CREDENTIALS_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../.seed-credentials.local.json',
)

/**
 * Read-only: the passwords already saved for the given seed emails, or null when the file is missing,
 * unreadable or lacks any of them. Never creates or changes the file (G4: validation scripts check the
 * seed rather than reseed it).
 */
export function readLocalSeedCredentials(emails: string[]): Record<string, string> | null {
  if (!fs.existsSync(CREDENTIALS_PATH)) return null
  try {
    const parsed = JSON.parse(fs.readFileSync(CREDENTIALS_PATH, 'utf8')) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const map = parsed as Record<string, unknown>
    if (emails.some((email) => typeof map[email] !== 'string' || !map[email])) return null
    return Object.fromEntries(emails.map((email) => [email, map[email] as string]))
  } catch {
    return null
  }
}

/**
 * Load or create a map of email → random password for the given seed emails.
 * Existing passwords are never regenerated; only missing emails get new ones.
 */
export function loadOrCreateLocalSeedCredentials(
  emails: string[],
): Record<string, string> {
  let map: Record<string, string> = {}
  let created = false
  let mutated = false

  if (fs.existsSync(CREDENTIALS_PATH)) {
    try {
      const raw = fs.readFileSync(CREDENTIALS_PATH, 'utf8')
      const parsed = JSON.parse(raw) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        map = { ...(parsed as Record<string, string>) }
      }
    } catch {
      map = {}
    }
  } else {
    created = true
  }

  for (const email of emails) {
    if (!map[email] || typeof map[email] !== 'string') {
      map[email] = generatePassword()
      mutated = true
    }
  }

  if (created || mutated) {
    fs.writeFileSync(CREDENTIALS_PATH, JSON.stringify(map, null, 2) + '\n', {
      mode: 0o600,
    })
    if (created) {
      console.log(
        '[seed] Generated local-only credentials file at packages/db/.seed-credentials.local.json (git-ignored, never commit this).',
      )
    }
  }

  return map
}
