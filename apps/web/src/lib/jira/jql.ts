/**
 * JQL value quoting and Jira project key validation (N-BUG-36: a projectKey with a quote in it could close the JQL
 * string and add clauses). Every value Testlane puts into JQL goes through `jqlString`.
 */

/** Jira's default project key rule: a letter, then letters, digits or underscores; 50 characters at most. */
const JIRA_PROJECT_KEY_RE = /^[A-Z][A-Z0-9_]{1,49}$/

/** Shown when a route or `searchJiraIssues` refuses a key (N-BUG-36). */
export const JIRA_PROJECT_KEY_ERROR =
  'projectKey must be a Jira project key (letters, digits and underscores, starting with a letter).'

/**
 * A double-quoted JQL string literal that can't be closed early (N-BUG-36): backslash and `"` are escaped, and
 * control characters (U+0000 to U+001F, U+007F) become a space.
 */
export function jqlString(value: string): string {
  const escaped = value
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
  return `"${escaped}"`
}

/**
 * The trimmed, upper-cased Jira project key, or `null` when the value isn't one (N-BUG-36). Lower case is accepted:
 * JQL matches project keys case-insensitively.
 */
export function parseJiraProjectKey(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null
  const key = raw.trim().toUpperCase()
  return JIRA_PROJECT_KEY_RE.test(key) ? key : null
}
