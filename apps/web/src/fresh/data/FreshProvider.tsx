'use client'

import { usePathname } from 'next/navigation'
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { buildInitialDemoState, getCurrentRun, mergeSeedRuns } from './demo-seed'
import { migrateDemoState, prunePersistedDemoState } from './migrate-demo-state'
import type { Case, CaseExecution, CaseVersion, CaseVersionChange, DashboardLayout, Defect, DemoRun, DemoState, ExecStatus, ExecutionLogEntry, ExportArtifact, Folder, Project, ProjectSettings, Requirement, SavedFilter, SavedFilterSurface, SavedReport, ScheduledRun, TestPlan, TestQuery } from './demo-model'
import { isAdminAction, reduceAdminState, type AdminAction, type InviteUserPayload } from './admin-reducer'
import { useMe } from '../hooks/useMe'
import { isPersistSuppressed, SERVER_STATE_STORAGE_KEY } from './server-state-cache'
import type { AdminUserEdit, AdminUserEditResult } from './user-edit'
import { SEED_ADMIN_USER_ID } from './admin-initial-settings'
import type { RolePermissions } from './rbac'
import {
  getActiveProject,
  getActiveProjectCurrentRunId,
  getActiveProjectNextCaseNum,
  getActiveProjectNextRunNum,
  getProjectByKey,
  isProjectKeyUnique,
  listActiveProjectDefects,
  listActiveProjectFolders,
  listActiveProjectPlans,
  listArchivedProjectPlans,
  listActiveProjectExports,
  listActiveProjectRequirements,
  listActiveProjectRuns,
  listActiveProjectSavedFilters,
  listActiveProjectSavedReports,
  listActiveProjectScheduledRuns,
  listActiveProjectTestCases,
  listProjects,
} from './project-selectors'
import { findRunById } from './run-utils'
import {
  eagerProjectSyncDomains,
  PROJECT_SYNC_DOMAINS,
  type ProjectSyncDomain,
} from './sync-scope'
import {
  CASE_VERSION_CAP,
  DEFAULT_PROJECT_SETTINGS,
  formatCaseKey,
  formatPlanKey,
  formatRunKey,
  newId,
} from './demo-model'
import {
  fetchRealProjects,
  TestlaneApiError,
  updateRealProject,
} from '@/lib/testlane/project-client'
import { TESTLANE_ACCESS_REFUSED_EVENT } from '@/lib/testlane/fetch'
import { UserMenu } from '@/fresh/components/UserMenu'
import { TestlaneMark } from '@/fresh/assets/TestlaneMark'
import {
  createRealSavedFilter,
  deleteRealSavedFilter,
  fetchRealDashboardLayout,
  fetchRealSavedFilters,
  realFilterToLocal,
  renameRealSavedFilter,
  surfaceToViewContext,
  updateRealProjectSettings,
  upsertRealDashboardLayout,
} from '@/lib/testlane/filter-client'
import {
  createRealSavedReport,
  deleteRealSavedReport,
  fetchRealSavedReports,
  realSavedReportToLocal,
  updateRealSavedReport,
  type SavedReportPatch,
} from '@/lib/testlane/saved-report-client'
import { mergeSavedReport, toLocalSavedReportPatch, type SavedReportLocalPatch } from './saved-report-local'
import {
  addRealCaseComment,
  archiveRealCase,
  restoreRealCase,
  restoreRealFolder,
  fetchRealRecycleBin,
  purgeRealRecycleBinItem,
  purgeRealRecycleBinItems,
  restoreRealRecycleBinItems,
  type RecycleBinBulkItemFailure,
  type RecycleBinListItem,
  createRealCase,
  createRealFolder,
  deleteRealFolder,
  fetchRealCases,
  bulkUpdateRealCases,
  fetchRealCaseVersions,
  fetchRealCase,
  fetchRealCasesPage,
  fetchRealFolders,
  fetchRealFolderCounts,
  isRealId,
  type CaseBulkActionScope,
  type CaseBulkScope,
  localCasePatchToUpdateBody,
  localCaseToCreateBody,
  realCaseToLocal,
  realCaseVersionToLocal,
  realFolderToLocal,
  reorderRealCases,
  restoreRealCaseVersion,
  updateRealCase,
  updateRealFolder,
} from '@/lib/testlane/case-client'
import {
  createRealPlan,
  fetchRealPlansPage,
  fetchRealPlanByRef,
  fetchRealPlanCaseIds,
  persistRealPlanResolution,
  realPlanSummaryToLocal,
  realPlanToLocal,
  recycleRealPlan,
  archiveRealPlan,
  unarchiveRealPlan,
  restoreRealPlan,
  updateRealPlan,
} from '@/lib/testlane/plan-client'
import {
  fetchRealRequirementsByIds,
  fetchRealRequirementsPage,
  linkRealRequirementToCase,
  unlinkRealRequirementFromCase,
  realRequirementToLocal,
  toRealRequirementStatus,
  updateRealRequirement,
} from '@/lib/testlane/requirement-client'
import {
  fetchRealDefectsByIds,
  fetchRealDefectsPage,
  linkRealDefectToCase,
  linkRealDefectToRunCase,
  unlinkRealDefectFromCase,
  realDefectToLocal,
  toRealDefectStatus,
  updateRealDefect,
} from '@/lib/testlane/defect-client'
import {
  createRealUser,
  deleteRealUser,
  reassignRealUserHoldings,
  setRealUserPassword,
  updateRealUser,
  type ReassignmentResult,
  type RealUser,
} from '@/lib/testlane/user-client'
import {
  createRealRole,
  deleteRealRole,
  fetchRealRoles,
  updateRealRole,
} from '@/lib/testlane/admin-role-client'
import {
  createRealCustomField,
  deleteRealCustomField,
  fetchRealCaseCustomFieldValues,
  fetchRealCasesCustomFieldValues,
  fetchRealCustomFields,
  fetchProjectCustomFields,
  setRealProjectActiveCustomFields,
  updateRealCustomField,
  type CustomFieldValueMap,
} from '@/lib/testlane/custom-field-client'
import {
  addRealCasesToRun,
  type AddCasesToRunCounts,
  type RerunBody,
  fetchRealRunMembershipsPage,
  createRealRun,
  fetchRealRunDetail,
  setRealRunAssignees,
  bulkAssignRealRunCases,
  fetchRealRunsPage,
  realCreatedRunToLocal,
  realRunToLocal,
  recordRealCaseResult,
  recordRealStepResult,
  runCaseIdMap,
  runStepSnapshotMap,
  runStepSnapshotMapFromDetail,
  type RealRunListItem,
  type RealRunMembershipDetail,
  type RealRunMembershipListItem,
  toRealResultStatus,
  updateRealRun,
  recycleRealRun,
} from '@/lib/testlane/run-client'
import { awaitQueuedBulkJob, isQueuedBulkJob, type BulkJobView } from '@/lib/testlane/bulk-job-client'
import type { BulkCasesSet, CaseSelectionBody } from '@/lib/api/schemas'
import {
  bulkCasesOutcome,
  bulkCasesResultMessage,
  bulkDeleteResultMessage,
  folderDeletedMessage,
  formatCount,
  transferOutcome,
  transferResultMessage,
} from './bulk-cases'
import {
  createRealScheduledRun,
  deleteRealScheduledRun,
  fetchRealScheduledRuns,
  fireDueRealScheduledRuns,
  realScheduleToLocal,
  updateRealScheduledRun,
} from '@/lib/testlane/schedule-client'
import {
  invalidateUserDirectory,
  nameToUserId,
  useSessionUser,
  useUserDirectory,
} from '@/lib/testlane/user-directory'
import { recordError } from '@/fresh/lib/support-context-recorder'
import { openReportIssue } from '@/fresh/components/support/report-issue-events'

const STORAGE_KEY = SERVER_STATE_STORAGE_KEY
const DEMO_RESET_PARAM = 'testlane-reset'

function isDemoResetRequested(): boolean {
  if (typeof window === 'undefined') return false
  return new URLSearchParams(window.location.search).get(DEMO_RESET_PARAM) === '1'
}

/**
 * Data-layer refactor: the localStorage-only fallback project ("DP",
 * client-side) is gone — the backend is the only source of projects. Persisted
 * state from older versions may still carry local projects; strip them (and
 * their entities) on load so the cache only ever mirrors real data plus
 * local-only fields.
 */
type FolderCountSnapshot = {
  projectId: string
  byFolderId: Map<string, number>
  totalCount: number
}

/** WI-127: the snapshot takes a count map: `GET …/folders?view=counts`'s `counts`, or `folderCountsOf` a folder list. */
function folderCountSnapshotFromResult(
  projectId: string,
  counts: Record<string, number>,
  unfiledCount: number,
  totalCount: number,
): FolderCountSnapshot {
  const byFolderId = new Map<string, number>(Object.entries(counts))
  byFolderId.set('__unfiled__', unfiledCount)
  return { projectId, byFolderId, totalCount }
}

function folderCountsOf(folders: ReadonlyArray<{ id: string; caseCount?: number }>): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const folder of folders) counts[folder.id] = folder.caseCount ?? 0
  return counts
}

const EMPTY_FOLDER_COUNTS = new Map<string, number>()
/** BUG-298: what the project sync's runs fetch returns when `GET /api/runs` fails. */
const RUNS_SYNC_FAILED = Symbol('runs-sync-failed')

function dropLocalProjects(state: DemoState): DemoState {
  const localIds = Object.values(state.projectsById)
    .filter((p) => p.source !== 'real')
    .map((p) => p.id)
  if (localIds.length === 0) return state
  const gone = new Set(localIds)
  const projectsById = Object.fromEntries(
    Object.entries(state.projectsById).filter(([id]) => !gone.has(id)),
  )
  const remaining = Object.keys(projectsById)
  return {
    ...state,
    projectsById,
    activeProjectId: gone.has(state.activeProjectId)
      ? (remaining[0] ?? '')
      : state.activeProjectId,
    folders: state.folders.filter((f) => !gone.has(f.projectId)),
    cases: state.cases.filter((c) => !gone.has(c.projectId)),
    runs: state.runs.filter((r) => !gone.has(r.projectId)),
    plansById: Object.fromEntries(
      Object.entries(state.plansById).filter(([, pl]) => !gone.has(pl.projectId)),
    ),
    requirementsById: Object.fromEntries(
      Object.entries(state.requirementsById ?? {}).filter(([, r]) => !gone.has(r.projectId)),
    ),
    defectsById: Object.fromEntries(
      Object.entries(state.defectsById ?? {}).filter(([, d]) => !gone.has(d.projectId)),
    ),
  }
}

/**
 * BUG-217: a page of the run list as local runs, filling the result id maps. A run over the list's bound
 * (`casesIncluded: false`) comes without cases, like a run first opened from a link: it keeps the local copy's
 * cases, executions and log, and its id maps stay as the Runs screen filled them from its membership pages
 * (an empty map would refuse every result on it).
 */
function realRunsPageToLocal(
  realRuns: RealRunListItem[],
  projectId: string,
  planTitleById: Map<string, string>,
  defectIdByRef: Map<string, string>,
  localRuns: DemoRun[],
  runCaseIds: Map<string, Record<string, string>>,
  runStepSnapshotIds: Map<string, Record<string, Record<string, string>>>,
): DemoRun[] {
  const localRunById = new Map(localRuns.map((r) => [r.id, r]))
  return realRuns.map((run) => {
    const mapped = realRunToLocal(run, projectId, planTitleById, defectIdByRef)
    if (run.casesIncluded !== false) {
      runCaseIds.set(run.id, runCaseIdMap(run.cases))
      runStepSnapshotIds.set(run.id, runStepSnapshotMap(run.cases))
      return mapped
    }
    const local = localRunById.get(run.id)
    return {
      ...mapped,
      caseOrder: local?.caseOrder ?? [],
      ...(local?.caseIndex ? { caseIndex: local.caseIndex } : {}),
      executions: local?.executions ?? {},
      executionLog: local?.executionLog ?? [],
    }
  })
}

/** BUG-341: one silent retry of the first project-list load after a network-level failure (a cut-off fetch looks the same). */
const BOOT_FETCH_RETRY_MS = 1_000

/** BUG-322: the least time between two project-list re-checks after a refused request. */
const PROJECT_RECHECK_MIN_INTERVAL_MS = 15_000

function isDeactivatedAccountError(err: unknown): boolean {
  return err instanceof TestlaneApiError && err.code === 'INSUFFICIENT_PERMISSIONS'
}

/** MAIL-2a / BUG-82: JWT still present but passwordEpoch mismatch (or no session). */
function isSessionExpiredError(err: unknown): boolean {
  return err instanceof TestlaneApiError && err.code === 'UNAUTHORIZED'
}

function BootGateTopBar() {
  return (
    <div
      style={{
        height: 56,
        flexShrink: 0,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        padding: '0 16px',
        borderBottom: '1px solid rgba(255,255,255,.08)',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <TestlaneMark />
        <span style={{ fontSize: 13, fontWeight: 600, color: '#fff' }}>Testlane</span>
      </div>
      <UserMenu />
    </div>
  )
}

/** Full-screen boot gate shown while no projects exist in state: connecting
 * spinner until the real-project fetch resolves, then an error/retry panel if
 * it resolved with nothing. Four distinct resolved outcomes share this gate:
 *  - the fetch itself failed (apiUnreachable) — server/DB problem
 *  - the fetch succeeded but returned zero projects — the signed-in user
 *    just isn't on any project yet (e.g. freshly invited, not yet assigned)
 *  - the account is deactivated (accountDeactivated) — INSUFFICIENT_PERMISSIONS
 *  - the session is stale (sessionExpired) — 401 UNAUTHORIZED / passwordEpoch
 */
function BootGate({
  resolved,
  apiUnreachable,
  accountDeactivated,
  sessionExpired,
  onRetry,
}: {
  resolved: boolean
  apiUnreachable: boolean
  accountDeactivated: boolean
  sessionExpired: boolean
  onRetry?: () => void | Promise<unknown>
}) {
  const [showUnresolvedEscape, setShowUnresolvedEscape] = useState(false)
  const [signingInAgain, setSigningInAgain] = useState(false)
  // WI-109: an org Administrator with no projects is a new organisation's first Admin; point them at Admin.
  const { me } = useMe()
  const orgAdmin = me !== null && me.roleLevel <= 1

  useEffect(() => {
    if (resolved) {
      setShowUnresolvedEscape(false)
      return
    }
    const timer = window.setTimeout(() => setShowUnresolvedEscape(true), 10_000)
    return () => window.clearTimeout(timer)
  }, [resolved])

  function retry() {
    try {
      void Promise.resolve(onRetry?.()).catch(() => {
        window.location.reload()
      })
    } catch {
      window.location.reload()
    }
  }

  async function signInAgain() {
    if (signingInAgain) return
    setSigningInAgain(true)
    try {
      const { signOut } = await import('next-auth/react')
      await signOut({ redirect: false })
    } catch {
      // Still force navigation — clearing the cookie server-side is best-effort.
    }
    window.location.href = '/login'
  }

  // Resolved + stale session (BUG-82) — do not show the seeded-data / ops copy.
  if (resolved && sessionExpired) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', minHeight: '100vh' }}>
        <BootGateTopBar />
        <div
          style={{
            flex: 1,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            flexDirection: 'column',
            gap: 12,
            fontFamily: 'inherit',
            color: '#fff',
          }}
        >
          <i className="ti ti-lock" style={{ fontSize: 28 }} aria-hidden />
          <div style={{ fontSize: 15, fontWeight: 600 }}>Your session has expired</div>
          <div style={{ fontSize: 13, maxWidth: 380, textAlign: 'center', color: '#A8C4E0' }}>
            Sign in again to continue. This can happen after a password change, account
            disable, or a deploy that refreshes sessions.
          </div>
          <button type="button" className="btn btn-p" onClick={() => void signInAgain()} disabled={signingInAgain}>
            {signingInAgain ? 'Redirecting…' : 'Sign in again'}
          </button>
        </div>
      </div>
    )
  }

  // Resolved + deactivated => honest copy instead of the dev-facing server-down
  // panel. Keep the minimal bar so sign-out stays reachable.
  if (resolved && accountDeactivated) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', minHeight: '100vh' }}>
        <BootGateTopBar />
        <div
          style={{
            flex: 1,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            flexDirection: 'column',
            gap: 12,
            fontFamily: 'inherit',
            color: '#fff',
          }}
        >
          <i className="ti ti-user-off" style={{ fontSize: 28 }} aria-hidden />
          <div style={{ fontSize: 15, fontWeight: 600 }}>Account deactivated</div>
          <div style={{ fontSize: 13, maxWidth: 380, textAlign: 'center', color: '#A8C4E0' }}>
            Your account has been deactivated. Contact an admin to restore access — or sign
            out from the menu above.
          </div>
          <button type="button" className="btn btn-p" onClick={retry}>
            Retry
          </button>
        </div>
      </div>
    )
  }

  // Resolved + reachable + still nothing => the account genuinely has no
  // project access right now, not a server/DB problem. Give it its own
  // honest copy and — since the rest of the app shell (and UserMenu with
  // it) never mounts here — a minimal bar so the user isn't stuck signed in
  // with no way out.
  if (resolved && !apiUnreachable) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', minHeight: '100vh' }}>
        <BootGateTopBar />
        <div
          style={{
            flex: 1,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            flexDirection: 'column',
            gap: 12,
            fontFamily: 'inherit',
            color: '#fff',
          }}
        >
          <i className="ti ti-folder-off" style={{ fontSize: 28 }} aria-hidden />
          <div style={{ fontSize: 15, fontWeight: 600 }}>No projects yet</div>
          {orgAdmin ? (
            <>
              <div style={{ fontSize: 13, maxWidth: 380, textAlign: 'center', color: '#A8C4E0' }}>
                Your organisation has no projects yet. Create the first one in Admin › Projects.
              </div>
              <a className="btn btn-p" href="/admin/projects">
                Open Admin › Projects
              </a>
            </>
          ) : (
            <>
              <div style={{ fontSize: 13, maxWidth: 380, textAlign: 'center', color: '#A8C4E0' }}>
                Your account isn&apos;t on any project yet. Ask a project admin to add you, then
                retry — or sign out from the menu above.
              </div>
              <button type="button" className="btn btn-p" onClick={retry}>
                Retry
              </button>
            </>
          )}
        </div>
      </div>
    )
  }

  // API unreachable, or not resolved yet: the same bar as the other variants, so Sign out is one click away
  // (BUG-211), and user-facing copy with no developer commands (BUG-299).
  return (
    <div style={{ display: 'flex', flexDirection: 'column', minHeight: '100vh' }}>
      <BootGateTopBar />
      <div
        style={{
          flex: 1,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          flexDirection: 'column',
          gap: 12,
          fontFamily: 'inherit',
          color: '#fff',
        }}
      >
        {resolved ? (
          <>
            <i className="ti ti-plug-connected-x" style={{ fontSize: 28 }} aria-hidden />
            <div style={{ fontSize: 15, fontWeight: 600 }}>Can&apos;t load projects</div>
            <div style={{ fontSize: 13, maxWidth: 380, textAlign: 'center', color: '#A8C4E0' }}>
              Testlane couldn&apos;t load your projects. Retry, or sign out from the menu above. If it
              keeps happening, contact your administrator.
            </div>
            <button type="button" className="btn btn-p" onClick={retry}>
              Retry
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => window.location.reload()}
              style={{ fontSize: 12, opacity: 0.85, color: '#fff', borderColor: 'rgba(255,255,255,.4)' }}
            >
              Reload page
            </button>
          </>
        ) : (
          <>
            <i className="ti ti-loader-2" style={{ fontSize: 26 }} aria-hidden />
            <div style={{ fontSize: 13 }}>Connecting to Testlane…</div>
            {showUnresolvedEscape ? (
              <>
                <div style={{ fontSize: 13, maxWidth: 380, textAlign: 'center', color: '#A8C4E0' }}>
                  The workspace didn&apos;t respond. You can retry the connection or reload the page.
                </div>
                <button type="button" className="btn btn-p" onClick={retry}>
                  Retry
                </button>
                <button
                  type="button"
                  className="btn"
                  onClick={() => window.location.reload()}
                  style={{ fontSize: 12, opacity: 0.85, color: '#fff', borderColor: 'rgba(255,255,255,.4)' }}
                >
                  Reload page
                </button>
              </>
            ) : null}
          </>
        )}
      </div>
    </div>
  )
}

function runIsMutable(state: DemoState, runId: string): boolean {
  const run = findRunById(state, runId)
  return !!run && !run.sealed
}

function loadState(): DemoState {
  if (typeof window === 'undefined') return buildInitialDemoState()
  if (isDemoResetRequested()) {
    try {
      localStorage.removeItem(STORAGE_KEY)
      const fresh = buildInitialDemoState()
      localStorage.setItem(STORAGE_KEY, JSON.stringify(fresh))
      return fresh
    } catch (err) {
      console.error('[testlane-demo] Failed to reset persisted state:', err)
      return buildInitialDemoState()
    }
  }
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (raw) {
      const parsed = JSON.parse(raw) as DemoState
      const afterSeed = mergeSeedRuns(parsed)
      const seedDirty = afterSeed !== parsed
      const migrated = migrateDemoState(afterSeed)
      const afterDrop = dropLocalProjects(migrated.state)
      const dropDirty = afterDrop !== migrated.state
      if (seedDirty || migrated.dirty || dropDirty) {
        try {
          localStorage.setItem(STORAGE_KEY, JSON.stringify(prunePersistedDemoState(afterDrop)))
        } catch {
          /* ignore quota */
        }
      }
      return afterDrop
    }
  } catch (err) {
    console.error('[testlane-demo] Failed to load persisted state:', err)
  }
  return buildInitialDemoState()
}

/**
 * BUG-390: whether a case and a requirement or defect are linked in the store now, read before a link action
 * dispatches, so a refused call undoes only what that call changed.
 */
function casePairLinked(cases: DemoState['cases'], caseId: string, field: 'requirementIds' | 'defectIds', id: string): boolean {
  return cases.find((c) => c.id === caseId)?.[field]?.includes(id) ?? false
}

/** BUG-395: whether a run case's execution lists the defect now, read before Link execution dispatches. */
function executionDefectLinked(state: DemoState, runId: string, caseId: string, defectId: string): boolean {
  return findRunById(state, runId)?.executions[caseId]?.defects?.includes(defectId) ?? false
}

/** A timeout may have landed on the server: the screen keeps what it shows (BUG-390). */
function isTestlaneTimeout(err: unknown): boolean {
  return err instanceof Error && err.name === 'TestlaneTimeoutError'
}

function errMsg(err: unknown): string {
  if (err instanceof Error && err.name === 'TestlaneTimeoutError') {
    return err.message || "Testlane didn't respond in time"
  }
  return err instanceof Error ? err.message : 'Unknown error'
}

let persistQuotaExhausted = false

function persistState(state: DemoState) {
  // WI-109: once a switch or reset has cleared the cache for a reload, never write it back.
  if (typeof window === 'undefined' || persistQuotaExhausted || isPersistSuppressed()) return
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(prunePersistedDemoState(state)))
  } catch (err) {
    persistQuotaExhausted = true
    console.error('[testlane-demo] Failed to persist state (quota); stopping retries until reload:', err)
  }
}

export type FreshAction =
  | AdminAction
  | {
      type: 'REGISTER_REAL_PROJECTS'
      projects: {
        id: string
        slug: string
        name: string
        description?: string | null
        settings?: Record<string, string> | null
      }[]
    }
  | { type: 'UPDATE_PROJECT'; projectId: string; patch: Partial<Pick<Project, 'name' | 'key' | 'description'>> }
  | { type: 'UPDATE_ACTIVE_CUSTOM_FIELDS'; projectId: string; activeCustomFieldIds: string[] }
  | { type: 'UPDATE_PROJECT_SETTINGS'; projectId: string; projectSettings: ProjectSettings }
  | { type: 'DELETE_PROJECT'; projectId: string }
  | { type: 'SET_ACTIVE_PROJECT'; projectId: string }
  | { type: 'ADD_CASE'; case: Case }
  | { type: 'UPDATE_CASE'; caseId: string; patch: Partial<Case> }
  | { type: 'REPLACE_CASE'; case: Case; recordVersion?: boolean }
  | { type: 'RESTORE_CASE_VERSION'; caseId: string; versionId: string }
  | { type: 'REORDER_CASES'; caseIds: string[]; targetFolderId: string | null; beforeCaseId?: string }
  | { type: 'ASSIGN_CASES'; caseIds: string[]; assignee: { userId: string; displayName: string } }
  | { type: 'ARCHIVE_CASES'; caseIds: string[] }
  | { type: 'UNARCHIVE_CASES'; caseIds: string[] }
  | { type: 'DELETE_CASE'; caseId: string }
  | { type: 'RESTORE_CASE'; case: Case }
  | {
      type: 'UPDATE_RUN_EXECUTION'
      runId: string
      caseId: string
      patch: Partial<CaseExecution>
      actorName: string
      actorId: string | null
    }
  | { type: 'UPDATE_RUN'; runId: string; patch: Partial<Pick<DemoRun, 'name' | 'description' | 'due' | 'planName'>> }
  | { type: 'ADD_CASES_TO_RUN'; runId: string; caseIds: string[]; actorName: string; actorId: string | null }
  | { type: 'ADD_STEP_COMMENT'; caseId: string; stepId: string; author: string; body: string; id?: string; createdAt?: string }
  | { type: 'ADD_GENERAL_COMMENT'; caseId: string; author: string; body: string; id?: string; createdAt?: string }
  | { type: 'SEAL_RUN'; runId: string }
  | { type: 'UNSEAL_RUN'; runId: string }
  | { type: 'SET_CURRENT_RUN'; runId: string }
  | { type: 'CREATE_RUN'; id?: string; name: string; description?: string; caseIds?: string[]; planId?: string; planName?: string }
  | { type: 'DUPLICATE_RUN'; runId: string; newRunId?: string }
  | { type: 'ARCHIVE_RUN'; runId: string }
  | { type: 'END_RUN_RECYCLE'; runId: string }
  | { type: 'DELETE_RUN'; runId: string }
  | { type: 'ADD_PLAN'; plan: TestPlan }
  | { type: 'UPDATE_PLAN'; planId: string; patch: Partial<Pick<TestPlan, 'title' | 'description' | 'queries' | 'status'>> }
  | { type: 'SYNC_PLAN_DETAIL'; planId: string; plan: Pick<TestPlan, 'title' | 'description' | 'queries' | 'resolvedCaseIds' | 'resolvedCaseCount'> }
  /** BUG-301: a pending plan's ids arrived; fill its synthesised static group and clear the flag. */
  | { type: 'SET_PLAN_CASE_IDS'; planId: string; caseIds: string[] }
  | { type: 'DELETE_PLAN'; planId: string }
  | { type: 'DUPLICATE_PLAN'; newPlan: TestPlan }
  | { type: 'ADD_FOLDER'; folder: Folder }
  | { type: 'REPLACE_FOLDER'; folder: Folder }
  | { type: 'DELETE_FOLDER'; folderId: string }
  | { type: 'ADD_RUN'; run: DemoRun }
  /** RUNS-14: replace an EXISTING run's local state with fresh server truth
   * (e.g. after adding cases) — unlike ADD_RUN, which always appends and
   * would duplicate the run if reused for an update. */
  | { type: 'SYNC_REAL_RUN'; run: DemoRun }
  | { type: 'SYNC_REAL_CASES_AND_FOLDERS'; projectId: string; folders: Folder[]; cases: Case[] }
  | { type: 'MERGE_REAL_CASES_PAGE'; projectId: string; cases: Case[] }
  | { type: 'SET_DASHBOARD_LAYOUT'; actorUserId: string; projectId: string; layout: DashboardLayout }
  | { type: 'UNARCHIVE_RUN'; runId: string }
  | { type: 'ADD_SCHEDULED_RUN'; schedule: ScheduledRun }
  | { type: 'UPDATE_SCHEDULED_RUN'; scheduleId: string; patch: Partial<Pick<ScheduledRun, 'name' | 'cadence' | 'nextRunAt' | 'defaultAssignee' | 'defaultAssigneeId' | 'active'>> }
  | { type: 'DELETE_SCHEDULED_RUN'; scheduleId: string }
  | { type: 'MARK_SCHEDULE_FIRED'; scheduleId: string; firedAt: string; spawnedRunId?: string }
  | { type: 'SAVE_FILTER'; filter: SavedFilter }
  | { type: 'RENAME_SAVED_FILTER'; filterId: string; name: string }
  | { type: 'DELETE_SAVED_FILTER'; filterId: string }
  | { type: 'RECORD_EXPORT'; artifact: ExportArtifact }
  | { type: 'DELETE_EXPORT'; exportId: string }
  | { type: 'SAVE_REPORT'; report: SavedReport }
  /** WI-212: the demo project's local edit (rename included); a real project dispatches SAVE_REPORT with the server row. */
  | { type: 'UPDATE_SAVED_REPORT'; reportId: string; patch: SavedReportLocalPatch }
  | { type: 'DELETE_SAVED_REPORT'; reportId: string }
  | { type: 'CREATE_REQUIREMENT'; requirement: Requirement }
  | { type: 'UPDATE_REQUIREMENT'; requirementId: string; patch: Partial<Pick<Requirement, 'title' | 'description' | 'status'>> }
  | { type: 'RECONCILE_REQUIREMENT'; tempId: string; requirement: Requirement }
  | { type: 'LINK_REQUIREMENT_TO_CASE'; caseId: string; requirementId: string }
  | { type: 'UNLINK_REQUIREMENT_FROM_CASE'; caseId: string; requirementId: string }
  | { type: 'LINK_DEFECT_TO_CASE'; caseId: string; defectId: string }
  | { type: 'UNLINK_DEFECT_FROM_CASE'; caseId: string; defectId: string }
  | { type: 'CREATE_DEFECT'; defect: Defect }
  | { type: 'CREATE_DEFECT_AND_LINK'; defect: Defect; runId: string; caseId: string }
  | { type: 'UPDATE_DEFECT'; defectId: string; patch: Partial<Pick<Defect, 'title' | 'description' | 'status' | 'severity' | 'externalKey' | 'externalUrl'>> }
  | { type: 'RECONCILE_DEFECT'; tempId: string; defect: Defect }
  | { type: 'LINK_DEFECT_TO_EXECUTION'; runId: string; caseId: string; defectId: string }
  | { type: 'UNLINK_DEFECT_FROM_EXECUTION'; runId: string; caseId: string; defectId: string }
  | { type: 'HYDRATE'; state: DemoState }
  | {
      type: 'SYNC_REAL_PROJECT_DATA'
      projectId: string
      folders?: Folder[]
      cases?: Case[]
      plans?: TestPlan[]
      runs?: DemoRun[]
      requirements?: Requirement[]
      defects?: Defect[]
      caseVersionsById?: Record<string, CaseVersion[]>
      scheduledRuns?: ScheduledRun[]
      savedFilters?: SavedFilter[]
      savedReports?: SavedReport[]
      dashboardLayout?: DashboardLayout
      dashboardActorUserId?: string
    }
  | { type: 'SET_CASE_VERSIONS'; caseId: string; versions: CaseVersion[] }
  | { type: 'RECONCILE_ADMIN_USER'; email: string; user: RealUser }

/**
 * Merge fields the real backend still has no tables for (references; the
 * template is the server's since WI-135) from an existing local copy of a case onto its
 * server-fetched version. This is what makes CasesScreen a *hybrid* screen for
 * real projects — real data where the DB backs it, localStorage data where it
 * doesn't (per the Phase 2 screen-wiring note in
 * internal notes).
 *
 * Comments (general + per-step, Phase C) and requirement links (Phase D) are NO
 * LONGER local-only — they're server-backed (case_comments / case_requirements
 * tables) and mapped in realCaseToLocal, so the server value is authoritative
 * and they are not merged back from the local copy here (that would resurrect
 * stale/pre-sync links).
 */
/** WI-46: whether two custom field value maps hold the same values (key order ignored; arrays compared item by item). */
function sameCustomFieldValues(
  a: Case['customFieldValues'] | undefined,
  b: Case['customFieldValues'] | undefined,
): boolean {
  const left = a ?? {}
  const right = b ?? {}
  const keys = new Set([...Object.keys(left), ...Object.keys(right)])
  for (const key of keys) {
    const x = left[key]
    const y = right[key]
    if (Array.isArray(x) || Array.isArray(y)) {
      if (!Array.isArray(x) || !Array.isArray(y) || x.length !== y.length || x.some((v, i) => v !== y[i])) return false
    } else if (x !== y) {
      return false
    }
  }
  return true
}

function mergeLocalOnlyCaseFields(serverCase: Case, localCase: Case | undefined): Case {
  if (!localCase) return serverCase
  return {
    ...serverCase,
    references: localCase.references,
    // position + archivedAt come from the server (mvp-completion task-01).
  }
}

/** PERF-3a: upsert the fetched page's ids; leave every other cached row. */
function mergeCasesById(existing: Case[], incoming: Case[]): Case[] {
  const byId = new Map(existing.map((c) => [c.id, c]))
  for (const row of incoming) byId.set(row.id, row)
  return [...byId.values()]
}

function mergeRunsById(existing: DemoRun[], incoming: DemoRun[]): DemoRun[] {
  const byId = new Map(existing.map((r) => [r.id, r]))
  for (const row of incoming) byId.set(row.id, row)
  return [...byId.values()]
}

function mergeFoldersById(existing: Folder[], incoming: Folder[]): Folder[] {
  const byId = new Map(existing.map((f) => [f.id, f]))
  for (const row of incoming) byId.set(row.id, row)
  return [...byId.values()]
}

function mergeRecordsById<T extends { id: string }>(
  existing: Record<string, T>,
  incoming: T[],
): Record<string, T> {
  if (incoming.length === 0) return existing
  const next = { ...existing }
  for (const row of incoming) next[row.id] = row
  return next
}

/** Current demo actor's display name, for version attribution (Area L). */
function currentActorName(state: DemoState): string {
  const id = state.currentActorUserId ?? SEED_ADMIN_USER_ID
  return state.adminSettings.users.find((u) => u.id === id)?.name ?? 'Unknown user'
}

function caseVersionSnapshot(c: Case): CaseVersion['snapshot'] {
  return {
    title: c.title,
    summary: c.summary,
    preconditions: c.preconditions,
    references: c.references,
    priority: c.priority,
    type: c.type,
    template: c.template ?? 'steps',
    stepsText: c.stepsText,
    expectedResultText: c.expectedResultText,
    assignee: c.assignee,
    tags: c.tags ? [...c.tags] : undefined,
    steps: c.steps.map((s) => ({ ...s, comments: s.comments.map((cm) => ({ ...cm })) })),
    customFieldValues: c.customFieldValues ? { ...c.customFieldValues } : undefined,
  }
}

const VERSIONED_SCALAR_FIELDS: { field: string; get: (c: Case) => string }[] = [
  { field: 'title', get: (c) => c.title },
  { field: 'summary', get: (c) => c.summary ?? '' },
  { field: 'preconditions', get: (c) => c.preconditions ?? '' },
  { field: 'references', get: (c) => c.references ?? '' },
  { field: 'priority', get: (c) => c.priority },
  { field: 'type', get: (c) => c.type },
  { field: 'template', get: (c) => c.template ?? 'steps' },
  { field: 'steps text', get: (c) => c.stepsText ?? '' },
  { field: 'expected result text', get: (c) => c.expectedResultText ?? '' },
  { field: 'assignee', get: (c) => c.assignee ?? '' },
  { field: 'tags', get: (c) => (c.tags ?? []).join(', ') },
  { field: 'custom fields', get: (c) => JSON.stringify(c.customFieldValues ?? {}) },
]

/** Diff the editable content fields of two case states (Area L). */
function diffCaseVersions(before: Case, after: Case): CaseVersionChange[] {
  const changes: CaseVersionChange[] = []
  for (const { field, get } of VERSIONED_SCALAR_FIELDS) {
    const from = get(before)
    const to = get(after)
    if (from !== to) changes.push({ field, from, to })
  }
  const stepsText = (c: Case) => c.steps.map((s) => `${s.action}${s.expected}`).join('')
  if (stepsText(before) !== stepsText(after)) {
    changes.push({
      field: 'steps',
      from: `${before.steps.length} step${before.steps.length === 1 ? '' : 's'}`,
      to: `${after.steps.length} step${after.steps.length === 1 ? '' : 's'} (content changed)`,
    })
  }
  return changes
}

/** Append a pre-edit version entry for a case, capped at CASE_VERSION_CAP. */
function appendCaseVersion(
  state: DemoState,
  before: Case,
  after: Case,
): Record<string, CaseVersion[]> {
  const changes = diffCaseVersions(before, after)
  if (changes.length === 0) return state.caseVersionsById ?? {}
  const existing = state.caseVersionsById?.[before.id] ?? []
  const version: CaseVersion = {
    id: newId('ver'),
    caseId: before.id,
    editedAt: new Date().toISOString(),
    editedBy: currentActorName(state),
    changes,
    snapshot: caseVersionSnapshot(before),
  }
  return {
    ...(state.caseVersionsById ?? {}),
    [before.id]: [...existing, version].slice(-CASE_VERSION_CAP),
  }
}

/**
 * The plans equivalent of mergeLocalOnlyCaseFields. As of GAP-01 Option (a),
 * `queries` are NO LONGER local-only: authored query definitions are persisted
 * server-side (test_plans.query_definition) and rebuilt by realPlanToLocal, so
 * the server is authoritative for a plan's queries. Every field on TestPlan is
 * now server-backed, so the server plan wins.
 *
 * BUG-301: except a plan with no stored query whose ids the client already loaded. The list carries counts only,
 * so a page refetch gives such a plan an empty, pending static group; keep the loaded group (and its ids) while the
 * server still has no stored query, which is all a pending server plan can mean.
 */
function mergeLocalOnlyPlanFields(serverPlan: TestPlan, localPlan: TestPlan | undefined): TestPlan {
  if (serverPlan.caseIdsPending && localPlan && !localPlan.caseIdsPending && localPlan.resolvedCaseIds) {
    const { caseIdsPending: _pending, ...rest } = serverPlan
    return { ...rest, queries: localPlan.queries, resolvedCaseIds: localPlan.resolvedCaseIds }
  }
  return serverPlan
}

/**
 * The runs equivalent (Phase 4, updated new-tables candidate Phases A + B):
 * description, per-step results, AND the executionLog are all server-backed now
 * (executionLog was removed from this merge in Phase B — it's rebuilt from
 * run_case_events in realRunToLocal, so the server value is authoritative). The
 * server wins on per-case status/comment/defects/stepResults (same accepted
 * stale-fetch race as cases); local execution entries for cases the server
 * hasn't seen yet are retained. The optimistic executionLog append in
 * UPDATE_RUN_EXECUTION still gives immediate feedback between a write and the
 * next sync, then is replaced by the synced server events.
 */
function mergeLocalOnlyRunFields(serverRun: DemoRun, localRun: DemoRun | undefined): DemoRun {
  if (!localRun) return serverRun
  const executions: Record<string, CaseExecution> = { ...localRun.executions }
  for (const [caseId, serverEx] of Object.entries(serverRun.executions)) {
    executions[caseId] = serverEx
  }
  return {
    ...serverRun,
    executions,
    // parent_run_id → rerunOf is server-backed (mvp-completion task-02); keep
    // a local-only pointer only when the server row has none yet.
    ...(serverRun.rerunOf
      ? { rerunOf: serverRun.rerunOf }
      : localRun.rerunOf
        ? { rerunOf: localRun.rerunOf }
        : {}),
  }
}

function reducer(state: DemoState, action: FreshAction): DemoState {
  if (isAdminAction(action)) {
    return reduceAdminState(state, action)
  }
  let next: DemoState
  switch (action.type) {
    case 'HYDRATE':
      return action.state
    case 'UPDATE_PROJECT': {
      const existing = state.projectsById[action.projectId]
      if (!existing) return state
      next = {
        ...state,
        projectsById: {
          ...state.projectsById,
          [action.projectId]: { ...existing, ...action.patch },
        },
      }
      break
    }
    case 'REGISTER_REAL_PROJECTS': {
      // Replaces the fresh app's single client-only "Demo Project" (DP) with
      // the real backend projects (mvp-backend "wire everything" session,
      // Riley's "build a real project picker" call — see handoff.md). Real
      // projects use their actual DB ULID as `id` and `slug.toUpperCase()` as
      // `key`, so every existing folder/case/run/plan action (which all key
      // off `state.activeProjectId`) keeps working unchanged. Only a successful
      // answer reaches here (a failed fetch changes nothing); an empty one clears
      // the real projects: the user has none left (BUG-315). No-op when
      // everything is already registered, so this doesn't thrash/re-persist on
      // every render.
      const incoming = action.projects

      const existingRealIds = new Set(
        Object.values(state.projectsById)
          .filter((p) => p.source === 'real')
          .map((p) => p.id),
      )
      const incomingIds = new Set(incoming.map((p) => p.id))
      const alreadyRegistered =
        existingRealIds.size === incomingIds.size &&
        incoming.every((p) => {
          const existing = state.projectsById[p.id]
          return (
            existing?.source === 'real' &&
            existing.key === p.slug.toUpperCase() &&
            existing.name === p.name &&
            (existing.description ?? null) === (p.description ?? null)
          )
        })
      if (alreadyRegistered) return state

      const projectsById: Record<string, Project> = { ...state.projectsById }
      const currentRunIdByProject = { ...state.currentRunIdByProject }
      const nextCaseNumByProject = { ...state.nextCaseNumByProject }
      const nextRunNumByProject = { ...state.nextRunNumByProject }
      const nextPlanNumByProject = { ...state.nextPlanNumByProject }
      const nextRequirementNumByProject = { ...(state.nextRequirementNumByProject ?? {}) }
      const nextDefectNumByProject = { ...(state.nextDefectNumByProject ?? {}) }

      // Drop any non-real (local-only) projects — real projects fully replace
      // them once the backend is wired, rather than coexisting confusingly —
      // and any real project the server no longer returns (BUG-159: deleted,
      // or no longer yours). The list is unpaged, so missing means gone.
      for (const [id, p] of Object.entries(projectsById)) {
        if (p.source === 'real' && incomingIds.has(id)) continue
        delete projectsById[id]
        delete currentRunIdByProject[id]
        delete nextCaseNumByProject[id]
        delete nextRunNumByProject[id]
        delete nextPlanNumByProject[id]
        delete nextRequirementNumByProject[id]
        delete nextDefectNumByProject[id]
      }

      for (const p of incoming) {
        const existing = projectsById[p.id]
        const fromServer = p.settings
          ? ({ ...DEFAULT_PROJECT_SETTINGS, ...p.settings } as ProjectSettings)
          : undefined
        projectsById[p.id] = {
          id: p.id,
          name: p.name,
          key: p.slug.toUpperCase(),
          description: p.description ?? undefined,
          source: 'real',
          activeCustomFieldIds: existing?.activeCustomFieldIds ?? [],
          projectSettings: fromServer ?? existing?.projectSettings,
          createdAt: existing?.createdAt ?? new Date().toISOString(),
        }
        if (!(p.id in currentRunIdByProject)) currentRunIdByProject[p.id] = ''
        if (!(p.id in nextCaseNumByProject)) nextCaseNumByProject[p.id] = 1
        if (!(p.id in nextRunNumByProject)) nextRunNumByProject[p.id] = 1
        if (!(p.id in nextPlanNumByProject)) nextPlanNumByProject[p.id] = 1
        if (!(p.id in nextRequirementNumByProject)) nextRequirementNumByProject[p.id] = 1
        if (!(p.id in nextDefectNumByProject)) nextDefectNumByProject[p.id] = 1
      }

      const remainingProjectIds = new Set(Object.keys(projectsById))
      let activeProjectId = state.activeProjectId
      if (!remainingProjectIds.has(activeProjectId)) {
        // Prefer the seeded Demo Project (slug 'dp' — the app's "DP" project)
        // as the default landing project — it's the richly-populated,
        // explorable one — falling back to whichever real project happens to
        // come first if it's missing (e.g. local DB not yet seeded with it).
        const demo = incoming.find((p) => p.slug === 'dp')
        // BUG-315: with nothing left, no active project (as DELETE_PROJECT does), never the removed one.
        activeProjectId = demo?.id ?? incoming[0]?.id ?? ''
      }

      next = {
        ...state,
        projectsById,
        activeProjectId,
        currentRunIdByProject,
        nextCaseNumByProject,
        nextRunNumByProject,
        nextPlanNumByProject,
        nextRequirementNumByProject,
        nextDefectNumByProject,
        folders: state.folders.filter((f) => remainingProjectIds.has(f.projectId)),
        cases: state.cases.filter((c) => remainingProjectIds.has(c.projectId)),
        runs: state.runs.filter((r) => remainingProjectIds.has(r.projectId)),
        plansById: Object.fromEntries(
          Object.entries(state.plansById).filter(([, pl]) => remainingProjectIds.has(pl.projectId)),
        ),
        requirementsById: Object.fromEntries(
          Object.entries(state.requirementsById ?? {}).filter(([, r]) => remainingProjectIds.has(r.projectId)),
        ),
        defectsById: Object.fromEntries(
          Object.entries(state.defectsById ?? {}).filter(([, d]) => remainingProjectIds.has(d.projectId)),
        ),
        savedReportsById: Object.fromEntries(
          Object.entries(state.savedReportsById ?? {}).filter(([, r]) => remainingProjectIds.has(r.projectId)),
        ),
        exportsById: Object.fromEntries(
          Object.entries(state.exportsById ?? {}).filter(([, e]) => remainingProjectIds.has(e.projectId)),
        ),
        scheduledRunsById: Object.fromEntries(
          Object.entries(state.scheduledRunsById ?? {}).filter(([, s]) => remainingProjectIds.has(s.projectId)),
        ),
        savedFiltersById: Object.fromEntries(
          Object.entries(state.savedFiltersById ?? {}).filter(([, f]) => remainingProjectIds.has(f.projectId)),
        ),
      }
      break
    }
    case 'UPDATE_ACTIVE_CUSTOM_FIELDS': {
      const existing = state.projectsById[action.projectId]
      if (!existing) return state
      next = {
        ...state,
        projectsById: {
          ...state.projectsById,
          [action.projectId]: { ...existing, activeCustomFieldIds: action.activeCustomFieldIds },
        },
      }
      break
    }
    case 'UPDATE_PROJECT_SETTINGS': {
      const existing = state.projectsById[action.projectId]
      if (!existing) return state
      next = {
        ...state,
        projectsById: {
          ...state.projectsById,
          [action.projectId]: { ...existing, projectSettings: action.projectSettings },
        },
      }
      break
    }
    case 'DELETE_PROJECT': {
      const { projectId } = action
      const { [projectId]: _removed, ...restProjects } = state.projectsById
      const { [projectId]: _run, ...restRunIds } = state.currentRunIdByProject
      const { [projectId]: _num, ...restNums } = state.nextCaseNumByProject
      const { [projectId]: _runNum, ...restRunNums } = state.nextRunNumByProject
      const { [projectId]: _planNum, ...restPlanNums } = state.nextPlanNumByProject
      const { [projectId]: _reqNum, ...restReqNums } = state.nextRequirementNumByProject ?? {}
      const { [projectId]: _defNum, ...restDefNums } = state.nextDefectNumByProject ?? {}

      let projectsById = restProjects
      let activeProjectId = state.activeProjectId
      let currentRunIdByProject = restRunIds
      let nextCaseNumByProject = restNums
      let nextRunNumByProject = restRunNums
      let nextPlanNumByProject = restPlanNums
      let nextRequirementNumByProject = restReqNums
      let nextDefectNumByProject = restDefNums

      if (state.activeProjectId === projectId) {
        const remaining = Object.keys(restProjects)
        if (remaining.length > 0) {
          activeProjectId = remaining[0]
        } else {
          // No local fallback project any more (data-layer refactor) — an
          // empty project set makes FreshProvider render its connect gate.
          activeProjectId = ''
        }
      }

      const remainingPlanIds = new Set(
        Object.values(state.plansById)
          .filter((p) => p.projectId !== projectId)
          .map((p) => p.id),
      )
      const remainingRequirementIds = new Set(
        Object.values(state.requirementsById ?? {})
          .filter((r) => r.projectId !== projectId)
          .map((r) => r.id),
      )
      const remainingDefectIds = new Set(
        Object.values(state.defectsById ?? {})
          .filter((d) => d.projectId !== projectId)
          .map((d) => d.id),
      )

      next = {
        ...state,
        projectsById,
        activeProjectId,
        folders: state.folders.filter((f) => f.projectId !== projectId),
        cases: state.cases.filter((c) => c.projectId !== projectId),
        runs: state.runs.filter((r) => r.projectId !== projectId),
        plansById: Object.fromEntries(
          Object.entries(state.plansById).filter(([id]) => remainingPlanIds.has(id)),
        ),
        requirementsById: Object.fromEntries(
          Object.entries(state.requirementsById ?? {}).filter(([id]) => remainingRequirementIds.has(id)),
        ),
        defectsById: Object.fromEntries(
          Object.entries(state.defectsById ?? {}).filter(([id]) => remainingDefectIds.has(id)),
        ),
        savedReportsById: Object.fromEntries(
          Object.entries(state.savedReportsById ?? {}).filter(([, r]) => r.projectId !== projectId),
        ),
        exportsById: Object.fromEntries(
          Object.entries(state.exportsById ?? {}).filter(([, e]) => e.projectId !== projectId),
        ),
        scheduledRunsById: Object.fromEntries(
          Object.entries(state.scheduledRunsById ?? {}).filter(([, s]) => s.projectId !== projectId),
        ),
        savedFiltersById: Object.fromEntries(
          Object.entries(state.savedFiltersById ?? {}).filter(([, f]) => f.projectId !== projectId),
        ),
        caseVersionsById: Object.fromEntries(
          Object.entries(state.caseVersionsById ?? {}).filter(
            ([caseId]) => !state.cases.some((c) => c.id === caseId && c.projectId === projectId),
          ),
        ),
        currentRunIdByProject,
        nextCaseNumByProject,
        nextRunNumByProject,
        nextPlanNumByProject,
        nextRequirementNumByProject,
        nextDefectNumByProject,
      }
      break
    }
    case 'SET_ACTIVE_PROJECT':
      if (!state.projectsById[action.projectId]) return state
      next = { ...state, activeProjectId: action.projectId }
      break
    case 'ADD_CASE': {
      const projectId = state.activeProjectId
      const num = getActiveProjectNextCaseNum(state)
      // Server-created cases arrive with their real caseKey already set;
      // only local-only creations fall back to the client counter format.
      const caseKey = action.case.caseKey ?? formatCaseKey(num)
      // Area D-bulk: stamp a manual-order position (max+1, local-only).
      const maxPos = state.cases
        .filter((c) => c.projectId === projectId)
        .reduce((m, c) => Math.max(m, c.position ?? 0), 0)
      next = {
        ...state,
        cases: [...state.cases, { ...action.case, caseKey, position: action.case.position ?? maxPos + 1 }],
        nextCaseNumByProject: { ...state.nextCaseNumByProject, [projectId]: num + 1 },
      }
      break
    }
    case 'UPDATE_CASE':
      next = {
        ...state,
        cases: state.cases.map((c) =>
          c.id === action.caseId ? { ...c, ...action.patch, updatedAt: new Date().toISOString() } : c,
        ),
      }
      break
    case 'REPLACE_CASE': {
      const before = state.cases.find((c) => c.id === action.case.id)
      const recordVersion = action.recordVersion !== false
      next = {
        ...state,
        cases: state.cases.map((c) => {
          if (c.id !== action.case.id) return c
          return { ...action.case, createdAt: c.createdAt ?? action.case.createdAt }
        }),
        // Local-only history when the server did not capture the version.
        caseVersionsById:
          before && recordVersion
            ? appendCaseVersion(state, before, action.case)
            : state.caseVersionsById,
      }
      break
    }
    case 'SET_CASE_VERSIONS': {
      next = {
        ...state,
        caseVersionsById: {
          ...(state.caseVersionsById ?? {}),
          [action.caseId]: action.versions,
        },
      }
      break
    }
    case 'RESTORE_CASE_VERSION': {
      const target = state.cases.find((c) => c.id === action.caseId)
      const version = (state.caseVersionsById?.[action.caseId] ?? []).find((v) => v.id === action.versionId)
      if (!target || !version) return state
      // Restore editable content fields only — identity fields stay untouched.
      const restored: Case = {
        ...target,
        ...version.snapshot,
        updatedAt: new Date().toISOString(),
      }
      next = {
        ...state,
        cases: state.cases.map((c) => (c.id === action.caseId ? restored : c)),
        // The restore itself is recorded as a new version (pre-restore state).
        caseVersionsById: appendCaseVersion(state, target, restored),
      }
      break
    }
    case 'REORDER_CASES': {
      // Fractional insert-before for the optimistic/local paint; wait-for-server
      // reorder then regenerates integer positions from the server on sync.
      const moving = new Set(action.caseIds)
      const projectCases = state.cases
        .filter((c) => c.projectId === state.activeProjectId && !moving.has(c.id))
        .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
      const beforePos = action.beforeCaseId
        ? projectCases.find((c) => c.id === action.beforeCaseId)?.position ?? null
        : null
      let insertAfter: number
      if (beforePos == null) {
        insertAfter = projectCases.reduce((m, c) => Math.max(m, c.position ?? 0), 0)
      } else {
        const beforeIdx = projectCases.findIndex((c) => c.id === action.beforeCaseId)
        insertAfter = beforeIdx > 0 ? projectCases[beforeIdx - 1].position ?? 0 : 0
      }
      const span = beforePos == null ? 1 : (beforePos - insertAfter) / (action.caseIds.length + 1)
      const positionById = new Map<string, number>()
      action.caseIds.forEach((id, i) => {
        positionById.set(id, insertAfter + span * (i + 1))
      })
      next = {
        ...state,
        cases: state.cases.map((c) =>
          positionById.has(c.id)
            ? { ...c, position: positionById.get(c.id)!, folderId: action.targetFolderId }
            : c,
        ),
      }
      break
    }
    case 'ASSIGN_CASES': {
      const ids = new Set(action.caseIds)
      const now = new Date().toISOString()
      next = {
        ...state,
        cases: state.cases.map((c) =>
          ids.has(c.id)
            ? { ...c, assignee: action.assignee.displayName, assigneeId: action.assignee.userId, updatedAt: now }
            : c,
        ),
      }
      break
    }
    case 'ARCHIVE_CASES': {
      const ids = new Set(action.caseIds)
      const now = new Date().toISOString()
      next = {
        ...state,
        cases: state.cases.map((c) => (ids.has(c.id) ? { ...c, archivedAt: now } : c)),
      }
      break
    }
    case 'UNARCHIVE_CASES': {
      const ids = new Set(action.caseIds)
      next = {
        ...state,
        cases: state.cases.map((c) => (ids.has(c.id) ? { ...c, archivedAt: undefined } : c)),
      }
      break
    }
    case 'DELETE_CASE': {
      const { [action.caseId]: _removedVersions, ...restVersions } = state.caseVersionsById ?? {}
      next = {
        ...state,
        caseVersionsById: restVersions,
        cases: state.cases.filter((c) => c.id !== action.caseId),
        runs: state.runs.map((r) => {
          if (r.sealed) return r
          return {
            ...r,
            caseOrder: r.caseOrder.filter((id) => id !== action.caseId),
            executions: Object.fromEntries(
              Object.entries(r.executions).filter(([id]) => id !== action.caseId)
            ),
          }
        }),
      }
      break
    }
    case 'RESTORE_CASE': {
      // VF-18 — re-add a restored case to local state. DELETE_CASE had
      // removed it (a pre-existing local/server gap; not fixed here).
      const restored = action.case
      const exists = state.cases.some((c) => c.id === restored.id)
      next = {
        ...state,
        cases: exists
          ? state.cases.map((c) => (c.id === restored.id ? restored : c))
          : [...state.cases, restored],
      }
      break
    }
    case 'UPDATE_RUN_EXECUTION': {
      if (!runIsMutable(state, action.runId)) return state
      const runs = state.runs.map((r) => {
        if (r.id !== action.runId) return r
        const prev = r.executions[action.caseId] ?? { status: 'Not run' as ExecStatus, stepResults: {} }
        const newEx: CaseExecution = { ...prev, ...action.patch }
        let executionLog = r.executionLog ?? []
        if (action.patch.status && action.patch.status !== prev.status) {
          executionLog = [
            ...executionLog,
            {
              id: newId('log'),
              caseId: action.caseId,
              at: new Date().toISOString(),
              by: action.actorName,
              from: prev.status,
              to: action.patch.status,
            },
          ]
          if (action.patch.status !== 'Not run') {
            newEx.testedAt = new Date().toISOString()
            newEx.testedBy = action.actorName
          }
        }
        return {
          ...r,
          executions: { ...r.executions, [action.caseId]: newEx },
          executionLog,
        }
      })
      next = { ...state, runs }
      break
    }
    case 'UPDATE_RUN': {
      next = {
        ...state,
        runs: state.runs.map((r) =>
          r.id === action.runId ? { ...r, ...action.patch } : r,
        ),
      }
      break
    }
    case 'ADD_CASES_TO_RUN': {
      const now = new Date().toISOString()
      next = {
        ...state,
        runs: state.runs.map((r) => {
          if (r.id !== action.runId) return r
          const existing = new Set(r.caseOrder)
          const newIds = action.caseIds.filter((id) => !existing.has(id))
          if (newIds.length === 0) return r
          const createdEntries: ExecutionLogEntry[] = newIds.map((caseId) => ({
            id: newId('log'),
            caseId,
            at: now,
            by: action.actorName,
            from: 'Not run' as ExecStatus,
            to: 'Not run' as ExecStatus,
            event: 'created' as const,
          }))
          return {
            ...r,
            caseOrder: [...r.caseOrder, ...newIds],
            executionLog: [...(r.executionLog ?? []), ...createdEntries],
          }
        }),
      }
      break
    }
    case 'ADD_STEP_COMMENT': {
      const cases = state.cases.map((c) => {
        if (c.id !== action.caseId) return c
        return {
          ...c,
          updatedAt: new Date().toISOString(),
          steps: c.steps.map((s) =>
            s.id === action.stepId
              ? {
                  ...s,
                  comments: [
                    ...s.comments,
                    {
                      id: action.id ?? newId('cmt'),
                      author: action.author,
                      createdAt: action.createdAt ?? new Date().toISOString(),
                      body: action.body,
                    },
                  ],
                }
              : s,
          ),
        }
      })
      next = { ...state, cases }
      break
    }
    case 'ADD_GENERAL_COMMENT': {
      const cases = state.cases.map((c) => {
        if (c.id !== action.caseId) return c
        return {
          ...c,
          updatedAt: new Date().toISOString(),
          generalComments: [
            ...c.generalComments,
            {
              id: action.id ?? newId('gcmt'),
              author: action.author,
              createdAt: action.createdAt ?? new Date().toISOString(),
              body: action.body,
            },
          ],
        }
      })
      next = { ...state, cases }
      break
    }
    case 'SEAL_RUN':
      next = {
        ...state,
        runs: state.runs.map((r) => (r.id === action.runId ? { ...r, sealed: true } : r)),
      }
      break
    case 'UNSEAL_RUN':
      next = {
        ...state,
        runs: state.runs.map((r) => (r.id === action.runId ? { ...r, sealed: false } : r)),
      }
      break
    case 'CREATE_RUN': {
      const projectId = state.activeProjectId
      const num = getActiveProjectNextRunNum(state)
      const runKey = formatRunKey(num)
      // Callers that need the id up-front (real-API write-through reconcile)
      // pass their own; everyone else keeps the reducer-generated one.
      const id = action.id ?? newId('run')
      const caseOrder = action.caseIds ?? listActiveProjectTestCases(state).map((c) => c.id)
      const run: DemoRun = {
        id,
        projectId,
        runKey,
        name: action.name.trim() || 'Untitled run',
        description: action.description?.trim() || undefined,
        planId: action.planId,
        planName: action.planName,
        createdAt: new Date().toISOString(),
        sealed: false,
        caseOrder,
        executions: {},
      }
      next = {
        ...state,
        runs: [...state.runs, run],
        nextRunNumByProject: { ...state.nextRunNumByProject, [projectId]: num + 1 },
        currentRunIdByProject: { ...state.currentRunIdByProject, [projectId]: id },
      }
      break
    }
    case 'DUPLICATE_RUN': {
      const source = findRunById(state, action.runId)
      if (!source) return state
      const projectId = source.projectId
      const num = state.nextRunNumByProject[projectId] ?? 1
      const runKey = formatRunKey(num)
      const id = action.newRunId ?? newId('run')
      const copy: DemoRun = {
        ...source,
        id,
        runKey,
        name: `${source.name} (copy)`,
        description: source.description,
        createdAt: new Date().toISOString(),
        sealed: false,
        archivedAt: undefined,
        caseOrder: [...source.caseOrder],
        executions: {},
      }
      next = {
        ...state,
        runs: [...state.runs, copy],
        nextRunNumByProject: { ...state.nextRunNumByProject, [projectId]: num + 1 },
        currentRunIdByProject: { ...state.currentRunIdByProject, [projectId]: id },
      }
      break
    }
    case 'UNARCHIVE_RUN': {
      // Close-out Area I: clears archivedAt, mirroring ARCHIVE_RUN. Archive is sealed-only and the server returns
      // an unarchived run to sealed, so the run comes back Closed. BUG-287: set `sealed` here, because a run first
      // loaded while archived entered the store unsealed. Unarchive only: a Recycle Bin restore refetches the run
      // instead (BUG-174).
      next = {
        ...state,
        runs: state.runs.map((r) => {
          if (r.id !== action.runId) return r
          const { archivedAt: _archivedAt, recycledAt: _recycledAt, ...rest } = r
          return { ...rest, sealed: true }
        }),
      }
      break
    }
    case 'END_RUN_RECYCLE': {
      next = {
        ...state,
        runs: state.runs.map((r) => (r.id === action.runId ? { ...r, recycledAt: undefined } : r)),
      }
      break
    }
    case 'ARCHIVE_RUN': {
      const archivedAt = new Date().toISOString()
      next = {
        ...state,
        runs: state.runs.map((r) => {
          if (r.id !== action.runId) return r
          const { recycledAt: _recycledAt, ...rest } = r
          return { ...rest, archivedAt }
        }),
        currentRunIdByProject:
          state.currentRunIdByProject[state.activeProjectId] === action.runId
            ? { ...state.currentRunIdByProject, [state.activeProjectId]: '' }
            : state.currentRunIdByProject,
      }
      break
    }
    case 'DELETE_RUN': {
      const run = findRunById(state, action.runId)
      if (!run) return state
      const clearsSelection = state.currentRunIdByProject[run.projectId] === action.runId
      next = {
        ...state,
        runs: state.runs.filter((r) => r.id !== action.runId),
        currentRunIdByProject: clearsSelection
          ? { ...state.currentRunIdByProject, [run.projectId]: '' }
          : state.currentRunIdByProject,
      }
      break
    }
    case 'SET_CURRENT_RUN':
      next = {
        ...state,
        currentRunIdByProject: {
          ...state.currentRunIdByProject,
          [state.activeProjectId]: action.runId,
        },
      }
      break
    case 'ADD_FOLDER':
      next = { ...state, folders: [...state.folders, action.folder] }
      break
    case 'REPLACE_FOLDER':
      next = {
        ...state,
        folders: state.folders.map((folder) =>
          folder.id === action.folder.id ? action.folder : folder,
        ),
      }
      break
    case 'DELETE_FOLDER': {
      // VF-17 / VF-18 — folder recycle cascades to descendants. Cases are never
      // deleted: every case in the removed subtree falls back to Unfiled
      // (folderId: null), matching the server (TestCaseService.recycleFolder).
      // Recycled folders are dropped from local tree state; the Recycle Bin
      // view refetches them from the server rather than keeping a local copy.
      // state.folders spans projects; walk only the recycled folder's project.
      const existingFolder = state.folders.find((folder) => folder.id === action.folderId)
      const projectId = existingFolder?.projectId
      const removed = new Set<string>([action.folderId])
      let grew = true
      while (grew) {
        grew = false
        for (const folder of state.folders) {
          if (projectId && folder.projectId !== projectId) continue
          if (!removed.has(folder.id) && folder.parentId && removed.has(folder.parentId)) {
            removed.add(folder.id)
            grew = true
          }
        }
      }
      next = {
        ...state,
        folders: state.folders.filter((folder) => !removed.has(folder.id)),
        cases: state.cases.map((caseItem) =>
          caseItem.folderId && removed.has(caseItem.folderId)
            ? { ...caseItem, folderId: null }
            : caseItem,
        ),
      }
      break
    }
    case 'ADD_PLAN': {
      next = {
        ...state,
        plansById: { ...state.plansById, [action.plan.id]: action.plan },
        nextPlanNumByProject: {
          ...state.nextPlanNumByProject,
          [action.plan.projectId]: (state.nextPlanNumByProject[action.plan.projectId] ?? 1) + 1,
        },
      }
      break
    }
    case 'UPDATE_PLAN': {
      const existing = state.plansById[action.planId]
      if (!existing) return state
      next = {
        ...state,
        plansById: {
          ...state.plansById,
          [action.planId]: { ...existing, ...action.patch },
        },
      }
      break
    }
    case 'SYNC_PLAN_DETAIL': {
      const existing = state.plansById[action.planId]
      if (!existing) return state
      next = {
        ...state,
        plansById: {
          ...state.plansById,
          [action.planId]: { ...existing, ...action.plan },
        },
      }
      break
    }
    case 'SET_PLAN_CASE_IDS': {
      const existing = state.plansById[action.planId]
      if (!existing || !existing.caseIdsPending) return state
      const { caseIdsPending: _pending, ...plan } = existing
      next = {
        ...state,
        plansById: {
          ...state.plansById,
          [action.planId]: {
            ...plan,
            queries: plan.queries.map((q) => (q.type === 'static' ? { ...q, caseIds: action.caseIds } : q)),
            resolvedCaseIds: action.caseIds,
          },
        },
      }
      break
    }
    case 'DELETE_PLAN': {
      const { [action.planId]: _removed, ...rest } = state.plansById
      next = { ...state, plansById: rest }
      break
    }
    case 'DUPLICATE_PLAN': {
      next = {
        ...state,
        plansById: { ...state.plansById, [action.newPlan.id]: action.newPlan },
        nextPlanNumByProject: {
          ...state.nextPlanNumByProject,
          [action.newPlan.projectId]: (state.nextPlanNumByProject[action.newPlan.projectId] ?? 1) + 1,
        },
      }
      break
    }
    case 'SET_DASHBOARD_LAYOUT': {
      // S2-01: key by actor+project so Customise doesn't leak across projects.
      const layoutKey = `${action.actorUserId}::${action.projectId}`
      next = {
        ...state,
        dashboardLayoutByActor: {
          ...(state.dashboardLayoutByActor ?? {}),
          [layoutKey]: action.layout,
        },
      }
      break
    }
    case 'ADD_SCHEDULED_RUN': {
      next = {
        ...state,
        scheduledRunsById: { ...(state.scheduledRunsById ?? {}), [action.schedule.id]: action.schedule },
      }
      break
    }
    case 'UPDATE_SCHEDULED_RUN': {
      const existing = state.scheduledRunsById?.[action.scheduleId]
      if (!existing) return state
      next = {
        ...state,
        scheduledRunsById: {
          ...state.scheduledRunsById,
          [action.scheduleId]: { ...existing, ...action.patch },
        },
      }
      break
    }
    case 'DELETE_SCHEDULED_RUN': {
      const { [action.scheduleId]: _removedSchedule, ...restSchedules } = state.scheduledRunsById ?? {}
      next = { ...state, scheduledRunsById: restSchedules }
      break
    }
    case 'MARK_SCHEDULE_FIRED': {
      // Simulated firing bookkeeping only — the run itself is spawned through
      // the real spawnRunFromPlan API path in checkDueScheduledRuns (unlike
      // close-out, which spawned local runs in the reducer; reducer-local runs
      // would vanish on the next server sync here).
      const schedule = state.scheduledRunsById?.[action.scheduleId]
      if (!schedule) return state
      let nextAt = new Date(schedule.nextRunAt)
      let active = schedule.active
      if (schedule.cadence === 'once') {
        active = false
      } else {
        let guard = 0
        while (nextAt.toISOString() <= action.firedAt && guard < 400) {
          if (schedule.cadence === 'daily') nextAt = new Date(nextAt.getTime() + 86400000)
          else if (schedule.cadence === 'weekly') nextAt = new Date(nextAt.getTime() + 7 * 86400000)
          else nextAt = new Date(new Date(nextAt).setMonth(nextAt.getMonth() + 1))
          guard += 1
        }
      }
      next = {
        ...state,
        scheduledRunsById: {
          ...state.scheduledRunsById,
          [action.scheduleId]: {
            ...schedule,
            active,
            nextRunAt: nextAt.toISOString(),
            spawnedRunIds: action.spawnedRunId
              ? [...(schedule.spawnedRunIds ?? []), action.spawnedRunId]
              : schedule.spawnedRunIds ?? [],
          },
        },
      }
      break
    }
    case 'SAVE_FILTER': {
      next = {
        ...state,
        savedFiltersById: { ...(state.savedFiltersById ?? {}), [action.filter.id]: action.filter },
      }
      break
    }
    case 'RENAME_SAVED_FILTER': {
      const existing = state.savedFiltersById?.[action.filterId]
      if (!existing) return state
      next = {
        ...state,
        savedFiltersById: {
          ...state.savedFiltersById,
          [action.filterId]: { ...existing, name: action.name.trim() || existing.name },
        },
      }
      break
    }
    case 'DELETE_SAVED_FILTER': {
      const { [action.filterId]: _removedFilter, ...restFilters } = state.savedFiltersById ?? {}
      next = { ...state, savedFiltersById: restFilters }
      break
    }
    case 'RECORD_EXPORT': {
      next = {
        ...state,
        exportsById: { ...(state.exportsById ?? {}), [action.artifact.id]: action.artifact },
      }
      break
    }
    case 'DELETE_EXPORT': {
      const { [action.exportId]: _removedExport, ...restExports } = state.exportsById ?? {}
      next = { ...state, exportsById: restExports }
      break
    }
    case 'SAVE_REPORT': {
      next = {
        ...state,
        savedReportsById: { ...(state.savedReportsById ?? {}), [action.report.id]: action.report },
      }
      break
    }
    case 'UPDATE_SAVED_REPORT': {
      const existing = state.savedReportsById?.[action.reportId]
      if (!existing) return state
      next = {
        ...state,
        savedReportsById: { ...state.savedReportsById, [action.reportId]: mergeSavedReport(existing, action.patch) },
      }
      break
    }
    case 'DELETE_SAVED_REPORT': {
      const { [action.reportId]: _removedReport, ...restReports } = state.savedReportsById ?? {}
      next = { ...state, savedReportsById: restReports }
      break
    }
    case 'CREATE_REQUIREMENT': {
      next = {
        ...state,
        requirementsById: { ...(state.requirementsById ?? {}), [action.requirement.id]: action.requirement },
        nextRequirementNumByProject: {
          ...(state.nextRequirementNumByProject ?? {}),
          [action.requirement.projectId]:
            (state.nextRequirementNumByProject[action.requirement.projectId] ?? 1) + 1,
        },
      }
      break
    }
    case 'UPDATE_REQUIREMENT': {
      const prev = state.requirementsById?.[action.requirementId]
      if (!prev) return state
      next = {
        ...state,
        requirementsById: {
          ...(state.requirementsById ?? {}),
          [action.requirementId]: { ...prev, ...action.patch },
        },
      }
      break
    }
    case 'RECONCILE_REQUIREMENT': {
      // Swap an optimistic requirement's temp id/key (Phase D) for the server's
      // real ULID + REQ-<n> ref once its POST resolves, remapping any
      // case.requirementIds that already reference the temp id.
      const { tempId, requirement } = action
      const { [tempId]: _dropped, ...restReqs } = state.requirementsById ?? {}
      next = {
        ...state,
        requirementsById: { ...restReqs, [requirement.id]: requirement },
        cases: state.cases.map((c) => {
          const links = c.requirementIds ?? []
          if (!links.includes(tempId)) return c
          const remapped = links.map((id) => (id === tempId ? requirement.id : id))
          return { ...c, requirementIds: Array.from(new Set(remapped)) }
        }),
      }
      break
    }
    case 'LINK_REQUIREMENT_TO_CASE': {
      next = {
        ...state,
        cases: state.cases.map((c) => {
          if (c.id !== action.caseId) return c
          const existing = c.requirementIds ?? []
          if (existing.includes(action.requirementId)) return c
          return { ...c, requirementIds: [...existing, action.requirementId], updatedAt: new Date().toISOString() }
        }),
      }
      break
    }
    case 'UNLINK_REQUIREMENT_FROM_CASE': {
      next = {
        ...state,
        cases: state.cases.map((c) => {
          if (c.id !== action.caseId) return c
          const existing = c.requirementIds ?? []
          if (!existing.includes(action.requirementId)) return c
          return {
            ...c,
            requirementIds: existing.filter((id) => id !== action.requirementId),
            updatedAt: new Date().toISOString(),
          }
        }),
      }
      break
    }
    case 'LINK_DEFECT_TO_CASE': {
      next = {
        ...state,
        cases: state.cases.map((c) => {
          if (c.id !== action.caseId) return c
          const existing = c.defectIds ?? []
          if (existing.includes(action.defectId)) return c
          return { ...c, defectIds: [...existing, action.defectId], updatedAt: new Date().toISOString() }
        }),
        defectsById: Object.fromEntries(
          Object.entries(state.defectsById ?? {}).map(([id, defect]) => {
            if (id !== action.defectId) return [id, defect]
            const existing = defect.caseIds ?? []
            if (existing.includes(action.caseId)) return [id, defect]
            return [id, { ...defect, caseIds: [...existing, action.caseId] }]
          }),
        ),
      }
      break
    }
    case 'UNLINK_DEFECT_FROM_CASE': {
      next = {
        ...state,
        cases: state.cases.map((c) => {
          if (c.id !== action.caseId) return c
          const existing = c.defectIds ?? []
          if (!existing.includes(action.defectId)) return c
          return {
            ...c,
            defectIds: existing.filter((id) => id !== action.defectId),
            updatedAt: new Date().toISOString(),
          }
        }),
        defectsById: Object.fromEntries(
          Object.entries(state.defectsById ?? {}).map(([id, defect]) => {
            if (id !== action.defectId) return [id, defect]
            const existing = defect.caseIds ?? []
            if (!existing.includes(action.caseId)) return [id, defect]
            return [id, { ...defect, caseIds: existing.filter((cid) => cid !== action.caseId) }]
          }),
        ),
      }
      break
    }
    case 'CREATE_DEFECT': {
      next = {
        ...state,
        defectsById: { ...(state.defectsById ?? {}), [action.defect.id]: action.defect },
        nextDefectNumByProject: {
          ...(state.nextDefectNumByProject ?? {}),
          [action.defect.projectId]: (state.nextDefectNumByProject[action.defect.projectId] ?? 1) + 1,
        },
      }
      break
    }
    case 'UPDATE_DEFECT': {
      const prev = state.defectsById?.[action.defectId]
      if (!prev) return state
      next = {
        ...state,
        defectsById: {
          ...(state.defectsById ?? {}),
          [action.defectId]: { ...prev, ...action.patch },
        },
      }
      break
    }
    case 'CREATE_DEFECT_AND_LINK': {
      if (!runIsMutable(state, action.runId)) return state
      const runs = state.runs.map((r) => {
        if (r.id !== action.runId) return r
        const prev = r.executions[action.caseId] ?? { status: 'Not run' as ExecStatus, stepResults: {} }
        const defects = prev.defects ?? []
        const defectIds = defects.includes(action.defect.id) ? defects : [...defects, action.defect.id]
        return {
          ...r,
          executions: {
            ...r.executions,
            [action.caseId]: { ...prev, defects: defectIds },
          },
        }
      })
      next = {
        ...state,
        runs,
        defectsById: { ...(state.defectsById ?? {}), [action.defect.id]: action.defect },
        nextDefectNumByProject: {
          ...(state.nextDefectNumByProject ?? {}),
          [action.defect.projectId]: (state.nextDefectNumByProject[action.defect.projectId] ?? 1) + 1,
        },
      }
      break
    }
    case 'RECONCILE_DEFECT': {
      // Swap an optimistic defect's temp id/key (Phase E) for the server's real
      // ULID + DEF-<n> ref once its POST resolves, remapping any run
      // execution.defects that already reference the temp id. Mirrors
      // RECONCILE_REQUIREMENT. Screens that select by entity id should keep
      // working across the swap (temp id → real ULID) via the remapped map.
      const { tempId, defect } = action
      const { [tempId]: _dropped, ...restDefects } = state.defectsById ?? {}
      next = {
        ...state,
        defectsById: { ...restDefects, [defect.id]: defect },
        runs: state.runs.map((r) => {
          let changed = false
          const executions = Object.fromEntries(
            Object.entries(r.executions).map(([caseId, ex]) => {
              const defects = ex.defects
              if (!defects || !defects.includes(tempId)) return [caseId, ex]
              changed = true
              const remapped = defects.map((d) => (d === tempId ? defect.id : d))
              return [caseId, { ...ex, defects: Array.from(new Set(remapped)) }]
            }),
          )
          return changed ? { ...r, executions } : r
        }),
      }
      break
    }
    case 'LINK_DEFECT_TO_EXECUTION': {
      if (!runIsMutable(state, action.runId)) return state
      const defect = state.defectsById?.[action.defectId]
      if (!defect) return state
      const runs = state.runs.map((r) => {
        if (r.id !== action.runId) return r
        const prev = r.executions[action.caseId] ?? { status: 'Not run' as ExecStatus, stepResults: {} }
        const defects = prev.defects ?? []
        if (defects.includes(action.defectId)) return r
        return {
          ...r,
          executions: {
            ...r.executions,
            [action.caseId]: { ...prev, defects: [...defects, action.defectId] },
          },
        }
      })
      next = { ...state, runs }
      break
    }
    case 'UNLINK_DEFECT_FROM_EXECUTION': {
      // BUG-395: undoes a refused LINK_DEFECT_TO_EXECUTION; no runIsMutable gate, and never creates an execution entry.
      if (!executionDefectLinked(state, action.runId, action.caseId, action.defectId)) return state
      const runs = state.runs.map((r) => {
        if (r.id !== action.runId) return r
        const prev = r.executions[action.caseId]
        return {
          ...r,
          executions: {
            ...r.executions,
            [action.caseId]: { ...prev, defects: (prev.defects ?? []).filter((id) => id !== action.defectId) },
          },
        }
      })
      next = { ...state, runs }
      break
    }
    case 'ADD_RUN': {
      // Insert a server-created run (spawn-from-plan / duplicate) and make it
      // the project's current run — wait-for-server world's CREATE_RUN.
      next = {
        ...state,
        runs: [...state.runs, action.run],
        currentRunIdByProject: {
          ...state.currentRunIdByProject,
          [action.run.projectId]: action.run.id,
        },
      }
      break
    }
    case 'SYNC_REAL_RUN': {
      next = {
        ...state,
        runs: state.runs.map((r) => (r.id === action.run.id ? action.run : r)),
      }
      break
    }
    case 'SYNC_REAL_CASES_AND_FOLDERS': {
      const { projectId } = action
      const localCasesById = new Map(
        state.cases.filter((c) => c.projectId === projectId).map((c) => [c.id, c]),
      )
      const mergedCases = action.cases.map((serverCase) =>
        mergeLocalOnlyCaseFields(serverCase, localCasesById.get(serverCase.id)),
      )
      const pendingFolders = state.folders.filter(
        (f) => f.projectId === projectId && !isRealId(f.id),
      )
      next = {
        ...state,
        cases: mergeCasesById(state.cases, mergedCases),
        folders: [
          ...state.folders.filter((f) => f.projectId !== projectId),
          ...action.folders,
          ...pendingFolders,
        ],
      }
      break
    }
    case 'MERGE_REAL_CASES_PAGE': {
      const casesById = new Map(state.cases.map((c) => [c.id, c]))
      for (const serverCase of action.cases) {
        casesById.set(
          serverCase.id,
          mergeLocalOnlyCaseFields(serverCase, casesById.get(serverCase.id)),
        )
      }
      next = {
        ...state,
        cases: [...casesById.values()],
      }
      break
    }
    case 'SYNC_REAL_PROJECT_DATA': {
      // Each wave only supplies the domains it fetched. All six synced list
      // domains id-merge (PERF-3a page-cache): upsert the fetched ids, leave
      // other cached rows. Folders have no paging — the merge is whatever
      // fetchRealFolders returned. Optimistic temp entities stay because we
      // never strip them out of the existing collections.
      const { projectId } = action
      const localCasesById = new Map(
        state.cases.filter((c) => c.projectId === projectId).map((c) => [c.id, c]),
      )
      const mergedCases = (action.cases ?? []).map((serverCase) =>
        mergeLocalOnlyCaseFields(serverCase, localCasesById.get(serverCase.id)),
      )
      const pendingFolders = state.folders.filter(
        (f) => f.projectId === projectId && !isRealId(f.id),
      )
      const localProjectPlans = Object.values(state.plansById).filter(
        (p) => p.projectId === projectId,
      )
      const localPlanById = new Map(localProjectPlans.map((p) => [p.id, p]))
      const mergedPlans = (action.plans ?? []).map((serverPlan) =>
        mergeLocalOnlyPlanFields(serverPlan, localPlanById.get(serverPlan.id)),
      )
      const pendingPlans = localProjectPlans.filter((p) => !isRealId(p.id))
      const localProjectRuns = state.runs.filter((r) => r.projectId === projectId)
      const localRunById = new Map(localProjectRuns.map((r) => [r.id, r]))
      const mergedRuns = (action.runs ?? []).map((serverRun) =>
        mergeLocalOnlyRunFields(serverRun, localRunById.get(serverRun.id)),
      )
      // Requirements (Phase D): server data replaces this project's
      // requirements wholesale, keeping only optimistic creates whose POST
      // hasn't reconciled yet (still carrying temp non-ULID ids).
      const pendingRequirements = Object.values(state.requirementsById ?? {}).filter(
        (r) => r.projectId === projectId && !isRealId(r.id),
      )
      // Defects (Phase E): same shape as requirements — server data replaces
      // this project's defects wholesale, keeping only optimistic creates whose
      // POST hasn't reconciled yet (still carrying temp non-ULID ids).
      const pendingDefects = Object.values(state.defectsById ?? {}).filter(
        (d) => d.projectId === projectId && !isRealId(d.id),
      )
      // Page-merge must not clear currentRunId just because this page didn't
      // include it — the selected run may live on a later cursor page.
      const currentRunIdByProject = state.currentRunIdByProject
      next = {
        ...state,
        ...(action.cases
          ? {
              cases: mergeCasesById(state.cases, mergedCases),
            }
          : {}),
        ...(action.folders
          ? {
              folders: mergeFoldersById(state.folders, [...action.folders, ...pendingFolders]),
            }
          : {}),
        ...(action.plans
          ? {
              plansById: mergeRecordsById(state.plansById, [...mergedPlans, ...pendingPlans]),
            }
          : {}),
        ...(action.runs
          ? {
              runs: mergeRunsById(state.runs, mergedRuns),
            }
          : {}),
        ...(action.requirements
          ? {
              requirementsById: mergeRecordsById(state.requirementsById ?? {}, [
                ...action.requirements,
                ...pendingRequirements,
              ]),
            }
          : {}),
        ...(action.defects
          ? {
              defectsById: mergeRecordsById(state.defectsById ?? {}, [
                ...action.defects,
                ...pendingDefects,
              ]),
            }
          : {}),
        currentRunIdByProject,
        ...(action.caseVersionsById
          ? {
              caseVersionsById: {
                ...Object.fromEntries(
                  Object.entries(state.caseVersionsById ?? {}).filter(
                    ([caseId]) =>
                      !state.cases.some((c) => c.id === caseId && c.projectId === projectId),
                  ),
                ),
                ...action.caseVersionsById,
              },
            }
          : {}),
        ...(action.scheduledRuns
          ? {
              scheduledRunsById: {
                ...Object.fromEntries(
                  Object.entries(state.scheduledRunsById ?? {}).filter(
                    ([, s]) => s.projectId !== projectId,
                  ),
                ),
                ...Object.fromEntries(action.scheduledRuns.map((s) => [s.id, s])),
              },
            }
          : {}),
        ...(action.savedFilters
          ? {
              savedFiltersById: {
                ...Object.fromEntries(
                  Object.entries(state.savedFiltersById ?? {}).filter(
                    ([, f]) => f.projectId !== projectId,
                  ),
                ),
                ...Object.fromEntries(action.savedFilters.map((f) => [f.id, f])),
              },
            }
          : {}),
        // N-WI-9: the server's list (own plus shared) replaces this project's saved reports.
        ...(action.savedReports
          ? {
              savedReportsById: {
                ...Object.fromEntries(
                  Object.entries(state.savedReportsById ?? {}).filter(
                    ([, r]) => r.projectId !== projectId,
                  ),
                ),
                ...Object.fromEntries(action.savedReports.map((r) => [r.id, r])),
              },
            }
          : {}),
        ...(action.dashboardLayout && action.dashboardActorUserId
          ? {
              dashboardLayoutByActor: {
                ...(state.dashboardLayoutByActor ?? {}),
                [`${action.dashboardActorUserId}::${action.projectId}`]: action.dashboardLayout,
              },
            }
          : {}),
      }
      break
    }
    case 'RECONCILE_ADMIN_USER': {
      // An admin invite's POST resolved — adopt the server's real user id
      // (matched by email, since admin/inviteUser generates its temp id
      // inside the admin reducer where the callback can't see it).
      const email = action.email.trim().toLowerCase()
      const target = state.adminSettings.users.find(
        (u) => u.email.trim().toLowerCase() === email,
      )
      if (!target || isRealId(target.id)) return state
      let currentActorUserId = state.currentActorUserId
      if (currentActorUserId === target.id) currentActorUserId = action.user.id
      next = {
        ...state,
        currentActorUserId,
        adminSettings: {
          ...state.adminSettings,
          users: state.adminSettings.users.map((u) =>
            u.id === target.id ? { ...u, id: action.user.id, email: action.user.email } : u,
          ),
        },
      }
      break
    }
    default:
      return state
  }
  return next
}

/** WI-212, WI-213: a dialog that shows a refused write itself passes `onError` instead of getting a toast. */
export interface SavedReportWriteOptions {
  onError?: (message: string) => void
}

interface FreshContextValue {
  state: DemoState
  dispatch: React.Dispatch<FreshAction>
  /** Whether the real-project fetch has resolved at least once (success or failure). See ProjectRouteSync.tsx. */
  realProjectsLoaded: boolean
  /** Re-read `GET /api/projects` (WI-102: after an archive or restore); a project no longer returned leaves the list. */
  refreshProjects: () => Promise<void>
  /** Dismissible toast (shared with write-failure notices). */
  notifyError: (message: string) => void
  /** WI-146: the same toast as a neutral notice (the Test Cases export's "Exporting N test cases."). */
  notifyInfo: (message: string) => void
  /** True until the active real project's first full data sync has settled. */
  activeProjectDataLoading: boolean
  activeProject: Project
  projects: Project[]
  activeFolders: Folder[]
  activeCases: Case[]
  activeRuns: DemoRun[]
  activePlans: TestPlan[]
  archivedPlans: TestPlan[]
  currentRun: DemoRun | undefined
  getActiveProject: () => Project | undefined
  listProjects: () => Project[]
  listActiveProjectFolders: () => Folder[]
  listActiveProjectTestCases: () => Case[]
  listActiveProjectRuns: () => DemoRun[]
  getProjectByKey: (key: string) => Project | undefined
  isProjectKeyUnique: (key: string, excludeProjectId?: string) => boolean
  adminSettings: DemoState['adminSettings']
  currentActor: DemoState['adminSettings']['users'][number]
  saveAdminProfile: (payload: Partial<DemoState['adminSettings']['profile']>) => void
  saveAdminAccount: (payload: Partial<DemoState['adminSettings']['account']>) => void
  toggleAdmin2FA: (method: string) => void
  saveAdminOrganization: (payload: Partial<DemoState['adminSettings']['organization']>) => void
  inviteAdminUser: (payload: InviteUserPayload) => Promise<{ temporaryPassword: string | null; inviteEmail: 'queued' | 'suppressed' | 'not_sent' } | null>
  setAdminUserPassword: (userId: string, password?: string) => Promise<string>
  updateAdminUser: (edit: AdminUserEdit) => Promise<AdminUserEditResult>
  disableAdminUser: (id: string) => Promise<void>
  /** Close-out Area M: permanent removal (real DELETE for server users). */
  removeAdminUser: (id: string) => void | Promise<void>
  reassignAdminUserHoldings: (fromUserId: string, toUserId: string) => Promise<ReassignmentResult>
  reactivateAdminUser: (id: string) => Promise<void>
  updateAdminUserRole: (id: string, role: DemoState['adminSettings']['users'][number]['role']) => void
  /** Each resolves true on success; a failure shows the toast and resolves false (WI-25). */
  createAdminRole: (payload: { name: string; description: string; isProjectLevel: boolean; permissions: RolePermissions }) => Promise<boolean>
  updateAdminRole: (payload: { id: string; name: string; description: string; isProjectLevel: boolean; permissions: RolePermissions; isBuiltIn?: boolean }) => Promise<boolean>
  deleteAdminRole: (id: string) => Promise<boolean>
  addAdminCustomField: (payload: Omit<DemoState['adminSettings']['customFields'][number], 'id'>) => Promise<void>
  updateAdminCustomField: (
    field: DemoState['adminSettings']['customFields'][number],
    extra?: { confirmClearValues?: boolean },
  ) => Promise<void>
  deleteAdminCustomField: (id: string) => Promise<void>
  updateProject: (
    projectId: string,
    patch: Partial<Pick<Project, 'name' | 'key' | 'description'>>,
  ) => void | Promise<void>
  updateActiveCustomFields: (projectId: string, activeCustomFieldIds: string[]) => Promise<void>
  refreshProjectActiveCustomFields: (projectId: string) => Promise<string[] | null>
  /** Resolves once the server ACKs (or rejects on failure) — BUG-05/S2-02: callers should only show a "Saved" indicator after this resolves, not optimistically. */
  updateProjectSettings: (projectId: string, projectSettings: ProjectSettings) => Promise<void>
  deleteProject: (projectId: string) => void
  setActiveProject: (projectId: string) => void
  getCase: (caseId: string) => Case | undefined
  refreshActiveProjectCasesAndFolders: () => Promise<void>
  folderCaseCounts: Map<string, number>
  folderCountProjectId: string | null
  projectCaseCount: number
  refreshFolderCounts: () => Promise<void>
  casesMutationEpoch: number
  loadCasesPage: (opts: {
    limit: number
    offset: number
    folderId?: string | null
    includeArchived?: boolean
    conditions?: string
    keyword?: string
    statusChip?: string
    missingRequiredFields?: boolean
    sortBy?: 'title' | 'priority' | 'updatedAt'
    sortDir?: 'asc' | 'desc'
  }) => Promise<{ cases: Case[]; hasMore: boolean; total?: number }>
  loadRunsPage: (opts: {
    limit: number
    before?: string
    /** WI-49: with `before`, the strict (createdAt, id) cursor. */
    beforeId?: string
  }) => Promise<{ runs: DemoRun[]; hasMore: boolean; nextBefore?: string; nextBeforeId?: string }>
  loadPlansPage: (opts: {
    limit: number
    offset: number
    archived?: boolean
  }) => Promise<{ plans: TestPlan[]; hasMore: boolean }>
  /** WI-21: a plan link's lookup: one request by key, active or archived; null when not found. */
  loadPlanByKey: (planKey: string) => Promise<TestPlan | null>
  loadRequirementsPage: (opts: {
    limit: number
    offset: number
  }) => Promise<{ requirements: Requirement[]; hasMore: boolean }>
  loadDefectsPage: (opts: {
    limit: number
    offset: number
  }) => Promise<{ defects: Defect[]; hasMore: boolean }>
  ensureCasesLoaded: (caseIds: string[]) => Promise<void>
  /**
   * BUG-370: fetch the linked requirements (or defects) not yet in the store, 100 ids a request, and merge them
   * in without touching the list screens' page caches or persisted state. An id already asked for in this
   * project isn't asked again until the project changes or `retry` is set. `failed` when any of `ids` is still
   * missing because a lookup failed.
   */
  ensureRequirementsLoaded: (ids: string[], opts?: { retry?: boolean }) => Promise<{ failed: boolean }>
  ensureDefectsLoaded: (ids: string[], opts?: { retry?: boolean }) => Promise<{ failed: boolean }>
  lastCreatedCase: {
    projectId: string
    caseId: string
    folderId: string | null
    creationSource?: 'quick_create' | 'duplicate' | 'copy'
  } | null
  ensureRunByKey: (runKey: string) => Promise<DemoRun | null>
  addCase: (
    data: Omit<Case, 'id' | 'updatedAt' | 'createdAt' | 'projectId'>,
    options?: { creationSource?: 'quick_create' | 'duplicate' | 'copy' },
  ) => Promise<string | null>
  updateCase: (caseId: string, patch: Partial<Case>) => Promise<boolean>
  replaceCase: (caseData: Case) => Promise<boolean>
  /** Close-out Area D (move/copy slice): active-project move/copy of cases. */
  moveCases: (
    caseIds: string[],
    folderId: string | null,
    targetProjectId?: string,
    scope?: CaseBulkScope,
    onJobProgress?: (job: BulkJobView) => void,
    /** SN-17: the destination as the toast names it, e.g. "Web App › Smoke". */
    targetLabel?: string,
  ) => Promise<boolean>
  /**
   * BUG-165/166: Clone and Copy through one server copy (page or scope). Clone puts each copy
   * in its case's folder with "(copy)" added; Copy puts them in `folderId` (null = Unfiled).
   */
  copyCasesServer: (
    input: {
      caseIds: string[]
      scope?: CaseBulkScope
      preset: 'clone' | 'copy'
      folderId?: string | null
      folderLabel?: string
      keepTags?: boolean
      keepRequirements?: boolean
      /** SN-17: Copy into another project (the server applies its rules; keepTags/keepRequirements don't apply). */
      targetProjectId?: string
    },
    onJobProgress?: (job: BulkJobView) => void,
  ) => Promise<boolean>
  /** Close-out Area D-bulk (task 07): manual ordering (local) + bulk actions. */
  reorderCases: (caseIds: string[], targetFolderId: string | null, beforeCaseId?: string) => void
  /** Bulk actions resolve true once the server confirms, false on failure (the selection stays). */
  /** WI-48: the member's user id goes to the server; the name is for the local cache and messages. */
  assignCases: (
    caseIds: string[],
    assignee: { userId: string; displayName: string },
    scope?: CaseBulkScope,
    onJobProgress?: (job: BulkJobView) => void,
  ) => Promise<boolean>
  /** WI-136: bulk edit of priority, type, tags or a custom field (`set_fields`); pages refetch after it. */
  setCaseFields: (
    caseIds: string[],
    set: BulkCasesSet,
    scope?: CaseBulkScope,
    onJobProgress?: (job: BulkJobView) => void,
  ) => Promise<boolean>
  archiveCases: (
    caseIds: string[],
    scope?: CaseBulkScope,
    onJobProgress?: (job: BulkJobView) => void,
  ) => Promise<boolean>
  unarchiveCases: (
    caseIds: string[],
    scope?: CaseBulkActionScope,
    onJobProgress?: (job: BulkJobView) => void,
  ) => Promise<boolean>
  /** Close-out Area L (task 07): per-case edit history (local) + restore. */
  getCaseVersions: (caseId: string) => CaseVersion[]
  ensureCaseVersions: (caseId: string) => Promise<void>
  restoreCaseVersion: (caseId: string, versionId: string) => void
  /** VF-18 — restore a recycled case (not the older Unarchive path). */
  restoreCase: (caseId: string) => Promise<boolean>
  restoreFolder: (folderId: string) => Promise<boolean>
  restorePlan: (planId: string) => Promise<boolean>
  purgeCaseNow: (caseId: string) => Promise<boolean>
  purgeFolderNow: (folderId: string) => Promise<boolean>
  purgePlanNow: (planId: string) => Promise<boolean>
  purgeRunNow: (runId: string) => Promise<boolean>
  /** `namesById` labels failures in the toast (the case bin's rows are paged, not in recycleBinRows). */
  restoreRecycleBinItems: (
    entityType: RecycleBinListItem['entityType'],
    entityIds: string[],
    namesById?: Record<string, string>,
  ) => Promise<{ succeeded: string[]; failed: RecycleBinBulkItemFailure[] }>
  purgeRecycleBinItems: (
    entityType: RecycleBinListItem['entityType'],
    entityIds: string[],
    namesById?: Record<string, string>,
  ) => Promise<{ succeeded: string[]; failed: RecycleBinBulkItemFailure[] }>
  /** WI-21: restore from the case recycle bin in one chunked server action (ids or the whole bin). */
  restoreRecycledCases: (
    caseIds: string[],
    scope?: { recycleBin: true },
    onJobProgress?: (job: BulkJobView) => void,
  ) => Promise<boolean>
  recycleBinRows: RecycleBinListItem[]
  fetchRecycleBin: (projectId: string) => Promise<void>
  deleteCase: (caseId: string) => void
  /** BUG-166: bulk Delete (page or scope) in one server call; cases with run results are kept. */
  recycleCases: (
    caseIds: string[],
    scope?: CaseBulkScope,
    onJobProgress?: (job: BulkJobView) => void,
  ) => Promise<boolean>
  /**
   * BUG-187: `target` is the row's own run and run case; without it the current run and the
   * run-case map are used. Returns false when nothing was recorded (run not writable, or a real
   * run case with no server id, which toasts); the screen then leaves its row as it was.
   */
  updateExecution: (
    caseId: string,
    patch: Partial<CaseExecution>,
    target?: { runId: string; testRunCaseId: string },
  ) => boolean
  addStepComment: (caseId: string, stepId: string, body: string, author?: string) => void
  addGeneralComment: (caseId: string, body: string, author?: string) => void
  /** Resolves to whether the server accepted the change (BUG-275); false when there is no current run. */
  sealRun: () => Promise<boolean>
  unsealRun: () => Promise<boolean>
  setCurrentRun: (runId: string) => void
  createRun: (input: {
    name: string
    description?: string
    caseIds?: string[]
    folderId?: string | null
  }) => Promise<{ runKey: string } | null>
  duplicateRun: (runId: string) => Promise<{ runKey: string } | null>
  archiveRun: (runId: string) => Promise<boolean>
  /** Close-out Area I: restore an archived run (server status back to sealed). */
  unarchiveRun: (runId: string) => Promise<boolean>
  /** Close-out Area C: re-run via the real ad-hoc run-creation API. */
  /** large-project-pickers task-05: the server builds the re-run from the source run's members. */
  createRerun: (input: {
    sourceRunId: string
    projectId: string
    name: string
    description?: string | null
    rerun: Omit<RerunBody, 'sourceRunId' | 'keepAssignees'>
    assignMode: 'keep' | 'reassign'
    reassignTo?: string
  }) => Promise<{ runKey: string } | null>
  deleteRun: (runId: string) => void
  editRun: (runId: string, patch: Partial<Pick<DemoRun, 'name' | 'description' | 'due' | 'planName'>>) => void
  /** RUNS-14: resolves once the server ACKs a real run, or immediately for a local/demo run.
   *  Returns true when at least one case was added; false on no-op or failure. */
  addCasesToRun: (
    runId: string,
    caseIds: string[],
    scope?: CaseBulkScope,
    onJobProgress?: (job: BulkJobView) => void,
    /** WI-12: when set, a result toast names the run: "Added N cases to <label> (M already in the run)". */
    resultLabel?: string,
    /** large-project-pickers task-02: the case picker's selection, instead of ids or a scope. */
    selection?: CaseSelectionBody,
  ) => Promise<AddCasesToRunCounts | null>
  /** Screenshot evidence (Task 9 extension): step's server-side step-snapshot id, or undefined if unavailable. */
  getStepSnapshotId: (runId: string, caseId: string, stepId: string) => string | undefined
  /** RUN-02: merge a slim membership page into the execution write-id bridge. */
  registerRunMembershipPage: (runId: string, memberships: RealRunMembershipListItem[]) => void
  /** RUN-02: merge one active membership's case/step ids into the write-id bridge. */
  registerRunMembershipDetail: (runId: string, membership: RealRunMembershipDetail) => void
  /** Run-level assignment (Task 9 extension) — real runs only; no-ops for local/demo runs. */
  setRunAssignees: (runId: string, assigneeIds: string[]) => Promise<void>
  /**
   * Per-case run assignee (BUG-29 + bulk). `assignee` is the display name for
   * optimistic UI (empty string unassigns). Pass `userId` when known (bulk
   * member picker); otherwise the name is mapped via the seed-user table.
   * Persists via PATCH …/cases/bulk for real runs. `onSent` runs once, synchronously, when the
   * write is committed to (never on a refusal), so a caller can patch its own row then (BUG-244).
   */
  assignRunCases: (
    caseIds: string[],
    assignee: string,
    options?: { userId?: string | null; onSent?: () => void },
  ) => Promise<void>
  addPlan: (title: string, description?: string) => Promise<{ planKey: string; planId: string } | null>
  updatePlan: (planId: string, patch: Partial<Pick<TestPlan, 'title' | 'description' | 'queries'>>) => void
  deletePlan: (planId: string) => void
  archivePlan: (planId: string) => void
  unarchivePlan: (planId: string) => void
  duplicatePlan: (planId: string) => Promise<{ planKey: string; planId: string } | null>
  /** BUG-301: load a pending plan's case ids once (real projects); resolves the ids, or null when not loaded. */
  ensurePlanCaseIds: (planId: string) => Promise<string[] | null>
  spawnRunFromPlan: (planId: string, name: string, description?: string) => Promise<{ runKey: string } | null>
  addFolder: (name: string, parentId?: string | null) => Promise<string | null>
  updateFolder: (folderId: string, patch: { name?: string; parentId?: string | null }) => Promise<boolean>
  /**
   * Recycle a folder and its subtree. `cases: 'delete'` (WI-163) sends its cases to the case recycle bin too (a
   * 1,000+ delete runs as a job; `onJobProgress` sees it); the default keeps them, in No folder.
   */
  deleteFolder: (
    folderId: string,
    options?: { cases?: 'keep' | 'delete'; onJobProgress?: (job: BulkJobView) => void },
  ) => Promise<boolean>
  copyFolder: (folderId: string, targetParentId: string | null) => Promise<string | null>
  /**
   * SN-17: copy a folder with its subfolders and cases (any project, on the server), or move it
   * to another project. Resolves the copied or moved top folder's id, or null when it failed.
   */
  transferFolder: (
    folderId: string,
    input: { mode: 'copy' | 'move'; targetProjectId: string; targetParentId: string | null; targetLabel?: string },
    onJobProgress?: (job: BulkJobView) => void,
  ) => Promise<string | null>
  isRunSealed: boolean
  activeRequirements: Requirement[]
  activeDefects: Defect[]
  updateRequirement: (requirementId: string, patch: Partial<Pick<Requirement, 'title' | 'description' | 'status'>>) => void
  linkRequirementToCase: (caseId: string, requirementId: string) => Promise<boolean>
  unlinkRequirementFromCase: (caseId: string, requirementId: string) => Promise<boolean>
  linkDefectToCase: (caseId: string, defectId: string) => Promise<boolean>
  unlinkDefectFromCase: (caseId: string, defectId: string) => void
  ingestRequirement: (requirement: Requirement) => void
  ingestDefect: (defect: Defect) => void
  updateDefect: (defectId: string, patch: Partial<Pick<Defect, 'title' | 'description' | 'status' | 'severity' | 'externalKey' | 'externalUrl'>>) => void
  /**
   * BUG-302: `opts.testRunCaseId` (a run case the server named, e.g. Defects' Link execution) skips the loaded-run
   * lookup, so a run the browser hasn't loaded links too; `opts.onLinked` runs after the server link succeeds.
   */
  linkDefectToExecution: (
    runId: string,
    caseId: string,
    defectId: string,
    opts?: { testRunCaseId?: string; onLinked?: () => void },
  ) => void
  /** Local-only: record a server-linked defect on an execution (no API). */
  registerDefectOnExecution: (runId: string, caseId: string, defectId: string) => void
  /** Local-only: attach an external defect ref (e.g. Jira key) to an execution chip list. */
  attachExternalDefectRefToExecution: (runId: string, caseId: string, defectRef: string) => void
  getDefect: (defectId: string) => Defect | undefined
  getRequirement: (requirementId: string) => Requirement | undefined
  activeSavedReports: SavedReport[]
  /**
   * Resolves with the new report's id, or null when the server refused it (the error is already shown: as a toast,
   * or through `opts.onError` when given, for a dialog that shows it itself).
   */
  saveReport: (
    input: Omit<SavedReport, 'id' | 'projectId' | 'createdAt' | 'isMine' | 'canEdit' | 'createdByName'>,
    opts?: SavedReportWriteOptions,
  ) => Promise<{ reportId: string } | null>
  /** Each resolves true once the server (or, on the demo project, the browser) has applied it. */
  renameSavedReport: (reportId: string, name: string) => Promise<boolean>
  setSavedReportShared: (reportId: string, isShared: boolean) => Promise<boolean>
  /**
   * WI-212: change any of a saved report's name, description, scope, range, Compare and sharing (the Edit report
   * dialog). Resolves with the saved row, or null when it was refused (the error is already shown). The row may no
   * longer be visible to the actor (neither theirs nor shared): it is then dropped from the list (N-BUG-27).
   */
  editSavedReport: (
    reportId: string,
    patch: SavedReportPatch,
    opts?: SavedReportWriteOptions,
  ) => Promise<SavedReport | null>
  deleteSavedReport: (reportId: string) => Promise<boolean>
  activeExports: ExportArtifact[]
  recordExport: (artifact: ExportArtifact) => void
  deleteExport: (exportId: string) => void
  /** Dashboard layout for the current demo actor (Area J). */
  dashboardLayout: DashboardLayout | undefined
  setDashboardLayout: (layout: DashboardLayout) => void
  /** True while a real-project dashboard layout upsert is in flight (S2-02). */
  dashboardLayoutSaving: boolean
  /** Close-out Area F: scheduled runs (simulated client-side firing). */
  activeScheduledRuns: ScheduledRun[]
  addScheduledRun: (input: Omit<ScheduledRun, 'id' | 'projectId' | 'createdAt' | 'spawnedRunIds'>) => void
  updateScheduledRun: (scheduleId: string, patch: Partial<Pick<ScheduledRun, 'name' | 'cadence' | 'nextRunAt' | 'defaultAssigneeId' | 'active'>>) => void
  deleteScheduledRun: (scheduleId: string) => void
  /** Simulated firing — spawns due runs via the real run-spawn API; returns how many were due. */
  checkDueScheduledRuns: () => Promise<{ dueCount: number }>
  /** Close-out Area K: saved filters (localStorage at prototype fidelity). */
  listSavedFilters: (surface: SavedFilterSurface) => SavedFilter[]
  saveFilter: (input: Omit<SavedFilter, 'id' | 'projectId' | 'createdAt'>) => void
  renameSavedFilter: (filterId: string, name: string) => void
  deleteSavedFilter: (filterId: string) => void
}

const FreshContext = createContext<FreshContextValue | null>(null)


/** BUG-370: one kind's linked-row lookups in the active project: asked, failed, and the request each id waits on. */
type LinkLookupBook = { asked: Set<string>; failed: Set<string>; inFlight: Map<string, Promise<void>> }

function newLinkLookupBook(): LinkLookupBook {
  return { asked: new Set(), failed: new Set(), inFlight: new Map() }
}

export function FreshProvider({
  children,
  allowNoProjects = false,
}: {
  children: ReactNode
  /**
   * BUG-232 (Riley, 2026-10-15, option A): render the children for a user on no project instead of
   * the "No projects yet" gate. Set only by app/account/layout.tsx, so My Profile and My Account
   * work for everyone; every other layout keeps the gate exactly as before.
   */
  allowNoProjects?: boolean
}) {
  const pathname = usePathname()
  const pathnameRef = useRef(pathname)
  pathnameRef.current = pathname
  // SSR-safe, deterministic default — matches what the server rendered
  // exactly. `loadState()` (localStorage-backed) is now only ever called
  // from the effect below, which only runs client-side after hydration.
  //
  // Fix (mvp-backend "wire everything" session): this used to be
  // `useReducer(reducer, undefined, loadState)`, which read `localStorage`
  // synchronously as part of the client's very first render — a render that
  // has to match the server's HTML for hydration to succeed. Since SSR has
  // no `localStorage`, any persisted state that differs at all from a fresh
  // `buildInitialDemoState()` (which is virtually guaranteed once real
  // projects get registered — see REGISTER_REAL_PROJECTS below) caused a
  // real, reproducible hydration mismatch (Riley hit this on
  // /DEMO/dashboard: SSR rendered the empty-cases state, the client's
  // localStorage-derived state had a different case count). Deferring the
  // localStorage read to a post-mount effect means the very first client
  // render always matches SSR, at the cost of a brief flash from
  // "fresh/empty" to "actual persisted" state immediately after mount —
  // the standard, accepted trade-off for localStorage-backed state under SSR.
  const [state, dispatch] = useReducer(reducer, undefined, buildInitialDemoState)
  const latestStateRef = useRef(state)
  latestStateRef.current = state
  const sessionUser = useSessionUser()
  const sessionActorName = sessionUser?.name || 'Unknown user'
  const sessionActorId = sessionUser?.id ?? null
  const { byName: rosterByName } = useUserDirectory(state.activeProjectId)
  const [persisterReady, setPersisterReady] = useState(false)
  const [casesMutationEpoch, setCasesMutationEpoch] = useState(0)
  const persistTimerRef = useRef<number | null>(null)
  const planWriteQueuesRef = useRef(new Map<string, Promise<void>>())
  const persistedPlanQueriesRef = useRef(new Map<string, TestQuery[]>())

  useEffect(() => {
    dispatch({ type: 'HYDRATE', state: loadState() })
    setPersisterReady(true)
  }, [])

  useEffect(() => {
    if (!persisterReady) return
    if (persistTimerRef.current != null) window.clearTimeout(persistTimerRef.current)
    persistTimerRef.current = window.setTimeout(() => {
      persistTimerRef.current = null
      const snapshot = latestStateRef.current
      const write = () => persistState(snapshot)
      if (typeof requestIdleCallback === 'function') {
        requestIdleCallback(() => write(), { timeout: 1000 })
      } else {
        write()
      }
    }, 750)
    return () => {
      if (persistTimerRef.current != null) window.clearTimeout(persistTimerRef.current)
    }
  }, [state, persisterReady])

  useEffect(() => {
    function flushPersist() {
      if (!persisterReady) return
      if (persistTimerRef.current != null) {
        window.clearTimeout(persistTimerRef.current)
        persistTimerRef.current = null
      }
      persistState(latestStateRef.current)
    }
    function onVisibility() {
      if (document.visibilityState === 'hidden') flushPersist()
    }
    window.addEventListener('pagehide', flushPersist)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.removeEventListener('pagehide', flushPersist)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [persisterReady])

  useEffect(() => {
    if (typeof window === 'undefined' || !isDemoResetRequested()) return
    const params = new URLSearchParams(window.location.search)
    params.delete(DEMO_RESET_PARAM)
    const qs = params.toString()
    const next = `${window.location.pathname}${qs ? `?${qs}` : ''}${window.location.hash}`
    window.history.replaceState(null, '', next)
  }, [])

  // Replace the client-only "Demo Project" with the real backend projects on
  // mount (mvp-backend "wire everything" session). Runs once per mount;
  // REGISTER_REAL_PROJECTS itself no-ops if the same set is already
  // registered, so this is safe under React 18 dev-mode double-invoke. A
  // successful answer is always applied: an empty one clears the projects
  // (BUG-315). If the fetch fails (e.g. offline, session not ready yet), we
  // just log and leave whatever project state already exists — the app stays
  // usable, it just won't see real data until a later successful fetch/reload.
  // A network failure on the first load is retried once after 1 s first, because
  // the browser reports a fetch it cut off (page left) the same way (BUG-341).
  // Tracks whether the real-project fetch above has resolved at least once
  // (success or failure) — exposed via context so ProjectRouteSync.tsx can
  // hold off on its "unknown project key -> redirect" logic until we've
  // actually had a chance to register real projects. Without this, visiting
  // e.g. /DEMO/dashboard would redirect to /DP/dashboard (URL key not found
  // yet, since the fetch is still in flight) and then immediately redirect
  // back to /DEMO once the fetch resolves — a visible double-redirect
  // flicker Riley hit in practice.
  const [realProjectsLoaded, setRealProjectsLoaded] = useState(false)
  // BUG-03 / GLOB-28: when a prior session cached real projects in localStorage
  // but the API is down, BootGate must still take over (read-gate only).
  const [apiUnreachable, setApiUnreachable] = useState(false)
  const [accountDeactivated, setAccountDeactivated] = useState(false)
  const [sessionExpired, setSessionExpired] = useState(false)

  // BUG-315: every caller applies a successful answer the same way, an empty list included
  // (the user has no project left: BootGate's "No projects yet", or Admin for an org Administrator).
  const applyRealProjects = useCallback((projects: Awaited<ReturnType<typeof fetchRealProjects>>) => {
    dispatch({ type: 'REGISTER_REAL_PROJECTS', projects })
  }, [])

  const refetchRealProjects = useCallback(() => {
    return fetchRealProjects()
      .then((projects) => {
        setApiUnreachable(false)
        setAccountDeactivated(false)
        setSessionExpired(false)
        applyRealProjects(projects)
        setRealProjectsLoaded(true)
      })
      .catch((err) => {
        console.error('[testlane] Failed to load real projects, staying on local project state:', err)
        if (isSessionExpiredError(err)) {
          setSessionExpired(true)
          setAccountDeactivated(false)
          setApiUnreachable(false)
        } else if (isDeactivatedAccountError(err)) {
          setAccountDeactivated(true)
          setSessionExpired(false)
          setApiUnreachable(false)
        } else {
          setAccountDeactivated(false)
          setSessionExpired(false)
          setApiUnreachable(true)
        }
        setRealProjectsLoaded(true)
      })
  }, [applyRealProjects])

  // BUG-322: a refused request (403) re-reads the project list, so a session leaves a project archived or taken away
  // elsewhere (the reducer picks another, ProjectRouteSync shows its not-found notice). Quiet: one at a time, not again
  // within 15 s, and a failure other than an expired session or a deactivated account only warns, so a network blip
  // can't swap the app for BootGate (refetchRealProjects would set apiUnreachable).
  const recheckInFlightRef = useRef(false)
  const recheckStartedAtRef = useRef(0)
  const recheckRealProjects = useCallback(() => {
    if (recheckInFlightRef.current) return
    if (Date.now() - recheckStartedAtRef.current < PROJECT_RECHECK_MIN_INTERVAL_MS) return
    recheckInFlightRef.current = true
    recheckStartedAtRef.current = Date.now()
    void fetchRealProjects()
      .then((projects) => applyRealProjects(projects))
      .catch((err) => {
        if (isSessionExpiredError(err)) {
          setSessionExpired(true)
          setAccountDeactivated(false)
          setApiUnreachable(false)
        } else if (isDeactivatedAccountError(err)) {
          setAccountDeactivated(true)
          setSessionExpired(false)
          setApiUnreachable(false)
        } else {
          console.warn('[testlane] Project list re-check after a refused request failed; keeping the current projects:', err)
        }
      })
      .finally(() => {
        recheckInFlightRef.current = false
      })
  }, [applyRealProjects])

  useEffect(() => {
    // The mount fetch decides the first state; re-checks start after it.
    if (!realProjectsLoaded) return
    window.addEventListener(TESTLANE_ACCESS_REFUSED_EVENT, recheckRealProjects)
    return () => window.removeEventListener(TESTLANE_ACCESS_REFUSED_EVENT, recheckRealProjects)
  }, [realProjectsLoaded, recheckRealProjects])

  useEffect(() => {
    let cancelled = false
    let retryTimer: number | undefined
    // Mount path keeps a cancelled guard so unmount mid-flight does not apply
    // stale updates. Soft-retry (BootGate) calls refetchRealProjects() directly.
    // BUG-341: the browser reports a fetch it cut off (page left) the same way as
    // a network failure, so a network failure on the first load is retried once,
    // silently, after 1 s; on a page being left the timer never fires.
    function load(attempt: number) {
      fetchRealProjects()
        .then((projects) => {
          if (cancelled) return
          setApiUnreachable(false)
          setAccountDeactivated(false)
          setSessionExpired(false)
          applyRealProjects(projects)
          setRealProjectsLoaded(true)
        })
        .catch((err) => {
          if (cancelled) return
          if (attempt === 0 && err instanceof TypeError) {
            retryTimer = window.setTimeout(() => load(1), BOOT_FETCH_RETRY_MS)
            return
          }
          console.error('[testlane] Failed to load real projects, staying on local project state:', err)
          if (isSessionExpiredError(err)) {
            setSessionExpired(true)
            setAccountDeactivated(false)
            setApiUnreachable(false)
          } else if (isDeactivatedAccountError(err)) {
            setAccountDeactivated(true)
            setSessionExpired(false)
            setApiUnreachable(false)
          } else {
            setAccountDeactivated(false)
            setSessionExpired(false)
            setApiUnreachable(true)
          }
          setRealProjectsLoaded(true)
        })
    }
    load(0)
    return () => {
      cancelled = true
      window.clearTimeout(retryTimer)
    }
  }, [applyRealProjects])

  // real run id -> { live testCaseId -> testRunCaseId } (Phase 4). The result
  // endpoint is addressed by test_run_cases id, but DemoRun.executions is
  // keyed by live case id — this map bridges the two for result writes.
  const runCaseIdsRef = useRef(new Map<string, Record<string, string>>())

  // real run id -> { live testCaseId -> { live stepId -> stepSnapshotId } }
  // (new-tables candidate, Phase A). The step-result endpoint is addressed by
  // step snapshot id, but CaseExecution.stepResults is keyed by live step id —
  // this map bridges the two for per-step result writes. Populated in the same
  // runs sync effect that builds runCaseIdsRef.
  const runStepSnapshotIdsRef = useRef(
    new Map<string, Record<string, Record<string, string>>>(),
  )

  const registerRunMembershipPage = useCallback(
    (runId: string, memberships: RealRunMembershipListItem[]) => {
      const caseIds = { ...(runCaseIdsRef.current.get(runId) ?? {}) }
      for (const membership of memberships) {
        caseIds[membership.testCaseId] = membership.testRunCaseId
      }
      runCaseIdsRef.current.set(runId, caseIds)
    },
    [],
  )

  const registerRunMembershipDetail = useCallback(
    (runId: string, membership: RealRunMembershipDetail) => {
      registerRunMembershipPage(runId, [membership])
      const byCaseId = { ...(runStepSnapshotIdsRef.current.get(runId) ?? {}) }
      const stepIds = { ...(byCaseId[membership.testCaseId] ?? {}) }
      for (const step of membership.steps) {
        stepIds[step.stepSnapshotId] = step.stepSnapshotId
        if (step.originalStepId) stepIds[step.originalStepId] = step.stepSnapshotId
      }
      byCaseId[membership.testCaseId] = stepIds
      runStepSnapshotIdsRef.current.set(runId, byCaseId)
    },
    [registerRunMembershipPage],
  )

  // temp requirement id -> Promise resolving to its real ULID (Phase D). The
  // Requirements UI creates a requirement and immediately links it in the same
  // tick with the synchronously-returned temp id; if that link fires before the
  // create's POST has reconciled, it awaits this promise to resolve the real id.
  const pendingRequirementCreatesRef = useRef(new Map<string, Promise<string>>())

  // temp defect id -> Promise resolving to its real ULID (Phase E). The Runs
  // "Create defect" flow creates a defect and links it to the execution in the
  // same tick with the synchronously-returned temp id; a subsequent link
  // against that not-yet-reconciled defect awaits this promise. Mirrors
  // pendingRequirementCreatesRef exactly.
  const pendingDefectCreatesRef = useRef(new Map<string, Promise<string>>())
  // Dashboard layout writes are serialized per actor + project. Without this,
  // rapid drag/resize gestures can resolve out of order and let an older PUT
  // overwrite the newer layout in both reducer state and MySQL.
  const dashboardLayoutWriteQueuesRef = useRef(new Map<string, Promise<void>>())
  const dashboardLayoutSaveGenerationRef = useRef(new Map<string, number>())

  // -------------------------------------------------------------------
  // Write semantics (data-layer refactor): writes WAIT FOR THE SERVER by
  // default — the local dispatch happens only after the API confirms, so
  // ids/refs are always server-generated and no temp-id reconciliation
  // exists anywhere. The one exception is updateExecution (P/F/B/S
  // recording), which stays optimistic for keyboard-speed execution and
  // rolls back to the previous execution state if the API rejects the
  // write. Failed writes surface as dismissible error toasts.
  // -------------------------------------------------------------------
  const [writeErrors, setWriteErrors] = useState<
    { id: number; message: string; kind: 'error' | 'info' }[]
  >([])
  const notifyError = useCallback((message: string) => {
    recordError(message)
    const id = Date.now() + Math.random()
    setWriteErrors((prev) => [...prev.slice(-2), { id, message, kind: 'error' }])
    setTimeout(() => {
      setWriteErrors((prev) => prev.filter((e) => e.id !== id))
    }, 6000)
  }, [])
  const notifyInfo = useCallback((message: string) => {
    const id = Date.now() + Math.random()
    setWriteErrors((prev) => [...prev.slice(-2), { id, message, kind: 'info' }])
    setTimeout(() => {
      setWriteErrors((prev) => prev.filter((e) => e.id !== id))
    }, 6000)
  }, [])

  // Sync the active real project's API domains into reducer state. The active
  // screen's domains arrive in wave 1; everything else is prefetched in wave 2
  // so navigation remains warm without competing with the first screen.
  const activeProjectSource = state.projectsById[state.activeProjectId]?.source

  // Perf: domain-level timestamps retain the existing 30-second freshness
  // policy while allowing a newly opened screen to request only stale domains.
  const lastSyncAtRef = useRef(new Map<string, number>())
  // BUG-66: a background `savedFilters` fetch already in flight when the user
  // saves/renames/deletes a filter resolves with a pre-mutation snapshot and,
  // being a wholesale replace-by-project merge (see the SYNC_REAL_PROJECT_DATA
  // reducer case), silently clobbers the local change -- the server keeps it
  // (a reload proves that), but it vanishes from the visible list until then.
  // Keyed by projectId; a sync wave whose fetch started before this timestamp
  // skips applying its `savedFilters` result instead of overwriting it.
  const savedFiltersMutatedAtRef = useRef(new Map<string, number>())
  // N-WI-9: the same BUG-66 guard for saved reports.
  const savedReportsMutatedAtRef = useRef(new Map<string, number>())
  const projectSyncInFlightRef = useRef(new Set<string>())
  const pendingSyncDomainsRef = useRef(new Map<string, Set<ProjectSyncDomain>>())
  const [syncRetryTick, setSyncRetryTick] = useState(0)
  const [folderCountSnapshot, setFolderCountSnapshot] = useState<FolderCountSnapshot | null>(null)
  // Read by the project sync's freshness check, which runs in an effect.
  const folderCountSnapshotRef = useRef(folderCountSnapshot)
  folderCountSnapshotRef.current = folderCountSnapshot
  const [lastCreatedCase, setLastCreatedCase] = useState<{
    projectId: string
    caseId: string
    folderId: string | null
    creationSource?: 'quick_create' | 'duplicate' | 'copy'
  } | null>(null)
  const [recycleBinRows, setRecycleBinRows] = useState<RecycleBinListItem[]>([])
  const ensureCasesGenerationRef = useRef(0)
  const SYNC_FRESHNESS_MS = 30_000
  const CASES_EAGER_PAGE_SIZE = 200
  const CASES_PAGE_STALE_MS = 2 * 60 * 1000
  const RUNS_EAGER_PAGE_SIZE = 25
  const RUNS_PAGE_STALE_MS = 2 * 60 * 1000
  const LIST_EAGER_PAGE_SIZE = 200
  const LIST_PAGE_STALE_MS = 2 * 60 * 1000
  const casesPageCacheRef = useRef(
    new Map<string, { ids: string[]; hasMore: boolean; total?: number; fetchedAt: number }>(),
  )
  const runsPageCacheRef = useRef(
    new Map<string, { ids: string[]; hasMore: boolean; nextBefore?: string; nextBeforeId?: string; fetchedAt: number }>(),
  )
  const plansPageCacheRef = useRef(
    new Map<string, { ids: string[]; hasMore: boolean; fetchedAt: number }>(),
  )
  const requirementsPageCacheRef = useRef(
    new Map<string, { ids: string[]; hasMore: boolean; fetchedAt: number }>(),
  )
  const defectsPageCacheRef = useRef(
    new Map<string, { ids: string[]; hasMore: boolean; fetchedAt: number }>(),
  )
  const [syncedProjectIds, setSyncedProjectIds] = useState<Set<string>>(() => new Set())
  const activeProjectDataLoading =
    !realProjectsLoaded ||
    (activeProjectSource === 'real' && !syncedProjectIds.has(state.activeProjectId))

  useEffect(() => {
    if (!realProjectsLoaded || activeProjectSource !== 'real') return
    const projectId = state.activeProjectId
    const cacheKey = (domain: ProjectSyncDomain) => `${projectId}:${domain}`
    const isFresh = (domain: ProjectSyncDomain) => {
      // F3 (large-project-pickers task-06): a project switch clears the folder-count snapshot, so folders
      // synced under 30 s ago are stale for this project unless the snapshot is still this project's.
      if (domain === 'folders' && folderCountSnapshotRef.current?.projectId !== projectId) return false
      const lastSyncAt = lastSyncAtRef.current.get(cacheKey(domain))
      return !!lastSyncAt && Date.now() - lastSyncAt < SYNC_FRESHNESS_MS
    }
    if (projectSyncInFlightRef.current.has(projectId)) {
      const pending = pendingSyncDomainsRef.current.get(projectId) ?? new Set<ProjectSyncDomain>()
      for (const domain of eagerProjectSyncDomains(pathnameRef.current)) {
        if (!isFresh(domain)) pending.add(domain)
      }
      pendingSyncDomainsRef.current.set(projectId, pending)
      return
    }
    projectSyncInFlightRef.current.add(projectId)
    const dashboardActorUserId = state.currentActorUserId ?? SEED_ADMIN_USER_ID
    let cancelled = false

    const queued = pendingSyncDomainsRef.current.get(projectId)
    pendingSyncDomainsRef.current.delete(projectId)
    const eagerDomains = [
      ...new Set([
        ...eagerProjectSyncDomains(pathnameRef.current).filter((domain) => !isFresh(domain)),
        ...[...(queued ?? [])].filter((domain) => !isFresh(domain)),
      ]),
    ]
    const eagerSet = new Set(eagerDomains)
    const backgroundDomains = PROJECT_SYNC_DOMAINS.filter(
      (domain) => !eagerSet.has(domain) && !isFresh(domain),
    )

    async function fetchDomain(domain: ProjectSyncDomain): Promise<unknown> {
      switch (domain) {
        case 'folders':
          return fetchRealFolders(projectId)
        case 'cases': {
          const page = await fetchRealCasesPage(projectId, {
            limit: CASES_EAGER_PAGE_SIZE,
            offset: 0,
          })
          let customFieldValuesByCaseId: Record<string, CustomFieldValueMap> = {}
          try {
            customFieldValuesByCaseId = await fetchRealCasesCustomFieldValues(
              projectId,
              page.cases.map((realCase) => realCase.id),
            )
          } catch (err) {
            console.warn(
              `[testlane] Could not sync custom-field values for project ${projectId}:`,
              err,
            )
          }
          return { page, customFieldValuesByCaseId }
        }
        case 'plans':
          return fetchRealPlansPage(projectId, { limit: LIST_EAGER_PAGE_SIZE, offset: 0 })
        case 'runs':
          // BUG-298: a failed runs page (BUG-217 at scale) must not drop the rest of the wave.
          // The marker skips the runs dispatch and leaves runs unsynced, so the next visit retries.
          return fetchRealRunsPage(projectId, { limit: RUNS_EAGER_PAGE_SIZE }).catch((err) => {
            console.warn('[testlane] Could not sync runs:', err)
            return RUNS_SYNC_FAILED
          })
        case 'requirements':
          return fetchRealRequirementsPage(projectId, { limit: LIST_EAGER_PAGE_SIZE, offset: 0 })
        case 'defects':
          return fetchRealDefectsPage(projectId, { limit: LIST_EAGER_PAGE_SIZE, offset: 0 })
        case 'scheduledRuns':
          return fetchRealScheduledRuns(projectId).catch((err) => {
            console.warn('[testlane] Could not sync scheduled runs:', err)
            return [] as Awaited<ReturnType<typeof fetchRealScheduledRuns>>
          })
        case 'savedFilters':
          return fetchRealSavedFilters(projectId).catch((err) => {
            console.warn('[testlane] Could not sync saved filters:', err)
            return [] as Awaited<ReturnType<typeof fetchRealSavedFilters>>
          })
        case 'savedReports':
          return fetchRealSavedReports(projectId).catch((err) => {
            console.warn('[testlane] Could not sync saved reports:', err)
            return [] as Awaited<ReturnType<typeof fetchRealSavedReports>>
          })
        case 'dashboardLayout':
          return fetchRealDashboardLayout(projectId).catch((err) => {
            console.warn('[testlane] Could not sync dashboard layout:', err)
            return null
          })
      }
    }

    async function syncDomains(domains: readonly ProjectSyncDomain[]) {
      if (domains.length === 0) return
      // BUG-66 guard: capture before firing the fetches, so a mutation that
      // lands anytime during this wave's flight is judged newer than it.
      const waveStartedAt = Date.now()
      const entries = await Promise.all(
        domains.map(async (domain) => [domain, await fetchDomain(domain)] as const),
      )
      if (cancelled) return
      const fetched = new Map<ProjectSyncDomain, unknown>(entries)
      const snapshot = latestStateRef.current
      const fetchedPlans = fetched.get('plans') as
        | Awaited<ReturnType<typeof fetchRealPlansPage>>
        | undefined
      const fetchedDefects = fetched.get('defects') as
        | Awaited<ReturnType<typeof fetchRealDefectsPage>>
        | undefined
      const planTitleById = fetchedPlans
        ? new Map(fetchedPlans.plans.map((plan) => [plan.id, plan.title]))
        : new Map(
            Object.values(snapshot.plansById)
              .filter((plan) => plan.projectId === projectId)
              .map((plan) => [plan.id, plan.title]),
          )
      const defectIdByRef = fetchedDefects
        ? new Map(fetchedDefects.defects.map((defect) => [defect.defectRef, defect.id]))
        : new Map(
            Object.values(snapshot.defectsById ?? {})
              .filter((defect) => defect.projectId === projectId)
              .map((defect) => [defect.defectKey, defect.id]),
          )
      const action: Extract<FreshAction, { type: 'SYNC_REAL_PROJECT_DATA' }> = {
        type: 'SYNC_REAL_PROJECT_DATA',
        projectId,
      }
      for (const [domain, value] of entries) {
        switch (domain) {
          case 'folders': {
            const folderResult = value as Awaited<ReturnType<typeof fetchRealFolders>>
            action.folders = folderResult.folders.map(realFolderToLocal)
            if (latestStateRef.current.activeProjectId === projectId) {
              setFolderCountSnapshot(
                folderCountSnapshotFromResult(
                  projectId,
                  folderCountsOf(folderResult.folders),
                  folderResult.unfiledCount,
                  folderResult.totalCount,
                ),
              )
            }
            break
          }
          case 'cases': {
            const result = value as {
              page: Awaited<ReturnType<typeof fetchRealCasesPage>>
              customFieldValuesByCaseId: Record<string, CustomFieldValueMap>
            }
            action.cases = result.page.cases.map((realCase) => ({
              ...realCaseToLocal(realCase),
              customFieldValues: result.customFieldValuesByCaseId[realCase.id] ?? {},
            }))
            casesPageCacheRef.current.set(
              `${projectId}||0|${CASES_EAGER_PAGE_SIZE}|true`,
              {
                ids: result.page.cases.map((realCase) => realCase.id),
                hasMore: result.page.hasMore,
                fetchedAt: Date.now(),
              },
            )
            break
          }
          case 'plans': {
            const page = value as Awaited<ReturnType<typeof fetchRealPlansPage>>
            action.plans = page.plans.map(realPlanToLocal)
            plansPageCacheRef.current.set(`${projectId}|list|0|${LIST_EAGER_PAGE_SIZE}`, {
              ids: page.plans.map((plan) => plan.id),
              hasMore: page.hasMore,
              fetchedAt: Date.now(),
            })
            break
          }
          case 'runs': {
            if (value === RUNS_SYNC_FAILED) break
            const realRunsPage = value as Awaited<ReturnType<typeof fetchRealRunsPage>>
            action.runs = realRunsPageToLocal(
              realRunsPage.runs,
              projectId,
              planTitleById,
              defectIdByRef,
              snapshot.runs,
              runCaseIdsRef.current,
              runStepSnapshotIdsRef.current,
            )
            const last = realRunsPage.runs[realRunsPage.runs.length - 1]
            runsPageCacheRef.current.set(`${projectId}|0|${RUNS_EAGER_PAGE_SIZE}|`, {
              ids: realRunsPage.runs.map((run) => run.id),
              hasMore: realRunsPage.hasMore,
              nextBefore: last?.createdAt,
              nextBeforeId: last?.id,
              fetchedAt: Date.now(),
            })
            break
          }
          case 'requirements': {
            const page = value as Awaited<ReturnType<typeof fetchRealRequirementsPage>>
            action.requirements = page.requirements.map(realRequirementToLocal)
            requirementsPageCacheRef.current.set(`${projectId}|0|${LIST_EAGER_PAGE_SIZE}`, {
              ids: page.requirements.map((req) => req.id),
              hasMore: page.hasMore,
              fetchedAt: Date.now(),
            })
            break
          }
          case 'defects': {
            const page = value as Awaited<ReturnType<typeof fetchRealDefectsPage>>
            action.defects = page.defects.map(realDefectToLocal)
            defectsPageCacheRef.current.set(`${projectId}|0|${LIST_EAGER_PAGE_SIZE}`, {
              ids: page.defects.map((defect) => defect.id),
              hasMore: page.hasMore,
              fetchedAt: Date.now(),
            })
            break
          }
          case 'scheduledRuns':
            action.scheduledRuns = (
              value as Awaited<ReturnType<typeof fetchRealScheduledRuns>>
            ).map(realScheduleToLocal)
            break
          case 'savedFilters': {
            // BUG-66: skip applying this snapshot if a save/rename/delete
            // happened during (or after) this wave's flight -- it would
            // silently discard that local change. The next sync wave (the
            // 30s freshness window, or the next screen visit) applies the
            // authoritative list instead.
            const mutatedAt = savedFiltersMutatedAtRef.current.get(projectId)
            if (mutatedAt !== undefined && mutatedAt >= waveStartedAt) break
            action.savedFilters = (
              value as Awaited<ReturnType<typeof fetchRealSavedFilters>>
            )
              .map(realFilterToLocal)
              .filter((filter): filter is SavedFilter => filter != null)
            break
          }
          case 'savedReports': {
            // BUG-66 guard (N-WI-9): a save, rename, share switch or delete during this wave's flight wins.
            const mutatedAt = savedReportsMutatedAtRef.current.get(projectId)
            if (mutatedAt !== undefined && mutatedAt >= waveStartedAt) break
            action.savedReports = (
              value as Awaited<ReturnType<typeof fetchRealSavedReports>>
            ).map(realSavedReportToLocal)
            break
          }
          case 'dashboardLayout':
            if (value) {
              action.dashboardLayout = value as DashboardLayout
              action.dashboardActorUserId = dashboardActorUserId
            }
            break
        }
      }

      dispatch(action)
      const syncedAt = Date.now()
      for (const [domain, value] of entries) {
        if (value !== RUNS_SYNC_FAILED) lastSyncAtRef.current.set(cacheKey(domain), syncedAt)
      }
    }

    async function runSyncWaves() {
      try {
        await syncDomains(eagerDomains)
        if (cancelled) return
        setSyncedProjectIds((previous) => {
          if (previous.has(projectId)) return previous
          const next = new Set(previous)
          next.add(projectId)
          return next
        })
        if (backgroundDomains.length > 0) {
          await new Promise<void>((resolve) => {
            requestAnimationFrame(() => setTimeout(resolve, 0))
          })
        }
        if (cancelled) return
        await syncDomains(backgroundDomains)
      } catch (err) {
        console.error('[testlane] Failed to sync project data from the real API:', err)
        if (!cancelled) {
          setSyncedProjectIds((previous) => {
            if (previous.has(projectId)) return previous
            const next = new Set(previous)
            next.add(projectId)
            return next
          })
        }
      } finally {
        projectSyncInFlightRef.current.delete(projectId)
        const pending = pendingSyncDomainsRef.current.get(projectId)
        if (pending && pending.size > 0) {
          setSyncRetryTick((n) => n + 1)
        }
      }
    }

    void runSyncWaves()
    return () => {
      // Project data is keyed by projectId, so an in-flight background wave is
      // safe to finish after navigation. Keeping it alive also lets a rapid
      // switch away and back reuse the same request instead of duplicating it.
    }
  }, [
    pathname,
    realProjectsLoaded,
    activeProjectSource,
    state.activeProjectId,
    state.currentActorUserId,
    syncRetryTick,
  ])

  const refreshActiveProjectCasesAndFolders = useCallback(async () => {
    const projectId = state.activeProjectId
    if (state.projectsById[projectId]?.source !== 'real') return
    const [folderResult, firstPage] = await Promise.all([
      fetchRealFolders(projectId),
      fetchRealCasesPage(projectId, { limit: CASES_EAGER_PAGE_SIZE, offset: 0 }),
    ])
    const realFolders = folderResult.folders
    if (latestStateRef.current.activeProjectId === projectId) {
      setFolderCountSnapshot(
        folderCountSnapshotFromResult(
          projectId,
          folderCountsOf(realFolders),
          folderResult.unfiledCount,
          folderResult.totalCount,
        ),
      )
    }
    let customFieldValuesByCaseId: Record<string, CustomFieldValueMap> = {}
    try {
      customFieldValuesByCaseId = await fetchRealCasesCustomFieldValues(
        projectId,
        firstPage.cases.map((realCase) => realCase.id),
      )
    } catch (err) {
      console.warn(
        `[testlane] Could not refresh custom-field values for project ${projectId}:`,
        err,
      )
    }
    const cases = firstPage.cases.map((realCase) => ({
      ...realCaseToLocal(realCase),
      customFieldValues: customFieldValuesByCaseId[realCase.id] ?? {},
    }))
    dispatch({
      type: 'SYNC_REAL_CASES_AND_FOLDERS',
      projectId,
      folders: realFolders.map(realFolderToLocal),
      cases,
    })
    casesPageCacheRef.current.set(`${projectId}||0|${CASES_EAGER_PAGE_SIZE}|true`, {
      ids: cases.map((c) => c.id),
      hasMore: firstPage.hasMore,
      fetchedAt: Date.now(),
    })
    const syncedAt = Date.now()
    lastSyncAtRef.current.set(`${projectId}:folders`, syncedAt)
    lastSyncAtRef.current.set(`${projectId}:cases`, syncedAt)
  }, [state.activeProjectId, state.projectsById])

  useEffect(() => {
    setFolderCountSnapshot((prev) => (prev?.projectId === state.activeProjectId ? prev : null))
    ensureCasesGenerationRef.current += 1
  }, [state.activeProjectId])

  const refreshFolderCounts = useCallback(async () => {
    const projectId = state.activeProjectId
    if (state.projectsById[projectId]?.source !== 'real') return
    // WI-127: counts only; the folder rows don't change when cases do.
    const result = await fetchRealFolderCounts(projectId)
    if (latestStateRef.current.activeProjectId !== projectId) return
    setFolderCountSnapshot(
      folderCountSnapshotFromResult(
        projectId,
        result.counts,
        result.unfiledCount,
        result.totalCount,
      ),
    )
  }, [state.activeProjectId, state.projectsById])

  const invalidateCasesPages = useCallback((projectId: string) => {
    for (const key of [...casesPageCacheRef.current.keys()]) {
      if (key.startsWith(`${projectId}|`)) casesPageCacheRef.current.delete(key)
    }
  }, [])

  const invalidateRunsPages = useCallback((projectId: string) => {
    for (const key of [...runsPageCacheRef.current.keys()]) {
      if (key.startsWith(`${projectId}|`)) runsPageCacheRef.current.delete(key)
    }
  }, [])

  const invalidatePlansPages = useCallback((projectId: string) => {
    for (const key of [...plansPageCacheRef.current.keys()]) {
      if (key.startsWith(`${projectId}|`)) plansPageCacheRef.current.delete(key)
    }
  }, [])

  const invalidateRequirementsPages = useCallback((projectId: string) => {
    for (const key of [...requirementsPageCacheRef.current.keys()]) {
      if (key.startsWith(`${projectId}|`)) requirementsPageCacheRef.current.delete(key)
    }
  }, [])

  const invalidateDefectsPages = useCallback((projectId: string) => {
    for (const key of [...defectsPageCacheRef.current.keys()]) {
      if (key.startsWith(`${projectId}|`)) defectsPageCacheRef.current.delete(key)
    }
  }, [])

  const loadCasesPage = useCallback(
    async (opts: {
      limit: number
      offset: number
      folderId?: string | null
      includeArchived?: boolean
      conditions?: string
      keyword?: string
      statusChip?: string
      missingRequiredFields?: boolean
      sortBy?: 'title' | 'priority' | 'updatedAt'
      sortDir?: 'asc' | 'desc'
    }): Promise<{ cases: Case[]; hasMore: boolean; total?: number }> => {
      const projectId = state.activeProjectId
      if (state.projectsById[projectId]?.source !== 'real') {
        return { cases: [], hasMore: false }
      }
      const includeArchived = opts.includeArchived ?? true
      const cacheKey = `${projectId}|${opts.folderId ?? ''}|${opts.offset}|${opts.limit}|${includeArchived}|${opts.conditions ?? ''}|${opts.keyword ?? ''}|${opts.statusChip ?? ''}|${opts.missingRequiredFields ? '1' : '0'}|${opts.sortBy ?? ''}|${opts.sortDir ?? ''}`
      const cached = casesPageCacheRef.current.get(cacheKey)
      if (cached && Date.now() - cached.fetchedAt < CASES_PAGE_STALE_MS) {
        const cases = cached.ids
          .map((id) => latestStateRef.current.cases.find((c) => c.id === id))
          .filter((c): c is Case => !!c)
        if (cases.length === cached.ids.length) {
          return { cases, hasMore: cached.hasMore, total: cached.total }
        }
      }
      const page = await fetchRealCasesPage(projectId, {
        limit: opts.limit,
        offset: opts.offset,
        folderId: opts.folderId ?? undefined,
        includeArchived,
        conditions: opts.conditions,
        keyword: opts.keyword,
        statusChip: opts.statusChip,
        missingRequiredFields: opts.missingRequiredFields,
        sortBy: opts.sortBy,
        sortDir: opts.sortDir,
      })
      let customFieldValuesByCaseId: Record<string, CustomFieldValueMap> = {}
      try {
        customFieldValuesByCaseId = await fetchRealCasesCustomFieldValues(
          projectId,
          page.cases.map((realCase) => realCase.id),
        )
      } catch (err) {
        console.warn(
          `[testlane] Could not sync custom-field values for cases page in project ${projectId}:`,
          err,
        )
      }
      const cases = page.cases.map((realCase) => ({
        ...realCaseToLocal(realCase),
        customFieldValues: customFieldValuesByCaseId[realCase.id] ?? {},
      }))
      dispatch({ type: 'MERGE_REAL_CASES_PAGE', projectId, cases })
      casesPageCacheRef.current.set(cacheKey, {
        ids: cases.map((c) => c.id),
        hasMore: page.hasMore,
        total: page.total,
        fetchedAt: Date.now(),
      })
      return { cases, hasMore: page.hasMore, total: page.total }
    },
    [state.activeProjectId, state.projectsById],
  )

  const loadRunsPage = useCallback(
    async (opts: {
      limit: number
      before?: string
      beforeId?: string
    }): Promise<{ runs: DemoRun[]; hasMore: boolean; nextBefore?: string; nextBeforeId?: string }> => {
      const projectId = state.activeProjectId
      if (state.projectsById[projectId]?.source !== 'real') {
        return { runs: [], hasMore: false }
      }
      const cacheKey = `${projectId}|0|${opts.limit}|${opts.before ?? ''}${opts.beforeId ? `|${opts.beforeId}` : ''}`
      const cached = runsPageCacheRef.current.get(cacheKey)
      if (cached && Date.now() - cached.fetchedAt < RUNS_PAGE_STALE_MS) {
        const runs = cached.ids
          .map((id) => latestStateRef.current.runs.find((r) => r.id === id))
          .filter((r): r is DemoRun => !!r)
        if (runs.length === cached.ids.length) {
          return { runs, hasMore: cached.hasMore, nextBefore: cached.nextBefore, nextBeforeId: cached.nextBeforeId }
        }
      }
      const page = await fetchRealRunsPage(projectId, {
        limit: opts.limit,
        before: opts.before,
        beforeId: opts.beforeId,
      })
      const snapshot = latestStateRef.current
      const planTitleById = new Map(
        Object.values(snapshot.plansById)
          .filter((plan) => plan.projectId === projectId)
          .map((plan) => [plan.id, plan.title]),
      )
      const defectIdByRef = new Map(
        Object.values(snapshot.defectsById ?? {})
          .filter((defect) => defect.projectId === projectId)
          .map((defect) => [defect.defectKey, defect.id]),
      )
      const runs = realRunsPageToLocal(
        page.runs,
        projectId,
        planTitleById,
        defectIdByRef,
        snapshot.runs,
        runCaseIdsRef.current,
        runStepSnapshotIdsRef.current,
      )
      dispatch({ type: 'SYNC_REAL_PROJECT_DATA', projectId, runs })
      const last = page.runs[page.runs.length - 1]
      const nextBefore = last?.createdAt
      const nextBeforeId = last?.id
      runsPageCacheRef.current.set(cacheKey, {
        ids: runs.map((r) => r.id),
        hasMore: page.hasMore,
        nextBefore,
        nextBeforeId,
        fetchedAt: Date.now(),
      })
      return { runs, hasMore: page.hasMore, nextBefore, nextBeforeId }
    },
    [state.activeProjectId, state.projectsById],
  )

  const loadPlansPage = useCallback(
    async (opts: {
      limit: number
      offset: number
      archived?: boolean
    }): Promise<{ plans: TestPlan[]; hasMore: boolean }> => {
      const projectId = state.activeProjectId
      if (state.projectsById[projectId]?.source !== 'real') {
        return { plans: [], hasMore: false }
      }
      const cacheKey = `${projectId}|${opts.archived ? 'arch' : 'list'}|${opts.offset}|${opts.limit}`
      const cached = plansPageCacheRef.current.get(cacheKey)
      if (cached && Date.now() - cached.fetchedAt < LIST_PAGE_STALE_MS) {
        const plans = cached.ids
          .map((id) => latestStateRef.current.plansById[id])
          .filter((p): p is TestPlan => !!p)
        if (plans.length === cached.ids.length) {
          return { plans, hasMore: cached.hasMore }
        }
      }
      const page = await fetchRealPlansPage(projectId, {
        limit: opts.limit,
        offset: opts.offset,
        archived: opts.archived,
      })
      const plans = page.plans.map(realPlanToLocal)
      dispatch({ type: 'SYNC_REAL_PROJECT_DATA', projectId, plans })
      plansPageCacheRef.current.set(cacheKey, {
        ids: plans.map((p) => p.id),
        hasMore: page.hasMore,
        fetchedAt: Date.now(),
      })
      return { plans, hasMore: page.hasMore }
    },
    [state.activeProjectId, state.projectsById],
  )

  const loadPlanByKey = useCallback(
    async (planKey: string): Promise<TestPlan | null> => {
      const projectId = state.activeProjectId
      if (state.projectsById[projectId]?.source !== 'real') return null
      const found = await fetchRealPlanByRef(projectId, planKey)
      if (!found) return null
      // Into the store as a page would be; the page cache is left alone.
      const plan = realPlanToLocal(found)
      dispatch({ type: 'SYNC_REAL_PROJECT_DATA', projectId, plans: [plan] })
      return plan
    },
    [state.activeProjectId, state.projectsById],
  )

  const loadRequirementsPage = useCallback(
    async (opts: {
      limit: number
      offset: number
    }): Promise<{ requirements: Requirement[]; hasMore: boolean }> => {
      const projectId = state.activeProjectId
      if (state.projectsById[projectId]?.source !== 'real') {
        return { requirements: [], hasMore: false }
      }
      // Always refetch so Jira type/status/priority/assignee stay live.
      const page = await fetchRealRequirementsPage(projectId, {
        limit: opts.limit,
        offset: opts.offset,
      })
      const requirements = page.requirements.map(realRequirementToLocal)
      dispatch({ type: 'SYNC_REAL_PROJECT_DATA', projectId, requirements })
      return { requirements, hasMore: page.hasMore }
    },
    [state.activeProjectId, state.projectsById],
  )

  const loadDefectsPage = useCallback(
    async (opts: {
      limit: number
      offset: number
    }): Promise<{ defects: Defect[]; hasMore: boolean }> => {
      const projectId = state.activeProjectId
      if (state.projectsById[projectId]?.source !== 'real') {
        return { defects: [], hasMore: false }
      }
      // Always refetch so Jira type/status/priority/assignee stay live.
      const page = await fetchRealDefectsPage(projectId, {
        limit: opts.limit,
        offset: opts.offset,
      })
      const defects = page.defects.map(realDefectToLocal)
      dispatch({ type: 'SYNC_REAL_PROJECT_DATA', projectId, defects })
      return { defects, hasMore: page.hasMore }
    },
    [state.activeProjectId, state.projectsById],
  )

  const ensureCasesLoaded = useCallback(
    async (caseIds: string[]): Promise<void> => {
      const projectId = state.activeProjectId
      if (state.projectsById[projectId]?.source !== 'real') return
      const have = new Set(latestStateRef.current.cases.map((c) => c.id))
      const missing = caseIds.filter((id) => isRealId(id) && !have.has(id))
      if (missing.length === 0) return
      // Hard cap: a run with thousands of cases must render from snapshots,
      // not N+1 GET /cases/:id. Callers pass the active case only.
      if (missing.length > 25) {
        console.warn(
          `[testlane] ensureCasesLoaded refused ${missing.length} one-by-one case fetches for project ${projectId}`,
        )
        return
      }
      const generation = ++ensureCasesGenerationRef.current
      const requestedProjectId = projectId
      const loaded: Case[] = []
      const concurrency = 8
      for (let i = 0; i < missing.length; i += concurrency) {
        if (generation !== ensureCasesGenerationRef.current) return
        if (latestStateRef.current.activeProjectId !== requestedProjectId) return
        const batch = missing.slice(i, i + concurrency)
        const rows = await Promise.all(
          batch.map((id) =>
            fetchRealCase(requestedProjectId, id).catch((err) => {
              console.warn(`[testlane] Could not load case ${id} for current run:`, err)
              return null
            }),
          ),
        )
        for (const row of rows) {
          if (row) loaded.push(realCaseToLocal(row))
        }
      }
      if (generation !== ensureCasesGenerationRef.current) return
      if (latestStateRef.current.activeProjectId !== requestedProjectId) return
      if (loaded.length > 0) {
        dispatch({ type: 'MERGE_REAL_CASES_PAGE', projectId: requestedProjectId, cases: loaded })
      }
    },
    [state.activeProjectId, state.projectsById],
  )

  /** BUG-370: per-kind bookkeeping of the linked-row lookups, reset when the active project changes. */
  const linkLookupRef = useRef<{
    projectId: string
    requirements: LinkLookupBook
    defects: LinkLookupBook
  }>({ projectId: '', requirements: newLinkLookupBook(), defects: newLinkLookupBook() })

  const ensureLinkedLoaded = useCallback(
    async (
      kind: 'requirements' | 'defects',
      ids: string[],
      opts?: { retry?: boolean },
    ): Promise<{ failed: boolean }> => {
      const projectId = state.activeProjectId
      if (state.projectsById[projectId]?.source !== 'real') return { failed: false }
      if (linkLookupRef.current.projectId !== projectId) {
        linkLookupRef.current = { projectId, requirements: newLinkLookupBook(), defects: newLinkLookupBook() }
      }
      const book = linkLookupRef.current[kind]
      const latest = latestStateRef.current
      const have = kind === 'requirements' ? latest.requirementsById ?? {} : latest.defectsById ?? {}
      const missing = [...new Set(ids)].filter((id) => isRealId(id) && !have[id])
      if (missing.length === 0) return { failed: false }
      if (opts?.retry) {
        for (const id of missing) {
          if (book.failed.has(id)) {
            book.failed.delete(id)
            book.asked.delete(id)
          }
        }
      }
      // Never one request per id, and never the same id twice: a deleted row isn't asked for again.
      const toFetch = missing.filter((id) => !book.asked.has(id))
      const waiting = new Set(missing.flatMap((id) => (book.inFlight.has(id) ? [book.inFlight.get(id)!] : [])))
      if (toFetch.length > 0) {
        for (const id of toFetch) book.asked.add(id)
        // BUG-383: an answer dropped by a project switch was never seen, so its ids are asked for again next time.
        const forgetAsked = () => {
          for (const id of toFetch) book.asked.delete(id)
        }
        const request = (async () => {
          try {
            if (kind === 'requirements') {
              const rows = await fetchRealRequirementsByIds(projectId, toFetch)
              if (latestStateRef.current.activeProjectId !== projectId) {
                forgetAsked()
                return
              }
              if (rows.length > 0) {
                dispatch({ type: 'SYNC_REAL_PROJECT_DATA', projectId, requirements: rows.map(realRequirementToLocal) })
              }
            } else {
              const rows = await fetchRealDefectsByIds(projectId, toFetch)
              if (latestStateRef.current.activeProjectId !== projectId) {
                forgetAsked()
                return
              }
              if (rows.length > 0) {
                dispatch({ type: 'SYNC_REAL_PROJECT_DATA', projectId, defects: rows.map(realDefectToLocal) })
              }
            }
          } catch (err) {
            console.warn(`[testlane] Could not load ${toFetch.length} linked ${kind}:`, err)
            for (const id of toFetch) book.failed.add(id)
          } finally {
            for (const id of toFetch) book.inFlight.delete(id)
          }
        })()
        for (const id of toFetch) book.inFlight.set(id, request)
        waiting.add(request)
      }
      await Promise.all(waiting)
      return { failed: missing.some((id) => book.failed.has(id)) }
    },
    [state.activeProjectId, state.projectsById],
  )

  const ensureRequirementsLoaded = useCallback(
    (ids: string[], opts?: { retry?: boolean }) => ensureLinkedLoaded('requirements', ids, opts),
    [ensureLinkedLoaded],
  )

  const ensureDefectsLoaded = useCallback(
    (ids: string[], opts?: { retry?: boolean }) => ensureLinkedLoaded('defects', ids, opts),
    [ensureLinkedLoaded],
  )

  const ensureRunByKey = useCallback(
    async (runKey: string): Promise<DemoRun | null> => {
      const projectId = state.activeProjectId
      const cached = latestStateRef.current.runs.find(
        (r) => r.projectId === projectId && r.runKey === runKey,
      )
      if (cached) return cached
      if (state.projectsById[projectId]?.source !== 'real') return null
      let before: string | undefined
      let beforeId: string | undefined
      for (;;) {
        const page = await loadRunsPage({ limit: 100, before, beforeId })
        const match = page.runs.find((r) => r.runKey === runKey)
        if (match) return match
        // WI-49: the compound cursor moves on even when a page shares one createdAt second.
        if (!page.hasMore || !page.nextBefore) return null
        if (page.nextBefore === before && page.nextBeforeId === beforeId) return null
        before = page.nextBefore
        beforeId = page.nextBeforeId
      }
    },
    [loadRunsPage, state.activeProjectId, state.projectsById],
  )

  // Whether the real backend is present at all (users are global, not
  // per-project — any registered real project implies a live API + session).
  const hasRealBackend = useMemo(
    () => Object.values(state.projectsById).some((p) => p.source === 'real'),
    [state.projectsById],
  )

  // Custom-field definitions are fully server-authoritative. Unlike the
  // older users/roles compatibility sync, a successful empty response must
  // clear the seeded/localStorage catalog rather than preserve local rows.
  useEffect(() => {
    if (!realProjectsLoaded || !hasRealBackend) return
    let cancelled = false
    const projectId = state.activeProjectId
    fetchRealCustomFields()
      .then((fields) => ({ fields, scopeProjectId: undefined as string | undefined }))
      .catch(async (adminError) => {
        try {
          const fields = await fetchProjectCustomFields(projectId)
          return { fields, scopeProjectId: projectId }
        } catch (projectError) {
          console.warn(
            '[testlane] Could not sync custom fields from either catalog endpoint:',
            { adminError, projectError },
          )
          throw projectError
        }
      })
      .then(({ fields, scopeProjectId }) => {
        if (!cancelled) {
          dispatch({
            type: 'admin/syncCustomFields',
            payload: { fields, scopeProjectId },
          })
        }
      })
      .catch(() => undefined)
    if (isRealId(projectId)) {
      fetchProjectCustomFields(projectId)
        .then((fields) => {
          if (cancelled) return
          dispatch({
            type: 'UPDATE_ACTIVE_CUSTOM_FIELDS',
            projectId,
            activeCustomFieldIds: fields.filter((field) => field.active).map((field) => field.id),
          })
        })
        .catch((err) => {
          console.warn('[testlane] Could not sync project custom-field activation:', err)
        })
    }
    return () => {
      cancelled = true
    }
  }, [realProjectsLoaded, hasRealBackend, state.activeProjectId])

  const activeProject = useMemo(
    () => getActiveProject(state) ?? Object.values(state.projectsById)[0],
    [state],
  )
  // Perf: deps narrowed to the slices each selector actually reads, so e.g.
  // recording a run result doesn't rebuild the cases/folders/plans arrays
  // (and everything memoized on them downstream).
  /* eslint-disable react-hooks/exhaustive-deps */
  const projects = useMemo(() => listProjects(state), [state.projectsById])
  const activeFolders = useMemo(() => listActiveProjectFolders(state), [state.folders, state.activeProjectId])
  const activeCases = useMemo(() => listActiveProjectTestCases(state), [state.cases, state.activeProjectId])
  const folderCountProjectId =
    folderCountSnapshot?.projectId === state.activeProjectId ? folderCountSnapshot.projectId : null
  const folderCaseCounts =
    folderCountProjectId && folderCountSnapshot
      ? folderCountSnapshot.byFolderId
      : EMPTY_FOLDER_COUNTS
  const projectCaseCount =
    folderCountProjectId && folderCountSnapshot ? folderCountSnapshot.totalCount : 0
  const casesById = useMemo(() => {
    const map = new Map<string, Case>()
    for (const testCase of activeCases) map.set(testCase.id, testCase)
    return map
  }, [activeCases])
  const activeRuns = useMemo(() => listActiveProjectRuns(state), [state.runs, state.activeProjectId])
  const activePlans = useMemo(() => listActiveProjectPlans(state), [state.plansById, state.activeProjectId])
  const archivedPlans = useMemo(() => listArchivedProjectPlans(state), [state.plansById, state.activeProjectId])
  const activeRequirements = useMemo(() => listActiveProjectRequirements(state), [state.requirementsById, state.activeProjectId])
  const activeDefects = useMemo(() => listActiveProjectDefects(state), [state.defectsById, state.activeProjectId])
  const activeSavedReports = useMemo(() => listActiveProjectSavedReports(state), [state.savedReportsById, state.activeProjectId])
  const activeExports = useMemo(() => listActiveProjectExports(state), [state.exportsById, state.activeProjectId])
  const activeScheduledRuns = useMemo(() => listActiveProjectScheduledRuns(state), [state.scheduledRunsById, state.activeProjectId])
  /* eslint-enable react-hooks/exhaustive-deps */
  const currentRun = useMemo(() => getCurrentRun(state), [state])
  const currentActor = useMemo(() => {
    const id = state.currentActorUserId ?? SEED_ADMIN_USER_ID
    return state.adminSettings.users.find((u) => u.id === id) ?? state.adminSettings.users[0]
  }, [state])

  const getCase = useCallback(
    (caseId: string) => casesById.get(caseId),
    [casesById],
  )

  const addCase = useCallback(
    async (
      data: Omit<Case, 'id' | 'updatedAt' | 'createdAt' | 'projectId'>,
      options?: { creationSource?: 'quick_create' | 'duplicate' | 'copy' },
    ): Promise<string | null> => {
      const projectId = state.activeProjectId
      try {
        const real = await createRealCase(
          projectId,
          localCaseToCreateBody(
            { ...data, folderId: data.folderId ?? null },
            (fid) => (isRealId(fid) ? fid : undefined),
            options?.creationSource ? { creationSource: options.creationSource } : undefined,
          ),
        )
        const created = realCaseToLocal(real)
        dispatch({
          type: 'ADD_CASE',
          case: {
            ...created,
            generalComments: data.generalComments ?? [],
            customFieldValues: data.customFieldValues ?? {},
            // requirementIds are server-owned (Phase D) — a fresh case has none;
            // `created` already carries the server's (empty) list.
            references: data.references,
          },
        })
        invalidateCasesPages(projectId)
        setLastCreatedCase({
          projectId,
          caseId: created.id,
          folderId: created.folderId ?? null,
          creationSource: options?.creationSource,
        })
        void refreshFolderCounts()
        return created.id
      } catch (err) {
        notifyError(`Couldn't create test case: ${errMsg(err)}`)
        return null
      }
    },
    [state.activeProjectId, notifyError, refreshFolderCounts, invalidateCasesPages],
  )

  const updateCase = useCallback(
    async (caseId: string, patch: Partial<Case>): Promise<boolean> => {
      const projectId = state.activeProjectId
      const body = localCasePatchToUpdateBody(patch, (fid) => (isRealId(fid) ? fid : undefined))
      try {
        // WI-46: custom field values go in the same PATCH as the rest (one transaction on the server).
        if (body) await updateRealCase(projectId, caseId, body)
        dispatch({ type: 'UPDATE_CASE', caseId, patch })
        return true
      } catch (err) {
        notifyError(`Couldn't save test case: ${errMsg(err)}`)
        return false
      }
    },
    [state.activeProjectId, notifyError],
  )

  const replaceCase = useCallback(
    async (caseItem: Case): Promise<boolean> => {
      const projectId = state.activeProjectId
      // WI-46: one PATCH carries the custom field values with everything else, so a refused save
      // writes nothing. The values go only when they differ from the cached case: a stale or empty
      // map is never sent over values the user didn't touch.
      const cached = latestStateRef.current.cases.find((c) => c.id === caseItem.id)
      const fieldValuesChanged = !sameCustomFieldValues(caseItem.customFieldValues, cached?.customFieldValues)
      const { customFieldValues: _draftValues, ...withoutFieldValues } = caseItem
      const body = localCasePatchToUpdateBody(
        fieldValuesChanged ? caseItem : withoutFieldValues,
        (fid) => (isRealId(fid) ? fid : undefined),
      )
      try {
        const updated = body ? await updateRealCase(projectId, caseItem.id, body) : null
        // Server captures case_versions on content edits — skip local append.
        // BUG-199: take the steps the server saved, so a step added here keeps its new ID (and its
        // step comments) on the next Save instead of going back as a new step. WI-135: and its
        // template and Text blocks (a switch to Text answers with no steps).
        // WI-46 rider: and the comments, so a removed step's comments show as general comments at once.
        const saved = updated ? realCaseToLocal(updated) : null
        dispatch({
          type: 'REPLACE_CASE',
          case: {
            ...caseItem,
            // realCaseToLocal leaves custom field values empty: take the response's own map.
            customFieldValues: updated?.customFieldValues ?? caseItem.customFieldValues,
            ...(saved
              ? {
                  steps: saved.steps,
                  generalComments: saved.generalComments,
                  template: saved.template,
                  stepsText: saved.stepsText,
                  expectedResultText: saved.expectedResultText,
                }
              : {}),
          },
          recordVersion: false,
        })
        if (isRealId(caseItem.id)) {
          const versions = await fetchRealCaseVersions(projectId, caseItem.id)
          dispatch({
            type: 'SET_CASE_VERSIONS',
            caseId: caseItem.id,
            versions: versions.map(realCaseVersionToLocal),
          })
        }
        return true
      } catch (err) {
        notifyError(`Couldn't save test case: ${errMsg(err)}`)
        return false
      }
    },
    [state.activeProjectId, notifyError],
  )

  const deleteCase = useCallback(
    (caseId: string) => {
      const projectId = state.activeProjectId
      void (async () => {
        // Server-side this recycles rather than hard-deletes (documented
        // behavior difference — see TestCaseService.ts's file header).
        await archiveRealCase(projectId, caseId)
        dispatch({ type: 'DELETE_CASE', caseId })
        invalidateCasesPages(projectId)
        await refreshFolderCounts()
        const rows = await fetchRealRecycleBin(projectId)
        setRecycleBinRows(rows)
      })().catch((err) => notifyError(`Couldn't delete test case: ${errMsg(err)}`))
    },
    [state.activeProjectId, notifyError, invalidateCasesPages, refreshFolderCounts],
  )

  const recycleCases = useCallback(
    async (
      caseIds: string[],
      scope?: CaseBulkScope,
      onJobProgress?: (job: BulkJobView) => void,
    ): Promise<boolean> => {
      const projectId = state.activeProjectId
      const realIds = caseIds.filter(isRealId)
      if (!scope && realIds.length === 0) return true
      try {
        const data = await bulkUpdateRealCases(projectId, {
          action: 'recycle',
          ...(scope ? { scope } : { caseIds: realIds }),
        })
        const job = await awaitQueuedBulkJob(data, { onProgress: onJobProgress })
        const outcome = bulkCasesOutcome(data, job)
        for (const caseId of outcome.changedIds ?? []) dispatch({ type: 'DELETE_CASE', caseId })
        invalidateCasesPages(projectId)
        setCasesMutationEpoch((n) => n + 1)
        await refreshFolderCounts()
        // Once, not per case.
        setRecycleBinRows(await fetchRealRecycleBin(projectId))
        notifyInfo(bulkDeleteResultMessage(outcome))
        return true
      } catch (err) {
        notifyError(`Couldn't delete test cases: ${errMsg(err)}`)
        return false
      }
    },
    [state.activeProjectId, notifyError, notifyInfo, invalidateCasesPages, refreshFolderCounts],
  )

  const restoreRecycledCases = useCallback(
    async (
      caseIds: string[],
      scope?: { recycleBin: true },
      onJobProgress?: (job: BulkJobView) => void,
    ): Promise<boolean> => {
      const projectId = state.activeProjectId
      const realIds = caseIds.filter(isRealId)
      if (!scope && realIds.length === 0) return true
      try {
        const data = await bulkUpdateRealCases(projectId, {
          action: 'restore_recycled',
          ...(scope ? { scope } : { caseIds: realIds }),
        })
        const job = await awaitQueuedBulkJob(data, { onProgress: onJobProgress })
        const outcome = bulkCasesOutcome(data, job)
        invalidateCasesPages(projectId)
        setCasesMutationEpoch((n) => n + 1)
        await refreshFolderCounts()
        notifyInfo(`Restored ${outcome.count.toLocaleString('en-US')} case${outcome.count === 1 ? '' : 's'}.`)
        return true
      } catch (err) {
        notifyError(`Couldn't restore test cases: ${errMsg(err)}`)
        return false
      }
    },
    [state.activeProjectId, notifyError, notifyInfo, invalidateCasesPages, refreshFolderCounts],
  )

  const fetchRecycleBin = useCallback(async (projectId: string) => {
    if (!isRealId(projectId)) {
      setRecycleBinRows([])
      return
    }
    try {
      const rows = await fetchRealRecycleBin(projectId)
      setRecycleBinRows(rows)
    } catch (err) {
      notifyError(`Couldn't load recycle bin: ${errMsg(err)}`)
    }
  }, [notifyError])

  const restoreCase = useCallback(
    async (caseId: string): Promise<boolean> => {
      const projectId = state.activeProjectId
      try {
        const { movedToNoFolder } = await restoreRealCase(projectId, caseId)
        const real = await fetchRealCase(projectId, caseId)
        dispatch({ type: 'RESTORE_CASE', case: realCaseToLocal(real) })
        setRecycleBinRows((prev) => prev.filter((row) => row.entityId !== caseId))
        invalidateCasesPages(projectId)
        await refreshFolderCounts()
        notifyInfo(
          movedToNoFolder
            ? 'Restored test case to No folder: its folder is in the Recycle Bin.'
            : 'Restored test case.',
        )
        return true
      } catch (err) {
        notifyError(`Couldn't restore test case: ${errMsg(err)}`)
        return false
      }
    },
    [state.activeProjectId, notifyError, notifyInfo, invalidateCasesPages, refreshFolderCounts],
  )

  const restoreFolder = useCallback(
    async (folderId: string): Promise<boolean> => {
      const projectId = state.activeProjectId
      try {
        const data = await restoreRealFolder(projectId, folderId)
        // WI-163: the cases deleted with the folder come back too; 1,000 or more through a job.
        const job = isQueuedBulkJob(data) ? await awaitQueuedBulkJob(data) : null
        const restoredCases = isQueuedBulkJob(data) ? (job?.progressPayload?.changedCount ?? 0) : data.restoredCaseCount
        await refreshActiveProjectCasesAndFolders()
        invalidateCasesPages(projectId)
        setCasesMutationEpoch((n) => n + 1)
        await refreshFolderCounts()
        await fetchRecycleBin(projectId)
        notifyInfo(
          restoredCases > 0
            ? `Restored folder and ${formatCount(restoredCases)} test case${restoredCases === 1 ? '' : 's'}.`
            : 'Restored folder.',
        )
        return true
      } catch (err) {
        notifyError(`Couldn't restore folder: ${errMsg(err)}`)
        return false
      }
    },
    [
      state.activeProjectId,
      notifyError,
      notifyInfo,
      refreshActiveProjectCasesAndFolders,
      invalidateCasesPages,
      refreshFolderCounts,
      fetchRecycleBin,
    ],
  )

  const dropRecycleRow = useCallback((entityId: string) => {
    setRecycleBinRows((prev) => prev.filter((row) => row.entityId !== entityId))
  }, [])

  const purgeCaseNow = useCallback(
    async (caseId: string): Promise<boolean> => {
      const projectId = state.activeProjectId
      try {
        const result = await purgeRealRecycleBinItem(projectId, 'test_case', caseId)
        // G7: deleted for good (ALLOW_TRUE_PURGE), else it stays archived and returns to the Archive view.
        if (result.deleted) {
          dispatch({ type: 'DELETE_CASE', caseId })
          dropRecycleRow(caseId)
          invalidateCasesPages(projectId)
          notifyInfo('Permanently deleted the test case.')
          return true
        }
        const real = await fetchRealCase(projectId, caseId)
        dispatch({ type: 'RESTORE_CASE', case: realCaseToLocal(real) })
        dropRecycleRow(caseId)
        invalidateCasesPages(projectId)
        notifyInfo('Purged test case from the Recycle Bin. It stays archived.')
        return true
      } catch (err) {
        notifyError(`Couldn't purge test case: ${errMsg(err)}`)
        return false
      }
    },
    [state.activeProjectId, dropRecycleRow, invalidateCasesPages, notifyError, notifyInfo],
  )

  const purgeFolderNow = useCallback(
    async (folderId: string): Promise<boolean> => {
      const projectId = state.activeProjectId
      try {
        await purgeRealRecycleBinItem(projectId, 'folder', folderId)
        dropRecycleRow(folderId)
        notifyInfo('Permanently deleted the folder.')
        return true
      } catch (err) {
        notifyError(`Couldn't purge folder: ${errMsg(err)}`)
        return false
      }
    },
    [state.activeProjectId, dropRecycleRow, notifyError, notifyInfo],
  )

  const purgePlanNow = useCallback(
    async (planId: string): Promise<boolean> => {
      const projectId = state.activeProjectId
      try {
        await purgeRealRecycleBinItem(projectId, 'test_plan', planId)
        dropRecycleRow(planId)
        notifyInfo('Permanently deleted the test plan.')
        return true
      } catch (err) {
        notifyError(`Couldn't purge test plan: ${errMsg(err)}`)
        return false
      }
    },
    [state.activeProjectId, dropRecycleRow, notifyError, notifyInfo],
  )

  const purgeRunNow = useCallback(
    async (runId: string): Promise<boolean> => {
      const projectId = state.activeProjectId
      try {
        const result = await purgeRealRecycleBinItem(projectId, 'test_run', runId)
        if (result.jobId) {
          // G7 (D-a): a large run leaves the bin at once; its run_purge job deletes it in the background.
          const name = recycleBinRows.find((row) => row.entityId === runId)?.name ?? ''
          const ref = name.split(' — ')[0] || 'the test run'
          dispatch({ type: 'DELETE_RUN', runId })
          dropRecycleRow(runId)
          invalidateRunsPages(projectId)
          notifyInfo(`Permanently deleting test run ${ref} in the background. Watch the bell for progress.`)
          return true
        }
        if (result.deleted) {
          // G7: gone for good; its results no longer count in the cases' Last result.
          dispatch({ type: 'DELETE_RUN', runId })
          dropRecycleRow(runId)
          invalidateRunsPages(projectId)
          invalidateCasesPages(projectId)
          notifyInfo('Permanently deleted the test run.')
          return true
        }
        dispatch({ type: 'END_RUN_RECYCLE', runId })
        dropRecycleRow(runId)
        notifyInfo('Purged test run from the Recycle Bin. It stays archived.')
        return true
      } catch (err) {
        notifyError(`Couldn't purge test run: ${errMsg(err)}`)
        return false
      }
    },
    [state.activeProjectId, dropRecycleRow, invalidateCasesPages, invalidateRunsPages, notifyError, notifyInfo, recycleBinRows],
  )

  const recycleBinNoun: Record<RecycleBinListItem['entityType'], string> = {
    test_case: 'test case',
    folder: 'folder',
    test_run: 'test run',
    test_plan: 'test plan',
  }

  const notifyRecycleBinBulk = useCallback(
    (
      action: 'restore' | 'purge',
      entityType: RecycleBinListItem['entityType'],
      succeeded: string[],
      failed: RecycleBinBulkItemFailure[],
      namesById?: Record<string, string>,
      reloaded = false,
      /** G7 (D-a): large runs queued for deletion in the background. */
      jobCount = 0,
      /** BUG-495: restored runs the automation retention job had moved, now pinned. */
      pinned: string[] = [],
    ) => {
      const noun = recycleBinNoun[entityType]
      // WI-45: after a request that failed part-way the bin was reloaded to show what really happened.
      const reloadNote = reloaded ? ' The Recycle Bin was reloaded.' : ''
      const nameOf = (id: string) =>
        namesById?.[id] ?? recycleBinRows.find((row) => row.entityId === id)?.name ?? id
      const failPreview = failed
        .slice(0, 3)
        .map((item) => `${nameOf(item.entityId)} — ${item.message}`)
        .join('; ')
      const extra = failed.length > 3 ? ` and ${failed.length - 3} more` : ''
      const verb = action === 'restore' ? 'Restored' : 'Purged'
      const jobNote =
        jobCount > 0 ? ` ${jobCount} large run${jobCount === 1 ? ' is' : 's are'} being deleted in the background.` : ''
      const pinNote =
        pinned.length === 1
          ? ` "${nameOf(pinned[0]!)}" is pinned now, so automation retention keeps it.`
          : pinned.length > 1
            ? ` ${pinned.length} of them are pinned now, so automation retention keeps them.`
            : ''
      if (failed.length === 0) {
        notifyInfo(`${verb} ${succeeded.length} ${noun}${succeeded.length === 1 ? '' : 's'}.${jobNote}${pinNote}`)
        return
      }
      if (succeeded.length === 0) {
        notifyError(`Couldn't ${action} ${noun}s: ${failPreview}${extra}${reloadNote}`)
        return
      }
      notifyError(`${verb} ${succeeded.length} of ${succeeded.length + failed.length}.${jobNote}${pinNote} Failed: ${failPreview}${extra}${reloadNote}`)
    },
    [notifyError, notifyInfo, recycleBinRows],
  )

  const applyRecycleBinSuccess = useCallback(
    async (
      action: 'restore' | 'purge',
      entityType: RecycleBinListItem['entityType'],
      succeeded: string[],
      /** Purge only: the server deleted the rows for good (G7, ALLOW_TRUE_PURGE). */
      deleted = false,
    ) => {
      const projectId = state.activeProjectId
      const done = new Set(succeeded)
      setRecycleBinRows((prev) => prev.filter((row) => !done.has(row.entityId)))
      if (action === 'purge' && deleted && (entityType === 'test_case' || entityType === 'test_run')) {
        for (const id of succeeded) {
          dispatch(entityType === 'test_case' ? { type: 'DELETE_CASE', caseId: id } : { type: 'DELETE_RUN', runId: id })
        }
        if (entityType === 'test_run') invalidateRunsPages(projectId)
        invalidateCasesPages(projectId)
        return
      }
      if (entityType === 'test_run') {
        if (action === 'restore') {
          // BUG-174: a restored run returns to the status it had before Delete
          // (Active, Closed or Archived), which the bulk result doesn't
          // carry. Refetch the run list rather than assume Closed; a restored run
          // past the first page arrives when the list pages to it.
          invalidateRunsPages(projectId)
          await loadRunsPage({ limit: RUNS_EAGER_PAGE_SIZE }).catch(() => undefined)
        } else {
          for (const runId of succeeded) dispatch({ type: 'END_RUN_RECYCLE', runId })
        }
      }
      if (entityType === 'test_case') {
        invalidateCasesPages(projectId)
        if (action === 'restore') await refreshFolderCounts()
      }
      if (entityType === 'folder' && action === 'restore') {
        await refreshActiveProjectCasesAndFolders()
        invalidateCasesPages(projectId)
        await refreshFolderCounts()
      }
      if (entityType === 'test_plan' && action === 'restore') {
        invalidatePlansPages(projectId)
      }
    },
    [
      invalidateCasesPages,
      invalidatePlansPages,
      invalidateRunsPages,
      loadRunsPage,
      refreshActiveProjectCasesAndFolders,
      refreshFolderCounts,
      state.activeProjectId,
    ],
  )

  // WI-45: a timed-out or failed request may still have finished on the server; show the bin as it is.
  const reloadRecycleBinAfterFailure = useCallback(
    async (projectId: string, entityType: RecycleBinListItem['entityType']) => {
      if (entityType === 'test_case') invalidateCasesPages(projectId)
      await fetchRecycleBin(projectId)
    },
    [fetchRecycleBin, invalidateCasesPages],
  )

  const restoreRecycleBinItems = useCallback(
    async (
      entityType: RecycleBinListItem['entityType'],
      entityIds: string[],
      namesById?: Record<string, string>,
    ): Promise<{ succeeded: string[]; failed: RecycleBinBulkItemFailure[] }> => {
      const projectId = state.activeProjectId
      if (entityIds.length === 0) return { succeeded: [], failed: [] }
      try {
        const result = await restoreRealRecycleBinItems(projectId, entityType, entityIds)
        if (result.succeeded.length > 0) {
          await applyRecycleBinSuccess('restore', entityType, result.succeeded)
        }
        if (result.incomplete) await reloadRecycleBinAfterFailure(projectId, entityType)
        notifyRecycleBinBulk(
          'restore',
          entityType,
          result.succeeded,
          result.failed,
          namesById,
          result.incomplete,
          0,
          result.pinned ?? [],
        )
        return { succeeded: result.succeeded, failed: result.failed }
      } catch (err) {
        await reloadRecycleBinAfterFailure(projectId, entityType)
        notifyError(`Couldn't restore ${recycleBinNoun[entityType]}s: ${errMsg(err)}`)
        return { succeeded: [], failed: entityIds.map((entityId) => ({ entityId, code: 'REQUEST_FAILED', message: errMsg(err) })) }
      }
    },
    [applyRecycleBinSuccess, notifyError, notifyRecycleBinBulk, reloadRecycleBinAfterFailure, state.activeProjectId],
  )

  const purgeRecycleBinItems = useCallback(
    async (
      entityType: RecycleBinListItem['entityType'],
      entityIds: string[],
      namesById?: Record<string, string>,
    ): Promise<{ succeeded: string[]; failed: RecycleBinBulkItemFailure[] }> => {
      const projectId = state.activeProjectId
      if (entityIds.length === 0) return { succeeded: [], failed: [] }
      try {
        const result = await purgeRealRecycleBinItems(projectId, entityType, entityIds)
        if (result.succeeded.length > 0) {
          await applyRecycleBinSuccess('purge', entityType, result.succeeded, result.deleted)
        }
        if (result.incomplete) await reloadRecycleBinAfterFailure(projectId, entityType)
        notifyRecycleBinBulk('purge', entityType, result.succeeded, result.failed, namesById, result.incomplete, result.jobs.length)
        return { succeeded: result.succeeded, failed: result.failed }
      } catch (err) {
        await reloadRecycleBinAfterFailure(projectId, entityType)
        notifyError(`Couldn't purge ${recycleBinNoun[entityType]}s: ${errMsg(err)}`)
        return { succeeded: [], failed: entityIds.map((entityId) => ({ entityId, code: 'REQUEST_FAILED', message: errMsg(err) })) }
      }
    },
    [applyRecycleBinSuccess, notifyError, notifyRecycleBinBulk, reloadRecycleBinAfterFailure, state.activeProjectId],
  )

  // Push a run lifecycle change (seal/reopen/archive) to the real API. Resolves true once the
  // server accepted it and apply() has run, false after the error toast (BUG-275).
  const pushRunStatus = useCallback(
    (
      projectId: string,
      runId: string,
      status: 'active' | 'sealed' | 'archived',
      apply: () => void,
    ): Promise<boolean> => {
      if (!isRealId(runId)) {
        // Local-only (ad-hoc) run — nothing to persist remotely.
        apply()
        return Promise.resolve(true)
      }
      return (async () => {
        await updateRealRun(runId, { projectId, status })
        apply()
        return true
      })().catch((err) => {
        notifyError(`Couldn't update run: ${errMsg(err)}`)
        return false
      })
    },
    [notifyError],
  )

  const updateExecution = useCallback(
    (caseId: string, patch: Partial<CaseExecution>, target?: { runId: string; testRunCaseId: string }): boolean => {
      const runId = target?.runId ?? getActiveProjectCurrentRunId(state)
      if (!runId || !runIsMutable(state, runId)) return false
      // BUG-187: a real run case with no server id is refused before anything is shown as
      // recorded (status, notes and steps alike), never kept locally only. The row's own id must
      // agree with the run's case map: a row still showing from the run just switched away from
      // carries another run's id, and is refused rather than sent to this run.
      const mappedRunCaseId = isRealId(runId) ? runCaseIdsRef.current.get(runId)?.[caseId] : undefined
      const testRunCaseId = target && target.testRunCaseId !== mappedRunCaseId ? undefined : mappedRunCaseId
      if (isRealId(runId) && !testRunCaseId) {
        notifyError('Result not saved — this case is not synced yet. Reload the run and try again.')
        return false
      }
      // OPTIMISTIC — the one exception to wait-for-server: P/F/B/S recording
      // must keep its keyboard-speed feel. Rolls back to the previous
      // execution state if the API rejects the write.
      const prevExecution = findRunById(state, runId)?.executions[caseId]
      dispatch({
        type: 'UPDATE_RUN_EXECUTION',
        runId,
        caseId,
        patch,
        actorName: sessionActorName,
        actorId: sessionActorId,
      })

      if (!isRealId(runId) || !testRunCaseId) return true // local-only ad-hoc run

      // Case-level result write (status/comment) — optimistic with rollback.
      if (patch.status !== undefined || patch.resultNotes !== undefined) {
        // BUG-468: a note alone is a comment-only write, so the server keeps the result's executor, time and duration.
        const body =
          patch.status === undefined
            ? { comment: patch.resultNotes ?? null }
            : {
                status: toRealResultStatus(patch.status),
                ...(patch.resultNotes !== undefined ? { comment: patch.resultNotes ?? null } : {}),
              }
        recordRealCaseResult(runId, testRunCaseId, body).catch((err) => {
          // BUG-560: the merge keeps any key the patch leaves out, and an execution carries
          // `resultNotes` only when the case has a saved comment, so the rollback names the note:
          // the previous one comes back (empty when there was none), never the refused typed one.
          dispatch({
            type: 'UPDATE_RUN_EXECUTION',
            runId,
            caseId,
            patch: {
              ...(prevExecution ?? { status: 'Not run' as ExecStatus, stepResults: {} }),
              resultNotes: prevExecution?.resultNotes ?? '',
            },
            actorName: sessionActorName,
            actorId: sessionActorId,
          })
          notifyError(`Result not saved — rolled back: ${errMsg(err)}`)
        })
      }

      // Step-level result writes (new-tables candidate, Phase A). Diff the new
      // stepResults against the previous execution's and POST each changed step
      // by its snapshot id. RUNS-13: optimistic with rollback, parity with the
      // case-level write above — on failure, revert just that step back to its
      // pre-write value (merged against the pre-write stepResults snapshot,
      // same staleness convention the case-level rollback above already uses;
      // UPDATE_RUN_EXECUTION replaces stepResults wholesale, not per-key, so
      // the rollback patch must carry the full object, not just the one key).
      // Toast when a snapshot id is missing (S2-08 / BUG-04) instead of
      // silently dropping the write.
      if (patch.stepResults !== undefined) {
        const snapByStepId = runStepSnapshotIdsRef.current.get(runId)?.[caseId]
        if (!snapByStepId) {
          notifyError(
            'Step result not saved — run step map not ready yet. Wait a moment and try again.',
          )
        } else {
          const prevSteps = prevExecution?.stepResults ?? {}
          // BUG-242: the screen writes a step under both its live id and its snapshot id, so group
          // the changed keys by snapshot id and send one write per snapshot, not one per key.
          const snapshotIds = new Set(Object.values(snapByStepId))
          const bySnapshot = new Map<string, { status: ExecStatus; keys: string[] }>()
          let unresolved = false
          for (const [stepId, stepStatus] of Object.entries(patch.stepResults)) {
            if (prevSteps[stepId] === stepStatus) continue
            const stepSnapshotId =
              snapByStepId[stepId] ?? (snapshotIds.has(stepId) ? stepId : undefined)
            if (!stepSnapshotId) {
              unresolved = true
              continue
            }
            const group = bySnapshot.get(stepSnapshotId)
            if (group) group.keys.push(stepId)
            else bySnapshot.set(stepSnapshotId, { status: stepStatus, keys: [stepId] })
          }
          if (unresolved && bySnapshot.size === 0) {
            notifyError(
              'Step result not saved — this step has no server snapshot (it may have been added after the run was created).',
            )
          }
          for (const [stepSnapshotId, { status: stepStatus, keys }] of bySnapshot) {
            recordRealStepResult(runId, testRunCaseId, stepSnapshotId, {
              status: toRealResultStatus(stepStatus),
            }).catch((err) => {
              const rolledBack = { ...prevSteps }
              for (const key of keys) rolledBack[key] = prevSteps[key] ?? 'Not run'
              dispatch({
                type: 'UPDATE_RUN_EXECUTION',
                runId,
                caseId,
                patch: { stepResults: rolledBack },
                actorName: sessionActorName,
                actorId: sessionActorId,
              })
              notifyError(`Step result not saved — rolled back: ${errMsg(err)}`)
            })
          }
        }
      }
      return true
    },
    [state, notifyError, sessionActorName, sessionActorId],
  )

  // Case comments (step-level + general) are server-backed as of the
  // new-tables candidate Phase C. For a real case we wait for the POST so the
  // comment lands with its real id/author/createdAt (mirrors addCase — the
  // server uses the SESSION actor as author, so the client sends none); for a
  // local-only project case it stays pure client-side, exactly as before.
  const addStepComment = useCallback(
    (caseId: string, stepId: string, body: string, author?: string) => {
      const commentAuthor = author ?? sessionActorName
      const runId = getActiveProjectCurrentRunId(state)
      if (!runId || !runIsMutable(state, runId)) return
      if (isRealId(caseId)) {
        const projectId = state.activeProjectId
        void (async () => {
          const created = await addRealCaseComment(projectId, caseId, { stepId, body })
          dispatch({
            type: 'ADD_STEP_COMMENT',
            caseId,
            stepId,
            author: created.authorName ?? commentAuthor,
            body: created.body,
            id: created.id,
            createdAt: created.createdAt,
          })
        })().catch((err) => notifyError(`Couldn't add comment: ${errMsg(err)}`))
        return
      }
      dispatch({ type: 'ADD_STEP_COMMENT', caseId, stepId, author: commentAuthor, body })
    },
    [state, notifyError, sessionActorName],
  )

  const addGeneralComment = useCallback(
    (caseId: string, body: string, author?: string) => {
      const commentAuthor = author ?? sessionActorName
      const runId = getActiveProjectCurrentRunId(state)
      if (!runId || !runIsMutable(state, runId)) return
      if (isRealId(caseId)) {
        const projectId = state.activeProjectId
        void (async () => {
          const created = await addRealCaseComment(projectId, caseId, { stepId: null, body })
          dispatch({
            type: 'ADD_GENERAL_COMMENT',
            caseId,
            author: created.authorName ?? commentAuthor,
            body: created.body,
            id: created.id,
            createdAt: created.createdAt,
          })
        })().catch((err) => notifyError(`Couldn't add comment: ${errMsg(err)}`))
        return
      }
      dispatch({ type: 'ADD_GENERAL_COMMENT', caseId, author: commentAuthor, body })
    },
    [state, notifyError, sessionActorName],
  )

  const sealRun = useCallback(() => {
    const runId = getActiveProjectCurrentRunId(state)
    if (!runId) return Promise.resolve(false)
    return pushRunStatus(state.activeProjectId, runId, 'sealed', () => dispatch({ type: 'SEAL_RUN', runId }))
  }, [state, pushRunStatus])

  const unsealRun = useCallback(() => {
    const runId = getActiveProjectCurrentRunId(state)
    if (!runId) return Promise.resolve(false)
    return pushRunStatus(state.activeProjectId, runId, 'active', () => dispatch({ type: 'UNSEAL_RUN', runId }))
  }, [state, pushRunStatus])

  const setCurrentRun = useCallback((runId: string) => {
    dispatch({ type: 'SET_CURRENT_RUN', runId })
  }, [])

  const createRun = useCallback(
    async (input: {
      name: string
      description?: string
      caseIds?: string[]
      folderId?: string | null
    }): Promise<{ runKey: string } | null> => {
      const projectId = state.activeProjectId
      // Ad-hoc runs snapshot on the server. Send an explicit id list when the
      // caller passed `caseIds` (including `[]` for a genuinely empty run).
      // Omit the field so the server resolves the whole project (or folderId
      // subtree) — never the paged cache.
      const folderId =
        input.folderId === '__unfiled__' || (input.folderId && isRealId(input.folderId))
          ? input.folderId
          : undefined
      try {
        const created = await createRealRun({
          projectId,
          ...(input.name.trim() ? { name: input.name } : {}),
          ...(input.description?.trim() ? { description: input.description } : {}),
          ...(input.caseIds !== undefined
            ? { caseIds: input.caseIds.filter((id) => isRealId(id)) }
            : folderId
              ? { folderId }
              : {}),
        })
        const detail = await fetchRealRunDetail(created.id, projectId)
        runCaseIdsRef.current.set(
          created.id,
          Object.fromEntries(detail.testRunCases.map((c) => [c.originalTestCaseId, c.testRunCaseId])),
        )
        runStepSnapshotIdsRef.current.set(
          created.id,
          runStepSnapshotMapFromDetail(detail.testRunCases),
        )
        const run = {
          ...realCreatedRunToLocal(created, detail, undefined),
          description: input.description?.trim() || undefined,
        }
        dispatch({ type: 'ADD_RUN', run })
        return { runKey: created.runRef }
      } catch (err) {
        notifyError(`Couldn't create run: ${errMsg(err)}`)
        return null
      }
    },
    [state, notifyError],
  )

  const duplicateRun = useCallback(
    async (runId: string): Promise<{ runKey: string } | null> => {
      const source = findRunById(state, runId)
      if (!source) return null
      const projectId = source.projectId
      try {
        // Plan-backed copies snapshot the plan's CURRENT case list; plan-less
        // copies snapshot the source run's frozen caseOrder directly.
        const hasRealPlan = !!source.planId && isRealId(source.planId)
        const created = await createRealRun({
          projectId,
          name: `${source.name} (copy)`,
          ...(source.description ? { description: source.description } : {}),
          ...(hasRealPlan
            ? { testPlanId: source.planId as string }
            : { caseIds: source.caseOrder.filter((id) => isRealId(id)) }),
          duplicateOf: source.id,
        })
        const detail = await fetchRealRunDetail(created.id, projectId)
        runCaseIdsRef.current.set(
          created.id,
          Object.fromEntries(detail.testRunCases.map((c) => [c.originalTestCaseId, c.testRunCaseId])),
        )
        runStepSnapshotIdsRef.current.set(
          created.id,
          runStepSnapshotMapFromDetail(detail.testRunCases),
        )
        dispatch({
          type: 'ADD_RUN',
          run: {
            ...realCreatedRunToLocal(created, detail, source.planName),
            description: source.description,
          },
        })
        return { runKey: created.runRef }
      } catch (err) {
        notifyError(`Couldn't duplicate run: ${errMsg(err)}`)
        return null
      }
    },
    [state, notifyError],
  )

  const archiveRun = useCallback(
    (runId: string) =>
      pushRunStatus(state.activeProjectId, runId, 'archived', () =>
        dispatch({ type: 'ARCHIVE_RUN', runId }),
      ),
    [state.activeProjectId, pushRunStatus],
  )

  // Close-out Area I: unarchive restores the run to the picker. Server-side
  // the run returns to 'sealed' (archive is sealed-only). TestRunService
  // treats archived→sealed as run.unarchived and keeps original seal metadata
  // (S2-09) — it does not re-stamp sealedAt/sealedBy.
  const unarchiveRun = useCallback(
    (runId: string) =>
      pushRunStatus(state.activeProjectId, runId, 'sealed', () =>
        dispatch({ type: 'UNARCHIVE_RUN', runId }),
      ),
    [state.activeProjectId, pushRunStatus],
  )

  // Close-out Area C: re-run creation. Deliberate divergence from close-out's
  // reducer-local CREATE_RERUN — the re-run is a REAL server run created via
  // the existing ad-hoc create path (createRealRun + caseIds subset, same as
  // duplicateRun); no new spawn logic. Lineage (rerunOf) + seeded assignees
  // stay local at prototype fidelity. Source run is never touched.
  // large-project-pickers task-05: the server builds the re-run from the source run's members (counts, cases
  // and Keep assignees), so a run of any size, or one outside the newest 25, works. Reassign assigns every
  // new run case afterwards, a page at a time.
  const createRerun = useCallback(
    async (input: {
      sourceRunId: string
      projectId: string
      name: string
      description?: string | null
      rerun: Omit<RerunBody, 'sourceRunId' | 'keepAssignees'>
      assignMode: 'keep' | 'reassign'
      reassignTo?: string
    }): Promise<{ runKey: string } | null> => {
      const { projectId } = input
      try {
        const created = await createRealRun({
          projectId,
          name: input.name.trim(),
          ...(input.description ? { description: input.description } : {}),
          rerun: { ...input.rerun, sourceRunId: input.sourceRunId, keepAssignees: input.assignMode === 'keep' },
        })
        if (input.assignMode === 'reassign' && input.reassignTo) {
          const assignedTo = isRealId(input.reassignTo) ? input.reassignTo : nameToUserId(input.reassignTo, rosterByName)
          if (assignedTo) {
            try {
              const testRunCaseIds: string[] = []
              for (let offset = 0; ; offset += 250) {
                const page = await fetchRealRunMembershipsPage(created.id, projectId, { limit: 250, offset })
                testRunCaseIds.push(...page.memberships.map((m) => m.testRunCaseId))
                if (!page.hasMore) break
              }
              // The bulk route takes at most 1,000 run cases per call.
              for (let i = 0; i < testRunCaseIds.length; i += 1000) {
                await bulkAssignRealRunCases(created.id, { projectId, testRunCaseIds: testRunCaseIds.slice(i, i + 1000), assignedTo })
              }
            } catch (assignErr) {
              notifyError(`Re-run created, but assignees were not updated: ${errMsg(assignErr)}`)
            }
          }
        }
        // The run page loads the new run from the server by its key; run lists refetch their page.
        invalidateRunsPages(projectId)
        return { runKey: created.runRef }
      } catch (err) {
        notifyError(`Couldn't create re-run: ${errMsg(err)}`)
        return null
      }
    },
    [notifyError, rosterByName, invalidateRunsPages],
  )

  const deleteRun = useCallback(
    (runId: string) => {
      const projectId = state.activeProjectId
      if (!isRealId(runId)) {
        dispatch({ type: 'DELETE_RUN', runId })
        return
      }
      void (async () => {
        await recycleRealRun(runId, projectId)
        dispatch({ type: 'DELETE_RUN', runId })
        const rows = await fetchRealRecycleBin(projectId)
        setRecycleBinRows(rows)
      })().catch((err) => notifyError(`Couldn't delete run: ${errMsg(err)}`))
    },
    [state.activeProjectId, notifyError],
  )

  const editRun = useCallback(
    (runId: string, patch: Partial<Pick<DemoRun, 'name' | 'description' | 'due' | 'planName'>>) => {
      const projectId = state.activeProjectId
      const body: {
        projectId: string
        title?: string
        description?: string | null
        dueDate?: string | null
      } = { projectId }
      if (patch.name !== undefined && patch.name.trim().length > 0) body.title = patch.name
      if ('description' in patch) body.description = patch.description ?? null
      if ('due' in patch) body.dueDate = patch.due ?? null
      const hasRemoteFields =
        body.title !== undefined || 'description' in body || 'dueDate' in body
      if (!isRealId(runId) || !hasRemoteFields) {
        // planName is local-only; ad-hoc runs are local-only. description is
        // now server-backed (Phase A) and travels in body when the run is real.
        dispatch({ type: 'UPDATE_RUN', runId, patch })
        return
      }
      void (async () => {
        await updateRealRun(runId, body)
        dispatch({ type: 'UPDATE_RUN', runId, patch })
      })().catch((err) => notifyError(`Couldn't save run: ${errMsg(err)}`))
    },
    [state.activeProjectId, notifyError],
  )

  // RUNS-14: real server append (previously refused outright for real runs —
  // see known-bugs.md/audit-findings.md history). Local/temp runs still use
  // the local-only reducer path.
  const addCasesToRun = useCallback(
    async (
      runId: string,
      caseIds: string[],
      scope?: CaseBulkScope,
      onJobProgress?: (job: BulkJobView) => void,
      resultLabel?: string,
      selection?: CaseSelectionBody,
    ): Promise<AddCasesToRunCounts | null> => {
      const run = findRunById(state, runId)
      if (!run) return null

      if (!isRealId(runId)) {
        dispatch({
          type: 'ADD_CASES_TO_RUN',
          runId,
          caseIds,
          actorName: sessionActorName,
          actorId: sessionActorId,
        })
        return { addedCount: caseIds.length, alreadyPresentCount: 0, skippedMissingRequired: { count: 0, refs: [] }, skippedUnavailable: 0 }
      }

      const realCaseIds = caseIds.filter((id) => isRealId(id))
      if (!scope && !selection && realCaseIds.length === 0) {
        notifyError('None of the selected cases exist on the server yet — try again in a moment.')
        return null
      }

      try {
        const data = await addRealCasesToRun(runId, {
          projectId: run.projectId,
          ...(selection ? { selection } : scope ? { scope } : { caseIds: realCaseIds }),
        })
        const job = await awaitQueuedBulkJob(data, { onProgress: onJobProgress })
        // A job reports the same counts in its final progress (large-project-pickers task-02).
        const p = job?.progressPayload
        const counts: AddCasesToRunCounts = job
          ? {
              addedCount: p?.addedCount ?? p?.processed ?? 0,
              alreadyPresentCount: p?.alreadyPresentCount ?? 0,
              skippedMissingRequired: p?.skippedMissingRequired ?? { count: 0, refs: [] },
              skippedUnavailable: p?.skippedUnavailable ?? 0,
            }
          : (data as AddCasesToRunCounts)
        if (resultLabel) {
          const added = counts.addedCount
          const notes = [
            counts.alreadyPresentCount > 0 ? `${counts.alreadyPresentCount.toLocaleString('en-US')} already in the run` : '',
            counts.skippedMissingRequired.count > 0
              ? `${counts.skippedMissingRequired.count.toLocaleString('en-US')} skipped for unfilled required fields`
              : '',
          ].filter(Boolean)
          notifyInfo(
            `Added ${added.toLocaleString('en-US')} case${added === 1 ? '' : 's'} to ${resultLabel}` +
              (notes.length ? ` (${notes.join('; ')})` : '') + '.',
          )
        }
        // large-project-pickers task-02: no refetch of whole runs here. The run page refreshes its summary
        // and the membership page it shows (onAdded); run lists refetch their page.
        invalidateRunsPages(run.projectId)
        return counts
      } catch (err) {
        notifyError(`Couldn't add cases to run: ${errMsg(err)}`)
        return null
      }
    },
    [state, notifyError, notifyInfo, invalidateRunsPages],
  )

  // Run-level assignment (Task 9 extension) — real runs only; DemoRun.assignees
  // is server-backed and has no local/demo-run equivalent.
  const setRunAssignees = useCallback(
    async (runId: string, assigneeIds: string[]): Promise<void> => {
      const run = findRunById(state, runId)
      if (!run || !isRealId(runId)) return

      try {
        // BUG-217: the POST answers with the run's assignees; no run list refetch.
        const { assignees } = await setRealRunAssignees(runId, run.projectId, assigneeIds)
        const latest = findRunById(latestStateRef.current, runId) ?? run
        dispatch({ type: 'SYNC_REAL_RUN', run: { ...latest, assignees } })
        invalidateRunsPages(run.projectId)
      } catch (err) {
        notifyError(`Couldn't update run assignees: ${errMsg(err)}`)
      }
    },
    [state, notifyError, invalidateRunsPages],
  )

  // Per-case run assignee (BUG-29). Separate from updateExecution's status path.
  // Optimistic UI + server write via bulkAssignRealRunCases; local-only runs stay reducer-only.
  const assignRunCases = useCallback(
    async (
      caseIds: string[],
      assignee: string,
      options?: { userId?: string | null; onSent?: () => void },
    ): Promise<void> => {
      const runId = getActiveProjectCurrentRunId(state)
      if (!runId || !runIsMutable(state, runId) || caseIds.length === 0) return

      const trimmed = assignee.trim()
      const assigneePatch = trimmed ? trimmed : undefined
      const prevByCase = new Map(
        caseIds.map((caseId) => [caseId, findRunById(state, runId)?.executions[caseId]]),
      )

      // BUG-187: on a real run only cases with a server id are assigned; an unmapped case is
      // refused before anything shows the new assignee.
      const realRun = isRealId(runId)
      const caseIdMap = realRun ? runCaseIdsRef.current.get(runId) : undefined
      const testRunCaseIds: string[] = []
      const mappedCaseIds: string[] = []
      if (realRun) {
        for (const caseId of caseIds) {
          const trcId = caseIdMap?.[caseId]
          if (!trcId) continue
          testRunCaseIds.push(trcId)
          mappedCaseIds.push(caseId)
        }
        const unmapped = caseIds.length - mappedCaseIds.length
        if (unmapped > 0) {
          notifyError(
            `Assignee not saved for ${unmapped} case${unmapped === 1 ? '' : 's'} — they are not synced yet. Reload the run and try again.`,
          )
        }
        if (mappedCaseIds.length === 0) return
      }

      for (const caseId of realRun ? mappedCaseIds : caseIds) {
        dispatch({
          type: 'UPDATE_RUN_EXECUTION',
          runId,
          caseId,
          patch: { assignee: assigneePatch },
          actorName: sessionActorName,
          actorId: sessionActorId,
        })
      }

      if (!realRun) {
        options?.onSent?.()
        return
      }

      let assignedTo: string | null
      if (options && 'userId' in options) {
        assignedTo = options.userId ?? null
      } else if (!trimmed) {
        assignedTo = null
      } else {
        assignedTo = nameToUserId(trimmed, rosterByName)
        if (!assignedTo) {
          for (const caseId of mappedCaseIds) {
            const prev = prevByCase.get(caseId)
            dispatch({
              type: 'UPDATE_RUN_EXECUTION',
              runId,
              caseId,
              patch: { assignee: prev?.assignee },
              actorName: sessionActorName,
              actorId: sessionActorId,
            })
          }
          notifyError(`Couldn't assign — unknown user "${trimmed}" (not in the project roster).`)
          return
        }
      }

      const projectId = findRunById(state, runId)?.projectId ?? state.activeProjectId
      options?.onSent?.()
      try {
        await bulkAssignRealRunCases(runId, {
          projectId,
          testRunCaseIds,
          assignedTo,
        })
      } catch (err) {
        for (const caseId of mappedCaseIds) {
          const prev = prevByCase.get(caseId)
          dispatch({
            type: 'UPDATE_RUN_EXECUTION',
            runId,
            caseId,
            patch: { assignee: prev?.assignee },
            actorName: sessionActorName,
            actorId: sessionActorId,
          })
        }
        notifyError(`Couldn't assign run cases — rolled back: ${errMsg(err)}`)
      }
    },
    [state, notifyError, rosterByName, sessionActorName, sessionActorId],
  )

  // Screenshot evidence (Task 9 extension): resolves a step's server-side
  // step-snapshot id so the caller can scope an attachment to it. Returns
  // undefined for local/demo runs or before the run-step map has synced —
  // callers treat that as "evidence unavailable for this step right now".
  const getStepSnapshotId = useCallback(
    (runId: string, caseId: string, stepId: string): string | undefined => {
      return runStepSnapshotIdsRef.current.get(runId)?.[caseId]?.[stepId]
    },
    [],
  )

  const addFolder = useCallback(
    async (name: string, parentId?: string | null): Promise<string | null> => {
      const projectId = state.activeProjectId
      try {
        const real = await createRealFolder(projectId, {
          name,
          ...(parentId && isRealId(parentId) ? { parentId } : {}),
        })
        dispatch({ type: 'ADD_FOLDER', folder: realFolderToLocal(real) })
        setFolderCountSnapshot((prev) => {
          if (latestStateRef.current.activeProjectId !== projectId) return prev
          if (prev && prev.projectId !== projectId) return prev
          const byFolderId = new Map(prev?.byFolderId)
          byFolderId.set(real.id, 0)
          if (!byFolderId.has('__unfiled__')) byFolderId.set('__unfiled__', 0)
          return { projectId, byFolderId, totalCount: prev?.totalCount ?? 0 }
        })
        return real.id
      } catch (err) {
        notifyError(`Couldn't create folder: ${errMsg(err)}`)
        return null
      }
    },
    [state.activeProjectId, notifyError],
  )

  const updateFolder = useCallback(
    async (
      folderId: string,
      patch: { name?: string; parentId?: string | null },
    ): Promise<boolean> => {
      const existing = latestStateRef.current.folders.find((folder) => folder.id === folderId)
      if (!existing) return false
      try {
        const real = await updateRealFolder(existing.projectId, folderId, patch)
        dispatch({ type: 'REPLACE_FOLDER', folder: realFolderToLocal(real) })
        return true
      } catch (err) {
        notifyError(`Couldn't update folder: ${errMsg(err)}`)
        return false
      }
    },
    [notifyError],
  )

  const deleteFolder = useCallback(
    async (
      folderId: string,
      options: { cases?: 'keep' | 'delete'; onJobProgress?: (job: BulkJobView) => void } = {},
    ): Promise<boolean> => {
      /**
       * VF-16 / BUG-38 — folder delete used to report failure while having succeeded,
       * which invites the user to retry a destructive operation. Three rules now:
       *   - "already gone" is success, not failure (idempotent delete);
       *   - a client-side timeout is NOT a failure verdict — the server may well have
       *     committed, so re-read folders/cases and let the server decide what is true;
       *   - only a genuine server rejection produces an error toast.
       */
      const existing = latestStateRef.current.folders.find((folder) => folder.id === folderId)
      if (!existing) {
        notifyInfo('Moved folder to the Recycle Bin.')
        return true
      }

      const confirmDeleted = (
        name: string,
        result: { unfiledCaseCount: number; recycledCaseCount?: number; keptCaseCount?: number } | null,
      ) => {
        dispatch({ type: 'DELETE_FOLDER', folderId })
        invalidateCasesPages(existing.projectId)
        setCasesMutationEpoch((n) => n + 1)
        void refreshFolderCounts()
        void fetchRecycleBin(existing.projectId)
        notifyInfo(folderDeletedMessage(name, result, options.cases ?? 'keep'))
      }

      const reconcileFromServer = async () => {
        const [folderResult, realCases] = await Promise.all([
          fetchRealFolders(existing.projectId),
          fetchRealCases(existing.projectId),
        ])
        if (latestStateRef.current.activeProjectId === existing.projectId) {
          setFolderCountSnapshot(
            folderCountSnapshotFromResult(
              existing.projectId,
              folderCountsOf(folderResult.folders),
              folderResult.unfiledCount,
              folderResult.totalCount,
            ),
          )
        }
        const localById = new Map(
          latestStateRef.current.cases
            .filter((item) => item.projectId === existing.projectId)
            .map((item) => [item.id, item]),
        )
        dispatch({
          type: 'SYNC_REAL_CASES_AND_FOLDERS',
          projectId: existing.projectId,
          folders: folderResult.folders.map(realFolderToLocal),
          cases: realCases.map((realCase) => {
            const local = realCaseToLocal(realCase)
            const prior = localById.get(local.id)
            return prior?.customFieldValues
              ? { ...local, customFieldValues: prior.customFieldValues }
              : local
          }),
        })
        invalidateCasesPages(existing.projectId)
        return folderResult.folders
      }

      try {
        const data = await deleteRealFolder(existing.projectId, folderId, { cases: options.cases })
        if (isQueuedBulkJob(data)) {
          // WI-163: a large delete with its cases runs as a job; its done progress carries the counts.
          const job = await awaitQueuedBulkJob(data, { onProgress: options.onJobProgress })
          const kept = job?.progressPayload?.skipped?.find((s) => s.reason === 'has_run_results')?.count ?? 0
          confirmDeleted(existing.name, {
            unfiledCaseCount: kept,
            recycledCaseCount: job?.progressPayload?.changedCount ?? 0,
            keptCaseCount: kept,
          })
          return true
        }
        confirmDeleted(existing.name, data)
        return true
      } catch (err) {
        if (err instanceof TestlaneApiError && err.code === 'FOLDER_NOT_FOUND') {
          confirmDeleted(existing.name, null)
          return true
        }
        if (err instanceof Error && err.name === 'TestlaneTimeoutError') {
          try {
            const folders = await reconcileFromServer()
            const gone = !folders.some((folder) => folder.id === folderId)
            if (gone) {
              notifyInfo(`Moved "${existing.name}" to the Recycle Bin.`)
              return true
            }
            notifyError('Folder delete timed out — the folder is still there. Try again.')
            return false
          } catch (reconcileErr) {
            notifyError(`Couldn't delete folder: ${errMsg(reconcileErr)}`)
            return false
          }
        }
        try {
          await reconcileFromServer()
        } catch {
          // Tree refresh is best-effort; the original rejection is what we report.
        }
        notifyError(`Couldn't delete folder: ${errMsg(err)}`)
        return false
      }
    },
    [notifyError, notifyInfo, invalidateCasesPages, refreshFolderCounts, fetchRecycleBin],
  )

  const addPlan = useCallback(
    async (title: string, description?: string): Promise<{ planKey: string; planId: string } | null> => {
      const projectId = state.activeProjectId
      try {
        const real = await createRealPlan(projectId, {
          title,
          ...(description?.trim() ? { description } : {}),
        })
        dispatch({ type: 'ADD_PLAN', plan: realPlanSummaryToLocal(real) })
        invalidatePlansPages(projectId)
        return { planKey: real.planRef, planId: real.id }
      } catch (err) {
        notifyError(`Couldn't create test plan: ${errMsg(err)}`)
        return null
      }
    },
    [state.activeProjectId, notifyError, invalidatePlansPages],
  )

  const updatePlan = useCallback(
    (planId: string, patch: Partial<Pick<TestPlan, 'title' | 'description' | 'queries'>>) => {
      const currentState = latestStateRef.current
      const projectId = currentState.activeProjectId
      const plan = currentState.plansById[planId]
      if (!plan) return
      // BUG-301: a pending plan's static group is empty until its ids arrive; saving it would empty the plan.
      if (plan.caseIdsPending && patch.queries) {
        notifyError("This plan's cases are still loading. Try again in a moment.")
        return
      }
      const previousWrite = planWriteQueuesRef.current.get(planId) ?? Promise.resolve()
      const write = previousWrite.catch(() => undefined).then(async () => {
        if (patch.title !== undefined || 'description' in patch || patch.queries) {
          const saved = await updateRealPlan(projectId, planId, {
            ...(patch.title !== undefined ? { title: patch.title } : {}),
            ...('description' in patch ? { description: patch.description ?? null } : {}),
            // GAP-01 Option (a): persist the authored query DEFINITIONS so they
            // survive a fresh browser/device and a reseed.
            ...(patch.queries ? { queryDefinition: patch.queries } : {}),
          }, { planRef: plan.planKey })
          // BUG-216: the answer is the summary; the plan's old case list is dropped (it may have changed) and its
          // count comes from the server.
          const local = realPlanSummaryToLocal(saved, plan)
          if (patch.queries) persistedPlanQueriesRef.current.set(planId, local.queries)
          dispatch({
            type: 'SYNC_PLAN_DETAIL',
            planId,
            plan: {
              title: local.title,
              description: local.description,
              queries: local.queries,
              resolvedCaseIds: undefined,
              resolvedCaseCount: local.resolvedCaseCount,
            },
          })
          return
        }
        dispatch({ type: 'UPDATE_PLAN', planId, patch })
      })
      planWriteQueuesRef.current.set(planId, write)
      void write.catch((err) => notifyError(`Couldn't save test plan: ${errMsg(err)}`))
    },
    [notifyError],
  )

  const deletePlan = useCallback(
    (planId: string) => {
      const projectId = state.activeProjectId
      void (async () => {
        await recycleRealPlan(projectId, planId)
        dispatch({ type: 'DELETE_PLAN', planId })
        invalidatePlansPages(projectId)
        const rows = await fetchRealRecycleBin(projectId)
        setRecycleBinRows(rows)
      })().catch((err) => notifyError(`Couldn't delete test plan: ${errMsg(err)}`))
    },
    [state.activeProjectId, notifyError, invalidatePlansPages],
  )

  const archivePlan = useCallback(
    (planId: string) => {
      const projectId = state.activeProjectId
      void (async () => {
        await archiveRealPlan(projectId, planId)
        dispatch({ type: 'UPDATE_PLAN', planId, patch: { status: 'archived' } })
        invalidatePlansPages(projectId)
      })().catch((err) => notifyError(`Couldn't archive test plan: ${errMsg(err)}`))
    },
    [state.activeProjectId, notifyError, invalidatePlansPages],
  )

  const unarchivePlan = useCallback(
    (planId: string) => {
      const projectId = state.activeProjectId
      void (async () => {
        await unarchiveRealPlan(projectId, planId)
        dispatch({ type: 'UPDATE_PLAN', planId, patch: { status: 'active' } })
        invalidatePlansPages(projectId)
      })().catch((err) => notifyError(`Couldn't unarchive test plan: ${errMsg(err)}`))
    },
    [state.activeProjectId, notifyError, invalidatePlansPages],
  )

  const restorePlan = useCallback(
    async (planId: string): Promise<boolean> => {
      const projectId = state.activeProjectId
      try {
        await restoreRealPlan(projectId, planId)
        invalidatePlansPages(projectId)
        // BUG-301: the first page only; the plan's full case list isn't downloaded (the list row has its count).
        const page = await fetchRealPlansPage(projectId, { limit: LIST_EAGER_PAGE_SIZE, offset: 0 })
        dispatch({
          type: 'SYNC_REAL_PROJECT_DATA',
          projectId,
          plans: page.plans.map(realPlanToLocal),
        })
        await fetchRecycleBin(projectId)
        notifyInfo('Restored test plan.')
        return true
      } catch (err) {
        notifyError(`Couldn't restore test plan: ${errMsg(err)}`)
        return false
      }
    },
    [state.activeProjectId, notifyError, notifyInfo, invalidatePlansPages, fetchRecycleBin],
  )

  // BUG-301: one fetch per pending plan; a second call while one is in flight awaits the same promise.
  const planCaseIdsInFlightRef = useRef(new Map<string, Promise<string[] | null>>())
  const ensurePlanCaseIds = useCallback(
    (planId: string): Promise<string[] | null> => {
      const plan = latestStateRef.current.plansById[planId]
      if (!plan) return Promise.resolve(null)
      if (!plan.caseIdsPending) return Promise.resolve(plan.resolvedCaseIds ?? null)
      if (!isRealId(planId) || latestStateRef.current.projectsById[plan.projectId]?.source !== 'real') {
        return Promise.resolve(null)
      }
      const inFlight = planCaseIdsInFlightRef.current.get(planId)
      if (inFlight) return inFlight
      const request = fetchRealPlanCaseIds(plan.projectId, planId)
        .then((caseIds) => {
          dispatch({ type: 'SET_PLAN_CASE_IDS', planId, caseIds })
          return caseIds
        })
        .catch((err) => {
          notifyError(`Couldn't load the plan's cases: ${errMsg(err)}`)
          return null
        })
        .finally(() => {
          planCaseIdsInFlightRef.current.delete(planId)
        })
      planCaseIdsInFlightRef.current.set(planId, request)
      return request
    },
    [notifyError],
  )

  const duplicatePlan = useCallback(
    async (planId: string): Promise<{ planKey: string; planId: string } | null> => {
      let original = state.plansById[planId]
      if (!original) return null
      const projectId = state.activeProjectId
      // BUG-301: a pending plan's static group is still empty: load its ids first, or the copy would have none.
      if (original.caseIdsPending) {
        const caseIds = await ensurePlanCaseIds(planId)
        if (!caseIds) return null
        original = {
          ...original,
          queries: original.queries.map((q) => (q.type === 'static' ? { ...q, caseIds } : q)),
        }
      }
      try {
        // Fresh query-group ids for the copy, persisted as the new plan's
        // durable queryDefinition (GAP-01 Option a) in addition to the resolved
        // caseIds pushed for run-spawn.
        const duplicatedQueries = original.queries.map((q) => ({ ...q, id: newId('tq') }))
        const real = await createRealPlan(projectId, {
          title: `Copy of ${original.title}`,
          ...(original.description?.trim() ? { description: original.description } : {}),
          queryDefinition: duplicatedQueries,
        })
        const newPlan: TestPlan = {
          ...realPlanSummaryToLocal(real),
          queries: duplicatedQueries,
        }
        dispatch({ type: 'DUPLICATE_PLAN', newPlan })
        invalidatePlansPages(projectId)
        return { planKey: real.planRef, planId: real.id }
      } catch (err) {
        notifyError(`Couldn't duplicate test plan: ${errMsg(err)}`)
        return null
      }
    },
    [state, notifyError, invalidatePlansPages, ensurePlanCaseIds],
  )

  const spawnRunFromPlan = useCallback(
    async (planId: string, name: string, description?: string): Promise<{ runKey: string } | null> => {
      const plan = latestStateRef.current.plansById[planId]
      if (!plan) return null
      const projectId = latestStateRef.current.activeProjectId
      try {
        // Wait for any authored-query write first, then resolve again against
        // the latest cases/folders. Cases and folders may have changed since
        // the last plan edit, so this final replacement is the authoritative
        // membership the server snapshots for the new run.
        await planWriteQueuesRef.current.get(planId)
        await persistRealPlanResolution(projectId, planId)
        const created = await createRealRun({
          projectId,
          testPlanId: planId,
          name,
          ...(description?.trim() ? { description } : {}),
        })
        const detail = await fetchRealRunDetail(created.id, projectId)
        runCaseIdsRef.current.set(
          created.id,
          Object.fromEntries(detail.testRunCases.map((c) => [c.originalTestCaseId, c.testRunCaseId])),
        )
        runStepSnapshotIdsRef.current.set(
          created.id,
          runStepSnapshotMapFromDetail(detail.testRunCases),
        )
        const run = {
          ...realCreatedRunToLocal(created, detail, plan.title),
          description: description?.trim() || undefined,
        }
        dispatch({ type: 'ADD_RUN', run })
        return { runKey: created.runRef }
      } catch (err) {
        notifyError(`Couldn't start run: ${errMsg(err)}`)
        return null
      }
    },
    [notifyError],
  )

  // Schedules: wait-for-server CRUD. Real schedules fire on the server
  // (WI-39); checkDueScheduledRuns only asks it to fire any that are due.
  const addScheduledRun = useCallback(
    (input: Omit<ScheduledRun, 'id' | 'projectId' | 'createdAt' | 'spawnedRunIds'>) => {
      const projectId = state.activeProjectId
      if (!isRealId(input.planId)) {
        const schedule: ScheduledRun = {
          ...input,
          id: newId('sched'),
          projectId,
          createdAt: new Date().toISOString(),
          spawnedRunIds: [],
        }
        dispatch({ type: 'ADD_SCHEDULED_RUN', schedule })
        return
      }
      void (async () => {
        const created = await createRealScheduledRun(projectId, {
          name: input.name,
          testPlanId: input.planId,
          cadence: input.cadence,
          nextFireAt: input.nextRunAt,
          // WI-72: the picked member's user id, never a name lookup.
          defaultAssignee: input.defaultAssigneeId || null,
          active: input.active,
        })
        dispatch({ type: 'ADD_SCHEDULED_RUN', schedule: realScheduleToLocal(created) })
      })().catch((err) => notifyError(`Couldn't save schedule: ${errMsg(err)}`))
    },
    [state.activeProjectId, notifyError],
  )

  const updateScheduledRun = useCallback(
    (scheduleId: string, patch: Partial<Pick<ScheduledRun, 'name' | 'cadence' | 'nextRunAt' | 'defaultAssigneeId' | 'active'>>) => {
      const projectId = state.activeProjectId
      if (!isRealId(scheduleId)) {
        dispatch({ type: 'UPDATE_SCHEDULED_RUN', scheduleId, patch })
        return
      }
      void (async () => {
        const updated = await updateRealScheduledRun(projectId, scheduleId, {
          ...(patch.name !== undefined ? { name: patch.name } : {}),
          ...(patch.cadence !== undefined ? { cadence: patch.cadence } : {}),
          ...(patch.nextRunAt !== undefined ? { nextFireAt: patch.nextRunAt } : {}),
          // WI-72: the id as picked; '' (— none —) clears it.
          ...(patch.defaultAssigneeId !== undefined ? { defaultAssignee: patch.defaultAssigneeId || null } : {}),
          ...(patch.active !== undefined ? { active: patch.active } : {}),
        })
        dispatch({
          type: 'UPDATE_SCHEDULED_RUN',
          scheduleId,
          patch: {
            name: updated.name,
            cadence: updated.cadence,
            nextRunAt: updated.nextFireAt,
            defaultAssignee: realScheduleToLocal(updated).defaultAssignee,
            defaultAssigneeId: realScheduleToLocal(updated).defaultAssigneeId,
            active: updated.active,
          },
        })
      })().catch((err) => notifyError(`Couldn't update schedule: ${errMsg(err)}`))
    },
    [state.activeProjectId, notifyError],
  )

  const deleteScheduledRun = useCallback(
    (scheduleId: string) => {
      const projectId = state.activeProjectId
      if (!isRealId(scheduleId)) {
        dispatch({ type: 'DELETE_SCHEDULED_RUN', scheduleId })
        return
      }
      void (async () => {
        await deleteRealScheduledRun(projectId, scheduleId)
        dispatch({ type: 'DELETE_SCHEDULED_RUN', scheduleId })
      })().catch((err) => notifyError(`Couldn't delete schedule: ${errMsg(err)}`))
    },
    [state.activeProjectId, notifyError],
  )

  const checkDueScheduledRuns = useCallback(async (): Promise<{ dueCount: number }> => {
    const projectId = state.activeProjectId
    let dueCount = 0
    // Real projects: the server claims each due slot once and creates the
    // runs after answering (WI-39), then the schedules are reloaded.
    if (isRealId(projectId)) {
      try {
        const { claimed } = await fireDueRealScheduledRuns(projectId)
        dueCount += claimed.length
        if (claimed.length > 0) {
          const schedules = await fetchRealScheduledRuns(projectId)
          dispatch({
            type: 'SYNC_REAL_PROJECT_DATA',
            projectId,
            scheduledRuns: schedules.map(realScheduleToLocal),
          })
        }
      } catch (err) {
        notifyError(`Couldn't check for due runs: ${errMsg(err)}`)
      }
    }
    // Local-only demo schedules keep the client path.
    const now = new Date().toISOString()
    const localDue = Object.values(state.scheduledRunsById ?? {}).filter(
      (s) => s.projectId === projectId && !isRealId(s.id) && s.active && s.nextRunAt <= now,
    )
    for (const schedule of localDue) {
      const spawned = await spawnRunFromPlan(
        schedule.planId,
        `${schedule.name} — ${new Date(now).toLocaleDateString()}`,
        `Created by scheduled run "${schedule.name}".`,
      )
      dispatch({
        type: 'MARK_SCHEDULE_FIRED',
        scheduleId: schedule.id,
        firedAt: now,
        spawnedRunId: spawned?.runKey,
      })
    }
    return { dueCount: dueCount + localDue.length }
  }, [state.scheduledRunsById, state.activeProjectId, spawnRunFromPlan, notifyError])

  const listSavedFilters = useCallback(
    (surface: SavedFilterSurface) => listActiveProjectSavedFilters(state, surface),
    [state],
  )

  const saveFilter = useCallback(
    (input: Omit<SavedFilter, 'id' | 'projectId' | 'createdAt'>) => {
      const projectId = state.activeProjectId
      if (!isRealId(projectId)) {
        const filter: SavedFilter = {
          ...input,
          id: newId('filter'),
          projectId,
          createdAt: new Date().toISOString(),
        }
        dispatch({ type: 'SAVE_FILTER', filter })
        return
      }
      void (async () => {
        const created = await createRealSavedFilter(projectId, {
          viewContext: surfaceToViewContext(input.surface),
          name: input.name,
          filterState: {
            ...(input.caseFilter ? { caseFilter: input.caseFilter } : {}),
            ...(input.runFilter ? { runFilter: input.runFilter } : {}),
          },
        })
        // BUG-66: record before dispatching, so a savedFilters sync wave
        // already in flight is recognised as stale relative to this create.
        savedFiltersMutatedAtRef.current.set(projectId, Date.now())
        const local = realFilterToLocal(created)
        if (local) dispatch({ type: 'SAVE_FILTER', filter: local })
      })().catch((err) => notifyError(`Couldn't save filter: ${errMsg(err)}`))
    },
    [state.activeProjectId, notifyError],
  )

  const renameSavedFilter = useCallback(
    (filterId: string, name: string) => {
      const projectId = state.activeProjectId
      if (!isRealId(filterId)) {
        dispatch({ type: 'RENAME_SAVED_FILTER', filterId, name })
        return
      }
      void (async () => {
        await renameRealSavedFilter(projectId, filterId, name)
        savedFiltersMutatedAtRef.current.set(projectId, Date.now()) // BUG-66 guard
        dispatch({ type: 'RENAME_SAVED_FILTER', filterId, name })
      })().catch((err) => notifyError(`Couldn't rename filter: ${errMsg(err)}`))
    },
    [state.activeProjectId, notifyError],
  )

  const deleteSavedFilter = useCallback(
    (filterId: string) => {
      const projectId = state.activeProjectId
      if (!isRealId(filterId)) {
        dispatch({ type: 'DELETE_SAVED_FILTER', filterId })
        return
      }
      void (async () => {
        await deleteRealSavedFilter(projectId, filterId)
        savedFiltersMutatedAtRef.current.set(projectId, Date.now()) // BUG-66 guard
        dispatch({ type: 'DELETE_SAVED_FILTER', filterId })
      })().catch((err) => notifyError(`Couldn't delete filter: ${errMsg(err)}`))
    },
    [state.activeProjectId, notifyError],
  )

  // N-WI-9: a real project's saved reports live on the server (own plus shared with the project); writes wait for
  // it, then dispatch the server's row. The browser-only demo project keeps them locally. Export history stays
  // localStorage-only (hybrid rule).
  /** A refused change may mean someone else changed or deleted the report: drop the cached list and refetch it. */
  const resyncSavedReports = useCallback((projectId: string) => {
    lastSyncAtRef.current.delete(`${projectId}:savedReports`)
    setSyncRetryTick((n) => n + 1)
  }, [])

  const saveReport = useCallback(
    async (
      input: Omit<SavedReport, 'id' | 'projectId' | 'createdAt' | 'isMine' | 'canEdit' | 'createdByName'>,
      opts?: SavedReportWriteOptions,
    ): Promise<{ reportId: string } | null> => {
      const projectId = state.activeProjectId
      if (!isRealId(projectId)) {
        const report: SavedReport = {
          ...input,
          ...(input.description?.trim() ? { description: input.description.trim() } : { description: undefined }),
          id: newId('report'),
          projectId,
          createdAt: new Date().toISOString(),
        }
        dispatch({ type: 'SAVE_REPORT', report })
        return { reportId: report.id }
      }
      try {
        const created = await createRealSavedReport(projectId, {
          name: input.name,
          description: input.description?.trim() || null,
          scopeType: input.scopeType,
          scopeId: input.scopeType === 'project' ? null : (input.scopeId ?? null),
          rangeRuns: input.rangeRuns,
          compare: input.compare,
          isShared: input.isShared ?? false,
        })
        savedReportsMutatedAtRef.current.set(projectId, Date.now()) // BUG-66 guard
        dispatch({ type: 'SAVE_REPORT', report: realSavedReportToLocal(created) })
        return { reportId: created.id }
      } catch (err) {
        if (opts?.onError) opts.onError(errMsg(err))
        else notifyError(`Couldn't save report: ${errMsg(err)}`)
        return null
      }
    },
    [state.activeProjectId, notifyError],
  )

  /**
   * The one PATCH path rename, the share switch and the Edit report dialog share. Resolves with the server's row, or
   * null when refused (the error is shown and the list refetched).
   */
  const updateSavedReport = useCallback(
    async (
      reportId: string,
      patch: SavedReportPatch,
      what: string,
      opts?: SavedReportWriteOptions,
    ): Promise<SavedReport | null> => {
      const projectId = state.activeProjectId
      try {
        const updated = await updateRealSavedReport(projectId, reportId, patch)
        savedReportsMutatedAtRef.current.set(projectId, Date.now()) // BUG-66 guard
        if (!updated.isMine && !updated.isShared) {
          // N-BUG-27: the actor can no longer see it (an admin made someone else's report private), so drop it
          // now instead of keeping it until the next sync.
          dispatch({ type: 'DELETE_SAVED_REPORT', reportId })
        } else {
          dispatch({ type: 'SAVE_REPORT', report: realSavedReportToLocal(updated) })
        }
        return realSavedReportToLocal(updated)
      } catch (err) {
        if (opts?.onError) opts.onError(errMsg(err))
        else notifyError(`Couldn't ${what}: ${errMsg(err)}`)
        resyncSavedReports(projectId)
        return null
      }
    },
    [state.activeProjectId, notifyError, resyncSavedReports],
  )

  const renameSavedReport = useCallback(
    async (reportId: string, name: string): Promise<boolean> => {
      if (!isRealId(reportId)) {
        dispatch({ type: 'UPDATE_SAVED_REPORT', reportId, patch: { name } })
        return true
      }
      const trimmed = name.trim()
      if (!trimmed) return false
      return (await updateSavedReport(reportId, { name: trimmed }, 'rename report')) !== null
    },
    [updateSavedReport],
  )

  const setSavedReportShared = useCallback(
    async (reportId: string, isShared: boolean): Promise<boolean> => {
      // The demo project has no one to share with.
      if (!isRealId(reportId)) return false
      return (
        (await updateSavedReport(reportId, { isShared }, isShared ? 'share report' : 'make report private')) !== null
      )
    },
    [updateSavedReport],
  )

  const editSavedReport = useCallback(
    async (reportId: string, patch: SavedReportPatch, opts?: SavedReportWriteOptions): Promise<SavedReport | null> => {
      if (!isRealId(reportId)) {
        // The demo project keeps its reports in the browser and has no one to share with.
        const existing = latestStateRef.current.savedReportsById?.[reportId]
        if (!existing) return null
        const local = toLocalSavedReportPatch(patch)
        dispatch({ type: 'UPDATE_SAVED_REPORT', reportId, patch: local })
        return mergeSavedReport(existing, local)
      }
      return updateSavedReport(reportId, patch, 'save report changes', opts)
    },
    [updateSavedReport],
  )

  const deleteSavedReport = useCallback(
    async (reportId: string): Promise<boolean> => {
      const projectId = state.activeProjectId
      if (!isRealId(reportId)) {
        dispatch({ type: 'DELETE_SAVED_REPORT', reportId })
        return true
      }
      try {
        await deleteRealSavedReport(projectId, reportId)
        savedReportsMutatedAtRef.current.set(projectId, Date.now()) // BUG-66 guard
        dispatch({ type: 'DELETE_SAVED_REPORT', reportId })
        return true
      } catch (err) {
        notifyError(`Couldn't delete report: ${errMsg(err)}`)
        resyncSavedReports(projectId)
        return false
      }
    },
    [state.activeProjectId, notifyError, resyncSavedReports],
  )

  const dashboardLayout = useMemo(() => {
    const actorUserId = state.currentActorUserId ?? SEED_ADMIN_USER_ID
    const key = `${actorUserId}::${state.activeProjectId}`
    return state.dashboardLayoutByActor?.[key]
  }, [state.dashboardLayoutByActor, state.currentActorUserId, state.activeProjectId])

  const [dashboardLayoutSaving, setDashboardLayoutSaving] = useState(false)

  const setDashboardLayout = useCallback(
    (layout: DashboardLayout) => {
      const actorUserId = state.currentActorUserId ?? SEED_ADMIN_USER_ID
      const projectId = state.activeProjectId
      dispatch({ type: 'SET_DASHBOARD_LAYOUT', actorUserId, projectId, layout })
      if (!isRealId(projectId)) {
        return
      }
      const key = `${actorUserId}::${projectId}`
      const generation = (dashboardLayoutSaveGenerationRef.current.get(key) ?? 0) + 1
      dashboardLayoutSaveGenerationRef.current.set(key, generation)
      setDashboardLayoutSaving(true)
      const previous = dashboardLayoutWriteQueuesRef.current.get(key) ?? Promise.resolve()
      const write = previous
        .catch(() => undefined)
        .then(async () => {
          const saved = await upsertRealDashboardLayout(projectId, layout)
          if (dashboardLayoutSaveGenerationRef.current.get(key) === generation) {
            dispatch({ type: 'SET_DASHBOARD_LAYOUT', actorUserId, projectId, layout: saved })
          }
        })
      dashboardLayoutWriteQueuesRef.current.set(key, write)
      void write
        .catch((err) => notifyError(`Couldn't save dashboard layout: ${errMsg(err)}`))
        .finally(() => {
          if (dashboardLayoutSaveGenerationRef.current.get(key) === generation) {
            setDashboardLayoutSaving(false)
          }
          if (dashboardLayoutWriteQueuesRef.current.get(key) === write) {
            dashboardLayoutWriteQueuesRef.current.delete(key)
          }
        })
    },
    [state.currentActorUserId, state.activeProjectId, notifyError],
  )

  const recordExport = useCallback((artifact: ExportArtifact) => {
    dispatch({ type: 'RECORD_EXPORT', artifact })
  }, [])

  const deleteExport = useCallback((exportId: string) => {
    dispatch({ type: 'DELETE_EXPORT', exportId })
  }, [])

  const getRequirement = useCallback(
    (requirementId: string) => state.requirementsById?.[requirementId],
    [state.requirementsById],
  )

  const getDefect = useCallback(
    (defectId: string) => state.defectsById?.[defectId],
    [state.defectsById],
  )

  const updateRequirement = useCallback(
    (requirementId: string, patch: Partial<Pick<Requirement, 'title' | 'description' | 'status'>>) => {
      const projectId = state.activeProjectId
      const prev = state.requirementsById?.[requirementId]
      if (!prev) return
      dispatch({ type: 'UPDATE_REQUIREMENT', requirementId, patch })
      if (state.projectsById[projectId]?.source !== 'real' || !isRealId(requirementId)) return
      void (async () => {
        await updateRealRequirement(projectId, requirementId, {
          ...(patch.title !== undefined ? { title: patch.title } : {}),
          ...('description' in patch ? { description: patch.description?.trim() || null } : {}),
          ...(patch.status !== undefined ? { status: toRealRequirementStatus(patch.status) } : {}),
        })
      })().catch((err) => {
        dispatch({
          type: 'UPDATE_REQUIREMENT',
          requirementId,
          patch: {
            title: prev.title,
            description: prev.description,
            status: prev.status,
          },
        })
        notifyError(`Couldn't update requirement: ${errMsg(err)}`)
      })
    },
    [state, notifyError],
  )

  const linkRequirementToCase = useCallback(
    async (caseId: string, requirementId: string): Promise<boolean> => {
      const projectId = state.activeProjectId
      const wasLinked = casePairLinked(state.cases, caseId, 'requirementIds', requirementId)
      dispatch({ type: 'LINK_REQUIREMENT_TO_CASE', caseId, requirementId })
      if (state.projectsById[projectId]?.source !== 'real') return true
      try {
        // Resolve a possibly-temp requirement id to its real ULID (waiting on
        // the in-flight create if necessary). Skip the POST if the case itself
        // isn't real yet (an as-yet-unsynced optimistic case); it heals on the
        // next full save/sync of that case.
        const realRequirementId = isRealId(requirementId)
          ? requirementId
          : await pendingRequirementCreatesRef.current.get(requirementId)
        if (!realRequirementId || !isRealId(caseId)) return true
        await linkRealRequirementToCase(projectId, caseId, realRequirementId)
        return true
      } catch (err) {
        // BUG-390: the server refused it (409 while a job holds the case, 403, 404, …): show what the server holds.
        if (!wasLinked && !isTestlaneTimeout(err)) dispatch({ type: 'UNLINK_REQUIREMENT_FROM_CASE', caseId, requirementId })
        notifyError(`Couldn't link requirement: ${errMsg(err)}`)
        return false
      }
    },
    [state, notifyError],
  )

  // N-BUG-18: resolves once the DELETE answers, so the Requirements panel can re-read the server after it.
  const unlinkRequirementFromCase = useCallback(
    async (caseId: string, requirementId: string): Promise<boolean> => {
      const projectId = state.activeProjectId
      const wasLinked = casePairLinked(state.cases, caseId, 'requirementIds', requirementId)
      dispatch({ type: 'UNLINK_REQUIREMENT_FROM_CASE', caseId, requirementId })
      if (state.projectsById[projectId]?.source !== 'real') return true
      if (!isRealId(requirementId) || !isRealId(caseId)) return true
      try {
        await unlinkRealRequirementFromCase(projectId, caseId, requirementId)
        return true
      } catch (err) {
        // BUG-390: a refused unlink brings the row back (it may move to the end of its table until a reload).
        if (wasLinked && !isTestlaneTimeout(err)) dispatch({ type: 'LINK_REQUIREMENT_TO_CASE', caseId, requirementId })
        notifyError(`Couldn't unlink requirement: ${errMsg(err)}`)
        return false
      }
    },
    [state, notifyError],
  )

  const linkDefectToCase = useCallback(
    async (caseId: string, defectId: string): Promise<boolean> => {
      const projectId = state.activeProjectId
      const wasLinked = casePairLinked(state.cases, caseId, 'defectIds', defectId)
      dispatch({ type: 'LINK_DEFECT_TO_CASE', caseId, defectId })
      if (state.projectsById[projectId]?.source !== 'real') return true
      try {
        if (!isRealId(defectId) || !isRealId(caseId)) return true
        await linkRealDefectToCase(projectId, caseId, defectId)
        return true
      } catch (err) {
        // BUG-390: undo the link (and the defect's caseIds) unless it was there before, or the call timed out.
        if (!wasLinked && !isTestlaneTimeout(err)) dispatch({ type: 'UNLINK_DEFECT_FROM_CASE', caseId, defectId })
        notifyError(`Couldn't link defect: ${errMsg(err)}`)
        return false
      }
    },
    [state, notifyError],
  )

  const unlinkDefectFromCase = useCallback(
    (caseId: string, defectId: string) => {
      const projectId = state.activeProjectId
      const wasLinked = casePairLinked(state.cases, caseId, 'defectIds', defectId)
      dispatch({ type: 'UNLINK_DEFECT_FROM_CASE', caseId, defectId })
      if (state.projectsById[projectId]?.source !== 'real') return
      void (async () => {
        if (!isRealId(defectId) || !isRealId(caseId)) return
        await unlinkRealDefectFromCase(projectId, caseId, defectId)
      })().catch((err) => {
        // BUG-390: a refused unlink brings the row back.
        if (wasLinked && !isTestlaneTimeout(err)) dispatch({ type: 'LINK_DEFECT_TO_CASE', caseId, defectId })
        notifyError(`Couldn't unlink defect: ${errMsg(err)}`)
      })
    },
    [state, notifyError],
  )

  const ingestRequirement = useCallback(
    (requirement: Requirement) => {
      invalidateRequirementsPages(requirement.projectId)
      dispatch({ type: 'SYNC_REAL_PROJECT_DATA', projectId: requirement.projectId, requirements: [requirement] })
    },
    [invalidateRequirementsPages],
  )

  const ingestDefect = useCallback(
    (defect: Defect) => {
      invalidateDefectsPages(defect.projectId)
      dispatch({ type: 'SYNC_REAL_PROJECT_DATA', projectId: defect.projectId, defects: [defect] })
    },
    [invalidateDefectsPages],
  )

  const updateDefect = useCallback(
    (defectId: string, patch: Partial<Pick<Defect, 'title' | 'description' | 'status' | 'severity' | 'externalKey' | 'externalUrl'>>) => {
      const projectId = state.activeProjectId
      const prev = state.defectsById?.[defectId]
      if (!prev) return
      dispatch({ type: 'UPDATE_DEFECT', defectId, patch })
      if (state.projectsById[projectId]?.source !== 'real' || !isRealId(defectId)) return
      void (async () => {
        await updateRealDefect(projectId, defectId, {
          ...(patch.title !== undefined ? { title: patch.title } : {}),
          ...('description' in patch ? { description: patch.description?.trim() || null } : {}),
          ...(patch.status !== undefined ? { status: toRealDefectStatus(patch.status) } : {}),
          ...(patch.severity !== undefined ? { severity: patch.severity } : {}),
          ...('externalKey' in patch ? { externalKey: patch.externalKey ?? null } : {}),
          ...('externalUrl' in patch ? { externalUrl: patch.externalUrl ?? null } : {}),
        })
      })().catch((err) => {
        dispatch({
          type: 'UPDATE_DEFECT',
          defectId,
          patch: {
            title: prev.title,
            description: prev.description,
            status: prev.status,
            severity: prev.severity,
            externalKey: prev.externalKey,
            externalUrl: prev.externalUrl,
          },
        })
        notifyError(`Couldn't update defect: ${errMsg(err)}`)
      })
    },
    [state, notifyError],
  )

  const attachExternalDefectRefToExecution = useCallback(
    (runId: string, caseId: string, defectRef: string) => {
      const ref = defectRef.trim()
      if (!ref || !runIsMutable(state, runId)) return
      dispatch({ type: 'LINK_DEFECT_TO_EXECUTION', runId, caseId, defectId: ref })
    },
    [state],
  )

  const moveCases = useCallback(
    async (
      caseIds: string[],
      folderId: string | null,
      targetProjectId = state.activeProjectId,
      scope?: CaseBulkScope,
      onJobProgress?: (job: BulkJobView) => void,
      targetLabel?: string,
    ): Promise<boolean> => {
      if (targetProjectId === state.activeProjectId) {
        const realIds = caseIds.filter(isRealId)
        if (!scope && realIds.length === 0) {
          const results = await Promise.all(caseIds.map((id) => updateCase(id, { folderId })))
          void refreshFolderCounts()
          return results.every(Boolean)
        }
        try {
          const data = await bulkUpdateRealCases(state.activeProjectId, {
            action: 'move',
            folderId,
            ...(scope ? { scope } : { caseIds: realIds }),
          })
          await awaitQueuedBulkJob(data, { onProgress: onJobProgress })
          for (const id of realIds) {
            dispatch({ type: 'UPDATE_CASE', caseId: id, patch: { folderId } })
          }
          invalidateCasesPages(state.activeProjectId)
          setCasesMutationEpoch((n) => n + 1)
          void refreshFolderCounts()
          return true
        } catch (err) {
          notifyError(`Couldn't move test cases: ${errMsg(err)}`)
          return false
        }
      }

      // SN-17: one server move for picked rows and scopes alike (the single move's rules).
      const sourceProjectId = state.activeProjectId
      const realIds = caseIds.filter(isRealId)
      if (!scope && realIds.length === 0) return true
      try {
        const data = await bulkUpdateRealCases(sourceProjectId, {
          action: 'move',
          folderId,
          targetProjectId,
          ...(scope ? { scope } : { caseIds: realIds }),
        })
        const job = await awaitQueuedBulkJob(data, { onProgress: onJobProgress })
        for (const id of realIds) {
          dispatch({ type: 'UPDATE_CASE', caseId: id, patch: { projectId: targetProjectId, folderId } })
        }
        invalidateCasesPages(sourceProjectId)
        invalidateCasesPages(targetProjectId)
        setCasesMutationEpoch((n) => n + 1)
        void refreshFolderCounts()
        const targetProjectName = state.projectsById[targetProjectId]?.name
        notifyInfo(
          transferResultMessage({
            verb: 'Moved',
            outcome: bulkCasesOutcome(data, job),
            transfer: transferOutcome(data, job),
            targetLabel: targetLabel ?? targetProjectName ?? 'the other project',
            targetProjectName,
            sourceProjectName: state.projectsById[sourceProjectId]?.name,
          }),
        )
        return true
      } catch (err) {
        notifyError(`Couldn't move test cases: ${errMsg(err)}`)
        return false
      }
    },
    [state.activeProjectId, state.projectsById, updateCase, notifyError, notifyInfo, refreshFolderCounts, invalidateCasesPages],
  )

  const copyCasesServer = useCallback(
    async (
      input: {
        caseIds: string[]
        scope?: CaseBulkScope
        preset: 'clone' | 'copy'
        folderId?: string | null
        folderLabel?: string
        keepTags?: boolean
        keepRequirements?: boolean
        targetProjectId?: string
      },
      onJobProgress?: (job: BulkJobView) => void,
    ): Promise<boolean> => {
      const projectId = state.activeProjectId
      const realIds = input.caseIds.filter(isRealId)
      if (!input.scope && realIds.length === 0) return true
      const verb = input.preset === 'clone' ? 'clone' : 'copy'
      // SN-17: a Copy into another project takes that project's rules on the server.
      const otherProjectId =
        input.preset === 'copy' && input.targetProjectId && input.targetProjectId !== projectId
          ? input.targetProjectId
          : null
      try {
        const data = await bulkUpdateRealCases(projectId, {
          action: 'copy',
          preset: input.preset,
          ...(otherProjectId
            ? { folderId: input.folderId ?? null, targetProjectId: otherProjectId }
            : input.preset === 'copy'
              ? { folderId: input.folderId ?? null, keepTags: input.keepTags ?? true, keepRequirements: input.keepRequirements ?? true }
              : {}),
          ...(input.scope ? { scope: input.scope } : { caseIds: realIds }),
        })
        const job = await awaitQueuedBulkJob(data, { onProgress: onJobProgress })
        const outcome = bulkCasesOutcome(data, job)
        if (otherProjectId) {
          invalidateCasesPages(otherProjectId)
          const targetProjectName = state.projectsById[otherProjectId]?.name
          notifyInfo(
            transferResultMessage({
              verb: 'Copied',
              outcome,
              transfer: transferOutcome(data, job),
              targetLabel: input.folderLabel ?? targetProjectName ?? 'the other project',
              targetProjectName,
            }),
          )
          return true
        }
        // The copies show up on the next page load; the Case Panel and lastCreatedCase stay as they are.
        invalidateCasesPages(projectId)
        setCasesMutationEpoch((n) => n + 1)
        await refreshFolderCounts()
        notifyInfo(
          input.preset === 'clone'
            ? bulkCasesResultMessage('Cloned', outcome)
            : bulkCasesResultMessage('Copied', outcome).replace(
                /^(Copied [\d,]+ test cases?)\./,
                `$1 to ${input.folderLabel ?? 'No folder'}.`,
              ),
        )
        return true
      } catch (err) {
        notifyError(`Couldn't ${verb} test cases: ${errMsg(err)}`)
        return false
      }
    },
    [state.activeProjectId, state.projectsById, notifyError, notifyInfo, invalidateCasesPages, refreshFolderCounts],
  )

  /**
   * SN-17: folder copy (any project) and folder move to another project, on the server, so a
   * folder's cases count whether or not they're loaded. Large folders run as a bulk job.
   */
  const transferFolder = useCallback(
    async (
      folderId: string,
      input: { mode: 'copy' | 'move'; targetProjectId: string; targetParentId: string | null; targetLabel?: string },
      onJobProgress?: (job: BulkJobView) => void,
    ): Promise<string | null> => {
      const projectId = state.activeProjectId
      const source = state.folders.find((folder) => folder.id === folderId && folder.projectId === projectId)
      if (!source || !isRealId(folderId)) return null
      const otherProject = input.targetProjectId !== projectId
      try {
        const data = await bulkUpdateRealCases(projectId, {
          action: input.mode,
          ...(input.mode === 'copy' ? { preset: 'copy' as const } : {}),
          folderId: input.targetParentId,
          scope: { folderId },
          withFolders: true,
          ...(otherProject ? { targetProjectId: input.targetProjectId } : {}),
        })
        const job = await awaitQueuedBulkJob(data, { onProgress: onJobProgress })
        const transfer = transferOutcome(data, job)
        if (input.mode === 'move' || !otherProject) await refreshActiveProjectCasesAndFolders()
        invalidateCasesPages(projectId)
        if (otherProject) invalidateCasesPages(input.targetProjectId)
        setCasesMutationEpoch((n) => n + 1)
        const targetProjectName = state.projectsById[input.targetProjectId]?.name
        const message = transferResultMessage({
          verb: input.mode === 'move' ? 'Moved' : 'Copied',
          outcome: bulkCasesOutcome(data, job),
          transfer,
          targetLabel: input.targetLabel ?? targetProjectName ?? 'the other project',
          targetProjectName,
          sourceProjectName: state.projectsById[projectId]?.name,
        })
        const folders = transfer?.folders ?? 0
        notifyInfo(
          message.replace(
            /^(Copied|Moved) /,
            `$1 "${source.name}"${folders > 1 ? ` and ${folders - 1} subfolder${folders === 2 ? '' : 's'}` : ''} with `,
          ),
        )
        return transfer?.topFolderId ?? folderId
      } catch (err) {
        notifyError(`Couldn't ${input.mode} folder: ${errMsg(err)}`)
        return null
      }
    },
    [
      state.activeProjectId,
      state.folders,
      state.projectsById,
      notifyError,
      notifyInfo,
      invalidateCasesPages,
      refreshActiveProjectCasesAndFolders,
    ],
  )

  const copyFolder = useCallback(
    (folderId: string, targetParentId: string | null): Promise<string | null> =>
      transferFolder(folderId, { mode: 'copy', targetProjectId: state.activeProjectId, targetParentId }),
    [state.activeProjectId, transferFolder],
  )

  // Wait-for-server reorder: compute the post-drag project order locally, POST
  // it, then paint. Cross-folder moves pass targetFolderId for the moved ids.
  const reorderCases = useCallback(
    (draggedIds: string[], targetFolderId: string | null, beforeCaseId?: string) => {
      const projectId = state.activeProjectId
      // Moved cases keep their current relative order (a selection's click
      // order doesn't matter), as the server does.
      const positionOf = new Map(state.cases.map((c) => [c.id, c.position ?? 0]))
      const caseIds = [...draggedIds].sort((a, b) => (positionOf.get(a) ?? 0) - (positionOf.get(b) ?? 0))
      // BUG-188: send the move (the dragged ids and the case they land before),
      // not an order built from the loaded page. The server moves only those
      // cases; the visible page then refetches the server's positions.
      const realMoved = caseIds.filter(isRealId)
      if (realMoved.length === 0) {
        dispatch({ type: 'REORDER_CASES', caseIds, targetFolderId, beforeCaseId })
        return
      }
      void (async () => {
        await reorderRealCases(projectId, {
          movedCaseIds: realMoved,
          beforeCaseId: beforeCaseId && isRealId(beforeCaseId) ? beforeCaseId : null,
          targetFolderId,
        })
        // Paint the moved cases in place until the refetched page arrives.
        dispatch({ type: 'REORDER_CASES', caseIds, targetFolderId, beforeCaseId })
        invalidateCasesPages(projectId)
        setCasesMutationEpoch((n) => n + 1)
      })().catch((err) => notifyError(`Couldn't reorder test cases: ${errMsg(err)}`))
    },
    [state.activeProjectId, state.cases, notifyError, invalidateCasesPages],
  )

  const assignCases = useCallback(
    async (
      caseIds: string[],
      assignee: { userId: string; displayName: string },
      scope?: CaseBulkScope,
      onJobProgress?: (job: BulkJobView) => void,
    ): Promise<boolean> => {
      const projectId = state.activeProjectId
      const realIds = caseIds.filter(isRealId)
      const localOnly = caseIds.filter((id) => !isRealId(id))
      // The cache keeps the id and the name (WI-72), so the editor opened next shows the owner picked.
      if (localOnly.length > 0) {
        dispatch({ type: 'ASSIGN_CASES', caseIds: localOnly, assignee })
      }
      if (!scope && realIds.length === 0) return true
      try {
        // WI-48: the picked member's user id, never a name lookup (two members can share a name).
        const data = await bulkUpdateRealCases(projectId, {
          action: 'assign',
          assignedTo: assignee.userId,
          ...(scope ? { scope } : { caseIds: realIds }),
        })
        const job = await awaitQueuedBulkJob(data, { onProgress: onJobProgress })
        if (realIds.length > 0) dispatch({ type: 'ASSIGN_CASES', caseIds: realIds, assignee })
        if (scope) {
          invalidateCasesPages(projectId)
          setCasesMutationEpoch((n) => n + 1)
          const outcome = bulkCasesOutcome(data, job)
          notifyInfo(`Assigned ${outcome.count.toLocaleString('en-US')} case${outcome.count === 1 ? '' : 's'} to ${assignee.displayName}.`)
        }
        return true
      } catch (err) {
        notifyError(`Couldn't assign test cases: ${errMsg(err)}`)
        return false
      }
    },
    [state.activeProjectId, notifyError, notifyInfo, invalidateCasesPages],
  )

  const setCaseFields = useCallback(
    async (
      caseIds: string[],
      set: BulkCasesSet,
      scope?: CaseBulkScope,
      onJobProgress?: (job: BulkJobView) => void,
    ): Promise<boolean> => {
      const projectId = state.activeProjectId
      const realIds = caseIds.filter(isRealId)
      if (!scope && realIds.length === 0) return true
      try {
        const data = await bulkUpdateRealCases(projectId, {
          action: 'set_fields',
          set,
          ...(scope ? { scope } : { caseIds: realIds }),
        })
        const job = await awaitQueuedBulkJob(data, { onProgress: onJobProgress })
        // Tags add/remove give per-case results, so the pages refetch for picked rows too.
        invalidateCasesPages(projectId)
        setCasesMutationEpoch((n) => n + 1)
        if (job) {
          if (job.progressPayload?.message) notifyInfo(`${job.progressPayload.message}.`)
        } else {
          const outcome = bulkCasesOutcome(data, null)
          const unchanged = outcome.unchanged ?? 0
          notifyInfo(
            `Updated ${outcome.count.toLocaleString('en-US')} test case${outcome.count === 1 ? '' : 's'}` +
              (unchanged > 0 ? `, ${unchanged.toLocaleString('en-US')} already as set.` : '.'),
          )
        }
        return true
      } catch (err) {
        notifyError(`Couldn't update test cases: ${errMsg(err)}`)
        return false
      }
    },
    [state.activeProjectId, notifyError, notifyInfo, invalidateCasesPages],
  )

  const archiveCases = useCallback(
    async (
      caseIds: string[],
      scope?: CaseBulkScope,
      onJobProgress?: (job: BulkJobView) => void,
    ): Promise<boolean> => {
      const projectId = state.activeProjectId
      const realIds = caseIds.filter(isRealId)
      const localOnly = caseIds.filter((id) => !isRealId(id))
      if (localOnly.length > 0) dispatch({ type: 'ARCHIVE_CASES', caseIds: localOnly })
      if (!scope && realIds.length === 0) return true
      try {
        const data = await bulkUpdateRealCases(projectId, {
          action: 'archive',
          ...(scope ? { scope } : { caseIds: realIds }),
        })
        await awaitQueuedBulkJob(data, { onProgress: onJobProgress })
        if (realIds.length > 0) dispatch({ type: 'ARCHIVE_CASES', caseIds: realIds })
        await refreshFolderCounts()
        if (scope) {
          invalidateCasesPages(projectId)
          setCasesMutationEpoch((n) => n + 1)
        }
        return true
      } catch (err) {
        notifyError(`Couldn't archive test cases: ${errMsg(err)}`)
        return false
      }
    },
    [state.activeProjectId, notifyError, refreshFolderCounts, invalidateCasesPages],
  )

  const unarchiveCases = useCallback(
    async (
      caseIds: string[],
      scope?: CaseBulkActionScope,
      onJobProgress?: (job: BulkJobView) => void,
    ): Promise<boolean> => {
      const projectId = state.activeProjectId
      const realIds = caseIds.filter(isRealId)
      const localOnly = caseIds.filter((id) => !isRealId(id))
      if (localOnly.length > 0) dispatch({ type: 'UNARCHIVE_CASES', caseIds: localOnly })
      if (!scope && realIds.length === 0) return true
      try {
        const data = await bulkUpdateRealCases(projectId, {
          action: 'unarchive',
          ...(scope ? { scope } : { caseIds: realIds }),
        })
        const job = await awaitQueuedBulkJob(data, { onProgress: onJobProgress })
        const outcome = bulkCasesOutcome(data, job)
        // A skipped id (in the case recycle bin) must not turn active in the cache.
        if (realIds.length > 0 && outcome.skipped.length === 0) {
          dispatch({ type: 'UNARCHIVE_CASES', caseIds: realIds })
        }
        invalidateCasesPages(projectId)
        setCasesMutationEpoch((n) => n + 1)
        await refreshFolderCounts()
        notifyInfo(bulkCasesResultMessage('Unarchived', outcome))
        return true
      } catch (err) {
        notifyError(`Couldn't unarchive test cases: ${errMsg(err)}`)
        return false
      }
    },
    [state.activeProjectId, notifyError, notifyInfo, refreshFolderCounts, invalidateCasesPages],
  )

  const getCaseVersions = useCallback(
    (caseId: string) => state.caseVersionsById?.[caseId] ?? [],
    [state.caseVersionsById],
  )

  const caseVersionsFetchedRef = useRef(new Set<string>())
  const ensureCaseVersions = useCallback(
    async (caseId: string) => {
      if (!isRealId(caseId)) return
      if (caseVersionsFetchedRef.current.has(caseId)) return
      caseVersionsFetchedRef.current.add(caseId)
      try {
        const versions = await fetchRealCaseVersions(state.activeProjectId, caseId)
        dispatch({
          type: 'SET_CASE_VERSIONS',
          caseId,
          versions: versions.map(realCaseVersionToLocal),
        })
      } catch (err) {
        caseVersionsFetchedRef.current.delete(caseId)
        notifyError(`Couldn't load version history: ${errMsg(err)}`)
      }
    },
    [state.activeProjectId, notifyError],
  )

  const restoreCaseVersion = useCallback(
    (caseId: string, versionId: string) => {
      const target = state.cases.find((c) => c.id === caseId)
      const version = (state.caseVersionsById?.[caseId] ?? []).find((v) => v.id === versionId)
      if (!target || !version) return
      if (!isRealId(caseId) || version.versionNo == null) {
        dispatch({ type: 'RESTORE_CASE_VERSION', caseId, versionId })
        return
      }
      const projectId = state.activeProjectId
      void (async () => {
        const updated = await restoreRealCaseVersion(projectId, caseId, version.versionNo!)
        dispatch({
          type: 'REPLACE_CASE',
          case: {
            ...realCaseToLocal(updated),
            customFieldValues: target.customFieldValues,
            references: target.references,
          },
          recordVersion: false,
        })
        const versions = await fetchRealCaseVersions(projectId, caseId)
        dispatch({
          type: 'SET_CASE_VERSIONS',
          caseId,
          versions: versions.map(realCaseVersionToLocal),
        })
      })().catch((err) => notifyError(`Couldn't restore test case version: ${errMsg(err)}`))
    },
    [state, notifyError],
  )

  const linkDefectToExecution = useCallback(
    (runId: string, caseId: string, defectId: string, opts?: { testRunCaseId?: string; onLinked?: () => void }) => {
      const projectId = state.activeProjectId
      const realProject = state.projectsById[projectId]?.source === 'real'
      // BUG-187: a real run case with no server id is refused before the link shows. BUG-302: a run case id the
      // server gave (the run may not be loaded) is used as it is.
      const testRunCaseId =
        realProject && isRealId(runId)
          ? (opts?.testRunCaseId ?? runCaseIdsRef.current.get(runId)?.[caseId])
          : undefined
      if (realProject && isRealId(runId) && !testRunCaseId) {
        notifyError('Defect not linked — this case is not synced yet. Reload the run and try again.')
        return
      }
      const wasLinked = executionDefectLinked(state, runId, caseId, defectId)
      dispatch({ type: 'LINK_DEFECT_TO_EXECUTION', runId, caseId, defectId })
      if (!realProject) return
      void (async () => {
        // Resolve a possibly-temp defect id to its real ULID (waiting on the
        // in-flight create if necessary). Skip if the run isn't real.
        const realDefectId = isRealId(defectId)
          ? defectId
          : await pendingDefectCreatesRef.current.get(defectId)
        if (!realDefectId || !isRealId(runId) || !testRunCaseId) return
        const defect = state.defectsById?.[realDefectId] ?? state.defectsById?.[defectId]
        const defectRef = defect?.defectKey
        if (!defectRef) return
        await linkRealDefectToRunCase(runId, testRunCaseId, {
          projectId,
          defectId: realDefectId,
          defectRef,
        })
        opts?.onLinked?.()
      })().catch((err) => {
        // BUG-395: a refusal (not a timeout, which may have landed) undoes the link this call showed.
        if (!wasLinked && !isTestlaneTimeout(err)) dispatch({ type: 'UNLINK_DEFECT_FROM_EXECUTION', runId, caseId, defectId })
        notifyError(`Couldn't link defect: ${errMsg(err)}`)
      })
    },
    [state, notifyError],
  )

  const registerDefectOnExecution = useCallback(
    (runId: string, caseId: string, defectId: string) => {
      dispatch({ type: 'LINK_DEFECT_TO_EXECUTION', runId, caseId, defectId })
    },
    [],
  )

  const saveAdminProfile = useCallback((payload: Partial<DemoState['adminSettings']['profile']>) => {
    dispatch({ type: 'admin/saveProfile', payload })
  }, [])

  const saveAdminAccount = useCallback((payload: Partial<DemoState['adminSettings']['account']>) => {
    dispatch({ type: 'admin/saveAccount', payload })
  }, [])

  const toggleAdmin2FA = useCallback((method: string) => {
    dispatch({ type: 'admin/toggle2FA', payload: { method } })
  }, [])

  const saveAdminOrganization = useCallback((payload: Partial<DemoState['adminSettings']['organization']>) => {
    dispatch({ type: 'admin/saveOrganization', payload })
  }, [])

  const lookupRoleDefinitionId = useCallback(async (roleName: string): Promise<string | null> => {
    try {
      const roles = await fetchRealRoles()
      const id = roles.find((r) => r.name === roleName)?.id ?? null
      if (roleName && !id) {
        notifyError("Couldn't assign that role because it was not found. Reload and try again.")
        return null
      }
      return id
    } catch (err) {
      if (!isSessionExpiredError(err) && !isDeactivatedAccountError(err)) {
        notifyError(`Couldn't load roles: ${errMsg(err)}`)
      }
      return null
    }
  }, [notifyError])

  const inviteAdminUser = useCallback(
    async (payload: InviteUserPayload): Promise<{ temporaryPassword: string | null; inviteEmail: 'queued' | 'suppressed' | 'not_sent' } | null> => {
      const name = `${payload.firstName.trim()} ${payload.lastName.trim()}`.trim()
      try {
        if (payload.otherOrg) {
          // WI-109: another org's first Administrator. Its projects aren't this org's, so no
          // project access is sent, and the user doesn't join this org's list.
          const real = await createRealUser({
            email: payload.email.trim(),
            name,
            role: 'Administrator',
            roleDefinitionId: payload.otherOrg.roleDefinitionId,
            silentInvite: payload.silentInvite,
            orgId: payload.otherOrg.orgId,
          })
          return { temporaryPassword: real.temporaryPassword ?? null, inviteEmail: real.inviteEmail }
        }
        const roleDefinitionId = await lookupRoleDefinitionId(payload.role)
        if (!roleDefinitionId) return null
        // WI-130: the project access goes with the invite and the server grants it; `__all__` is this
        // form's marker for every active project, never sent as such.
        const allProjects = payload.projectAccess.includes('__all__')
        let projectIds: string[] = []
        if (!allProjects && payload.projectAccess.length > 0) {
          const wantedKeys = new Set(payload.projectAccess.map((k) => k.toLowerCase()))
          projectIds = (await fetchRealProjects())
            .filter((p) => wantedKeys.has(p.slug.toLowerCase()) || wantedKeys.has(p.id.toLowerCase()))
            .map((p) => p.id)
        }
        const real = await createRealUser({
          email: payload.email.trim(),
          name,
          role: payload.role,
          roleDefinitionId,
          silentInvite: payload.silentInvite,
          allProjects,
          projectIds,
        })
        if (real.projectErrors.length > 0) {
          notifyError(
            `User created, but project access failed for: ${real.projectErrors.map((e) => e.key ?? e.projectId).join(', ')}`,
          )
        }
        invalidateUserDirectory()
        dispatch({ type: 'admin/inviteUser', payload })
        // Adopt the server's user id (the admin reducer generates its own
        // temp id internally, so match by email).
        dispatch({ type: 'RECONCILE_ADMIN_USER', email: payload.email, user: real })
        return { temporaryPassword: real.temporaryPassword ?? null, inviteEmail: real.inviteEmail }
      } catch (err) {
        notifyError(`Couldn't invite user: ${errMsg(err)}`)
        return null
      }
    },
    [notifyError, lookupRoleDefinitionId],
  )

  const setAdminUserPassword = useCallback(
    async (userId: string, password?: string): Promise<string> => {
      const result = await setRealUserPassword(userId, password)
      return result.temporaryPassword
    },
    [],
  )

  // BUG-202: the edit save is a diff (fresh/data/user-edit.ts): only changed fields are PATCHed, and
  // project access changes only the projects ticked or unticked; the org role never rewrites
  // project roles. Returns the PATCH error for the form to show instead of a toast.
  const updateAdminUser = useCallback(
    async (edit: AdminUserEdit): Promise<AdminUserEditResult> => {
      if (!isRealId(edit.id)) {
        // Local-only rows ("Testlane Admin") have no server counterpart.
        dispatch({ type: 'admin/updateUser', payload: edit.local })
        return { ok: true, projectFailures: [] }
      }
      // WI-130: one PATCH with the changed fields and the project diff; the server grants (with the
      // org role after the save) and revokes, and answers the projects that failed.
      const addProjectIds = edit.addProjects.map((p) => p.id)
      const removeProjectIds = edit.removeProjects.map((p) => p.id)
      const failed: string[] = []
      try {
        if (Object.keys(edit.patch).length > 0 || addProjectIds.length > 0 || removeProjectIds.length > 0) {
          const saved = await updateRealUser(edit.id, {
            ...edit.patch,
            ...(addProjectIds.length > 0 ? { addProjectIds } : {}),
            ...(removeProjectIds.length > 0 ? { removeProjectIds } : {}),
          })
          const keyOf = new Map([...edit.addProjects, ...edit.removeProjects].map((p) => [p.id, p.key]))
          for (const error of saved.projectErrors) {
            const key = keyOf.get(error.projectId) ?? error.key ?? error.projectId
            failed.push(removeProjectIds.includes(error.projectId) ? `revoke ${key}` : key)
          }
        }
      } catch (err) {
        if (err instanceof TestlaneApiError) return { ok: false, code: err.code, message: err.message }
        return { ok: false, code: 'UNKNOWN', message: `Couldn't update user: ${errMsg(err)}` }
      }
      if (failed.length > 0) {
        notifyError(`User updated, but project access failed for: ${failed.join(', ')}`)
      }
      // The roster cache holds names and project members.
      if (Object.keys(edit.patch).length > 0 || edit.addProjects.length > 0 || edit.removeProjects.length > 0) {
        invalidateUserDirectory()
      }
      dispatch({ type: 'admin/updateUser', payload: edit.local })
      return { ok: true, projectFailures: failed }
    },
    [notifyError],
  )

  const disableAdminUser = useCallback(
    async (id: string) => {
      if (!isRealId(id)) {
        dispatch({ type: 'admin/disableUser', payload: { id } })
        return
      }
      try {
        await updateRealUser(id, { isActive: false })
        invalidateUserDirectory()
        dispatch({ type: 'admin/disableUser', payload: { id } })
      } catch (err) {
        notifyError(`Couldn't disable user: ${errMsg(err)}`)
      }
    },
    [notifyError],
  )

  // Remove deactivates server-backed users (retains historical attribution).
  const removeAdminUser = useCallback(
    async (id: string) => {
      if (!isRealId(id)) {
        dispatch({ type: 'admin/removeUser', payload: { id } })
        return
      }
      try {
        await deleteRealUser(id)
        invalidateUserDirectory()
        dispatch({ type: 'admin/removeUser', payload: { id } })
      } catch (err) {
        notifyError(`Couldn't remove user: ${errMsg(err)}`)
        throw err
      }
    },
    [notifyError],
  )

  const reassignAdminUserHoldings = useCallback(
    async (fromUserId: string, toUserId: string): Promise<ReassignmentResult> => {
      if (!isRealId(fromUserId)) {
        return {
          libraryCasesReassigned: 0,
          libraryCasesKept: 0,
          runCasesReassigned: 0,
          runMembershipsReassigned: 0,
          runCasesKept: 0,
          runMembershipsKept: 0,
          skippedSealedRuns: [],
        }
      }
      const result = await reassignRealUserHoldings(fromUserId, toUserId)
      invalidateUserDirectory()
      return result
    },
    [],
  )

  const reactivateAdminUser = useCallback(
    async (id: string) => {
      if (!isRealId(id)) {
        dispatch({ type: 'admin/reactivateUser', payload: { id } })
        return
      }
      try {
        await updateRealUser(id, { isActive: true })
        invalidateUserDirectory()
        dispatch({ type: 'admin/reactivateUser', payload: { id } })
      } catch (err) {
        notifyError(`Couldn't reactivate user: ${errMsg(err)}`)
      }
    },
    [notifyError],
  )

  const updateAdminUserRole = useCallback(
    (id: string, role: DemoState['adminSettings']['users'][number]['role']) => {
      if (!isRealId(id)) {
        dispatch({ type: 'admin/updateUserRole', payload: { id, role } })
        return
      }
      void (async () => {
        const roleDefinitionId = await lookupRoleDefinitionId(role)
        if (!roleDefinitionId) return
        await updateRealUser(id, {
          roleDefinitionId,
        })
        dispatch({ type: 'admin/updateUserRole', payload: { id, role } })
      })().catch((err) => notifyError(`Couldn't change role: ${errMsg(err)}`))
    },
    [notifyError, lookupRoleDefinitionId],
  )

  const createAdminRole = useCallback(
    async (payload: { name: string; description: string; isProjectLevel: boolean; permissions: RolePermissions }): Promise<boolean> => {
      if (!hasRealBackend) {
        dispatch({ type: 'admin/createRole', payload })
        return true
      }
      try {
        const real = await createRealRole({
          name: payload.name,
          description: payload.description || null,
          isProjectLevel: payload.isProjectLevel,
          permissions: payload.permissions,
        })
        dispatch({ type: 'admin/createRole', payload, server: { id: real.id } })
        return true
      } catch (err) {
        notifyError(`Couldn't create role: ${errMsg(err)}`)
        return false
      }
    },
    [hasRealBackend, notifyError],
  )

  const updateAdminRole = useCallback(
    async (payload: { id: string; name: string; description: string; isProjectLevel: boolean; permissions: RolePermissions; isBuiltIn?: boolean }): Promise<boolean> => {
      if (!isRealId(payload.id)) {
        dispatch({ type: 'admin/updateRole', payload })
        return true
      }
      try {
        await updateRealRole(payload.id, payload.isBuiltIn
          ? { permissions: payload.permissions }
          : {
              name: payload.name,
              description: payload.description || null,
              isProjectLevel: payload.isProjectLevel,
              permissions: payload.permissions,
            })
        dispatch({ type: 'admin/updateRole', payload })
        return true
      } catch (err) {
        notifyError(`Couldn't update role: ${errMsg(err)}`)
        return false
      }
    },
    [notifyError],
  )

  const deleteAdminRole = useCallback(
    async (id: string): Promise<boolean> => {
      if (!isRealId(id)) {
        dispatch({ type: 'admin/deleteRole', payload: { id } })
        return true
      }
      try {
        await deleteRealRole(id)
        dispatch({ type: 'admin/deleteRole', payload: { id } })
        return true
      } catch (err) {
        // BUG-223: the server's ROLE_IN_USE message already says what can't be deleted and why.
        notifyError(
          err instanceof TestlaneApiError && err.code === 'ROLE_IN_USE' ? err.message : `Couldn't delete role: ${errMsg(err)}`,
        )
        return false
      }
    },
    [notifyError],
  )

  const addAdminCustomField = useCallback(
    async (
      payload: Omit<DemoState['adminSettings']['customFields'][number], 'id'>,
    ): Promise<void> => {
      try {
        const created = await createRealCustomField(payload)
        const fields = await fetchRealCustomFields()
        dispatch({ type: 'admin/syncCustomFields', payload: { fields } })
        if (created.enabled) {
          const snapshot = latestStateRef.current
          const assignedIds =
            created.projectIds === 'all'
              ? Object.keys(snapshot.projectsById)
              : created.projectIds
          for (const projectId of assignedIds) {
            const project = snapshot.projectsById[projectId]
            if (!project || project.activeCustomFieldIds.includes(created.id)) continue
            dispatch({
              type: 'UPDATE_ACTIVE_CUSTOM_FIELDS',
              projectId,
              activeCustomFieldIds: [...project.activeCustomFieldIds, created.id],
            })
          }
        }
        const activeProjectId = latestStateRef.current.activeProjectId
        if (isRealId(activeProjectId)) {
          try {
            const projectFields = await fetchProjectCustomFields(activeProjectId)
            dispatch({
              type: 'UPDATE_ACTIVE_CUSTOM_FIELDS',
              projectId: activeProjectId,
              activeCustomFieldIds: projectFields
                .filter((field) => field.active)
                .map((field) => field.id),
            })
          } catch {
            // Catalog write succeeded; project activation cache refreshes on next load.
          }
        }
      } catch (err) {
        notifyError(`Couldn't create custom field: ${errMsg(err)}`)
        throw err
      }
    },
    [notifyError],
  )

  const updateAdminCustomField = useCallback(
    async (
      field: DemoState['adminSettings']['customFields'][number],
      extra?: { confirmClearValues?: boolean },
    ): Promise<void> => {
      try {
        await updateRealCustomField(field, extra)
        const fields = await fetchRealCustomFields()
        dispatch({ type: 'admin/syncCustomFields', payload: { fields } })
        const activeProjectId = latestStateRef.current.activeProjectId
        if (isRealId(activeProjectId)) {
          try {
            const projectFields = await fetchProjectCustomFields(activeProjectId)
            dispatch({
              type: 'UPDATE_ACTIVE_CUSTOM_FIELDS',
              projectId: activeProjectId,
              activeCustomFieldIds: projectFields
                .filter((item) => item.active)
                .map((item) => item.id),
            })
          } catch {
            // Assignment write succeeded; activation cache refreshes on next load.
          }
        }
      } catch (err) {
        notifyError(`Couldn't update custom field: ${errMsg(err)}`)
        throw err
      }
    },
    [notifyError],
  )

  const deleteAdminCustomField = useCallback(
    async (id: string): Promise<void> => {
      try {
        await deleteRealCustomField(id)
        const fields = await fetchRealCustomFields()
        dispatch({ type: 'admin/syncCustomFields', payload: { fields } })
      } catch (err) {
        notifyError(`Couldn't delete custom field: ${errMsg(err)}`)
        throw err
      }
    },
    [notifyError],
  )

  const updateProject = useCallback(
    async (
      projectId: string,
      patch: Partial<Pick<Project, 'name' | 'key' | 'description'>>,
    ): Promise<void> => {
      if (!isRealId(projectId)) {
        dispatch({ type: 'UPDATE_PROJECT', projectId, patch })
        return
      }
      const existing = state.projectsById[projectId]
      if (!existing) {
        notifyError("Couldn't save project: project not found")
        throw new Error('PROJECT_NOT_FOUND')
      }
      const nextName = patch.name ?? existing.name
      const nextKey = (patch.key ?? existing.key).trim().toUpperCase()
      const nextDescription =
        patch.description !== undefined ? patch.description || null : existing.description ?? null
      try {
        const updated = await updateRealProject(projectId, {
          slug: nextKey.toLowerCase(),
          name: nextName,
          description: nextDescription,
        })
        dispatch({
          type: 'UPDATE_PROJECT',
          projectId,
          patch: {
            name: updated.name,
            key: updated.slug.toUpperCase(),
            description: updated.description ?? undefined,
          },
        })
      } catch (err) {
        notifyError(`Couldn't save project: ${errMsg(err)}`)
        throw err
      }
    },
    [notifyError, state.projectsById],
  )

  const refreshProjectActiveCustomFields = useCallback(
    async (projectId: string): Promise<string[] | null> => {
      if (!isRealId(projectId)) return null
      try {
        const projectFields = await fetchProjectCustomFields(projectId)
        const activeCustomFieldIds = projectFields
          .filter((field) => field.active)
          .map((field) => field.id)
        dispatch({
          type: 'UPDATE_ACTIVE_CUSTOM_FIELDS',
          projectId,
          activeCustomFieldIds,
        })
        return activeCustomFieldIds
      } catch (err) {
        console.warn('[testlane] Could not refresh project custom-field activation:', err)
        return null
      }
    },
    [],
  )

  const updateActiveCustomFields = useCallback(
    async (projectId: string, activeCustomFieldIds: string[]): Promise<void> => {
      if (!isRealId(projectId)) {
        dispatch({ type: 'UPDATE_ACTIVE_CUSTOM_FIELDS', projectId, activeCustomFieldIds })
        return
      }
      try {
        const savedIds = await setRealProjectActiveCustomFields(projectId, activeCustomFieldIds)
        dispatch({
          type: 'UPDATE_ACTIVE_CUSTOM_FIELDS',
          projectId,
          activeCustomFieldIds: savedIds,
        })
      } catch (err) {
        notifyError(`Couldn't save custom-field activation: ${errMsg(err)}`)
        throw err
      }
    },
    [notifyError],
  )

  const updateProjectSettings = useCallback(
    async (projectId: string, projectSettings: ProjectSettings): Promise<void> => {
      if (!isRealId(projectId)) {
        dispatch({ type: 'UPDATE_PROJECT_SETTINGS', projectId, projectSettings })
        return
      }
      try {
        await updateRealProjectSettings(projectId, { ...projectSettings })
        dispatch({ type: 'UPDATE_PROJECT_SETTINGS', projectId, projectSettings })
      } catch (err) {
        notifyError(`Couldn't save project settings: ${errMsg(err)}`)
        throw err
      }
    },
    [notifyError],
  )

  const getProjectByKeyFn = useCallback((key: string) => getProjectByKey(state, key), [state])
  const isProjectKeyUniqueFn = useCallback(
    (key: string, excludeProjectId?: string) => isProjectKeyUnique(state, key, excludeProjectId),
    [state],
  )

  const deleteProject = useCallback((projectId: string) => {
    dispatch({ type: 'DELETE_PROJECT', projectId })
  }, [])

  const setActiveProject = useCallback((projectId: string) => {
    dispatch({ type: 'SET_ACTIVE_PROJECT', projectId })
  }, [])

  const isRunSealed = currentRun?.sealed ?? false

  const value = useMemo(
    () => ({
      state,
      dispatch,
      realProjectsLoaded,
      refreshProjects: refetchRealProjects,
      notifyError,
      notifyInfo,
      activeProjectDataLoading,
      activeProject,
      projects,
      activeFolders,
      activeCases,
      activeRuns,
      activePlans,
      archivedPlans,
      activeRequirements,
      activeDefects,
      currentRun,
      getActiveProject: () => getActiveProject(state),
      listProjects: () => listProjects(state),
      listActiveProjectFolders: () => listActiveProjectFolders(state),
      listActiveProjectTestCases: () => listActiveProjectTestCases(state),
      listActiveProjectRuns: () => listActiveProjectRuns(state),
      getProjectByKey: getProjectByKeyFn,
      isProjectKeyUnique: isProjectKeyUniqueFn,
      adminSettings: state.adminSettings,
      currentActor,
      saveAdminProfile,
      saveAdminAccount,
      toggleAdmin2FA,
      saveAdminOrganization,
      inviteAdminUser,
      setAdminUserPassword,
      updateAdminUser,
      disableAdminUser,
      removeAdminUser,
      reassignAdminUserHoldings,
      reactivateAdminUser,
      updateAdminUserRole,
      createAdminRole,
      updateAdminRole,
      deleteAdminRole,
      addAdminCustomField,
      updateAdminCustomField,
      deleteAdminCustomField,
      updateProject,
      updateActiveCustomFields,
      refreshProjectActiveCustomFields,
      updateProjectSettings,
      deleteProject,
      setActiveProject,
      getCase,
      folderCaseCounts,
      folderCountProjectId,
      projectCaseCount,
      casesMutationEpoch,
      refreshFolderCounts,
      refreshActiveProjectCasesAndFolders,
      loadCasesPage,
      loadRunsPage,
      loadPlansPage,
      loadPlanByKey,
      loadRequirementsPage,
      loadDefectsPage,
      ensureCasesLoaded,
      ensureRequirementsLoaded,
      ensureDefectsLoaded,
      lastCreatedCase,
      ensureRunByKey,
      addCase,
      updateCase,
      replaceCase,
      moveCases,
      copyCasesServer,
      copyFolder,
      transferFolder,
      reorderCases,
      assignCases,
      setCaseFields,
      archiveCases,
      unarchiveCases,
      getCaseVersions,
      ensureCaseVersions,
      restoreCaseVersion,
      restoreCase,
      restoreFolder,
      restorePlan,
      purgeCaseNow,
      purgeFolderNow,
      purgePlanNow,
      purgeRunNow,
      restoreRecycleBinItems,
      purgeRecycleBinItems,
      recycleBinRows,
      fetchRecycleBin,
      deleteCase,
      recycleCases,
      restoreRecycledCases,
      updateExecution,
      addStepComment,
      addGeneralComment,
      sealRun,
      unsealRun,
      setCurrentRun,
      createRun,
      duplicateRun,
      archiveRun,
      unarchiveRun,
      createRerun,
      deleteRun,
      editRun,
      addCasesToRun,
      getStepSnapshotId,
      registerRunMembershipPage,
      registerRunMembershipDetail,
      setRunAssignees,
      assignRunCases,
      addPlan,
      updatePlan,
      deletePlan,
      archivePlan,
      unarchivePlan,
      duplicatePlan,
      ensurePlanCaseIds,
      spawnRunFromPlan,
      addFolder,
      updateFolder,
      deleteFolder,
      isRunSealed,
      updateRequirement,
      linkRequirementToCase,
      unlinkRequirementFromCase,
      linkDefectToCase,
      unlinkDefectFromCase,
      ingestRequirement,
      ingestDefect,
      updateDefect,
      linkDefectToExecution,
      registerDefectOnExecution,
      attachExternalDefectRefToExecution,
      getDefect,
      getRequirement,
      activeSavedReports,
      saveReport,
      renameSavedReport,
      setSavedReportShared,
      editSavedReport,
      deleteSavedReport,
      activeExports,
      recordExport,
      deleteExport,
      dashboardLayout,
      setDashboardLayout,
      dashboardLayoutSaving,
      activeScheduledRuns,
      addScheduledRun,
      updateScheduledRun,
      deleteScheduledRun,
      checkDueScheduledRuns,
      listSavedFilters,
      saveFilter,
      renameSavedFilter,
      deleteSavedFilter,
    }),
    [
      state,
      realProjectsLoaded,
      refetchRealProjects,
      notifyError,
      notifyInfo,
      activeProjectDataLoading,
      activeProject,
      projects,
      activeFolders,
      activeCases,
      activeRuns,
      activePlans,
      archivedPlans,
      activeRequirements,
      activeDefects,
      currentRun,
      getProjectByKeyFn,
      isProjectKeyUniqueFn,
      saveAdminProfile,
      saveAdminAccount,
      toggleAdmin2FA,
      saveAdminOrganization,
      inviteAdminUser,
      setAdminUserPassword,
      updateAdminUser,
      disableAdminUser,
      removeAdminUser,
      reassignAdminUserHoldings,
      reactivateAdminUser,
      updateAdminUserRole,
      createAdminRole,
      updateAdminRole,
      deleteAdminRole,
      currentActor,
      addAdminCustomField,
      updateAdminCustomField,
      deleteAdminCustomField,
      updateProject,
      updateActiveCustomFields,
      refreshProjectActiveCustomFields,
      updateProjectSettings,
      deleteProject,
      setActiveProject,
      getCase,
      folderCaseCounts,
      folderCountProjectId,
      projectCaseCount,
      casesMutationEpoch,
      refreshFolderCounts,
      refreshActiveProjectCasesAndFolders,
      loadCasesPage,
      loadRunsPage,
      loadPlansPage,
      loadPlanByKey,
      loadRequirementsPage,
      loadDefectsPage,
      ensureCasesLoaded,
      ensureRequirementsLoaded,
      ensureDefectsLoaded,
      lastCreatedCase,
      ensureRunByKey,
      addCase,
      updateCase,
      replaceCase,
      moveCases,
      copyCasesServer,
      copyFolder,
      transferFolder,
      reorderCases,
      assignCases,
      setCaseFields,
      archiveCases,
      unarchiveCases,
      getCaseVersions,
      ensureCaseVersions,
      restoreCaseVersion,
      restoreCase,
      restoreFolder,
      restorePlan,
      purgeCaseNow,
      purgeFolderNow,
      purgePlanNow,
      purgeRunNow,
      restoreRecycleBinItems,
      purgeRecycleBinItems,
      recycleBinRows,
      fetchRecycleBin,
      deleteCase,
      recycleCases,
      restoreRecycledCases,
      updateExecution,
      addStepComment,
      addGeneralComment,
      sealRun,
      unsealRun,
      setCurrentRun,
      createRun,
      duplicateRun,
      archiveRun,
      unarchiveRun,
      createRerun,
      deleteRun,
      editRun,
      addCasesToRun,
      getStepSnapshotId,
      registerRunMembershipPage,
      registerRunMembershipDetail,
      setRunAssignees,
      assignRunCases,
      addPlan,
      updatePlan,
      deletePlan,
      archivePlan,
      unarchivePlan,
      duplicatePlan,
      ensurePlanCaseIds,
      spawnRunFromPlan,
      addFolder,
      updateFolder,
      deleteFolder,
      isRunSealed,
      updateRequirement,
      linkRequirementToCase,
      unlinkRequirementFromCase,
      linkDefectToCase,
      unlinkDefectFromCase,
      ingestRequirement,
      ingestDefect,
      updateDefect,
      linkDefectToExecution,
      registerDefectOnExecution,
      attachExternalDefectRefToExecution,
      getDefect,
      getRequirement,
      activeSavedReports,
      saveReport,
      renameSavedReport,
      setSavedReportShared,
      editSavedReport,
      deleteSavedReport,
      activeExports,
      recordExport,
      deleteExport,
      dashboardLayout,
      setDashboardLayout,
      dashboardLayoutSaving,
      activeScheduledRuns,
      addScheduledRun,
      updateScheduledRun,
      deleteScheduledRun,
      checkDueScheduledRuns,
      listSavedFilters,
      saveFilter,
      renameSavedFilter,
      deleteSavedFilter,
    ],
  )

  const hasProjects = Object.keys(state.projectsById).length > 0
  // WI-109: a new organisation has no projects; its Administrators still reach Admin to create one.
  const { me } = useMe()
  const adminWithoutProjects =
    !hasProjects && realProjectsLoaded && pathname.startsWith('/admin') && me !== null && me.roleLevel <= 1

  return (
    <FreshContext.Provider value={value}>
      {(hasProjects || allowNoProjects || adminWithoutProjects) && !apiUnreachable && !accountDeactivated && !sessionExpired ? (
        children
      ) : (
        <BootGate
          resolved={realProjectsLoaded}
          apiUnreachable={apiUnreachable}
          accountDeactivated={accountDeactivated}
          sessionExpired={sessionExpired}
          onRetry={refetchRealProjects}
        />
      )}
      {writeErrors.length > 0 ? (
        <div style={{ position: 'fixed', bottom: 16, right: 16, display: 'flex', flexDirection: 'column', gap: 8, zIndex: 4000, maxWidth: 380 }}>
          {writeErrors.map((e) => (
            <div
              key={e.id}
              role={e.kind === 'info' ? 'status' : 'alert'}
              style={{
                background: e.kind === 'info' ? 'var(--text2)' : '#7f1d1d',
                // WI-123: the info toast's fill follows the theme, so its text is the surface colour
                color: e.kind === 'info' ? 'var(--surface)' : '#fff',
                borderRadius: 8,
                padding: '10px 14px',
                fontSize: 13,
                boxShadow: '0 4px 12px rgba(0,0,0,.25)',
                display: 'flex',
                gap: 8,
                alignItems: 'flex-start',
              }}
            >
              <i
                className={`ti ${e.kind === 'info' ? 'ti-check' : 'ti-alert-triangle'}`}
                style={{ fontSize: 15, marginTop: 1 }}
                aria-hidden
              />
              <span style={{ flex: 1 }}>
                {e.message}
                {e.kind === 'error' ? (
                  <>
                    {' '}
                    <button
                      type="button"
                      onClick={() => {
                        setWriteErrors((prev) => prev.filter((x) => x.id !== e.id))
                        openReportIssue({ summary: e.message })
                      }}
                      style={{ background: 'none', border: 'none', color: 'inherit', cursor: 'pointer', padding: 0, font: 'inherit', fontWeight: 600, textDecoration: 'underline', whiteSpace: 'nowrap' }}
                    >
                      Report this
                    </button>
                  </>
                ) : null}
              </span>
              <button
                type="button"
                onClick={() => setWriteErrors((prev) => prev.filter((x) => x.id !== e.id))}
                style={{ background: 'none', border: 'none', color: 'inherit', cursor: 'pointer', padding: 0 }}
                aria-label="Dismiss"
              >
                <i className="ti ti-x" style={{ fontSize: 13 }} />
              </button>
            </div>
          ))}
        </div>
      ) : null}
    </FreshContext.Provider>
  )
}

export function useFresh() {
  const ctx = useContext(FreshContext)
  if (!ctx) throw new Error('useFresh must be used within FreshProvider')
  return ctx
}
