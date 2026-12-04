/**
 * Bounce-mailbox IMAP config for Mail Phase 4a.
 *
 * Mirrors the outbound MailConfig pattern in transport.ts: env is the only
 * source, and a missing/invalid set means the scan route stays closed (503)
 * rather than crashing. Does not reuse MAIL_DRAIN_TOKEN — that is a different
 * trust boundary (outbound drain vs inbound bounce scan).
 */

export type BounceImapConfigSource = Readonly<Record<string, string | undefined>>

export interface BounceImapConfig {
  host: string
  port: number
  secure: boolean
  user: string
  password: string
  /** IMAP mailbox/folder to poll (e.g. INBOX). */
  mailbox: string
}

export class BounceConfigError extends Error {
  constructor(
    message: string,
    public readonly missing: string[],
  ) {
    super(message)
    this.name = 'BounceConfigError'
  }
}

function parsePort(raw: string | undefined, fallback: number): number | null {
  if (raw === undefined || raw === '') return fallback
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 1 || n > 65535) return null
  return n
}

function parseBoolLoose(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw === '') return fallback
  const v = raw.trim().toLowerCase()
  if (v === 'true' || v === '1' || v === 'yes') return true
  if (v === 'false' || v === '0' || v === 'no') return false
  return fallback
}

/**
 * Returns null when bounce IMAP is not configured (any required var absent).
 * Throws BounceConfigError only when vars are present but invalid (e.g. bad port).
 */
export function loadBounceImapConfig(
  env: BounceImapConfigSource = process.env,
): BounceImapConfig | null {
  const host = env.MAIL_BOUNCE_IMAP_HOST?.trim() ?? ''
  const user = env.MAIL_BOUNCE_IMAP_USER?.trim() ?? ''
  const password = env.MAIL_BOUNCE_IMAP_PASSWORD ?? ''
  const mailbox = (env.MAIL_BOUNCE_IMAP_MAILBOX?.trim() || 'INBOX')

  const missing: string[] = []
  if (!host) missing.push('MAIL_BOUNCE_IMAP_HOST')
  if (!user) missing.push('MAIL_BOUNCE_IMAP_USER')
  if (!password) missing.push('MAIL_BOUNCE_IMAP_PASSWORD')
  if (missing.length > 0) return null

  const port = parsePort(env.MAIL_BOUNCE_IMAP_PORT, 993)
  if (port === null) {
    throw new BounceConfigError('MAIL_BOUNCE_IMAP_PORT must be an integer 1–65535', [
      'MAIL_BOUNCE_IMAP_PORT',
    ])
  }

  // Port 993 defaults to TLS; 143 defaults to STARTTLS-capable cleartext.
  const secureDefault = port === 993
  const secure = parseBoolLoose(env.MAIL_BOUNCE_IMAP_SECURE, secureDefault)

  return { host, port, secure, user, password, mailbox }
}

/** True when the scan-route shared secret is set (non-empty). */
export function isBounceScanTokenConfigured(
  env: BounceImapConfigSource = process.env,
): boolean {
  return Boolean(env.MAIL_BOUNCE_SCAN_TOKEN?.trim())
}

/**
 * True when both the IMAP mailbox and the scan token are configured.
 * The route uses finer-grained checks so operators get a precise 503 reason.
 */
export function isBounceScanConfigured(
  env: BounceImapConfigSource = process.env,
): boolean {
  return isBounceScanTokenConfigured(env) && loadBounceImapConfig(env) !== null
}
