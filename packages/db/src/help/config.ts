/**
 * BookStack settings for the Help sync (N-WI-12). Server only. With any of the four unset, Help is "not configured":
 * the sync is a no-op that says so, and Help shows its empty state. Nothing here ever logs or returns the token
 * values; messages name the variables only.
 */

export const HELP_ENV_NAMES = [
  'BOOKSTACK_URL',
  'BOOKSTACK_TOKEN_ID',
  'BOOKSTACK_TOKEN_SECRET',
  'BOOKSTACK_HELP_BOOK_ID',
] as const

export interface HelpBookStackConfig {
  /** Origin only, no trailing slash (https://bookstack.example.com). */
  origin: string
  tokenId: string
  tokenSecret: string
  bookId: number
}

export class HelpConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'HelpConfigError'
  }
}

/** Null when any of the four is unset or blank; throws HelpConfigError when set but unusable (names only). */
export function loadHelpConfig(env: Record<string, string | undefined> = process.env): HelpBookStackConfig | null {
  const values = HELP_ENV_NAMES.map((name) => env[name]?.trim() ?? '')
  if (values.some((v) => v === '')) return null
  const [url, tokenId, tokenSecret, rawBookId] = values
  let origin: string
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error('protocol')
    origin = parsed.origin
  } catch {
    throw new HelpConfigError('BOOKSTACK_URL is not an http(s) address.')
  }
  const bookId = Number(rawBookId)
  if (!Number.isInteger(bookId) || bookId <= 0) {
    throw new HelpConfigError('BOOKSTACK_HELP_BOOK_ID is not a positive whole number.')
  }
  return { origin, tokenId, tokenSecret, bookId }
}
