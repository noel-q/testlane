/**
 * AdminJiraIntegrationService — org-scoped Jira Cloud connection config (VF-33b/d).
 * API tokens and OAuth client secrets are AES-256-GCM ciphertext (mail_settings pattern); never
 * returned by API. WI-75: the connection stores both sign-in methods and uses the active one.
 */
import { and, eq, inArray, ne } from 'drizzle-orm'
import {
  jiraIntegrationProjectScopes,
  jiraIntegrations,
  projects,
  type JiraIntegration,
  type NewJiraIntegration,
  type NewJiraIntegrationProjectScope,
} from '../schema'
import { db } from '../src/index'
import { decryptSecret, encryptSecret } from '../src/mail/settings-crypto'
import {
  JiraTestCredentialsError,
  pickJiraTestCredentials,
  SITE_CHANGE_NEEDS_API_TOKEN_MESSAGE,
  siteChangeNeedsNewApiToken,
  type JiraTestCredentials,
  type JiraTestInput,
} from '../src/jira/test-credentials'
import { createId } from '../src/utils/id'
import { recordAudit } from './AuditService'
import { getActorOrgAccess, isOrgAdminLevel } from '../src/rbac/assert-min-role'

export type AdminJiraIntegrationErrorCode =
  | 'INSUFFICIENT_PERMISSIONS'
  | 'JIRA_INTEGRATION_NOT_FOUND'
  | 'JIRA_INTEGRATION_ENCRYPTION_KEY_INVALID'
  | 'JIRA_INTEGRATION_VALIDATION'

export class AdminJiraIntegrationError extends Error {
  constructor(
    message: string,
    public readonly code: AdminJiraIntegrationErrorCode,
  ) {
    super(message)
    this.name = 'AdminJiraIntegrationError'
  }
}

export interface JiraProjectScopeSummary {
  projectId: string
  projectKey: string
  projectName: string
  enabledForDefects: boolean
  enabledForRequirements: boolean
}

export type JiraAuthMethod = 'api_token' | 'oauth'

export interface AdminJiraIntegrationSummary {
  id: string
  name: string
  active: boolean
  readOnly: boolean
  jiraSiteUrl: string
  authMethod: JiraAuthMethod
  jiraEmail: string | null
  hasApiToken: boolean
  /** True when ciphertext exists but cannot be decrypted with the current key. */
  tokenUnreadable: boolean
  apiTokenScoped: boolean
  jiraCloudId: string | null
  /** Not a secret: returned so the admin can see which credential is stored. */
  oauthClientId: string | null
  hasOAuthSecret: boolean
  oauthSecretUnreadable: boolean
  projectScopes: JiraProjectScopeSummary[]
  createdAt: Date
  updatedAt: Date
}

export interface UpsertAdminJiraIntegrationInput {
  actorId: string
  id?: string
  name: string
  active: boolean
  readOnly: boolean
  jiraSiteUrl: string
  authMethod: JiraAuthMethod
  /** Omitted means unchanged on update; `jiraCloudId` and `oauthClientId` likewise when blank. */
  apiTokenScoped?: boolean
  jiraCloudId?: string
  jiraEmail?: string
  /** Blank or omitted means unchanged on update. */
  apiToken?: string
  oauthClientId?: string
  /** Blank or omitted means unchanged on update. */
  oauthClientSecret?: string
  projectScopes: Array<{
    projectId: string
    enabledForDefects: boolean
    enabledForRequirements: boolean
  }>
}

/** Mirrors apps/web's `JiraCredentials` (packages/db can't import apps/web types). */
export interface JiraCredentialsResolved {
  siteUrl: string
  apiBaseUrl: string
  auth:
    | { kind: 'basic'; email: string; apiToken: string }
    | { kind: 'oauth'; clientId: string; clientSecret: string }
}

/** Gateway for OAuth and scoped service-account tokens; mirrors apps/web `jiraGatewayBaseUrl`. */
const ATLASSIAN_JIRA_GATEWAY = 'https://api.atlassian.com/ex/jira/'

export function jiraGatewayBaseUrl(cloudId: string): string {
  return `${ATLASSIAN_JIRA_GATEWAY}${encodeURIComponent(cloudId.trim())}`
}

/** OAuth always goes through the gateway; an API token only when it is a scoped service-account token. */
export function jiraUsesGateway(authMethod: JiraAuthMethod, apiTokenScoped: boolean): boolean {
  return authMethod === 'oauth' || apiTokenScoped
}

export type ProjectJiraItemType = 'defects' | 'requirements'

export interface ProjectJiraIntegrationStatus {
  configured: boolean
  active: boolean
  readOnly: boolean
  enabledForDefects: boolean
  enabledForRequirements: boolean
  integrationId: string | null
  integrationName: string | null
  jiraSiteUrl: string | null
  /** Sent to every project member: the method at most, never an email, client ID or Cloud ID. */
  authMethod: JiraAuthMethod | null
}

function parseEncryptionKey(): Buffer {
  const encoded = process.env.MAIL_SETTINGS_ENCRYPTION_KEY?.trim() ?? ''
  if (!encoded || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
    throw new AdminJiraIntegrationError(
      'MAIL_SETTINGS_ENCRYPTION_KEY must be a base64-encoded 32-byte key.',
      'JIRA_INTEGRATION_ENCRYPTION_KEY_INVALID',
    )
  }
  const key = Buffer.from(encoded, 'base64')
  if (key.length !== 32) {
    throw new AdminJiraIntegrationError(
      'MAIL_SETTINGS_ENCRYPTION_KEY must be a base64-encoded 32-byte key.',
      'JIRA_INTEGRATION_ENCRYPTION_KEY_INVALID',
    )
  }
  return key
}

type JiraSecretLabel = 'API token' | 'OAuth client secret'

function encryptJiraSecret(plaintext: string): string {
  return encryptSecret(plaintext, parseEncryptionKey())
}

function decryptJiraSecret(ciphertext: string, label: JiraSecretLabel): string {
  try {
    return decryptSecret(ciphertext, parseEncryptionKey())
  } catch (err) {
    if (err instanceof AdminJiraIntegrationError) throw err
    throw new AdminJiraIntegrationError(
      `Stored Jira ${label} could not be decrypted with MAIL_SETTINGS_ENCRYPTION_KEY.`,
      'JIRA_INTEGRATION_ENCRYPTION_KEY_INVALID',
    )
  }
}

function secretIsReadable(ciphertext: string | null): boolean {
  if (!ciphertext) return false
  try {
    decryptJiraSecret(ciphertext, 'API token')
    return true
  } catch {
    return false
  }
}

/** The active method has everything it needs stored (presence only; no decryption). */
export function jiraActiveMethodConfigured(row: {
  authMethod: JiraAuthMethod
  jiraEmail: string | null
  apiTokenCiphertext: string | null
  apiTokenScoped: boolean
  jiraCloudId: string | null
  oauthClientId: string | null
  oauthClientSecretCiphertext: string | null
}): boolean {
  const credential =
    row.authMethod === 'oauth'
      ? Boolean(row.oauthClientId && row.oauthClientSecretCiphertext)
      : Boolean(row.jiraEmail && row.apiTokenCiphertext)
  return credential && (!jiraUsesGateway(row.authMethod, row.apiTokenScoped) || Boolean(row.jiraCloudId))
}

/** Same rule as `jiraActiveMethodConfigured`, from the admin summary (which holds no ciphertext). */
export function jiraSummaryConfigured(summary: AdminJiraIntegrationSummary): boolean {
  const credential =
    summary.authMethod === 'oauth'
      ? Boolean(summary.oauthClientId && summary.hasOAuthSecret)
      : Boolean(summary.jiraEmail && summary.hasApiToken)
  return credential && (!jiraUsesGateway(summary.authMethod, summary.apiTokenScoped) || Boolean(summary.jiraCloudId))
}

async function assertGlobalAdmin(actorId: string): Promise<{ orgId: string }> {
  const actor = await getActorOrgAccess(actorId)

  if (!actor?.isActive || !isOrgAdminLevel(actor.level)) {
    throw new AdminJiraIntegrationError(
      'Insufficient permissions for this action.',
      'INSUFFICIENT_PERMISSIONS',
    )
  }
  return { orgId: actor.orgId }
}

function trimSiteUrl(url: string): string {
  return url.trim().replace(/\/+$/, '')
}

async function loadOrgProjects(orgId: string) {
  return db
    .select({
      id: projects.id,
      slug: projects.slug,
      name: projects.name,
    })
    .from(projects)
    // BUG-274: never a project a clone job is still building (it exists for no one until the job finishes).
    .where(and(eq(projects.orgId, orgId), ne(projects.status, 'building')))
    .orderBy(projects.slug)
}

async function loadScopesForIntegration(
  integrationId: string,
  orgId: string,
): Promise<JiraProjectScopeSummary[]> {
  const orgProjects = await loadOrgProjects(orgId)

  const scopeRows = await db
    .select()
    .from(jiraIntegrationProjectScopes)
    .where(eq(jiraIntegrationProjectScopes.jiraIntegrationId, integrationId))

  const scopeByProject = new Map(scopeRows.map((r) => [r.projectId, r]))

  return orgProjects.map((p) => {
    const scope = scopeByProject.get(p.id)
    return {
      projectId: p.id,
      projectKey: p.slug,
      projectName: p.name,
      enabledForDefects: scope?.enabledForDefects ?? false,
      enabledForRequirements: scope?.enabledForRequirements ?? false,
    }
  })
}

export async function listJiraProjectScopeTemplate(
  actorId: string,
): Promise<JiraProjectScopeSummary[]> {
  const { orgId } = await assertGlobalAdmin(actorId)
  const orgProjects = await loadOrgProjects(orgId)
  return orgProjects.map((p) => ({
    projectId: p.id,
    projectKey: p.slug,
    projectName: p.name,
    enabledForDefects: false,
    enabledForRequirements: false,
  }))
}

function toSummary(
  row: JiraIntegration,
  projectScopes: JiraProjectScopeSummary[],
): AdminJiraIntegrationSummary {
  return {
    id: row.id,
    name: row.name,
    active: row.active,
    readOnly: row.readOnly,
    jiraSiteUrl: row.jiraSiteUrl,
    authMethod: row.authMethod,
    jiraEmail: row.jiraEmail ?? null,
    hasApiToken: Boolean(row.apiTokenCiphertext),
    tokenUnreadable: Boolean(row.apiTokenCiphertext) && !secretIsReadable(row.apiTokenCiphertext),
    apiTokenScoped: row.apiTokenScoped,
    jiraCloudId: row.jiraCloudId ?? null,
    oauthClientId: row.oauthClientId ?? null,
    hasOAuthSecret: Boolean(row.oauthClientSecretCiphertext),
    oauthSecretUnreadable:
      Boolean(row.oauthClientSecretCiphertext) && !secretIsReadable(row.oauthClientSecretCiphertext),
    projectScopes,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

export async function getAdminJiraIntegration(
  actorId: string,
): Promise<AdminJiraIntegrationSummary | null> {
  const { orgId } = await assertGlobalAdmin(actorId)
  const [row] = await db
    .select()
    .from(jiraIntegrations)
    .where(eq(jiraIntegrations.orgId, orgId))
    .orderBy(jiraIntegrations.updatedAt)
    .limit(1)

  if (!row) return null

  const projectScopes = await loadScopesForIntegration(row.id, orgId)
  return toSummary(row, projectScopes)
}

export async function upsertAdminJiraIntegration(
  input: UpsertAdminJiraIntegrationInput,
): Promise<AdminJiraIntegrationSummary> {
  const { orgId } = await assertGlobalAdmin(input.actorId)

  const name = input.name.trim()
  const jiraSiteUrl = trimSiteUrl(input.jiraSiteUrl)

  if (!name || !jiraSiteUrl) {
    throw new AdminJiraIntegrationError(
      'Name and Jira site URL are required.',
      'JIRA_INTEGRATION_VALIDATION',
    )
  }

  let existing: JiraIntegration | undefined
  if (input.id) {
    const [row] = await db
      .select()
      .from(jiraIntegrations)
      .where(and(eq(jiraIntegrations.id, input.id), eq(jiraIntegrations.orgId, orgId)))
      .limit(1)
    existing = row
    if (!existing) {
      throw new AdminJiraIntegrationError(
        'Jira integration not found.',
        'JIRA_INTEGRATION_NOT_FOUND',
      )
    }
  } else {
    const [row] = await db
      .select()
      .from(jiraIntegrations)
      .where(eq(jiraIntegrations.orgId, orgId))
      .limit(1)
    existing = row
  }

  // WI-75: both methods' details stay stored; a blank or omitted field keeps what is stored.
  const authMethod = input.authMethod
  const jiraEmail = input.jiraEmail?.trim() || existing?.jiraEmail || null
  const apiTokenScoped = input.apiTokenScoped ?? existing?.apiTokenScoped ?? false
  const oauthClientId = input.oauthClientId?.trim() || existing?.oauthClientId || null
  const siteChanged = Boolean(existing) && trimSiteUrl(existing!.jiraSiteUrl) !== jiraSiteUrl
  // A Cloud ID belongs to a site: a new site URL without a new Cloud ID drops the old one.
  const jiraCloudId = input.jiraCloudId?.trim() || (siteChanged ? null : existing?.jiraCloudId) || null

  const tokenProvided = typeof input.apiToken === 'string' && input.apiToken.length > 0
  if (
    existing &&
    siteChangeNeedsNewApiToken({
      storedSiteUrl: existing.jiraSiteUrl,
      newSiteUrl: jiraSiteUrl,
      hasStoredApiToken: Boolean(existing.apiTokenCiphertext),
      apiTokenProvided: tokenProvided,
    })
  ) {
    throw new AdminJiraIntegrationError(SITE_CHANGE_NEEDS_API_TOKEN_MESSAGE, 'JIRA_INTEGRATION_VALIDATION')
  }
  const apiTokenCiphertext = tokenProvided
    ? encryptJiraSecret(input.apiToken!)
    : existing?.apiTokenCiphertext ?? null
  const secretProvided = typeof input.oauthClientSecret === 'string' && input.oauthClientSecret.length > 0
  const oauthClientSecretCiphertext = secretProvided
    ? encryptJiraSecret(input.oauthClientSecret!)
    : existing?.oauthClientSecretCiphertext ?? null

  // Validate the active method only. A stored secret that can't be decrypted counts as missing.
  const missing = (field: string, method: string) =>
    new AdminJiraIntegrationError(`${field} is required for ${method} sign-in.`, 'JIRA_INTEGRATION_VALIDATION')
  if (authMethod === 'api_token') {
    if (!jiraEmail) throw missing('Jira account email', 'API token')
    if (!tokenProvided && !secretIsReadable(apiTokenCiphertext)) throw missing('API token', 'API token')
  } else {
    if (!oauthClientId) throw missing('OAuth client ID', 'OAuth 2.0')
    if (!secretProvided && !secretIsReadable(oauthClientSecretCiphertext)) {
      throw missing('OAuth client secret', 'OAuth 2.0')
    }
  }
  if (jiraUsesGateway(authMethod, apiTokenScoped) && !jiraCloudId) {
    throw new AdminJiraIntegrationError(
      'Cloud ID is required to sign in through the Atlassian API gateway (OAuth 2.0 or a scoped token). Testlane could not look it up from the site URL: paste it.',
      'JIRA_INTEGRATION_VALIDATION',
    )
  }

  // BUG-553: every scope must be a project of this organisation (archived ones included), checked before the
  // transaction so a refused save keeps the stored scopes.
  const scopeProjectIds = [...new Set(input.projectScopes.map((scope) => scope.projectId))]
  if (scopeProjectIds.length > 0) {
    const own = await db
      .select({ id: projects.id })
      .from(projects)
      .where(and(eq(projects.orgId, orgId), inArray(projects.id, scopeProjectIds)))
    if (own.length !== scopeProjectIds.length) {
      throw new AdminJiraIntegrationError('A project scope is not a project of this organisation.', 'JIRA_INTEGRATION_VALIDATION')
    }
  }

  const integrationId = existing?.id ?? createId()

  await db.transaction(async (tx) => {
    if (existing) {
      await tx
        .update(jiraIntegrations)
        .set({
          name,
          active: input.active,
          readOnly: input.readOnly,
          jiraSiteUrl,
          authMethod,
          jiraEmail,
          apiTokenCiphertext,
          apiTokenScoped,
          jiraCloudId,
          oauthClientId,
          oauthClientSecretCiphertext,
          updatedBy: input.actorId,
          updatedAt: new Date(),
        })
        .where(eq(jiraIntegrations.id, integrationId))
    } else {
      const newRow: NewJiraIntegration = {
        id: integrationId,
        orgId,
        name,
        active: input.active,
        readOnly: input.readOnly,
        jiraSiteUrl,
        authMethod,
        jiraEmail,
        apiTokenCiphertext,
        apiTokenScoped,
        jiraCloudId,
        oauthClientId,
        oauthClientSecretCiphertext,
        updatedBy: input.actorId,
      }
      await tx.insert(jiraIntegrations).values(newRow)
    }

    await tx
      .delete(jiraIntegrationProjectScopes)
      .where(eq(jiraIntegrationProjectScopes.jiraIntegrationId, integrationId))

    for (const scope of input.projectScopes) {
      const scopeRow: NewJiraIntegrationProjectScope = {
        id: createId(),
        jiraIntegrationId: integrationId,
        projectId: scope.projectId,
        enabledForDefects: scope.enabledForDefects,
        enabledForRequirements: scope.enabledForRequirements,
      }
      await tx.insert(jiraIntegrationProjectScopes).values(scopeRow)
    }
  })

  await recordAudit({
    orgId,
    projectId: null,
    entityType: 'jira_integration',
    entityId: integrationId,
    action: existing ? 'jira_integration.updated' : 'jira_integration.created',
    actorId: input.actorId,
    oldValue: existing
      ? {
          name: existing.name,
          active: existing.active,
          readOnly: existing.readOnly,
          jiraSiteUrl: existing.jiraSiteUrl,
          authMethod: existing.authMethod,
          jiraEmail: existing.jiraEmail,
          hasApiToken: Boolean(existing.apiTokenCiphertext),
          apiTokenScoped: existing.apiTokenScoped,
          jiraCloudId: existing.jiraCloudId,
          oauthClientId: existing.oauthClientId,
          hasOAuthSecret: Boolean(existing.oauthClientSecretCiphertext),
        }
      : null,
    newValue: {
      name,
      active: input.active,
      readOnly: input.readOnly,
      jiraSiteUrl,
      authMethod,
      jiraEmail,
      hasApiToken: Boolean(apiTokenCiphertext),
      apiTokenScoped,
      jiraCloudId,
      oauthClientId,
      hasOAuthSecret: Boolean(oauthClientSecretCiphertext),
      scopeCount: input.projectScopes.length,
    },
  })

  const [saved] = await db
    .select()
    .from(jiraIntegrations)
    .where(eq(jiraIntegrations.id, integrationId))
    .limit(1)

  if (!saved) {
    throw new AdminJiraIntegrationError(
      'Jira integration could not be loaded after save.',
      'JIRA_INTEGRATION_VALIDATION',
    )
  }

  const projectScopes = await loadScopesForIntegration(integrationId, orgId)
  return toSummary(saved, projectScopes)
}

export async function deleteAdminJiraIntegration(
  actorId: string,
  integrationId: string,
): Promise<void> {
  const { orgId } = await assertGlobalAdmin(actorId)
  const [existing] = await db
    .select()
    .from(jiraIntegrations)
    .where(and(eq(jiraIntegrations.id, integrationId), eq(jiraIntegrations.orgId, orgId)))
    .limit(1)

  if (!existing) {
    throw new AdminJiraIntegrationError(
      'Jira integration not found.',
      'JIRA_INTEGRATION_NOT_FOUND',
    )
  }

  await db.delete(jiraIntegrations).where(eq(jiraIntegrations.id, integrationId))

  await recordAudit({
    orgId,
    projectId: null,
    entityType: 'jira_integration',
    entityId: integrationId,
    action: 'jira_integration.deleted',
    actorId,
    oldValue: { name: existing.name, jiraSiteUrl: existing.jiraSiteUrl },
    newValue: null,
  })
}

/** The active method's credentials, or null when its details are missing (WI-75). */
export async function resolveJiraCredentialsForIntegration(
  integration: JiraIntegration,
): Promise<JiraCredentialsResolved | null> {
  if (!jiraActiveMethodConfigured(integration)) return null
  const siteUrl = trimSiteUrl(integration.jiraSiteUrl)
  const apiBaseUrl = jiraUsesGateway(integration.authMethod, integration.apiTokenScoped)
    ? jiraGatewayBaseUrl(integration.jiraCloudId!)
    : siteUrl
  if (integration.authMethod === 'oauth') {
    return {
      siteUrl,
      apiBaseUrl,
      auth: {
        kind: 'oauth',
        clientId: integration.oauthClientId!,
        clientSecret: decryptJiraSecret(integration.oauthClientSecretCiphertext!, 'OAuth client secret'),
      },
    }
  }
  return {
    siteUrl,
    apiBaseUrl,
    auth: {
      kind: 'basic',
      email: integration.jiraEmail!,
      apiToken: decryptJiraSecret(integration.apiTokenCiphertext!, 'API token'),
    },
  }
}

export interface AdminJiraTestInput extends JiraTestInput {
  integrationId?: string
}

export type AdminJiraTestCredentials = JiraTestCredentials

/**
 * Admin-only: credentials for Test connection, filling a blank secret from the stored row so a
 * stored method can be tested without re-typing it (rules in `pickJiraTestCredentials`).
 */
export async function resolveAdminJiraTestCredentials(
  actorId: string,
  input: AdminJiraTestInput,
): Promise<AdminJiraTestCredentials> {
  const { orgId } = await assertGlobalAdmin(actorId)
  let stored: JiraIntegration | null = null
  if (input.integrationId) {
    const [row] = await db
      .select()
      .from(jiraIntegrations)
      .where(and(eq(jiraIntegrations.id, input.integrationId), eq(jiraIntegrations.orgId, orgId)))
      .limit(1)
    if (!row) {
      throw new AdminJiraIntegrationError('Jira integration not found.', 'JIRA_INTEGRATION_NOT_FOUND')
    }
    stored = row
  }
  try {
    return pickJiraTestCredentials(input, stored, decryptJiraSecret)
  } catch (err) {
    if (err instanceof JiraTestCredentialsError) {
      throw new AdminJiraIntegrationError(err.message, 'JIRA_INTEGRATION_VALIDATION')
    }
    throw err
  }
}

export async function getActiveJiraIntegrationForProject(
  projectId: string,
): Promise<{ integration: JiraIntegration; scope: typeof jiraIntegrationProjectScopes.$inferSelect } | null> {
  const [project] = await db
    .select({ orgId: projects.orgId })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1)
  if (!project) return null

  const [integration] = await db
    .select()
    .from(jiraIntegrations)
    .where(and(eq(jiraIntegrations.orgId, project.orgId), eq(jiraIntegrations.active, true)))
    .orderBy(jiraIntegrations.updatedAt)
    .limit(1)

  if (!integration) return null

  const [scope] = await db
    .select()
    .from(jiraIntegrationProjectScopes)
    .where(
      and(
        eq(jiraIntegrationProjectScopes.jiraIntegrationId, integration.id),
        eq(jiraIntegrationProjectScopes.projectId, projectId),
      ),
    )
    .limit(1)

  if (!scope) return null

  return { integration, scope }
}

export async function getProjectJiraIntegrationStatus(
  projectId: string,
): Promise<ProjectJiraIntegrationStatus> {
  const active = await getActiveJiraIntegrationForProject(projectId)
  if (!active) {
    return {
      configured: false,
      active: false,
      readOnly: false,
      enabledForDefects: false,
      enabledForRequirements: false,
      integrationId: null,
      integrationName: null,
      jiraSiteUrl: null,
      authMethod: null,
    }
  }

  const { integration, scope } = active

  return {
    configured: jiraActiveMethodConfigured(integration),
    active: integration.active,
    readOnly: integration.readOnly,
    enabledForDefects: scope.enabledForDefects,
    enabledForRequirements: scope.enabledForRequirements,
    integrationId: integration.id,
    integrationName: integration.name,
    jiraSiteUrl: integration.jiraSiteUrl,
    authMethod: integration.authMethod,
  }
}
