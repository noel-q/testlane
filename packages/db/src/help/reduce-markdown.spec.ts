/**
 * N-WI-12: a BookStack markdown export reduced to Help's safe subset. Raw HTML never reaches the stored body; links
 * and images are rewritten so nothing points the browser at BookStack.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { decodeEntities, normaliseImagePath, plainTextOf, reduceMarkdown, type ReduceContext } from './reduce-markdown'

const ORIGIN = 'https://bookstack.example.test'
const ctx: ReduceContext = {
  bookstackOrigin: ORIGIN,
  bookSlug: 'testlane',
  imageAssetByPath: new Map([['/uploads/images/gallery/2026-11/run.png', '01JC0000000000000000000IMG']]),
  attachmentAssetById: new Map([[42, '01JC0000000000000000000VID']]),
}
const reduce = (md: string) => reduceMarkdown(md, ctx).body

describe('reduceMarkdown: raw HTML', () => {
  it('drops a <script> with its content, however it is written', () => {
    const body = reduce(
      [
        'Before',
        '<script>alert("x")</script>',
        '<SCRIPT type="text/javascript">',
        'document.cookie',
        '</SCRIPT>',
        '&lt;script&gt;alert(2)&lt;/script&gt;',
        '<script src="https://evil.test/x.js">',
        'After',
      ].join('\n'),
    )
    assert.doesNotMatch(body, /script/i)
    assert.doesNotMatch(body, /alert|cookie|evil/)
    assert.match(body, /Before/)
  })

  it('keeps the text of other tags and drops the tags', () => {
    const body = reduce('<p class="callout info">Read <span style="x">this</span> first</p>\n<div onclick="x()">Click</div>')
    assert.equal(body, 'Read this first\nClick')
    assert.doesNotMatch(body, /[<>]/)
  })

  it('turns the HTML marks that have a markdown form into markdown', () => {
    assert.equal(reduce('Press <code>P</code>, <strong>then</strong> <em>wait</em>'), 'Press `P`, **then** *wait*')
    assert.equal(reduce('<code>&lt;div&gt;</code>'), '`<div>`')
  })

  it('drops style, iframe, svg and comments with what is inside', () => {
    const body = reduce('<style>p{color:red}</style>\n<iframe src="https://x.test">fallback</iframe>\n<!-- hidden -->\n<svg><script>1</script></svg>Text')
    assert.equal(body, 'Text')
  })

  it('drops event-handler attributes along with the tag (no `<img onerror>` survives)', () => {
    const body = reduce('<img src=x onerror="alert(1)">Caption')
    assert.equal(body, 'Caption')
  })

  it('keeps <br> (the renderer reads it as a line break)', () => {
    assert.equal(reduce('| a<br/>b |'), '| a<br>b |')
  })

  it('leaves fenced code as text, and inline code spans as they are', () => {
    const body = reduce('Use `<b>` tags\n```html\n<div>kept as code</div>\n```')
    assert.equal(body, 'Use `<b>` tags\n```\n<div>kept as code</div>\n```')
  })
})

describe('reduceMarkdown: links and images', () => {
  it('rewrites a copied image to its Help asset, dropping the full-size link around it', () => {
    const md = `[![A run](${ORIGIN}/uploads/images/gallery/2026-11/scaled-1680-/run.png)](${ORIGIN}/uploads/images/gallery/2026-11/run.png)`
    assert.equal(reduce(md), '![A run](help-asset:01JC0000000000000000000IMG)')
  })

  it('drops an image that was not copied, and reports it', () => {
    const result = reduceMarkdown(`Look ![x](${ORIGIN}/uploads/images/gallery/2026-11/other.png) here`, ctx)
    assert.equal(result.body, 'Look  here')
    assert.equal(result.droppedImages.length, 1)
  })

  it('drops external images (the browser must not fetch them)', () => {
    assert.equal(reduce('![t](https://tracker.test/pixel.gif)'), '')
  })

  it('turns a link to a page of the Help book into help-page:', () => {
    assert.equal(reduce(`See [Runs](${ORIGIN}/books/testlane/page/test-runs#bkmrk-x)`), 'See [Runs](help-page:test-runs)')
    assert.equal(reduce('See [Runs](/books/testlane/page/test-runs)'), 'See [Runs](help-page:test-runs)')
  })

  it('reduces every other BookStack link to its text (no BookStack walls)', () => {
    assert.equal(reduce(`[Ops](${ORIGIN}/books/testlane/chapter/operations)`), 'Ops')
    assert.equal(reduce(`[Other book](${ORIGIN}/books/infra/page/secrets)`), 'Other book')
    assert.equal(reduce(`[file](${ORIGIN}/attachments/7)`), 'file')
  })

  it('treats the BookStack host as BookStack whatever its scheme, case, trailing dot or port', () => {
    assert.equal(reduce('[Login](http://bookstack.example.test/login)'), 'Login')
    assert.equal(reduce('[Login](https://bookstack.example.test./login)'), 'Login')
    assert.equal(reduce('[Login](https://BookStack.Example.TEST/login)'), 'Login')
    assert.equal(reduce('[Login](https://bookstack.example.test:8443/login)'), 'Login')
    assert.equal(reduce('[Runs](http://BOOKSTACK.example.test./books/testlane/page/test-runs)'), '[Runs](help-page:test-runs)')
    assert.equal(reduce('[Watch](http://bookstack.example.test./attachments/42)'), '[Watch](help-asset:01JC0000000000000000000VID)')
    assert.equal(
      reduce('![A run](HTTP://BookStack.example.test./uploads/images/gallery/2026-11/run.png)'),
      '![A run](help-asset:01JC0000000000000000000IMG)',
    )
    assert.equal(reduce('[Other](https://bookstack.example.test.evil.org/x)'), '[Other](https://bookstack.example.test.evil.org/x)')
  })

  it('turns a copied attachment link into help-asset:', () => {
    assert.equal(reduce(`[Watch](${ORIGIN}/attachments/42)`), '[Watch](help-asset:01JC0000000000000000000VID)')
  })

  it('keeps http(s) and mailto links elsewhere; drops javascript:, data: and fragments', () => {
    assert.equal(reduce('[Docs](https://docs.example.org/a?b=1)'), '[Docs](https://docs.example.org/a?b=1)')
    assert.equal(reduce('[Mail](mailto:qa@example.org)'), '[Mail](mailto:qa@example.org)')
    assert.equal(reduce('[x](javascript:alert(1))'), 'x)')
    assert.equal(reduce('[x](JavaScript:alert)'), 'x')
    assert.equal(reduce('[x](data:text/html;base64,PHNjcmlwdD4=)'), 'x')
    assert.equal(reduce('[Jump](#bkmrk-top)'), 'Jump')
  })
})

describe('reduceMarkdown: structure', () => {
  it('keeps headings, lists, emphasis and tables', () => {
    const md = [
      '# Title',
      '',
      '## Steps',
      '1. Open **Test Runs**',
      '2. Press *P*',
      '- bullet',
      '',
      '| Key | Does |',
      '| --- | --- |',
      '| P | Pass |',
    ].join('\n')
    assert.equal(reduce(md), md)
  })

  it('turns a WYSIWYG HTML table into a pipe table', () => {
    const html =
      '<table id="t"><thead><tr><th>Key</th><th>Result</th></tr></thead><tbody>' +
      '<tr><td><code>P</code></td><td>Passed | ok</td></tr><tr><td>**B**</td><td>Blocked<br>later<script>x()</script></td></tr></tbody></table>'
    assert.equal(reduce(`Keys:\n${html}\nAfter`), 'Keys:\n\n| Key | Result |\n| --- | --- |\n| `P` | Passed \\| ok |\n| **B** | Blocked<br>later |\n\nAfter')
  })

  it('drops blockquote marks and horizontal rules, keeping the text', () => {
    assert.equal(reduce('> Note this\n\n---\n\nNext'), 'Note this\n\nNext')
  })

  it('decodes entities once', () => {
    assert.equal(decodeEntities('AT&amp;T &amp;lt; &#x41;&#66;'), 'AT&T &lt; AB')
  })
})

describe('helpers', () => {
  it('normaliseImagePath drops scaled and thumbnail segments', () => {
    assert.equal(normaliseImagePath('/uploads/images/gallery/2026-11/thumbs-150-150/A.png'), '/uploads/images/gallery/2026-11/a.png')
  })

  it('plainTextOf gives searchable text without marks or targets', () => {
    assert.equal(plainTextOf('## Run\nPress **P** [here](help-page:x) ![i](help-asset:y)'), 'Run Press P here')
  })
})
