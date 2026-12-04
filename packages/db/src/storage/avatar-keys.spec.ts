/**
 * Profile photo keys, type detection and URLs (WI-119).
 * Run from packages/db: pnpm test:storage
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { AVATAR_MAX_BYTES, avatarUrlFor, detectAvatarType, userAvatarObjectKey } from './avatar-keys'

describe('userAvatarObjectKey', () => {
  it('builds org/{orgId}/user/{userId}/avatar/{avatarId}', () => {
    assert.equal(
      userAvatarObjectKey('01ORG00000000000000000000A', '01USR00000000000000000000B', '01AVT00000000000000000000C'),
      'org/01ORG00000000000000000000A/user/01USR00000000000000000000B/avatar/01AVT00000000000000000000C',
    )
  })

  it('refuses a missing segment rather than writing org/null/…', () => {
    assert.throws(() => userAvatarObjectKey('', 'u', 'a'))
    assert.throws(() => userAvatarObjectKey('o', '', 'a'))
    assert.throws(() => userAvatarObjectKey('o', 'u', ''))
  })
})

describe('detectAvatarType', () => {
  const bytes = (...values: number[]) => new Uint8Array(values)
  const ascii = (text: string) => [...text].map((c) => c.charCodeAt(0))

  it('recognises PNG, JPEG and WebP by their first bytes', () => {
    assert.equal(detectAvatarType(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0)), 'image/png')
    assert.equal(detectAvatarType(bytes(0xff, 0xd8, 0xff, 0xe0, 0, 0x10)), 'image/jpeg')
    assert.equal(detectAvatarType(bytes(...ascii('RIFF'), 1, 2, 3, 4, ...ascii('WEBPVP8 '))), 'image/webp')
  })

  it('refuses SVG, GIF, text and truncated headers', () => {
    assert.equal(detectAvatarType(bytes(...ascii('<svg xmlns="http://www.w3.org/2000/svg"></svg>'))), null)
    assert.equal(detectAvatarType(bytes(...ascii('GIF89a'), 1, 0, 1, 0)), null)
    assert.equal(detectAvatarType(bytes(...ascii('just some text, not a png'))), null)
    assert.equal(detectAvatarType(bytes(0x89, 0x50, 0x4e, 0x47)), null)
    assert.equal(detectAvatarType(bytes(0xff, 0xd8)), null)
    assert.equal(detectAvatarType(bytes(...ascii('RIFF'), 1, 2, 3, 4, ...ascii('WAVE'))), null)
    assert.equal(detectAvatarType(new Uint8Array()), null)
  })
})

describe('avatarUrlFor', () => {
  it('points at the read route, versioned by the key’s last segment, never the key', () => {
    const url = avatarUrlFor('01USR', 'org/01ORG/user/01USR/avatar/01AVT')
    assert.equal(url, '/api/users/01USR/avatar?v=01AVT')
    assert.ok(!url!.includes('org/'))
  })

  it('is null without a photo', () => {
    assert.equal(avatarUrlFor('01USR', null), null)
    assert.equal(avatarUrlFor('01USR', undefined), null)
    assert.equal(avatarUrlFor('01USR', ''), null)
  })

  it('caps photos at 2 MB', () => {
    assert.equal(AVATAR_MAX_BYTES, 2 * 1024 * 1024)
  })
})
