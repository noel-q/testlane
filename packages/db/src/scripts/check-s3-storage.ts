/**
 * Check the attachment bucket end to end (WI-92, R3): put → head → pre-signed
 * PUT → pre-signed GET (bytes compared) → copy → delete, against the
 * configured bucket, printing each step. Objects go under `check-s3/` and are
 * deleted at the end. `--list [prefix]` lists keys and sizes and exits.
 *
 * Run: pnpm --filter @testlane/db check:s3 [-- --list [prefix]]
 *
 * Exits 2 when S3 is not configured, 1 when a step fails.
 */
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { config as loadEnv } from 'dotenv'
import {
  copyObject,
  deleteObject,
  getObject,
  headObject,
  isMissingError,
  listObjects,
  presignGet,
  presignPut,
  putObject,
} from '../storage/s3-client'
import { cfg, isS3Configured } from '../storage/s3-config'

const monorepoRoot = path.resolve(process.cwd(), '../..')
loadEnv({ path: path.join(monorepoRoot, '.env') })
loadEnv({ path: path.join(monorepoRoot, '.env.local'), override: true })

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.byteLength === b.byteLength && Buffer.from(a).equals(Buffer.from(b))
}

async function list(prefix: string): Promise<void> {
  const objects = await listObjects(prefix)
  for (const obj of objects) console.log(`${obj.sizeBytes}\t${obj.key}`)
  console.log(`${objects.length} object(s) under "${prefix}" in ${cfg().bucket}`)
}

async function check(): Promise<boolean> {
  const c = cfg()
  console.log(`bucket ${c.bucket} · region ${c.region} · endpoint ${c.endpoint || '(AWS default)'} · path-style ${c.forcePathStyle}`)
  const run = `check-s3/${Date.now()}-${randomBytes(4).toString('hex')}`
  const keyA = `${run}/a.bin`
  const keyB = `${run}/b.bin`
  const keyC = `${run}/c.bin`
  const bytesA = new Uint8Array(randomBytes(64 * 1024))
  const bytesB = new Uint8Array(randomBytes(32 * 1024))
  let ok = true
  const step = async (name: string, fn: () => Promise<string>) => {
    try {
      console.log(`ok    ${name}: ${await fn()}`)
    } catch (err) {
      ok = false
      console.log(`FAIL  ${name}: ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`)
    }
  }

  await step('put', async () => {
    await putObject(keyA, bytesA, 'application/octet-stream')
    return `${keyA} (${bytesA.byteLength} bytes)`
  })
  await step('head', async () => {
    const head = await headObject(keyA)
    if (head.sizeBytes !== bytesA.byteLength) throw new Error(`size ${head.sizeBytes}, expected ${bytesA.byteLength}`)
    return `size ${head.sizeBytes}`
  })
  await step('presigned PUT', async () => {
    const url = await presignPut(keyB, { contentType: 'application/octet-stream', sizeBytes: bytesB.byteLength })
    const res = await fetch(url, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: Buffer.from(bytesB),
    })
    if (!res.ok) throw new Error(`HTTP ${res.status} ${await res.text()}`)
    const head = await headObject(keyB)
    if (head.sizeBytes !== bytesB.byteLength) throw new Error(`size ${head.sizeBytes}, expected ${bytesB.byteLength}`)
    return `HTTP ${res.status}, ${keyB} (${head.sizeBytes} bytes)`
  })
  await step('presigned GET', async () => {
    const url = await presignGet(keyB, { filename: 'résumé ✓.bin', inline: false, servedContentType: 'application/octet-stream' })
    const res = await fetch(url)
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const got = new Uint8Array(await res.arrayBuffer())
    if (!sameBytes(got, bytesB)) throw new Error('downloaded bytes differ from the upload')
    return `HTTP ${res.status}, bytes match, Content-Disposition: ${res.headers.get('content-disposition')}`
  })
  await step('copy', async () => {
    await copyObject(keyA, keyC)
    const got = await getObject(keyC)
    if (!sameBytes(got, bytesA)) throw new Error('copied bytes differ from the source')
    return `${keyA} → ${keyC}, bytes match`
  })
  await step('delete', async () => {
    for (const key of [keyA, keyB, keyC]) await deleteObject(key)
    for (const key of [keyA, keyB, keyC]) {
      try {
        await headObject(key)
        throw new Error(`${key} still exists`)
      } catch (err) {
        if (!isMissingError(err)) throw err
      }
    }
    return '3 objects deleted, HEAD answers 404 for each'
  })
  return ok
}

async function main(): Promise<void> {
  if (!isS3Configured()) {
    console.error('S3 is not configured: set S3_ATTACHMENTS_BUCKET (and both or neither of S3_ACCESS_KEY_ID / S3_SECRET_ACCESS_KEY).')
    process.exit(2)
  }
  const args = process.argv.slice(2).filter((arg) => arg !== '--')
  const listAt = args.indexOf('--list')
  if (listAt >= 0) {
    await list(args[listAt + 1] ?? '')
    return
  }
  const ok = await check()
  console.log(ok ? 'check:s3 passed' : 'check:s3 FAILED')
  if (!ok) process.exit(1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
