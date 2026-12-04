/**
 * Attachment object key tests (WI-92, R3).
 * Run from packages/db: pnpm test:storage
 */

import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import { attachmentObjectKey } from './attachment-keys'

const packageRoot = path.resolve(import.meta.dirname, '../..')

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    if (name === 'node_modules' || name === 'drizzle') return []
    const full = path.join(dir, name)
    if (statSync(full).isDirectory()) return sourceFiles(full)
    return /\.ts$/.test(name) && !/\.spec\.ts$/.test(name) ? [full] : []
  })
}

describe('attachmentObjectKey', () => {
  it('builds org/{orgId}/project/{projectId}/attachment/{attachmentId}', () => {
    assert.equal(
      attachmentObjectKey('01ORG00000000000000000000A', '01PRJ00000000000000000000B', '01ATT00000000000000000000C'),
      'org/01ORG00000000000000000000A/project/01PRJ00000000000000000000B/attachment/01ATT00000000000000000000C',
    )
  })

  it('refuses a missing segment rather than writing org/null/…', () => {
    assert.throws(() => attachmentObjectKey('', 'p', 'a'))
    assert.throws(() => attachmentObjectKey('o', '', 'a'))
    assert.throws(() => attachmentObjectKey('o', 'p', ''))
  })

  it('is only called where an attachment is created (the key is opaque afterwards)', () => {
    const callers = sourceFiles(packageRoot)
      .filter((file) => !file.endsWith(path.join('storage', 'attachment-keys.ts')))
      .filter((file) => readFileSync(file, 'utf8').includes('attachmentObjectKey('))
      .map((file) => path.relative(packageRoot, file))
      .sort()
    // AttachmentService mints keys in its create paths (bytes, pre-signed init and its
    // completion, the duplicate's object copy); the migration script mints the key of each legacy row it moves.
    const allowed = new Set(['services/AttachmentService.ts', 'src/scripts/migrate-attachments-to-s3.ts'])
    for (const file of callers) assert.ok(allowed.has(file), `unexpected attachmentObjectKey caller: ${file}`)
    const service = readFileSync(path.join(packageRoot, 'services/AttachmentService.ts'), 'utf8')
    const callSites = service.match(/attachmentObjectKey\(/g) ?? []
    assert.equal(callSites.length, 4, 'storeBytes, preparePresignedUpload, completePresignedUpload, prepareAttachmentDuplicate')
  })
})
