/**
 * PRJA-4345: the milestone report's XLSX takes the CSV's formula guard (BUG-221, WI-53). A text cell that starts with
 * `=`, `+`, `-` or `@` is written with a leading `'` and as a string, never a formula; a lone `-` (the "no value"
 * marker) is left alone. Pure: the renderer fed an in-memory report, the file read back with exceljs.
 * Run from packages/db:
 *   node --import tsx --test services/milestone-report/xlsx.spec.ts
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import ExcelJS from 'exceljs'
import { resolveRunReportOptions, type ReportCase, type ReportRun } from '../report-print/types'
import type { MilestoneReportChunk, PreparedMilestoneReport } from './data'
import { renderMilestoneReportXlsx } from './xlsx'

const run: ReportRun = {
  id: 'r1',
  runRef: 'RUN-0001',
  title: '+Run title',
  description: null,
  status: 'active',
  createdAt: new Date('2026-11-20T00:00:00Z'),
  createdBy: 'Spec',
  closedAt: null,
}

function reportCase(title: string, comment: string): ReportCase {
  return {
    testRunCaseId: 'trc1',
    testCaseId: 'tc1',
    caseRef: 'TC-1',
    title,
    status: 'fail',
    testedBy: '@tester',
    testedAt: new Date('2026-11-20T10:00:00Z'),
    folderId: null,
    defects: [],
    requirements: [],
    comments: [{ text: comment, author: 'Spec', at: new Date('2026-11-20T10:00:00Z') }],
    resultAttachments: [],
    content: null,
    history: [],
    fields: [],
    caseAttachments: [],
  }
}

const counts = { total: 1, passed: 0, failed: 1, blocked: 0, skipped: 0, notRun: 0 }
const prepared = {
  projectId: 'p1',
  header: { orgId: 'o1', orgName: 'Spec org', projectName: 'Spec', projectKey: 'SPEC' },
  milestone: { id: 'm1', ref: 'MS-1', title: '=Milestone', description: null, status: 'active', startAt: null, dueAt: null },
  summary: {
    runs: { total: 1, manual: 1, automated: 0, open: 1, closed: 0 },
    results: { total: 1, passed: 0, failed: 1, blocked: 0, skipped: 0, notRun: 0 },
    percentages: { passed: 0, failed: 100, blocked: 0, skipped: 0, notRun: 0 },
    completionRate: 100,
    defectCount: 0,
    requirementCount: 0,
  },
  filter: { conditions: [], customFields: new Map() },
  runs: [{ run, counts, light: [], filteredCount: 1 }],
  totalResults: 1,
  distinctCases: 1,
  folderPaths: new Map(),
} as unknown as PreparedMilestoneReport

async function* pages(): AsyncGenerator<MilestoneReportChunk> {
  yield { kind: 'run', index: 0, run, counts, filteredCount: 1, summaryCases: null }
  yield { kind: 'cases', run, cases: [reportCase('=HYPERLINK("http://evil.example","click")', '-2+3 and more')] }
  yield { kind: 'runEnd', run, audit: null }
}

describe('Milestone report XLSX formula guard (PRJA-4345)', () => {
  it('writes text starting with = + - @ as a guarded string, never a formula; a lone - stays as it is', async () => {
    const options = resolveRunReportOptions({ details: { resultCommentsAndAttachments: true, folders: false } })
    const chunks: Uint8Array[] = []
    for await (const c of renderMilestoneReportXlsx(prepared, pages(), options, { timeZone: 'UTC', baseUrl: 'http://x', generatedAt: new Date(), generatedBy: 'Spec' })) {
      chunks.push(c)
    }
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(Buffer.concat(chunks) as unknown as ArrayBuffer)
    const results = wb.getWorksheet('Results')!
    const header = (results.getRow(1).values as unknown[]).slice(1) as string[]
    const cell = (name: string) => results.getRow(2).getCell(header.indexOf(name) + 1)

    const title = cell('Title')
    assert.equal(title.type, ExcelJS.ValueType.String)
    assert.equal(title.value, `'=HYPERLINK("http://evil.example","click")`)
    assert.equal(cell('Run title').value, "'+Run title")
    assert.equal(cell('Tested by').value, "'@tester")
    assert.equal(cell('Milestone').value, 'MS-1')
    for (const row of [results.getRow(2)]) {
      row.eachCell((c) => assert.notEqual(c.type, ExcelJS.ValueType.Formula, `cell ${c.address} is a formula`))
    }
    const comment = wb.getWorksheet('Comments')!.getRow(2).getCell(5)
    assert.equal(comment.value, "'-2+3 and more")

    const summary = wb.getWorksheet('Summary')!
    const values = new Map<string, unknown>()
    summary.eachRow((row) => values.set(String(row.getCell(1).value ?? ''), row.getCell(2).value))
    assert.equal(values.get('Start'), '-', 'a lone - is the empty marker, not a formula')
    assert.equal(values.get('Milestone'), 'MS-1 — =Milestone', 'a value not starting with a formula character is unchanged')
  })
})
