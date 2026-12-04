/**
 * Testiny rich text to Testlane's Markdown subset (WI-141, D7). Fixture shapes are **assumed** from Testiny's CLI 1.42.2
 * node list (`p`, `a`, `ul`, `ol`, `table`/`row`/`cell`, `img`, text leaves with marks): no real Testiny record was
 * available when this was written. Made-up text only.
 * Run from packages/db: pnpm test:testiny
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import {
  EMPTY_PARAGRAPH,
  guardListMarker,
  joinMarkdownBlocks,
  escapeMarkdownText,
  testinyDocumentToMarkdown,
  testinyDocumentToPlainText,
  testinyImageNodes,
  type TestinyNode,
} from './document-to-markdown'

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`./__fixtures__/${name}`, import.meta.url), 'utf8'))
const doc = (...children: TestinyNode[]): TestinyNode => ({ t: 'slate', children })
const p = (...children: TestinyNode[]): TestinyNode => ({ t: 'p', children })
const txt = (text: string, marks: Record<string, boolean> = {}): TestinyNode => ({ text, ...marks })
const gfm = (raw: unknown) => testinyDocumentToMarkdown(raw, { richText: 'full' })
const flat = (raw: unknown) => testinyDocumentToMarkdown(raw, { richText: 'basic' })

describe('the STEPS fixture: a 3x2 table, bold, a link and an image', () => {
  const steps = JSON.parse(fixture('case-steps.json').content_text)

  it('converts with GFM pipe tables', () => {
    const result = gfm(steps[0].step)
    console.log(`gfm: ${JSON.stringify(result.text)}`)
    assert.equal(
      result.text,
      [
        'Open the sign-in page and enter:',
        '',
        '| Field | Value |',
        '| --- | --- |',
        '| User name | qa\\_user |',
        '| Role | Reviewer \\| Approver |',
        '',
        '\\[image: login-form.png]',
      ].join('\n'),
    )
    assert.deepEqual(result.warnings, ['IMAGE_NOT_IMPORTED'])
  })

  it('converts with flat rows until pipe tables render (§4.2)', () => {
    const result = flat(steps[0].step)
    console.log(`flat: ${JSON.stringify(result.text)}`)
    assert.equal(
      result.text,
      [
        'Open the sign-in page and enter:',
        '',
        '**Field** | **Value**',
        'User name | qa\\_user',
        'Role | Reviewer | Approver',
        '',
        '\\[image: login-form.png]',
      ].join('\n'),
    )
  })

  it('keeps bold and an absolute link', () => {
    const pre = fixture('case-steps.json').precondition_text
    assert.equal(gfm(pre).text, 'A **registered** user exists. See [the help page](https://example.com/help).')
    assert.equal(gfm(steps[0].expected).text, 'The form shows **both** fields.')
  })
})

describe('node by node', () => {
  it('paragraphs are separated by a blank line; a break is a newline', () => {
    assert.equal(gfm(doc(p(txt('one')), p(txt('two'), { t: 'br' }, txt('three')))).text, 'one\n\ntwo\nthree')
  })

  it('bold, italic, both, and inline code (nothing escaped inside it)', () => {
    const r = gfm(doc(p(txt('a', { b: true }), txt(' '), txt('b', { i: true }), txt(' '), txt('c', { b: true, i: true }), txt(' '), txt('x*_y', { code: true }))))
    assert.equal(r.text, '**a** *b* ***c*** `x*_y`')
  })

  it('marks keep their spaces outside the markers', () => {
    assert.equal(gfm(doc(p(txt('see'), txt(' this ', { b: true }), txt('now')))).text, 'see **this** now')
  })

  it('a code span that holds a backtick or ends in a backslash becomes escaped text', () => {
    assert.equal(gfm(doc(p(txt('a`b', { code: true })))).text, 'a\\`b')
    assert.equal(gfm(doc(p(txt('dir\\', { code: true })))).text, 'dir\\\\')
  })

  it('headings: full writes #, basic a bold line', () => {
    const d = doc({ t: 'h2', children: [txt('Setup')] }, p(txt('body')))
    assert.equal(gfm(d).text, '## Setup\n\nbody')
    assert.equal(flat(d).text, '**Setup**\n\nbody')
  })

  it('links: absolute kept, relative written as text, mailto kept', () => {
    assert.equal(gfm(doc(p({ t: 'a', href: '/DP/tc/3', children: [txt('case 3')] }))).text, 'case 3 (/DP/tc/3)')
    assert.equal(gfm(doc(p({ t: 'a', href: 'mailto:qa@example.com', children: [txt('mail')] }))).text, '[mail](mailto:qa@example.com)')
    assert.equal(
      gfm(doc(p({ t: 'a', href: 'https://example.com/a (b)', children: [txt('x')] }))).text,
      '[x](https://example.com/a%20%28b%29)',
    )
  })

  it('bulleted, numbered and nested lists', () => {
    const list = doc(
      {
        t: 'ul',
        children: [
          { t: 'li', children: [p(txt('one'))] },
          { t: 'li', children: [p(txt('two')), { t: 'ol', children: [{ t: 'li', children: [txt('a')] }, { t: 'li', children: [txt('b')] }] }] },
        ],
      },
      { t: 'ol', children: [{ t: 'li', children: [txt('first')] }, { t: 'li', children: [txt('second')] }] },
    )
    assert.equal(gfm(list).text, '- one\n- two\n  1. a\n  2. b\n\n1. first\n2. second')
  })

  it('a table with tr/td and thead/tbody, and a newline inside a cell', () => {
    const table = doc({
      t: 'table',
      children: [
        { t: 'thead', children: [{ t: 'tr', children: [{ t: 'th', children: [txt('A')] }, { t: 'th', children: [txt('B')] }] }] },
        { t: 'tbody', children: [{ t: 'tr', children: [{ t: 'td', children: [p(txt('x')), p(txt('y'))] }, { t: 'td', children: [txt('z')] }] }] },
      ],
    })
    // full keeps a cell's paragraphs apart with <br>; basic joins them with a space.
    assert.equal(gfm(table).text, '| A | B |\n| --- | --- |\n| x<br>y | z |')
    assert.equal(flat(table).text, '**A** | **B**\nx y | z')
  })

  it('an image without a file name, and with alt text', () => {
    assert.equal(gfm(doc(p({ t: 'img', src: 'blob:1' }))).text, '\\[image: image]')
    assert.equal(gfm(doc(p({ t: 'img', alt: 'chart_1.png' }))).text, '\\[image: chart\\_1.png]')
  })

  it('an unknown node keeps its text and warns once', () => {
    const r = gfm(doc(p({ t: 'mention', children: [txt('@sam')] }, txt(' and '), { t: 'mention', children: [txt('@kim')] })))
    assert.equal(r.text, '@sam and @kim')
    assert.deepEqual(r.warnings, ['UNKNOWN_NODE:mention'])
  })

  it('a code block: full fences it, basic writes one code span per line', () => {
    const d = doc({ t: 'pre', children: [txt('let a = 1\nlet b = a * 2')] })
    assert.equal(gfm(d).text, '```\nlet a = 1\nlet b = a * 2\n```')
    assert.equal(flat(d).text, '`let a = 1`\n`let b = a * 2`')
  })
})

describe('escapes and plain values', () => {
  it('escapes * ` [ ! _ \\ in text, not formatting', () => {
    assert.equal(escapeMarkdownText('5 * 3 [x] !_ \\ `c`'), '5 \\* 3 \\[x] \\!\\_ \\\\ \\`c\\`')
    assert.equal(gfm(doc(p(txt('5 * 3 = 15')))).text, '5 \\* 3 = 15')
  })

  it('a plain string (not JSON) is escaped plain text, with CRLF and NBSP normalised', () => {
    assert.deepEqual(gfm('Use *any*\r\nvalue here'), { text: 'Use \\*any\\*\nvalue here', warnings: [] })
  })

  it('a JSON string and the parsed document give the same text', () => {
    const d = doc(p(txt('same', { b: true })))
    assert.equal(gfm(JSON.stringify(d)).text, gfm(d).text)
  })

  it('a string marked <!-- MARKDOWN --> is kept as written', () => {
    assert.equal(gfm('<!-- MARKDOWN -->\n**already** markdown').text, '**already** markdown')
  })

  it('an empty document, an empty string and null give empty text', () => {
    assert.deepEqual(gfm(doc()), { text: '', warnings: [] })
    assert.deepEqual(gfm(doc(p(txt('')))), { text: '', warnings: [] })
    assert.deepEqual(gfm(''), { text: '', warnings: [] })
    assert.deepEqual(gfm(null), { text: '', warnings: [] })
  })

  it('plain text of a document has no markers or escapes', () => {
    assert.equal(testinyDocumentToPlainText(doc(p(txt('a*b', { b: true })), p(txt('c')))), 'a*b\nc')
  })
})

describe('WI-185 task-02 (D1): images the import stored', () => {
  const doc = JSON.stringify({ t: 'slate', v: 1, c: [{ t: 'p', children: [{ text: 'See ' }, { t: 'img', fileName: 'a.png', blobId: 7, children: [{ text: '' }] }, { t: 'img', fileName: 'b.png', blobId: 8, children: [{ text: '' }] }] }] })
  it('a matched image is ![](attachment:<id>); an unmatched one keeps the marker and one warning', () => {
    const result = testinyDocumentToMarkdown(doc, { richText: 'full', imageRef: (n) => (n.blobId === 7 ? 'ATT7' : undefined) })
    assert.equal(result.text, 'See ![](attachment:ATT7)\\[image: b.png]')
    assert.deepEqual(result.warnings, ['IMAGE_NOT_IMPORTED'])
  })
  it('lists every img node of a document', () => {
    assert.deepEqual(testinyImageNodes(doc).map((n) => n.blobId), [7, 8])
    assert.deepEqual(testinyImageNodes('plain text'), [])
  })
})

describe('N-BUG-49: typed list markers stay text', () => {
  const ul = (...items: string[]): TestinyNode => ({ t: 'ul', children: items.map((i) => ({ t: 'li', children: [txt(i)] })) })
  const ol = (...items: string[]): TestinyNode => ({ t: 'ol', children: items.map((i) => ({ t: 'li', children: [txt(i)] })) })

  it('guardListMarker escapes "- ", "1. " and "1) " at a line start only', () => {
    assert.equal(guardListMarker('- item'), '\\- item')
    assert.equal(guardListMarker('  1. step'), '  1\\. step')
    assert.equal(guardListMarker('12) step'), '12\\) step')
    assert.equal(guardListMarker('1.5 kg'), '1.5 kg')
    assert.equal(guardListMarker('-x'), '-x')
    assert.equal(guardListMarker('a - b'), 'a - b')
  })

  for (const [mode, convert] of [['full', gfm], ['basic', flat]] as const) {
    it(`${mode}: typed "- ", "* ", "1. " and "1) " lines in slate are escaped; "- 5 * 3" is "\\- 5 \\* 3"`, () => {
      const text = convert(doc(p(txt('- item')), p(txt('* star')), p(txt('1. step')), p(txt('2) next')), p(txt('- 5 * 3')))).text
      assert.equal(text, '\\- item\n\n\\* star\n\n1\\. step\n\n2\\) next\n\n\\- 5 \\* 3')
    })
    it(`${mode}: the same lines as a plain string, and a line inside a paragraph after a break`, () => {
      assert.equal(convert('- item\n1. step\n3) x').text, '\\- item\n1\\. step\n3\\) x')
      assert.equal(convert(doc(p(txt('first'), { t: 'br', children: [] } as TestinyNode, txt('- second')))).text, 'first\n\\- second')
    })
    it(`${mode}: a real ul and ol still list, and an item whose text starts "- " keeps it as text`, () => {
      assert.equal(convert(doc(ul('a', '- b'))).text, '- a\n- \\- b')
      assert.equal(convert(doc(ol('one', '2. two'))).text, '1. one\n2. 2\\. two')
    })
  }

  it('a <!-- MARKDOWN --> value is passed through untouched', () => {
    assert.equal(gfm('<!-- MARKDOWN -->\n- real list').text, '- real list')
  })
})

describe('N-BUG-50: empty paragraphs between text are kept as blank lines', () => {
  const empty = () => p(txt(''))
  for (const [mode, convert] of [['full', gfm], ['basic', flat]] as const) {
    it(`${mode}: none, one, two and three empty paragraphs give 1, 2, 3 and 4 blank lines`, () => {
      assert.equal(convert(doc(p(txt('a')), p(txt('b')))).text, 'a\n\nb')
      assert.equal(convert(doc(p(txt('a')), empty(), p(txt('b')))).text, 'a\n\n\nb')
      assert.equal(convert(doc(p(txt('a')), empty(), empty(), p(txt('b')))).text, 'a\n\n\n\nb')
      assert.equal(convert(doc(p(txt('a')), empty(), empty(), empty(), p(txt('b')))).text, 'a\n\n\n\n\nb')
    })
    it(`${mode}: leading and trailing empty paragraphs are dropped`, () => {
      assert.equal(convert(doc(empty(), empty(), p(txt('a')), empty())).text, 'a')
      assert.equal(convert(doc(empty())).text, '')
    })
  }

  it('joinMarkdownBlocks: interior runs survive; whitespace lines inside a block still collapse', () => {
    assert.equal(joinMarkdownBlocks(['a', EMPTY_PARAGRAPH, EMPTY_PARAGRAPH, 'b']), 'a\n\n\n\nb')
    assert.equal(joinMarkdownBlocks([EMPTY_PARAGRAPH, 'a', EMPTY_PARAGRAPH]), 'a')
    assert.equal(joinMarkdownBlocks(['a  \n\n\n\nb', 'c']), 'a\n\nb\n\nc')
    assert.equal(joinMarkdownBlocks([]), '')
  })

  it('testinyDocumentToPlainText (titles, dropdown values) still collapses', () => {
    assert.equal(testinyDocumentToPlainText(doc(p(txt('a')), empty(), empty(), p(txt('b')))), 'a\n\nb')
  })
})
