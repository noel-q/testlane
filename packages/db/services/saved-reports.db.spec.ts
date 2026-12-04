/**
 * N-WI-9 (Reports: save reports on the server): who sees, creates, changes and deletes a saved report.
 * Private by default and seen only by its creator (another user's private report is 404 to everyone, admins
 * included); shared ones are listed to everyone with reports.view; only the creator or a Project Administrator and
 * above may rename, switch sharing or delete (403 otherwise); a Viewer can't create; a user with no project role
 * can't list; scope and name are validated; clearing or deleting the project removes its saved reports. WI-212: a
 * description, and an edit of any of name, description, scope, range, Compare and sharing, under the same rules.
 * WI-213: Create similar is a POST of another visible report's values: a new private report of the actor's.
 * Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts).
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/saved-reports.db.spec.ts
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

describe('saved reports (N-WI-9)', { skip }, () => {
  let svc: typeof import('./SavedReportService')
  let InsufficientPermissionsError: typeof import('../src/rbac/assert-min-role').InsufficientPermissionsError
  const stamp = Date.now().toString(36)
  const ids = {
    editorA: createId(),
    editorB: createId(),
    viewer: createId(),
    pa: createId(),
    admin: createId(),
    outsider: createId(),
  }
  const role: Record<string, string> = {}
  let projectId = ''
  let otherProjectId = ''
  let planId = ''
  let runId = ''
  let otherPlanId = ''

  before(async () => {
    svc = await import('./SavedReportService')
    ;({ InsufficientPermissionsError } = await import('../src/rbac/assert-min-role'))
    const [rows] = (await pool!.query('SELECT id, name FROM role_definitions WHERE org_id = ? AND is_built_in = 1', [
      SEED_ORG_ID,
    ])) as unknown as [Array<{ id: string; name: string }>]
    for (const r of rows) role[r.name] = r.id

    const { createProject } = await import('./ProjectService')
    const project = await createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug: `spec-sr-${stamp}`, name: `Spec SR ${stamp}` })
    const other = await createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug: `spec-sr-o-${stamp}`, name: `Spec SR other ${stamp}` })
    projectId = project.id
    otherProjectId = other.id

    // Org role Viewer for members (their project role decides); Administrator is an org admin with no project role.
    const user = (id: string, tag: string, roleId: string) =>
      pool!.query('INSERT INTO users (id, org_id, email, name, role_definition_id, is_active) VALUES (?, ?, ?, ?, ?, 1)', [
        id,
        SEED_ORG_ID,
        `spec-sr-${tag}-${stamp}@example.test`,
        `Spec SR ${tag}`,
        roleId,
      ])
    await user(ids.editorA, 'editor-a', role.Viewer!)
    await user(ids.editorB, 'editor-b', role.Viewer!)
    await user(ids.viewer, 'viewer', role.Viewer!)
    await user(ids.pa, 'pa', role.Viewer!)
    await user(ids.admin, 'admin', role.Administrator!)
    await user(ids.outsider, 'outsider', role.Viewer!)
    const member = (userId: string, roleId: string) =>
      pool!.query('INSERT INTO project_roles (id, project_id, user_id, role_definition_id) VALUES (?, ?, ?, ?)', [
        createId(),
        projectId,
        userId,
        roleId,
      ])
    await member(ids.editorA, role.Editor!)
    await member(ids.editorB, role.Editor!)
    await member(ids.viewer, role.Viewer!)
    await member(ids.pa, role['Project Administrator']!)

    planId = createId()
    runId = createId()
    otherPlanId = createId()
    await pool!.query('INSERT INTO test_plans (id, plan_ref, project_id, title) VALUES (?, ?, ?, ?), (?, ?, ?, ?)', [
      planId,
      `TP-SR1-${stamp}`.slice(0, 20),
      projectId,
      'Spec SR plan',
      otherPlanId,
      `TP-SR2-${stamp}`.slice(0, 20),
      otherProjectId,
      'Spec SR other plan',
    ])
    await pool!.query('INSERT INTO test_runs (id, run_ref, project_id, title) VALUES (?, ?, ?, ?)', [
      runId,
      `TR-SR1-${stamp}`.slice(0, 20),
      projectId,
      'Spec SR run',
    ])
  })

  after(async () => {
    const mine = [projectId, otherProjectId].filter(Boolean)
    // Plans and runs restrict a project delete: they go first.
    await pool!.query('DELETE FROM test_runs WHERE project_id IN (?)', [mine])
    await pool!.query('DELETE FROM test_plans WHERE project_id IN (?)', [mine])
    await pool!.query('DELETE FROM projects WHERE id IN (?)', [mine])
    await pool!.query('DELETE FROM users WHERE id IN (?)', [Object.values(ids)])
  })

  const base = { scopeType: 'project', scopeId: null, rangeRuns: 6, compare: false }

  async function isNotFound(fn: () => Promise<unknown>): Promise<void> {
    await assert.rejects(fn, (err: unknown) => err instanceof svc.SavedReportServiceError && err.code === 'SAVED_REPORT_NOT_FOUND')
  }
  async function isForbidden(fn: () => Promise<unknown>): Promise<void> {
    await assert.rejects(fn, (err: unknown) => err instanceof InsufficientPermissionsError)
  }
  async function rowOf(reportId: string) {
    const [[row]] = (await pool!.query('SELECT name, is_shared FROM saved_reports WHERE id = ?', [reportId])) as unknown as [
      Array<{ name: string; is_shared: number }>,
    ]
    return row
  }

  it('a new report is private: its creator sees it, Editor B neither lists, changes nor deletes it (404)', async () => {
    const created = await svc.createSavedReport({ actorId: ids.editorA, projectId, name: '  Weekly  ', ...base })
    assert.equal(created.name, 'Weekly')
    assert.equal(created.isShared, false)
    assert.equal(created.isMine, true)
    assert.equal(created.canEdit, true)
    assert.equal(created.createdBy, ids.editorA)
    assert.equal(created.createdByName, 'Spec SR editor-a')

    const mine = await svc.listSavedReports({ actorId: ids.editorA, projectId })
    assert.ok(mine.some((r) => r.id === created.id))
    const theirs = await svc.listSavedReports({ actorId: ids.editorB, projectId })
    assert.ok(!theirs.some((r) => r.id === created.id))
    await isNotFound(() => svc.updateSavedReport({ actorId: ids.editorB, projectId, reportId: created.id, name: 'Mine now' }))
    await isNotFound(() => svc.deleteSavedReport({ actorId: ids.editorB, projectId, reportId: created.id }))
    assert.equal((await rowOf(created.id))!.name, 'Weekly')
  })

  it('once shared, Editor B and the Viewer see it read-only, and Editor B gets 403 on rename and delete', async () => {
    const created = await svc.createSavedReport({ actorId: ids.editorA, projectId, name: 'Shared one', ...base })
    const shared = await svc.updateSavedReport({ actorId: ids.editorA, projectId, reportId: created.id, isShared: true })
    assert.equal(shared.isShared, true)

    for (const actorId of [ids.editorB, ids.viewer]) {
      const list = await svc.listSavedReports({ actorId, projectId })
      const seen = list.find((r) => r.id === created.id)
      assert.ok(seen, 'listed')
      assert.equal(seen.isMine, false)
      assert.equal(seen.canEdit, false)
    }
    await isForbidden(() => svc.updateSavedReport({ actorId: ids.editorB, projectId, reportId: created.id, name: 'Taken' }))
    await isForbidden(() => svc.updateSavedReport({ actorId: ids.editorB, projectId, reportId: created.id, isShared: false }))
    await isForbidden(() => svc.deleteSavedReport({ actorId: ids.editorB, projectId, reportId: created.id }))
    const row = await rowOf(created.id)
    assert.equal(row!.name, 'Shared one')
    assert.equal(row!.is_shared, 1)
  })

  for (const [label, key] of [
    ['Project Administrator', 'pa'],
    ['Administrator', 'admin'],
    ['Super Admin', 'super'],
  ] as const) {
    it(`a ${label} can rename, unshare and delete a shared report, but never sees a private one (404)`, async () => {
      const actorId = key === 'super' ? SEED_ADMIN_ID : ids[key]
      const priv = await svc.createSavedReport({ actorId: ids.editorA, projectId, name: `Private ${key}`, ...base })
      const created = await svc.createSavedReport({ actorId: ids.editorA, projectId, name: `Shared ${key}`, ...base, isShared: true })

      const list = await svc.listSavedReports({ actorId, projectId })
      const seen = list.find((r) => r.id === created.id)
      assert.ok(seen, 'shared report listed')
      assert.equal(seen.isMine, false)
      assert.equal(seen.canEdit, true)
      assert.ok(!list.some((r) => r.id === priv.id), 'private report not listed')
      await isNotFound(() => svc.updateSavedReport({ actorId, projectId, reportId: priv.id, name: 'x' }))
      await isNotFound(() => svc.deleteSavedReport({ actorId, projectId, reportId: priv.id }))

      const renamed = await svc.updateSavedReport({ actorId, projectId, reportId: created.id, name: `Renamed ${key}` })
      assert.equal(renamed.name, `Renamed ${key}`)
      assert.equal(renamed.createdBy, ids.editorA, 'the creator stays')
      const unshared = await svc.updateSavedReport({ actorId, projectId, reportId: created.id, isShared: false })
      assert.equal(unshared.isShared, false)
      // Back to private: now the admin can't see it either, as D3 says.
      await isNotFound(() => svc.deleteSavedReport({ actorId, projectId, reportId: created.id }))
      await svc.updateSavedReport({ actorId: ids.editorA, projectId, reportId: created.id, isShared: true })
      await svc.deleteSavedReport({ actorId, projectId, reportId: created.id })
      assert.equal(await rowOf(created.id), undefined)
      assert.ok(await rowOf(priv.id), 'the private report is untouched')
    })
  }

  it('the Viewer cannot create (403, reports.create)', async () => {
    await isForbidden(() => svc.createSavedReport({ actorId: ids.viewer, projectId, name: 'Nope', ...base }))
  })

  it('a user with no role on the project (not an org admin) cannot list (403)', async () => {
    await isForbidden(() => svc.listSavedReports({ actorId: ids.outsider, projectId }))
  })

  it('validates scope and name', async () => {
    await assert.rejects(
      () => svc.createSavedReport({ actorId: ids.editorA, projectId, name: 'Bad plan', ...base, scopeType: 'plan', scopeId: otherPlanId }),
      (err: unknown) => err instanceof svc.SavedReportServiceError && err.code === 'SAVED_REPORT_SCOPE_NOT_FOUND',
    )
    await assert.rejects(
      () => svc.createSavedReport({ actorId: ids.editorA, projectId, name: 'Bad run', ...base, scopeType: 'run', scopeId: createId() }),
      (err: unknown) => err instanceof svc.SavedReportServiceError && err.code === 'SAVED_REPORT_SCOPE_NOT_FOUND',
    )
    await assert.rejects(
      () => svc.createSavedReport({ actorId: ids.editorA, projectId, name: 'Bad project', ...base, scopeId: planId }),
      (err: unknown) => err instanceof svc.SavedReportServiceError && err.code === 'INVALID_INPUT',
    )
    await assert.rejects(
      () => svc.createSavedReport({ actorId: ids.editorA, projectId, name: '   ', ...base }),
      (err: unknown) => err instanceof svc.SavedReportServiceError && err.code === 'INVALID_INPUT',
    )
    const own = await svc.createSavedReport({ actorId: ids.editorA, projectId, name: 'Own', ...base })
    await assert.rejects(
      () => svc.updateSavedReport({ actorId: ids.editorA, projectId, reportId: own.id, name: '  ' }),
      (err: unknown) => err instanceof svc.SavedReportServiceError && err.code === 'INVALID_INPUT',
    )
    await assert.rejects(
      () => svc.updateSavedReport({ actorId: ids.editorA, projectId, reportId: own.id }),
      (err: unknown) => err instanceof svc.SavedReportServiceError && err.code === 'INVALID_INPUT',
    )
    // A plan and a run of this project are fine, and keep their scope.
    const byPlan = await svc.createSavedReport({ actorId: ids.editorA, projectId, name: 'By plan', ...base, scopeType: 'plan', scopeId: planId, rangeRuns: 3, compare: true })
    assert.equal(byPlan.scopeType, 'plan')
    assert.equal(byPlan.scopeId, planId)
    assert.equal(byPlan.rangeRuns, 3)
    assert.equal(byPlan.compare, true)
    const byRun = await svc.createSavedReport({ actorId: ids.editorA, projectId, name: 'By run', ...base, scopeType: 'run', scopeId: runId })
    assert.equal(byRun.scopeId, runId)
  })

  it('a report from another project is not found through this one', async () => {
    const elsewhere = await svc.createSavedReport({ actorId: SEED_ADMIN_ID, projectId: otherProjectId, name: 'Elsewhere', ...base, isShared: true })
    await isNotFound(() => svc.updateSavedReport({ actorId: SEED_ADMIN_ID, projectId, reportId: elsewhere.id, name: 'x' }))
    await isNotFound(() => svc.deleteSavedReport({ actorId: SEED_ADMIN_ID, projectId, reportId: elsewhere.id }))
  })

  // WI-212 (saved reports: a description, and edit a saved report's scope, range and Compare).
  async function fullRowOf(reportId: string) {
    const [[row]] = (await pool!.query(
      'SELECT name, description, scope_type, scope_id, range_runs, compare, is_shared, created_by FROM saved_reports WHERE id = ?',
      [reportId],
    )) as unknown as [
      Array<{
        name: string
        description: string | null
        scope_type: string
        scope_id: string | null
        range_runs: number
        compare: number
        is_shared: number
        created_by: string | null
      }>,
    ]
    return row
  }
  async function isInvalid(fn: () => Promise<unknown>, code: 'INVALID_INPUT' | 'SAVED_REPORT_SCOPE_NOT_FOUND' = 'INVALID_INPUT') {
    await assert.rejects(fn, (err: unknown) => err instanceof svc.SavedReportServiceError && err.code === code)
  }

  it('WI-212: a description saves through create (trimmed; empty is none)', async () => {
    const withDesc = await svc.createSavedReport({ actorId: ids.editorA, projectId, name: 'Described', description: '  For the weekly sync  ', ...base })
    assert.equal(withDesc.description, 'For the weekly sync')
    assert.equal((await fullRowOf(withDesc.id))!.description, 'For the weekly sync')
    const blank = await svc.createSavedReport({ actorId: ids.editorA, projectId, name: 'Blank', description: '   ', ...base })
    assert.equal(blank.description, null)
    assert.equal((await fullRowOf(blank.id))!.description, null)
    const none = await svc.createSavedReport({ actorId: ids.editorA, projectId, name: 'None', ...base })
    assert.equal(none.description, null)
  })

  it('WI-212: the creator changes scope, range, Compare and description in one edit; a project scope clears the id', async () => {
    const created = await svc.createSavedReport({ actorId: ids.editorA, projectId, name: 'Editable', ...base })
    const edited = await svc.updateSavedReport({
      actorId: ids.editorA,
      projectId,
      reportId: created.id,
      description: 'Plan view, last 12 runs',
      scopeType: 'plan',
      scopeId: planId,
      rangeRuns: 12,
      compare: true,
    })
    assert.equal(edited.scopeType, 'plan')
    assert.equal(edited.scopeId, planId)
    assert.equal(edited.rangeRuns, 12)
    assert.equal(edited.compare, true)
    assert.equal(edited.description, 'Plan view, last 12 runs')
    assert.equal(edited.name, 'Editable', 'fields not sent are unchanged')
    assert.equal(edited.isShared, false)
    const row = await fullRowOf(created.id)
    assert.deepEqual(
      { scope_type: row!.scope_type, scope_id: row!.scope_id, range_runs: row!.range_runs, compare: row!.compare, description: row!.description },
      { scope_type: 'plan', scope_id: planId, range_runs: 12, compare: 1, description: 'Plan view, last 12 runs' },
    )

    const toRun = await svc.updateSavedReport({ actorId: ids.editorA, projectId, reportId: created.id, scopeType: 'run', scopeId: runId })
    assert.equal(toRun.scopeId, runId)
    const toProject = await svc.updateSavedReport({ actorId: ids.editorA, projectId, reportId: created.id, scopeType: 'project', scopeId: null, description: '' })
    assert.equal(toProject.scopeType, 'project')
    assert.equal(toProject.scopeId, null)
    assert.equal(toProject.description, null, 'an empty description clears it')
    assert.equal((await fullRowOf(created.id))!.scope_id, null)
  })

  it('WI-212: a Project Administrator edits another user\'s shared report; the creator stays', async () => {
    const created = await svc.createSavedReport({ actorId: ids.editorA, projectId, name: 'A shared', ...base, isShared: true })
    const edited = await svc.updateSavedReport({
      actorId: ids.pa,
      projectId,
      reportId: created.id,
      name: 'A shared, by PA',
      description: 'Changed by the PA',
      scopeType: 'run',
      scopeId: runId,
      rangeRuns: 3,
    })
    assert.equal(edited.name, 'A shared, by PA')
    assert.equal(edited.scopeId, runId)
    assert.equal(edited.rangeRuns, 3)
    assert.equal(edited.createdBy, ids.editorA)
    assert.equal(edited.isMine, false)
    assert.equal(edited.canEdit, true)
    // Unsharing from the edit answers a row that is neither the PA's nor shared: the client drops it (N-BUG-27).
    const unshared = await svc.updateSavedReport({ actorId: ids.pa, projectId, reportId: created.id, isShared: false })
    assert.equal(unshared.isMine, false)
    assert.equal(unshared.isShared, false)
    assert.ok(!(await svc.listSavedReports({ actorId: ids.pa, projectId })).some((r) => r.id === created.id))
  })

  it('WI-212: Editor B gets 403 editing a shared report and 404 on a private one; nothing changes', async () => {
    const shared = await svc.createSavedReport({ actorId: ids.editorA, projectId, name: 'B cannot edit', description: 'Keep', ...base, isShared: true })
    const priv = await svc.createSavedReport({ actorId: ids.editorA, projectId, name: 'B cannot see', ...base })
    const before = await fullRowOf(shared.id)
    await isForbidden(() => svc.updateSavedReport({ actorId: ids.editorB, projectId, reportId: shared.id, scopeType: 'plan', scopeId: planId }))
    await isForbidden(() => svc.updateSavedReport({ actorId: ids.editorB, projectId, reportId: shared.id, description: 'Mine' }))
    await isForbidden(() => svc.updateSavedReport({ actorId: ids.viewer, projectId, reportId: shared.id, rangeRuns: 3 }))
    await isNotFound(() => svc.updateSavedReport({ actorId: ids.editorB, projectId, reportId: priv.id, compare: true }))
    assert.deepEqual(await fullRowOf(shared.id), before)
  })

  it('WI-212: validates the scope pair, range and description on edit', async () => {
    const own = await svc.createSavedReport({ actorId: ids.editorA, projectId, name: 'Validated', ...base })
    const otherRunId = createId()
    await pool!.query('INSERT INTO test_runs (id, run_ref, project_id, title) VALUES (?, ?, ?, ?)', [
      otherRunId,
      `TR-SR2-${stamp}`.slice(0, 20),
      otherProjectId,
      'Spec SR other run',
    ])
    await isInvalid(() => svc.updateSavedReport({ actorId: ids.editorA, projectId, reportId: own.id, scopeType: 'run', scopeId: otherRunId }), 'SAVED_REPORT_SCOPE_NOT_FOUND')
    await isInvalid(() => svc.updateSavedReport({ actorId: ids.editorA, projectId, reportId: own.id, scopeType: 'plan', scopeId: otherPlanId }), 'SAVED_REPORT_SCOPE_NOT_FOUND')
    await isInvalid(() => svc.updateSavedReport({ actorId: ids.editorA, projectId, reportId: own.id, scopeId: runId }))
    await isInvalid(() => svc.updateSavedReport({ actorId: ids.editorA, projectId, reportId: own.id, scopeType: 'run' }))
    await isInvalid(() => svc.updateSavedReport({ actorId: ids.editorA, projectId, reportId: own.id, scopeType: 'project', scopeId: planId }))
    await isInvalid(() => svc.updateSavedReport({ actorId: ids.editorA, projectId, reportId: own.id, rangeRuns: -1 }))
    await isInvalid(() => svc.updateSavedReport({ actorId: ids.editorA, projectId, reportId: own.id, rangeRuns: 2.5 }))
    await isInvalid(() => svc.updateSavedReport({ actorId: ids.editorA, projectId, reportId: own.id, description: 'x'.repeat(1001) }))
    await isInvalid(() => svc.createSavedReport({ actorId: ids.editorA, projectId, name: 'Too long', description: 'x'.repeat(1001), ...base }))
    const exact = await svc.updateSavedReport({ actorId: ids.editorA, projectId, reportId: own.id, description: 'y'.repeat(1000) })
    assert.equal(exact.description!.length, 1000)
    const row = await fullRowOf(own.id)
    assert.equal(row!.scope_type, 'project', 'refused edits changed nothing')
    assert.equal(row!.range_runs, 6)
  })

  // WI-213 (Create similar on an open saved report): the copy is a POST of the source's values, nothing more.
  it('WI-213: Editor B creates a report from Editor A\'s shared report\'s values: a new private report of B\'s, A\'s unchanged', async () => {
    const source = await svc.createSavedReport({
      actorId: ids.editorA,
      projectId,
      name: 'A source',
      description: 'The original',
      scopeType: 'plan',
      scopeId: planId,
      rangeRuns: 12,
      compare: true,
      isShared: true,
    })
    const before = await fullRowOf(source.id)
    const seen = (await svc.listSavedReports({ actorId: ids.editorB, projectId })).find((r) => r.id === source.id)
    assert.ok(seen, 'B sees the shared source')
    const copy = await svc.createSavedReport({
      actorId: ids.editorB,
      projectId,
      name: `${seen.name} (copy)`,
      description: seen.description,
      scopeType: seen.scopeType,
      scopeId: seen.scopeId,
      rangeRuns: seen.rangeRuns,
      compare: seen.compare,
      isShared: false,
    })
    assert.notEqual(copy.id, source.id)
    assert.equal(copy.createdBy, ids.editorB)
    assert.equal(copy.isMine, true)
    assert.equal(copy.canEdit, true)
    assert.equal(copy.isShared, false)
    assert.equal(copy.name, 'A source (copy)')
    assert.equal(copy.description, 'The original')
    assert.equal(copy.scopeId, planId)
    assert.equal(copy.rangeRuns, 12)
    assert.equal(copy.compare, true)
    assert.deepEqual(await fullRowOf(source.id), before, 'every field of the source is unchanged')
    // Private: Editor A doesn't see B's copy.
    assert.ok(!(await svc.listSavedReports({ actorId: ids.editorA, projectId })).some((r) => r.id === copy.id))
  })

  it('WI-213: the Viewer\'s copy is refused (403, reports.create) and creates nothing', async () => {
    const [[{ n: before }]] = (await pool!.query('SELECT COUNT(*) n FROM saved_reports WHERE project_id = ?', [projectId])) as unknown as [[{ n: number }]]
    await isForbidden(() => svc.createSavedReport({ actorId: ids.viewer, projectId, name: 'Shared one (copy)', ...base }))
    const [[{ n: after }]] = (await pool!.query('SELECT COUNT(*) n FROM saved_reports WHERE project_id = ?', [projectId])) as unknown as [[{ n: number }]]
    assert.equal(Number(after), Number(before))
  })

  it('clearing a project, or deleting it, removes its saved reports', async () => {
    const { createProject } = await import('./ProjectService')
    const { clearProjectContentData } = await import('../src/seed/clear')
    const { db } = await import('../src/index')
    const count = async (p: string) => {
      const [[r]] = (await pool!.query('SELECT COUNT(*) AS n FROM saved_reports WHERE project_id = ?', [p])) as unknown as [
        Array<{ n: number }>,
      ]
      return Number(r!.n)
    }
    const cleared = await createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug: `spec-sr-c-${stamp}`, name: `Spec SR clear ${stamp}` })
    const dropped = await createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug: `spec-sr-d-${stamp}`, name: `Spec SR drop ${stamp}` })
    try {
      for (const p of [cleared.id, dropped.id]) {
        await svc.createSavedReport({ actorId: SEED_ADMIN_ID, projectId: p, name: 'One', ...base })
        await svc.createSavedReport({ actorId: SEED_ADMIN_ID, projectId: p, name: 'Two', ...base, isShared: true })
        assert.equal(await count(p), 2)
      }
      const result = await clearProjectContentData(db as never, [cleared.id])
      assert.equal(result.done, true)
      assert.equal(result.counts.saved_reports, 2)
      assert.equal(await count(cleared.id), 0)
      await pool!.query('DELETE FROM projects WHERE id = ?', [dropped.id])
      assert.equal(await count(dropped.id), 0)
    } finally {
      await pool!.query('DELETE FROM projects WHERE id IN (?)', [[cleared.id, dropped.id]])
    }
  })
})
