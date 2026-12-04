/**
 * AutomationSettingsService — Admin › Automation (WI-158b part 1, the screens half of WI-158).
 *
 * Sources and fields are derived, settings are rows (B2): a source is any `(project, automation_source)` an automated
 * run in the org has, a field is any key of an automated run's `automation_fields`. They are read from `test_runs`
 * and merged with `automation_sources` / `automation_fields`, which hold only what an admin set (display names, a
 * retention override). The ingest never writes here. The org's retention period lives in
 * `organisations.settings.automationRetentionDays` (B4; absent = `off`), read and written only by this file.
 *
 * Access (B1, Riley 2026-11-12): Super Admin only for now, in the org they act in (`getActorOrgAccess`). Opening it to
 * org Administrators later is one line in `assertCanManageAutomation` (`isOrgAdminLevel`).
 *
 * The run pin (B5) sits here too, not in TestRunService: only automated runs can be pinned, and a pinned run is never
 * moved by the retention job (`AutomationRetentionService`).
 */
import { and, asc, eq, inArray, isNotNull, isNull, notInArray, sql } from 'drizzle-orm'
import { automationFields, automationSources, organisations, projects, testRuns } from '../schema'
import { db } from '../src/index'
import { createId } from '../src/utils/id'
import { assertPermission, getActorOrgAccess, isSuperAdminLevel } from '../src/rbac/assert-min-role'
import { recordAudit } from './AuditService'
import { assertRunWritable, RecycleBinServiceError, RUN_IN_RECYCLE_BIN_MESSAGE } from './RecycleBinService'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** The retention periods an admin can pick: `off` keeps automated runs; the others are days. */
export const AUTOMATION_RETENTION_VALUES = ['off', '7', '30', '90', '365'] as const
export type RetentionValue = (typeof AUTOMATION_RETENTION_VALUES)[number]
/** A source's retention: its own period, or `inherit` the org's. */
export type SourceRetention = RetentionValue | 'inherit'

/** The `organisations.settings` key holding the org's retention period. */
export const AUTOMATION_RETENTION_SETTING = 'automationRetentionDays'

export function isRetentionValue(value: unknown): value is RetentionValue {
  return typeof value === 'string' && (AUTOMATION_RETENTION_VALUES as readonly string[]).includes(value)
}

/** The org's retention from `organisations.settings`: a missing key or an unknown value reads as `off`. */
export function readOrgAutomationRetention(settings: Record<string, string> | null | undefined): RetentionValue {
  const value = settings?.[AUTOMATION_RETENTION_SETTING]
  return isRetentionValue(value) ? value : 'off'
}

export interface AutomationSettings {
  retentionDays: RetentionValue
}

export interface AutomationSourceRow {
  projectId: string
  projectKey: string
  projectName: string
  name: string
  displayName: string | null
  retention: SourceRetention
  /** Automated runs of this source in the project, not in the Recycle Bin. 0 for a setting whose runs are gone. */
  runCount: number
  lastRunAt: Date | null
}

export interface AutomationFieldRow {
  name: string
  displayName: string | null
  projects: Array<{ id: string; key: string }>
}

export interface AutomationAdminView {
  settings: AutomationSettings
  sources: AutomationSourceRow[]
  fields: AutomationFieldRow[]
}

export type AutomationSettingsErrorCode =
  | 'INSUFFICIENT_PERMISSIONS'
  | 'PROJECT_NOT_FOUND'
  | 'RUN_NOT_FOUND'
  | 'NOT_AUTOMATED'
  | 'AUTOMATION_SETTINGS_VALIDATION'

export class AutomationSettingsError extends Error {
  constructor(
    message: string,
    public readonly code: AutomationSettingsErrorCode,
  ) {
    super(message)
    this.name = 'AutomationSettingsError'
  }
}

// ---------------------------------------------------------------------------
// Access
// ---------------------------------------------------------------------------

/**
 * B1 (Riley, 2026-11-12): Super Admin only for now. Returns the org the Super Admin acts in (WI-109: the org they
 * picked, else their own). To open Admin › Automation to org Administrators, use `isOrgAdminLevel` here, and change
 * the page's check and the sidebar's `minLevel` to match.
 */
export async function assertCanManageAutomation(actorId: string): Promise<{ orgId: string }> {
  const actor = await getActorOrgAccess(actorId)
  if (!actor?.isActive || !isSuperAdminLevel(actor.level)) {
    throw new AutomationSettingsError('Admin › Automation is Super Admin only.', 'INSUFFICIENT_PERMISSIONS')
  }
  return { orgId: actor.orgId }
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

function projectKey(slug: string): string {
  return slug.toUpperCase()
}

function sourceKey(projectId: string, name: string): string {
  return `${projectId}\u0000${name}`
}

/** Projects a list reads from: every project of the org but one being deleted or still being cloned (BUG-274). */
function orgProjects(orgId: string) {
  return and(eq(projects.orgId, orgId), notInArray(projects.status, ['deleting', 'building']))
}

async function readSources(orgId: string): Promise<AutomationSourceRow[]> {
  // One grouped read on run_project_automated_idx; recycled runs (and runs still being built, which sit in the bin)
  // don't make a source appear. Archived and closed runs do: they are still runs.
  const derived = await db
    .select({
      projectId: testRuns.projectId,
      projectSlug: projects.slug,
      projectName: projects.name,
      name: testRuns.automationSource,
      runCount: sql<number>`COUNT(*)`,
      lastRunAt: sql<Date | null>`MAX(${testRuns.createdAt})`.mapWith(testRuns.createdAt),
    })
    .from(testRuns)
    .innerJoin(projects, eq(projects.id, testRuns.projectId))
    .where(
      and(
        orgProjects(orgId),
        eq(testRuns.isAutomated, true),
        isNull(testRuns.recycledAt),
        isNotNull(testRuns.automationSource),
      ),
    )
    .groupBy(testRuns.projectId, projects.slug, projects.name, testRuns.automationSource)

  const settings = await db
    .select({
      projectId: automationSources.projectId,
      projectSlug: projects.slug,
      projectName: projects.name,
      name: automationSources.name,
      displayName: automationSources.displayName,
      retentionDays: automationSources.retentionDays,
    })
    .from(automationSources)
    .innerJoin(projects, eq(projects.id, automationSources.projectId))
    .where(orgProjects(orgId))

  const rows = new Map<string, AutomationSourceRow>()
  for (const row of derived) {
    if (!row.name) continue
    rows.set(sourceKey(row.projectId, row.name), {
      projectId: row.projectId,
      projectKey: projectKey(row.projectSlug),
      projectName: row.projectName,
      name: row.name,
      displayName: null,
      retention: 'inherit',
      runCount: Number(row.runCount) || 0,
      lastRunAt: row.lastRunAt ?? null,
    })
  }
  // A setting whose source has no runs left is still listed, so a setting is never invisible.
  for (const row of settings) {
    const key = sourceKey(row.projectId, row.name)
    const existing = rows.get(key) ?? {
      projectId: row.projectId,
      projectKey: projectKey(row.projectSlug),
      projectName: row.projectName,
      name: row.name,
      displayName: null,
      retention: 'inherit' as SourceRetention,
      runCount: 0,
      lastRunAt: null,
    }
    existing.displayName = row.displayName
    existing.retention = isRetentionValue(row.retentionDays) ? row.retentionDays : 'inherit'
    rows.set(key, existing)
  }
  return [...rows.values()].sort(
    (a, b) => a.name.localeCompare(b.name) || a.projectKey.localeCompare(b.projectKey),
  )
}

async function readFields(orgId: string): Promise<AutomationFieldRow[]> {
  // JSON_KEYS per distinct key set (most runs of a pipeline share one), flattened here. A NULL `automation_fields`
  // gives NULL keys: filtered out in the query. The ingest keeps at most 20 keys a run.
  const keyRows = await db
    .selectDistinct({
      projectId: testRuns.projectId,
      projectSlug: projects.slug,
      keys: sql<string | null>`CAST(JSON_KEYS(${testRuns.automationFields}) AS CHAR)`,
    })
    .from(testRuns)
    .innerJoin(projects, eq(projects.id, testRuns.projectId))
    .where(
      and(
        orgProjects(orgId),
        eq(testRuns.isAutomated, true),
        isNull(testRuns.recycledAt),
        isNotNull(testRuns.automationFields),
        sql`JSON_KEYS(${testRuns.automationFields}) IS NOT NULL`,
      ),
    )

  const fields = new Map<string, { displayName: string | null; projects: Map<string, string> }>()
  const entry = (name: string) => {
    let field = fields.get(name)
    if (!field) {
      field = { displayName: null, projects: new Map() }
      fields.set(name, field)
    }
    return field
  }
  for (const row of keyRows) {
    let keys: unknown
    try {
      keys = row.keys ? JSON.parse(row.keys) : null
    } catch {
      keys = null
    }
    if (!Array.isArray(keys)) continue
    for (const key of keys) {
      if (typeof key !== 'string' || !key) continue
      entry(key).projects.set(row.projectId, projectKey(row.projectSlug))
    }
  }

  const settings = await db
    .select({ name: automationFields.name, displayName: automationFields.displayName })
    .from(automationFields)
    .where(eq(automationFields.orgId, orgId))
  for (const row of settings) entry(row.name).displayName = row.displayName

  return [...fields.entries()]
    .map(([name, field]) => ({
      name,
      displayName: field.displayName,
      projects: [...field.projects.entries()]
        .map(([id, key]) => ({ id, key }))
        .sort((a, b) => a.key.localeCompare(b.key)),
    }))
    .sort((a, b) => a.name.localeCompare(b.name))
}

async function readOrgSettingsRow(orgId: string): Promise<Record<string, string> | null> {
  const [row] = await db
    .select({ settings: organisations.settings })
    .from(organisations)
    .where(eq(organisations.id, orgId))
    .limit(1)
  return row?.settings ?? null
}

export async function listAutomationSources(actorId: string): Promise<AutomationSourceRow[]> {
  const { orgId } = await assertCanManageAutomation(actorId)
  return readSources(orgId)
}

export async function listAutomationFields(actorId: string): Promise<AutomationFieldRow[]> {
  const { orgId } = await assertCanManageAutomation(actorId)
  return readFields(orgId)
}

export async function getAutomationSettings(actorId: string): Promise<AutomationSettings> {
  const { orgId } = await assertCanManageAutomation(actorId)
  return { retentionDays: readOrgAutomationRetention(await readOrgSettingsRow(orgId)) }
}

/** `GET /api/admin/automation`: the org setting, the sources and the fields, behind one access check. */
export async function getAutomationAdminView(actorId: string): Promise<AutomationAdminView> {
  const { orgId } = await assertCanManageAutomation(actorId)
  const [settingsRow, sources, fields] = await Promise.all([
    readOrgSettingsRow(orgId),
    readSources(orgId),
    readFields(orgId),
  ])
  return { settings: { retentionDays: readOrgAutomationRetention(settingsRow) }, sources, fields }
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

function validationError(message: string): AutomationSettingsError {
  return new AutomationSettingsError(message, 'AUTOMATION_SETTINGS_VALIDATION')
}

/** A display name: trimmed, 1-100 characters; empty or null clears it. */
function normaliseDisplayName(value: string | null): string | null {
  if (value === null) return null
  const trimmed = value.trim()
  if (!trimmed) return null
  if (trimmed.length > 100) throw validationError('A display name is at most 100 characters.')
  return trimmed
}

function normaliseName(value: string): string {
  const name = value.trim()
  if (!name || name.length > 32) throw validationError('A name is 1 to 32 characters.')
  return name
}

export async function updateAutomationSettings(
  actorId: string,
  input: { retentionDays: RetentionValue },
): Promise<AutomationSettings> {
  const { orgId } = await assertCanManageAutomation(actorId)
  if (!isRetentionValue(input.retentionDays)) throw validationError('Unknown retention period.')
  await db.transaction(async (tx) => {
    const [row] = await tx
      .select({ settings: organisations.settings })
      .from(organisations)
      .where(eq(organisations.id, orgId))
      .for('update')
      .limit(1)
    const before = readOrgAutomationRetention(row?.settings)
    if (before === input.retentionDays) return
    const next = { ...(row?.settings ?? {}), [AUTOMATION_RETENTION_SETTING]: input.retentionDays }
    await tx.update(organisations).set({ settings: next }).where(eq(organisations.id, orgId))
    await recordAudit(
      {
        orgId,
        projectId: null,
        entityType: 'automation_settings',
        entityId: orgId,
        action: 'automation.retention_updated',
        actorId,
        oldValue: { retentionDays: before },
        newValue: { retentionDays: input.retentionDays },
      },
      tx,
    )
  })
  return { retentionDays: input.retentionDays }
}

export interface UpdateAutomationSourceInput {
  projectId: string
  name: string
  /** Undefined leaves it; null or empty clears it. */
  displayName?: string | null
  /** Undefined leaves it; `inherit` follows the org's period. */
  retention?: SourceRetention
}

/**
 * Upsert a source's settings. The project must be in the org the actor acts in (404 otherwise). A row left with no
 * display name and `inherit` is removed, so the list falls back to what the runs say.
 */
export async function updateAutomationSource(
  actorId: string,
  input: UpdateAutomationSourceInput,
): Promise<AutomationSourceRow> {
  const { orgId } = await assertCanManageAutomation(actorId)
  const name = normaliseName(input.name)
  if (input.retention !== undefined && input.retention !== 'inherit' && !isRetentionValue(input.retention)) {
    throw validationError('Unknown retention period.')
  }
  const displayNameIn = input.displayName === undefined ? undefined : normaliseDisplayName(input.displayName)

  const [project] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.id, input.projectId), orgProjects(orgId)))
    .limit(1)
  if (!project) throw new AutomationSettingsError('Project not found.', 'PROJECT_NOT_FOUND')

  await db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(automationSources)
      .where(and(eq(automationSources.projectId, project.id), eq(automationSources.name, name)))
      .for('update')
      .limit(1)
    const before = {
      displayName: existing?.displayName ?? null,
      retention: (isRetentionValue(existing?.retentionDays) ? existing!.retentionDays : 'inherit') as SourceRetention,
    }
    const after = {
      displayName: displayNameIn === undefined ? before.displayName : displayNameIn,
      retention: input.retention ?? before.retention,
    }
    if (before.displayName === after.displayName && before.retention === after.retention) return
    const retentionDays = after.retention === 'inherit' ? null : after.retention
    const rowId = existing?.id ?? createId()
    if (after.displayName === null && retentionDays === null) {
      if (existing) await tx.delete(automationSources).where(eq(automationSources.id, existing.id))
    } else if (existing) {
      await tx
        .update(automationSources)
        .set({ displayName: after.displayName, retentionDays })
        .where(eq(automationSources.id, existing.id))
    } else {
      await tx.insert(automationSources).values({
        id: rowId,
        projectId: project.id,
        name,
        displayName: after.displayName,
        retentionDays,
      })
    }
    await recordAudit(
      {
        orgId,
        projectId: null,
        entityType: 'automation_settings',
        entityId: rowId,
        action: 'automation.source_updated',
        actorId,
        oldValue: before,
        newValue: after,
        metadata: { projectId: project.id, source: name },
      },
      tx,
    )
  })

  const row = (await readSources(orgId)).find((s) => s.projectId === project.id && s.name === name)
  if (row) return row
  // A source with no runs and no settings left: answer what was asked for.
  const [p] = await db
    .select({ slug: projects.slug, name: projects.name })
    .from(projects)
    .where(eq(projects.id, project.id))
    .limit(1)
  return {
    projectId: project.id,
    projectKey: projectKey(p?.slug ?? ''),
    projectName: p?.name ?? '',
    name,
    displayName: null,
    retention: 'inherit',
    runCount: 0,
    lastRunAt: null,
  }
}

/** Upsert a field's display name for the org; an empty one removes the row (the field keeps its key as its label). */
export async function updateAutomationField(
  actorId: string,
  input: { name: string; displayName: string | null },
): Promise<AutomationFieldRow> {
  const { orgId } = await assertCanManageAutomation(actorId)
  const name = normaliseName(input.name)
  const displayName = normaliseDisplayName(input.displayName)

  await db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(automationFields)
      .where(and(eq(automationFields.orgId, orgId), eq(automationFields.name, name)))
      .for('update')
      .limit(1)
    const before = existing?.displayName ?? null
    if (before === displayName) return
    const rowId = existing?.id ?? createId()
    if (displayName === null) {
      if (existing) await tx.delete(automationFields).where(eq(automationFields.id, existing.id))
    } else if (existing) {
      await tx.update(automationFields).set({ displayName }).where(eq(automationFields.id, existing.id))
    } else {
      await tx.insert(automationFields).values({ id: rowId, orgId, name, displayName })
    }
    await recordAudit(
      {
        orgId,
        projectId: null,
        entityType: 'automation_settings',
        entityId: rowId,
        action: 'automation.field_updated',
        actorId,
        oldValue: { displayName: before },
        newValue: { displayName },
        metadata: { field: name },
      },
      tx,
    )
  })

  return (await readFields(orgId)).find((f) => f.name === name) ?? { name, displayName: null, projects: [] }
}

// ---------------------------------------------------------------------------
// Labels for the run summary (task-02)
// ---------------------------------------------------------------------------

/** The org's display names for `names` (a run's field keys), one query on the unique `(org_id, name)`. */
export async function automationFieldLabels(orgId: string, names: string[]): Promise<Record<string, string>> {
  const wanted = [...new Set(names.filter((n) => typeof n === 'string' && n.length > 0 && n.length <= 32))]
  if (wanted.length === 0) return {}
  const rows = await db
    .select({ name: automationFields.name, displayName: automationFields.displayName })
    .from(automationFields)
    .where(and(eq(automationFields.orgId, orgId), inArray(automationFields.name, wanted)))
    .orderBy(asc(automationFields.name))
  const labels: Record<string, string> = {}
  for (const row of rows) labels[row.name] = row.displayName
  return labels
}

/** A source's display name in its project, or null. */
export async function automationSourceLabel(projectId: string, name: string): Promise<string | null> {
  if (!name) return null
  const [row] = await db
    .select({ displayName: automationSources.displayName })
    .from(automationSources)
    .where(and(eq(automationSources.projectId, projectId), eq(automationSources.name, name)))
    .limit(1)
  return row?.displayName ?? null
}

// ---------------------------------------------------------------------------
// Pin (B5)
// ---------------------------------------------------------------------------

export interface RunPinState {
  runId: string
  pinnedAt: Date | null
  pinnedBy: string | null
}

/** Rows changed by a single UPDATE (mysql2's ResultSetHeader), as `TestRunService` reads it. */
function affectedRows(result: unknown): number {
  const header = (Array.isArray(result) ? result[0] : result) as { affectedRows?: number } | undefined
  return Number(header?.affectedRows ?? 0)
}

async function setRunPin(input: { actorId: string; projectId: string; runId: string; pinned: boolean }): Promise<RunPinState> {
  const { actorId, projectId, runId, pinned } = input
  await assertPermission(actorId, projectId, 'testRuns', 'edit')

  const [run] = await db
    .select({
      id: testRuns.id,
      runRef: testRuns.runRef,
      isAutomated: testRuns.isAutomated,
      recycledAt: testRuns.recycledAt,
      pinnedAt: testRuns.pinnedAt,
      pinnedBy: testRuns.pinnedBy,
    })
    .from(testRuns)
    .where(and(eq(testRuns.id, runId), eq(testRuns.projectId, projectId)))
    .limit(1)
  if (!run) throw new AutomationSettingsError(`Test run not found: ${runId}`, 'RUN_NOT_FOUND')
  await assertRunWritable(run)
  if (!run.isAutomated) {
    throw new AutomationSettingsError('Only automated runs can be pinned.', 'NOT_AUTOMATED')
  }
  // Already in the asked state: nothing to write or audit.
  if (Boolean(run.pinnedAt) === pinned) return { runId, pinnedAt: run.pinnedAt, pinnedBy: run.pinnedBy }

  const pinnedAt = pinned ? new Date(Math.floor(Date.now() / 1000) * 1000) : null
  const pinnedBy = pinned ? actorId : null
  await db.transaction(async (tx) => {
    const result = await tx
      .update(testRuns)
      .set({ pinnedAt, pinnedBy })
      .where(and(eq(testRuns.id, runId), isNull(testRuns.recycledAt)))
    // BUG-496: the run went to the Recycle Bin after the read, so nothing changed: refuse, and write no audit row.
    if (affectedRows(result) === 0) {
      throw new RecycleBinServiceError(RUN_IN_RECYCLE_BIN_MESSAGE, 'RUN_IN_RECYCLE_BIN')
    }
    await recordAudit(
      {
        projectId,
        entityType: 'test_run',
        entityId: runId,
        action: pinned ? 'run.pinned' : 'run.unpinned',
        actorId,
        oldValue: { pinnedAt: run.pinnedAt },
        newValue: { pinnedAt },
        metadata: { runRef: run.runRef },
      },
      tx,
    )
  })
  return { runId, pinnedAt, pinnedBy }
}

/** `PUT /api/runs/{runId}/pin`: keep an automated run from the retention job. Needs `testRuns.edit`. */
export function pinAutomatedRun(input: { actorId: string; projectId: string; runId: string }): Promise<RunPinState> {
  return setRunPin({ ...input, pinned: true })
}

/** `DELETE /api/runs/{runId}/pin`. */
export function unpinAutomatedRun(input: { actorId: string; projectId: string; runId: string }): Promise<RunPinState> {
  return setRunPin({ ...input, pinned: false })
}
