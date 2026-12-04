/**
 * AdminMailSettingsService.ts
 * Testlane — org-scoped SMTP settings (Mail task-02)
 *
 * This stays separate from AdminSettingsService, whose contract is roles and
 * API keys. Reads and Verify connection need an active global admin; saving the
 * settings and sending a test email need a Super Admin (BUG-286: an
 * Administrator could point the org's mail, password resets included, at a
 * server they read). The drain resolves
 * each message's own org's row (WI-109); actor-scoped test sends resolve the
 * actor's organisation.
 *
 * DB values override matching environment values only while enabled. Missing
 * DB fields fall back individually, except that a row with another host never
 * inherits the env SMTP_USER/SMTP_PASS. Password ciphertext is decrypted only
 * server-side and is never returned or audit-logged.
 */
import { eq } from 'drizzle-orm'
import {
  mailSettings,
  type MailSettings,
  type NewMailSettings,
} from '../schema'
import { db } from '../src/index'
import {
  loadMailConfig,
  MailConfigError,
  type MailConfig,
  type MailConfigSource,
} from '../src/mail/transport'
import { decryptSecret, encryptSecret } from '../src/mail/settings-crypto'
import { createId } from '../src/utils/id'
import { recordAudit } from './AuditService'
import { getActorOrgAccess, isOrgAdminLevel } from '../src/rbac/assert-min-role'

type MailEncryption = NonNullable<MailSettings['encryption']>

export type AdminMailSettingsErrorCode =
  | 'INSUFFICIENT_PERMISSIONS'
  | 'MAIL_SETTINGS_ENCRYPTION_KEY_INVALID'
  | 'MAIL_SETTINGS_INVALID'

export class AdminMailSettingsServiceError extends Error {
  constructor(
    message: string,
    public readonly code: AdminMailSettingsErrorCode,
  ) {
    super(message)
    this.name = 'AdminMailSettingsServiceError'
  }
}

export interface AdminMailSettingsSummary {
  id: string | null
  host: string | null
  port: number | null
  encryption: MailEncryption | null
  fromAddress: string | null
  replyTo: string | null
  enabled: boolean
  smtpUser: string | null
  hasPassword: boolean
  updatedAt: Date | null
}

export interface UpdateAdminMailSettingsInput {
  actorId: string
  patch: Partial<{
    host: string | null
    port: number | null
    encryption: MailEncryption | null
    fromAddress: string | null
    replyTo: string | null
    enabled: boolean
    smtpUser: string | null
    /** Blank or omitted means unchanged. */
    password: string
  }>
}

async function assertGlobalAdmin(actorId: string): Promise<{ orgId: string }> {
  const actor = await getActorOrgAccess(actorId)

  if (!actor?.isActive || !isOrgAdminLevel(actor.level)) {
    throw new AdminMailSettingsServiceError(
      'Insufficient permissions for this action.',
      'INSUFFICIENT_PERMISSIONS',
    )
  }
  return { orgId: actor.orgId }
}

/**
 * BUG-286: the mail server decides where every sign-in and password-reset link of the org goes, so
 * only a Super Admin (level 0, the only level above Administrator) changes it or sends a test email.
 * Returns the effective org, like `assertGlobalAdmin`.
 */
async function assertSuperAdmin(actorId: string, message: string): Promise<{ orgId: string }> {
  const actor = await getActorOrgAccess(actorId)
  if (!actor?.isActive || !actor.isSuperAdmin) {
    throw new AdminMailSettingsServiceError(message, 'INSUFFICIENT_PERMISSIONS')
  }
  return { orgId: actor.orgId }
}

function toSummary(row: MailSettings | undefined): AdminMailSettingsSummary {
  return {
    id: row?.id ?? null,
    host: row?.host ?? null,
    port: row?.port ?? null,
    encryption: row?.encryption ?? null,
    fromAddress: row?.fromAddress ?? null,
    replyTo: row?.replyTo ?? null,
    enabled: row?.enabled ?? false,
    smtpUser: row?.smtpUser ?? null,
    hasPassword: Boolean(row?.passwordCiphertext),
    updatedAt: row?.updatedAt ?? null,
  }
}

function parseEncryptionKey(source: MailConfigSource): Buffer {
  const encoded = source.MAIL_SETTINGS_ENCRYPTION_KEY?.trim() ?? ''
  if (!encoded || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
    throw new AdminMailSettingsServiceError(
      'MAIL_SETTINGS_ENCRYPTION_KEY must be a base64-encoded 32-byte key.',
      'MAIL_SETTINGS_ENCRYPTION_KEY_INVALID',
    )
  }

  const key = Buffer.from(encoded, 'base64')
  if (key.length !== 32) {
    throw new AdminMailSettingsServiceError(
      'MAIL_SETTINGS_ENCRYPTION_KEY must be a base64-encoded 32-byte key.',
      'MAIL_SETTINGS_ENCRYPTION_KEY_INVALID',
    )
  }
  return key
}

function decryptPassword(
  ciphertext: string,
  source: MailConfigSource,
): string {
  try {
    return decryptSecret(ciphertext, parseEncryptionKey(source))
  } catch (err) {
    if (err instanceof AdminMailSettingsServiceError) throw err
    throw new AdminMailSettingsServiceError(
      'Stored SMTP password could not be decrypted with MAIL_SETTINGS_ENCRYPTION_KEY.',
      'MAIL_SETTINGS_ENCRYPTION_KEY_INVALID',
    )
  }
}

/**
 * Build the env-shaped source consumed by task-01's injectable loadMailConfig.
 * This is intentionally the only DB→env merge point; transport.ts stays
 * source-agnostic for task-02.
 */
function buildMergedConfigSource(
  row: MailSettings | undefined,
  fallback: MailConfigSource,
): MailConfigSource {
  const merged: Record<string, string | undefined> = { ...fallback }
  if (!row?.enabled) return merged

  // WI-109 (Riley, 2026-10-15): the env SMTP_USER and SMTP_PASS belong to the platform host. Settings
  // that send through another host never inherit them: only the row's own credentials apply there.
  if (row.host !== null && !sameHost(row.host, fallback.SMTP_HOST)) {
    delete merged.SMTP_USER
    delete merged.SMTP_PASS
  }
  if (row.host !== null) merged.SMTP_HOST = row.host
  if (row.port !== null) merged.SMTP_PORT = String(row.port)
  if (row.encryption !== null) merged.SMTP_ENCRYPTION = row.encryption
  if (row.fromAddress !== null) merged.MAIL_FROM = row.fromAddress
  if (row.replyTo !== null) merged.MAIL_REPLY_TO = row.replyTo
  if (row.smtpUser !== null) merged.SMTP_USER = row.smtpUser
  if (row.passwordCiphertext !== null) {
    merged.SMTP_PASS = decryptPassword(row.passwordCiphertext, fallback)
  }
  return merged
}

function sameHost(a: string, b: string | undefined): boolean {
  return a.trim().toLowerCase() === (b ?? '').trim().toLowerCase()
}

async function getRowForOrg(orgId: string): Promise<MailSettings | undefined> {
  const [row] = await db
    .select()
    .from(mailSettings)
    .where(eq(mailSettings.orgId, orgId))
    .limit(1)
  return row
}

export async function getAdminMailSettings(
  actorId: string,
): Promise<AdminMailSettingsSummary> {
  const { orgId } = await assertGlobalAdmin(actorId)
  const row = await getRowForOrg(orgId)
  // Validate that a stored credential is readable without ever returning it.
  // This makes a missing/malformed key a specific GET error rather than a
  // delayed generic failure on the first test send or outbox drain.
  if (row?.passwordCiphertext) {
    decryptPassword(row.passwordCiphertext, process.env)
  }
  return toSummary(row)
}

export async function updateAdminMailSettings(
  input: UpdateAdminMailSettingsInput,
): Promise<AdminMailSettingsSummary> {
  const { orgId } = await assertSuperAdmin(input.actorId, 'Only a Super Admin can change the mail server settings.')
  const existing = await getRowForOrg(orgId)
  const { password, ...settingsPatch } = input.patch
  const credentialChanged = typeof password === 'string' && password.length > 0

  let passwordCiphertext = existing?.passwordCiphertext ?? null
  if (credentialChanged) {
    passwordCiphertext = encryptSecret(
      password,
      parseEncryptionKey(process.env),
    )
  }

  const values: Partial<NewMailSettings> = {
    ...settingsPatch,
    ...(credentialChanged ? { passwordCiphertext } : {}),
    updatedBy: input.actorId,
    updatedAt: new Date(),
  }

  let id: string
  if (existing) {
    id = existing.id
    await db
      .update(mailSettings)
      .set(values)
      .where(eq(mailSettings.id, existing.id))
  } else {
    id = createId()
    await db.insert(mailSettings).values({
      id,
      orgId,
      host: settingsPatch.host ?? null,
      port: settingsPatch.port ?? null,
      encryption: settingsPatch.encryption ?? null,
      fromAddress: settingsPatch.fromAddress ?? null,
      replyTo: settingsPatch.replyTo ?? null,
      enabled: settingsPatch.enabled ?? false,
      smtpUser: settingsPatch.smtpUser ?? null,
      passwordCiphertext,
      updatedBy: input.actorId,
    })
  }

  const changedFields = Object.keys(settingsPatch)
  const saved = await getRowForOrg(orgId)
  await recordAudit({
    orgId,
    projectId: null,
    entityType: 'mail_settings',
    entityId: id,
    action: 'mail_settings.updated',
    actorId: input.actorId,
    oldValue: existing
      ? {
          host: existing.host,
          port: existing.port,
          encryption: existing.encryption,
          fromAddress: existing.fromAddress,
          replyTo: existing.replyTo,
          enabled: existing.enabled,
          smtpUser: existing.smtpUser,
          hasPassword: Boolean(existing.passwordCiphertext),
        }
      : null,
    // The new values too (BUG-286), never the password or its ciphertext.
    newValue: {
      changedFields,
      host: saved?.host ?? null,
      port: saved?.port ?? null,
      encryption: saved?.encryption ?? null,
      fromAddress: saved?.fromAddress ?? null,
      replyTo: saved?.replyTo ?? null,
      smtpUser: saved?.smtpUser ?? null,
      enabled: saved?.enabled ?? false,
      credentialChanged,
      hasPassword: Boolean(passwordCiphertext),
    },
  })

  return toSummary(saved)
}

/** Actor-scoped resolver for the admin test route's Verify connection (any org admin). */
export async function loadAdminMailConfig(actorId: string): Promise<MailConfig> {
  const { orgId } = await assertGlobalAdmin(actorId)
  const row = await getRowForOrg(orgId)
  return loadMailConfig(buildMergedConfigSource(row, process.env))
}

/** The same config for a test send, which only a Super Admin may make (BUG-286). */
export async function loadAdminMailConfigForTestSend(actorId: string): Promise<MailConfig> {
  const { orgId } = await assertSuperAdmin(actorId, 'Only a Super Admin can send a test email.')
  const row = await getRowForOrg(orgId)
  return loadMailConfig(buildMergedConfigSource(row, process.env))
}

/**
 * The outbox drain's config for one org's mail (WI-109): that org's settings row merged
 * over the deployed env settings; with no row (or a disabled one) the env settings apply.
 * System mail (`orgId` null) uses the env settings alone. Throws MailConfigError when the
 * merged settings are incomplete.
 */
export async function loadMailConfigForOrg(orgId: string | null): Promise<MailConfig> {
  const row = orgId ? await getRowForOrg(orgId) : undefined
  return loadMailConfig(buildMergedConfigSource(row, process.env))
}

/**
 * Whether any mail could be sent at all: the env settings are complete, or some org's
 * enabled row completes them. When neither, the drain skips without claiming (as before).
 */
export async function anyMailConfigComplete(): Promise<{ ok: true } | { ok: false; missing: string[] }> {
  let missing: string[] = []
  try {
    loadMailConfig(buildMergedConfigSource(undefined, process.env))
    return { ok: true }
  } catch (err) {
    if (!(err instanceof MailConfigError)) throw err
    missing = err.missing
  }
  const rows = await db.select().from(mailSettings).where(eq(mailSettings.enabled, true))
  for (const row of rows) {
    try {
      loadMailConfig(buildMergedConfigSource(row, process.env))
      return { ok: true }
    } catch (err) {
      // An org whose stored password can't be decrypted can't send either; try the next row.
      const unreadable = err instanceof AdminMailSettingsServiceError && err.code === 'MAIL_SETTINGS_ENCRYPTION_KEY_INVALID'
      if (!(err instanceof MailConfigError) && !unreadable) throw err
    }
  }
  return { ok: false, missing }
}
