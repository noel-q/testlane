/** Canonical demo team — single source of truth for assignee / person names in the UI. */
export const TEAM_USERS = [
  'Noel Quadri',
  'Riley Chen',
  'Devon Reyes',
  'Elena Voss',
  'Owen Marsh',
  'Sam Okafor',
  'Hana Lindqvist',
  'Tom Bright',
] as const

export type TeamUser = (typeof TEAM_USERS)[number]

const TEAM_USER_SET = new Set<string>(TEAM_USERS)

/** Maps legacy placeholder names (full or abbreviated) to a team user. */
const LEGACY_ASSIGNEE_MAP: Record<string, TeamUser> = {
  You: 'Riley Chen',
  'Noel Q.': 'Noel Quadri',
  'Noel Quinn': 'Noel Quadri',
  'Aisha Rahman': 'Hana Lindqvist',
  'Aisha R.': 'Hana Lindqvist',
  'Marcus Webb': 'Devon Reyes',
  'Marcus W.': 'Devon Reyes',
  'Priya Nair': 'Elena Voss',
  'Priya N.': 'Elena Voss',
  "James O'Sullivan": 'Owen Marsh',
  'James O.': 'Owen Marsh',
  'Fatima Al-Amin': 'Tom Bright',
  'Fatima A.': 'Tom Bright',
  'Alex Viewer': 'Sam Okafor',
  'Hana L.': 'Hana Lindqvist',
  'Devon R.': 'Devon Reyes',
  'Elena V.': 'Elena Voss',
  'Owen M.': 'Owen Marsh',
  'Tom B.': 'Tom Bright',
  'Riley C.': 'Riley Chen',
  'Sam O.': 'Sam Okafor',
}

export function isTeamUserName(name: string): boolean {
  return TEAM_USER_SET.has(name)
}

/** Normalize a stored/display assignee string to one of the 8 team names. */
export function normalizeAssigneeName(name: string | undefined | null): TeamUser | undefined {
  if (!name || name === '—' || name === 'Unassigned') return undefined
  const trimmed = name.trim()
  if (isTeamUserName(trimmed)) return trimmed as TeamUser
  return LEGACY_ASSIGNEE_MAP[trimmed]
}

export function displayAssigneeName(name: string | undefined | null): string {
  if (!name || name === '—' || name === 'Unassigned') return '—'
  return normalizeAssigneeName(name) ?? name.trim()
}
