/**
 * WI-75: which credentials Admin › Integrations' Test connection uses. Pure (no database), so
 * the stored-secret rules can be unit-tested. AdminJiraIntegrationService loads the row,
 * decrypts, and maps `JiraTestCredentialsError` to its own 400.
 */

export type JiraAuthMethod = 'api_token' | 'oauth'

export interface JiraTestInput {
  authMethod: JiraAuthMethod
  jiraSiteUrl: string
  apiTokenScoped?: boolean
  jiraCloudId?: string
  jiraEmail?: string
  apiToken?: string
  oauthClientId?: string
  oauthClientSecret?: string
}

/** The stored row's fields this needs (ciphertexts are decrypted through `decrypt`). */
export interface JiraTestStoredRow {
  jiraSiteUrl: string
  jiraEmail: string | null
  apiTokenCiphertext: string | null
  apiTokenScoped: boolean
  jiraCloudId: string | null
  oauthClientId: string | null
  oauthClientSecretCiphertext: string | null
}

/** `cloudId` is null when the gateway is needed but no Cloud ID is known yet. */
export interface JiraTestCredentials {
  siteUrl: string
  usesGateway: boolean
  cloudId: string | null
  auth:
    | { kind: 'basic'; email: string; apiToken: string }
    | { kind: 'oauth'; clientId: string; clientSecret: string }
}

export class JiraTestCredentialsError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'JiraTestCredentialsError'
  }
}

function trimSiteUrl(url: string): string {
  return url.trim().replace(/\/+$/, '')
}

/**
 * A typed secret is tested against the body's site. A blank secret uses the stored one, and
 * then the site URL, scoped flag and Cloud ID come from the stored row, never the body:
 * otherwise an admin could point the site URL at a host they control and receive the stored
 * secret. A different site with a blank secret is refused.
 */
export function pickJiraTestCredentials(
  input: JiraTestInput,
  stored: JiraTestStoredRow | null,
  decrypt: (ciphertext: string, label: 'API token' | 'OAuth client secret') => string,
): JiraTestCredentials {
  const bodySite = trimSiteUrl(input.jiraSiteUrl)

  function target(usingStoredSecret: boolean, label: string) {
    if (!usingStoredSecret) {
      const sameSite = stored !== null && trimSiteUrl(stored.jiraSiteUrl) === bodySite
      return {
        siteUrl: bodySite,
        scoped: input.apiTokenScoped ?? false,
        cloudId: input.jiraCloudId?.trim() || (sameSite ? stored!.jiraCloudId : null) || null,
      }
    }
    if (trimSiteUrl(stored!.jiraSiteUrl) !== bodySite) {
      throw new JiraTestCredentialsError(`Enter the ${label} again to test a different site.`)
    }
    return { siteUrl: trimSiteUrl(stored!.jiraSiteUrl), scoped: stored!.apiTokenScoped, cloudId: stored!.jiraCloudId }
  }

  if (input.authMethod === 'oauth') {
    const clientId = input.oauthClientId?.trim() || stored?.oauthClientId || ''
    if (!clientId) throw new JiraTestCredentialsError('Enter the OAuth client ID to test the connection.')
    const typed = Boolean(input.oauthClientSecret)
    if (!typed && !stored?.oauthClientSecretCiphertext) {
      throw new JiraTestCredentialsError('Enter the OAuth client secret to test the connection.')
    }
    const where = target(!typed, 'client secret')
    const clientSecret = typed
      ? input.oauthClientSecret!
      : decrypt(stored!.oauthClientSecretCiphertext!, 'OAuth client secret')
    return { siteUrl: where.siteUrl, usesGateway: true, cloudId: where.cloudId, auth: { kind: 'oauth', clientId, clientSecret } }
  }

  const email = input.jiraEmail?.trim() || stored?.jiraEmail || ''
  if (!email) throw new JiraTestCredentialsError('Enter the Jira account email to test the connection.')
  const typed = Boolean(input.apiToken)
  if (!typed && !stored?.apiTokenCiphertext) {
    throw new JiraTestCredentialsError('Enter the API token to test the connection.')
  }
  const where = target(!typed, 'API token')
  const apiToken = typed ? input.apiToken! : decrypt(stored!.apiTokenCiphertext!, 'API token')
  return {
    siteUrl: where.siteUrl,
    usesGateway: where.scoped,
    cloudId: where.scoped ? where.cloudId : null,
    auth: { kind: 'basic', email, apiToken },
  }
}

/**
 * BUG-220: saving a new site URL must not keep a stored API token, which would then be sent as
 * Basic auth to the new host. True when such a save must be refused: the site changes, an API
 * token is stored and no new token is sent. Scoped or not: the scoped flag can be unticked by a
 * later save of the same site, which would then send the kept token to the new host. Applies
 * whichever method is active, so switching back to API token later can't send it either.
 */
export function siteChangeNeedsNewApiToken(input: {
  storedSiteUrl: string
  newSiteUrl: string
  hasStoredApiToken: boolean
  apiTokenProvided: boolean
}): boolean {
  return (
    trimSiteUrl(input.storedSiteUrl) !== trimSiteUrl(input.newSiteUrl) &&
    input.hasStoredApiToken &&
    !input.apiTokenProvided
  )
}

export const SITE_CHANGE_NEEDS_API_TOKEN_MESSAGE = 'Enter the API token again to save a different site.'

