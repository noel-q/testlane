/**
 * saved-report-local.ts — WI-212: the browser-only demo project's saved-report edit, as pure functions so it can be
 * tested. A real project's edit goes to the server (`editSavedReport` in FreshProvider); the demo project's goes
 * through `toLocalSavedReportPatch`, then the `UPDATE_SAVED_REPORT` reducer step (`mergeSavedReport`).
 */

import type { SavedReport } from './demo-model'
import type { SavedReportPatch } from '@/lib/testlane/saved-report-client'

/** What `UPDATE_SAVED_REPORT` carries: any of a saved report's own fields. */
export type SavedReportLocalPatch = Partial<Omit<SavedReport, 'id' | 'projectId'>>

/**
 * Applies a patch to a local saved report. An empty or blank name keeps the old one; a project scope has no id; an
 * empty description is none (the field is removed, not kept empty).
 */
export function mergeSavedReport(existing: SavedReport, patch: SavedReportLocalPatch): SavedReport {
  const { name, ...rest } = patch
  const merged: SavedReport = { ...existing, ...rest, name: name?.trim() || existing.name }
  if (merged.scopeType === 'project') delete merged.scopeId
  if (!merged.description?.trim()) delete merged.description
  else merged.description = merged.description.trim()
  return merged
}

/**
 * Turns the Edit report dialog's patch (the server's shape) into a local one. The demo project has no one to share
 * with, so `isShared` is dropped; a null description is none; a scope id counts only with its scope type.
 */
export function toLocalSavedReportPatch(patch: SavedReportPatch): SavedReportLocalPatch {
  const { isShared: _isShared, scopeId, description, ...rest } = patch
  const local: SavedReportLocalPatch = { ...rest }
  if (description !== undefined) local.description = description?.trim() || undefined
  if (patch.scopeType !== undefined) local.scopeId = scopeId ?? undefined
  return local
}
