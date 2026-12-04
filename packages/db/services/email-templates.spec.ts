/**
 * email-templates.spec.ts — BUG-122 renderer parity + override behaviour.
 * Run from packages/db:
 *   node --import tsx --test services/email-templates.spec.ts
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { describe, it } from 'node:test'
import {
  EMAIL_TEMPLATE_KEYS,
  buildTemplateVars,
  extractTemplateVariables,
  getEmailTemplateDefault,
  interpolateText,
  linkOnlyOnOwnLines,
  overrideTemplatesToSend,
  renderBodyHtml,
  renderDefaultEmailTemplate,
  renderFromTemplates,
  requiredVariablesFor,
  templateHasVariable,
  type EmailTemplateKey,
  type EmailTemplatePayloadByKey,
} from './email-templates'

/** Frozen sample payloads — bodyText snapshots match pre-refactor hardcoded output. */
const SAMPLES: { [K in EmailTemplateKey]: EmailTemplatePayloadByKey[K] } = {
  'auth.invite': {
    name: 'Ada Lovelace',
    link: 'https://testlane.example/invite/abc',
    expiresInDays: 7,
  },
  'auth.invite-sso': {
    name: 'Ada Lovelace',
    loginUrl: 'https://testlane.example/login',
  },
  'auth.password_reset': {
    name: 'Ada Lovelace',
    link: 'https://testlane.example/reset/abc',
    expiresInHours: 2,
  },
  'auth.password_changed': {
    name: 'Ada Lovelace',
    via: 'self_service',
    changedAt: new Date('2026-09-23T12:00:00.000Z'),
  },
  'auth.password_expiry_warning': {
    name: 'Ada Lovelace',
    daysRemaining: 3,
    expiresAt: new Date('2026-09-26T12:00:00.000Z'),
  },
  'auth.account_disabled': {
    name: 'Ada Lovelace',
  },
  'report.share': {
    recipientName: 'Grace',
    senderName: 'Ada',
    reportTitle: 'Weekly QA',
    link: 'https://testlane.example/share/xyz',
    expiresAt: new Date('2026-10-23T12:00:00.000Z'),
  },
}

/** Expected subject + bodyText from the pre-BUG-122 hardcoded renderers. */
const EXPECTED_TEXT: Record<EmailTemplateKey, { subject: string; bodyText: string }> = {
  'auth.invite': {
    subject: 'You are invited to Testlane',
    bodyText: [
      'Hello Ada Lovelace,',
      '',
      'You have been invited to Testlane. Set your password using this link:',
      'https://testlane.example/invite/abc',
      '',
      'This invitation link expires in 7 days and can only be used once.',
      'If you did not expect this email, you can ignore it.',
    ].join('\n'),
  },
  'auth.invite-sso': {
    subject: 'You have been added to Testlane',
    bodyText: [
      'Hello Ada Lovelace,',
      '',
      'You have been added to Testlane. Sign in with Enterprise SSO — there is no password to set.',
      'https://testlane.example/login',
      '',
      'If you did not expect this email, you can ignore it.',
    ].join('\n'),
  },
  'auth.password_reset': {
    subject: 'Reset your Testlane password',
    bodyText: [
      'Hello Ada Lovelace,',
      '',
      'Use this link to choose a new Testlane password:',
      'https://testlane.example/reset/abc',
      '',
      'This link expires in 2 hours and can only be used once.',
      'If you did not request a reset, you can ignore this email.',
    ].join('\n'),
  },
  'auth.password_changed': {
    subject: 'Your Testlane password was changed',
    bodyText: [
      'Hello Ada Lovelace,',
      '',
      'Your Testlane password was changed at Wed, 23 Sep 2026 12:00:00 GMT.',
      'You changed it while signed in.',
      '',
      'If this was not you, contact your administrator immediately.',
    ].join('\n'),
  },
  'auth.password_expiry_warning': {
    subject: 'Your Testlane password expires soon',
    bodyText: [
      'Hello Ada Lovelace,',
      '',
      'Your Testlane password expires in 3 days (on Sat, 26 Sep 2026 12:00:00 GMT).',
      'Sign in and change your password before then to keep access.',
      '',
      'If you no longer need this account, you can ignore this message.',
    ].join('\n'),
  },
  'auth.account_disabled': {
    subject: 'Your Testlane account has been disabled',
    bodyText: [
      'Hello Ada Lovelace,',
      '',
      'Your Testlane account has been disabled.',
      'Contact your administrator if you have questions or believe this was a mistake.',
    ].join('\n'),
  },
  'report.share': {
    subject: 'Ada shared a Testlane report with you',
    bodyText: [
      'Hello Grace,',
      '',
      'Ada shared the report "Weekly QA" with you.',
      'Open it with this link:',
      'https://testlane.example/share/xyz',
      '',
      'This share link expires on Fri, 23 Oct 2026 12:00:00 GMT.',
    ].join('\n'),
  },
}

describe('default template parity (subject + bodyText)', () => {
  for (const key of EMAIL_TEMPLATE_KEYS) {
    it(`${key} matches pre-refactor wording`, () => {
      const rendered = renderDefaultEmailTemplate(key, SAMPLES[key] as never)
      assert.equal(rendered.subject, EXPECTED_TEXT[key].subject)
      assert.equal(rendered.bodyText, EXPECTED_TEXT[key].bodyText)
    })
  }
})

describe('override rendering', () => {
  it('substitutes variables in custom body/subject', () => {
    const key = 'auth.password_reset' as const
    const vars = buildTemplateVars(key, SAMPLES[key])
    const out = renderFromTemplates(
      key,
      'Hi {{name}}',
      'Reset here:\n{{link}}\nThanks {{name}}',
      vars,
    )
    assert.equal(out.subject, 'Hi Ada Lovelace')
    assert.match(out.bodyText, /https:\/\/testlane\.example\/reset\/abc/)
    assert.match(out.bodyText, /Thanks Ada Lovelace/)
  })

  it('HTML-escapes variable values', () => {
    const key = 'auth.account_disabled' as const
    const vars = { name: '<script>alert(1)</script>' }
    const html = renderBodyHtml(
      't',
      'Hello {{name}},',
      vars,
      key,
    )
    assert.ok(!html.includes('<script>'))
    assert.match(html, /&lt;script&gt;/)
  })

  it('{{link}} renders as the link block', () => {
    const key = 'auth.password_reset' as const
    const vars = buildTemplateVars(key, SAMPLES[key])
    const html = renderBodyHtml(EXPECTED_TEXT[key].subject, getEmailTemplateDefault(key).defaultBody, vars, key)
    assert.match(html, /Reset your password/)
    assert.match(html, /href="https:\/\/testlane\.example\/reset\/abc"/)
  })

  it('unknown tokens are left literally', () => {
    assert.equal(interpolateText('Hello {{name}} {{foo}}', { name: 'Ada' }), 'Hello Ada {{foo}}')
  })

  it('detects required variables', () => {
    assert.equal(templateHasVariable('x {{link}} y', 'link'), true)
    assert.equal(templateHasVariable('no link here', 'link'), false)
    assert.deepEqual(requiredVariablesFor('auth.invite'), ['link'])
    assert.deepEqual(extractTemplateVariables('{{name}} and {{link}}'), ['name', 'link'])
  })
})

describe('older overrides that break the {{link}} line rule send the default (BUG-286)', () => {
  const key = 'auth.password_reset' as const
  const spec = getEmailTemplateDefault(key)
  const vars = buildTemplateVars(key, SAMPLES[key])
  const render = (override: { customSubject: string | null; customBody: string | null }) => {
    const { subjectTemplate, bodyTemplate } = overrideTemplatesToSend(key, override)
    return renderFromTemplates(key, subjectTemplate, bodyTemplate, vars)
  }

  it('an inline link in the body renders the default body, in text and HTML', () => {
    const out = render({ customSubject: null, customBody: 'Hello {{name}},\n\nhttps://a.example/r?u={{link}}' })
    const expected = renderFromTemplates(key, spec.defaultSubject, spec.defaultBody, vars)
    assert.equal(out.bodyText, expected.bodyText)
    assert.equal(out.bodyHtml, expected.bodyHtml)
    assert.ok(!out.bodyText.includes('a.example') && !out.bodyHtml.includes('a.example'))
  })

  it('a {{link}} in the subject renders the default subject', () => {
    const out = render({ customSubject: 'Reset {{link}}', customBody: null })
    assert.equal(out.subject, renderFromTemplates(key, spec.defaultSubject, spec.defaultBody, vars).subject)
    assert.ok(!out.subject.includes('testlane.example'))
  })

  it('a reworded body with the link on its own line is sent as written', () => {
    const out = render({ customSubject: 'Your reset, {{name}}', customBody: 'Hi {{name}},\n\n{{link}}\n\nThanks' })
    assert.equal(out.subject, 'Your reset, Ada Lovelace')
    assert.match(out.bodyText, /^Hi Ada Lovelace,/)
    assert.match(out.bodyHtml, /href="https:\/\/testlane\.example\/reset\/abc"/)
  })
})

describe("an override's own text is escaped in HTML (BUG-286 review)", () => {
  const key = 'auth.password_reset' as const
  const vars = buildTemplateVars(key, SAMPLES[key])
  const attack = "Hello {{name}},\n\n<a href='https://x/?u=\n{{link}}\n'>Reset</a>"

  it('renders a literal <a href=\'x as escaped text', () => {
    const out = renderFromTemplates(key, 'Subject', "Hi {{name}}, <a href='x", vars)
    assert.match(out.bodyHtml, /Hi Ada Lovelace, &lt;a href=&#39;x/)
  })

  it('a tag wrapped around the link line passes the line rule but never reaches bodyHtml as a tag', () => {
    assert.equal(linkOnlyOnOwnLines(attack), true)
    const out = renderFromTemplates(key, 'Subject', attack, vars)
    assert.ok(!out.bodyHtml.includes("<a href='"))
    assert.match(out.bodyHtml, /&lt;a href=&#39;https:\/\/x\/\?u=/)
    assert.match(out.bodyHtml, /&#39;&gt;Reset&lt;\/a&gt;/)
    // The link itself only appears as Testlane's own button.
    assert.match(out.bodyHtml, /<a href="https:\/\/testlane\.example\/reset\/abc"/)
  })

  it("the three link templates' defaults render byte-identical to before the fix", () => {
    // sha256 of renderDefaultEmailTemplate(key, SAMPLES[key]).bodyHtml before escaping literal text (re-baselined for the Testlane rename).
    const before: Record<string, string> = {
      'auth.invite': '1309061a13040bfb329e3c86afe0a0f4a07194c922484784a952b63c79744989',
      'auth.password_reset': '5a4c3a5582c17d537fceffb3668d4740c4da6ea9b9e6e62fedc9a85db0def0b2',
      'report.share': '48e4c65edf34033b10a1dab5bc8f1ecb5e957f27f7ba3665260307be0381c6fc',
    }
    for (const k of ['auth.invite', 'auth.password_reset', 'report.share'] as const) {
      const html = renderDefaultEmailTemplate(k, SAMPLES[k] as never).bodyHtml
      assert.equal(createHash('sha256').update(html).digest('hex'), before[k], k)
    }
  })
})

describe('N-WI-22 built-in support emails', async () => {
  const { renderSupportEmail, supportEmailExcerpt, SUPPORT_EMAIL_BODY_MAX, EMAIL_TEMPLATE_KEYS: keys } = await import('./email-templates')
  const base = { name: 'Pat', ref: 'SUP-7', summary: 'Runs page is blank', link: 'https://testlane.test/help?tab=tickets&ticket=SUP-7' }

  it('are not overridable (not in EMAIL_TEMPLATE_KEYS)', () => {
    for (const k of ['support.received', 'support.update', 'support.reporter_replied']) assert.ok(!(keys as string[]).includes(k))
  })

  it('support.received: reporter and staff audiences', () => {
    const r = renderSupportEmail({ key: 'support.received', audience: 'reporter', ...base })
    assert.equal(r.subject, 'We received your ticket SUP-7')
    assert.ok(r.bodyText.includes('SUP-7: Runs page is blank') && r.bodyText.includes(base.link))
    const s = renderSupportEmail({ key: 'support.received', audience: 'staff', ...base, link: 'https://testlane.test/support/tickets/SUP-7', orgName: 'Acme', reporterName: 'Lee' })
    assert.equal(s.subject, 'New ticket SUP-7: Runs page is blank')
    assert.ok(s.bodyText.includes('from Lee, Acme'))
    assert.ok(s.bodyHtml.includes('https://testlane.test/support/tickets/SUP-7'))
  })

  it('support.update: each change has its own line; reply and rca quote the body', () => {
    const subjects: Record<string, string> = {
      reply: 'New reply on SUP-7',
      waiting: 'SUP-7 is waiting for you',
      resolved: 'SUP-7 is resolved',
      auto_closed: 'SUP-7 is closed',
      rca: 'Root cause for SUP-7',
    }
    for (const [change, subject] of Object.entries(subjects)) {
      const r = renderSupportEmail({ key: 'support.update', change: change as never, ...base, body: 'The <b>fix</b>' })
      assert.equal(r.subject, subject)
      const quoted = change === 'reply' || change === 'rca'
      assert.equal(r.bodyText.includes('The <b>fix</b>'), quoted, change)
      assert.ok(!r.bodyHtml.includes('<b>fix</b>'), 'HTML is escaped')
    }
    assert.ok(renderSupportEmail({ key: 'support.update', change: 'resolved', ...base }).bodyText.includes('Confirm the fix, or reopen'))
  })

  it('support.reporter_replied: each action; the reply is quoted', () => {
    for (const action of ['reply', 'reopened', 'confirmed', 'cancelled'] as const) {
      const r = renderSupportEmail({ key: 'support.reporter_replied', action, ...base, reporterName: 'Lee', orgName: 'Acme', body: action === 'reply' ? 'still blank' : null })
      assert.ok(r.subject.startsWith('Lee ') && r.subject.endsWith(': SUP-7'), r.subject)
      assert.equal(r.bodyText.includes('still blank'), action === 'reply')
    }
  })

  it('cuts a long body at 2,000 characters with a pointer, and keeps subjects on one line', () => {
    const long = 'x'.repeat(SUPPORT_EMAIL_BODY_MAX + 50)
    const cut = supportEmailExcerpt(long)!
    assert.ok(cut.startsWith('x'.repeat(SUPPORT_EMAIL_BODY_MAX)) && cut.endsWith('(read the rest in Testlane)'))
    assert.equal(supportEmailExcerpt('short'), 'short')
    assert.equal(supportEmailExcerpt('  '), null)
    const r = renderSupportEmail({ key: 'support.received', audience: 'reporter', ...base, summary: 'two\nlines' })
    assert.ok(!/[\r\n]/.test(r.subject))
  })
})
