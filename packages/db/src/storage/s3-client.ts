/**
 * The one S3 client for attachment bytes (WI-92, R3) and the helpers the
 * attachment service, the content route and the scripts use. Service-internal:
 * apps/web never imports it (only `./storage/s3-config` is exported).
 *
 * MinIO (S3_ENDPOINT set): path-style, a static key pair, and the bucket is
 * created on first use. Dev (S3_ENDPOINT unset): the task role, and the bucket
 * is Tom's — never created here (the role has no CreateBucket).
 */

import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CopyObjectCommand,
  CreateBucketCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import { logger } from '../logger'
import { contentDisposition } from './content-disposition'
import { cfg, isS3Configured, type S3StorageConfig } from './s3-config'

/** DeleteObjects takes at most 1000 keys per call. */
export const DELETE_OBJECTS_MAX = 1000

export class S3NotConfiguredError extends Error {
  constructor() {
    super('Attachment storage is not configured.')
    this.name = 'S3NotConfiguredError'
  }
}

let cached: { signature: string; client: S3Client } | null = null
const bucketsReady = new Map<string, Promise<void>>()

function signature(c: S3StorageConfig): string {
  return [c.region, c.endpoint, c.forcePathStyle, c.accessKeyId, c.secretAccessKey].join('\u0000')
}

function configured(): S3StorageConfig {
  const c = cfg()
  if (!isS3Configured(c)) throw new S3NotConfiguredError()
  return c
}

function clientFor(c: S3StorageConfig): S3Client {
  const sig = signature(c)
  if (cached?.signature === sig) return cached.client
  const client = new S3Client({
    region: c.region,
    ...(c.endpoint ? { endpoint: c.endpoint } : {}),
    forcePathStyle: c.forcePathStyle,
    ...(c.accessKeyId && c.secretAccessKey
      ? { credentials: { accessKeyId: c.accessKeyId, secretAccessKey: c.secretAccessKey } }
      : {}),
    // Checksums only where S3 requires them: the SDK's default CRC32 headers would be
    // signed into pre-signed PUTs that browsers and importers can't reproduce.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  })
  cached = { signature: sig, client }
  return client
}

/** MinIO only: create the bucket once per process if it is missing. */
async function ensureBucket(c: S3StorageConfig, client: S3Client): Promise<void> {
  if (!c.endpoint) return
  const key = `${c.endpoint}\u0000${c.bucket}`
  let ready = bucketsReady.get(key)
  if (!ready) {
    ready = (async () => {
      try {
        await client.send(new HeadBucketCommand({ Bucket: c.bucket }))
      } catch (err) {
        if (!isMissingError(err)) throw err
        try {
          await client.send(new CreateBucketCommand({ Bucket: c.bucket }))
        } catch (createErr) {
          // Another process (or lane) made it between our HEAD and CREATE: that's success.
          if (!isBucketAlreadyThere(createErr)) throw createErr
        }
      }
    })()
    bucketsReady.set(key, ready)
    ready.catch(() => bucketsReady.delete(key))
  }
  await ready
}

async function ready(): Promise<{ c: S3StorageConfig; client: S3Client }> {
  const c = configured()
  const client = clientFor(c)
  await ensureBucket(c, client)
  return { c, client }
}

function httpStatus(err: unknown): number | undefined {
  return (err as { $metadata?: { httpStatusCode?: number } } | null)?.$metadata?.httpStatusCode
}

/** `name: message` for a log line, with the socket code when the message is empty (ECONNREFUSED). */
function errorText(err: unknown): string {
  if (!(err instanceof Error)) return String(err)
  const code = (err as { code?: string }).code
  // A HEAD answers with no body, so S3's error name can be "Unknown": the status says what happened.
  const status = httpStatus(err)
  const text = `${err.name}: ${err.message || code || '(no message)'}${status ? ` (HTTP ${status})` : ''}`
  // A refused connection arrives as an AggregateError with no message of its own.
  const inner = err instanceof AggregateError ? err.errors[0] : undefined
  return inner === undefined ? text : `${text} (${errorText(inner)})`
}

/** CreateBucket lost a race: the bucket exists. */
export function isBucketAlreadyThere(err: unknown): boolean {
  const name = (err as { name?: string; Code?: string } | null)?.name
  return name === 'BucketAlreadyOwnedByYou' || name === 'BucketAlreadyExists'
}

/** NotFound / NoSuchKey / NoSuchBucket, or a bare 404. */
export function isMissingError(err: unknown): boolean {
  const name = (err as { name?: string } | null)?.name
  return name === 'NotFound' || name === 'NoSuchKey' || name === 'NoSuchBucket' || httpStatus(err) === 404
}

/**
 * HEAD on a missing key answers 403 (not 404) when the role lacks s3:ListBucket;
 * both mean "not uploaded" to a caller completing an upload.
 */
export function isMissingOrForbiddenError(err: unknown): boolean {
  return isMissingError(err) || httpStatus(err) === 403
}

/** The configured bucket (throws S3NotConfiguredError when storage is off). */
export function configuredBucket(): string {
  return configured().bucket
}

export async function putObject(key: string, body: Uint8Array, contentType: string): Promise<void> {
  const { c, client } = await ready()
  await client.send(
    new PutObjectCommand({ Bucket: c.bucket, Key: key, Body: body, ContentType: contentType, ContentLength: body.byteLength }),
  )
}

/**
 * The object's bytes. Only for the legacy-row bridges; downloads go by pre-signed GET.
 * `bucket` is the row's `s3_bucket` (default: the configured bucket).
 */
export async function getObject(key: string, bucket?: string): Promise<Uint8Array> {
  const { c, client } = await ready()
  const res = await client.send(new GetObjectCommand({ Bucket: bucket || c.bucket, Key: key }))
  if (!res.Body) return new Uint8Array()
  return res.Body.transformToByteArray()
}

export async function headObject(key: string): Promise<{ sizeBytes: number; contentType: string | null; etag: string | null }> {
  const { c, client } = await ready()
  const res = await client.send(new HeadObjectCommand({ Bucket: c.bucket, Key: key }))
  return { sizeBytes: Number(res.ContentLength ?? 0), contentType: res.ContentType ?? null, etag: res.ETag ?? null }
}

/** `bucket` is the row's `s3_bucket` (default: the configured bucket). */
export async function deleteObject(key: string, bucket?: string): Promise<void> {
  const { c, client } = await ready()
  await client.send(new DeleteObjectCommand({ Bucket: bucket || c.bucket, Key: key }))
}

/**
 * Deletes keys in calls of at most 1000. A key S3 reports as an error is
 * returned in `failedKeys`; a whole call that throws fails all its keys.
 * Deleting a key that doesn't exist counts as deleted (S3 semantics).
 */
export async function deleteObjects(
  keys: string[],
  bucket?: string,
): Promise<{ deleted: number; failedKeys: string[] }> {
  if (keys.length === 0) return { deleted: 0, failedKeys: [] }
  let c: S3StorageConfig
  let client: S3Client
  try {
    ;({ c, client } = await ready())
  } catch (err) {
    if (err instanceof S3NotConfiguredError) throw err
    // MinIO's bucket check failed (endpoint down, credentials, …): every key fails, counted, never thrown.
    logger.warn('[s3] DeleteObjects skipped: the bucket check failed', { bucket: bucket || cfg().bucket, keys: keys.length, error: errorText(err) })
    return { deleted: 0, failedKeys: [...keys] }
  }
  const target = bucket || c.bucket
  let deleted = 0
  const failedKeys: string[] = []
  for (let i = 0; i < keys.length; i += DELETE_OBJECTS_MAX) {
    const batch = keys.slice(i, i + DELETE_OBJECTS_MAX)
    try {
      const res = await client.send(
        new DeleteObjectsCommand({ Bucket: target, Delete: { Objects: batch.map((Key) => ({ Key })), Quiet: true } }),
      )
      const errored = (res.Errors ?? []).map((e) => e.Key).filter((k): k is string => typeof k === 'string')
      failedKeys.push(...errored)
      deleted += batch.length - errored.length
    } catch (err) {
      logger.warn('[s3] DeleteObjects call failed', {
        bucket: target,
        keys: batch.length,
        error: errorText(err),
      })
      failedKeys.push(...batch)
    }
  }
  return { deleted, failedKeys }
}

export async function copyObject(sourceKey: string, targetKey: string, sourceBucket?: string): Promise<void> {
  const { c, client } = await ready()
  const from = sourceBucket || c.bucket
  // CopySource is `bucket/key`, URL-encoded per segment.
  const copySource = `${encodeURIComponent(from)}/${sourceKey.split('/').map(encodeURIComponent).join('/')}`
  await client.send(new CopyObjectCommand({ Bucket: c.bucket, Key: targetKey, CopySource: copySource }))
}

/**
 * A pre-signed single PUT. Content-Length and Content-Type are signed, so S3
 * refuses a body larger than the declared size.
 */
export async function presignPut(key: string, opts: { contentType: string; sizeBytes: number }): Promise<string> {
  const { c, client } = await ready()
  return getSignedUrl(
    client,
    new PutObjectCommand({ Bucket: c.bucket, Key: key, ContentType: opts.contentType, ContentLength: opts.sizeBytes }),
    { expiresIn: c.presignExpirySeconds, signableHeaders: new Set(['content-type', 'content-length']) },
  )
}

export async function createMultipart(key: string, contentType: string): Promise<string> {
  const { c, client } = await ready()
  const res = await client.send(new CreateMultipartUploadCommand({ Bucket: c.bucket, Key: key, ContentType: contentType }))
  if (!res.UploadId) throw new Error('S3 returned no multipart upload id')
  return res.UploadId
}

/** A pre-signed part PUT. Its Content-Length is signed, so a part can't be larger than declared. */
export async function presignPart(key: string, uploadId: string, partNumber: number, sizeBytes: number): Promise<string> {
  const { c, client } = await ready()
  return getSignedUrl(
    client,
    new UploadPartCommand({ Bucket: c.bucket, Key: key, UploadId: uploadId, PartNumber: partNumber, ContentLength: sizeBytes }),
    { expiresIn: c.presignExpirySeconds, signableHeaders: new Set(['content-length']) },
  )
}

export async function completeMultipart(
  key: string,
  uploadId: string,
  parts: Array<{ partNumber: number; etag: string }>,
): Promise<void> {
  const { c, client } = await ready()
  const ordered = [...parts].sort((a, b) => a.partNumber - b.partNumber)
  await client.send(
    new CompleteMultipartUploadCommand({
      Bucket: c.bucket,
      Key: key,
      UploadId: uploadId,
      MultipartUpload: { Parts: ordered.map((p) => ({ PartNumber: p.partNumber, ETag: p.etag })) },
    }),
  )
}

export async function abortMultipart(key: string, uploadId: string): Promise<void> {
  const { c, client } = await ready()
  await client.send(new AbortMultipartUploadCommand({ Bucket: c.bucket, Key: key, UploadId: uploadId }))
}

/** Part size for `putObjectStream`: S3's minimum is 5 MiB for every part but the last. */
export const STREAM_PART_BYTES = 8 * 1024 * 1024

/**
 * N-WI-12: uploads a stream of unknown length holding at most one part (8 MiB) in memory. A stream that ends inside
 * the first part is one PutObject; a longer one is a multipart upload, aborted if anything fails. `maxBytes` stops
 * a stream that runs past it (the upload is aborted). Returns the size written.
 */
export async function putObjectStream(
  key: string,
  body: AsyncIterable<Uint8Array>,
  contentType: string,
  options: { maxBytes?: number } = {},
): Promise<number> {
  const { c, client } = await ready()
  let chunks: Uint8Array[] = []
  let buffered = 0
  let total = 0
  let uploadId: string | null = null
  const parts: Array<{ PartNumber: number; ETag: string }> = []

  const flushPart = async () => {
    if (!uploadId) {
      const res = await client.send(new CreateMultipartUploadCommand({ Bucket: c.bucket, Key: key, ContentType: contentType }))
      if (!res.UploadId) throw new Error('S3 returned no multipart upload id')
      uploadId = res.UploadId
    }
    const partNumber = parts.length + 1
    const bytes = Buffer.concat(chunks, buffered)
    chunks = []
    buffered = 0
    const res = await client.send(
      new UploadPartCommand({
        Bucket: c.bucket,
        Key: key,
        UploadId: uploadId,
        PartNumber: partNumber,
        Body: bytes,
        ContentLength: bytes.byteLength,
      }),
    )
    if (!res.ETag) throw new Error('S3 returned no part ETag')
    parts.push({ PartNumber: partNumber, ETag: res.ETag })
  }

  try {
    for await (const chunk of body) {
      total += chunk.byteLength
      if (options.maxBytes !== undefined && total > options.maxBytes) {
        throw new Error(`The file is larger than ${Math.round(options.maxBytes / (1024 * 1024))} MB`)
      }
      chunks.push(chunk)
      buffered += chunk.byteLength
      if (buffered >= STREAM_PART_BYTES) await flushPart()
    }
    if (!uploadId) {
      const bytes = Buffer.concat(chunks, buffered)
      await client.send(
        new PutObjectCommand({ Bucket: c.bucket, Key: key, Body: bytes, ContentType: contentType, ContentLength: bytes.byteLength }),
      )
      return total
    }
    if (buffered > 0) await flushPart()
    await client.send(
      new CompleteMultipartUploadCommand({ Bucket: c.bucket, Key: key, UploadId: uploadId, MultipartUpload: { Parts: parts } }),
    )
    return total
  } catch (err) {
    const pendingUpload: string | null = uploadId
    if (pendingUpload) {
      await client
        .send(new AbortMultipartUploadCommand({ Bucket: c.bucket, Key: key, UploadId: pendingUpload }))
        .catch((abortErr) => logger.warn('s3: could not abort a streamed upload', { key, error: errorText(abortErr) }))
    }
    throw err
  }
}

/**
 * A pre-signed GET that makes S3 answer with our Content-Disposition (RFC 5987
 * `filename*`) and the Content-Type the caller chose to serve. The URL is a bearer for the expiry: never log it.
 */
export async function presignGet(
  key: string,
  opts: { filename: string; inline: boolean; servedContentType: string },
  bucket?: string,
): Promise<string> {
  const { c, client } = await ready()
  return getSignedUrl(
    client,
    new GetObjectCommand({
      Bucket: bucket || c.bucket,
      Key: key,
      ResponseContentDisposition: contentDisposition(opts.filename, opts.inline),
      ResponseContentType: opts.servedContentType,
    }),
    { expiresIn: c.presignExpirySeconds },
  )
}

/** Keys and sizes under a prefix (the check script's `--list`). */
export async function listObjects(prefix: string): Promise<Array<{ key: string; sizeBytes: number }>> {
  const { c, client } = await ready()
  const out: Array<{ key: string; sizeBytes: number }> = []
  let token: string | undefined
  do {
    const res = await client.send(
      new ListObjectsV2Command({ Bucket: c.bucket, Prefix: prefix, ContinuationToken: token }),
    )
    for (const obj of res.Contents ?? []) {
      if (obj.Key) out.push({ key: obj.Key, sizeBytes: Number(obj.Size ?? 0) })
    }
    token = res.IsTruncated ? res.NextContinuationToken : undefined
  } while (token)
  return out
}
