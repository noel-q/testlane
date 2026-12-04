/**
 * AuditService.ts
 * Testlane — Service layer
 *
 * Real audit_log read/write (Phase 6 of mvp-backend). `recordAudit()` is a
 * thin, reusable helper other services call inline (see
 * TestCaseService.ts/TestPlanService.ts, retrofitted this phase to call it on
 * every mutation) — mirrors the ad-hoc `buildAuditRow()`+insert pattern
 * TestRunService.ts already uses for run creation, just factored out so it
 * isn't copy-pasted per service.
 *
 * Reads (NEW-12, Audit Trail redesign): the project, My history and org list
 * functions share one filter builder, `auditFilterConditions`, so area, entity,
 * actor and date filters run on the server and an entity's trail is the same
 * list query with `entityType` + `entityId`. `AUDIT_AREA_MAP` is the one map
 * from the UI's area codes to entity types (and, for `users`, assignment
 * actions); the table, the export and the admin page all go through it.
 * `exportAuditLogCsv` / `exportMyAuditLogCsv` / `exportOrgAuditLogCsv` return
 * everything the filter matches as CSV, newest first, capped at
 * `AUDIT_EXPORT_MAX_ROWS`. Every list and export reads through
 * `selectAuditRows`, which sorts ids before fetching rows (BUG-215).
 */

import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, lt, lte, notInArray, or, sql, type SQL } from 'drizzle-orm'
import { auditLog, users, projects, type NewAuditLog } from '../schema'
import { db } from '../src/index'
import { listAccessibleProjectIds } from '../src/rbac/accessible-projects'
import { assertPermission, InsufficientPermissionsError, getActorOrgAccess, isOrgAdminLevel } from '../src/rbac/assert-min-role'
import { cappedCount, type CappedCount } from '../src/utils/capped-count'
import { createId } from '../src/utils/id'
import { csvCell } from '../src/utils/csv'
import { attachEntityLabels, auditRowOrgScope, type AuditEntityLabel } from './audit-entity-labels'

export type { AuditEntityLabel } from './audit-entity-labels'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface RecordAuditInput {
  orgId?: string | null
  projectId?: string | null
  entityType: string
  entityId: string
  action: string
  actorId: string | null
  oldValue?: unknown
  newValue?: unknown
  metadata?: unknown
}

export interface AuditLogRow {
  id: string
  projectId: string | null
  entityType: string
  entityId: string
  action: string
  actorId: string | null
  actorName: string | null
  actorIsActive: boolean | null
  oldValue: unknown
  newValue: unknown
  metadata: unknown
  createdAt: Date
  /** The row's project key (`slug` upper-cased, as the UI shows it); null for org-level rows (WI-26). */
  projectKey: string | null
  /**
   * BUG-576: the entity's current ref and title (or name), looked up after the page is read
   * (`audit-entity-labels.ts`); null for an unlabelled type, a purged entity, or one outside the row's own
   * project or organisation.
   */
  entityLabel: AuditEntityLabel | null
}

/** NEW-12 — UI area codes; each maps to entity types (and actions) in AUDIT_AREA_MAP. `org` is admin-only (WI-26). */
export type AuditArea = 'cases' | 'runs' | 'plans' | 'users' | 'org'

/** Server-side filters shared by the list, trail and export queries. */
export interface AuditListFilters {
  area?: AuditArea
  entityType?: string
  entityId?: string
  actorId?: string
  from?: Date
  to?: Date
  /**
   * The org and My history reads leave sign-in events (AUDIT_SIGN_IN_ACTIONS) out
   * unless this is true (Riley, 2026-10-11). The project read ignores it.
   */
  includeSignIns?: boolean
}

export interface ListAuditLogInput {
  actorId: string
  projectId: string
  limit?: number
  before?: Date
  beforeId?: string
  filters?: AuditListFilters
}

/**
 * The one area map (NEW-12). `users` is project membership and assignment:
 * org-level `user.*` rows have no projectId, so they stay on the admin page.
 * `org` (WI-26) is the org-level rows: the types below with no project, so a
 * project-scoped row of a shared type never shows under Organisation and a
 * project route's `area=org` matches nothing.
 */
export const AUDIT_AREA_MAP: Record<AuditArea, { entityTypes: string[]; actions?: string[]; projectless?: boolean }> = {
  cases: { entityTypes: ['test_case', 'folder'] },
  runs: { entityTypes: ['test_run', 'test_run_case', 'run_step_result', 'run_defect_link'] },
  plans: { entityTypes: ['test_plan', 'scheduled_run'] },
  users: {
    entityTypes: ['project_member'],
    actions: ['case.bulk_assign', 'run.assignees_changed', 'run.case.bulk_assign'],
  },
  org: {
    entityTypes: [
      'user',
      'role_definition',
      'api_key',
      'custom_field_definition',
      'mail_settings',
      'email_template_override',
      'jira_integration',
      // WI-158b: Admin › Automation's retention, source and field settings.
      'automation_settings',
      'email_message',
      'system',
      // WI-109: create, rename, deactivate and reactivate of the org itself.
      'organisation',
      // A `project` row with no project (DefectIntakeService's intake rejection). Today's unknown-token
      // rejection also has no org, so the org scope leaves it out until it carries one.
      'project',
    ],
    projectless: true,
  },
}

/** Sign-in and sign-out events, every action the auth writers record (verifyCredentials, CAS, NextAuth signOut). */
export const AUDIT_SIGN_IN_ACTIONS = ['user.login', 'user.login_failed', 'user.logout']

/** Most rows one audit CSV export returns; more sets `truncated`. */
export const AUDIT_EXPORT_MAX_ROWS = 10_000

// ---------------------------------------------------------------------------
// Write
// ---------------------------------------------------------------------------

/**
 * Insert one audit_log row. Never throws on its own logic (mirrors
 * TestRunService's "audit write happens inside the same transaction as the
 * mutation" convention when a `tx` is supplied — pass the transaction client
 * through so the audit row commits/rolls back atomically with its mutation).
 */
export async function recordAudit(
  input: RecordAuditInput,
  tx?: Parameters<Parameters<typeof db.transaction>[0]>[0],
): Promise<void> {
  const client = tx ?? db
  const row: NewAuditLog = {
    id: createId(),
    orgId: input.orgId ?? null,
    projectId: input.projectId ?? null,
    entityType: input.entityType,
    entityId: input.entityId,
    action: input.action,
    actorId: input.actorId,
    oldValue: input.oldValue ?? null,
    newValue: input.newValue ?? null,
    metadata: input.metadata ?? null,
  }
  await client.insert(auditLog).values(row)
}

/** recordAudit for many rows in one multi-row insert (WI-136: a bulk edit's per-case rows, per chunk). */
export async function recordAuditMany(
  inputs: RecordAuditInput[],
  tx?: Parameters<Parameters<typeof db.transaction>[0]>[0],
): Promise<void> {
  if (inputs.length === 0) return
  const client = tx ?? db
  const rows: NewAuditLog[] = inputs.map((input) => ({
    id: createId(),
    orgId: input.orgId ?? null,
    projectId: input.projectId ?? null,
    entityType: input.entityType,
    entityId: input.entityId,
    action: input.action,
    actorId: input.actorId,
    oldValue: input.oldValue ?? null,
    newValue: input.newValue ?? null,
    metadata: input.metadata ?? null,
  }))
  await client.insert(auditLog).values(rows)
}

/**
 * The previous values of exactly `keys`, for an `*.updated` row's `oldValue`
 * (NEW-12). Read from the row the writer already loaded; Dates serialise as
 * ISO strings in JSON, as `newValue` does.
 */
export function pickAuditOldValue(
  existing: Record<string, unknown>,
  keys: readonly string[],
): Record<string, unknown> {
  const old: Record<string, unknown> = {}
  for (const key of keys) old[key] = existing[key] ?? null
  return old
}

// ---------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------

function auditCreatedAtIdCursor(before?: Date, beforeId?: string) {
  if (!before) return undefined
  if (beforeId) {
    return or(
      lt(auditLog.createdAt, before),
      and(eq(auditLog.createdAt, before), lt(auditLog.id, beforeId)),
    )
  }
  return lt(auditLog.createdAt, before)
}

const AUDIT_ROW_SELECT = {
  id: auditLog.id,
  projectId: auditLog.projectId,
  entityType: auditLog.entityType,
  entityId: auditLog.entityId,
  action: auditLog.action,
  actorId: auditLog.actorId,
  actorName: users.name,
  actorIsActive: users.isActive,
  oldValue: auditLog.oldValue,
  newValue: auditLog.newValue,
  metadata: auditLog.metadata,
  createdAt: auditLog.createdAt,
  projectSlug: projects.slug,
  // BUG-576: the row's organisation, for the label scope check only; never returned.
  rowOrgId: auditLog.orgId,
  projectOrgId: projects.orgId,
}

type AuditConditions = Array<SQL | undefined>

/** Ids per fetch in the deferred join's second step (the export reads up to 10,001). */
const AUDIT_FETCH_CHUNK = 1000

/**
 * BUG-215 — the one read every audit list and the export go through (a
 * deferred join). Sorting whole rows put their JSON columns in MySQL's 256 KB
 * sort buffer, and one 125,000-case `run.created` row is about 1.5 MB: "Out
 * of sort memory". So the sort reads ids only, with the caller's where, the
 * `(createdAt, id)` order and the limit, and the page's rows are fetched by id
 * after and put back in that order. Paging and results match the old query.
 * Each row's `entityLabel` is looked up last, by id, one query per entity type (BUG-576).
 */
async function selectAuditRows(conditions: AuditConditions, limit: number): Promise<AuditLogRow[]> {
  const page = await db
    .select({ id: auditLog.id })
    .from(auditLog)
    .where(and(...conditions))
    .orderBy(desc(auditLog.createdAt), desc(auditLog.id))
    .limit(limit)
  const ids = page.map((row) => row.id)
  if (ids.length === 0) return []

  type ScopedRow = Omit<AuditLogRow, 'entityLabel'> & { orgId: string | null }
  const byId = new Map<string, ScopedRow>()
  for (let i = 0; i < ids.length; i += AUDIT_FETCH_CHUNK) {
    const rows = await db
      .select(AUDIT_ROW_SELECT)
      .from(auditLog)
      .leftJoin(users, eq(users.id, auditLog.actorId))
      .leftJoin(projects, eq(projects.id, auditLog.projectId))
      .where(inArray(auditLog.id, ids.slice(i, i + AUDIT_FETCH_CHUNK)))
    for (const { projectSlug, rowOrgId, projectOrgId, ...row } of rows) {
      byId.set(row.id, {
        ...row,
        projectKey: projectSlug ? projectSlug.toUpperCase() : null,
        orgId: auditRowOrgScope(rowOrgId, projectOrgId),
      })
    }
  }
  const ordered = ids.flatMap((id) => {
    const row = byId.get(id)
    return row ? [row] : []
  })
  const labelled = await attachEntityLabels(ordered, AUDIT_FETCH_CHUNK)
  return labelled.map(({ orgId: _orgId, ...row }) => row)
}

/**
 * Drizzle conditions for the NEW-12 filters. Callers `and()` them with their
 * own scope condition, so the `users` area's `or()` never widens the scope.
 */
export function auditFilterConditions(filters: AuditListFilters = {}): SQL[] {
  const conditions: SQL[] = []
  if (filters.area) {
    const mapped = AUDIT_AREA_MAP[filters.area]
    const byType = inArray(auditLog.entityType, mapped.entityTypes)
    if (mapped.actions && mapped.actions.length > 0) {
      const either = or(byType, inArray(auditLog.action, mapped.actions))
      if (either) conditions.push(either)
    } else {
      conditions.push(byType)
    }
    if (mapped.projectless) conditions.push(isNull(auditLog.projectId))
  }
  if (filters.entityType) conditions.push(eq(auditLog.entityType, filters.entityType))
  if (filters.entityId) conditions.push(eq(auditLog.entityId, filters.entityId))
  if (filters.actorId) conditions.push(eq(auditLog.actorId, filters.actorId))
  if (filters.from) conditions.push(gte(auditLog.createdAt, filters.from))
  if (filters.to) conditions.push(lte(auditLog.createdAt, filters.to))
  return conditions
}

/** The org and My history reads: sign-ins left out unless `includeSignIns`. */
function signInConditions(filters: AuditListFilters = {}): SQL[] {
  return filters.includeSignIns ? [] : [notInArray(auditLog.action, AUDIT_SIGN_IN_ACTIONS)]
}

export async function listAuditLog(input: ListAuditLogInput): Promise<AuditLogRow[]> {
  const { actorId, projectId, limit = 50, before, beforeId, filters } = input
  await assertPermission(actorId, projectId, 'auditLog', 'view')

  const conditions = [eq(auditLog.projectId, projectId), ...auditFilterConditions(filters)]
  const cursor = auditCreatedAtIdCursor(before, beforeId)
  if (cursor) conditions.push(cursor)

  return selectAuditRows(conditions, Math.min(limit, 200))
}

/**
 * WI-115 — the list's total for "1–25 of N": the same scope and filters as the list, without the cursor,
 * capped at 10,000 (cappedCount). Never sorts or reads the JSON columns (BUG-215).
 */
function countAuditRows(conditions: AuditConditions): Promise<CappedCount> {
  return cappedCount(db.select({ one: sql`1` }).from(auditLog).where(and(...conditions)))
}

export async function countAuditLog(input: Omit<ListAuditLogInput, 'limit' | 'before' | 'beforeId'>): Promise<CappedCount> {
  const { actorId, projectId, filters } = input
  await assertPermission(actorId, projectId, 'auditLog', 'view')
  return countAuditRows([eq(auditLog.projectId, projectId), ...auditFilterConditions(filters)])
}

export interface ListOrgAuditLogInput {
  actorId: string
  limit?: number
  before?: Date
  beforeId?: string
  filters?: AuditListFilters
  /** WI-26 — one project's rows only (the admin page's Project filter). */
  projectId?: string
}

/**
 * The org Audit Trail's scope: org-scoped rows plus every project in the
 * actor's org. Global admin+ only; anyone else gets InsufficientPermissionsError.
 */
async function orgAuditScopeConditions(actorId: string): Promise<AuditConditions> {
  const actor = await getActorOrgAccess(actorId)

  if (!actor?.isActive || !isOrgAdminLevel(actor.level)) {
    throw new InsufficientPermissionsError()
  }

  const orgProjects = await db
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.orgId, actor.orgId))
  const projectIds = orgProjects.map((row) => row.id)

  const orgMatch = eq(auditLog.orgId, actor.orgId)
  return [projectIds.length > 0 ? or(orgMatch, inArray(auditLog.projectId, projectIds)) : orgMatch]
}

/** The org list's conditions: scope, the optional project, then the shared filters. */
async function orgAuditConditions(
  actorId: string,
  filters: AuditListFilters | undefined,
  projectId: string | undefined,
): Promise<AuditConditions> {
  const conditions = await orgAuditScopeConditions(actorId)
  if (projectId) conditions.push(eq(auditLog.projectId, projectId))
  conditions.push(...auditFilterConditions(filters), ...signInConditions(filters))
  return conditions
}

/**
 * Org-wide audit for the Admin panel. Aggregates every row in the actor's org
 * (org-scoped rows plus every project in that org). No new tables — reads the
 * existing audit_log. Global admin+ only.
 */
export async function listOrgAuditLog(input: ListOrgAuditLogInput): Promise<AuditLogRow[]> {
  const { actorId, limit = 50, before, beforeId, filters, projectId } = input
  const conditions = await orgAuditConditions(actorId, filters, projectId)
  const cursor = auditCreatedAtIdCursor(before, beforeId)
  if (cursor) conditions.push(cursor)

  return selectAuditRows(conditions, Math.min(limit, 200))
}

export async function countOrgAuditLog(input: Omit<ListOrgAuditLogInput, 'limit' | 'before' | 'beforeId'>): Promise<CappedCount> {
  const { actorId, filters, projectId } = input
  return countAuditRows(await orgAuditConditions(actorId, filters, projectId))
}

export interface ListMyAuditLogInput {
  actorId: string
  limit?: number
  before?: Date
  beforeId?: string
  filters?: AuditListFilters
}

/** The caller's own rows in projects they can access, plus their org-level rows. */
async function myAuditScopeConditions(actorId: string): Promise<AuditConditions | null> {
  const projectIds = await listAccessibleProjectIds(actorId)
  if (projectIds.length === 0) return null
  return [
    eq(auditLog.actorId, actorId),
    or(inArray(auditLog.projectId, projectIds), isNull(auditLog.projectId)),
  ]
}

/** WI-118: one of your own sign-ins, for My Account. Never the email or other metadata. */
export interface MySignIn {
  at: Date
  method: 'password' | 'sso' | 'break_glass'
  ip: string | null
  userAgent: string | null
}

export const MY_SIGN_INS_LIMIT = 10

/**
 * WI-118: the caller's last 10 successful sign-ins (`user.login` rows on their own user), newest
 * first. Read directly by entity, not through myAuditScopeConditions, whose project scope returns
 * nothing for a user with no projects. `ip` and `userAgent` are null on rows written before they
 * were recorded.
 */
export async function listMySignIns(actorId: string): Promise<MySignIn[]> {
  const rows = await db
    .select({
      at: auditLog.createdAt,
      method: sql<string | null>`JSON_UNQUOTE(JSON_EXTRACT(${auditLog.metadata}, '$.method'))`,
      breakGlass: sql<string | null>`JSON_UNQUOTE(JSON_EXTRACT(${auditLog.metadata}, '$.breakGlass'))`,
      ip: sql<string | null>`JSON_UNQUOTE(JSON_EXTRACT(${auditLog.metadata}, '$.ip'))`,
      userAgent: sql<string | null>`JSON_UNQUOTE(JSON_EXTRACT(${auditLog.metadata}, '$.userAgent'))`,
    })
    .from(auditLog)
    .where(and(eq(auditLog.entityType, 'user'), eq(auditLog.entityId, actorId), eq(auditLog.action, 'user.login')))
    .orderBy(desc(auditLog.createdAt), desc(auditLog.id))
    .limit(MY_SIGN_INS_LIMIT)
  const text = (v: string | null) => (v && v !== 'null' ? v : null)
  return rows.map((row) => ({
    at: row.at,
    method: row.breakGlass === 'true' ? 'break_glass' : row.method === 'sso' ? 'sso' : 'password',
    ip: text(row.ip),
    userAgent: text(row.userAgent),
  }))
}

/**
 * SN-19 — the caller's own audit history across every project they can see.
 * Filters through listAccessibleProjectIds (VF-39b). Does not change
 * listAuditLog (the admin/project-scoped view).
 */
export async function listMyAuditLog(input: ListMyAuditLogInput): Promise<AuditLogRow[]> {
  const { actorId, limit = 50, before, beforeId, filters } = input
  const conditions = await myAuditScopeConditions(actorId)
  if (!conditions) return []
  conditions.push(...auditFilterConditions(filters), ...signInConditions(filters))
  const cursor = auditCreatedAtIdCursor(before, beforeId)
  if (cursor) conditions.push(cursor)

  return selectAuditRows(conditions, Math.min(limit, 200))
}

export async function countMyAuditLog(input: Omit<ListMyAuditLogInput, 'limit' | 'before' | 'beforeId'>): Promise<CappedCount> {
  const { actorId, filters } = input
  const conditions = await myAuditScopeConditions(actorId)
  if (!conditions) return { total: 0, capped: false }
  conditions.push(...auditFilterConditions(filters), ...signInConditions(filters))
  return countAuditRows(conditions)
}

// ---------------------------------------------------------------------------
// Actors (NEW-12) — the Audit Trail's Actor picker
// ---------------------------------------------------------------------------

export interface AuditActor {
  id: string
  name: string
  isActive: boolean
}

const AUDIT_ACTORS_MAX = 500

/**
 * Distinct actors in one project's log, former and deactivated members
 * included (the picker strikes those through). Ordered by name, capped at 500.
 */
export async function listAuditActors(input: { actorId: string; projectId: string }): Promise<AuditActor[]> {
  const { actorId, projectId } = input
  await assertPermission(actorId, projectId, 'auditLog', 'view')

  return db
    .selectDistinct({ id: users.id, name: users.name, isActive: users.isActive })
    .from(auditLog)
    .innerJoin(users, eq(users.id, auditLog.actorId))
    .where(and(eq(auditLog.projectId, projectId), isNotNull(auditLog.actorId)))
    .orderBy(asc(users.name), asc(users.id))
    .limit(AUDIT_ACTORS_MAX)
}

/** WI-26 — distinct actors in the whole org's log (the admin Actor picker); same shape and order as listAuditActors. */
export async function listOrgAuditActors(input: { actorId: string }): Promise<AuditActor[]> {
  const scope = await orgAuditScopeConditions(input.actorId)

  return db
    .selectDistinct({ id: users.id, name: users.name, isActive: users.isActive })
    .from(auditLog)
    .innerJoin(users, eq(users.id, auditLog.actorId))
    .where(and(...scope, isNotNull(auditLog.actorId)))
    .orderBy(asc(users.name), asc(users.id))
    .limit(AUDIT_ACTORS_MAX)
}

// ---------------------------------------------------------------------------
// CSV export (NEW-12) — everything the filter matches, capped
// ---------------------------------------------------------------------------

export interface AuditCsvExport {
  csv: string
  /** More rows matched than AUDIT_EXPORT_MAX_ROWS; the CSV holds the newest ones. */
  truncated: boolean
  rowCount: number
}

const AUDIT_CSV_HEADER = [
  'When (UTC)',
  'Actor',
  'Actor status',
  'Action',
  'Entity type',
  'Entity ref',
  'Entity id',
  'Project',
  'Old value',
  'New value',
]

const AUDIT_REF_KEYS = ['caseRef', 'snapshotCaseRef', 'planRef', 'runRef', 'defectRef', 'requirementRef']

function auditEntityRef(row: AuditLogRow): string {
  for (const source of [row.metadata, row.newValue]) {
    if (!source || typeof source !== 'object') continue
    const record = source as Record<string, unknown>
    for (const key of AUDIT_REF_KEYS) {
      const value = record[key]
      if (typeof value === 'string' && value.length > 0) return value
    }
  }
  return row.entityLabel?.ref ?? ''
}

function formatCsvUtc(date: Date): string {
  return `${date.toISOString().slice(0, 19).replace('T', ' ')} UTC`
}

function csvJson(value: unknown): string {
  return value === null || value === undefined ? '' : JSON.stringify(value)
}

/**
 * RFC 4180: text cells quoted (an empty cell stays empty), quotes doubled, CRLF line ends, UTF-8 BOM for Excel;
 * formula cells guarded by the shared writer (`csvCell`, BUG-221).
 */
export function auditRowsToCsv(rows: AuditLogRow[]): string {
  const lines = [AUDIT_CSV_HEADER.map(csvCell).join(',')]
  for (const row of rows) {
    const actorStatus = row.actorId === null ? 'system' : row.actorIsActive === false ? 'deactivated' : 'active'
    const actorName = row.actorId === null ? 'System' : (row.actorName ?? '')
    lines.push(
      [
        formatCsvUtc(row.createdAt),
        actorName,
        actorStatus,
        row.action,
        row.entityType,
        auditEntityRef(row),
        row.entityId,
        row.projectKey ?? '',
        csvJson(row.oldValue),
        csvJson(row.newValue),
      ]
        .map(csvCell)
        .join(','),
    )
  }
  return `\uFEFF${lines.join('\r\n')}\r\n`
}

/** Rows an export reads: the newest `cap` matching rows, plus whether more matched. */
export interface AuditExportRows {
  rows: AuditLogRow[]
  /** More rows matched than the cap; `rows` holds the newest ones. */
  truncated: boolean
}

/** `maxRows` clamped to 1..AUDIT_EXPORT_MAX_ROWS (a PDF never holds more than the CSV, WI-219). */
function clampExportRows(maxRows: number | undefined): number {
  if (maxRows === undefined || !Number.isFinite(maxRows)) return AUDIT_EXPORT_MAX_ROWS
  return Math.min(AUDIT_EXPORT_MAX_ROWS, Math.max(1, Math.floor(maxRows)))
}

/** The newest `cap` rows for the conditions, reading `cap + 1` to detect truncation (no `limit <= 200` clamp). */
async function selectAuditRowsCapped(conditions: AuditConditions, cap: number): Promise<AuditExportRows> {
  const rows = await selectAuditRows(conditions, cap + 1)
  const truncated = rows.length > cap
  return { rows: truncated ? rows.slice(0, cap) : rows, truncated }
}

function toCsvExport({ rows, truncated }: AuditExportRows): AuditCsvExport {
  return { csv: auditRowsToCsv(rows), truncated, rowCount: rows.length }
}

/**
 * One project's Audit Trail rows for an export (CSV or PDF, WI-219): same permission and filters as listAuditLog.
 * The gate runs before any row is read.
 */
export async function exportAuditLogRows(input: {
  actorId: string
  projectId: string
  filters?: AuditListFilters
  maxRows?: number
}): Promise<AuditExportRows & { projectSlug: string | null; projectName: string | null }> {
  const { actorId, projectId, filters } = input
  await assertPermission(actorId, projectId, 'auditLog', 'view')

  const [project] = await db
    .select({ slug: projects.slug, name: projects.name })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1)

  const result = await selectAuditRowsCapped(
    [eq(auditLog.projectId, projectId), ...auditFilterConditions(filters)],
    clampExportRows(input.maxRows),
  )
  return { ...result, projectSlug: project?.slug ?? null, projectName: project?.name ?? null }
}

/** The caller's own history rows for an export: same scope and filters as listMyAuditLog. */
export async function exportMyAuditLogRows(input: {
  actorId: string
  filters?: AuditListFilters
  maxRows?: number
}): Promise<AuditExportRows> {
  const { actorId, filters } = input
  const conditions = await myAuditScopeConditions(actorId)
  if (!conditions) return { rows: [], truncated: false }
  return selectAuditRowsCapped(
    [...conditions, ...auditFilterConditions(filters), ...signInConditions(filters)],
    clampExportRows(input.maxRows),
  )
}

/** WI-26 — the org Audit Trail rows for an export: same admin gate, scope, project and filters as listOrgAuditLog. */
export async function exportOrgAuditLogRows(input: {
  actorId: string
  filters?: AuditListFilters
  projectId?: string
  maxRows?: number
}): Promise<AuditExportRows> {
  const { actorId, filters, projectId } = input
  return selectAuditRowsCapped(await orgAuditConditions(actorId, filters, projectId), clampExportRows(input.maxRows))
}

/** One project's Audit Trail as CSV: same permission and filters as listAuditLog. */
export async function exportAuditLogCsv(input: {
  actorId: string
  projectId: string
  filters?: AuditListFilters
}): Promise<AuditCsvExport & { projectSlug: string | null }> {
  const { projectSlug, ...rows } = await exportAuditLogRows({ ...input, maxRows: AUDIT_EXPORT_MAX_ROWS })
  return { ...toCsvExport(rows), projectSlug }
}

/** The caller's own history as CSV: same scope and filters as listMyAuditLog. */
export async function exportMyAuditLogCsv(input: {
  actorId: string
  filters?: AuditListFilters
}): Promise<AuditCsvExport> {
  return toCsvExport(await exportMyAuditLogRows({ ...input, maxRows: AUDIT_EXPORT_MAX_ROWS }))
}

/** WI-26 — the org Audit Trail as CSV: same admin gate, scope, project and filters as listOrgAuditLog. */
export async function exportOrgAuditLogCsv(input: {
  actorId: string
  filters?: AuditListFilters
  projectId?: string
}): Promise<AuditCsvExport> {
  return toCsvExport(await exportOrgAuditLogRows({ ...input, maxRows: AUDIT_EXPORT_MAX_ROWS }))
}
