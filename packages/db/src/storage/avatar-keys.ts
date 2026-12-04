/**
 * Profile photos (WI-119): the S3 object key, the accepted image types and the
 * URL clients fetch a photo from. Pure: no S3 or database access, so the
 * storage specs test it without a bucket.
 */

/** The largest photo the server stores. A constant, not an env value: the browser sends a 256-pixel JPEG. */
export const AVATAR_MAX_BYTES = 2 * 1024 * 1024

export type AvatarContentType = 'image/png' | 'image/jpeg' | 'image/webp'

/**
 * The object key of one uploaded photo: a new ULID per upload, so the URL changes
 * when the photo does. Minted once, stored in `users.avatar_key`, opaque afterwards.
 */
export function userAvatarObjectKey(orgId: string, userId: string, avatarId: string): string {
  if (!orgId || !userId || !avatarId) {
    throw new Error('userAvatarObjectKey needs an org id, a user id and an avatar id')
  }
  return `org/${orgId}/user/${userId}/avatar/${avatarId}`
}

/** PNG, JPEG or WebP, recognised by their first bytes (never by the declared type); else null. */
export function detectAvatarType(bytes: Uint8Array): AvatarContentType | null {
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  if (bytes.length >= png.length && png.every((b, i) => bytes[i] === b)) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  const ascii = (from: number, to: number) => String.fromCharCode(...bytes.subarray(from, to))
  if (bytes.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp'
  return null
}

/**
 * What clients fetch: the read route, versioned by the key's last segment so a new
 * photo is a new URL. Never the key itself, never a pre-signed URL.
 */
export function avatarUrlFor(userId: string, avatarKey: string | null | undefined): string | null {
  if (!avatarKey) return null
  const version = avatarKey.slice(avatarKey.lastIndexOf('/') + 1)
  return `/api/users/${encodeURIComponent(userId)}/avatar?v=${encodeURIComponent(version)}`
}
