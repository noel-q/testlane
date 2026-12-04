/**
 * WI-158b (B6) and Riley's SVG decision (2026-11-14): what the content route is handed for each type. MP4 and WebM
 * keep their type (inline with `?inline=1`, else a download); PNG is unchanged; an SVG asked for inline comes back as
 * bytes for the route's sandboxed `image/svg+xml` answer, never as a pre-signed URL to S3's origin; without `inline`
 * it still downloads as `application/octet-stream`; a ZIP always downloads.
 * Writes data and objects, so it runs only on a disposable database with its S3 bucket (src/testing/disposable-db.ts).
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/attachment-inline.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createId } from '../src/utils/id'

const disposable = skipUnlessDisposable()
const skip = disposable || (!process.env.S3_ATTACHMENTS_BUCKET ? 'S3_ATTACHMENTS_BUCKET is unset' : false)
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

after(async () => {
  await pool?.end()
})

describe('attachment content: inline types (WI-158b)', { skip }, () => {
  let svc: typeof import('./AttachmentService')
  const stamp = Date.now().toString(36)
  const projectId = createId()
  const files: Record<string, { id: string; type: string; bytes: Uint8Array; key: string }> = {}
  const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><script>alert(1)</script><rect width="4" height="4"/></svg>'

  /** The served type and disposition a pre-signed GET asks S3 for. */
  function presigned(url: string): { type: string | null; disposition: string | null } {
    const params = new URL(url).searchParams
    return { type: params.get('response-content-type'), disposition: params.get('response-content-disposition') }
  }

  before(async () => {
    svc = await import('./AttachmentService')
    const { putObject } = await import('../src/storage/s3-client')
    const { attachmentObjectKey } = await import('../src/storage/attachment-keys')
    await pool!.query("INSERT INTO projects (id, org_id, slug, name, status, created_by) VALUES (?, ?, ?, 'Spec inline', 'active', ?)", [
      projectId,
      SEED_ORG_ID,
      `spec-inline-${stamp}`,
      SEED_ADMIN_ID,
    ])
    const list: Array<[string, string, string]> = [
      ['clip.mp4', 'video/mp4', 'mp4-bytes'],
      ['trace.webm', 'video/webm', 'webm-bytes'],
      ['shot.png', 'image/png', 'png-bytes'],
      ['diagram.svg', 'image/svg+xml', SVG],
      ['logs.zip', 'application/zip', 'zip-bytes'],
    ]
    for (const [filename, type, text] of list) {
      const id = createId()
      const bytes = new TextEncoder().encode(text)
      const key = attachmentObjectKey(SEED_ORG_ID, projectId, id)
      await putObject(key, bytes, type)
      await pool!.query(
        `INSERT INTO attachments_metadata (id, org_id, project_id, entity_type, entity_id, filename, content_type, size_bytes, s3_bucket, s3_key, uploaded_by)
         VALUES (?, ?, ?, 'test_case', ?, ?, ?, ?, ?, ?, ?)`,
        [id, SEED_ORG_ID, projectId, createId(), filename, type, bytes.byteLength, process.env.S3_ATTACHMENTS_BUCKET, key, SEED_ADMIN_ID],
      )
      files[filename] = { id, type, bytes, key }
    }
  })

  after(async () => {
    const { deleteObject } = await import('../src/storage/s3-client')
    for (const f of Object.values(files)) await deleteObject(f.key).catch(() => {})
    await pool!.query('DELETE FROM attachments_metadata WHERE project_id = ?', [projectId])
    await pool!.query('DELETE FROM projects WHERE id = ?', [projectId])
  })

  const content = (name: string, inline: boolean) =>
    svc.getAttachmentContent({ actorId: SEED_ADMIN_ID, attachmentId: files[name]!.id, inline })

  it('MP4 and WebM keep their type: inline with ?inline=1, a download without', async () => {
    for (const name of ['clip.mp4', 'trace.webm']) {
      const inline = await content(name, true)
      assert.equal(inline.kind, 's3')
      const served = presigned((inline as { url: string }).url)
      assert.equal(served.type, files[name]!.type)
      assert.ok(served.disposition?.startsWith('inline;'), served.disposition ?? '')
      const download = presigned(((await content(name, false)) as { url: string }).url)
      assert.equal(download.type, files[name]!.type)
      assert.ok(download.disposition?.startsWith('attachment;'))
    }
  })

  it('PNG previews as before', async () => {
    const served = presigned(((await content('shot.png', true)) as { url: string }).url)
    assert.deepEqual([served.type, served.disposition?.split(';')[0]], ['image/png', 'inline'])
  })

  it('an SVG asked for inline comes back as its bytes for the sandboxed answer, never a URL on S3', async () => {
    const svg = await content('diagram.svg', true)
    assert.equal(svg.kind, 'svg')
    assert.equal(new TextDecoder().decode((svg as { bytes: Uint8Array }).bytes), SVG)
    // Without inline it downloads as before.
    const download = presigned(((await content('diagram.svg', false)) as { url: string }).url)
    assert.deepEqual([download.type, download.disposition?.split(';')[0]], ['application/octet-stream', 'attachment'])
  })

  it('a ZIP always downloads as application/octet-stream', async () => {
    for (const inline of [true, false]) {
      const served = presigned(((await content('logs.zip', inline)) as { url: string }).url)
      assert.deepEqual([served.type, served.disposition?.split(';')[0]], ['application/octet-stream', 'attachment'])
    }
  })
})
