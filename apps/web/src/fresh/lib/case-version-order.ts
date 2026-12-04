/**
 * BUG-399: the case History and Activity tabs list a case's versions newest first, as History's caption says. The
 * sources keep different orders: the API sends newest first (`listCaseVersions`, by `version_no` descending), while the
 * demo data and a local-only edit append the new version at the end. So sort by when each edit was made, newest
 * first, with the server's version number breaking a tie; an unreadable time sorts last.
 */

interface OrderedVersion {
  editedAt: string
  versionNo?: number
}

export function caseVersionsNewestFirst<V extends OrderedVersion>(versions: readonly V[]): V[] {
  const time = (v: OrderedVersion) => {
    const ms = Date.parse(v.editedAt)
    return Number.isFinite(ms) ? ms : -Infinity
  }
  return [...versions].sort((a, b) => {
    const byTime = time(b) - time(a)
    if (byTime !== 0 && !Number.isNaN(byTime)) return byTime
    return (b.versionNo ?? 0) - (a.versionNo ?? 0)
  })
}
