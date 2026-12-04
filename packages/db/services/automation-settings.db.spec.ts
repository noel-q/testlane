/**
 * WI-158b (part 1): Admin › Automation's service (AutomationSettingsService) and the run pin.
 * Sources and fields are derived from a spec org's automated runs and merged with the settings rows; display names,
 * retention overrides and the org setting round-trip; only a Super Admin, in the org they act in, may read or write
 * (B1); a manual run can't be pinned.
 * Writes data, so it runs only on a disposable database (src/testing/disposable-db.ts).
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test --test-concurrency=1 services/automation-settings.db.spec.ts
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ORG_ID, skipUnlessDisposable } from '../src/testing/disposable-db'
import { createId } from '../src/utils/id'

const skip = skipUnlessDisposable()
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

/** The seeded demo project, in the seeded org: another org for the spec's Super Admin. */
const SEED_DEMO_PROJECT_ID = '01SEED00000000000000000016'

after(async () => {
  await pool?.end()
})

describe('automation settings (WI-158b)', { skip }, () => {
  let svc: typeof import('./AutomationSettingsService')
  const stamp = Date.now().toString(36)
  const orgId = createId()
  const ids = {
    superAdmin: createId(),
    orgAdmin: createId(),
    projectAdmin: createId(),
    adminRole: createId(),
    paRole: createId(),
    p1: createId(),
    p2: createId(),
    alpha1: createId(),
    alpha2: createId(),
    beta1: createId(),
    manual: createId(),
  }

  async function run(id: string, projectId: string, ref: string, automated: { source: string; fields: Record<string, string> } | null, createdAt: string) {
    await pool!.query(
      `INSERT INTO test_runs (id, run_ref, project_id, title, status, is_automated, automation_source, automation_fields, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)`,
      [
        id,
        ref,
        projectId,
        `Spec ${ref}`,
        automated ? 1 : 0,
        automated?.source ?? null,
        automated ? JSON.stringify(automated.fields) : null,
        createdAt,
        createdAt,
      ],
    )
  }

  async function rejects(fn: () => Promise<unknown>, code: string) {
    await assert.rejects(fn, (err: unknown) => (err as { code?: string }).code === code)
  }

  async function auditRows(action: string): Promise<Array<{ org_id: string | null; old_value: unknown; new_value: unknown }>> {
    const [rows] = await pool!.query('SELECT org_id, old_value, new_value FROM audit_log WHERE org_id = ? AND action = ? ORDER BY created_at, id', [
      orgId,
      action,
    ])
    return rows as Array<{ org_id: string | null; old_value: unknown; new_value: unknown }>
  }

  before(async () => {
    svc = await import('./AutomationSettingsService')
    await pool!.query('INSERT INTO organisations (id, slug, name) VALUES (?, ?, ?)', [orgId, `spec-aut-${stamp}`, `Spec automation ${stamp}`])
    const [roles] = (await pool!.query(
      "SELECT id FROM role_definitions WHERE org_id = ? AND is_built_in = 1 AND name = 'Super Admin'",
      [SEED_ORG_ID],
    )) as unknown as [Array<{ id: string }>]
    // The spec org's two roles copy the seeded org's built-in permissions.
    for (const [roleId, name] of [[ids.adminRole, 'Administrator'], [ids.paRole, 'Project Administrator']] as const) {
      await pool!.query(
        `INSERT INTO role_definitions (id, org_id, name, is_project_level, is_built_in, permissions, level)
         SELECT ?, ?, name, is_project_level, 1, permissions, level FROM role_definitions
         WHERE org_id = ? AND is_built_in = 1 AND name = ?`,
        [roleId, orgId, SEED_ORG_ID, name],
      )
    }
    // The Super Admin's home is the seeded org; they act in the spec org (WI-109).
    await pool!.query(
      `INSERT INTO users (id, org_id, active_org_id, email, name, role_definition_id, is_active) VALUES
       (?, ?, ?, ?, 'Spec AUT super', ?, 1), (?, ?, NULL, ?, 'Spec AUT admin', ?, 1), (?, ?, NULL, ?, 'Spec AUT pa', ?, 1)`,
      [
        ids.superAdmin, SEED_ORG_ID, orgId, `spec-aut-super-${stamp}@example.test`, roles[0]!.id,
        ids.orgAdmin, orgId, `spec-aut-admin-${stamp}@example.test`, ids.adminRole,
        ids.projectAdmin, orgId, `spec-aut-pa-${stamp}@example.test`, ids.paRole,
      ],
    )
    await pool!.query(
      `INSERT INTO projects (id, org_id, slug, name, status, created_by) VALUES
       (?, ?, ?, 'Spec AUT one', 'active', ?), (?, ?, ?, 'Spec AUT two', 'active', ?)`,
      [ids.p1, orgId, `aut1-${stamp}`, ids.orgAdmin, ids.p2, orgId, `aut2-${stamp}`, ids.orgAdmin],
    )
    await pool!.query('INSERT INTO project_roles (id, user_id, project_id, role_definition_id) VALUES (?, ?, ?, ?)', [
      createId(),
      ids.projectAdmin,
      ids.p1,
      ids.paRole,
    ])
    await run(ids.alpha1, ids.p1, 'RUN-001', { source: 'alpha', fields: { env_name: 'qa', aut_version: '1.0' } }, '2026-11-01 10:00:00')
    await run(ids.alpha2, ids.p1, 'RUN-002', { source: 'alpha', fields: { env_name: 'qa', aut_version: '1.1' } }, '2026-11-02 10:00:00')
    await run(ids.beta1, ids.p2, 'RUN-001', { source: 'beta', fields: { env_name: 'uat', env_host: 'h1' } }, '2026-11-03 10:00:00')
    await run(ids.manual, ids.p1, 'RUN-003', null, '2026-11-03 11:00:00')
  })

  after(async () => {
    await pool!.query('DELETE FROM audit_log WHERE org_id = ? OR project_id IN (?)', [orgId, [ids.p1, ids.p2]])
    await pool!.query('DELETE FROM test_runs WHERE project_id IN (?)', [[ids.p1, ids.p2]])
    await pool!.query('DELETE FROM project_roles WHERE project_id IN (?)', [[ids.p1, ids.p2]])
    await pool!.query('DELETE FROM projects WHERE id IN (?)', [[ids.p1, ids.p2]])
    await pool!.query('DELETE FROM users WHERE id IN (?)', [[ids.superAdmin, ids.orgAdmin, ids.projectAdmin]])
    await pool!.query('DELETE FROM role_definitions WHERE id IN (?)', [[ids.adminRole, ids.paRole]])
    await pool!.query('DELETE FROM organisations WHERE id = ?', [orgId])
  })

  it('lists two sources and three fields from the automated runs, with their projects and counts', async () => {
    const view = await svc.getAutomationAdminView(ids.superAdmin)
    assert.deepEqual(view.settings, { retentionDays: 'off' })
    assert.deepEqual(
      view.sources.map((s) => [s.name, s.projectId, s.runCount, s.retention, s.displayName]),
      [
        ['alpha', ids.p1, 2, 'inherit', null],
        ['beta', ids.p2, 1, 'inherit', null],
      ],
    )
    const alpha = view.sources[0]!
    assert.equal(alpha.projectKey, `AUT1-${stamp}`.toUpperCase())
    assert.equal(alpha.lastRunAt?.toISOString(), '2026-11-02T10:00:00.000Z')
    assert.deepEqual(
      view.fields.map((f) => [f.name, f.projects.map((p) => p.id).sort()]),
      [
        ['aut_version', [ids.p1]],
        ['env_host', [ids.p2]],
        ['env_name', [ids.p1, ids.p2].sort()],
      ],
    )
  })

  it('a recycled run no longer makes its source appear; an archived one still does', async () => {
    await pool!.query("UPDATE test_runs SET status = 'archived', recycled_at = NOW() WHERE id = ?", [ids.beta1])
    try {
      const view = await svc.getAutomationAdminView(ids.superAdmin)
      assert.deepEqual(view.sources.map((s) => s.name), ['alpha'])
      assert.equal(view.fields.some((f) => f.name === 'env_host'), false)
      await pool!.query('UPDATE test_runs SET recycled_at = NULL WHERE id = ?', [ids.beta1])
      const archived = await svc.getAutomationAdminView(ids.superAdmin)
      assert.deepEqual(archived.sources.map((s) => s.name), ['alpha', 'beta'])
    } finally {
      await pool!.query("UPDATE test_runs SET status = 'active', recycled_at = NULL WHERE id = ?", [ids.beta1])
    }
  })

  it('a source display name and retention override round-trip, with one audit row each write', async () => {
    const saved = await svc.updateAutomationSource(ids.superAdmin, {
      projectId: ids.p1,
      name: 'alpha',
      displayName: '  Alpha suite ',
      retention: '30',
    })
    assert.equal(saved.displayName, 'Alpha suite')
    assert.equal(saved.retention, '30')
    assert.equal(saved.runCount, 2)
    const listed = (await svc.listAutomationSources(ids.superAdmin)).find((s) => s.name === 'alpha')!
    assert.equal(listed.displayName, 'Alpha suite')
    assert.equal(listed.retention, '30')
    assert.equal(await svc.automationSourceLabel(ids.p1, 'alpha'), 'Alpha suite')
    // Retention only: the display name stays.
    const inherit = await svc.updateAutomationSource(ids.superAdmin, { projectId: ids.p1, name: 'alpha', retention: 'inherit' })
    assert.equal(inherit.displayName, 'Alpha suite')
    assert.equal(inherit.retention, 'inherit')
    // The same values again: no write, no audit row.
    await svc.updateAutomationSource(ids.superAdmin, { projectId: ids.p1, name: 'alpha', retention: 'inherit' })
    const rows = await auditRows('automation.source_updated')
    assert.equal(rows.length, 2)
    assert.deepEqual(rows[0]!.new_value, { displayName: 'Alpha suite', retention: '30' })
  })

  it('a setting whose source has no runs left is still listed', async () => {
    await svc.updateAutomationSource(ids.superAdmin, { projectId: ids.p2, name: 'gone', retention: 'off' })
    const gone = (await svc.listAutomationSources(ids.superAdmin)).find((s) => s.name === 'gone')!
    assert.equal(gone.runCount, 0)
    assert.equal(gone.retention, 'off')
    assert.equal(gone.lastRunAt, null)
    // Cleared to nothing: the row goes, and the source with it.
    await svc.updateAutomationSource(ids.superAdmin, { projectId: ids.p2, name: 'gone', retention: 'inherit', displayName: null })
    assert.equal((await svc.listAutomationSources(ids.superAdmin)).some((s) => s.name === 'gone'), false)
  })

  it('a field display name round-trips and an empty one clears it', async () => {
    const field = await svc.updateAutomationField(ids.superAdmin, { name: 'env_name', displayName: 'Environment name' })
    assert.equal(field.displayName, 'Environment name')
    assert.equal(field.projects.length, 2)
    assert.deepEqual(await svc.automationFieldLabels(orgId, ['env_name', 'aut_version']), { env_name: 'Environment name' })
    await svc.updateAutomationField(ids.superAdmin, { name: 'aut_version', displayName: 'Build' })
    await svc.updateAutomationField(ids.superAdmin, { name: 'aut_version', displayName: '  ' })
    const fields = await svc.listAutomationFields(ids.superAdmin)
    assert.equal(fields.find((f) => f.name === 'aut_version')!.displayName, null)
    assert.equal(fields.find((f) => f.name === 'env_name')!.displayName, 'Environment name')
    assert.equal((await auditRows('automation.field_updated')).length, 3)
  })

  it('the run summary carries the display names for its own fields and source (task-02, B3)', async () => {
    const { getRunSummary } = await import('../src/runs/read')
    const summary = await getRunSummary({ actorId: ids.superAdmin, projectId: ids.p1, runId: ids.alpha1 })
    assert.deepEqual(summary.details.automationFieldLabels, { env_name: 'Environment name' })
    assert.equal(summary.details.automationSourceLabel, 'Alpha suite')
    const beta = await getRunSummary({ actorId: ids.superAdmin, projectId: ids.p2, runId: ids.beta1 })
    assert.deepEqual(beta.details.automationFieldLabels, { env_name: 'Environment name' })
    assert.equal(beta.details.automationSourceLabel, null)
    const manual = await getRunSummary({ actorId: ids.superAdmin, projectId: ids.p1, runId: ids.manual })
    assert.deepEqual(manual.details.automationFieldLabels, {})
    assert.equal(manual.details.automationSourceLabel, null)
  })

  it('the org retention setting round-trips and is audited', async () => {
    assert.deepEqual(await svc.updateAutomationSettings(ids.superAdmin, { retentionDays: '90' }), { retentionDays: '90' })
    assert.deepEqual(await svc.getAutomationSettings(ids.superAdmin), { retentionDays: '90' })
    const [[org]] = (await pool!.query('SELECT settings FROM organisations WHERE id = ?', [orgId])) as unknown as [
      Array<{ settings: Record<string, string> }>,
    ]
    assert.equal(org!.settings.automationRetentionDays, '90')
    const rows = await auditRows('automation.retention_updated')
    assert.equal(rows.length, 1)
    assert.deepEqual(rows[0]!.old_value, { retentionDays: 'off' })
    assert.deepEqual(rows[0]!.new_value, { retentionDays: '90' })
    await svc.updateAutomationSettings(ids.superAdmin, { retentionDays: 'off' })
  })

  it('refuses an org Administrator and a Project Administrator (Super Admin only, B1)', async () => {
    for (const actor of [ids.orgAdmin, ids.projectAdmin]) {
      await rejects(() => svc.getAutomationAdminView(actor), 'INSUFFICIENT_PERMISSIONS')
      await rejects(() => svc.updateAutomationSettings(actor, { retentionDays: '7' }), 'INSUFFICIENT_PERMISSIONS')
      await rejects(
        () => svc.updateAutomationSource(actor, { projectId: ids.p1, name: 'alpha', displayName: 'x' }),
        'INSUFFICIENT_PERMISSIONS',
      )
      await rejects(() => svc.updateAutomationField(actor, { name: 'env_name', displayName: 'x' }), 'INSUFFICIENT_PERMISSIONS')
    }
  })

  it('a Super Admin sees only the org they act in, and another org\'s project is 404', async () => {
    const view = await svc.getAutomationAdminView(ids.superAdmin)
    assert.ok(view.sources.every((s) => s.projectId === ids.p1 || s.projectId === ids.p2))
    assert.ok(view.fields.every((f) => f.projects.every((p) => p.id === ids.p1 || p.id === ids.p2)))
    await rejects(
      () => svc.updateAutomationSource(ids.superAdmin, { projectId: SEED_DEMO_PROJECT_ID, name: 'alpha', displayName: 'x' }),
      'PROJECT_NOT_FOUND',
    )
  })

  it('pins and unpins an automated run; a manual run answers NOT_AUTOMATED', async () => {
    const { getRunSummary } = await import('../src/runs/read')
    const pinned = await svc.pinAutomatedRun({ actorId: ids.superAdmin, projectId: ids.p1, runId: ids.alpha1 })
    assert.ok(pinned.pinnedAt)
    assert.equal(pinned.pinnedBy, ids.superAdmin)
    const summary = await getRunSummary({ actorId: ids.superAdmin, projectId: ids.p1, runId: ids.alpha1 })
    assert.equal(summary.details.pinnedAt?.toISOString(), pinned.pinnedAt!.toISOString())
    assert.equal(summary.details.pinnedBy, ids.superAdmin)
    // The Project Administrator holds testRuns.edit on p1.
    const unpinned = await svc.unpinAutomatedRun({ actorId: ids.projectAdmin, projectId: ids.p1, runId: ids.alpha1 })
    assert.equal(unpinned.pinnedAt, null)
    const after = await getRunSummary({ actorId: ids.superAdmin, projectId: ids.p1, runId: ids.alpha1 })
    assert.equal(after.details.pinnedAt, null)
    await rejects(() => svc.pinAutomatedRun({ actorId: ids.superAdmin, projectId: ids.p1, runId: ids.manual }), 'NOT_AUTOMATED')
    await rejects(() => svc.pinAutomatedRun({ actorId: ids.superAdmin, projectId: ids.p2, runId: ids.alpha1 }), 'RUN_NOT_FOUND')
    const [rows] = (await pool!.query(
      "SELECT action FROM audit_log WHERE project_id = ? AND entity_id = ? AND action IN ('run.pinned', 'run.unpinned') ORDER BY created_at, id",
      [ids.p1, ids.alpha1],
    )) as unknown as [Array<{ action: string }>]
    assert.deepEqual(rows.map((r) => r.action), ['run.pinned', 'run.unpinned'])
  })
})

describe('automation retention job (WI-158b task-03, B4)', { skip }, () => {
  let retention: typeof import('./AutomationRetentionService')
  let settings: typeof import('./AutomationSettingsService')
  const stamp = Date.now().toString(36)
  const orgId = createId()
  const ids = {
    superAdmin: createId(),
    project: createId(),
    r40: createId(),
    r10: createId(),
    pinned40: createId(),
    keep40: createId(),
    fast10: createId(),
    busy40: createId(),
    manual40: createId(),
    job: createId(),
    // BUG-494: an archived project in the spec org; a deactivated org with its own project and period.
    archivedProject: createId(),
    inactiveOrg: createId(),
    inactiveProject: createId(),
  }

  async function run(id: string, ref: string, source: string | null, daysAgo: number, pinned = false, projectId = ids.project) {
    await pool!.query(
      `INSERT INTO test_runs (id, run_ref, project_id, title, status, is_automated, automation_source, automation_fields,
         pinned_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?, NOW() - INTERVAL ? DAY, NOW() - INTERVAL ? DAY)`,
      [id, ref, projectId, `Spec ${ref}`, source ? 1 : 0, source, source ? '{"env_name":"qa"}' : null,
        pinned ? new Date() : null, daysAgo, daysAgo],
    )
  }

  async function rejects(fn: () => Promise<unknown>, code: string) {
    await assert.rejects(fn, (err: unknown) => (err as { code?: string }).code === code)
  }

  async function pinState(id: string): Promise<{ pinned: boolean; pinnedBy: string | null }> {
    const [[row]] = (await pool!.query('SELECT pinned_at, pinned_by FROM test_runs WHERE id = ?', [id])) as unknown as [
      Array<{ pinned_at: Date | null; pinned_by: string | null }>,
    ]
    return { pinned: row!.pinned_at !== null, pinnedBy: row!.pinned_by }
  }

  async function auditFor(id: string, action: string): Promise<Array<{ actor_id: string | null; metadata: Record<string, unknown> }>> {
    const [rows] = (await pool!.query(
      'SELECT actor_id, metadata FROM audit_log WHERE entity_type = ? AND entity_id = ? AND action = ? ORDER BY created_at, id',
      ['test_run', id, action],
    )) as unknown as [Array<{ actor_id: string | null; metadata: Record<string, unknown> }>]
    return rows
  }

  async function state(id: string): Promise<{ status: string; recycled: boolean; recycledBy: string | null; before: string | null }> {
    const [[row]] = (await pool!.query(
      'SELECT status, recycled_at, recycled_by, status_before_recycle FROM test_runs WHERE id = ?',
      [id],
    )) as unknown as [Array<{ status: string; recycled_at: Date | null; recycled_by: string | null; status_before_recycle: string | null }>]
    return { status: row!.status, recycled: row!.recycled_at !== null, recycledBy: row!.recycled_by, before: row!.status_before_recycle }
  }

  before(async () => {
    retention = await import('./AutomationRetentionService')
    settings = await import('./AutomationSettingsService')
    await pool!.query('INSERT INTO organisations (id, slug, name) VALUES (?, ?, ?)', [orgId, `spec-ret-${stamp}`, `Spec retention ${stamp}`])
    const [roles] = (await pool!.query(
      "SELECT id FROM role_definitions WHERE org_id = ? AND is_built_in = 1 AND name = 'Super Admin'",
      [SEED_ORG_ID],
    )) as unknown as [Array<{ id: string }>]
    await pool!.query(
      "INSERT INTO users (id, org_id, active_org_id, email, name, role_definition_id, is_active) VALUES (?, ?, ?, ?, 'Spec RET super', ?, 1)",
      [ids.superAdmin, SEED_ORG_ID, orgId, `spec-ret-super-${stamp}@example.test`, roles[0]!.id],
    )
    await pool!.query(
      "INSERT INTO projects (id, org_id, slug, name, status, created_by) VALUES (?, ?, ?, 'Spec RET', 'active', ?)",
      [ids.project, orgId, `ret-${stamp}`, ids.superAdmin],
    )
    await run(ids.r40, 'RUN-001', 'gamma', 40)
    await run(ids.r10, 'RUN-002', 'gamma', 10)
    await run(ids.pinned40, 'RUN-003', 'gamma', 40, true)
    await run(ids.keep40, 'RUN-004', 'keep', 40)
    await run(ids.fast10, 'RUN-005', 'fast', 10)
    await run(ids.busy40, 'RUN-006', 'gamma', 40)
    await run(ids.manual40, 'RUN-007', null, 40)
    // A results post still queued for busy40: ready = 0, so no drain on the lane picks it up.
    await pool!.query(
      `INSERT INTO bulk_jobs (id, project_id, actor_id, job_type, payload, status, ready, result_entity_id)
       VALUES (?, ?, ?, 'automation_ingest', '{}', 'queued', 0, ?)`,
      [ids.job, ids.project, ids.superAdmin, ids.busy40],
    )
  })

  after(async () => {
    const projectIds = [ids.project, ids.archivedProject, ids.inactiveProject]
    await pool!.query('DELETE FROM bulk_jobs WHERE id = ?', [ids.job])
    await pool!.query('DELETE FROM audit_log WHERE org_id IN (?) OR project_id IN (?)', [[orgId, ids.inactiveOrg], projectIds])
    await pool!.query('DELETE FROM test_runs WHERE project_id IN (?)', [projectIds])
    await pool!.query('DELETE FROM automation_sources WHERE project_id IN (?)', [projectIds])
    await pool!.query('DELETE FROM projects WHERE id IN (?)', [projectIds])
    await pool!.query('DELETE FROM users WHERE id = ?', [ids.superAdmin])
    await pool!.query('DELETE FROM organisations WHERE id IN (?)', [[orgId, ids.inactiveOrg]])
  })

  it('with the org at Off and no source period, the job is skipped and nothing moves', async () => {
    const outcome = await retention.runAutomationRetention({ orgIds: [orgId] })
    assert.deepEqual(outcome, { status: 'skipped', result: { reason: 'no_retention_set' } })
    for (const id of [ids.r40, ids.keep40, ids.busy40, ids.manual40]) assert.equal((await state(id)).recycled, false)
  })

  it('org at 30 days: the 40-day run goes to the bin as the system; pinned, Off-source, busy, newer and manual runs stay', async () => {
    await settings.updateAutomationSettings(ids.superAdmin, { retentionDays: '30' })
    await settings.updateAutomationSource(ids.superAdmin, { projectId: ids.project, name: 'keep', retention: 'off' })
    await settings.updateAutomationSource(ids.superAdmin, { projectId: ids.project, name: 'fast', retention: '7' })
    const outcome = await retention.runAutomationRetention({ orgIds: [orgId] })
    assert.deepEqual(outcome, { status: 'ok', result: { recycled: 2, kept: { pinned: 1, busy: 1 }, orgsChecked: 1 } })
    assert.deepEqual(await state(ids.r40), { status: 'archived', recycled: true, recycledBy: null, before: 'active' })
    assert.equal((await state(ids.fast10)).recycled, true, 'the 7-day source override moves its 10-day run')
    for (const id of [ids.r10, ids.pinned40, ids.keep40, ids.busy40, ids.manual40]) {
      assert.equal((await state(id)).recycled, false, id)
    }
    const [rows] = (await pool!.query(
      "SELECT actor_id, metadata FROM audit_log WHERE project_id = ? AND entity_id = ? AND action = 'run.recycled'",
      [ids.project, ids.r40],
    )) as unknown as [Array<{ actor_id: string | null; metadata: Record<string, unknown> }>]
    assert.equal(rows.length, 1)
    assert.equal(rows[0]!.actor_id, null)
    assert.deepEqual(rows[0]!.metadata, { runRef: 'RUN-001', reason: 'automation_retention', days: 30, source: 'gamma' })
  })

  it('a second pass moves nothing new, and a restored run is back as it was, pinned by the restorer (BUG-495)', async () => {
    const outcome = await retention.runAutomationRetention({ orgIds: [orgId] })
    assert.deepEqual(outcome, { status: 'ok', result: { recycled: 0, kept: { pinned: 1, busy: 1 }, orgsChecked: 1 } })
    const { restoreRun } = await import('./TestRunService')
    const restored = await restoreRun({ actorId: ids.superAdmin, projectId: ids.project, runId: ids.r40 })
    assert.equal(restored.pinnedOnRestore, true)
    assert.deepEqual(await state(ids.r40), { status: 'active', recycled: false, recycledBy: null, before: null })
    // The job moved it, so the restore pinned it: by the restoring person, audited like a manual pin.
    assert.deepEqual(await pinState(ids.r40), { pinned: true, pinnedBy: ids.superAdmin })
    const pins = await auditFor(ids.r40, 'run.pinned')
    assert.equal(pins.length, 1)
    assert.equal(pins[0]!.actor_id, ids.superAdmin)
    assert.deepEqual(pins[0]!.metadata, { runRef: 'RUN-001', reason: 'restored_after_retention' })
    // The next pass leaves it, counted as pinned.
    const next = await retention.runAutomationRetention({ orgIds: [orgId] })
    assert.deepEqual(next, { status: 'ok', result: { recycled: 0, kept: { pinned: 2, busy: 1 }, orgsChecked: 1 } })
    assert.equal((await state(ids.r40)).recycled, false)
  })

  it('runs held by stuck jobs never fill the batch: more of them than the limit, and the expired runs behind still move', async () => {
    // Older than everything else, so before the hub's review fix they took every slot of a small batch.
    const stuck = [createId(), createId(), createId(), createId()]
    const addToRun = createId()
    const behind = createId()
    const jobs = [createId(), createId(), createId(), createId(), createId()]
    try {
      for (const [i, id] of stuck.entries()) {
        await run(id, `RUN-1${i}`, 'gamma', 60 + i)
        await pool!.query(
          `INSERT INTO bulk_jobs (id, project_id, actor_id, job_type, payload, status, ready, result_entity_id)
           VALUES (?, ?, ?, 'automation_ingest', '{}', 'running', 0, ?)`,
          [jobs[i], ids.project, ids.superAdmin, id],
        )
      }
      await run(addToRun, 'RUN-20', 'gamma', 70)
      await pool!.query(
        `INSERT INTO bulk_jobs (id, project_id, actor_id, job_type, payload, status, ready)
         VALUES (?, ?, ?, 'bulk_add_to_run', JSON_OBJECT('runId', ?), 'queued', 0)`,
        [jobs[4], ids.project, ids.superAdmin, addToRun],
      )
      await run(behind, 'RUN-30', 'gamma', 45)
      const outcome = await retention.runAutomationRetention({ orgIds: [orgId], limit: 3 })
      // Moved: the 45-day run behind the stuck ones. Pinned: pinned40 and the restored 40-day run (BUG-495). Busy:
      // busy40, four stuck posts, one add.
      assert.deepEqual(outcome, { status: 'ok', result: { recycled: 1, kept: { pinned: 2, busy: 6 }, orgsChecked: 1 } })
      assert.equal((await state(behind)).recycled, true)
      assert.equal((await state(ids.r40)).recycled, false)
      for (const id of [...stuck, addToRun, ids.busy40]) assert.equal((await state(id)).recycled, false, id)
    } finally {
      await pool!.query('DELETE FROM bulk_jobs WHERE id IN (?)', [jobs])
    }
  })

  it('a run a person binned is restored unpinned; one the job binned after a person\'s bin and restore is pinned (BUG-495)', async () => {
    const { recycleRun, recycleRunAsSystem, restoreRun } = await import('./TestRunService')
    const person = createId()
    const twice = createId()
    await run(person, 'RUN-40', 'gamma', 40)
    await run(twice, 'RUN-41', 'gamma', 40)
    try {
      await recycleRun({ actorId: ids.superAdmin, projectId: ids.project, runId: person })
      const restored = await restoreRun({ actorId: ids.superAdmin, projectId: ids.project, runId: person })
      assert.equal(restored.pinnedOnRestore, false)
      assert.deepEqual(await pinState(person), { pinned: false, pinnedBy: null })
      assert.equal((await auditFor(person, 'run.pinned')).length, 0)

      // Binned by a person, restored, then by the job: the newest run.recycled row decides.
      await recycleRun({ actorId: ids.superAdmin, projectId: ids.project, runId: twice })
      await restoreRun({ actorId: ids.superAdmin, projectId: ids.project, runId: twice })
      await recycleRunAsSystem({ projectId: ids.project, runId: twice, reason: { reason: 'automation_retention', days: 30, source: 'gamma' } })
      const again = await restoreRun({ actorId: ids.superAdmin, projectId: ids.project, runId: twice })
      assert.equal(again.pinnedOnRestore, true)
      assert.deepEqual(await pinState(twice), { pinned: true, pinnedBy: ids.superAdmin })
      assert.equal((await auditFor(twice, 'run.pinned')).length, 1)
    } finally {
      await pool!.query('DELETE FROM audit_log WHERE entity_id IN (?)', [[person, twice]])
      await pool!.query('DELETE FROM test_runs WHERE id IN (?)', [[person, twice]])
    }
  })

  it('a pin set between the job\'s read and its recycle keeps the run: RUN_PINNED under the lock (BUG-496)', async () => {
    const { recycleRun, recycleRunAsSystem, restoreRun } = await import('./TestRunService')
    const raced = createId()
    await run(raced, 'RUN-42', 'gamma', 40)
    try {
      // As the job would: the run was a candidate (unpinned), then someone pins it before its recycle.
      await settings.pinAutomatedRun({ actorId: ids.superAdmin, projectId: ids.project, runId: raced })
      await rejects(
        () => recycleRunAsSystem({ projectId: ids.project, runId: raced, reason: { reason: 'automation_retention', days: 30, source: 'gamma' } }),
        'RUN_PINNED',
      )
      assert.equal((await state(raced)).recycled, false)
      assert.equal((await auditFor(raced, 'run.recycled')).length, 0)
      // A person's Delete still bins a pinned run: the pin guards retention only.
      await recycleRun({ actorId: ids.superAdmin, projectId: ids.project, runId: raced })
      assert.equal((await state(raced)).recycled, true)
      await restoreRun({ actorId: ids.superAdmin, projectId: ids.project, runId: raced })
    } finally {
      await pool!.query('DELETE FROM audit_log WHERE entity_id = ?', [raced])
      await pool!.query('DELETE FROM test_runs WHERE id = ?', [raced])
    }
  })

  it('a results post started between the job\'s read and its recycle keeps the run (BUG-496)', async () => {
    const { recycleRunAsSystem } = await import('./TestRunService')
    const filling = createId()
    const job = createId()
    await run(filling, 'RUN-43', 'gamma', 40)
    try {
      await pool!.query(
        `INSERT INTO bulk_jobs (id, project_id, actor_id, job_type, payload, status, ready, result_entity_id)
         VALUES (?, ?, ?, 'automation_ingest', '{}', 'queued', 0, ?)`,
        [job, ids.project, ids.superAdmin, filling],
      )
      await rejects(
        () => recycleRunAsSystem({ projectId: ids.project, runId: filling, reason: { reason: 'automation_retention', days: 30, source: 'gamma' } }),
        'JOB_IN_PROGRESS',
      )
      assert.equal((await state(filling)).recycled, false)
    } finally {
      await pool!.query('DELETE FROM bulk_jobs WHERE id = ?', [job])
      await pool!.query('DELETE FROM audit_log WHERE entity_id = ?', [filling])
      await pool!.query('DELETE FROM test_runs WHERE id = ?', [filling])
    }
  })

  it('pinning a run in the bin refuses RUN_IN_RECYCLE_BIN and writes no audit row, also when it went there after the read (BUG-496)', async () => {
    const { recycleRun } = await import('./TestRunService')
    const binned = createId()
    const late = createId()
    await run(binned, 'RUN-44', 'gamma', 40)
    await run(late, 'RUN-45', 'gamma', 40)
    const conn = await pool!.getConnection()
    try {
      await recycleRun({ actorId: ids.superAdmin, projectId: ids.project, runId: binned })
      const before = (await auditFor(binned, 'run.pinned')).length
      await rejects(() => settings.pinAutomatedRun({ actorId: ids.superAdmin, projectId: ids.project, runId: binned }), 'RUN_IN_RECYCLE_BIN')
      assert.equal((await auditFor(binned, 'run.pinned')).length, before)

      // The post-read path, without a seam: hold the row lock, let the pin read the run (not in the bin) and wait on
      // its UPDATE, bin the run and commit; the pin's UPDATE then changes no row.
      await conn.beginTransaction()
      await conn.query('SELECT id FROM test_runs WHERE id = ? FOR UPDATE', [late])
      const pin = settings.pinAutomatedRun({ actorId: ids.superAdmin, projectId: ids.project, runId: late })
      const outcome = pin.then(() => 'pinned', (err: { code?: string }) => err.code ?? 'error')
      await new Promise((resolve) => setTimeout(resolve, 600))
      await conn.query("UPDATE test_runs SET recycled_at = NOW(), status = 'archived', status_before_recycle = 'active' WHERE id = ?", [late])
      await conn.commit()
      assert.equal(await outcome, 'RUN_IN_RECYCLE_BIN')
      assert.deepEqual(await pinState(late), { pinned: false, pinnedBy: null })
      assert.equal((await auditFor(late, 'run.pinned')).length, 0)
    } finally {
      conn.release()
      await pool!.query('DELETE FROM audit_log WHERE entity_id IN (?)', [[binned, late]])
      await pool!.query('DELETE FROM test_runs WHERE id IN (?)', [[binned, late]])
    }
  })

  it('leaves an archived project\'s and a deactivated organisation\'s expired runs, counted in neither pinned nor busy (BUG-494)', async () => {
    // Settle what earlier tests left expired, so the counts below change only by what this test adds.
    const settled = await retention.runAutomationRetention({ orgIds: [orgId] })
    assert.equal(settled.status, 'ok')
    const baseline = await retention.runAutomationRetention({ orgIds: [orgId] })
    assert.equal(baseline.status, 'ok')
    const kept = baseline.status === 'ok' ? baseline.result.kept : null

    const archivedRun = createId()
    const inactiveRun = createId()
    await pool!.query(
      "INSERT INTO projects (id, org_id, slug, name, status, created_by) VALUES (?, ?, ?, 'Spec RET archived', 'archived', ?)",
      [ids.archivedProject, orgId, `ret-arch-${stamp}`, ids.superAdmin],
    )
    await run(archivedRun, 'RUN-001', 'gamma', 40, false, ids.archivedProject)
    await pool!.query(
      'INSERT INTO organisations (id, slug, name, is_active, settings) VALUES (?, ?, ?, 0, JSON_OBJECT(?, ?))',
      [ids.inactiveOrg, `spec-ret-off-${stamp}`, `Spec retention inactive ${stamp}`, 'automationRetentionDays', '30'],
    )
    await pool!.query(
      "INSERT INTO projects (id, org_id, slug, name, status, created_by) VALUES (?, ?, ?, 'Spec RET inactive org', 'active', ?)",
      [ids.inactiveProject, ids.inactiveOrg, `ret-off-${stamp}`, ids.superAdmin],
    )
    await run(inactiveRun, 'RUN-001', 'gamma', 40, false, ids.inactiveProject)

    const outcome = await retention.runAutomationRetention({ orgIds: [orgId, ids.inactiveOrg] })
    assert.deepEqual(outcome, { status: 'ok', result: { recycled: 0, kept, orgsChecked: 2 } })
    assert.equal((await state(archivedRun)).recycled, false)
    assert.equal((await state(inactiveRun)).recycled, false)
  })
})
