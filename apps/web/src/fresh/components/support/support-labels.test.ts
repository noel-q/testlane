import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { TicketEvent } from './support-api'
import { describeEvent, filterStates, isFinal, stateWord, ticketStateLabel } from './support-labels'

const event = (partial: Partial<TicketEvent>): TicketEvent => ({
  id: 'e1',
  kind: 'reply',
  visibility: 'public',
  actor: { kind: 'staff', userId: 's1', name: 'Testlane Support' },
  body: null,
  field: null,
  oldValue: null,
  newValue: null,
  createdAt: '2026-11-25T10:00:00Z',
  ...partial,
})

describe('ticket state labels', () => {
  it('says "Waiting on you" only when support waits for the reporter', () => {
    assert.equal(ticketStateLabel({ state: 'waiting', waitingReason: 'reporter' }), 'Waiting on you')
    assert.equal(ticketStateLabel({ state: 'waiting', waitingReason: 'jira' }), 'Waiting on support')
    assert.equal(ticketStateLabel({ state: 'cancelled', waitingReason: null }), 'Withdrawn')
    assert.equal(ticketStateLabel({ state: 'resolved', waitingReason: null }), 'Resolved')
  })

  it('maps the filters to the API state lists', () => {
    assert.deepEqual(filterStates('open'), ['new', 'open', 'waiting'])
    assert.deepEqual(filterStates('resolved'), ['resolved', 'closed'])
    assert.equal(filterStates('all'), null)
  })

  it('treats closed and cancelled as final', () => {
    assert.ok(isFinal('closed') && isFinal('cancelled'))
    assert.ok(!isFinal('resolved') && !isFinal('waiting'))
  })
})

describe('timeline lines', () => {
  it('describes state changes in plain words', () => {
    assert.equal(
      describeEvent(event({ kind: 'state_changed', oldValue: 'open', newValue: 'resolved' })),
      'Testlane Support changed the state from Open to Resolved',
    )
    assert.equal(stateWord('cancelled'), 'Withdrawn')
    // The API's shape: { state, waitingReason }
    assert.equal(
      describeEvent(event({ kind: 'state_changed', oldValue: { state: 'open', waitingReason: null }, newValue: { state: 'waiting', waitingReason: 'reporter' } })),
      'Testlane Support changed the state from Open to Waiting on you',
    )
    assert.equal(stateWord({ state: 'waiting', waitingReason: 'jira' }), 'Waiting on support')
    assert.equal(stateWord({ nope: 1 }), 'another state')
  })

  it('names the system as Testlane and hides internal kinds', () => {
    assert.equal(describeEvent(event({ kind: 'reply', actor: { kind: 'system', userId: null, name: 'x' } })), 'Testlane replied')
    assert.equal(describeEvent(event({ kind: 'note' })), null)
    assert.equal(describeEvent(event({ kind: 'rca_draft' })), null)
  })
})
