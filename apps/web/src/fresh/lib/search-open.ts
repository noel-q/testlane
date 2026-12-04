/**
 * BUG-421: when Cmd+K may open the search, and when a search result is the page already open.
 * Kept free of React so the rules are unit-tested (`search-open.test.ts`).
 */

/** Cmd+K opens the search only while no modal dialog is open (every `useDialog` dialog, the search included, sets `aria-modal`). */
export function shouldOpenSearch(doc: Pick<Document, 'querySelector'>): boolean {
  return doc.querySelector('[aria-modal="true"]') === null
}

function normalisePath(value: string): string {
  const pathOnly = value.split(/[?#]/)[0] ?? ''
  const trimmed = pathOnly.length > 1 ? pathOnly.replace(/\/+$/, '') : pathOnly
  return trimmed.toLowerCase()
}

/** A result's href is the current path: ignoring a trailing slash, the query and letter case. */
export function isSamePath(href: string, pathname: string): boolean {
  return normalisePath(href) === normalisePath(pathname)
}
