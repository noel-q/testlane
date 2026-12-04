/**
 * WI-147: the Jira Create form's baseline and dirty check.
 * Run: pnpm --filter @testlane/web test:jira-create-draft
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  defaultIssueTypeId,
  isJiraCreateDraftDirty,
  jiraCreateBaseline,
  JIRA_DESCRIPTION_MAX,
  jiraCreateDescription,
  jiraStepsText,
  testlaneAbsoluteUrl,
  type JiraCreateDraft,
} from './jira-create-draft'

const withKey = { caseId: '01CASE', caseKey: 'TC-12', title: 'Login works', backLink: 'http://localhost:3004/DP/testcases/tc/12' }

const TYPES = [
  { id: '10001', name: 'Task' },
  { id: '10002', name: 'Bug' },
  { id: '10003', name: 'Story' },
]

describe('defaultIssueTypeId (BUG-385)', () => {
  it('opens a defect on Bug and a requirement on Story, by name, any case', () => {
    assert.equal(defaultIssueTypeId('defects', TYPES), '10002')
    assert.equal(defaultIssueTypeId('requirements', TYPES), '10003')
    assert.equal(defaultIssueTypeId('defects', [{ id: '7', name: 'Task' }, { id: '8', name: ' bug ' }]), '8')
  })

  it('falls back to the first offered type when the project has no Bug or Story', () => {
    const noStory = [{ id: '20', name: 'Feature' }, { id: '21', name: 'Bug' }]
    assert.equal(defaultIssueTypeId('requirements', noStory), '20')
    assert.equal(defaultIssueTypeId('defects', [{ id: '30', name: '任务' }]), '30')
  })

  it("gives '' for an empty list", () => {
    assert.equal(defaultIssueTypeId('defects', []), '')
  })
})

describe('jiraCreateBaseline', () => {
  it("opens on the project's default type id, '' until the types load", () => {
    assert.equal(jiraCreateBaseline('defects').issueType, '')
    assert.equal(jiraCreateBaseline('defects', undefined, '10002').issueType, '10002')
    assert.equal(jiraCreateBaseline('requirements', withKey, '10003').issueType, '10003')
  })

  it('opens empty without a case', () => {
    assert.deepEqual(jiraCreateBaseline('defects'), {
      issueType: '',
      summary: '',
      description: '',
      extraLabels: '',
      dueDate: '',
      addSteps: false,
    })
  })

  it('prefills from the case with its key and back link', () => {
    const b = jiraCreateBaseline('requirements', withKey)
    assert.equal(b.summary, '[Testlane] TC-12: Login works')
    assert.equal(b.description, 'Testlane case: http://localhost:3004/DP/testcases/tc/12\nCreated from Testlane.')
  })

  it('prefills with the case id when there is no key, and without a back link line when there is none', () => {
    const b = jiraCreateBaseline('requirements', { caseId: '01CASE', title: 'Login works' })
    assert.equal(b.summary, '[Testlane] 01CASE: Login works')
    assert.equal(b.description, 'Created from Testlane.')
  })
})

describe('isJiraCreateDraftDirty', () => {
  const baseline = jiraCreateBaseline('requirements', withKey, '10003')

  it('an untouched draft is clean', () => {
    assert.equal(isJiraCreateDraftDirty({ ...baseline }, baseline), false)
  })

  for (const [field, value] of [
    ['issueType', '10001'],
    ['summary', '[Testlane] TC-12: Login works, edited'],
    ['description', 'Something else'],
    ['extraLabels', 'smoke'],
    ['dueDate', '2026-11-30'],
  ] as const) {
    it(`a changed ${field} is dirty`, () => {
      const draft: JiraCreateDraft = { ...baseline, [field]: value }
      assert.equal(isJiraCreateDraftDirty(draft, baseline), true)
    })
  }

  it('whitespace-only labels count as changed (typed text)', () => {
    assert.equal(isJiraCreateDraftDirty({ ...baseline, extraLabels: '  ' }, baseline), true)
  })

  it("loading the types (or a project change) moves the baseline with the draft: an untouched form stays clean (BUG-385)", () => {
    const before = jiraCreateBaseline('requirements', withKey)
    assert.equal(isJiraCreateDraftDirty({ ...before }, before), false)
    const loaded = jiraCreateBaseline('requirements', withKey, '10003')
    assert.equal(isJiraCreateDraftDirty({ ...before, issueType: '10003' }, loaded), false)
  })

  it('the Jira project is not part of the draft', () => {
    const draft = { ...baseline, jiraProjectKey: 'OTHER' } as JiraCreateDraft
    assert.equal(isJiraCreateDraftDirty(draft, baseline), false)
  })
})

describe('testlaneAbsoluteUrl (SN-06)', () => {
  it('joins a path to the origin', () => {
    assert.equal(testlaneAbsoluteUrl('/DP/testcases/tc/12', 'http://localhost:3004'), 'http://localhost:3004/DP/testcases/tc/12')
  })

  it('drops a trailing slash on the origin', () => {
    assert.equal(testlaneAbsoluteUrl('/DP/testcases/tc/12', 'https://testlane.example/'), 'https://testlane.example/DP/testcases/tc/12')
  })

  it('keeps a value that is already absolute', () => {
    assert.equal(testlaneAbsoluteUrl('https://testlane.example/DP/testcases/tc/12', 'http://localhost:3004'), 'https://testlane.example/DP/testcases/tc/12')
    assert.equal(testlaneAbsoluteUrl('http://other/x', ''), 'http://other/x')
  })

  it('returns the path unchanged with no origin, or a value that is not a path', () => {
    assert.equal(testlaneAbsoluteUrl('/DP/testcases/tc/12', ''), '/DP/testcases/tc/12')
    assert.equal(testlaneAbsoluteUrl('DP/testcases', 'http://localhost:3004'), 'DP/testcases')
  })
})

describe('the run case prefill (SN-06)', () => {
  const runCase = {
    caseId: '01CASE',
    caseKey: 'TC-12',
    title: 'Login works',
    backLink: 'http://localhost:3004/DP/testruns/tr/RUN-0004/tc/12',
    backLinkLabel: 'Testlane test run case',
  }

  it('labels the link as a test run case, with the same summary as a case', () => {
    const b = jiraCreateBaseline('defects', runCase)
    assert.equal(b.summary, '[Testlane] TC-12: Login works')
    assert.equal(b.description, 'Testlane test run case: http://localhost:3004/DP/testruns/tr/RUN-0004/tc/12\nCreated from Testlane.')
  })

  it('keeps "Testlane case" without a label', () => {
    assert.equal(jiraCreateBaseline('defects', withKey).description.split('\n')[0], 'Testlane case: http://localhost:3004/DP/testcases/tc/12')
  })

  it('gives only "Created from Testlane." for a run case without a link', () => {
    assert.equal(jiraCreateBaseline('defects', { ...runCase, backLink: undefined }).description, 'Created from Testlane.')
  })
})

describe('jiraStepsText (SN-06)', () => {
  it('numbers the step rows in order, with Expected lines, skipping blank rows', () => {
    const text = jiraStepsText({
      template: 'steps',
      steps: [
        { action: 'Open the login page', expected: 'The form shows' },
        { action: '  ', expected: '' },
        { action: 'Submit', expected: '' },
        { action: 'Check the banner\nand the title', expected: 'Both read Welcome\nin English' },
      ],
    })
    assert.equal(
      text,
      [
        'Test steps:',
        '1. Open the login page',
        '   Expected: The form shows',
        '2. Submit',
        '3. Check the banner',
        '   and the title',
        '   Expected: Both read Welcome',
        '   in English',
      ].join('\n'),
    )
  })

  it('treats an absent template as step rows', () => {
    assert.equal(jiraStepsText({ steps: [{ action: 'Go', expected: 'Gone' }] }), 'Test steps:\n1. Go\n   Expected: Gone')
  })

  it('gives the Text template its two blocks, each only when it has text', () => {
    const both = jiraStepsText({ template: 'text', steps: [], stepsText: 'Do A\nDo B', expectedResultText: 'A and B done' })
    assert.equal(both, 'Test steps:\nDo A\nDo B\n\nExpected result:\nA and B done')
    assert.equal(jiraStepsText({ template: 'text', steps: [], stepsText: 'Do A', expectedResultText: null }), 'Test steps:\nDo A')
    assert.equal(jiraStepsText({ template: 'text', steps: [], stepsText: ' ', expectedResultText: 'Done' }), 'Expected result:\nDone')
  })

  it("gives '' when there is nothing to add", () => {
    assert.equal(jiraStepsText({ template: 'steps', steps: [] }), '')
    assert.equal(jiraStepsText({ template: 'steps', steps: [{ action: '', expected: ' ' }] }), '')
    assert.equal(jiraStepsText({ template: 'text', steps: [], stepsText: '', expectedResultText: '' }), '')
  })
})

describe('jiraCreateDescription (SN-06)', () => {
  const steps = 'Test steps:\n1. Go'

  it('sends the typed description when the box is off, or there are no steps', () => {
    assert.equal(jiraCreateDescription({ description: 'Typed', addSteps: false, stepsText: steps }), 'Typed')
    assert.equal(jiraCreateDescription({ description: 'Typed', addSteps: true, stepsText: '' }), 'Typed')
  })

  it('adds the steps after a blank line when ticked, or alone with no description', () => {
    assert.equal(jiraCreateDescription({ description: 'Typed', addSteps: true, stepsText: steps }), 'Typed\n\nTest steps:\n1. Go')
    assert.equal(jiraCreateDescription({ description: '', addSteps: true, stepsText: steps }), steps)
  })

  it('fits exactly 10,000 characters as they are', () => {
    const description = 'd'.repeat(JIRA_DESCRIPTION_MAX - steps.length - 2)
    const sent = jiraCreateDescription({ description, addSteps: true, stepsText: steps })
    assert.equal(sent.length, JIRA_DESCRIPTION_MAX)
    assert.ok(sent.endsWith('1. Go'))
  })

  it('cuts the steps to fit and says so, the whole within 10,000', () => {
    const long = `Test steps:\n${'1. step text '.repeat(1000)}`
    const sent = jiraCreateDescription({ description: 'Typed', addSteps: true, stepsText: long })
    assert.ok(sent.length <= JIRA_DESCRIPTION_MAX, String(sent.length))
    assert.ok(sent.startsWith('Typed\n\nTest steps:\n1. step text'))
    assert.ok(sent.endsWith('\n… (test steps cut to fit the 10,000-character description limit)'))
    // One character over the limit: the steps are cut, the note added, the whole still within it.
    const steps200 = `Test steps:\n1. ${'a'.repeat(185)}`
    const oneOver = jiraCreateDescription({ description: 'd'.repeat(JIRA_DESCRIPTION_MAX - steps200.length - 1), addSteps: true, stepsText: steps200 })
    assert.ok(oneOver.length <= JIRA_DESCRIPTION_MAX, String(oneOver.length))
    assert.ok(oneOver.includes('\n\nTest steps:\n1. a') && oneOver.endsWith('description limit)'))
    // No room for any step text: the note alone after the description.
    const note = '… (test steps cut to fit the 10,000-character description limit)'
    const typed = 'd'.repeat(JIRA_DESCRIPTION_MAX - 2 - note.length)
    const full = jiraCreateDescription({ description: typed, addSteps: true, stepsText: steps200 })
    assert.ok(full === `${typed}\n\n${note}`, 'the note alone after the description')
    assert.equal(full.length, JIRA_DESCRIPTION_MAX)
  })

  it('sends a typed description already over the limit as it is', () => {
    const tooLong = 'x'.repeat(JIRA_DESCRIPTION_MAX + 5)
    assert.equal(jiraCreateDescription({ description: tooLong, addSteps: true, stepsText: steps }), tooLong)
  })
})

describe('the steps box in the draft (SN-06)', () => {
  it('opens unticked, and a ticked box is a change (WI-147)', () => {
    const baseline = jiraCreateBaseline('requirements', withKey, '10003')
    assert.equal(baseline.addSteps, false)
    assert.equal(isJiraCreateDraftDirty({ ...baseline, addSteps: true }, baseline), true)
  })
})
