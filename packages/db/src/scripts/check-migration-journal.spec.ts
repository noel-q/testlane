/**
 * Migration journal check unit tests (WI-32).
 * Run from packages/db:
 *   node --import tsx --test src/scripts/check-migration-journal.spec.ts
 */

import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  checkMigrationJournal,
  HISTORIC_WHEN_EXCEPTIONS,
  type Journal,
  type JournalEntry,
} from './check-migration-journal'

const NOW = 1_800_000_000_000

function entry(idx: number, name: string, when: number): JournalEntry {
  return { idx, tag: `${String(idx).padStart(4, '0')}_${name}`, when }
}

function filesFor(entries: JournalEntry[]): string[] {
  return entries.map((e) => `${e.tag}.sql`)
}

const good: JournalEntry[] = [
  entry(0, 'alpha', 1000),
  entry(1, 'beta', 2000),
  entry(3, 'gamma', 3000), // gap at 2 is fine
]

function rules(journal: Journal, files: string[]): Array<[string, number]> {
  return checkMigrationJournal(journal, files, NOW).map((p) => [p.tag, p.rule])
}

describe('checkMigrationJournal', () => {
  it('passes the real journal', () => {
    const drizzleDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../drizzle')
    const journal = JSON.parse(
      readFileSync(path.join(drizzleDir, 'meta/_journal.json'), 'utf8'),
    ) as Journal
    const files = readdirSync(drizzleDir).filter((f) => f.endsWith('.sql'))
    assert.deepEqual(checkMigrationJournal(journal, files), [])
  })

  it('passes a good fabricated journal with an idx gap', () => {
    assert.deepEqual(rules({ entries: good }, filesFor(good)), [])
  })

  it('rule 1: an unjournalled SQL file', () => {
    assert.deepEqual(rules({ entries: good }, [...filesFor(good), '0004_test.sql']), [
      ['0004_test', 1],
    ])
  })

  it('rule 1: a journal entry without its file', () => {
    assert.deepEqual(rules({ entries: good }, filesFor(good.slice(0, 2))), [['0003_gamma', 1]])
  })

  it('rule 1: a tag journalled twice', () => {
    const entries = [...good, { ...good[2], idx: 4 }]
    const found = rules({ entries }, filesFor(good))
    assert.ok(found.some(([tag, rule]) => tag === '0003_gamma' && rule === 1))
  })

  it('rule 2: idx does not match the tag prefix', () => {
    const entries = [...good, { idx: 4, tag: '0005_delta', when: 4000 }]
    assert.deepEqual(rules({ entries }, filesFor(entries)), [['0005_delta', 2]])
  })

  it('rule 2: a repeated or decreasing idx', () => {
    const entries = [good[0], good[2], good[1]]
    assert.deepEqual(
      rules({ entries }, filesFor(entries)),
      [
        ['0001_beta', 2],
        ['0001_beta', 3],
      ],
    )
  })

  it('rule 3: the latest entry has a lower when than the one before', () => {
    const entries = [...good, entry(4, 'delta', 2500)]
    const problems = checkMigrationJournal({ entries }, filesFor(entries), NOW)
    assert.equal(problems.length, 1)
    assert.equal(problems[0].tag, '0004_delta')
    assert.equal(problems[0].rule, 3)
    assert.match(problems[0].message, /above 3000 \(0003_gamma\)/)
  })

  it('rule 3: an equal when also fails', () => {
    const entries = [...good, entry(4, 'delta', 3000)]
    assert.deepEqual(rules({ entries }, filesFor(entries)), [['0004_delta', 3]])
  })

  it('rule 3: compares against the largest earlier when, not only the previous one', () => {
    const entries = [entry(0, 'a', 1000), entry(1, 'b', 5000), entry(2, 'c', 6000), entry(3, 'd', 5500)]
    assert.deepEqual(rules({ entries }, filesFor(entries)), [['0003_d', 3]])
  })

  it('rule 4: a when more than 24 hours in the future', () => {
    const entries = [...good, entry(4, 'delta', NOW + 25 * 60 * 60 * 1000)]
    assert.deepEqual(rules({ entries }, filesFor(entries)), [['0004_delta', 4]])
  })

  it('rule 4: a when within 24 hours is allowed', () => {
    const entries = [...good, entry(4, 'delta', NOW + 23 * 60 * 60 * 1000)]
    assert.deepEqual(rules({ entries }, filesFor(entries)), [])
  })
})

describe('historic rule-3 exceptions (BUG-84)', () => {
  it('are exactly the four named tags', () => {
    assert.deepEqual(
      [...HISTORIC_WHEN_EXCEPTIONS].sort(),
      ['0030_mute_nicolaos', '0031_lowly_silver_fox', '0033_watery_moondragon', '0034_far_iceman'],
    )
  })

  it('allow a low when on those tags only', () => {
    const base = [entry(29, 'base', 9000)]
    const allowed = [
      ...base,
      { idx: 30, tag: '0030_mute_nicolaos', when: 100 },
      { idx: 31, tag: '0031_lowly_silver_fox', when: 200 },
      { idx: 33, tag: '0033_watery_moondragon', when: 300 },
      { idx: 34, tag: '0034_far_iceman', when: 400 },
    ]
    assert.deepEqual(rules({ entries: allowed }, filesFor(allowed)), [])

    const lookalike = [...base, { idx: 30, tag: '0030_mute_nicolaos_v2', when: 100 }]
    assert.deepEqual(rules({ entries: lookalike }, filesFor(lookalike)), [
      ['0030_mute_nicolaos_v2', 3],
    ])

    const other = [...base, entry(32, 'other', 100)]
    assert.deepEqual(rules({ entries: other }, filesFor(other)), [['0032_other', 3]])
  })

  it('do not excuse other rules on those tags', () => {
    const entries = [entry(29, 'base', 9000), { idx: 30, tag: '0030_mute_nicolaos', when: 100 }]
    assert.deepEqual(rules({ entries }, filesFor(entries.slice(0, 1))), [['0030_mute_nicolaos', 1]])
  })
})
