/**
 * UserAvatarService.ts
 * Testlane — Service layer
 *
 * WI-119: a user's own profile photo. The bytes live in the attachments bucket
 * (WI-92's S3 store; MinIO on a laptop) under `org/<home org>/user/<id>/avatar/<ULID>`,
 * a new key per upload; the key lives in `users.avatar_key` and never leaves the
 * server. Only the user changes their own photo (D-P1); anyone active in the same
 * organisation, the user and Super Admins may read it. Storage not configured fails
 * closed with the attachments' ATTACHMENT_STORAGE_NOT_CONFIGURED.
 */

import { eq } from 'drizzle-orm'
import { users } from '../schema'
import { db } from '../src/index'
import { logger } from '../src/logger'
import { getActorOrgAccess } from '../src/rbac/assert-min-role'
import {
  AVATAR_MAX_BYTES,
  avatarUrlFor,
  detectAvatarType,
  userAvatarObjectKey,
  type AvatarContentType,
} from '../src/storage/avatar-keys'
import { deleteObject, headObject, presignGet, putObject } from '../src/storage/s3-client'
import { cfg, isS3Configured } from '../src/storage/s3-config'
import { createId } from '../src/utils/id'
import { recordAudit } from './AuditService'

export { AVATAR_MAX_BYTES, avatarUrlFor }

export type UserAvatarServiceErrorCode =
  | 'USER_NOT_FOUND'
  | 'AVATAR_NOT_FOUND'
  | 'AVATAR_TOO_LARGE'
  | 'AVATAR_UNSUPPORTED_TYPE'
  | 'ATTACHMENT_STORAGE_NOT_CONFIGURED'

export class UserAvatarServiceError extends Error {
  constructor(
    message: string,
    public readonly code: UserAvatarServiceErrorCode,
  ) {
    super(message)
    this.name = 'UserAvatarServiceError'
  }
}

/** The browser caches the 302 this long: under the pre-sign expiry, so a cached redirect never points at a dead URL. */
export function avatarRedirectMaxAgeSeconds(): number {
  return Math.max(0, Math.min(300, Math.floor(cfg().presignExpirySeconds / 2)))
}

function assertStorageConfigured(): void {
  if (!isS3Configured()) {
    throw new UserAvatarServiceError(
      'Attachment storage is not configured on this server.',
      'ATTACHMENT_STORAGE_NOT_CONFIGURED',
    )
  }
}

export function avatarTooLarge(): UserAvatarServiceError {
  return new UserAvatarServiceError('The photo is over 2 MB.', 'AVATAR_TOO_LARGE')
}

function notFound(): UserAvatarServiceError {
  return new UserAvatarServiceError('User not found.', 'USER_NOT_FOUND')
}

/** A failed delete leaves an orphan, never an error; the key is logged, never a URL. */
async function deleteObjectQuietly(key: string, context: string): Promise<void> {
  try {
    await deleteObject(key)
  } catch (err) {
    logger.warn(`[avatars] ${context}: object delete failed`, {
      key,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

/** The signed-in user's own row (active only), with the org the photo is stored under. */
async function loadOwnRow(actorId: string): Promise<{ id: string; orgId: string }> {
  const [row] = await db
    .select({ id: users.id, orgId: users.orgId, isActive: users.isActive })
    .from(users)
    .where(eq(users.id, actorId))
    .limit(1)
  if (!row || !row.isActive) throw notFound()
  return row
}

/**
 * Sets (newKey) or clears (null) the user's photo: the row is read FOR UPDATE, so two writes
 * at once each see the other's key and neither object is left behind. Returns the replaced key.
 */
async function swapAvatarKey(input: { userId: string; orgId: string; newKey: string | null }): Promise<string | null> {
  return db.transaction(async (tx) => {
    const [locked] = await tx
      .select({ avatarKey: users.avatarKey })
      .from(users)
      .where(eq(users.id, input.userId))
      .for('update')
    if (!locked) throw notFound()
    const oldKey = locked.avatarKey ?? null
    if (oldKey === null && input.newKey === null) return null
    await tx.update(users).set({ avatarKey: input.newKey }).where(eq(users.id, input.userId))
    await recordAudit(
      {
        orgId: input.orgId,
        entityType: 'user',
        entityId: input.userId,
        action: 'user.avatar_changed',
        actorId: input.userId,
        oldValue: { hasPhoto: oldKey !== null },
        newValue: { hasPhoto: input.newKey !== null },
        metadata: { selfService: true },
      },
      tx,
    )
    return oldKey
  })
}

/**
 * Stores the caller's new photo: PNG, JPEG or WebP by its first bytes, at most 2 MB. Uploads the
 * object first, then points the row at it; the old object is deleted after the commit.
 */
export async function setOwnAvatar(input: { actorId: string; bytes: Uint8Array }): Promise<{ avatarUrl: string }> {
  assertStorageConfigured()
  if (input.bytes.byteLength > AVATAR_MAX_BYTES) throw avatarTooLarge()
  const contentType: AvatarContentType | null = detectAvatarType(input.bytes)
  if (!contentType) {
    throw new UserAvatarServiceError('Use a PNG, JPEG or WebP image.', 'AVATAR_UNSUPPORTED_TYPE')
  }
  const user = await loadOwnRow(input.actorId)
  const newKey = userAvatarObjectKey(user.orgId, user.id, createId())
  await putObject(newKey, input.bytes, contentType)

  let oldKey: string | null
  try {
    oldKey = await swapAvatarKey({ userId: user.id, orgId: user.orgId, newKey })
  } catch (err) {
    await deleteObjectQuietly(newKey, 'set rolled back')
    throw err
  }
  if (oldKey) await deleteObjectQuietly(oldKey, 'replaced')
  return { avatarUrl: avatarUrlFor(user.id, newKey)! }
}

/** Removes the caller's photo (none is a no-op): the column is cleared, then the object deleted. */
export async function removeOwnAvatar(input: { actorId: string }): Promise<{ avatarUrl: null }> {
  const user = await loadOwnRow(input.actorId)
  const oldKey = await swapAvatarKey({ userId: user.id, orgId: user.orgId, newKey: null })
  if (oldKey) {
    if (isS3Configured()) await deleteObjectQuietly(oldKey, 'removed')
    else logger.warn('[avatars] removed while storage is not configured: object left behind', { key: oldKey })
  }
  return { avatarUrl: null }
}

/**
 * Where the caller fetches a user's photo: a short-lived pre-signed GET. Readable by the user,
 * a Super Admin, or any active user working in the photo owner's home organisation; anyone
 * else gets 404, as the cross-org reads do. The URL is a bearer for its expiry: never log it.
 */
export async function getAvatarRedirect(input: { actorId: string; userId: string }): Promise<{ url: string }> {
  const access = await getActorOrgAccess(input.actorId)
  if (!access || !access.isActive) throw notFound()
  const [target] = await db
    .select({ id: users.id, orgId: users.orgId, avatarKey: users.avatarKey })
    .from(users)
    .where(eq(users.id, input.userId))
    .limit(1)
  if (!target) throw notFound()
  const allowed = target.id === input.actorId || access.isSuperAdmin || access.orgId === target.orgId
  if (!allowed) throw notFound()
  if (!target.avatarKey) {
    throw new UserAvatarServiceError('This user has no profile photo.', 'AVATAR_NOT_FOUND')
  }
  assertStorageConfigured()
  // The stored type: head the object rather than trust a column we don't keep.
  let servedContentType = 'image/jpeg'
  try {
    const head = await headObject(target.avatarKey)
    if (head.contentType === 'image/png' || head.contentType === 'image/webp' || head.contentType === 'image/jpeg') {
      servedContentType = head.contentType
    }
  } catch {
    // Missing object: the pre-signed GET answers 404 from S3 and the page falls back to initials.
  }
  const url = await presignGet(target.avatarKey, { filename: 'avatar', inline: true, servedContentType })
  return { url }
}
