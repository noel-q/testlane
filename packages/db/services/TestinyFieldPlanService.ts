/**
 * WI-177: the Testiny import's field plan as Testlane sees it: the Testiny fields read, the project's fields to map onto,
 * and what the import does with each source by default (D2). Shared by the plan route, the start's check (D3) and the
 * job, so all three agree.
 */

import { and, eq } from 'drizzle-orm'
import { customFieldDefinitions, projects } from '../schema'
import { db } from '../src/index'
import { assertPermission } from '../src/rbac/assert-min-role'
import { logger } from '../src/logger'
import { normaliseTestinyAddress } from '../src/testiny/allowlist'
import { createTestinyClient, type TestinyClient, type TestinyClientOptions } from '../src/testiny/client'
import { assertTestinySignedIn } from '../src/testiny/connect'
import {
  planTestinyFields,
  testlaneFieldAccepts,
  TESTINY_ID_FIELD_NAME,
  type PlannedTestinyField,
  type TestlaneFieldCandidate,
  type TestinyFieldChoice,
  type TestinyFieldPlan,
  type TestinyFieldSource,
} from '../src/testiny/field-plan'
import type { TestinyCustomField, TestinyCustomFieldList } from '../src/testiny/types'
import { DB_TYPE_BY_FRONTEND, loadAssignedFields, type FrontendCustomFieldType } from './CustomFieldService'

const FRONTEND_TYPE: Record<string, FrontendCustomFieldType> = Object.fromEntries(
  Object.entries(DB_TYPE_BY_FRONTEND).map(([frontend, stored]) => [stored, frontend as FrontendCustomFieldType]),
)

/** A Testiny find answer as a list, whether Testiny wraps it or not. */
function listOf<T>(value: unknown, key: string): T[] {
  if (Array.isArray(value)) return value as T[]
  const inner = (value as Record<string, unknown> | null)?.[key]
  return Array.isArray(inner) ? (inner as T[]) : []
}

/** Testiny's case fields used by this project (`options.projectIds`), from `custom-field/all`. */
export async function readTestinyFields(client: TestinyClient, testinyProjectId: number): Promise<TestinyCustomField[]> {
  const answer = await client.get<TestinyCustomFieldList | TestinyCustomField[]>('custom-field/all')
  const otherProjects: string[] = []
  const used = listOf<TestinyCustomField>(answer, 'fields').filter((field) => {
    const projectIds = field.options?.projectIds
    const usedHere = !Array.isArray(projectIds) || projectIds.includes(testinyProjectId)
    if (!usedHere && (!field.table || /test_?case/i.test(field.table)) && field.name) otherProjects.push(field.name)
    return usedHere
  })
  // N-BUG-52: Testiny doesn't use these here, so no report row; the log names them for whoever asks where a field went.
  if (otherProjects.length > 0) logger.info('testiny case fields not on this project', { testinyProjectId, fields: otherProjects })
  return used
}

/**
 * The Testlane fields a source can go into: the project's enabled, active fields, plus the organisation's enabled fields
 * not on the project that the import would reuse for a planned source by name (the fields phase assigns them).
 */
export async function testlaneFieldCandidates(projectId: string, orgId: string, plan: TestinyFieldPlan): Promise<TestlaneFieldCandidate[]> {
  const assigned = await loadAssignedFields(projectId)
  const onProject = new Set(assigned.map((f) => f.id))
  const assignedNames = new Set(assigned.map((f) => f.name.trim().toLowerCase()))
  const candidates: TestlaneFieldCandidate[] = assigned
    .filter((f) => f.enabled && f.assignmentActive)
    .map((f) => ({ id: f.id, name: f.name, type: FRONTEND_TYPE[f.type] ?? 'Text', asDropdown: f.asDropdown, onProject: true }))
  const orgFields = await db
    .select({ id: customFieldDefinitions.id, name: customFieldDefinitions.name, type: customFieldDefinitions.type, asDropdown: customFieldDefinitions.asDropdown, createdAt: customFieldDefinitions.createdAt })
    .from(customFieldDefinitions)
    .where(and(eq(customFieldDefinitions.orgId, orgId), eq(customFieldDefinitions.enabled, true)))
  const taken = new Set<string>()
  for (const field of plan.fields) {
    const name = field.testlaneName.trim().toLowerCase()
    if (assignedNames.has(name) || taken.has(name)) continue
    // As `ensureFieldExists` reuses one: the oldest of that name, type and dropdown setting.
    const reuse = orgFields
      .filter((f) => !onProject.has(f.id) && f.name.trim().toLowerCase() === name && f.type === DB_TYPE_BY_FRONTEND[field.testlaneType])
      .filter((f) => f.type !== 'text' || Boolean(f.asDropdown) === field.asDropdown)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id))[0]
    if (!reuse) continue
    taken.add(name)
    candidates.push({ id: reuse.id, name: reuse.name, type: FRONTEND_TYPE[reuse.type] ?? 'Text', asDropdown: reuse.asDropdown, onProject: false })
  }
  return candidates
}

/**
 * D4: whether a Text field of this name is on the project, or reusable from the organisation, so that `ensureFieldExists`
 * would find it rather than make one (the "Testiny ID" field when creating fields is off).
 */
export async function textFieldExistsFor(projectId: string, orgId: string, name: string): Promise<boolean> {
  const wanted = name.trim().toLowerCase()
  if ((await loadAssignedFields(projectId)).some((f) => f.name.trim().toLowerCase() === wanted)) return true
  const orgFields = await db
    .select({ name: customFieldDefinitions.name, type: customFieldDefinitions.type, asDropdown: customFieldDefinitions.asDropdown })
    .from(customFieldDefinitions)
    .where(and(eq(customFieldDefinitions.orgId, orgId), eq(customFieldDefinitions.enabled, true), eq(customFieldDefinitions.type, 'text')))
  return orgFields.some((f) => f.name.trim().toLowerCase() === wanted && !f.asDropdown)
}

/**
 * D2: what the import does with a source nobody chose for: `existing` when a field of that name is on the project or
 * reusable from the organisation and can hold the values (D3), else `create` under the planned name.
 */
export function defaultTestinyFieldChoice(field: PlannedTestinyField, candidates: TestlaneFieldCandidate[]): TestinyFieldChoice {
  const name = field.testlaneName.trim().toLowerCase()
  const match = candidates.find((c) => c.name.trim().toLowerCase() === name)
  return match && testlaneFieldAccepts(field, match) ? { action: 'existing', testlaneFieldId: match.id } : { action: 'create', name: field.testlaneName }
}

/** The sources whose default is `existing` (`applyTestinyFieldChoices`' `defaultExisting`). */
export function defaultExistingSources(plan: TestinyFieldPlan, candidates: TestlaneFieldCandidate[]): Set<string> {
  return new Set(plan.fields.filter((f) => defaultTestinyFieldChoice(f, candidates).action === 'existing').map((f) => f.source))
}

/** Testiny's own name and type for a source (the dialog's first column). */
const FIXED_SOURCE_NAMES: Record<string, string> = {
  testcase_type: 'Type',
  priority: 'Priority',
  owner: 'Owner',
  created_by: 'Created by',
  modified_by: 'Modified by',
}

export interface TestinyFieldPlanRow {
  source: TestinyFieldSource
  testinyName: string
  testinyType: string
  testlaneName: string
  testlaneType: FrontendCustomFieldType
  asDropdown: boolean
  choice: TestinyFieldChoice
}

export interface TestinyFieldPlanResult {
  fields: TestinyFieldPlanRow[]
  testlaneFields: Array<{ id: string; name: string; type: FrontendCustomFieldType; asDropdown: boolean; onProject: boolean }>
  /**
   * WI-177: whether the project has a "Testiny ID" field, or the organisation one it can lend, so the IDs have somewhere
   * to go when keeping IDs and creating fields are both off.
   */
  hasTestinyIdField: boolean
}

/** The plan for a Testiny project and a Testlane project, with each source's default choice. */
export async function testinyFieldPlanFor(
  client: TestinyClient,
  testinyProjectId: number,
  projectId: string,
  orgId: string,
): Promise<{ plan: TestinyFieldPlan; testinyFields: TestinyCustomField[]; candidates: TestlaneFieldCandidate[] }> {
  const testinyFields = await readTestinyFields(client, testinyProjectId)
  const plan = planTestinyFields(testinyFields, [])
  return { plan, testinyFields, candidates: await testlaneFieldCandidates(projectId, orgId, plan) }
}

/** The organisation of a Testlane project ('' when there is none: no field matches then). */
export async function orgIdOfProject(projectId: string): Promise<string> {
  const [project] = await db.select({ orgId: projects.orgId }).from(projects).where(eq(projects.id, projectId)).limit(1)
  return project?.orgId ?? ''
}

/**
 * D2: `POST …/import/testiny/fields`. The key is used for this call only, never kept or logged; the route checks the
 * session and the import permission first, and this the project, as the start does.
 */
export async function planTestinyImportFields(
  input: { actorId: string; projectId: string; address: string; apiKey: string; testinyProjectId: number },
  deps: Pick<TestinyClientOptions, 'fetchFn' | 'sleep' | 'logger'> = {},
): Promise<TestinyFieldPlanResult> {
  const origin = normaliseTestinyAddress(input.address)
  await assertPermission(input.actorId, input.projectId, 'testCases', 'create')
  const client = createTestinyClient({ origin, apiKey: input.apiKey, ...deps })
  assertTestinySignedIn(await client.me(), { origin, logger: deps.logger })
  const orgId = await orgIdOfProject(input.projectId)
  const { plan, testinyFields, candidates } = await testinyFieldPlanFor(client, input.testinyProjectId, input.projectId, orgId)
  const testinyBySource = new Map(testinyFields.filter((f) => f.name).map((f) => [`cf__${f.name!.toLowerCase()}`, f]))
  return {
    fields: plan.fields.map((field) => {
      const testiny = testinyBySource.get(field.source)
      return {
        source: field.source,
        testinyName: testiny ? String(testiny.display_name ?? testiny.name) : (FIXED_SOURCE_NAMES[field.source] ?? field.source),
        testinyType: testiny ? String(testiny.type ?? 'unknown') : 'built-in',
        testlaneName: field.testlaneName,
        testlaneType: field.testlaneType,
        asDropdown: field.asDropdown,
        choice: defaultTestinyFieldChoice(field, candidates),
      }
    }),
    testlaneFields: candidates.map((c) => ({ id: c.id, name: c.name, type: c.type, asDropdown: Boolean(c.asDropdown), onProject: c.onProject })),
    hasTestinyIdField: await textFieldExistsFor(input.projectId, orgId, TESTINY_ID_FIELD_NAME),
  }
}
