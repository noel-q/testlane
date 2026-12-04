'use client'

import Papa from 'papaparse'
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type MouseEvent, type ReactNode } from 'react'
import {
  IMPORT_BATCH_MAX_BYTES,
  IMPORT_BATCH_MAX_ROWS,
  IMPORT_PREVIEW_ROW_LIMIT,
} from '@testlane/db/import/limits'
import {
  IMPORT_CASE_TYPE_OPTIONS,
  IMPORT_CASE_TYPES,
  IMPORT_PRIORITIES,
  IMPORT_PRIORITY_OPTIONS,
  isTestinyCsvLayout,
  TESTINY_TYPE_DEFAULT,
  TESTINY_TYPE_VALUES,
} from '@testlane/db/import/migration'
import { unguardCsvCell } from '@testlane/db/utils/csv'
import { fetchRealProjectMembers } from '@/lib/testlane/project-client'
import type { AdminCustomField } from '../data/demo-model'
import {
  createImportSession,
  fetchImportFieldMatches,
  fetchImportOrgFieldsByName,
  markImportJobReady,
  rollbackImportSession,
  stageImportChunk,
  startImportJob,
  type ImportCaseRow,
  type ImportCasesResult,
  type ImportFieldMatch,
  type ImportNewCustomField,
} from '@/lib/testlane/case-client'
import { fetchBulkJob, pollBulkJob, type BulkJobView } from '@/lib/testlane/bulk-job-client'
import { downloadImportHistoryReport } from '@/lib/testlane/import-history-client'
import { getTestinyImportEnabled } from '@/lib/testlane/testiny-import-client'
import { useSessionUser } from '@/lib/testlane/user-directory'
import { fetchProjectCustomFields } from '@/lib/testlane/custom-field-client'
import { isDirtyValue, useGuardedClose, useUnsavedGuard } from '@/fresh/components/UnsavedChangesGuard'
import { IMPORT_JOB_ACTIVE_GUARD_ID } from '@/fresh/components/import-job-guard'
import { useFresh } from '../data/FreshProvider'
import { useNotifications } from '../hooks/useNotifications'
import { useRealProjectRole } from '../hooks/useRealProjectRole'
import { BUILTIN_ROLE_LEVELS } from '../data/rbac'
import { downloadImportErrorCsv, groupImportErrorsByRow } from './import-error-csv'
import {
  applyFieldNameMappings,
  initialMappings,
  matchOwnerToMember,
  normalizeHeader,
  type MappableField,
  type BuiltInImportTarget,
  type ColumnMapping,
  type ImportTarget,
} from './import-column-mapping'
import { StyledSelect } from './StyledSelect'
import { TESTINY_STEP_LABELS, TestinyImportFooter, TestinyImportSteps, useTestinyImport } from './TestinyImportSteps'
import { DialogResizeHandles, useDialog } from './useDialog'

export { IMPORT_JOB_ACTIVE_GUARD_ID }

const TARGET_OPTIONS: Array<{ value: BuiltInImportTarget; label: string }> = [
  { value: 'skip', label: "Don't import this column" },
  { value: 'title', label: 'Title' },
  { value: 'folder', label: 'Folder' },
  { value: 'preconditions', label: 'Preconditions' },
  { value: 'description', label: 'Description' },
  { value: 'tags', label: 'Tags' },
  { value: 'steps', label: 'Steps' },
  { value: 'expectedResult', label: 'Expected Result' },
  { value: 'priority', label: 'Priority' },
  { value: 'type', label: 'Type (Testlane enum)' },
  { value: 'externalId', label: 'Test case ID (preserve)' },
  { value: 'automationStatus', label: 'Automation status' },
  { value: 'owner', label: 'Owner' },
  { value: 'template', label: 'Template' },
]

const BUILT_IN_TARGET_LABEL = Object.fromEntries(
  TARGET_OPTIONS.map((option) => [option.value, option.label]),
) as Record<BuiltInImportTarget, string>

function isExistingCustomFieldTarget(
  target: ImportTarget,
): target is `custom:${string}` {
  return target.startsWith('custom:')
}

const NUMERIC_CUSTOM_FIELD_TYPES: ReadonlySet<AdminCustomField['type']> = new Set([
  'Number (integer)',
  'Number (float)',
])

function isNumericFieldType(type: AdminCustomField['type']): boolean {
  return NUMERIC_CUSTOM_FIELD_TYPES.has(type)
}

/**
 * Best-effort default type for a newly-created custom field, inferred from
 * the sampled CSV column values (IMPORT type inference, 2026-09-17 -- see
 * Riley's ask: "is there any way to reliably infer field type from a CSV
 * import"). Deliberately conservative: this only covers the unambiguous
 * cases (every sampled non-blank value parses cleanly as an integer, a
 * float, or a true/false literal); anything else -- mixed content, dates,
 * free text, an empty sample -- falls back to 'Text', same as the previous
 * hardcoded default. This is only ever a *default*: the type stays fully
 * user-editable via the existing type dropdown regardless of what's inferred.
 */
function inferCustomFieldType(sampleValues: string[]): AdminCustomField['type'] {
  const values = sampleValues.map((value) => value.trim()).filter(Boolean)
  if (values.length === 0) return 'Text'
  if (values.every((value) => /^-?\d+$/.test(value))) return 'Number (integer)'
  if (values.every((value) => /^-?\d+(\.\d+)?$/.test(value))) return 'Number (float)'
  const BOOLEAN_LITERALS = new Set(['true', 'false', 'yes', 'no'])
  if (values.every((value) => BOOLEAN_LITERALS.has(value.toLowerCase()))) return 'Boolean'
  return 'Text'
}

/**
 * IMPORT type-safety safeguard (2026-09-17): a column mapped to a numeric
 * custom field (new or existing) whose sampled values contain anything that
 * doesn't parse as that numeric type would otherwise import silently and
 * fail row-by-row later (or coerce to NaN/0). Returns up to 3 offending raw
 * values, for a specific, actionable warning -- empty means the mapping looks
 * safe.
 */
function nonNumericSampleValues(sampleValues: string[], type: AdminCustomField['type']): string[] {
  const pattern = type === 'Number (integer)' ? /^-?\d+$/ : /^-?\d+(\.\d+)?$/
  const offenders: string[] = []
  for (const raw of sampleValues) {
    const value = raw.trim()
    if (!value) continue
    if (!pattern.test(value)) {
      offenders.push(raw)
      if (offenders.length >= 3) break
    }
  }
  return offenders
}

function columnSampleValues(rows: string[][], columnIndex: number): string[] {
  return rows.map((row) => row[columnIndex] ?? '')
}

/** Keep in sync with importOptionAdditionSchema's per-field value cap. */
const IMPORT_OPTION_ADDITION_MAX = 500

interface OptionGap {
  columnIndex: number
  header: string
  fieldLabel: string
  fieldId?: string
  mappingKey?: string
  missing: string[]
  /** WI-149: a staged column that will reuse an organisation field: its values join that shared list. */
  shared?: { name: string; otherProjectCount: number }
}

/** WI-149: the server's answer for each staged "Create new custom field…" column, by its mapping key. */
type StagedFieldMatches = Record<string, ImportFieldMatch>

/** The staged definitions a `field-matches` answer was for: a changed name or type asks again. */
function stagedSignature(fields: ImportNewCustomField[]): string {
  return JSON.stringify(fields.map((field) => [field.mappingKey, field.name.trim(), field.type, field.asDropdown === true]))
}

/**
 * WI-149: a staged column whose field is already on this project maps to that field (`custom:<id>`), so its values go
 * through the option review and `optionAdditions` like any mapped column. Unchanged when nothing matches.
 */
function remapOnProjectColumns(
  current: ColumnMapping[],
  matches: StagedFieldMatches,
  projectFields: AdminCustomField[],
): ColumnMapping[] {
  let changed = false
  const next = current.map((mapping) => {
    if (mapping.target !== 'create-custom-field' || !mapping.newField) return mapping
    const match = matches[mapping.newField.mappingKey]
    if (match?.outcome !== 'on_project' || !match.fieldId) return mapping
    // A field the dialog can't list (inactive here) is left to the server, as before.
    if (!projectFields.some((field) => field.id === match.fieldId)) return mapping
    changed = true
    return { ...mapping, target: `custom:${match.fieldId}` as ImportTarget, newField: undefined }
  })
  return changed ? next : current
}

/**
 * Only dropdown-mode Text and Multi-Select have an option list to reconcile.
 * Number, Boolean, Date, Date & Time, Duration, URL, and plain Text validate
 * by type and are intentionally excluded (BUG-99).
 */
function optionListMode(
  field: { type: string; asDropdown?: boolean } | undefined,
): 'multi' | 'dropdown' | null {
  if (!field) return null
  if (field.type === 'Multi-Select') return 'multi'
  if (field.type === 'Text' && field.asDropdown) return 'dropdown'
  return null
}

function distinctOptionValues(raw: string, mode: 'multi' | 'dropdown'): string[] {
  if (mode === 'multi') {
    return raw
      .split(';')
      .map((item) => item.trim())
      .filter(Boolean)
  }
  const value = raw.trim()
  return value ? [value] : []
}

type BuiltinEnumTarget = 'priority' | 'type'

interface BuiltinEnumGap {
  columnIndex: number
  header: string
  target: BuiltinEnumTarget
  fieldLabel: string
  unknown: string[]
  allDistinct: string[]
}

interface EnumGapResolution {
  mode: 'translate' | 'custom-field'
  translations: Record<string, string>
}

type EnumTranslations = Partial<Record<BuiltinEnumTarget, Record<string, string>>>

interface ImportScanResult {
  optionGaps: OptionGap[]
  enumGaps: BuiltinEnumGap[]
  missingIdCount: number
  missingIdExamples: number[]
}

function builtinEnumOptions(target: BuiltinEnumTarget) {
  return target === 'priority' ? IMPORT_PRIORITY_OPTIONS : IMPORT_CASE_TYPE_OPTIONS
}

function builtinEnumAllowed(target: BuiltinEnumTarget): Set<string> {
  return new Set(target === 'priority' ? IMPORT_PRIORITIES : IMPORT_CASE_TYPES)
}

function translateEnumValue(
  target: BuiltinEnumTarget,
  value: string,
  translations?: EnumTranslations,
): string {
  if (!value) return value
  const table = translations?.[target]
  if (!table) return value
  if (table[value]) return table[value]
  const lower = value.toLowerCase()
  if (table[lower]) return table[lower]
  const match = Object.entries(table).find(([from]) => from.toLowerCase() === lower)
  return match ? match[1] : value
}

function scanImportPreconditions(
  file: File,
  mappings: ColumnMapping[],
  customFields: AdminCustomField[],
  options: { scanMissingIds: boolean; stagedMatches?: StagedFieldMatches },
): Promise<ImportScanResult> {
  const optionColumns: Array<{
    index: number
    mode: 'multi' | 'dropdown'
    header: string
    label: string
    known: Set<string>
    fieldId?: string
    mappingKey?: string
    shared?: { name: string; otherProjectCount: number }
    seen: Set<string>
  }> = []
  mappings.forEach((mapping, index) => {
    if (mapping.target === 'create-custom-field' && mapping.newField) {
      const mode = optionListMode(mapping.newField)
      if (!mode) return
      // WI-149: an organisation field it will reuse: only values not already in that field's list are missing.
      const orgField = options.stagedMatches?.[mapping.newField.mappingKey]
      const reused = orgField?.outcome === 'org_field' ? orgField : undefined
      optionColumns.push({
        index,
        mode,
        header: mapping.header,
        label: reused?.name ?? (mapping.newField.name || mapping.header),
        known: new Set(reused ? reused.options ?? [] : mapping.newField.values ?? []),
        mappingKey: mapping.newField.mappingKey,
        ...(reused ? { shared: { name: reused.name ?? mapping.newField.name, otherProjectCount: reused.otherProjectCount ?? 0 } } : {}),
        seen: new Set(),
      })
      return
    }
    if (!isExistingCustomFieldTarget(mapping.target)) return
    const fieldId = mapping.target.slice('custom:'.length)
    const field = customFields.find((candidate) => candidate.id === fieldId)
    const mode = optionListMode(field)
    if (!mode || !field) return
    optionColumns.push({
      index,
      mode,
      header: mapping.header,
      label: field.name,
      known: new Set(field.values ?? []),
      fieldId,
      seen: new Set(),
    })
  })

  const enumColumns: Array<{
    index: number
    target: BuiltinEnumTarget
    header: string
    allowed: Set<string>
    unknown: Set<string>
    allDistinct: Set<string>
  }> = []
  mappings.forEach((mapping, index) => {
    if (mapping.target !== 'priority' && mapping.target !== 'type') return
    enumColumns.push({
      index,
      target: mapping.target,
      header: mapping.header,
      allowed: builtinEnumAllowed(mapping.target),
      unknown: new Set(),
      allDistinct: new Set(),
    })
  })

  const idIndex = options.scanMissingIds
    ? mappings.findIndex((mapping) => mapping.target === 'externalId')
    : -1

  if (optionColumns.length === 0 && enumColumns.length === 0 && idIndex < 0) {
    return Promise.resolve({
      optionGaps: [],
      enumGaps: [],
      missingIdCount: 0,
      missingIdExamples: [],
    })
  }

  return new Promise((resolve, reject) => {
    let sawHeader = false
    let dataRowNumber = 0
    let missingIdCount = 0
    const missingIdExamples: number[] = []
    Papa.parse<string[]>(file, {
      worker: false,
      skipEmptyLines: 'greedy',
      chunk(results) {
        for (const raw of results.data) {
          if (!sawHeader) {
            sawHeader = true
            continue
          }
          dataRowNumber += 1
          for (const column of optionColumns) {
            for (const value of distinctOptionValues(raw[column.index] ?? '', column.mode)) {
              if (!column.known.has(value)) column.seen.add(value)
            }
          }
          for (const column of enumColumns) {
            const value = (raw[column.index] ?? '').trim()
            if (!value) continue
            column.allDistinct.add(value)
            if (!column.allowed.has(value.toLowerCase())) column.unknown.add(value)
          }
          if (idIndex >= 0 && !(raw[idIndex] ?? '').trim()) {
            missingIdCount += 1
            if (missingIdExamples.length < 8) missingIdExamples.push(dataRowNumber)
          }
        }
      },
      complete: () => {
        resolve({
          optionGaps: optionColumns
            .filter((column) => column.seen.size > 0)
            .map((column) => ({
              columnIndex: column.index,
              header: column.header,
              fieldLabel: column.label,
              fieldId: column.fieldId,
              mappingKey: column.mappingKey,
              ...(column.shared ? { shared: column.shared } : {}),
              missing: Array.from(column.seen).sort(),
            })),
          enumGaps: enumColumns
            .filter((column) => column.unknown.size > 0)
            .map((column) => ({
              columnIndex: column.index,
              header: column.header,
              target: column.target,
              fieldLabel: column.target === 'priority' ? 'Priority' : 'Type',
              unknown: Array.from(column.unknown).sort(),
              allDistinct: Array.from(column.allDistinct).sort(),
            })),
          missingIdCount,
          missingIdExamples,
        })
      },
      error: (parseError) => reject(parseError),
    })
  })
}

/**
 * The staged fields as the session gets them: the values the user authorised join a new field's own list. WI-149: for
 * a staged field that will reuse an organisation field, `values` is only what the user authorised (none when nothing
 * was missing), never the dialog-built list (a Testiny type column's, an enum column's), so the shared list gains only
 * values the rows use and the user approved.
 */
function mergeAuthorizedNewFieldOptions(
  fields: ImportNewCustomField[],
  gaps: OptionGap[],
  stagedMatches: StagedFieldMatches = {},
): ImportNewCustomField[] {
  return fields.map((field) => {
    const gap = gaps.find((candidate) => candidate.mappingKey === field.mappingKey)
    if (stagedMatches[field.mappingKey]?.outcome === 'org_field') return { ...field, values: gap ? gap.missing : [] }
    if (!gap) return field
    return {
      ...field,
      values: Array.from(new Set([...(field.values ?? []), ...gap.missing])),
    }
  })
}

function optionAdditionsFromGaps(gaps: OptionGap[]): Array<{ fieldId: string; values: string[] }> {
  return gaps
    .filter((gap): gap is OptionGap & { fieldId: string } => Boolean(gap.fieldId))
    .map((gap) => ({ fieldId: gap.fieldId, values: gap.missing }))
}

function applyEnumResolutionsToMappings(
  current: ColumnMapping[],
  gaps: BuiltinEnumGap[],
  resolutions: Record<number, EnumGapResolution>,
  assignedFields: AdminCustomField[],
): { mappings: ColumnMapping[]; translations: EnumTranslations } {
  const translations: EnumTranslations = {}
  const next = current.map((mapping, index) => {
    const gap = gaps.find((candidate) => candidate.columnIndex === index)
    if (!gap) return mapping
    const resolution = resolutions[index]
    if (!resolution || resolution.mode === 'translate') {
      if (resolution && Object.keys(resolution.translations).length > 0) {
        translations[gap.target] = {
          ...(translations[gap.target] ?? {}),
          ...resolution.translations,
        }
      }
      return mapping
    }
    const existing = assignedFields.find(
      (field) =>
        field.name.trim().toLowerCase() === gap.fieldLabel.toLowerCase() &&
        (field.type === 'Text' || field.type === 'Multi-Select'),
    )
    if (existing) {
      return {
        ...mapping,
        target: `custom:${existing.id}` as ImportTarget,
        newField: undefined,
      }
    }
    const nameTaken = assignedFields.some(
      (field) => field.name.trim().toLowerCase() === gap.fieldLabel.toLowerCase(),
    )
    return {
      ...mapping,
      target: 'create-custom-field' as const,
      newField: {
        mappingKey: `new:${index}`,
        name: nameTaken ? mapping.header : gap.fieldLabel,
        type: 'Text' as const,
        required: false,
        values: gap.allDistinct,
        asDropdown: true,
      },
    }
  })
  return { mappings: next, translations }
}

function enumReviewReady(
  gaps: BuiltinEnumGap[],
  resolutions: Record<number, EnumGapResolution>,
): boolean {
  return gaps.every((gap) => {
    const resolution = resolutions[gap.columnIndex]
    if (!resolution) return false
    if (resolution.mode === 'custom-field') return true
    return gap.unknown.every((value) => (resolution.translations[value] ?? '').trim().length > 0)
  })
}

function newCustomFieldsFromMappings(current: ColumnMapping[]): ImportNewCustomField[] {
  return current
    .filter(
      (mapping): mapping is ColumnMapping & { newField: ImportNewCustomField } =>
        mapping.target === 'create-custom-field' && mapping.newField !== undefined,
    )
    .map((mapping) => mapping.newField)
}

function takeFittingBatch(pending: ImportCaseRow[]): ImportCaseRow[] | null {
  if (pending.length === 0) return null
  const max = Math.min(pending.length, IMPORT_BATCH_MAX_ROWS)
  let take = 1
  for (let n = 1; n <= max; n++) {
    if (JSON.stringify({ rows: pending.slice(0, n) }).length > IMPORT_BATCH_MAX_BYTES) break
    take = n
  }
  return pending.splice(0, take)
}

function toImportRows(
  rows: string[][],
  mappings: ColumnMapping[],
  ownerMap: Record<string, string> = {},
  enumTranslations?: EnumTranslations,
): ImportCaseRow[] {
  return rows.map((row) => {
    const mapped: Partial<Record<Exclude<BuiltInImportTarget, 'skip'>, string>> = {}
    const customFieldValues: Record<string, string> = {}
    mappings.forEach((mapping, index) => {
      if (mapping.target === 'skip') return
      // WI-146: a Testlane export's formula guard (`'- a`) comes off after the trim, before enum translation.
      let value = unguardCsvCell((row[index] ?? '').trim())
      if (mapping.target === 'priority' || mapping.target === 'type') {
        value = translateEnumValue(mapping.target, value, enumTranslations)
      }
      if (mapping.target === 'create-custom-field' && mapping.newField) {
        customFieldValues[mapping.newField.mappingKey] = value
      } else if (isExistingCustomFieldTarget(mapping.target)) {
        customFieldValues[mapping.target.slice('custom:'.length)] = value
      } else if (mapping.target !== 'create-custom-field') {
        mapped[mapping.target] = value
      }
    })
    const ownerName = mapped.owner
    const assignedTo = ownerName ? ownerMap[ownerName] : undefined
    return {
      title: mapped.title ?? '',
      ...(mapped.folder ? { folder: mapped.folder } : {}),
      ...(mapped.preconditions ? { preconditions: mapped.preconditions } : {}),
      ...(mapped.description ? { description: mapped.description } : {}),
      ...(mapped.tags ? { tags: mapped.tags } : {}),
      ...(mapped.steps ? { steps: mapped.steps } : {}),
      ...(mapped.expectedResult ? { expectedResult: mapped.expectedResult } : {}),
      ...(mapped.priority ? { priority: mapped.priority } : {}),
      ...(mapped.type ? { type: mapped.type } : {}),
      ...(mapped.externalId ? { externalId: mapped.externalId } : {}),
      ...(mapped.automationStatus ? { automationStatus: mapped.automationStatus } : {}),
      ...(mapped.template ? { template: mapped.template } : {}),
      ...(assignedTo ? { assignedTo } : {}),
      ...(Object.keys(customFieldValues).length > 0 ? { customFieldValues } : {}),
    }
  })
}

const CUSTOM_FIELD_TYPES: AdminCustomField['type'][] = [
  'Text',
  'Multi-Line Text',
  'Number (integer)',
  'Number (float)',
  'URL',
  'Boolean',
  'Multi-Select',
  'Date',
  'Date & Time',
  'Duration',
]

const PREVIEW_PAGE_SIZE = 25
/** Failed-rows list — paginate so a 5k–100k error set does not mount every DOM row (BUG-122a). */
const ERROR_PAGE_SIZE = 100
const PREVIEW_PANE_MIN = 140
const PREVIEW_PANE_DEFAULT = 220
/** Mapping table already scrolls; keep a short floor so the preview can grow. */
const MAPPING_REGION_FLOOR = 80
const MAPPING_REGION_FLOOR_CREATE_FIELD = 120
const PREVIEW_RESIZE_SEPARATOR = 8
/** Gap between the mapping header block and the inner scrolling table. */
const MAPPING_TABLE_GAP = 8

function PreviewPager({
  page,
  pageCount,
  total,
  pageSize = PREVIEW_PAGE_SIZE,
  onPage,
}: {
  page: number
  pageCount: number
  total: number
  pageSize?: number
  onPage: (page: number) => void
}) {
  if (total === 0) return null
  const start = (page - 1) * pageSize + 1
  const end = Math.min(page * pageSize, total)
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 6, fontSize: 12, flexShrink: 0 }}>
      <span style={{ color: 'var(--text3)' }}>
        {start}–{end} of {total}
      </span>
      <button type="button" className="btn btn-sm" disabled={page <= 1} onClick={() => onPage(page - 1)}>
        Previous
      </button>
      <span>Page {page} / {pageCount}</span>
      <button type="button" className="btn btn-sm" disabled={page >= pageCount} onClick={() => onPage(page + 1)}>
        Next
      </button>
    </div>
  )
}


// Task 2 (2026-09-17, Riley): centralised import-progress modal, replacing the
// small status-line-at-the-bottom. Driven by the same batch/row-count data the
// old string message used -- rowsSent/rowCount/batchIndex/estimatedBatches --
// just carried as structured state instead of a pre-formatted string, so the
// bar can render a real percentage.
type ImportProgressState =
  | { phase: 'preparing' }
  | { phase: 'sending'; rowsSent: number; totalRows: number; batchIndex: number; estimatedBatches: number }
  /** `message`: what a server-side import is doing (the Testiny job's phases); CSV imports leave it out. */
  | { phase: 'importing'; rowsSent: number; totalRows: number; message?: string }
  | { phase: 'finalizing' }
  | { phase: 'rolling_back'; processed: number; total: number }

function importProgressPercent(progress: ImportProgressState | null): number | null {
  if (!progress) return null
  if (progress.phase === 'sending' && progress.totalRows > 0) {
    return Math.max(0, Math.min(100, Math.round((progress.rowsSent / progress.totalRows) * 100)))
  }
  if (progress.phase === 'importing' && progress.totalRows > 0) {
    return Math.max(0, Math.min(100, Math.round((progress.rowsSent / progress.totalRows) * 100)))
  }
  if (progress.phase === 'rolling_back' && progress.total > 0) {
    return Math.max(0, Math.min(100, Math.round((progress.processed / progress.total) * 100)))
  }
  return null
}

/**
 * The rollback's custom-field sentence (BUG-354): fields whose definition was deleted and fields only taken off
 * this project are said apart. A job row written before BUG-354 has only `removedFieldCount`.
 */
function rollbackFieldsMessage(counts: {
  deletedFieldCount?: number
  unassignedFieldCount?: number
  removedFieldCount?: number
}): string {
  const { deletedFieldCount, unassignedFieldCount, removedFieldCount = 0 } = counts
  if (deletedFieldCount === undefined && unassignedFieldCount === undefined) {
    return removedFieldCount > 0
      ? ` Removed ${removedFieldCount} custom ${removedFieldCount === 1 ? 'field' : 'fields'} from this project.`
      : ''
  }
  const deleted = deletedFieldCount ?? 0
  const unassigned = unassignedFieldCount ?? 0
  let text = ''
  if (deleted > 0) text += ` Deleted ${deleted} custom ${deleted === 1 ? 'field' : 'fields'} this import created.`
  if (unassigned > 0) {
    text +=
      unassigned === 1
        ? ' Took 1 custom field off this project; it is kept because other projects or cases still use it.'
        : ` Took ${unassigned} custom fields off this project; they are kept because other projects or cases still use them.`
  }
  return text
}

const countOf = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

/**
 * BUG-466 part 2: what a Testiny import's rollback removed besides cases, folders and fields, each part only when
 * above 0. A CSV rollback (and a job row from before) has none of these counts, so its note is unchanged.
 */
function rollbackCreatedMessage(counts: {
  recycledPlanCount?: number
  deletedMilestoneCount?: number
  deletedRequirementCount?: number
  deletedDefectCount?: number
  keptCreatedCount?: number
}): string {
  const plans = counts.recycledPlanCount ?? 0
  const kept = counts.keptCreatedCount ?? 0
  const deleted = [
    [counts.deletedMilestoneCount ?? 0, 'milestone', 'milestones'],
    [counts.deletedRequirementCount ?? 0, 'requirement', 'requirements'],
    [counts.deletedDefectCount ?? 0, 'defect', 'defects'],
  ] as const
  const parts = deleted.filter(([n]) => n > 0).map(([n, one, many]) => countOf(n, one, many))
  let text = ''
  if (plans > 0) text += ` Moved ${countOf(plans, 'test plan', 'test plans')} to the recycle bin.`
  if (parts.length > 0) {
    const list = parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`
    text += ` Deleted ${list} this import created.`
  }
  if (kept > 0) {
    text += ` Kept ${countOf(kept, 'item', 'items')} this import created that ${kept === 1 ? 'is' : 'are'} still in use (linked to other test cases, or used by test runs).`
  }
  return text
}

function rollbackCompleteMessage(
  scope: 'cases' | 'cases_and_folders',
  recycledCaseCount: number,
  recycledFolderCount: number,
  fieldCounts: { deletedFieldCount?: number; unassignedFieldCount?: number; removedFieldCount?: number },
  createdCounts: Parameters<typeof rollbackCreatedMessage>[0] = {},
): string {
  // WI-03: custom fields this import put on the project go in every scope; reused fields stay.
  const fields = rollbackFieldsMessage(fieldCounts)
  const created = rollbackCreatedMessage(createdCounts)
  return scope === 'cases'
    ? `Moved ${recycledCaseCount} imported ${recycledCaseCount === 1 ? 'case' : 'cases'} to the recycle bin. Folders were kept.${fields}${created}`
    : `Moved ${recycledCaseCount} imported ${recycledCaseCount === 1 ? 'case' : 'cases'} and ${recycledFolderCount} ${recycledFolderCount === 1 ? 'folder' : 'folders'} to the recycle bin. Folders that already existed were not removed.${fields}${created}`
}

/** The Testiny job (WI-141) names what it's doing in `message`; a CSV import's phase is always 'importing'. */
function serverImportMessage(job: BulkJobView): string | undefined {
  const payload = job.progressPayload
  return payload?.phase && payload.phase !== 'importing' ? payload.message ?? undefined : undefined
}

function ImportProgressView({
  progress,
  rowCount,
  hiddenUntilDone = false,
  onMinimize,
}: {
  progress: ImportProgressState | null
  rowCount: number
  /** WI-116: a CSV import builds its cases hidden; say they appear when it completes. Never guessed from the phase. */
  hiddenUntilDone?: boolean
  onMinimize?: () => void
}) {
  const percent = importProgressPercent(progress)
  const isRollback = progress?.phase === 'rolling_back'
  const fillPercent = isRollback && percent != null ? Math.max(0, 100 - percent) : percent
  const stepLabel =
    progress?.phase === 'sending'
      ? 'Step 1 of 2: Uploading…'
      : progress?.phase === 'importing' && !progress.message
        ? 'Step 2 of 2: Importing…'
        : null
  const label =
    !progress || progress.phase === 'preparing'
      ? 'Preparing import…'
      : progress.phase === 'finalizing'
        ? 'Finishing up…'
        : progress.phase === 'rolling_back'
          ? `Rolling back… ${progress.processed.toLocaleString()} of ${progress.total.toLocaleString()}`
          : progress.phase === 'importing' && progress.message
            ? progress.message
            : progress.phase === 'importing' && progress.totalRows <= 0
              ? // N-BUG-56: a Testiny selection's count isn't known until the job reads its folders.
                'Counting the chosen cases…'
              : progress.phase === 'importing'
              ? `${progress.rowsSent.toLocaleString()} of ${progress.totalRows.toLocaleString()} rows imported`
            : `${progress.rowsSent.toLocaleString()} of ${progress.totalRows.toLocaleString()} rows uploaded`
  const sublabel =
    progress && progress.phase === 'sending'
      ? `Uploading batch ${progress.batchIndex} of ~${progress.estimatedBatches}`
      : progress && progress.phase === 'rolling_back'
        ? 'Moving imported cases to the Recycle Bin'
        : rowCount > 0
          ? `${rowCount.toLocaleString()} ${rowCount === 1 ? 'row' : 'rows'} to import`
          : null
  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        textAlign: 'center',
        flex: '1 1 auto',
        gap: 18,
        padding: '40px 20px',
      }}
    >
      <div className={isRollback ? 'rl-spinner-reverse' : 'rl-spinner'} aria-hidden />
      <div>
        <div style={{ fontFamily: 'var(--display)', fontSize: 16, fontWeight: 650 }}>
          {isRollback ? 'Rolling back…' : 'Importing test cases…'}
        </div>
        <div style={{ color: 'var(--text3)', fontSize: 12, marginTop: 4 }}>
          {isRollback
            ? 'You can keep using Testlane while this finishes.'
            : 'You can minimize this and keep using Testlane. The browser tab must stay open until rows finish uploading.'}
        </div>
      </div>
      <div style={{ width: '100%', maxWidth: 360 }}>
        {stepLabel ? (
          <div style={{ fontSize: 12, fontWeight: 650, color: 'var(--text2)', marginBottom: 8, textAlign: 'left' }}>
            {stepLabel}
          </div>
        ) : null}
        {hiddenUntilDone && progress?.phase === 'importing' ? (
          <div role="note" style={{ fontSize: 12, color: 'var(--text3)', marginTop: -4, marginBottom: 8, textAlign: 'left' }}>
            New cases and folders appear when the import completes.
          </div>
        ) : null}
        <div
          role="progressbar"
          aria-label={isRollback ? 'Rollback progress' : 'Import progress'}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent ?? undefined}
          style={{ height: 8, borderRadius: 'var(--r-pill)', background: 'var(--border)', overflow: 'hidden', display: 'flex', justifyContent: 'flex-start' }}
        >
          {fillPercent != null ? (
            <div
              style={{
                height: '100%',
                width: `${fillPercent}%`,
                background: 'var(--accent)',
                borderRadius: 'var(--r-pill)',
                transition: 'width .25s ease',
              }}
            />
          ) : (
            <div
              style={{
                height: '100%',
                width: '100%',
                borderRadius: 'var(--r-pill)',
                background: 'linear-gradient(90deg, var(--border) 25%, var(--accent-lt) 50%, var(--border) 75%)',
                backgroundSize: '200% 100%',
                animation: 'dash-skeleton 1.1s ease-in-out infinite',
              }}
            />
          )}
        </div>
        <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 8, fontSize: 12, color: 'var(--text2)' }}>
          <span>{label}</span>
          {percent != null ? <span style={{ fontWeight: 600, color: 'var(--text)' }}>{percent}%</span> : null}
        </div>
        {sublabel ? <div style={{ color: 'var(--text3)', fontSize: 11, marginTop: 4 }}>{sublabel}</div> : null}
      </div>
      {onMinimize ? (
        <button type="button" className="btn" onClick={onMinimize}>
          Minimize and keep working
        </button>
      ) : null}
    </div>
  )
}

/** Over this many messages, a result row shows the first ones and **Show all n** (N-BUG-54). */
const ROW_MESSAGES_CAP = 5

/**
 * One row of the import result's attention list (N-BUG-54): a single message on the **Row n:** line as before, two
 * or more as a list with one message per line, capped at five until **Show all n**.
 */
function ImportRowMessages({ row, messages }: { row: number; messages: string[] }) {
  const [expanded, setExpanded] = useState(false)
  if (messages.length <= 1) {
    return (
      <>
        <strong>Row {row}:</strong> {messages[0]}
      </>
    )
  }
  const visible = expanded ? messages : messages.slice(0, ROW_MESSAGES_CAP)
  return (
    <>
      <strong>Row {row}:</strong>
      <ul style={{ margin: '4px 0 0 16px', padding: 0 }}>
        {visible.map((message, index) => (
          <li key={index}>{message}</li>
        ))}
      </ul>
      {messages.length > ROW_MESSAGES_CAP ? (
        <button
          type="button"
          style={{ border: 'none', background: 'none', padding: 0, marginTop: 4, font: 'inherit', fontWeight: 600, color: 'var(--accent)', cursor: 'pointer' }}
          aria-expanded={expanded}
          onClick={() => setExpanded((open) => !open)}
        >
          {expanded ? 'Show fewer' : `Show all ${messages.length}`}
        </button>
      ) : null}
    </>
  )
}

// Tasks 1 & 3 (2026-09-17, Riley): shared building blocks so the confirm step
// and the completion summary stay informative without dumping everything on
// screen at once, at any import volume.
function CappedList<T>({
  items,
  cap,
  itemLabel,
  renderItem,
}: {
  items: T[]
  cap: number
  itemLabel: string
  renderItem: (item: T, index: number) => ReactNode
}) {
  const [expanded, setExpanded] = useState(false)
  const visible = expanded ? items : items.slice(0, cap)
  return (
    <>
      {visible.map((item, index) => renderItem(item, index))}
      {!expanded && items.length > cap ? (
        <button type="button" className="chip" style={{ cursor: 'pointer' }} onClick={() => setExpanded(true)}>
          +{items.length - cap} more {itemLabel}
        </button>
      ) : null}
    </>
  )
}

function CollapsibleSection({
  title,
  meta,
  defaultOpen,
  children,
}: {
  title: string
  meta?: string
  defaultOpen: boolean
  children: ReactNode
}) {
  const [open, setOpen] = useState(defaultOpen)
  return (
    <div className="panel" style={{ overflow: 'hidden', flexShrink: 0 }}>
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          width: '100%',
          padding: '10px 14px',
          background: 'transparent',
          border: 'none',
          cursor: 'pointer',
          textAlign: 'left',
          font: 'inherit',
          color: 'inherit',
        }}
      >
        <i
          className={`ti ${open ? 'ti-chevron-down' : 'ti-chevron-right'}`}
          style={{ fontSize: 11, color: 'var(--text3)' }}
          aria-hidden
        />
        <span style={{ fontWeight: 650, fontSize: 13 }}>{title}</span>
        {meta ? <span style={{ color: 'var(--text3)', fontSize: 11, marginLeft: 'auto' }}>{meta}</span> : null}
      </button>
      {open ? <div style={{ borderTop: '1px solid var(--border)' }}>{children}</div> : null}
    </div>
  )
}

const IMPORT_CASES_GUARD_ID = 'import-cases-modal'

function ActionHoverCard({
  description,
  children,
}: {
  description: string
  children: ReactNode
}) {
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [tip, setTip] = useState<{ x: number; y: number } | null>(null)

  useEffect(() => () => {
    if (hideTimer.current) clearTimeout(hideTimer.current)
  }, [])

  function show(event: MouseEvent<HTMLElement>) {
    if (hideTimer.current) clearTimeout(hideTimer.current)
    const rect = event.currentTarget.getBoundingClientRect()
    const maxWidth = 280
    const x = Math.min(rect.left, window.innerWidth - maxWidth - 12)
    setTip({ x: Math.max(12, x), y: rect.top - 6 })
  }

  function scheduleHide() {
    hideTimer.current = setTimeout(() => setTip(null), 80)
  }

  return (
    <span
      style={{ display: 'inline-flex' }}
      onMouseEnter={show}
      onMouseLeave={scheduleHide}
    >
      {children}
      {tip ? (
        <div
          className="import-action-tip"
          role="tooltip"
          style={{ top: tip.y, left: tip.x, transform: 'translateY(-100%)' }}
        >
          {description}
        </div>
      ) : null}
    </span>
  )
}

function importWizardSnapshot(
  step: number,
  fileName: string,
  selectedFile: File | null,
  mappings: ColumnMapping[],
  migrationMode: boolean,
  splitMarkedSteps: boolean,
  ownerMap: Record<string, string>,
) {
  return { step, fileName, selectedFile: selectedFile?.name ?? null, mappings, migrationMode, splitMarkedSteps, ownerMap }
}

export function ImportCasesModal({
  open,
  onClose,
  canImport,
  resumeJobId = null,
  resumeNonce = 0,
}: {
  open: boolean
  onClose: () => void
  canImport: boolean
  resumeJobId?: string | null
  resumeNonce?: number
}) {
  const { activeProject, refreshActiveProjectCasesAndFolders } = useFresh()
  const { refreshJobs, refreshNotifications } = useNotifications()
  // WI-13: by org role level, as the server's createImportSession checks; not an admin while loading.
  const { orgLevel } = useRealProjectRole(activeProject.id)
  const isAdmin = orgLevel !== null && orgLevel <= BUILTIN_ROLE_LEVELS.Administrator
  const sessionUser = useSessionUser()
  // WI-141 (D3, D4): org admins choose CSV file or Testiny API when this Testlane allows a Testiny host.
  const [source, setSource] = useState<'csv' | 'testiny'>('csv')
  const [testinyEnabled, setTestinyEnabled] = useState(false)
  const testiny = useTestinyImport(activeProject.id, sessionUser?.id ?? null)
  const testinyResetRef = useRef(testiny.reset)
  testinyResetRef.current = testiny.reset
  const showSourceChoice = isAdmin && testinyEnabled
  const fromTestiny = showSourceChoice && source === 'testiny'
  const [step, setStep] = useState<1 | 2 | 3>(1)
  const [fileName, setFileName] = useState('')
  const [headers, setHeaders] = useState<string[]>([])
  const [previewRows, setPreviewRows] = useState<string[][]>([])
  const [rowCount, setRowCount] = useState(0)
  const [mappings, setMappings] = useState<ColumnMapping[]>([])
  const [error, setError] = useState('')
  const [parsing, setParsing] = useState(false)
  const [importing, setImporting] = useState(false)
  const [progress, setProgress] = useState<ImportProgressState | null>(null)
  const [result, setResult] = useState<ImportCasesResult | null>(null)
  /** BUG-338: the finished job's Import history report; Export errors downloads it (the full list) when set. */
  const [resultReportId, setResultReportId] = useState<string | null>(null)
  /** The import job failed for good after creating cases: show its result and offer rollback (WI-41). */
  const [importFailed, setImportFailed] = useState(false)
  /** WI-116: a CSV import that failed for good kept nothing (`progressPayload.discarded`): no Finish choices. */
  const [importDiscarded, setImportDiscarded] = useState(false)
  /** WI-116: the running import builds its cases hidden (the dialog's CSV flow, or the job's `hiddenUntilDone`). */
  const [hiddenUntilDone, setHiddenUntilDone] = useState(false)
  const [customFields, setCustomFields] = useState<AdminCustomField[]>([])
  /** WI-146: the project's fields have loaded, so a file's columns can be mapped to them by name. */
  const [customFieldsLoaded, setCustomFieldsLoaded] = useState(false)
  /** WI-146: the organisation's fields named like this file's headers (none when the read fails). */
  const [orgFieldsByName, setOrgFieldsByName] = useState<{ headers: string[]; fields: MappableField[] } | null>(null)
  /** WI-146: the headers the by-name rule has run for; it runs once per file, after the fields load. */
  const fieldNameMappingHeadersRef = useRef<string[] | null>(null)
  /** Every assigned field from the mapping request, including inactive ones, for type-collision checks. */
  const [customFieldCatalog, setCustomFieldCatalog] = useState<AdminCustomField[]>([])
  const [customFieldsError, setCustomFieldsError] = useState('')
  const [selectedFile, setSelectedFile] = useState<File | null>(null)
  const [migrationMode, setMigrationMode] = useState(false)
  const [splitMarkedSteps, setSplitMarkedSteps] = useState(true)
  const [previewPage, setPreviewPage] = useState(1)
  const [errorPage, setErrorPage] = useState(1)
  const [previewPaneHeight, setPreviewPaneHeight] = useState(PREVIEW_PANE_DEFAULT)
  const [ownerMap, setOwnerMap] = useState<Record<string, string>>({})
  const [members, setMembers] = useState<Array<{ id: string; name: string; email: string }>>([])
  const [optionReview, setOptionReview] = useState<OptionGap[] | null>(null)
  /** WI-149: which existing field each staged column will use, for the staged definitions in `signature`. */
  const [fieldMatches, setFieldMatches] = useState<{ signature: string; matches: StagedFieldMatches } | null>(null)
  const [enumReview, setEnumReview] = useState<BuiltinEnumGap[] | null>(null)
  const [enumResolutions, setEnumResolutions] = useState<Record<number, EnumGapResolution>>({})
  const [enumTranslations, setEnumTranslations] = useState<EnumTranslations>({})
  const [checkingOptions, setCheckingOptions] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const mappingSplitRef = useRef<HTMLDivElement>(null)
  const mappingColumnRef = useRef<HTMLDivElement>(null)
  const mappingHeaderRef = useRef<HTMLDivElement>(null)
  const [mappingHeaderHeight, setMappingHeaderHeight] = useState(0)
  const draggingPreviewRef = useRef(false)
  const cancelImportRef = useRef(false)
  const importIdRef = useRef<string | null>(null)
  const jobIdRef = useRef<string | null>(null)
  const backgroundedRef = useRef(false)
  const pollInFlightRef = useRef<string | null>(null)
  const attachToJobRef = useRef<(jobId: string) => Promise<void>>(async () => {})
  const [rollbackNote, setRollbackNote] = useState('')
  const [rollingBack, setRollingBack] = useState(false)
  const [backgrounded, setBackgrounded] = useState(false)
  const initialRef = useRef(importWizardSnapshot(1, '', null, [], false, true, {}))

  const close = () => {
    if (!importing) onClose()
  }
  const pendingFinishDecision = Boolean(result && result.errors.length > 0 && !rollbackNote)
  const guardedClose = useGuardedClose(close, IMPORT_CASES_GUARD_ID, pendingFinishDecision
    ? {
        cancelLabel: 'Keep reviewing',
        confirmLabel: 'Close anyway',
        title: 'Finish this import?',
        message: 'This import still needs a keep or remove choice. Close without finishing?',
        subMessage: 'Created cases and folders will stay.',
      }
    : {
        cancelLabel: 'Keep importing',
        confirmLabel: 'Discard import',
      })

  useUnsavedGuard({
    id: IMPORT_CASES_GUARD_ID,
    label: 'Import test cases',
    dirty: open && !importing && !backgrounded && (
      (!result && isDirtyValue(
        importWizardSnapshot(step, fileName, selectedFile, mappings, migrationMode, splitMarkedSteps, ownerMap),
        initialRef.current,
      ))
      // BUG-452, WI-177: anything chosen on the Testiny path after Connect (cases, where they go, fields, IDs, parts).
      || (!result && fromTestiny && testiny.dirty)
      || pendingFinishDecision
    ),
  })

  useUnsavedGuard({
    id: IMPORT_JOB_ACTIVE_GUARD_ID,
    label: 'the import currently running',
    dirty: importing || rollingBack || backgrounded,
  })

  const dialog = useDialog({
    open,
    onClose: guardedClose,
    resizable: true,
    initialMaximized: true,
  })

  useEffect(() => {
    if (!open) return
    if (resumeJobId) return
    initialRef.current = importWizardSnapshot(1, '', null, [], false, true, {})
    setSource('csv')
    testinyResetRef.current()
    setStep(1)
    setFileName('')
    setHeaders([])
    setPreviewRows([])
    setRowCount(0)
    setMappings([])
    setError('')
    setParsing(false)
    setImporting(false)
    setProgress(null)
    setResult(null)
    setResultReportId(null)
    setImportFailed(false)
    setImportDiscarded(false)
    setHiddenUntilDone(false)
    setSelectedFile(null)
    setMigrationMode(false)
    setSplitMarkedSteps(true)
    setPreviewPage(1)
    setPreviewPaneHeight(PREVIEW_PANE_DEFAULT)
    setOwnerMap({})
    setOptionReview(null)
    setFieldMatches(null)
    setEnumReview(null)
    setEnumResolutions({})
    setEnumTranslations({})
    setCheckingOptions(false)
    setRollbackNote('')
    setRollingBack(false)
    setBackgrounded(false)
    backgroundedRef.current = false
    importIdRef.current = null
    jobIdRef.current = null
    cancelImportRef.current = false
    setCustomFields([])
    setCustomFieldCatalog([])
    setCustomFieldsLoaded(false)
    setCustomFieldsError('')
    let cancelled = false
    fetchProjectCustomFields(activeProject.id)
      .then((fields) => {
        if (!cancelled) {
          setCustomFieldCatalog(fields)
          setCustomFields(fields.filter((field) => field.enabled && field.active === true))
          setCustomFieldsLoaded(true)
        }
      })
      .catch((fetchError) => {
        if (!cancelled) {
          setCustomFieldsError(
            fetchError instanceof Error
              ? fetchError.message
              : 'Could not load assigned custom fields.',
          )
        }
      })
    return () => {
      cancelled = true
    }
  }, [open, activeProject.id, resumeJobId])

  /** The bell's Background Jobs tab shows the job; the server writes its finished notification. */
  function jobFinishedForBell(job: BulkJobView): BulkJobView {
    refreshJobs()
    if (job.status === 'succeeded' || job.status === 'failed') refreshNotifications({ settle: true })
    return job
  }

  async function pollImportUntilDone(jobId: string, totalHint: number): Promise<BulkJobView> {
    pollInFlightRef.current = jobId
    refreshJobs()
    try {
      return jobFinishedForBell(await pollBulkJob(jobId, {
        onProgress: (live) => {
          const processed = live.progressPayload?.processed ?? 0
          const total = live.progressPayload?.total ?? totalHint
          if (live.status === 'queued' && !live.ready) {
            setProgress({
              phase: 'sending',
              rowsSent: processed,
              totalRows: total || 1,
              batchIndex: 1,
              estimatedBatches: 1,
            })
            return
          }
          if (live.progressPayload?.hiddenUntilDone) setHiddenUntilDone(true)
          setProgress({ phase: 'importing', rowsSent: processed, totalRows: total, message: serverImportMessage(live) })
        },
      }))
    } finally {
      if (pollInFlightRef.current === jobId) pollInFlightRef.current = null
    }
  }

  async function pollRollbackUntilDone(jobId: string, totalHint: number): Promise<BulkJobView> {
    pollInFlightRef.current = jobId
    refreshJobs()
    try {
      return jobFinishedForBell(await pollBulkJob(jobId, {
        onProgress: (live) => {
          const processed = live.progressPayload?.processed ?? 0
          const total = live.progressPayload?.total ?? totalHint
          setProgress({ phase: 'rolling_back', processed, total })
        },
      }))
    } finally {
      if (pollInFlightRef.current === jobId) pollInFlightRef.current = null
    }
  }

  /**
   * A job that failed for good: show its error, and when it had already created
   * cases, its result too, so the footer offers the same rollback as a finished
   * import (WI-41).
   */
  async function showFailedImportJob(job: BulkJobView) {
    setError(job.lastError ?? 'Import failed.')
    // WI-116: a CSV import that failed for good kept nothing: its result screen with the row errors, no rollback.
    if (job.status === 'failed' && job.progressPayload?.discarded) {
      setImportFailed(true)
      setImportDiscarded(true)
      // Nothing it made was kept: no folders, steps or fallback rows to report, only its row errors.
      await finishImportFromJob({
        ...job,
        progressPayload: { ...job.progressPayload, created: 0, foldersCreated: [], totalSteps: undefined, fallbackRowCount: undefined },
      })
      return
    }
    if (job.status === 'failed' && (job.progressPayload?.created ?? 0) > 0) {
      setImportFailed(true)
      await finishImportFromJob(job)
    }
  }

  /** BUG-338: the full list from the Import history report when the job has one; else the rows on screen (up to 1,000). */
  async function exportResultErrors(rows: ImportCasesResult['errors']) {
    if (resultReportId) {
      try {
        await downloadImportHistoryReport(resultReportId)
        return
      } catch {
        // The report is gone (14-day retention) or not readable: fall back to the rows on screen.
      }
    }
    downloadImportErrorCsv(rows)
  }

  async function finishImportFromJob(job: BulkJobView) {
    const payload = job.progressPayload
    const imported: ImportCasesResult = {
      created: payload?.created ?? 0,
      foldersCreated: payload?.foldersCreated ?? [],
      errors: payload?.errors ?? [],
      fallbackRowCount: payload?.fallbackRowCount,
      totalSteps: payload?.totalSteps,
      errorCount: payload?.errorCount,
      updated: payload?.updated,
      warningCount: payload?.warningCount,
      historyVersions: payload?.historyVersions,
      plansImported: payload?.plansImported,
      milestonesImported: payload?.milestonesImported,
    }
    await refreshActiveProjectCasesAndFolders()
    setResultReportId(job.reportId ?? null)
    setResult(imported)
    if (backgroundedRef.current) onClose()
  }

  async function finishRollbackFromJob(
    job: BulkJobView,
    scope: 'cases' | 'cases_and_folders',
    caseCountHint: number,
  ) {
    const recycledCaseCount = job.progressPayload?.recycledCaseCount ?? caseCountHint
    const recycledFolderCount = job.progressPayload?.recycledFolderCount ?? 0
    const payload = job.progressPayload
    await refreshActiveProjectCasesAndFolders()
    const note = rollbackCompleteMessage(scope, recycledCaseCount, recycledFolderCount, {
      deletedFieldCount: payload?.deletedFieldCount,
      unassignedFieldCount: payload?.unassignedFieldCount,
      removedFieldCount: payload?.removedFieldCount,
    }, {
      recycledPlanCount: payload?.recycledPlanCount,
      deletedMilestoneCount: payload?.deletedMilestoneCount,
      deletedRequirementCount: payload?.deletedRequirementCount,
      deletedDefectCount: payload?.deletedDefectCount,
      keptCreatedCount: payload?.keptCreatedCount,
    })
    setRollbackNote(note)
    if (backgroundedRef.current) onClose()
  }

  async function attachToJob(jobId: string) {
    if (
      jobIdRef.current === jobId &&
      (importing || rollingBack || pollInFlightRef.current === jobId)
    ) {
      backgroundedRef.current = false
      setBackgrounded(false)
      return
    }

    try {
      const job = await fetchBulkJob(jobId)
      if (job.jobType !== 'import_run' && job.jobType !== 'import_rollback') {
        setError('That job is not an import.')
        return
      }
      jobIdRef.current = job.id
      if (job.importId) importIdRef.current = job.importId
      const total = job.progressPayload?.total ?? job.totalRows ?? 0
      if (total > 0) setRowCount(total)

      if (job.jobType === 'import_rollback') {
        setRollingBack(true)
        setError('')
        try {
          if (job.status === 'queued' || job.status === 'running') {
            setProgress({
              phase: 'rolling_back',
              processed: job.progressPayload?.processed ?? 0,
              total,
            })
            const live = await pollRollbackUntilDone(job.id, total)
            if (live.status !== 'succeeded') {
              throw new Error(live.lastError ?? 'Rollback failed.')
            }
            await finishRollbackFromJob(live, job.rollbackScope ?? 'cases_and_folders', total)
          } else if (job.status === 'succeeded') {
            await finishRollbackFromJob(job, job.rollbackScope ?? 'cases_and_folders', total)
          } else {
            setError(job.lastError ?? 'Rollback failed.')
          }
        } finally {
          setRollingBack(false)
          setProgress(null)
        }
        return
      }

      // A reattached import is past mapping: show its progress and result screen,
      // not step 1's file picker (after a reload the dialog starts at step 1).
      setStep(3)
      setImporting(true)
      setError('')
      setImportFailed(false)
      setImportDiscarded(false)
      // WI-116: a CSV job says so in its progress; a Testiny job never does.
      setHiddenUntilDone(Boolean(job.progressPayload?.hiddenUntilDone))
      try {
        if (job.status === 'queued' || job.status === 'running') {
          const stillUploading = job.status === 'queued' && !job.ready
          const processed = job.progressPayload?.processed ?? 0
          setProgress(
            stillUploading
              ? {
                  phase: 'sending',
                  rowsSent: processed,
                  totalRows: total || 1,
                  batchIndex: 1,
                  estimatedBatches: 1,
                }
              : { phase: 'importing', rowsSent: processed, totalRows: total, message: serverImportMessage(job) },
          )
          const live = await pollImportUntilDone(job.id, total)
          if (live.status !== 'succeeded') {
            await showFailedImportJob(live)
          } else {
            await finishImportFromJob(live)
          }
        } else if (job.status === 'succeeded') {
          await finishImportFromJob(job)
        } else {
          await showFailedImportJob(job)
        }
      } finally {
        setImporting(false)
        setProgress(null)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not resume the import.')
      setImporting(false)
      setRollingBack(false)
      setProgress(null)
    }
  }

  attachToJobRef.current = attachToJob

  // WI-141: offer the Testiny source only to org admins, and only when the server allows a Testiny host.
  useEffect(() => {
    if (!open || !isAdmin) {
      setTestinyEnabled(false)
      return
    }
    let cancelled = false
    void getTestinyImportEnabled(activeProject.id).then((enabled) => {
      if (!cancelled) setTestinyEnabled(enabled)
    })
    return () => {
      cancelled = true
    }
  }, [open, isAdmin, activeProject.id])

  // The Testiny API key never outlives the open dialog.
  const clearTestinyKey = testiny.clearKey
  useEffect(() => {
    if (!open) clearTestinyKey()
  }, [open, clearTestinyKey])

  function chooseSource(next: 'csv' | 'testiny') {
    if (next === source) return
    setSource(next)
    testiny.reset()
    setError('')
  }

  useEffect(() => {
    if (!open || !resumeJobId) return
    backgroundedRef.current = false
    setBackgrounded(false)
    void attachToJobRef.current(resumeJobId)
  }, [open, resumeJobId, resumeNonce])

  useEffect(() => {
    if (!open || !migrationMode) return
    let cancelled = false
    fetchRealProjectMembers(activeProject.id)
      .then((list) => {
        if (!cancelled) setMembers(list.map((member) => ({ id: member.id, name: member.name, email: member.email })))
      })
      .catch(() => {
        if (!cancelled) setMembers([])
      })
    return () => {
      cancelled = true
    }
  }, [open, migrationMode, activeProject.id])

  useEffect(() => {
    if (!migrationMode) return
    setMappings((current) =>
      current.map((mapping, index) => {
        const normalized = normalizeHeader(mapping.header)
        if (normalized === 'testcaseid' || normalized === 'testid') {
          return { ...mapping, target: 'externalId', newField: undefined }
        }
        if (normalized === 'isautomated' || normalized === 'automationstatus') {
          return { ...mapping, target: 'automationStatus', newField: undefined }
        }
        if (normalized === 'owner') {
          return { ...mapping, target: 'owner', newField: undefined }
        }
        if (normalized === 'testcasetype') {
          return {
            ...mapping,
            target: 'create-custom-field',
            newField: {
              mappingKey: `new:${index}`,
              name: 'Type',
              type: 'Text',
              required: false,
              values: TESTINY_TYPE_VALUES,
              asDropdown: true,
            },
          }
        }
        if (normalized === 'attachments') {
          return {
            ...mapping,
            target: 'create-custom-field',
            newField: {
              mappingKey: `new:${index}`,
              name: mapping.header || 'Attachments',
              type: 'Multi-Line Text',
              required: false,
            },
          }
        }
        if (
          mapping.target === 'skip' &&
          ['testrailid', 'references', 'automationref', 'teamtag', 'efeasibilitytags'].includes(normalized)
        ) {
          return {
            ...mapping,
            target: 'create-custom-field',
            newField: {
              mappingKey: `new:${index}`,
              name: mapping.header,
              type: 'Text',
              required: false,
            },
          }
        }
        return mapping
      }),
    )
  }, [migrationMode])

  const mappedRows = useMemo(
    () => toImportRows(previewRows, mappings, ownerMap, enumTranslations),
    [previewRows, mappings, ownerMap, enumTranslations],
  )
  const ownerNames = useMemo(() => {
    const names = new Set<string>()
    const ownerIndex = mappings.findIndex((mapping) => mapping.target === 'owner')
    if (ownerIndex < 0) return []
    for (const row of previewRows) {
      // The same cell toImportRows looks up in ownerMap.
      const name = unguardCsvCell((row[ownerIndex] ?? '').trim())
      if (name) names.add(name)
    }
    return Array.from(names).sort()
  }, [previewRows, mappings])

  // WI-146: the organisation's fields named like the file's headers, read for every importer.
  useEffect(() => {
    if (headers.length === 0) return
    let cancelled = false
    fetchImportOrgFieldsByName(activeProject.id, headers)
      .then((found) => {
        if (cancelled) return
        setOrgFieldsByName({
          headers,
          fields: found.map((field) => ({
            id: field.fieldId,
            name: field.name,
            type: field.type,
            asDropdown: field.asDropdown,
            values: field.options,
          })),
        })
      })
      .catch(() => {
        // Without them the project's own fields still map by name; the rest is picked by hand, as before.
        if (!cancelled) setOrgFieldsByName({ headers, fields: [] })
      })
    return () => {
      cancelled = true
    }
  }, [headers, activeProject.id])

  // WI-146: once the project's and the organisation's fields are known, a column named after one maps to it (once per
  // file; a mapping the user or migration mode already changed stays).
  useEffect(() => {
    if (!customFieldsLoaded || headers.length === 0 || orgFieldsByName?.headers !== headers) return
    if (fieldNameMappingHeadersRef.current === headers) return
    fieldNameMappingHeadersRef.current = headers
    setMappings((current) => applyFieldNameMappings(current, headers, customFields, orgFieldsByName.fields))
  }, [customFieldsLoaded, headers, customFields, orgFieldsByName])

  // WI-146: in migration mode an owner given by a member's email (or one member's exact name) starts selected; an
  // owner the user has already set, to someone or to Leave unassigned, is left alone.
  useEffect(() => {
    if (!migrationMode || members.length === 0 || ownerNames.length === 0) return
    setOwnerMap((current) => {
      let next = current
      for (const name of ownerNames) {
        if (name in current) continue
        const memberId = matchOwnerToMember(name, members)
        if (!memberId) continue
        if (next === current) next = { ...current }
        next[name] = memberId
      }
      return next
    })
  }, [migrationMode, members, ownerNames])
  const mappedTargets = useMemo(() => mappings.filter((mapping) => mapping.target !== 'skip'), [mappings])
  const newCustomFields = useMemo(
    () =>
      mappings
        .filter(
          (mapping): mapping is ColumnMapping & { newField: ImportNewCustomField } =>
            mapping.target === 'create-custom-field' && mapping.newField !== undefined,
        )
        .map((mapping) => mapping.newField),
    [mappings],
  )
  const hasTitleMapping = mappings.some((mapping) => mapping.target === 'title')
  const hasExternalIdMapping = mappings.some((mapping) => mapping.target === 'externalId')
  const stagedFieldsValid = newCustomFields.every((field) => field.name.trim().length > 0)

  // IMPORT type-safety safeguard (2026-09-17): flag (and block on) any column
  // mapped to a numeric custom field (new or existing) whose sampled values
  // contain non-numeric characters, instead of letting every row fail
  // individually once the import actually runs.
  const numericMappingIssues = useMemo(() => {
    const issues: Array<{ index: number; header: string; type: AdminCustomField['type']; offenders: string[] }> = []
    mappings.forEach((mapping, index) => {
      let type: AdminCustomField['type'] | undefined
      if (mapping.target === 'create-custom-field' && mapping.newField) {
        type = mapping.newField.type
      } else if (isExistingCustomFieldTarget(mapping.target)) {
        const fieldId = mapping.target.slice('custom:'.length)
        type = customFields.find((field) => field.id === fieldId)?.type
      }
      if (!type || !isNumericFieldType(type)) return
      const offenders = nonNumericSampleValues(columnSampleValues(previewRows, index), type)
      if (offenders.length > 0) {
        issues.push({ index, header: mapping.header, type, offenders })
      }
    })
    return issues
  }, [mappings, customFields, previewRows])
  const hasNumericMappingIssues = numericMappingIssues.length > 0

  // BUG-101: same name as an assigned field of a different type. Same-type
  // names are a reuse on this project. Compared case-insensitively because
  // MySQL's default collation is case-insensitive and BUG-137's active-name
  // check matches that.
  const typeCollisions = useMemo(() => {
    const issues: Array<{ index: number; name: string; existingType: AdminCustomField['type'] }> = []
    mappings.forEach((mapping, index) => {
      if (mapping.target !== 'create-custom-field' || !mapping.newField) return
      const name = mapping.newField.name.trim().toLowerCase()
      if (!name) return
      const existing = customFieldCatalog.find(
        (field) => field.name.trim().toLowerCase() === name,
      )
      if (!existing || existing.type === mapping.newField.type) return
      issues.push({ index, name: mapping.newField.name.trim(), existingType: existing.type })
    })
    return issues
  }, [mappings, customFieldCatalog])
  const hasTypeCollisions = typeCollisions.length > 0
  // BUG-508: why Next (step 2) or Import (step 3) is greyed out by the mapping, first reason that applies.
  const mappingBlockedReason = !hasTitleMapping
    ? 'Map a column to Title to continue.'
    : migrationMode && !hasExternalIdMapping
      ? 'Preserve test case IDs is on: map a column to Test case ID (preserve), or turn it off.'
      : !stagedFieldsValid
        ? 'Give every new custom field a name to continue.'
        : hasNumericMappingIssues || hasTypeCollisions
          ? 'Fix the columns marked in red above to continue.'
          : rowCount === 0
            ? 'The file has no rows to import.'
            : null
  const unmappedColumnCount = mappings.filter((mapping) => mapping.target === 'skip').length
  const attentionRows = useMemo(
    () => (result ? groupImportErrorsByRow(result.errors) : []),
    [result],
  )
  // WI-141: a Testiny result carries `warningCount`, and its warning rows don't need attention (Riley, decision 1,
  // 2026-11-02): only error rows do. A CSV result has no warnings, so every row is an error row.
  const testinyResult = result?.warningCount !== undefined
  const resultHasErrors = result ? (testinyResult ? (result.errorCount ?? 0) > 0 : result.errors.length > 0) : false
  const errorRowCount = useMemo(
    () => attentionRows.filter((row) => row.messages.some((message) => !message.startsWith('Warning:'))).length,
    [attentionRows],
  )
  // A queued import keeps only the first 1,000 errors; compare error counts,
  // not rows, since one row can carry several errors (BUG-196). A Testiny result's
  // list holds its warnings too, so its total is errors plus warnings.
  const resultMessageTotal = result ? (result.errorCount ?? 0) + (result.warningCount ?? 0) : 0
  const errorsCapped = result ? resultMessageTotal > result.errors.length : false
  const errorPageCount = Math.max(1, Math.ceil(attentionRows.length / ERROR_PAGE_SIZE))
  const errorPageSafe = Math.min(errorPage, errorPageCount)
  const attentionSlice = attentionRows.slice(
    (errorPageSafe - 1) * ERROR_PAGE_SIZE,
    errorPageSafe * ERROR_PAGE_SIZE,
  )
  const mappingRegionFloor = mappings.some((mapping) => mapping.target === 'create-custom-field')
    ? MAPPING_REGION_FLOOR_CREATE_FIELD
    : MAPPING_REGION_FLOOR

  function previewMaxHeight(): number {
    const splitHeight = mappingSplitRef.current?.clientHeight ?? 0
    const headerHeight = mappingHeaderRef.current?.offsetHeight ?? mappingHeaderHeight
    if (splitHeight <= 0) return 520
    return Math.max(
      PREVIEW_PANE_MIN,
      splitHeight - headerHeight - mappingRegionFloor - PREVIEW_RESIZE_SEPARATOR - MAPPING_TABLE_GAP,
    )
  }

  useEffect(() => {
    setPreviewPage(1)
  }, [step, mappedRows.length])

  useEffect(() => {
    setErrorPage(1)
  }, [result])

  useEffect(() => {
    if (step !== 2) return
    const split = mappingSplitRef.current
    const header = mappingHeaderRef.current
    if ((!split && !header) || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      if (header) setMappingHeaderHeight(header.offsetHeight)
      if (draggingPreviewRef.current) return
      const max = previewMaxHeight()
      setPreviewPaneHeight((current) => (current > max ? max : current))
    })
    if (split) observer.observe(split)
    if (header) {
      observer.observe(header)
      setMappingHeaderHeight(header.offsetHeight)
    }
    return () => observer.disconnect()
  }, [step, mappingRegionFloor])

  const previewPageCount = Math.max(1, Math.ceil(mappedRows.length / PREVIEW_PAGE_SIZE))
  const previewStart = (Math.min(previewPage, previewPageCount) - 1) * PREVIEW_PAGE_SIZE
  const previewSlice = mappedRows.slice(previewStart, previewStart + PREVIEW_PAGE_SIZE)

  function startPreviewResize(event: MouseEvent<HTMLDivElement>) {
    event.preventDefault()
    draggingPreviewRef.current = true
    const startY = event.clientY
    const startHeight = previewPaneHeight
    const maxAtStart = previewMaxHeight()
    let frame = 0
    const onMove = (moveEvent: globalThis.MouseEvent) => {
      const next = Math.max(
        PREVIEW_PANE_MIN,
        Math.min(maxAtStart, startHeight + (startY - moveEvent.clientY)),
      )
      if (frame) cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        setPreviewPaneHeight(next)
      })
    }
    const onUp = () => {
      draggingPreviewRef.current = false
      if (frame) cancelAnimationFrame(frame)
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  /**
   * WI-149: ask the server which existing field each staged column will use (one request), and map a column whose
   * field is already on this project to that field. Read-only; nothing is created until the import starts.
   */
  const loadFieldMatches = useCallback(
    async (current: ColumnMapping[]): Promise<{ mappings: ColumnMapping[]; matches: StagedFieldMatches }> => {
      const staged = newCustomFieldsFromMappings(current)
      if (staged.length === 0) return { mappings: current, matches: {} }
      const list = await fetchImportFieldMatches(
        activeProject.id,
        staged.map((field) => ({
          mappingKey: field.mappingKey,
          name: field.name.trim(),
          type: field.type,
          ...(field.asDropdown ? { asDropdown: true } : {}),
        })),
      )
      const matches: StagedFieldMatches = Object.fromEntries(list.map((match) => [match.mappingKey, match]))
      return { mappings: remapOnProjectColumns(current, matches, customFields), matches }
    },
    [activeProject.id, customFields],
  )

  // WI-149: on the Ready to import step, learn which staged columns reuse a field, so the summary can say so.
  useEffect(() => {
    if (step !== 3 || newCustomFields.length === 0) return
    if (newCustomFields.some((field) => field.name.trim().length === 0)) return
    if (fieldMatches?.signature === stagedSignature(newCustomFields)) return
    let cancelled = false
    loadFieldMatches(mappings)
      .then((loaded) => {
        if (cancelled) return
        setFieldMatches({ signature: stagedSignature(newCustomFieldsFromMappings(loaded.mappings)), matches: loaded.matches })
        if (loaded.mappings !== mappings) setMappings(loaded.mappings)
      })
      .catch(() => {
        // The import asks again before it starts, and says so if that fails too.
      })
    return () => {
      cancelled = true
    }
  }, [step, newCustomFields, mappings, fieldMatches, loadFieldMatches])

  if (!open) return null

  function parseFile(file: File) {
    if (!file.name.toLowerCase().endsWith('.csv') && file.type !== 'text/csv') {
      setError('Choose a CSV file.')
      return
    }
    setParsing(true)
    setError('')
    setResult(null)
    setResultReportId(null)
    setImportFailed(false)
    setImportDiscarded(false)
    setSelectedFile(file)

    let parsedHeaders: string[] = []
    const preview: string[][] = []
    let dataRows = 0
    let parseErrorCount = 0
    let firstParseError = ''
    let sawHeader = false

    Papa.parse<string[]>(file, {
      worker: true,
      skipEmptyLines: 'greedy',
      chunk(results) {
        for (const raw of results.data) {
          if (!sawHeader) {
            parsedHeaders = (raw ?? []).map((header, index) => header.trim() || `Column ${index + 1}`)
            sawHeader = true
            continue
          }
          dataRows += 1
          if (preview.length < IMPORT_PREVIEW_ROW_LIMIT) preview.push(raw)
        }
        if (results.errors.length > 0) {
          parseErrorCount += results.errors.length
          if (!firstParseError) firstParseError = results.errors[0].message
        }
      },
      complete: () => {
        setParsing(false)
        if (parseErrorCount > 0 && dataRows === 0) {
          setError(`CSV parsing failed: ${firstParseError}`)
          return
        }
        if (parsedHeaders.length === 0 || dataRows === 0) {
          setError(
            sawHeader
              ? 'The CSV has a header row but no data rows.'
              : 'The CSV must contain a header row and at least one data row.',
          )
          return
        }
        setFileName(file.name)
        setHeaders(parsedHeaders)
        setPreviewRows(preview)
        setRowCount(dataRows)
        setMappings(initialMappings(parsedHeaders))
        if (parseErrorCount > 0) {
          setError(`${parseErrorCount} parser ${parseErrorCount === 1 ? 'issue' : 'issues'} (first: ${firstParseError}).`)
        }
      },
      error: (parseError) => {
        setParsing(false)
        setError(`CSV parsing failed: ${parseError.message}`)
      },
    })
  }

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault()
    const file = event.dataTransfer.files[0]
    if (file) parseFile(file)
  }

  function updateMapping(index: number, target: ImportTarget) {
    setMappings((current) =>
      current.map((mapping, mappingIndex) => {
        if (mappingIndex === index) {
          return {
            ...mapping,
            target,
            ...(target === 'create-custom-field'
              ? {
                  newField: mapping.newField ?? {
                    mappingKey: `new:${index}`,
                    name: mapping.header,
                    // IMPORT type inference (2026-09-17): best-effort default
                    // from the sampled column values -- still fully editable
                    // below via the type dropdown.
                    type: inferCustomFieldType(columnSampleValues(previewRows, index)),
                    required: false,
                  },
                }
              : { newField: undefined }),
          }
        }
        if (
          target !== 'skip' &&
          target !== 'create-custom-field' &&
          mapping.target === target
        ) {
          return { ...mapping, target: 'skip', newField: undefined }
        }
        return mapping
      }),
    )
  }

  function createFieldsForUnmapped() {
    setMappings((current) =>
      current.map((mapping, index) => {
        if (mapping.target !== 'skip') return mapping
        return {
          ...mapping,
          target: 'create-custom-field' as const,
          newField: {
            mappingKey: `new:${index}`,
            name: mapping.header,
            type: 'Text' as const,
            required: false,
          },
        }
      }),
    )
  }

  function updateNewField(
    index: number,
    patch: Partial<Pick<ImportNewCustomField, 'name' | 'type' | 'required'>>,
  ) {
    setMappings((current) =>
      current.map((mapping, mappingIndex) =>
        mappingIndex === index && mapping.newField
          ? { ...mapping, newField: { ...mapping.newField, ...patch } }
          : mapping,
      ),
    )
  }

  function mappingLabel(mapping: ColumnMapping): string {
    if (mapping.target === 'create-custom-field') {
      return `Custom field: ${mapping.newField?.name || mapping.header}`
    }
    if (isExistingCustomFieldTarget(mapping.target)) {
      const id = mapping.target.slice('custom:'.length)
      return `Custom field: ${customFields.find((field) => field.id === id)?.name ?? id}`
    }
    return BUILT_IN_TARGET_LABEL[mapping.target]
  }

  function updateEnumResolution(columnIndex: number, patch: Partial<EnumGapResolution>) {
    setEnumResolutions((current) => ({
      ...current,
      [columnIndex]: {
        mode: current[columnIndex]?.mode ?? 'translate',
        translations: current[columnIndex]?.translations ?? {},
        ...patch,
      },
    }))
  }

  function updateEnumTranslation(columnIndex: number, csvValue: string, builtin: string) {
    setEnumResolutions((current) => {
      const existing = current[columnIndex] ?? { mode: 'translate' as const, translations: {} }
      return {
        ...current,
        [columnIndex]: {
          ...existing,
          translations: { ...existing.translations, [csvValue]: builtin },
        },
      }
    })
  }

  function continueEnumReview() {
    if (!enumReview || !enumReviewReady(enumReview, enumResolutions)) return
    const applied = applyEnumResolutionsToMappings(
      mappings,
      enumReview,
      enumResolutions,
      customFields,
    )
    setMappings(applied.mappings)
    setEnumTranslations(applied.translations)
    setEnumReview(null)
    void submitImport(undefined, {
      mappings: applied.mappings,
      translations: applied.translations,
    })
  }

  async function submitImport(
    authorizedGaps?: OptionGap[],
    overrides?: { mappings?: ColumnMapping[]; translations?: EnumTranslations },
  ) {
    const file = selectedFile
    let activeMappings = overrides?.mappings ?? mappings
    const activeTranslations = overrides?.translations ?? enumTranslations
    let activeNewCustomFields = newCustomFieldsFromMappings(activeMappings)
    let stagedMatches: StagedFieldMatches = fieldMatches?.matches ?? {}
    const activeStagedValid = activeNewCustomFields.every((field) => field.name.trim().length > 0)
    if (
      !canImport ||
      !activeMappings.some((mapping) => mapping.target === 'title') ||
      !activeStagedValid ||
      hasNumericMappingIssues ||
      hasTypeCollisions ||
      !file ||
      rowCount === 0
    ) return
    if (!authorizedGaps) {
      setCheckingOptions(true)
      setError('')
      try {
        // WI-149: one request before the scan, unless the Ready to import step already has the answer for these columns.
        if (activeNewCustomFields.length > 0 && fieldMatches?.signature !== stagedSignature(activeNewCustomFields)) {
          let loaded: { mappings: ColumnMapping[]; matches: StagedFieldMatches }
          try {
            loaded = await loadFieldMatches(activeMappings)
          } catch (matchError) {
            setError(matchError instanceof Error ? matchError.message : 'Could not check the custom fields.')
            return
          }
          activeMappings = loaded.mappings
          activeNewCustomFields = newCustomFieldsFromMappings(activeMappings)
          stagedMatches = loaded.matches
          setFieldMatches({ signature: stagedSignature(activeNewCustomFields), matches: loaded.matches })
          if (loaded.mappings !== mappings) setMappings(loaded.mappings)
        }
        const scan = await scanImportPreconditions(file, activeMappings, customFields, {
          scanMissingIds: migrationMode,
          stagedMatches,
        })
        if (scan.missingIdCount > 0) {
          const examples = scan.missingIdExamples.length
            ? ` (e.g. rows ${scan.missingIdExamples.join(', ')})`
            : ''
          setError(
            `Preserve test case IDs requires every row to have an ID in the mapped Test case ID column. ${scan.missingIdCount} ${scan.missingIdCount === 1 ? 'row is' : 'rows are'} missing an ID${examples}. Fix the file or turn the option off.`,
          )
          return
        }
        if (scan.enumGaps.length > 0 && overrides?.translations === undefined) {
          setEnumReview(scan.enumGaps)
          setEnumResolutions((current) => {
            const next = { ...current }
            for (const gap of scan.enumGaps) {
              if (!next[gap.columnIndex]) {
                next[gap.columnIndex] = { mode: 'translate', translations: {} }
              }
            }
            return next
          })
          return
        }
        if (scan.optionGaps.length > 0) {
          setOptionReview(scan.optionGaps)
          return
        }
        setOptionReview(null)
        setEnumReview(null)
      } catch (scanError) {
        setError(scanError instanceof Error ? scanError.message : 'Could not check dropdown options.')
        return
      } finally {
        setCheckingOptions(false)
      }
    } else if (authorizedGaps.some((gap) => gap.missing.length > IMPORT_OPTION_ADDITION_MAX)) {
      setError(
        `A mapped dropdown has more than ${IMPORT_OPTION_ADDITION_MAX} new options. Change the mapping or narrow the file.`,
      )
      return
    }

    const fieldsForSession = mergeAuthorizedNewFieldOptions(activeNewCustomFields, authorizedGaps ?? [], stagedMatches)
    const optionAdditions = authorizedGaps ? optionAdditionsFromGaps(authorizedGaps) : []

    setImporting(true)
    setError('')
    setProgress({ phase: 'preparing' })
    // WI-116: the dialog's CSV import runs as a job that shows its cases when it completes.
    setHiddenUntilDone(source === 'csv')
    cancelImportRef.current = false
    const estimatedBatches = Math.max(1, Math.ceil(rowCount / IMPORT_BATCH_MAX_ROWS))
    try {
      let reservedMaxId: number | undefined
      if (migrationMode) {
        const seen = new Set<string>()
        let maxId = 0
        let duplicate = false
        await new Promise<void>((resolve, reject) => {
          let sawHeader = false
          Papa.parse<string[]>(file, {
            worker: false,
            skipEmptyLines: 'greedy',
            chunk(results) {
              const rawRows: string[][] = []
              for (const raw of results.data) {
                if (!sawHeader) {
                  sawHeader = true
                  continue
                }
                rawRows.push(raw)
              }
              for (const row of toImportRows(rawRows, activeMappings, ownerMap, activeTranslations)) {
                if (!row.externalId) continue
                if (seen.has(row.externalId)) duplicate = true
                seen.add(row.externalId)
                const n = Number(row.externalId)
                if (n > maxId) maxId = n
              }
            },
            complete: () => resolve(),
            error: reject,
          })
        })
        if (duplicate) {
          throw new Error('Migration import found duplicate test case IDs. Fix the file and retry.')
        }
        if (seen.size === 0) {
          throw new Error('Migration import requires a Test case ID column mapped on every row.')
        }
        reservedMaxId = maxId
      }
      const session = await createImportSession(activeProject.id, fieldsForSession, estimatedBatches, {
        migrationMode,
        splitMarkedSteps,
        // WI-135: only Testiny's export layout gets the `[N]` rule for rows without a Template value.
        testinyCsvLayout: isTestinyCsvLayout(mappings.map((mapping) => mapping.header)),
        reservedMaxId,
        optionAdditions,
      })
      importIdRef.current = session.importId
      const started = await startImportJob(activeProject.id, session.importId, rowCount, estimatedBatches)
      const jobId = started.jobId
      jobIdRef.current = jobId

      await new Promise<void>((resolve, reject) => {
        let sawHeader = false
        const pending: ImportCaseRow[] = []
        let batchIndex = 0
        let rowsSent = 0
        let sending = Promise.resolve()
        let failed = false

        const sendPending = async (force: boolean) => {
          while (!failed && !cancelImportRef.current) {
            const overRows = pending.length >= IMPORT_BATCH_MAX_ROWS
            const overBytes =
              pending.length > 0 &&
              JSON.stringify({ rows: pending }).length > IMPORT_BATCH_MAX_BYTES
            if (!force && !overRows && !overBytes) break
            const batch = takeFittingBatch(pending)
            if (!batch || batch.length === 0) break
            setProgress({
              phase: 'sending',
              rowsSent: rowsSent + batch.length,
              totalRows: rowCount,
              batchIndex: batchIndex + 1,
              estimatedBatches,
            })
            await stageImportChunk(activeProject.id, jobId, batchIndex, batch)
            rowsSent += batch.length
            batchIndex += 1
          }
        }

        Papa.parse<string[]>(file, {
          // Pass 2 must not use a worker: papaparse's worker never calls
          // complete() in the Next standalone bundle, so submit hung.
          worker: false,
          skipEmptyLines: 'greedy',
          chunk(results, parser) {
            parser.pause()
            sending = sending
              .then(async () => {
                if (failed || cancelImportRef.current) {
                  parser.abort()
                  return
                }
                const rawRows: string[][] = []
                for (const raw of results.data) {
                  if (!sawHeader) {
                    sawHeader = true
                    continue
                  }
                  rawRows.push(raw)
                }
                pending.push(...toImportRows(rawRows, activeMappings, ownerMap, activeTranslations))
                try {
                  await sendPending(false)
                } catch (batchError) {
                  failed = true
                  parser.abort()
                  throw batchError
                }
                if (cancelImportRef.current) parser.abort()
              })
              .then(() => {
                parser.resume()
              })
              .catch((err) => {
                parser.abort()
                reject(err)
              })
          },
          complete: () => {
            sending
              .then(async () => {
                if (!failed && !cancelImportRef.current) await sendPending(true)
              })
              .then(() => resolve())
              .catch(reject)
          },
          error: (parseError) => {
            reject(parseError)
          },
        })
      })

      if (cancelImportRef.current) {
        setError('Import cancelled before rows finished uploading. Nothing was imported.')
        return
      }

      await markImportJobReady(activeProject.id, jobId)
      setProgress({ phase: 'importing', rowsSent: 0, totalRows: rowCount })
      const job = await pollImportUntilDone(jobId, rowCount)
      if (job.status !== 'succeeded') {
        await showFailedImportJob(job)
        return
      }
      await finishImportFromJob(job)
    } catch (importError) {
      setError(importError instanceof Error ? importError.message : 'Import failed.')
    } finally {
      setImporting(false)
      setProgress(null)
    }
  }

  async function applyRollback(scope: 'none' | 'cases' | 'cases_and_folders') {
    if (scope === 'none') {
      setRollbackNote('Kept the imported cases and folders. Custom fields from this import were kept.')
      return
    }
    const importId = importIdRef.current
    if (!importId) {
      setError('This import can no longer be rolled back.')
      return
    }
    setRollingBack(true)
    setError('')
    try {
      const queued = await rollbackImportSession(activeProject.id, importId, scope)
      jobIdRef.current = queued.jobId
      setProgress({ phase: 'rolling_back', processed: 0, total: queued.caseCount })
      const job = await pollRollbackUntilDone(queued.jobId, queued.caseCount)
      if (job.status !== 'succeeded') {
        throw new Error(job.lastError ?? 'Rollback failed.')
      }
      await finishRollbackFromJob(job, scope, queued.caseCount)
    } catch (rollbackError) {
      setError(rollbackError instanceof Error ? rollbackError.message : 'Rollback failed.')
    } finally {
      setRollingBack(false)
      setProgress(null)
    }
  }

  if (backgrounded) return null

  return (
    <div className="modal-backdrop" {...dialog.getBackdropProps()}>
      <div
        className="create-dialog"
        style={{
          ...dialog.dialogStyle,
          height: dialog.dialogStyle?.height ?? 'min(760px, calc(100vh - 32px))',
        }}
        data-testid="import-cases-modal"
        {...dialog.getDialogProps()}
      >
        <div className="shortcuts-hd" {...(importing || rollingBack ? {} : dialog.getHeaderDragProps())}>
          <div className="shortcuts-title" id={dialog.titleId}>
            {rollingBack ? 'Rolling back…' : importing ? 'Importing test cases…' : 'Import test cases'}
          </div>
          <div className="dialog-window-actions">
            {importing || rollingBack ? (
              <button
                type="button"
                className="btn"
                onClick={() => {
                  backgroundedRef.current = true
                  setBackgrounded(true)
                  refreshJobs()
                }}
                aria-label="Minimize"
              >
                <i className="ti ti-minus" aria-hidden />
              </button>
            ) : (
              <>
                <button
                  type="button"
                  className="btn"
                  onClick={dialog.toggleMaximize}
                  aria-label={dialog.isMaximized ? 'Restore dialog' : 'Maximize dialog'}
                >
                  <i className={`ti ${dialog.isMaximized ? 'ti-minimize' : 'ti-maximize'}`} aria-hidden />
                </button>
                <button type="button" className="btn" onClick={guardedClose} aria-label="Close">
                  <i className="ti ti-x" aria-hidden />
                </button>
              </>
            )}
          </div>
        </div>

        <div
          className="create-body"
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 14,
            minHeight: 0,
            ...(result && result.errors.length > 0 ? { overflow: 'hidden' } : {}),
          }}
        >
          {importing || rollingBack ? (
            <ImportProgressView
              progress={progress}
              rowCount={rowCount}
              hiddenUntilDone={hiddenUntilDone}
              onMinimize={() => {
                backgroundedRef.current = true
                setBackgrounded(true)
                refreshJobs()
              }}
            />
          ) : fromTestiny && step === 1 ? null : (
            <div style={{ display: 'flex', gap: 8 }} aria-label="Import progress">
              {(fromTestiny ? TESTINY_STEP_LABELS : (['Choose CSV', 'Map fields', 'Confirm'] as const)).map((label, index) => (
                <span
                  key={label}
                  style={{
                    flex: 1,
                    // WI-177: past step 1, a Testiny import has been through all five of its steps.
                    borderBottom: `3px solid ${fromTestiny || step >= index + 1 ? 'var(--accent)' : 'var(--border)'}`,
                    paddingBottom: 6,
                    color: fromTestiny || step >= index + 1 ? 'var(--text)' : 'var(--text3)',
                    fontSize: 12,
                    fontWeight: 600,
                  }}
                >
                  {index + 1}. {label}
                </span>
              ))}
            </div>
          )}

          {!importing && !rollingBack && step === 1 && showSourceChoice ? (
            <div className="exd-seg" role="group" aria-label="Import from" style={{ flexShrink: 0 }}>
              <button
                type="button"
                className={`exd-seg-btn${source === 'csv' ? ' on' : ''}`}
                aria-pressed={source === 'csv'}
                disabled={testiny.busy !== null}
                onClick={() => chooseSource('csv')}
              >
                CSV file
              </button>
              <button
                type="button"
                className={`exd-seg-btn${source === 'testiny' ? ' on' : ''}`}
                aria-pressed={source === 'testiny'}
                disabled={testiny.busy !== null}
                onClick={() => chooseSource('testiny')}
              >
                Testiny API
              </button>
            </div>
          ) : null}

          {!importing && !rollingBack && step === 1 && fromTestiny ? (
            <TestinyImportSteps state={testiny} testlaneProjectName={activeProject.name} />
          ) : null}

          {!importing && step === 1 && !fromTestiny ? (
            <>
              <div
                onDragOver={(event) => event.preventDefault()}
                onDrop={handleDrop}
                style={{
                  minHeight: 190,
                  border: fileName && rowCount > 0 ? '2px solid var(--accent)' : '2px dashed var(--border)',
                  borderRadius: 8,
                  display: 'grid',
                  placeItems: 'center',
                  textAlign: 'center',
                  padding: 24,
                  background: fileName && rowCount > 0 ? 'var(--accent-lt)' : 'var(--surface2)',
                }}
              >
                <div>
                  <i
                    className={`ti ${fileName && rowCount > 0 ? 'ti-file-check' : 'ti-file-type-csv'}`}
                    style={{ fontSize: 34, color: 'var(--accent)' }}
                    aria-hidden
                  />
                  {fileName && rowCount > 0 ? (
                    <>
                      <div style={{ fontWeight: 650, marginTop: 8 }}>{fileName}</div>
                      <div role="status" style={{ color: 'var(--text3)', fontSize: 12, margin: '5px 0 12px' }}>
                        {rowCount} data {rowCount === 1 ? 'row' : 'rows'}, {headers.length} columns
                        {rowCount > IMPORT_PREVIEW_ROW_LIMIT
                          ? ` (previewing first ${IMPORT_PREVIEW_ROW_LIMIT})`
                          : ''}
                      </div>
                    </>
                  ) : (
                    <>
                      <div style={{ fontWeight: 650, marginTop: 8 }}>
                        {parsing ? 'Reading CSV…' : 'Drop a CSV file here'}
                      </div>
                      <div style={{ color: 'var(--text3)', fontSize: 12, margin: '5px 0 12px' }}>
                        The first row must contain column headers.
                      </div>
                    </>
                  )}
                  <button type="button" className="btn btn-neutral" onClick={() => fileInputRef.current?.click()}>
                    {fileName && rowCount > 0 ? 'Replace file' : 'Choose file'}
                  </button>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept=".csv,text/csv"
                    hidden
                    onChange={(event) => {
                      const file = event.target.files?.[0]
                      if (file) parseFile(file)
                      event.target.value = ''
                    }}
                  />
                </div>
              </div>
              <div style={{ display: 'grid', gap: 8, fontSize: 12 }}>
                <label style={{ display: 'flex', gap: 8, alignItems: 'flex-start' }}>
                  <input
                    type="checkbox"
                    checked={splitMarkedSteps}
                    onChange={(event) => setSplitMarkedSteps(event.target.checked)}
                  />
                  <span>
                    <strong>Split <code>[N]</code> steps</strong> — turn marked Steps / Expected Result
                    cells into separate steps. In Testiny's CSV export, rows without markers (and every row with it
                    off) become Text cases, their cells kept whole; a Template column (Steps / Text) decides it for
                    any CSV.
                  </span>
                </label>
                {isAdmin ? (
                  <label style={{ display: 'flex', gap: 8, alignItems: 'flex-start' }}>
                    <input
                      type="checkbox"
                      checked={migrationMode}
                      onChange={(event) => setMigrationMode(event.target.checked)}
                    />
                    <span>
                      <strong>Preserve test case IDs</strong> — admin only, empty project required.
                      Writes <code>TC-&lt;id&gt;</code> from the mapped Test case ID column.
                    </span>
                  </label>
                ) : null}
              </div>
            </>
          ) : null}

          {!importing && step === 2 ? (
            <div
              ref={mappingSplitRef}
              style={{ display: 'flex', flexDirection: 'column', minHeight: 0, flex: '1 1 auto' }}
            >
              <div
                ref={mappingColumnRef}
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  minHeight: mappingRegionFloor + mappingHeaderHeight + MAPPING_TABLE_GAP,
                  flex: '1 1 auto',
                  overflow: 'hidden',
                }}
              >
                <div ref={mappingHeaderRef} style={{ flexShrink: 0 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'flex-start' }}>
                    <div>
                      <div style={{ fontWeight: 650 }}>Map CSV columns</div>
                      <div style={{ color: 'var(--text3)', fontSize: 12 }}>
                        Testlane suggests built-in matches from headers, and a column named after a custom field maps to it.
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn btn-neutral"
                      disabled={unmappedColumnCount === 0}
                      onClick={createFieldsForUnmapped}
                    >
                      Create custom fields for all unmapped columns
                    </button>
                  </div>
                  {customFieldsError ? (
                    <div role="alert" style={{ color: 'var(--fail)', fontSize: 12, marginTop: 4 }}>
                      Assigned custom fields could not be loaded: {customFieldsError}
                    </div>
                  ) : null}
                </div>
                <div
                  style={{
                    overflow: 'auto',
                    flex: '1 1 auto',
                    minHeight: mappingRegionFloor,
                    marginTop: MAPPING_TABLE_GAP,
                    background: 'var(--surface)',
                  }}
                >
                  <table className="tbl" style={{ width: '100%', background: 'var(--surface)' }}>
                    <thead>
                      <tr><th>CSV column</th><th>Import as</th><th>Sample</th></tr>
                    </thead>
                    <tbody>
                      {mappings.map((mapping, index) => (
                        <tr key={`${mapping.header}-${index}`}>
                          <td><strong>{mapping.header}</strong></td>
                          <td>
                            <div
                              style={{
                                display: 'flex',
                                flexWrap: 'nowrap',
                                gap: 8,
                                alignItems: 'center',
                                minWidth: 0,
                              }}
                            >
                              <div
                                style={{
                                  flex: mapping.target === 'create-custom-field' ? '0 1 200px' : '1 1 auto',
                                  width: mapping.target === 'create-custom-field' ? 200 : undefined,
                                  minWidth: mapping.target === 'create-custom-field' ? 160 : 0,
                                }}
                              >
                                <StyledSelect
                                  ariaLabel={`Import ${mapping.header} as`}
                                  value={mapping.target}
                                  onChange={(next) => updateMapping(index, next as ImportTarget)}
                                  options={[
                                    ...TARGET_OPTIONS,
                                    ...customFields.map((field) => ({
                                      value: `custom:${field.id}`,
                                      label: `Custom field: ${field.name}`,
                                    })),
                                    { value: 'create-custom-field', label: 'Create new custom field…' },
                                  ]}
                                />
                              </div>
                              {mapping.target === 'create-custom-field' && mapping.newField ? (
                                <>
                                  <input
                                    aria-label={`New custom field name for ${mapping.header}`}
                                    value={mapping.newField.name}
                                    placeholder="Field name"
                                    style={{ minWidth: 110, flex: '1 1 140px' }}
                                    onChange={(event) =>
                                      updateNewField(index, { name: event.target.value })
                                    }
                                  />
                                  <div style={{ flex: '0 1 145px', minWidth: 120 }}>
                                    <StyledSelect
                                      ariaLabel={`New custom field type for ${mapping.header}`}
                                      value={mapping.newField.type}
                                      onChange={(next) =>
                                        updateNewField(index, {
                                          type: next as AdminCustomField['type'],
                                        })
                                      }
                                      options={CUSTOM_FIELD_TYPES.map((type) => ({ value: type, label: type }))}
                                    />
                                  </div>
                                  <label style={{ display: 'flex', gap: 5, alignItems: 'center', fontSize: 12, whiteSpace: 'nowrap', flex: '0 0 auto' }}>
                                    <input
                                      type="checkbox"
                                      checked={mapping.newField.required}
                                      onChange={(event) =>
                                        updateNewField(index, { required: event.target.checked })
                                      }
                                    />
                                    Required
                                  </label>
                                </>
                              ) : null}
                            </div>
                            {(() => {
                              const issue = numericMappingIssues.find((candidate) => candidate.index === index)
                              if (!issue) return null
                              return (
                                <div role="alert" style={{ color: 'var(--fail)', fontSize: 11, marginTop: 6 }}>
                                  This column has non-numeric values (e.g. "{issue.offenders[0]}") -- not safe to
                                  map to a {issue.type} field. Fix the mapping or change the column&apos;s data
                                  before importing.
                                </div>
                              )
                            })()}
                            {(() => {
                              const collision = typeCollisions.find((candidate) => candidate.index === index)
                              if (!collision) return null
                              return (
                                <div role="alert" style={{ color: 'var(--fail)', fontSize: 11, marginTop: 6 }}>
                                  Custom field &quot;{collision.name}&quot; already exists on this project as {collision.existingType}.
                                  Rename it, or map this column to the existing field.
                                </div>
                              )
                            })()}
                          </td>
                          <td style={{ color: 'var(--text3)', maxWidth: 260, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {previewRows[0]?.[index] || '—'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
              <div
                role="separator"
                aria-label="Resize preview"
                onMouseDown={startPreviewResize}
                style={{
                  height: PREVIEW_RESIZE_SEPARATOR,
                  cursor: 'ns-resize',
                  flexShrink: 0,
                  background: 'var(--border)',
                  borderRadius: 4,
                  position: 'relative',
                  zIndex: 2,
                }}
              />
              <div
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  height: previewPaneHeight,
                  flexShrink: 0,
                  background: 'var(--surface)',
                  position: 'relative',
                  zIndex: 2,
                }}
              >
                <div style={{ fontWeight: 650, marginBottom: 5 }}>
                  Mapped preview — {rowCount} rows will be imported
                  {rowCount > previewRows.length ? ` (showing first ${previewRows.length})` : ''}
                </div>
                <div style={{ overflow: 'auto', flex: '1 1 auto', minHeight: 0 }}>
                  <table className="tbl" style={{ width: '100%' }}>
                    <thead>
                      <tr>
                        {mappedTargets.map((mapping, index) => (
                          <th key={`${mapping.header}-${index}`}>{mappingLabel(mapping)}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {previewSlice.map((_, index) => {
                        const rowIndex = previewStart + index
                        return (
                          <tr key={rowIndex}>
                            {mappedTargets.map((mapping) => (
                              <td key={mapping.header}>
                                {previewRows[rowIndex]?.[mappings.indexOf(mapping)] || '—'}
                              </td>
                            ))}
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
                <PreviewPager
                  page={previewPage}
                  pageCount={previewPageCount}
                  total={previewRows.length}
                  onPage={setPreviewPage}
                />
              </div>
            </div>
          ) : null}

          {!importing && step === 3 ? (
            result ? (
              // Task 3 (2026-09-17, Riley): aggregate stats up front, any
              // per-item detail (folders, per-row errors) capped/collapsed so
              // this stays readable at any import volume instead of dumping
              // everything on screen at once.
              <div style={{ display: 'flex', flexDirection: 'column', gap: 14, minHeight: 0, flex: '1 1 auto', overflow: 'auto' }}>
                <div className="panel" style={{ padding: 16, flexShrink: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                    <i
                      className={`ti ${importFailed || resultHasErrors ? 'ti-alert-triangle' : 'ti-circle-check'}`}
                      style={{ fontSize: 22, color: importFailed || resultHasErrors ? 'var(--block-text)' : 'var(--pass)' }}
                      aria-hidden
                    />
                    <div role="status">
                      <div style={{ fontFamily: 'var(--display)', fontSize: 16, fontWeight: 650 }}>
                        {importDiscarded
                          ? 'Import failed. Nothing was imported.'
                          : importFailed
                          ? `Import failed after creating ${result.created} ${result.created === 1 ? 'case' : 'cases'}`
                          : resultHasErrors
                            ? testinyResult
                              ? 'Import finished — some cases need attention'
                              : 'Import finished — some rows need attention'
                            : (result.warningCount ?? 0) > 0
                              ? `Import complete, with ${result.warningCount!.toLocaleString()} ${result.warningCount === 1 ? 'warning' : 'warnings'}`
                              : 'Import complete'}
                      </div>
                      {importDiscarded && error ? (
                        <div role="alert" style={{ color: 'var(--fail)', fontSize: 12, marginTop: 2 }}>{error}</div>
                      ) : null}
                      <div style={{ color: 'var(--text3)', fontSize: 12, marginTop: 2 }}>
                        {result.created} {result.created === 1 ? 'test case' : 'test cases'} created
                        {result.updated ? `, ${result.updated} updated` : ''}
                        {result.totalSteps != null ? `, ${result.totalSteps} steps` : ''}.
                      </div>
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 22, flexWrap: 'wrap', marginTop: 14 }}>
                    <div className="summary-metric"><strong>{result.created}</strong><span>Cases</span></div>
                    {result.totalSteps != null ? (
                      <div className="summary-metric"><strong>{result.totalSteps}</strong><span>Steps</span></div>
                    ) : null}
                    <div className="summary-metric"><strong>{result.foldersCreated.length}</strong><span>Folders created</span></div>
                    <div className="summary-metric">
                      <strong style={{ color: errorRowCount > 0 ? 'var(--fail)' : undefined }}>{errorRowCount}</strong>
                      <span>Need attention</span>
                    </div>
                    {testinyResult ? (
                      <div className="summary-metric">
                        <strong>{result.warningCount!.toLocaleString()}</strong>
                        <span>Warnings</span>
                      </div>
                    ) : null}
                    {testinyResult && result.historyVersions !== undefined ? (
                      <div className="summary-metric">
                        <strong>{result.historyVersions.toLocaleString()}</strong>
                        <span>Earlier versions</span>
                      </div>
                    ) : null}
                    {/* BUG-566: what WI-187's phases brought, when they brought any. */}
                    {testinyResult && (result.plansImported ?? 0) > 0 ? (
                      <div className="summary-metric">
                        <strong>{result.plansImported!.toLocaleString()}</strong>
                        <span>Test plans</span>
                      </div>
                    ) : null}
                    {testinyResult && (result.milestonesImported ?? 0) > 0 ? (
                      <div className="summary-metric">
                        <strong>{result.milestonesImported!.toLocaleString()}</strong>
                        <span>Milestones</span>
                      </div>
                    ) : null}
                  </div>
                </div>

                {result.foldersCreated.length > 0 ? (
                  <div className="panel" style={{ padding: '12px 16px', flexShrink: 0, minHeight: 0 }}>
                    <div style={{ fontWeight: 650, fontSize: 13, marginBottom: 8 }}>Folders created</div>
                    <div
                      className="import-folders-created-list"
                      style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignContent: 'flex-start' }}
                    >
                      <CappedList
                        items={result.foldersCreated}
                        cap={12}
                        itemLabel="folders"
                        renderItem={(folder, index) => (
                          <span key={`${folder}-${index}`} className="chip" style={{ cursor: 'default' }}>{folder}</span>
                        )}
                      />
                    </div>
                  </div>
                ) : null}

                {/* WI-116: a discarded CSV import kept nothing, so there is nothing to keep or remove. */}
                {result.errors.length > 0 && !rollbackNote && !importDiscarded ? (
                  <div style={{ fontSize: 12, color: 'var(--text2)', flexShrink: 0, lineHeight: 1.45 }}>
                    {resultHasErrors ? 'Some rows failed.' : 'Some cases were imported with warnings.'} Keep what was imported, remove only the cases this import created, or remove those cases and the folders this import created. Removals go to the recycle bin. Folders that already existed stay. Either removal also removes the custom fields this import created; fields it reused stay.
                  </div>
                ) : null}
                {rollbackNote ? (
                  <div role="status" style={{ fontSize: 12, flexShrink: 0 }}>{rollbackNote}</div>
                ) : null}

                {result.errors.length > 0 ? (
                  <div style={{ display: 'flex', flexDirection: 'column', minHeight: 140, flex: '1 1 auto' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginBottom: 8, flexShrink: 0 }}>
                      <div style={{ fontWeight: 650, fontSize: 13 }}>
                        {resultHasErrors || !testinyResult
                          ? `${attentionRows.length} ${attentionRows.length === 1 ? 'row needs' : 'rows need'} attention`
                          : `${attentionRows.length} ${attentionRows.length === 1 ? 'row has' : 'rows have'} warnings`}
                      </div>
                      <button
                        type="button"
                        className="btn btn-neutral"
                        onClick={() => void exportResultErrors(result.errors)}
                      >
                        Export errors
                      </button>
                    </div>
                    {errorsCapped ? (
                      <div role="note" style={{ fontSize: 12, color: 'var(--text2)', marginBottom: 8, flexShrink: 0 }}>
                        Showing the first {result.errors.length.toLocaleString()} {testinyResult ? 'errors and warnings' : 'errors'} of{' '}
                        {resultMessageTotal.toLocaleString()}.{' '}
                        {/* BUG-344: a reader with the report's id (an org admin) downloads every row with Export errors. */}
                        {resultReportId
                          ? `Export errors downloads all ${resultMessageTotal.toLocaleString()}.`
                          : 'An administrator can download the full list from Admin → Import history.'}
                      </div>
                    ) : null}
                    <div style={{ overflow: 'auto', flex: '1 1 auto', minHeight: 0, border: '1px solid var(--border)', borderRadius: 8 }}>
                      {attentionSlice.map((rowError) => (
                        <div key={rowError.row} style={{ padding: '8px 14px', borderBottom: '1px solid var(--border)', fontSize: 12 }}>
                          <ImportRowMessages row={rowError.row} messages={rowError.messages} />
                        </div>
                      ))}
                    </div>
                    <PreviewPager
                      page={errorPageSafe}
                      pageCount={errorPageCount}
                      total={attentionRows.length}
                      pageSize={ERROR_PAGE_SIZE}
                      onPage={setErrorPage}
                    />
                  </div>
                ) : importFailed ? null : (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, color: 'var(--pass)', fontSize: 12 }}>
                    <i className="ti ti-circle-check" aria-hidden />
                    All rows imported successfully.
                  </div>
                )}
              </div>
            ) : enumReview ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 14, minHeight: 0, flex: '1 1 auto', overflow: 'auto' }}>
                <div className="panel" style={{ padding: 16 }}>
                  <div style={{ fontFamily: 'var(--display)', fontSize: 16, fontWeight: 650 }}>
                    Built-in field values don&apos;t match
                  </div>
                  <div style={{ color: 'var(--text3)', fontSize: 12, marginTop: 4, lineHeight: 1.5 }}>
                    Priority and Type only accept Testlane&apos;s fixed options. Translate each CSV value
                    to one of those options, or create a project custom field that keeps the source
                    values. Import stays paused until every column below is resolved. Nothing has been
                    created yet.
                  </div>
                </div>
                {enumReview.map((gap) => {
                  const resolution = enumResolutions[gap.columnIndex] ?? {
                    mode: 'translate' as const,
                    translations: {},
                  }
                  const shown = gap.unknown.slice(0, 40)
                  const hidden = gap.unknown.length - shown.length
                  return (
                    <div key={`${gap.header}-${gap.columnIndex}`} className="panel" style={{ padding: '12px 16px' }}>
                      <div style={{ fontWeight: 650, fontSize: 13 }}>
                        {gap.fieldLabel}
                        <span style={{ color: 'var(--text3)', fontWeight: 500 }}> · {gap.header}</span>
                      </div>
                      <div style={{ color: 'var(--text3)', fontSize: 12, margin: '4px 0 10px' }}>
                        {gap.unknown.length} unmatched {gap.unknown.length === 1 ? 'value' : 'values'}
                      </div>
                      <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', marginBottom: 10, fontSize: 12 }}>
                        <label style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                          <input
                            type="radio"
                            name={`enum-mode-${gap.columnIndex}`}
                            checked={resolution.mode === 'translate'}
                            onChange={() => updateEnumResolution(gap.columnIndex, { mode: 'translate' })}
                          />
                          Map to {gap.fieldLabel}
                        </label>
                        <label style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                          <input
                            type="radio"
                            name={`enum-mode-${gap.columnIndex}`}
                            checked={resolution.mode === 'custom-field'}
                            onChange={() => updateEnumResolution(gap.columnIndex, { mode: 'custom-field' })}
                          />
                          Create custom field &quot;{gap.fieldLabel}&quot;
                        </label>
                      </div>
                      {resolution.mode === 'translate' ? (
                        <div style={{ display: 'grid', gap: 6 }}>
                          {shown.map((value) => (
                            <label
                              key={value}
                              style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 12 }}
                            >
                              <span style={{ minWidth: 120, fontWeight: 600 }}>{value}</span>
                              <StyledSelect
                                ariaLabel={`Map ${gap.fieldLabel} value ${value}`}
                                value={resolution.translations[value] ?? ''}
                                placeholder={`Choose ${gap.fieldLabel.toLowerCase()}…`}
                                onChange={(next) =>
                                  updateEnumTranslation(gap.columnIndex, value, next)
                                }
                                options={[
                                  { value: '', label: `Choose ${gap.fieldLabel.toLowerCase()}…` },
                                  ...builtinEnumOptions(gap.target),
                                ]}
                              />
                            </label>
                          ))}
                          {hidden > 0 ? (
                            <span style={{ fontSize: 12, color: 'var(--text3)' }}>
                              and {hidden} more — mapping applies to every matching value in the file
                            </span>
                          ) : null}
                        </div>
                      ) : (
                        <div style={{ fontSize: 12, color: 'var(--text2)', lineHeight: 1.45 }}>
                          Creates a dropdown custom field named {gap.fieldLabel} with{' '}
                          {gap.allDistinct.length} {gap.allDistinct.length === 1 ? 'option' : 'options'}{' '}
                          from this column, and maps the column there instead of Testlane&apos;s built-in{' '}
                          {gap.fieldLabel}.
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            ) : optionReview ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 14, minHeight: 0, flex: '1 1 auto', overflow: 'auto' }}>
                <div className="panel" style={{ padding: 16 }}>
                  <div style={{ fontFamily: 'var(--display)', fontSize: 16, fontWeight: 650 }}>
                    New dropdown options
                  </div>
                  <div style={{ color: 'var(--text3)', fontSize: 12, marginTop: 4, lineHeight: 1.5 }}>
                    These values are not in the field&apos;s option list. Import stays paused until you
                    add them or change the mapping. Nothing has been created yet.
                  </div>
                </div>
                {optionReview.map((gap) => {
                  const shown = gap.missing.slice(0, 40)
                  const hidden = gap.missing.length - shown.length
                  const overCap = gap.missing.length > IMPORT_OPTION_ADDITION_MAX
                  return (
                    <div key={`${gap.header}-${gap.columnIndex}`} className="panel" style={{ padding: '12px 16px' }}>
                      <div style={{ fontWeight: 650, fontSize: 13 }}>
                        {gap.fieldLabel}
                        <span style={{ color: 'var(--text3)', fontWeight: 500 }}> · {gap.header}</span>
                        {gap.shared ? (
                          <span style={{ color: 'var(--text3)', fontWeight: 500 }}>
                            {' '}— organisation field, used by {gap.shared.otherProjectCount} other{' '}
                            {gap.shared.otherProjectCount === 1 ? 'project' : 'projects'}: these values will be added
                            to its options for every project that uses it.
                          </span>
                        ) : null}
                      </div>
                      <div style={{ color: 'var(--text3)', fontSize: 12, margin: '4px 0 8px' }}>
                        {gap.missing.length} missing {gap.missing.length === 1 ? 'value' : 'values'}
                        {overCap ? ` — more than ${IMPORT_OPTION_ADDITION_MAX}, so this import cannot add them` : ''}
                      </div>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                        {shown.map((value) => (
                          <span key={value} className="chip" style={{ cursor: 'default' }}>{value}</span>
                        ))}
                        {hidden > 0 ? (
                          <span style={{ fontSize: 12, color: 'var(--text3)', alignSelf: 'center' }}>
                            and {hidden} more
                          </span>
                        ) : null}
                      </div>
                    </div>
                  )
                })}
              </div>
            ) : (
              // Task 1 (2026-09-17, Riley): summary card + chips + grouped
              // sections instead of stacked paragraphs, reusing the app's
              // existing panel/summary-metric/chip patterns. Raw row-level
              // data moves into a collapsible section (open by default only
              // for small imports) instead of always being on screen.
              <div style={{ display: 'flex', flexDirection: 'column', gap: 14, minHeight: 0, flex: '1 1 auto' }}>
                <div className="panel" style={{ padding: '14px 16px', flexShrink: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 16, flexWrap: 'wrap' }}>
                    <div>
                      <div style={{ fontFamily: 'var(--display)', fontSize: 16, fontWeight: 650 }}>Ready to import</div>
                      <div style={{ color: 'var(--text3)', fontSize: 12, marginTop: 2 }}>
                        Review the summary below, then start the import.
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: 20, flexWrap: 'wrap' }}>
                      <div className="summary-metric"><strong>{rowCount}</strong><span>Rows</span></div>
                      <div className="summary-metric"><strong>{mappedTargets.length}</strong><span>Columns mapped</span></div>
                      {newCustomFields.length > 0 ? (
                        <div className="summary-metric"><strong>{newCustomFields.length}</strong><span>New fields</span></div>
                      ) : null}
                      {migrationMode && ownerNames.length > 0 ? (
                        <div className="summary-metric"><strong>{ownerNames.length}</strong><span>Owners</span></div>
                      ) : null}
                    </div>
                  </div>
                  {migrationMode || splitMarkedSteps ? (
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 12 }}>
                      {migrationMode ? (
                        <span className="chip on" style={{ cursor: 'default' }}>
                          IDs preserved as TC-&lt;id&gt; · default type {TESTINY_TYPE_DEFAULT}
                        </span>
                      ) : null}
                      {splitMarkedSteps ? (
                        <span className="chip on" style={{ cursor: 'default' }}>Split [N] steps</span>
                      ) : null}
                    </div>
                  ) : null}
                </div>

                {newCustomFields.length > 0 ? (() => {
                  // WI-149: staged columns that will reuse an organisation field are listed apart from new fields.
                  const known = fieldMatches?.signature === stagedSignature(newCustomFields) ? fieldMatches.matches : null
                  const reused = known ? newCustomFields.filter((field) => known[field.mappingKey]?.outcome === 'org_field') : []
                  const toCreate = newCustomFields.filter((field) => !reused.includes(field))
                  return (
                    <>
                      {toCreate.length > 0 ? (
                        <div className="panel" style={{ padding: '12px 16px', flexShrink: 0 }}>
                          <div style={{ fontWeight: 650, fontSize: 13, marginBottom: 8 }}>Custom fields to create</div>
                          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                            {toCreate.map((field) => (
                              <span key={field.mappingKey} className="chip" style={{ cursor: 'default' }}>
                                {field.name} · {field.type}
                              </span>
                            ))}
                          </div>
                          <div style={{ color: 'var(--text3)', fontSize: 11, marginTop: 8 }}>
                            {known ? '' : 'Checking whether these fields already exist… '}
                            Multi-Select cells use semicolons between values.
                          </div>
                        </div>
                      ) : null}
                      {reused.length > 0 ? (
                        <div className="panel" style={{ padding: '12px 16px', flexShrink: 0 }}>
                          <div style={{ fontWeight: 650, fontSize: 13, marginBottom: 8 }}>Existing fields this import uses</div>
                          <div style={{ display: 'grid', gap: 6, fontSize: 12 }}>
                            {reused.map((field) => {
                              const match = known?.[field.mappingKey]
                              const others = match?.otherProjectCount ?? 0
                              return (
                                <div key={field.mappingKey}>
                                  <strong>{match?.name ?? field.name}</strong> · {match?.type ?? field.type} — organisation
                                  field on {others} other {others === 1 ? 'project' : 'projects'} ·{' '}
                                  {match?.required ? 'Required (its own setting)' : 'Not required'}
                                  {field.required && !match?.required ? ' · the Required box here does not change it' : ''}
                                </div>
                              )
                            })}
                          </div>
                          <div style={{ color: 'var(--text3)', fontSize: 11, marginTop: 8 }}>
                            Nothing new is created for these: the column&apos;s values go into the existing field, and a
                            value not in its option list is shown for approval before the import starts.
                          </div>
                        </div>
                      ) : null}
                    </>
                  )
                })() : null}

                {migrationMode && ownerNames.length > 0 ? (
                  <div className="panel" style={{ padding: '12px 16px', flexShrink: 0 }}>
                    <div style={{ fontWeight: 650, fontSize: 13, marginBottom: 8 }}>Map owners to Testlane users</div>
                    <div style={{ display: 'grid', gap: 6 }}>
                      {ownerNames.map((name) => (
                        <label key={name} style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 12 }}>
                          <span style={{ minWidth: 160 }}>{name}</span>
                          <StyledSelect
                            ariaLabel={`Map owner ${name}`}
                            value={ownerMap[name] ?? ''}
                            placeholder="Leave unassigned"
                            onChange={(next) =>
                              setOwnerMap((current) => ({ ...current, [name]: next }))
                            }
                            options={[
                              { value: '', label: 'Leave unassigned' },
                              ...members.map((member) => ({ value: member.id, label: member.name })),
                            ]}
                          />
                        </label>
                      ))}
                    </div>
                  </div>
                ) : null}

                <div
                  style={{
                    display: 'flex',
                    gap: 7,
                    fontSize: 11.5,
                    color: 'var(--text2)',
                    background: 'var(--accent-lt)',
                    border: '1px solid var(--border)',
                    borderRadius: 'var(--r-m)',
                    padding: '9px 11px',
                    lineHeight: 1.5,
                    flexShrink: 0,
                  }}
                >
                  <i className="ti ti-info-circle" style={{ fontSize: 12, flexShrink: 0, marginTop: 1 }} aria-hidden />
                  <span>
                    {migrationMode
                      ? 'This is create-only. Preserve test case IDs keeps every row even when the same folder and title repeat. Case IDs stay the identifier. An everyday import still reports a duplicate folder-and-title as an error.'
                      : 'This is create-only. Testlane will not update matching test cases; a duplicate folder-and-title row is reported as an error.'}
                  </span>
                </div>

                <CollapsibleSection
                  title="Row-level preview"
                  meta={rowCount > previewRows.length ? `Showing first ${previewRows.length} of ${rowCount} rows` : `${rowCount} rows`}
                  defaultOpen={rowCount <= PREVIEW_PAGE_SIZE}
                >
                  <div style={{ overflow: 'auto', maxHeight: 260 }}>
                    <table className="tbl" style={{ width: '100%' }}>
                      <thead>
                        <tr>
                          <th>Row</th>
                          {mappedTargets.map((mapping, index) => (
                            <th key={`${mapping.header}-${index}`}>{mappingLabel(mapping)}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {previewSlice.map((_, index) => {
                          const rowIndex = previewStart + index
                          return (
                            <tr key={rowIndex}>
                              <td>{rowIndex + 1}</td>
                              {mappedTargets.map((mapping) => {
                                const value = previewRows[rowIndex]?.[mappings.indexOf(mapping)] || ''
                                return (
                                  <td key={mapping.header}>
                                    {value
                                      ? value
                                      : mapping.target === 'title'
                                        ? <span style={{ color: 'var(--fail)' }}>Missing title</span>
                                        : '—'}
                                  </td>
                                )
                              })}
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>
                  <div style={{ padding: '6px 14px' }}>
                    <PreviewPager
                      page={previewPage}
                      pageCount={previewPageCount}
                      total={previewRows.length}
                      onPage={setPreviewPage}
                    />
                  </div>
                </CollapsibleSection>
              </div>
            )
          ) : null}

          {error && !(importDiscarded && result) ? <div role="alert" style={{ color: 'var(--fail)', fontSize: 12 }}>{error}</div> : null}
        </div>

        <div className="create-foot" style={{ flexWrap: 'wrap' }}>
          {importing ? (
            <button
              type="button"
              className="btn"
              onClick={() => {
                cancelImportRef.current = true
              }}
            >
              Cancel import
            </button>
          ) : result ? (
            (importFailed || result.errors.length > 0) && !rollbackNote && !importDiscarded ? (
              <>
                <ActionHoverCard description="Move cases and folders this import created to the Recycle Bin. Folders that already existed stay.">
                  <button
                    type="button"
                    className="btn btn-danger"
                    disabled={rollingBack}
                    onClick={() => void applyRollback('cases_and_folders')}
                  >
                    Finish and remove new cases and folders
                  </button>
                </ActionHoverCard>
                <ActionHoverCard description="Move cases this import created to the Recycle Bin. Folders stay.">
                  <button
                    type="button"
                    className="btn btn-warn"
                    disabled={rollingBack}
                    onClick={() => void applyRollback('cases')}
                  >
                    Finish and remove new cases
                  </button>
                </ActionHoverCard>
                <ActionHoverCard description="Keep every case and folder this import created.">
                  <button
                    type="button"
                    className="btn btn-p"
                    disabled={rollingBack}
                    onClick={() => void applyRollback('none')}
                  >
                    Finish
                  </button>
                </ActionHoverCard>
              </>
            ) : (
              <button type="button" className="btn btn-p" onClick={close}>Done</button>
            )
          ) : enumReview ? (
            <>
              <button
                type="button"
                className="btn"
                onClick={() => {
                  setEnumReview(null)
                  setStep(2)
                }}
              >
                Change mapping
              </button>
              <button
                type="button"
                className="btn btn-p"
                disabled={checkingOptions || !enumReviewReady(enumReview, enumResolutions)}
                onClick={() => continueEnumReview()}
              >
                {checkingOptions ? 'Checking…' : 'Continue'}
              </button>
            </>
          ) : optionReview ? (
            <>
              <button
                type="button"
                className="btn"
                onClick={() => {
                  setOptionReview(null)
                  setStep(2)
                }}
              >
                Change mapping
              </button>
              <button
                type="button"
                className="btn btn-p"
                disabled={
                  checkingOptions ||
                  optionReview.some((gap) => gap.missing.length > IMPORT_OPTION_ADDITION_MAX)
                }
                onClick={() => void submitImport(optionReview)}
              >
                Create these options and continue
              </button>
            </>
          ) : fromTestiny && step === 1 ? (
            <TestinyImportFooter
              state={testiny}
              canImport={canImport}
              onCancel={guardedClose}
              onStarted={({ jobId, total }) => {
                if (total > 0) setRowCount(total)
                void attachToJob(jobId)
              }}
            />
          ) : (
            <>
              {(step === 2 || step === 3) && !parsing && !checkingOptions && mappingBlockedReason ? (
                <span className="crd-valid" role="status">{mappingBlockedReason}</span>
              ) : null}
              <button
                type="button"
                className="btn"
                onClick={step === 1 ? guardedClose : () => {
                  setOptionReview(null)
                  setStep((step - 1) as 1 | 2)
                }}
              >
                {step === 1 ? 'Cancel' : 'Back'}
              </button>
              {step < 3 ? (
                <button
                  type="button"
                  className="btn btn-p"
                  disabled={
                    parsing ||
                    (step === 1 && (rowCount === 0 || !selectedFile)) ||
                    (step === 2 &&
                      (rowCount === 0 ||
                        !hasTitleMapping ||
                        !stagedFieldsValid ||
                        hasNumericMappingIssues ||
                        hasTypeCollisions ||
                        (migrationMode && !hasExternalIdMapping)))
                  }
                  onClick={() => {
                    if (step === 1 && rowCount === 0) {
                      setError((prev) => prev || 'Choose a CSV file before continuing.')
                      return
                    }
                    setStep((step + 1) as 2 | 3)
                  }}
                >
                  {parsing ? 'Reading…' : 'Next'}
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn-p"
                  disabled={
                    checkingOptions ||
                    !canImport ||
                    !hasTitleMapping ||
                    !stagedFieldsValid ||
                    hasNumericMappingIssues ||
                    hasTypeCollisions ||
                    rowCount === 0 ||
                    (migrationMode && !hasExternalIdMapping)
                  }
                  onClick={() => void submitImport()}
                >
                  {checkingOptions ? 'Checking options…' : `Import ${rowCount} rows`}
                </button>
              )}
            </>
          )}
        </div>
        <DialogResizeHandles dialog={dialog} />
      </div>
    </div>
  )
}
