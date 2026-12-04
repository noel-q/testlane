/**
 * N-BUG-77: the snowfall code (↑↑↓↓←→←→ B A) is switched off on Test Runs pages, where the arrows move between
 * cases and B saves Blocked on the open case before the code is complete.
 */

/** True for `/<projectKey>/testruns` and any page below it; false for every other page. */
export function isTestRunsPath(pathname: string | null | undefined): boolean {
  if (!pathname) return false
  const parts = pathname.split('/').filter(Boolean)
  return parts.length >= 2 && parts[1] === 'testruns'
}
