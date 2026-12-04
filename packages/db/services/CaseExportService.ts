/**
 * WI-146: a project's test cases (or one folder's, with its subfolders) as a CSV the CSV import reads back unchanged,
 * streamed a page at a time so a project of any size never sits in memory. The cells come from
 * `src/export/cases-csv.ts`; this file reads and pages.
 *
 * Which cases: live ones (not in the Recycle Bin, not archived: D-K1, the import can't mark a case archived). Order:
 * folders depth-first in tree order (parent before children, siblings by position then id), each folder's cases by
 * position then id, unfiled cases last; the import writes positions in row order, so the order survives.
 */
import { and, asc, eq, gt, inArray, isNull, or, type SQL } from 'drizzle-orm'
import { projects, testCaseSteps, testCases, users } from '../schema'
import { db } from '../src/index'
import {
  CASES_CSV_BOM,
  casesCsvHeader,
  casesCsvRow,
  type CasesCsvCase,
  type CasesCsvField,
} from '../src/export/cases-csv'
import { InsufficientPermissionsError } from '../src/rbac/assert-min-role'
import { listAssignedFieldDefinitions, loadFieldValuesForCases } from './CustomFieldService'
import { listFolders, resolveFolderAndDescendantIds, TestCaseServiceError } from './TestCaseService'

/** Cases read, and written, per page. */
export const CASE_EXPORT_PAGE_SIZE = 500

export const CASE_EXPORT_UNFILED = '__unfiled__'

export interface CasesCsvExport {
  fileName: string
  /** The BOM and header first, then one chunk per page of cases. */
  chunks: AsyncIterable<string>
}

type FolderNode = { id: string; parentId: string | null; name: string; position: number }

/** Live folders depth-first in tree order, each with its path from the root. A folder whose parent isn't live is a root. */
function orderedFolderPaths(folderRows: FolderNode[]): Array<{ id: string; path: string[] }> {
  const live = new Set(folderRows.map((folder) => folder.id))
  const bySibling = (a: FolderNode, b: FolderNode) => a.position - b.position || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  const children = new Map<string | null, FolderNode[]>()
  for (const folder of folderRows) {
    const parent = folder.parentId && live.has(folder.parentId) ? folder.parentId : null
    const list = children.get(parent) ?? []
    list.push(folder)
    children.set(parent, list)
  }
  for (const list of children.values()) list.sort(bySibling)
  const out: Array<{ id: string; path: string[] }> = []
  const stack: Array<{ folder: FolderNode; path: string[] }> = (children.get(null) ?? [])
    .slice()
    .reverse()
    .map((folder) => ({ folder, path: [folder.name] }))
  const seen = new Set<string>()
  while (stack.length > 0) {
    const { folder, path } = stack.pop()!
    if (seen.has(folder.id)) continue
    seen.add(folder.id)
    out.push({ id: folder.id, path })
    const kids = children.get(folder.id) ?? []
    for (let i = kids.length - 1; i >= 0; i--) stack.push({ folder: kids[i]!, path: [...path, kids[i]!.name] })
  }
  return out
}

function fileDate(now: Date): string {
  return now.toISOString().slice(0, 10).replace(/-/g, '')
}

/**
 * Checks the actor may view the project's test cases (and the folder, when given) and returns the file's name and its
 * chunks. Everything that can refuse runs before this returns, so a route can answer an error before the first byte.
 */
export async function exportCasesCsv(input: {
  actorId: string
  projectId: string
  folderId?: string | null
  now?: Date
}): Promise<CasesCsvExport> {
  const { actorId, projectId } = input
  const folderId = input.folderId || undefined
  // The project exists and the actor may view its cases (`testCases.view`); the live folder tree.
  const { folders: folderRows } = await listFolders(actorId, projectId)
  const ordered = orderedFolderPaths(folderRows)

  let folderFilter: Set<string> | null = null
  let includeUnfiled = true
  if (folderId === CASE_EXPORT_UNFILED) {
    folderFilter = new Set()
  } else if (folderId) {
    if (!folderRows.some((folder) => folder.id === folderId)) {
      throw new TestCaseServiceError('Folder not found.', 'FOLDER_NOT_FOUND')
    }
    folderFilter = new Set(await resolveFolderAndDescendantIds(projectId, folderId))
    includeUnfiled = false
  }

  // Custom-field columns: the project's assigned fields, in the project's order. A role that may not view custom
  // fields gets the file without them (every built-in role may).
  let fields: CasesCsvField[] = []
  try {
    fields = (await listAssignedFieldDefinitions(actorId, projectId))
      .filter((field) => field.enabled !== false)
      .map((field) => ({ id: field.id, name: field.name, type: field.type }))
  } catch (err) {
    if (!(err instanceof InsufficientPermissionsError)) throw err
  }

  const [project] = await db.select({ slug: projects.slug }).from(projects).where(eq(projects.id, projectId)).limit(1)
  const slug = (project?.slug ?? 'project').replace(/[^A-Za-z0-9_-]+/g, '-') || 'project'
  const fileName = `${slug}-test-cases-${fileDate(input.now ?? new Date())}.csv`

  const folderOrder = ordered.filter((folder) => !folderFilter || folderFilter.has(folder.id))
  return { fileName, chunks: caseChunks({ projectId, folderOrder, includeUnfiled, fields }) }
}

type CaseRow = {
  id: string
  caseRef: string
  folderId: string | null
  title: string
  template: CasesCsvCase['template']
  priority: string
  type: string
  automationStatus: string
  assignedTo: string | null
  tags: string[] | null
  description: string | null
  preconditions: string | null
  stepsText: string | null
  expectedResultText: string | null
  position: number
}

/** One folder's (or the unfiled) live cases after `after`, by position then id. */
async function readFolderCases(
  projectId: string,
  folderId: string | null,
  after: { position: number; id: string } | null,
  limit: number,
): Promise<CaseRow[]> {
  const conditions: SQL[] = [
    eq(testCases.projectId, projectId),
    isNull(testCases.recycledAt),
    eq(testCases.isArchived, false),
    folderId === null ? isNull(testCases.folderId) : eq(testCases.folderId, folderId),
  ]
  if (after) {
    conditions.push(
      or(
        gt(testCases.position, after.position),
        and(eq(testCases.position, after.position), gt(testCases.id, after.id)),
      )!,
    )
  }
  const rows = await db
    .select({
      id: testCases.id,
      caseRef: testCases.caseRef,
      folderId: testCases.folderId,
      title: testCases.title,
      template: testCases.template,
      priority: testCases.priority,
      type: testCases.type,
      automationStatus: testCases.automationStatus,
      assignedTo: testCases.assignedTo,
      tags: testCases.tags,
      description: testCases.description,
      preconditions: testCases.preconditions,
      stepsText: testCases.stepsText,
      expectedResultText: testCases.expectedResultText,
      position: testCases.position,
    })
    .from(testCases)
    .where(and(...conditions))
    .orderBy(asc(testCases.position), asc(testCases.id))
    .limit(limit)
  return rows as CaseRow[]
}

/** A page's rows as CSV: one steps read, one custom-value read and one owner read for the whole page. */
async function pageCsv(
  projectId: string,
  page: Array<{ row: CaseRow; path: string[] }>,
  fields: CasesCsvField[],
): Promise<string> {
  const ids = page.map(({ row }) => row.id)
  const stepRows = await db
    .select({
      testCaseId: testCaseSteps.testCaseId,
      action: testCaseSteps.action,
      expectedResult: testCaseSteps.expectedResult,
    })
    .from(testCaseSteps)
    .where(inArray(testCaseSteps.testCaseId, ids))
    .orderBy(asc(testCaseSteps.testCaseId), asc(testCaseSteps.position))
  const stepsByCase = new Map<string, CasesCsvCase['steps']>()
  for (const step of stepRows) {
    const list = stepsByCase.get(step.testCaseId) ?? []
    list.push({ action: step.action ?? '', expectedResult: step.expectedResult ?? null })
    stepsByCase.set(step.testCaseId, list)
  }
  const values = fields.length > 0 ? await loadFieldValuesForCases(projectId, ids) : {}
  const ownerIds = Array.from(new Set(page.map(({ row }) => row.assignedTo).filter((id): id is string => Boolean(id))))
  const emailById = new Map<string, string>()
  if (ownerIds.length > 0) {
    const owners = await db.select({ id: users.id, email: users.email }).from(users).where(inArray(users.id, ownerIds))
    for (const owner of owners) emailById.set(owner.id, owner.email)
  }
  let out = ''
  for (const { row, path } of page) {
    out += casesCsvRow(
      {
        caseRef: row.caseRef,
        title: row.title,
        template: row.template,
        priority: row.priority,
        type: row.type,
        automationStatus: row.automationStatus,
        ownerEmail: row.assignedTo ? (emailById.get(row.assignedTo) ?? null) : null,
        tags: Array.isArray(row.tags) ? row.tags : [],
        description: row.description,
        preconditions: row.preconditions,
        stepsText: row.stepsText,
        expectedResultText: row.expectedResultText,
        steps: stepsByCase.get(row.id) ?? [],
        customValues: values[row.id] ?? {},
      },
      path,
      fields,
    )
  }
  return out
}

async function* caseChunks(input: {
  projectId: string
  folderOrder: Array<{ id: string; path: string[] }>
  includeUnfiled: boolean
  fields: CasesCsvField[]
}): AsyncGenerator<string> {
  const { projectId, fields } = input
  yield CASES_CSV_BOM + casesCsvHeader(fields)
  const sources: Array<{ folderId: string | null; path: string[] }> = [
    ...input.folderOrder.map((folder) => ({ folderId: folder.id, path: folder.path })),
    ...(input.includeUnfiled ? [{ folderId: null, path: [] }] : []),
  ]
  let page: Array<{ row: CaseRow; path: string[] }> = []
  for (const source of sources) {
    let after: { position: number; id: string } | null = null
    for (;;) {
      const want = CASE_EXPORT_PAGE_SIZE - page.length
      const rows = await readFolderCases(projectId, source.folderId, after, want)
      for (const row of rows) page.push({ row, path: source.path })
      if (page.length >= CASE_EXPORT_PAGE_SIZE) {
        yield await pageCsv(projectId, page, fields)
        page = []
      }
      // Fewer than asked: this folder (or the unfiled list) is done.
      if (rows.length < want) break
      const last = rows[rows.length - 1]!
      after = { position: last.position, id: last.id }
    }
  }
  if (page.length > 0) yield await pageCsv(projectId, page, fields)
}

