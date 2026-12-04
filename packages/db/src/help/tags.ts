/**
 * Which BookStack pages become Help, and where they open (N-WI-12). Pure, so the rules are unit-tested.
 *
 * - `testlane-help` with value `guide`, `steps` or `video`: the page syncs. Without it the page stays out of Testlane
 *   (the Testlane book also holds Architecture, Operations and Security chapters customers must not see). Another value
 *   keeps the page out with a warning.
 * - `testlane-screen` (any number): a `ModuleSlug` the page is the guide for. Unknown values are kept, with a warning.
 */

import type { HelpPageKind } from '../../schema'

export const HELP_TAG = 'testlane-help'
export const SCREEN_TAG = 'testlane-screen'
export const HELP_KINDS: readonly HelpPageKind[] = ['guide', 'steps', 'video']

/**
 * The keys of `MODULE_SLUGS` in apps/web/src/fresh/lib/project-routes.ts (the web test `help-screens.test.ts`
 * keeps the two lists equal).
 */
export const HELP_SCREEN_SLUGS: readonly string[] = [
  'dashboard',
  'mywork',
  'cases',
  'testruns',
  'plans',
  'milestones',
  'requirements',
  'audit',
  'defects',
  'settings',
  'reports',
  'integrations',
  'help',
]

export interface BookStackTag {
  name: string
  value: string
}

export interface HelpTagResult {
  kind: HelpPageKind
  screens: string[]
  warnings: string[]
}

const norm = (s: string | null | undefined) => (s ?? '').trim().toLowerCase()

/** The page's Help kind and screens, or null when it doesn't sync (with any warning in `warnings`). */
export function readHelpTags(
  pageLabel: string,
  tags: readonly BookStackTag[],
  warnings: string[] = [],
): HelpTagResult | null {
  const helpValues = tags.filter((t) => norm(t.name) === HELP_TAG).map((t) => norm(t.value))
  if (helpValues.length === 0) return null
  const kind = helpValues.find((v): v is HelpPageKind => (HELP_KINDS as readonly string[]).includes(v))
  if (!kind) {
    warnings.push(`${pageLabel}: testlane-help value "${helpValues[0]}" is not guide, steps or video; page skipped`)
    return null
  }
  const screens: string[] = []
  const own: string[] = []
  for (const tag of tags) {
    if (norm(tag.name) !== SCREEN_TAG) continue
    const value = norm(tag.value)
    if (!value || screens.includes(value)) continue
    screens.push(value)
    if (!HELP_SCREEN_SLUGS.includes(value)) {
      const message = `${pageLabel}: testlane-screen value "${value}" is not a Testlane screen`
      own.push(message)
      warnings.push(message)
    }
  }
  return { kind, screens, warnings: own }
}

export interface StoredHelpPageRef {
  bookstackPageId: number
  bookstackUpdatedAt: Date
}

export interface ListedPage {
  id: number
  updatedAt: Date
  /** Null when its tags could not be read this time (the stored copy is then kept). */
  tags: readonly BookStackTag[] | null
}

export interface HelpSyncPlan {
  /** Tagged pages not stored yet, or changed since the stored copy. */
  fetch: Array<{ id: number; isNew: boolean; tags: HelpTagResult }>
  /** Tagged pages whose stored copy is current; their tags still refresh. */
  unchanged: Array<{ id: number; tags: HelpTagResult }>
  /** Stored pages that lost the tag or left the book. */
  remove: number[]
}

/**
 * What a sync does, from the book's pages and Testlane's copy. A page whose tags couldn't be read is neither fetched
 * nor removed: one failed read never deletes Help.
 */
export function planHelpSync(
  listed: readonly ListedPage[],
  stored: readonly StoredHelpPageRef[],
  warnings: string[] = [],
): HelpSyncPlan {
  const storedById = new Map(stored.map((s) => [s.bookstackPageId, s]))
  const plan: HelpSyncPlan = { fetch: [], unchanged: [], remove: [] }
  const keep = new Set<number>()
  for (const page of listed) {
    if (page.tags === null) {
      keep.add(page.id)
      continue
    }
    const tags = readHelpTags(`BookStack page ${page.id}`, page.tags, warnings)
    if (!tags) continue
    keep.add(page.id)
    const current = storedById.get(page.id)
    if (current && current.bookstackUpdatedAt.getTime() === page.updatedAt.getTime()) {
      plan.unchanged.push({ id: page.id, tags })
    } else {
      plan.fetch.push({ id: page.id, isNew: !current, tags })
    }
  }
  for (const s of stored) if (!keep.has(s.bookstackPageId)) plan.remove.push(s.bookstackPageId)
  return plan
}
