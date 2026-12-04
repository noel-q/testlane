/**
 * Unit tests for the last-admin guard (WI-13): who counts as an admin is decided by the role's
 * level (Administrator, 1, or better), never its name.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { BUILTIN_ROLE_LEVELS, countEffectiveAdmins, isFinalEffectiveAdmin } from './rbac'

const LEVELS = new Map([
  ['Org Owner', 0],
  ['Org Admin', 1],
  ['Project Lead', 2],
  ['Super Admin', 6],
])

const user = (id: string, role: string, status = 'Active') => ({ id, role, status })

describe('isFinalEffectiveAdmin by role level', () => {
  it('counts a level-0 and a level-1 user whatever their role is called', () => {
    const users = [user('a', 'Org Owner'), user('b', 'Org Admin'), user('c', 'Project Lead')]
    assert.equal(countEffectiveAdmins(users, LEVELS), 2)
    assert.equal(isFinalEffectiveAdmin(users, 'a', LEVELS), false)
    assert.equal(isFinalEffectiveAdmin(users, 'b', LEVELS), false)
  })

  it('ignores a level-2 user', () => {
    const users = [user('a', 'Org Owner'), user('c', 'Project Lead')]
    assert.equal(isFinalEffectiveAdmin(users, 'a', LEVELS), true)
    assert.equal(isFinalEffectiveAdmin(users, 'c', LEVELS), false)
  })

  it('goes by level, not the name: a role called Super Admin at level 6 is not an admin', () => {
    const users = [user('a', 'Org Admin'), user('s', 'Super Admin')]
    assert.equal(countEffectiveAdmins(users, LEVELS), 1)
    assert.equal(isFinalEffectiveAdmin(users, 'a', LEVELS), true)
  })

  it('does not count a disabled admin', () => {
    const users = [user('a', 'Org Admin'), user('b', 'Org Owner', 'Disabled')]
    assert.equal(isFinalEffectiveAdmin(users, 'a', LEVELS), true)
  })

  it('takes the built-in levels record, as the demo reducer passes it', () => {
    const users = [user('a', 'Super Admin'), user('b', 'Administrator'), user('c', 'Editor')]
    assert.equal(countEffectiveAdmins(users, BUILTIN_ROLE_LEVELS), 2)
  })
})
