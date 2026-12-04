import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { SUPPORT_CATEGORY_KEYS, SUPPORT_SUBCATEGORY_KEYS, type Ticket, type TicketEvent } from '@testlane/db/support/contract'
import {
  categoryLabel,
  subcategoryLabel,
  composerModeAfterSend,
  composerSendLabel,
  DEFAULT_COMPOSER_MODE,
  deskActions,
  priorityFor,
  rcaPending,
  testlaneTargetType,
  waitingClockNote,
} from './desk-rules'

type TicketAllowed = Ticket['allowed']
const ALL: TicketAllowed = { reply: true, note: true, confirm: false, reopen: true, cancel: true, triage: true, approveRca: true }
const NONE: TicketAllowed = { reply: false, note: false, confirm: false, reopen: false, cancel: false, triage: false, approveRca: false }

describe('the composer is a note by default (N-WI-22)', () => {
  it('opens as Note', () => {
    assert.equal(DEFAULT_COMPOSER_MODE, 'note')
  })
  it('returns to Note after each send, whatever was sent', () => {
    assert.equal(composerModeAfterSend('reply'), 'note')
    assert.equal(composerModeAfterSend('rca'), 'note')
    assert.equal(composerModeAfterSend('note'), 'note')
  })
  it('spells the action out on the send button', () => {
    assert.equal(composerSendLabel('note'), 'Add note')
    assert.equal(composerSendLabel('reply'), 'Send to reporter')
  })
})

describe('state buttons follow the transition table and allowed (N-WI-22)', () => {
  it('new: Open, Wait, Resolve, Cancel', () => {
    assert.deepEqual(deskActions('new', ALL), ['open', 'wait', 'resolve', 'cancel'])
  })
  it('open: Wait, Resolve, Cancel', () => {
    assert.deepEqual(deskActions('open', ALL), ['wait', 'resolve', 'cancel'])
  })
  it('waiting: Open, Wait (another reason), Resolve, Cancel', () => {
    assert.deepEqual(deskActions('waiting', ALL), ['open', 'wait', 'resolve', 'cancel'])
  })
  it('resolved: Reopen only', () => {
    assert.deepEqual(deskActions('resolved', ALL), ['reopen'])
  })
  it('closed and cancelled: nothing', () => {
    assert.deepEqual(deskActions('closed', ALL), [])
    assert.deepEqual(deskActions('cancelled', ALL), [])
  })
  it('nothing the ticket does not allow', () => {
    assert.deepEqual(deskActions('open', NONE), [])
    assert.deepEqual(deskActions('open', { ...NONE, cancel: true }), ['cancel'])
    assert.deepEqual(deskActions('resolved', NONE), [])
  })
})

describe('triage rules shown in the desk (N-WI-22)', () => {
  it('urgency × impact gives the priority', () => {
    assert.equal(priorityFor('blocks', 'org'), 'P1')
    assert.equal(priorityFor('blocks', 'one_user'), 'P3')
    assert.equal(priorityFor('minor', 'one_user'), 'P5')
  })
  it('waiting on reporter, Jira or a release pauses; internal and RCA/CAPA keep running', () => {
    assert.equal(waitingClockNote('reporter'), 'SLA paused')
    assert.equal(waitingClockNote('jira'), 'SLA paused')
    assert.equal(waitingClockNote('release'), 'SLA paused')
    assert.equal(waitingClockNote('internal'), 'SLA keeps running')
    assert.equal(waitingClockNote('rca_capa'), 'SLA keeps running')
  })
  it('a typed Testlane key maps to its record type', () => {
    assert.equal(testlaneTargetType('TR-12'), 'test_run')
    assert.equal(testlaneTargetType('tc-4'), 'test_case')
    assert.equal(testlaneTargetType('DP'), 'project')
  })
})

describe('an RCA draft awaits review until approved', () => {
  const ev = (id: string, kind: TicketEvent['kind'], body: string, oldValue: unknown = null): TicketEvent => ({
    id, kind, visibility: kind === 'rca' ? 'public' : 'internal', actor: { kind: 'staff', userId: 'u', name: 'U' },
    body, field: null, oldValue, newValue: null, createdAt: '2026-11-25T10:00:00Z',
  })
  it('pending with no rca after it', () => {
    assert.equal(rcaPending([ev('d1', 'rca_draft', 'cause')], 'd1'), true)
  })
  it('approved once an rca repeats it', () => {
    assert.equal(rcaPending([ev('d1', 'rca_draft', 'cause'), ev('r1', 'rca', 'cause')], 'd1'), false)
  })
  it('a later different rca does not approve it', () => {
    assert.equal(rcaPending([ev('d1', 'rca_draft', 'cause'), ev('r1', 'rca', 'other', 'd0')], 'd1'), true)
  })
})

describe('categories are a fixed list (Noel, 2026-11-25)', () => {
  it('14 Testlane areas and 8 kinds of request', () => {
    assert.equal(SUPPORT_CATEGORY_KEYS.length, 14)
    assert.equal(SUPPORT_SUBCATEGORY_KEYS.length, 8)
  })
  it('shows the label for a key', () => {
    assert.equal(categoryLabel('test_runs'), 'Test runs')
    assert.equal(subcategoryLabel('how_to'), 'How do I…')
    assert.equal(categoryLabel(null), 'None')
  })
})
