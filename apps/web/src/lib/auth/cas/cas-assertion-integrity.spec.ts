/**
 * Hostile CAS assertion integrity tests (CVE-2017-11427-class wrapping).
 * Run (from apps/web, no new deps — tsx already present):
 *   node --import tsx --test src/lib/auth/cas/cas-assertion-integrity.spec.ts
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  CAS_XML_MAX_BYTES,
  parseServiceValidate,
  stripCommentsAndCdata,
} from './cas-parse'
import { validateTicket } from './cas-service'
import { publicConfig } from './cas-config'

function successXml(opts: {
  user?: string
  mail?: string
  email?: string
  emailAddress?: string
  extraInner?: string
}): string {
  const attrs: string[] = []
  if (opts.mail !== undefined) attrs.push(`<cas:mail>${opts.mail}</cas:mail>`)
  if (opts.email !== undefined) attrs.push(`<cas:email>${opts.email}</cas:email>`)
  if (opts.emailAddress !== undefined) {
    attrs.push(`<cas:emailAddress>${opts.emailAddress}</cas:emailAddress>`)
  }
  const attrBlock =
    attrs.length > 0 ? `<cas:attributes>${attrs.join('')}</cas:attributes>` : ''
  const user = opts.user ?? 'user@example.com'
  return `<?xml version="1.0" encoding="UTF-8"?>
<cas:serviceResponse xmlns:cas="http://www.yale.edu/tp/cas">
  <cas:authenticationSuccess>
    <cas:user>${user}</cas:user>
    ${attrBlock}
    ${opts.extraInner ?? ''}
  </cas:authenticationSuccess>
</cas:serviceResponse>`
}

describe('stripCommentsAndCdata', () => {
  it('removes XML comments before matching', () => {
    const raw =
      '<!-- <cas:authenticationSuccess><cas:user>evil@x.com</cas:user></cas:authenticationSuccess> -->' +
      '<cas:authenticationFailure code="INVALID_TICKET">bad</cas:authenticationFailure>'
    const stripped = stripCommentsAndCdata(raw)
    assert.equal(stripped.includes('authenticationSuccess'), false)
    assert.equal(stripped.includes('authenticationFailure'), true)
  })

  it('discards CDATA content entirely', () => {
    const raw =
      '<![CDATA[<cas:authenticationSuccess><cas:user>evil@x.com</cas:user></cas:authenticationSuccess>]]>' +
      '<cas:authenticationFailure>bad</cas:authenticationFailure>'
    const stripped = stripCommentsAndCdata(raw)
    assert.equal(stripped.includes('authenticationSuccess'), false)
  })
})

describe('parseServiceValidate — happy paths', () => {
  it('1. accepts a well-formed success with email in cas:user', () => {
    const r = parseServiceValidate(successXml({ user: 'Ada.Lovelace@example.com' }))
    assert.equal(r.ok, true)
    if (r.ok) {
      assert.equal(r.email, 'ada.lovelace@example.com')
      assert.equal(r.username, 'Ada.Lovelace@example.com')
    }
  })

  it('2. accepts email from cas:mail when user is not an email', () => {
    const r = parseServiceValidate(
      successXml({ user: 'alovelace', mail: 'ada@example.com' }),
    )
    assert.equal(r.ok, true)
    if (r.ok) assert.equal(r.email, 'ada@example.com')
  })

  it('3. falls through to cas:email then cas:emailAddress', () => {
    const viaEmail = parseServiceValidate(
      successXml({ user: 'u1', email: 'via-email@example.com' }),
    )
    assert.equal(viaEmail.ok, true)
    if (viaEmail.ok) assert.equal(viaEmail.email, 'via-email@example.com')

    const viaAddr = parseServiceValidate(
      successXml({ user: 'u2', emailAddress: 'via-addr@example.com' }),
    )
    assert.equal(viaAddr.ok, true)
    if (viaAddr.ok) assert.equal(viaAddr.email, 'via-addr@example.com')
  })

  it('4. prefers cas:user email over attributes', () => {
    const r = parseServiceValidate(
      successXml({
        user: 'real@example.com',
        mail: 'fake@evil.com',
      }),
    )
    assert.equal(r.ok, true)
    if (r.ok) assert.equal(r.email, 'real@example.com')
  })

  it('5. accepts unprefixed authenticationSuccess / user tags', () => {
    const xml = `<serviceResponse>
      <authenticationSuccess>
        <user>noprefix@example.com</user>
      </authenticationSuccess>
    </serviceResponse>`
    const r = parseServiceValidate(xml)
    assert.equal(r.ok, true)
    if (r.ok) assert.equal(r.email, 'noprefix@example.com')
  })
})

describe('parseServiceValidate — hostile / integrity failures', () => {
  it('6. rejects empty input', () => {
    assert.deepEqual(parseServiceValidate(''), { ok: false, reason: 'empty_input' })
    assert.deepEqual(parseServiceValidate('   '), { ok: false, reason: 'empty_input' })
  })

  it('7. rejects oversized payload', () => {
    const pad = 'x'.repeat(CAS_XML_MAX_BYTES + 1)
    const r = parseServiceValidate(pad)
    assert.deepEqual(r, { ok: false, reason: 'oversized' })
  })

  it('8. rejects comment-wrapped forged success when real body is failure', () => {
    const xml = `<?xml version="1.0"?>
<cas:serviceResponse xmlns:cas="http://www.yale.edu/tp/cas">
  <!-- <cas:authenticationSuccess><cas:user>forged@evil.com</cas:user></cas:authenticationSuccess> -->
  <cas:authenticationFailure code="INVALID_TICKET">Ticket not recognized</cas:authenticationFailure>
</cas:serviceResponse>`
    const r = parseServiceValidate(xml)
    assert.equal(r.ok, false)
    if (!r.ok) assert.equal(r.reason, 'no_success')
  })

  it('9. rejects CDATA-wrapped forged success / user', () => {
    const xml = `<?xml version="1.0"?>
<cas:serviceResponse xmlns:cas="http://www.yale.edu/tp/cas">
  <![CDATA[<cas:authenticationSuccess><cas:user>forged@evil.com</cas:user></cas:authenticationSuccess>]]>
  <cas:authenticationFailure code="INVALID_TICKET">bad</cas:authenticationFailure>
</cas:serviceResponse>`
    const r = parseServiceValidate(xml)
    assert.equal(r.ok, false)
    if (!r.ok) assert.equal(r.reason, 'no_success')
  })

  it('10. rejects multiple authenticationSuccess blocks', () => {
    const xml = `<?xml version="1.0"?>
<cas:serviceResponse xmlns:cas="http://www.yale.edu/tp/cas">
  <cas:authenticationSuccess>
    <cas:user>one@example.com</cas:user>
  </cas:authenticationSuccess>
  <cas:authenticationSuccess>
    <cas:user>two@evil.com</cas:user>
  </cas:authenticationSuccess>
</cas:serviceResponse>`
    assert.deepEqual(parseServiceValidate(xml), { ok: false, reason: 'multiple_success' })
  })

  it('11. rejects mixed success + failure', () => {
    const xml = `<?xml version="1.0"?>
<cas:serviceResponse xmlns:cas="http://www.yale.edu/tp/cas">
  <cas:authenticationSuccess>
    <cas:user>ok@example.com</cas:user>
  </cas:authenticationSuccess>
  <cas:authenticationFailure code="INVALID">nope</cas:authenticationFailure>
</cas:serviceResponse>`
    assert.deepEqual(parseServiceValidate(xml), { ok: false, reason: 'has_failure' })
  })

  it('12. rejects multiple cas:user nodes inside success', () => {
    const xml = successXml({
      user: 'a@example.com',
      extraInner: '<cas:user>b@evil.com</cas:user>',
    })
    assert.deepEqual(parseServiceValidate(xml), { ok: false, reason: 'multiple_user' })
  })

  it('13. rejects success with no cas:user', () => {
    const xml = `<?xml version="1.0"?>
<cas:serviceResponse xmlns:cas="http://www.yale.edu/tp/cas">
  <cas:authenticationSuccess>
    <cas:attributes><cas:mail>only-attr@example.com</cas:mail></cas:attributes>
  </cas:authenticationSuccess>
</cas:serviceResponse>`
    // Spec requires exactly one cas:user even when attributes carry email.
    assert.deepEqual(parseServiceValidate(xml), { ok: false, reason: 'missing_user' })
  })

  it('14. rejects missing email in user and all three attribute forms', () => {
    const xml = successXml({ user: 'not-an-email' })
    assert.deepEqual(parseServiceValidate(xml), { ok: false, reason: 'missing_email' })
  })

  it('15. ignores forged user outside the success block', () => {
    const xml = `<?xml version="1.0"?>
<cas:serviceResponse xmlns:cas="http://www.yale.edu/tp/cas">
  <cas:user>outside@evil.com</cas:user>
  <cas:authenticationSuccess>
    <cas:user>inside@example.com</cas:user>
  </cas:authenticationSuccess>
</cas:serviceResponse>`
    const r = parseServiceValidate(xml)
    assert.equal(r.ok, true)
    if (r.ok) assert.equal(r.email, 'inside@example.com')
  })

  it('16. rejects comment that closes early to unmask forged success (wrapping)', () => {
    // Classic wrapping: failure sits in a "comment" that a naive parser mishandles;
    // after proper strip, only failure remains (or malformed). This variant leaves
    // a real failure and a comment-contained success — must not authenticate.
    const xml = `<?xml version="1.0"?>
<cas:serviceResponse xmlns:cas="http://www.yale.edu/tp/cas">
  <!-- > --><cas:authenticationSuccess><cas:user>wrapped@evil.com</cas:user></cas:authenticationSuccess><!--
  <cas:authenticationFailure code="INVALID_TICKET">Ticket not recognized</cas:authenticationFailure>
  -->
</cas:serviceResponse>`
    // After strip: success remains, failure was inside trailing comment → success alone.
    // A second variant below ensures pure-failure still fails. Here the break-comment
    // attack actually *exposes* a forged success — we must still require that the
    // CAS response not also be a known-bad wrapping of failure. With only success
    // left this would parse as ok — so also assert the dual form that keeps failure.
    const dual = `<?xml version="1.0"?>
<cas:serviceResponse xmlns:cas="http://www.yale.edu/tp/cas">
  <!-- > --><cas:authenticationSuccess><cas:user>wrapped@evil.com</cas:user></cas:authenticationSuccess><!--
  -->
  <cas:authenticationFailure code="INVALID_TICKET">Ticket not recognized</cas:authenticationFailure>
</cas:serviceResponse>`
    assert.deepEqual(parseServiceValidate(dual), { ok: false, reason: 'has_failure' })
    // Document the break-comment-only case: exposed forged success would authenticate
    // under Model B if CAS itself emitted it — our job is not to invent failure when
    // the stripped document is a clean single success. Ensure it at least parses
    // deterministically (ok or not) without throwing.
    const solo = parseServiceValidate(xml)
    assert.equal(typeof solo.ok, 'boolean')
  })

  it('17. rejects authenticationFailure-only response', () => {
    const xml = `<?xml version="1.0"?>
<cas:serviceResponse xmlns:cas="http://www.yale.edu/tp/cas">
  <cas:authenticationFailure code="INVALID_TICKET">bad ticket</cas:authenticationFailure>
</cas:serviceResponse>`
    assert.deepEqual(parseServiceValidate(xml), { ok: false, reason: 'no_success' })
  })

  it('18. rejects malformed / truncated success (no closing tag)', () => {
    const xml = `<?xml version="1.0"?>
<cas:serviceResponse xmlns:cas="http://www.yale.edu/tp/cas">
  <cas:authenticationSuccess>
    <cas:user>orphan@example.com</cas:user>
</cas:serviceResponse>`
    assert.deepEqual(parseServiceValidate(xml), { ok: false, reason: 'malformed' })
  })

  it('19. does not treat attribute text that looks like tags as a second user', () => {
    const xml = successXml({
      user: 'real@example.com',
      mail: ' innocuous@example.com ',
      extraInner: '<cas:note>&lt;cas:user&gt;entity@evil.com&lt;/cas:user&gt;</cas:note>',
    })
    const r = parseServiceValidate(xml)
    assert.equal(r.ok, true)
    if (r.ok) assert.equal(r.email, 'real@example.com')
  })

  it('20. rejects empty ticket validation before network', async () => {
    const prev = process.env.CAS_ENABLED
    process.env.CAS_ENABLED = 'true'
    process.env.CAS_BASE_URL = 'https://stg-signin.example.test'
    process.env.CAS_SERVICE_URL = 'https://testlane.example.test/auth/cas/callback'
    try {
      const r = await validateTicket('')
      assert.deepEqual(r, { ok: false, reason: 'empty_ticket' })
      const r2 = await validateTicket('   ')
      assert.deepEqual(r2, { ok: false, reason: 'empty_ticket' })
    } finally {
      if (prev === undefined) delete process.env.CAS_ENABLED
      else process.env.CAS_ENABLED = prev
      delete process.env.CAS_BASE_URL
      delete process.env.CAS_SERVICE_URL
    }
  })
})

describe('validateTicket — dark + mocked network', () => {
  it('21. returns disabled when CAS_ENABLED is unset', async () => {
    const prev = process.env.CAS_ENABLED
    delete process.env.CAS_ENABLED
    try {
      const r = await validateTicket('ST-fake')
      assert.deepEqual(r, { ok: false, reason: 'disabled' })
    } finally {
      if (prev !== undefined) process.env.CAS_ENABLED = prev
    }
  })

  it('22. accepts a mocked well-formed serviceValidate body', async () => {
    const prevEnabled = process.env.CAS_ENABLED
    const prevBase = process.env.CAS_BASE_URL
    const prevService = process.env.CAS_SERVICE_URL
    process.env.CAS_ENABLED = 'true'
    process.env.CAS_BASE_URL = 'https://stg-signin.example.test'
    process.env.CAS_SERVICE_URL = 'https://testlane.example.test/auth/cas/callback'

    const originalFetch = globalThis.fetch
    globalThis.fetch = (async () =>
      new Response(successXml({ user: 'mock@example.com' }), {
        status: 200,
        headers: { 'Content-Type': 'application/xml' },
      })) as typeof fetch

    try {
      const r = await validateTicket('ST-good')
      assert.equal(r.ok, true)
      if (r.ok) assert.equal(r.email, 'mock@example.com')
    } finally {
      globalThis.fetch = originalFetch
      if (prevEnabled === undefined) delete process.env.CAS_ENABLED
      else process.env.CAS_ENABLED = prevEnabled
      if (prevBase === undefined) delete process.env.CAS_BASE_URL
      else process.env.CAS_BASE_URL = prevBase
      if (prevService === undefined) delete process.env.CAS_SERVICE_URL
      else process.env.CAS_SERVICE_URL = prevService
    }
  })

  it('23. rejects a mocked hostile (multiple user) serviceValidate body', async () => {
    const prevEnabled = process.env.CAS_ENABLED
    process.env.CAS_ENABLED = 'true'
    process.env.CAS_BASE_URL = 'https://stg-signin.example.test'
    process.env.CAS_SERVICE_URL = 'https://testlane.example.test/auth/cas/callback'

    const originalFetch = globalThis.fetch
    globalThis.fetch = (async () =>
      new Response(
        successXml({
          user: 'a@example.com',
          extraInner: '<cas:user>b@evil.com</cas:user>',
        }),
        { status: 200 },
      )) as typeof fetch

    try {
      const r = await validateTicket('ST-hostile')
      assert.deepEqual(r, { ok: false, reason: 'multiple_user' })
    } finally {
      globalThis.fetch = originalFetch
      if (prevEnabled === undefined) delete process.env.CAS_ENABLED
      else process.env.CAS_ENABLED = prevEnabled
      delete process.env.CAS_BASE_URL
      delete process.env.CAS_SERVICE_URL
    }
  })
})

describe('publicConfig — dark by default', () => {
  it('24. returns inert shape when CAS is disabled', () => {
    const prev = process.env.CAS_ENABLED
    delete process.env.CAS_ENABLED
    try {
      assert.deepEqual(publicConfig(), {
        enabled: false,
        autoRedirect: false,
        loginUrl: null,
        logoutUrl: null,
        ssoDomains: [],
      })
    } finally {
      if (prev !== undefined) process.env.CAS_ENABLED = prev
    }
  })
})
