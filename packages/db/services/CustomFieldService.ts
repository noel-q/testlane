/**
 * Org-scoped custom-field definitions, project assignments, and typed case
 * values. Definition mutations require a global admin; case-value access uses
 * the case project's effective role.
 */
import { and, asc, eq, inArray, ne, sql, type SQL } from 'drizzle-orm'
import type { MySql2Database } from 'drizzle-orm/mysql2'
import {
  caseCustomFieldValues,
  customFieldDefinitions,
  customFieldProjectAssignments,
  projects,
  testCases,
  users,
  type CustomFieldDefinition,
  type NewCaseCustomFieldValue,
  type NewCustomFieldDefinition,
  type NewCustomFieldProjectAssignment,
} from '../schema'
import { db } from '../src/index'
import {
  assertPermission,
  getActorOrgAccess,
  getEffectiveOrgPermissions,
  isOrgAdminLevel,
  type ActorOrgAccess,
} from '../src/rbac/assert-min-role'
import { hasPermission } from '../src/rbac/permissions'
import { forEachChunk } from '../src/utils/chunk'
import { createId } from '../src/utils/id'
import { recordAudit } from './AuditService'

export const CUSTOM_FIELD_TYPES = [
  'text',
  'multiline_text',
  'number_integer',
  'number_float',
  'url',
  'boolean',
  'multi_select',
  'date',
  'datetime',
  'duration',
] as const

export type CustomFieldType = (typeof CUSTOM_FIELD_TYPES)[number]
export type FrontendCustomFieldType =
  | 'Text'
  | 'Multi-Line Text'
  | 'Number (integer)'
  | 'Number (float)'
  | 'URL'
  | 'Boolean'
  | 'Multi-Select'
  | 'Date'
  | 'Date & Time'
  | 'Duration'
export type CustomFieldInputValue = string | number | boolean | string[] | null
export type CustomFieldValueMap = Record<string, CustomFieldInputValue>

const FRONTEND_TYPE_BY_DB: Record<CustomFieldType, FrontendCustomFieldType> = {
  text: 'Text',
  multiline_text: 'Multi-Line Text',
  number_integer: 'Number (integer)',
  number_float: 'Number (float)',
  url: 'URL',
  boolean: 'Boolean',
  multi_select: 'Multi-Select',
  date: 'Date',
  datetime: 'Date & Time',
  duration: 'Duration',
}

export const DB_TYPE_BY_FRONTEND: Record<FrontendCustomFieldType, CustomFieldType> = {
  Text: 'text',
  'Multi-Line Text': 'multiline_text',
  'Number (integer)': 'number_integer',
  'Number (float)': 'number_float',
  URL: 'url',
  Boolean: 'boolean',
  'Multi-Select': 'multi_select',
  Date: 'date',
  'Date & Time': 'datetime',
  Duration: 'duration',
}

export interface AdminCustomFieldSummary {
  id: string
  name: string
  type: FrontendCustomFieldType
  required: boolean
  enabled: boolean
  inNewProjects: boolean
  projectIds: string[] | 'all'
  values?: string[]
  asDropdown?: boolean
  /** Set on project-scoped reads: `custom_field_project_assignments.active`. */
  active?: boolean
  /** Distinct cases that currently store a value for this field. */
  storedCaseCount?: number
  /** Cases in assigned+active projects missing a filled value while the field is required. */
  missingRequiredCaseCount?: number
}

export interface AssignedFieldDefinitionsResult {
  customFields: AdminCustomFieldSummary[]
  assignmentSetVersion: string
}

export interface CreateFieldDefinitionInput {
  actorId: string
  name: string
  type: FrontendCustomFieldType
  required?: boolean
  enabled?: boolean
  inNewProjects?: boolean
  projectIds?: string[] | 'all'
  values?: string[]
  asDropdown?: boolean
}

export interface UpdateFieldDefinitionInput {
  actorId: string
  fieldId: string
  patch: Partial<Omit<CreateFieldDefinitionInput, 'actorId' | 'projectIds'>>
  /** Required when changing type on a field that already has stored values. */
  confirmClearValues?: boolean
  /**
   * The projects the caller will set next (`setFieldProjectAssignments`), so the org-wide check
   * (WI-167) sees the whole request before anything is written. Absent: the current assignments.
   * This function never writes assignments itself.
   */
  nextProjectIds?: string[] | 'all'
}

export interface CustomFieldImpact {
  storedCaseCount: number
  storedValueCount: number
  missingRequiredCaseCount: number
  invalidOptionCaseCount: number
}

export type CustomFieldServiceErrorCode =
  | 'INSUFFICIENT_PERMISSIONS'
  | 'FIELD_NOT_FOUND'
  | 'CASE_NOT_FOUND'
  | 'PROJECT_NOT_FOUND'
  | 'DUPLICATE_FIELD_NAME'
  | 'TYPE_MISMATCH'
  | 'INVALID_INPUT'
  | 'FIELD_NOT_ASSIGNED'
  | 'REQUIRED_FIELD_MISSING'
  | 'FIELD_HAS_VALUES'

export class CustomFieldServiceError extends Error {
  constructor(
    message: string,
    public readonly code: CustomFieldServiceErrorCode,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message)
    this.name = 'CustomFieldServiceError'
  }
}

type DbOrTx = MySql2Database<typeof import('../schema')>

/**
 * WI-167, WI-202 (D7): who may change the org-wide settings (Add automatically in new projects; required on
 * all projects). A Super Admin always may, whatever their stored map says (in another organisation they hold no
 * role there, WI-109). Otherwise an org admin-level actor whose org role holds `customFields.orgWide`, which only
 * Super Admin and Administrator roles can hold (`assertAdminOnlyKeysOnAdminRoles`); off for Administrators until a
 * Super Admin turns it on in Admin › Roles. An API key acts as its user (WI-167's rule).
 */
async function maySetOrgWideFieldSettings(actorId: string, actor: ActorOrgAccess): Promise<boolean> {
  if (actor.isSuperAdmin) return true
  if (!isOrgAdminLevel(actor.level)) return false
  const permissions = await getEffectiveOrgPermissions(actorId)
  return permissions !== null && hasPermission(permissions, 'customFields', 'orgWide')
}

/** WI-202 (D8): the same check as a boolean for `GET /api/me`, so the custom field dialog asks the server. */
export async function canSetOrgWideFieldSettings(actorId: string): Promise<boolean> {
  const actor = await getActorOrgAccess(actorId)
  if (!actor?.isActive) return false
  return maySetOrgWideFieldSettings(actorId, actor)
}

/**
 * Admin › Custom Fields is open to org admin level only (Super Admin, Administrator). With `orgWide`, also
 * resolve whether the actor may change the org-wide settings (WI-202, D7); only the three writes that can
 * change them ask, so the list and impact reads keep their statement budget (custom-field-list-counts spec).
 */
async function assertGlobalAdmin(actorId: string): Promise<{ orgId: string }>
async function assertGlobalAdmin(
  actorId: string,
  options: { orgWide: true },
): Promise<{ orgId: string; maySetOrgWide: boolean }>
async function assertGlobalAdmin(
  actorId: string,
  options?: { orgWide: true },
): Promise<{ orgId: string; maySetOrgWide?: boolean }> {
  const actor = await getActorOrgAccess(actorId)
  if (!actor?.isActive || !isOrgAdminLevel(actor.level)) {
    throw new CustomFieldServiceError(
      'Insufficient permissions for this action.',
      'INSUFFICIENT_PERMISSIONS',
    )
  }
  if (!options?.orgWide) return { orgId: actor.orgId }
  return { orgId: actor.orgId, maySetOrgWide: await maySetOrgWideFieldSettings(actorId, actor) }
}

/** The org-wide settings of a field, before or after a change (WI-167). */
export interface OrgWideFieldSettings {
  inNewProjects: boolean
  required: boolean
  /** Assigned to every active project of the org (WI-167; archived and deleting ones don't count). */
  coversEveryProject: boolean
}

export const IN_NEW_PROJECTS_REFUSAL =
  'Changing "Add automatically in new projects" needs the Manage custom fields for all projects permission.'
export const REQUIRED_ON_ALL_PROJECTS_REFUSAL =
  'Making a field required on all active projects, or changing one that is, needs the Manage custom fields for all projects permission.'

/**
 * WI-167: the refusal for an actor who may not set the org-wide settings, or `null` when the change
 * leaves them as they are. `before` is the stored state (`null` on create). "Required on all
 * projects" is `required && coversEveryProject`, so a field required on chosen projects stays an
 * Administrator's call. Add automatically is checked first.
 */
export function orgWideFieldSettingsRefusal(
  before: OrgWideFieldSettings | null,
  after: OrgWideFieldSettings,
): string | null {
  if ((before?.inNewProjects ?? false) !== after.inNewProjects) return IN_NEW_PROJECTS_REFUSAL
  const requiredOnAllBefore = before !== null && before.required && before.coversEveryProject
  const requiredOnAllAfter = after.required && after.coversEveryProject
  if (requiredOnAllBefore !== requiredOnAllAfter) return REQUIRED_ON_ALL_PROJECTS_REFUSAL
  return null
}

function assertOrgWideFieldSettingsUnchanged(
  before: OrgWideFieldSettings | null,
  after: OrgWideFieldSettings,
): void {
  const refusal = orgWideFieldSettingsRefusal(before, after)
  if (refusal) throw new CustomFieldServiceError(refusal, 'INSUFFICIENT_PERMISSIONS')
}

function isDuplicateKeyError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'errno' in err &&
    (err as { errno: number }).errno === 1062
  )
}

function namesMatch(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase()
}

/**
 * BUG-137: names must not collide among fields that are simultaneously
 * *active* on the same project. The org-wide unique index is gone; this is
 * the replacement check. Intentional cross-project reuse of one definition
 * is unchanged.
 */
async function assertNoActiveNameCollision(input: {
  name: string
  projectIds: string[]
  excludeFieldId?: string
}): Promise<void> {
  if (input.projectIds.length === 0 || !input.name.trim()) return
  const conditions = [
    inArray(customFieldProjectAssignments.projectId, input.projectIds),
    eq(customFieldProjectAssignments.active, true),
  ]
  if (input.excludeFieldId) {
    conditions.push(ne(customFieldDefinitions.id, input.excludeFieldId))
  }
  const rows = await db
    .select({
      projectId: customFieldProjectAssignments.projectId,
      fieldId: customFieldDefinitions.id,
      name: customFieldDefinitions.name,
    })
    .from(customFieldProjectAssignments)
    .innerJoin(
      customFieldDefinitions,
      eq(customFieldDefinitions.id, customFieldProjectAssignments.fieldId),
    )
    .where(and(...conditions))
  const collision = rows.find((row) => namesMatch(row.name, input.name))
  if (collision) {
    throw new CustomFieldServiceError(
      `A custom field named "${input.name.trim()}" is already active on this project.`,
      'DUPLICATE_FIELD_NAME',
    )
  }
}

async function loadActiveProjectIdsForField(fieldId: string): Promise<string[]> {
  const rows = await db
    .select({ projectId: customFieldProjectAssignments.projectId })
    .from(customFieldProjectAssignments)
    .where(
      and(
        eq(customFieldProjectAssignments.fieldId, fieldId),
        eq(customFieldProjectAssignments.active, true),
      ),
    )
  return rows.map((row) => row.projectId)
}

function normalizeDefinitionOptions(input: {
  type: CustomFieldType
  asDropdown?: boolean
  values?: string[]
}): { asDropdown: boolean; optionsJson: string[] | null } {
  const asDropdown = input.type === 'text' && input.asDropdown === true
  const supportsOptions = input.type === 'multi_select' || asDropdown
  const options = supportsOptions
    ? Array.from(new Set((input.values ?? []).map((value) => value.trim()).filter(Boolean)))
    : []
  return { asDropdown, optionsJson: supportsOptions ? options : null }
}

async function loadOrgProjectIds(orgId: string): Promise<string[]> {
  const rows = await db.select({ id: projects.id }).from(projects).where(eq(projects.orgId, orgId))
  return rows.map((row) => row.id)
}

/**
 * The org's active projects only (archived and deleting left out): what the WI-167 gate compares a
 * field's projects with. `loadOrgProjectIds` stays the list for `'all'` assignment and the summary.
 */
async function loadActiveOrgProjectIds(orgId: string): Promise<string[]> {
  const rows = await db
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.orgId, orgId), eq(projects.status, 'active')))
  return rows.map((row) => row.id)
}

async function resolveProjectIds(orgId: string, projectIds: string[] | 'all'): Promise<string[]> {
  const allProjectIds = await loadOrgProjectIds(orgId)
  if (projectIds === 'all') return allProjectIds
  const uniqueIds = Array.from(new Set(projectIds))
  if (uniqueIds.some((id) => !allProjectIds.includes(id))) {
    throw new CustomFieldServiceError(
      'One or more projects do not belong to this organisation.',
      'PROJECT_NOT_FOUND',
    )
  }
  return uniqueIds
}

/** Every assignment of the fields (`all`) and the active ones only (`active`), in one query. */
async function loadAssignmentMaps(
  fieldIds: string[],
): Promise<{ all: Map<string, string[]>; active: Map<string, string[]> }> {
  const all = new Map<string, string[]>()
  const active = new Map<string, string[]>()
  if (fieldIds.length === 0) return { all, active }
  const rows = await db
    .select({
      fieldId: customFieldProjectAssignments.fieldId,
      projectId: customFieldProjectAssignments.projectId,
      active: customFieldProjectAssignments.active,
    })
    .from(customFieldProjectAssignments)
    .where(inArray(customFieldProjectAssignments.fieldId, fieldIds))
  const add = (map: Map<string, string[]>, fieldId: string, projectId: string) => {
    const ids = map.get(fieldId) ?? []
    ids.push(projectId)
    map.set(fieldId, ids)
  }
  for (const row of rows) {
    add(all, row.fieldId, row.projectId)
    if (row.active) add(active, row.fieldId, row.projectId)
  }
  return { all, active }
}

async function loadAssignmentMap(fieldIds: string[]): Promise<Map<string, string[]>> {
  return (await loadAssignmentMaps(fieldIds)).all
}

async function loadAssignmentActiveMap(
  fieldId: string,
): Promise<Map<string, boolean>> {
  const rows = await db
    .select({
      projectId: customFieldProjectAssignments.projectId,
      active: customFieldProjectAssignments.active,
    })
    .from(customFieldProjectAssignments)
    .where(eq(customFieldProjectAssignments.fieldId, fieldId))
  return new Map(rows.map((row) => [row.projectId, Boolean(row.active)]))
}

/**
 * Assigned to every listed project of the org. With `loadOrgProjectIds` (archived included) it is
 * the summary's `projectIds: 'all'`; the WI-167 gate passes `loadActiveOrgProjectIds` instead.
 */
function coversEveryOrgProject(assignmentIds: string[], allOrgProjectIds: string[]): boolean {
  return (
    allOrgProjectIds.length > 0 &&
    allOrgProjectIds.every((projectId) => assignmentIds.includes(projectId))
  )
}

function toSummary(
  row: CustomFieldDefinition,
  assignmentIds: string[],
  allOrgProjectIds: string[],
): AdminCustomFieldSummary {
  const assignedToEveryCurrentProject = coversEveryOrgProject(assignmentIds, allOrgProjectIds)
  return {
    id: row.id,
    name: row.name,
    type: FRONTEND_TYPE_BY_DB[row.type as CustomFieldType],
    required: row.required,
    enabled: row.enabled,
    inNewProjects: row.inNewProjects,
    projectIds: assignedToEveryCurrentProject ? 'all' : assignmentIds,
    ...((row.optionsJson ?? []).length > 0 ? { values: row.optionsJson ?? [] } : {}),
    ...(row.asDropdown ? { asDropdown: true } : {}),
  }
}

async function getFieldForOrg(fieldId: string, orgId: string): Promise<CustomFieldDefinition> {
  const [field] = await db
    .select()
    .from(customFieldDefinitions)
    .where(and(eq(customFieldDefinitions.id, fieldId), eq(customFieldDefinitions.orgId, orgId)))
    .limit(1)
  if (!field) {
    throw new CustomFieldServiceError('Custom field not found.', 'FIELD_NOT_FOUND')
  }
  return field
}

function storedValueIsInvalidOption(
  type: CustomFieldType,
  asDropdown: boolean,
  options: string[],
  row: {
    valueText: string | null
    valueJson: string[] | null
  },
): boolean {
  if (options.length === 0) return false
  if (type === 'multi_select') {
    const values = row.valueJson ?? []
    return values.some((item) => !options.includes(item))
  }
  if (type === 'text' && asDropdown && row.valueText) {
    return !options.includes(row.valueText)
  }
  return false
}

export async function getFieldDefinitionImpact(input: {
  actorId: string
  fieldId: string
  nextType?: FrontendCustomFieldType
  nextValues?: string[]
  nextAsDropdown?: boolean
  nextRequired?: boolean
}): Promise<CustomFieldImpact> {
  const { orgId } = await assertGlobalAdmin(input.actorId)
  const field = await getFieldForOrg(input.fieldId, orgId)
  const type = input.nextType ? DB_TYPE_BY_FRONTEND[input.nextType] : (field.type as CustomFieldType)
  const asDropdown = input.nextAsDropdown ?? field.asDropdown
  const options = input.nextValues ?? field.optionsJson ?? []
  const required = input.nextRequired ?? field.required

  const stored = await db
    .select({
      caseId: caseCustomFieldValues.caseId,
      valueText: caseCustomFieldValues.valueText,
      valueNumber: caseCustomFieldValues.valueNumber,
      valueBoolean: caseCustomFieldValues.valueBoolean,
      valueJson: caseCustomFieldValues.valueJson,
    })
    .from(caseCustomFieldValues)
    .where(eq(caseCustomFieldValues.fieldId, input.fieldId))

  const storedCaseIds = new Set(stored.map((row) => row.caseId))
  const invalidOptionCaseIds = new Set(
    stored
      .filter((row) => storedValueIsInvalidOption(type, asDropdown, options, row))
      .map((row) => row.caseId),
  )

  const activeAssignments = await db
    .select({
      projectId: customFieldProjectAssignments.projectId,
    })
    .from(customFieldProjectAssignments)
    .where(
      and(
        eq(customFieldProjectAssignments.fieldId, input.fieldId),
        eq(customFieldProjectAssignments.active, true),
      ),
    )
  const projectIds = activeAssignments.map((row) => row.projectId)

  let missingRequiredCaseCount = 0
  if (required && field.enabled && projectIds.length > 0) {
    const projectCases = await db
      .select({ id: testCases.id })
      .from(testCases)
      .where(and(inArray(testCases.projectId, projectIds), eq(testCases.isArchived, false)))
    const filledIds = new Set(
      stored
        .filter((row) =>
          isStoredValueFilledForType(type, {
            valueText: row.valueText,
            valueNumber: row.valueNumber,
            valueBoolean: row.valueBoolean,
            valueJson: row.valueJson,
          }),
        )
        .map((row) => row.caseId),
    )
    missingRequiredCaseCount = projectCases.filter((row) => !filledIds.has(row.id)).length
  }

  return {
    storedCaseCount: storedCaseIds.size,
    storedValueCount: stored.length,
    missingRequiredCaseCount,
    invalidOptionCaseCount: invalidOptionCaseIds.size,
  }
}

type ImpactCounts = Pick<CustomFieldImpact, 'storedCaseCount' | 'missingRequiredCaseCount'>

/**
 * The list's two impact counts, counted in the database for every field at once (BUG-336): one grouped
 * count of distinct cases with a value row, then, for each required enabled field with active projects,
 * one count of non-archived cases there with no filled value. The per-field counts run one after
 * another, never in parallel: the pool is shared with every other request. Same numbers as
 * getFieldDefinitionImpact, without loading any value or case rows.
 */
async function loadImpactCounts(
  rows: CustomFieldDefinition[],
  activeProjectIdsByField: Map<string, string[]>,
): Promise<Map<string, ImpactCounts>> {
  const counts = new Map<string, ImpactCounts>(
    rows.map((row) => [row.id, { storedCaseCount: 0, missingRequiredCaseCount: 0 }]),
  )
  if (rows.length === 0) return counts

  const stored = await db
    .select({
      fieldId: caseCustomFieldValues.fieldId,
      caseCount: sql<number>`COUNT(DISTINCT ${caseCustomFieldValues.caseId})`,
    })
    .from(caseCustomFieldValues)
    .where(inArray(caseCustomFieldValues.fieldId, rows.map((row) => row.id)))
    .groupBy(caseCustomFieldValues.fieldId)
  for (const row of stored) counts.get(row.fieldId)!.storedCaseCount = Number(row.caseCount)

  for (const field of rows) {
    const projectIds = activeProjectIdsByField.get(field.id) ?? []
    if (!field.required || !field.enabled || projectIds.length === 0) continue
    const [missing] = await db
      .select({ caseCount: sql<number>`COUNT(*)` })
      .from(testCases)
      .where(
        and(
          inArray(testCases.projectId, projectIds),
          eq(testCases.isArchived, false),
          sql`NOT EXISTS (
            SELECT 1 FROM ${caseCustomFieldValues}
             WHERE ${caseCustomFieldValues.caseId} = ${testCases.id}
               AND ${caseCustomFieldValues.fieldId} = ${field.id}
               AND ${storedValueFilledSql(field.type as CustomFieldType)}
          )`,
        ),
      )
    counts.get(field.id)!.missingRequiredCaseCount = Number(missing?.caseCount ?? 0)
  }
  return counts
}

export async function listCaseIdsMissingRequiredFields(projectId: string): Promise<string[]> {
  const assignedFields = await loadAssignedFields(projectId)
  const required = assignedFields.filter((field) => isRequiredOnWrite(field))
  if (required.length === 0) return []

  const cases = await db
    .select({ id: testCases.id })
    .from(testCases)
    .where(and(eq(testCases.projectId, projectId), eq(testCases.isArchived, false)))
  if (cases.length === 0) return []

  const stored = await db
    .select({
      caseId: caseCustomFieldValues.caseId,
      fieldId: caseCustomFieldValues.fieldId,
      valueText: caseCustomFieldValues.valueText,
      valueNumber: caseCustomFieldValues.valueNumber,
      valueBoolean: caseCustomFieldValues.valueBoolean,
      valueJson: caseCustomFieldValues.valueJson,
    })
    .from(caseCustomFieldValues)
    .where(
      and(
        inArray(caseCustomFieldValues.caseId, cases.map((row) => row.id)),
        inArray(caseCustomFieldValues.fieldId, required.map((field) => field.id)),
      ),
    )
  const typeById = new Map(required.map((field) => [field.id, field.type as CustomFieldType]))
  const filledByCase = new Map<string, Set<string>>()
  for (const row of stored) {
    if (!isStoredValueFilledForType(typeById.get(row.fieldId)!, row)) continue
    const set = filledByCase.get(row.caseId) ?? new Set<string>()
    set.add(row.fieldId)
    filledByCase.set(row.caseId, set)
  }
  return cases
    .filter((row) => required.some((field) => !filledByCase.get(row.id)?.has(field.id)))
    .map((row) => row.id)
}

/**
 * The org's custom-field catalog. `counts`: also each field's `storedCaseCount` and
 * `missingRequiredCaseCount` (Admin › Custom Fields only); without it both are absent (BUG-336).
 */
export async function listFieldDefinitions(
  actorId: string,
  expectedOrgId?: string,
  options: { counts?: boolean } = {},
): Promise<AdminCustomFieldSummary[]> {
  const { orgId } = await assertGlobalAdmin(actorId)
  if (expectedOrgId && expectedOrgId !== orgId) {
    throw new CustomFieldServiceError(
      'Insufficient permissions for this organisation.',
      'INSUFFICIENT_PERMISSIONS',
    )
  }
  const [rows, allProjectIds] = await Promise.all([
    db
      .select()
      .from(customFieldDefinitions)
      .where(eq(customFieldDefinitions.orgId, orgId))
      .orderBy(asc(customFieldDefinitions.createdAt)),
    loadOrgProjectIds(orgId),
  ])
  const assignments = await loadAssignmentMaps(rows.map((row) => row.id))
  if (!options.counts) {
    return rows.map((row) => toSummary(row, assignments.all.get(row.id) ?? [], allProjectIds))
  }
  const impacts = await loadImpactCounts(rows, assignments.active)
  return rows.map((row) => ({
    ...toSummary(row, assignments.all.get(row.id) ?? [], allProjectIds),
    ...impacts.get(row.id)!,
  }))
}

export async function createFieldDefinition(
  input: CreateFieldDefinitionInput,
): Promise<AdminCustomFieldSummary> {
  const { orgId, maySetOrgWide } = await assertGlobalAdmin(input.actorId, { orgWide: true })
  const type = DB_TYPE_BY_FRONTEND[input.type]
  const optionColumns = normalizeDefinitionOptions({
    type,
    asDropdown: input.asDropdown,
    values: input.values,
  })
  const projectIds = await resolveProjectIds(orgId, input.projectIds ?? [])
  if (!maySetOrgWide) {
    // The WI-167 gate counts active projects only (Riley, 2026-11-14).
    assertOrgWideFieldSettingsUnchanged(null, {
      inNewProjects: input.inNewProjects ?? false,
      required: input.required ?? false,
      coversEveryProject: coversEveryOrgProject(projectIds, await loadActiveOrgProjectIds(orgId)),
    })
  }
  const enabled = input.enabled ?? true
  if (projectIds.length > 0 && enabled) {
    await assertNoActiveNameCollision({ name: input.name, projectIds })
  }
  const fieldId = createId()
  const row: NewCustomFieldDefinition = {
    id: fieldId,
    orgId,
    name: input.name,
    type,
    required: input.required ?? false,
    enabled,
    inNewProjects: input.inNewProjects ?? false,
    ...optionColumns,
  }

  try {
    await db.transaction(async (tx) => {
      await tx.insert(customFieldDefinitions).values(row)
      if (projectIds.length > 0) {
        await tx.insert(customFieldProjectAssignments).values(
          projectIds.map(
            (projectId): NewCustomFieldProjectAssignment => ({
              id: createId(),
              fieldId,
              projectId,
              active: row.enabled,
            }),
          ),
        )
      }
      await recordAudit(
        {
          orgId,
          entityType: 'custom_field_definition',
          entityId: fieldId,
          action: 'custom_field.created',
          actorId: input.actorId,
          newValue: {
            name: input.name,
            type,
            projectIds,
            required: row.required,
            enabled: row.enabled,
            inNewProjects: row.inNewProjects,
          },
        },
        tx,
      )
    })
  } catch (err) {
    if (isDuplicateKeyError(err)) {
      throw new CustomFieldServiceError(
        `A custom field named "${input.name.trim()}" is already active on this project.`,
        'DUPLICATE_FIELD_NAME',
      )
    }
    throw err
  }

  return toSummary(row as CustomFieldDefinition, projectIds, await loadOrgProjectIds(orgId))
}

export async function updateFieldDefinition(
  input: UpdateFieldDefinitionInput,
): Promise<AdminCustomFieldSummary> {
  const { orgId, maySetOrgWide } = await assertGlobalAdmin(input.actorId, { orgWide: true })
  const existing = await getFieldForOrg(input.fieldId, orgId)
  if (!maySetOrgWide) {
    // The WI-167 gate counts active projects only (Riley, 2026-11-14).
    const orgProjectIds = await loadActiveOrgProjectIds(orgId)
    const currentProjectIds = (await loadAssignmentMap([input.fieldId])).get(input.fieldId) ?? []
    const nextProjectIds =
      input.nextProjectIds !== undefined
        ? await resolveProjectIds(orgId, input.nextProjectIds)
        : currentProjectIds
    assertOrgWideFieldSettingsUnchanged(
      {
        inNewProjects: existing.inNewProjects,
        required: existing.required,
        coversEveryProject: coversEveryOrgProject(currentProjectIds, orgProjectIds),
      },
      {
        inNewProjects: input.patch.inNewProjects ?? existing.inNewProjects,
        required: input.patch.required ?? existing.required,
        coversEveryProject: coversEveryOrgProject(nextProjectIds, orgProjectIds),
      },
    )
  }
  const type = input.patch.type
    ? DB_TYPE_BY_FRONTEND[input.patch.type]
    : (existing.type as CustomFieldType)
  const typeChanging = input.patch.type !== undefined && type !== existing.type
  const nextOptions = normalizeDefinitionOptions({
    type,
    asDropdown: input.patch.asDropdown ?? existing.asDropdown,
    values: input.patch.values ?? existing.optionsJson ?? undefined,
  })
  const optionsChanging =
    input.patch.type !== undefined ||
    input.patch.values !== undefined ||
    input.patch.asDropdown !== undefined
  const impact = await getFieldDefinitionImpact({
    actorId: input.actorId,
    fieldId: input.fieldId,
    nextType: input.patch.type,
    nextValues: nextOptions.optionsJson ?? undefined,
    nextAsDropdown: nextOptions.asDropdown,
    nextRequired: input.patch.required,
  })

  if (typeChanging && impact.storedCaseCount > 0 && !input.confirmClearValues) {
    throw new CustomFieldServiceError(
      `${impact.storedCaseCount} test case${impact.storedCaseCount === 1 ? '' : 's'} have a value for "${existing.name}". Changing the type will clear ${impact.storedCaseCount === 1 ? 'that value' : 'those values'}. Confirm to continue.`,
      'FIELD_HAS_VALUES',
      { storedCaseCount: impact.storedCaseCount },
    )
  }

  if (input.patch.name !== undefined && !namesMatch(input.patch.name, existing.name)) {
    const activeProjectIds = await loadActiveProjectIdsForField(input.fieldId)
    await assertNoActiveNameCollision({
      name: input.patch.name,
      projectIds: activeProjectIds,
      excludeFieldId: input.fieldId,
    })
  }

  const patch = {
    ...(input.patch.name !== undefined ? { name: input.patch.name } : {}),
    ...(input.patch.type !== undefined ? { type } : {}),
    ...(input.patch.required !== undefined ? { required: input.patch.required } : {}),
    ...(input.patch.enabled !== undefined ? { enabled: input.patch.enabled } : {}),
    ...(input.patch.inNewProjects !== undefined
      ? { inNewProjects: input.patch.inNewProjects }
      : {}),
    ...(optionsChanging ? nextOptions : {}),
  }

  if (Object.keys(patch).length > 0) {
    try {
      await db.transaction(async (tx) => {
        await tx
          .update(customFieldDefinitions)
          .set(patch)
          .where(eq(customFieldDefinitions.id, input.fieldId))

        if (typeChanging && impact.storedCaseCount > 0) {
          await tx
            .delete(caseCustomFieldValues)
            .where(eq(caseCustomFieldValues.fieldId, input.fieldId))
        } else if (optionsChanging && (nextOptions.optionsJson?.length ?? 0) > 0) {
          const stored = await tx
            .select({
              id: caseCustomFieldValues.id,
              valueText: caseCustomFieldValues.valueText,
              valueJson: caseCustomFieldValues.valueJson,
            })
            .from(caseCustomFieldValues)
            .where(eq(caseCustomFieldValues.fieldId, input.fieldId))
          const invalidIds = stored
            .filter((row) =>
              storedValueIsInvalidOption(
                type,
                nextOptions.asDropdown,
                nextOptions.optionsJson ?? [],
                row,
              ),
            )
            .map((row) => row.id)
          if (invalidIds.length > 0) {
            await tx
              .delete(caseCustomFieldValues)
              .where(inArray(caseCustomFieldValues.id, invalidIds))
          }
        }

        await recordAudit(
          {
            orgId,
            entityType: 'custom_field_definition',
            entityId: input.fieldId,
            action: 'custom_field.updated',
            actorId: input.actorId,
            oldValue: {
              name: existing.name,
              type: existing.type,
              required: existing.required,
              enabled: existing.enabled,
              inNewProjects: existing.inNewProjects,
            },
            newValue: {
              ...patch,
              clearedStoredValues: typeChanging && impact.storedCaseCount > 0,
              clearedInvalidOptions: !typeChanging && optionsChanging,
            },
          },
          tx,
        )
      })
    } catch (err) {
      if (isDuplicateKeyError(err)) {
        throw new CustomFieldServiceError(
          `A custom field named "${(input.patch.name ?? existing.name).trim()}" is already active on this project.`,
          'DUPLICATE_FIELD_NAME',
        )
      }
      throw err
    }
  }

  const [updated] = await db
    .select()
    .from(customFieldDefinitions)
    .where(eq(customFieldDefinitions.id, input.fieldId))
    .limit(1)
  const assignments = await loadAssignmentMap([input.fieldId])
  return toSummary(updated, assignments.get(input.fieldId) ?? [], await loadOrgProjectIds(orgId))
}

export async function deleteFieldDefinition(input: {
  actorId: string
  fieldId: string
}): Promise<{ id: string }> {
  const { orgId } = await assertGlobalAdmin(input.actorId)
  const existing = await getFieldForOrg(input.fieldId, orgId)
  await db.transaction(async (tx) => {
    await tx.delete(customFieldDefinitions).where(eq(customFieldDefinitions.id, input.fieldId))
    await recordAudit(
      {
        orgId,
        entityType: 'custom_field_definition',
        entityId: input.fieldId,
        action: 'custom_field.deleted',
        actorId: input.actorId,
        oldValue: { name: existing.name, type: existing.type },
      },
      tx,
    )
  })
  return { id: input.fieldId }
}

export async function setFieldProjectAssignments(input: {
  actorId: string
  fieldId: string
  projectIds: string[] | 'all'
  /**
   * Set only by the PATCH route, straight after `updateFieldDefinition` checked the org-wide
   * settings (WI-167) with these same `projectIds` as `nextProjectIds`. The stored row already
   * holds that request's `required`, so checking again here would compare the new `required`
   * against the old projects and refuse a valid request (require on chosen projects while
   * narrowing from all) after its first half saved.
   */
  orgWideCheckedByUpdate?: boolean
}): Promise<AdminCustomFieldSummary> {
  const { orgId, maySetOrgWide } = await assertGlobalAdmin(input.actorId, { orgWide: true })
  const field = await getFieldForOrg(input.fieldId, orgId)
  const projectIds = await resolveProjectIds(orgId, input.projectIds)
  const previous = (await loadAssignmentMap([input.fieldId])).get(input.fieldId) ?? []
  if (!maySetOrgWide && !input.orgWideCheckedByUpdate) {
    // The WI-167 gate counts active projects only (Riley, 2026-11-14).
    const orgProjectIds = await loadActiveOrgProjectIds(orgId)
    const settings = { inNewProjects: field.inNewProjects, required: field.required }
    assertOrgWideFieldSettingsUnchanged(
      { ...settings, coversEveryProject: coversEveryOrgProject(previous, orgProjectIds) },
      { ...settings, coversEveryProject: coversEveryOrgProject(projectIds, orgProjectIds) },
    )
  }
  const previousActive = await loadAssignmentActiveMap(input.fieldId)
  const wouldBeActive = projectIds.filter(
    (projectId) => previousActive.get(projectId) ?? field.enabled,
  )
  if (wouldBeActive.length > 0) {
    await assertNoActiveNameCollision({
      name: field.name,
      projectIds: wouldBeActive,
      excludeFieldId: input.fieldId,
    })
  }

  await db.transaction(async (tx) => {
    await tx
      .delete(customFieldProjectAssignments)
      .where(eq(customFieldProjectAssignments.fieldId, input.fieldId))
    if (projectIds.length > 0) {
      await tx.insert(customFieldProjectAssignments).values(
        projectIds.map((projectId) => ({
          id: createId(),
          fieldId: input.fieldId,
          projectId,
          // Keep a project's prior activation; newly assigned projects follow
          // the field's enabled flag so an enabled field is active everywhere
          // it is added.
          active: previousActive.get(projectId) ?? field.enabled,
        })),
      )
    }
    await recordAudit(
      {
        orgId,
        entityType: 'custom_field_definition',
        entityId: input.fieldId,
        action: 'custom_field.assignments_updated',
        actorId: input.actorId,
        oldValue: { projectIds: previous },
        newValue: { projectIds },
      },
      tx,
    )
  })

  return toSummary(field, projectIds, await loadOrgProjectIds(orgId))
}

async function loadCaseContext(caseId: string): Promise<{
  caseId: string
  projectId: string
  orgId: string
}> {
  const [row] = await db
    .select({ caseId: testCases.id, projectId: projects.id, orgId: projects.orgId })
    .from(testCases)
    .innerJoin(projects, eq(projects.id, testCases.projectId))
    .where(eq(testCases.id, caseId))
    .limit(1)
  if (!row) throw new CustomFieldServiceError('Test case not found.', 'CASE_NOT_FOUND')
  return row
}

async function assertActorInOrg(actorId: string, orgId: string): Promise<void> {
  // WI-109: the effective org (a Super Admin's switched org).
  const actor = await getActorOrgAccess(actorId)
  if (!actor?.isActive || actor.orgId !== orgId) {
    throw new CustomFieldServiceError(
      'Insufficient permissions for this action.',
      'INSUFFICIENT_PERMISSIONS',
    )
  }
}

export type AssignedFieldRow = CustomFieldDefinition & { assignmentActive: boolean }

/**
 * Exported so a caller validating many rows against the same project in one
 * request (e.g. CSV import) can load this once and pass it back in via
 * `prepareFieldValueRowsForProject`'s `preloadedFields` option, instead of
 * re-querying per row.
 */
export async function loadAssignedFields(projectId: string): Promise<AssignedFieldRow[]> {
  return db
    .select({
      id: customFieldDefinitions.id,
      orgId: customFieldDefinitions.orgId,
      name: customFieldDefinitions.name,
      type: customFieldDefinitions.type,
      required: customFieldDefinitions.required,
      enabled: customFieldDefinitions.enabled,
      inNewProjects: customFieldDefinitions.inNewProjects,
      asDropdown: customFieldDefinitions.asDropdown,
      optionsJson: customFieldDefinitions.optionsJson,
      createdAt: customFieldDefinitions.createdAt,
      updatedAt: customFieldDefinitions.updatedAt,
      assignmentActive: customFieldProjectAssignments.active,
    })
    .from(customFieldDefinitions)
    .innerJoin(
      customFieldProjectAssignments,
      eq(customFieldProjectAssignments.fieldId, customFieldDefinitions.id),
    )
    .where(eq(customFieldProjectAssignments.projectId, projectId))
}

export function isRequiredOnWrite(field: AssignedFieldRow): boolean {
  return field.enabled && field.required && field.assignmentActive
}

/**
 * Project-scoped catalog read used by case editors/import. Unlike the global
 * admin catalog route, this only exposes definitions assigned to one project.
 */
export async function listAssignedFieldDefinitions(
  actorId: string,
  projectId: string,
): Promise<AdminCustomFieldSummary[]> {
  return (await listAssignedFieldDefinitionsWithVersion(actorId, projectId)).customFields
}

function computeAssignmentSetVersion(fields: AssignedFieldRow[]): string {
  const maxFieldUpdatedAtMs = fields.reduce((max, field) => {
    const ms = field.updatedAt?.getTime() ?? 0
    return ms > max ? ms : max
  }, 0)
  const signature = fields
    .map((field) => `${field.id}:${field.assignmentActive ? 1 : 0}`)
    .sort()
    .join('|')
  let hash = 5381
  for (let i = 0; i < signature.length; i++) {
    hash = ((hash << 5) + hash) ^ signature.charCodeAt(i)
  }
  return `${fields.length}:${maxFieldUpdatedAtMs}:${(hash >>> 0).toString(36)}`
}

export async function listAssignedFieldDefinitionsWithVersion(
  actorId: string,
  projectId: string,
): Promise<AssignedFieldDefinitionsResult> {
  const [project] = await db
    .select({ orgId: projects.orgId })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1)
  if (!project) {
    throw new CustomFieldServiceError('Project not found.', 'PROJECT_NOT_FOUND')
  }
  await assertActorInOrg(actorId, project.orgId)
  await assertPermission(actorId, projectId, 'customFields', 'view')
  const fields = await loadAssignedFields(projectId)
  const assignments = await loadAssignmentMap(fields.map((field) => field.id))
  const allProjectIds = await loadOrgProjectIds(project.orgId)
  const customFields = fields.map((field) => ({
    ...toSummary(field, assignments.get(field.id) ?? [], allProjectIds),
    // Project-scoped readers do not need the rest of the org's assignment ids.
    projectIds: [projectId],
    active: Boolean(field.assignmentActive),
  }))
  return {
    customFields,
    assignmentSetVersion: computeAssignmentSetVersion(fields),
  }
}

export async function setActiveFieldsForProject(input: {
  actorId: string
  projectId: string
  fieldIds: string[]
}): Promise<{ activeFieldIds: string[] }> {
  const uniqueFieldIds = Array.from(new Set(input.fieldIds))
  const [project] = await db
    .select({ orgId: projects.orgId })
    .from(projects)
    .where(eq(projects.id, input.projectId))
    .limit(1)
  if (!project) {
    throw new CustomFieldServiceError('Project not found.', 'PROJECT_NOT_FOUND')
  }
  await assertActorInOrg(input.actorId, project.orgId)
  await assertPermission(input.actorId, input.projectId, 'customFields', 'edit')

  const assigned = await db
    .select({
      fieldId: customFieldProjectAssignments.fieldId,
      active: customFieldProjectAssignments.active,
    })
    .from(customFieldProjectAssignments)
    .where(eq(customFieldProjectAssignments.projectId, input.projectId))
  const assignedIds = new Set(assigned.map((row) => row.fieldId))
  const unknown = uniqueFieldIds.filter((fieldId) => !assignedIds.has(fieldId))
  if (unknown.length > 0) {
    throw new CustomFieldServiceError(
      'A supplied custom field is not assigned to this project.',
      'FIELD_NOT_ASSIGNED',
      { fieldIds: unknown },
    )
  }

  if (uniqueFieldIds.length > 0) {
    const named = await db
      .select({ id: customFieldDefinitions.id, name: customFieldDefinitions.name })
      .from(customFieldDefinitions)
      .where(inArray(customFieldDefinitions.id, uniqueFieldIds))
    const seen = new Map<string, string>()
    for (const field of named) {
      const key = field.name.trim().toLowerCase()
      const previous = seen.get(key)
      if (previous) {
        throw new CustomFieldServiceError(
          `A custom field named "${field.name.trim()}" is already active on this project.`,
          'DUPLICATE_FIELD_NAME',
        )
      }
      seen.set(key, field.id)
    }
  }

  const previousActive = assigned.filter((row) => row.active).map((row) => row.fieldId)
  await db.transaction(async (tx) => {
    await tx
      .update(customFieldProjectAssignments)
      .set({ active: false })
      .where(eq(customFieldProjectAssignments.projectId, input.projectId))
    if (uniqueFieldIds.length > 0) {
      await tx
        .update(customFieldProjectAssignments)
        .set({ active: true })
        .where(
          and(
            eq(customFieldProjectAssignments.projectId, input.projectId),
            inArray(customFieldProjectAssignments.fieldId, uniqueFieldIds),
          ),
        )
    }
    await recordAudit(
      {
        orgId: project.orgId,
        projectId: input.projectId,
        entityType: 'custom_field_project_assignment',
        entityId: input.projectId,
        action: 'custom_field.activation_updated',
        actorId: input.actorId,
        oldValue: { fieldIds: previousActive },
        newValue: { fieldIds: uniqueFieldIds },
      },
      tx,
    )
  })
  return { activeFieldIds: uniqueFieldIds }
}

function isMissingValue(value: CustomFieldInputValue | undefined): boolean {
  return (
    value === undefined ||
    value === null ||
    (typeof value === 'string' && value.trim() === '') ||
    (Array.isArray(value) && value.length === 0)
  )
}

function toValueRow(
  caseId: string,
  field: CustomFieldDefinition,
  value: CustomFieldInputValue,
): NewCaseCustomFieldValue | null {
  if (isMissingValue(value)) return null
  const base = { id: createId(), caseId, fieldId: field.id }
  switch (field.type as CustomFieldType) {
    case 'number_integer':
    case 'number_float': {
      const number = typeof value === 'number' ? value : Number(value)
      if (
        !Number.isFinite(number) ||
        (field.type === 'number_integer' && !Number.isInteger(number))
      ) {
        throw new CustomFieldServiceError(
          `Invalid value for custom field "${field.name}".`,
          'INVALID_INPUT',
        )
      }
      return { ...base, valueNumber: number.toString() }
    }
    case 'boolean':
      if (typeof value !== 'boolean') {
        throw new CustomFieldServiceError(
          `Invalid value for custom field "${field.name}".`,
          'INVALID_INPUT',
        )
      }
      return { ...base, valueBoolean: value }
    case 'multi_select':
      if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
        throw new CustomFieldServiceError(
          `Invalid value for custom field "${field.name}".`,
          'INVALID_INPUT',
        )
      }
      if (
        field.optionsJson &&
        field.optionsJson.length > 0 &&
        value.some((item) => !(field.optionsJson as string[]).includes(item))
      ) {
        throw new CustomFieldServiceError(
          `The saved value on "${field.name}" is no longer a valid option. Clear the field or choose one of the current options, then save again.`,
          'INVALID_INPUT',
        )
      }
      return { ...base, valueJson: value }
    default:
      if (typeof value !== 'string') {
        throw new CustomFieldServiceError(
          `Invalid value for custom field "${field.name}".`,
          'INVALID_INPUT',
        )
      }
      if (
        field.type === 'text' &&
        field.asDropdown &&
        field.optionsJson &&
        field.optionsJson.length > 0 &&
        !(field.optionsJson as string[]).includes(value)
      ) {
        throw new CustomFieldServiceError(
          `The saved value on "${field.name}" is no longer a valid option. Clear the field or choose one of the current options, then save again.`,
          'INVALID_INPUT',
        )
      }
      return { ...base, valueText: value }
  }
}

/**
 * WI-136: one value checked as a case save checks it (type, options) without writing anything. Returns the typed
 * columns to store, or null for an empty value (a clear).
 */
export function validateFieldValue(
  field: CustomFieldDefinition,
  value: CustomFieldInputValue,
): { valueText: string | null; valueNumber: string | null; valueBoolean: boolean | null; valueJson: string[] | null } | null {
  const row = toValueRow('', field, value)
  if (!row) return null
  return {
    valueText: row.valueText ?? null,
    valueNumber: row.valueNumber ?? null,
    valueBoolean: row.valueBoolean ?? null,
    valueJson: row.valueJson ?? null,
  }
}

export function isMissingFieldValue(value: CustomFieldInputValue | undefined): boolean {
  return isMissingValue(value)
}

/**
 * Validate a full value map against the fields assigned to a project and
 * produce typed insert rows. Lifecycle callers use this before opening their
 * own case transaction; authorization remains the caller's responsibility.
 */
export async function prepareFieldValueRowsForProject(
  projectId: string,
  caseId: string,
  values: CustomFieldValueMap,
  options?: {
    /**
     * BUG-52 (Riley, 2026-09-17 / Noel, 2026-09-21): Quick Create, Duplicate,
     * Copy, and CSV import must not be blocked by required-custom-field
     * enforcement at creation time — the case is instead barred later from
     * being added to a run (see `validateRequiredFieldsForCases`) until
     * required fields are filled. Full create/edit forms keep enforcing at
     * write time. Callers derive this from `creationSource != null`.
     */
    skipRequiredCheck?: boolean
    /**
     * Reuse an already-loaded assignment list instead of re-querying it here.
     * A CSV import validates one row at a time in a tight loop and was
     * re-running this same per-project query for every single row; callers
     * validating a bounded batch of rows against one project in one request
     * should load it once with `loadAssignedFields` and pass it back in.
     * Must actually be current for `projectId` -- do not cache this across
     * requests or hand-carry it across an unbounded time window.
     */
    preloadedFields?: AssignedFieldRow[]
  },
): Promise<NewCaseCustomFieldValue[]> {
  const assignedFields = options?.preloadedFields ?? (await loadAssignedFields(projectId))
  const byId = new Map(assignedFields.map((field) => [field.id, field]))
  for (const fieldId of Object.keys(values)) {
    if (!byId.has(fieldId)) {
      throw new CustomFieldServiceError(
        'A supplied custom field is not assigned to this project.',
        'FIELD_NOT_ASSIGNED',
        { fieldId },
      )
    }
  }
  if (!options?.skipRequiredCheck) {
    const missing = assignedFields
      .filter((field) => isRequiredOnWrite(field) && isMissingValue(values[field.id]))
      .map((field) => ({ id: field.id, name: field.name }))
    if (missing.length > 0) {
      throw new CustomFieldServiceError(
        `Required custom field${missing.length === 1 ? '' : 's'} missing: ${missing
          .map((field) => field.name)
          .join(', ')}.`,
        'REQUIRED_FIELD_MISSING',
        { fields: missing },
      )
    }
  }
  return Object.entries(values)
    .map(([fieldId, value]) => toValueRow(caseId, byId.get(fieldId)!, value))
    .filter((row): row is NewCaseCustomFieldValue => row !== null)
}

/**
 * Whether a stored value row actually satisfies "filled" for a field's
 * CURRENT type. Deliberately keyed by the type passed in (the field's live
 * definition), not by whatever type was in effect when the row was written:
 * changing a field's type (e.g. text -> number) does not migrate or clear
 * previously-stored rows (see updateFieldDefinition), so a row can still
 * exist with only its old type's column populated. Checking mere row
 * existence (by fieldId) would then treat that case as "has a value" for
 * required-field purposes even though every UI decodes it as blank for the
 * new type (decodeStoredValue reads the new type's column, which is null).
 */
export function isStoredValueFilledForType(
  type: CustomFieldType,
  row: {
    valueText: string | null
    valueNumber: string | null
    valueBoolean: boolean | null
    valueJson: string[] | null
  },
): boolean {
  switch (type) {
    case 'number_integer':
    case 'number_float':
      return row.valueNumber !== null
    case 'boolean':
      return row.valueBoolean !== null
    case 'multi_select':
      return Array.isArray(row.valueJson) && row.valueJson.length > 0
    default:
      return typeof row.valueText === 'string' && row.valueText.trim() !== ''
  }
}

/**
 * Enforce required assigned fields against a case's currently stored values. `preloadedFields`: the project's
 * assignment list already loaded in this request (as for prepareFieldValueRowsForProject), else it is queried.
 */
export async function validateRequiredFieldsForCase(
  projectId: string,
  caseId: string,
  preloadedFields?: AssignedFieldRow[],
): Promise<void> {
  const assignedFields = preloadedFields ?? (await loadAssignedFields(projectId))
  const required = assignedFields.filter((field) => isRequiredOnWrite(field))
  if (required.length === 0) return
  const requiredIds = required.map((field) => field.id)
  const stored = await db
    .select({
      fieldId: caseCustomFieldValues.fieldId,
      valueText: caseCustomFieldValues.valueText,
      valueNumber: caseCustomFieldValues.valueNumber,
      valueBoolean: caseCustomFieldValues.valueBoolean,
      valueJson: caseCustomFieldValues.valueJson,
    })
    .from(caseCustomFieldValues)
    .where(
      and(
        eq(caseCustomFieldValues.caseId, caseId),
        inArray(caseCustomFieldValues.fieldId, requiredIds),
      ),
    )
  const typeById = new Map(required.map((field) => [field.id, field.type as CustomFieldType]))
  const filledIds = new Set(
    stored
      .filter((row) => isStoredValueFilledForType(typeById.get(row.fieldId)!, row))
      .map((row) => row.fieldId),
  )
  const missing = required
    .filter((field) => !filledIds.has(field.id))
    .map((field) => ({ id: field.id, name: field.name }))
  if (missing.length > 0) {
    throw new CustomFieldServiceError(
      `Required custom field${missing.length === 1 ? '' : 's'} missing: ${missing
        .map((field) => field.name)
        .join(', ')}.`,
      'REQUIRED_FIELD_MISSING',
      { fields: missing },
    )
  }
}

/**
 * The given cases that have an unfilled required assigned field, each with the required fields it lacks
 * (`{ id, name }`, in loadAssignedFields order), as "add to a run" sees it. Only cases with at least one
 * empty required field are in the map; it keeps `caseIds` order. Chunked at 1,000 ids per query.
 * Non-throwing: the add-to-run preview names these (BUG-423); findCaseIdsMissingRequiredFields is the
 * same rule as an id list.
 */
export async function findMissingRequiredFieldsByCase(
  projectId: string,
  caseIds: string[],
): Promise<Map<string, Array<{ id: string; name: string }>>> {
  const out = new Map<string, Array<{ id: string; name: string }>>()
  if (caseIds.length === 0) return out
  const assignedFields = await loadAssignedFields(projectId)
  const required = assignedFields.filter((field) => isRequiredOnWrite(field))
  if (required.length === 0) return out
  const requiredIds = required.map((field) => field.id)

  // F1: chunked, so a whole 125,000-case project never binds every id at once.
  const typeById = new Map(required.map((field) => [field.id, field.type as CustomFieldType]))
  const filledByCaseId = new Map<string, Set<string>>()
  await forEachChunk(caseIds, async (part) => {
    const stored = await db
      .select({
        caseId: caseCustomFieldValues.caseId,
        fieldId: caseCustomFieldValues.fieldId,
        valueText: caseCustomFieldValues.valueText,
        valueNumber: caseCustomFieldValues.valueNumber,
        valueBoolean: caseCustomFieldValues.valueBoolean,
        valueJson: caseCustomFieldValues.valueJson,
      })
      .from(caseCustomFieldValues)
      .where(
        and(
          inArray(caseCustomFieldValues.caseId, part),
          inArray(caseCustomFieldValues.fieldId, requiredIds),
        ),
      )
    for (const row of stored) {
      if (!isStoredValueFilledForType(typeById.get(row.fieldId)!, row)) continue
      const set = filledByCaseId.get(row.caseId) ?? new Set<string>()
      set.add(row.fieldId)
      filledByCaseId.set(row.caseId, set)
    }
  })

  for (const caseId of caseIds) {
    if (out.has(caseId)) continue
    const filled = filledByCaseId.get(caseId)
    const empty = required.filter((field) => !filled?.has(field.id)).map((field) => ({ id: field.id, name: field.name }))
    if (empty.length > 0) out.set(caseId, empty)
  }
  return out
}

/**
 * The given cases (in order) that have an unfilled required assigned field, as "add to a run" sees it.
 * Chunked at 1,000 ids per query. Non-throwing: add-to-run skips these cases (large-project-pickers
 * task-01, Riley 2026-10-02); validateRequiredFieldsForCases throws on them (BUG-52). A thin wrapper over
 * findMissingRequiredFieldsByCase, so there is one rule.
 */
export async function findCaseIdsMissingRequiredFields(projectId: string, caseIds: string[]): Promise<string[]> {
  const missing = await findMissingRequiredFieldsByCase(projectId, caseIds)
  return caseIds.filter((caseId) => missing.has(caseId))
}

/**
 * SQL twin of isStoredValueFilledForType for one stored value row (`v`), per the field's current type.
 * Text counts as filled when it holds a non-space character (JS `trim() !== ''`).
 */
export function storedValueFilledSql(type: CustomFieldType): SQL {
  switch (type) {
    case 'number_integer':
    case 'number_float':
      return sql`${caseCustomFieldValues.valueNumber} IS NOT NULL`
    case 'boolean':
      return sql`${caseCustomFieldValues.valueBoolean} IS NOT NULL`
    case 'multi_select':
      return sql`(JSON_TYPE(${caseCustomFieldValues.valueJson}) = 'ARRAY' AND JSON_LENGTH(${caseCustomFieldValues.valueJson}) > 0)`
    default:
      return sql`(${caseCustomFieldValues.valueText} IS NOT NULL AND ${caseCustomFieldValues.valueText} REGEXP '[^[:space:]]')`
  }
}

/**
 * Set-based form of findCaseIdsMissingRequiredFields for a `test_cases` row: true when some required
 * assigned field has no filled value. Null when the project has no required fields. Lets the add-to-run
 * preview count the skip without resolving an id list (large-project-pickers task-01).
 */
export async function requiredFieldMissingCondition(projectId: string): Promise<SQL | null> {
  const assignedFields = await loadAssignedFields(projectId)
  const required = assignedFields.filter((field) => isRequiredOnWrite(field))
  if (required.length === 0) return null
  const missing = required.map(
    (field) => sql`NOT EXISTS (
      SELECT 1 FROM ${caseCustomFieldValues}
       WHERE ${caseCustomFieldValues.caseId} = ${testCases.id}
         AND ${caseCustomFieldValues.fieldId} = ${field.id}
         AND ${storedValueFilledSql(field.type as CustomFieldType)}
    )`,
  )
  return sql`(${sql.join(missing, sql` OR `)})`
}

/**
 * Enforce required assigned fields against several cases' currently stored
 * values in one pass. Used to gate "add case(s) to a run" (direct add, and
 * createRun/spawnRunFromPlan) per the Quick Create spec (Riley, 2026-09-17):
 * a case with unfilled required custom fields can sit in a project or a plan,
 * but must not enter a run until every required field is filled.
 */
export async function validateRequiredFieldsForCases(
  projectId: string,
  caseIds: string[],
): Promise<void> {
  const casesWithMissing = await findCaseIdsMissingRequiredFields(projectId, caseIds)
  if (casesWithMissing.length === 0) return

  // The message names at most 8 cases; details carry every id.
  const listedIds = casesWithMissing.slice(0, 8)
  const caseRows = await db
    .select({ id: testCases.id, caseRef: testCases.caseRef })
    .from(testCases)
    .where(inArray(testCases.id, listedIds))
  const refById = new Map(caseRows.map((row) => [row.id, row.caseRef]))
  const listed = listedIds.map((id) => refById.get(id) ?? id)
  const extra = casesWithMissing.length - listed.length
  const listedText = listed.join(', ')
  const extraText = extra > 0 ? ` and ${extra} more` : ''

  throw new CustomFieldServiceError(
    `${casesWithMissing.length} test case${casesWithMissing.length === 1 ? '' : 's'} ` +
      `${casesWithMissing.length === 1 ? 'has' : 'have'} unfilled required custom fields and ` +
      `cannot be added to a run until they are filled in: ${listedText}${extraText}.`,
    'REQUIRED_FIELD_MISSING',
    { caseIds: casesWithMissing },
  )
}

function decodeStoredValue(row: {
  type: string
  valueText: string | null
  valueNumber: string | null
  valueBoolean: boolean | null
  valueJson: string[] | null
}): string | boolean | string[] {
  const value =
    row.type === 'boolean'
      ? row.valueBoolean
      : row.type === 'multi_select'
        ? row.valueJson
        : row.type === 'number_integer' || row.type === 'number_float'
          ? row.valueNumber === null
            ? ''
            : row.type === 'number_integer'
              ? String(Number.parseInt(row.valueNumber, 10))
              : String(Number(row.valueNumber))
          : row.valueText ?? ''
  return value ?? ''
}

export async function getFieldValuesForCase(input: {
  actorId: string
  projectId: string
  caseId: string
}): Promise<Record<string, string | boolean | string[]>> {
  const context = await loadCaseContext(input.caseId)
  if (context.projectId !== input.projectId) {
    throw new CustomFieldServiceError('Test case not found.', 'CASE_NOT_FOUND')
  }
  await assertActorInOrg(input.actorId, context.orgId)
  await assertPermission(input.actorId, input.projectId, 'customFields', 'view')
  const rows = await db
    .select({
      fieldId: caseCustomFieldValues.fieldId,
      type: customFieldDefinitions.type,
      valueText: caseCustomFieldValues.valueText,
      valueNumber: caseCustomFieldValues.valueNumber,
      valueBoolean: caseCustomFieldValues.valueBoolean,
      valueJson: caseCustomFieldValues.valueJson,
    })
    .from(caseCustomFieldValues)
    .innerJoin(
      customFieldDefinitions,
      eq(customFieldDefinitions.id, caseCustomFieldValues.fieldId),
    )
    .where(eq(caseCustomFieldValues.caseId, input.caseId))

  return Object.fromEntries(rows.map((row) => [row.fieldId, decodeStoredValue(row)]))
}

export async function getFieldValuesForCases(input: {
  actorId: string
  projectId: string
  caseIds: string[]
}): Promise<Record<string, Record<string, string | boolean | string[]>>> {
  await assertPermission(input.actorId, input.projectId, 'customFields', 'view')
  return loadFieldValuesForCases(input.projectId, input.caseIds)
}

/**
 * The stored custom-field values of some of a project's cases, by case id then field id, decoded as the case API
 * returns them (numbers as plain decimals, Multi-Select as a list). No permission check: callers check first
 * (`getFieldValuesForCases`; the cases CSV export, WI-146, once per export).
 */
export async function loadFieldValuesForCases(
  projectId: string,
  caseIds: string[],
): Promise<Record<string, Record<string, string | boolean | string[]>>> {
  const input = { projectId, caseIds }
  if (input.caseIds.length === 0) return {}

  const rows = await db
    .select({
      caseId: caseCustomFieldValues.caseId,
      fieldId: caseCustomFieldValues.fieldId,
      type: customFieldDefinitions.type,
      valueText: caseCustomFieldValues.valueText,
      valueNumber: caseCustomFieldValues.valueNumber,
      valueBoolean: caseCustomFieldValues.valueBoolean,
      valueJson: caseCustomFieldValues.valueJson,
    })
    .from(caseCustomFieldValues)
    .innerJoin(testCases, eq(testCases.id, caseCustomFieldValues.caseId))
    .innerJoin(
      customFieldDefinitions,
      eq(customFieldDefinitions.id, caseCustomFieldValues.fieldId),
    )
    .where(
      and(
        eq(testCases.projectId, input.projectId),
        inArray(caseCustomFieldValues.caseId, input.caseIds),
      ),
    )

  const byCaseId: Record<string, Record<string, string | boolean | string[]>> = {}
  for (const caseId of input.caseIds) byCaseId[caseId] = {}
  for (const row of rows) {
    byCaseId[row.caseId][row.fieldId] = decodeStoredValue(row)
  }
  return byCaseId
}

export async function setFieldValuesForCase(input: {
  actorId: string
  projectId: string
  caseId: string
  values: CustomFieldValueMap
}): Promise<Record<string, string | boolean | string[]>> {
  const context = await loadCaseContext(input.caseId)
  if (context.projectId !== input.projectId) {
    throw new CustomFieldServiceError('Test case not found.', 'CASE_NOT_FOUND')
  }
  await assertActorInOrg(input.actorId, context.orgId)
  await assertPermission(input.actorId, input.projectId, 'testCases', 'edit')
  const rows = await prepareFieldValueRowsForProject(
    input.projectId,
    input.caseId,
    input.values,
  )
  await db.transaction(async (tx) => {
    await tx.delete(caseCustomFieldValues).where(eq(caseCustomFieldValues.caseId, input.caseId))
    if (rows.length > 0) await tx.insert(caseCustomFieldValues).values(rows)
    await recordAudit(
      {
        orgId: context.orgId,
        projectId: input.projectId,
        entityType: 'test_case',
        entityId: input.caseId,
        action: 'case.custom_fields_updated',
        actorId: input.actorId,
        newValue: { fieldIds: rows.map((row) => row.fieldId) },
      },
      tx,
    )
  })
  return getFieldValuesForCase(input)
}

/**
 * BUG-558: WI-167 and WI-202's org-wide rule applies to imports too (Riley, 2026-11-16: an import counts as setting it).
 * Refused, before anything is written, when the import would leave a field required on every active project (a new
 * required field whose project is the org's only active one, or a required organisation field put on the last active
 * project it wasn't on) and the actor may not set the org-wide settings. Same reading as the admin writes: active
 * projects only, `orgWideFieldSettingsRefusal`, its message. Reads nothing unless the field would end up required, and
 * asks the permission only when the change would be refused (D4).
 */
async function assertImportKeepsOrgWideRule(
  input: { actorId: string; orgId: string; projectId: string; required?: boolean },
  orgField: CustomFieldDefinition | undefined,
): Promise<void> {
  const required = orgField ? orgField.required : (input.required ?? false)
  if (!required) return
  const active = await loadActiveOrgProjectIds(input.orgId)
  let before: OrgWideFieldSettings | null = null
  let after: OrgWideFieldSettings
  if (orgField) {
    const assigned = (await loadAssignmentMap([orgField.id])).get(orgField.id) ?? []
    const settings = { inNewProjects: orgField.inNewProjects, required: orgField.required }
    before = { ...settings, coversEveryProject: coversEveryOrgProject(assigned, active) }
    after = { ...settings, coversEveryProject: coversEveryOrgProject([...assigned, input.projectId], active) }
  } else {
    // WI-167: an import never sets Add automatically in new projects.
    after = { inNewProjects: false, required, coversEveryProject: coversEveryOrgProject([input.projectId], active) }
  }
  const refusal = orgWideFieldSettingsRefusal(before, after)
  if (refusal === null || (await canSetOrgWideFieldSettings(input.actorId))) return
  throw new CustomFieldServiceError(refusal, 'INSUFFICIENT_PERMISSIONS')
}

/**
 * Import-only upsert (CSV and Testiny). It deliberately authorizes against the
 * enclosing project's contributor role instead of the global-admin catalog
 * boundary; public definition CRUD routes remain global-admin-only.
 * A field already on the project is reused (`created: false`). Otherwise the
 * org's oldest enabled field of the same name and type is assigned to the
 * project (`assigned: true`, BUG-336), and only failing that is a new one
 * created (`created: true`). Option lists are the callers' to extend. A field that would end up required on every
 * active project is refused for an actor without Manage custom fields for all projects (BUG-558,
 * `assertImportKeepsOrgWideRule`).
 */
export async function ensureFieldExists(
  input: CreateFieldDefinitionInput & {
    orgId: string
    projectId: string
  },
): Promise<AdminCustomFieldSummary & { created: boolean; assigned: boolean }> {
  const [project] = await db
    .select({ orgId: projects.orgId })
    .from(projects)
    .where(eq(projects.id, input.projectId))
    .limit(1)
  if (!project) {
    throw new CustomFieldServiceError('Project not found.', 'PROJECT_NOT_FOUND')
  }
  await assertActorInOrg(input.actorId, input.orgId)
  await assertPermission(input.actorId, input.projectId, 'testCases', 'edit')
  if (project.orgId !== input.orgId) {
    throw new CustomFieldServiceError(
      'Insufficient permissions for this organisation.',
      'INSUFFICIENT_PERMISSIONS',
    )
  }
  // WI-149: the one rule for which field a staged definition lands on, shared with `previewImportFields`.
  const plan = await planImportField({
    orgId: input.orgId,
    projectId: input.projectId,
    name: input.name,
    type: input.type,
    asDropdown: input.asDropdown,
  })
  if (plan.outcome === 'type_mismatch') {
    throw new CustomFieldServiceError(
      `Custom field "${input.name}" already exists with a different type.`,
      'TYPE_MISMATCH',
    )
  }
  if (plan.outcome === 'on_project') {
    const existingAssigned = plan.field
    const assignments = await loadAssignmentMap([existingAssigned.id])
    return {
      ...toSummary(
        existingAssigned,
        assignments.get(existingAssigned.id) ?? [],
        await loadOrgProjectIds(input.orgId),
      ),
      // Reused: an import rollback must never touch it (WI-03).
      created: false,
      assigned: false,
    }
  }

  const orgField = plan.outcome === 'org_field' ? plan.field : undefined
  await assertImportKeepsOrgWideRule(input, orgField)

  await assertNoActiveNameCollision({
    name: input.name,
    projectIds: [input.projectId],
  })

  const type = DB_TYPE_BY_FRONTEND[input.type]
  if (orgField) {
    try {
      await db.transaction(async (tx) => {
        await tx.insert(customFieldProjectAssignments).values({
          id: createId(),
          fieldId: orgField.id,
          projectId: input.projectId,
          active: true,
        })
        await recordAudit(
          {
            orgId: input.orgId,
            projectId: input.projectId,
            entityType: 'custom_field_definition',
            entityId: orgField.id,
            action: 'custom_field.assigned',
            actorId: input.actorId,
            newValue: { projectIds: [input.projectId], source: 'import' },
          },
          tx,
        )
      })
    } catch (err) {
      if (isDuplicateKeyError(err)) {
        throw new CustomFieldServiceError(
          `Custom field "${input.name}" was assigned concurrently. Retry the import.`,
          'DUPLICATE_FIELD_NAME',
        )
      }
      throw err
    }
    const assignments = await loadAssignmentMap([orgField.id])
    return {
      ...toSummary(orgField, assignments.get(orgField.id) ?? [], await loadOrgProjectIds(input.orgId)),
      // Put on the project by this import: a rollback unassigns it and keeps the definition (WI-03).
      created: false,
      assigned: true,
    }
  }

  const optionColumns = normalizeDefinitionOptions({
    type,
    asDropdown: input.asDropdown,
    values: input.values,
  })
  const fieldId = createId()
  const row: NewCustomFieldDefinition = {
    id: fieldId,
    orgId: input.orgId,
    name: input.name,
    type,
    required: input.required ?? false,
    enabled: input.enabled ?? true,
    // WI-167: an import never sets Add automatically in new projects, whatever its input says.
    inNewProjects: false,
    ...optionColumns,
  }
  try {
    await db.transaction(async (tx) => {
      await tx.insert(customFieldDefinitions).values(row)
      await tx.insert(customFieldProjectAssignments).values({
        id: createId(),
        fieldId,
        projectId: input.projectId,
        active: true,
      })
      await recordAudit(
        {
          orgId: input.orgId,
          projectId: input.projectId,
          entityType: 'custom_field_definition',
          entityId: fieldId,
          action: 'custom_field.created',
          actorId: input.actorId,
          newValue: {
            name: input.name,
            type,
            projectIds: [input.projectId],
            source: 'csv_import',
          },
        },
        tx,
      )
    })
  } catch (err) {
    if (isDuplicateKeyError(err)) {
      throw new CustomFieldServiceError(
        `Custom field "${input.name}" was created concurrently. Retry the import.`,
        'DUPLICATE_FIELD_NAME',
      )
    }
    throw err
  }
  return {
    ...toSummary(row as CustomFieldDefinition, [input.projectId], await loadOrgProjectIds(input.orgId)),
    created: true,
    assigned: false,
  }
}

/**
 * WI-149: which field a staged import definition ("Create new custom field…") lands on, without writing anything.
 * One rule for `ensureFieldExists` (which then writes) and `previewImportFields` (which only reports):
 * - `on_project`: a field already on the project has the name (`namesMatch`) and the same type;
 * - `type_mismatch`: one has the name but another type (the import refuses it);
 * - `org_field`: the org's oldest enabled field of the same name and type (`findOrgFieldToReuse`, BUG-336 D1);
 * - `create`: none, a new definition.
 */
export type ImportFieldPlan =
  | { outcome: 'on_project' | 'type_mismatch' | 'org_field'; field: CustomFieldDefinition }
  | { outcome: 'create' }

export async function planImportField(input: {
  orgId: string
  projectId: string
  name: string
  type: FrontendCustomFieldType
  asDropdown?: boolean
  /** The project's assigned fields, when the caller already has them (one load for many definitions). */
  assignedFields?: AssignedFieldRow[]
}): Promise<ImportFieldPlan> {
  const assignedFields = input.assignedFields ?? (await loadAssignedFields(input.projectId))
  const type = DB_TYPE_BY_FRONTEND[input.type]
  const onProject = assignedFields.find((field) => namesMatch(field.name, input.name))
  if (onProject) return { outcome: onProject.type === type ? 'on_project' : 'type_mismatch', field: onProject }
  const orgField = await findOrgFieldToReuse({
    orgId: input.orgId,
    name: input.name,
    type,
    asDropdown: type === 'text' && input.asDropdown === true,
  })
  return orgField ? { outcome: 'org_field', field: orgField } : { outcome: 'create' }
}

/** WI-149: one staged definition's answer from `previewImportFields`. */
export interface ImportFieldMatch {
  mappingKey: string
  outcome: ImportFieldPlan['outcome']
  fieldId?: string
  name?: string
  type?: FrontendCustomFieldType
  asDropdown?: boolean
  options?: string[]
  required?: boolean
  /** How many other projects the field is assigned to; never their names or ids (an Editor may not see them). */
  otherProjectCount?: number
}

/**
 * WI-149: before a CSV import, which existing field each staged definition will use, with that field's options,
 * Required and its count of other projects, so the dialog can say so first. The same access as opening an import
 * session (`testCases` create on the project) and an actor of the project's org. Writes nothing (no audit row).
 */
export async function previewImportFields(input: {
  actorId: string
  projectId: string
  fields: Array<{ mappingKey: string; name: string; type: FrontendCustomFieldType; asDropdown?: boolean }>
}): Promise<ImportFieldMatch[]> {
  const [project] = await db
    .select({ orgId: projects.orgId })
    .from(projects)
    .where(eq(projects.id, input.projectId))
    .limit(1)
  if (!project) {
    throw new CustomFieldServiceError('Project not found.', 'PROJECT_NOT_FOUND')
  }
  await assertPermission(input.actorId, input.projectId, 'testCases', 'create')
  await assertActorInOrg(input.actorId, project.orgId)
  const assignedFields = await loadAssignedFields(input.projectId)
  const plans = []
  for (const field of input.fields) {
    plans.push({
      mappingKey: field.mappingKey,
      plan: await planImportField({
        orgId: project.orgId,
        projectId: input.projectId,
        name: field.name,
        type: field.type,
        asDropdown: field.asDropdown,
        assignedFields,
      }),
    })
  }
  const matchedIds = Array.from(new Set(plans.flatMap(({ plan }) => (plan.outcome === 'create' ? [] : [plan.field.id]))))
  const assignments = matchedIds.length > 0 ? await loadAssignmentMap(matchedIds) : new Map<string, string[]>()
  return plans.map(({ mappingKey, plan }) => {
    if (plan.outcome === 'create') return { mappingKey, outcome: plan.outcome }
    const field = plan.field
    return {
      mappingKey,
      outcome: plan.outcome,
      fieldId: field.id,
      name: field.name,
      type: FRONTEND_TYPE_BY_DB[field.type as CustomFieldType],
      asDropdown: field.asDropdown,
      options: field.optionsJson ?? [],
      required: field.required,
      otherProjectCount: (assignments.get(field.id) ?? []).filter((id) => id !== input.projectId).length,
    }
  })
}

/** WI-146: an org field whose name equals one of a CSV's headers. Never which projects it is on. */
export interface ImportOrgFieldByName {
  fieldId: string
  name: string
  type: FrontendCustomFieldType
  asDropdown: boolean
  options: string[]
}

/** The most header names one request may look up. */
export const IMPORT_ORG_FIELD_NAMES_MAX = 500

/**
 * WI-146: the organisation's enabled fields named like a CSV's headers (`namesMatch`: trimmed, any case), so the import
 * dialog can map a column named after an org field to "Create custom field" with that field's type, which the import
 * then reuses (`planImportField`). For every importer, not only org admins (`GET /api/custom-fields` is admin-only):
 * the same access as `previewImportFields`. One field per name, the oldest, as `findOrgFieldToReuse` picks. Fields of
 * other organisations never come back, and nothing says which projects a field is on. Writes nothing.
 */
export async function findImportOrgFieldsByName(input: {
  actorId: string
  projectId: string
  names: string[]
}): Promise<ImportOrgFieldByName[]> {
  const [project] = await db
    .select({ orgId: projects.orgId })
    .from(projects)
    .where(eq(projects.id, input.projectId))
    .limit(1)
  if (!project) {
    throw new CustomFieldServiceError('Project not found.', 'PROJECT_NOT_FOUND')
  }
  await assertPermission(input.actorId, input.projectId, 'testCases', 'create')
  await assertActorInOrg(input.actorId, project.orgId)
  const keys = Array.from(new Set(input.names.map((name) => name.trim().toLowerCase()).filter(Boolean))).slice(
    0,
    IMPORT_ORG_FIELD_NAMES_MAX,
  )
  if (keys.length === 0) return []
  const rows = await db
    .select()
    .from(customFieldDefinitions)
    .where(
      and(
        eq(customFieldDefinitions.orgId, project.orgId),
        eq(customFieldDefinitions.enabled, true),
        inArray(sql`LOWER(TRIM(${customFieldDefinitions.name}))`, keys),
      ),
    )
    .orderBy(asc(customFieldDefinitions.createdAt), asc(customFieldDefinitions.id))
  const byKey = new Map<string, CustomFieldDefinition>()
  for (const row of rows) {
    const key = keys.find((candidate) => namesMatch(row.name, candidate))
    if (key && !byKey.has(key)) byKey.set(key, row)
  }
  return Array.from(byKey.values()).map((field) => ({
    fieldId: field.id,
    name: field.name,
    type: FRONTEND_TYPE_BY_DB[field.type as CustomFieldType],
    asDropdown: field.asDropdown,
    options: field.optionsJson ?? [],
  }))
}

/**
 * The org's oldest enabled field an import can reuse (BUG-336, D1): the same
 * name as `namesMatch` compares and the same type; for text, dropdown or not
 * must match too, so the callers' option step can extend its list.
 */
async function findOrgFieldToReuse(input: {
  orgId: string
  name: string
  type: CustomFieldDefinition['type']
  asDropdown: boolean
}): Promise<CustomFieldDefinition | undefined> {
  const rows = await db
    .select()
    .from(customFieldDefinitions)
    .where(
      and(
        eq(customFieldDefinitions.orgId, input.orgId),
        eq(customFieldDefinitions.enabled, true),
        eq(customFieldDefinitions.type, input.type),
        sql`LOWER(TRIM(${customFieldDefinitions.name})) = ${input.name.trim().toLowerCase()}`,
      ),
    )
    .orderBy(asc(customFieldDefinitions.createdAt), asc(customFieldDefinitions.id))
  return rows.find(
    (row) => namesMatch(row.name, input.name) && (input.type !== 'text' || row.asDropdown === input.asDropdown),
  )
}

/**
 * Import rollback (WI-03): take a custom field this import created off the
 * project, and delete its definition when nothing else uses it: no other
 * project is assigned to it and no case outside the rolled-back ones holds a
 * value for it. Recycled cases keep their value rows (soft delete), so those
 * are excluded from the check. Runs as the import's actor with the permission
 * the import used, not the global-admin `deleteFieldDefinition`.
 */
export async function removeImportCreatedField(input: {
  actorId: string
  projectId: string
  fieldId: string
  excludeCaseIds: string[]
}): Promise<{ unassigned: boolean; deleted: boolean }> {
  await assertPermission(input.actorId, input.projectId, 'testCases', 'create')
  const [definition] = await db
    .select({ id: customFieldDefinitions.id, orgId: customFieldDefinitions.orgId, name: customFieldDefinitions.name, type: customFieldDefinitions.type })
    .from(customFieldDefinitions)
    .where(eq(customFieldDefinitions.id, input.fieldId))
    .limit(1)
  if (!definition) return { unassigned: false, deleted: false }

  const removed = await db
    .delete(customFieldProjectAssignments)
    .where(
      and(
        eq(customFieldProjectAssignments.fieldId, input.fieldId),
        eq(customFieldProjectAssignments.projectId, input.projectId),
      ),
    )
  const unassigned = affectedRowCount(removed) > 0

  const [otherProjects] = await db
    .select({ n: sql<number>`COUNT(*)` })
    .from(customFieldProjectAssignments)
    .where(
      and(
        eq(customFieldProjectAssignments.fieldId, input.fieldId),
        ne(customFieldProjectAssignments.projectId, input.projectId),
      ),
    )
  let inUse = Number(otherProjects?.n ?? 0) > 0
  if (!inUse) {
    // Values outside the rolled-back cases = all values minus theirs (chunked, no huge NOT IN).
    const [all] = await db
      .select({ n: sql<number>`COUNT(*)` })
      .from(caseCustomFieldValues)
      .where(eq(caseCustomFieldValues.fieldId, input.fieldId))
    let excluded = 0
    await forEachChunk(input.excludeCaseIds, async (part) => {
      const [row] = await db
        .select({ n: sql<number>`COUNT(*)` })
        .from(caseCustomFieldValues)
        .where(and(eq(caseCustomFieldValues.fieldId, input.fieldId), inArray(caseCustomFieldValues.caseId, part)))
      excluded += Number(row?.n ?? 0)
    })
    inUse = Number(all?.n ?? 0) - excluded > 0
  }

  if (!inUse) {
    await db.transaction(async (tx) => {
      // Value rows cascade with the definition.
      await tx.delete(customFieldDefinitions).where(eq(customFieldDefinitions.id, input.fieldId))
      await recordAudit(
        {
          orgId: definition.orgId,
          projectId: input.projectId,
          entityType: 'custom_field_definition',
          entityId: input.fieldId,
          action: 'custom_field.deleted',
          actorId: input.actorId,
          oldValue: { name: definition.name, type: definition.type },
          newValue: { source: 'import_rollback' },
        },
        tx,
      )
    })
  }
  return { unassigned, deleted: !inUse }
}

function affectedRowCount(result: unknown): number {
  const header = Array.isArray(result) ? result[0] : result
  return Number((header as { affectedRows?: number } | undefined)?.affectedRows ?? 0)
}

/**
 * Union extra options onto an existing dropdown-text or multi-select field.
 * CSV import calls this only after the user authorises the missing values
 * (BUG-99). It never removes options and never changes type. Number, boolean,
 * date, duration, URL, and plain text have no option list and are rejected.
 */
export async function appendImportFieldOptions(input: {
  actorId: string
  projectId: string
  additions: Array<{ fieldId: string; values: string[] }>
}): Promise<void> {
  const additions = input.additions.filter((addition) => addition.values.length > 0)
  if (additions.length === 0) return

  const [project] = await db
    .select({ orgId: projects.orgId })
    .from(projects)
    .where(eq(projects.id, input.projectId))
    .limit(1)
  if (!project) {
    throw new CustomFieldServiceError('Project not found.', 'PROJECT_NOT_FOUND')
  }
  await assertActorInOrg(input.actorId, project.orgId)
  await assertPermission(input.actorId, input.projectId, 'testCases', 'edit')

  for (const addition of additions) {
    const [field] = await db
      .select()
      .from(customFieldDefinitions)
      .where(
        and(
          eq(customFieldDefinitions.id, addition.fieldId),
          eq(customFieldDefinitions.orgId, project.orgId),
        ),
      )
      .limit(1)
    if (!field) {
      throw new CustomFieldServiceError(
        'A custom field named in the option confirmation was not found.',
        'INVALID_INPUT',
      )
    }
    const supportsOptions =
      field.type === 'multi_select' || (field.type === 'text' && field.asDropdown)
    if (!supportsOptions) {
      throw new CustomFieldServiceError(
        `Custom field "${field.name}" does not use a fixed option list.`,
        'INVALID_INPUT',
      )
    }
    const [assignment] = await db
      .select({ id: customFieldProjectAssignments.id })
      .from(customFieldProjectAssignments)
      .where(
        and(
          eq(customFieldProjectAssignments.fieldId, field.id),
          eq(customFieldProjectAssignments.projectId, input.projectId),
        ),
      )
      .limit(1)
    if (!assignment) {
      throw new CustomFieldServiceError(
        `Custom field "${field.name}" is not assigned to this project.`,
        'FIELD_NOT_ASSIGNED',
      )
    }
    const incoming = addition.values.map((value) => value.trim()).filter(Boolean)
    const merged = Array.from(new Set([...(field.optionsJson ?? []), ...incoming]))
    if (merged.length === (field.optionsJson ?? []).length) continue
    const added = merged.filter((value) => !(field.optionsJson ?? []).includes(value))
    await db.transaction(async (tx) => {
      await tx
        .update(customFieldDefinitions)
        .set({ optionsJson: merged })
        .where(eq(customFieldDefinitions.id, field.id))
      await recordAudit(
        {
          orgId: project.orgId,
          projectId: input.projectId,
          entityType: 'custom_field_definition',
          entityId: field.id,
          action: 'custom_field.updated',
          actorId: input.actorId,
          newValue: { source: 'csv_import', addedOptions: added },
        },
        tx,
      )
    })
  }
}

/**
 * Lifecycle helper used inside project-create/clone transactions. It is not an
 * authorization boundary; callers must authorize the enclosing lifecycle.
 */
export async function assignFieldsToNewProject(
  executor: DbOrTx,
  input: {
    orgId: string
    projectId: string
    includeFieldIds?: string[]
  },
): Promise<void> {
  const automatic = await executor
    .select({
      id: customFieldDefinitions.id,
      enabled: customFieldDefinitions.enabled,
      name: customFieldDefinitions.name,
    })
    .from(customFieldDefinitions)
    .where(
      and(
        eq(customFieldDefinitions.orgId, input.orgId),
        eq(customFieldDefinitions.inNewProjects, true),
      ),
    )
  const byId = new Map(automatic.map((field) => [field.id, field.enabled]))
  const nameById = new Map(automatic.map((field) => [field.id, field.name]))
  for (const fieldId of input.includeFieldIds ?? []) {
    if (!byId.has(fieldId)) byId.set(fieldId, true)
  }
  const fieldIds = Array.from(byId.keys())
  if (fieldIds.length === 0) return
  const seenActiveNames = new Set<string>()
  await executor
    .insert(customFieldProjectAssignments)
    .values(
      fieldIds.map((fieldId) => {
        const nameKey = (nameById.get(fieldId) ?? '').trim().toLowerCase()
        let active = byId.get(fieldId) ?? false
        if (active && nameKey) {
          if (seenActiveNames.has(nameKey)) active = false
          else seenActiveNames.add(nameKey)
        }
        return {
          id: createId(),
          fieldId,
          projectId: input.projectId,
          active,
        }
      }),
    )
    .onDuplicateKeyUpdate({ set: { projectId: input.projectId } })
}

