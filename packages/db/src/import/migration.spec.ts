/**
 * CSV import cleanup unit tests (BUG-172).
 * Run from packages/db:
 *   node --import tsx --test src/import/migration.spec.ts
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  decideImportTemplate,
  isTestinyCsvLayout,
  normalizeImportPreconditions,
  parseImportTags,
  parseImportTemplate,
  parseMarkedSteps,
  splitFolderPath,
  splitMarkedCell,
} from './migration'
import { MAX_CASE_STEPS, MAX_CASE_STEPS_MESSAGE } from './limits'

describe('normalizeImportPreconditions', () => {
  it('turns Windows line endings into newlines and trims', () => {
    assert.equal(normalizeImportPreconditions('Log in\r\nOpen Settings '), 'Log in\nOpen Settings')
  })

  it('turns non-breaking spaces into spaces', () => {
    assert.equal(normalizeImportPreconditions('Log in '), 'Log in')
  })

  it('imports an empty or whitespace-only cell as no Preconditions', () => {
    assert.equal(normalizeImportPreconditions(undefined), undefined)
    assert.equal(normalizeImportPreconditions(''), undefined)
    assert.equal(normalizeImportPreconditions('  \r\n  '), undefined)
  })
})

describe('parseMarkedSteps names the bad marker (WI-02)', () => {
  it('reports text before the first marker', () => {
    assert.equal(
      parseMarkedSteps('Intro\n[1] Open\n[2] Save', undefined).error,
      'Steps: text before the first [N] marker: "Intro"',
    )
  })

  it('shortens long text before the first marker to 40 characters', () => {
    const intro = 'x'.repeat(50)
    assert.equal(
      parseMarkedSteps(`${intro}\n[1] Open`, undefined).error,
      `Steps: text before the first [N] marker: "${'x'.repeat(40)}…"`,
    )
  })

  it('reports a repeated marker', () => {
    assert.equal(parseMarkedSteps('[1] Open\n[1] Save', undefined).error, 'Steps: marker [1] appears twice')
  })

  it('reports a gap in the numbering with the markers found', () => {
    assert.equal(
      parseMarkedSteps('[1] a\n[3] b\n[4] c', undefined).error,
      'Steps: markers must run [1]…[N] with no gaps; found [1], [3], [4]',
    )
  })

  it('reports markers in Steps with plain Expected Result, and the mirror', () => {
    assert.equal(
      parseMarkedSteps('[1] a\n[2] b', 'It works').error,
      'Steps use [N] markers but Expected Result is plain text',
    )
    assert.equal(
      parseMarkedSteps('Do it', '[1] a\n[2] b').error,
      'Expected Result uses [N] markers but Steps is plain text',
    )
  })

  it('reports Expected Result problems with its own prefix', () => {
    assert.equal(
      parseMarkedSteps('[1] a\n[2] b', 'Note\n[1] x\n[2] y').error,
      'Expected Result: text before the first [N] marker: "Note"',
    )
    assert.equal(
      parseMarkedSteps('[1] a\n[2] b', '[2] x\n[2] y').error,
      'Expected Result: marker [2] appears twice',
    )
  })

  it('lists the unmatched markers on a count mismatch', () => {
    assert.equal(
      parseMarkedSteps('[1] a\n[2] b\n[3] c', '[1] x\n[2] y').error,
      'Expected Result: no marker for step [3]',
    )
    assert.equal(
      parseMarkedSteps('[1] a\n[2] b', '[1] x\n[2] y\n[5] z').error,
      'Expected Result: [5] has no matching step',
    )
  })

  it('still accepts the cells it accepted before', () => {
    assert.deepEqual(parseMarkedSteps('[1] Open\n[2] Save', '[1] Opens\n[2] Saved'), {
      steps: [
        { action: 'Open', expectedResult: 'Opens' },
        { action: 'Save', expectedResult: 'Saved' },
      ],
    })
    assert.deepEqual(parseMarkedSteps('Do it', 'Done'), {
      steps: [{ action: 'Do it', expectedResult: 'Done' }],
    })
  })
})

describe('the Template column and the rule for rows without one (WI-135)', () => {
  it('reads Steps / Text in any case, trimmed; blank is no value; anything else is the row error', () => {
    assert.deepEqual(parseImportTemplate(' Text '), { value: 'text' })
    assert.deepEqual(parseImportTemplate('STEPS'), { value: 'steps' })
    assert.deepEqual(parseImportTemplate('TEXT'), { value: 'text' })
    assert.deepEqual(parseImportTemplate(''), {})
    assert.deepEqual(parseImportTemplate(undefined), {})
    assert.deepEqual(parseImportTemplate('Bogus'), { error: 'Unknown template "Bogus". Use Steps or Text.' })
  })

  it('a Template value wins, whatever the cells and the split say', () => {
    assert.equal(decideImportTemplate('steps', true, 'one plain step'), 'steps')
    assert.equal(decideImportTemplate('steps', false, 'one plain step'), 'steps')
    assert.equal(decideImportTemplate('text', true, '[1] a [2] b'), 'text')
  })

  it("without a value, a CSV not in Testiny's layout imports as before: a Steps case", () => {
    assert.equal(decideImportTemplate(undefined, true, undefined), 'steps', 'a plain title-only row')
    assert.equal(decideImportTemplate(undefined, true, 'Open the page'), 'steps', 'one plain Steps cell')
    assert.equal(decideImportTemplate(undefined, false, '1. Open\n2. Sign in'), 'steps')
    assert.equal(decideImportTemplate(undefined, true, '[1] a [2] b'), 'steps')
  })

  it("without a value, in Testiny's layout: [N] markers with the split on make a Steps case; anything else a Text case", () => {
    assert.equal(decideImportTemplate(undefined, true, '[1] a [2] b', true), 'steps')
    assert.equal(decideImportTemplate(undefined, true, 'Text: [1] a', true), 'steps', 'a marker problem stays a Steps row (its error path)')
    assert.equal(decideImportTemplate(undefined, true, '1. Open\n2. Sign in', true), 'text', 'a Testiny-shaped row without markers')
    assert.equal(decideImportTemplate(undefined, true, undefined, true), 'text')
    assert.equal(decideImportTemplate(undefined, false, '[1] a [2] b', true), 'text', 'split off: nothing recognises steps')
  })

  it("recognises Testiny's CSV export header and nothing else", () => {
    assert.equal(isTestinyCsvLayout(['parent_folder_name', 'testcase_id', 'title', 'precondition', 'steps', 'expected_results']), true)
    assert.equal(isTestinyCsvLayout(['Title', 'Steps', 'Expected Result']), false)
    assert.equal(isTestinyCsvLayout(['Title']), false)
    assert.equal(isTestinyCsvLayout(['Test case ID', 'Title', 'Steps', 'Expected Result']), false)
  })
})

describe('parseMarkedSteps holds a cell to MAX_CASE_STEPS (WI-51)', () => {
  const marked = (n: number) => Array.from({ length: n }, (_, i) => `[${i + 1}] Step ${i + 1}`).join('\n')
  const expected = (n: number) => Array.from({ length: n }, (_, i) => `[${i + 1}] Result ${i + 1}`).join('\n')

  it(`${MAX_CASE_STEPS} marked steps parse into ${MAX_CASE_STEPS} steps`, () => {
    const result = parseMarkedSteps(marked(MAX_CASE_STEPS), expected(MAX_CASE_STEPS))
    assert.equal(result.error, undefined)
    assert.equal(result.steps.length, MAX_CASE_STEPS)
    assert.deepEqual(result.steps[MAX_CASE_STEPS - 1], { action: `Step ${MAX_CASE_STEPS}`, expectedResult: `Result ${MAX_CASE_STEPS}` })
  })

  it(`${MAX_CASE_STEPS + 1} marked steps are the row error "${MAX_CASE_STEPS_MESSAGE}", with no steps`, () => {
    const result = parseMarkedSteps(marked(MAX_CASE_STEPS + 1), undefined)
    assert.equal(result.error, MAX_CASE_STEPS_MESSAGE)
    assert.deepEqual(result.steps, [])
  })
})

describe('backslash escapes (WI-146)', () => {
  it('keeps \\[2] and \\[Expected] as text inside a step', () => {
    const parsed = parseMarkedSteps('[1] Click \\[2] \\[Expected] here [2] Done', '[1] ok [2] fine')
    assert.equal(parsed.error, undefined)
    assert.deepEqual(parsed.steps, [
      { action: 'Click [2] [Expected] here', expectedResult: 'ok' },
      { action: 'Done', expectedResult: 'fine' },
    ])
  })

  it('turns \\\\[2] into \\[2] (one backslash removed)', () => {
    const parsed = parseMarkedSteps('[1] Path \\\\[2] end', undefined)
    assert.deepEqual(parsed.steps, [{ action: 'Path \\[2] end', expectedResult: null }])
  })

  it('keeps an escaped [Expected] in an inline-expected step', () => {
    const parsed = parseMarkedSteps('[1] Type \\[Expected] [Expected] Saved', undefined)
    assert.deepEqual(parsed.steps, [{ action: 'Type [Expected]', expectedResult: 'Saved' }])
  })

  it('unescapes an Expected Result cell', () => {
    const parsed = parseMarkedSteps('[1] Open [2] Save', '[1] Shows \\[3] [2]')
    assert.deepEqual(parsed.steps, [
      { action: 'Open', expectedResult: 'Shows [3]' },
      { action: 'Save', expectedResult: null },
    ])
  })

  it('treats a cell whose only markers are escaped as plain', () => {
    assert.equal(splitMarkedCell('Click \\[2] here'), 'plain')
    assert.deepEqual(parseMarkedSteps('Click \\[2] here', undefined).steps, [
      { action: 'Click [2] here', expectedResult: null },
    ])
  })

  it('leaves unescaped markers as before', () => {
    assert.deepEqual(parseMarkedSteps('[1] Open [2] Save', '[1] Opens [2] Saved').steps, [
      { action: 'Open', expectedResult: 'Opens' },
      { action: 'Save', expectedResult: 'Saved' },
    ])
    assert.deepEqual(parseMarkedSteps('[1] Open [Expected] Opens', undefined).steps, [
      { action: 'Open', expectedResult: 'Opens' },
    ])
    assert.deepEqual(parseMarkedSteps('Just one step', 'It works').steps, [
      { action: 'Just one step', expectedResult: 'It works' },
    ])
  })

  it('reads \\> in a folder path as part of the name', () => {
    assert.deepEqual(splitFolderPath('Area \\> One > Sub'), ['Area > One', 'Sub'])
    assert.deepEqual(splitFolderPath('A\\>B'), ['A>B'])
    assert.deepEqual(splitFolderPath('a\\ > b'), ['a\\', 'b'])
  })

  it('splits an unescaped folder path as before', () => {
    assert.deepEqual(splitFolderPath('Master > Area >Sub'), ['Master', 'Area', 'Sub'])
    assert.deepEqual(splitFolderPath(' > A >  > B > '), ['A', 'B'])
  })
})

describe('parseImportTags (WI-146)', () => {
  it('splits on semicolons, trims, drops blanks and repeats', () => {
    assert.deepEqual(parseImportTags('smoke; login ;smoke'), { value: ['smoke', 'login'] })
    assert.deepEqual(parseImportTags(' ; a;;b ; '), { value: ['a', 'b'] })
  })

  it('reads a blank cell as no tags', () => {
    assert.deepEqual(parseImportTags(undefined), { value: [] })
    assert.deepEqual(parseImportTags('   '), { value: [] })
  })

  it('refuses a tag over 100 characters, naming it', () => {
    const long = 'x'.repeat(101)
    const parsed = parseImportTags(`ok; ${long}`)
    assert.equal(parsed.error, `Tag "${'x'.repeat(40)}…" is longer than 100 characters.`)
    assert.deepEqual(parseImportTags('y'.repeat(100)).value, ['y'.repeat(100)])
  })
})
