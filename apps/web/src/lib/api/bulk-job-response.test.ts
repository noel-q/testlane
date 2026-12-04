import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { BulkJobProgress, BulkJobView } from '@testlane/db/services/bulk-job'
import { BULK_JOB_PROGRESS_KEYS, BULK_JOB_READ_ERROR_CAP, publicBulkJob } from './bulk-job-response'

function importJob(status: BulkJobView['status'], progress: BulkJobProgress): BulkJobView {
  const at = new Date('2026-11-03T10:00:00Z')
  return {
    id: '01JOB0000000000000000000001',
    projectId: '01PROJ000000000000000000001',
    actorId: '01USER000000000000000000001',
    jobType: 'import_run',
    status,
    ready: true,
    resultEntityId: null,
    lastError: null,
    progressPayload: progress,
    startedAt: at,
    finishedAt: status === 'succeeded' || status === 'failed' ? at : null,
    createdAt: at,
    updatedAt: at,
    importId: '01IMPORT00000000000000000001',
    totalRows: 3,
    rollbackScope: null,
  }
}

const errors = (n: number) => Array.from({ length: n }, (_, i) => ({ row: i + 2, message: `Row ${i + 2} failed` }))

const progress: BulkJobProgress = {
  phase: 'importing',
  processed: 5,
  total: 5,
  created: 3,
  errorCount: 2,
  createdCaseIds: ['c1', 'c2', 'c3'],
  createdFolderIds: ['f1'],
  createdFieldIds: ['x1'],
  folderIdByPath: { Smoke: 'f1' },
  foldersCreated: ['Smoke'],
  errors: errors(2),
}

describe('publicBulkJob (BUG-338)', () => {
  it('a running import sends counts only: no ids, no errors, no folder list', () => {
    const read = publicBulkJob(importJob('running', progress)).progressPayload!
    assert.equal(read.created, 3)
    assert.equal(read.errorCount, 2)
    assert.equal(read.processed, 5)
    for (const key of ['createdCaseIds', 'createdFolderIds', 'createdFieldIds', 'folderIdByPath', 'errors', 'foldersCreated']) {
      assert.equal(key in read, false, `${key} is not sent while running`)
    }
  })

  it('a queued job is treated as running', () => {
    const read = publicBulkJob(importJob('queued', progress)).progressPayload!
    assert.equal('errors' in read, false)
    assert.equal('foldersCreated' in read, false)
  })

  it('a finished import adds the errors and the folder names, still no ids', () => {
    for (const status of ['succeeded', 'failed'] as const) {
      const read = publicBulkJob(importJob(status, progress)).progressPayload!
      assert.equal((read.errors as unknown[]).length, 2)
      assert.deepEqual(read.foldersCreated, ['Smoke'])
      assert.equal(read.created, 3)
      for (const key of ['createdCaseIds', 'createdFolderIds', 'createdFieldIds', 'folderIdByPath']) {
        assert.equal(key in read, false, `${key} is never sent (${status})`)
      }
    }
  })

  it('1,200 errors: 1,000 rows sent, errorCount the true total', () => {
    const read = publicBulkJob(importJob('succeeded', { ...progress, errors: errors(1200), errorCount: 1200 })).progressPayload!
    assert.equal((read.errors as unknown[]).length, BULK_JOB_READ_ERROR_CAP)
    assert.equal(read.errorCount, 1200)
  })

  it('an unknown list field stays on the server (allow-list)', () => {
    const read = publicBulkJob(
      importJob('succeeded', { ...progress, newList: ['a', 'b'] } as BulkJobProgress),
    ).progressPayload!
    assert.equal('newList' in read, false)
  })

  it("BUG-466: a Testiny import's created plan, milestone, requirement and defect ids and its pending note stay on the server", () => {
    const recorded = {
      ...progress,
      createdPlanIds: ['p1'],
      createdMilestoneIds: ['m1'],
      createdRequirementIds: ['r1'],
      createdDefectIds: ['d1'],
      pendingCreates: { kind: 'workItems', externalIds: ['7'] },
    } as BulkJobProgress
    for (const status of ['running', 'succeeded', 'failed'] as const) {
      const read = publicBulkJob(importJob(status, recorded)).progressPayload!
      for (const key of ['createdPlanIds', 'createdMilestoneIds', 'createdRequirementIds', 'createdDefectIds', 'pendingCreates']) {
        assert.equal(key in read, false, `${status}: ${key}`)
      }
    }
  })

  it('the scalars and small objects other screens read are allowed', () => {
    for (const key of ['addToRun', 'skippedMissingRequired', 'addedCount', 'alreadyPresentCount', 'skippedUnavailable', 'transfer', 'changedCount', 'message']) {
      assert.ok((BULK_JOB_PROGRESS_KEYS as readonly string[]).includes(key), key)
    }
  })

  it('the stored progress is not changed by shaping the read', () => {
    const job = importJob('running', { ...progress })
    publicBulkJob(job)
    assert.deepEqual(job.progressPayload!.createdCaseIds, ['c1', 'c2', 'c3'])
  })

  it('reportId passes through, null when unset', () => {
    assert.equal(publicBulkJob(importJob('succeeded', progress)).reportId, null)
    assert.equal(publicBulkJob({ ...importJob('succeeded', progress), reportId: '01REPORT0000000000000000001' }).reportId, '01REPORT0000000000000000001')
  })
})

// BUG-437 (a CI pipeline polling its upload job gets counts but no summary, since BUG-338's allow-list).
describe('publicBulkJob: an automation_ingest job (BUG-437)', () => {
  const summary = (format: 'junit' | 'json') => ({
    phase: 'done',
    processed: 1200,
    total: 1200,
    created: 1200,
    errorCount: 1,
    runId: '01RUN0000000000000000000001',
    runCreated: true,
    run: { id: '01RUN0000000000000000000001', runRef: 'RUN-0003', title: 'bulk 2026-11-12 22:18 UTC', created: true },
    source: 'bulk-api',
    format,
    tests: { total: 1200, duplicates: 0, unnamed: 0 },
    cases: { created: 1200, existing: 0 },
    results: { pass: 1079, fail: 120, blocked: 0, skip: 0 },
    testErrors: [{ index: 500, test: 'Bulk › t0500', code: 'CASE_ARCHIVED', message: 'archived' }],
  })
  const automationJob = (status: BulkJobView['status'], progress: Record<string, unknown>): BulkJobView => ({
    ...importJob(status, progress as BulkJobProgress),
    jobType: 'automation_ingest',
    importId: null,
    totalRows: null,
  })

  for (const format of ['junit', 'json'] as const) {
    it(`a finished ${format} job sends its summary`, () => {
      const out = publicBulkJob(automationJob('succeeded', summary(format))).progressPayload!
      for (const key of ['run', 'source', 'format', 'tests', 'cases', 'results', 'testErrors']) {
        assert.deepEqual(out[key], summary(format)[key as keyof ReturnType<typeof summary>], key)
      }
    })
  }

  it('a running job sends counts only', () => {
    const out = publicBulkJob(automationJob('running', { ...summary('json'), phase: 'results' })).progressPayload!
    for (const key of ['run', 'source', 'format', 'tests', 'cases', 'results', 'testErrors']) assert.equal(out[key], undefined, key)
    assert.equal(out.processed, 1200)
  })

  it('testErrors is cut like errors', () => {
    const many = Array.from({ length: BULK_JOB_READ_ERROR_CAP + 5 }, (_, i) => ({ index: i, test: `t${i}`, code: 'INTERNAL', message: 'x' }))
    const out = publicBulkJob(automationJob('failed', { ...summary('junit'), testErrors: many, errorCount: many.length })).progressPayload!
    assert.equal((out.testErrors as unknown[]).length, BULK_JOB_READ_ERROR_CAP)
    assert.equal(out.errorCount, many.length)
  })
})
