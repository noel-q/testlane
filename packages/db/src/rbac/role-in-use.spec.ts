/**
 * Unit tests for BUG-223's "role in use" message and the foreign-key check.
 * Run: node --import tsx --test src/rbac/role-in-use.spec.ts (from packages/db)
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { isForeignKeyRestrictError, roleInUseMessage } from './role-in-use'

const msg = (users: number, memberships: number, deactivatedUsers = 0) =>
  roleInUseMessage('QA Lead', { users, deactivatedUsers, memberships })

describe('roleInUseMessage (BUG-223)', () => {
  it('covers 0, 1 and n users against 0, 1 and n memberships', () => {
    const tail = 'this role. Give them another role first.'
    assert.equal(msg(0, 0), "Can't delete QA Lead: it is still in use. Give its holders another role first.")
    assert.equal(msg(0, 1), `Can't delete QA Lead: 1 project membership still has ${tail}`)
    assert.equal(msg(0, 3), `Can't delete QA Lead: 3 project memberships still have ${tail}`)
    assert.equal(msg(1, 0), `Can't delete QA Lead: 1 user still has ${tail}`)
    assert.equal(msg(1, 1), `Can't delete QA Lead: 1 user and 1 project membership still have ${tail}`)
    assert.equal(msg(1, 3), `Can't delete QA Lead: 1 user and 3 project memberships still have ${tail}`)
    assert.equal(msg(2, 0), `Can't delete QA Lead: 2 users still have ${tail}`)
    assert.equal(msg(2, 1), `Can't delete QA Lead: 2 users and 1 project membership still have ${tail}`)
    assert.equal(msg(2, 3), `Can't delete QA Lead: 2 users and 3 project memberships still have ${tail}`)
  })

  it('says which users are deactivated, so it does not contradict the active count', () => {
    const tail = 'this role. Give them another role first.'
    assert.equal(msg(1, 0, 1), `Can't delete QA Lead: 1 deactivated user still has ${tail}`)
    assert.equal(msg(1, 1, 1), `Can't delete QA Lead: 1 deactivated user and 1 project membership still have ${tail}`)
    assert.equal(msg(2, 0, 2), `Can't delete QA Lead: 2 deactivated users still have ${tail}`)
    assert.equal(msg(2, 0, 1), `Can't delete QA Lead: 2 users (1 deactivated) still have ${tail}`)
    assert.equal(msg(3, 2, 1), `Can't delete QA Lead: 3 users (1 deactivated) and 2 project memberships still have ${tail}`)
  })
})

describe('isForeignKeyRestrictError', () => {
  it('is true only for MySQL errno 1451', () => {
    assert.equal(isForeignKeyRestrictError({ errno: 1451, code: 'ER_ROW_IS_REFERENCED_2' }), true)
    assert.equal(isForeignKeyRestrictError({ errno: 1062 }), false)
    assert.equal(isForeignKeyRestrictError({ errno: '1451' }), false)
    assert.equal(isForeignKeyRestrictError(new Error('Cannot delete')), false)
    assert.equal(isForeignKeyRestrictError(null), false)
    assert.equal(isForeignKeyRestrictError('1451'), false)
  })
})
