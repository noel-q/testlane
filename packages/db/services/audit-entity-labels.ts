/**
 * audit-entity-labels.ts — BUG-576: name the entity an audit row is about.
 *
 * Many writers record no ref or name in the row's payload (an attachment on a run case, a folder rename, a
 * revoked API key), so the Audit Trail showed "this item". After `selectAuditRows` has fetched a page, this
 * module looks each row's entity up by primary key, one `IN` query per entity type on the page (in chunks),
 * and attaches `entityLabel: { ref, title? }`: the entity's current ref and title, or name.
 *
 * Tenancy: a label applies only when the entity belongs to the row's own project (project-level types) or the
 * row's own organisation (org-level types), compared per row. A row with no project gets no project-level
 * label, one with no organisation no org-level label. A forged or moved-out id, another organisation's entity
 * or a purged one leaves `entityLabel` null, and the client falls back as before.
 *
 * Never joined into the sorted query (BUG-215): it reads by id after the page is chosen.
 */

import { eq, inArray } from 'drizzle-orm'
import {
  apiKeys,
  customFieldDefinitions,
  emailMessages,
  emailTemplateOverrides,
  folders,
  milestoneReports,
  organisations,
  runCaseStepSnapshots,
  scheduledRuns,
  testCases,
  testPlans,
  testRunCases,
  testRuns,
} from '../schema'
import { db } from '../src/index'
import { EMAIL_TEMPLATE_LABELS } from '../src/mail/template-labels'

export interface AuditEntityLabel {
  ref: string
  title?: string
}

/** What the lookup reads from a row. `orgId` is the row's organisation (`auditRowOrgScope`). */
export interface AuditLabelTarget {
  entityType: string
  entityId: string
  projectId: string | null
  orgId: string | null
  oldValue: unknown
  newValue: unknown
}

/**
 * The organisation an org-level label is checked against: `audit_log.org_id`, else the project's. When the row
 * names both and they disagree, none (no writer does that; the label is withheld rather than guessed).
 */
export function auditRowOrgScope(rowOrgId: string | null, projectOrgId: string | null): string | null {
  if (rowOrgId && projectOrgId && rowOrgId !== projectOrgId) return null
  return rowOrgId ?? projectOrgId ?? null
}

/** One entity found by id: the project or organisation it belongs to, and its label. */
export interface FoundEntity {
  scopeId: string
  label: AuditEntityLabel
}

export interface AuditEntityLabelSource {
  /** `project`: the entity's project must be the row's project; `org`: its organisation the row's organisation. */
  scope: 'project' | 'org'
  /** One query for these ids (a chunk of the page's), keyed by entity id. */
  lookup: (ids: string[]) => Promise<Map<string, FoundEntity>>
  /** A label from the row itself when the entity is gone (the reset template override). */
  fromRow?: (row: AuditLabelTarget) => AuditEntityLabel | null
}

/** Ids per lookup query; the export reads up to 10,001 rows. */
export const AUDIT_LABEL_CHUNK = 1000

const EMAIL_SUBJECT_MAX = 120

function cut(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

function withTitle(ref: string, title: string | null | undefined): AuditEntityLabel {
  return title ? { ref, title } : { ref }
}

function templateLabel(key: unknown): AuditEntityLabel | null {
  if (typeof key !== 'string') return null
  const name = (EMAIL_TEMPLATE_LABELS as Record<string, string>)[key]
  return name ? { ref: name } : null
}

function pickTemplateKey(value: unknown): unknown {
  return value && typeof value === 'object' ? (value as Record<string, unknown>).templateKey : undefined
}

function toMap<T extends { id: string }>(rows: T[], found: (row: T) => FoundEntity | null): Map<string, FoundEntity> {
  const map = new Map<string, FoundEntity>()
  for (const row of rows) {
    const entity = found(row)
    if (entity) map.set(row.id, entity)
  }
  return map
}

async function organisationLookup(ids: string[]): Promise<Map<string, FoundEntity>> {
  const rows = await db.select({ id: organisations.id, name: organisations.name }).from(organisations).where(inArray(organisations.id, ids))
  return toMap(rows, (row) => ({ scopeId: row.id, label: { ref: row.name } }))
}

/**
 * The label source for each entity type. `user`, `project` and `project_member` are labelled by the pages
 * (`audit-client.ts`); any type not here gets null.
 */
export const AUDIT_ENTITY_LABEL_SOURCES: Record<string, AuditEntityLabelSource> = {
  test_case: {
    scope: 'project',
    async lookup(ids) {
      const rows = await db
        .select({ id: testCases.id, projectId: testCases.projectId, ref: testCases.caseRef, title: testCases.title })
        .from(testCases)
        .where(inArray(testCases.id, ids))
      return toMap(rows, (row) => ({ scopeId: row.projectId, label: withTitle(row.ref, row.title) }))
    },
  },
  test_run: {
    scope: 'project',
    async lookup(ids) {
      const rows = await db
        .select({ id: testRuns.id, projectId: testRuns.projectId, ref: testRuns.runRef, title: testRuns.title })
        .from(testRuns)
        .where(inArray(testRuns.id, ids))
      return toMap(rows, (row) => ({ scopeId: row.projectId, label: withTitle(row.ref, row.title) }))
    },
  },
  test_plan: {
    scope: 'project',
    async lookup(ids) {
      const rows = await db
        .select({ id: testPlans.id, projectId: testPlans.projectId, ref: testPlans.planRef, title: testPlans.title })
        .from(testPlans)
        .where(inArray(testPlans.id, ids))
      return toMap(rows, (row) => ({ scopeId: row.projectId, label: withTitle(row.ref, row.title) }))
    },
  },
  test_run_case: {
    scope: 'project',
    async lookup(ids) {
      const rows = await db
        .select({
          id: testRunCases.id,
          projectId: testRuns.projectId,
          caseRef: testRunCases.snapshotCaseRef,
          caseTitle: testRunCases.snapshotTitle,
          runRef: testRuns.runRef,
        })
        .from(testRunCases)
        .innerJoin(testRuns, eq(testRuns.id, testRunCases.testRunId))
        .where(inArray(testRunCases.id, ids))
      return toMap(rows, (row) => ({
        scopeId: row.projectId,
        label: { ref: row.caseRef, title: `${row.runRef} · ${row.caseTitle}` },
      }))
    },
  },
  // The row's entity id is the step snapshot's (ExecutionService.updateStepResult, AttachmentService), not
  // run_step_results.id. `position` is 1-based, as the run screen numbers steps.
  run_step_result: {
    scope: 'project',
    async lookup(ids) {
      const rows = await db
        .select({
          id: runCaseStepSnapshots.id,
          position: runCaseStepSnapshots.position,
          projectId: testRuns.projectId,
          caseRef: testRunCases.snapshotCaseRef,
          caseTitle: testRunCases.snapshotTitle,
          runRef: testRuns.runRef,
        })
        .from(runCaseStepSnapshots)
        .innerJoin(testRunCases, eq(testRunCases.id, runCaseStepSnapshots.testRunCaseId))
        .innerJoin(testRuns, eq(testRuns.id, testRunCases.testRunId))
        .where(inArray(runCaseStepSnapshots.id, ids))
      return toMap(rows, (row) => ({
        scopeId: row.projectId,
        label: { ref: row.caseRef, title: `${row.runRef} · step ${row.position} · ${row.caseTitle}` },
      }))
    },
  },
  folder: {
    scope: 'project',
    async lookup(ids) {
      const rows = await db.select({ id: folders.id, projectId: folders.projectId, name: folders.name }).from(folders).where(inArray(folders.id, ids))
      return toMap(rows, (row) => ({ scopeId: row.projectId, label: { ref: row.name } }))
    },
  },
  // PRJA-4345: a generated milestone report, by its milestone and format, titled with its file name.
  milestone_report: {
    scope: 'project',
    async lookup(ids) {
      const rows = await db
        .select({
          id: milestoneReports.id,
          projectId: milestoneReports.projectId,
          ref: milestoneReports.milestoneRef,
          format: milestoneReports.format,
          fileName: milestoneReports.fileName,
        })
        .from(milestoneReports)
        .where(inArray(milestoneReports.id, ids))
      return toMap(rows, (row) => ({
        scopeId: row.projectId,
        label: withTitle(`${row.ref} ${row.format.toUpperCase()} report`, row.fileName),
      }))
    },
  },
  scheduled_run: {
    scope: 'project',
    async lookup(ids) {
      const rows = await db
        .select({ id: scheduledRuns.id, projectId: scheduledRuns.projectId, name: scheduledRuns.name })
        .from(scheduledRuns)
        .where(inArray(scheduledRuns.id, ids))
      return toMap(rows, (row) => ({ scopeId: row.projectId, label: { ref: row.name } }))
    },
  },
  api_key: {
    scope: 'org',
    async lookup(ids) {
      const rows = await db.select({ id: apiKeys.id, orgId: apiKeys.orgId, name: apiKeys.name }).from(apiKeys).where(inArray(apiKeys.id, ids))
      return toMap(rows, (row) => ({ scopeId: row.orgId, label: { ref: row.name } }))
    },
  },
  custom_field_definition: {
    scope: 'org',
    async lookup(ids) {
      const rows = await db
        .select({ id: customFieldDefinitions.id, orgId: customFieldDefinitions.orgId, name: customFieldDefinitions.name })
        .from(customFieldDefinitions)
        .where(inArray(customFieldDefinitions.id, ids))
      return toMap(rows, (row) => ({ scopeId: row.orgId, label: { ref: row.name } }))
    },
  },
  email_message: {
    scope: 'org',
    async lookup(ids) {
      const rows = await db
        .select({ id: emailMessages.id, orgId: emailMessages.orgId, subject: emailMessages.subject })
        .from(emailMessages)
        .where(inArray(emailMessages.id, ids))
      // A message with no organisation can't match a row's organisation, so it's left out.
      return toMap(rows, (row) => (row.orgId ? { scopeId: row.orgId, label: { ref: cut(row.subject, EMAIL_SUBJECT_MAX) } } : null))
    },
  },
  // A reset deletes the override (EmailTemplateOverridesService), so a gone one is named from the row's own key.
  email_template_override: {
    scope: 'org',
    async lookup(ids) {
      const rows = await db
        .select({ id: emailTemplateOverrides.id, orgId: emailTemplateOverrides.orgId, templateKey: emailTemplateOverrides.templateKey })
        .from(emailTemplateOverrides)
        .where(inArray(emailTemplateOverrides.id, ids))
      return toMap(rows, (row) => {
        const label = templateLabel(row.templateKey)
        return label ? { scopeId: row.orgId, label } : null
      })
    },
    fromRow: (row) => templateLabel(pickTemplateKey(row.newValue)) ?? templateLabel(pickTemplateKey(row.oldValue)),
  },
  // Both writers use the organisation's id as the entity id (OrganisationService, AutomationSettingsService).
  organisation: { scope: 'org', lookup: organisationLookup },
  automation_settings: { scope: 'org', lookup: organisationLookup },
}

/**
 * Sets `entityLabel` on every row: one lookup query per entity type on the page (per chunk of `chunk` ids),
 * then a per-row scope check. Rows are changed in place and returned.
 */
export async function attachEntityLabels<T extends AuditLabelTarget>(
  rows: T[],
  chunk: number = AUDIT_LABEL_CHUNK,
): Promise<Array<T & { entityLabel: AuditEntityLabel | null }>> {
  const idsByType = new Map<string, Set<string>>()
  for (const row of rows) {
    if (!Object.hasOwn(AUDIT_ENTITY_LABEL_SOURCES, row.entityType)) continue
    let ids = idsByType.get(row.entityType)
    if (!ids) idsByType.set(row.entityType, (ids = new Set()))
    ids.add(row.entityId)
  }

  const foundByType = new Map<string, Map<string, FoundEntity>>()
  for (const [type, idSet] of idsByType) {
    const source = AUDIT_ENTITY_LABEL_SOURCES[type]
    const ids = [...idSet]
    const found = new Map<string, FoundEntity>()
    for (let i = 0; i < ids.length; i += chunk) {
      for (const [id, entity] of await source.lookup(ids.slice(i, i + chunk))) found.set(id, entity)
    }
    foundByType.set(type, found)
  }

  const labelled = rows as Array<T & { entityLabel: AuditEntityLabel | null }>
  for (const row of labelled) {
    row.entityLabel = labelFor(row, foundByType.get(row.entityType))
  }
  return labelled
}

function labelFor(row: AuditLabelTarget, found: Map<string, FoundEntity> | undefined): AuditEntityLabel | null {
  if (!found || !Object.hasOwn(AUDIT_ENTITY_LABEL_SOURCES, row.entityType)) return null
  const source = AUDIT_ENTITY_LABEL_SOURCES[row.entityType]
  const rowScope = source.scope === 'project' ? row.projectId : row.orgId
  if (!rowScope) return null
  const entity = found.get(row.entityId)
  if (entity) return entity.scopeId === rowScope ? entity.label : null
  return source.fromRow ? source.fromRow(row) : null
}
