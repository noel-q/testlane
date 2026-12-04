/**
 * EmailTemplateOverridesService validation helpers are exercised via the
 * same module as production (validate runs inside update). This file covers
 * the pure validation surface through updateFake by importing helpers that
 * are exported from email-templates + re-testing messages via a thin local
 * replica of the validate rules (DB-free).
 *
 * Run: node --import tsx --test services/email-template-overrides-validation.spec.ts
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  allowedVariablesFor,
  extractTemplateVariables,
  getEmailTemplateDefault,
  linkOnlyOnOwnLines,
  requiredVariablesFor,
  templateHasVariable,
  type EmailTemplateKey,
} from './email-templates'

/** Mirror of service validateTemplateFields without DB — keeps unit tests offline. */
function validateOffline(
  templateKey: EmailTemplateKey,
  customSubject: string | null,
  customBody: string | null,
): { customSubject: string | null; customBody: string | null } {
  const spec = getEmailTemplateDefault(templateKey)
  const allowed = new Set(allowedVariablesFor(templateKey))
  let subject = customSubject?.trim() || null
  let body = customBody?.trim() || null

  for (const field of [
    { label: 'Subject', value: subject },
    { label: 'Body', value: body },
  ]) {
    if (!field.value) continue
    const used = extractTemplateVariables(field.value)
    const unknown = used.filter((n) => !allowed.has(n))
    if (unknown.length > 0) {
      throw new Error(
        `${field.label} has unknown variables ${unknown.map((n) => `{{${n}}}`).join(', ')}`,
      )
    }
  }

  if (allowed.has('link')) {
    if (subject && templateHasVariable(subject, 'link')) throw new Error("The subject can't include {{link}}.")
    if (body && !linkOnlyOnOwnLines(body)) {
      throw new Error("{{link}} must be on a line of its own: it becomes the button, and can't be part of other text.")
    }
  }

  if (body) {
    for (const req of requiredVariablesFor(templateKey)) {
      if (!templateHasVariable(body, req)) {
        throw new Error(`Body must include {{${req}}}`)
      }
    }
  }

  if (subject !== null && subject === spec.defaultSubject.trim()) subject = null
  if (body !== null && body === spec.defaultBody.trim()) body = null
  return { customSubject: subject, customBody: body }
}

describe('save validation', () => {
  it('rejects a body missing a required variable', () => {
    assert.throws(
      () => validateOffline('auth.password_reset', null, 'Hello {{name}}, no link'),
      /Body must include \{\{link\}\}/,
    )
  })

  it('rejects unknown variables', () => {
    assert.throws(
      () =>
        validateOffline(
          'auth.password_reset',
          null,
          'Hello {{name}}\n{{link}}\n{{notAThing}}',
        ),
      /unknown variable/,
    )
  })

  it('storing an unchanged default yields null fields', () => {
    const spec = getEmailTemplateDefault('auth.password_reset')
    const out = validateOffline('auth.password_reset', spec.defaultSubject, spec.defaultBody)
    assert.equal(out.customSubject, null)
    assert.equal(out.customBody, null)
  })

  it('accepts a body with required {{link}}', () => {
    const out = validateOffline(
      'auth.password_reset',
      'Custom subject {{name}}',
      'Hi {{name}}\n{{link}}',
    )
    assert.equal(out.customSubject, 'Custom subject {{name}}')
    assert.equal(out.customBody, 'Hi {{name}}\n{{link}}')
  })
})

describe('{{link}} on a line of its own (BUG-286)', () => {
  const LINK_KEYS: EmailTemplateKey[] = ['auth.invite', 'auth.password_reset', 'report.share']

  it('holds for every default body, a lone spaced token, and a body with no link', () => {
    for (const key of LINK_KEYS) assert.equal(linkOnlyOnOwnLines(getEmailTemplateDefault(key).defaultBody), true, key)
    assert.equal(linkOnlyOnOwnLines('Hi\n  {{ link }}  \nBye'), true)
    assert.equal(linkOnlyOnOwnLines('Hello {{name}}, no link'), true)
  })

  it('fails for a link inside other text, on every occurrence', () => {
    assert.equal(linkOnlyOnOwnLines('Go to {{link}} now'), false)
    assert.equal(linkOnlyOnOwnLines('https://a.example/r?u={{link}}'), false)
    assert.equal(linkOnlyOnOwnLines('{{link}}\nor https://a.example/r?u={{ link }}'), false)
  })

  it('refuses a wrapped link in the body and any link in the subject, for each link template', () => {
    for (const key of LINK_KEYS) {
      assert.throws(() => validateOffline(key, null, 'Hi\nhttps://a.example/r?u={{link}}'), /must be on a line of its own/, key)
      assert.throws(() => validateOffline(key, 'Reset {{link}}', 'Hi\n{{link}}'), /The subject can't include \{\{link\}\}/, key)
    }
  })

  it('leaves {{loginUrl}} mid-line alone (auth.invite-sso)', () => {
    const out = validateOffline('auth.invite-sso', null, 'Sign in at {{loginUrl}} today')
    assert.equal(out.customBody, 'Sign in at {{loginUrl}} today')
  })
})
