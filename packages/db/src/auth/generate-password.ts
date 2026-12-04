import crypto from 'node:crypto'

/**
 * Characters a password never starts with: a spreadsheet runs a cell starting with `=`, `+`, `-` or `@` as a
 * formula, so CSV writers prefix it with `'` (WI-53), which would change the password in a download (WI-111);
 * `_` is kept out too. base64url can only start with `-` or `_` of these.
 */
export const PASSWORD_UNSAFE_FIRST = /^[-_=+@]/
const ALPHANUMERIC = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'

/** Shared local-dev / invite password generator. Do not duplicate this. */
export function generatePassword(): string {
  const password = crypto.randomBytes(18).toString('base64url')
  if (!PASSWORD_UNSAFE_FIRST.test(password)) return password
  // Swap the first character for a random letter or digit: same length, still random.
  return ALPHANUMERIC[crypto.randomInt(ALPHANUMERIC.length)] + password.slice(1)
}
