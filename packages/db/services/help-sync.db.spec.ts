/**
 * N-WI-12 (Help page): the Help sync end to end against a fake BookStack client and a fake S3 (no test calls the
 * real BookStack). Untagged pages are skipped; tagged ones are stored with their images and videos; a second run
 * copies nothing; a page that loses its tag is removed with its files; one failing page makes the run `partial` and
 * keeps the others; the job lease refuses a second claim.
 * Writes data (it empties the help_* tables first), so it runs only on a disposable database.
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test --test-concurrency=1 services/help-sync.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import type { BookStackAttachment, BookStackClient, BookStackImage } from '../src/help/bookstack-client'
import { installTestDb, skipUnlessDisposable } from '../src/testing/disposable-db'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

after(async () => {
  await pool?.end()
})

const ORIGIN = 'https://bookstack.example.test'
const T1 = new Date('2026-11-01T10:00:00Z')
const T2 = new Date('2026-11-02T10:00:00Z')

interface FakePage {
  id: number
  name: string
  slug: string
  updatedAt: Date
  tags: Array<{ name: string; value: string }>
  markdown: string
  images?: BookStackImage[]
  attachments?: BookStackAttachment[]
  failExport?: boolean
}

function fakeClient(pages: FakePage[]): BookStackClient & { downloads: number } {
  const bytes = async function* () {
    yield new Uint8Array([1, 2, 3])
  }
  const client = {
    origin: ORIGIN,
    downloads: 0,
    book: async () => ({ id: 773, slug: 'testlane', name: 'Testlane' }),
    listPages: async () =>
      pages.map((p) => ({ id: p.id, name: p.name, slug: p.slug, chapterId: 1, priority: p.id, updatedAt: p.updatedAt, draft: false, template: false })),
    listChapters: async () => [{ id: 1, name: 'User guide', priority: 0 }],
    page: async (id: number) => {
      const p = pages.find((x) => x.id === id)!
      return { id, name: p.name, slug: p.slug, updatedAt: p.updatedAt, tags: p.tags }
    },
    exportMarkdown: async (id: number) => {
      const p = pages.find((x) => x.id === id)!
      if (p.failExport) throw new Error('boom')
      return p.markdown
    },
    listImages: async (id: number) => pages.find((x) => x.id === id)!.images ?? [],
    listAttachments: async (id: number) => pages.find((x) => x.id === id)!.attachments ?? [],
    downloadImage: async () => {
      client.downloads++
      return { body: bytes(), contentType: 'image/png', sizeBytes: 3 }
    },
    downloadAttachment: async () => {
      client.downloads++
      return { body: bytes(), contentType: null, sizeBytes: null }
    },
  }
  return client
}

describe('Help sync (N-WI-12)', { skip }, () => {
  let svc: typeof import('./HelpService')
  let lease: typeof import('../src/scheduler/lease')
  const stored = new Set<string>()
  const removed: string[] = []
  const storage = {
    put: async (key: string, body: AsyncIterable<Uint8Array>) => {
      let n = 0
      for await (const c of body) n += c.byteLength
      stored.add(key)
      return n
    },
    remove: async (keys: string[]) => {
      for (const k of keys) {
        stored.delete(k)
        removed.push(k)
      }
    },
  }
  const config = { origin: ORIGIN, tokenId: 'x', tokenSecret: 'y', bookId: 773 }
  const guide: FakePage = {
    id: 101,
    name: 'Running a test',
    slug: 'running-a-test',
    updatedAt: T1,
    tags: [
      { name: 'testlane-help', value: 'guide' },
      { name: 'testlane-screen', value: 'testruns' },
    ],
    markdown: `# Running\n<script>alert(1)</script>\nPress **P**. See [steps](${ORIGIN}/books/testlane/page/steps-page).\n\n[![Shot](${ORIGIN}/uploads/images/gallery/2026-11/shot.png)](${ORIGIN}/uploads/images/gallery/2026-11/shot.png)`,
    images: [
      { id: 9001, name: 'shot.png', path: '/uploads/images/gallery/2026-11/shot.png', updatedAt: T1 },
      { id: 9002, name: 'unused.png', path: '/uploads/images/gallery/2026-11/unused.png', updatedAt: T1 },
    ],
  }
  const internal: FakePage = { id: 102, name: 'Architecture', slug: 'architecture', updatedAt: T1, tags: [], markdown: 'secret' }
  const video: FakePage = {
    id: 103,
    name: 'Video: pass a case',
    slug: 'video-pass-a-case',
    updatedAt: T1,
    tags: [{ name: 'testlane-help', value: 'video' }],
    markdown: 'Transcript: press P.',
    attachments: [
      { id: 501, name: 'Pass a case.mp4', extension: 'mp4', external: false, updatedAt: T1 },
      { id: 502, name: 'pass a case.vtt', extension: 'vtt', external: false, updatedAt: T1 },
    ],
  }

  before(async () => {
    svc = await import('./HelpService')
    lease = await import('../src/scheduler/lease')
    await pool!.query('DELETE FROM help_assets')
    await pool!.query('DELETE FROM help_pages')
    await pool!.query('DELETE FROM help_sync_log')
  })

  it('stores only tagged pages, with their shown images and their video and captions', async () => {
    const client = fakeClient([guide, internal, video])
    const log = await svc.syncHelpFromBookStack({ startedVia: 'manual', config }, { client, storage })
    assert.equal(log.outcome, 'ok', JSON.stringify(log))
    assert.equal(log.pagesAdded, 2)
    assert.equal(log.assetsCopied, 2)
    assert.equal(client.downloads, 3, 'shot.png, the mp4 and its vtt; unused.png is not shown, so not copied')

    const list = await svc.listHelpPages()
    assert.deepEqual(list.pages.map((p) => p.slug).sort(), ['running-a-test', 'video-pass-a-case'])
    const page = await svc.getHelpPage('running-a-test')
    assert.deepEqual(page.screens, ['testruns'])
    assert.doesNotMatch(page.body, /script|alert|bookstack/i)
    assert.match(page.body, /!\[Shot\]\(help-asset:[0-9A-Z]{26}\)/)
    assert.match(page.body, /\[steps\]\(help-page:steps-page\)/)
    const vid = await svc.getHelpPage('video-pass-a-case')
    assert.equal(vid.videos.length, 1)
    assert.ok(vid.videos[0].captionsSrc?.endsWith('?track=captions'))
    assert.equal((await svc.listHelpPages({ screen: 'testruns' })).pages.length, 1)
  })

  it('finds a word with a snippet', async () => {
    const found = await svc.listHelpPages({ q: 'transcript' })
    assert.deepEqual(found.pages.map((p) => p.slug), ['video-pass-a-case'])
    assert.match(found.pages[0].snippet ?? '', /Transcript/)
  })

  it('copies nothing on a second run', async () => {
    const client = fakeClient([guide, internal, video])
    const log = await svc.syncHelpFromBookStack({ startedVia: 'scheduler', config }, { client, storage })
    assert.equal(log.assetsCopied, 0)
    assert.equal(log.pagesUnchanged, 2)
    assert.equal(client.downloads, 0)
  })

  it('removes a page that lost its tag, with its files', async () => {
    const before = stored.size
    const log = await svc.syncHelpFromBookStack(
      { startedVia: 'manual', config },
      { client: fakeClient([{ ...guide, tags: [], updatedAt: T2 }, internal, video]), storage },
    )
    assert.equal(log.pagesRemoved, 1)
    assert.equal(log.assetsRemoved, 1)
    assert.equal(stored.size, before - 1)
    await assert.rejects(svc.getHelpPage('running-a-test'), /not found/)
  })

  it('marks a run partial when one page fails, and keeps the others', async () => {
    const log = await svc.syncHelpFromBookStack(
      { startedVia: 'manual', config },
      { client: fakeClient([{ ...guide, failExport: true }, { ...video, updatedAt: T2 }]), storage },
    )
    assert.equal(log.outcome, 'partial')
    assert.equal(log.pagesUpdated, 1)
    assert.match(log.warnings.join('\n'), /page 101: not synced/)
    assert.equal((await svc.listHelpSyncLog()).length, 4)
  })

  it('a sync whose page list fails is `failed` and removes nothing', async () => {
    const client = fakeClient([video])
    client.listPages = async () => {
      throw new Error('down')
    }
    const log = await svc.syncHelpFromBookStack({ startedVia: 'manual', config }, { client, storage })
    assert.equal(log.outcome, 'failed')
    assert.equal((await svc.listHelpPages()).pages.length, 1)
  })

  it('the job lease refuses a second claim until it is free', async () => {
    const key = `spec.help-lease.${Date.now()}`
    assert.equal(await lease.claimJobLease(key, 5), true)
    assert.equal(await lease.claimJobLease(key, 5), false)
    await pool!.query('DELETE FROM scheduler_jobs WHERE job_key = ?', [key])
  })
})
