/**
 * Unit tests for the break-glass Testlane Admin edit rule (BUG-201).
 * Run: node --import tsx --test src/rbac/break-glass-edit.spec.ts (from packages/db)
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { ids } from '../seed/ids'
import {
  BREAK_GLASS_DISABLE_MESSAGE,
  BREAK_GLASS_EDIT_MESSAGE,
  breakGlassEditRefusal,
} from './break-glass-edit'

const breakGlass = ids.users.demoAdmin

describe('breakGlassEditRefusal', () => {
  it('lets any edit of an ordinary user through, at any level', () => {
    for (const actorLevel of [0, 1, 3, 6]) {
      assert.equal(breakGlassEditRefusal({ userId: '01ORDINARYUSER000000000000', actorLevel, patch: { isActive: false } }), null)
      assert.equal(breakGlassEditRefusal({ userId: '01ORDINARYUSER000000000000', actorLevel, patch: {} }), null)
    }
  })

  it('lets a Super Admin change the break-glass role or name', () => {
    assert.equal(breakGlassEditRefusal({ userId: breakGlass, actorLevel: 0, patch: {} }), null)
  })

  it('refuses everyone below Super Admin with the Super Admin message', () => {
    assert.equal(breakGlassEditRefusal({ userId: breakGlass, actorLevel: 1, patch: {} }), BREAK_GLASS_EDIT_MESSAGE)
    assert.equal(breakGlassEditRefusal({ userId: breakGlass, actorLevel: 3, patch: {} }), BREAK_GLASS_EDIT_MESSAGE)
  })

  it('refuses a disable with the disable message, Super Admin included', () => {
    assert.equal(breakGlassEditRefusal({ userId: breakGlass, actorLevel: 0, patch: { isActive: false } }), BREAK_GLASS_DISABLE_MESSAGE)
    assert.equal(breakGlassEditRefusal({ userId: breakGlass, actorLevel: 1, patch: { isActive: false } }), BREAK_GLASS_DISABLE_MESSAGE)
  })

  it('lets a Super Admin send isActive: true', () => {
    assert.equal(breakGlassEditRefusal({ userId: breakGlass, actorLevel: 0, patch: { isActive: true } }), null)
  })
})
