/**
 * WI-105: `findActiveRunCreateJob` finds the queued or running run_create job that carries an import id,
 * so `POST /api/runs` answers a quick re-send with that job instead of queuing a second one.
 * Writes jobs, so it runs only on a disposable database (src/testing/disposable-db.ts).
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/run-create-resend.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

describe('a re-sent run create finds the job already creating it (WI-105)', { skip }, () => {
  let svc: typeof import('./BulkJobService')
  let projectA: string
  let projectB: string
  const jobIds: string[] = []
  const tag = Date.now().toString(36)

  before(async () => {
    svc = await import('./BulkJobService')
    const { createProject } = await import('./ProjectService')
    const make = async (name: string) =>
      (await createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug: `spec-${name}-${tag}`, name: `spec-${name}-${tag}` })).id
    projectA = await make('resend-a')
    projectB = await make('resend-b')
  })

  after(async () => {
    if (jobIds.length > 0) await pool!.query('DELETE FROM bulk_jobs WHERE id IN (?)', [jobIds])
    await pool?.end()
  })

  // `ready: false` keeps a running server's drain from claiming the rows while the spec reads them.
  async function job(input: {
    projectId: string
    externalId: string
    status?: 'queued' | 'running' | 'succeeded'
    jobType?: 'run_create' | 'run_duplicate'
  }): Promise<string> {
    const queued = await svc.enqueueBulkJob({
      projectId: input.projectId,
      actorId: SEED_ADMIN_ID,
      jobType: input.jobType ?? 'run_create',
      ready: false,
      payload: { projectId: input.projectId, name: 'Resend spec', caseIds: [], externalSource: 'testiny', externalId: input.externalId },
    })
    jobIds.push(queued.id)
    if (input.status && input.status !== 'queued') {
      await pool!.query('UPDATE bulk_jobs SET status = ? WHERE id = ?', [input.status, queued.id])
    }
    return queued.id
  }

  const find = (projectId: string, externalId: string, externalSource = 'testiny') =>
    svc.findActiveRunCreateJob({ projectId, ref: { externalSource, externalId } })

  it('finds a queued run_create job with the pair, comparing the id case-insensitively', async () => {
    const id = await job({ projectId: projectA, externalId: `TR-Queued-${tag}` })
    assert.deepEqual(await find(projectA, `TR-Queued-${tag}`), { id, status: 'queued', actorId: SEED_ADMIN_ID })
    assert.equal((await find(projectA, `tr-queued-${tag}`))?.id, id)
    assert.equal((await find(projectA, `TR-Queued-${tag}`, 'TESTINY'))?.id, id)
  })

  it('finds a running one, and a run_duplicate job', async () => {
    const running = await job({ projectId: projectA, externalId: `TR-Running-${tag}`, status: 'running' })
    assert.deepEqual(await find(projectA, `TR-Running-${tag}`), { id: running, status: 'running', actorId: SEED_ADMIN_ID })
    const duplicate = await job({ projectId: projectA, externalId: `TR-Dup-${tag}`, jobType: 'run_duplicate' })
    assert.equal((await find(projectA, `TR-Dup-${tag}`))?.id, duplicate)
  })

  it('does not find a succeeded job, another project\'s, or another pair\'s', async () => {
    await job({ projectId: projectA, externalId: `TR-Done-${tag}`, status: 'succeeded' })
    assert.equal(await find(projectA, `TR-Done-${tag}`), null)
    await job({ projectId: projectB, externalId: `TR-Other-project-${tag}` })
    assert.equal(await find(projectA, `TR-Other-project-${tag}`), null)
    await job({ projectId: projectA, externalId: `TR-Pair-${tag}` })
    assert.equal(await find(projectA, `TR-Pair-${tag}-2`), null)
    assert.equal(await find(projectA, `TR-Pair-${tag}`, 'jira'), null)
  })
})
