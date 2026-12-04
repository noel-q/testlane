/**
 * OrganisationService.ts
 * Testlane — Service layer
 *
 * WI-109 (Testlane becomes multi-tenant). A Super Admin (org role level 0) has a
 * home org (`users.org_id`) and works in one org at a time, the effective org
 * (`users.active_org_id`, read through `getActorOrgAccess`). Everyone else
 * works in their own org and can't switch. The switch applies to the user's
 * browser sessions; API tokens act in the home org (BUG-271).
 */

import { and, asc, eq, sql } from 'drizzle-orm'
import { organisations, projects, roleDefinitions, users } from '../schema'
import { db } from '../src/index'
import { getActorOrgAccess, isOrgAdminLevel, SUPER_ADMIN_LEVEL } from '../src/rbac/assert-min-role'
import { invalidateRbac } from '../src/rbac/request-scope'
import {
  isRunPolicyValue,
  readOrgRunPolicies,
  RUN_POLICY_KEYS,
  type OrgRunPolicies,
  type RunPolicyKey,
  type RunPolicyValue,
} from '../src/runs/run-policy'
import { buildBuiltinRoleRows } from '../src/seed/admin-seed'
import {
  isValidPdfRowCap,
  PDF_ROW_CAP_DEFAULT,
  PDF_ROW_CAP_SETTING,
  readOrgPdfRowCap,
} from '../src/export/pdf-row-cap'
import { createId } from '../src/utils/id'
import { recordAudit } from './AuditService'

export type OrganisationServiceErrorCode =
  | 'INSUFFICIENT_PERMISSIONS'
  | 'ORG_NOT_FOUND'
  | 'ORG_SLUG_TAKEN'
  | 'ORG_HAS_SUPER_ADMIN'
  | 'INVALID_INPUT'

export class OrganisationServiceError extends Error {
  constructor(
    message: string,
    public readonly code: OrganisationServiceErrorCode,
  ) {
    super(message)
    this.name = 'OrganisationServiceError'
  }
}

export type OrganisationSummary = { id: string; slug: string; name: string }

/** A row of Admin › Organisation (task-02). Counts are users and projects of the org. */
export type OrganisationListItem = OrganisationSummary & {
  isActive: boolean
  createdAt: Date
  userCount: number
  projectCount: number
  /** Super Admins only (null for anyone else): the org's built-in Administrator role, for inviting its first Admin (WI-109 task-05). */
  administratorRoleDefinitionId: string | null
  /** WI-134: the org's two run policies, normalised (never null; NULL settings read as Unlimited). */
  runPolicies: OrgRunPolicies
  /** WI-219: the most rows one list PDF holds (Audit Trail, Users), normalised (the default when unset). */
  pdfRowCap: number
}

const LIST_COLUMNS = {
  id: organisations.id,
  slug: organisations.slug,
  name: organisations.name,
  isActive: organisations.isActive,
  createdAt: organisations.createdAt,
  // Correlated on the qualified column: drizzle would render a bare `id` here, which the subquery reads as its own.
  userCount: sql<number>`(SELECT COUNT(*) FROM users u WHERE u.org_id = \`organisations\`.\`id\`)`,
  projectCount: sql<number>`(SELECT COUNT(*) FROM projects p WHERE p.org_id = \`organisations\`.\`id\`)`,
  administratorRoleDefinitionId: sql<string | null>`(SELECT rd.id FROM role_definitions rd WHERE rd.org_id = \`organisations\`.\`id\` AND rd.name = 'Administrator' AND rd.is_built_in = 1 LIMIT 1)`,
  settings: organisations.settings,
}

type ListRow = Omit<OrganisationListItem, 'runPolicies' | 'pdfRowCap'> & { settings: Record<string, string> | null }

/** The raw `settings` stays inside this service; callers get the normalised `runPolicies`. */
function toListItem(row: ListRow): OrganisationListItem {
  const { settings, ...rest } = row
  return {
    ...rest,
    userCount: Number(row.userCount),
    projectCount: Number(row.projectCount),
    runPolicies: readOrgRunPolicies(settings),
    pdfRowCap: readOrgPdfRowCap(settings),
  }
}

/** Slugs: lowercase a-z, 0-9 and `-`, 2-50 characters; fixed once created (links use them). */
export const ORG_SLUG_PATTERN = /^[a-z0-9-]{2,50}$/

const deny = () => new OrganisationServiceError('Insufficient permissions for this action.', 'INSUFFICIENT_PERMISSIONS')

async function requireActor(actorId: string) {
  const actor = await getActorOrgAccess(actorId)
  if (!actor?.isActive || !isOrgAdminLevel(actor.level)) throw deny()
  return actor
}

async function requireSuperAdmin(actorId: string) {
  const actor = await requireActor(actorId)
  if (!actor.isSuperAdmin) throw deny()
  return actor
}

function isDuplicateKeyError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'errno' in err && (err as { errno: number }).errno === 1062
}

/**
 * Super Admins: every organisation, by name. Administrators: their own org only.
 * Everyone else: 403.
 */
export async function listOrganisations(actorId: string): Promise<OrganisationListItem[]> {
  const actor = await requireActor(actorId)
  const rows = await db
    .select(LIST_COLUMNS)
    .from(organisations)
    .where(actor.isSuperAdmin ? undefined : eq(organisations.id, actor.orgId))
    .orderBy(asc(organisations.name))
  return rows.map((r) => ({
    ...toListItem(r),
    administratorRoleDefinitionId: actor.isSuperAdmin ? r.administratorRoleDefinitionId : null,
  }))
}

/**
 * Super Admin only. The org and its seven built-in roles, in one transaction; no users,
 * projects or mail settings (its first Admin is invited next).
 */
export async function createOrganisation(input: {
  actorId: string
  name: string
  slug: string
}): Promise<OrganisationListItem> {
  await requireSuperAdmin(input.actorId)
  const name = input.name.trim()
  if (!name || name.length > 255 || !ORG_SLUG_PATTERN.test(input.slug)) {
    throw new OrganisationServiceError('Name or slug is invalid.', 'INVALID_INPUT')
  }
  const orgId = createId()
  try {
    await db.transaction(async (tx) => {
      await tx.insert(organisations).values({ id: orgId, slug: input.slug, name, isActive: true })
      await tx.insert(roleDefinitions).values(buildBuiltinRoleRows(orgId, () => createId()))
      await recordAudit(
        {
          orgId,
          projectId: null,
          entityType: 'organisation',
          entityId: orgId,
          action: 'organisation.created',
          actorId: input.actorId,
          newValue: { name, slug: input.slug },
        },
        tx,
      )
    })
  } catch (err) {
    if (isDuplicateKeyError(err)) {
      throw new OrganisationServiceError('An organisation with this slug already exists.', 'ORG_SLUG_TAKEN')
    }
    throw err
  }
  return requireListItem(orgId)
}

async function requireListItem(orgId: string): Promise<OrganisationListItem> {
  return toListItem(await requireListRow(orgId))
}

async function requireListRow(orgId: string): Promise<ListRow> {
  const [row] = await db
    .select(LIST_COLUMNS)
    .from(organisations)
    .where(eq(organisations.id, orgId))
    .limit(1)
  if (!row) throw new OrganisationServiceError('Organisation not found.', 'ORG_NOT_FOUND')
  return row
}

/**
 * PATCH an organisation: `name` and `runPolicies` (WI-134) (a Super Admin any org, an Administrator only
 * the org they're in; the slug never changes) and `isActive` (Super Admin only). A deactivated org's users can't sign
 * in and their sessions get 401; its data stays. An org that is any active Super Admin's home org
 * can't be deactivated.
 *
 * Every check runs before anything is written, and both changes go in one transaction, so a
 * refused deactivate never leaves a rename committed (review of !119).
 *
 * BUG-500: `settings` is read and merged under a row lock (`FOR UPDATE`) in that same transaction, as the
 * retention save does, so a concurrent save of another settings key (the retention period, the other run
 * policy) is kept rather than overwritten by a stale copy.
 */
export async function updateOrganisation(input: {
  actorId: string
  orgId: string
  name?: string
  isActive?: boolean
  runPolicies?: Partial<Record<RunPolicyKey, RunPolicyValue>>
}): Promise<OrganisationListItem> {
  const actor = await requireActor(input.actorId)
  if (input.isActive !== undefined && !actor.isSuperAdmin) throw deny()
  const ownOrgOnly = !actor.isSuperAdmin && input.orgId !== actor.orgId
  if ((input.name !== undefined || input.runPolicies !== undefined) && ownOrgOnly) throw deny()
  const name = input.name?.trim()
  if (name !== undefined && (!name || name.length > 255)) {
    throw new OrganisationServiceError('Name is invalid.', 'INVALID_INPUT')
  }
  for (const [key, value] of Object.entries(input.runPolicies ?? {})) {
    if (!(RUN_POLICY_KEYS as readonly string[]).includes(key) || (value !== undefined && !isRunPolicyValue(value))) {
      throw new OrganisationServiceError('Run policy is invalid.', 'INVALID_INPUT')
    }
  }
  const before = toListItem(await requireListRow(input.orgId))
  const rename = name !== undefined && before.name !== name
  const activeChange = input.isActive !== undefined && before.isActive !== input.isActive
  // The policy values sent; which of them change is decided from the locked row below (BUG-500).
  const policyRequested = Object.entries(input.runPolicies ?? {}).filter(([, value]) => value !== undefined)
  if (activeChange && !input.isActive) await assertNotSuperAdminHome(input.orgId)
  if (!rename && !activeChange && policyRequested.length === 0) return before

  await db.transaction(async (tx) => {
    // BUG-500: lock first, then merge into what is stored now. WI-134: only the keys whose value changes; every
    // other key in `settings` is kept as it is.
    if (policyRequested.length > 0) {
      const [locked] = await tx
        .select({ settings: organisations.settings })
        .from(organisations)
        .where(eq(organisations.id, input.orgId))
        .for('update')
        .limit(1)
      const current = readOrgRunPolicies(locked?.settings)
      const changed = policyRequested.filter(([key, value]) => current[key as RunPolicyKey] !== value)
      if (changed.length > 0) {
        const nextSettings = { ...(locked?.settings ?? {}), ...Object.fromEntries(changed) }
        await tx.update(organisations).set({ settings: nextSettings }).where(eq(organisations.id, input.orgId))
        await recordAudit(
          {
            orgId: input.orgId,
            projectId: null,
            entityType: 'organisation',
            entityId: input.orgId,
            action: 'organisation.settings_updated',
            actorId: input.actorId,
            oldValue: { settings: locked?.settings ?? null },
            newValue: { settings: nextSettings },
          },
          tx,
        )
      }
    }
    if (rename) {
      await tx.update(organisations).set({ name }).where(eq(organisations.id, input.orgId))
      await recordAudit(
        {
          orgId: input.orgId,
          projectId: null,
          entityType: 'organisation',
          entityId: input.orgId,
          action: 'organisation.renamed',
          actorId: input.actorId,
          oldValue: { name: before.name },
          newValue: { name },
        },
        tx,
      )
    }
    if (activeChange) {
      await tx.update(organisations).set({ isActive: input.isActive }).where(eq(organisations.id, input.orgId))
      await recordAudit(
        {
          orgId: input.orgId,
          projectId: null,
          entityType: 'organisation',
          entityId: input.orgId,
          action: input.isActive ? 'organisation.reactivated' : 'organisation.deactivated',
          actorId: input.actorId,
          oldValue: { isActive: before.isActive },
          newValue: { isActive: input.isActive },
        },
        tx,
      )
    }
  })
  return requireListItem(input.orgId)
}

/** Rename only (see `updateOrganisation`). */
export async function renameOrganisation(input: { actorId: string; orgId: string; name: string }): Promise<OrganisationListItem> {
  return updateOrganisation(input)
}

/** Deactivate or reactivate only (see `updateOrganisation`). */
export async function setOrganisationActive(input: {
  actorId: string
  orgId: string
  isActive: boolean
}): Promise<OrganisationListItem> {
  return updateOrganisation(input)
}

/**
 * WI-219: the PDF export row limit of the actor's effective organisation (a Super Admin's is the org they're working
 * in), the default when the actor or the org is missing. No gate: it reads only the caller's own organisation, and the
 * export routes that call it apply their own gate.
 */
export async function pdfRowCapForActor(actorId: string): Promise<number> {
  const actor = await getActorOrgAccess(actorId)
  if (!actor) return PDF_ROW_CAP_DEFAULT
  const [row] = await db
    .select({ settings: organisations.settings })
    .from(organisations)
    .where(eq(organisations.id, actor.orgId))
    .limit(1)
  return row ? readOrgPdfRowCap(row.settings) : PDF_ROW_CAP_DEFAULT
}

/**
 * WI-219: set an organisation's PDF export row limit. Super Admin only (any organisation); 100 to 10,000, whole
 * numbers. Read and merged under a row lock, as `updateOrganisation` does (BUG-500), so a run-policy save at the same
 * moment keeps both; every other `settings` key is kept. A change writes `organisation.settings_updated`; the same
 * value again writes nothing.
 */
export async function setOrgPdfRowCap(input: {
  actorId: string
  orgId: string
  pdfRowCap: number
}): Promise<OrganisationListItem> {
  await requireSuperAdmin(input.actorId)
  if (!isValidPdfRowCap(input.pdfRowCap)) {
    throw new OrganisationServiceError('The PDF row limit must be a whole number from 100 to 10,000.', 'INVALID_INPUT')
  }
  await requireListRow(input.orgId)
  await db.transaction(async (tx) => {
    const [locked] = await tx
      .select({ settings: organisations.settings })
      .from(organisations)
      .where(eq(organisations.id, input.orgId))
      .for('update')
      .limit(1)
    const stored = locked?.settings ?? null
    if (stored?.[PDF_ROW_CAP_SETTING] === String(input.pdfRowCap)) return
    const nextSettings = { ...(stored ?? {}), [PDF_ROW_CAP_SETTING]: String(input.pdfRowCap) }
    await tx.update(organisations).set({ settings: nextSettings }).where(eq(organisations.id, input.orgId))
    await recordAudit(
      {
        orgId: input.orgId,
        projectId: null,
        entityType: 'organisation',
        entityId: input.orgId,
        action: 'organisation.settings_updated',
        actorId: input.actorId,
        oldValue: { settings: stored },
        newValue: { settings: nextSettings },
      },
      tx,
    )
  })
  return requireListItem(input.orgId)
}

/**
 * WI-219: what a list PDF's header names: the actor's effective organisation (a Super Admin's is the org they're
 * working in, never their home org) and the actor's name. With `projectId`, that project's key, only when the project
 * is in the same effective organisation (another org's id gives null, so its key never prints). No gate: the export
 * routes gate the rows themselves.
 */
export async function loadPrintHeader(
  actorId: string,
  options: { projectId?: string } = {},
): Promise<{ orgName: string; actorName: string; projectKey: string | null }> {
  const actor = await getActorOrgAccess(actorId)
  const [user] = await db.select({ name: users.name }).from(users).where(eq(users.id, actorId)).limit(1)
  if (!actor) return { orgName: '', actorName: user?.name ?? '', projectKey: null }
  const [org] = await db
    .select({ name: organisations.name })
    .from(organisations)
    .where(eq(organisations.id, actor.orgId))
    .limit(1)
  let projectKey: string | null = null
  if (options.projectId) {
    const [project] = await db
      .select({ slug: projects.slug })
      .from(projects)
      .where(and(eq(projects.id, options.projectId), eq(projects.orgId, actor.orgId)))
      .limit(1)
    projectKey = project ? project.slug.toUpperCase() : null
  }
  return { orgName: org?.name ?? '', actorName: user?.name ?? '', projectKey }
}

/**
 * WI-219: the labels Admin › Audit Trail gives `user` and `project` rows (their rows carry no server label, BUG-576):
 * each user of the actor's effective organisation as `{ ref: email, title: name }` and each project as
 * `{ ref: KEY, title: name }`. Two queries per export, never one per row; nothing from another organisation.
 */
export async function loadOrgAuditEntityLabels(
  actorId: string,
): Promise<{ user: Record<string, { ref: string; title?: string }>; project: Record<string, { ref: string; title?: string }> }> {
  const actor = await getActorOrgAccess(actorId)
  if (!actor) return { user: {}, project: {} }
  const [orgUsers, orgProjects] = await Promise.all([
    db.select({ id: users.id, email: users.email, name: users.name }).from(users).where(eq(users.orgId, actor.orgId)),
    db.select({ id: projects.id, slug: projects.slug, name: projects.name }).from(projects).where(eq(projects.orgId, actor.orgId)),
  ])
  return {
    user: Object.fromEntries(orgUsers.map((u) => [u.id, { ref: u.email, title: u.name }])),
    project: Object.fromEntries(orgProjects.map((p) => [p.id, { ref: p.slug.toUpperCase(), title: p.name }])),
  }
}

async function assertNotSuperAdminHome(orgId: string): Promise<void> {
  const [superAdmin] = await db
    .select({ id: users.id })
    .from(users)
    .innerJoin(roleDefinitions, eq(roleDefinitions.id, users.roleDefinitionId))
    .where(and(eq(users.orgId, orgId), eq(users.isActive, true), eq(roleDefinitions.level, SUPER_ADMIN_LEVEL)))
    .limit(1)
  if (superAdmin) {
    throw new OrganisationServiceError(
      "This organisation is a Super Admin's home organisation, so it can't be deactivated.",
      'ORG_HAS_SUPER_ADMIN',
    )
  }
}

export async function getOrganisation(orgId: string): Promise<OrganisationSummary | null> {
  const [row] = await db
    .select({ id: organisations.id, slug: organisations.slug, name: organisations.name })
    .from(organisations)
    .where(eq(organisations.id, orgId))
    .limit(1)
  return row ?? null
}

/**
 * Switch the org a Super Admin works in. Super Admins only; the org must exist and be active.
 * The home org is stored as null. One column per user, so the switch applies to
 * every browser session of that user from their next request; their API tokens
 * keep acting in the home org (BUG-271: `resolveSessionActor` sets the `home` org
 * mode for a token). The actor's cached RBAC answers are dropped here, as a role
 * change does (on another instance the 5-second TTL is the backstop). No audit
 * row: a switch changes no data.
 */
export async function setActiveOrg(input: { actorId: string; orgId: string }): Promise<OrganisationSummary> {
  const actor = await getActorOrgAccess(input.actorId)
  if (!actor?.isActive || !actor.isSuperAdmin) {
    throw new OrganisationServiceError('Insufficient permissions for this action.', 'INSUFFICIENT_PERMISSIONS')
  }
  const [org] = await db
    .select({ id: organisations.id, slug: organisations.slug, name: organisations.name })
    .from(organisations)
    .where(and(eq(organisations.id, input.orgId), eq(organisations.isActive, true)))
    .limit(1)
  if (!org) {
    throw new OrganisationServiceError('Organisation not found.', 'ORG_NOT_FOUND')
  }
  await db
    .update(users)
    .set({ activeOrgId: org.id === actor.homeOrgId ? null : org.id })
    .where(eq(users.id, input.actorId))
  invalidateRbac(input.actorId)
  return org
}
