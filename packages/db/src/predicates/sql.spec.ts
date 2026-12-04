/**
 * BUG-176, BUG-177: the filter SQL matches the in-memory evaluator. Rendering checks always run;
 * the parity table runs the rendered SQL on MySQL when DATABASE_URL names a disposable database
 * (a lane or `_test` database), against a derived table and a TEMPORARY `case_custom_field_values`
 * that shadows the real one for this connection only, so nothing is written to real tables.
 * Run from packages/db:
 *   pnpm test:predicates
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { and, sql, type SQL } from 'drizzle-orm'
import { MySqlDialect } from 'drizzle-orm/mysql-core'
import mysql from 'mysql2/promise'
import { skipUnlessDisposable } from '../testing/disposable-db'
import { customFieldToFilterDef } from './custom-fields'
import { evaluateFilterGroupSet } from './evaluate'
import { filterGroupSetToSql, type PredicateSqlColumns } from './sql'
import type { CasePredicateRecord, FilterCondition, FilterGroupSet } from './types'

const dialect = new MySqlDialect()
const render = (fragment: SQL) => dialect.sqlToQuery(fragment)

const columns: PredicateSqlColumns = {
  title: sql.raw('s.title'),
  caseKey: sql.raw('s.case_ref'),
  caseId: sql.raw('s.id'),
  priority: sql.raw('s.priority'),
  type: sql.raw('s.type'),
  assignee: sql.raw('s.assignee'),
  tags: sql.raw('s.tags'),
}
const MULTI = 'FIELDMULTI0000000000000000'
const extraFields = [customFieldToFilterDef({ id: MULTI, name: 'Platforms', type: 'Multi-Select' })]
const options = { mode: 'cases' as const, emptyMeans: 'all' as const, extraFields }
const one = (...conditions: FilterCondition[]): FilterGroupSet => ({ groups: [{ conditions }] })
const predicate = (set: FilterGroupSet) => filterGroupSetToSql(set, columns, options)!
const inProjectA = (set: FilterGroupSet) => and(sql`s.project_id = ${'A'}`, sql`s.recycled = 0`, predicate(set))!

describe('filter SQL rendering (BUG-176, BUG-177)', () => {
  it('"Tags has none" is parenthesised, so the project condition binds every branch', () => {
    const { sql: text, params } = render(inProjectA(one({ field: 'tags', operator: 'has_none', value: 'smoke' })))
    assert.equal(
      text,
      '(s.project_id = ? and s.recycled = 0 and ((JSON_CONTAINS(s.tags, JSON_QUOTE(?)) = 0 OR s.tags IS NULL)))',
    )
    assert.deepEqual(params, ['A', 'smoke'])
  })

  it('every condition in a group is wrapped on its own', () => {
    const { sql: text } = render(
      predicate(one({ field: 'tags', operator: 'has_none', value: 'smoke' }, { field: 'title', operator: 'contains', value: 'login' })),
    )
    assert.equal(
      text,
      '(((JSON_CONTAINS(s.tags, JSON_QUOTE(?)) = 0 OR s.tags IS NULL)) and (LOWER(s.title) LIKE ?))',
    )
  })

  it('a two-value Multi-Select is an OR of its values inside the EXISTS; one value is unchanged', () => {
    const two = render(predicate(one({ field: MULTI, operator: 'has_any', value: '["a","b"]' })))
    assert.match(
      two.sql,
      /AND \(\(JSON_CONTAINS\(v\.value_json, JSON_QUOTE\(\?\)\) = 1 or JSON_CONTAINS\(v\.value_json, JSON_QUOTE\(\?\)\) = 1\)\)\s*\)\)$/,
    )
    assert.deepEqual(two.params, [MULTI, 'a', 'b'])
    const none = render(predicate(one({ field: MULTI, operator: 'has_none', value: '["a","b"]' })))
    assert.match(none.sql, /^\(NOT EXISTS/)
    const single = render(predicate(one({ field: MULTI, operator: 'has_any', value: 'a' })))
    assert.deepEqual(single.params, [MULTI, 'a'])
    assert.doesNotMatch(single.sql, / or /)
  })

  it('an empty Multi-Select value matches nothing for "has any"', () => {
    const { sql: text } = render(predicate(one({ field: MULTI, operator: 'has_any', value: '[]' })))
    assert.match(text, /AND FALSE\s*\)\)$/)
  })
})

// Sample cases: project A unless noted. `multi` null means the case has no value row for the field.
const samples: Array<{ id: string; project: string; recycled: 0 | 1; title: string; tags: string[] | null; multi: string[] | null }> = [
  { id: 'c1', project: 'A', recycled: 0, title: 'Login smoke', tags: ['smoke', 'ui'], multi: ['a'] },
  { id: 'c2', project: 'A', recycled: 0, title: 'Login form', tags: ['ui'], multi: ['b'] },
  { id: 'c3', project: 'A', recycled: 0, title: 'Search', tags: null, multi: ['c'] },
  { id: 'c4', project: 'A', recycled: 0, title: 'Login reset', tags: [], multi: ['a', 'c'] },
  { id: 'c5', project: 'A', recycled: 0, title: 'Checkout', tags: ['api'], multi: null },
  { id: 'b1', project: 'B', recycled: 0, title: 'Other project, NULL tags', tags: null, multi: ['b'] },
  { id: 'r1', project: 'A', recycled: 1, title: 'Recycled, NULL tags', tags: null, multi: ['a'] },
]

const cases: Array<[string, FilterGroupSet]> = [
  ['tags has any smoke', one({ field: 'tags', operator: 'has_any', value: 'smoke' })],
  ['tags has none smoke', one({ field: 'tags', operator: 'has_none', value: 'smoke' })],
  [
    'tags has none smoke, title contains login',
    one({ field: 'tags', operator: 'has_none', value: 'smoke' }, { field: 'title', operator: 'contains', value: 'login' }),
  ],
  ['multi has any a', one({ field: MULTI, operator: 'has_any', value: 'a' })],
  ['multi has any a, b', one({ field: MULTI, operator: 'has_any', value: '["a","b"]' })],
  ['multi has none a', one({ field: MULTI, operator: 'has_none', value: 'a' })],
  ['multi has none a, b', one({ field: MULTI, operator: 'has_none', value: '["a","b"]' })],
  [
    'two groups: multi has any b, or tags has none ui',
    { groups: [{ conditions: [{ field: MULTI, operator: 'has_any', value: 'b' }] }, { conditions: [{ field: 'tags', operator: 'has_none', value: 'ui' }] }] },
  ],
]

const skip = skipUnlessDisposable()

describe('parity: the SQL matches the evaluator on MySQL (BUG-176, BUG-177)', { skip }, () => {
  let conn: mysql.Connection

  before(async () => {
    conn = await mysql.createConnection(process.env.DATABASE_URL!)
    await conn.query(
      `CREATE TEMPORARY TABLE case_custom_field_values (case_id VARCHAR(26), field_id VARCHAR(26), value_json JSON,
         value_text TEXT, value_number DOUBLE, value_boolean TINYINT)`,
    )
    for (const s of samples) {
      if (s.multi) {
        await conn.query('INSERT INTO case_custom_field_values (case_id, field_id, value_json) VALUES (?, ?, ?)', [
          s.id,
          MULTI,
          JSON.stringify(s.multi),
        ])
      }
    }
  })

  after(async () => {
    await conn?.end()
  })

  const derived = sql.join(
    samples.map(
      (s) =>
        sql`SELECT ${s.id} AS id, ${s.project} AS project_id, ${s.recycled} AS recycled, ${s.title} AS title, ${null} AS case_ref,
          '' AS priority, '' AS type, '' AS assignee, ${s.tags === null ? null : JSON.stringify(s.tags)} AS tags_text`,
    ),
    sql` UNION ALL `,
  )

  for (const [label, set] of cases) {
    it(label, async () => {
      const where = inProjectA(set)
      const query = render(
        sql`SELECT s.id FROM (SELECT d.*, CAST(d.tags_text AS JSON) AS tags FROM (${derived}) d) s WHERE ${where} ORDER BY s.id`,
      )
      const [rows] = await conn.query(query.sql, query.params)
      const fromSql = (rows as Array<{ id: string }>).map((r) => r.id)

      const fromEvaluator = samples
        .filter((s) => s.project === 'A' && s.recycled === 0)
        .filter((s) => {
          const record: CasePredicateRecord = {
            id: s.id,
            title: s.title,
            caseKey: s.id,
            priority: '',
            type: '',
            assignee: '',
            tags: s.tags ?? [],
            extras: { [MULTI]: s.multi ?? undefined },
          }
          return evaluateFilterGroupSet(record, set, options)
        })
        .map((s) => s.id)
        .sort()
      assert.deepEqual(fromSql, fromEvaluator)
      assert.ok(!fromSql.includes('b1') && !fromSql.includes('r1'), 'nothing from project B or the Recycle Bin')
    })
  }
})
