/**
 * attachments:to-s3 pure-part tests (WI-92, R3).
 * Run from packages/db: pnpm test:storage
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  emptyMigrationSummary,
  migrationDecision,
  nextBatchSize,
  parseMigrationArgs,
} from './attachment-migration'

describe('parseMigrationArgs', () => {
  it('defaults to a real run in pages of 50 with no limit', () => {
    assert.deepEqual(parseMigrationArgs([]), { dryRun: false, limit: null, batch: 50 })
  })
  it('reads --dry-run, --limit and --batch, with or without "=", past pnpm\'s "--"', () => {
    assert.deepEqual(parseMigrationArgs(['--', '--dry-run', '--limit', '10', '--batch=1']), { dryRun: true, limit: 10, batch: 1 })
  })
  it('refuses bad values and unknown flags', () => {
    assert.throws(() => parseMigrationArgs(['--limit', '0']))
    assert.throws(() => parseMigrationArgs(['--batch', 'x']))
    assert.throws(() => parseMigrationArgs(['--force']))
  })
})

describe('migrationDecision', () => {
  it('migrates a row with an org and a project', () => {
    assert.equal(migrationDecision({ orgId: 'o', projectId: 'p' }), 'migrate')
  })
  it('skips a row whose org or project was deleted, never building org/null/…', () => {
    assert.equal(migrationDecision({ orgId: null, projectId: 'p' }), 'skip')
    assert.equal(migrationDecision({ orgId: 'o', projectId: null }), 'skip')
  })
})

describe('summary and paging', () => {
  it('starts every counter at zero', () => {
    assert.deepEqual(emptyMigrationSummary(), { scanned: 0, migrated: 0, skipped: 0, failed: 0, bytes: 0, elapsedMs: 0 })
  })
  it('caps rows scanned with --limit, page by page', () => {
    const args = { dryRun: false, limit: 10, batch: 4 }
    assert.equal(nextBatchSize(args, 0), 4)
    assert.equal(nextBatchSize(args, 8), 2)
    assert.equal(nextBatchSize(args, 10), 0)
    assert.equal(nextBatchSize({ dryRun: false, limit: null, batch: 50 }, 1000), 50)
  })
})
