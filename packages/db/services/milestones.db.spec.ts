/**
 * N-WI-21 part 1 (milestones: Testiny parity, model and API): MilestoneService against a real database.
 * Task-01: the `MS-<n>` ref (next per project, concurrent creates distinct, an import re-send mints none), the start and
 * due date-times and the legacy `dueDate`, the derived status, the run counts (manual, automated, recycled left out,
 * archived counted), the list's `status`, `q`, `sort`, `order` and `counts`, and the detail GET with its permissions.
 * Tasks 02 and 03 add to this file.
 * Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts).
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/milestones.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createId } from '../src/utils/id'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

after(async () => {
  await pool?.end()
})

describe('milestones (N-WI-21 part 1)', { skip }, () => {
  let svc: typeof import('./MilestoneService')
  let InsufficientPermissionsError: typeof import('../src/rbac/assert-min-role').InsufficientPermissionsError
  const stamp = Date.now().toString(36)
  const ids = { viewer: createId(), outsider: createId() }
  const role: Record<string, string> = {}
  let projectId = ''
  let otherProjectId = ''
  const admin = SEED_ADMIN_ID

  async function counter(project: string): Promise<number | null> {
    const [rows] = (await pool!.query("SELECT next_value FROM ref_counters WHERE project_id = ? AND entity_type = 'milestone'", [
      project,
    ])) as unknown as [Array<{ next_value: number }>]
    return rows[0]?.next_value ?? null
  }

  async function serviceError(fn: () => Promise<unknown>, code: string): Promise<void> {
    await assert.rejects(fn, (err: unknown) => err instanceof svc.MilestoneServiceError && err.code === code)
  }

  before(async () => {
    svc = await import('./MilestoneService')
    ;({ InsufficientPermissionsError } = await import('../src/rbac/assert-min-role'))
    const [rows] = (await pool!.query('SELECT id, name FROM role_definitions WHERE org_id = ? AND is_built_in = 1', [
      SEED_ORG_ID,
    ])) as unknown as [Array<{ id: string; name: string }>]
    for (const r of rows) role[r.name] = r.id

    const { createProject } = await import('./ProjectService')
    projectId = (await createProject({ actorId: admin, orgId: SEED_ORG_ID, slug: `spec-ms-${stamp}`, name: `Spec MS ${stamp}` })).id
    otherProjectId = (
      await createProject({ actorId: admin, orgId: SEED_ORG_ID, slug: `spec-ms-o-${stamp}`, name: `Spec MS other ${stamp}` })
    ).id

    const user = (id: string, tag: string) =>
      pool!.query('INSERT INTO users (id, org_id, email, name, role_definition_id, is_active) VALUES (?, ?, ?, ?, ?, 1)', [
        id,
        SEED_ORG_ID,
        `spec-ms-${tag}-${stamp}@example.test`,
        `Spec MS ${tag}`,
        role.Viewer!,
      ])
    await user(ids.viewer, 'viewer')
    await user(ids.outsider, 'outsider')
    await pool!.query('INSERT INTO project_roles (id, project_id, user_id, role_definition_id) VALUES (?, ?, ?, ?)', [
      createId(),
      projectId,
      ids.viewer,
      role.Viewer!,
    ])
  })

  after(async () => {
    const mine = [projectId, otherProjectId].filter(Boolean)
    // Runs restrict a project delete: they go first. Milestones and ref_counters cascade with the project.
    await pool!.query('DELETE FROM test_runs WHERE project_id IN (?)', [mine])
    await pool!.query('DELETE FROM projects WHERE id IN (?)', [mine])
    await pool!.query('DELETE FROM users WHERE id IN (?)', [Object.values(ids)])
  })

  describe('MS-<n> ref', () => {
    it('gives a new milestone the next MS-<n> of its project, per project', async () => {
      const first = await svc.createMilestone({ actorId: admin, projectId, title: 'Ref one' })
      const second = await svc.createMilestone({ actorId: admin, projectId, title: 'Ref two' })
      const other = await svc.createMilestone({ actorId: admin, projectId: otherProjectId, title: 'Other one' })
      const n = Number(first.ref.slice(3))
      assert.match(first.ref, /^MS-\d+$/)
      assert.equal(second.ref, `MS-${n + 1}`)
      assert.equal(other.ref, 'MS-1')
      assert.equal(await counter(projectId), n + 2)
    })

    it('gives two concurrent creates different refs', async () => {
      const [a, b] = await Promise.all([
        svc.createMilestone({ actorId: admin, projectId, title: 'Concurrent A' }),
        svc.createMilestone({ actorId: admin, projectId, title: 'Concurrent B' }),
      ])
      assert.notEqual(a.ref, b.ref)
      assert.equal(Math.abs(Number(a.ref.slice(3)) - Number(b.ref.slice(3))), 1)
    })

    it('returns the existing milestone on an import re-send and mints no ref', async () => {
      const pair = { externalSource: 'testiny', externalId: `ms-${stamp}` }
      const created = await svc.createMilestone({ actorId: admin, projectId, title: 'Imported', ...pair })
      const before = await counter(projectId)
      const again = await svc.createMilestone({ actorId: admin, projectId, title: 'Imported again', ...pair })
      assert.equal(again.existing, true)
      assert.equal(again.id, created.id)
      assert.equal(again.ref, created.ref)
      assert.equal(await counter(projectId), before)
    })
  })

  describe('dates and status', () => {
    it('stores dueAt in UTC and derives dueDate from it', async () => {
      const m = await svc.createMilestone({ actorId: admin, projectId, title: 'Due at', dueAt: '2026-12-31T17:30:00+01:00' })
      assert.equal(m.dueAt?.toISOString(), '2026-12-31T16:30:00.000Z')
      assert.equal(m.dueDate, '2026-12-31')
    })

    it('cuts a fraction of a second off instead of letting MySQL round 23:59:59.999Z into the next day', async () => {
      const m = await svc.createMilestone({
        actorId: admin,
        projectId,
        title: 'Last millisecond',
        startAt: '2026-12-01T00:00:00.999Z',
        dueAt: '2026-12-31T23:59:59.999Z',
      })
      assert.equal(m.dueAt?.toISOString(), '2026-12-31T23:59:59.000Z')
      assert.equal(m.dueDate, '2026-12-31')
      assert.equal(m.startAt?.toISOString(), '2026-12-01T00:00:00.000Z')
      const patched = await svc.updateMilestone({ actorId: admin, projectId, milestoneId: m.id, patch: { dueAt: '2027-01-31T23:59:59.500Z' } })
      assert.equal(patched.dueAt?.toISOString(), '2027-01-31T23:59:59.000Z')
      assert.equal(patched.dueDate, '2027-01-31')
    })

    it('stores a legacy dueDate as that day 00:00:00Z', async () => {
      const m = await svc.createMilestone({ actorId: admin, projectId, title: 'Due date', dueDate: '2026-12-31' })
      assert.equal(m.dueAt?.toISOString(), '2026-12-31T00:00:00.000Z')
      assert.equal(m.dueDate, '2026-12-31')
    })

    it('refuses dueAt and dueDate together (VALIDATION_ERROR, 400)', async () => {
      await serviceError(
        () => svc.createMilestone({ actorId: admin, projectId, title: 'Both', dueAt: '2026-12-31T00:00:00Z', dueDate: '2026-12-31' }),
        'VALIDATION_ERROR',
      )
      const m = await svc.createMilestone({ actorId: admin, projectId, title: 'Patch both' })
      await serviceError(
        () =>
          svc.updateMilestone({
            actorId: admin,
            projectId,
            milestoneId: m.id,
            patch: { dueAt: '2026-12-31T00:00:00Z', dueDate: '2026-12-31' },
          }),
        'VALIDATION_ERROR',
      )
    })

    it('round-trips startAt and clears it with PATCH { startAt: null }', async () => {
      const m = await svc.createMilestone({ actorId: admin, projectId, title: 'Start', startAt: '2026-12-01T09:15:00Z' })
      assert.equal(m.startAt?.toISOString(), '2026-12-01T09:15:00.000Z')
      const read = await svc.getMilestone({ actorId: admin, projectId, milestoneId: m.id })
      assert.equal(read.startAt?.toISOString(), '2026-12-01T09:15:00.000Z')
      const cleared = await svc.updateMilestone({ actorId: admin, projectId, milestoneId: m.id, patch: { startAt: null } })
      assert.equal(cleared.startAt, null)
    })

    it('gives a new milestone status active and no closed stamp, and no start date by default', async () => {
      const m = await svc.createMilestone({ actorId: admin, projectId, title: 'Fresh' })
      assert.equal(m.status, 'active')
      assert.equal(m.closedAt, null)
      assert.equal(m.closedBy, null)
      assert.equal(m.closedByName, null)
      assert.equal(m.startAt, null)
    })
  })

  describe('run counts', () => {
    it('counts manual and automated runs apart, leaves a recycled run out and counts an archived one', async () => {
      const m = await svc.createMilestone({ actorId: admin, projectId, title: 'Counted' })
      const run = (tag: string, extra: { automated?: boolean; status?: string; recycled?: boolean }) =>
        pool!.query(
          'INSERT INTO test_runs (id, run_ref, project_id, title, status, is_automated, recycled_at, milestone_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          [
            createId(),
            `TR-MS${tag}-${stamp}`.slice(0, 20),
            projectId,
            `Spec MS run ${tag}`,
            extra.status ?? 'active',
            extra.automated ? 1 : 0,
            extra.recycled ? new Date() : null,
            m.id,
          ],
        )
      await run('m', {})
      await run('a', { automated: true })
      await run('r', { status: 'archived', recycled: true })
      await run('x', { status: 'archived' })
      const read = await svc.getMilestone({ actorId: admin, projectId, milestoneId: m.id })
      assert.deepEqual(read.runs, { total: 3, manual: 2, automated: 1 })
      assert.equal(read.runCount, read.runs.total)
    })
  })

  describe('list', () => {
    let listProject = ''
    const made: Record<string, import('./MilestoneService').MilestoneIO> = {}

    before(async () => {
      const { createProject } = await import('./ProjectService')
      listProject = (
        await createProject({ actorId: admin, orgId: SEED_ORG_ID, slug: `spec-ms-l-${stamp}`, name: `Spec MS list ${stamp}` })
      ).id
      const make = (key: string, input: Partial<import('./MilestoneService').CreateMilestoneInput>) =>
        svc.createMilestone({ actorId: admin, projectId: listProject, title: key, ...input }).then((m) => (made[key] = m))
      // Created in this order: MS-1 … MS-5. Dates chosen so each sort gives a different order.
      await make('Charlie', { dueAt: '2026-12-20T00:00:00Z', startAt: '2026-12-05T00:00:00Z' })
      await make('alpha', { dueAt: '2026-12-10T00:00:00Z' })
      await make('Bravo', { startAt: '2026-12-01T00:00:00Z' })
      await make('Delta', { dueAt: '2026-12-10T00:00:00Z', startAt: '2026-12-09T00:00:00Z' })
      await make('Echo', {})
      await pool!.query('UPDATE milestones SET closed_at = ?, closed_by = ? WHERE id = ?', [new Date(), admin, made.Delta!.id])
    })

    after(async () => {
      await pool!.query('DELETE FROM projects WHERE id = ?', [listProject])
    })

    const list = (query: import('./MilestoneService').MilestoneQuery = {}) =>
      svc.listMilestones({ actorId: admin, projectId: listProject, ...query })
    const titles = async (query: import('./MilestoneService').MilestoneQuery = {}) =>
      (await list(query)).milestones.map((m) => m.title)

    it('derives closed from closed_at, with the closer named', async () => {
      const delta = (await list()).milestones.find((m) => m.title === 'Delta')!
      assert.equal(delta.status, 'closed')
      assert.equal(delta.closedBy, admin)
      assert.ok(delta.closedByName)
    })

    it('status=open leaves out the closed milestone, status=closed keeps only it', async () => {
      assert.deepEqual((await titles({ status: 'open' })).sort(), ['Bravo', 'Charlie', 'Echo', 'alpha'])
      assert.deepEqual(await titles({ status: 'closed' }), ['Delta'])
    })

    it('q matches part of a title and a ref, case-insensitively', async () => {
      assert.deepEqual(await titles({ q: 'HARL' }), ['Charlie'])
      assert.deepEqual(await titles({ q: 'ms-3' }), ['Bravo'])
      assert.deepEqual(await titles({ q: '%' }), [])
    })

    it('no sort keeps the original order: dated first by due date, then title, then id', async () => {
      // MySQL's collation sorts titles case-insensitively: alpha before Delta.
      assert.deepEqual(await titles(), ['alpha', 'Delta', 'Charlie', 'Bravo', 'Echo'])
    })

    it('sorts by each key, nulls last both ways, id breaking ties', async () => {
      const byId = (a: string, b: string) => (made[a]!.id < made[b]!.id ? [a, b] : [b, a])
      const [tieAsc1, tieAsc2] = byId('alpha', 'Delta')
      assert.deepEqual(await titles({ sort: 'dueAt' }), [tieAsc1, tieAsc2, 'Charlie', ...byId('Bravo', 'Echo')])
      assert.deepEqual(await titles({ sort: 'dueAt', order: 'desc' }), [
        'Charlie',
        tieAsc2,
        tieAsc1,
        ...byId('Bravo', 'Echo').reverse(),
      ])
      assert.deepEqual(await titles({ sort: 'startAt' }), ['Bravo', 'Charlie', 'Delta', ...byId('alpha', 'Echo')])
      assert.deepEqual(await titles({ sort: 'startAt', order: 'desc' }), [
        'Delta',
        'Charlie',
        'Bravo',
        ...byId('alpha', 'Echo').reverse(),
      ])
      assert.deepEqual(await titles({ sort: 'title' }), ['alpha', 'Bravo', 'Charlie', 'Delta', 'Echo'])
      assert.deepEqual(await titles({ sort: 'title', order: 'desc' }), ['Echo', 'Delta', 'Charlie', 'Bravo', 'alpha'])
      assert.deepEqual(await titles({ sort: 'ref' }), ['Charlie', 'alpha', 'Bravo', 'Delta', 'Echo'])
      assert.deepEqual(await titles({ sort: 'ref', order: 'desc' }), ['Echo', 'Delta', 'Bravo', 'alpha', 'Charlie'])
      const created = (await list({ sort: 'createdAt' })).milestones.map((m) => m.createdAt.getTime())
      assert.deepEqual(created, [...created].sort((a, b) => a - b))
      const status = await list({ sort: 'status' })
      assert.equal(status.milestones.at(-1)!.title, 'Delta')
      const statusDesc = await list({ sort: 'status', order: 'desc' })
      assert.equal(statusDesc.milestones[0]!.title, 'Delta')
    })

    it('ref sorts by number, not text (MS-10 after MS-9)', async () => {
      const { createProject } = await import('./ProjectService')
      const p = (await createProject({ actorId: admin, orgId: SEED_ORG_ID, slug: `spec-ms-r-${stamp}`, name: `Spec MS ref ${stamp}` })).id
      try {
        for (let i = 1; i <= 10; i++) await svc.createMilestone({ actorId: admin, projectId: p, title: `R${i}` })
        const refs = (await svc.listMilestones({ actorId: admin, projectId: p, sort: 'ref' })).milestones.map((m) => m.ref)
        assert.deepEqual(refs.slice(-2), ['MS-9', 'MS-10'])
      } finally {
        await pool!.query('DELETE FROM projects WHERE id = ?', [p])
      }
    })

    it('counts the whole project, ignoring status and q', async () => {
      const expected = { all: 5, open: 4, closed: 1 }
      assert.deepEqual((await list()).counts, expected)
      assert.deepEqual((await list({ status: 'closed', q: 'zzz' })).counts, expected)
    })
  })

  describe('detail', () => {
    it('returns the same object as the list row', async () => {
      const m = await svc.createMilestone({ actorId: admin, projectId, title: 'Detail', dueAt: '2027-01-02T03:04:05Z' })
      const detail = await svc.getMilestone({ actorId: admin, projectId, milestoneId: m.id })
      const row = (await svc.listMilestones({ actorId: admin, projectId })).milestones.find((x) => x.id === m.id)
      assert.deepEqual(detail, row)
    })

    it('is 404 MILESTONE_NOT_FOUND for a milestone of another project', async () => {
      const other = await svc.createMilestone({ actorId: admin, projectId: otherProjectId, title: 'Elsewhere' })
      await serviceError(() => svc.getMilestone({ actorId: admin, projectId, milestoneId: other.id }), 'MILESTONE_NOT_FOUND')
    })

    it('lets a Viewer read it and refuses a non-member', async () => {
      const m = await svc.createMilestone({ actorId: admin, projectId, title: 'Who sees' })
      const read = await svc.getMilestone({ actorId: ids.viewer, projectId, milestoneId: m.id })
      assert.equal(read.id, m.id)
      await assert.rejects(
        () => svc.getMilestone({ actorId: ids.outsider, projectId, milestoneId: m.id }),
        (err: unknown) => err instanceof InsufficientPermissionsError,
      )
    })
  })

  // ── Task-02: close, reopen, locked runs, bulk run links ─────────────────────

  describe('task-02: close, reopen and the runs of a milestone', () => {
    let runs: typeof import('./TestRunService')
    let p2 = ''
    const runEditor = createId()
    const runEditorRole = createId()
    const r: Record<string, string> = {}
    let m1 = ''

    const runRow = async (id: string) =>
      ((await pool!.query(
        'SELECT status, sealed_at, sealed_by, recycled_at, milestone_id, title FROM test_runs WHERE id = ?',
        [id],
      )) as unknown as [Array<{ status: string; sealed_at: Date | null; sealed_by: string | null; recycled_at: Date | null; milestone_id: string | null; title: string }>])[0][0]!
    const audits = async (entityId: string, action: string) =>
      ((await pool!.query('SELECT new_value, metadata FROM audit_log WHERE entity_id = ? AND action = ? ORDER BY created_at, id', [
        entityId,
        action,
      ])) as unknown as [Array<{ new_value: Record<string, unknown>; metadata: Record<string, unknown> }>])[0]
    let n = 0
    async function run(opts: { milestoneId?: string | null; status?: string; automated?: boolean; recycled?: boolean; sealedAt?: Date; createdDaysAgo?: number; project?: string } = {}) {
      const id = createId()
      n += 1
      const status = opts.status ?? 'active'
      await pool!.query(
        `INSERT INTO test_runs (id, run_ref, project_id, title, status, is_automated, automation_source, recycled_at, status_before_recycle, sealed_at, sealed_by, milestone_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${opts.createdDaysAgo ? 'NOW() - INTERVAL ? DAY' : 'NOW()'})`,
        [
          id,
          `TR-T2-${n}-${stamp}`.slice(0, 20),
          opts.project ?? p2,
          `Spec T2 run ${n}`,
          opts.recycled ? 'archived' : status,
          opts.automated ? 1 : 0,
          opts.automated ? 'ms-ci' : null,
          opts.recycled ? new Date() : null,
          opts.recycled ? status : null,
          opts.sealedAt ?? (status === 'sealed' || status === 'archived' ? new Date('2026-01-02T03:04:05Z') : null),
          status === 'sealed' || status === 'archived' ? admin : null,
          opts.milestoneId ?? null,
          ...(opts.createdDaysAgo ? [opts.createdDaysAgo] : []),
        ],
      )
      return id
    }
    const ms = (title: string) => svc.createMilestone({ actorId: admin, projectId: p2, title }).then((m) => m.id)
    async function code(fn: () => Promise<unknown>, expected: string) {
      await assert.rejects(fn, (err: unknown) => (err as { code?: string }).code === expected)
    }

    before(async () => {
      runs = await import('./TestRunService')
      const { createProject } = await import('./ProjectService')
      p2 = (await createProject({ actorId: admin, orgId: SEED_ORG_ID, slug: `spec-ms-t2-${stamp}`, name: `Spec MS t2 ${stamp}` })).id
      // A non-admin (level 3) with Edit test runs and no import permission; a built-in Editor lacks Edit test runs.
      const [editor] = ((await pool!.query("SELECT permissions FROM role_definitions WHERE org_id = ? AND name = 'Editor'", [
        SEED_ORG_ID,
      ])) as unknown as [Array<{ permissions: Record<string, boolean> }>])[0]
      await pool!.query(
        'INSERT INTO role_definitions (id, org_id, name, description, is_project_level, is_built_in, permissions, level) VALUES (?, ?, ?, NULL, 1, 0, ?, 3)',
        [runEditorRole, SEED_ORG_ID, `Spec MS run editor ${stamp}`, JSON.stringify({ ...editor!.permissions, 'testRuns.edit': true })],
      )
      await pool!.query('INSERT INTO users (id, org_id, email, name, role_definition_id, is_active) VALUES (?, ?, ?, ?, ?, 1)', [
        runEditor,
        SEED_ORG_ID,
        `spec-ms-re-${stamp}@example.test`,
        'Spec MS run editor',
        role.Editor!,
      ])
      for (const [user, roleId] of [[runEditor, runEditorRole], [ids.viewer, role.Viewer!]] as const) {
        await pool!.query('INSERT INTO project_roles (id, project_id, user_id, role_definition_id) VALUES (?, ?, ?, ?)', [createId(), p2, user, roleId])
      }
    })

    after(async () => {
      // The results post made cases and folders; they restrict a project delete.
      await pool!.query('DELETE FROM test_runs WHERE project_id = ?', [p2])
      await pool!.query('DELETE FROM test_cases WHERE project_id = ?', [p2])
      await pool!.query('DELETE FROM folders WHERE project_id = ? ORDER BY parent_id IS NULL', [p2])
      await pool!.query('DELETE FROM automation_sources WHERE project_id = ?', [p2])
      await pool!.query('DELETE FROM projects WHERE id = ?', [p2])
      await pool!.query('DELETE FROM users WHERE id = ?', [runEditor])
      await pool!.query('DELETE FROM role_definitions WHERE id = ?', [runEditorRole])
    })

    it('close seals the active runs with one stamp and leaves sealed, archived and recycled runs alone', async () => {
      m1 = await ms('Close me')
      r.manual = await run({ milestoneId: m1 })
      r.automated = await run({ milestoneId: m1, automated: true })
      r.sealed = await run({ milestoneId: m1, status: 'sealed' })
      r.archived = await run({ milestoneId: m1, status: 'archived' })
      r.recycled = await run({ milestoneId: m1, recycled: true })
      const before = { sealed: await runRow(r.sealed), archived: await runRow(r.archived), recycled: await runRow(r.recycled) }
      const closed = await svc.closeMilestone({ actorId: admin, projectId: p2, milestoneId: m1 })
      assert.equal(closed.sealedRunCount, 2)
      assert.equal(closed.status, 'closed')
      assert.equal(closed.closedBy, admin)
      assert.ok(closed.closedByName)
      assert.ok(closed.closedAt)
      const manual = await runRow(r.manual)
      const automated = await runRow(r.automated)
      for (const row of [manual, automated]) {
        assert.equal(row.status, 'sealed')
        assert.equal(row.sealed_by, admin)
        assert.equal(row.sealed_at?.getTime(), closed.closedAt!.getTime(), 'one shared stamp, the close time')
      }
      for (const id of [r.manual, r.automated]) {
        const rows = await audits(id, 'run.sealed')
        assert.equal(rows.length, 1)
        assert.equal(rows[0]!.metadata.via, 'milestone.close')
        assert.equal(rows[0]!.metadata.milestoneId, m1)
      }
      assert.deepEqual(await runRow(r.sealed), before.sealed)
      assert.deepEqual(await runRow(r.archived), before.archived)
      assert.deepEqual(await runRow(r.recycled), before.recycled)
      const closedRows = await audits(m1, 'milestone.closed')
      assert.equal(closedRows.length, 1)
      assert.equal(closedRows[0]!.metadata.sealedRunCount, 2)
    })

    it('closing again is MILESTONE_CLOSED; reopening an active one is MILESTONE_NOT_CLOSED', async () => {
      await code(() => svc.closeMilestone({ actorId: admin, projectId: p2, milestoneId: m1 }), 'MILESTONE_CLOSED')
      const open = await ms('Open one')
      await code(() => svc.reopenMilestone({ actorId: admin, projectId: p2, milestoneId: open }), 'MILESTONE_NOT_CLOSED')
    })

    it('a queued Add cases job on one of its runs refuses the close (JOB_IN_PROGRESS) and changes nothing', async () => {
      const m = await ms('Busy')
      const busyRun = await run({ milestoneId: m })
      const jobId = createId()
      await pool!.query(
        `INSERT INTO bulk_jobs (id, project_id, actor_id, job_type, payload, status, ready) VALUES (?, ?, ?, 'bulk_add_to_run', ?, 'queued', 0)`,
        [jobId, p2, admin, JSON.stringify({ runId: busyRun })],
      )
      try {
        await code(() => svc.closeMilestone({ actorId: admin, projectId: p2, milestoneId: m }), 'JOB_IN_PROGRESS')
        assert.equal((await runRow(busyRun)).status, 'active')
        assert.equal((await svc.getMilestone({ actorId: admin, projectId: p2, milestoneId: m })).closedAt, null)
      } finally {
        await pool!.query('DELETE FROM bulk_jobs WHERE id = ?', [jobId])
      }
    })

    it('while closed, every lock refuses with MILESTONE_CLOSED and nothing changes', async () => {
      const other = await ms('Other open')
      const outside = await run({ milestoneId: other })
      const snapshot = async () => Promise.all([r.manual, r.sealed, r.recycled, outside].map((id) => runRow(id)))
      const before = await snapshot()
      await code(() => runs.updateRun({ projectId: p2, runId: r.manual, actorId: admin, status: 'active' }), 'MILESTONE_CLOSED')
      await code(() => runs.updateRun({ projectId: p2, runId: r.manual, actorId: admin, milestoneId: null }), 'MILESTONE_CLOSED')
      await code(() => runs.updateRun({ projectId: p2, runId: r.manual, actorId: admin, milestoneId: other }), 'MILESTONE_CLOSED')
      await code(() => runs.updateRun({ projectId: p2, runId: outside, actorId: admin, milestoneId: m1 }), 'MILESTONE_CLOSED')
      await code(() => runs.recycleRun({ projectId: p2, runId: r.sealed, actorId: admin }), 'MILESTONE_CLOSED')
      await code(() => runs.restoreRun({ projectId: p2, runId: r.recycled, actorId: admin }), 'MILESTONE_CLOSED')
      await code(() => runs.assertRunMilestone(p2, m1), 'MILESTONE_CLOSED')
      await code(() => runs.createRun({ projectId: p2, createdBy: admin, name: 'Into closed', milestoneId: m1 }), 'MILESTONE_CLOSED')
      await code(() => svc.setMilestoneRuns({ actorId: admin, projectId: p2, milestoneId: m1, add: [outside] }), 'MILESTONE_CLOSED')
      await code(() => svc.setMilestoneRuns({ actorId: admin, projectId: p2, milestoneId: m1, remove: [r.manual] }), 'MILESTONE_CLOSED')
      await code(() => svc.setMilestoneRuns({ actorId: admin, projectId: p2, milestoneId: other, add: [r.manual] }), 'MILESTONE_CLOSED')
      await code(() => svc.deleteMilestone({ actorId: admin, projectId: p2, milestoneId: m1 }), 'MILESTONE_CLOSED')
      assert.deepEqual(await snapshot(), before)
      assert.equal((await svc.getMilestone({ actorId: admin, projectId: p2, milestoneId: m1 })).status, 'closed')
    })

    it('while closed, Archive then Unarchive of a sealed run and a title edit still work', async () => {
      await runs.updateRun({ projectId: p2, runId: r.sealed, actorId: admin, status: 'archived' })
      assert.equal((await runRow(r.sealed)).status, 'archived')
      await runs.updateRun({ projectId: p2, runId: r.sealed, actorId: admin, status: 'sealed' })
      assert.equal((await runRow(r.sealed)).status, 'sealed')
      await runs.updateRun({ projectId: p2, runId: r.sealed, actorId: admin, title: 'Renamed while closed' })
      assert.equal((await runRow(r.sealed)).title, 'Renamed while closed')
      assert.equal((await runRow(r.sealed)).milestone_id, m1)
    })

    it('the retention job keeps an expired automated run of a closed milestone and counts it as pinned', async () => {
      const retention = await import('./AutomationRetentionService')
      const orgId = createId()
      const project = createId()
      await pool!.query('INSERT INTO organisations (id, slug, name, settings) VALUES (?, ?, ?, JSON_OBJECT(?, ?))', [
        orgId,
        `spec-ms-ret-${stamp}`,
        `Spec MS retention ${stamp}`,
        'automationRetentionDays',
        '30',
      ])
      await pool!.query("INSERT INTO projects (id, org_id, slug, name, status, created_by) VALUES (?, ?, ?, 'Spec MS ret', 'active', ?)", [
        project,
        orgId,
        `ms-ret-${stamp}`,
        admin,
      ])
      const closedMs = createId()
      await pool!.query('INSERT INTO milestones (id, project_id, milestone_ref, title, closed_at, closed_by) VALUES (?, ?, ?, ?, NOW(), ?)', [
        closedMs,
        project,
        'MS-1',
        'Closed for retention',
        admin,
      ])
      try {
        const locked = await run({ project, milestoneId: closedMs, status: 'sealed', automated: true, createdDaysAgo: 40 })
        const free = await run({ project, automated: true, createdDaysAgo: 40 })
        const outcome = await retention.runAutomationRetention({ orgIds: [orgId] })
        assert.deepEqual(outcome, { status: 'ok', result: { recycled: 1, kept: { pinned: 1, busy: 0 }, orgsChecked: 1 } })
        assert.equal((await runRow(locked)).recycled_at, null)
        assert.notEqual((await runRow(free)).recycled_at, null)
      } finally {
        await pool!.query('DELETE FROM audit_log WHERE project_id = ?', [project])
        await pool!.query('DELETE FROM test_runs WHERE project_id = ?', [project])
        await pool!.query('DELETE FROM projects WHERE id = ?', [project])
        await pool!.query('DELETE FROM organisations WHERE id = ?', [orgId])
      }
    })

    it('a results post naming the closed milestone keeps its results in a new run with no milestone', async () => {
      const ingest = await import('./AutomationIngestService')
      const { parseJsonResults } = await import('../src/automation/json')
      const out = await ingest.ingestReport({
        actorId: admin,
        projectId: p2,
        source: 'ms-ci',
        format: 'json',
        runName: 'Into a closed milestone',
        fields: {},
        runOptions: { milestoneId: m1 },
        report: parseJsonResults({ results: [{ title: 'kept', status: 'passed' }] }, new Date()),
      })
      assert.equal(out.run.created, true)
      assert.equal(out.run.milestoneIgnored, true)
      assert.equal(out.run.milestoneClosed, true)
      assert.equal((await runRow(out.run.id)).milestone_id, null)
      const [cases] = (await pool!.query('SELECT status FROM test_run_cases WHERE test_run_id = ?', [out.run.id])) as unknown as [
        Array<{ status: string }>,
      ]
      assert.deepEqual(cases.map((c) => c.status), ['pass'])
    })

    it('reopen leaves the runs sealed; one can then be reopened and deleted; one milestone.reopened row', async () => {
      const reopened = await svc.reopenMilestone({ actorId: admin, projectId: p2, milestoneId: m1 })
      assert.equal(reopened.status, 'active')
      assert.equal(reopened.closedAt, null)
      assert.equal(reopened.closedBy, null)
      assert.equal((await runRow(r.manual)).status, 'sealed')
      assert.equal((await runRow(r.automated)).status, 'sealed')
      await runs.updateRun({ projectId: p2, runId: r.manual, actorId: admin, status: 'active' })
      assert.equal((await runRow(r.manual)).status, 'active')
      await runs.recycleRun({ projectId: p2, runId: r.manual, actorId: admin })
      assert.notEqual((await runRow(r.manual)).recycled_at, null)
      assert.equal((await audits(m1, 'milestone.reopened')).length, 1)
    })

    it('import-only close stamps the milestone and its sealed runs; refused without the import permission or with half the pair', async () => {
      const m = await ms('Imported close')
      const active = await run({ milestoneId: m })
      await assert.rejects(
        () => svc.closeMilestone({ actorId: runEditor, projectId: p2, milestoneId: m, closedAt: '2026-11-01T10:00:00Z', closedBy: ids.viewer }),
        (err: unknown) => err instanceof InsufficientPermissionsError,
      )
      await code(() => svc.closeMilestone({ actorId: admin, projectId: p2, milestoneId: m, closedAt: '2026-11-01T10:00:00Z' }), 'VALIDATION_ERROR')
      assert.equal((await runRow(active)).status, 'active')
      const closed = await svc.closeMilestone({ actorId: admin, projectId: p2, milestoneId: m, closedAt: '2026-11-01T10:00:00Z', closedBy: ids.viewer })
      assert.equal(closed.closedAt?.toISOString(), '2026-11-01T10:00:00.000Z')
      assert.equal(closed.closedBy, ids.viewer)
      const row = await runRow(active)
      assert.equal(row.sealed_at?.toISOString(), '2026-11-01T10:00:00.000Z')
      assert.equal(row.sealed_by, ids.viewer)
    })

    it('bulk route: add, repeat, remove, move, all-or-nothing refusals, 501 ids, Viewer; one audit row per changed run', async () => {
      const b1 = await ms('Bulk one')
      const b2 = await ms('Bulk two')
      const manual = await run()
      const automated = await run({ automated: true })
      const sealed = await run({ status: 'sealed' })
      const elsewhere = await run({ milestoneId: b2 })
      const binned = await run({ recycled: true })
      const set = (body: { add?: string[]; remove?: string[] }, actorId = admin) =>
        svc.setMilestoneRuns({ actorId, projectId: p2, milestoneId: b1, ...body })
      let out = await set({ add: [manual, automated, sealed] })
      assert.deepEqual([out.added, out.removed, out.unchanged], [3, 0, 0])
      assert.deepEqual(out.milestone.runs, { total: 3, manual: 2, automated: 1 })
      out = await set({ add: [manual, automated, sealed] })
      assert.deepEqual([out.added, out.removed, out.unchanged], [0, 0, 3])
      out = await set({ remove: [manual] })
      assert.deepEqual([out.added, out.removed, out.unchanged], [0, 1, 0])
      out = await set({ add: [elsewhere] })
      assert.equal(out.added, 1)
      assert.equal((await runRow(elsewhere)).milestone_id, b1, 'a run of another open milestone moves')
      const foreign = await run({ project: projectId })
      await code(() => set({ add: [manual, foreign] }), 'RUN_NOT_FOUND')
      assert.equal((await runRow(manual)).milestone_id, null, 'nothing changed')
      await code(() => set({ add: [manual, binned] }), 'RUN_IN_RECYCLE_BIN')
      assert.equal((await runRow(manual)).milestone_id, null, 'nothing changed')
      await code(() => set({ add: Array.from({ length: 501 }, () => createId()) }), 'VALIDATION_ERROR')
      await assert.rejects(() => set({ add: [manual] }, ids.viewer), (err: unknown) => err instanceof InsufficientPermissionsError)
      let audited = 0
      for (const id of [manual, automated, sealed, elsewhere]) {
        audited += (await audits(id, 'run.updated')).filter((row) => row.metadata.via === 'milestone.runs').length
      }
      assert.equal(audited, 5, 'add 3, remove 1, move 1')
    })
  })

  // ── Task-03: the roll-up (summary, defects, requirements, run summaries filter) ─

  describe('task-03: the milestone roll-up', () => {
    let p3 = ''
    let m = ''
    let empty = ''
    const run: Record<string, string> = {}
    const rc: Record<string, string> = {}
    const caseId: Record<string, string> = {}
    let internalDefect = ''
    let keyedRequirement = ''
    let n3 = 0

    async function q(query: string, params: unknown[]) {
      await pool!.query(query, params)
    }
    async function newCase(tag: string) {
      const id = createId()
      n3 += 1
      await q('INSERT INTO test_cases (id, case_ref, project_id, title) VALUES (?, ?, ?, ?)', [id, `TC-R${n3}-${stamp}`.slice(0, 20), p3, `Rollup case ${tag}`])
      caseId[tag] = id
      return id
    }
    async function newRun(tag: string, opts: { automated?: boolean; status?: string; recycled?: boolean; milestoneId?: string | null } = {}) {
      const id = createId()
      n3 += 1
      await q(
        'INSERT INTO test_runs (id, run_ref, project_id, title, status, is_automated, recycled_at, milestone_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [id, `TR-R${n3}-${stamp}`.slice(0, 20), p3, `Rollup run ${tag}`, opts.status ?? 'active', opts.automated ? 1 : 0, opts.recycled ? new Date() : null, opts.milestoneId === undefined ? m : opts.milestoneId],
      )
      run[tag] = id
      return id
    }
    async function runCase(tag: string, runId: string, testCaseId: string, status: string) {
      const id = createId()
      await q(
        `INSERT INTO test_run_cases (id, test_run_id, test_case_id, snapshot_case_ref, snapshot_title, snapshot_priority, snapshot_type, status)
         VALUES (?, ?, ?, ?, ?, 'medium', 'functional', ?)`,
        [id, runId, testCaseId, `TC-${tag}`, `Run case ${tag}`, status],
      )
      rc[tag] = id
      return id
    }
    async function defectLink(runCaseId: string, ref: string, opts: { defectId?: string; url?: string; unlinked?: boolean; linkedAt?: string } = {}) {
      await q(
        'INSERT INTO run_defect_links (id, test_run_case_id, defect_ref, defect_url, defect_id, linked_at, unlinked_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [createId(), runCaseId, ref, opts.url ?? null, opts.defectId ?? null, opts.linkedAt ?? '2026-11-20 10:00:00', opts.unlinked ? new Date() : null],
      )
    }

    before(async () => {
      const { createProject } = await import('./ProjectService')
      p3 = (await createProject({ actorId: admin, orgId: SEED_ORG_ID, slug: `spec-ms-t3-${stamp}`, name: `Spec MS t3 ${stamp}` })).id
      await pool!.query('INSERT INTO project_roles (id, project_id, user_id, role_definition_id) VALUES (?, ?, ?, ?)', [createId(), p3, ids.viewer, role.Viewer!])
      m = (await svc.createMilestone({ actorId: admin, projectId: p3, title: 'Rollup' })).id
      empty = (await svc.createMilestone({ actorId: admin, projectId: p3, title: 'Empty' })).id
      for (const tag of ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j']) await newCase(tag)
      // Manual open run: one case per status, two not run. Automated open run: pass, not run. Archived run: fail.
      // Recycled run: pass (left out everywhere). A run of no milestone: pass (left out).
      const r1 = await newRun('manual')
      await runCase('a', r1, caseId.a!, 'pass')
      await runCase('b', r1, caseId.b!, 'fail')
      await runCase('c', r1, caseId.c!, 'blocked')
      await runCase('d', r1, caseId.d!, 'skip')
      await runCase('e', r1, caseId.e!, 'not_run')
      await runCase('f', r1, caseId.f!, 'not_run')
      const r2 = await newRun('automated', { automated: true })
      await runCase('g', r2, caseId.g!, 'pass')
      await runCase('h', r2, caseId.h!, 'not_run')
      const r3 = await newRun('archived', { status: 'archived' })
      await runCase('i', r3, caseId.i!, 'fail')
      const r4 = await newRun('recycled', { recycled: true })
      await runCase('j', r4, caseId.j!, 'pass')
      const r5 = await newRun('none', { milestoneId: null })
      await runCase('a-none', r5, caseId.a!, 'pass')
      // Defects: an internal defect on b, an external ref on c, an unlinked link on d, one on the recycled run's case.
      internalDefect = createId()
      await q(
        "INSERT INTO defects (id, defect_ref, project_id, title, external_key, external_type, external_status, external_summary, source) VALUES (?, ?, ?, ?, 'JIRA-1', 'Bug', 'Open', 'Login fails', 'jira')",
        [internalDefect, `DEF-R-${stamp}`.slice(0, 20), p3, 'Local title'],
      )
      await defectLink(rc.b!, 'JIRA-1', { defectId: internalDefect, linkedAt: '2026-11-20 10:00:00' })
      await defectLink(rc.c!, 'EXT-9', { url: 'https://tracker.example.test/EXT-9', linkedAt: '2026-11-21 10:00:00' })
      await defectLink(rc.d!, 'GONE-1', { unlinked: true })
      await defectLink(rc.j!, 'BIN-1')
      // Requirements: one with a Jira key linked to cases a (pass) and b (fail); one without a key linked to c.
      keyedRequirement = createId()
      await q(
        "INSERT INTO requirements (id, requirement_ref, project_id, title, external_key, external_type, external_status, external_summary, source) VALUES (?, ?, ?, ?, 'REQ-KEY-1', 'Story', 'Done', 'Checkout works', 'jira')",
        [keyedRequirement, `REQ-R-${stamp}`.slice(0, 20), p3, 'Local req'],
      )
      const unkeyed = createId()
      await q('INSERT INTO requirements (id, requirement_ref, project_id, title) VALUES (?, ?, ?, ?)', [unkeyed, `REQ-U-${stamp}`.slice(0, 20), p3, 'No key'])
      for (const [cid, rid] of [[caseId.a!, keyedRequirement], [caseId.b!, keyedRequirement], [caseId.c!, unkeyed]]) {
        await q('INSERT INTO case_requirements (id, test_case_id, requirement_id) VALUES (?, ?, ?)', [createId(), cid, rid])
      }
    })

    after(async () => {
      await q('DELETE FROM test_runs WHERE project_id = ?', [p3])
      await q('DELETE FROM case_requirements WHERE requirement_id IN (SELECT id FROM requirements WHERE project_id = ?)', [p3])
      await q('DELETE FROM requirements WHERE project_id = ?', [p3])
      await q('DELETE FROM defects WHERE project_id = ?', [p3])
      await q('DELETE FROM test_cases WHERE project_id = ?', [p3])
      await q('DELETE FROM projects WHERE id = ?', [p3])
    })

    it('summary: runs (recycled out, archived in), hand-counted results, percentages and completion rate to two decimals', async () => {
      const sum = await svc.getMilestoneSummary({ actorId: admin, projectId: p3, milestoneId: m })
      assert.equal(sum.milestone.id, m)
      assert.deepEqual(sum.runs, { total: 3, manual: 2, automated: 1, open: 2, closed: 1 })
      // manual: pass, fail, blocked, skip, not_run, not_run; automated: pass, not_run; archived: fail.
      assert.deepEqual(sum.results, { total: 9, passed: 2, failed: 2, blocked: 1, skipped: 1, notRun: 3 })
      assert.deepEqual(sum.percentages, { passed: 22.22, failed: 22.22, blocked: 11.11, skipped: 11.11, notRun: 33.33 })
      assert.equal(sum.completionRate, 66.67)
      assert.equal(sum.defectCount, 2)
      assert.equal(sum.requirementCount, 2)
    })

    it('summary of a milestone with no runs: zero counts and completionRate null', async () => {
      const sum = await svc.getMilestoneSummary({ actorId: admin, projectId: p3, milestoneId: empty })
      assert.deepEqual(sum.runs, { total: 0, manual: 0, automated: 0, open: 0, closed: 0 })
      assert.deepEqual(sum.results, { total: 0, passed: 0, failed: 0, blocked: 0, skipped: 0, notRun: 0 })
      assert.equal(sum.completionRate, null)
      assert.equal(sum.defectCount, 0)
      assert.equal(sum.requirementCount, 0)
    })

    it('recording one more result raises completionRate on the next call', async () => {
      const exec = await import('./ExecutionService')
      await exec.updateCaseResult({ projectId: p3, testRunId: run.manual!, testRunCaseId: rc.e!, actorId: admin, status: 'pass' as never })
      const sum = await svc.getMilestoneSummary({ actorId: admin, projectId: p3, milestoneId: m })
      assert.equal(sum.completionRate, 77.78)
      assert.equal(sum.results.passed, 3)
    })

    it('defects: the internal and the external link with run, case and result; unlinked and recycled ones absent; paged', async () => {
      const page = await svc.listMilestoneDefects({ actorId: admin, projectId: p3, milestoneId: m, page: 1, pageSize: 50 })
      assert.equal(page.total, 2)
      assert.equal(page.items.length, 2)
      const [external, internal] = page.items // newest link first
      assert.equal(external!.defectRef, 'EXT-9')
      assert.equal(external!.defectId, null)
      assert.equal(external!.defectUrl, 'https://tracker.example.test/EXT-9')
      assert.equal(external!.caseRef, 'TC-c')
      assert.equal(external!.resultStatus, 'blocked')
      assert.equal(external!.runId, run.manual)
      assert.equal(internal!.defectId, internalDefect)
      assert.deepEqual(
        [internal!.externalKey, internal!.externalType, internal!.externalStatus, internal!.title, internal!.caseRef, internal!.resultStatus, internal!.runRef.length > 0],
        ['JIRA-1', 'Bug', 'Open', 'Login fails', 'TC-b', 'fail', true],
      )
      const sum = await svc.getMilestoneSummary({ actorId: admin, projectId: p3, milestoneId: m })
      assert.equal(sum.defectCount, page.total)
      const one = await svc.listMilestoneDefects({ actorId: admin, projectId: p3, milestoneId: m, page: 1, pageSize: 1 })
      const two = await svc.listMilestoneDefects({ actorId: admin, projectId: p3, milestoneId: m, page: 2, pageSize: 1 })
      assert.deepEqual([one.items.length, two.items.length, one.total], [1, 1, 2])
      assert.notEqual(one.items[0]!.linkId, two.items[0]!.linkId)
    })

    it('requirements: one row per linked case with its result; unkeyed absent; q, result and sort filter', async () => {
      const list = (query: Partial<{ q: string; result: 'not_run' | 'pass' | 'fail' | 'blocked' | 'skip'; sort: 'key' | 'status' | 'result' | 'run'; order: 'asc' | 'desc' }> = {}) =>
        svc.listMilestoneRequirements({ actorId: admin, projectId: p3, milestoneId: m, page: 1, pageSize: 50, ...query })
      const all = await list()
      assert.equal(all.total, 2)
      assert.deepEqual(all.items.map((row) => [row.externalKey, row.caseRef, row.resultStatus]).sort(), [['REQ-KEY-1', 'TC-a', 'pass'], ['REQ-KEY-1', 'TC-b', 'fail']])
      assert.equal(all.items[0]!.title, 'Checkout works')
      assert.equal((await list({ q: 'key-1' })).total, 2)
      assert.equal((await list({ q: 'checkout' })).total, 2)
      assert.equal((await list({ q: 'no key' })).total, 0)
      assert.deepEqual((await list({ result: 'fail' })).items.map((row) => row.caseRef), ['TC-b'])
      // The result column's order: not_run, pass, fail, blocked, skip; desc puts fail before pass.
      assert.deepEqual((await list({ sort: 'result', order: 'desc' })).items.map((row) => row.resultStatus), ['fail', 'pass'])
      assert.deepEqual((await list({ sort: 'result', order: 'asc' })).items.map((row) => row.resultStatus), ['pass', 'fail'])
      const sum = await svc.getMilestoneSummary({ actorId: admin, projectId: p3, milestoneId: m })
      assert.equal(sum.requirementCount, all.total)
    })

    it('run summaries take milestoneId: only its manual runs with automated=false, with caseCounts', async () => {
      const { listProjectRunSummaries } = await import('../src/runs/read')
      const manual = await listProjectRunSummaries({ actorId: admin, projectId: p3, milestoneId: m, automated: false, limit: 50 })
      assert.deepEqual(manual.map((r) => r.id).sort(), [run.manual!, run.archived!].sort())
      const manualRun = manual.find((r) => r.id === run.manual)!
      assert.equal(manualRun.caseCounts.total, 6)
      const everything = await listProjectRunSummaries({ actorId: admin, projectId: p3, limit: 50 })
      assert.equal(everything.length, 4, 'without milestoneId: every run not in the bin, as before')
      assert.deepEqual(await listProjectRunSummaries({ actorId: admin, projectId: p3, milestoneId: createId(), limit: 50 }), [])
    })

    it('another project’s milestone is 404 on all three; a Viewer reads them; a non-member is refused', async () => {
      const elsewhere = (await svc.createMilestone({ actorId: admin, projectId, title: 'Elsewhere rollup' })).id
      const calls = (actorId: string, project: string, milestoneId: string) => [
        () => svc.getMilestoneSummary({ actorId, projectId: project, milestoneId }),
        () => svc.listMilestoneDefects({ actorId, projectId: project, milestoneId, page: 1, pageSize: 50 }),
        () => svc.listMilestoneRequirements({ actorId, projectId: project, milestoneId, page: 1, pageSize: 50 }),
      ]
      for (const call of calls(admin, p3, elsewhere)) {
        await assert.rejects(call, (err: unknown) => err instanceof svc.MilestoneServiceError && err.code === 'MILESTONE_NOT_FOUND')
      }
      for (const call of calls(ids.viewer, p3, m)) await call()
      for (const call of calls(ids.outsider, p3, m)) {
        await assert.rejects(call, (err: unknown) => err instanceof InsufficientPermissionsError)
      }
    })
  })
})
