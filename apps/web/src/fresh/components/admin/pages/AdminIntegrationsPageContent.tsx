'use client'

import { useEffect, useMemo, useState } from 'react'
import { Plug } from 'lucide-react'
import { ConfirmDialog } from '@/fresh/components/ConfirmDialog'
import { isDirtyValue, useUnsavedGuard } from '@/fresh/components/UnsavedChangesGuard'
import { AdminPageShell } from '../AdminPageShell'
import { ADMIN_NATIVE_INTEGRATIONS, INTEGRATION_COLORS } from '../admin-seed'
import {
  AdminCheck,
  AdminFormRow,
  AdminPageFooter,
  AdminSection,
  AdminSegmented,
  AdminTable,
  AdminToggle,
} from '../admin-ui'
import {
  deleteAdminJiraIntegration,
  fetchAdminJiraIntegration,
  saveAdminJiraIntegration,
  testAdminJiraConnection,
  type AdminJiraIntegrationClient,
  type JiraAuthMethodClient,
  type JiraProjectScopeClient,
} from '@/lib/testlane/admin-jira-integration-client'

function logoAbbr(name: string) {
  return name.split(/[\s(]/)[0].slice(0, 2).toUpperCase()
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : 'Something went wrong.'
}

/** Scopes an OAuth 2.0 service-account credential needs (WI-75). */
const OAUTH_SCOPES = ['read:jira-work', 'write:jira-work', 'read:jira-user'] as const

const METHOD_LABEL: Record<JiraAuthMethodClient, string> = {
  api_token: 'API token',
  oauth: 'OAuth 2.0',
}

/** The Sign-in column of the configured-integrations table. */
function signInLabel(integration: AdminJiraIntegrationClient): string {
  if (integration.authMethod === 'oauth') return 'OAuth 2.0 (service account)'
  return integration.apiTokenScoped ? 'API token (scoped)' : 'API token'
}

interface ConnectionDraft {
  name: string
  active: boolean
  readOnly: boolean
  jiraSiteUrl: string
  authMethod: JiraAuthMethodClient
  jiraEmail: string
  /** Secrets live only here: blank on load, cleared after save, cancel or close. */
  apiToken: string
  apiTokenScoped: boolean
  jiraCloudId: string
  oauthClientId: string
  oauthClientSecret: string
}

const EMPTY_DRAFT: ConnectionDraft = {
  name: 'Jira Cloud',
  active: true,
  readOnly: false,
  jiraSiteUrl: '',
  authMethod: 'api_token',
  jiraEmail: '',
  apiToken: '',
  apiTokenScoped: false,
  jiraCloudId: '',
  oauthClientId: '',
  oauthClientSecret: '',
}

function toDraft(integration: AdminJiraIntegrationClient): ConnectionDraft {
  return {
    name: integration.name,
    active: integration.active,
    readOnly: integration.readOnly,
    jiraSiteUrl: integration.jiraSiteUrl,
    authMethod: integration.authMethod,
    jiraEmail: integration.jiraEmail ?? '',
    apiToken: '',
    apiTokenScoped: integration.apiTokenScoped,
    jiraCloudId: integration.jiraCloudId ?? '',
    oauthClientId: integration.oauthClientId ?? '',
    oauthClientSecret: '',
  }
}

/** The stored details of `method` can be used without re-typing a secret. */
function storedMethodUsable(
  integration: AdminJiraIntegrationClient | null,
  method: JiraAuthMethodClient,
): boolean {
  if (!integration) return false
  return method === 'oauth'
    ? Boolean(integration.oauthClientId && integration.hasOAuthSecret && !integration.oauthSecretUnreadable)
    : Boolean(integration.hasApiToken && !integration.tokenUnreadable)
}

/** Active (the saved method), Saved (details stored, not in use) or Not set up. */
function methodTag(integration: AdminJiraIntegrationClient | null, method: JiraAuthMethodClient): string {
  if (!integration) return 'Not set up'
  if (integration.authMethod === method) return 'Active'
  const stored =
    method === 'oauth'
      ? Boolean(integration.oauthClientId && integration.hasOAuthSecret)
      : Boolean(integration.hasApiToken)
  return stored ? 'Saved' : 'Not set up'
}

function scopeSummary(scopes: JiraProjectScopeClient[]): { projects: string; itemTypes: string } {
  const enabled = scopes.filter((s) => s.enabledForDefects || s.enabledForRequirements)
  if (enabled.length === 0) {
    return { projects: 'None', itemTypes: '—' }
  }
  const defects = enabled.some((s) => s.enabledForDefects)
  const requirements = enabled.some((s) => s.enabledForRequirements)
  const types = [defects ? 'Defects' : null, requirements ? 'Requirements' : null]
    .filter(Boolean)
    .join(', ')
  return {
    projects: enabled.length === scopes.length ? 'All projects' : `${enabled.length} project(s)`,
    itemTypes: types || '—',
  }
}

/** BUG-509: why Save Jira integration is greyed out until a connection test passes. */
const TEST_BEFORE_SAVE = 'Test the connection successfully before saving.'

export function AdminIntegrationsPageContent() {
  const [integration, setIntegration] = useState<AdminJiraIntegrationClient | null>(null)
  const [scopeTemplate, setScopeTemplate] = useState<JiraProjectScopeClient[]>([])
  const [projectScopes, setProjectScopes] = useState<JiraProjectScopeClient[]>([])
  const [draft, setDraft] = useState<ConnectionDraft>(EMPTY_DRAFT)
  const [editorOpen, setEditorOpen] = useState(false)
  const [showToken, setShowToken] = useState(false)
  const [showSecret, setShowSecret] = useState(false)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [connectionTested, setConnectionTested] = useState(false)
  // BUG-313: Test connection (and Look up) show their result under Test connection, not at the page's end.
  const [testError, setTestError] = useState('')
  const [testResult, setTestResult] = useState('')
  const [error, setError] = useState('')
  const [feedback, setFeedback] = useState('')
  // BUG-320: Save's and Delete's errors show in the Save bar; the load error has its own line at the top.
  const [loadError, setLoadError] = useState('')
  const [deleteOpen, setDeleteOpen] = useState(false)

  useEffect(() => {
    let cancelled = false
    void fetchAdminJiraIntegration()
      .then(({ integration: next, projectScopeTemplate }) => {
        if (cancelled) return
        setIntegration(next)
        setScopeTemplate(projectScopeTemplate)
        if (next) {
          setDraft(toDraft(next))
          setProjectScopes(next.projectScopes)
          setConnectionTested(storedMethodUsable(next, next.authMethod))
        } else {
          setProjectScopes(projectScopeTemplate)
        }
      })
      .catch((err) => {
        if (!cancelled) setLoadError(errorMessage(err))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [])

  const tableSummary = useMemo(
    () => (integration ? scopeSummary(integration.projectScopes) : null),
    [integration],
  )
  const switching = Boolean(integration && draft.authMethod !== integration.authMethod)
  // Saving without a fresh test is fine only for the saved method with usable stored details.
  const hasUsableCredential = !switching && storedMethodUsable(integration, draft.authMethod)
  // BUG-509: Save is greyed out only because no connection test has passed; say so (an error line wins).
  const saveNeedsTest = !saving && !connectionTested && !hasUsableCredential
  const usesGateway = draft.authMethod === 'oauth' || draft.apiTokenScoped
  // WI-145: the open editor asks before its unsaved edits are dropped. The baseline is what
  // openEditor and Cancel reset to; secrets are blank there, so a typed token counts as an edit.
  useUnsavedGuard({
    id: 'admin-jira-connection',
    label: 'the Jira connection',
    dirty:
      editorOpen &&
      (isDirtyValue(draft, integration ? toDraft(integration) : EMPTY_DRAFT) ||
        isDirtyValue(projectScopes, integration ? integration.projectScopes : scopeTemplate)),
  })

  /** Close the editor's secrets: blank fields, Show reset to hidden. */
  function resetSecrets() {
    setShowToken(false)
    setShowSecret(false)
  }

  function openEditor() {
    if (integration) {
      setDraft(toDraft(integration))
      setProjectScopes(integration.projectScopes)
      setConnectionTested(storedMethodUsable(integration, integration.authMethod))
    } else {
      setDraft(EMPTY_DRAFT)
      setProjectScopes(scopeTemplate)
      setConnectionTested(false)
    }
    resetSecrets()
    setEditorOpen(true)
    setError('')
    setFeedback('')
    setTestError('')
    setTestResult('')
  }

  /** Any change to what is being tested makes the last test stale. */
  function editConnection(patch: Partial<ConnectionDraft>) {
    setConnectionTested(false)
    setTestError('')
    setTestResult('')
    setDraft((d) => ({ ...d, ...patch }))
  }

  function setScope(
    projectId: string,
    patch: Partial<Pick<JiraProjectScopeClient, 'enabledForDefects' | 'enabledForRequirements'>>,
  ) {
    setProjectScopes((current) =>
      current.map((row) => (row.projectId === projectId ? { ...row, ...patch } : row)),
    )
  }

  async function handleTestConnection() {
    if (!draft.jiraSiteUrl.trim()) {
      setTestResult('')
      setTestError('Enter the Jira Cloud URL to test the connection.')
      return
    }
    setTesting(true)
    setTestError('')
    setTestResult('')
    const method = draft.authMethod
    try {
      // Blank secrets are left out: with integrationId the server tests the stored one (same site only).
      const result = await testAdminJiraConnection({
        ...(integration ? { integrationId: integration.id } : {}),
        authMethod: method,
        jiraSiteUrl: draft.jiraSiteUrl.trim(),
        ...(usesGateway && draft.jiraCloudId.trim() ? { jiraCloudId: draft.jiraCloudId.trim() } : {}),
        ...(method === 'api_token'
          ? {
              apiTokenScoped: draft.apiTokenScoped,
              ...(draft.jiraEmail.trim() ? { jiraEmail: draft.jiraEmail.trim() } : {}),
              ...(draft.apiToken.trim() ? { apiToken: draft.apiToken.trim() } : {}),
            }
          : {
              ...(draft.oauthClientId.trim() ? { oauthClientId: draft.oauthClientId.trim() } : {}),
              ...(draft.oauthClientSecret ? { oauthClientSecret: draft.oauthClientSecret } : {}),
            }),
      })
      if (result.cloudId && !draft.jiraCloudId.trim()) {
        setDraft((d) => ({ ...d, jiraCloudId: result.cloudId ?? '' }))
      }
      setConnectionTested(true)
      setTestResult(
        result.mock
          ? `Mock connection OK: signed in as ${result.displayName} with ${METHOD_LABEL[method]}. TESTLANE_JIRA_USE_MOCK=1 is active.`
          : `Connection OK: signed in as ${result.displayName} with ${METHOD_LABEL[method]}.`,
      )
    } catch (err) {
      setConnectionTested(false)
      setTestError(errorMessage(err))
    } finally {
      setTesting(false)
    }
  }

  async function handleSave() {
    if (!connectionTested && !hasUsableCredential) {
      setError(TEST_BEFORE_SAVE)
      return
    }
    if (draft.authMethod === 'api_token' && integration?.tokenUnreadable && !draft.apiToken.trim()) {
      setError('Enter a new API token to replace the unreadable stored token.')
      return
    }
    if (draft.authMethod === 'oauth' && integration?.oauthSecretUnreadable && !draft.oauthClientSecret) {
      setError('Enter a new client secret to replace the unreadable stored secret.')
      return
    }
    setSaving(true)
    setError('')
    setFeedback('')
    try {
      // Only the selected method's fields are sent; blank values (secrets, email) are omitted
      // so the server keeps what it has stored.
      const saved = await saveAdminJiraIntegration({
        id: integration?.id,
        name: draft.name.trim(),
        active: draft.active,
        readOnly: draft.readOnly,
        jiraSiteUrl: draft.jiraSiteUrl.trim(),
        authMethod: draft.authMethod,
        ...(usesGateway && draft.jiraCloudId.trim() ? { jiraCloudId: draft.jiraCloudId.trim() } : {}),
        ...(draft.authMethod === 'api_token'
          ? {
              apiTokenScoped: draft.apiTokenScoped,
              ...(draft.jiraEmail.trim() ? { jiraEmail: draft.jiraEmail.trim() } : {}),
              ...(draft.apiToken.trim() ? { apiToken: draft.apiToken.trim() } : {}),
            }
          : {
              ...(draft.oauthClientId.trim() ? { oauthClientId: draft.oauthClientId.trim() } : {}),
              ...(draft.oauthClientSecret ? { oauthClientSecret: draft.oauthClientSecret } : {}),
            }),
        projectScopes: projectScopes.map((s) => ({
          projectId: s.projectId,
          enabledForDefects: s.enabledForDefects,
          enabledForRequirements: s.enabledForRequirements,
        })),
      })
      setIntegration(saved)
      setDraft(toDraft(saved))
      resetSecrets()
      setProjectScopes(saved.projectScopes)
      setEditorOpen(false)
      setFeedback('Jira integration saved.')
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  async function handleDelete() {
    if (!integration) return
    setSaving(true)
    setError('')
    try {
      await deleteAdminJiraIntegration(integration.id)
      setIntegration(null)
      setDraft(EMPTY_DRAFT)
      resetSecrets()
      setProjectScopes([])
      setEditorOpen(false)
      setConnectionTested(false)
      setFeedback('Jira integration removed.')
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  if (loading) {
    return (
      <AdminPageShell title="Integrations">
        <p className="admin-desc">Loading integrations…</p>
      </AdminPageShell>
    )
  }

  const unreadable = [
    integration?.tokenUnreadable ? 'API token' : null,
    integration?.oauthSecretUnreadable ? 'OAuth client secret' : null,
  ].filter(Boolean)

  const cloudIdRow = (
    <AdminFormRow
      label="Cloud ID"
      description="Looked up from the site URL when you test. Paste it if the lookup fails."
    >
      <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        <input
          className="admin-inp"
          autoComplete="off"
          spellCheck={false}
          value={draft.jiraCloudId}
          onChange={(e) => editConnection({ jiraCloudId: e.target.value })}
        />
        <button type="button" className="btn" disabled={testing} onClick={() => void handleTestConnection()}>
          Look up
        </button>
      </div>
    </AdminFormRow>
  )

  return (
    <AdminPageShell title="Integrations">
      <div className="admin-page-with-footer">
        {loadError ? (
          <p className="admin-form-error" role="alert">
            {loadError}
          </p>
        ) : null}
        <AdminSection icon={<Plug size={16} />} title="Configure integrations">
          <div className="admin-sub-hd">Configured integrations</div>
          <AdminTable>
            <thead>
              <tr>
                <th>Type</th>
                <th>Name</th>
                <th>Active</th>
                <th>Sign-in</th>
                <th>Projects</th>
                <th>Item types</th>
                <th>Details</th>
              </tr>
            </thead>
            <tbody>
              {integration ? (
                <tr>
                  <td>Jira</td>
                  <td>{integration.name}</td>
                  <td>
                    <AdminCheck value={integration.active} />
                  </td>
                  <td>{signInLabel(integration)}</td>
                  <td>{tableSummary?.projects ?? '—'}</td>
                  <td>{tableSummary?.itemTypes ?? '—'}</td>
                  <td style={{ fontSize: 12, color: 'var(--text2)' }}>
                    {integration.jiraSiteUrl}
                    {integration.readOnly ? ' · read-only' : ''}
                  </td>
                </tr>
              ) : (
                <tr>
                  <td colSpan={7} style={{ color: 'var(--text3)', fontSize: 12 }}>
                    No Jira connection configured yet.
                  </td>
                </tr>
              )}
            </tbody>
          </AdminTable>

          {editorOpen ? (
            <div style={{ marginTop: 16 }}>
              <div className="admin-sub-hd">Jira connection</div>
              {unreadable.length > 0 ? (
                <p className="admin-form-error" role="alert">
                  The stored {unreadable.join(' and ')} cannot be read with the current
                  MAIL_SETTINGS_ENCRYPTION_KEY. Enter a new one, test the connection, and save to
                  replace it.
                </p>
              ) : null}
              <AdminFormRow label="Name">
                <input
                  className="admin-inp"
                  value={draft.name}
                  onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))}
                />
              </AdminFormRow>
              <AdminFormRow label="Active">
                <AdminToggle
                  checked={draft.active}
                  onChange={(active) => setDraft((d) => ({ ...d, active }))}
                  label={draft.active ? 'Active' : 'Inactive'}
                />
              </AdminFormRow>
              <AdminFormRow
                label="Read-only"
                description="When on, Testlane can link existing Jira issues but not create new ones."
              >
                <AdminToggle
                  checked={draft.readOnly}
                  onChange={(readOnly) => setDraft((d) => ({ ...d, readOnly }))}
                  label={draft.readOnly ? 'Link only' : 'Link and create'}
                />
              </AdminFormRow>
              <AdminFormRow label="Jira Cloud URL">
                <input
                  className="admin-inp"
                  value={draft.jiraSiteUrl}
                  placeholder="https://yourorg.atlassian.net"
                  onChange={(e) => editConnection({ jiraSiteUrl: e.target.value })}
                />
              </AdminFormRow>
              <div className="admin-form-row admin-seg-row">
                <div className="admin-form-row-label">
                  <div className="admin-field-lbl">Sign-in method</div>
                  <p className="admin-field-desc">
                    How Testlane signs in to Jira. Both methods&apos; details stay stored; the one
                    selected when you save is the one Testlane uses.
                  </p>
                </div>
                <div className="admin-form-row-control">
                  <AdminSegmented
                    label="Sign-in method"
                    value={draft.authMethod}
                    options={[
                      { value: 'api_token', label: METHOD_LABEL.api_token, tag: methodTag(integration, 'api_token') },
                      { value: 'oauth', label: METHOD_LABEL.oauth, tag: methodTag(integration, 'oauth') },
                    ]}
                    onChange={(authMethod) => editConnection({ authMethod })}
                  />
                  {switching && integration ? (
                    <p className="admin-seg-notice" role="status">
                      Saving switches Testlane from {METHOD_LABEL[integration.authMethod]} to{' '}
                      {METHOD_LABEL[draft.authMethod]}. The {METHOD_LABEL[integration.authMethod]} details stay
                      stored. Test the connection first.
                    </p>
                  ) : null}
                </div>
              </div>

              {draft.authMethod === 'api_token' ? (
                <>
                  <AdminFormRow label="Jira account email">
                    <input
                      className="admin-inp"
                      type="email"
                      value={draft.jiraEmail}
                      onChange={(e) => editConnection({ jiraEmail: e.target.value })}
                    />
                  </AdminFormRow>
                  <AdminFormRow
                    label="API token"
                    description={
                      integration?.hasApiToken
                        ? 'Leave blank to keep the stored token. Create tokens at id.atlassian.com.'
                        : 'Use a dedicated service account with CREATE_ISSUES and EDIT_ISSUES only.'
                    }
                  >
                    <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                      <input
                        className="admin-inp"
                        type={showToken ? 'text' : 'password'}
                        autoComplete="new-password"
                        spellCheck={false}
                        value={draft.apiToken}
                        placeholder={integration?.hasApiToken ? '•••••••• (unchanged)' : ''}
                        onChange={(e) => editConnection({ apiToken: e.target.value })}
                      />
                      <button type="button" className="btn" onClick={() => setShowToken((v) => !v)}>
                        {showToken ? 'Hide' : 'Show'}
                      </button>
                    </div>
                  </AdminFormRow>
                  <AdminFormRow
                    label="Scoped token (service account)"
                    description="A service account's scoped API token. Testlane then calls Jira through the Atlassian API gateway, which needs the site's Cloud ID."
                  >
                    <label className="admin-checkbox-row">
                      <input
                        type="checkbox"
                        checked={draft.apiTokenScoped}
                        onChange={(e) => editConnection({ apiTokenScoped: e.target.checked })}
                      />
                      Scoped token
                    </label>
                  </AdminFormRow>
                  {draft.apiTokenScoped ? cloudIdRow : null}
                </>
              ) : (
                <>
                  <AdminFormRow
                    label="Client ID"
                    description="From the service account's OAuth 2.0 credential in admin.atlassian.com"
                  >
                    <input
                      className="admin-inp"
                      autoComplete="off"
                      spellCheck={false}
                      value={draft.oauthClientId}
                      onChange={(e) => editConnection({ oauthClientId: e.target.value })}
                    />
                  </AdminFormRow>
                  <AdminFormRow
                    label="Client secret"
                    description="Stored encrypted. Leave blank to keep the stored secret."
                  >
                    <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                      <input
                        className="admin-inp"
                        type={showSecret ? 'text' : 'password'}
                        autoComplete="new-password"
                        spellCheck={false}
                        value={draft.oauthClientSecret}
                        placeholder={integration?.hasOAuthSecret ? '•••••••• (unchanged)' : ''}
                        onChange={(e) => editConnection({ oauthClientSecret: e.target.value })}
                      />
                      <button type="button" className="btn" onClick={() => setShowSecret((v) => !v)}>
                        {showSecret ? 'Hide' : 'Show'}
                      </button>
                    </div>
                  </AdminFormRow>
                  {cloudIdRow}
                  <AdminFormRow label="Scopes">
                    <p className="admin-scopes-line">
                      The credential needs{' '}
                      {OAUTH_SCOPES.map((scope, i) => (
                        <span key={scope}>
                          {i > 0 ? ', ' : ''}
                          <code>{scope}</code>
                        </span>
                      ))}
                      .
                    </p>
                  </AdminFormRow>
                </>
              )}

              <div style={{ display: 'flex', gap: 8, marginBottom: 16, marginTop: 12 }}>
                <button type="button" className="btn btn-primary" disabled={testing} onClick={() => void handleTestConnection()}>
                  {testing ? 'Testing…' : 'Test connection'}
                </button>
                {integration ? (
                  <button type="button" className="btn" disabled={saving} onClick={() => setDeleteOpen(true)}>
                    Delete connection
                  </button>
                ) : null}
              </div>
              <div role="status" aria-live="polite">
                {testError ? <p className="admin-form-error">{testError}</p> : null}
                {testResult ? <p className="admin-saved">{testResult}</p> : null}
              </div>

              {connectionTested ? (
                <>
                  <div className="admin-sub-hd">Project scope</div>
                  <p className="admin-desc" style={{ marginBottom: 8 }}>
                    Choose which Testlane projects may use this Jira connection, and for which item types.
                  </p>
                  <AdminTable>
                    <thead>
                      <tr>
                        <th>Project</th>
                        <th>Defects</th>
                        <th>Requirements</th>
                      </tr>
                    </thead>
                    <tbody>
                      {projectScopes.map((row) => (
                        <tr key={row.projectId}>
                          <td>
                            <span style={{ fontFamily: 'var(--mono)', fontSize: 11 }}>{row.projectKey}</span>
                            {' — '}
                            {row.projectName}
                          </td>
                          <td>
                            <input
                              type="checkbox"
                              checked={row.enabledForDefects}
                              onChange={(e) =>
                                setScope(row.projectId, { enabledForDefects: e.target.checked })
                              }
                            />
                          </td>
                          <td>
                            <input
                              type="checkbox"
                              checked={row.enabledForRequirements}
                              onChange={(e) =>
                                setScope(row.projectId, { enabledForRequirements: e.target.checked })
                              }
                            />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </AdminTable>
                </>
              ) : (
                <p className="admin-desc">Test the connection to configure project scope.</p>
              )}
            </div>
          ) : null}

          <div className="admin-sub-hd" style={{ marginTop: 20 }}>Available integrations</div>
          <div className="admin-field-lbl" style={{ marginBottom: 8 }}>Native integrations</div>
          <div className="admin-int-grid">
            {ADMIN_NATIVE_INTEGRATIONS.map((name) => (
              <div key={name} className="admin-int-card">
                <div
                  className="admin-int-logo"
                  style={{ background: INTEGRATION_COLORS[name] ?? '#888' }}
                >
                  {logoAbbr(name)}
                </div>
                <div className="admin-int-name">{name}</div>
                <button type="button" className="btn" onClick={openEditor}>
                  {integration ? 'Edit integration' : '+ Add integration'}
                </button>
              </div>
            ))}
          </div>

        </AdminSection>

        {feedback ? (
          <p className="admin-saved" role="status">
            {feedback}
          </p>
        ) : null}

        {editorOpen ? (
          <AdminPageFooter>
            <span role="status" aria-live="polite" style={{ alignSelf: 'center' }}>
              {error ? (
                <span className="admin-form-error">{error}</span>
              ) : saveNeedsTest ? (
                <span className="admin-muted">{TEST_BEFORE_SAVE}</span>
              ) : null}
            </span>
            <button
              type="button"
              className="btn"
              disabled={saving}
              onClick={() => {
                setEditorOpen(false)
                setError('')
                setFeedback('')
                setTestError('')
                setTestResult('')
                resetSecrets()
                if (integration) {
                  setDraft(toDraft(integration))
                  setProjectScopes(integration.projectScopes)
                } else {
                  setDraft(EMPTY_DRAFT)
                  setProjectScopes(scopeTemplate)
                }
              }}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-p"
              disabled={saving || (!connectionTested && !hasUsableCredential)}
              title={saveNeedsTest ? TEST_BEFORE_SAVE : undefined}
              onClick={() => void handleSave()}
            >
              {saving ? 'Saving…' : 'Save Jira integration'}
            </button>
          </AdminPageFooter>
        ) : null}
      </div>
      <ConfirmDialog
        open={deleteOpen}
        title="Delete Jira connection"
        message={`Delete Jira connection "${integration?.name ?? ''}"?`}
        confirmLabel="Delete connection"
        severity="danger"
        onConfirm={() => {
          setDeleteOpen(false)
          void handleDelete()
        }}
        onCancel={() => setDeleteOpen(false)}
      />
    </AdminPageShell>
  )
}
