/**
 * Rich-text blocks (WI-137): pipe tables (header and headerless), `#` headings, fenced code blocks, nested lists,
 * and the paragraph / list behaviour from before WI-137, unchanged.
 * Run: pnpm --filter @testlane/web test:rich-text
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { isDelimiterRow, parseBlocks, splitTableRow, type Block } from './rich-text-blocks'

const p = (text: string): Block => ({ type: 'paragraph', text })
const item = (text: string, children: Block[] = []) => ({ text, children })

describe('existing paragraphs and lists are unchanged', () => {
  it('one paragraph per non-blank line; blank lines skipped', () => {
    assert.deepEqual(parseBlocks('a\n\nb\nc'), [p('a'), p('b'), p('c')])
  })
  it('consecutive bullets form one list; a paragraph line closes it', () => {
    assert.deepEqual(parseBlocks('- a\n* b\nafter'), [{ type: 'list', ordered: false, items: [item('a'), item('b')] }, p('after')])
  })
  it('numbered with . and ); switching kind starts a new list', () => {
    assert.deepEqual(parseBlocks('1. a\n2) b\n- c'), [
      { type: 'list', ordered: true, items: [item('a'), item('b')] },
      { type: 'list', ordered: false, items: [item('c')] },
    ])
  })
  it('a blank line between items closes the list, as before', () => {
    assert.deepEqual(parseBlocks('- a\n\n- b'), [
      { type: 'list', ordered: false, items: [item('a')] },
      { type: 'list', ordered: false, items: [item('b')] },
    ])
  })
  it('**bold** at a line start is not a bullet', () => {
    assert.deepEqual(parseBlocks('**bold** text'), [p('**bold** text')])
  })
})

describe('pipe tables (D1)', () => {
  it('a 2x2 table with alignment and \\| in a cell', () => {
    assert.deepEqual(parseBlocks('| Field | Value |\n| --- | ---: |\n| User | admin |\n| Note | a \\| b |'), [
      { type: 'table', align: [null, 'right'], header: ['Field', 'Value'], rows: [['User', 'admin'], ['Note', 'a \\| b']] },
    ])
  })
  it('all four alignments', () => {
    const [t] = parseBlocks('| a | b | c | d |\n| --- | :--- | :---: | ---: |')
    assert.deepEqual(t, { type: 'table', align: [null, 'left', 'center', 'right'], header: ['a', 'b', 'c', 'd'], rows: [] })
  })
  it('a short body row gets empty cells; a long one drops the extra cells', () => {
    const [t] = parseBlocks('| a | b |\n| --- | --- |\n| 1 |\n| 1 | 2 | 3 |')
    assert.deepEqual(t, { type: 'table', align: [null, null], header: ['a', 'b'], rows: [['1', ''], ['1', '2']] })
  })
  it('a pipe line with no delimiter row is a paragraph (the old flattened rows)', () => {
    assert.deepEqual(parseBlocks('a | b | c\nnext'), [p('a | b | c'), p('next')])
  })
  it('a delimiter row with a different cell count: paragraphs', () => {
    assert.deepEqual(parseBlocks('| a | b |\n| --- |'), [p('| a | b |'), p('| --- |')])
  })
  it('a blank line ends the table', () => {
    assert.deepEqual(parseBlocks('| a |\n| --- |\n| 1 |\n\n| 2 |'), [
      { type: 'table', align: [null], header: ['a'], rows: [['1']] },
      p('| 2 |'),
    ])
  })
  it('a line without a pipe ends the table', () => {
    assert.deepEqual(parseBlocks('| a |\n| --- |\n| 1 |\nafter'), [
      { type: 'table', align: [null], header: ['a'], rows: [['1']] },
      p('after'),
    ])
  })
  it('headerless: a delimiter row first opens a table with body rows only, alignment kept', () => {
    assert.deepEqual(parseBlocks('| --- | :---: |\n| x | y |\n| z | w |'), [
      { type: 'table', align: [null, 'center'], header: null, rows: [['x', 'y'], ['z', 'w']] },
    ])
  })
  it('headerless after a paragraph without pipes, a list or a blank line', () => {
    assert.equal(parseBlocks('intro\n| --- |\n| x |')[1].type, 'table')
    assert.equal(parseBlocks('- a\n| --- |\n| x |')[1].type, 'table')
    assert.equal(parseBlocks('\n| --- |\n| x |')[0].type, 'table')
  })
  it('a delimiter row with no body is an empty headerless table', () => {
    assert.deepEqual(parseBlocks('| --- | --- |\ntext'), [{ type: 'table', align: [null, null], header: null, rows: [] }, p('text')])
  })
  it('not a delimiter: |--| (fewer than three dashes), --- (no pipe)', () => {
    assert.equal(isDelimiterRow('|--|'), false)
    assert.equal(isDelimiterRow('---'), false)
    assert.equal(isDelimiterRow('| --- |'), true)
    assert.deepEqual(parseBlocks('| a |\n|--|'), [p('| a |'), p('|--|')])
  })
  it('splitTableRow keeps \\| in the cell and drops the outer pipes', () => {
    assert.deepEqual(splitTableRow('| a \\| b | c |'), ['a \\| b', 'c'])
    assert.deepEqual(splitTableRow('a | b'), ['a', 'b'])
  })
})

describe('headings (D2)', () => {
  it('# to ######', () => {
    assert.deepEqual(parseBlocks('# a\n## b\n### c\n#### d\n##### e\n###### f'), [
      { type: 'heading', level: 1, text: 'a' },
      { type: 'heading', level: 2, text: 'b' },
      { type: 'heading', level: 3, text: 'c' },
      { type: 'heading', level: 4, text: 'd' },
      { type: 'heading', level: 5, text: 'e' },
      { type: 'heading', level: 6, text: 'f' },
    ])
  })
  it('#hashtag, \\# not a heading, 5 # 3 and ####### are paragraphs', () => {
    assert.deepEqual(parseBlocks('#hashtag\n\\# not a heading\n5 # 3\n####### seven'), [
      p('#hashtag'),
      p('\\# not a heading'),
      p('5 # 3'),
      p('####### seven'),
    ])
  })
  it('a heading right after a list closes the list', () => {
    assert.deepEqual(parseBlocks('- a\n# H\n- b'), [
      { type: 'list', ordered: false, items: [item('a')] },
      { type: 'heading', level: 1, text: 'H' },
      { type: 'list', ordered: false, items: [item('b')] },
    ])
  })
  it('up to three leading spaces still make a heading (GFM); four do not', () => {
    assert.deepEqual(parseBlocks('  # nested\n    # four'), [{ type: 'heading', level: 1, text: 'nested' }, p('    # four')])
  })
})

describe('fenced code blocks (D11)', () => {
  it('with a language word (ignored) and without', () => {
    assert.deepEqual(parseBlocks('```sql\nSELECT 1\n```\n```\nplain\n```'), [
      { type: 'code', text: 'SELECT 1' },
      { type: 'code', text: 'plain' },
    ])
  })
  it('the lines inside are literal: no bold, heading, table or list', () => {
    assert.deepEqual(parseBlocks('```\n**not bold**\n# not a heading\n| not | a table |\n| --- | --- |\n- not a list\n```'), [
      { type: 'code', text: '**not bold**\n# not a heading\n| not | a table |\n| --- | --- |\n- not a list' },
    ])
  })
  it('an unclosed fence runs to the end of the field', () => {
    assert.deepEqual(parseBlocks('before\n```\nx\ny'), [p('before'), { type: 'code', text: 'x\ny' }])
  })
  it('a fence closes an open list', () => {
    assert.deepEqual(parseBlocks('- a\n```\nc\n```'), [{ type: 'list', ordered: false, items: [item('a')] }, { type: 'code', text: 'c' }])
  })
  it('not code: four-space indentation, and an inline ``x`` or ```x``` on one line', () => {
    assert.deepEqual(parseBlocks('    indented\n``x``\n```x```'), [p('    indented'), p('``x``'), p('```x```')])
  })
})

describe('nested lists (D10)', () => {
  it('two levels: numbered holding bullets (1. a / - b / - c / 2. d)', () => {
    assert.deepEqual(parseBlocks('1. a\n   - b\n   - c\n2. d'), [
      { type: 'list', ordered: true, items: [item('a', [{ type: 'list', ordered: false, items: [item('b'), item('c')] }]), item('d')] },
    ])
  })
  it('three levels', () => {
    assert.deepEqual(parseBlocks('- a\n  - b\n    - c'), [
      {
        type: 'list',
        ordered: false,
        items: [item('a', [{ type: 'list', ordered: false, items: [item('b', [{ type: 'list', ordered: false, items: [item('c')] }])] }])],
      },
    ])
  })
  it('a tab counts as two spaces', () => {
    assert.deepEqual(parseBlocks('- a\n\t- b'), [
      { type: 'list', ordered: false, items: [item('a', [{ type: 'list', ordered: false, items: [item('b')] }])] },
    ])
  })
  it('an indented first item is top level', () => {
    assert.deepEqual(parseBlocks('    - x\n- y'), [{ type: 'list', ordered: false, items: [item('x'), item('y')] }])
  })
  it('a jump from level 0 to 2 nests under the last top-level item', () => {
    assert.deepEqual(parseBlocks('- a\n    - b'), [
      { type: 'list', ordered: false, items: [item('a', [{ type: 'list', ordered: false, items: [item('b')] }])] },
    ])
  })
})

describe('N-BUG-49, N-BUG-50: typed list markers and kept blank lines', () => {
  const blank: Block = { type: 'blank' }
  const keep = { keepBlankLines: true }
  it('one blank line is a paragraph break, as today, with or without the option', () => {
    assert.deepEqual(parseBlocks('para one\n\npara two', keep), [p('para one'), p('para two')])
    assert.deepEqual(parseBlocks('para one\n\npara two'), [p('para one'), p('para two')])
  })
  it('two and three blank lines give one and two blank blocks', () => {
    assert.deepEqual(parseBlocks('a\n\n\nb', keep), [p('a'), blank, p('b')])
    assert.deepEqual(parseBlocks('a\n\n\n\nb', keep), [p('a'), blank, blank, p('b')])
    assert.deepEqual(parseBlocks('- x\n\n\nb', keep), [{ type: 'list', ordered: false, items: [item('x')] }, blank, p('b')])
  })
  it('leading and trailing blank lines add nothing', () => {
    assert.deepEqual(parseBlocks('\n\n\na\n\n\n', keep), [p('a')])
  })
  it('without the option (Help pages) a run of blank lines is skipped, as today', () => {
    assert.deepEqual(parseBlocks('a\n\n\n\nb'), [p('a'), p('b')])
  })
  it('an escaped marker is a paragraph, not a list item', () => {
    assert.deepEqual(parseBlocks('\\- item\n1\\. step\n2\\) step', keep), [p('\\- item'), p('1\\. step'), p('2\\) step')])
  })
  it('a real bullet still lists', () => {
    assert.deepEqual(parseBlocks('para\n- real bullet', keep), [p('para'), { type: 'list', ordered: false, items: [item('real bullet')] }])
  })
})
