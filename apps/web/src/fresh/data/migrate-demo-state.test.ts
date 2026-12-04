/**
 * Unit tests for the demo-state migration steps:
 * - v36 → v37: saved 'Owner' admin users become 'Super Admin' (BUG-171); every other role is left alone.
 * - v37 → v38: the demo actor goes back to the seed admin once the "Preview UI as" switcher is gone, and the
 *   client's filler API keys are dropped (WI-22).
 * - v38 → v39: no shape change (WI-160: export history entries may carry PDF report options).
 * - v39 → v40: the browser-only `adminSettings.automation` is dropped; Admin › Automation reads the server (WI-158b).
 * - v40 → v41: no shape change to saved data (WI-72: schedules gain `defaultAssigneeId` on the next server sync).
 * - v41 → v42: no change to saved data (WI-119: Admin › Users rows may carry `avatarUrl`, from the next refetch).
 * - v42 → v43: saved reports of real projects are dropped (N-WI-9: they live on the server); the demo project's stay.
 * - v43 → v44: no change to saved data (BUG-580: a Reports export's history entry may carry `regen.reportScope`).
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { DEMO_SCHEMA_VERSION } from './demo-model'
import { SEED_ADMIN_USER_ID } from './admin-initial-settings'
import { buildInitialDemoState, SEED_PROJECT } from './demo-seed'
import {
  dropAdminFillerRows,
  dropClientAutomationSettings,
  dropRealProjectSavedReports,
  migrateDemoState,
  renameOwnerRole,
} from './migrate-demo-state'

const OTHER_ROLES = [
  'Super Admin',
  'Administrator',
  'Project Administrator',
  'Editor',
  'Run Manager',
  'Run Executor',
  'Viewer',
  'QA Lead (custom)',
]

function v36StateWithRoles(roles: string[]) {
  const seeded = buildInitialDemoState()
  const template = seeded.adminSettings.users[0]
  const users = roles.map((role, i) => ({ ...template, id: `user-${i}`, email: `u${i}@example.test`, role }))
  // A saved browser state holds an active project; without one the migration re-seeds the
  // whole state, admin users included.
  return {
    ...seeded,
    schemaVersion: 36,
    projectsById: { [SEED_PROJECT.id]: SEED_PROJECT },
    activeProjectId: SEED_PROJECT.id,
    adminSettings: { ...seeded.adminSettings, users },
  }
}

describe('demo-state v37 (Owner → Super Admin)', () => {
  it('renames Owner on saved admin users', () => {
    const { state } = migrateDemoState(v36StateWithRoles(['Owner', 'Viewer', 'Owner']))
    assert.deepEqual(state.adminSettings.users.map((u) => u.role), ['Super Admin', 'Viewer', 'Super Admin'])
    assert.equal(state.schemaVersion, DEMO_SCHEMA_VERSION)
  })

  it('leaves every other role alone', () => {
    const { state } = migrateDemoState(v36StateWithRoles(OTHER_ROLES))
    assert.deepEqual(state.adminSettings.users.map((u) => u.role), OTHER_ROLES)
  })

  it('renameOwnerRole keeps unchanged users by reference', () => {
    const users = v36StateWithRoles(['Editor', 'Owner']).adminSettings.users
    const out = renameOwnerRole(users)
    assert.equal(out[0], users[0])
    assert.equal(out[1].role, 'Super Admin')
    assert.equal(users[1].role, 'Owner', 'input not mutated')
  })
})

describe('demo-state v38 (admin tidy-up)', () => {
  it('resets a switched demo actor to the seed admin', () => {
    const saved = { ...v36StateWithRoles(['Viewer']), schemaVersion: 37, currentActorUserId: 'user-0' }
    const { state } = migrateDemoState(saved)
    assert.equal(state.currentActorUserId, SEED_ADMIN_USER_ID)
    assert.equal(state.schemaVersion, DEMO_SCHEMA_VERSION)
  })

  it('drops filler API keys, keeps every other key (and the automation settings go at v40)', () => {
    const seeded = v36StateWithRoles(['Viewer'])
    const key = (id: string) => ({ id, name: id, maskedKey: 'x***', project: 'DP', permissions: 'read', expiration: 'No expiration', createdAt: 0, userId: 'u' })
    const saved = {
      ...seeded,
      schemaVersion: 37,
      adminSettings: {
        ...seeded.adminSettings,
        apiKeys: [key('admin-key-seed-1'), key('01SEED00000000000000000710'), key('temp-key-1'), key('admin-key-seed-8')],
        automation: {
          retentionPeriod: '60 days',
          sources: [
            { id: 'admin-auto-src-1', name: 'my-api-tests', displayName: '', project: 'Demo', retentionPeriod: '90 days' },
            { id: 'my-source', name: 'mine', displayName: '', project: 'Demo', retentionPeriod: '90 days' },
          ],
          fields: [
            { id: 'admin-auto-fld-3', name: 'env_arch', displayName: 'Arch', projects: 'Demo' },
            { id: 'my-field', name: 'mine', displayName: 'Mine', projects: 'Demo' },
          ],
        },
      },
    }
    const { state } = migrateDemoState(saved)
    assert.deepEqual(state.adminSettings.apiKeys.map((k) => k.id), ['01SEED00000000000000000710', 'temp-key-1'])
    assert.equal('automation' in state.adminSettings, false)
  })

  it('dropAdminFillerRows does not mutate its input', () => {
    const settings = v36StateWithRoles(['Viewer']).adminSettings
    const before = JSON.stringify(settings)
    dropAdminFillerRows(settings)
    assert.equal(JSON.stringify(settings), before)
  })

  it('a fresh state seeds no API keys and no automation settings', () => {
    const { adminSettings } = buildInitialDemoState()
    assert.equal(adminSettings.apiKeys.length, 0)
    assert.equal('automation' in adminSettings, false)
  })
})

describe('demo-state v40 (WI-158b: Admin › Automation is server data)', () => {
  it('drops the browser-only adminSettings.automation from a v38 state (through v39 and v40) and keeps the rest', () => {
    const seeded = v36StateWithRoles(['Viewer'])
    const saved = {
      ...seeded,
      schemaVersion: 38,
      currentActorUserId: 'user-0',
      adminSettings: {
        ...seeded.adminSettings,
        automation: {
          retentionPeriod: '60 days',
          sources: [{ id: 'my-source', name: 'mine', displayName: '', project: 'Demo', retentionPeriod: '90 days' }],
          fields: [{ id: 'my-field', name: 'mine', displayName: 'Mine', projects: 'Demo' }],
        },
      },
    }
    const { state, dirty } = migrateDemoState(saved)
    assert.equal(dirty, true)
    assert.equal(state.schemaVersion, DEMO_SCHEMA_VERSION)
    assert.equal('automation' in state.adminSettings, false)
    assert.equal(state.currentActorUserId, 'user-0', 'the v38 step does not run again')
    assert.deepEqual(state.adminSettings.users, seeded.adminSettings.users)
  })

  it('dropClientAutomationSettings does not mutate its input', () => {
    const settings = { ...v36StateWithRoles(['Viewer']).adminSettings, automation: { retentionPeriod: '90 days', sources: [], fields: [] } }
    const before = JSON.stringify(settings)
    const out = dropClientAutomationSettings(settings)
    assert.equal(JSON.stringify(settings), before)
    assert.equal('automation' in out, false)
  })

  it('drops it from a v39 state too (a browser that loaded the WI-160 build first)', () => {
    const seeded = v36StateWithRoles(['Viewer'])
    const saved = {
      ...seeded,
      schemaVersion: 39,
      currentActorUserId: 'user-0',
      adminSettings: { ...seeded.adminSettings, automation: { retentionPeriod: '90 days', sources: [], fields: [] } },
    }
    const { state, dirty } = migrateDemoState(saved)
    assert.equal(dirty, true)
    assert.equal(state.schemaVersion, DEMO_SCHEMA_VERSION)
    assert.equal('automation' in state.adminSettings, false)
    assert.equal(state.currentActorUserId, 'user-0')
  })

  it('a v40 state only moves on to the current version (the v38 to v40 steps do not run again)', () => {
    const saved = { ...v36StateWithRoles(['Viewer']), schemaVersion: 40, currentActorUserId: 'user-0' }
    const { state } = migrateDemoState(saved)
    assert.equal(state.schemaVersion, DEMO_SCHEMA_VERSION)
    assert.equal(state.currentActorUserId, 'user-0')
  })
})

describe('demo-state v41 (WI-72: a schedule default assignee is picked by user id)', () => {
  it('keeps a v40 state saved schedules as they were; they gain no id until the next server sync', () => {
    const seeded = v36StateWithRoles(['Viewer'])
    const schedule = {
      id: '01M7DT25462FZT72W15N8CJN5H',
      projectId: SEED_PROJECT.id,
      name: 'Saved by the v40 build',
      planId: 'plan-1',
      cadence: 'weekly' as const,
      nextRunAt: '2026-11-21T09:00:00.000Z',
      defaultAssignee: 'Sam Lee',
      active: true,
      createdAt: '2026-11-14T09:00:00.000Z',
      spawnedRunIds: [],
    }
    const saved = { ...seeded, schemaVersion: 40, currentActorUserId: 'user-0', scheduledRunsById: { [schedule.id]: schedule } }
    const { state, dirty } = migrateDemoState(saved)
    assert.equal(dirty, true)
    assert.equal(state.schemaVersion, DEMO_SCHEMA_VERSION)
    assert.deepEqual(state.scheduledRunsById[schedule.id], schedule)
    assert.equal('defaultAssigneeId' in state.scheduledRunsById[schedule.id]!, false)
  })

})

describe('demo-state v42 (WI-119: an Admin › Users row may carry avatarUrl)', () => {

  it('a v41 state keeps its saved users as they were (no avatarUrl until the page refetches users)', () => {
    const seeded = v36StateWithRoles(['Viewer'])
    const saved = { ...seeded, schemaVersion: 41, currentActorUserId: 'user-0' }
    const { state, dirty } = migrateDemoState(saved)
    assert.equal(dirty, true)
    assert.equal(state.schemaVersion, DEMO_SCHEMA_VERSION)
    assert.equal(state.currentActorUserId, 'user-0', 'the earlier steps do not run again')
    assert.deepEqual(state.adminSettings.users, seeded.adminSettings.users)
    assert.ok(state.adminSettings.users.every((u) => !('avatarUrl' in u)))
  })

  it('leaves a current state untouched', () => {
    const saved = { ...v36StateWithRoles(['Viewer']), schemaVersion: DEMO_SCHEMA_VERSION, currentActorUserId: 'user-0' }
    const { state, dirty } = migrateDemoState(saved)
    assert.equal(dirty, false)
    assert.equal(state.currentActorUserId, 'user-0')
  })
})

describe('demo-state v43 (N-WI-9: saved reports of real projects live on the server)', () => {
  const REAL_PROJECT = '01SEED00000000000000000016'
  function v42StateWithReports() {
    const seeded = v36StateWithRoles(['Viewer'])
    const report = (id: string, projectId: string) => ({
      id,
      projectId,
      name: id,
      scopeType: 'project' as const,
      rangeRuns: 6,
      compare: false,
      createdAt: '2026-11-16T00:00:00.000Z',
    })
    return {
      ...seeded,
      schemaVersion: 42,
      currentActorUserId: 'user-0',
      savedReportsById: {
        'report-demo': report('report-demo', SEED_PROJECT.id),
        'report-real': report('report-real', REAL_PROJECT),
      },
    }
  }

  it('drops a real project\'s browser-saved reports and keeps the demo project\'s', () => {
    const { state, dirty } = migrateDemoState(v42StateWithReports())
    assert.equal(dirty, true)
    assert.equal(state.schemaVersion, DEMO_SCHEMA_VERSION)
    assert.deepEqual(Object.keys(state.savedReportsById), ['report-demo'])
    assert.equal(state.currentActorUserId, 'user-0', 'the earlier steps do not run again')
  })

  it('dropRealProjectSavedReports keeps an empty or missing map empty', () => {
    assert.deepEqual(dropRealProjectSavedReports(undefined), {})
    assert.deepEqual(dropRealProjectSavedReports({}), {})
  })
})

describe('demo-state v6 to v36 steps run for an older saved state (BUG-208)', () => {
  /** A saved v29 browser state with a cached dashboard layout, which the v30 step drops. */
  function v29StateWithLayout() {
    const saved = { ...v36StateWithRoles(['Viewer']), schemaVersion: 29 }
    return { ...saved, dashboardLayoutByActor: { 'user-0': { cards: [] } as never } }
  }

  it('runs the v30 step on a v29 state: the cached layout is dropped and the state is current', () => {
    const { state, dirty } = migrateDemoState(v29StateWithLayout())
    assert.equal(dirty, true)
    assert.deepEqual(state.dashboardLayoutByActor, {})
    assert.equal(state.schemaVersion, DEMO_SCHEMA_VERSION)
  })

  it('returns the same state at the current version untouched', () => {
    const saved = { ...v29StateWithLayout(), schemaVersion: DEMO_SCHEMA_VERSION }
    const { state, dirty } = migrateDemoState(saved)
    assert.equal(dirty, false)
    assert.equal(state, saved)
    assert.deepEqual(state.dashboardLayoutByActor, saved.dashboardLayoutByActor)
  })

  it('renameOwnerRole returns [] for a missing list, and a v36 state without admin users keeps its projects', () => {
    assert.deepEqual(renameOwnerRole(undefined as never), [])
    const seeded = v36StateWithRoles(['Viewer'])
    const kept = { ...SEED_PROJECT, id: 'proj-bug208-kept', name: 'Kept project' }
    const saved = {
      ...seeded,
      projectsById: { ...seeded.projectsById, [kept.id]: kept },
      adminSettings: { ...seeded.adminSettings, users: undefined as never },
    }
    const { state } = migrateDemoState(saved)
    assert.ok(state.projectsById[kept.id], 'not reset to the seed')
    assert.deepEqual(state.adminSettings.users, [])
    assert.equal(state.schemaVersion, DEMO_SCHEMA_VERSION)
  })
})

describe('demo-state v44 (BUG-580: a Reports export remembers its scope and range)', () => {
  it('DEMO_SCHEMA_VERSION is at least 44', () => {
    assert.ok(DEMO_SCHEMA_VERSION >= 44)
  })

  it('keeps an export history entry without reportScope as it is', () => {
    const entry = {
      id: 'export-1',
      projectId: SEED_PROJECT.id,
      fileName: 'report-DP-export.csv',
      formatChoice: 'csv' as const,
      artifactKind: 'csv' as const,
      scopeLabel: 'Current report — whole project',
      sections: ['summary' as const],
      createdAt: '2026-11-17T00:00:00.000Z',
      sizeBytes: 10,
      regen: { entry: 'reports' as const },
    }
    const saved = { ...v36StateWithRoles(['Viewer']), schemaVersion: 43, currentActorUserId: 'user-0', exportsById: { 'export-1': entry } }
    const { state, dirty } = migrateDemoState(saved)
    assert.equal(dirty, true)
    assert.equal(state.schemaVersion, DEMO_SCHEMA_VERSION)
    assert.deepEqual(state.exportsById['export-1'], entry)
  })
})

describe('demo-state v45 (WI-212: a saved report may carry a description)', () => {
  it('DEMO_SCHEMA_VERSION is 45', () => {
    assert.equal(DEMO_SCHEMA_VERSION, 45)
  })

  it('keeps a demo-project saved report without a description as it is', () => {
    const report = {
      id: 'report-1',
      projectId: SEED_PROJECT.id,
      name: 'Weekly',
      scopeType: 'project' as const,
      rangeRuns: 6,
      compare: false,
      createdAt: '2026-11-25T00:00:00.000Z',
    }
    const saved = { ...v36StateWithRoles(['Viewer']), schemaVersion: 44, currentActorUserId: 'user-0', savedReportsById: { 'report-1': report } }
    const { state, dirty } = migrateDemoState(saved)
    assert.equal(dirty, true)
    assert.equal(state.schemaVersion, 45)
    assert.deepEqual(state.savedReportsById['report-1'], report)
  })
})
