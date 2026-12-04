/**
 * Emailed-link host (N-BUG-4): NEXTAUTH_URL only, trimmed, no trailing slash,
 * localhost fallback when unset, one warning per process in production.
 * Run from packages/db:
 *   node --import tsx --test src/app-url.spec.ts
 */

import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { appBaseUrl } from './app-url'

const KEYS = ['NEXTAUTH_URL', 'NEXT_PUBLIC_APP_URL', 'NODE_ENV'] as const
let saved: Record<string, string | undefined> = {}

describe('appBaseUrl', () => {
  beforeEach(() => {
    saved = {}
    for (const key of KEYS) {
      saved[key] = process.env[key]
      delete process.env[key]
    }
  })

  afterEach(() => {
    for (const key of KEYS) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  })

  it('removes a trailing slash', () => {
    process.env.NEXTAUTH_URL = 'https://testlane.example.com/'
    assert.equal(appBaseUrl(), 'https://testlane.example.com')
  })

  it('trims whitespace', () => {
    process.env.NEXTAUTH_URL = '  https://testlane.example.com \n'
    assert.equal(appBaseUrl(), 'https://testlane.example.com')
  })

  it('falls back to localhost when unset or blank', () => {
    assert.equal(appBaseUrl(), 'http://localhost:3000')
    process.env.NEXTAUTH_URL = '   '
    assert.equal(appBaseUrl(), 'http://localhost:3000')
  })

  it('ignores NEXT_PUBLIC_APP_URL', () => {
    process.env.NEXT_PUBLIC_APP_URL = 'http://localhost:3000'
    process.env.NEXTAUTH_URL = 'https://testlane.example.com'
    assert.equal(appBaseUrl(), 'https://testlane.example.com')
    delete process.env.NEXTAUTH_URL
    process.env.NEXT_PUBLIC_APP_URL = 'https://testlane.example.com'
    assert.equal(appBaseUrl(), 'http://localhost:3000')
  })

  it('warns once per process when unset in production', (t) => {
    const warn = t.mock.method(console, 'warn', () => {})
    process.env.NODE_ENV = 'production'
    appBaseUrl()
    appBaseUrl()
    assert.equal(warn.mock.callCount(), 1)
    assert.match(String(warn.mock.calls[0]!.arguments[0]), /NEXTAUTH_URL is unset/)
  })
})
