/**
 * Attachment storage in S3 (WI-92, R3): typed config, read per call like
 * provisioning-config.ts. Locally the bucket is MinIO (`S3_ENDPOINT` set,
 * path-style, a static key pair); on Dev the endpoint and keys are unset and the
 * SDK default chain uses the ECS task role.
 */

export type S3StorageConfig = {
  /** Empty = not configured: uploads fail closed with ATTACHMENT_STORAGE_NOT_CONFIGURED. */
  bucket: string
  region: string
  presignExpirySeconds: number
  /** MinIO only; unset on Dev. Signed into every pre-signed URL, so the browser must reach it. */
  endpoint: string
  forcePathStyle: boolean
  /** Both or neither; unset = the SDK default chain (the task role on Dev). */
  accessKeyId: string
  secretAccessKey: string
  /** Pre-signed uploads (straight to S3). */
  attachmentMaxBytes: number
  /** Uploads buffered through the server (multipart form, legacy base64). */
  attachmentFormMaxBytes: number
}

const DEFAULT_PRESIGN_EXPIRY_SECONDS = 900
const DEFAULT_ATTACHMENT_MAX_BYTES = 104_857_600
const DEFAULT_ATTACHMENT_FORM_MAX_BYTES = 26_214_400

function envBool(name: string, fallback = false): boolean {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return fallback
  return raw === '1' || raw.toLowerCase() === 'true' || raw.toLowerCase() === 'yes'
}

function envPositiveInt(name: string, fallback: number): number {
  const raw = (process.env[name] ?? '').trim()
  if (!raw) return fallback
  const n = Number(raw)
  return Number.isInteger(n) && n > 0 ? n : fallback
}

/** Typed accessor — reads env on each call (no module-level cache). */
export function cfg(): S3StorageConfig {
  return {
    bucket: (process.env.S3_ATTACHMENTS_BUCKET ?? '').trim(),
    region: (process.env.S3_REGION ?? '').trim() || 'us-east-1',
    presignExpirySeconds: envPositiveInt('S3_PRESIGN_EXPIRY_SECONDS', DEFAULT_PRESIGN_EXPIRY_SECONDS),
    endpoint: (process.env.S3_ENDPOINT ?? '').trim(),
    forcePathStyle: envBool('S3_FORCE_PATH_STYLE', false),
    accessKeyId: (process.env.S3_ACCESS_KEY_ID ?? '').trim(),
    secretAccessKey: (process.env.S3_SECRET_ACCESS_KEY ?? '').trim(),
    attachmentMaxBytes: envPositiveInt('ATTACHMENT_MAX_BYTES', DEFAULT_ATTACHMENT_MAX_BYTES),
    attachmentFormMaxBytes: envPositiveInt('ATTACHMENT_FORM_MAX_BYTES', DEFAULT_ATTACHMENT_FORM_MAX_BYTES),
  }
}

/** Exactly one of the key pair set: a misconfiguration, never a silent fall-back to the default chain. */
export function hasHalfKeyPair(c: S3StorageConfig = cfg()): boolean {
  return Boolean(c.accessKeyId) !== Boolean(c.secretAccessKey)
}

let warnedHalfKeyPair = false

/** True when a bucket is set and the key pair is not half-set (warns once if it is). */
export function isS3Configured(c: S3StorageConfig = cfg()): boolean {
  if (!c.bucket) return false
  if (hasHalfKeyPair(c)) {
    if (!warnedHalfKeyPair) {
      warnedHalfKeyPair = true
      console.warn(
        '[s3] S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY must be set together (or both unset); attachment storage is treated as not configured.',
      )
    }
    return false
  }
  return true
}

/** "100 MB" for 104857600: the limit as the FILE_TOO_LARGE message names it. */
export function formatLimitMb(bytes: number): string {
  const mb = bytes / (1024 * 1024)
  return `${Number.isInteger(mb) ? mb : mb.toFixed(1)} MB`
}

/**
 * N-BUG-37: the origins a browser fetches pre-signed URLs from (attachment, Help and avatar images and videos through
 * same-origin 302s, and direct uploads), for the page Content-Security-Policy. MinIO: the endpoint's origin. AWS: the
 * virtual-hosted bucket host, regional and global forms (the SDK signs one of them). No bucket: none.
 * Pure (reads only process.env through cfg()), so the edge middleware can import it.
 */
export function storageBrowserOrigins(c: S3StorageConfig = cfg()): string[] {
  if (c.endpoint) {
    try {
      return [new URL(c.endpoint).origin]
    } catch {
      return []
    }
  }
  if (!c.bucket) return []
  return [`https://${c.bucket}.s3.${c.region}.amazonaws.com`, `https://${c.bucket}.s3.amazonaws.com`]
}
