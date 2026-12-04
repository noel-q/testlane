/**
 * WI-186 task-02: Testiny case comments as `importCaseCommentsBulk` items. Shapes from Testiny's CLI names (no real
 * sample yet). Run from packages/db: pnpm test:testiny
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { isAttachmentComment, isRunComment, isTextlessAttachmentComment, testinyCommentCaseIds, testinyCommentToImportItem } from './comments'

const users = new Map([
  [11, { name: 'QA Lead', email: 'qa.lead@example.com', testlaneUserId: 'TESTLANEUSER11' }],
  [12, { name: 'Tester One', email: 'tester.one@example.com', testlaneUserId: null }],
])
const slate = (text: string) => JSON.stringify({ t: 'slate', v: 1, c: [{ t: 'p', children: [{ text, bold: true }] }] })

describe('Testiny case comments (WI-186, task-02)', () => {
  it('a matched author writes the comment, with the original date and Markdown text', () => {
    const out = testinyCommentToImportItem({ id: 70, text: slate('Looks good'), created_by: 11, created_at: '2026-04-01T08:30:00Z' }, { caseId: 'CASE1', users, richText: 'full' })
    assert.deepEqual(out.item, {
      caseId: 'CASE1',
      body: '**Looks good**',
      externalSource: 'testiny',
      externalId: '70',
      authorId: 'TESTLANEUSER11',
      createdAt: '2026-04-01T08:30:00.000Z',
    })
  })

  it('an unmatched author: the importer writes it, prefixed with the Testiny name', () => {
    const out = testinyCommentToImportItem({ id: 71, comment_text: 'Needs a retest', created_by: 12 }, { caseId: 'CASE1', users, richText: 'full' })
    assert.equal(out.item?.authorId, undefined)
    assert.equal(out.item?.body, 'Tester One: Needs a retest')
    const unknown = testinyCommentToImportItem({ id: 72, content: 'x', created_by: 999 }, { caseId: 'CASE1', users, richText: 'full' })
    assert.equal(unknown.item?.body, 'Testiny user 999: x')
    const named = testinyCommentToImportItem({ id: 73, body: 'y', created_by: 998, $created_by_name: 'Old Staff' }, { caseId: 'CASE1', users, richText: 'full' })
    assert.equal(named.item?.body, 'Old Staff: y')
  })

  it('an image stays [image: name]; an empty or id-less comment is refused', () => {
    const doc = JSON.stringify({ t: 'slate', v: 1, c: [{ t: 'p', children: [{ text: 'See ' }] }, { t: 'img', fileName: 'shot.png', children: [{ text: '' }] }] })
    assert.match(testinyCommentToImportItem({ id: 74, text: doc, created_by: 11 }, { caseId: 'C', users, richText: 'full' }).item?.body ?? '', /\[image: shot\.png\]/)
    assert.equal(testinyCommentToImportItem({ id: 75, text: '  ', created_by: 11 }, { caseId: 'C', users, richText: 'full' }).item, null)
    assert.equal(testinyCommentToImportItem({ text: 'x' }, { caseId: 'C', users, richText: 'full' }).item, null)
  })

  it('reads the case from the mapping (one or several) or the comment, and spots run comments', () => {
    assert.deepEqual(testinyCommentCaseIds({ id: 1, comment_testcase_values: { comment_id: 1, testcase_id: 5 } }), [5])
    assert.deepEqual(testinyCommentCaseIds({ id: 1, testcase_comment_values: [{ testcase_id: 5 }, { testcase_id: 6 }] }), [5, 6])
    assert.deepEqual(testinyCommentCaseIds({ id: 1, testcase_id: 7 }), [7])
    assert.deepEqual(testinyCommentCaseIds({ id: 1 }), [])
    assert.equal(isRunComment({ id: 1, testrun_id: 3 }), true)
    assert.equal(isRunComment({ id: 1, testrun_id: null, testcase_id: 7 }), false)
  })
})

describe('Testiny attachment comments (WI-185; BUG-464)', () => {
  // Riley's sample 1 (Testiny v1.31): an attachment is a comment of type ATTACHMENT with empty text.
  const attachment = {
    id: 2540085,
    type: 'ATTACHMENT',
    target: 'TC',
    text: '',
    attachment: [{ id: 1666282, blobId: 'a87bbcb1ea4dcdf12c38b1e329fd69c7', title: '', filename: 'F1.png', mimeType: 'image/png', size: 1658335 }],
    comment_testcase_values: { comment_id: 2540085, testcase_id: 480890 },
  }
  it('an ATTACHMENT comment with no text is files alone; one with text, or a text comment, is not', () => {
    assert.equal(isAttachmentComment(attachment), true)
    assert.equal(isTextlessAttachmentComment(attachment), true)
    assert.equal(isTextlessAttachmentComment({ ...attachment, text: slate('') }), true, 'an empty document')
    assert.equal(isTextlessAttachmentComment({ ...attachment, text: slate('See the screenshot') }), false)
    assert.equal(isTextlessAttachmentComment({ id: 1, type: 'COMMENT', text: '' }), false)
    assert.equal(isAttachmentComment({ id: 1, text: 'plain' }), false)
    assert.deepEqual(testinyCommentCaseIds(attachment), [480890])
  })
  it('an ATTACHMENT comment with text imports its text as a comment', () => {
    const conversion = testinyCommentToImportItem({ ...attachment, text: 'See the screenshot', created_by: 11 }, { caseId: 'CASE1', users, richText: 'full' })
    assert.equal(conversion.item?.body, 'See the screenshot')
  })
})
