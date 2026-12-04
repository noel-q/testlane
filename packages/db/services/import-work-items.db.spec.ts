/**
 * WI-151 (Import API: import Testiny's defects, requirements and their links): ImportWorkItemService against a real
 * database. Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts).
 * Run from packages/db:
 *   pnpm test:import-work-items-db
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createId } from '../src/utils/id'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()
const HERE = path.dirname(fileURLToPath(import.meta.url))

after(async () => {
  await pool?.end()
})

/** Every file the service imports, following relative imports (static walk of its module graph). */
function importGraph(entry: string): string[] {
  const seen = new Set<string>()
  const queue = [entry]
  while (queue.length > 0) {
    const file = queue.pop()!
    if (seen.has(file)) continue
    seen.add(file)
    const source = fs.readFileSync(file, 'utf8')
    for (const match of source.matchAll(/(?:\bfrom\s+|\bimport\s*\(\s*|^import\s+)'([^']+)'/gm)) {
      const spec = match[1]
      if (!spec.startsWith('.')) {
        assert.ok(!/jira/i.test(spec), `${file} imports ${spec}`)
        continue
      }
      const base = path.resolve(path.dirname(file), spec)
      const resolved = [`${base}.ts`, path.join(base, 'index.ts'), base].find((f) => fs.existsSync(f) && fs.statSync(f).isFile())
      if (resolved) queue.push(resolved)
    }
  }
  return [...seen]
}

describe('import work items (WI-151)', { skip }, () => {
  let svc: typeof import('./ImportWorkItemService')
  let createProject: typeof import('./ProjectService').createProject
  let cloneProject: typeof import('./ProjectCloneService').cloneProject
  const stamp = Date.now().toString(36)

  before(async () => {
    svc = await import('./ImportWorkItemService')
    createProject = (await import('./ProjectService')).createProject
    cloneProject = (await import('./ProjectCloneService')).cloneProject
  })

  async function newProject(tag: string): Promise<string> {
    const slug = `spec-wi-${tag}-${stamp}-${Math.random().toString(36).slice(2, 6)}`
    return (await createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug, name: slug })).id
  }

  async function rows(table: 'requirements' | 'defects', projectId: string): Promise<Array<Record<string, unknown>>> {
    const [r] = await pool!.query(`SELECT * FROM ${table} WHERE project_id = ? ORDER BY created_at, id`, [projectId])
    return r as Array<Record<string, unknown>>
  }

  async function auditCount(projectId: string, actionLike = '%'): Promise<number> {
    const [r] = await pool!.query('SELECT COUNT(*) AS n FROM audit_log WHERE project_id = ? AND action LIKE ?', [projectId, actionLike])
    return Number((r as Array<{ n: number }>)[0].n)
  }

  /** A native Jira-link row (no external pair), as the Jira link flow writes it. */
  async function nativeRequirement(projectId: string, key: string, ref: string, createdAt: string): Promise<string> {
    const id = createId()
    await pool!.query(
      `INSERT INTO requirements (id, requirement_ref, project_id, title, status, source, external_key, external_summary, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'draft', 'jira', ?, ?, ?, ?)`,
      [id, ref, projectId, `Native ${key}`, key, `Native ${key}`, createdAt, createdAt],
    )
    return id
  }

  const run = (projectId: string, items: import('./ImportWorkItemService').ImportWorkItem[]) =>
    svc.importWorkItemsBulk({ actorId: SEED_ADMIN_ID, projectId, items })

  it('never reaches Jira: no import of a Jira module, no network call', async () => {
    const files = importGraph(path.join(HERE, 'ImportWorkItemService.ts'))
    assert.ok(files.length > 3)
    for (const file of files) assert.ok(!/jira/i.test(path.relative(HERE, file)), `loads ${file}`)

    const p = await newProject('nofetch')
    const realFetch = globalThis.fetch
    globalThis.fetch = (() => {
      throw new Error('fetch called')
    }) as typeof fetch
    try {
      const out = await run(p, [{ kind: 'defect', externalSource: 'testiny', externalId: 'defect:NF-1', externalKey: 'NF-1', title: 'No fetch' }])
      assert.equal(out.created, 1)
    } finally {
      globalThis.fetch = realFetch
    }
  })

  it('creates requirements and defects with the cached fields, once per kind for a shared key', async () => {
    const p = await newProject('create')
    const author = SEED_ADMIN_ID
    const out = await run(p, [
      {
        kind: 'defect',
        externalSource: 'testiny',
        externalId: 'defect:PRJB-830',
        externalKey: 'PRJB-830',
        title: 'Login fails after password reset',
        externalUrl: 'https://jira.example.com/browse/PRJB-830',
        externalType: 'Bug',
        externalStatus: 'Done',
        createdAt: '2025-02-14T12:35:23.978Z',
        createdBy: author,
      },
      { kind: 'requirement', externalSource: 'testiny', externalId: 'requirement:PRJB-830', externalKey: 'PRJB-830', title: 'Shared key' },
      { kind: 'requirement', externalSource: 'testiny', externalId: 'requirement:PRJB-140', externalKey: 'PRJB-140' },
    ])
    assert.deepEqual([out.total, out.created, out.existing, out.errors], [3, 3, 0, 0])
    assert.deepEqual(out.items.map((i) => i.status), ['created', 'created', 'created'])
    assert.match(out.items[0].ref ?? '', /^DEF-\d+$/)
    assert.match(out.items[1].ref ?? '', /^REQ-\d+$/)
    assert.equal(out.items[0].externalId, 'defect:PRJB-830')
    assert.equal(out.items[0].matchedBy, undefined)

    const [def] = await rows('defects', p)
    assert.equal(def.id, out.items[0].id)
    assert.equal(def.source, 'jira')
    assert.equal(def.title, 'Login fails after password reset')
    assert.equal(def.external_summary, 'Login fails after password reset')
    assert.equal(def.external_key, 'PRJB-830')
    assert.equal(def.external_url, 'https://jira.example.com/browse/PRJB-830')
    assert.equal(def.external_type, 'Bug')
    assert.equal(def.external_status, 'Done')
    assert.equal(def.external_priority, null)
    assert.equal(def.external_assignee, null)
    assert.equal(def.last_synced_at, null)
    assert.equal(def.status, 'open')
    assert.equal(def.severity, 'medium')
    assert.equal(def.created_by, author)
    // The columns hold whole seconds: MySQL rounds .978 to the next second, as for every imported date.
    const sent = Date.parse('2025-02-14T12:35:23.978Z')
    assert.ok(Math.abs((def.created_at as Date).getTime() - sent) < 1000)
    assert.equal((def.updated_at as Date).getTime(), (def.created_at as Date).getTime())
    assert.equal(def.external_source, 'testiny')
    assert.equal(def.external_id, 'defect:PRJB-830')

    const reqs = await rows('requirements', p)
    assert.equal(reqs.length, 2)
    const keyOnly = reqs.find((r) => r.external_key === 'PRJB-140')!
    assert.equal(keyOnly.title, 'PRJB-140', 'no title: the key is the title')
    assert.equal(keyOnly.external_summary, null, 'a key standing in as the title is not a cached summary')
    assert.equal(keyOnly.status, 'draft')
    assert.equal(keyOnly.created_by, SEED_ADMIN_ID)

    const [audit] = await pool!.query(
      `SELECT action, entity_id, actor_id, metadata FROM audit_log WHERE project_id = ? AND action LIKE '%.jira_linked' ORDER BY action`,
      [p],
    )
    const auditRows = audit as Array<{ action: string; entity_id: string; actor_id: string; metadata: Record<string, unknown> }>
    assert.equal(auditRows.length, 3)
    const defAudit = auditRows.find((a) => a.action === 'defect.jira_linked')!
    assert.equal(defAudit.entity_id, def.id)
    assert.equal(defAudit.actor_id, SEED_ADMIN_ID)
    assert.equal(defAudit.metadata.source, 'import')
    assert.equal(defAudit.metadata.externalId, 'defect:PRJB-830')
    assert.deepEqual(defAudit.metadata.importSupplied, ['externalSource', 'externalId', 'createdAt', 'createdBy'])
    assert.match(String(defAudit.metadata.defectRef), /^DEF-\d+$/)
  })

  it('a re-sent batch answers existing by external ID and writes nothing', async () => {
    const p = await newProject('resend')
    const items: import('./ImportWorkItemService').ImportWorkItem[] = [
      { kind: 'requirement', externalSource: 'testiny', externalId: 'requirement:R-1', externalKey: 'R-1', title: 'One' },
      { kind: 'defect', externalSource: 'testiny', externalId: 'defect:D-1', externalKey: 'D-1', title: 'Two' },
    ]
    const first = await run(p, items)
    const auditBefore = await auditCount(p)
    const again = await run(p, items.map((i) => ({ ...i, title: 'Changed title', externalStatus: 'Reopened' })))
    assert.deepEqual([again.created, again.existing], [0, 2])
    for (const [i, item] of again.items.entries()) {
      assert.equal(item.status, 'existing')
      assert.equal(item.matchedBy, 'externalId')
      assert.equal(item.id, first.items[i].id)
      assert.equal(item.ref, first.items[i].ref)
    }
    assert.equal((await rows('requirements', p)).length, 1)
    assert.equal((await rows('defects', p)).length, 1)
    assert.equal((await rows('requirements', p))[0].title, 'One', 'a matched row is not rewritten')
    assert.equal(await auditCount(p), auditBefore)
  })

  it('the same key under another external ID answers existing by key', async () => {
    const p = await newProject('bykey')
    const first = await run(p, [{ kind: 'requirement', externalSource: 'testiny', externalId: 'requirement:K-1', externalKey: 'K-1' }])
    const again = await run(p, [{ kind: 'requirement', externalSource: 'testiny', externalId: 'copy-2-of-K-1', externalKey: 'k-1', title: 'X' }])
    assert.equal(again.items[0].status, 'existing')
    assert.equal(again.items[0].matchedBy, 'externalKey')
    assert.equal(again.items[0].id, first.items[0].id)
    const reqs = await rows('requirements', p)
    assert.equal(reqs.length, 1)
    assert.equal(reqs[0].external_id, 'requirement:K-1', 'the first pair stays')
  })

  it('a native row with the key is matched and left unchanged; with two, the oldest wins', async () => {
    const p = await newProject('native')
    const older = await nativeRequirement(p, 'NAT-1', 'REQ-90', '2024-01-01 00:00:00')
    await nativeRequirement(p, 'NAT-1', 'REQ-91', '2024-06-01 00:00:00')
    const solo = await nativeRequirement(p, 'NAT-2', 'REQ-92', '2024-03-01 00:00:00')
    const before = await rows('requirements', p)
    const out = await run(p, [
      { kind: 'requirement', externalSource: 'testiny', externalId: 'requirement:NAT-1', externalKey: 'NAT-1', title: 'Imported' },
      { kind: 'requirement', externalSource: 'testiny', externalId: 'requirement:NAT-2', externalKey: 'NAT-2' },
    ])
    assert.deepEqual(out.items.map((i) => [i.status, i.matchedBy, i.id]), [
      ['existing', 'externalKey', older],
      ['existing', 'externalKey', solo],
    ])
    assert.deepEqual(await rows('requirements', p), before, 'native rows unchanged: no pair, no field rewritten')
  })

  it('an item with neither title nor key, or an unknown author, fails alone', async () => {
    const p = await newProject('errors')
    const out = await run(p, [
      { kind: 'defect', externalSource: 'testiny', externalId: 'defect:none' },
      { kind: 'defect', externalSource: 'testiny', externalId: 'defect:E-1', externalKey: 'E-1', createdBy: '01ZZZZZZZZZZZZZZZZZZZZZZZZ' },
      { kind: 'defect', externalSource: 'testiny', externalId: 'defect:E-2', externalKey: 'E-2' },
      { kind: 'defect', externalSource: 'testiny', externalId: 'defect:E-3', externalKey: 'E-3', createdAt: '2999-01-01T00:00:00Z' },
    ])
    assert.deepEqual(out.items.map((i) => i.code ?? i.status), ['VALIDATION_ERROR', 'UNKNOWN_USER', 'created', 'INVALID_IMPORT_DATE'])
    assert.equal(out.errors, 3)
    assert.equal(out.items[0].externalId, 'defect:none')
    assert.equal((await rows('defects', p)).length, 1)
  })

  it("a cloned project's requirements carry no external pair", async () => {
    const p = await newProject('clone-src')
    await run(p, [{ kind: 'requirement', externalSource: 'testiny', externalId: 'requirement:C-1', externalKey: 'C-1', title: 'Cloned' }])
    const clone = await cloneProject({ actorId: SEED_ADMIN_ID, sourceProjectId: p, slug: `spec-wi-clone-${stamp}`, name: `spec-wi-clone-${stamp}` })
    const reqs = await rows('requirements', clone.id)
    assert.equal(reqs.length, 1)
    assert.equal(reqs[0].external_key, 'C-1')
    assert.equal(reqs[0].external_source, null)
    assert.equal(reqs[0].external_id, null)
  })
})

describe('import case links to work items (WI-151, R12.2)', { skip }, () => {
  let svc: typeof import('./ImportWorkItemService')
  let createProject: typeof import('./ProjectService').createProject
  let createCase: typeof import('./TestCaseService').createCase
  const stamp = Date.now().toString(36)

  before(async () => {
    svc = await import('./ImportWorkItemService')
    createProject = (await import('./ProjectService')).createProject
    createCase = (await import('./TestCaseService')).createCase
  })

  async function newProject(tag: string): Promise<string> {
    const slug = `spec-cl-${tag}-${stamp}-${Math.random().toString(36).slice(2, 6)}`
    return (await createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug, name: slug })).id
  }

  async function cases(projectId: string, n: number): Promise<string[]> {
    const ids: string[] = []
    for (let i = 0; i < n; i++) ids.push((await createCase({ actorId: SEED_ADMIN_ID, projectId, title: `Case ${i}` })).id)
    return ids
  }

  /** One requirement and one defect, made through task-01's import. */
  async function workItems(projectId: string): Promise<{ req: string; def: string; req2: string }> {
    const out = await svc.importWorkItemsBulk({
      actorId: SEED_ADMIN_ID,
      projectId,
      items: [
        { kind: 'requirement', externalSource: 'testiny', externalId: 'requirement:L-1', externalKey: 'L-1' },
        { kind: 'defect', externalSource: 'testiny', externalId: 'defect:L-2', externalKey: 'L-2' },
        { kind: 'requirement', externalSource: 'testiny', externalId: 'requirement:L-3', externalKey: 'L-3' },
      ],
    })
    return { req: out.items[0].id!, def: out.items[1].id!, req2: out.items[2].id! }
  }

  const link = (projectId: string, items: import('./ImportWorkItemService').ImportCaseWorkItemLink[], beforeWrite?: () => Promise<void>) =>
    svc.importCaseWorkItemLinksBulk({ actorId: SEED_ADMIN_ID, projectId, items, beforeWrite })

  async function count(sqlText: string, args: unknown[]): Promise<number> {
    const [r] = await pool!.query(sqlText, args)
    return Number((r as Array<{ n: number }>)[0].n)
  }
  const linkCount = (projectId: string) =>
    count(
      `SELECT (SELECT COUNT(*) FROM case_requirements cr JOIN test_cases c ON c.id = cr.test_case_id WHERE c.project_id = ?)
            + (SELECT COUNT(*) FROM case_defects cd JOIN test_cases c ON c.id = cd.test_case_id WHERE c.project_id = ?) AS n`,
      [projectId, projectId],
    )
  const linkAudits = (projectId: string) =>
    pool!.query(`SELECT action, new_value, metadata FROM audit_log WHERE project_id = ? AND action LIKE '%.case_links_imported' ORDER BY action`, [projectId])
      .then(([r]) => r as Array<{ action: string; new_value: { created: number; existing: number }; metadata: Record<string, unknown> }>)

  it('links both kinds with the sent date, one audit row per kind, and a re-send changes nothing', async () => {
    const p = await newProject('mixed')
    const [c1, c2] = await cases(p, 2)
    const w = await workItems(p)
    const items = [
      { testCaseId: c1, workItemId: w.req, kind: 'requirement' as const, createdAt: '2025-02-14T12:35:23Z' },
      { testCaseId: c2, workItemId: w.req, kind: 'requirement' as const },
      { testCaseId: c1, workItemId: w.def, kind: 'defect' as const, createdAt: '2025-02-18T09:12:00Z' },
      { testCaseId: c1, workItemId: w.req, kind: 'requirement' as const },
    ]
    const out = await link(p, items)
    assert.deepEqual(out.items.map((i) => i.status), ['created', 'created', 'created', 'existing'])
    assert.equal(out.items[3].id, out.items[0].id, 'a pair repeated in the batch is the first one')
    const [[cr]] = (await pool!.query('SELECT id, created_at FROM case_requirements WHERE test_case_id = ? AND requirement_id = ?', [c1, w.req])) as unknown as [[{ id: string; created_at: Date }]]
    assert.equal(cr.id, out.items[0].id)
    assert.equal(cr.created_at.toISOString(), '2025-02-14T12:35:23.000Z')
    const [[cd]] = (await pool!.query('SELECT created_at FROM case_defects WHERE test_case_id = ? AND defect_id = ?', [c1, w.def])) as unknown as [[{ created_at: Date }]]
    assert.equal(cd.created_at.toISOString(), '2025-02-18T09:12:00.000Z')

    const audits = await linkAudits(p)
    assert.deepEqual(audits.map((a) => [a.action, a.new_value.created, a.new_value.existing]), [
      ['defect.case_links_imported', 1, 0],
      ['requirement.case_links_imported', 2, 1],
    ])
    assert.equal(audits[0].metadata.source, 'import')
    assert.deepEqual(audits[0].metadata.importSupplied, ['createdAt'])

    const linksBefore = await linkCount(p)
    const again = await link(p, items)
    assert.deepEqual(again.items.map((i) => i.status), ['existing', 'existing', 'existing', 'existing'])
    assert.deepEqual(again.items.map((i) => i.id), out.items.map((i) => i.id))
    assert.equal(await linkCount(p), linksBefore)
    assert.equal((await linkAudits(p)).length, 2, 'no audit row when nothing was created')
  })

  it('a case of another project or a work item of the wrong kind fails alone', async () => {
    const p = await newProject('errs')
    const other = await newProject('errs-other')
    const [c1] = await cases(p, 1)
    const [foreign] = await cases(other, 1)
    const w = await workItems(p)
    const out = await link(p, [
      { testCaseId: foreign, workItemId: w.req, kind: 'requirement' },
      { testCaseId: c1, workItemId: w.def, kind: 'requirement' },
      { testCaseId: c1, workItemId: w.req, kind: 'requirement', createdAt: '2999-01-01T00:00:00Z' },
      { testCaseId: c1, workItemId: w.req2, kind: 'requirement' },
    ])
    assert.deepEqual(out.items.map((i) => i.code ?? i.status), ['CASE_NOT_FOUND', 'WORK_ITEM_NOT_FOUND', 'INVALID_IMPORT_DATE', 'created'])
    assert.equal(await linkCount(p), 1)
  })

  it('a case deleted between the read and the insert fails only its item', async () => {
    const p = await newProject('race')
    const [c1, c2, c3] = await cases(p, 3)
    const w = await workItems(p)
    const out = await link(
      p,
      [
        { testCaseId: c1, workItemId: w.req, kind: 'requirement' },
        { testCaseId: c2, workItemId: w.req, kind: 'requirement' },
        { testCaseId: c3, workItemId: w.def, kind: 'defect' },
      ],
      async () => {
        await pool!.query('DELETE FROM test_cases WHERE id = ?', [c2])
      },
    )
    assert.deepEqual(out.items.map((i) => i.code ?? i.status), ['created', 'INTERNAL', 'created'])
    assert.equal(await linkCount(p), 2)
    const audits = await linkAudits(p)
    assert.deepEqual(audits.map((a) => [a.action, a.new_value.created]), [
      ['defect.case_links_imported', 1],
      ['requirement.case_links_imported', 1],
    ])
  })

  // ---------------------------------------------------------------------------------------------------------------
  // BUG-380: a case a background job holds refuses the link (testlane-shared §1)
  // ---------------------------------------------------------------------------------------------------------------

  const heldJobIds: string[] = []
  after(async () => {
    if (heldJobIds.length > 0) await pool!.query('DELETE FROM bulk_jobs WHERE id IN (?)', [heldJobIds])
  })

  async function folderIn(projectId: string, name: string): Promise<string> {
    const id = createId()
    await pool!.query('INSERT INTO folders (id, project_id, parent_id, name) VALUES (?, ?, NULL, ?)', [id, projectId, name])
    return id
  }

  /** A job row as `job-guard.db.spec.ts` makes them (no drain picks it up for real work: it is leased to 'qa'). */
  async function holdingJob(input: { projectId: string; jobType: 'import_run' | 'import_rollback'; folderId: string }): Promise<string> {
    const id = createId()
    const payload =
      input.jobType === 'import_run'
        ? { importId: `bug380-${id}`, totalRows: 1, estimatedBatches: 1 }
        : { importId: `bug380-${id}`, scope: 'cases_and_folders', createdCaseIds: [], createdFolderIds: [input.folderId] }
    const progress = input.jobType === 'import_run' ? { folderIdByPath: { Held: input.folderId } } : null
    await pool!.query(
      `INSERT INTO bulk_jobs (id, project_id, actor_id, job_type, payload, progress_payload, status, ready, attempts, locked_at, locked_by)
       VALUES (?, ?, ?, ?, ?, ?, 'running', 1, 1, NOW(), 'qa')`,
      [id, input.projectId, SEED_ADMIN_ID, input.jobType, JSON.stringify(payload), progress ? JSON.stringify(progress) : null],
    )
    heldJobIds.push(id)
    return id
  }
  const finishJob = (id: string) => pool!.query("UPDATE bulk_jobs SET status = 'succeeded', finished_at = NOW() WHERE id = ?", [id])

  /** A held case (in folder Held) and a free one (in folder Free), with one requirement and one defect. */
  async function heldSetup(tag: string) {
    const p = await newProject(tag)
    const held = await folderIn(p, 'Held')
    const free = await folderIn(p, 'Free')
    const heldCase = (await createCase({ actorId: SEED_ADMIN_ID, projectId: p, title: 'Held case', folderId: held })).id
    const freeCase = (await createCase({ actorId: SEED_ADMIN_ID, projectId: p, title: 'Free case', folderId: free })).id
    return { p, held, free, heldCase, freeCase, w: await workItems(p) }
  }
  const isJobInProgress = (err: unknown) => (err as { code?: string }).code === 'JOB_IN_PROGRESS'

  it('BUG-380: an import_run holding a case refuses the whole call; once it ends, the same call links both', async () => {
    const { p, held, heldCase, freeCase, w } = await heldSetup('held-run')
    const jobId = await holdingJob({ projectId: p, jobType: 'import_run', folderId: held })
    const items = [
      { testCaseId: heldCase, workItemId: w.req, kind: 'requirement' as const },
      { testCaseId: freeCase, workItemId: w.def, kind: 'defect' as const },
    ]
    const linksBefore = await linkCount(p)
    const auditsBefore = (await linkAudits(p)).length
    await assert.rejects(link(p, items), isJobInProgress)
    assert.equal(await linkCount(p), linksBefore, 'nothing linked')
    assert.equal((await linkAudits(p)).length, auditsBefore, 'no audit row')
    await finishJob(jobId)
    const out = await link(p, items)
    assert.deepEqual(out.items.map((i) => i.status), ['created', 'created'])
  })

  it("WI-186 D4: the holding job's own id links its held case; another job's hold still refuses, and the route passes none", async () => {
    const { p, held, heldCase, freeCase, w } = await heldSetup('held-own')
    const own = await holdingJob({ projectId: p, jobType: 'import_run', folderId: held })
    const out = await svc.importCaseWorkItemLinksBulk({
      actorId: SEED_ADMIN_ID,
      projectId: p,
      exceptJobId: own,
      items: [
        { testCaseId: heldCase, workItemId: w.req, kind: 'requirement' },
        { testCaseId: freeCase, workItemId: w.def, kind: 'defect' },
      ],
    })
    assert.deepEqual(out.items.map((i) => i.status), ['created', 'created'])
    // A second job holding the same folder: the first job's id no longer clears the call.
    const other = await holdingJob({ projectId: p, jobType: 'import_run', folderId: held })
    await assert.rejects(
      svc.importCaseWorkItemLinksBulk({ actorId: SEED_ADMIN_ID, projectId: p, exceptJobId: own, items: [{ testCaseId: heldCase, workItemId: w.req2, kind: 'requirement' }] }),
      isJobInProgress,
    )
    // Without an exception (the HTTP route's call), the held case is refused as before.
    await finishJob(other)
    await assert.rejects(link(p, [{ testCaseId: heldCase, workItemId: w.req2, kind: 'requirement' }]), isJobInProgress)
  })

  it('BUG-380: an import_rollback holding a case refuses the same way', async () => {
    const { p, held, heldCase, w } = await heldSetup('held-rollback')
    await holdingJob({ projectId: p, jobType: 'import_rollback', folderId: held })
    await assert.rejects(link(p, [{ testCaseId: heldCase, workItemId: w.req, kind: 'requirement' }]), isJobInProgress)
  })

  it('BUG-380: the native case links refuse a held case and write nothing; a case in another folder links', async () => {
    const { p, held, heldCase, freeCase, w } = await heldSetup('held-native')
    const req = await import('./RequirementService')
    const def = await import('./DefectService')
    await holdingJob({ projectId: p, jobType: 'import_run', folderId: held })
    const linksBefore = await linkCount(p)
    await assert.rejects(req.linkRequirementToCase({ actorId: SEED_ADMIN_ID, projectId: p, caseId: heldCase, requirementId: w.req }), isJobInProgress)
    await assert.rejects(def.linkDefectToCase({ actorId: SEED_ADMIN_ID, projectId: p, caseId: heldCase, defectId: w.def }), isJobInProgress)
    assert.equal(await linkCount(p), linksBefore)
    assert.equal((await req.linkRequirementToCase({ actorId: SEED_ADMIN_ID, projectId: p, caseId: freeCase, requirementId: w.req })).created, true)
    assert.equal((await def.linkDefectToCase({ actorId: SEED_ADMIN_ID, projectId: p, caseId: freeCase, defectId: w.def })).created, true)
  })

  it("BUG-380: another project's case stays CASE_NOT_FOUND, not a 409, while this project has a held folder", async () => {
    const { p, held, w } = await heldSetup('held-other')
    const other = await newProject('held-other-2')
    const otherFolder = await folderIn(other, 'Theirs')
    const otherCase = (await createCase({ actorId: SEED_ADMIN_ID, projectId: other, title: 'Theirs', folderId: otherFolder })).id
    await holdingJob({ projectId: p, jobType: 'import_run', folderId: held })
    await holdingJob({ projectId: other, jobType: 'import_run', folderId: otherFolder })
    const out = await link(p, [{ testCaseId: otherCase, workItemId: w.req, kind: 'requirement' }])
    assert.deepEqual(out.items.map((i) => i.code ?? i.status), ['CASE_NOT_FOUND'])
  })

  it('BUG-380: linkRequirementFromJira with a held case writes nothing; without a case it writes as today; after the job, both', async () => {
    const { p, held, heldCase } = await heldSetup('held-jira')
    const req = await import('./RequirementService')
    const jobId = await holdingJob({ projectId: p, jobType: 'import_run', folderId: held })
    const jiraInput = (key: string, caseId?: string) => ({
      actorId: SEED_ADMIN_ID,
      projectId: p,
      ...(caseId ? { caseId } : {}),
      externalKey: key,
      externalUrl: `https://mock.atlassian.net/browse/${key}`,
      externalSummary: `Summary ${key}`,
      externalStatus: 'Open',
    })
    const reqRows = async (key: string) => count('SELECT COUNT(*) AS n FROM requirements WHERE project_id = ? AND external_key = ?', [p, key])
    const linkedAudits = () => count("SELECT COUNT(*) AS n FROM audit_log WHERE project_id = ? AND action = 'requirement.jira_linked'", [p])
    const auditsBefore = await linkedAudits()
    const linksBefore = await linkCount(p)
    await assert.rejects(req.linkRequirementFromJira(jiraInput('HELD-1', heldCase)), isJobInProgress)
    assert.equal(await reqRows('HELD-1'), 0, 'no requirement row')
    assert.equal(await linkedAudits(), auditsBefore, 'no requirement.jira_linked audit')
    assert.equal(await linkCount(p), linksBefore)
    const standalone = await req.linkRequirementFromJira(jiraInput('FREE-1'))
    assert.equal(standalone.link, null)
    assert.equal(await reqRows('FREE-1'), 1, 'a Jira link without a case is never refused by the guard')
    await finishJob(jobId)
    const after = await req.linkRequirementFromJira(jiraInput('HELD-1', heldCase))
    assert.equal(after.link?.created, true)
    assert.equal(await reqRows('HELD-1'), 1)
  })

  it('BUG-380: assertCanLinkRequirementCase refuses a held case, passes a free one, and is CASE_NOT_FOUND for another project', async () => {
    const { p, held, heldCase, freeCase } = await heldSetup('held-assert')
    const req = await import('./RequirementService')
    const other = await newProject('held-assert-2')
    const otherCase = (await createCase({ actorId: SEED_ADMIN_ID, projectId: other, title: 'Theirs' })).id
    await holdingJob({ projectId: p, jobType: 'import_run', folderId: held })
    await assert.rejects(req.assertCanLinkRequirementCase({ actorId: SEED_ADMIN_ID, projectId: p, caseId: heldCase }), isJobInProgress)
    const ok = await req.assertCanLinkRequirementCase({ actorId: SEED_ADMIN_ID, projectId: p, caseId: freeCase })
    assert.match(ok.caseRef, /^TC-/)
    await assert.rejects(
      req.assertCanLinkRequirementCase({ actorId: SEED_ADMIN_ID, projectId: p, caseId: otherCase }),
      (err: unknown) => (err as { code?: string }).code === 'CASE_NOT_FOUND',
    )
  })
})

describe('import defect links on results (WI-151, R12.3)', { skip }, () => {
  let svc: typeof import('./ImportWorkItemService')
  let createProject: typeof import('./ProjectService').createProject
  let createCase: typeof import('./TestCaseService').createCase
  let createRun: typeof import('./TestRunService').createRun
  const stamp = Date.now().toString(36)

  before(async () => {
    svc = await import('./ImportWorkItemService')
    createProject = (await import('./ProjectService')).createProject
    createCase = (await import('./TestCaseService')).createCase
    createRun = (await import('./TestRunService')).createRun
  })

  type Setup = { p: string; run: string; rc: string[]; def: string; defRef: string; otherRun: string; otherRc: string }

  /** A project with two cases, a run of both, an imported defect, and a second run of one case. */
  async function setup(tag: string): Promise<Setup> {
    const slug = `spec-dl-${tag}-${stamp}-${Math.random().toString(36).slice(2, 6)}`
    const p = (await createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug, name: slug })).id
    const caseIds = [
      (await createCase({ actorId: SEED_ADMIN_ID, projectId: p, title: 'A' })).id,
      (await createCase({ actorId: SEED_ADMIN_ID, projectId: p, title: 'B' })).id,
    ]
    const run = (await createRun({ projectId: p, createdBy: SEED_ADMIN_ID, name: 'Imported run', caseIds })).id
    const otherRun = (await createRun({ projectId: p, createdBy: SEED_ADMIN_ID, name: 'Other run', caseIds: [caseIds[0]] })).id
    const [rows] = await pool!.query('SELECT id, test_run_id FROM test_run_cases WHERE test_run_id IN (?, ?) ORDER BY snapshot_case_ref', [run, otherRun])
    const rcs = rows as Array<{ id: string; test_run_id: string }>
    const imported = await svc.importWorkItemsBulk({
      actorId: SEED_ADMIN_ID,
      projectId: p,
      items: [{ kind: 'defect', externalSource: 'testiny', externalId: 'defect:R-1', externalKey: 'R-1', externalUrl: 'https://jira.example.com/browse/R-1' }],
    })
    return {
      p,
      run,
      rc: rcs.filter((r) => r.test_run_id === run).map((r) => r.id),
      def: imported.items[0].id!,
      defRef: imported.items[0].ref!,
      otherRun,
      otherRc: rcs.find((r) => r.test_run_id === otherRun)!.id,
    }
  }

  const links = (testRunId: string) =>
    pool!.query(
      `SELECT l.* FROM run_defect_links l JOIN test_run_cases rc ON rc.id = l.test_run_case_id WHERE rc.test_run_id = ? ORDER BY l.linked_at, l.id`,
      [testRunId],
    ).then(([r]) => r as Array<Record<string, unknown>>)
  const linkAudits = (projectId: string) =>
    pool!.query(`SELECT entity_id, metadata, new_value FROM audit_log WHERE project_id = ? AND action = 'defect.linked'`, [projectId])
      .then(([r]) => r as Array<{ entity_id: string; metadata: Record<string, unknown>; new_value: Record<string, unknown> }>)

  const send = (s: Setup, items: import('./ImportWorkItemService').ImportRunDefectLink[], testRunId = s.run) =>
    svc.importRunDefectLinksBulk({ actorId: SEED_ADMIN_ID, projectId: s.p, testRunId, items })

  it('links by defectId and by defectRef, keeping who and when; a re-send changes nothing', async () => {
    const s = await setup('basic')
    const items = [
      { testRunCaseId: s.rc[0], defectId: s.def, linkedBy: SEED_ADMIN_ID, linkedAt: '2025-02-18T09:12:00Z' },
      { testRunCaseId: s.rc[1], defectRef: 'PRJB-3031', defectUrl: 'https://jira.example.com/browse/PRJB-3031' },
      { testRunCaseId: s.rc[0], defectId: s.def },
    ]
    const out = await send(s, items)
    assert.deepEqual(out.items.map((i) => i.status), ['created', 'created', 'existing'])
    const rows = await links(s.run)
    assert.equal(rows.length, 2)
    const internal = rows.find((r) => r.defect_id === s.def)!
    assert.equal(internal.defect_ref, s.defRef, 'the DEF-<n>, never the Jira key')
    assert.equal(internal.defect_url, 'https://jira.example.com/browse/R-1')
    assert.equal(internal.linked_by, SEED_ADMIN_ID)
    assert.equal((internal.linked_at as Date).toISOString(), '2025-02-18T09:12:00.000Z')
    const external = rows.find((r) => r.defect_id === null)!
    assert.equal(external.defect_ref, 'PRJB-3031')
    assert.equal(external.defect_url, 'https://jira.example.com/browse/PRJB-3031')

    const audits = await linkAudits(s.p)
    assert.equal(audits.length, 2, 'one defect.linked row per created link')
    const a = audits.find((x) => x.entity_id === internal.id)!
    assert.equal(a.metadata.source, 'import')
    assert.deepEqual(a.metadata.importSupplied, ['linkedBy', 'linkedAt'])
    assert.equal(a.metadata.testRunCaseId, s.rc[0])

    const again = await send(s, items)
    assert.deepEqual(again.items.map((i) => i.status), ['existing', 'existing', 'existing'])
    assert.equal((await links(s.run)).length, 2)
    assert.equal((await linkAudits(s.p)).length, 2)
  })

  it('an unlinked link re-sent stays unlinked', async () => {
    const s = await setup('unlinked')
    await send(s, [{ testRunCaseId: s.rc[0], defectRef: 'X-1' }])
    await pool!.query(`UPDATE run_defect_links SET unlinked_at = NOW(), unlinked_by = ? WHERE test_run_case_id = ?`, [SEED_ADMIN_ID, s.rc[0]])
    const again = await send(s, [{ testRunCaseId: s.rc[0], defectRef: 'x-1' }])
    assert.equal(again.items[0].status, 'existing')
    const rows = await links(s.run)
    assert.equal(rows.length, 1)
    assert.notEqual(rows[0].unlinked_at, null)
  })

  it('a run case of another run or a defect of another project fails alone', async () => {
    const s = await setup('errs')
    const other = await setup('errs-other')
    const out = await send(s, [
      { testRunCaseId: s.otherRc, defectRef: 'Y-1' },
      { testRunCaseId: s.rc[0], defectId: other.def },
      { testRunCaseId: s.rc[0], defectRef: 'Y-2', linkedBy: '01ZZZZZZZZZZZZZZZZZZZZZZZZ' },
      { testRunCaseId: s.rc[1], defectRef: 'Y-3' },
    ])
    assert.deepEqual(out.items.map((i) => i.code ?? i.status), ['CASE_NOT_FOUND', 'DEFECT_NOT_FOUND', 'UNKNOWN_USER', 'created'])
    assert.equal((await links(s.run)).length, 1)
  })

  it('a sealed run refuses the whole request and nothing is written', async () => {
    const s = await setup('sealed')
    await pool!.query(`UPDATE test_runs SET status = 'sealed' WHERE id = ?`, [s.run])
    await assert.rejects(send(s, [{ testRunCaseId: s.rc[0], defectRef: 'Z-1' }]), { code: 'RUN_NOT_EXECUTABLE' })
    assert.equal((await links(s.run)).length, 0)
    assert.equal((await linkAudits(s.p)).length, 0)
  })
})

describe('read back and import delete (WI-151, R12.4)', { skip }, () => {
  const stamp = Date.now().toString(36)

  it('the lists return the external pair for imported rows and null for native ones', async () => {
    const svc = await import('./ImportWorkItemService')
    const { createProject } = await import('./ProjectService')
    const { listRequirements } = await import('./RequirementService')
    const { listDefects } = await import('./DefectService')
    const slug = `spec-rb-${stamp}`
    const p = (await createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug, name: slug })).id
    await svc.importWorkItemsBulk({
      actorId: SEED_ADMIN_ID,
      projectId: p,
      items: [
        { kind: 'requirement', externalSource: 'testiny', externalId: 'requirement:RB-1', externalKey: 'RB-1' },
        { kind: 'defect', externalSource: 'testiny', externalId: 'defect:RB-2', externalKey: 'RB-2' },
      ],
    })
    await pool!.query(
      `INSERT INTO requirements (id, requirement_ref, project_id, title, source, external_key) VALUES (?, 'REQ-900', ?, 'Native', 'jira', 'RB-0')`,
      [createId(), p],
    )
    await pool!.query(
      `INSERT INTO defects (id, defect_ref, project_id, title, source, external_key) VALUES (?, 'DEF-900', ?, 'Native', 'jira', 'RB-00')`,
      [createId(), p],
    )
    const reqs = (await listRequirements({ actorId: SEED_ADMIN_ID, projectId: p })).requirements
    assert.deepEqual(
      reqs.map((r) => [r.externalKey, r.externalSource, r.externalId]),
      [
        ['RB-0', null, null],
        ['RB-1', 'testiny', 'requirement:RB-1'],
      ],
    )
    const defs = (await listDefects({ actorId: SEED_ADMIN_ID, projectId: p })).defects
    assert.deepEqual(
      defs.map((d) => [d.externalKey, d.externalSource, d.externalId]),
      [
        ['RB-00', null, null],
        ['RB-2', 'testiny', 'defect:RB-2'],
      ],
    )
  })

  it('the import delete removes the work items and every link to them', async () => {
    const svc = await import('./ImportWorkItemService')
    const { createProject } = await import('./ProjectService')
    const { createCase } = await import('./TestCaseService')
    const { createRun } = await import('./TestRunService')
    const { linkRequirementToCase } = await import('./RequirementService')
    const importDelete = await import('./ProjectImportDeleteService')
    const slug = `spec-del-wi-${stamp}`
    // Created with an external ID, so it is import-created (WI-91) and the import delete accepts it.
    const p = (await createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug, name: slug, externalSource: 'spec', externalId: slug })).id
    const caseIds = [
      (await createCase({ actorId: SEED_ADMIN_ID, projectId: p, title: 'A' })).id,
      (await createCase({ actorId: SEED_ADMIN_ID, projectId: p, title: 'B' })).id,
    ]
    const wi = await svc.importWorkItemsBulk({
      actorId: SEED_ADMIN_ID,
      projectId: p,
      items: [
        { kind: 'requirement', externalSource: 'testiny', externalId: 'requirement:D-1', externalKey: 'D-1' },
        { kind: 'requirement', externalSource: 'testiny', externalId: 'requirement:D-2', externalKey: 'D-2' },
        { kind: 'defect', externalSource: 'testiny', externalId: 'defect:D-3', externalKey: 'D-3' },
      ],
    })
    const [req1, req2, def] = wi.items.map((i) => i.id!)
    const links = await svc.importCaseWorkItemLinksBulk({
      actorId: SEED_ADMIN_ID,
      projectId: p,
      items: [
        { testCaseId: caseIds[0], workItemId: req1, kind: 'requirement' },
        { testCaseId: caseIds[1], workItemId: req2, kind: 'requirement' },
        { testCaseId: caseIds[0], workItemId: def, kind: 'defect' },
      ],
    })
    assert.equal(links.created, 3)
    // One native requirement, linked to a case through the native route.
    const nativeId = createId()
    await pool!.query(
      `INSERT INTO requirements (id, requirement_ref, project_id, title, source, external_key) VALUES (?, 'REQ-901', ?, 'Native', 'jira', 'NAT-9')`,
      [nativeId, p],
    )
    await linkRequirementToCase({ actorId: SEED_ADMIN_ID, projectId: p, caseId: caseIds[1], requirementId: nativeId })
    const run = (await createRun({ projectId: p, createdBy: SEED_ADMIN_ID, name: 'Run', caseIds })).id
    const [rcRows] = await pool!.query('SELECT id FROM test_run_cases WHERE test_run_id = ? ORDER BY snapshot_case_ref', [run])
    const rcIds = (rcRows as Array<{ id: string }>).map((r) => r.id)
    const rl = await svc.importRunDefectLinksBulk({
      actorId: SEED_ADMIN_ID,
      projectId: p,
      testRunId: run,
      items: [
        { testRunCaseId: rcIds[0], defectId: def },
        { testRunCaseId: rcIds[1], defectRef: 'EXT-1' },
      ],
    })
    assert.equal(rl.created, 2)

    const left = async () => {
      const q = async (sqlText: string, args: unknown[]) => Number(((await pool!.query(sqlText, args))[0] as Array<{ n: number }>)[0].n)
      return {
        requirements: await q('SELECT COUNT(*) AS n FROM requirements WHERE project_id = ?', [p]),
        defects: await q('SELECT COUNT(*) AS n FROM defects WHERE project_id = ?', [p]),
        case_requirements: await q('SELECT COUNT(*) AS n FROM case_requirements WHERE test_case_id IN (?) OR requirement_id IN (?, ?, ?)', [caseIds, req1, req2, nativeId]),
        case_defects: await q('SELECT COUNT(*) AS n FROM case_defects WHERE test_case_id IN (?) OR defect_id = ?', [caseIds, def]),
        run_defect_links: await q('SELECT COUNT(*) AS n FROM run_defect_links WHERE test_run_case_id IN (?) OR defect_id = ?', [rcIds, def]),
      }
    }
    assert.deepEqual(await left(), { requirements: 3, defects: 1, case_requirements: 3, case_defects: 1, run_defect_links: 2 })

    let last: Awaited<ReturnType<typeof importDelete.deleteImportedProjectPass>>
    for (let calls = 1; ; calls++) {
      assert.ok(calls < 50, 'the import delete never finished')
      last = await importDelete.deleteImportedProjectPass({ actorId: SEED_ADMIN_ID, projectId: p, confirmSlug: slug })
      if (last.done) break
    }
    assert.deepEqual(await left(), { requirements: 0, defects: 0, case_requirements: 0, case_defects: 0, run_defect_links: 0 })
    assert.ok(last!.done)
    if (last!.done) {
      console.log('import delete counts:', JSON.stringify(last.counts))
      assert.equal(last.counts.requirements, 3)
      assert.equal(last.counts.defects, 1)
      assert.equal(last.counts.run_defect_links, 2)
    }
  })
})
