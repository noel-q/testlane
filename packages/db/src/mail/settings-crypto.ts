/**
 * AES-256-GCM encryption for Admin-configured SMTP passwords.
 *
 * MAIL_SETTINGS_ENCRYPTION_KEY must be 32 random bytes encoded as base64:
 *   openssl rand -base64 32
 *
 * Stored format is one versioned base64 string:
 *   v1.<base64(12-byte IV || 16-byte auth tag || ciphertext)>
 *
 * Plaintext is never included in an error message.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

const ALGORITHM = 'aes-256-gcm'
const IV_BYTES = 12
const TAG_BYTES = 16
const PREFIX = 'v1.'

function assertKey(key: Buffer): void {
  if (key.length !== 32) {
    throw new Error('Mail settings encryption key must contain exactly 32 bytes.')
  }
}

export function encryptSecret(plaintext: string, key: Buffer): string {
  assertKey(key)
  const iv = randomBytes(IV_BYTES)
  const cipher = createCipheriv(ALGORITHM, key, iv)
  const ciphertext = Buffer.concat([
    cipher.update(plaintext, 'utf8'),
    cipher.final(),
  ])
  const payload = Buffer.concat([iv, cipher.getAuthTag(), ciphertext])
  return `${PREFIX}${payload.toString('base64')}`
}

export function decryptSecret(ciphertext: string, key: Buffer): string {
  assertKey(key)
  if (!ciphertext.startsWith(PREFIX)) {
    throw new Error('Unsupported mail settings ciphertext format.')
  }

  const payload = Buffer.from(ciphertext.slice(PREFIX.length), 'base64')
  if (payload.length <= IV_BYTES + TAG_BYTES) {
    throw new Error('Invalid mail settings ciphertext.')
  }

  const iv = payload.subarray(0, IV_BYTES)
  const tag = payload.subarray(IV_BYTES, IV_BYTES + TAG_BYTES)
  const encrypted = payload.subarray(IV_BYTES + TAG_BYTES)
  const decipher = createDecipheriv(ALGORITHM, key, iv)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString(
    'utf8',
  )
}
