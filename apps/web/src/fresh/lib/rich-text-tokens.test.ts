/**
 * Rich-text inline nodes: escapes and attachment images (WI-100, R11); underline, nested marks and `<br>` (WI-137).
 * The assertions print the node tree as markup (`toPlainMarkup`), so each case reads like the rendered result; the
 * cases from before WI-137 keep the result they had.
 * Run: pnpm --filter @testlane/web test:rich-text
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { tokenizeInline, type InlineNode } from './rich-text-tokens'

const ID = '01HZZZZZZZZZZZZZZZZZZZZZZZ'

function toPlainMarkup(nodes: InlineNode[]): string {
  return nodes
    .map((node) => {
      switch (node.type) {
        case 'text':
          return node.value
        case 'code':
          return `<code>${node.value}</code>`
        case 'br':
          return '<br>'
        case 'image':
          return `<img alt="${node.alt}" id=${node.attachmentId}>`
        case 'link':
          return `<a href="${node.href}">${toPlainMarkup(node.children)}</a>`
        default:
          return `<${node.type}>${toPlainMarkup(node.children)}</${node.type}>`
      }
    })
    .join('')
}

const md = (text: string) => toPlainMarkup(tokenizeInline(text))

describe('escapes', () => {
  it('\\*not italic* is literal text', () => {
    assert.equal(md('\\*not italic*'), '*not italic*')
  })
  it('**a\\*b** is bold a*b', () => {
    assert.equal(md('**a\\*b**'), '<strong>a*b</strong>')
  })
  it('code spans stay literal: `a\\*b` is a\\*b', () => {
    assert.equal(md('`a\\*b`'), '<code>a\\*b</code>')
  })
  it('an escaped backtick does not close a code span', () => {
    assert.equal(md('`x\\`y`'), '<code>x\\`y</code>')
  })
  it('\\\\ is one backslash; \\! and \\_ are literal; \\q stays \\q', () => {
    assert.equal(md('\\\\'), '\\')
    assert.equal(md('\\!'), '!')
    assert.equal(md('\\_'), '_')
    assert.equal(md('\\q'), '\\q')
  })
  it('N-BUG-49: \\-, \\. and \\) are the bare character (a typed list marker kept as text)', () => {
    assert.equal(md('\\- item'), '- item')
    assert.equal(md('1\\. step'), '1. step')
    assert.equal(md('2\\) step'), '2) step')
    assert.equal(md('a - b. c)'), 'a - b. c)', 'unescaped, unchanged')
  })
  it('\\[x](y) is text, not a link', () => {
    assert.equal(md('\\[x](y)'), '[x](y)')
  })
  it('WI-137: \\| and \\# are literal (a table pipe, a heading mark)', () => {
    assert.equal(md('a \\| b'), 'a | b')
    assert.equal(md('\\# literal'), '# literal')
  })
  it("mockup 3's line: 5 \\* 3 and 2 \\* 4 has no italic", () => {
    assert.equal(md('5 \\* 3 and 2 \\* 4'), '5 * 3 and 2 * 4')
  })
})

describe('attachment images', () => {
  it('![shot](attachment:<ULID>) is an image with that id', () => {
    assert.equal(md(`![shot](attachment:${ID})`), `<img alt="shot" id=${ID}>`)
  })
  it('the alt may be empty (the importer sends ![](attachment:<id>))', () => {
    assert.equal(md(`![](attachment:${ID})`), `<img alt="" id=${ID}>`)
  })
  it('only a ULID: attachment:not-a-ulid is no image', () => {
    assert.ok(!tokenizeInline('![x](attachment:not-a-ulid)').some((t) => t.type === 'image'))
  })
  it('never a URL: ![x](https://…) is "!" then a link, no image', () => {
    assert.equal(md('![x](https://e.com/a.png)'), '!<a href="https://e.com/a.png">x</a>')
  })
})

describe('existing markdown is unchanged', () => {
  it('[t](e.com) is still a link to https://e.com', () => {
    assert.equal(md('[t](e.com)'), '<a href="https://e.com">t</a>')
  })
  it('bold, italic, code and links as before', () => {
    assert.equal(md('**b** *i* `c` [l](mailto:a@b.c)'), '<strong>b</strong> <em>i</em> <code>c</code> <a href="mailto:a@b.c">l</a>')
  })
  it('a line mixing all of them keeps left-to-right order', () => {
    assert.equal(
      md(`Enter ![](attachment:${ID}) then \\*x\\* **b** *i* \`c\` [l](u.io) end`),
      `Enter <img alt="" id=${ID}> then *x* <strong>b</strong> <em>i</em> <code>c</code> <a href="https://u.io">l</a> end`,
    )
  })
  it('a * b * c is italic " b " as before (no flanking rules)', () => {
    assert.equal(md('a * b * c'), 'a <em> b </em> c')
  })
  it('[x](javascript:alert(1)) still gets the https:// prefix', () => {
    assert.equal(md('[x](javascript:alert(1))'), '<a href="https://javascript:alert(1">x</a>)')
  })
})

describe('underline, nested marks and <br> (WI-137)', () => {
  it('<u>x</u> is underlined; <U>x</U> is literal (case matters); an unmatched <u> is literal', () => {
    assert.equal(md('<u>x</u>'), '<u>x</u>')
    assert.deepEqual(tokenizeInline('<u>x</u>'), [{ type: 'u', children: [{ type: 'text', value: 'x' }] }])
    assert.deepEqual(tokenizeInline('<U>x</U>'), [{ type: 'text', value: '<U>x</U>' }])
    assert.deepEqual(tokenizeInline('<u>x'), [{ type: 'text', value: '<u>x' }])
  })
  it('<u> spanning a code span: the span is literal and does not close the underline', () => {
    assert.deepEqual(tokenizeInline('<u>a `</u>` b</u>'), [
      { type: 'u', children: [{ type: 'text', value: 'a ' }, { type: 'code', value: '</u>' }, { type: 'text', value: ' b' }] },
    ])
  })
  it('a <u> inside a code span is literal', () => {
    assert.deepEqual(tokenizeInline('`<u>x</u>`'), [{ type: 'code', value: '<u>x</u>' }])
  })
  it('**<u>x</u>** and <u>**x**</u> are bold and underlined', () => {
    assert.deepEqual(tokenizeInline('**<u>x</u>**'), [{ type: 'strong', children: [{ type: 'u', children: [{ type: 'text', value: 'x' }] }] }])
    assert.deepEqual(tokenizeInline('<u>**x**</u>'), [{ type: 'u', children: [{ type: 'strong', children: [{ type: 'text', value: 'x' }] }] }])
  })
  it('***x*** is bold italic', () => {
    assert.deepEqual(tokenizeInline('***x***'), [{ type: 'strong', children: [{ type: 'em', children: [{ type: 'text', value: 'x' }] }] }])
  })
  it('*a **b** c* nests bold in italic', () => {
    assert.deepEqual(tokenizeInline('*a **b** c*'), [
      { type: 'em', children: [{ type: 'text', value: 'a ' }, { type: 'strong', children: [{ type: 'text', value: 'b' }] }, { type: 'text', value: ' c' }] },
    ])
  })
  it('[**x**](u) has a bold label; **[x](u)** is a bold link', () => {
    assert.deepEqual(tokenizeInline('[**x**](u)'), [{ type: 'link', href: 'https://u', children: [{ type: 'strong', children: [{ type: 'text', value: 'x' }] }] }])
    assert.deepEqual(tokenizeInline('**[x](u)**'), [{ type: 'strong', children: [{ type: 'link', href: 'https://u', children: [{ type: 'text', value: 'x' }] }] }])
  })
  it('an image inside ** stands alone: the ** are literal', () => {
    assert.equal(md(`**![](attachment:${ID})**`), `**<img alt="" id=${ID}>**`)
  })
  it('<br>, <br/> and <br /> are line breaks; <BR> is not', () => {
    assert.deepEqual(tokenizeInline('a<br>b<br/>c<br />d'), [
      { type: 'text', value: 'a' }, { type: 'br' }, { type: 'text', value: 'b' }, { type: 'br' }, { type: 'text', value: 'c' }, { type: 'br' }, { type: 'text', value: 'd' },
    ])
    assert.deepEqual(tokenizeInline('<BR>'), [{ type: 'text', value: '<BR>' }])
  })
  it('\\<u>x\\</u> is literal; \\<br> too', () => {
    assert.deepEqual(tokenizeInline('\\<u>x\\</u>'), [{ type: 'text', value: '<u>x</u>' }])
    assert.deepEqual(tokenizeInline('\\<br>'), [{ type: 'text', value: '<br>' }])
  })
  it('<b>x</b>, <i>x</i>, <u >, < u> and a < b stay literal text', () => {
    for (const text of ['<b>x</b>', '<i>x</i>', '<u >x</u>', '< u>x</u>', 'a < b']) {
      assert.deepEqual(tokenizeInline(text), [{ type: 'text', value: text }])
    }
  })
  it('a link inside an underline keeps the https:// rule', () => {
    assert.equal(md('<u>[x](javascript:alert(1))</u>'), '<u><a href="https://javascript:alert(1">x</a>)</u>')
  })
})
