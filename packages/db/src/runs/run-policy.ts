import { eq } from 'drizzle-orm'
import { organisations, projects } from '../../schema'
import { getDb } from '../index'
import { getEffectiveProjectLevel } from '../rbac/assert-min-role'
import { BUILTIN_ROLE_LEVELS } from '../rbac/permissions'

/**
 * WI-134 (run policies): the run policies an organisation sets and a project may override.
 *
 * - `allowReopeningTestRuns`: who may re-open a closed run.
 * - `allowEditingTestResults`: who may change a result already recorded on an active run.
 * - `allowReopeningMilestones` (N-WI-21 task-02): who may reopen a closed milestone. Enforced by the server; the Admin
 *   screens still show its control as Coming soon.
 *
 * Each is `unlimited` (anyone the permissions allow), `never` or `admins_only`. A missing value, a missing
 * key or an unknown string reads as `unlimited`, today's behaviour. Free of service imports, so services
 * and routes can both use it. `organisations.settings` is read only through `readOrgRunPolicies`; a project's
 * policies resolve through `resolveRunPolicies` (its override, else its organisation's value).
 */

export type RunPolicyValue = 'unlimited' | 'never' | 'admins_only'

export const RUN_POLICY_VALUES: readonly RunPolicyValue[] = ['unlimited', 'never', 'admins_only']

export const RUN_POLICY_KEYS = ['allowReopeningTestRuns', 'allowEditingTestResults', 'allowReopeningMilestones'] as const

export type RunPolicyKey = (typeof RUN_POLICY_KEYS)[number]

export type OrgRunPolicies = Record<RunPolicyKey, RunPolicyValue>

export function isRunPolicyValue(raw: unknown): raw is RunPolicyValue {
  return typeof raw === 'string' && (RUN_POLICY_VALUES as readonly string[]).includes(raw)
}

/** Unknown, missing or malformed → `unlimited`. */
export function normalizeRunPolicyValue(raw: unknown): RunPolicyValue {
  return isRunPolicyValue(raw) ? raw : 'unlimited'
}

/** The organisation's policies from `organisations.settings`, every key always present. */
export function readOrgRunPolicies(settings: Record<string, string> | null | undefined): OrgRunPolicies {
  return {
    allowReopeningTestRuns: normalizeRunPolicyValue(settings?.allowReopeningTestRuns),
    allowEditingTestResults: normalizeRunPolicyValue(settings?.allowEditingTestResults),
    allowReopeningMilestones: normalizeRunPolicyValue(settings?.allowReopeningMilestones),
  }
}

// ---------------------------------------------------------------------------
// Task-02: resolving a project's policies and applying them to an actor.
// ---------------------------------------------------------------------------

/** One policy as a project resolves it: the project's override, else its organisation's value, else Unlimited. */
export interface ResolvedRunPolicy {
  effective: RunPolicyValue
  orgDefault: RunPolicyValue
  /** The project's own value, or null when it inherits (`inherit`, missing or unknown). */
  projectOverride: RunPolicyValue | null
}

export type ResolvedRunPolicies = Record<RunPolicyKey, ResolvedRunPolicy>

function resolveOne(orgValue: RunPolicyValue, projectRaw: unknown): ResolvedRunPolicy {
  const projectOverride = isRunPolicyValue(projectRaw) ? projectRaw : null
  return { effective: projectOverride ?? orgValue, orgDefault: orgValue, projectOverride }
}

/**
 * The project's policies, by the project's own organisation (never the actor's effective org, WI-109),
 * in one query. A missing project resolves Unlimited twice: callers have already checked the project.
 */
export async function resolveRunPolicies(projectId: string): Promise<ResolvedRunPolicies> {
  const [row] = await getDb()
    .select({ projectSettings: projects.settings, orgSettings: organisations.settings })
    .from(projects)
    .innerJoin(organisations, eq(organisations.id, projects.orgId))
    .where(eq(projects.id, projectId))
    .limit(1)
  const org = readOrgRunPolicies(row?.orgSettings ?? null)
  return {
    allowReopeningTestRuns: resolveOne(org.allowReopeningTestRuns, row?.projectSettings?.allowReopeningTestRuns),
    allowEditingTestResults: resolveOne(org.allowEditingTestResults, row?.projectSettings?.allowEditingTestResults),
    allowReopeningMilestones: resolveOne(org.allowReopeningMilestones, row?.projectSettings?.allowReopeningMilestones),
  }
}

/**
 * Whether a policy value lets an actor at this effective project level act (WI-134 D3). Never binds everyone but a
 * Super Admin (level 0, Riley 2026-10-29); Admins only means Project Administrator (level 2) or above. A custom role
 * (level 3) and a non-member (null) are not admins. The permission checks run before this: the policy only narrows.
 */
export function runPolicyAllows(value: RunPolicyValue, effectiveLevel: number | null): boolean {
  if (value === 'unlimited') return true
  if (value === 'never') return effectiveLevel === BUILTIN_ROLE_LEVELS['Super Admin']
  return effectiveLevel !== null && effectiveLevel <= BUILTIN_ROLE_LEVELS['Project Administrator']
}

/** The refusal the server sends and the screen shows, for a value that refuses (`never` or `admins_only`). */
export function runPolicyRefusalMessage(key: RunPolicyKey, value: RunPolicyValue): string {
  if (key === 'allowReopeningTestRuns') {
    return value === 'never'
      ? "This project's run policy doesn't allow re-opening closed runs."
      : 'Only Project Administrators and above can re-open closed runs in this project.'
  }
  if (key === 'allowReopeningMilestones') {
    return value === 'never'
      ? "This project's policy doesn't allow re-opening closed milestones."
      : 'Only Project Administrators and above can re-open closed milestones in this project.'
  }
  return value === 'never'
    ? "This project's run policy doesn't allow changing a recorded result."
    : 'Only Project Administrators and above can change a recorded result in this project.'
}

/**
 * Resolve one policy for an actor on a project: null when allowed, else the refusal message. One resolution and one
 * level lookup; callers ask only when the action is a policy matter (re-opening a closed run, changing a recorded result).
 */
export async function runPolicyRefusal(actorId: string, projectId: string, key: RunPolicyKey): Promise<string | null> {
  const policy = (await resolveRunPolicies(projectId))[key]
  if (policy.effective === 'unlimited') return null
  const level = await getEffectiveProjectLevel(actorId, projectId)
  return runPolicyAllows(policy.effective, level) ? null : runPolicyRefusalMessage(key, policy.effective)
}
