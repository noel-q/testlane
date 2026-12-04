/**
 * attachment-client.ts — attachments (Task 12; WI-92: files in S3).
 * Session-cookie auth (same-origin), matching defect-client / case-client.
 * Uploads go straight to S3 through pre-signed URLs; downloads and previews
 * read GET /api/attachments/{id}/content, which redirects to S3.
 */

import type { ApiErrorBody, ApiSuccessBody } from '@/lib/api/types'
import { TestlaneApiError } from './project-client'
import { testlaneFetch } from './fetch'

async function parseResponse<T>(res: Response): Promise<T> {
  const json = (await res.json()) as ApiSuccessBody<T> | ApiErrorBody
  if (!res.ok) {
    const err = 'error' in json ? json.error : { code: 'UNKNOWN', message: res.statusText }
    throw new TestlaneApiError(err.code, err.message)
  }
  return (json as ApiSuccessBody<T>).data
}

export type RealAttachmentEntityType = 'test_case' | 'defect' | 'run_step_result' | 'test_run_case'

export interface RealAttachment {
  id: string
  projectId: string | null
  entityType: string
  entityId: string
  filename: string
  contentType: string
  sizeBytes: number
  uploadedBy: string | null
  uploadedAt: string
  /** WI-92: set only on imported attachments. */
  externalSource: string | null
  externalId: string | null
}

/** A list response: the attachments and the server's upload limit (ATTACHMENT_MAX_BYTES). */
export interface RealAttachmentList {
  attachments: RealAttachment[]
  maxBytes: number
}

type PresignedUpload =
  | { uploadId: string; url: string; method: 'PUT'; headers: Record<string, string> }
  | { existing: true; attachment: RealAttachment }
  | { uploadId: string; multipart: { s3UploadId: string; partSize: number; parts: Array<{ partNumber: number; url: string }> } }

/** Parts uploaded at once in a multipart upload. */
const PART_CONCURRENCY = 4

export async function fetchRealAttachments(
  projectId: string,
  entityType: RealAttachmentEntityType,
  entityId: string,
): Promise<RealAttachmentList> {
  const params = new URLSearchParams({ entityType, entityId })
  return parseResponse<RealAttachmentList>(
    await testlaneFetch(`/api/projects/${projectId}/attachments?${params}`, {
      credentials: 'same-origin',
    }),
  )
}

/** The file's URL; `inline` shows an image in the page instead of downloading it. */
export function attachmentContentUrl(attachmentId: string, options: { inline?: boolean } = {}): string {
  return `/api/attachments/${encodeURIComponent(attachmentId)}/content${options.inline ? '?inline=1' : ''}`
}

/**
 * WI-158b (B6; Riley, 2026-11-14: images and videos preview inline and fullscreen): how the attachments panel opens a
 * file. `image` for the types the content route serves inline (PNG, JPEG, GIF, WebP, BMP) and SVG (shown only through
 * an `<img>`, which never runs its scripts; the route serves it sandboxed); `video` for MP4 and WebM; null downloads.
 */
const PREVIEW_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp', 'image/svg+xml'])
const PREVIEW_VIDEO_TYPES = new Set(['video/mp4', 'video/webm'])

export function attachmentPreviewKind(contentType: string): 'image' | 'video' | null {
  const type = contentType.toLowerCase()
  if (PREVIEW_IMAGE_TYPES.has(type)) return 'image'
  if (PREVIEW_VIDEO_TYPES.has(type)) return 'video'
  return null
}

async function putToStorage(url: string, body: Blob, contentType?: string): Promise<Response> {
  // Straight to S3 (cross-origin): plain fetch, no Testlane cookie or timeout wrapper.
  const res = await fetch(url, {
    method: 'PUT',
    ...(contentType ? { headers: { 'Content-Type': contentType } } : {}),
    body,
  })
  if (!res.ok) {
    throw new TestlaneApiError('UPLOAD_FAILED', `Upload to file storage failed (HTTP ${res.status}).`)
  }
  return res
}

/**
 * Uploads a file through a pre-signed URL: init → PUT (or the parts, four at a
 * time) → complete. An abandoned multipart upload can't be aborted from the
 * browser (that needs the server's credentials); the bucket's lifecycle rule
 * removes its parts after a day.
 */
export async function uploadRealAttachment(
  projectId: string,
  file: File,
  target: { entityType: RealAttachmentEntityType; entityId: string },
): Promise<RealAttachment> {
  const contentType = file.type || 'application/octet-stream'
  const described = { ...target, filename: file.name, contentType }
  const init = await parseResponse<PresignedUpload>(
    await testlaneFetch(`/api/projects/${projectId}/attachments/uploads`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...described, sizeBytes: file.size }),
    }),
  )

  // Only an import with an external ID gets this; the panel never sends one.
  if ('existing' in init) return init.attachment

  let upload: { uploadId: string; s3UploadId?: string; parts?: Array<{ partNumber: number; etag: string }> }
  if ('url' in init) {
    await putToStorage(init.url, file, contentType)
    upload = { uploadId: init.uploadId }
  } else {
    const { s3UploadId, partSize, parts } = init.multipart
    const done: Array<{ partNumber: number; etag: string }> = []
    let next = 0
    const worker = async () => {
      while (next < parts.length) {
        const part = parts[next++]!
        const start = (part.partNumber - 1) * partSize
        const res = await putToStorage(part.url, file.slice(start, start + partSize))
        const etag = res.headers.get('ETag')
        if (!etag) throw new TestlaneApiError('UPLOAD_FAILED', 'File storage returned no ETag for a part.')
        done.push({ partNumber: part.partNumber, etag: etag.replace(/^"|"$/g, '') })
      }
    }
    await Promise.all(Array.from({ length: Math.min(PART_CONCURRENCY, parts.length) }, worker))
    upload = { uploadId: init.uploadId, s3UploadId, parts: done.sort((a, b) => a.partNumber - b.partNumber) }
  }

  return parseResponse<RealAttachment>(
    await testlaneFetch(`/api/projects/${projectId}/attachments`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...described, upload }),
    }),
  )
}

export async function deleteRealAttachment(
  projectId: string,
  attachmentId: string,
): Promise<void> {
  await parseResponse<{ ok: boolean }>(
    await testlaneFetch(`/api/projects/${projectId}/attachments/${attachmentId}`, {
      method: 'DELETE',
      credentials: 'same-origin',
    }),
  )
}

export function formatAttachmentSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}
