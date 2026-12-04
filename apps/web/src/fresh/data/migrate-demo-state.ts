import { initialAdminSettings, SEED_ADMIN_USER_ID } from './admin-initial-settings'
import { migrateUserAccessV12 } from './admin-reducer'
import { buildInitialDemoState, SEED_PLANS } from './demo-seed'
import type { Case, DemoRun, DemoState, Folder, LegacyDemoState, Project, TestPlan } from './demo-model'
import { formatCaseKey } from './demo-model'
import {
  DEFAULT_SEED_PROJECT_ID,
  DEFAULT_SEED_PROJECT_KEY,
  DEMO_SCHEMA_VERSION,
  newId,
} from './demo-model'
import { migrateRunKeys } from './run-utils'
import { isProjectKeyUnique } from './project-selectors'
import { keyFromName } from '../lib/project-keys'
import { normalizeAssigneeName, TEAM_USERS } from './team-users'
import { normalizeRolePermissions } from './rbac'

function mapAuthor(name: string): string {
  return normalizeAssigneeName(name) ?? name
}

/** One-time remap of legacy placeholder assignees in persisted demo state. */
function migrateAssignees(state: DemoState): DemoState {
  const cases = state.cases.map((c) => ({
    ...c,
    assignee: normalizeAssigneeName(c.assignee),
    steps: c.steps.map((s) => ({
      ...s,
      comments: s.comments.map((cm) => ({ ...cm, author: mapAuthor(cm.author) })),
    })),
    generalComments: c.generalComments.map((cm) => ({ ...cm, author: mapAuthor(cm.author) })),
  }))

  const runs = state.runs.map((r) => ({
    ...r,
    executions: Object.fromEntries(
      Object.entries(r.executions).map(([caseId, ex]) => [
        caseId,
        {
          ...ex,
          assignee: ex.assignee ? normalizeAssigneeName(ex.assignee) : ex.assignee,
        },
      ]),
    ),
  }))

  return { ...state, cases, runs }
}

function hasMultiProjectShape(state: LegacyDemoState): state is DemoState {
  return (
    !!state.projectsById &&
    !!state.activeProjectId &&
    !!state.currentRunIdByProject &&
    !!state.nextCaseNumByProject
  )
}

function ensureNextRunNumByProject(state: DemoState): DemoState {
  if (state.nextRunNumByProject) return state
  const nextRunNumByProject: Record<string, number> = {}
  for (const projectId of Object.keys(state.projectsById)) {
    nextRunNumByProject[projectId] = 1
  }
  return { ...state, nextRunNumByProject }
}

function migrateToMultiProject(raw: LegacyDemoState): DemoState {
  const projectId = newId('proj')
  const legacyName = raw.module?.trim()
  const isLegacySeedName = !legacyName || legacyName === 'Core Platform'
  const projectName = isLegacySeedName ? 'Demo Project' : legacyName
  const project: Project = {
    id: projectId,
    name: projectName,
    key: isLegacySeedName ? DEFAULT_SEED_PROJECT_KEY : keyFromName(projectName),
    description: isLegacySeedName ? 'Default demo workspace with seed cases, folders, and runs.' : undefined,
    seedTemplate: isLegacySeedName ? 'demo' : undefined,
    activeCustomFieldIds: [],
    createdAt: new Date().toISOString(),
  }

  const folders: Folder[] = (raw.folders ?? []).map((f) => ({
    ...f,
    projectId: f.projectId ?? projectId,
  }))
  const cases: Case[] = (raw.cases ?? []).map((c) => ({
    ...c,
    projectId: c.projectId ?? projectId,
  }))
  const runs: DemoRun[] = (raw.runs ?? []).map((r) => ({
    ...r,
    projectId: r.projectId ?? projectId,
  }))

  const legacyRunId = raw.currentRunId ?? runs[0]?.id ?? ''
  const legacyNextCaseNum = raw.nextCaseNum ?? 1

  return {
    schemaVersion: DEMO_SCHEMA_VERSION,
    projectsById: { [projectId]: project },
    activeProjectId: projectId,
    folders,
    cases,
    runs,
    currentRunIdByProject: { [projectId]: legacyRunId },
    nextCaseNumByProject: { [projectId]: legacyNextCaseNum },
    nextRunNumByProject: { [projectId]: 1 },
    adminSettings: initialAdminSettings,
    currentActorUserId: SEED_ADMIN_USER_ID,
    plansById: {},
    nextPlanNumByProject: { [projectId]: 1 },
    requirementsById: {},
    defectsById: {},
    nextRequirementNumByProject: { [projectId]: 1 },
    nextDefectNumByProject: { [projectId]: 1 },
    savedReportsById: {},
    exportsById: {},
    dashboardLayoutByActor: {},
    scheduledRunsById: {},
    savedFiltersById: {},
    caseVersionsById: {},
  }
}

function ensureUniqueKey(state: DemoState, key: string, projectId: string): string {
  let candidate = key.toUpperCase()
  let n = 2
  while (!isProjectKeyUnique({ ...state, projectsById: { ...state.projectsById } }, candidate, projectId)) {
    candidate = `${key.toUpperCase()}_${n}`
    n += 1
  }
  return candidate
}

function isClonedDemoKey(key: string | undefined): boolean {
  return /^DP\d+$/i.test(key ?? '')
}

function isLegacyDemoKey(key: string | undefined): boolean {
  const k = (key ?? '').toUpperCase()
  return k === 'DEMO' || k === DEFAULT_SEED_PROJECT_KEY
}

function migrateProjectProperties(state: DemoState): DemoState {
  const projectsById: Record<string, Project> = {}

  for (const [id, project] of Object.entries(state.projectsById)) {
    // Real backend projects are canonical as-is — the legacy demo-key/name
    // normalisation below must never rewrite them (the seeded DB project is
    // itself named "Demo Project" with key DP as of the data-layer refactor).
    if (project.source === 'real') {
      projectsById[id] = project
      continue
    }
    const isInitialSeed =
      id === DEFAULT_SEED_PROJECT_ID ||
      project.name === 'Core Platform' ||
      project.key?.toLowerCase() === 'ti-core' ||
      (project.name === 'Demo Project' && isLegacyDemoKey(project.key))

    let key = (isInitialSeed ? DEFAULT_SEED_PROJECT_KEY : project.key ?? keyFromName(project.name)).toUpperCase()
    if (!isInitialSeed && key === 'DEMO') {
      key = DEFAULT_SEED_PROJECT_KEY
    }

    const name =
      isInitialSeed || project.name === 'Core Platform' ? 'Demo Project' : project.name

    const seedTemplate =
      project.seedTemplate ?? (isInitialSeed || isClonedDemoKey(key) ? ('demo' as const) : undefined)

    let next: Project = {
      ...project,
      name,
      key,
      description: project.description,
      seedTemplate,
    }

    if (isInitialSeed && !next.description) {
      next.description = 'Default demo workspace with seed cases, folders, and runs.'
    }

    next.key = ensureUniqueKey(state, next.key, id)
    projectsById[id] = next
  }

  return { ...state, schemaVersion: DEMO_SCHEMA_VERSION, projectsById }
}

function ensureActiveProject(state: DemoState): DemoState {
  if (state.projectsById[state.activeProjectId]) return state

  const ids = Object.keys(state.projectsById)
  if (ids.length > 0) {
    console.warn('[testlane-demo] activeProjectId missing; falling back to first project')
    return { ...state, activeProjectId: ids[0] }
  }

  console.warn('[testlane-demo] No projects in state; re-seeding default project')
  return buildInitialDemoState()
}

function ensureEntityProjectIds(state: DemoState): DemoState {
  const activeId = state.activeProjectId
  const folders = state.folders.map((f) => (f.projectId ? f : { ...f, projectId: activeId }))
  const cases = state.cases.map((c) => (c.projectId ? c : { ...c, projectId: activeId }))
  const runs = state.runs.map((r) => (r.projectId ? r : { ...r, projectId: activeId }))
  return { ...state, folders, cases, runs }
}

function migrateAdminSettings(state: DemoState): DemoState {
  if (state.adminSettings) return state
  return {
    ...state,
    adminSettings: initialAdminSettings,
    schemaVersion: DEMO_SCHEMA_VERSION,
  }
}

function migrateProjectCustomFields(state: DemoState): DemoState {
  const projectsById: Record<string, Project> = {}
  for (const [id, project] of Object.entries(state.projectsById)) {
    projectsById[id] = {
      ...project,
      activeCustomFieldIds: project.activeCustomFieldIds ?? [],
    }
  }
  return { ...state, projectsById, schemaVersion: 6 }
}

/** Strip server-authoritative history from the offline cache blob. */
export function prunePersistedDemoState(state: DemoState): DemoState {
  return {
    ...state,
    caseVersionsById: {},
    // PERF-3a: cases/runs (task 01) and plans/requirements/defects (task 02)
    // are re-fetched on load (page 1). Persisting them is what hit the ~5 MiB
    // localStorage ceiling (Task 13: 6,347 cases). Folders stay persisted —
    // they are a small tree, not a list.
    cases: [],
    runs: [],
    plansById: {},
    requirementsById: {},
    defectsById: {},
    projectsById: Object.fromEntries(
      Object.entries(state.projectsById).map(([id, project]) => [
        id,
        { ...project, activeCustomFieldIds: [] },
      ]),
    ),
  }
}

/** v37: saved admin users holding the pre-rename built-in 'Owner' role become 'Super Admin'. */
export function renameOwnerRole(
  users: DemoState['adminSettings']['users'] | undefined,
): DemoState['adminSettings']['users'] {
  // A blob without saved admin users would otherwise throw and reset the browser to the seed (BUG-208).
  return (users ?? []).map((u) => (u.role === 'Owner' ? { ...u, role: 'Super Admin' } : u))
}

/**
 * v38 (WI-22): drop the filler admin rows the client used to seed — API keys `admin-key-seed-N`. Every other row is
 * kept. (The filler automation rows went with the whole `automation` key at v40.)
 */
export function dropAdminFillerRows(settings: DemoState['adminSettings']): DemoState['adminSettings'] {
  return {
    ...settings,
    apiKeys: settings.apiKeys.filter((k) => !k.id.startsWith('admin-key-seed')),
  }
}

/**
 * v40 (WI-158b): Admin › Automation reads the server now (`GET /api/admin/automation`), so the browser-only
 * `adminSettings.automation` (retention, sources, fields) is dropped from saved state.
 */
/**
 * v43 (N-WI-9): a real project's saved reports live on the server now. Browser-saved ones for a real project id are
 * dropped, not imported (D1); the demo project's (non-real ids) stay.
 */
/** Same test as `isRealId` (lib/testlane/case-client.ts): a 26-char DB ULID, never a local `newId()` id. */
const REAL_ID = /^[0-9A-Za-z]{26}$/

export function dropRealProjectSavedReports(
  reports: DemoState['savedReportsById'] | undefined,
): DemoState['savedReportsById'] {
  return Object.fromEntries(Object.entries(reports ?? {}).filter(([, r]) => !REAL_ID.test(r.projectId)))
}

export function dropClientAutomationSettings(settings: DemoState['adminSettings']): DemoState['adminSettings'] {
  const { automation: _automation, ...rest } = settings as DemoState['adminSettings'] & { automation?: unknown }
  void _automation
  return rest
}

/** Migrate persisted localStorage state to the current schema. Never throws. */
export function migrateDemoState(raw: unknown): { state: DemoState; dirty: boolean } {
  try {
    const legacy = raw as LegacyDemoState
    if (
      hasMultiProjectShape(legacy) &&
      (legacy as DemoState).schemaVersion === DEMO_SCHEMA_VERSION
    ) {
      return { state: legacy as DemoState, dirty: false }
    }
    // The version the blob was saved at. migrateProjectProperties stamps the current
    // version on every multi-project state, so every versioned step below gates on this,
    // not on state.schemaVersion, or it would never run (BUG-208).
    const savedVersion = hasMultiProjectShape(legacy) ? ((legacy as DemoState).schemaVersion ?? 0) : DEMO_SCHEMA_VERSION
    let state: DemoState = hasMultiProjectShape(legacy) ? (legacy as DemoState) : migrateToMultiProject(legacy)
    state = migrateAssignees(state)
    state = migrateProjectProperties(state)
    state = ensureEntityProjectIds(state)
    state = ensureActiveProject(state)
    state = ensureNextRunNumByProject(state)
    if (state.schemaVersion < DEMO_SCHEMA_VERSION || state.runs.some((r) => !r.runKey)) {
      state = migrateRunKeys(state)
    }
    state = migrateAdminSettings(state)
    if (savedVersion < 6) {
      state = migrateProjectCustomFields(state)
    }
    // v6 → v7: add template, references, summary, customFieldValues to existing cases
    if (savedVersion < 7) {
      state = {
        ...state,
        cases: state.cases.map((c) => ({
          ...c,
          // The v7 value meant the step format (Text/BDD), not WI-135's template; a step-row case is 'steps'.
          template: c.template ?? 'steps',
          references: c.references ?? '',
          summary: c.summary ?? '',
          customFieldValues: c.customFieldValues ?? {},
        })),
        schemaVersion: 7,
      }
    }
    // v7 → v8: assign caseKey to cases that are missing it
    if (savedVersion < 8) {
      const counterByProject: Record<string, number> = { ...state.nextCaseNumByProject }
      state = {
        ...state,
        cases: state.cases.map((c) => {
          if (c.caseKey) return c
          const num = counterByProject[c.projectId] ?? 1
          counterByProject[c.projectId] = num + 1
          return { ...c, caseKey: formatCaseKey(num) }
        }),
        nextCaseNumByProject: counterByProject,
        schemaVersion: 8,
      }
    }
    // v8 → v9: replace collision-prone TC-NNNN case ids with globally unique ids.
    // nextCaseId() used TC-${1000+num} — always exactly 4 digits, e.g. TC-1001.
    // Multiple projects starting at counter 1 all produce the same ids, causing
    // REPLACE_CASE to corrupt cases across projects. Reassign with newId('case').
    if (savedVersion < 9) {
      const idMap = new Map<string, string>()
      const cases = state.cases.map((c) => {
        if (/^TC-\d{4}$/.test(c.id)) {
          const freshId = newId('case')
          idMap.set(c.id, freshId)
          return { ...c, id: freshId }
        }
        return c
      })
      const runs = idMap.size === 0 ? state.runs : state.runs.map((r) => ({
        ...r,
        caseOrder: r.caseOrder.map((id) => idMap.get(id) ?? id),
        executions: Object.fromEntries(
          Object.entries(r.executions).map(([caseId, ex]) => [idMap.get(caseId) ?? caseId, ex]),
        ),
      }))
      state = { ...state, cases, runs, schemaVersion: 9 }
    }
    // v9 → v10: add executionLog to runs; add resultNotes/testedAt/testedBy to executions
    if (savedVersion < 10) {
      state = {
        ...state,
        runs: state.runs.map((r) => ({
          ...r,
          executionLog: r.executionLog ?? [],
          executions: Object.fromEntries(
            Object.entries(r.executions).map(([caseId, ex]) => [
              caseId,
              {
                ...ex,
                resultNotes: ex.resultNotes ?? '',
                testedAt: ex.testedAt ?? undefined,
                testedBy: ex.testedBy ?? undefined,
              },
            ]),
          ),
        })),
        schemaVersion: 10,
      }
    }
    // v10 → v11: add createdAt to cases (proxy from updatedAt for existing cases)
    if (savedVersion < 11) {
      state = {
        ...state,
        cases: state.cases.map((c) => ({
          ...c,
          createdAt: c.createdAt ?? c.updatedAt,
        })),
        schemaVersion: 11,
      }
    }
    // v11 → v12: user/role access MVP — permissions, actor, silent invite statuses
    if (savedVersion < 12) {
      state = migrateUserAccessV12(state)
    }
    // v12 → v13: introduce plansById and nextPlanNumByProject; backfill seed plans for demo projects
    if (savedVersion < 13) {
      const existingPlans = (state as unknown as { plansById?: Record<string, TestPlan> }).plansById ?? {}
      const existingCounters = (state as unknown as { nextPlanNumByProject?: Record<string, number> }).nextPlanNumByProject ?? {}

      const plansById: Record<string, TestPlan> = { ...existingPlans }
      const nextPlanNumByProject: Record<string, number> = { ...existingCounters }

      for (const [projectId, project] of Object.entries(state.projectsById)) {
        const hasPlans = Object.values(plansById).some((p) => p.projectId === projectId)
        if (!hasPlans && project.seedTemplate === 'demo') {
          for (const plan of SEED_PLANS) {
            const seededPlan = { ...plan, projectId }
            plansById[seededPlan.id + '-' + projectId] = seededPlan
          }
          nextPlanNumByProject[projectId] = SEED_PLANS.length + 1
        } else if (!nextPlanNumByProject[projectId]) {
          nextPlanNumByProject[projectId] = 1
        }
      }

      state = { ...state, plansById, nextPlanNumByProject, schemaVersion: 13 }
    }
    // v13 → v14: local requirements and defects collections; case.requirementIds
    if (savedVersion < 14) {
      const requirementsById = (state as unknown as { requirementsById?: Record<string, import('./demo-model').Requirement> }).requirementsById ?? {}
      const defectsById = (state as unknown as { defectsById?: Record<string, import('./demo-model').Defect> }).defectsById ?? {}
      const nextRequirementNumByProject = (state as unknown as { nextRequirementNumByProject?: Record<string, number> }).nextRequirementNumByProject ?? {}
      const nextDefectNumByProject = (state as unknown as { nextDefectNumByProject?: Record<string, number> }).nextDefectNumByProject ?? {}

      for (const projectId of Object.keys(state.projectsById)) {
        if (!nextRequirementNumByProject[projectId]) nextRequirementNumByProject[projectId] = 1
        if (!nextDefectNumByProject[projectId]) nextDefectNumByProject[projectId] = 1
      }

      state = {
        ...state,
        cases: state.cases.map((c) => ({ ...c, requirementIds: c.requirementIds ?? [] })),
        requirementsById,
        defectsById,
        nextRequirementNumByProject,
        nextDefectNumByProject,
        schemaVersion: 14,
      }
    }
    // v14 → v15: saved Reports-page views + export history collections (Areas A/B port)
    if (savedVersion < 15) {
      state = {
        ...state,
        savedReportsById: state.savedReportsById ?? {},
        exportsById: state.exportsById ?? {},
        schemaVersion: 15,
      }
    }
    // v15 → v16: per-actor dashboard layout preferences (Area J port)
    if (savedVersion < 16) {
      state = {
        ...state,
        dashboardLayoutByActor: state.dashboardLayoutByActor ?? {},
        schemaVersion: 16,
      }
    }
    // v16 → v17: scheduled runs (Area F) + saved filters (Area K) ports
    if (savedVersion < 17) {
      state = {
        ...state,
        scheduledRunsById: state.scheduledRunsById ?? {},
        savedFiltersById: state.savedFiltersById ?? {},
        schemaVersion: 17,
      }
    }
    // v17 → v18: run lineage pointer `rerunOf` (Area C port) — optional field,
    // no backfill needed: existing runs are chain origins.
    if (savedVersion < 18) {
      state = { ...state, schemaVersion: 18 }
    }
    // v18 → v19: manual ordering (Case.position backfilled from current array
    // order per project) + Case.archivedAt (left unset — server-authoritative
    // on sync) + case version history (Area D-bulk + L ports)
    if (savedVersion < 19) {
      const counterByProject: Record<string, number> = {}
      state = {
        ...state,
        cases: state.cases.map((c) => {
          if (c.position != null) return c
          const n = (counterByProject[c.projectId] ?? 0) + 1
          counterByProject[c.projectId] = n
          return { ...c, position: n }
        }),
        caseVersionsById: state.caseVersionsById ?? {},
        schemaVersion: 19,
      }
    }
    // v19 → v20: case version history + case position become server-backed
    // (case_versions table; test_cases.position / is_archived). Local maps keep
    // the same shape; versionNo is optional and filled on sync.
    if (savedVersion < 20) {
      state = {
        ...state,
        caseVersionsById: state.caseVersionsById ?? {},
        schemaVersion: 20,
      }
    }
    // v20 → v21: scheduled runs + re-run lineage (parent_run_id) server-backed.
    if (savedVersion < 21) {
      state = {
        ...state,
        scheduledRunsById: state.scheduledRunsById ?? {},
        schemaVersion: 21,
      }
    }
    // v21 → v22: saved filters + dashboard layout + project settings server-backed.
    if (savedVersion < 22) {
      state = {
        ...state,
        savedFiltersById: state.savedFiltersById ?? {},
        dashboardLayoutByActor: state.dashboardLayoutByActor ?? {},
        schemaVersion: 22,
      }
    }
    // v22 → v23: dashboard layout re-keyed from actorUserId to actorUserId::projectId
    // (S2-01 fix — layouts were leaking across projects). Old bare-actorUserId entries
    // can't be read by the new `${actorUserId}::${projectId}` lookup, so re-key them
    // against the user's current active project rather than silently dropping them —
    // the previous project association was never recorded, so this is a best-effort
    // carry-forward, not a perfect migration.
    if (savedVersion < 23) {
      const oldLayouts = state.dashboardLayoutByActor ?? {}
      const migrated: typeof oldLayouts = {}
      for (const [key, layout] of Object.entries(oldLayouts)) {
        const newKey = key.includes('::') ? key : `${key}::${state.activeProjectId}`
        migrated[newKey] = layout
      }
      state = {
        ...state,
        dashboardLayoutByActor: migrated,
        schemaVersion: 23,
      }
    }
    // v23 → v24: dashboard layouts gain persisted snap-grid coordinates.
    // Existing order/visibility preferences remain valid; an empty grid tells
    // DashboardScreen to apply its bounded default positions.
    if (savedVersion < 24) {
      state = {
        ...state,
        dashboardLayoutByActor: Object.fromEntries(
          Object.entries(state.dashboardLayoutByActor ?? {}).map(([key, layout]) => [
            key,
            { ...layout, grid: layout.grid ?? [] },
          ]),
        ),
        schemaVersion: 24,
      }
    }
    // v24 → v25: defect severity becomes a real persisted field. Existing
    // local defects matched the old UI's hardcoded medium value, so preserve
    // that visible behaviour while upgrading their stored shape.
    if (savedVersion < 25) {
      state = {
        ...state,
        defectsById: Object.fromEntries(
          Object.entries(state.defectsById ?? {}).map(([id, defect]) => [
            id,
            { ...defect, severity: defect.severity ?? 'medium' },
          ]),
        ),
        schemaVersion: 25,
      }
    }
    // v25 → v26: Multi-Select fields gain configured option lists. Preserve
    // user-created fields without inventing values.
    if (savedVersion < 26) {
      state = {
        ...state,
        adminSettings: {
          ...state.adminSettings,
          customFields: state.adminSettings.customFields.map((field) =>
            field.type === 'Multi-Select' && !field.values
              ? { ...field, values: [] }
              : field,
          ),
        },
        schemaVersion: 26,
      }
    }
    // v26 → v27: Owner is mandatory in the case editor. Historical case
    // records could omit assignee, so give them the canonical first team user.
    if (savedVersion < 27) {
      state = {
        ...state,
        cases: state.cases.map((testCase) => ({
          ...testCase,
          assignee: normalizeAssigneeName(testCase.assignee) ?? TEAM_USERS[0],
        })),
        schemaVersion: 27,
      }
    }
    // v27 → v28: replace illustrative project-name strings with real project
    // assignment ids. `all` preserves the prior visible-everywhere behaviour.
    if (savedVersion < 28) {
      const legacyFields = state.adminSettings.customFields as Array<
        (typeof state.adminSettings.customFields)[number] & { projects?: string }
      >
      state = {
        ...state,
        adminSettings: {
          ...state.adminSettings,
          customFields: legacyFields.map(({ projects: _projects, ...field }) => ({
            ...field,
            projectIds: 'all' as const,
          })),
        },
        schemaVersion: 28,
      }
    }
    // v28 → v29: drop server-authoritative history from the offline cache
    // (case versions, per-step results, execution log). They re-sync from the API.
    if (savedVersion < 29) {
      state = { ...prunePersistedDemoState(state), schemaVersion: 29 }
    }
    // v29 → v30: drop cached dashboardLayoutByActor entries. Task 03 changed the KPI
    // strip's default/minimum height (4 -> 2 grid rows), the row-width-fill fallback
    // for rows whose combined minimum widths exceed 12 columns, and the server-side
    // compaction tie-break (card order instead of localeCompare) — any locally
    // cached grid geometry predates these changes. The real layout is always
    // re-fetched from the server on project load (fetchRealDashboardLayout), so
    // dropping the local mirror only removes a stale value that would otherwise
    // flash briefly before the fresh fetch resolves.
    if (savedVersion < 30) {
      state = { ...state, dashboardLayoutByActor: {}, schemaVersion: 30 }
    }
    // v30 → v31: per-project custom-field activation is server-authoritative.
    // Drop the local list so a stale cache cannot resurrect GAP-06.
    if (savedVersion < 31) {
      state = {
        ...state,
        projectsById: Object.fromEntries(
          Object.entries(state.projectsById).map(([id, project]) => [
            id,
            { ...project, activeCustomFieldIds: [] },
          ]),
        ),
        schemaVersion: 31,
      }
    }
    // v31 → v32: drop cases and runs from the persisted blob (PERF-3a).
    // Page 1 of each is re-fetched on load, same pattern as caseVersions.
    if (savedVersion < 32) {
      state = { ...state, cases: [], runs: [], schemaVersion: 32 }
    }
    // v32 → v33: DemoRun gains optional createdBy (SN-02) — back-filled from server on sync.
    if (savedVersion < 33) {
      state = { ...state, schemaVersion: 33 }
    }
    // v33 → v34: remap role_definitions permissions from the 16-key union
    // to `${entity}.${action}` (Epic 12 / GAP-02).
    if (savedVersion < 34) {
      state = {
        ...state,
        adminSettings: {
          ...state.adminSettings,
          roles: state.adminSettings.roles.map((role) => ({
            ...role,
            permissions: normalizeRolePermissions(role.permissions),
          })),
        },
        schemaVersion: 34,
      }
    }
    // v34 → v35: drop persisted Admin-mock role rows (synthetic
    // `admin-role-builtin-N` ids). Admin Users/Roles fetch /api/admin/roles
    // directly; leftover seed ids must not be sent to the server.
    if (savedVersion < 35) {
      state = {
        ...state,
        adminSettings: { ...state.adminSettings, roles: [] },
        schemaVersion: 35,
      }
    }
    // v35 → v36: design-time defect↔case links (NEW-17).
    if (savedVersion < 36) {
      const defectsById = Object.fromEntries(
        Object.entries(state.defectsById ?? {}).map(([id, defect]) => [
          id,
          { ...defect, caseIds: defect.caseIds ?? [] },
        ]),
      )
      state = {
        ...state,
        cases: state.cases.map((c) => ({ ...c, defectIds: c.defectIds ?? [] })),
        defectsById,
        schemaVersion: 36,
      }
    }
    // v36 → v37: the built-in Owner role was renamed Super Admin (migrations 0048-0050).
    // Saved admin users kept 'Owner', a role name that no longer exists, so the
    // "Preview UI as" label and the demo-only isViewerRole checks disagreed with the server (BUG-171).
    if (savedVersion < 37) {
      state = {
        ...state,
        adminSettings: {
          ...state.adminSettings,
          users: renameOwnerRole(state.adminSettings.users),
        },
        schemaVersion: 37,
      }
    }
    // v37 → v38 (WI-22 admin tidy-up): the "Preview UI as" switcher is gone (BUG-55), so anyone
    // who had switched the demo actor (to a Viewer, say) would stay stuck in the demo-only checks;
    // and the client no longer seeds filler API keys or automation rows, so saved ones go too.
    if (savedVersion < 38) {
      state = {
        ...state,
        currentActorUserId: SEED_ADMIN_USER_ID,
        adminSettings: dropAdminFillerRows(state.adminSettings),
        schemaVersion: 38,
      }
    }
    // v38 → v39 (WI-160): an export history entry's `regen` may carry the PDF report's
    // `reportOptions` and `timeZone`. Both are optional, so older entries stay as they are.
    if (savedVersion < 39) {
      state = { ...state, schemaVersion: 39 }
    }
    // v39 → v40 (WI-158b): Admin › Automation's settings live on the server; the browser copy goes.
    if (savedVersion < 40) {
      state = {
        ...state,
        adminSettings: dropClientAutomationSettings(state.adminSettings),
        schemaVersion: 40,
      }
    }
    // v40 → v41 (WI-72): a schedule's default assignee is picked by user id (`defaultAssigneeId`).
    // Saved schedules keep their name and gain no id; the next server sync brings it, and until
    // then the panel shows "— none —", which is what a missing id means.
    if (savedVersion < 41) {
      state = { ...state, schemaVersion: 41 }
    }
    // v41 → v42 (WI-119): an Admin › Users row may carry `avatarUrl`. It is optional, so saved
    // users stay as they are; the page refetches users on load and they gain it then.
    if (savedVersion < 42) {
      state = { ...state, schemaVersion: 42 }
    }
    // v42 → v43 (N-WI-9): saved reports of real projects come from the server; the browser copies go (D1).
    if (savedVersion < 43) {
      state = { ...state, savedReportsById: dropRealProjectSavedReports(state.savedReportsById), schemaVersion: 43 }
    }
    // v43 → v44 (BUG-580): a Reports export's `regen` may carry `reportScope`. It is optional, so older entries
    // stay as they are and Re-generate prints every run for them, as before.
    if (savedVersion < 44) {
      state = { ...state, schemaVersion: 44 }
    }
    // v44 → v45 (WI-212): a saved report may carry `description`. It is optional, so saved rows stay as they are:
    // older rows simply have none (a real project's next sync brings the server's).
    if (savedVersion < 45) {
      state = { ...state, schemaVersion: 45 }
    }
    if (state.schemaVersion < DEMO_SCHEMA_VERSION) {
      state = { ...state, schemaVersion: DEMO_SCHEMA_VERSION }
    }
    state = {
      ...state,
      requirementsById: state.requirementsById ?? {},
      defectsById: state.defectsById ?? {},
      nextRequirementNumByProject: state.nextRequirementNumByProject ?? {},
      nextDefectNumByProject: state.nextDefectNumByProject ?? {},
      cases: state.cases.map((c) => ({ ...c, requirementIds: c.requirementIds ?? [] })),
      savedReportsById: state.savedReportsById ?? {},
      exportsById: state.exportsById ?? {},
      dashboardLayoutByActor: state.dashboardLayoutByActor ?? {},
      scheduledRunsById: state.scheduledRunsById ?? {},
      savedFiltersById: state.savedFiltersById ?? {},
      caseVersionsById: state.caseVersionsById ?? {},
      adminSettings: {
        ...state.adminSettings,
        customFields: state.adminSettings.customFields.map((field) => ({
          ...field,
          projectIds: field.projectIds ?? ('all' as const),
          values:
            field.type === 'Multi-Select' && !field.values
              ? []
              : field.values,
        })),
      },
    }
    return { state, dirty: true }
  } catch (err) {
    console.error('[testlane-demo] Migration failed; resetting to seeded default state:', err)
    return { state: buildInitialDemoState(), dirty: true }
  }
}
