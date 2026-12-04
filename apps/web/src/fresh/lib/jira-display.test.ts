/**
 * WI-154: status pills, type icons and chip order from Jira's status category and type level.
 * Run: pnpm --filter @testlane/web test:jira-display
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { jiraStatusPillClass, jiraTypeIconMeta, orderStatusChips } from './jira-display'

describe('jiraStatusPillClass', () => {
  it('colours by category on Requirements', () => {
    assert.equal(jiraStatusPillClass('requirements', 'new', '待办'), 'pill p-notrun')
    assert.equal(jiraStatusPillClass('requirements', 'indeterminate', '正在进行'), 'pill p-block')
    assert.equal(jiraStatusPillClass('requirements', 'done', '完成'), 'pill p-pass')
  })

  it('colours by category on Defects, an open defect red', () => {
    assert.equal(jiraStatusPillClass('defects', 'new', '待办'), 'pill p-fail')
    assert.equal(jiraStatusPillClass('defects', 'indeterminate', '正在进行'), 'pill p-block')
    assert.equal(jiraStatusPillClass('defects', 'done', '完成'), 'pill p-pass')
  })

  it('a missing or unknown category falls back to each screen\'s name rules', () => {
    for (const category of [null, undefined, 'undefined', 'weird']) {
      assert.equal(jiraStatusPillClass('requirements', category, 'In Progress'), 'pill p-block')
      assert.equal(jiraStatusPillClass('requirements', category, 'Open'), 'pill p-notrun')
      assert.equal(jiraStatusPillClass('requirements', category, '正在进行'), 'pill p-act')
      assert.equal(jiraStatusPillClass('defects', category, 'Open'), 'pill p-fail')
      assert.equal(jiraStatusPillClass('defects', category, '正在进行'), 'pill p-notrun')
      assert.equal(jiraStatusPillClass('defects', category, 'Done'), 'pill p-pass')
    }
  })

  it('English rows keep their colours when the category arrives', () => {
    assert.equal(jiraStatusPillClass('requirements', 'new', 'Open'), jiraStatusPillClass('requirements', null, 'Open'))
    assert.equal(jiraStatusPillClass('requirements', 'indeterminate', 'In Progress'), jiraStatusPillClass('requirements', null, 'In Progress'))
    assert.equal(jiraStatusPillClass('requirements', 'done', 'Done'), jiraStatusPillClass('requirements', null, 'Done'))
    assert.equal(jiraStatusPillClass('defects', 'new', 'Open'), jiraStatusPillClass('defects', null, 'Open'))
    assert.equal(jiraStatusPillClass('defects', 'done', 'Done'), jiraStatusPillClass('defects', null, 'Done'))
  })
})

describe('jiraTypeIconMeta', () => {
  it('goes by level first', () => {
    for (const name of ['Bug', '任务', 'Feature']) {
      assert.equal(jiraTypeIconMeta(name, -1).icon, 'ti-sitemap')
      assert.equal(jiraTypeIconMeta(name, 1).icon, 'ti-bolt')
      assert.equal(jiraTypeIconMeta(name, 2).icon, 'ti-bolt')
    }
  })

  it('level 0 or none goes by name, else the generic file', () => {
    for (const level of [0, null, undefined]) {
      assert.equal(jiraTypeIconMeta('Bug', level).icon, 'ti-bug')
      assert.equal(jiraTypeIconMeta('任务', level).icon, 'ti-file')
      assert.equal(jiraTypeIconMeta('Feature', level).icon, 'ti-file')
      assert.equal(jiraTypeIconMeta('Epic', level).icon, 'ti-bolt')
    }
  })

  it('keeps the type name as the label', () => {
    assert.equal(jiraTypeIconMeta('子任务', -1).label, '子任务')
    assert.equal(jiraTypeIconMeta('', 0).label, 'Issue')
  })
})

describe('orderStatusChips', () => {
  it('orders To do, In progress, Done, then the rest, by name within each', () => {
    const chips = orderStatusChips([
      { status: 'Done', category: 'done' },
      { status: 'Backlog', category: null },
      { status: '正在进行', category: 'indeterminate' },
      { status: 'Open', category: 'new' },
      { status: 'In Progress', category: 'indeterminate' },
      { status: 'Approved', category: 'done' },
      { status: 'To Do', category: 'new' },
      { status: '待办' },
      { status: 'Done', category: 'done' },
      { status: null },
    ])
    assert.deepEqual(chips.map((c) => c.status), ['Open', 'To Do', 'In Progress', '正在进行', 'Approved', 'Done', 'Backlog', '待办'])
  })

  it('a name seen without a category and then with one takes the category', () => {
    const chips = orderStatusChips([{ status: 'Open', category: null }, { status: 'Done', category: 'done' }, { status: 'Open', category: 'new' }])
    assert.deepEqual(chips, [{ status: 'Open', category: 'new' }, { status: 'Done', category: 'done' }])
  })

  it('with no categories at all, plain name order', () => {
    assert.deepEqual(orderStatusChips([{ status: 'b' }, { status: 'a' }]).map((c) => c.status), ['a', 'b'])
  })
})
