/**
 * A Testiny case's edit history (WI-174). a self-hosted Testiny Server v1.31 answers the case's History tab with
 * `POST /api/v1/history/entity/testcase` and a body `{ id, filter: { project_id }, maxSteps, omit }` (Riley's sample,
 * 2026-11-13, a recorded sample (not published)). The answer is `{ data: [{ id, values: [...] }], to, maxSteps }`,
 * where `values` are full snapshots of the case, newest first, each with `valid_from`/`valid_to`, `modified_at` and
 * `modified_by` (a Testiny user id). There is no per-field delta: the History tab diffs consecutive snapshots.
 *
 * Testiny's docs name the route "for the specified entity id/ids" but don't say how several ids are sent, and v1.31
 * wasn't tried with more than one, so the client asks for one case per request (task-01's D1 fallback).
 */

import type { TestinyTestCase } from './types'

/** One saved state of a case: who saved it, when, and the case's fields after that save. */
export interface TestinyHistoryEntry {
  /** ISO time the state began (`valid_from`, else `modified_at`). */
  at: string
  /** The Testiny user who saved it (`modified_by`), or null when the snapshot doesn't say. */
  userId: number | null
  /** The case's fields after the save, as `testcase/find` returns them (plus `valid_from`/`valid_to`). */
  values: TestinyTestCase
}

/** The states the phase keeps of a case: Testlane's 50-version cap plus one (n states make n-1 versions). */
export const TESTINY_HISTORY_MAX_STEPS = 51

/**
 * The states asked for: one more than kept, so an answer with more than `TESTINY_HISTORY_MAX_STEPS` says older edits
 * were left behind (task-04 D1, the `HISTORY_TRIMMED` warning). The extra state is never written.
 */
export const TESTINY_HISTORY_REQUEST_STEPS = TESTINY_HISTORY_MAX_STEPS + 1

/** The body the History tab sends, for one case. `$owner_name` is left out, as the tab does. */
export function testinyHistoryBody(caseId: number, testinyProjectId: number, maxSteps = TESTINY_HISTORY_REQUEST_STEPS) {
  return { id: caseId, filter: { project_id: testinyProjectId }, maxSteps, omit: ['$owner_name'] }
}

function timeOf(value: unknown): number | null {
  if (typeof value !== 'string' || !value.trim()) return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

/**
 * Testiny's answer as each case's states, oldest first. A data row without a numeric id or a `values` list is
 * skipped; a snapshot that isn't an object, or has no readable `valid_from` or `modified_at`, is left out. Returns
 * null when the answer has no `data` list at all (not the shape v1.31 sends).
 */
export function testinyHistoryFromResponse(body: unknown): Map<number, TestinyHistoryEntry[]> | null {
  const data = (body as { data?: unknown } | null)?.data
  if (!Array.isArray(data)) return null
  const out = new Map<number, TestinyHistoryEntry[]>()
  for (const row of data) {
    const id = (row as { id?: unknown } | null)?.id
    const values = (row as { values?: unknown } | null)?.values
    if (typeof id !== 'number' || !Array.isArray(values)) continue
    const entries: Array<TestinyHistoryEntry & { ms: number }> = []
    for (const snapshot of values) {
      if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) continue
      const record = snapshot as Record<string, unknown>
      const ms = timeOf(record.valid_from) ?? timeOf(record.modified_at)
      if (ms === null) continue
      const userId = typeof record.modified_by === 'number' ? record.modified_by : null
      entries.push({ at: new Date(ms).toISOString(), userId, values: record as TestinyTestCase, ms })
    }
    // Testiny sends newest first; sort rather than reverse, so an answer in either order reads the same.
    entries.sort((a, b) => a.ms - b.ms)
    out.set(
      id,
      entries.map(({ ms: _ms, ...entry }) => entry),
    )
  }
  return out
}
