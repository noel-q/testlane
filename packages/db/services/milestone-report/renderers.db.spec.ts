/**
 * PRJA-4345 task-02: the five renderers on a real database and MinIO. One small milestone (2 runs; a failed result
 * with a comment, an attachment and history; a custom field; a case titled `Café ✓ <b>`) rendered in every format
 * through the job's runner: each file parses (the PDF starts `%PDF-` with the expected page count and embeds Noto
 * Sans; the DOCX and XLSX are zips holding their main parts; exceljs reads the XLSX back), the HTML escapes `<b>`,
 * the filter `result ne pass` removes the passed results, summary-only and result history come out in every format.
 * Writes data, so it runs only on a disposable database with S3 (MinIO) configured.
 * Run from packages/db:
 *   node --env-file=../../.env --import tsx --test services/milestone-report/renderers.db.spec.ts
 */

import assert from 'node:assert/strict'
import { inflateRawSync } from 'node:zlib'
import { after, before, describe, it } from 'node:test'
import ExcelJS from 'exceljs'
import type mysql from 'mysql2/promise'
import { installTestDb, SEED_ADMIN_ID, SEED_ORG_ID, skipUnlessDisposable } from '../../src/testing/disposable-db'
import { createId } from '../../src/utils/id'

const skip = skipUnlessDisposable() || (process.env.S3_ATTACHMENTS_BUCKET ? false : 'S3 (MinIO) is not configured')
const pool: mysql.Pool | undefined = skip ? undefined : installTestDb()

after(async () => {
  await pool?.end()
})

/** The named entry of a zip, inflated (stored or deflated), read through the central directory. */
function zipEntry(zip: Buffer, name: string): Buffer | null {
  const eocd = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  if (eocd < 0) return null
  const count = zip.readUInt16LE(eocd + 10)
  let p = zip.readUInt32LE(eocd + 16)
  for (let i = 0; i < count; i++) {
    const method = zip.readUInt16LE(p + 10)
    const size = zip.readUInt32LE(p + 20)
    const nameLen = zip.readUInt16LE(p + 28)
    const extraLen = zip.readUInt16LE(p + 30)
    const commentLen = zip.readUInt16LE(p + 32)
    const local = zip.readUInt32LE(p + 42)
    const entry = zip.subarray(p + 46, p + 46 + nameLen).toString('utf8')
    if (entry === name) {
      const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28)
      const data = zip.subarray(start, start + size)
      return method === 0 ? Buffer.from(data) : inflateRawSync(data)
    }
    p += 46 + nameLen + extraLen + commentLen
  }
  return null
}

describe('Milestone report renderers (PRJA-4345 task-02)', { skip }, () => {
  let svc: typeof import('./MilestoneReportService')
  let runner: typeof import('./runner')
  let s3: typeof import('../../src/storage/s3-client')
  const stamp = Date.now().toString(36)
  let projectId = ''
  let milestoneId = ''
  let fieldId = ''
  const runIds: string[] = []
  const keys: string[] = []
  const q = async (sql: string, params: unknown[] = []) => (await pool!.query(sql, params))[0]

  type Format = 'csv' | 'xlsx' | 'html' | 'pdf' | 'docx'
  /** Generates through the job's runner and returns the file. */
  async function generate(format: Format, options: Record<string, unknown> = {}): Promise<{ file: Buffer; processed: number; total: number }> {
    const report = await svc.startMilestoneReport({
      actorId: SEED_ADMIN_ID,
      projectId,
      config: { milestoneId, runIds, format, timeZone: 'Europe/London', options: { details: { resultHistory: true, additionalFields: [`customField:${fieldId}`] }, ...options } as never },
    })
    const { bulkJobs } = await import('../../schema')
    const { db } = await import('../../src/index')
    const { eq, sql } = await import('drizzle-orm')
    const [job] = await db.select().from(bulkJobs).where(sql`JSON_UNQUOTE(JSON_EXTRACT(${bulkJobs.payload}, '$.milestoneReportId')) = ${report.id}`)
    await runner.runMilestoneReportJob(job!, async () => undefined)
    await db.update(bulkJobs).set({ status: 'succeeded', finishedAt: new Date() }).where(eq(bulkJobs.id, job!.id))
    const [row] = (await q('SELECT status, error, object_key, processed, total FROM milestone_reports WHERE id = ?', [report.id])) as {
      status: string
      error: string | null
      object_key: string
      processed: number
      total: number
    }[]
    assert.equal(row!.status, 'succeeded', `${format}: ${row!.error}`)
    keys.push(row!.object_key)
    return { file: Buffer.from(await s3.getObject(row!.object_key)), processed: row!.processed, total: row!.total }
  }

  before(async () => {
    svc = await import('./MilestoneReportService')
    runner = await import('./runner')
    s3 = await import('../../src/storage/s3-client')
    const { createProject } = await import('../ProjectService')
    projectId = (await createProject({ actorId: SEED_ADMIN_ID, orgId: SEED_ORG_ID, slug: `spec-mrr-${stamp}`, name: `Spec MRR ${stamp}` })).id
    milestoneId = createId()
    await q('INSERT INTO milestones (id, project_id, milestone_ref, title, created_by) VALUES (?, ?, ?, ?, ?)', [milestoneId, projectId, 'MS-1', 'Spec renderers milestone', SEED_ADMIN_ID])
    fieldId = createId()
    await q("INSERT INTO custom_field_definitions (id, org_id, name, type) VALUES (?, ?, ?, 'text')", [fieldId, SEED_ORG_ID, `Spec Component ${stamp}`])
    await q('INSERT INTO custom_field_project_assignments (id, field_id, project_id, active) VALUES (?, ?, ?, 1)', [createId(), fieldId, projectId])
    // Three cases; both runs hold all three (the second run's results are the first's history).
    const cases = [
      ['RRR-1', 'Café ✓ <b>', 'fail'],
      ['RRR-2', 'Spec passing case', 'pass'],
      ['RRR-3', 'Spec blocked case', 'blocked'],
    ] as const
    const caseIds: string[] = []
    for (const [i, [ref, title]] of cases.entries()) {
      const id = createId()
      caseIds.push(id)
      await q('INSERT INTO test_cases (id, case_ref, project_id, title, position) VALUES (?, ?, ?, ?, ?)', [id, ref, projectId, title, i])
    }
    await q('INSERT INTO case_custom_field_values (id, case_id, field_id, value_text) VALUES (?, ?, ?, ?)', [createId(), caseIds[0], fieldId, 'Checkout'])
    for (const [r, ref] of ['RUN-0001', 'RUN-0002'].entries()) {
      const runId = createId()
      runIds.push(runId)
      await q('INSERT INTO test_runs (id, run_ref, project_id, title, created_by, milestone_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)', [
        runId, ref, projectId, `Spec renderers run ${r + 1}`, SEED_ADMIN_ID, milestoneId, new Date(Date.UTC(2026, 10, 20 + r)),
      ])
      for (const [i, [caseRef, title, status]] of cases.entries()) {
        const trc = createId()
        await q(
          `INSERT INTO test_run_cases (id, test_run_id, test_case_id, snapshot_case_ref, snapshot_title, snapshot_priority, snapshot_type, status, executed_by, executed_at, position, comment)
           VALUES (?, ?, ?, ?, ?, 'high', 'functional', ?, ?, ?, ?, ?)`,
          [trc, runId, caseIds[i], caseRef, title, status, SEED_ADMIN_ID, new Date(Date.UTC(2026, 10, 20 + r, 10)), i, status === 'fail' ? 'Spec comment: fails on Safari' : null],
        )
        if (status === 'fail' && r === 1) {
          await q("INSERT INTO attachments_metadata (id, project_id, entity_type, entity_id, filename, content_type, size_bytes) VALUES (?, ?, 'test_run_case', ?, ?, 'image/png', 1234)", [
            createId(), projectId, trc, 'spec-screenshot.png',
          ])
        }
      }
    }
  })

  after(async () => {
    if (keys.length) await s3.deleteObjects(keys).catch(() => undefined)
    if (!projectId) return
    await q("DELETE FROM bulk_jobs WHERE project_id = ? AND job_type = 'milestone_report'", [projectId])
    await q('DELETE FROM milestone_reports WHERE project_id = ?', [projectId])
    await q('DELETE FROM attachments_metadata WHERE project_id = ?', [projectId])
    await q('DELETE trc FROM test_run_cases trc JOIN test_runs r ON r.id = trc.test_run_id WHERE r.project_id = ?', [projectId])
    await q('DELETE FROM test_runs WHERE project_id = ?', [projectId])
    await q('DELETE v FROM case_custom_field_values v JOIN test_cases c ON c.id = v.case_id WHERE c.project_id = ?', [projectId])
    await q('DELETE FROM test_cases WHERE project_id = ?', [projectId])
    await q('DELETE FROM custom_field_project_assignments WHERE project_id = ?', [projectId])
    await q('DELETE FROM custom_field_definitions WHERE id = ?', [fieldId])
    await q('DELETE FROM milestones WHERE project_id = ?', [projectId])
    await q('DELETE FROM notifications WHERE project_id = ?', [projectId])
    await q('DELETE FROM audit_log WHERE project_id = ?', [projectId])
    await q('DELETE FROM ref_counters WHERE project_id = ?', [projectId]).catch(() => undefined)
    await q('DELETE FROM project_roles WHERE project_id = ?', [projectId])
    await q('DELETE FROM projects WHERE id = ?', [projectId])
  })

  it('HTML: one self-contained file, `<b>` escaped, comment, attachment name, history and the custom field', async () => {
    const html = (await generate('html')).file.toString('utf8')
    assert.ok(html.startsWith('<!doctype html>'))
    assert.ok(html.trimEnd().endsWith('</html>'))
    assert.ok(html.includes('Café ✓ &lt;b&gt;'))
    assert.ok(!html.includes('Café ✓ <b>'))
    for (const text of ['Spec comment: fails on Safari', 'spec-screenshot.png', 'Result history', 'Spec Component', 'Checkout', 'MS-1', 'Milestone report']) {
      assert.ok(html.includes(text), text)
    }
    assert.ok(!/<(script|link|img)\b/i.test(html), 'no external assets')
    // The preview promises these sections; the HTML prints them in that order.
    const order = ['<h2>Summary', 'Summary of not passed tests', 'Linked requirements', 'Linked defects', 'Test cases having no linked requirements', 'Test case details']
    const at = order.map((h) => html.indexOf(h))
    assert.ok(at.every((i) => i > 0), JSON.stringify(at))
    assert.deepEqual([...at].sort((a, b) => a - b), at)
  })

  it('PDF: `%PDF-`, cover, summary and a page per run, Noto Sans embedded with the symbols fallback', async () => {
    const pdf = (await generate('pdf')).file
    assert.equal(pdf.subarray(0, 5).toString('latin1'), '%PDF-')
    const text = pdf.toString('latin1')
    const pages = (text.match(/\/Type \/Page\b/g) ?? []).length
    // Cover, Summary, then each run on a new page; each run's three detailed results run onto a second page.
    assert.equal(pages, 6)
    assert.ok(/\/BaseFont \/[A-Z]{6}\+NotoSans-Regular/.test(text), 'Noto Sans Regular embedded (subset)')
    assert.ok(/\/BaseFont \/[A-Z]{6}\+NotoSansSymbols2-Regular/.test(text), 'the symbols font carries ✓')
    assert.ok(text.includes('/FontFile2'))
    assert.ok(text.trimEnd().endsWith('%%EOF'))
  })

  it('DOCX: a zip with word/document.xml holding the escaped text, comment, attachment and history; page numbers', async () => {
    const docx = (await generate('docx')).file
    assert.equal(docx.subarray(0, 2).toString('latin1'), 'PK')
    const xml = zipEntry(docx, 'word/document.xml')!.toString('utf8')
    assert.ok(xml.includes('Café ✓ &lt;b&gt;'))
    for (const text of ['Spec comment: fails on Safari', 'spec-screenshot.png', 'Result history', 'Checkout', 'Milestone report']) assert.ok(xml.includes(text), text)
    const footers = ['word/footer1.xml', 'word/footer2.xml'].map((n) => zipEntry(docx, n)?.toString('utf8') ?? '').join('')
    assert.ok(footers.includes('PAGE'), 'the footer has the page number field')
  })

  it('XLSX: Summary, Results, Comments and History sheets; exceljs reads it back with one row per result', async () => {
    const xlsx = (await generate('xlsx', { details: { resultHistory: true, resultCommentsAndAttachments: true, additionalFields: [`customField:${fieldId}`] } })).file
    assert.ok(zipEntry(xlsx, 'xl/workbook.xml'))
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(xlsx as unknown as ArrayBuffer)
    assert.deepEqual(wb.worksheets.map((s) => s.name), ['Summary', 'Results', 'Comments', 'Result history'])
    const results = wb.getWorksheet('Results')!
    assert.equal(results.actualRowCount - 1, 6)
    const header = (results.getRow(1).values as unknown[]).slice(1)
    assert.deepEqual(header.slice(0, 6), ['Milestone', 'Run key', 'Run title', 'Key', 'Title', 'Result'])
    assert.ok(header.includes('Spec Component ' + stamp))
    const titles = results.getColumn(5).values.slice(2) as string[]
    assert.ok(titles.includes('Café ✓ <b>'))
    const testedAt = results.getRow(2).getCell(header.indexOf('Tested at') + 1).value
    assert.ok(testedAt instanceof Date, 'Tested at is a date cell')
    assert.equal((testedAt as Date).toISOString(), '2026-11-20T10:00:00.000Z', 'shown in Europe/London (UTC in November)')
    assert.ok(wb.getWorksheet('Comments')!.actualRowCount >= 3)
    assert.ok(wb.getWorksheet('Result history')!.actualRowCount >= 4)
  })

  it('the filter `result ne pass` removes the passed results in every format', async () => {
    const filter = { filter: [{ field: 'result', op: 'ne', value: 'pass' }] }
    const csv = (await generate('csv', filter)).file.toString('utf8')
    assert.ok(!csv.includes('Spec passing case'))
    assert.equal(csv.split('\r\n').filter(Boolean).length - 1, 4)
    const html = (await generate('html', filter)).file.toString('utf8')
    assert.ok(!html.includes('Spec passing case'))
    const docx = zipEntry((await generate('docx', filter)).file, 'word/document.xml')!.toString('utf8')
    assert.ok(!docx.includes('Spec passing case'))
    const xlsx = new ExcelJS.Workbook()
    await xlsx.xlsx.load((await generate('xlsx', filter)).file as unknown as ArrayBuffer)
    const titles = xlsx.getWorksheet('Results')!.getColumn(5).values.slice(2) as string[]
    assert.equal(titles.length, 4)
    assert.ok(!titles.includes('Spec passing case'))
    // The PDF's text is subset glyph codes; it reads the same pages: 4 of 4 filtered results, not 6.
    const pdf = await generate('pdf', filter)
    assert.deepEqual([pdf.processed, pdf.total], [4, 4])
  })

  it('no case details gives a summary-only report in every format', async () => {
    const off = { caseDetails: false }
    const csv = (await generate('csv', off)).file.toString('utf8')
    const lines = csv.replace(/^﻿/, '').split('\r\n').filter(Boolean)
    assert.equal(lines[0], '"Milestone","Run","Title","Status","Results","Passed","Failed","Blocked","Skipped","Not run"')
    assert.equal(lines.length, 3)
    const html = (await generate('html', off)).file.toString('utf8')
    assert.ok(html.includes('<h2>Summary') && !html.includes('Test case details'))
    const docx = zipEntry((await generate('docx', off)).file, 'word/document.xml')!.toString('utf8')
    assert.ok(!docx.includes('Test case details'))
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load((await generate('xlsx', off)).file as unknown as ArrayBuffer)
    assert.deepEqual(wb.worksheets.map((s) => s.name), ['Summary'])
    const pdf = (await generate('pdf', off)).file
    assert.equal((pdf.toString('latin1').match(/\/Type \/Page\b/g) ?? []).length, 4)
  })
})
