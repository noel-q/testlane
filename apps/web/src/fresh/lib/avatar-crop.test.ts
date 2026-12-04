import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { AVATAR_PICK_MAX_BYTES, AVATAR_PICK_MESSAGE, avatarPickRefusal, centreSquare } from './avatar-crop'

describe('avatar crop (WI-119)', () => {
  it('takes the largest centred square', () => {
    assert.deepEqual(centreSquare(4000, 3000), { sx: 500, sy: 0, side: 3000 })
    assert.deepEqual(centreSquare(300, 800), { sx: 0, sy: 250, side: 300 })
    assert.deepEqual(centreSquare(256, 256), { sx: 0, sy: 0, side: 256 })
  })

  it('accepts PNG, JPEG and WebP up to 10 MB, refuses anything else before decoding', () => {
    for (const type of ['image/png', 'image/jpeg', 'image/webp']) assert.equal(avatarPickRefusal({ type, size: 1000 }), null)
    assert.equal(avatarPickRefusal({ type: 'image/jpeg', size: AVATAR_PICK_MAX_BYTES }), null)
    assert.equal(avatarPickRefusal({ type: 'image/jpeg', size: AVATAR_PICK_MAX_BYTES + 1 }), AVATAR_PICK_MESSAGE)
    for (const type of ['application/pdf', 'image/svg+xml', 'image/gif', '']) {
      assert.equal(avatarPickRefusal({ type, size: 1000 }), AVATAR_PICK_MESSAGE)
    }
  })
})
