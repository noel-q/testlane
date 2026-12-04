/**
 * N-BUG-24: linking a Jira issue that is already a defect in the project reuses that defect (the oldest, if duplicates
 * exist) instead of inserting a second one, and never makes a second active link from one run case to it. Only the link
 * action reuses (`reuseExisting`); Create in Jira always makes a new row.
 * Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts).
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/defect-jira-link.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createId } from '../src/utils/id'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

describe('a Jira link reuses the project defect with that key (N-BUG-24)', { skip }, () => {
  let def: typeof import('./DefectService')
  let createCase: typeof import('./TestCaseService').createCase
  let createProject: typeof import('./ProjectService').createProject
  const stamp = Date.now().toString(36)

  before(async () => {
    def = await import('./DefectService')
    createCase = (await import('./TestCaseService')).createCase
    createProject = (await import('./ProjectService')).createProject
  })

  after(async () => {
    await pool?.end()
  })

  async function q<T = Record<string, unknown>>(query: string, params: unknown[] = []): Promise<T[]> {
    const [rows] = await pool!.query(query, params)
    return rows as T[]
  }
  const n = async (query: string, params: unknown[] = []) => Number(Object.values((await q(query, params))[0]!)[0])

  async function newProject(tag: string): Promise<string> {
    const slug = `spec-${tag}-${stamp}-${Math.random().toString(36).slice(2, 6)}`
    return (await createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug, name: slug })).id
  }

  let runNo = 1
  /** An active run with one failed run case. */
  async function failedExecution(projectId: string): Promise<{ testRunId: string; testRunCaseId: string }> {
    const testCaseId = (await createCase({ actorId: SEED_ADMIN_ID, projectId, title: `Case ${runNo}` })).id
    const testRunId = createId()
    const testRunCaseId = createId()
    await q("INSERT INTO test_runs (id, run_ref, project_id, title, status) VALUES (?, ?, ?, ?, 'active')", [
      testRunId,
      `RUN-S${runNo}`,
      projectId,
      `Run ${runNo}`,
    ])
    await q(
      `INSERT INTO test_run_cases (id, test_run_id, test_case_id, snapshot_case_ref, snapshot_title, snapshot_priority, snapshot_type, status)
       VALUES (?, ?, ?, ?, 'Failed case', 'medium', 'functional', 'fail')`,
      [testRunCaseId, testRunId, testCaseId, `TC-S${runNo}`],
    )
    runNo += 1
    return { testRunId, testRunCaseId }
  }

  const jira = (
    projectId: string,
    key: string,
    extra: { run?: { testRunId: string; testRunCaseId: string }; reuseExisting?: boolean; summary?: string } = {},
  ) => ({
    actorId: SEED_ADMIN_ID,
    projectId,
    ...(extra.run ?? {}),
    externalKey: key,
    externalUrl: `https://mock.atlassian.net/browse/${key}`,
    externalSummary: extra.summary ?? `Summary ${key}`,
    externalStatus: 'Open',
    title: extra.summary ?? `Summary ${key}`,
    reuseExisting: extra.reuseExisting ?? true,
  })

  const rowsFor = (projectId: string, key: string) =>
    n('SELECT COUNT(*) FROM defects WHERE project_id = ? AND external_key = ?', [projectId, key])
  const activeLinks = (defectId: string, testRunCaseId?: string) =>
    n(
      `SELECT COUNT(*) FROM run_defect_links WHERE defect_id = ? AND unlinked_at IS NULL${testRunCaseId ? ' AND test_run_case_id = ?' : ''}`,
      testRunCaseId ? [defectId, testRunCaseId] : [defectId],
    )
  const jiraLinkedAudits = (projectId: string) =>
    n("SELECT COUNT(*) FROM audit_log WHERE project_id = ? AND action = 'defect.jira_linked'", [projectId])

  it('a second link of the same key to another run case returns the first defect with two active links', async () => {
    const p = await newProject('def-reuse-run')
    const a = await failedExecution(p)
    const b = await failedExecution(p)
    const first = await def.linkDefectFromJira(jira(p, 'MOCK-301', { run: a }))
    assert.equal(first.reused, false)
    const audits = await jiraLinkedAudits(p)
    const second = await def.linkDefectFromJira(jira(p, 'MOCK-301', { run: b, summary: 'Renamed in Jira' }))
    assert.equal(second.reused, true)
    assert.equal(second.defect.id, first.defect.id)
    assert.equal(second.link?.testRunCaseId, b.testRunCaseId)
    assert.equal(await rowsFor(p, 'MOCK-301'), 1)
    assert.equal(await activeLinks(first.defect.id), 2)
    assert.equal(await jiraLinkedAudits(p), audits, 'no defect.jira_linked audit on reuse')
    assert.equal(second.defect.externalSummary, 'Renamed in Jira', 'the cached snapshot is refreshed')
  })

  it('the same run case twice keeps one active link and writes no second defect.linked', async () => {
    const p = await newProject('def-reuse-same')
    const a = await failedExecution(p)
    const first = await def.linkDefectFromJira(jira(p, 'MOCK-310', { run: a }))
    const second = await def.linkDefectFromJira(jira(p, 'MOCK-310', { run: a }))
    assert.equal(second.reused, true)
    assert.equal(second.link?.id, first.link?.id, 'the existing active link is returned')
    assert.equal(await activeLinks(first.defect.id, a.testRunCaseId), 1)
    assert.equal(await n("SELECT COUNT(*) FROM audit_log WHERE project_id = ? AND action = 'defect.linked'", [p]), 1)
  })

  it('an unlinked link stays unlinked and a new active link is made', async () => {
    const p = await newProject('def-reuse-unlinked')
    const a = await failedExecution(p)
    const first = await def.linkDefectFromJira(jira(p, 'MOCK-315', { run: a }))
    await q('UPDATE run_defect_links SET unlinked_at = NOW() WHERE id = ?', [first.link!.id])
    const second = await def.linkDefectFromJira(jira(p, 'MOCK-315', { run: a }))
    assert.equal(second.reused, true)
    assert.notEqual(second.link?.id, first.link?.id)
    assert.equal(await activeLinks(first.defect.id, a.testRunCaseId), 1)
    assert.equal(await n('SELECT COUNT(*) FROM run_defect_links WHERE id = ? AND unlinked_at IS NOT NULL', [first.link!.id]), 1)
  })

  it('with no run case it returns the existing defect and adds no row', async () => {
    const p = await newProject('def-reuse-norun')
    const first = await def.linkDefectFromJira(jira(p, 'MOCK-320'))
    const second = await def.linkDefectFromJira(jira(p, 'MOCK-320'))
    assert.equal(second.reused, true)
    assert.equal(second.link, null)
    assert.equal(second.defect.id, first.defect.id)
    assert.equal(await rowsFor(p, 'MOCK-320'), 1)
  })

  it('with two existing rows for a key, the oldest is reused and both stay', async () => {
    const p = await newProject('def-reuse-oldest')
    const older = createId()
    const newer = createId()
    await q(
      `INSERT INTO defects (id, defect_ref, project_id, title, status, severity, source, external_key, created_at)
       VALUES (?, 'DEF-901', ?, 'Newer', 'open', 'medium', 'jira', 'MOCK-330', '2026-01-02 00:00:00'),
              (?, 'DEF-900', ?, 'Older', 'open', 'medium', 'jira', 'MOCK-330', '2026-01-01 00:00:00')`,
      [newer, p, older, p],
    )
    const out = await def.linkDefectFromJira(jira(p, 'MOCK-330', { run: await failedExecution(p) }))
    assert.equal(out.reused, true)
    assert.equal(out.defect.id, older)
    assert.equal(await rowsFor(p, 'MOCK-330'), 2, 'existing duplicates are left as they are')
  })

  it('without reuseExisting (the create path) a new row is still made', async () => {
    const p = await newProject('def-create')
    const first = await def.linkDefectFromJira(jira(p, 'MOCK-340'))
    const created = await def.linkDefectFromJira(jira(p, 'MOCK-340', { reuseExisting: false }))
    assert.equal(created.reused, false)
    assert.notEqual(created.defect.id, first.defect.id)
    assert.equal(await rowsFor(p, 'MOCK-340'), 2)
  })

  it('a run in the Recycle Bin still refuses before anything is written', async () => {
    const p = await newProject('def-bin')
    const a = await failedExecution(p)
    const b = await failedExecution(p)
    const first = await def.linkDefectFromJira(jira(p, 'MOCK-350', { run: a }))
    await q('UPDATE test_runs SET recycled_at = NOW() WHERE id = ?', [b.testRunId])
    const audits = await n('SELECT COUNT(*) FROM audit_log WHERE project_id = ?', [p])
    const updatedAt = await q<{ updated_at: Date }>('SELECT updated_at FROM defects WHERE id = ?', [first.defect.id])
    await assert.rejects(
      def.linkDefectFromJira(jira(p, 'MOCK-350', { run: b, summary: 'Must not be written' })),
      (err: unknown) => (err as { code?: string }).code === 'RUN_IN_RECYCLE_BIN',
    )
    await assert.rejects(
      def.linkDefectFromJira(jira(p, 'MOCK-351', { run: b })),
      (err: unknown) => (err as { code?: string }).code === 'RUN_IN_RECYCLE_BIN',
    )
    assert.equal(await rowsFor(p, 'MOCK-350'), 1)
    assert.equal(await rowsFor(p, 'MOCK-351'), 0)
    assert.equal(await activeLinks(first.defect.id, b.testRunCaseId), 0)
    assert.equal(await n('SELECT COUNT(*) FROM audit_log WHERE project_id = ?', [p]), audits)
    const after = await q<{ updated_at: Date; external_summary: string }>('SELECT updated_at, external_summary FROM defects WHERE id = ?', [first.defect.id])
    assert.equal(after[0]!.external_summary, 'Summary MOCK-350', 'the snapshot is not refreshed on a refused link')
    assert.equal(String(after[0]!.updated_at), String(updatedAt[0]!.updated_at))
  })
})
