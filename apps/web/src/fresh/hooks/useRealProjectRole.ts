'use client'

/**
 * The signed-in session's effective role for the active project (backed by
 * GET /api/projects/:projectId/my-role). `role` is the granular
 * `role_definitions.name`. Gating booleans come from the resolved
 * permission set, not a coarse tier comparison.
 */

import { useEffect, useState } from 'react'
import type { RunPolicyValue } from '@/lib/testlane/organisation-client'
import { BUILTIN_ROLE_LEVELS } from '../data/rbac'

/** WI-134: one run policy as the project resolves it (its override, else the organisation's value). */
export interface ResolvedRunPolicy {
  effective: RunPolicyValue
  orgDefault: RunPolicyValue
  projectOverride: RunPolicyValue | null
}

export interface ProjectRunPolicies {
  reopenRuns: ResolvedRunPolicy
  editResults: ResolvedRunPolicy
}

const RUN_POLICY_VALUES: readonly string[] = ['unlimited', 'never', 'admins_only']

function readResolvedPolicy(raw: unknown): ResolvedRunPolicy | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const value = (v: unknown) => (typeof v === 'string' && RUN_POLICY_VALUES.includes(v) ? (v as RunPolicyValue) : null)
  const effective = value(r.effective)
  const orgDefault = value(r.orgDefault)
  if (!effective || !orgDefault) return null
  return { effective, orgDefault, projectOverride: value(r.projectOverride) }
}

export interface RealProjectRole {
  /** True once the my-role answer (or its failure) is in; false while it loads (BUG-233). */
  loaded: boolean
  /** BUG-512: the my-role read failed (non-2xx, no `data`, or a network error); every flag is then false. */
  failed: boolean
  role: string | null
  level: number | null
  orgLevel: number | null
  canManageProjects: boolean
  canViewOthersWork: boolean
  canPurgeCases: boolean
  canPurgePlans: boolean
  canPurgeRuns: boolean
  canCreateCases: boolean
  /** testCases.edit: enter a case's Edit mode (SN-14, Q6). */
  canEditCases: boolean
  /** testCases.delete: move a case or folder to the Recycle Bin (BUG-268). */
  canDeleteCases: boolean
  /** testPlans.create: New plan and Duplicate (BUG-268). */
  canCreatePlans: boolean
  /** testPlans.edit: edit, archive, restore a plan and change its queries (BUG-268). */
  canEditPlans: boolean
  /** testPlans.delete: move a plan to the Recycle Bin (BUG-268). */
  canDeletePlans: boolean
  canCreateRequirements: boolean
  /** scheduledRuns.edit: "Check for due runs" and the check on opening Plans (claimDueScheduledRunsForActor, BUG-288). */
  canFireSchedules: boolean
  /** scheduledRuns.edit: delete a schedule; with testRuns.create also pause, resume, edit and create one (BUG-288). */
  canEditSchedules: boolean
  /** testRuns.create: also needed to set a schedule (the server fires it as its creator, WI-39). */
  canCreateRuns: boolean
  /** testRuns.execute: record results, notes and comments, assign cases in a run (BUG-265). */
  canExecuteRuns: boolean
  /** testRuns.edit: also deletes anyone's result comment (WI-97). */
  canEditRuns: boolean
  /** `testRuns.delete`: Delete a run to the Recycle Bin (BUG-133/FU-1, BUG-240). */
  canDeleteRuns: boolean
  /** WI-134: the project's resolved run policies; null until loaded. */
  runPolicies: ProjectRunPolicies | null
  /** WI-134: testRuns.edit and the re-open policy allows this actor; false until loaded. */
  canReopenRuns: boolean
  /** WI-134: testRuns.execute and the edit-results policy allows this actor; false until loaded. */
  canEditRecordedResults: boolean
  /** defects.create: + New defect and the Reports drill-down's Link defect (BUG-316). */
  canCreateDefects: boolean
  /** defects.edit: link or unlink a defect to a case or an execution (BUG-316). */
  canEditDefects: boolean
  /** requirements.edit: link or unlink a requirement to a case, and the case panel's Jira panel (BUG-316). */
  canEditRequirements: boolean
  /** attachments.create: add or remove attachments on a case or a defect (BUG-316). */
  canAddAttachments: boolean
  /** savedFilters.create: Test Cases' "Save current filter" (BUG-316). */
  canCreateSavedFilters: boolean
  /** savedFilters.edit: rename a saved filter (BUG-316). */
  canEditSavedFilters: boolean
  /** savedFilters.delete: delete a saved filter (BUG-316). */
  canDeleteSavedFilters: boolean
  /** reports.create: Reports' Save as report and Create similar (WI-213). */
  canCreateReports: boolean
}

const NOT_LOADED: RealProjectRole = {
  loaded: false,
  failed: false,
  role: null,
  level: null,
  orgLevel: null,
  canManageProjects: false,
  canViewOthersWork: false,
  canPurgeCases: false,
  canPurgePlans: false,
  canPurgeRuns: false,
  canCreateCases: false,
  canEditCases: false,
  canDeleteCases: false,
  canCreatePlans: false,
  canEditPlans: false,
  canDeletePlans: false,
  canCreateRequirements: false,
  canFireSchedules: false,
  canEditSchedules: false,
  canCreateRuns: false,
  canExecuteRuns: false,
  canEditRuns: false,
  canDeleteRuns: false,
  runPolicies: null,
  canReopenRuns: false,
  canEditRecordedResults: false,
  canCreateDefects: false,
  canEditDefects: false,
  canEditRequirements: false,
  canAddAttachments: false,
  canCreateSavedFilters: false,
  canEditSavedFilters: false,
  canDeleteSavedFilters: false,
  canCreateReports: false,
}

/** BUG-512: what a dimmed button says when the role couldn't be read. */
export const ROLE_CHECK_FAILED_TITLE = "Couldn't check your access to this project. Reload the page to try again."

/**
 * BUG-507: the hover title of a button dimmed for the user's role. Nothing while the role loads (a button never
 * blames the role before the answer is in), the failure line when the read failed (BUG-512), else `reason`.
 */
export function roleBlockedTitle(role: Pick<RealProjectRole, 'loaded' | 'failed'>, reason: string): string | undefined {
  if (!role.loaded) return undefined
  if (role.failed) return ROLE_CHECK_FAILED_TITLE
  return reason
}

export function useRealProjectRole(projectId: string | undefined): RealProjectRole {
  const [state, setState] = useState<RealProjectRole>(NOT_LOADED)

  useEffect(() => {
    if (!projectId) {
      setState(NOT_LOADED)
      return
    }
    let cancelled = false
    fetch(`/api/projects/${projectId}/my-role`, { credentials: 'same-origin' })
      .then((res) => (res.ok ? res.json() : null))
      .then((json: { data?: Partial<Omit<RealProjectRole, 'runPolicies'>> & { permissions?: Record<string, boolean>; runPolicies?: Record<string, unknown> } } | null) => {
        if (cancelled) return
        const data = json?.data
        if (!data) {
          setState({ ...NOT_LOADED, loaded: true, failed: true })
          return
        }
        const orgLevel = typeof data.orgLevel === 'number' ? data.orgLevel : null
        const reopenRuns = readResolvedPolicy(data.runPolicies?.reopenRuns)
        const editResults = readResolvedPolicy(data.runPolicies?.editResults)
        const canPurge = orgLevel !== null && orgLevel <= BUILTIN_ROLE_LEVELS['Super Admin']
        setState({
          loaded: true,
          failed: false,
          role: data.role ?? null,
          level: typeof data.level === 'number' ? data.level : null,
          orgLevel,
          canManageProjects: data.canManageProjects === true,
          canViewOthersWork: data.permissions?.['myWork.viewOthers'] === true,
          canPurgeCases: canPurge,
          canPurgePlans: canPurge,
          canPurgeRuns: canPurge,
          canCreateCases: data.permissions?.['testCases.create'] === true,
          canEditCases: data.permissions?.['testCases.edit'] === true,
          canDeleteCases: data.permissions?.['testCases.delete'] === true,
          canCreatePlans: data.permissions?.['testPlans.create'] === true,
          canEditPlans: data.permissions?.['testPlans.edit'] === true,
          canDeletePlans: data.permissions?.['testPlans.delete'] === true,
          canCreateRequirements: data.permissions?.['requirements.create'] === true,
          canFireSchedules: data.permissions?.['scheduledRuns.edit'] === true,
          canEditSchedules: data.permissions?.['scheduledRuns.edit'] === true,
          canCreateRuns: data.permissions?.['testRuns.create'] === true,
          canExecuteRuns: data.permissions?.['testRuns.execute'] === true,
          canEditRuns: data.permissions?.['testRuns.edit'] === true,
          canDeleteRuns: data.permissions?.['testRuns.delete'] === true,
          runPolicies: reopenRuns && editResults ? { reopenRuns, editResults } : null,
          canReopenRuns: data.runPolicies?.canReopenRuns === true,
          canEditRecordedResults: data.runPolicies?.canEditRecordedResults === true,
          canCreateDefects: data.permissions?.['defects.create'] === true,
          canEditDefects: data.permissions?.['defects.edit'] === true,
          canEditRequirements: data.permissions?.['requirements.edit'] === true,
          canAddAttachments: data.permissions?.['attachments.create'] === true,
          canCreateSavedFilters: data.permissions?.['savedFilters.create'] === true,
          canEditSavedFilters: data.permissions?.['savedFilters.edit'] === true,
          canDeleteSavedFilters: data.permissions?.['savedFilters.delete'] === true,
          canCreateReports: data.permissions?.['reports.create'] === true,
        })
      })
      .catch(() => {
        if (!cancelled) setState({ ...NOT_LOADED, loaded: true, failed: true })
      })
    return () => {
      cancelled = true
    }
  }, [projectId])

  return state
}

/**
 * WI-134: why the Test Runs screen disables Re-open or a recorded result's controls, for the project's resolved
 * policy (the same wording as the server's refusal). Undefined while loading, when allowed, or when the role lacks
 * the permission anyway (its own title applies then).
 */
export function runPolicyBlockedTitles(
  role: Pick<RealProjectRole, 'loaded' | 'runPolicies' | 'canEditRuns' | 'canExecuteRuns' | 'canReopenRuns' | 'canEditRecordedResults'>,
): { reopen?: string; recorded?: string } {
  if (!role.loaded || !role.runPolicies) return {}
  const reopen = role.runPolicies.reopenRuns.effective
  const edit = role.runPolicies.editResults.effective
  return {
    reopen:
      role.canEditRuns && !role.canReopenRuns
        ? reopen === 'never'
          ? "This project's run policy doesn't allow re-opening closed runs."
          : 'Only Project Administrators and above can re-open closed runs in this project.'
        : undefined,
    recorded:
      role.canExecuteRuns && !role.canEditRecordedResults
        ? edit === 'never'
          ? "A recorded result can't be changed in this project."
          : 'Only Project Administrators and above can change a recorded result in this project.'
        : undefined,
  }
}
