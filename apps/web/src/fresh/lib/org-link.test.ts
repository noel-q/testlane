import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { decideOrgLink, withOrgParam } from './org-link'

describe('decideOrgLink (WI-109 task-04)', () => {
  const known = ['testlane-dev', 'second-org']

  it('opens as today without ?org=, for everyone', () => {
    assert.equal(decideOrgLink({ isSuperAdmin: true, currentSlug: 'testlane-dev', paramSlug: null, knownActiveSlugs: known }), 'open')
    assert.equal(decideOrgLink({ isSuperAdmin: false, currentSlug: 'testlane-dev', paramSlug: null, knownActiveSlugs: null }), 'open')
  })

  it('opens when ?org= names the org the user is in', () => {
    assert.equal(decideOrgLink({ isSuperAdmin: true, currentSlug: 'second-org', paramSlug: 'second-org', knownActiveSlugs: known }), 'open')
    assert.equal(decideOrgLink({ isSuperAdmin: false, currentSlug: 'testlane-dev', paramSlug: 'testlane-dev', knownActiveSlugs: null }), 'open')
  })

  it('switches a Super Admin to another active org', () => {
    assert.equal(decideOrgLink({ isSuperAdmin: true, currentSlug: 'testlane-dev', paramSlug: 'second-org', knownActiveSlugs: known }), 'switch')
  })

  it('keeps a Super Admin where they are for an unknown or inactive org', () => {
    assert.equal(decideOrgLink({ isSuperAdmin: true, currentSlug: 'testlane-dev', paramSlug: 'nope', knownActiveSlugs: known }), 'unknown-org')
    assert.equal(decideOrgLink({ isSuperAdmin: true, currentSlug: 'testlane-dev', paramSlug: 'second-org', knownActiveSlugs: ['testlane-dev'] }), 'unknown-org')
  })

  it("sends anyone else to not-found for another org's link, never their own project", () => {
    assert.equal(decideOrgLink({ isSuperAdmin: false, currentSlug: 'testlane-dev', paramSlug: 'second-org', knownActiveSlugs: null }), 'not-found')
    assert.equal(decideOrgLink({ isSuperAdmin: false, currentSlug: 'testlane-dev', paramSlug: 'nope', knownActiveSlugs: null }), 'not-found')
  })
})

describe('withOrgParam', () => {
  it('sets, replaces and removes org, keeping the other parameters', () => {
    assert.equal(withOrgParam('', 'testlane-dev'), '?org=testlane-dev')
    assert.equal(withOrgParam('?id=abc', 'second-org'), '?id=abc&org=second-org')
    assert.equal(withOrgParam('?org=nope&id=abc', 'testlane-dev'), '?org=testlane-dev&id=abc')
    assert.equal(withOrgParam('?org=nope&id=abc', null), '?id=abc')
    assert.equal(withOrgParam('?org=nope', null), '')
  })
})
