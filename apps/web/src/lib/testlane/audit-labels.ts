/**
 * audit-labels.ts — the Audit Trail's readable text (WI-219, PDF export alongside CSV).
 *
 * Pure: no runtime imports, so the export routes can print the same Action, Entity type and Entity text the
 * screen shows. Moved from `audit-client.ts`, which re-exports everything here, so the screen and the PDF can't
 * drift. A move, not a rewrite: behaviour is unchanged.
 */

/** JSON-serialised AuditLogRow from packages/db/services/AuditService.ts. */
export interface RealAuditEntry {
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
  createdAt: string
  /** The row's project key (WI-26); null for org-level rows. */
  projectKey?: string | null
  /** BUG-576: the server's name for the entity (its current ref and title), when it still exists in the row's scope. */
  entityLabel?: { ref: string; title?: string } | null
}

export const ENTITY_LABEL: Record<string, string> = {
  test_case: 'test case',
  test_plan: 'test plan',
  test_run: 'test run',
  test_run_case: 'run case',
  run_step_result: 'step result',
  folder: 'folder',
  project: 'project',
  user: 'user',
  defect: 'defect',
  requirement: 'requirement',
  project_member: 'member',
  milestone: 'milestone',
}

/** action suffix -> verb phrase */
export const ACTION_RENDER: Record<string, string> = {
  created: 'created',
  updated: 'updated',
  archived: 'archived',
  cases_set: 'updated the case list of',
  linked: 'linked',
  unlinked: 'unlinked',
  // BUG-210: readers see "closed"; the stored action stays run.sealed.
  sealed: 'closed',
  reopened: 'reopened',
  recycled: 'moved to the recycle bin',
  restored: 'restored',
  unarchived: 'unarchived',
  purged: 'permanently deleted',
  imported: 'imported',
  moved_in: 'moved',
  moved_out: 'moved',
  reordered: 'reordered',
  version_restored: 'restored a version of',
  bulk_assign: 'assigned',
  bulk_archive: 'archived',
  bulk_unarchive: 'unarchived',
  bulk_edit: 'edited',
  results_reset: 'reset all results for',
  email_changed: 'changed the email of',
  name_changed: 'renamed',
}

/** AUDIT-03: P/F/B/S status -> display label. */
export const RESULT_STATUS_RENDER: Record<string, string> = {
  not_run: 'Not Run',
  pass: 'Passed',
  fail: 'Failed',
  blocked: 'Blocked',
  skip: 'Skipped',
}

/** Ref keys checked, in priority order, across newValue then metadata (AUDIT-04). */
export const REF_KEYS = [
  'caseRef',
  'snapshotCaseRef',
  'planRef',
  'runRef',
  'defectRef',
  'requirementRef',
] as const

export function pickString(value: unknown, key: string): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const v = (value as Record<string, unknown>)[key]
  return typeof v === 'string' ? v : undefined
}

/**
 * AUDIT-04: several callers (TestRunService, ExecutionService, DefectService)
 * already stash a human-readable ref in `metadata` even when `newValue`
 * doesn't have one (e.g. a plain field patch) — previously never read, so
 * the row fell back to the opaque ULID tail even though a real ref existed.
 */
export interface AuditEntityLabel {
  ref: string
  title?: string
  href?: string
}

export interface AuditRenderOptions {
  projectKey?: string
  labelsByEntity?: Partial<Record<string, Record<string, AuditEntityLabel>>>
}

export function pickNumber(value: unknown, key: string): number | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const v = (value as Record<string, unknown>)[key]
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}

export function pickStringArray(value: unknown, key: string): string[] {
  if (typeof value !== 'object' || value === null) return []
  const v = (value as Record<string, unknown>)[key]
  return Array.isArray(v) ? v.filter((item): item is string => typeof item === 'string' && item.trim().length > 0) : []
}

/** The Entity cell when nothing names the row's entity. */
export const AUDIT_REF_FALLBACK = 'this item'

/**
 * The row's entity name, or null when nothing names it (the caller shows AUDIT_REF_FALLBACK, unlinked).
 * `linkable` is false for the metadata names BUG-576 added: they aren't the entity's ref, so a link built
 * from them would point nowhere.
 */
export function resolveRef(entry: RealAuditEntry, options?: AuditRenderOptions): { ref: string; linkable: boolean } | null {
  for (const key of REF_KEYS) {
    const v = pickString(entry.newValue, key)
    if (v) return { ref: v, linkable: true }
  }
  for (const key of REF_KEYS) {
    const v = pickString(entry.metadata, key)
    if (v) return { ref: v, linkable: true }
  }
  // BUG-576: the server's label, then the page's, then names the payload keeps.
  if (entry.entityLabel?.ref) return { ref: entry.entityLabel.ref, linkable: true }
  const label = options?.labelsByEntity?.[entry.entityType]?.[entry.entityId]
  if (label?.ref) return { ref: label.ref, linkable: true }
  const title = pickString(entry.newValue, 'title') ?? pickString(entry.newValue, 'name')
  if (title) return { ref: title, linkable: true }
  // Some writers keep the name in metadata only (api_key.revoked).
  const metaName = pickString(entry.metadata, 'name') ?? pickString(entry.metadata, 'title')
  if (metaName) return { ref: metaName, linkable: false }
  // Written on the import's id, not a case, so no server label names it.
  if (entry.action === 'import.testiny_started') {
    const project = pickString(entry.metadata, 'testinyProjectName')
    if (project) return { ref: project, linkable: false }
  }
  return null
}

function capitalize(text: string): string {
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : text
}

/** "Test case", "Member", "Step result": the Entity type column and the panel eyebrow. */
export function entityTypeLabel(entityType: string): string {
  return capitalize(ENTITY_LABEL[entityType] ?? entityType.replace(/_/g, ' '))
}

/**
 * The Action column's text, from the same ACTION_RENDER, project_member, role
 * and result branches the feed used, as plain text, plus " (import)" for a
 * write the Testiny importer made (WI-90).
 */
export function actionLabel(entry: RealAuditEntry): string {
  return baseActionLabel(entry) + importSuffix(entry)
}

/**
 * " (import)" when the row's metadata marks it as written with import-only fields (WI-90), " (bulk edit)" for a
 * case's own row from a bulk field edit (WI-136), else "".
 */
export function importSuffix(entry: RealAuditEntry): string {
  const metadata = entry.metadata
  const source = typeof metadata === 'object' && metadata !== null ? (metadata as Record<string, unknown>).source : undefined
  if (source === 'import') return ' (import)'
  if (source === 'bulk_edit' && entry.action === 'case.updated') return ' (bulk edit)'
  return ''
}

export function baseActionLabel(entry: RealAuditEntry): string {
  if (entry.action === 'case.bulk_edit') {
    // WI-136: the refs are a sample (capped), so the count comes from newValue.count.
    const count = pickNumber(entry.newValue, 'count') ?? (pickStringArray(entry.newValue, 'caseRefs').length || 1)
    return `Edited ${count.toLocaleString('en-US')} test case${count === 1 ? '' : 's'}`
  }
  if (entry.action === 'case.bulk_assign' || entry.action === 'case.bulk_archive' || entry.action === 'case.bulk_unarchive') {
    const refs = pickStringArray(entry.newValue, 'caseRefs')
    const ids = pickStringArray(entry.newValue, 'caseIds')
    const count = refs.length || ids.length || 1
    const verb = entry.action === 'case.bulk_assign' ? 'Assigned' : entry.action === 'case.bulk_archive' ? 'Archived' : 'Unarchived'
    return `${verb} ${count} test case${count === 1 ? '' : 's'}`
  }
  if (entry.entityType === 'project_member') {
    const userName = pickString(entry.metadata, 'userName') || pickString(entry.metadata, 'userEmail') || 'a user'
    const oldRole = pickString(entry.oldValue, 'roleName') ?? 'no role'
    const newRole = pickString(entry.newValue, 'roleName') ?? 'no role'
    if (entry.action === 'project_member.added') return `Added ${userName} as ${newRole}`
    if (entry.action === 'project_member.role_changed') return `Changed ${userName}'s role from ${oldRole} to ${newRole}`
    if (entry.action === 'project_member.removed') return `Removed ${userName} (${oldRole})`
    return entry.action
  }
  if (entry.action === 'role.updated' && Array.isArray((entry.metadata as Record<string, unknown> | null)?.granted)) {
    const granted = pickStringArray(entry.metadata, 'granted')
    const revoked = pickStringArray(entry.metadata, 'revoked')
    const parts = [granted.length ? `granted ${granted.join(', ')}` : null, revoked.length ? `revoked ${revoked.join(', ')}` : null].filter(Boolean)
    return `Updated role${parts.length ? `: ${parts.join('; ')}` : ''}`
  }
  const resultStatus = pickString(entry.newValue, 'status')
  if ((entry.action === 'result.updated' || entry.action === 'step_result.updated') && resultStatus && RESULT_STATUS_RENDER[resultStatus]) {
    return `Marked as ${RESULT_STATUS_RENDER[resultStatus]}`
  }
  // WI-92: attachment rows sit on their owner (a case, a defect, a step), so the
  // `created` suffix alone would read as if the owner had been created.
  // WI-91: the import delete's summary row (project-less) and the rehearsal flag.
  if (entry.action === 'project.import_deleted') {
    const name = pickString(entry.metadata, 'name') ?? pickString(entry.metadata, 'slug') ?? 'a project'
    return `Deleted imported project ${name}`
  }
  if (entry.action === 'project.import_flagged') return 'Flagged as import-created'
  // WI-117: a user's own display-name change.
  if (entry.action === 'user.name_changed') {
    const from = pickString(entry.oldValue, 'name') ?? '(none)'
    const to = pickString(entry.newValue, 'name') ?? '(none)'
    return `Changed display name from ${from} to ${to}`
  }
  // WI-119: a user's own profile photo; the row holds whether there was one, never the key.
  if (entry.action === 'user.avatar_changed') {
    const had = (entry.oldValue as Record<string, unknown> | null)?.hasPhoto === true
    const has = (entry.newValue as Record<string, unknown> | null)?.hasPhoto === true
    return has ? (had ? 'Replaced profile photo' : 'Added profile photo') : 'Removed profile photo'
  }
  // WI-98: API tokens; the row names the key, never the token.
  if (entry.action === 'api_key.created' || entry.action === 'api_key.revoked') {
    const name = pickString(entry.newValue, 'name') ?? pickString(entry.metadata, 'name') ?? 'an API key'
    return `${entry.action === 'api_key.created' ? 'Created' : 'Revoked'} API key ${name}`
  }
  if (entry.action === 'attachment.created' || entry.action === 'attachment.deleted') {
    const filename = pickString(entry.metadata, 'filename') ?? 'a file'
    return `${entry.action === 'attachment.created' ? 'Added' : 'Removed'} attachment ${filename}`
  }
  const actionSuffix = entry.action.split('.').pop() ?? entry.action
  const verb = ACTION_RENDER[actionSuffix] ?? actionSuffix.replace(/_/g, ' ')
  return capitalize(verb)
}

/** The status word for a result code (`fail` → "Failed"), for the trail panel's old → new. */
export function resultStatusLabel(code: string): string | null {
  return RESULT_STATUS_RENDER[code] ?? null
}

const BULK_CASE_ACTIONS = new Set(['case.bulk_assign', 'case.bulk_archive', 'case.bulk_unarchive', 'case.bulk_edit'])

/**
 * The Entity cell's ref and title as the Audit Trail table shows them: the member's name for a membership row,
 * the sampled case refs for a bulk case action, else the resolved ref (or AUDIT_REF_FALLBACK) with its title when
 * the title differs. `resolved` is the ref `resolveRef` found (null for the special rows and the fallback).
 */
export function auditEntityParts(
  entry: RealAuditEntry,
  options?: AuditRenderOptions,
): { ref: string; title: string | null; resolved: { ref: string; linkable: boolean } | null } {
  if (entry.entityType === 'project_member') {
    return { ref: pickString(entry.metadata, 'userName') || pickString(entry.metadata, 'userEmail') || 'a user', title: null, resolved: null }
  }
  if (BULK_CASE_ACTIONS.has(entry.action)) {
    const refs = pickStringArray(entry.newValue, 'caseRefs')
    const ref = refs.length
      ? refs.slice(0, 3).join(', ') + (refs.length > 3 ? ` and ${refs.length - 3} more` : '')
      : (resolveRef(entry, options)?.ref ?? AUDIT_REF_FALLBACK)
    return { ref, title: null, resolved: null }
  }
  const resolved = resolveRef(entry, options)
  const ref = resolved?.ref ?? AUDIT_REF_FALLBACK
  const title =
    pickString(entry.newValue, 'title') ??
    pickString(entry.newValue, 'name') ??
    options?.labelsByEntity?.[entry.entityType]?.[entry.entityId]?.title ??
    entry.entityLabel?.title
  return { ref, title: title && title !== ref ? title : null, resolved }
}

/** The Entity cell as one line of text: the ref, plus ` — <title>` when there is a title that differs (WI-219). */
export function auditEntityText(entry: RealAuditEntry, options?: AuditRenderOptions): string {
  const { ref, title } = auditEntityParts(entry, options)
  return title ? `${ref} — ${title}` : ref
}
