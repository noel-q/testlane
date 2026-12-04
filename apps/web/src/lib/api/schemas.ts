import { z } from 'zod'
import { IMPORT_BATCH_MAX_ROWS, MAX_CASE_STEPS, MAX_CASE_STEPS_MESSAGE } from '@testlane/db/import/limits'
import {
  AUTOMATION_FIELD_NAME_PATTERN,
  AUTOMATION_FIELD_VALUE_MAX,
  AUTOMATION_MAX_FIELDS,
  AUTOMATION_RUN_NAME_MAX,
  AUTOMATION_SOURCE_PATTERN,
  JSON_DETAIL_MAX,
  JSON_ATTACHMENTS_PER_POST,
  JSON_ATTACHMENTS_PER_RESULT,
  JSON_ERROR_MAX,
  JSON_KEY_MAX,
  JSON_MAX_RESULTS,
  JSON_PATH_ITEM_MAX,
  JSON_PATH_MAX_ITEMS,
  JSON_TITLE_MAX,
} from '@testlane/db/automation/limits'
import type { JsonResultsInput } from '@testlane/db/automation/json'
import {
  CASE_FIELD_IDS,
  MAX_CONDITION_VALUE_LENGTH,
  MAX_CONDITIONS_PER_GROUP,
  MAX_CUSTOM_FIELD_CONDITIONS,
  MAX_FILTER_GROUPS,
  getCaseField,
} from '@testlane/db/predicates'
import { CASE_TEMPLATES } from '@testlane/db/case-template'
import { TESTINY_SELECTION_MAX_CASES, TESTINY_SELECTION_MAX_FOLDERS } from '@testlane/db/testiny/selection'
import { TESTINY_INCLUDE_PARTS, type TestinyIncludePart } from '@testlane/db/testiny/include'
import {
  IMPACTS,
  PRIORITIES,
  SUPPORT_CATEGORY_KEYS,
  SUPPORT_LIMITS,
  SUPPORT_QUEUES,
  SUPPORT_SCOPES,
  SUPPORT_SUBCATEGORY_KEYS,
  SUPPORT_TIERS,
  TICKET_KINDS,
  TICKET_LINK_KINDS,
  TICKET_LINK_RELATIONS,
  TICKET_LINK_TARGET_TYPES,
  TICKET_STATES,
  URGENCIES,
  WAITING_REASONS,
} from '@testlane/db/support/contract'

const ulid = z.string().length(26, 'Expected a 26-character ULID')

/**
 * WI-90: the importer's source id on a create (and as a list filter). Import-only: the service refuses it
 * without the import permission. Not the CSV import row's `externalId` (`importCaseRowSchema`).
 */
const externalRefFields = {
  externalSource: z.string().trim().regex(/^[a-z0-9_-]{1,32}$/, 'externalSource must be 1-32 lowercase letters, digits, - or _.').optional(),
  externalId: z.string().trim().min(1).max(64).optional(),
}
/**
 * WI-94: an import's original date, ISO 8601 with an offset or `Z` (shape only: the service refuses
 * anything more than 5 minutes in the future with INVALID_IMPORT_DATE). Import-only wherever it appears.
 */
const importDate = z.string().datetime({ offset: true })

/** WI-94: an import's original author and dates on a create. Import-only; the author need only exist in the org. */
const importAuthorFields = {
  createdAt: importDate.optional(),
  createdBy: ulid.optional(),
  updatedAt: importDate.optional(),
}

const bothOrNeither = (body: { externalSource?: string; externalId?: string }) =>
  (body.externalSource === undefined) === (body.externalId === undefined)
const BOTH_OR_NEITHER = { message: 'externalSource and externalId must be sent together.' }

/** `?externalSource=…&externalId=…` on a list route, parsed apart from the route's own query schema. */
export const externalRefQuerySchema = z.object(externalRefFields).refine(bothOrNeither, BOTH_OR_NEITHER)

/** The list filter from a route's search params: the pair, or undefined when neither is sent (400 for one alone). */
export function parseExternalRefQuery(searchParams: URLSearchParams): { externalSource: string; externalId: string } | undefined {
  const query = externalRefQuerySchema.parse({
    externalSource: searchParams.get('externalSource') ?? undefined,
    externalId: searchParams.get('externalId') ?? undefined,
  })
  return query.externalSource !== undefined && query.externalId !== undefined
    ? { externalSource: query.externalSource, externalId: query.externalId }
    : undefined
}

/**
 * WI-127: `GET …/folders?view=`: absent = every field (scripts and the importer); `tree` = `{ id, parentId, name,
 * caseCount }` rows; `counts` = `{ counts: { [folderId]: n } }`. A view can't be combined with the
 * `externalSource` / `externalId` filter, which answers in the full shape only.
 */
export const folderListViewSchema = z.enum(['tree', 'counts'])
export type FolderListView = z.infer<typeof folderListViewSchema>

export function parseFolderListQuery(searchParams: URLSearchParams): {
  view?: FolderListView
  externalRef?: { externalSource: string; externalId: string }
} {
  const rawView = searchParams.get('view')
  const view = rawView === null ? undefined : folderListViewSchema.parse(rawView)
  const externalRef = parseExternalRefQuery(searchParams)
  if (view && externalRef) {
    throw new z.ZodError([
      { code: z.ZodIssueCode.custom, path: ['view'], message: 'view cannot be combined with externalSource and externalId' },
    ])
  }
  return { view, externalRef }
}

/** BUG-169: the counts the person confirmed; a reset refuses unless they still match (RESET_COUNTS_CHANGED). */
const resetCount = z.number().int().min(0)
export const workspaceResetBodySchema = z.object({
  confirmedCounts: z.object({
    projects: resetCount,
    testCases: resetCount,
    testRuns: resetCount,
    testPlans: resetCount,
    folders: resetCount,
    users: resetCount,
  }),
})

/** BUG-169: `GET /api/admin/reset/preview?scope=full|test-data|project&projectId=…`. */
export const workspaceResetPreviewQuerySchema = z.discriminatedUnion('scope', [
  z.object({ scope: z.literal('full') }),
  z.object({ scope: z.literal('test-data') }),
  z.object({ scope: z.literal('project'), projectId: ulid }),
])

const automationResultsQuerySchema = z
  .object({
    source: z.string().regex(AUTOMATION_SOURCE_PATTERN, 'source must be 1-32 lowercase letters, digits, - or _.'),
    run: z.string().trim().min(1).max(AUTOMATION_RUN_NAME_MAX).optional(),
    format: z.string().min(1).default('junit'),
    fields: z
      .record(
        z.string().regex(AUTOMATION_FIELD_NAME_PATTERN, 'A field name must be 1-32 lowercase letters, digits or _.'),
        z.string().trim().min(1).max(AUTOMATION_FIELD_VALUE_MAX),
      )
      .refine((fields) => Object.keys(fields).length <= AUTOMATION_MAX_FIELDS, {
        message: `At most ${AUTOMATION_MAX_FIELDS} field.<name> parameters.`,
      }),
  })
  .strict()

export type AutomationResultsQuery = z.infer<typeof automationResultsQuerySchema>

/**
 * VF-40: `POST /api/projects/{projectId}/automation/results`'s query: `source`, `run`, `format` and any number of
 * `field.<name>=<value>`. Any other parameter, or one sent twice, is a validation error (400).
 */
export function parseAutomationResultsQuery(searchParams: URLSearchParams): AutomationResultsQuery {
  const query: Record<string, unknown> = {}
  const fields: Record<string, string> = {}
  const seen = new Set<string>()
  const issues: z.ZodIssue[] = []
  for (const [key, value] of searchParams) {
    if (seen.has(key)) issues.push({ code: 'custom', path: [key], message: `${key} was sent more than once.` })
    seen.add(key)
    if (key.startsWith('field.')) fields[key.slice('field.'.length)] = value
    else if (key === 'source' || key === 'run' || key === 'format') query[key] = value
    else issues.push({ code: 'custom', path: [key], message: `Unknown parameter ${key}: use source, run, format or field.<name>.` })
  }
  if (issues.length > 0) throw new z.ZodError(issues)
  return automationResultsQuerySchema.parse({ ...query, fields })
}

/**
 * WI-158a (A1): with `format=json` the query carries only `format`; everything else goes in the body. Returns
 * whether this is a JSON post; any other parameter on one is a validation error (400).
 */
export function isJsonAutomationQuery(searchParams: URLSearchParams): boolean {
  if (searchParams.get('format') !== 'json') return false
  const issues: z.ZodIssue[] = []
  for (const key of new Set(searchParams.keys())) {
    if (key === 'format') {
      if (searchParams.getAll('format').length > 1) issues.push({ code: 'custom', path: [key], message: 'format was sent more than once.' })
      continue
    }
    issues.push({ code: 'custom', path: [key], message: `Unknown parameter ${key}: with format=json, put source, run and fields in the body.` })
  }
  if (issues.length > 0) throw new z.ZodError(issues)
  return true
}

const automationFieldName = z.string().regex(AUTOMATION_FIELD_NAME_PATTERN, 'A field name must be 1-32 lowercase letters, digits or _.')
const automationFieldValue = z.string().trim().min(1).max(AUTOMATION_FIELD_VALUE_MAX)

const automationJsonResultSchema = z
  .object({
    key: z.string().trim().min(1).max(JSON_KEY_MAX).optional(),
    title: z.string().trim().min(1).max(JSON_TITLE_MAX).optional(),
    path: z.array(z.string().trim().min(1).max(JSON_PATH_ITEM_MAX)).max(JSON_PATH_MAX_ITEMS).optional(),
    status: z.enum(['passed', 'pass', 'failed', 'fail', 'blocked', 'skipped', 'skip', 'passed_warn']),
    ts: z.number().finite().optional(),
    duration: z.number().finite().min(0).optional(),
    error: z.string().max(JSON_ERROR_MAX).optional(),
    detailMessage: z.string().max(JSON_DETAIL_MAX).optional(),
    errorLocation: z
      .object({
        file: z.string().max(1000).optional(),
        line: z.number().int().min(0).optional(),
        column: z.number().int().min(0).optional(),
        step: z.string().max(1000).optional(),
      })
      .strict()
      .optional(),
    steps: z.array(z.unknown()).optional(),
    attachments: z
      .array(
        z
          .object({
            refId: z.string().max(255).optional(),
            // A11: a file name, not a path.
            file: z
              .string()
              .trim()
              .min(1)
              .max(255)
              .refine((file) => !/[\\/]/.test(file), { message: 'file is a file name, without / or \\.' }),
            size: z.number().int().min(1),
            contentType: z.string().trim().min(1).max(255).optional(),
          })
          .strict(),
      )
      .max(JSON_ATTACHMENTS_PER_RESULT)
      .optional(),
    fields: z.array(z.string()).optional(),
  })
  .strict()
  .refine((result) => result.key !== undefined || result.title !== undefined, { message: 'A result needs key or title.' })

/**
 * WI-158a (A1): `POST …/automation/results?format=json`'s body. Strict at every level, so a misspelt member is a 400
 * naming it. Testiny's `runGroupBy`, `runTitlePattern`, `milestoneId` and `fieldNames` are aliases (folded into
 * `run` and `fields` by normaliseAutomationJsonBody); its `projectId`, `useServerTime`, `noSourceCreate` and
 * `noFieldCreate` are accepted and ignored.
 */
export const automationJsonBodySchema = z
  .object({
    source: z.string().regex(AUTOMATION_SOURCE_PATTERN, 'source must be 1-32 lowercase letters, digits, - or _.'),
    target: z.enum(['automated', 'cases']).default('automated'),
    run: z
      .object({
        id: ulid.optional(),
        title: z.string().trim().min(1).max(AUTOMATION_RUN_NAME_MAX).optional(),
        titlePattern: z.string().trim().min(1).max(AUTOMATION_RUN_NAME_MAX).optional(),
        key: z.array(automationFieldName).min(1).max(10).optional(),
        milestoneId: ulid.optional(),
        complete: z.boolean().optional(),
      })
      .strict()
      .optional(),
    fields: z
      .record(automationFieldName, automationFieldValue)
      .refine((fields) => Object.keys(fields).length <= AUTOMATION_MAX_FIELDS, { message: `At most ${AUTOMATION_MAX_FIELDS} fields.` })
      .optional(),
    results: z.array(automationJsonResultSchema).min(1).max(JSON_MAX_RESULTS),
    // Testiny's names, accepted as aliases.
    runGroupBy: z.array(automationFieldName).min(1).max(10).optional(),
    runTitlePattern: z.string().trim().min(1).max(AUTOMATION_RUN_NAME_MAX).optional(),
    milestoneId: ulid.optional(),
    fieldNames: z.array(automationFieldName).min(1).max(AUTOMATION_MAX_FIELDS).optional(),
    // Testiny's, accepted and ignored.
    projectId: z.unknown().optional(),
    useServerTime: z.unknown().optional(),
    noSourceCreate: z.unknown().optional(),
    noFieldCreate: z.unknown().optional(),
  })
  .strict()
  .superRefine((body, ctx) => {
    const both = (alias: string, name: string, a: unknown, b: unknown) => {
      if (a !== undefined && b !== undefined) ctx.addIssue({ code: 'custom', path: [alias], message: `Send ${alias} or ${name}, not both.` })
    }
    both('runGroupBy', 'run.key', body.runGroupBy, body.run?.key)
    both('runTitlePattern', 'run.titlePattern', body.runTitlePattern, body.run?.titlePattern)
    both('milestoneId', 'run.milestoneId', body.milestoneId, body.run?.milestoneId)
    both('fieldNames', 'fields', body.fieldNames, body.fields)
    // WI-158a (A11): at most 1,000 files a post; and a run closed by the post could no longer take its uploads.
    const files = body.results.reduce((n, result) => n + (result.attachments?.length ?? 0), 0)
    if (files > JSON_ATTACHMENTS_PER_POST) {
      ctx.addIssue({ code: 'custom', path: ['results'], message: `At most ${JSON_ATTACHMENTS_PER_POST} attachments a post (${files} sent).` })
    }
    if (files > 0 && body.run?.complete === true) {
      ctx.addIssue({
        code: 'custom',
        path: ['run', 'complete'],
        message: 'A post with attachments cannot close its run: upload the files, then close the run with POST /api/projects/{projectId}/automation/runs/complete.',
      })
    }
    // WI-158a (A7): run.id and run.key both pick the run.
    if (body.run?.id !== undefined && (body.run.key ?? body.runGroupBy) !== undefined) {
      ctx.addIssue({ code: 'custom', path: ['run', 'key'], message: 'Send run.id or run.key, not both.' })
    }
    // WI-158a (A6): target=cases names existing cases by their key, so every result needs one (the first 20 named).
    if (body.target === 'cases') {
      let named = 0
      for (const [i, result] of body.results.entries()) {
        if (result.key !== undefined) continue
        ctx.addIssue({ code: 'custom', path: ['results', i, 'key'], message: 'With target "cases" every result needs key, a case key such as TC-1234.' })
        if (++named >= 20) break
      }
    }
    if (body.fieldNames) {
      const values = body.results[0]?.fields ?? []
      if (values.length > body.fieldNames.length) {
        ctx.addIssue({ code: 'custom', path: ['results', 0, 'fields'], message: 'More field values than fieldNames.' })
      }
      for (const [i, value] of values.entries()) {
        if (value.trim().length > AUTOMATION_FIELD_VALUE_MAX) {
          ctx.addIssue({ code: 'custom', path: ['results', 0, 'fields', i], message: `A field value is at most ${AUTOMATION_FIELD_VALUE_MAX} characters.` })
        }
      }
    }
  })

export type AutomationJsonBody = z.infer<typeof automationJsonBodySchema>

/** The JSON body as the ingest takes it: aliases folded into `run` and `fields`, the results for parseJsonResults. */
export interface NormalisedAutomationJsonBody {
  source: string
  target: 'automated' | 'cases'
  runName?: string
  runOptions: { id?: string; key?: string[]; titlePattern?: string; milestoneId?: string; complete?: boolean }
  fields: Record<string, string>
  input: JsonResultsInput
}

export function normaliseAutomationJsonBody(body: AutomationJsonBody): NormalisedAutomationJsonBody {
  const run = body.run ?? {}
  const fields: Record<string, string> = { ...(body.fields ?? {}) }
  if (body.fieldNames) {
    // Testiny: each result carries the values of `fieldNames`, in order; the first result's are the run's.
    const values = body.results[0]?.fields ?? []
    for (const [i, name] of body.fieldNames.entries()) {
      const value = values[i]?.trim()
      if (value) fields[name] = value
    }
  }
  const runOptions: NormalisedAutomationJsonBody['runOptions'] = {}
  if (run.id !== undefined) runOptions.id = run.id
  const key = run.key ?? body.runGroupBy
  if (key !== undefined) runOptions.key = key
  const titlePattern = run.titlePattern ?? body.runTitlePattern
  if (titlePattern !== undefined) runOptions.titlePattern = titlePattern
  const milestoneId = run.milestoneId ?? body.milestoneId
  if (milestoneId !== undefined) runOptions.milestoneId = milestoneId
  if (run.complete !== undefined) runOptions.complete = run.complete
  return {
    source: body.source,
    target: body.target,
    ...(run.title !== undefined ? { runName: run.title } : {}),
    runOptions,
    fields,
    input: { results: body.results },
  }
}

/**
 * WI-158a (A9): `POST /api/projects/{projectId}/automation/runs/complete`: the runs to close by id (1-100), or the run
 * holding a source's key values.
 */
export const automationCompleteBodySchema = z.union([
  z.object({ runIds: z.array(ulid).min(1).max(100) }).strict(),
  z
    .object({
      source: z.string().regex(AUTOMATION_SOURCE_PATTERN, 'source must be 1-32 lowercase letters, digits, - or _.'),
      key: z
        .record(automationFieldName, automationFieldValue)
        .refine((key) => Object.keys(key).length >= 1 && Object.keys(key).length <= 10, { message: 'key names 1-10 fields.' }),
    })
    .strict(),
])

/** Query-string flags. `z.coerce.boolean()` treats the string `"false"` as true. */
const queryFlag = z
  .enum(['true', 'false', '1', '0'])
  .optional()
  .transform((value) => (value === undefined ? undefined : value === 'true' || value === '1'))

/** large-project-pickers task-05: a re-run the server builds from its source run's members. */
const rerunStatus = z
  .enum(['not_run', 'pass', 'fail', 'blocked', 'skip', 'skipped'])
  .transform((value) => (value === 'skipped' ? ('skip' as const) : value))
const rerunBodySchema = z.object({
  sourceRunId: ulid,
  statuses: z.array(rerunStatus).max(5).optional(),
  includeTestRunCaseIds: z.array(ulid).max(5000, 'A re-run can pick at most 5,000 single cases.').optional(),
  excludeTestRunCaseIds: z.array(ulid).max(5000, 'A re-run can leave out at most 5,000 single cases.').optional(),
  keepAssignees: z.boolean(),
})

export const createRunBodySchema = z.object({
  projectId: ulid,
  // Optional since the ad-hoc-runs change — without it, caseIds is required
  // (enforced by the service with a 400 PLAN_EMPTY).
  testPlanId: ulid.optional(),
  name: z.string().trim().min(1).max(500).optional(),
  description: z.string().max(65535).nullable().optional(),
  environment: z.string().trim().min(1).max(100).optional(),
  assigneeIds: z.array(ulid).optional(),
  caseIds: z.array(ulid).optional(),
  /** Ad-hoc folder scope when caseIds is omitted. */
  folderId: z.union([ulid, z.literal('__unfiled__')]).optional(),
  /** Re-run lineage (mvp-completion task-02). */
  parentRunId: ulid.nullable().optional(),
  /** When set, a large create is queued as jobType run_duplicate. */
  duplicateOf: ulid.optional(),
  ...externalRefFields,
  /** WI-94: import-only original author (row and 'created' events) and dates; `createdAt` is the spawn time. */
  authorId: ulid.optional(),
  createdAt: importDate.optional(),
  updatedAt: importDate.optional(),
  /** WI-100: a milestone of the project (not import-only). */
  milestoneId: ulid.nullable().optional(),
  /** large-project-pickers task-05: build a re-run on the server; exclusive with the other case sources. */
  rerun: rerunBodySchema.optional(),
})
  .refine(bothOrNeither, BOTH_OR_NEITHER)
  .refine(
    (body) =>
      !body.rerun ||
      (body.caseIds === undefined && !body.testPlanId && body.folderId === undefined && body.parentRunId == null && !body.duplicateOf),
    { message: 'rerun cannot be combined with caseIds, testPlanId, folderId, parentRunId or duplicateOf.' },
  )

const scheduleCadence = z.enum(['once', 'daily', 'weekly', 'monthly'])

export const createScheduledRunBodySchema = z.object({
  name: z.string().trim().min(1).max(500),
  testPlanId: ulid.nullable().optional(),
  cadence: scheduleCadence,
  nextFireAt: z.coerce.date(),
  defaultAssignee: ulid.nullable().optional(),
  active: z.boolean().optional(),
})

export type CreateScheduledRunBody = z.infer<typeof createScheduledRunBodySchema>

export const updateScheduledRunBodySchema = z.object({
  name: z.string().trim().min(1).max(500).optional(),
  cadence: scheduleCadence.optional(),
  nextFireAt: z.coerce.date().optional(),
  defaultAssignee: ulid.nullable().optional(),
  active: z.boolean().optional(),
})

export type UpdateScheduledRunBody = z.infer<typeof updateScheduledRunBodySchema>

const savedCaseFilterStateSchema = z.object({
  statusChip: z.string().max(40).optional(),
  conditions: z
    .array(
      z.object({
        field: z.string().min(1).max(100),
        operator: z.string().min(1).max(40),
        value: z.string().max(MAX_CONDITION_VALUE_LENGTH),
      }),
    )
    .max(MAX_CONDITIONS_PER_GROUP)
    .optional(),
  groups: z
    .array(
      z.object({
        conditions: z
          .array(
            z.object({
              field: z.string().min(1).max(100),
              operator: z.string().min(1).max(40),
              value: z.string().max(MAX_CONDITION_VALUE_LENGTH),
            }),
          )
          .max(MAX_CONDITIONS_PER_GROUP),
      }),
    )
    .max(MAX_FILTER_GROUPS)
    .optional(),
  keyword: z.string().max(200).optional(),
})

export const createSavedFilterBodySchema = z.object({
  viewContext: z.enum(['cases', 'runs', 'plans', 'audit']),
  name: z.string().trim().min(1).max(255),
  filterState: z
    .object({
      caseFilter: savedCaseFilterStateSchema.optional(),
      runFilter: z.unknown().optional(),
    })
    .passthrough(),
})

export type CreateSavedFilterBody = z.infer<typeof createSavedFilterBodySchema>

export const renameSavedFilterBodySchema = z.object({
  name: z.string().trim().min(1).max(255),
})

export type RenameSavedFilterBody = z.infer<typeof renameSavedFilterBodySchema>

export const upsertDashboardLayoutBodySchema = z.object({
  order: z.array(z.string().trim().min(1).max(100)),
  hidden: z.array(z.string().trim().min(1).max(100)).default([]),
  grid: z.array(
    z.object({
      i: z.string().trim().min(1).max(100),
      x: z.number().int().min(0),
      y: z.number().int().min(0),
      w: z.number().int().min(1).max(12),
      h: z.number().int().min(1).max(24),
      minW: z.number().int().min(1).max(12),
      minH: z.number().int().min(1).max(24),
    }),
  ).default([]),
})

export type UpsertDashboardLayoutBody = z.infer<typeof upsertDashboardLayoutBodySchema>

export const createDashboardPresetBodySchema = upsertDashboardLayoutBodySchema.extend({
  name: z.string().trim().min(1).max(255),
})

export type CreateDashboardPresetBody = z.infer<typeof createDashboardPresetBodySchema>

export const renameDashboardPresetBodySchema = z.object({
  name: z.string().trim().min(1).max(255),
})

export type RenameDashboardPresetBody = z.infer<typeof renameDashboardPresetBodySchema>

/** WI-134: the project's policy overrides; each key optional, only known keys and values (400 otherwise). */
const projectPolicyValueSchema = z.enum(['inherit', 'unlimited', 'never', 'admins_only'])

export const updateProjectSettingsBodySchema = z.object({
  settings: z
    .object({
      allowReopeningTestRuns: projectPolicyValueSchema.optional(),
      allowReopeningMilestones: projectPolicyValueSchema.optional(),
      allowEditingTestResults: projectPolicyValueSchema.optional(),
      reportLogo: z.enum(['inherit', 'override']).optional(),
    })
    .strict(),
})

export type UpdateProjectSettingsBody = z.infer<typeof updateProjectSettingsBodySchema>

export type CreateRunBody = z.infer<typeof createRunBodySchema>

/**
 * WI-94: an import's original executor and time on a result, import-only. Both or neither, and never with
 * `not_run` (a cleared result has no executor).
 */
const importExecutedFields = {
  executedAt: importDate.optional(),
  executedBy: ulid.optional(),
}
function refineImportExecuted(body: { status?: string; executedAt?: string; executedBy?: string }, ctx: z.RefinementCtx): void {
  if ((body.executedAt === undefined) !== (body.executedBy === undefined)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'executedAt and executedBy must be sent together.', path: ['executedAt'] })
  }
  if (body.status === 'not_run' && (body.executedAt !== undefined || body.executedBy !== undefined)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'A not_run result has no executedAt or executedBy.', path: ['status'] })
  }
}

/**
 * BUG-468: `status` may be left out for a comment-only write (a note), which changes only the comment and keeps the
 * result, its executor, time and duration; such a body needs `comment` and takes no import fields.
 */
export const updateCaseResultBodySchema = z.object({
  status: z
    .enum([
      'not_run',
      'pass',
      'fail',
      'blocked',
      'skip',
      'skipped',
    ])
    .optional(),
  comment: z.string().max(65535).nullable().optional(),
  ...importExecutedFields,
}).superRefine((body, ctx) => {
  if (body.status === undefined) {
    if (body.comment === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Send status, or comment to change only the note.', path: ['status'] })
    }
    if (body.executedAt !== undefined || body.executedBy !== undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'executedAt and executedBy need a status: a comment-only write keeps the result.', path: ['executedAt'] })
    }
    return
  }
  refineImportExecuted(body, ctx)
})

export type UpdateCaseResultBody = z.infer<typeof updateCaseResultBodySchema>

// Per-step result (new-tables candidate, Phase A). Same status enum as the
// case-level result body (including the 'skipped' alias). stepSnapshotId comes
// from the route segment, not the body.
export const stepResultBodySchema = z.object({
  status: z.enum([
    'not_run',
    'pass',
    'fail',
    'blocked',
    'skip',
    'skipped',
  ]),
  comment: z.string().max(65535).nullable().optional(),
  ...importExecutedFields,
}).superRefine(refineImportExecuted)

export type StepResultBody = z.infer<typeof stepResultBodySchema>

/**
 * POST …/runs/{runId}/cases/{runCaseId}/events/import (WI-95): a run case's status history, oldest first
 * (equal times keep list order), 1–500 items. Import-only endpoint.
 */
export const importRunCaseEventsBodySchema = z.object({
  items: z
    .array(
      z.object({
        status: z.enum(['not_run', 'pass', 'fail', 'blocked', 'skip', 'skipped']),
        actorId: ulid,
        at: importDate,
      }),
    )
    .min(1)
    .max(500),
}).superRefine((body, ctx) => {
  for (let i = 1; i < body.items.length; i += 1) {
    if (Date.parse(body.items[i]!.at) < Date.parse(body.items[i - 1]!.at)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Items must be in ascending at order (oldest first).',
        path: ['items', i, 'at'],
      })
      return
    }
  }
})

export type ImportRunCaseEventsBody = z.infer<typeof importRunCaseEventsBodySchema>

/**
 * POST …/runs/{runId}/cases/{runCaseId}/comments (WI-97): one comment in the run case's list. `createdAt`,
 * `authorId` and the external ID pair are import-only.
 */
export const createRunCaseCommentBodySchema = z.object({
  content: z.string().trim().min(1).max(65535),
  createdAt: importDate.optional(),
  authorId: ulid.optional(),
  ...externalRefFields,
}).refine(bothOrNeither, BOTH_OR_NEITHER)

export type CreateRunCaseCommentBody = z.infer<typeof createRunCaseCommentBodySchema>

const runStatus = z.enum(['active', 'sealed', 'archived'])

export const listRunsQuerySchema = z.object({
  projectId: ulid,
  status: runStatus.optional(),
  limit: z.coerce.number().int().min(1).max(100).optional().default(20),
  /** RUNS-26: page backward by createdAt, same convention as listAuditLogQuerySchema. */
  before: z.coerce.date().optional(),
  /** WI-49: the last row's id; with `before`, the cursor is strict on (createdAt, id). */
  beforeId: ulid.optional(),
  /** WI-158a: only runs with exactly this title (trimmed, case-insensitive). */
  title: z.string().trim().min(1).max(500).optional(),
})

export type ListRunsQuery = z.infer<typeof listRunsQuerySchema>

export const getRunDetailQuerySchema = z.object({
  projectId: ulid,
})

export type GetRunDetailQuery = z.infer<typeof getRunDetailQuerySchema>

/** WI-158b: `GET /api/runs/:runId/cases/:runCaseId/attempts`; `before` is an attempt number (the page's last). */
export const listRunCaseAttemptsQuerySchema = z.object({
  projectId: ulid,
  before: z.coerce.number().int().min(1).optional(),
})

// WI-158a: `title` is the run list's filter only (GET /api/runs), not the summaries'.
export const listRunSummariesQuerySchema = listRunsQuerySchema.omit({ title: true }).extend({
  q: z.string().trim().max(200).optional(),
  /** WI-158b (P17): `true` only automated runs, `false` only manual ones. */
  automated: queryFlag,
  /** WI-158b (P17): only automated runs of this source. */
  source: z.string().regex(AUTOMATION_SOURCE_PATTERN, 'source must be 1-32 lowercase letters, digits, - or _.').optional(),
  /** N-WI-21 task-03: only the runs of this milestone. */
  milestoneId: ulid.optional(),
})

export type ListRunSummariesQuery = z.infer<typeof listRunSummariesQuerySchema>

const runMembershipResult = z
  .enum(['not_run', 'pass', 'fail', 'blocked', 'skip', 'skipped'])
  .transform((value) => value === 'skipped' ? 'skip' as const : value)

/** WI-190: any whole number 1-250 (the app sends 50, 100 or 250); default 250. */
const runMembershipPageSize = z.preprocess(
  (value) => value === undefined ? undefined : Number(value),
  z.number().int().min(1).max(250).optional().default(250),
)

export const listRunMembershipsQuerySchema = z.object({
  projectId: ulid,
  limit: runMembershipPageSize,
  offset: z.coerce.number().int().min(0).optional().default(0),
  quickStatus: runMembershipResult.optional(),
  /** One status, or a comma-separated list (large-project-pickers task-05). */
  result: z.preprocess(
    (value) => (typeof value === 'string' && value.includes(',') ? value.split(',').map((v) => v.trim()) : value),
    z.union([runMembershipResult, z.array(runMembershipResult).min(1).max(6)]).optional(),
  ),
  assignedTo: z.union([ulid, z.literal('__unassigned__')]).optional(),
  priority: z.enum(['critical', 'high', 'medium', 'low']).optional(),
  type: z.enum(['functional', 'smoke', 'regression', 'integration', 'security']).optional(),
  q: z.string().trim().max(200).optional(),
})

export type ListRunMembershipsQuery = z.infer<typeof listRunMembershipsQuerySchema>

/** `GET /api/runs/:runId/rerun-preview` (large-project-pickers task-05). */
export const rerunPreviewQuerySchema = z.object({ projectId: ulid })

export const locateRunMembershipQuerySchema = listRunMembershipsQuerySchema
  .omit({ offset: true })
  .extend({
    caseKey: z.string().trim().min(1).max(20),
  })

export type LocateRunMembershipQuery = z.infer<typeof locateRunMembershipQuerySchema>

// PATCH /api/runs/[runId] — Phase 4 (mvp-backend). projectId in the body per
// the /api/runs/* family's flat convention (not a nested route segment).
export const updateRunBodySchema = z.object({
  projectId: ulid,
  status: z.enum(['active', 'sealed', 'archived']).optional(),
  title: z.string().trim().min(1).max(500).optional(),
  description: z.string().max(65535).nullable().optional(),
  dueDate: z.coerce.date().nullable().optional(),
  /** WI-94: import-only original seal (only with `status: 'sealed'`). */
  sealedAt: importDate.optional(),
  sealedBy: ulid.optional(),
  updatedAt: importDate.optional(),
  /** WI-100: link the run to a milestone of its project, or null to unlink (not import-only). */
  milestoneId: ulid.nullable().optional(),
}).refine(
  (body) => body.status === 'sealed' || (body.sealedAt === undefined && body.sealedBy === undefined && body.updatedAt === undefined),
  { message: 'sealedAt, sealedBy and updatedAt are only allowed with status sealed.', path: ['status'] },
)

export type UpdateRunBody = z.infer<typeof updateRunBodySchema>

export const recycleRunBodySchema = z.object({
  projectId: ulid,
})

export type RecycleRunBody = z.infer<typeof recycleRunBodySchema>

/** RUNS-14: real server-side add-cases-to-run. */
/** Folder subtree, Unfiled, or the whole project. Server resolves the case set. */
export const caseBulkScopeSchema = z.union([
  z.literal('project'),
  z.object({
    folderId: z.union([ulid, z.literal('__unfiled__'), z.null()]),
  }),
])

export type CaseBulkScope = z.infer<typeof caseBulkScopeSchema>

/**
 * large-project-pickers task-01: a case picker's selection, scopes plus picked and unpicked case ids. The
 * caps (200 scopes, 5,000 ids each) are refused with a 400, never cut short. Unfiled is `folderId: null`.
 */
const caseSelectionScopeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('project') }),
  z.object({ kind: z.literal('folder'), folderId: ulid.nullable(), includeSubfolders: z.boolean() }),
  z.object({ kind: z.literal('search'), q: z.string().trim().min(1).max(200), folderId: ulid.nullable().optional() }),
])

export const caseSelectionSchema = z.object({
  scopes: z.array(caseSelectionScopeSchema).max(200, 'A selection can hold at most 200 scopes.'),
  includeIds: z.array(ulid).max(5000, 'A selection can hold at most 5,000 picked cases. Select a folder or the search results instead.'),
  excludeIds: z.array(ulid).max(5000, 'A selection can hold at most 5,000 unpicked cases. Select a smaller folder instead.'),
})

export type CaseSelectionBody = z.infer<typeof caseSelectionSchema>

/** `GET /api/projects/:projectId/cases/picker` (task-01). */
export const pickerCasesQuerySchema = z.object({
  folderId: z.union([ulid, z.literal('__unfiled__')]).optional(),
  q: z.string().trim().max(200).optional(),
  excludeRunId: ulid.optional(),
  limit: z.coerce.number().int().min(1).max(250).optional(),
  offset: z.coerce.number().int().min(0).optional(),
})

/** `POST /api/projects/:projectId/cases/picker/by-ids` (plan-tree-picker task-01): ids as a Static query stores them. */
export const pickerCasesByIdsBodySchema = z.object({ ids: z.array(z.string().min(1).max(200)).min(1).max(250) })

/** `GET /api/projects/:projectId/cases/picker/counts` (task-01). */
export const pickerCountsQuerySchema = z.object({ excludeRunId: ulid.optional() })

/** `POST /api/runs/:runId/cases/preview` (task-01). `blockedIds` (BUG-423): also return the blocked ids, up to 5,001. */
export const addSelectionPreviewBodySchema = z.object({
  projectId: ulid,
  selection: caseSelectionSchema,
  blockedIds: z.boolean().optional(),
})

function exactlyOneCaseIdsOrScope(
  body: { caseIds?: string[]; scope?: CaseBulkScope },
  ctx: z.RefinementCtx,
) {
  const hasIds = Array.isArray(body.caseIds) && body.caseIds.length > 0
  const hasScope = body.scope !== undefined
  if (hasIds === hasScope) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Exactly one of caseIds or scope is required.',
    })
  }
}

export const addCasesToRunBodySchema = z
  .object({
    projectId: ulid,
    caseIds: z.array(ulid).min(1).optional(),
    scope: caseBulkScopeSchema.optional(),
    /** large-project-pickers task-02: the case picker's selection. */
    selection: caseSelectionSchema.optional(),
  })
  .superRefine((body, ctx) => {
    const given = [Array.isArray(body.caseIds) && body.caseIds.length > 0, body.scope !== undefined, body.selection !== undefined]
    if (given.filter(Boolean).length !== 1) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Exactly one of caseIds, scope or selection is required.' })
    }
  })

export type AddCasesToRunBody = z.infer<typeof addCasesToRunBodySchema>

/** Run-level assignment (Task 9 extension) — full replace of the run's assignee set. */
export const setRunAssigneesBodySchema = z.object({
  projectId: ulid,
  assigneeIds: z.array(ulid),
})

export type SetRunAssigneesBody = z.infer<typeof setRunAssigneesBodySchema>

/** Per-case assignment on test_run_cases (BUG-29 + bulk reassign). assignedTo null = unassign. */
export const bulkAssignRunCasesBodySchema = z.object({
  projectId: ulid,
  // Cap at 1000 (same as importCaseRowSchema rows) so one UPDATE cannot hold
  // exclusive InnoDB row locks on an unbounded set until commit.
  testRunCaseIds: z.array(ulid).min(1).max(1000),
  assignedTo: ulid.nullable(),
})

export type BulkAssignRunCasesBody = z.infer<typeof bulkAssignRunCasesBodySchema>

/** WI-130: at most this many project IDs in one list of a users request. */
export const USER_PROJECT_IDS_MAX = 500
const userProjectIds = z.array(ulid).max(USER_PROJECT_IDS_MAX)

export const createUserBodySchema = z.object({
  /** Optional (WI-52): the org is the caller's; a different org is 403. Kept for today's client. */
  orgId: ulid.optional(),
  email: z.string().trim().email().max(255),
  name: z.string().trim().min(1).max(255),
  roleDefinitionId: ulid,
  /** Admin "Silent invite" — create account, skip invitation email. Default false. */
  silentInvite: z.boolean().optional().default(false),
  /** WI-130: projects to give the new user, with their org role; granted on the server in this request. */
  projectIds: userProjectIds.optional(),
  /** WI-130: every active project of the organisation now (not future ones). */
  allProjects: z.boolean().optional(),
})

export type CreateUserBody = z.infer<typeof createUserBodySchema>

/**
 * WI-111: `POST /api/users/bulk` (Admin › Users, Invite from CSV). Up to 500 rows to validate, up to 50 to
 * invite in one request (the screen sends 25). Cells are checked per row by the service, so a bad email or a
 * blank name is that row's outcome, not a 400 for the whole file.
 */
export const BULK_INVITE_MAX_ROWS = 500
export const BULK_INVITE_MAX_COMMIT_ROWS = 50

const bulkInviteRowSchema = z.object({
  index: z.number().int().nonnegative(),
  email: z.string().max(1000),
  firstName: z.string().max(1000),
  lastName: z.string().max(1000),
  role: z.string().max(255).optional(),
  projects: z.array(z.string().max(255)).max(1000).optional(),
})

export const bulkInviteUsersBodySchema = z
  .object({
    validateOnly: z.boolean().optional().default(false),
    silentInvite: z.boolean().optional().default(false),
    rows: z.array(bulkInviteRowSchema).min(1).max(BULK_INVITE_MAX_ROWS),
  })
  .superRefine((body, ctx) => {
    if (!body.validateOnly && body.rows.length > BULK_INVITE_MAX_COMMIT_ROWS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['rows'],
        message: `Invite at most ${BULK_INVITE_MAX_COMMIT_ROWS} rows per request; validate up to ${BULK_INVITE_MAX_ROWS}.`,
      })
    }
  })

export type BulkInviteUsersBody = z.infer<typeof bulkInviteUsersBodySchema>

/** WI-109: the org a Super Admin switches to (`PUT /api/me/org`). */
export const setActiveOrgBodySchema = z.object({
  orgId: ulid,
})

/** WI-109: a new organisation (`POST /api/admin/organisations`). The slug is fixed once created. */
export const createOrganisationBodySchema = z.object({
  name: z.string().trim().min(1).max(255),
  slug: z
    .string()
    .regex(/^[a-z0-9-]{2,50}$/, 'Slug must be 2-50 lowercase letters, numbers and hyphens'),
})

/** WI-109: rename and/or (de)activate (`PATCH /api/admin/organisations/:orgId`). */
const runPolicyValueSchema = z.enum(['unlimited', 'never', 'admins_only'])

export const updateOrganisationBodySchema = z
  .object({
    name: z.string().trim().min(1).max(255).optional(),
    isActive: z.boolean().optional(),
    /** WI-134: the org's run policies, any key alone; `allowReopeningMilestones` since N-WI-21 task-02. */
    runPolicies: z
      .object({
        allowReopeningTestRuns: runPolicyValueSchema,
        allowEditingTestResults: runPolicyValueSchema,
        allowReopeningMilestones: runPolicyValueSchema,
      })
      .partial()
      .strict()
      .optional(),
  })
  .refine((b) => b.name !== undefined || b.isActive !== undefined || b.runPolicies !== undefined, {
    message: 'Nothing to change.',
  })

export const updateUserBodySchema = z
  .object({
    name: z.string().trim().min(1).max(255).optional(),
    isActive: z.boolean().optional(),
    roleDefinitionId: ulid.optional(),
    /** WI-120: an Administrator or Super Admin, from a browser session; stored lowercased. */
    email: z.string().trim().toLowerCase().email().max(255).optional(),
    /** WI-130: projects to give (with the user's org role after this save) and to take away, on the server. */
    addProjectIds: userProjectIds.optional(),
    removeProjectIds: userProjectIds.optional(),
  })
  .superRefine((body, ctx) => {
    const removed = new Set(body.removeProjectIds ?? [])
    if ((body.addProjectIds ?? []).some((id) => removed.has(id))) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['removeProjectIds'],
        message: 'A project cannot be both added and removed.',
      })
    }
  })

export type UpdateUserBody = z.infer<typeof updateUserBodySchema>

/**
 * WI-117: `PATCH /api/users/me`, your own display name. Strict: a role, `isActive` or email in the
 * body is a 400, never silently ignored (admins change those through `PATCH /api/users/[userId]`).
 */
export const updateOwnProfileBodySchema = z
  .object({
    name: z.string().trim().min(1).max(255),
  })
  .strict()

export type UpdateOwnProfileBody = z.infer<typeof updateOwnProfileBodySchema>

export const reassignUserBodySchema = z.object({
  toUserId: ulid,
})

export type ReassignUserBody = z.infer<typeof reassignUserBodySchema>

export const userIdParamSchema = z.object({
  userId: ulid,
})

export type UserIdParam = z.infer<typeof userIdParamSchema>

/** Empty body → regenerate. `{ password }` → admin-set (min 12). */
export const setUserPasswordBodySchema = z.object({
  password: z.string().min(12).max(255).optional(),
})

export type SetUserPasswordBody = z.infer<typeof setUserPasswordBodySchema>

/** Self-service password change (MAIL-2b). */
export const changeOwnPasswordBodySchema = z.object({
  currentPassword: z.string().min(1).max(255),
  newPassword: z.string().min(12).max(255),
})

export type ChangeOwnPasswordBody = z.infer<typeof changeOwnPasswordBodySchema>

/** WI-139: ask to change your own sign-in email; the new address is stored trimmed and lowercased. */
export const requestEmailChangeBodySchema = z
  .object({
    currentPassword: z.string().min(1).max(255),
    newEmail: z.string().trim().toLowerCase().email().max(255),
  })
  .strict()

export type RequestEmailChangeBody = z.infer<typeof requestEmailChangeBodySchema>

/** WI-139: the confirm link's token, in the body, never a query string. */
export const confirmEmailChangeBodySchema = z
  .object({
    token: z.string().min(16).max(200),
  })
  .strict()

export type ConfirmEmailChangeBody = z.infer<typeof confirmEmailChangeBodySchema>

export const forgotPasswordBodySchema = z.object({
  email: z.string().trim().email().max(255),
})

export type ForgotPasswordBody = z.infer<typeof forgotPasswordBodySchema>

export const resetPasswordBodySchema = z.object({
  token: z.string().min(16).max(200),
  newPassword: z.string().min(12).max(255),
  /** N-WI-3: the invitee's corrected name; applied only when accepting an invite. */
  name: z.string().trim().min(1).max(255).optional(),
})

export type ResetPasswordBody = z.infer<typeof resetPasswordBodySchema>

/** N-WI-3: the token travels in the body, never the query string, so it stays out of access logs. */
export const inviteDetailsBodySchema = z.object({
  token: z.string().min(16).max(200),
})

export type InviteDetailsBody = z.infer<typeof inviteDetailsBodySchema>

export const createProjectBodySchema = z.object({
  /** Optional (WI-109): the org comes from the session; a different one is 403. Kept for the importer. */
  orgId: ulid.optional(),
  slug: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .regex(/^[a-z0-9-]+$/, 'Slug must be lowercase letters, numbers, and hyphens'),
  name: z.string().trim().min(1).max(255),
  description: z.string().trim().max(65535).optional(),
  ...externalRefFields,
}).refine(bothOrNeither, BOTH_OR_NEITHER)

export type CreateProjectBody = z.infer<typeof createProjectBodySchema>

export const updateProjectBodySchema = z.object({
  slug: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .regex(/^[a-z0-9-]+$/, 'Slug must be lowercase letters, numbers, and hyphens'),
  name: z.string().trim().min(1).max(255),
  description: z.string().trim().max(65535).nullable().optional(),
})

export type UpdateProjectBody = z.infer<typeof updateProjectBodySchema>

export const assignProjectRoleBodySchema = z.object({
  userId: ulid,
  roleDefinitionId: ulid,
})

export type AssignProjectRoleBody = z.infer<typeof assignProjectRoleBodySchema>

export const unassignProjectRoleBodySchema = z.object({
  userId: ulid,
})

export type UnassignProjectRoleBody = z.infer<typeof unassignProjectRoleBodySchema>

/** WI-126: `GET /api/projects/:projectId/members/candidates?q=&limit=`. */
export const projectMemberCandidatesQuerySchema = z.object({
  q: z.string().trim().max(100).optional().default(''),
  limit: z.coerce.number().int().min(1).max(50).optional().default(20),
})

const casePriority = z.enum(['critical', 'high', 'medium', 'low'])
const caseType = z.enum(['functional', 'smoke', 'regression', 'integration', 'security'])
const customFieldValueSchema = z.union([
  z.string().max(65535),
  z.number().finite(),
  z.boolean(),
  z.array(z.string().max(1000)),
  z.null(),
])

/** WI-135: a Text case's two bodies (Testiny's steps_text / expected_result_text). The template rule is the service's. */
const caseTextBody = z.string().trim().max(65535).nullable().optional()
const caseTemplateFields = {
  template: z.enum(CASE_TEMPLATES).optional(),
  stepsText: caseTextBody,
  expectedResultText: caseTextBody,
}

const caseStepSchema = z.object({
  id: ulid.optional(),
  action: z.string().trim().min(1).max(65535),
  expectedResult: z.string().trim().max(65535).nullable().optional(),
})

/** WI-51: one limit for every route that takes a case's steps (create, update, import). */
const caseStepsSchema = z.array(caseStepSchema).max(MAX_CASE_STEPS, MAX_CASE_STEPS_MESSAGE)

// projectId for all of the below comes from the route segment
// (/api/projects/[projectId]/...), not the query/body — these schemas only
// cover the remaining fields.

export const listPageQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(500).optional(),
  offset: z.coerce.number().int().min(0).optional(),
})

export type ListPageQuery = z.infer<typeof listPageQuerySchema>

/** BUG-370: the most ids one `?ids=` lookup takes (one request per 100 linked rows). */
export const LIST_LOOKUP_MAX_IDS = 100

/** BUG-370: `?ids=a,b,c`: trimmed, de-duplicated, 1 to 100 ids. */
const lookupIds = z
  .string()
  .transform((raw) => [...new Set(raw.split(',').map((id) => id.trim()).filter(Boolean))])
  .pipe(z.array(z.string().max(64)).min(1).max(LIST_LOOKUP_MAX_IDS))

/** An id lookup is not a page: `ids` refuses `limit` and `offset` (and `q`, on defects). */
function refineLookup(query: { ids?: string[]; limit?: number; offset?: number; q?: string }, ctx: z.RefinementCtx) {
  if (query.ids === undefined) return
  for (const key of ['limit', 'offset', 'q'] as const) {
    if (query[key] !== undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [key], message: `ids can't be combined with ${key}` })
    }
  }
}

/** GET /api/projects/{projectId}/requirements: a page, or a lookup by `ids` (BUG-370). */
export const listRequirementsQuerySchema = listPageQuerySchema
  .extend({ ids: lookupIds.optional() })
  .superRefine(refineLookup)

/** GET /api/projects/{projectId}/defects: a page, a search by `q`, or a lookup by `ids` (BUG-370). */
export const listDefectsQuerySchema = listPageQuerySchema
  .extend({ ids: lookupIds.optional(), q: z.string().trim().min(1).max(200).optional() })
  .superRefine(refineLookup)

/**
 * WI-133: `GET …/dashboard/results-over-time?start=&end=&buckets=`: ISO date-times (with offset or `Z`), `end` after
 * `start`, 5-30 buckets.
 */
export const dashboardResultsOverTimeQuerySchema = z
  .object({
    start: z.string().datetime({ offset: true }),
    end: z.string().datetime({ offset: true }),
    buckets: z.coerce.number().int().min(5).max(30),
  })
  .refine((q) => new Date(q.end).getTime() > new Date(q.start).getTime(), { message: 'end must be after start.', path: ['end'] })

/**
 * WI-133 (Reports): the scope of `GET …/reports/summary` and `…/reports/drill-down`: `scopeType` project, plan or run,
 * `scopeId` the plan or run (required for those two), `rangeRuns` the last N runs (0 = all, at most 500).
 */
const reportScopeQueryShape = {
  scopeType: z.enum(['project', 'plan', 'run']).default('project'),
  scopeId: ulid.optional(),
  rangeRuns: z.coerce.number().int().min(0).max(500).default(0),
}
const refineReportScope = (q: { scopeType: string; scopeId?: string }, ctx: z.RefinementCtx) => {
  if (q.scopeType !== 'project' && !q.scopeId) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'scopeId is required for a plan or run scope.', path: ['scopeId'] })
  }
}

/** WI-133: `GET …/reports/summary?scopeType=&scopeId=&rangeRuns=`. */
export const reportSummaryQuerySchema = z.object(reportScopeQueryShape).superRefine(refineReportScope)

/**
 * WI-133: `GET …/reports/drill-down?` the summary's scope, plus `runId`, `rootFolderId` (a folder id or `__unfiled__`),
 * `statuses` (comma list of pass, fail, blocked, skip), `limit` (1-500, default 200) and `offset`.
 */
export const reportDrillDownQuerySchema = z
  .object({
    ...reportScopeQueryShape,
    runId: ulid.optional(),
    rootFolderId: z.union([ulid, z.literal('__unfiled__')]).optional(),
    statuses: z
      .string()
      .trim()
      .min(1)
      .transform((v) => v.split(',').map((s) => s.trim()))
      .pipe(z.array(z.enum(['pass', 'fail', 'blocked', 'skip'])).min(1).max(4))
      .optional(),
    limit: z.coerce.number().int().min(1).max(500).default(200),
    offset: z.coerce.number().int().min(0).max(10_000_000).default(0),
  })
  .superRefine(refineReportScope)

/** BUG-302: `GET …/defects/{defectId}/link-targets?q=&limit=` (the Link execution picker's server search). */
export const defectLinkTargetsQuerySchema = z.object({
  q: z.string().trim().min(1).max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
})

export const listPlansQuerySchema = listPageQuerySchema.extend({
  archived: queryFlag,
  /** WI-21: one plan by its key (`plan_ref`, up to 20 characters), active or archived. */
  planRef: z.string().trim().min(1).max(20).optional(),
})

export type ListPlansQuery = z.infer<typeof listPlansQuerySchema>

export const listCasesQuerySchema = z.object({
  folderId: z.union([ulid, z.literal('__unfiled__'), z.literal('__archived__')]).optional(),
  includeArchived: queryFlag,
  limit: listPageQuerySchema.shape.limit,
  offset: listPageQuerySchema.shape.offset,
  conditions: z.string().max(20_000).optional(),
  keyword: z.string().max(200).optional(),
  statusChip: z.enum(['all', 'pass', 'fail', 'blocked', 'not_run', 'skip']).optional(),
  missingRequiredFields: queryFlag,
  /** N-BUG-18: only cases linked, or not linked, to this requirement. */
  linkedToRequirement: ulid.optional(),
  notLinkedToRequirement: ulid.optional(),
  /** Column sort; omit (or pair with manual UI mode) to keep position, createdAt order. */
  sortBy: z.enum(['title', 'priority', 'updatedAt']).optional(),
  sortDir: z.enum(['asc', 'desc']).optional(),
})

export type ListCasesQuery = z.infer<typeof listCasesQuerySchema>

/** The case create fields, before the refines: the bulk import item (WI-99) extends it. */
const createCaseBaseSchema = z.object({
  folderId: ulid.nullable().optional(),
  title: z.string().trim().min(1).max(500),
  priority: casePriority.optional(),
  type: caseType.optional(),
  preconditions: z.string().trim().max(65535).optional(),
  description: z.string().trim().max(65535).optional(),
  tags: z.array(z.string().trim().min(1).max(100)).optional(),
  assignedTo: ulid.nullable().optional(),
  steps: caseStepsSchema.optional(),
  ...caseTemplateFields,
  customFieldValues: z.record(customFieldValueSchema).optional(),
  // Quick Create / Duplicate / Copy / CSV import (Riley, 2026-09-17 / BUG-52,
  // Noel 2026-09-21): these flows may create a case that is missing required
  // custom fields. The case is then barred from a run until those fields are
  // filled. Full create omits this and keeps write-time enforcement.
  creationSource: z.enum(['quick_create', 'duplicate', 'copy', 'import']).optional(),
  ...externalRefFields,
  ...importAuthorFields,
  /** WI-93: import-only `TC-<testiny id>`, canonical form (no leading zeros, at most 9 digits), only with the external ID pair. */
  caseRef: z.string().regex(/^TC-[1-9]\d{0,8}$/, 'caseRef must be TC- followed by 1-9 digits without leading zeros.').optional(),
})

export const createCaseBodySchema = createCaseBaseSchema
  .refine(bothOrNeither, BOTH_OR_NEITHER)
  .refine((body) => body.caseRef === undefined || (body.externalSource !== undefined && body.externalId !== undefined), {
    message: 'caseRef requires externalSource and externalId.',
    path: ['caseRef'],
  })

export type CreateCaseBody = z.infer<typeof createCaseBodySchema>

const importCaseRowSchema = z.object({
  // Empty titles reach the service so the importer can report them as row
  // errors without rejecting otherwise-valid rows in the same request.
  title: z.string().max(500),
  // Joined folder paths (Master > Area > …) can exceed 255 characters. Both
  // import modes split on ">" before writing folders.name, which stays
  // varchar(255); a segment over 255 characters fails its row (WI-05).
  folder: z.string().max(65535).optional(),
  preconditions: z.string().max(65535).optional(),
  /** WI-146: the Description cell, normalised as Preconditions are. */
  description: z.string().max(65535).optional(),
  /** WI-146: the Tags cell, tags separated by `;`; a tag over 100 characters is a row error, not a 400. */
  tags: z.string().max(65535).optional(),
  steps: z.string().max(65535).optional(),
  expectedResult: z.string().max(65535).optional(),
  /** WI-135: the Template cell; an unknown value is a row error (as priority and type are), not a 400. */
  template: z.string().max(100).optional(),
  priority: z.string().max(100).optional(),
  type: z.string().max(100).optional(),
  customFieldValues: z.record(z.string().max(65535)).optional(),
  externalId: z.string().max(20).optional(),
  assignedTo: z.string().length(26).optional(),
  automationStatus: z.string().max(40).optional(),
})

const importNewCustomFieldSchema = z.object({
  mappingKey: z.string().regex(/^new:[A-Za-z0-9_-]+$/).max(100),
  name: z.string().trim().min(1).max(255),
  type: z.enum([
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
  ]),
  required: z.boolean().default(false),
  values: z.array(z.string().trim().min(1).max(255)).max(500).optional(),
  asDropdown: z.boolean().optional(),
})

export const importCasesBodySchema = z.object({
  rows: z.array(importCaseRowSchema).min(1).max(IMPORT_BATCH_MAX_ROWS),
  newCustomFields: z.array(importNewCustomFieldSchema).max(100).optional(),
})

export type ImportCasesBody = z.infer<typeof importCasesBodySchema>

/** Missing dropdown / multi-select options the user explicitly authorised. */
const importOptionAdditionSchema = z.object({
  fieldId: ulid,
  values: z.array(z.string().trim().min(1).max(255)).min(1).max(500),
})

export const importSessionBodySchema = z.object({
  newCustomFields: z.array(importNewCustomFieldSchema).max(100).optional(),
  optionAdditions: z.array(importOptionAdditionSchema).max(100).optional(),
  expectedBatchCount: z.number().int().min(1).max(100_000).optional(),
  migrationMode: z.boolean().optional(),
  splitMarkedSteps: z.boolean().optional(),
  /** WI-135: the CSV is in Testiny's export layout; rows without a Template follow the `[N]` rule. */
  testinyCsvLayout: z.boolean().optional(),
  reservedMaxId: z.number().int().min(1).max(1_000_000_000).optional(),
})

export type ImportSessionBody = z.infer<typeof importSessionBodySchema>

/**
 * WI-149: `POST /api/projects/:projectId/cases/import/field-matches`: which existing field each staged
 * "Create new custom field…" column will use. The staged shape of the session body, without Required or values.
 */
export const importFieldMatchesBodySchema = z
  .object({
    fields: z
      .array(importNewCustomFieldSchema.pick({ mappingKey: true, name: true, type: true, asDropdown: true }))
      .max(100)
      .default([]),
    /** WI-146: the CSV's header names; the org fields with those names come back as `orgFields`. */
    headers: z.array(z.string().max(500)).max(500).optional(),
  })
  .refine((body) => body.fields.length > 0 || (body.headers?.length ?? 0) > 0, {
    message: 'Send fields, headers or both.',
    path: ['fields'],
  })

export const importBatchBodySchema = z.object({
  importId: z.string().length(26, 'Expected a 26-character ULID'),
  batchIndex: z.number().int().min(0),
  rows: z.array(importCaseRowSchema).min(1).max(IMPORT_BATCH_MAX_ROWS),
})

export type ImportBatchBody = z.infer<typeof importBatchBodySchema>

export const importFinaliseBodySchema = z.object({
  importId: z.string().length(26, 'Expected a 26-character ULID'),
})

export const importRollbackBodySchema = z.object({
  importId: z.string().length(26, 'Expected a 26-character ULID'),
  scope: z.enum(['cases', 'cases_and_folders']),
})

export type ImportRollbackBody = z.infer<typeof importRollbackBodySchema>

export const importJobStartBodySchema = z.object({
  importId: z.string().length(26, 'Expected a 26-character ULID'),
  totalRows: z.number().int().min(0).max(2_000_000),
  estimatedBatches: z.number().int().min(1).max(100_000),
})

export const importJobChunkBodySchema = z.object({
  jobId: z.string().length(26, 'Expected a 26-character ULID'),
  chunkIndex: z.number().int().min(0),
  rows: z.array(importCaseRowSchema).min(1).max(IMPORT_BATCH_MAX_ROWS),
})

export const importJobReadyBodySchema = z.object({
  jobId: z.string().length(26, 'Expected a 26-character ULID'),
})

export type ImportFinaliseBody = z.infer<typeof importFinaliseBodySchema>

export const updateCaseBodySchema = z.object({
  folderId: ulid.nullable().optional(),
  title: z.string().trim().min(1).max(500).optional(),
  priority: casePriority.optional(),
  type: caseType.optional(),
  preconditions: z.string().trim().max(65535).nullable().optional(),
  description: z.string().trim().max(65535).nullable().optional(),
  tags: z.array(z.string().trim().min(1).max(100)).optional(),
  assignedTo: ulid.nullable().optional(),
  isArchived: z.boolean().optional(),
  steps: caseStepsSchema.optional(),
  ...caseTemplateFields,
  customFieldValues: z.record(customFieldValueSchema).optional(),
  /** WI-99: import-only; the case keeps this `updated_at` through the PATCH (e.g. the archive step of an import). */
  updatedAt: importDate.optional(),
})

export type UpdateCaseBody = z.infer<typeof updateCaseBodySchema>

/** Bulk import endpoints (WI-99): 1–500 items, one outcome per item. Structural errors fail the whole request. */
const IMPORT_BULK_MAX_ITEMS = 500
const requiredExternalRef = {
  externalSource: externalRefFields.externalSource.unwrap(),
  externalId: externalRefFields.externalId.unwrap(),
}

/** WI-177 (task-02, D2): a field the bulk case import may create when `createMissingFields` is set. */
const importBulkFieldSpecSchema = z
  .object({
    name: z.string().trim().min(1).max(255),
    type: z.enum(['Text', 'Multi-Line Text', 'Number (integer)', 'Number (float)', 'URL', 'Boolean', 'Multi-Select', 'Date', 'Date & Time', 'Duration']),
    asDropdown: z.boolean().optional(),
    options: z.array(z.string().trim().min(1).max(1000)).max(1000).optional(),
  })
  .strict()

/** POST /api/projects/{projectId}/import/cases: create or update cases by external ID. */
export const importCasesBulkBodySchema = z.object({
  items: z
    .array(
      createCaseBaseSchema.extend({
        ...requiredExternalRef,
        steps: caseStepsSchema.optional(),
        isArchived: z.boolean().optional(),
        /** WI-177 (D2): values by field name (case-insensitive), next to `customFieldValues`; the ULID map wins. */
        customFieldValuesByName: z.record(z.string().trim().min(1).max(255), customFieldValueSchema).optional(),
      }),
    )
    .min(1)
    .max(IMPORT_BULK_MAX_ITEMS),
  /** WI-177 (D2): create (or reuse) the fields listed in `fields` that a name in the items doesn't find. */
  createMissingFields: z.boolean().optional(),
  fields: z.array(importBulkFieldSpecSchema).max(200).optional(),
})

/** POST /api/projects/{projectId}/import/case-comments: case comments with external IDs. */
export const importCaseCommentsBulkBodySchema = z.object({
  items: z
    .array(
      z.object({
        caseId: ulid,
        stepId: ulid.nullable().optional(),
        body: z.string().trim().min(1).max(65535),
        createdAt: importDate.optional(),
        authorId: ulid.optional(),
        ...requiredExternalRef,
      }),
    )
    .min(1)
    .max(IMPORT_BULK_MAX_ITEMS),
})

/** An imported result always has an executor, so `not_run` (a clear) is not accepted here. */
const importedResultStatus = z.enum(['pass', 'fail', 'blocked', 'skip', 'skipped'])

/** POST /api/runs/{runId}/import/results: results with their step results; step executors default to the item's. */
export const importResultsBulkBodySchema = z.object({
  items: z
    .array(
      z.object({
        testRunCaseId: ulid,
        status: importedResultStatus,
        comment: z.string().max(65535).nullable().optional(),
        executedAt: importDate,
        executedBy: ulid,
        stepResults: z
          .array(
            z.object({
              stepSnapshotId: ulid,
              status: importedResultStatus,
              executedAt: importDate.optional(),
              executedBy: ulid.optional(),
            }),
          )
          .max(MAX_CASE_STEPS, MAX_CASE_STEPS_MESSAGE)
          .optional(),
      }),
    )
    .min(1)
    .max(IMPORT_BULK_MAX_ITEMS),
})

/** WI-151: POST /api/projects/{projectId}/import/work-items: Testiny's defects and requirements (R12.1). */
export const importWorkItemsBulkBodySchema = z.object({
  items: z
    .array(
      z.object({
        kind: z.enum(['defect', 'requirement']),
        ...requiredExternalRef,
        title: z.string().trim().min(1).max(500).optional(),
        externalKey: z.string().trim().min(1).max(100).optional(),
        externalUrl: z.string().trim().max(500).optional(),
        externalType: z.string().trim().max(100).optional(),
        externalStatus: z.string().trim().max(100).optional(),
        createdAt: importDate.optional(),
        createdBy: ulid.optional(),
      }),
    )
    .min(1)
    .max(IMPORT_BULK_MAX_ITEMS),
})

/** WI-151: POST /api/projects/{projectId}/import/case-work-items: links from test cases to work items (R12.2). */
export const importCaseWorkItemsBulkBodySchema = z.object({
  items: z
    .array(
      z.object({
        testCaseId: ulid,
        workItemId: ulid,
        kind: z.enum(['defect', 'requirement']),
        createdAt: importDate.optional(),
      }),
    )
    .min(1)
    .max(IMPORT_BULK_MAX_ITEMS),
})

/** WI-151: POST /api/runs/{runId}/import/defect-links: defect links on imported results, before the seal (R12.3). */
export const importRunDefectLinksBulkBodySchema = z.object({
  items: z
    .array(
      z
        .object({
          testRunCaseId: ulid,
          defectId: ulid.optional(),
          defectRef: z.string().trim().min(1).max(100).optional(),
          defectUrl: z.string().trim().max(500).optional(),
          linkedBy: ulid.optional(),
          linkedAt: importDate.optional(),
        })
        .refine((item) => (item.defectId === undefined) !== (item.defectRef === undefined), {
          message: 'Send exactly one of defectId or defectRef.',
          path: ['defectId'],
        }),
    )
    .min(1)
    .max(IMPORT_BULK_MAX_ITEMS),
})

/** WI-141: POST /api/projects/{projectId}/import/testiny/connect. The key is used for this request only. */
export const testinyConnectBodySchema = z.object({
  address: z.string().trim().min(1).max(500),
  apiKey: z.string().trim().min(1).max(500),
  /** BUG-388: a Testiny project key or ID, sent after `TESTINY_PROJECT_REQUIRED`; Connect then reads only that project. */
  project: z.string().trim().min(1).max(100).optional(),
})

/** WI-141: POST /api/projects/{projectId}/import/testiny/start. The key goes into the job, encrypted, and is wiped at its end. */
/** WI-177 (D1): what to do with one Testiny field: create it (optionally renamed), write into an existing field, or skip it. */
export const testinyFieldChoiceSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('create'), name: z.string().trim().min(1).max(255).optional() }).strict(),
  z.object({ action: z.literal('existing'), testlaneFieldId: ulid }).strict(),
  z.object({ action: z.literal('skip') }).strict(),
])

/** WI-177 (D1): keys are the plan's sources (`cf__<name>`, `testcase_type`, `priority`, `owner`, `created_by`, `modified_by`). */
export const testinyImportOptionsSchema = z
  .object({
    preserveIds: z.boolean().optional(),
    createFields: z.boolean().optional(),
    richText: z.enum(['full', 'basic']).optional(),
    fieldMapping: z
      .record(z.string().min(1).max(300), testinyFieldChoiceSchema)
      .refine((m) => Object.keys(m).length <= 1_000, { message: 'At most 1,000 field choices.' })
      .optional(),
    /** D7 (Riley, 2026-11-13): the parts to bring over; each left out keeps its default (all on, history included). */
    include: z
      .object(Object.fromEntries(TESTINY_INCLUDE_PARTS.map((part) => [part, z.boolean().optional()])) as Record<TestinyIncludePart, z.ZodOptional<z.ZodBoolean>>)
      .strict()
      .optional(),
  })
  .strict()

export const testinyStartBodySchema = testinyConnectBodySchema.omit({ project: true }).extend({
  testinyProjectId: z.number().int().positive(),
  /**
   * WI-175: Testiny folders (each with its subfolders) and/or Testiny case IDs to import instead of the whole project;
   * the import takes their union. Absent: the whole project.
   */
  selection: z
    .object({
      folderIds: z.array(z.number().int().positive()).max(TESTINY_SELECTION_MAX_FOLDERS).optional(),
      caseIds: z.array(z.number().int().positive()).max(TESTINY_SELECTION_MAX_CASES).optional(),
    })
    .strict()
    .refine((s) => (s.folderIds?.length ?? 0) > 0 || (s.caseIds?.length ?? 0) > 0, {
      message: 'Choose at least one Testiny folder or case ID.',
    })
    .optional(),
  /** WI-176: the Testlane folder the imported tree goes under; null or absent = the project root. */
  targetFolderId: ulid.nullable().optional(),
  /** WI-176: put the tree inside a new folder "<Testiny project> (Testiny)" under the target. */
  wrapInFolder: z.boolean().optional(),
  /** WI-177 (D1): the import options; each absent one keeps its default (keep IDs, create fields, full, the plan). */
  options: testinyImportOptionsSchema.optional(),
})

/** WI-175: POST /api/projects/{projectId}/import/testiny/folders: the Testiny project's folders, for the dialog. */
export const testinyFoldersBodySchema = testinyConnectBodySchema.omit({ project: true }).extend({
  testinyProjectId: z.number().int().positive(),
})
/** WI-177 (D2): the plan route takes the same body as the folder list. */
export const testinyFieldsBodySchema = testinyFoldersBodySchema

/**
 * BUG-188: a drag is a move. The dragged cases land just before `beforeCaseId`,
 * just after `afterCaseId`, or (neither) at the end of the list; the server
 * moves only those. The old full-order `orderedCaseIds` body is gone.
 */
export const reorderCasesBodySchema = z
  .object({
    movedCaseIds: z.array(ulid).min(1).max(1000),
    beforeCaseId: ulid.nullable().optional(),
    afterCaseId: ulid.nullable().optional(),
    targetFolderId: ulid.nullable().optional(),
  })
  .refine((body) => !(body.beforeCaseId && body.afterCaseId), {
    message: 'Give beforeCaseId or afterCaseId, not both.',
  })

export type ReorderCasesBody = z.infer<typeof reorderCasesBodySchema>

/**
 * Bulk-route scopes (BUG-166): caseBulkScopeSchema plus `{ archived: true }`, the whole
 * Archive view, accepted for `unarchive` only. caseBulkScopeSchema itself stays narrow:
 * add-to-run, run create and plans must keep refusing the Archive scope.
 */
export const caseBulkActionScopeSchema = z.union([
  caseBulkScopeSchema,
  z.object({ archived: z.literal(true) }),
  /** The whole case recycle bin, for `restore_recycled` only (WI-21). */
  z.object({ recycleBin: z.literal(true) }),
])

export type CaseBulkActionScope = z.infer<typeof caseBulkActionScopeSchema>

/**
 * WI-136: what `set_fields` sets on every case (at least one key). Tags: `add` appends the values a case lacks, in
 * order; `remove` drops them; `replace` sets exactly the list (`[]` clears). A custom field takes the value the single
 * edit takes; an empty value clears it (refused for a required field).
 */
export const bulkCasesSetSchema = z
  .object({
    priority: casePriority.optional(),
    type: caseType.optional(),
    tags: z
      .object({
        mode: z.enum(['add', 'remove', 'replace']),
        values: z.array(z.string().trim().min(1).max(100)).max(50),
      })
      .optional(),
    customField: z.object({ fieldId: ulid, value: customFieldValueSchema }).optional(),
  })
  .refine((set) => Object.values(set).some((value) => value !== undefined), {
    message: 'set needs at least one of priority, type, tags or customField.',
  })

export type BulkCasesSet = z.infer<typeof bulkCasesSetSchema>

const bulkCasesBaseSchema = z.object({
  caseIds: z.array(ulid).min(1).optional(),
  scope: caseBulkActionScopeSchema.optional(),
  /**
   * `recycle` = bulk Delete to the case recycle bin (cases with run results are kept).
   * `copy` = Clone (`preset: 'clone'`) or Copy into `folderId` (`preset: 'copy'`).
   */
  /** `restore_recycled` = restore from the case recycle bin (ids or `{ recycleBin: true }`). */
  /** `set_fields` = bulk edit of priority, type, tags or a custom field (WI-136), with `set`. */
  action: z.enum(['archive', 'unarchive', 'assign', 'move', 'recycle', 'copy', 'restore_recycled', 'set_fields']),
  set: bulkCasesSetSchema.optional(),
  assignedTo: ulid.nullable().optional(),
  /** Destination folder for `move` and Copy. Null = Unfiled. */
  folderId: ulid.nullable().optional(),
  preset: z.enum(['clone', 'copy']).optional(),
  /** Copy only (Clone always keeps tags and drops requirement links). */
  keepTags: z.boolean().optional(),
  keepRequirements: z.boolean().optional(),
  /**
   * SN-17: Copy or Move into `folderId` of this project (any project the caller can create
   * cases in; omitted = this one). Another project's copy takes the target's own rules, not
   * keepTags or keepRequirements: tags always, requirement links never.
   */
  targetProjectId: ulid.optional(),
  /** SN-17: `scope` is one folder's subtree and its folders come too, under `folderId` (null = the root). */
  withFolders: z.boolean().optional(),
})

function bulkCasesScopeRules(
  body: z.infer<typeof bulkCasesBaseSchema>,
  ctx: z.RefinementCtx,
) {
  const hasIds = Array.isArray(body.caseIds) && body.caseIds.length > 0
  if (hasIds === (body.scope !== undefined)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Exactly one of caseIds or scope is required.',
    })
  }
  if (typeof body.scope === 'object' && 'archived' in body.scope && body.action !== 'unarchive') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'The Archive scope is only for unarchive.',
      path: ['scope'],
    })
  }
  const recycleBinScope = typeof body.scope === 'object' && 'recycleBin' in body.scope
  if (body.scope !== undefined && recycleBinScope !== (body.action === 'restore_recycled')) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'The recycle-bin scope is only for restore_recycled, which takes no other scope.',
      path: ['scope'],
    })
  }
  if ((body.action === 'set_fields') !== (body.set !== undefined)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: body.action === 'set_fields' ? 'set is required for set_fields.' : 'set is only for set_fields.',
      path: ['set'],
    })
  }
  if (body.set?.tags && body.set.tags.mode !== 'replace' && body.set.tags.values.length === 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Tags to add or remove must not be empty.',
      path: ['set', 'tags', 'values'],
    })
  }
  const transfer = body.targetProjectId !== undefined || body.withFolders === true
  if (transfer && body.action !== 'copy' && body.action !== 'move') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'targetProjectId and withFolders are only for copy and move.',
      path: ['action'],
    })
  }
  if (transfer && body.action === 'copy' && body.preset !== undefined && body.preset !== 'copy') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Copying to a project or copying a folder takes the copy preset.',
      path: ['preset'],
    })
  }
  const folderScope = typeof body.scope === 'object' && 'folderId' in body.scope ? body.scope.folderId : null
  if (body.withFolders === true && (!folderScope || folderScope === '__unfiled__')) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'withFolders takes one folder as its scope.',
      path: ['scope'],
    })
  }
}

/**
 * POST …/cases/bulk/preview with `action: 'add_to_run'` (WI-12): what Add to run would add.
 * Library scopes only, like add-to-run itself.
 */
export const addToRunPreviewBodySchema = z
  .object({
    action: z.literal('add_to_run'),
    runId: ulid,
    caseIds: z.array(ulid).min(1).optional(),
    scope: caseBulkScopeSchema.optional(),
  })
  .superRefine(exactlyOneCaseIdsOrScope)

/** POST …/cases/bulk/preview: the bulk body; the destination fields don't change the count. */
export const bulkCasesPreviewBodySchema = bulkCasesBaseSchema.superRefine(bulkCasesScopeRules)

export type BulkCasesPreviewBody = z.infer<typeof bulkCasesPreviewBodySchema>

export const bulkCasesBodySchema = bulkCasesBaseSchema
  .superRefine((body, ctx) => {
    bulkCasesScopeRules(body, ctx)
    if (body.action === 'assign' && body.assignedTo === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'assignedTo is required for assign.',
        path: ['assignedTo'],
      })
    }
    if (body.action === 'move' && body.folderId === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'folderId is required for move (null for No folder).',
        path: ['folderId'],
      })
    }
    if (body.action === 'copy' && body.preset === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'preset is required for copy.', path: ['preset'] })
    }
    if (body.action === 'copy' && body.preset === 'copy' && body.folderId === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'folderId is required for Copy (null for No folder).',
        path: ['folderId'],
      })
    }
  })

export type BulkCasesBody = z.infer<typeof bulkCasesBodySchema>

/** GET …/recycle-bin/cases: one page of the case recycle bin (WI-21). */
export const caseRecycleBinPageQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(250).default(25),
  q: z.string().trim().max(200).optional(),
})

/** WI-100: a folder's order among its siblings (`folders.position`, a signed int). */
const folderPosition = z.number().int().min(0).max(2_147_483_647)

export const createFolderBodySchema = z.object({
  name: z.string().trim().min(1).max(255),
  parentId: ulid.nullable().optional(),
  description: z.string().trim().max(65535).optional(),
  /** WI-100: order among siblings; 0 when omitted, as before. */
  position: folderPosition.optional(),
  ...externalRefFields,
  ...importAuthorFields,
}).refine(bothOrNeither, BOTH_OR_NEITHER)

export type CreateFolderBody = z.infer<typeof createFolderBodySchema>

export const updateFolderBodySchema = z
  .object({
    name: z.string().trim().min(1).max(255).optional(),
    parentId: ulid.nullable().optional(),
    /** WI-100: order among siblings (no screen uses it yet; the tree sorts by name). */
    position: folderPosition.optional(),
  })
  .refine((body) => body.name !== undefined || body.parentId !== undefined || body.position !== undefined, {
    message: 'At least one folder field is required.',
  })

export type UpdateFolderBody = z.infer<typeof updateFolderBodySchema>

export const moveCaseToProjectBodySchema = z.object({
  targetProjectId: ulid,
  folderId: ulid.nullable().optional(),
})

export type MoveCaseToProjectBody = z.infer<typeof moveCaseToProjectBodySchema>

// Case comments (new-tables candidate, Phase C). stepId null/omitted => a
// general/case-level comment; a step id => a step comment. The author is the
// session actor, resolved server-side, unless an import supplies `authorId`
// (WI-94, import permission; a user of the org, active or not).
export const createCaseCommentBodySchema = z.object({
  stepId: ulid.nullable().optional(),
  body: z.string().trim().min(1).max(65535),
  ...externalRefFields,
  createdAt: importDate.optional(),
  authorId: ulid.optional(),
}).refine(bothOrNeither, BOTH_OR_NEITHER)

export type CreateCaseCommentBody = z.infer<typeof createCaseCommentBodySchema>

// Requirements (new-tables candidate, Phase D). projectId comes from the route
// segment. Status is the DB's lowercase enum — requirement-client.ts maps it
// to/from the Capitalized frontend RequirementStatus.
const requirementStatus = z.enum(['draft', 'approved', 'implemented', 'obsolete'])

/** PATCH — at least one of title/description/status (S2-04 / BUG-06). */
export const updateRequirementBodySchema = z
  .object({
    title: z.string().trim().min(1).max(500).optional(),
    description: z.string().trim().max(65535).nullable().optional(),
    status: requirementStatus.optional(),
  })
  .refine((b) => b.title !== undefined || b.description !== undefined || b.status !== undefined, {
    message: 'At least one of title, description, or status is required',
  })

export type UpdateRequirementBody = z.infer<typeof updateRequirementBodySchema>

export const linkRequirementBodySchema = z.object({
  requirementId: ulid,
})

export type LinkRequirementBody = z.infer<typeof linkRequirementBodySchema>

export const linkDefectToCaseBodySchema = z.object({
  defectId: ulid,
})

export type LinkDefectToCaseBody = z.infer<typeof linkDefectToCaseBodySchema>

const planStatus = z.enum(['draft', 'active', 'archived'])

// GAP-01: the authored TestQuery[] definition, persisted verbatim on
// test_plans.query_definition. Faithful to demo-model.ts's TestQuery — the enum
// fields are validated, but the id/value/id-list fields stay permissive
// (z.string()) on purpose: folderIds may include the '__unfiled__' sentinel and
// caseIds are internal Case ids (not always ULIDs), so we round-trip them
// exactly rather than reject stored definitions. The server now interprets
// these via `@testlane/db/predicates` (plan-parity / emptyMeans: 'none').
// A new OR-capable FilterGroupSet schema sits alongside; this shape is unchanged.
const queryConditionSchema = z.object({
  field: z.enum(['title', 'priority', 'type', 'assignee', 'tags', 'caseKey']),
  operator: z.enum(['contains', 'not_contains', 'equals', 'not_equals']),
  value: z.string().max(2000),
})

export const testQueryDefinitionSchema = z.object({
  id: z.string().min(1).max(200),
  title: z.string().max(500),
  type: z.enum(['condition', 'folder', 'static']),
  conditions: z.array(queryConditionSchema).optional(),
  folderIds: z.array(z.string().max(200)).optional(),
  caseIds: z.array(z.string().max(200)).optional(),
})

/**
 * OR-of-AND FilterGroupSet. Added alongside the persisted plan shape — do not
 * migrate stored query_definition payloads onto this. Field ids and operators
 * are validated against the shared Cases registry.
 */
export const filterConditionSchema = z
  .object({
    field: z.string().min(1).max(100),
    operator: z.enum(['equals', 'not_equals', 'contains', 'not_contains', 'has_any', 'has_none']),
    value: z.string().max(MAX_CONDITION_VALUE_LENGTH),
  })
  .superRefine((cond, ctx) => {
    const def = getCaseField(cond.field)
    if (def) {
      if (!def.operators.includes(cond.operator)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Operator ${cond.operator} is not allowed on field ${cond.field}`,
          path: ['operator'],
        })
      }
      return
    }
    // Custom-field ids are ULIDs appended via casesFieldRegistry at request time.
    if (!/^[0-9A-HJKMNP-TV-Z]{26}$/i.test(cond.field)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Unknown filter field: ${cond.field}`,
        path: ['field'],
      })
    }
  })

export const filterGroupSchema = z
  .object({
    conditions: z.array(filterConditionSchema).max(MAX_CONDITIONS_PER_GROUP),
  })
  .strict()

export const filterGroupSetSchema = z
  .object({
    groups: z.array(filterGroupSchema).max(MAX_FILTER_GROUPS),
  })
  .superRefine((set, ctx) => {
    let customCount = 0
    for (const group of set.groups) {
      for (const cond of group.conditions) {
        if (!getCaseField(cond.field)) customCount += 1
      }
    }
    if (customCount > MAX_CUSTOM_FIELD_CONDITIONS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `At most ${MAX_CUSTOM_FIELD_CONDITIONS} custom-field conditions are allowed`,
        path: ['groups'],
      })
    }
  })

export type FilterGroupSetBody = z.infer<typeof filterGroupSetSchema>

export const resolvePlanQueriesBodySchema = z.object({
  queryDefinition: z.array(testQueryDefinitionSchema),
})

export type ResolvePlanQueriesBody = z.infer<typeof resolvePlanQueriesBodySchema>

export const createPlanBodySchema = z.object({
  title: z.string().trim().min(1).max(500),
  description: z.string().trim().max(65535).optional(),
  environment: z.string().trim().min(1).max(100).optional(),
  ownerId: ulid.optional(),
  assigneeIds: z.array(ulid).optional(),
  caseIds: z.array(ulid).optional(),
  queryDefinition: z.array(testQueryDefinitionSchema).nullable().optional(),
  ...externalRefFields,
  ...importAuthorFields,
}).refine(bothOrNeither, BOTH_OR_NEITHER)

export type CreatePlanBody = z.infer<typeof createPlanBodySchema>

export const updatePlanBodySchema = z.object({
  title: z.string().trim().min(1).max(500).optional(),
  description: z.string().trim().max(65535).nullable().optional(),
  status: planStatus.optional(),
  environment: z.string().trim().min(1).max(100).nullable().optional(),
  ownerId: ulid.nullable().optional(),
  assigneeIds: z.array(ulid).optional(),
  queryDefinition: z.array(testQueryDefinitionSchema).nullable().optional(),
})

export type UpdatePlanBody = z.infer<typeof updatePlanBodySchema>

export const setPlanCasesBodySchema = z.object({
  caseIds: z.array(ulid),
})

export type SetPlanCasesBody = z.infer<typeof setPlanCasesBodySchema>

// Defect links (Phase 6) hang off /api/runs/* (projectId comes from the body,
// matching that route family's existing flat convention — see
// updateCaseResultBodySchema above — not the nested /api/projects/[projectId]/...
// convention used by cases/plans/dashboard).

export const linkDefectBodySchema = z.object({
  projectId: ulid,
  defectRef: z.string().trim().min(1).max(100),
  defectUrl: z.string().trim().url().max(500).optional(),
  // Internal defect FK (new-tables candidate, Phase E). Additive/optional — when
  // present the link points at a real `defects` row and defectRef is its DEF-<n>
  // key; when absent, defectRef is a free-text external ref (unchanged path).
  defectId: ulid.optional(),
})

export type LinkDefectBody = z.infer<typeof linkDefectBodySchema>

// Defect entities (new-tables candidate, Phase E) use the nested
// /api/projects/[projectId]/defects convention (project-level entity, like
// requirements). Status enum is lowercase; defect-client.ts maps it to/from the
// Capitalized frontend DefectStatus. Severity is lowercase end-to-end.
const defectStatus = z.enum(['open', 'in_progress', 'resolved', 'closed'])
const defectSeverity = z.enum(['critical', 'high', 'medium', 'low'])

/** PATCH — at least one of title/description/status/severity/external* (S2-04 / BUG-06). */
export const updateDefectBodySchema = z
  .object({
    title: z.string().trim().min(1).max(500).optional(),
    description: z.string().trim().max(65535).nullable().optional(),
    status: defectStatus.optional(),
    severity: defectSeverity.optional(),
    externalKey: z.string().trim().min(1).max(100).nullable().optional(),
    externalUrl: z.string().trim().url().max(500).nullable().optional(),
  })
  .refine(
    (b) =>
      b.title !== undefined ||
      b.description !== undefined ||
      b.status !== undefined ||
      b.severity !== undefined ||
      b.externalKey !== undefined ||
      b.externalUrl !== undefined,
    {
      message:
        'At least one of title, description, status, severity, externalKey, or externalUrl is required',
    },
  )

export type UpdateDefectBody = z.infer<typeof updateDefectBodySchema>

/** POST /api/projects/[projectId]/jira/issues — create a Jira issue and optionally link it. */
export const createJiraIssueBodySchema = z
  .object({
    summary: z.string().trim().min(1).max(500),
    description: z.string().trim().max(32000).optional(),
    assigneeEmail: z.string().trim().email().max(320).optional(),
    assigneeAccountId: z.string().trim().min(1).max(128).optional(),
    /** When set, store Jira key/URL on this Testlane defect entity. */
    defectId: ulid.optional(),
    /** Link the created Jira key to this run + case (testCaseId = original case id). */
    testRunId: ulid.optional(),
    testCaseId: ulid.optional(),
    /** Prefer testCaseId; testRunCaseId accepted when the client already knows it. */
    testRunCaseId: ulid.optional(),
  })
  .refine(
    (b) => {
      if (b.testRunId === undefined && b.testCaseId === undefined && b.testRunCaseId === undefined) {
        return true
      }
      if (b.testRunId === undefined) return false
      return b.testCaseId !== undefined || b.testRunCaseId !== undefined
    },
    { message: 'testRunId requires testCaseId or testRunCaseId' },
  )

export type CreateJiraIssueBody = z.infer<typeof createJiraIssueBodySchema>

export const unlinkDefectBodySchema = z.object({
  projectId: ulid,
})

export type UnlinkDefectBody = z.infer<typeof unlinkDefectBodySchema>

export const listDefectLinksQuerySchema = z.object({
  projectId: ulid,
  includeUnlinked: z.coerce.boolean().optional(),
})

export type ListDefectLinksQuery = z.infer<typeof listDefectLinksQuerySchema>

// Audit log reads (Phase 6) use the nested /api/projects/[projectId]/...
// convention, matching cases/plans/dashboard.

// Project cloning ("Create Demo Project") — projectId (clone source) comes
// from the route segment, not the body.

export const cloneProjectBodySchema = z.object({
  slug: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .regex(/^[a-z0-9-]+$/, 'Slug must be lowercase letters, numbers, and hyphens')
    .optional(),
  name: z.string().trim().min(1).max(255).optional(),
})

export type CloneProjectBody = z.infer<typeof cloneProjectBodySchema>

export const listAuditLogQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(200).optional(),
    before: z.coerce.date().optional(),
    /** Tie-breaker for the compound `(createdAt, id)` audit cursor. */
    beforeId: ulid.optional(),
    /** NEW-12 — area code; AuditService's AUDIT_AREA_MAP maps it to entity types. `org` (WI-26) matches only rows with no project. */
    area: z.enum(['cases', 'runs', 'plans', 'users', 'org']).optional(),
    /** Entity trail: `entityType` + `entityId`. Not `ulid`: older rows' ids may differ. */
    entityType: z.string().trim().min(1).max(50).optional(),
    entityId: z.string().trim().min(1).max(26).optional(),
    actorId: ulid.optional(),
    /** Inclusive UTC bounds on createdAt; `2026-10-07` parses as UTC midnight. */
    from: z.coerce.date().optional(),
    to: z.coerce.date().optional(),
    /** WI-115 / WI-122 — `1` adds `total` and `totalCapped` (capped at 10,000) beside the page; list routes only. */
    includeTotal: z.enum(['1']).optional().transform((value) => value === '1'),
  })
  .refine((q) => q.entityId === undefined || q.entityType !== undefined, {
    message: 'entityId requires entityType',
    path: ['entityId'],
  })
  .refine((q) => !q.from || !q.to || q.from.getTime() <= q.to.getTime(), {
    message: 'from must not be after to',
    path: ['from'],
  })

export type ListAuditLogQuery = z.infer<typeof listAuditLogQuerySchema>

/** The filter subset of the audit query; matches AuditService's AuditListFilters. */
export type AuditListFilters = Pick<ListAuditLogQuery, 'area' | 'entityType' | 'entityId' | 'actorId' | 'from' | 'to'> & {
  includeSignIns?: boolean
}

const AUDIT_QUERY_PARAMS = ['limit', 'before', 'beforeId', 'area', 'entityType', 'entityId', 'actorId', 'from', 'to', 'includeTotal'] as const

/** Parse the audit list / trail / export query string (empty params count as absent). */
export function parseAuditLogQuery(searchParams: URLSearchParams): ListAuditLogQuery {
  const raw: Record<string, string | undefined> = {}
  for (const key of AUDIT_QUERY_PARAMS) {
    const value = searchParams.get(key)
    raw[key] = value === null || value === '' ? undefined : value
  }
  return listAuditLogQuerySchema.parse(raw)
}

/** `includeSignIns=1|true|0|false` on the admin and `/me` audit routes (sign-ins are left out by default there). */
const includeSignInsParam = z
  .enum(['1', 'true', '0', 'false'])
  .optional()
  .transform((value) => value === '1' || value === 'true')

function parseIncludeSignIns(searchParams: URLSearchParams): boolean {
  const raw = searchParams.get('includeSignIns')
  return includeSignInsParam.parse(raw === null || raw === '' ? undefined : raw)
}

/** The `/me` audit routes' query: the shared one plus `includeSignIns`. */
export type ListMyAuditLogQuery = ListAuditLogQuery & { includeSignIns: boolean }

export function parseMyAuditLogQuery(searchParams: URLSearchParams): ListMyAuditLogQuery {
  return { ...parseAuditLogQuery(searchParams), includeSignIns: parseIncludeSignIns(searchParams) }
}

/** WI-26 — the admin route's query: the shared one plus a `projectId` filter and `includeSignIns` (admin only). */
export type ListOrgAuditLogQuery = ListMyAuditLogQuery & { projectId?: string }

/** Parse `/api/admin/audit` (and its export): the shared audit query plus `projectId` and `includeSignIns`. */
export function parseOrgAuditLogQuery(searchParams: URLSearchParams): ListOrgAuditLogQuery {
  const query = parseMyAuditLogQuery(searchParams)
  const raw = searchParams.get('projectId')
  const projectId = ulid.optional().parse(raw === null || raw === '' ? undefined : raw)
  return { ...query, projectId }
}

/** The filter subset of a parsed audit query, for the service calls (`includeSignIns` only where the route parses it). */
export function auditFiltersFromQuery(query: ListAuditLogQuery & { includeSignIns?: boolean }): AuditListFilters {
  const { area, entityType, entityId, actorId, from, to, includeSignIns } = query
  return { area, entityType, entityId, actorId, from, to, includeSignIns }
}

// Admin settings — role definitions + API keys (Phase G). Global/org-scoped
// (the Admin panel is not project-scoped); the actor's org is derived server-
// side, so no orgId in the body. `permissions` is a permissive boolean map so
// the frontend RolePermissions shape (16 keys, rbac.ts) round-trips faithfully.

const rolePermissions = z.record(z.boolean())

export const createRoleDefinitionBodySchema = z.object({
  name: z.string().trim().min(1).max(255),
  description: z.string().trim().max(65535).nullable().optional(),
  isProjectLevel: z.boolean(),
  permissions: rolePermissions,
})

export type CreateRoleDefinitionBody = z.infer<typeof createRoleDefinitionBodySchema>

export const updateRoleDefinitionBodySchema = z
  .object({
    name: z.string().trim().min(1).max(255),
    description: z.string().trim().max(65535).nullable(),
    isProjectLevel: z.boolean(),
    permissions: rolePermissions,
  })
  .partial()

export type UpdateRoleDefinitionBody = z.infer<typeof updateRoleDefinitionBodySchema>

/** WI-91 (R2): DELETE /api/projects/{id}/import names the project's slug, a guard against a wrong id. */
export const deleteImportBodySchema = z.object({
  confirmSlug: z.string().min(1).max(100),
})

/** WI-102: `DELETE /api/projects/{projectId}`: the project key, typed to confirm (case-insensitive). */
export const deleteProjectBodySchema = z.object({
  confirmKey: z.string().min(1).max(100),
})

/**
 * WI-188: what a key may do (`write` default, `read`, `results`) and, optionally, the 1-50 projects it
 * reaches (absent = every project its user reaches). Fixed at creation.
 */
const apiKeyScopeFields = {
  access: z.enum(['write', 'read', 'results']).optional(),
  projectIds: z
    .array(ulid)
    .min(1)
    .max(50)
    .refine((ids) => new Set(ids).size === ids.length, 'A project is listed twice.')
    .optional(),
}

/** WI-98 (R9): a token for `userId` (the caller, or a user they can manage); expiry optional; WI-188 scope. */
export const createApiKeyBodySchema = z.object({
  name: z.string().trim().min(1).max(255),
  userId: ulid,
  expiresAt: z.string().datetime({ offset: true }).nullable().optional(),
  ...apiKeyScopeFields,
})

export type CreateApiKeyBody = z.infer<typeof createApiKeyBodySchema>

/**
 * WI-110: a token acting as the caller (My Account). Strict: there is no `userId`, and any extra
 * field is a 400, so this route can only ever mint for the caller.
 */
export const createOwnApiKeyBodySchema = z
  .object({
    name: z.string().trim().min(1).max(255),
    expiresAt: z.string().datetime({ offset: true }).nullable().optional(),
    ...apiKeyScopeFields,
  })
  .strict()

export type CreateOwnApiKeyBody = z.infer<typeof createOwnApiKeyBodySchema>

// Custom fields — frontend AdminCustomField labels are deliberately preserved
// at the API boundary; the DB service maps them to snake_case enum values.
export const customFieldTypeSchema = z.enum([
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
])

const customFieldProjectIdsSchema = z.union([z.array(ulid), z.literal('all')])

export const createCustomFieldBodySchema = z.object({
  name: z.string().trim().min(1).max(255),
  type: customFieldTypeSchema,
  required: z.boolean().default(false),
  enabled: z.boolean().default(true),
  inNewProjects: z.boolean().default(false),
  projectIds: customFieldProjectIdsSchema.default([]),
  values: z.array(z.string().trim().min(1).max(1000)).optional(),
  asDropdown: z.boolean().optional(),
})

export type CreateCustomFieldBody = z.infer<typeof createCustomFieldBodySchema>

export const updateCustomFieldBodySchema = createCustomFieldBodySchema.partial().extend({
  confirmClearValues: z.boolean().optional(),
})

export type UpdateCustomFieldBody = z.infer<typeof updateCustomFieldBodySchema>

export const setCustomFieldAssignmentsBodySchema = z.object({
  projectIds: customFieldProjectIdsSchema,
})

export type SetCustomFieldAssignmentsBody = z.infer<
  typeof setCustomFieldAssignmentsBodySchema
>

export const setProjectActiveCustomFieldsBodySchema = z.object({
  fieldIds: z.array(ulid).max(500),
})

export type SetProjectActiveCustomFieldsBody = z.infer<
  typeof setProjectActiveCustomFieldsBodySchema
>

export const getCasesCustomFieldValuesBodySchema = z.object({
  caseIds: z.array(ulid).min(1).max(500),
})

export const setCaseCustomFieldValuesBodySchema = z.object({
  values: z.record(customFieldValueSchema),
})

export type SetCaseCustomFieldValuesBody = z.infer<
  typeof setCaseCustomFieldValuesBodySchema
>

// ---------------------------------------------------------------------------
// Attachments (Task 12; WI-92: bytes in S3)
// ---------------------------------------------------------------------------

export const attachmentEntityTypeSchema = z.enum([
  'test_case',
  'defect',
  'test_run_case',
  'run_execution_comment',
  'run_step_result',
])

/** The owner of a list; optional (both or neither) when the external-ID filter is sent (WI-92). */
export const listAttachmentsQuerySchema = z
  .object({
    entityType: attachmentEntityTypeSchema.optional(),
    entityId: ulid.optional(),
  })
  .refine((q) => (q.entityType === undefined) === (q.entityId === undefined), {
    message: 'entityType and entityId must be sent together.',
  })

export type ListAttachmentsQuery = z.infer<typeof listAttachmentsQuerySchema>

/** The owner and file description every upload path carries (form fields validate with it too). */
export const attachmentTargetSchema = z.object({
  entityType: attachmentEntityTypeSchema,
  entityId: ulid,
  filename: z.string().trim().min(1).max(500),
  contentType: z.string().trim().min(1).max(255),
})

/**
 * Import-only fields on an attachment create (WI-92 external IDs, WI-94 original uploader and
 * time); the service refuses them without the import permission.
 */
const attachmentImportFields = {
  ...externalRefFields,
  uploadedAt: z.string().trim().min(1).max(40).optional(),
  uploadedBy: ulid.optional(),
}

/** The form path's fields: the owner and file description plus the import-only fields. */
export const attachmentFormFieldsSchema = attachmentTargetSchema.extend(attachmentImportFields).refine(bothOrNeither, BOTH_OR_NEITHER)

/** POST …/attachments/uploads — step one of a pre-signed upload (an external ID may skip the bytes). */
export const presignUploadBodySchema = attachmentTargetSchema
  .extend({
    sizeBytes: z.number().int().positive(),
    ...externalRefFields,
  })
  .refine(bothOrNeither, BOTH_OR_NEITHER)

export type PresignUploadBody = z.infer<typeof presignUploadBodySchema>

/** POST …/attachments — step two of a pre-signed upload (`upload.uploadId` from step one). */
export const completeAttachmentUploadBodySchema = attachmentTargetSchema.extend({
  ...attachmentImportFields,
  upload: z.object({
    uploadId: ulid,
    s3UploadId: z.string().min(1).max(1024).optional(),
    parts: z
      .array(z.object({ partNumber: z.number().int().min(1).max(10000), etag: z.string().min(1).max(200) }))
      .max(10000)
      .optional(),
  }),
}).refine(bothOrNeither, BOTH_OR_NEITHER)

/** POST …/attachments — deprecated JSON body with base64 content (capped at ATTACHMENT_FORM_MAX_BYTES). */
export const legacyAttachmentBodySchema = attachmentTargetSchema.extend({
  ...attachmentImportFields,
  /** Raw base64 or a data: URL; service strips the prefix. */
  contentBase64: z.string().min(1),
}).refine(bothOrNeither, BOTH_OR_NEITHER)

export const createAttachmentBodySchema = z.union([completeAttachmentUploadBodySchema, legacyAttachmentBodySchema])

export type CreateAttachmentBody = z.infer<typeof createAttachmentBodySchema>

// ---------------------------------------------------------------------------
// Report shares (Task 12) — frozen snapshot + unguessable token
// ---------------------------------------------------------------------------

const reportShareSnapshotSchema = z.object({
  projectName: z.string().min(1).max(255),
  title: z.string().min(1).max(255),
  scopeLabel: z.string().min(1).max(500),
  kpis: z.object({
    passRate: z.number().nullable(),
    runCoveragePct: z.number(),
    coveredCaseCount: z.number().int(),
    totalCaseCount: z.number().int(),
    openFailures: z.number().int(),
    blocked: z.number().int(),
    executedCount: z.number().int(),
    passedCount: z.number().int(),
  }),
  runs: z.array(
    z.object({
      runKey: z.string(),
      name: z.string(),
      passed: z.number().int(),
      failed: z.number().int(),
      blocked: z.number().int(),
      skipped: z.number().int(),
      notRun: z.number().int(),
      total: z.number().int(),
      passRate: z.number().nullable(),
    }),
  ),
  topFailing: z.array(
    z.object({
      caseKey: z.string(),
      title: z.string(),
      failCount: z.number().int(),
    }),
  ),
  effectiveness: z
    .object({
      defectsPer100Executions: z.number().nullable(),
      flakyCaseRate: z.number().nullable(),
      flakyCaseCount: z.number().int(),
      avgHoursToFirstResult: z.number().nullable(),
    })
    .nullable(),
})

export const createReportShareBodySchema = z.object({
  title: z.string().trim().min(1).max(255),
  scopeType: z.enum(['project', 'plan', 'run']),
  scopeId: ulid.nullable().optional(),
  rangeRuns: z.number().int().min(0).max(500),
  compare: z.boolean(),
  /** Ignored (the server computes the stored snapshot); kept only for older clients that still send it (WI-44). */
  snapshot: reportShareSnapshotSchema.optional(),
})

/**
 * N-WI-9: save a Reports view on the server (same contents as Save as report: scope, range, Compare), with an
 * optional description (WI-212). Create similar (WI-213) posts here too.
 */
export const createSavedReportBodySchema = z.object({
  name: z.string().trim().min(1).max(255),
  // Trimmed before the 1,000 limit, as the service counts it (WI-212).
  description: z.string().trim().max(1000).nullable().optional(),
  scopeType: z.enum(['project', 'plan', 'run']),
  scopeId: ulid.nullable().optional(),
  rangeRuns: z.number().int().min(0).max(500),
  compare: z.boolean(),
  isShared: z.boolean().optional(),
})

/**
 * WI-212: edit a saved report: any subset of name, description, scope, range, Compare and Share with project; at
 * least one field. A scope is a pair: `scopeId` only with `scopeType` (null or absent for `project`).
 */
export const updateSavedReportBodySchema = z
  .object({
    name: z.string().trim().min(1).max(255).optional(),
    description: z.string().trim().max(1000).nullable().optional(),
    scopeType: z.enum(['project', 'plan', 'run']).optional(),
    scopeId: ulid.nullable().optional(),
    rangeRuns: z.number().int().min(0).max(500).optional(),
    compare: z.boolean().optional(),
    isShared: z.boolean().optional(),
  })
  .refine((b) => Object.values(b).some((v) => v !== undefined), {
    message: 'Give at least one field to change.',
  })
  .refine((b) => b.scopeId === undefined || b.scopeType !== undefined, {
    message: 'scopeId needs scopeType.',
    path: ['scopeId'],
  })

export const emailReportShareBodySchema = createReportShareBodySchema
  .omit({ snapshot: true })
  .extend({
    to: z.string().trim().email().max(320),
  })

export type EmailReportShareBody = z.infer<typeof emailReportShareBodySchema>

/**
 * WI-160: the run report's options, as Testiny's "Create test run report" dialog
 * offers them. Mirrors RunReportOptions in packages/db/services/report-print/types.ts
 * (and the client copy, apps/web/src/fresh/data/report-options.ts): keep the three in step.
 * Every key is optional: a missing one takes Testiny's default.
 */
export const reportFilterConditionSchema = z
  .object({
    // The service checks the field names something in the project: an unknown one is 400 INVALID_INPUT.
    field: z.string().min(1).max(64),
    op: z.enum(['eq', 'ne']),
    value: z.string().max(500),
  })
  .strict()

export const runReportOptionsSchema = z
  .object({
    filter: z.array(reportFilterConditionSchema).max(10).optional(),
    runDescription: z.boolean().optional(),
    additionalDescription: z.string().max(5000).nullable().optional(),
    notPassedSummary: z.boolean().optional(),
    requirementsSummary: z.boolean().optional(),
    defectsSummary: z.boolean().optional(),
    casesWithoutRequirements: z.boolean().optional(),
    caseDetails: z.boolean().optional(),
    details: z
      .object({
        includePassed: z.boolean().optional(),
        resultCommentsAndAttachments: z.boolean().optional(),
        resultHistory: z.boolean().optional(),
        caseContent: z.boolean().optional(),
        folders: z.boolean().optional(),
        additionalFields: z.array(z.string().max(64)).max(50).optional(),
        caseAttachments: z.boolean().optional(),
        linkedRequirements: z.boolean().optional(),
        linkedDefects: z.boolean().optional(),
      })
      .strict()
      .optional(),
    auditTrail: z.boolean().optional(),
    linksClickable: z.boolean().optional(),
    /** The plan report's Test plan description (entry 'plan'). */
    planDescription: z.boolean().optional(),
  })
  .strict()

export const generateExportBodySchema = z.object({
  // WI-160: 'plan' is the test plan report (PDF only; the service refuses CSV with 400 INVALID_INPUT).
  entry: z.enum(['run', 'dashboard', 'reports', 'plan']),
  // 'excel' is no longer offered; kept only for history entries created before WI-28.
  format: z.enum(['csv', 'excel', 'pdf']),
  sections: z
    .array(z.enum(['summary', 'perCase', 'stepDetail', 'defects', 'requirements', 'auditTrail']))
    .min(1)
    .max(8),
  scopeLabel: z.string().trim().min(1).max(500),
  fileStem: z.string().trim().min(1).max(200),
  runId: ulid.optional(),
  caseIds: z.array(z.string().max(200)).max(10000).optional(),
  /** WI-160: the PDF report's options (a run's or a plan's PDF). */
  reportOptions: runReportOptionsSchema.optional(),
  /** WI-160: the plan report's plan and the runs of it to print. */
  planId: ulid.optional(),
  runIds: z.array(ulid).min(1).max(200).optional(),
  /** WI-160: the viewer's IANA time zone for the PDF's dates; an unknown one prints in UTC. */
  timeZone: z.string().max(64).optional(),
  /**
   * BUG-580: the Reports screen's scope and range, read only for `entry: 'reports'`; its runs are the ones the Reports
   * summary counts. Without it a `reports` export prints every run, as before.
   */
  reportScope: z
    .object({
      scopeType: z.enum(['project', 'plan', 'run']),
      scopeId: ulid.optional(),
      rangeRuns: z.number().int().min(0).max(500),
    })
    .superRefine(refineReportScope)
    .optional(),
})

export type GenerateExportBody = z.infer<typeof generateExportBodySchema>

export type CreateReportShareBody = z.infer<typeof createReportShareBodySchema>

/** POST /api/admin/email/test — admin-only SMTP smoke send. */
export const sendTestEmailBodySchema = z.object({
  to: z.string().trim().email().max(255),
  subject: z.string().trim().min(1).max(200).optional(),
  text: z.string().trim().min(1).max(10000).optional(),
})

export type SendTestEmailBody = z.infer<typeof sendTestEmailBodySchema>

/** PATCH /api/admin/mail-settings — blank password means unchanged. */
export const updateAdminMailSettingsBodySchema = z
  .object({
    host: z.string().trim().min(1).max(255).nullable().optional(),
    port: z.number().int().min(1).max(65535).nullable().optional(),
    encryption: z.enum(['none', 'tls', 'starttls']).nullable().optional(),
    fromAddress: z.string().trim().email().max(320).nullable().optional(),
    replyTo: z.string().trim().email().max(320).nullable().optional(),
    enabled: z.boolean().optional(),
    smtpUser: z.string().trim().min(1).max(320).nullable().optional(),
    password: z.string().max(1000).optional(),
  })
  .strict()
  .refine((patch) => Object.keys(patch).length > 0, {
    message: 'At least one mail setting must be provided.',
  })

export type UpdateAdminMailSettingsBody = z.infer<
  typeof updateAdminMailSettingsBodySchema
>

export const jiraProjectScopeBodySchema = z.object({
  projectId: z.string().length(26),
  enabledForDefects: z.boolean(),
  enabledForRequirements: z.boolean(),
})

export const upsertAdminJiraIntegrationBodySchema = z.object({
  id: z.string().length(26).optional(),
  name: z.string().trim().min(1).max(200),
  active: z.boolean(),
  readOnly: z.boolean(),
  jiraSiteUrl: z.string().trim().url().max(500),
  // WI-75: the sign-in method Testlane uses; both methods' details stay stored.
  authMethod: z.enum(['api_token', 'oauth']),
  apiTokenScoped: z.boolean().optional(),
  jiraCloudId: z.string().trim().max(64).optional(),
  jiraEmail: z.string().trim().email().max(320).optional(),
  apiToken: z.string().max(1000).optional(),
  oauthClientId: z.string().trim().max(255).optional(),
  oauthClientSecret: z.string().max(1000).optional(),
  projectScopes: z.array(jiraProjectScopeBodySchema),
})

export type UpsertAdminJiraIntegrationBody = z.infer<
  typeof upsertAdminJiraIntegrationBodySchema
>

/** WI-75: a blank secret with `integrationId` tests the stored one (same site only). */
export const testAdminJiraIntegrationBodySchema = z.object({
  integrationId: z.string().length(26).optional(),
  authMethod: z.enum(['api_token', 'oauth']),
  jiraSiteUrl: z.string().trim().url().max(500),
  apiTokenScoped: z.boolean().optional(),
  jiraCloudId: z.string().trim().max(64).optional(),
  jiraEmail: z.string().trim().email().max(320).optional(),
  apiToken: z.string().max(1000).optional(),
  oauthClientId: z.string().trim().max(255).optional(),
  oauthClientSecret: z.string().max(1000).optional(),
})

export type TestAdminJiraIntegrationBody = z.infer<
  typeof testAdminJiraIntegrationBodySchema
>

/** F8: GET /api/notifications — the caller's own notifications, keyset on id. */
export const listNotificationsQuerySchema = z.object({
  state: z.enum(['unread', 'read', 'all']).optional(),
  limit: z.coerce.number().int().min(1).max(50).optional(),
  before: ulid.optional(),
})

export type ListNotificationsQuery = z.infer<typeof listNotificationsQuerySchema>

/** F8: GET /api/bulk-jobs — the caller's own background jobs, keyset on id. */
export const listMyBulkJobsQuerySchema = z.object({
  state: z.enum(['active', 'finished', 'all']).optional(),
  limit: z.coerce.number().int().min(1).max(50).optional(),
  before: ulid.optional(),
})

export type ListMyBulkJobsQuery = z.infer<typeof listMyBulkJobsQuerySchema>

/** F12: GET /api/admin/bulk-jobs — every job in the organisation (org admins only). */
export const listAdminBulkJobsQuerySchema = z.object({
  projectId: ulid.optional(),
  state: z.enum(['active', 'finished', 'all']).optional(),
  status: z.enum(['queued', 'running', 'succeeded', 'failed']).optional(),
  jobType: z
    .enum([
      'run_create',
      'run_duplicate',
      'plan_set_cases',
      'import_rollback',
      'import_run',
      'bulk_cases',
      'bulk_add_to_run',
      'project_delete',
      'run_purge',
      'automation_ingest',
      'project_clone',
    ])
    .optional(),
  /** WI-122: up to 100 a page (the Background Jobs pager's largest size). */
  limit: z.coerce.number().int().min(1).max(100).optional(),
  before: ulid.optional(),
  /** WI-122 — `1` adds `total` and `totalCapped` (every filter, no cursor; capped at 10,000). */
  includeTotal: z.enum(['1']).optional().transform((value) => value === '1'),
})

export type ListAdminBulkJobsQuery = z.infer<typeof listAdminBulkJobsQuerySchema>

// ---------------------------------------------------------------------------
// Milestones (WI-100; N-WI-21 part 1)
// ---------------------------------------------------------------------------

/** YYYY-MM-DD, a real calendar date (the legacy due date; stored as that day 00:00:00Z). */
const milestoneDueDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'dueDate must be YYYY-MM-DD.')
  .refine((value) => !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().startsWith(value), {
    message: 'dueDate must be a real date.',
  })

/** ISO 8601 date-time with an offset (`2026-12-31T17:00:00Z`, `…+01:00`); stored in UTC. */
const milestoneDateTime = z.string().datetime({ offset: true })

const milestoneDateFields = {
  startAt: milestoneDateTime.nullable().optional(),
  dueAt: milestoneDateTime.nullable().optional(),
  dueDate: milestoneDueDate.nullable().optional(),
}

const NOT_BOTH_DUE = { message: 'Send dueAt or dueDate, not both.', path: ['dueAt'] }
const notBothDue = (body: { dueAt?: unknown; dueDate?: unknown }) => body.dueAt === undefined || body.dueDate === undefined

/**
 * POST /api/projects/{projectId}/milestones. `createdAt`, `createdBy` and the external ID pair are import-only.
 * Closing is not set here (task-02 adds close and reopen).
 */
export const createMilestoneBodySchema = z.object({
  title: z.string().trim().min(1).max(500),
  description: z.string().max(65535).nullable().optional(),
  ...milestoneDateFields,
  createdAt: importDate.optional(),
  createdBy: ulid.optional(),
  ...externalRefFields,
}).refine(bothOrNeither, BOTH_OR_NEITHER).refine(notBothDue, NOT_BOTH_DUE)

export type CreateMilestoneBody = z.infer<typeof createMilestoneBodySchema>

/** PATCH …/milestones/{milestoneId}: at least one of title, description, startAt, dueAt, dueDate. */
export const updateMilestoneBodySchema = z
  .object({
    title: z.string().trim().min(1).max(500).optional(),
    description: z.string().max(65535).nullable().optional(),
    ...milestoneDateFields,
  })
  .refine(
    (body) =>
      body.title !== undefined ||
      body.description !== undefined ||
      body.startAt !== undefined ||
      body.dueAt !== undefined ||
      body.dueDate !== undefined,
    { message: 'At least one milestone field is required.' },
  )
  .refine(notBothDue, NOT_BOTH_DUE)

/** GET /api/projects/{projectId}/milestones query: `status`, `q`, `sort`, `order` (N-WI-21). Unknown values → 400. */
export const listMilestonesQuerySchema = z.object({
  status: z.enum(['open', 'closed']).optional(),
  q: z.string().max(500).optional(),
  sort: z.enum(['dueAt', 'startAt', 'title', 'ref', 'createdAt', 'status']).optional(),
  order: z.enum(['asc', 'desc']).optional(),
})

export type ListMilestonesQuery = z.infer<typeof listMilestonesQuerySchema>

export type UpdateMilestoneBody = z.infer<typeof updateMilestoneBodySchema>

/**
 * POST …/milestones/{milestoneId}/close (N-WI-21 task-02): `{}`, or the import-only `closedAt` and `closedBy` together
 * (the original close time and person; import permission).
 */
export const closeMilestoneBodySchema = z
  .object({
    closedAt: importDate.optional(),
    closedBy: ulid.optional(),
  })
  .strict()
  .refine((body) => (body.closedAt === undefined) === (body.closedBy === undefined), {
    message: 'Send closedAt and closedBy together, or neither.',
  })

export type CloseMilestoneBody = z.infer<typeof closeMilestoneBodySchema>

/** PATCH …/milestones/{milestoneId}/runs (N-WI-21 task-02): at least one id, at most 500 in all, none in both. */
export const setMilestoneRunsBodySchema = z
  .object({
    add: z.array(ulid).optional(),
    remove: z.array(ulid).optional(),
  })
  .strict()
  .refine((body) => (body.add?.length ?? 0) + (body.remove?.length ?? 0) > 0, { message: 'Send at least one run id in add or remove.' })
  .refine((body) => (body.add?.length ?? 0) + (body.remove?.length ?? 0) <= 500, { message: 'At most 500 run ids in one call.' })
  .refine((body) => !(body.add ?? []).some((id) => (body.remove ?? []).includes(id)), { message: 'A run id is in both add and remove.' })

export type SetMilestoneRunsBody = z.infer<typeof setMilestoneRunsBodySchema>

/** N-WI-21 task-03: page from 1; pageSize 1-200, 50 when left out. */
const milestoneRollupPaging = {
  page: z.coerce.number().int().min(1).optional().default(1),
  pageSize: z.coerce.number().int().min(1).max(200).optional().default(50),
}

/** GET …/milestones/{milestoneId}/defects (N-WI-21 task-03). */
export const listMilestoneDefectsQuerySchema = z.object(milestoneRollupPaging)

/** GET …/milestones/{milestoneId}/requirements (N-WI-21 task-03). */
export const listMilestoneRequirementsQuerySchema = z.object({
  ...milestoneRollupPaging,
  q: z.string().trim().max(200).optional(),
  result: z.enum(['not_run', 'pass', 'fail', 'blocked', 'skip']).optional(),
  sort: z.enum(['key', 'status', 'result', 'run']).optional(),
  order: z.enum(['asc', 'desc']).optional(),
})

// ---------------------------------------------------------------------------
// WI-158b (part 1): Admin › Automation (Super Admin only, B1) and the run pin (B5)
// ---------------------------------------------------------------------------

/** The retention periods: `off` keeps automated runs; the others are days (AutomationSettingsService). */
export const automationRetentionSchema = z.enum(['off', '7', '30', '90', '365'])

/** `PATCH /api/admin/automation/settings`. */
export const updateAutomationSettingsBodySchema = z
  .object({
    retentionDays: automationRetentionSchema,
  })
  .strict()

/** `PATCH /api/admin/automation/sources`: a display name (null or empty clears it) and a retention (`inherit` follows the org). */
export const updateAutomationSourceBodySchema = z
  .object({
    projectId: ulid,
    name: z.string().trim().min(1).max(32),
    displayName: z.string().max(100).nullable().optional(),
    retention: z.union([automationRetentionSchema, z.literal('inherit')]).optional(),
  })
  .strict()

/** `PATCH /api/admin/automation/fields`: a display name (null or empty clears it). */
export const updateAutomationFieldBodySchema = z
  .object({
    name: z.string().trim().min(1).max(32),
    displayName: z.string().max(100).nullable(),
  })
  .strict()

/** `PUT` and `DELETE /api/runs/{runId}/pin`: the project in the query, as the run's other routes take it. */
export const runPinQuerySchema = z.object({
  projectId: ulid,
})

// ---------------------------------------------------------------------------
// N-WI-22 (support tickets in Testlane): bodies and queries for /api/support/**. Enums and limits come from the
// contract module (packages/db/src/support/contract.ts), so the routes and the shared types can't drift.
// ---------------------------------------------------------------------------

const supportTuple = <T extends string>(keys: readonly T[]) => keys as unknown as [T, ...T[]]

export const supportCreateTicketBodySchema = z
  .object({
    summary: z.string().trim().min(1).max(SUPPORT_LIMITS.summaryMax),
    description: z.string().trim().min(1).max(SUPPORT_LIMITS.descriptionMax),
    kind: z.enum(TICKET_KINDS),
    urgency: z.enum(URGENCIES),
    // Shape and size are the service's job (sanitiseSupportContext, 400 SUPPORT_CONTEXT_TOO_LARGE).
    context: z.unknown().optional(),
    projectId: ulid.nullable().optional(),
    followUpOf: z.string().trim().min(1).max(40).nullable().optional(),
  })
  .strict()

const supportStateList = z
  .string()
  .transform((s) => s.split(',').map((x) => x.trim()).filter(Boolean))
  .pipe(z.array(z.enum(TICKET_STATES)))

export const supportListTicketsQuerySchema = z
  .object({
    scope: z.enum(SUPPORT_SCOPES).optional(),
    queue: z.enum(SUPPORT_QUEUES).optional(),
    state: supportStateList.optional(),
    q: z.string().trim().max(200).optional(),
    cursor: z.string().max(500).optional(),
    limit: z.coerce.number().int().min(1).max(SUPPORT_LIMITS.listLimitMax).optional(),
  })
  .strict()

export const supportReplyBodySchema = z
  .object({
    body: z.string().trim().min(1).max(SUPPORT_LIMITS.replyMax),
    visibility: z.enum(['public', 'internal']).optional(),
  })
  .strict()

export const supportTransitionBodySchema = z
  .object({
    to: z.enum(TICKET_STATES),
    waitingReason: z.enum(WAITING_REASONS).nullable().optional(),
    note: z.string().trim().max(SUPPORT_LIMITS.replyMax).nullable().optional(),
  })
  .strict()

export const supportReopenBodySchema = z
  .object({ body: z.string().trim().max(SUPPORT_LIMITS.replyMax).nullable().optional() })
  .strict()

export const supportTriageBodySchema = z
  .object({
    impact: z.enum(IMPACTS).optional(),
    priority: z.enum(PRIORITIES).nullable().optional(),
    category: z.enum(supportTuple(SUPPORT_CATEGORY_KEYS)).nullable().optional(),
    subcategory: z.enum(supportTuple(SUPPORT_SUBCATEGORY_KEYS)).nullable().optional(),
    tier: z.enum(SUPPORT_TIERS).optional(),
    tags: z.array(z.string().trim().min(1).max(SUPPORT_LIMITS.tagLengthMax)).max(SUPPORT_LIMITS.tagsMax).optional(),
  })
  .strict()

export const supportAssignBodySchema = z.object({ assigneeUserId: ulid.nullable() }).strict()

export const supportAddLinkBodySchema = z
  .object({
    kind: z.enum(TICKET_LINK_KINDS),
    targetType: z.enum(TICKET_LINK_TARGET_TYPES),
    targetId: z.string().trim().min(1).max(64).nullable().optional(),
    targetKey: z.string().trim().min(1).max(64),
    projectId: ulid.nullable().optional(),
    relation: z.enum(TICKET_LINK_RELATIONS).optional(),
  })
  .strict()

export const supportRcaBodySchema = z.object({ body: z.string().trim().min(1).max(SUPPORT_LIMITS.replyMax) }).strict()

export const supportSetUserSupportBodySchema = z
  .object({ tier: z.enum(SUPPORT_TIERS).nullable().optional(), lead: z.boolean().optional() })
  .strict()
  .refine((b) => b.tier !== undefined || b.lead !== undefined, { message: 'Send tier, lead or both.' })
