import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { testinyFoldersBodySchema, testinyStartBodySchema } from './schemas'

const base = { address: 'https://testiny.example.com', apiKey: 'tny_key', testinyProjectId: 7 }
const ok = (body: unknown) => testinyStartBodySchema.safeParse(body).success

describe('Testiny start and folders bodies (WI-175)', () => {
  it('takes no selection (the whole project), folders, case IDs or both', () => {
    assert.ok(ok(base))
    assert.ok(ok({ ...base, selection: { folderIds: [1, 2] } }))
    assert.ok(ok({ ...base, selection: { caseIds: [10] } }))
    assert.ok(ok({ ...base, selection: { folderIds: [1], caseIds: [10] } }))
    assert.ok(ok({ ...base, selection: { folderIds: Array.from({ length: 5_000 }, (_, i) => i + 1) } }))
    assert.ok(ok({ ...base, selection: { caseIds: Array.from({ length: 50_000 }, (_, i) => i + 1) } }))
  })

  it('refuses an empty selection, one over the limits, non-integers and unknown keys', () => {
    assert.equal(ok({ ...base, selection: {} }), false)
    assert.equal(ok({ ...base, selection: { folderIds: [], caseIds: [] } }), false)
    assert.equal(ok({ ...base, selection: { folderIds: Array.from({ length: 5_001 }, (_, i) => i + 1) } }), false)
    assert.equal(ok({ ...base, selection: { caseIds: Array.from({ length: 50_001 }, (_, i) => i + 1) } }), false)
    assert.equal(ok({ ...base, selection: { caseIds: [1.5] } }), false)
    assert.equal(ok({ ...base, selection: { caseIds: ['12'] } }), false)
    assert.equal(ok({ ...base, selection: { caseIds: [0] } }), false)
    assert.equal(ok({ ...base, selection: { folders: [1] } }), false)
  })

  it('takes a target folder (a ULID or null) and the wrap flag (WI-176)', () => {
    assert.ok(ok({ ...base, targetFolderId: '01SEED00000000000000000016', wrapInFolder: true }))
    assert.ok(ok({ ...base, targetFolderId: null, wrapInFolder: false }))
    assert.equal(ok({ ...base, targetFolderId: 'not-a-ulid' }), false)
    assert.equal(ok({ ...base, wrapInFolder: 'yes' }), false)
  })

  it('the folders body needs the Testiny project', () => {
    assert.ok(testinyFoldersBodySchema.safeParse(base).success)
    assert.equal(testinyFoldersBodySchema.safeParse({ address: base.address, apiKey: base.apiKey }).success, false)
  })
})

describe('Testiny start options (WI-177)', () => {
  const FIELD = '01SEED00000000000000000016'
  it('takes each option, and a mapping of create, existing and skip', () => {
    assert.ok(ok({ ...base, options: {} }))
    assert.ok(ok({ ...base, options: { preserveIds: false, createFields: false, richText: 'basic' } }))
    assert.ok(
      ok({
        ...base,
        options: {
          fieldMapping: {
            cf__releasetag: { action: 'existing', testlaneFieldId: FIELD },
            cf__summary: { action: 'skip' },
            priority: { action: 'create', name: 'Legacy priority' },
            owner: { action: 'create' },
          },
        },
      }),
    )
  })

  it('refuses an unknown option or action, an existing choice without a field, and an empty name', () => {
    assert.equal(ok({ ...base, options: { keepIds: true } }), false)
    assert.equal(ok({ ...base, options: { richText: 'plain' } }), false)
    assert.equal(ok({ ...base, options: { fieldMapping: { cf__x: { action: 'rename' } } } }), false)
    assert.equal(ok({ ...base, options: { fieldMapping: { cf__x: { action: 'existing' } } } }), false)
    assert.equal(ok({ ...base, options: { fieldMapping: { cf__x: { action: 'create', name: '  ' } } } }), false)
    assert.equal(ok({ ...base, options: { fieldMapping: { cf__x: { action: 'skip', testlaneFieldId: FIELD } } } }), false)
  })
})

describe('Testiny start: what to bring over (WI-177, D7)', () => {
  it('takes any of the six parts, each a boolean, and no include at all', () => {
    assert.ok(ok({ ...base, options: { include: { comments: false, links: false, plans: false, milestones: false, attachments: false, history: false } } }))
    assert.ok(ok({ ...base, options: { include: { history: true } } }))
    assert.ok(ok({ ...base, options: { include: {} } }))
  })

  it('refuses an unknown part and a value that is not a boolean', () => {
    assert.equal(ok({ ...base, options: { include: { runs: false } } }), false)
    assert.equal(ok({ ...base, options: { include: { comments: 'no' } } }), false)
  })
})
