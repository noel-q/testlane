/**
 * Outbound SMTP transport for Testlane.
 *
 * Consolidated from `apps/web/src/lib/mail/smtp.ts` (b11d0a7) into `@testlane/db`
 * so the outbox drain (EmailService) can send without importing from apps/web.
 *
 * Behavioural differences vs the landed smtp.ts (kept where they already met
 * production needs; Part A additions layered on top — see QA report):
 * - From-address: prefers `MAIL_FROM`, falls back to landed `SMTP_FROM`
 *   (ECS task defs already ship `SMTP_FROM`).
 * - Encryption: keeps landed `SMTP_ENCRYPTION` (`none|tls|starttls`) and
 *   `ignoreTLS` for the cleartext relay; also honours Part A's
 *   `SMTP_REQUIRE_TLS` when set without `SMTP_ENCRYPTION`.
 * - Config presence: Part A's `loadMailConfig()` throws `MailConfigError`
 *   listing every missing/invalid var; landed soft-null helpers
 *   (`getSmtpConfigFromEnv` / `isSmtpConfigured`) remain for the admin
 *   email-test route.
 * - Lifecycle: Part A pooled transporter on `globalThis` with hard timeouts;
 *   landed per-call create/close is replaced by that pool for all send paths.
 * - `SMTP_PASS` is not trimmed (Part A); landed code trimmed it.
 */
import { createHash } from 'node:crypto'
import { hostname } from 'node:os'
import nodemailer from 'nodemailer'
import type { Transporter } from 'nodemailer'
import type SMTPPool from 'nodemailer/lib/smtp-pool'

// ---------------------------------------------------------------------------
// Part A — config
// ---------------------------------------------------------------------------

export type SmtpEncryption = 'none' | 'tls' | 'starttls'
export type MailConfigSource = Readonly<Record<string, string | undefined>>

export interface MailConfig {
  host: string
  port: number
  secure: boolean
  /**
   * Must default to false. The confirmed production testlane is port 25 with no
   * encryption; defaulting requireTLS to true would make every send fail.
   * Do not "harden" this without changing the testlane first.
   */
  requireTLS: boolean
  /** Landed encryption mode — drives secure / requireTLS / ignoreTLS together. */
  encryption: SmtpEncryption
  auth: { user: string; pass: string } | null
  tlsRejectUnauthorized: boolean
  from: string
  replyTo: string | null
  maxAttempts: number
}

/**
 * `MAIL_MAX_ATTEMPTS` (default 3); null when set but not a positive integer. Deploy-wide
 * (no org setting carries it), so the drain reads it once for every org's mail (WI-109).
 */
export function readMaxAttempts(env: MailConfigSource): number | null {
  const raw = env.MAIL_MAX_ATTEMPTS
  if (raw === undefined || raw.trim() === '') return 3
  const n = Number(raw)
  return Number.isInteger(n) && n >= 1 ? n : null
}

export class MailConfigError extends Error {
  constructor(
    message: string,
    public readonly missing: string[],
  ) {
    super(message)
    this.name = 'MailConfigError'
  }
}

/** Landed error class — kept for admin email-test route compatibility. */
export class MailError extends Error {
  constructor(
    message: string,
    public readonly code: 'SMTP_NOT_CONFIGURED' | 'SMTP_SEND_FAILED',
  ) {
    super(message)
    this.name = 'MailError'
  }
}

function parseBoolStrictTrue(raw: string | undefined): boolean {
  return raw === 'true'
}

function parseBoolLoose(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw === '') return fallback
  const v = raw.trim().toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(v)) return true
  if (['0', 'false', 'no', 'off'].includes(v)) return false
  return fallback
}

function parseEncryption(
  raw: string | undefined,
  secure: boolean,
  requireTLS: boolean,
): SmtpEncryption {
  const v = (raw ?? '').trim().toLowerCase()
  if (v === 'none' || v === 'plain' || v === 'off') return 'none'
  if (v === 'tls' || v === 'ssl') return 'tls'
  if (v === 'starttls') return 'starttls'
  if (requireTLS) return 'starttls'
  return secure ? 'tls' : 'none'
}

/**
 * Parses one injectable key/value source. Task-01 passes process.env; task-02
 * may pass DB settings resolved over env fallback without changing transport
 * or send/verify code. Throws MailConfigError listing every missing/invalid
 * var at once. Never includes values (especially SMTP_PASS) in the message.
 */
export function loadMailConfig(
  env: MailConfigSource = process.env,
): MailConfig {
  const missing: string[] = []

  const host = env.SMTP_HOST?.trim() ?? ''
  if (!host) missing.push('SMTP_HOST')

  const portRaw = env.SMTP_PORT
  let port = NaN
  if (portRaw === undefined || portRaw.trim() === '') {
    missing.push('SMTP_PORT')
  } else {
    port = Number(portRaw)
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      missing.push('SMTP_PORT')
    }
  }

  // Prefer Part A MAIL_FROM; fall back to landed SMTP_FROM (already in ECS).
  const from = (env.MAIL_FROM ?? env.SMTP_FROM)?.trim() ?? ''
  if (!from) missing.push('MAIL_FROM')

  const maxAttempts = readMaxAttempts(env)
  if (maxAttempts === null) missing.push('MAIL_MAX_ATTEMPTS')

  if (missing.length > 0) {
    throw new MailConfigError(
      `mail: SMTP config incomplete — missing or invalid: ${missing.join(', ')}`,
      missing,
    )
  }

  const secureFlag = parseBoolStrictTrue(env.SMTP_SECURE)
  // requireTLS defaults false — production testlane is cleartext on port 25.
  const requireTLSFlag = parseBoolStrictTrue(env.SMTP_REQUIRE_TLS)
  const encryption = parseEncryption(
    env.SMTP_ENCRYPTION ?? env.SMTP_SECURE,
    secureFlag,
    requireTLSFlag,
  )

  const user = env.SMTP_USER?.trim() ?? ''
  // Part A: do not trim SMTP_PASS (passwords may have significant trailing space).
  const pass = env.SMTP_PASS ?? ''
  const auth =
    user.length > 0 && pass.length > 0 ? { user, pass } : null

  const tlsRejectUnauthorized = parseBoolLoose(
    env.SMTP_TLS_REJECT_UNAUTHORIZED,
    true,
  )
  const replyToRaw = env.MAIL_REPLY_TO?.trim() ?? ''
  const replyTo = replyToRaw.length > 0 ? replyToRaw : null

  return {
    host,
    port,
    secure: encryption === 'tls',
    requireTLS: encryption === 'starttls' || requireTLSFlag,
    encryption,
    auth,
    tlsRejectUnauthorized,
    from,
    replyTo,
    // Non-null here: a null is in `missing`, which threw above.
    maxAttempts: maxAttempts ?? 3,
  }
}

// ---------------------------------------------------------------------------
// Landed soft helpers (admin email-test route)
// ---------------------------------------------------------------------------

export interface SmtpConfig {
  host: string
  port: number
  secure: boolean
  encryption: SmtpEncryption
  from: string
  user?: string
  pass?: string
}

export interface SendMailInput {
  to: string | string[]
  subject: string
  text?: string
  html?: string
  from?: string
}

/** Soft read — returns null when host is unset (landed behaviour). */
export function getSmtpConfigFromEnv(
  env: MailConfigSource = process.env,
): SmtpConfig | null {
  const host = env.SMTP_HOST?.trim()
  if (!host) return null

  try {
    const cfg = loadMailConfig(env)
    return {
      host: cfg.host,
      port: cfg.port,
      secure: cfg.secure,
      encryption: cfg.encryption,
      from: cfg.from,
      ...(cfg.auth ? { user: cfg.auth.user, pass: cfg.auth.pass } : {}),
    }
  } catch (err) {
    if (err instanceof MailConfigError) {
      throw new MailError(
        err.message,
        'SMTP_NOT_CONFIGURED',
      )
    }
    throw err
  }
}

export function isSmtpConfigured(env: MailConfigSource = process.env): boolean {
  try {
    return getSmtpConfigFromEnv(env) !== null
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// Transport creation (pooled, globalThis-cached)
// ---------------------------------------------------------------------------

/**
 * One pooled transport per distinct config (WI-109: each org's mail goes through its own
 * settings, so a drain may use several in turn). Bounded; the oldest is closed past the cap.
 */
const MAX_CACHED_TRANSPORTS = 16
const globalForMail = globalThis as unknown as {
  __testlaneMailTransports?: Map<string, Transporter>
}

function transportCacheKey(config: MailConfig): string {
  return [
    config.host,
    config.port,
    config.secure,
    config.requireTLS,
    config.encryption,
    config.tlsRejectUnauthorized,
    config.auth?.user ?? '',
    // Never the password itself (the key might get logged); a hash of it, so any password
    // change rebuilds the transport, even one of the same length (WI-109 review of !119).
    config.auth ? `auth:${config.auth.user}:${createHash('sha256').update(config.auth.pass).digest('hex')}` : 'noauth',
  ].join('|')
}

function buildTransportOptions(config: MailConfig): SMTPPool.Options {
  const requireTLS = config.encryption === 'starttls' || config.requireTLS
  const ignoreTLS = config.encryption === 'none'

  const options: SMTPPool.Options = {
    host: config.host,
    port: config.port,
    secure: config.secure,
    requireTLS,
    ignoreTLS,
    pool: true,
    maxConnections: 2,
    maxMessages: 50,
    // Timeouts are not optional — nodemailer defaults are minutes long; a
    // blocked port 25 with default timeouts looks like a hang.
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
    tls: {
      rejectUnauthorized: config.tlsRejectUnauthorized,
    },
  }

  // Omit auth entirely when credentials are absent — nodemailer attempts AUTH
  // if the key exists (even with empty strings).
  if (config.auth) {
    options.auth = {
      user: config.auth.user,
      pass: config.auth.pass,
    }
  }

  return options
}

export function getMailTransport(config: MailConfig): Transporter {
  const key = transportCacheKey(config)
  const cache = (globalForMail.__testlaneMailTransports ??= new Map())
  const existing = cache.get(key)
  if (existing) return existing
  if (cache.size >= MAX_CACHED_TRANSPORTS) {
    const [oldestKey, oldest] = cache.entries().next().value as [string, Transporter]
    oldest.close()
    cache.delete(oldestKey)
  }
  const transport = nodemailer.createTransport(buildTransportOptions(config))
  cache.set(key, transport)
  return transport
}

export async function verifyMailTransport(config: MailConfig): Promise<void> {
  await getMailTransport(config).verify()
}

function resolveMailConfig(config?: MailConfig): MailConfig {
  if (config) return config
  try {
    return loadMailConfig()
  } catch (err) {
    if (err instanceof MailConfigError) {
      throw new MailError(err.message, 'SMTP_NOT_CONFIGURED')
    }
    throw err
  }
}

export async function sendMail(
  input: SendMailInput,
  config?: MailConfig,
): Promise<{ messageId: string }> {
  const resolvedConfig = resolveMailConfig(config)
  try {
    const info = await getMailTransport(resolvedConfig).sendMail({
      from: input.from ?? resolvedConfig.from,
      to: input.to,
      subject: input.subject,
      text: input.text,
      html: input.html,
      ...(resolvedConfig.replyTo ? { replyTo: resolvedConfig.replyTo } : {}),
    })
    return { messageId: info.messageId }
  } catch (err) {
    if (err instanceof MailError) throw err
    const message = err instanceof Error ? err.message : 'Unknown SMTP error'
    throw new MailError(message, 'SMTP_SEND_FAILED')
  }
}

/** Lightweight connectivity check (EHLO). Does not send a message. */
export async function verifySmtp(
  config?: MailConfig,
): Promise<{
  ok: true
  host: string
  port: number
  encryption: SmtpEncryption
  auth: boolean
}> {
  const resolvedConfig = resolveMailConfig(config)
  try {
    await verifyMailTransport(resolvedConfig)
    return {
      ok: true,
      host: resolvedConfig.host,
      port: resolvedConfig.port,
      encryption: resolvedConfig.encryption,
      auth: Boolean(resolvedConfig.auth),
    }
  } catch (err) {
    if (err instanceof MailError) throw err
    const message = err instanceof Error ? err.message : 'Unknown SMTP error'
    throw new MailError(message, 'SMTP_SEND_FAILED')
  }
}

/** Default drain worker id — hostname:pid, truncated to 64 chars. */
export function defaultMailWorkerId(): string {
  const raw = `${hostname()}:${process.pid}`
  return raw.length <= 64 ? raw : raw.slice(0, 64)
}
