/**
 * N-BUG-23: linking a Jira issue that is already a requirement in the project reuses that requirement (the oldest, if
 * duplicates exist) instead of inserting a second one. Only the link action reuses (`reuseExisting`); Create in Jira
 * always makes a new row.
 * Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts).
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/requirement-jira-link.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createId } from '../src/utils/id'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

describe('a Jira link reuses the project requirement with that key (N-BUG-23)', { skip }, () => {
  let req: typeof import('./RequirementService')
  let createCase: typeof import('./TestCaseService').createCase
  let createProject: typeof import('./ProjectService').createProject
  const stamp = Date.now().toString(36)

  before(async () => {
    req = await import('./RequirementService')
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
  const newCase = async (projectId: string, title: string) =>
    (await createCase({ actorId: SEED_ADMIN_ID, projectId, title })).id

  const jira = (projectId: string, key: string, extra: { caseId?: string; reuseExisting?: boolean; summary?: string } = {}) => ({
    actorId: SEED_ADMIN_ID,
    projectId,
    ...(extra.caseId ? { caseId: extra.caseId } : {}),
    externalKey: key,
    externalUrl: `https://mock.atlassian.net/browse/${key}`,
    externalSummary: extra.summary ?? `Summary ${key}`,
    externalStatus: 'Open',
    title: extra.summary ?? `Summary ${key}`,
    reuseExisting: extra.reuseExisting ?? true,
  })

  const rowsFor = (projectId: string, key: string) =>
    n('SELECT COUNT(*) FROM requirements WHERE project_id = ? AND external_key = ?', [projectId, key])
  const linksFor = (requirementId: string) =>
    n('SELECT COUNT(*) FROM case_requirements WHERE requirement_id = ?', [requirementId])
  const jiraLinkedAudits = (projectId: string) =>
    n("SELECT COUNT(*) FROM audit_log WHERE project_id = ? AND action = 'requirement.jira_linked'", [projectId])

  it('a second link of the same key with a case returns the first requirement and adds no row or jira_linked audit', async () => {
    const p = await newProject('req-reuse-case')
    const caseA = await newCase(p, 'A')
    const caseB = await newCase(p, 'B')
    const first = await req.linkRequirementFromJira(jira(p, 'MOCK-203', { caseId: caseA }))
    assert.equal(first.reused, false)
    const audits = await jiraLinkedAudits(p)
    const second = await req.linkRequirementFromJira(jira(p, 'MOCK-203', { caseId: caseB, summary: 'Renamed in Jira' }))
    assert.equal(second.reused, true)
    assert.equal(second.requirement.id, first.requirement.id)
    assert.equal(second.link?.created, true)
    assert.equal(await rowsFor(p, 'MOCK-203'), 1)
    assert.equal(await linksFor(first.requirement.id), 2, 'two cases share one requirement')
    assert.equal(await jiraLinkedAudits(p), audits, 'no requirement.jira_linked audit on reuse')
    assert.equal(second.requirement.externalSummary, 'Renamed in Jira', 'the cached snapshot is refreshed')
  })

  it('a second link with no case returns the existing requirement and adds no row', async () => {
    const p = await newProject('req-reuse-nocase')
    const first = await req.linkRequirementFromJira(jira(p, 'MOCK-210'))
    const second = await req.linkRequirementFromJira(jira(p, 'MOCK-210'))
    assert.equal(second.reused, true)
    assert.equal(second.link, null)
    assert.equal(second.requirement.id, first.requirement.id)
    assert.equal(await rowsFor(p, 'MOCK-210'), 1)
  })

  it('linking the same case twice leaves one link', async () => {
    const p = await newProject('req-reuse-same')
    const c = await newCase(p, 'Same')
    const first = await req.linkRequirementFromJira(jira(p, 'MOCK-220', { caseId: c }))
    const second = await req.linkRequirementFromJira(jira(p, 'MOCK-220', { caseId: c }))
    assert.equal(second.reused, true)
    assert.equal(second.link?.created, false)
    assert.equal(await linksFor(first.requirement.id), 1)
    assert.equal(await n("SELECT COUNT(*) FROM audit_log WHERE project_id = ? AND action = 'requirement.linked'", [p]), 1)
  })

  it('with two existing rows for a key, the oldest is reused and both stay', async () => {
    const p = await newProject('req-reuse-oldest')
    const older = createId()
    const newer = createId()
    await q(
      `INSERT INTO requirements (id, requirement_ref, project_id, title, status, source, external_key, created_at)
       VALUES (?, 'REQ-901', ?, 'Newer', 'draft', 'jira', 'MOCK-230', '2026-01-02 00:00:00'),
              (?, 'REQ-900', ?, 'Older', 'draft', 'jira', 'MOCK-230', '2026-01-01 00:00:00')`,
      [newer, p, older, p],
    )
    const out = await req.linkRequirementFromJira(jira(p, 'MOCK-230', { caseId: await newCase(p, 'C') }))
    assert.equal(out.reused, true)
    assert.equal(out.requirement.id, older)
    assert.equal(await rowsFor(p, 'MOCK-230'), 2, 'existing duplicates are left as they are')
  })

  it('without reuseExisting (the create path) a new row is still made', async () => {
    const p = await newProject('req-create')
    const first = await req.linkRequirementFromJira(jira(p, 'MOCK-240'))
    const created = await req.linkRequirementFromJira(jira(p, 'MOCK-240', { reuseExisting: false }))
    assert.equal(created.reused, false)
    assert.notEqual(created.requirement.id, first.requirement.id)
    assert.equal(await rowsFor(p, 'MOCK-240'), 2)
  })

  it('an obsolete requirement is reused and stays obsolete', async () => {
    const p = await newProject('req-obsolete')
    const first = await req.linkRequirementFromJira(jira(p, 'MOCK-250'))
    await q("UPDATE requirements SET status = 'obsolete' WHERE id = ?", [first.requirement.id])
    const out = await req.linkRequirementFromJira(jira(p, 'MOCK-250', { caseId: await newCase(p, 'D') }))
    assert.equal(out.reused, true)
    assert.equal(out.requirement.id, first.requirement.id)
    assert.equal(out.requirement.status, 'obsolete')
  })

  it('a key in another project is not reused', async () => {
    const p1 = await newProject('req-other-1')
    const p2 = await newProject('req-other-2')
    const inP1 = await req.linkRequirementFromJira(jira(p1, 'MOCK-260'))
    const inP2 = await req.linkRequirementFromJira(jira(p2, 'MOCK-260'))
    assert.equal(inP2.reused, false)
    assert.notEqual(inP2.requirement.id, inP1.requirement.id)
  })
})
