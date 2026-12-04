/**
 * Delete-a-failed-import rules (WI-91, R2).
 * Run from packages/db: node --import tsx --test src/import/import-delete-rules.spec.ts
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { isRehearsalSlug, otherActors, passBudgetMs, rehearsalSlugHistory } from './import-delete-rules'

describe('isRehearsalSlug', () => {
  it('accepts rehearsal as a whole hyphen-delimited word', () => {
    for (const slug of ['rehearsal', 'iam-rehearsal-2', 'rehearsal-scale', 'iam-rehearsal']) assert.equal(isRehearsalSlug(slug), true, slug)
  })
  it('refuses near misses', () => {
    for (const slug of ['rehearsals', 'rehearsalx', 'my-rehearsal_1', 'prerehearsal', 'iam', 'Rehearsal-1']) assert.equal(isRehearsalSlug(slug), false, slug)
  })
})

describe('otherActors', () => {
  const creator = 'IMPORTER'
  it('ignores the creator, counts everyone else', () => {
    const r = otherActors(
      [
        { actorId: creator, action: 'case.created', count: 30 },
        { actorId: 'OTHER', action: 'case.updated', count: 1 },
      ],
      creator,
    )
    assert.deepEqual(r, { actors: [{ actorId: 'OTHER', count: 1 }], nullActorRows: 0 })
  })
  it('the baseline is the project creator, not the caller', () => {
    const r = otherActors([{ actorId: 'CALLER', action: 'case.updated', count: 2 }], creator)
    assert.deepEqual(r.actors, [{ actorId: 'CALLER', count: 2 }])
  })
  it('NULL actors are counted apart and never refuse', () => {
    const r = otherActors([{ actorId: null, action: 'system.job', count: 3 }], creator)
    assert.deepEqual(r, { actors: [], nullActorRows: 3 })
  })
  it('a project.import_flagged row by another actor is ignored', () => {
    assert.deepEqual(otherActors([{ actorId: 'OTHER', action: 'project.import_flagged', count: 1 }], creator).actors, [])
  })
  it('a project.import_delete_pass row by another actor is ignored', () => {
    assert.deepEqual(otherActors([{ actorId: 'OTHER', action: 'project.import_delete_pass', count: 4 }], creator).actors, [])
  })
  it('project.archived and project.restored rows by another admin are ignored (WI-102)', () => {
    const r = otherActors(
      [
        { actorId: 'ADMIN', action: 'project.archived', count: 1 },
        { actorId: 'ADMIN', action: 'project.restored', count: 1 },
      ],
      creator,
    )
    assert.deepEqual(r, { actors: [], nullActorRows: 0 })
  })
  it('the same admin still refuses for any other action', () => {
    const r = otherActors(
      [
        { actorId: 'ADMIN', action: 'project.archived', count: 1 },
        { actorId: 'ADMIN', action: 'case.updated', count: 2 },
      ],
      creator,
    )
    assert.deepEqual(r.actors, [{ actorId: 'ADMIN', count: 2 }])
  })
})

describe('passBudgetMs', () => {
  it('clamps to 0–45000, defaulting to 45000', () => {
    assert.equal(passBudgetMs(undefined), 45_000)
    assert.equal(passBudgetMs(''), 45_000)
    assert.equal(passBudgetMs('90000'), 45_000)
    assert.equal(passBudgetMs('-5'), 0)
    assert.equal(passBudgetMs('0'), 0)
    assert.equal(passBudgetMs('5000'), 5_000)
    assert.equal(passBudgetMs('abc'), 45_000)
  })
})

describe('rehearsalSlugHistory', () => {
  it('passes only when the slug at creation, every renamed-from slug and the slug now are rehearsal slugs', () => {
    assert.deepEqual(rehearsalSlugHistory('iam-rehearsal-2', 'iam-rehearsal-2', []), { ok: true, notRehearsal: [] })
    assert.deepEqual(rehearsalSlugHistory('iam-rehearsal-3', 'rehearsal-1', ['rehearsal-1']), { ok: true, notRehearsal: [] })
  })
  it('refuses a project created under another slug and renamed into a rehearsal one', () => {
    assert.deepEqual(rehearsalSlugHistory('ctms-rehearsal', 'ctms', ['ctms']), { ok: false, notRehearsal: ['ctms'] })
  })
  it('refuses when any intermediate slug was not a rehearsal', () => {
    assert.equal(rehearsalSlugHistory('b-rehearsal', 'a-rehearsal', ['a-rehearsal', 'prod']).ok, false)
  })
  it('refuses without a creation row', () => {
    assert.deepEqual(rehearsalSlugHistory('x-rehearsal', null, []), { ok: false, notRehearsal: [] })
  })
})
