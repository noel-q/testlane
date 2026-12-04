/**
 * WI-109 (task-04): project links carry the org for Super Admins as `?org=<org slug>`. Project
 * keys are unique only within an org, so the parameter says which org's `DP` a link means.
 * Nobody else's address changes; for them a link naming another org is a project not found.
 */

export const ORG_PARAM = 'org'

export type OrgLinkAction =
  /** Open as today: no `?org=`, or it names the org the user is in. */
  | 'open'
  /** A Super Admin opened another active org's link: ask first (WI-194); Switch loads the same URL there. */
  | 'switch'
  /** A Super Admin opened a link to an org that doesn't exist or is inactive: say so, stay. */
  | 'unknown-org'
  /** Anyone else opened another org's link: the existing project-not-found path. */
  | 'not-found'

export function decideOrgLink(input: {
  isSuperAdmin: boolean
  currentSlug: string
  paramSlug: string | null
  /** Active orgs' slugs (Super Admins only; null for anyone else). */
  knownActiveSlugs: readonly string[] | null
}): OrgLinkAction {
  const { isSuperAdmin, currentSlug, paramSlug, knownActiveSlugs } = input
  if (paramSlug === null || paramSlug === currentSlug) return 'open'
  if (!isSuperAdmin) return 'not-found'
  return knownActiveSlugs?.includes(paramSlug) ? 'switch' : 'unknown-org'
}

/** The query string with `org` set (or removed when `slug` is null), every other parameter kept. */
export function withOrgParam(search: string, slug: string | null): string {
  const params = new URLSearchParams(search)
  if (slug === null) params.delete(ORG_PARAM)
  else params.set(ORG_PARAM, slug)
  const next = params.toString()
  return next ? `?${next}` : ''
}
