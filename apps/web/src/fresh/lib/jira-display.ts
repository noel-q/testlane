/**
 * WI-154: how a Jira-linked requirement or defect looks, from Jira's status category and issue type level first and
 * its English names second. Pure: no React. Rows with no category or level yet (Testiny imports, rows not loaded since
 * the columns came) fall back to the name rules each screen had, so they look as before.
 */

export type JiraDisplayScreen = 'requirements' | 'defects'

/** Jira's status category keys, in the order chips list them: To do, In progress, Done. */
const CATEGORY_ORDER = ['new', 'indeterminate', 'done'] as const

const CATEGORY_PILL: Record<JiraDisplayScreen, Record<(typeof CATEGORY_ORDER)[number], string>> = {
  // Today's colours for the English names in each category, so English rows keep their colour.
  requirements: { new: 'pill p-notrun', indeterminate: 'pill p-block', done: 'pill p-pass' },
  // An open defect is red.
  defects: { new: 'pill p-fail', indeterminate: 'pill p-block', done: 'pill p-pass' },
}

function isCategory(value: string | null | undefined): value is (typeof CATEGORY_ORDER)[number] {
  return value === 'new' || value === 'indeterminate' || value === 'done'
}

/** The name rules each screen used before WI-154, unchanged: the fallback for a missing or unknown category. */
function pillFromName(screen: JiraDisplayScreen, name: string | null | undefined): string {
  const s = (name ?? '').toLowerCase()
  if (screen === 'requirements') {
    if (/(done|closed|resolved|fixed|complete|approved|implemented)/.test(s)) return 'pill p-pass'
    if (/(progress|review|dev)/.test(s)) return 'pill p-block'
    if (/(open|to do|todo|new|reopened|backlog|draft)/.test(s)) return 'pill p-notrun'
    return 'pill p-act'
  }
  if (/(done|closed|resolved|fixed|complete|approved)/.test(s)) return 'pill p-pass'
  if (/(progress|review|dev)/.test(s)) return 'pill p-block'
  if (/(open|to do|todo|new|reopened|backlog)/.test(s)) return 'pill p-fail'
  return 'pill p-notrun'
}

/** The status pill's class: by Jira's status category, else by the status name as before. */
export function jiraStatusPillClass(
  screen: JiraDisplayScreen,
  category: string | null | undefined,
  name: string | null | undefined,
): string {
  return isCategory(category) ? CATEGORY_PILL[screen][category] : pillFromName(screen, name)
}

export interface JiraTypeIconMeta {
  icon: string
  color: string
  label: string
}

const SUB_TASK: Omit<JiraTypeIconMeta, 'label'> = { icon: 'ti-sitemap', color: '#4C9AFF' }
const EPIC: Omit<JiraTypeIconMeta, 'label'> = { icon: 'ti-bolt', color: '#904EE2' }

/** The type icon: by hierarchy level (−1 sub-task, 1+ epic), then by name as before, else a generic file. */
export function jiraTypeIconMeta(name: string | null | undefined, level?: number | null): JiraTypeIconMeta {
  const label = (name ?? 'Issue').trim() || 'Issue'
  if (typeof level === 'number' && level < 0) return { ...SUB_TASK, label }
  if (typeof level === 'number' && level >= 1) return { ...EPIC, label }
  const key = label.toLowerCase()
  if (key.includes('bug') || key.includes('defect')) return { icon: 'ti-bug', color: '#E53935', label }
  if (key.includes('epic')) return { ...EPIC, label }
  if (key.includes('story')) return { icon: 'ti-bookmark', color: '#63BA3C', label }
  if (key.includes('sub-task') || key.includes('subtask')) return { ...SUB_TASK, label }
  if (key.includes('task')) return { icon: 'ti-square-check', color: '#4C9AFF', label }
  if (key.includes('requirement')) return { icon: 'ti-clipboard-check', color: '#4C9AFF', label }
  if (key.includes('improvement') || key.includes('change')) return { icon: 'ti-trending-up', color: '#0052CC', label }
  return { icon: 'ti-file', color: '#6B778C', label }
}

/**
 * The status filter chips (WI-154 D1, the default): one per status name, as the filter matches by name, ordered To do,
 * In progress, Done, then names with no known category, and by name within each.
 */
export function orderStatusChips(
  rows: Array<{ status: string | null | undefined; category?: string | null }>,
): Array<{ status: string; category: string | null }> {
  const byName = new Map<string, string | null>()
  for (const row of rows) {
    if (!row.status) continue
    const known = isCategory(row.category) ? row.category : null
    if (!byName.has(row.status) || (byName.get(row.status) === null && known)) byName.set(row.status, known)
  }
  const rank = (category: string | null) => {
    const i = category ? CATEGORY_ORDER.indexOf(category as (typeof CATEGORY_ORDER)[number]) : -1
    return i === -1 ? CATEGORY_ORDER.length : i
  }
  return [...byName.entries()]
    .map(([status, category]) => ({ status, category }))
    .sort((a, b) => rank(a.category) - rank(b.category) || a.status.localeCompare(b.status))
}
