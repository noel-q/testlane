'use client'

import { Mail, Send, ShieldCheck, FileText, Inbox } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { EMAIL_TEMPLATE_LABELS } from '@testlane/db/mail/template-labels'
import {
  fetchAdminMailSettings,
  fetchEmailQueueSummary,
  sendAdminTestEmail,
  sendQueuedEmailNow,
  updateAdminMailSettings,
  verifyAdminMailSettings,
  type EmailQueueStatus,
  type EmailQueueSummary,
  type MailEncryption,
  type RealAdminMailSettings,
} from '@/lib/testlane/admin-mail-settings-client'
import {
  fetchAllEmailTemplateOverrides,
  fetchEmailTemplateDefaults,
  resetEmailTemplateOverride,
  updateEmailTemplateOverride,
  type EmailTemplateDefaultSpec,
  type EmailTemplateKey,
  type EmailTemplateOverrideSummary,
} from '@/lib/testlane/email-template-overrides-client'
import { ConfirmDialog } from '@/fresh/components/ConfirmDialog'
import {
  isDirtyValue,
  useConfirmUnsaved,
  useUnsavedGuard,
} from '@/fresh/components/UnsavedChangesGuard'
import { useMe } from '@/fresh/hooks/useMe'
import { AdminPageShell } from '../AdminPageShell'
import {
  AdminFormRow,
  AdminPageFooter,
  AdminSection,
  AdminTable,
  AdminToggle,
  formatRelativeTimestamp,
} from '../admin-ui'

interface Draft {
  host: string
  port: string
  encryption: MailEncryption | ''
  fromAddress: string
  replyTo: string
  smtpUser: string
  password: string
  enabled: boolean
}

const EMPTY_DRAFT: Draft = {
  host: '',
  port: '',
  encryption: '',
  fromAddress: '',
  replyTo: '',
  smtpUser: '',
  password: '',
  enabled: false,
}

function toDraft(settings: RealAdminMailSettings): Draft {
  return {
    host: settings.host ?? '',
    port: settings.port === null ? '' : String(settings.port),
    encryption: settings.encryption ?? '',
    fromAddress: settings.fromAddress ?? '',
    replyTo: settings.replyTo ?? '',
    smtpUser: settings.smtpUser ?? '',
    password: '',
    enabled: settings.enabled,
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : 'Something went wrong.'
}

const QUEUE_STATUS_LABELS: Record<EmailQueueStatus, string> = {
  queued: 'Queued',
  sending: 'Sending',
  sent: 'Sent',
  failed: 'Failed',
  suppressed: 'Suppressed',
}

/** Admin, Email: the outbox counts, recent unsent rows and "Send queued email now" (N-WI-1). */
function OutgoingEmailSection() {
  const [summary, setSummary] = useState<EmailQueueSummary | null>(null)
  const [busy, setBusy] = useState(false)
  const [queueError, setQueueError] = useState('')
  const [queueResult, setQueueResult] = useState('')

  async function refresh() {
    setQueueError('')
    try {
      setSummary(await fetchEmailQueueSummary())
    } catch (err) {
      setQueueError(errorMessage(err))
    }
  }

  useEffect(() => {
    void refresh()
  }, [])

  async function handleSendNow() {
    setBusy(true)
    setQueueError('')
    setQueueResult('')
    try {
      const result = await sendQueuedEmailNow()
      setQueueResult(
        result.configured
          ? `Sent ${result.sent}, failed ${result.failed}, waiting again ${result.requeued}, not sent (stale) ${result.expired}.`
          : 'Nothing was sent: the SMTP configuration is incomplete.',
      )
    } catch (err) {
      setQueueError(errorMessage(err))
    } finally {
      // Re-read the counts after every outcome, a timeout included.
      await refresh()
      setBusy(false)
    }
  }

  const disabled = summary?.sendingDisabled ?? false

  return (
    <AdminSection icon={<Inbox size={16} />} title="Outgoing email">
      <p className="admin-desc">
        Testlane sends queued email as soon as it is queued and retries on its schedule. Email that
        waited more than a day is never sent. The list shows the 20 newest emails.
      </p>
      {summary ? (
        <>
          <p className="admin-desc" data-testid="email-queue-counts">
            {(Object.keys(QUEUE_STATUS_LABELS) as EmailQueueStatus[])
              .map((status) => `${QUEUE_STATUS_LABELS[status]}: ${summary.counts[status]}`)
              .join(' · ')}
          </p>
          {summary.staleQueued > 0 ? (
            <p className="admin-desc">
              {summary.staleQueued} waited more than a day and won&apos;t be sent.
            </p>
          ) : null}
          {summary.recent.length > 0 ? (
            <AdminTable>
              <thead>
                <tr>
                  <th>To</th>
                  <th>Email</th>
                  <th>Status</th>
                  <th>Attempts</th>
                  <th>Error</th>
                  <th>Queued</th>
                  <th>Sent</th>
                </tr>
              </thead>
              <tbody>
                {summary.recent.map((row) => (
                  <tr key={row.id}>
                    <td>{row.toAddress}</td>
                    <td>{row.templateKey}</td>
                    <td>{QUEUE_STATUS_LABELS[row.status]}</td>
                    <td>{row.attempts}</td>
                    <td>{row.lastError ?? ''}</td>
                    <td title={new Date(row.createdAt).toLocaleString()}>
                      {formatRelativeTimestamp(new Date(row.createdAt).getTime())}
                    </td>
                    <td title={row.sentAt ? new Date(row.sentAt).toLocaleString() : undefined}>
                      {row.sentAt ? formatRelativeTimestamp(new Date(row.sentAt).getTime()) : ''}
                    </td>
                  </tr>
                ))}
              </tbody>
            </AdminTable>
          ) : null}
        </>
      ) : null}
      <div className="admin-inp-row" style={{ maxWidth: 520 }}>
        <button type="button" className="btn" disabled={busy} onClick={() => void refresh()}>
          Refresh
        </button>
        <button
          type="button"
          className="btn btn-p"
          disabled={busy || disabled}
          onClick={() => void handleSendNow()}
        >
          <Send size={14} /> Send queued email now
        </button>
      </div>
      {disabled ? (
        <p className="admin-desc" role="status">
          Email sending is switched off on this server (SCHEDULER_DISABLED_JOBS)
        </p>
      ) : null}
      {queueError ? (
        <p className="admin-form-error" role="alert">
          {queueError}
        </p>
      ) : null}
      {queueResult ? (
        <p className="admin-saved" role="status">
          {queueResult}
        </p>
      ) : null}
    </AdminSection>
  )
}

/** BUG-286: shown to Administrators, who see the SMTP settings read-only. */
const SERVER_SUPER_ADMIN_ONLY =
  "Only a Super Admin can change these settings or send a test email: they decide where this organisation's sign-in and password-reset emails go."

export function AdminMailSettingsPageContent() {
  // BUG-286: only a Super Admin saves the SMTP settings or sends a test email. Until `me` loads,
  // treat the user as not a Super Admin, so editable fields never flash.
  const { me } = useMe()
  const serverReadOnly = me?.isSuperAdmin !== true
  const [settings, setSettings] = useState<RealAdminMailSettings | null>(null)
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testTo, setTestTo] = useState('')
  // BUG-312: Verify and Send test email show their result in Test configuration, not at the page's end.
  const [testError, setTestError] = useState('')
  const [testResult, setTestResult] = useState('')
  const [error, setError] = useState('')
  const [feedback, setFeedback] = useState('')
  // BUG-314: Save's result shows in the Save bar; the load error has its own line at the top.
  const [loadError, setLoadError] = useState('')

  // Template customization state
  const [templateOverrides, setTemplateOverrides] = useState<
    EmailTemplateOverrideSummary[]
  >([])
  const [templateDefaults, setTemplateDefaults] = useState<EmailTemplateDefaultSpec[]>(
    [],
  )
  const [selectedTemplate, setSelectedTemplate] = useState<EmailTemplateKey | ''>('')
  const [templateDraft, setTemplateDraft] = useState<{
    customSubject: string
    customBody: string
  }>({ customSubject: '', customBody: '' })
  const [savingTemplate, setSavingTemplate] = useState(false)
  const [resettingTemplate, setResettingTemplate] = useState(false)
  const [confirmResetOpen, setConfirmResetOpen] = useState(false)
  const [templateError, setTemplateError] = useState('')
  const [templateFeedback, setTemplateFeedback] = useState('')
  const bodyTextareaRef = useRef<HTMLTextAreaElement | null>(null)

  useEffect(() => {
    let cancelled = false
    void fetchAdminMailSettings()
      .then((next) => {
        if (cancelled) return
        setSettings(next)
        setDraft(toDraft(next))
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

  useEffect(() => {
    let cancelled = false
    void Promise.all([fetchAllEmailTemplateOverrides(), fetchEmailTemplateDefaults()])
      .then(([overrides, defaults]) => {
        if (cancelled) return
        setTemplateOverrides(overrides)
        setTemplateDefaults(defaults)
      })
      .catch((err) => {
        if (!cancelled) console.error('Failed to load template overrides:', err)
      })
    return () => {
      cancelled = true
    }
  }, [])

  const selectedDefault = useMemo(
    () =>
      selectedTemplate
        ? templateDefaults.find((d) => d.key === selectedTemplate) ?? null
        : null,
    [selectedTemplate, templateDefaults],
  )

  const selectedOverride = useMemo(
    () =>
      selectedTemplate
        ? templateOverrides.find((o) => o.templateKey === selectedTemplate) ?? null
        : null,
    [selectedTemplate, templateOverrides],
  )

  const hasCustomOverride = Boolean(
    selectedOverride?.customSubject || selectedOverride?.customBody,
  )

  const draftMatchesBaseline = useMemo(() => {
    if (!selectedDefault) return true
    const baselineSubject =
      selectedOverride?.customSubject ?? selectedDefault.defaultSubject
    const baselineBody = selectedOverride?.customBody ?? selectedDefault.defaultBody
    return (
      templateDraft.customSubject === baselineSubject &&
      templateDraft.customBody === baselineBody
    )
  }, [selectedDefault, selectedOverride, templateDraft])

  // WI-145: typed SMTP settings and template edits ask before they are dropped. An Administrator
  // can't edit the SMTP form (BUG-286), so it is never dirty for them.
  useUnsavedGuard({
    id: 'admin-mail-settings',
    label: 'the SMTP settings',
    dirty: !serverReadOnly && isDirtyValue(draft, settings ? toDraft(settings) : EMPTY_DRAFT),
  })
  useUnsavedGuard({
    id: 'admin-mail-template',
    label: 'the email template',
    dirty: selectedTemplate !== '' && !draftMatchesBaseline,
  })
  const confirmUnsaved = useConfirmUnsaved()

  const missingRequiredWarning = useMemo(() => {
    if (!selectedDefault || !hasCustomOverride || !selectedOverride?.customBody) return null
    const missing = selectedDefault.variables
      .filter((v) => v.required)
      .filter((v) => !new RegExp(`\\{\\{\\s*${v.name}\\s*\\}\\}`).test(selectedOverride.customBody!))
      .map((v) => v.name)
    if (missing.length === 0) return null
    return missing.map((n) => `{{${n}}}`).join(', ')
  }, [selectedDefault, selectedOverride, hasCustomOverride])

  function handleTemplateSelect(templateKey: EmailTemplateKey) {
    setSelectedTemplate(templateKey)
    const def = templateDefaults.find((d) => d.key === templateKey)
    const override = templateOverrides.find((o) => o.templateKey === templateKey)
    setTemplateDraft({
      customSubject: override?.customSubject ?? def?.defaultSubject ?? '',
      customBody: override?.customBody ?? def?.defaultBody ?? '',
    })
    setTemplateError('')
    setTemplateFeedback('')
    setConfirmResetOpen(false)
  }

  /** WI-145: Back to list reads as navigation, not discard, so unsaved template edits ask first. */
  function handleTemplateBack() {
    if (confirmUnsaved(handleTemplateCancel, { scopeId: 'admin-mail-template' })) handleTemplateCancel()
  }

  function handleTemplateCancel() {
    setSelectedTemplate('')
    setTemplateDraft({ customSubject: '', customBody: '' })
    setTemplateError('')
    setTemplateFeedback('')
    setConfirmResetOpen(false)
  }

  function insertVariable(name: string) {
    const token = `{{${name}}}`
    const el = bodyTextareaRef.current
    if (!el) {
      setTemplateDraft((d) => {
        // BUG-286: {{link}} goes on a line of its own (it becomes the button).
        const sep = name === 'link' && d.customBody !== '' && !d.customBody.endsWith('\n') ? '\n' : ''
        return { ...d, customBody: `${d.customBody}${sep}${token}` }
      })
      return
    }
    const start = el.selectionStart ?? el.value.length
    const end = el.selectionEnd ?? el.value.length
    const beforeText = el.value.slice(0, start)
    const afterText = el.value.slice(end)
    // BUG-286: {{link}} goes on a line of its own, so add a line break before and after unless one is there.
    const lead = name === 'link' && beforeText !== '' && !beforeText.endsWith('\n') ? '\n' : ''
    const trail = name === 'link' && !afterText.startsWith('\n') ? '\n' : ''
    const inserted = `${lead}${token}${trail}`
    const next = beforeText + inserted + afterText
    setTemplateDraft((d) => ({ ...d, customBody: next }))
    requestAnimationFrame(() => {
      el.focus()
      const pos = start + inserted.length
      el.setSelectionRange(pos, pos)
    })
  }

  async function handleTemplateSave() {
    if (!selectedTemplate) return
    setSavingTemplate(true)
    setTemplateError('')
    setTemplateFeedback('')
    try {
      const updated = await updateEmailTemplateOverride({
        templateKey: selectedTemplate,
        customSubject: templateDraft.customSubject.trim() || null,
        customBody: templateDraft.customBody.trim() || null,
      })
      setTemplateOverrides((prev) => {
        const without = prev.filter((o) => o.templateKey !== selectedTemplate)
        if (!updated.customSubject && !updated.customBody && !updated.id) {
          return without
        }
        return [...without, updated]
      })
      // Refill from saved result + defaults (empty fields → show defaults)
      const def = templateDefaults.find((d) => d.key === selectedTemplate)
      setTemplateDraft({
        customSubject: updated.customSubject ?? def?.defaultSubject ?? '',
        customBody: updated.customBody ?? def?.defaultBody ?? '',
      })
      setTemplateFeedback(`Template "${EMAIL_TEMPLATE_LABELS[selectedTemplate]}" saved.`)
    } catch (err) {
      setTemplateError(errorMessage(err))
    } finally {
      setSavingTemplate(false)
    }
  }

  async function handleTemplateReset() {
    if (!selectedTemplate) return
    setResettingTemplate(true)
    setTemplateError('')
    setTemplateFeedback('')
    try {
      await resetEmailTemplateOverride(selectedTemplate)
      setTemplateOverrides((prev) =>
        prev.filter((o) => o.templateKey !== selectedTemplate),
      )
      const def = templateDefaults.find((d) => d.key === selectedTemplate)
      setTemplateDraft({
        customSubject: def?.defaultSubject ?? '',
        customBody: def?.defaultBody ?? '',
      })
      setTemplateFeedback(`Template "${EMAIL_TEMPLATE_LABELS[selectedTemplate]}" reset to default.`)
      setConfirmResetOpen(false)
    } catch (err) {
      setTemplateError(errorMessage(err))
    } finally {
      setResettingTemplate(false)
    }
  }

  function setField<K extends keyof Draft>(key: K, value: Draft[K]) {
    setDraft((current) => ({ ...current, [key]: value }))
    setError('')
    setFeedback('')
  }

  function handleCancel() {
    setDraft(settings ? toDraft(settings) : EMPTY_DRAFT)
    setError('')
    setFeedback('')
  }

  async function handleSave() {
    if (serverReadOnly) return
    setSaving(true)
    setError('')
    setFeedback('')
    try {
      const port = draft.port.trim()
      const next = await updateAdminMailSettings({
        host: draft.host.trim() || null,
        port: port ? Number(port) : null,
        encryption: draft.encryption || null,
        fromAddress: draft.fromAddress.trim() || null,
        replyTo: draft.replyTo.trim() || null,
        smtpUser: draft.smtpUser.trim() || null,
        enabled: draft.enabled,
        ...(draft.password ? { password: draft.password } : {}),
      })
      setSettings(next)
      setDraft(toDraft(next))
      setFeedback('SMTP settings saved.')
      // The test result described the settings before this save.
      setTestError('')
      setTestResult('')
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  async function handleVerify() {
    setTesting(true)
    setTestError('')
    setTestResult('')
    try {
      const status = await verifyAdminMailSettings()
      setTestResult(
        `Connection verified: ${status.host}:${status.port} (${status.encryption}).`,
      )
    } catch (err) {
      setTestError(errorMessage(err))
    } finally {
      setTesting(false)
    }
  }

  async function handleSendTest() {
    if (serverReadOnly) return
    if (!testTo.trim()) {
      setTestResult('')
      setTestError('Enter a recipient for the test email.')
      return
    }
    setTesting(true)
    setTestError('')
    setTestResult('')
    try {
      const result = await sendAdminTestEmail(testTo.trim())
      setTestResult(`Test email accepted for ${result.to}.`)
    } catch (err) {
      setTestError(errorMessage(err))
    } finally {
      setTesting(false)
    }
  }

  if (loading) {
    return (
      <AdminPageShell title="Email">
        <p className="admin-desc">Loading SMTP settings…</p>
      </AdminPageShell>
    )
  }

  return (
    <AdminPageShell title="Email">
      <div className="admin-page-with-footer">
        {loadError ? (
          <p className="admin-form-error" role="alert">
            {loadError}
          </p>
        ) : null}
        <AdminSection icon={<Mail size={16} />} title="SMTP transport">
          {serverReadOnly ? <p className="admin-readonly-note">{SERVER_SUPER_ADMIN_ONLY}</p> : null}
          <AdminFormRow
            label="SMTP active"
            description="When off, Testlane uses SMTP environment variables."
          >
            <AdminToggle
              checked={draft.enabled}
              disabled={serverReadOnly}
              onChange={(enabled) => setField('enabled', enabled)}
              label={draft.enabled ? 'Database settings active' : 'Environment fallback'}
            />
          </AdminFormRow>
          <AdminFormRow
            label="Host"
            description="Blank uses SMTP_HOST from the environment."
          >
            <input
              className="admin-inp"
              disabled={serverReadOnly}
              value={draft.host}
              placeholder="Environment fallback"
              onChange={(event) => setField('host', event.target.value)}
            />
          </AdminFormRow>
          <AdminFormRow
            label="Port"
            description="Blank uses SMTP_PORT from the environment."
          >
            <input
              className="admin-inp"
              disabled={serverReadOnly}
              type="number"
              min={1}
              max={65535}
              value={draft.port}
              placeholder="Environment fallback"
              onChange={(event) => setField('port', event.target.value)}
            />
          </AdminFormRow>
          <AdminFormRow label="Encryption">
            <select
              className="admin-select admin-select-fixed"
              disabled={serverReadOnly}
              value={draft.encryption}
              onChange={(event) =>
                setField(
                  'encryption',
                  event.target.value as MailEncryption | '',
                )
              }
            >
              <option value="">Environment fallback</option>
              <option value="none">None</option>
              <option value="tls">TLS</option>
              <option value="starttls">STARTTLS</option>
            </select>
          </AdminFormRow>
          <AdminFormRow
            label="System email"
            description="Blank uses MAIL_FROM (or SMTP_FROM) from the environment."
          >
            <input
              className="admin-inp"
              disabled={serverReadOnly}
              type="email"
              value={draft.fromAddress}
              placeholder="testlane-notify@example.com"
              onChange={(event) => setField('fromAddress', event.target.value)}
            />
          </AdminFormRow>
          <AdminFormRow
            label="Reply-to"
            description="Blank uses MAIL_REPLY_TO from the environment."
          >
            <input
              className="admin-inp"
              disabled={serverReadOnly}
              type="email"
              value={draft.replyTo}
              placeholder="Environment fallback"
              onChange={(event) => setField('replyTo', event.target.value)}
            />
          </AdminFormRow>
          <AdminFormRow
            label="SMTP user"
            description="Blank uses SMTP_USER from the environment."
          >
            <input
              className="admin-inp"
              disabled={serverReadOnly}
              value={draft.smtpUser}
              autoComplete="username"
              placeholder="Environment fallback"
              onChange={(event) => setField('smtpUser', event.target.value)}
            />
          </AdminFormRow>
          <AdminFormRow
            label="Password"
            description={
              settings?.hasPassword
                ? '•••••••• (set). Leave blank to keep the stored password.'
                : 'Leave blank to use SMTP_PASS from the environment.'
            }
          >
            <input
              className="admin-inp"
              disabled={serverReadOnly}
              type="password"
              value={draft.password}
              autoComplete="new-password"
              placeholder={settings?.hasPassword ? '•••••••• (set)' : 'Unchanged'}
              onChange={(event) => setField('password', event.target.value)}
            />
          </AdminFormRow>
        </AdminSection>

        <AdminSection icon={<ShieldCheck size={16} />} title="Test configuration">
          <p className="admin-desc">
            Save first, then verify the resolved DB → environment configuration
            or send a diagnostic message.
          </p>
          <div className="admin-inp-row" style={{ maxWidth: 520 }}>
            <input
              className="admin-inp"
              type="email"
              value={testTo}
              disabled={serverReadOnly}
              placeholder="recipient@example.com"
              aria-label="Test email recipient"
              onChange={(event) => setTestTo(event.target.value)}
            />
            <button
              type="button"
              className="btn"
              disabled={testing}
              onClick={() => void handleVerify()}
            >
              Verify
            </button>
            <button
              type="button"
              className="btn btn-p"
              disabled={testing || serverReadOnly}
              onClick={() => void handleSendTest()}
            >
              <Send size={14} /> Send test email
            </button>
          </div>
          <div role="status" aria-live="polite">
            {testError ? <p className="admin-form-error">{testError}</p> : null}
            {testResult ? <p className="admin-saved">{testResult}</p> : null}
          </div>
        </AdminSection>

        <OutgoingEmailSection />

        <AdminSection icon={<FileText size={16} />} title="Email templates">
          <p className="admin-desc">
            Edit the text below. Use the variables shown to include names and links. Reset to
            default restores the Testlane wording.
          </p>
          {!selectedTemplate ? (
            <div className="admin-template-list">
              {Object.entries(EMAIL_TEMPLATE_LABELS).map(([key, label]) => {
                const override = templateOverrides.find((o) => o.templateKey === key)
                const hasCustom = Boolean(override?.customSubject || override?.customBody)
                const def = templateDefaults.find((d) => d.key === key)
                const missingReq =
                  hasCustom &&
                  override?.customBody &&
                  def?.variables
                    .filter((v) => v.required)
                    .some(
                      (v) =>
                        !new RegExp(`\\{\\{\\s*${v.name}\\s*\\}\\}`).test(override.customBody!),
                    )
                return (
                  <div
                    key={key}
                    className="admin-template-item"
                    onClick={() => handleTemplateSelect(key as EmailTemplateKey)}
                  >
                    <div className="admin-template-item-label">
                      {label}
                      <span
                        className={`admin-template-badge${hasCustom ? '' : ' admin-template-badge-default'}`}
                      >
                        {hasCustom ? 'Custom' : 'Default'}
                      </span>
                      {missingReq ? (
                        <span className="admin-template-badge admin-template-badge-warn">
                          Missing link
                        </span>
                      ) : null}
                    </div>
                    <button type="button" className="btn btn-sm">
                      Edit
                    </button>
                  </div>
                )
              })}
            </div>
          ) : (
            <div className="admin-template-editor">
              <div className="admin-template-editor-header">
                <h3>
                  {EMAIL_TEMPLATE_LABELS[selectedTemplate]}{' '}
                  <span
                    className={`admin-template-badge${hasCustomOverride ? '' : ' admin-template-badge-default'}`}
                  >
                    {hasCustomOverride ? 'Custom' : 'Default'}
                  </span>
                </h3>
                <button type="button" className="btn btn-sm" onClick={handleTemplateBack}>
                  ← Back to list
                </button>
              </div>
              {missingRequiredWarning ? (
                <p className="admin-form-error" role="alert">
                  This custom template has no {missingRequiredWarning} — emails will be sent
                  without the link. Edit or reset.
                </p>
              ) : null}
              <AdminFormRow label="Subject" description="Shown in the recipient&apos;s inbox.">
                <input
                  className="admin-inp"
                  value={templateDraft.customSubject}
                  onChange={(e) =>
                    setTemplateDraft({ ...templateDraft, customSubject: e.target.value })
                  }
                />
              </AdminFormRow>
              <AdminFormRow label="Body" description="Plain text. Empty fields save as the Testlane default.">
                <textarea
                  ref={bodyTextareaRef}
                  className="admin-inp"
                  value={templateDraft.customBody}
                  rows={10}
                  onChange={(e) =>
                    setTemplateDraft({ ...templateDraft, customBody: e.target.value })
                  }
                />
              </AdminFormRow>
              {selectedDefault ? (
                <div className="admin-template-vars">
                  <div className="admin-template-vars-label">Variables</div>
                  <div className="admin-template-var-chips">
                    {selectedDefault.variables.map((v) => (
                      <button
                        key={v.name}
                        type="button"
                        className={`admin-template-var-chip${v.required ? ' is-required' : ''}`}
                        title={v.description}
                        onClick={() => insertVariable(v.name)}
                      >
                        {`{{${v.name}}}`}
                        {v.required ? ' *' : ''}
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}
              {templateError ? (
                <p className="admin-form-error" role="alert">
                  {templateError}
                </p>
              ) : null}
              {templateFeedback ? (
                <p className="admin-saved" role="status">
                  {templateFeedback}
                </p>
              ) : null}
              <div className="admin-template-editor-footer">
                <button
                  type="button"
                  className="btn"
                  disabled={savingTemplate || resettingTemplate || !hasCustomOverride}
                  onClick={() => setConfirmResetOpen(true)}
                >
                  Reset to default
                </button>
                <div className="admin-template-editor-footer-right">
                  <button
                    type="button"
                    className="btn"
                    disabled={savingTemplate || resettingTemplate}
                    onClick={handleTemplateCancel}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="btn btn-p"
                    disabled={savingTemplate || resettingTemplate || draftMatchesBaseline}
                    onClick={() => void handleTemplateSave()}
                  >
                    {savingTemplate ? 'Saving…' : 'Save template'}
                  </button>
                </div>
              </div>
            </div>
          )}
        </AdminSection>

        <ConfirmDialog
          open={confirmResetOpen}
          title="Reset template?"
          message="Reset this template to the Testlane default?"
          confirmLabel={resettingTemplate ? 'Resetting…' : 'Reset to default'}
          severity="warning"
          onConfirm={() => void handleTemplateReset()}
          onCancel={() => setConfirmResetOpen(false)}
        />

        {serverReadOnly ? null : (
          <AdminPageFooter>
            <span role="status" aria-live="polite" style={{ alignSelf: 'center' }}>
              {error ? <span className="admin-form-error">{error}</span> : null}
              {feedback ? <span className="admin-saved">{feedback}</span> : null}
            </span>
            <button type="button" className="btn" disabled={saving} onClick={handleCancel}>
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-p"
              disabled={saving}
              onClick={() => void handleSave()}
            >
              {saving ? 'Saving…' : 'Save'}
            </button>
          </AdminPageFooter>
        )}
      </div>
    </AdminPageShell>
  )
}
