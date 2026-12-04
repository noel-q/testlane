/**
 * email-templates.ts — transactional mail bodies (Mail Phase 3 / BUG-122).
 *
 * Defaults are `{{variable}}` template strings. Defaults and overrides share
 * the same interpolation. Required variables (e.g. {{link}}) are enforced on
 * save; at render time a custom body missing a required variable falls back
 * to the default body so invite/reset/share emails never go out without a link.
 */

export type EmailTemplateKey =
  | 'auth.invite'
  | 'auth.invite-sso'
  | 'auth.password_reset'
  | 'auth.password_changed'
  | 'auth.password_expiry_warning'
  | 'auth.account_disabled'
  | 'report.share'

export const EMAIL_TEMPLATE_KEYS: EmailTemplateKey[] = [
  'auth.invite',
  'auth.invite-sso',
  'auth.password_reset',
  'auth.password_changed',
  'auth.password_expiry_warning',
  'auth.account_disabled',
  'report.share',
]

export type RenderedEmail = {
  subject: string
  bodyText: string
  bodyHtml: string
}

export type EmailTemplateVariableMeta = {
  name: string
  description: string
  required: boolean
}

export type EmailTemplateDefaultSpec = {
  key: EmailTemplateKey
  defaultSubject: string
  defaultBody: string
  variables: EmailTemplateVariableMeta[]
}

type InvitePayload = {
  name: string
  link: string
  expiresInDays: number
}

type InviteSsoPayload = {
  name: string
  loginUrl: string
}

type PasswordResetPayload = {
  name: string
  link: string
  expiresInHours: number
}

type PasswordChangedPayload = {
  name: string
  /** How the change happened — never include the new password or any token. */
  via: 'self_service' | 'reset_link'
  changedAt: Date
}

type PasswordExpiryWarningPayload = {
  name: string
  daysRemaining: number
  expiresAt: Date
}

type AccountDisabledPayload = {
  name: string
}

type ReportSharePayload = {
  recipientName?: string
  senderName: string
  reportTitle: string
  link: string
  expiresAt: Date
}

export type EmailTemplatePayloadByKey = {
  'auth.invite': InvitePayload
  'auth.invite-sso': InviteSsoPayload
  'auth.password_reset': PasswordResetPayload
  'auth.password_changed': PasswordChangedPayload
  'auth.password_expiry_warning': PasswordExpiryWarningPayload
  'auth.account_disabled': AccountDisabledPayload
  'report.share': ReportSharePayload
}

const LINK_VAR_LABELS: Record<string, string> = {
  link: 'Open link',
  loginUrl: 'Sign in to Testlane',
}

/** Per-key override for link button labels used by the default wording. */
const LINK_LABEL_BY_KEY: Partial<Record<EmailTemplateKey, Record<string, string>>> = {
  'auth.invite': { link: 'Set your password' },
  'auth.password_reset': { link: 'Reset your password' },
  'auth.invite-sso': { loginUrl: 'Sign in to Testlane' },
  'report.share': { link: 'Open shared report' },
}

/** HTML <strong> for these variable names (matches prior hardcoded emphasis). */
const EMPHASISED_VARS = new Set(['changedAt', 'dayLabel'])

const VAR_TOKEN_RE = /\{\{\s*([a-zA-Z][a-zA-Z0-9_]*)\s*\}\}/g

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function formatWhen(date: Date): string {
  return date.toUTCString()
}

function wrapHtml(title: string, paragraphs: string[]): string {
  const body = paragraphs.map((p) => `<p style="margin:0 0 12px;line-height:1.5;">${p}</p>`).join('')
  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head>
<body style="margin:0;padding:24px;background:#f4f5f7;color:#1a1a1a;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;font-size:14px;">
  <div style="max-width:560px;margin:0 auto;padding:24px;background:#ffffff;border:1px solid #e2e4e8;border-radius:6px;">
    <h1 style="margin:0 0 16px;font-size:18px;font-weight:600;">${escapeHtml(title)}</h1>
    ${body}
  </div>
</body>
</html>`
}

function linkHtml(url: string, label = 'Open link'): string {
  const safe = escapeHtml(url)
  return `<a href="${safe}" style="color:#0b57d0;word-break:break-all;">${escapeHtml(label)}</a><br/><span style="color:#555;font-size:12px;word-break:break-all;">${safe}</span>`
}

/**
 * Default subject/body template strings — single source of truth for copy.
 * Wording matches the pre-BUG-122 hardcoded renderers bit-for-bit on bodyText.
 */
export const EMAIL_TEMPLATE_DEFAULTS: Record<EmailTemplateKey, EmailTemplateDefaultSpec> = {
  'auth.invite': {
    key: 'auth.invite',
    defaultSubject: 'You are invited to Testlane',
    defaultBody: [
      'Hello {{name}},',
      '',
      'You have been invited to Testlane. Set your password using this link:',
      '{{link}}',
      '',
      'This invitation link expires in {{expiresInDays}} days and can only be used once.',
      'If you did not expect this email, you can ignore it.',
    ].join('\n'),
    variables: [
      { name: 'name', description: 'Recipient display name', required: false },
      { name: 'link', description: 'One-time invite / set-password URL', required: true },
      { name: 'expiresInDays', description: 'Days until the invite link expires', required: false },
    ],
  },
  'auth.invite-sso': {
    key: 'auth.invite-sso',
    defaultSubject: 'You have been added to Testlane',
    defaultBody: [
      'Hello {{name}},',
      '',
      'You have been added to Testlane. Sign in with Enterprise SSO — there is no password to set.',
      '{{loginUrl}}',
      '',
      'If you did not expect this email, you can ignore it.',
    ].join('\n'),
    variables: [
      { name: 'name', description: 'Recipient display name', required: false },
      { name: 'loginUrl', description: 'Testlane sign-in URL (SSO)', required: true },
    ],
  },
  'auth.password_reset': {
    key: 'auth.password_reset',
    defaultSubject: 'Reset your Testlane password',
    defaultBody: [
      'Hello {{name}},',
      '',
      'Use this link to choose a new Testlane password:',
      '{{link}}',
      '',
      'This link expires in {{expiresInHours}} hours and can only be used once.',
      'If you did not request a reset, you can ignore this email.',
    ].join('\n'),
    variables: [
      { name: 'name', description: 'Recipient display name', required: false },
      { name: 'link', description: 'One-time password-reset URL', required: true },
      { name: 'expiresInHours', description: 'Hours until the reset link expires', required: false },
    ],
  },
  'auth.password_changed': {
    key: 'auth.password_changed',
    defaultSubject: 'Your Testlane password was changed',
    defaultBody: [
      'Hello {{name}},',
      '',
      'Your Testlane password was changed at {{changedAt}}.',
      '{{viaLabel}}',
      '',
      'If this was not you, contact your administrator immediately.',
    ].join('\n'),
    variables: [
      { name: 'name', description: 'Recipient display name', required: false },
      { name: 'changedAt', description: 'UTC timestamp of the change', required: false },
      {
        name: 'viaLabel',
        description: 'How the password was changed (self-service vs reset link)',
        required: false,
      },
    ],
  },
  'auth.password_expiry_warning': {
    key: 'auth.password_expiry_warning',
    defaultSubject: 'Your Testlane password expires soon',
    defaultBody: [
      'Hello {{name}},',
      '',
      'Your Testlane password expires in {{dayLabel}} (on {{expiresAt}}).',
      'Sign in and change your password before then to keep access.',
      '',
      'If you no longer need this account, you can ignore this message.',
    ].join('\n'),
    variables: [
      { name: 'name', description: 'Recipient display name', required: false },
      { name: 'dayLabel', description: '"1 day" or "N days" remaining', required: false },
      { name: 'expiresAt', description: 'UTC expiry timestamp', required: false },
    ],
  },
  'auth.account_disabled': {
    key: 'auth.account_disabled',
    defaultSubject: 'Your Testlane account has been disabled',
    defaultBody: [
      'Hello {{name}},',
      '',
      'Your Testlane account has been disabled.',
      'Contact your administrator if you have questions or believe this was a mistake.',
    ].join('\n'),
    variables: [{ name: 'name', description: 'Recipient display name', required: false }],
  },
  'report.share': {
    key: 'report.share',
    defaultSubject: '{{senderName}} shared a Testlane report with you',
    defaultBody: [
      '{{greeting}}',
      '',
      '{{senderName}} shared the report "{{reportTitle}}" with you.',
      'Open it with this link:',
      '{{link}}',
      '',
      'This share link expires on {{expiresAt}}.',
    ].join('\n'),
    variables: [
      { name: 'greeting', description: '"Hello X," or "Hello,"', required: false },
      { name: 'senderName', description: 'Name of the person who shared', required: false },
      { name: 'reportTitle', description: 'Shared report title', required: false },
      { name: 'link', description: 'Share URL', required: true },
      { name: 'expiresAt', description: 'UTC expiry timestamp', required: false },
    ],
  },
}

export function listEmailTemplateDefaults(): EmailTemplateDefaultSpec[] {
  return EMAIL_TEMPLATE_KEYS.map((k) => EMAIL_TEMPLATE_DEFAULTS[k])
}

export function getEmailTemplateDefault(key: EmailTemplateKey): EmailTemplateDefaultSpec {
  return EMAIL_TEMPLATE_DEFAULTS[key]
}

export function extractTemplateVariables(text: string): string[] {
  const found = new Set<string>()
  const re = new RegExp(VAR_TOKEN_RE.source, 'g')
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    found.add(m[1]!)
  }
  return [...found]
}

export function templateHasVariable(text: string, name: string): boolean {
  const re = new RegExp(`\\{\\{\\s*${name}\\s*\\}\\}`)
  return re.test(text)
}

/**
 * BUG-286: every `{{link}}` sits on a line of its own (the line, trimmed, is exactly the token,
 * spaces inside the braces allowed, as the renderer matches it). Such a line becomes Testlane's
 * button; anywhere else the link could be wrapped in someone else's address
 * (`https://a.example/r?u={{link}}`) and hand the invite or reset token to their site. True when
 * there is no link at all.
 */
export function linkOnlyOnOwnLines(text: string): boolean {
  return text
    .split(/\r?\n/)
    .filter((line) => templateHasVariable(line, 'link'))
    .every((line) => /^\{\{\s*link\s*\}\}$/.test(line.trim()))
}

export function requiredVariablesFor(key: EmailTemplateKey): string[] {
  return EMAIL_TEMPLATE_DEFAULTS[key].variables.filter((v) => v.required).map((v) => v.name)
}

export function allowedVariablesFor(key: EmailTemplateKey): string[] {
  return EMAIL_TEMPLATE_DEFAULTS[key].variables.map((v) => v.name)
}

/** Build the string map used for interpolation from a typed payload. */
export function buildTemplateVars<K extends EmailTemplateKey>(
  templateKey: K,
  payload: EmailTemplatePayloadByKey[K],
): Record<string, string> {
  switch (templateKey) {
    case 'auth.invite': {
      const p = payload as InvitePayload
      return {
        name: p.name,
        link: p.link,
        expiresInDays: String(p.expiresInDays),
      }
    }
    case 'auth.invite-sso': {
      const p = payload as InviteSsoPayload
      return { name: p.name, loginUrl: p.loginUrl }
    }
    case 'auth.password_reset': {
      const p = payload as PasswordResetPayload
      return {
        name: p.name,
        link: p.link,
        expiresInHours: String(p.expiresInHours),
      }
    }
    case 'auth.password_changed': {
      const p = payload as PasswordChangedPayload
      const viaLabel =
        p.via === 'self_service'
          ? 'You changed it while signed in.'
          : 'It was changed using a password-reset link.'
      return {
        name: p.name,
        changedAt: formatWhen(p.changedAt),
        viaLabel,
      }
    }
    case 'auth.password_expiry_warning': {
      const p = payload as PasswordExpiryWarningPayload
      const dayLabel = p.daysRemaining === 1 ? '1 day' : `${p.daysRemaining} days`
      return {
        name: p.name,
        dayLabel,
        expiresAt: formatWhen(p.expiresAt),
      }
    }
    case 'auth.account_disabled': {
      const p = payload as AccountDisabledPayload
      return { name: p.name }
    }
    case 'report.share': {
      const p = payload as ReportSharePayload
      return {
        greeting: p.recipientName ? `Hello ${p.recipientName},` : 'Hello,',
        senderName: p.senderName,
        reportTitle: p.reportTitle,
        link: p.link,
        expiresAt: formatWhen(p.expiresAt),
      }
    }
    default: {
      const _exhaustive: never = templateKey
      throw new Error(`Unknown email template key: ${String(_exhaustive)}`)
    }
  }
}

export function interpolateText(template: string, vars: Record<string, string>): string {
  return template.replace(VAR_TOKEN_RE, (full, name: string) =>
    Object.prototype.hasOwnProperty.call(vars, name) ? vars[name]! : full,
  )
}

function interpolateInlineHtml(
  fragment: string,
  vars: Record<string, string>,
  templateKey: EmailTemplateKey,
): string {
  const linkLabels = LINK_LABEL_BY_KEY[templateKey] ?? LINK_VAR_LABELS
  const renderToken = (full: string, name: string): string => {
    if (!Object.prototype.hasOwnProperty.call(vars, name)) return escapeHtml(full)
    const value = vars[name]!
    if (name === 'link' || name === 'loginUrl') {
      // Standalone link paragraphs are handled by the paragraph splitter; inline keep URL text.
      return escapeHtml(value)
    }
    if (EMPHASISED_VARS.has(name)) {
      return `<strong>${escapeHtml(value)}</strong>`
    }
    // report.share default used curly quotes around the title in HTML historically
    if (templateKey === 'report.share' && name === 'reportTitle') {
      return `&ldquo;${escapeHtml(value)}&rdquo;`
    }
    void linkLabels
    return escapeHtml(value)
  }
  // BUG-286 review: the template's own text is escaped too, not only the variable values, so an
  // override can't open a tag around the link (`<a href='https://x/?u=` / `{{link}}` / `'>`).
  // The defaults hold no < > & or quotes outside report.share's special-cased title line.
  const re = new RegExp(VAR_TOKEN_RE.source, 'g')
  let html = ''
  let last = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(fragment)) !== null) {
    html += escapeHtml(fragment.slice(last, m.index)) + renderToken(m[0], m[1]!)
    last = m.index + m[0].length
  }
  return html + escapeHtml(fragment.slice(last))
}

/**
 * Build HTML from a body template: blank-line paragraphs; single newlines → <br/>;
 * a line that is only {{link}} / {{loginUrl}} becomes the linkHtml block (own <p>).
 */
export function renderBodyHtml(
  subject: string,
  bodyTemplate: string,
  vars: Record<string, string>,
  templateKey: EmailTemplateKey,
): string {
  const linkLabels = { ...LINK_VAR_LABELS, ...(LINK_LABEL_BY_KEY[templateKey] ?? {}) }
  const paragraphs = bodyTemplate.split(/\n\n+/)
  const htmlParagraphs: string[] = []

  for (const para of paragraphs) {
    const trimmed = para.trim()
    if (!trimmed) continue

    const lines = trimmed.split('\n')
    let buffer: string[] = []

    const flushBuffer = () => {
      if (buffer.length === 0) return
      const joined = buffer.join('<br/>')
      htmlParagraphs.push(joined)
      buffer = []
    }

    for (const line of lines) {
      const lineTrim = line.trim()

      // Drop the instructional line for report.share HTML (legacy layout)
      if (templateKey === 'report.share' && lineTrim === 'Open it with this link:') {
        flushBuffer()
        continue
      }

      // Special-case report title paragraph for &ldquo; quotes
      if (
        templateKey === 'report.share' &&
        /\{\{\s*senderName\s*\}\} shared the report "\{\{\s*reportTitle\s*\}\}" with you\./.test(
          lineTrim,
        )
      ) {
        flushBuffer()
        const sender = escapeHtml(vars.senderName ?? '')
        const title = escapeHtml(vars.reportTitle ?? '')
        htmlParagraphs.push(`${sender} shared the report &ldquo;${title}&rdquo; with you.`)
        continue
      }

      const onlyToken = lineTrim.match(/^\{\{\s*(link|loginUrl)\s*\}\}$/)
      if (onlyToken) {
        flushBuffer()
        const varName = onlyToken[1]!
        const url = vars[varName]
        if (url) {
          htmlParagraphs.push(linkHtml(url, linkLabels[varName] ?? 'Open link'))
        }
        continue
      }

      buffer.push(interpolateInlineHtml(line, vars, templateKey))
    }
    flushBuffer()
  }

  return wrapHtml(subject, htmlParagraphs)
}

export function renderFromTemplates(
  templateKey: EmailTemplateKey,
  subjectTemplate: string,
  bodyTemplate: string,
  vars: Record<string, string>,
): RenderedEmail {
  const subject = interpolateText(subjectTemplate, vars)
  const bodyText = interpolateText(bodyTemplate, vars)
  const bodyHtml = renderBodyHtml(subject, bodyTemplate, vars, templateKey)
  return { subject, bodyText, bodyHtml }
}

/**
 * Render the default templates without checking DB overrides.
 */
export function renderDefaultEmailTemplate<K extends EmailTemplateKey>(
  templateKey: K,
  payload: EmailTemplatePayloadByKey[K],
): RenderedEmail {
  const spec = EMAIL_TEMPLATE_DEFAULTS[templateKey]
  const vars = buildTemplateVars(templateKey, payload)
  return renderFromTemplates(templateKey, spec.defaultSubject, spec.defaultBody, vars)
}

/**
 * The subject and body templates to send for an org's override, falling back to the default for
 * a part that isn't safe to send: a body missing a required variable, a body whose `{{link}}`
 * isn't on a line of its own, or a subject with `{{link}}` (BUG-286; overrides saved before the
 * line rule). Warns with the template key only, never an address or a link. Pure.
 */
export function overrideTemplatesToSend(
  templateKey: EmailTemplateKey,
  override: { customSubject: string | null; customBody: string | null },
): { subjectTemplate: string; bodyTemplate: string } {
  const spec = EMAIL_TEMPLATE_DEFAULTS[templateKey]
  const required = requiredVariablesFor(templateKey)
  let subjectTemplate = override.customSubject?.trim() ? override.customSubject : spec.defaultSubject
  let bodyTemplate = override.customBody?.trim() ? override.customBody : spec.defaultBody

  // Never send invite/reset/share (etc.) without a required variable — fall back to default body.
  if (override.customBody?.trim()) {
    const missing = required.filter((name) => !templateHasVariable(override.customBody!, name))
    if (missing.length > 0) {
      console.warn(
        `[email-templates] override for ${templateKey} missing required {{${missing.join('}}, {{')}}}; falling back to default body`,
      )
      bodyTemplate = spec.defaultBody
    } else if (!linkOnlyOnOwnLines(override.customBody)) {
      console.warn(`[email-templates] override for ${templateKey} has {{link}} inside other text; falling back to default body`)
      bodyTemplate = spec.defaultBody
    }
  }
  if (override.customSubject?.trim() && templateHasVariable(override.customSubject, 'link')) {
    console.warn(`[email-templates] override subject for ${templateKey} includes {{link}}; falling back to default subject`)
    subjectTemplate = spec.defaultSubject
  }
  return { subjectTemplate, bodyTemplate }
}

/**
 * Render an email template, checking for DB overrides first.
 */
export async function renderEmailTemplate<K extends EmailTemplateKey>(
  templateKey: K,
  payload: EmailTemplatePayloadByKey[K],
  orgId?: string,
): Promise<RenderedEmail> {
  const defaultRendered = renderDefaultEmailTemplate(templateKey, payload)
  const vars = buildTemplateVars(templateKey, payload)

  if (!orgId) {
    return defaultRendered
  }

  try {
    const { loadEmailTemplateOverride } = await import('./EmailTemplateOverridesService')
    const override = await loadEmailTemplateOverride(orgId, templateKey)

    if (!override) {
      return defaultRendered
    }

    const { subjectTemplate, bodyTemplate } = overrideTemplatesToSend(templateKey, override)
    return renderFromTemplates(templateKey, subjectTemplate, bodyTemplate, vars)
  } catch (err) {
    console.warn(`Failed to load email template override for ${templateKey}:`, err)
  }

  return defaultRendered
}

/**
 * BUG-270: the notice sent to a user's old address when their sign-in email changes: by an
 * administrator, or by the user from My Account (WI-139, `bySelf`: "by you"). Built-in text, not one
 * of `EMAIL_TEMPLATE_KEYS`: making it overridable would widen the overrides table's enum, which needs
 * a migration. Queued as `auth.email_changed`.
 */
export function renderEmailChangedNotice(input: {
  name: string
  oldEmail: string
  newEmail: string
  actorName: string
  changedAt: Date
  bySelf?: boolean
}): RenderedEmail {
  const subject = 'Your Testlane sign-in email was changed'
  const when = formatWhen(input.changedAt)
  const by = input.bySelf ? 'you' : input.actorName
  const bodyText = [
    `Hello ${input.name},`,
    '',
    `Your Testlane sign-in email was changed from ${input.oldEmail} to ${input.newEmail} by ${by} at ${when}.`,
    "If you didn't expect this, contact your Testlane administrator straight away.",
  ].join('\n')
  const bodyHtml = wrapHtml(subject, [
    `Hello ${escapeHtml(input.name)},`,
    `Your Testlane sign-in email was changed from <strong>${escapeHtml(input.oldEmail)}</strong> to <strong>${escapeHtml(input.newEmail)}</strong> by ${escapeHtml(by)} at ${escapeHtml(when)}.`,
    "If you didn&#39;t expect this, contact your Testlane administrator straight away.",
  ])
  return { subject, bodyText, bodyHtml }
}

/**
 * WI-139: the link to confirm a user's own sign-in email change, sent to the new address. Built-in
 * text like the notice above. Queued as `auth.email_change_confirm`.
 */
export function renderEmailChangeConfirmation(input: {
  name: string
  newEmail: string
  link: string
  expiresInHours: number
}): RenderedEmail {
  const subject = 'Confirm your new Testlane sign-in email'
  const bodyText = [
    `Hello ${input.name},`,
    '',
    `You asked to make ${input.newEmail} your Testlane sign-in email. Open this link to confirm it:`,
    input.link,
    '',
    `The link works once, for ${input.expiresInHours} hours. After you confirm, you sign in again everywhere with this address.`,
    "If you didn't ask for this, ignore this email.",
  ].join('\n')
  const bodyHtml = wrapHtml(subject, [
    `Hello ${escapeHtml(input.name)},`,
    `You asked to make <strong>${escapeHtml(input.newEmail)}</strong> your Testlane sign-in email. Open this link to confirm it:`,
    linkHtml(input.link, 'Confirm new email'),
    `The link works once, for ${input.expiresInHours} hours. After you confirm, you sign in again everywhere with this address.`,
    "If you didn&#39;t ask for this, ignore this email.",
  ])
  return { subject, bodyText, bodyHtml }
}

/**
 * WI-139: told to the current address when a change to another is asked for, so its owner hears at
 * once. Built-in text. Queued as `auth.email_change_requested`.
 */
export function renderEmailChangeRequestedNotice(input: {
  name: string
  newEmail: string
  expiresInHours: number
}): RenderedEmail {
  const subject = 'A change to your Testlane sign-in email was requested'
  const bodyText = [
    `Hello ${input.name},`,
    '',
    `Someone asked to change your Testlane sign-in email to ${input.newEmail}. Nothing changes unless the link sent to that address is opened within ${input.expiresInHours} hours.`,
    "If this wasn't you, change your password.",
  ].join('\n')
  const bodyHtml = wrapHtml(subject, [
    `Hello ${escapeHtml(input.name)},`,
    `Someone asked to change your Testlane sign-in email to <strong>${escapeHtml(input.newEmail)}</strong>. Nothing changes unless the link sent to that address is opened within ${input.expiresInHours} hours.`,
    "If this wasn&#39;t you, change your password.",
  ])
  return { subject, bodyText, bodyHtml }
}

// ---------------------------------------------------------------------------
// N-WI-22 (support tickets in Testlane): built-in support emails. Not in EMAIL_TEMPLATE_KEYS, so not overridable per
// org yet: `email_template_overrides.template_key` is an enum of the keys above and widening it needs a migration
// (Noel, 2026-11-25: keep them built in for now). Queued as `support.received`, `support.update` and
// `support.reporter_replied` (src/support/notify.ts). Never an internal note, an RCA draft or the reporter's context;
// a reporter's email never names an organisation.
// ---------------------------------------------------------------------------

/** A reply quoted in a support email is cut to this many characters. */
export const SUPPORT_EMAIL_BODY_MAX = 2000

export type SupportEmailChange = 'reply' | 'waiting' | 'resolved' | 'auto_closed' | 'rca'
export type SupportReporterAction = 'reply' | 'reopened' | 'confirmed' | 'cancelled'

export type SupportEmailInput =
  | {
      key: 'support.received'
      /** `reporter`: "we received it"; `staff`: "new ticket" to every support user. */
      audience: 'reporter' | 'staff'
      name: string
      ref: string
      summary: string
      link: string
      /** Staff only: the ticket's organisation and who reported it. */
      orgName?: string | null
      reporterName?: string
    }
  | {
      key: 'support.update'
      change: SupportEmailChange
      name: string
      ref: string
      summary: string
      link: string
      /** The public reply or the approved RCA (change `reply` or `rca`). */
      body?: string | null
    }
  | {
      key: 'support.reporter_replied'
      action: SupportReporterAction
      name: string
      ref: string
      summary: string
      link: string
      reporterName: string
      orgName?: string | null
      /** The reporter's reply (action `reply`, or a reopen with a reply). */
      body?: string | null
    }

/** A quoted body, cut at SUPPORT_EMAIL_BODY_MAX with a pointer to the rest. */
export function supportEmailExcerpt(body: string | null | undefined): string | null {
  const text = body?.trim()
  if (!text) return null
  if (text.length <= SUPPORT_EMAIL_BODY_MAX) return text
  return `${text.slice(0, SUPPORT_EMAIL_BODY_MAX).trimEnd()}…\n(read the rest in Testlane)`
}

const UPDATE_LINES: Record<SupportEmailChange, { subject: string; line: string }> = {
  reply: { subject: 'New reply on {ref}', line: 'Support replied to your ticket.' },
  waiting: { subject: '{ref} is waiting for you', line: 'Support needs something from you before they can go on. Reply in Testlane.' },
  resolved: {
    subject: '{ref} is resolved',
    line: 'Support marked your ticket resolved. Confirm the fix, or reopen it if the problem is still there. It closes by itself after 7 days.',
  },
  auto_closed: { subject: '{ref} is closed', line: 'Your ticket closed by itself 7 days after it was resolved. Open a new ticket if you need more help.' },
  rca: { subject: 'Root cause for {ref}', line: 'Support published the root cause analysis for your ticket.' },
}

const REPORTER_ACTION_LINES: Record<SupportReporterAction, string> = {
  reply: 'replied',
  reopened: 'reopened the ticket',
  confirmed: 'confirmed the fix and closed the ticket',
  cancelled: 'cancelled the ticket',
}

function supportEmail(subject: string, lines: string[], quote: string | null, link: string, linkLabel: string): RenderedEmail {
  // A summary can hold a line break; a subject never may (enqueueEmail refuses CR/LF in headers).
  subject = subject.replace(/[\r\n]+/g, ' ')
  const text = [...lines, ...(quote ? ['', quote] : []), '', `${linkLabel}:`, link].join('\n')
  const html = wrapHtml(subject, [
    ...lines.filter(Boolean).map((l) => escapeHtml(l)),
    ...(quote
      ? [`<span style="display:block;padding:8px 12px;border-left:3px solid #d0d4da;color:#333;">${escapeHtml(quote).replace(/\n/g, '<br/>')}</span>`]
      : []),
    linkHtml(link, linkLabel),
  ])
  return { subject, bodyText: text, bodyHtml: html }
}

/** Renders one built-in support email. */
export function renderSupportEmail(input: SupportEmailInput): RenderedEmail {
  const head = (ref: string, summary: string) => `${ref}: ${summary}`
  switch (input.key) {
    case 'support.received': {
      if (input.audience === 'staff') {
        const subject = `New ticket ${input.ref}: ${input.summary}`
        const from = [input.reporterName, input.orgName].filter(Boolean).join(', ')
        return supportEmail(
          subject,
          [`Hello ${input.name},`, '', `A new support ticket arrived${from ? ` from ${from}` : ''}.`, head(input.ref, input.summary)],
          null,
          input.link,
          'Open the ticket',
        )
      }
      const subject = `We received your ticket ${input.ref}`
      return supportEmail(
        subject,
        [`Hello ${input.name},`, '', 'Thanks: support has your ticket and will reply in Testlane.', head(input.ref, input.summary)],
        null,
        input.link,
        'Follow your ticket',
      )
    }
    case 'support.update': {
      const spec = UPDATE_LINES[input.change]
      const subject = spec.subject.replace('{ref}', input.ref)
      const quote = input.change === 'reply' || input.change === 'rca' ? supportEmailExcerpt(input.body) : null
      return supportEmail(subject, [`Hello ${input.name},`, '', spec.line, head(input.ref, input.summary)], quote, input.link, 'Open your ticket')
    }
    case 'support.reporter_replied': {
      const subject = `${input.reporterName} ${REPORTER_ACTION_LINES[input.action]}: ${input.ref}`
      const from = input.orgName ? ` (${input.orgName})` : ''
      return supportEmail(
        subject,
        [`Hello ${input.name},`, '', `${input.reporterName}${from} ${REPORTER_ACTION_LINES[input.action]}.`, head(input.ref, input.summary)],
        supportEmailExcerpt(input.body),
        input.link,
        'Open the ticket',
      )
    }
  }
}
