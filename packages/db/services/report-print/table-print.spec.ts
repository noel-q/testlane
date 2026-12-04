/**
 * The list print document (WI-219): pure, no database.
 * Run from packages/db: pnpm test:report-print
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { renderTablePrint, tablePrintCell, TABLE_PRINT_CELL_MAX, type TablePrintInput } from './table-print'

function input(over: Partial<TablePrintInput> = {}): TablePrintInput {
  return {
    orgName: 'Acme QA',
    title: 'Audit Trail',
    kind: 'Audit Trail',
    scopeLabel: 'Demo Project',
    filtersText: 'Area: Test runs · Last 7 days',
    generatedAt: new Date('2026-11-25T14:05:00Z'),
    generatedBy: 'Ada Admin',
    headers: ['When (UTC)', 'Actor', 'Action'],
    rows: [
      ['2026-11-25 14:00:00', 'Ada Admin', 'Created test run'],
      ['2026-11-24 09:30:00', 'Bo Viewer', 'Signed in'],
    ],
    orientation: 'landscape',
    cover: false,
    ...over,
  }
}

describe('renderTablePrint', () => {
  it('prints the header, the filter line, the generated line and the rows', () => {
    const html = renderTablePrint(input())
    assert.match(html, /<title>Testlane Audit Trail - Demo Project<\/title>/)
    assert.match(html, /<div class="proj">Demo Project<\/div><div class="ttl">Audit Trail<\/div>/)
    assert.match(html, /Filters: Area: Test runs · Last 7 days/)
    assert.match(html, /Generated 11\/25\/2026, 2:05 PM UTC by Ada Admin/)
    assert.match(html, /2 rows/)
    assert.match(html, /<th>When \(UTC\)<\/th><th>Actor<\/th><th>Action<\/th>/)
    assert.match(html, /<td>Bo Viewer<\/td>/)
  })

  it('prints "Filters: none" with no filter line, and totalLabel in place of the count', () => {
    const html = renderTablePrint(input({ filtersText: '  ', totalLabel: 'First 2 of more' }))
    assert.match(html, /Filters: none/)
    assert.match(html, /First 2 of more/)
    assert.doesNotMatch(html, />2 rows</)
  })

  it('escapes cells, headers, the title, the scope, the filter line and the note', () => {
    const evil = `<script>alert("x")</script> & 'q'`
    const html = renderTablePrint(
      input({
        title: evil,
        scopeLabel: evil,
        filtersText: evil,
        note: evil,
        headers: [evil],
        rows: [[evil]],
        generatedBy: evil,
      }),
    )
    assert.doesNotMatch(html, /<script>/)
    assert.doesNotMatch(html, /alert\("x"\)/)
    const escaped = '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;q&#39;'
    assert.ok(html.includes(`<title>Testlane ${escaped} - ${escaped}</title>`), 'title')
    assert.ok(html.includes(`<th>${escaped}</th>`), 'header')
    assert.ok(html.includes(`<td>${escaped}</td>`), 'cell')
    assert.ok(html.includes(`Filters: ${escaped}`), 'filter line')
    assert.ok(html.includes(`<div class="status-box">${escaped}</div>`), 'note')
    assert.ok(html.includes(`<div class="ttl">${escaped}</div>`), 'page header title')
  })

  it('cuts a cell over 120 characters to 119 plus an ellipsis, before escaping', () => {
    const long = 'a'.repeat(200)
    const html = renderTablePrint(input({ rows: [[long]] }))
    assert.ok(html.includes(`<td>${'a'.repeat(119)}…</td>`))
    assert.equal(tablePrintCell(long).length, TABLE_PRINT_CELL_MAX)
    assert.equal(tablePrintCell('a'.repeat(120)), 'a'.repeat(120))
    // An ampersand at the cut point is never left as half an entity.
    const amp = 'b'.repeat(118) + '&&&&&'
    const cell = renderTablePrint(input({ rows: [[amp]] })).match(/<td>(b+[^<]*)<\/td>/)?.[1] ?? ''
    assert.equal(cell, `${'b'.repeat(118)}&amp;…`)
    assert.doesNotMatch(cell, /&am(?!p;)|&a(?!mp;)/)
  })

  it('prints null and undefined cells as empty and numbers as text', () => {
    const html = renderTablePrint(input({ rows: [[null, undefined, 42]] }))
    assert.match(html, /<tr><td><\/td><td><\/td><td>42<\/td><\/tr>/)
  })

  it('landscape adds the A4 landscape page rule; portrait does not', () => {
    assert.match(renderTablePrint(input({ orientation: 'landscape' })), /@page\{size:A4 landscape;margin:1\.1cm\}/)
    assert.doesNotMatch(renderTablePrint(input({ orientation: 'portrait' })), /size:A4 landscape/)
  })

  it('has a cover only when asked', () => {
    assert.doesNotMatch(renderTablePrint(input({ cover: false })), /class="cover"/)
    const withCover = renderTablePrint(input({ cover: true, kind: 'User list' }))
    assert.match(withCover, /class="cover"/)
    assert.match(withCover, /<div class="cover-kind">User list<\/div>/)
  })

  it('prints the header and the empty line for an empty table', () => {
    const html = renderTablePrint(input({ rows: [] }))
    assert.match(html, /<th>Actor<\/th>/)
    assert.match(html, /<p class="empty">No rows match this filter\.<\/p>/)
    assert.match(html, /0 rows/)
  })

  it('marks the no-wrap columns with the nw class only', () => {
    const html = renderTablePrint(input({ noWrapColumns: [0] }))
    assert.match(html, /<tr><td class="nw">2026-11-25 14:00:00<\/td><td>Ada Admin<\/td>/)
    assert.doesNotMatch(renderTablePrint(input()), /class="nw"/)
  })

  it('prints the note only when given', () => {
    assert.doesNotMatch(renderTablePrint(input()), /status-box">/)
    assert.doesNotMatch(renderTablePrint(input({ note: null })), /status-box">/)
    assert.match(renderTablePrint(input({ note: 'Narrow the filter or use CSV.' })), /<div class="status-box">Narrow the filter or use CSV\.<\/div>/)
  })
})
