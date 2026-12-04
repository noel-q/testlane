/** A generated password never starts with a character a spreadsheet would treat as a formula (WI-111 review). */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { generatePassword, PASSWORD_UNSAFE_FIRST } from './generate-password'

describe('generatePassword', () => {
  it('never starts with -, _, =, + or @ across 10,000 passwords', () => {
    for (let i = 0; i < 10_000; i++) {
      const password = generatePassword()
      assert.equal(password.length, 24)
      assert.match(password, /^[A-Za-z0-9_-]+$/)
      assert.ok(!PASSWORD_UNSAFE_FIRST.test(password), `starts with an unsafe character: ${password[0]}`)
    }
  })
})
