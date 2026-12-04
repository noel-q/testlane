/**
 * The display names of the transactional mail templates (BUG-576): one copy for the Admin › Email page's
 * template list and the Audit Trail's label for an `email_template_override` row. Pure: the web app
 * imports it as `@testlane/db/mail/template-labels`.
 */

import type { EmailTemplateKey } from '../../services/email-templates'

export const EMAIL_TEMPLATE_LABELS: Record<EmailTemplateKey, string> = {
  'auth.invite': 'User invitation (password)',
  'auth.invite-sso': 'User invitation (SSO)',
  'auth.password_reset': 'Password reset',
  'auth.password_changed': 'Password changed confirmation',
  'auth.password_expiry_warning': 'Password expiry warning',
  'auth.account_disabled': 'Account disabled',
  'report.share': 'Report share',
}
