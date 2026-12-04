/**
 * The pure rules of deleting a failed import (WI-91, R2): which projects may be
 * flagged as import-created, whose activity refuses a delete, and how long one
 * pass may work.
 */

/** Actions this feature writes on a project; they never count as another user's activity. */
export const IMPORT_DELETE_ACTION_PREFIX = 'project.import_'

/**
 * WI-102: an org admin's archive and restore of the project. They don't change its content, so
 * they never count as another user's activity, and the delete removes them with its own rows.
 */
export const PROJECT_STATUS_ACTIONS: readonly string[] = ['project.archived', 'project.restored']

/** The longest one delete pass may work: under the request budget. Tests may only lower it. */
export const IMPORT_DELETE_MAX_PASS_MS = 45_000

/** A slug marks a rehearsal when `rehearsal` is a whole hyphen-delimited word in it. */
export function isRehearsalSlug(slug: string): boolean {
  return /(^|-)rehearsal(-|$)/.test(slug)
}

/**
 * Rehearsal rule (Riley, 2026-10-13): a project may be flagged only if it was always a
 * rehearsal: its slug at creation (`project.created` newValue.slug), every slug it was
 * renamed from (`project.renamed` oldValue.slug) and its slug now. No creation row (a
 * project older than the audit trail) proves nothing, so it refuses.
 */
export function rehearsalSlugHistory(
  currentSlug: string,
  createdSlug: string | null,
  renamedFromSlugs: string[],
): { ok: boolean; notRehearsal: string[] } {
  const slugs = [currentSlug, ...renamedFromSlugs, ...(createdSlug === null ? [] : [createdSlug])]
  const notRehearsal = [...new Set(slugs.filter((slug) => !isRehearsalSlug(slug)))]
  return { ok: createdSlug !== null && notRehearsal.length === 0, notRehearsal }
}

export type ActivityRow = { actorId: string | null; action: string; count: number }

/**
 * Who other than the project's creator (the import account) has written to it.
 * `project.import_*` rows (the rehearsal flag, the delete's own pass rows) and the
 * project's archive and restore rows (WI-102) are ignored, whoever wrote them; rows with
 * no actor are counted apart, never refusing.
 */
export function otherActors(
  rows: ActivityRow[],
  createdBy: string | null,
): { actors: Array<{ actorId: string; count: number }>; nullActorRows: number } {
  const byActor = new Map<string, number>()
  let nullActorRows = 0
  for (const row of rows) {
    if (row.action.startsWith(IMPORT_DELETE_ACTION_PREFIX) || PROJECT_STATUS_ACTIONS.includes(row.action)) continue
    if (row.actorId === null) {
      nullActorRows += row.count
      continue
    }
    if (row.actorId === createdBy) continue
    byActor.set(row.actorId, (byActor.get(row.actorId) ?? 0) + row.count)
  }
  return {
    actors: [...byActor.entries()].map(([actorId, count]) => ({ actorId, count })).sort((a, b) => b.count - a.count),
    nullActorRows,
  }
}

/** `IMPORT_DELETE_PASS_MS`: unset or unreadable → 45 s; clamped to 0–45 s; 0 = one batch or page per call. */
export function passBudgetMs(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return IMPORT_DELETE_MAX_PASS_MS
  const n = Number(raw)
  if (!Number.isFinite(n)) return IMPORT_DELETE_MAX_PASS_MS
  return Math.min(IMPORT_DELETE_MAX_PASS_MS, Math.max(0, Math.floor(n)))
}
