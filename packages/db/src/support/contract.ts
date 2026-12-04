/**
 * N-WI-22 (support tickets in Testlane, without the AI): the contract.
 *
 * States, transitions, priorities, SLA targets, error codes, the API shapes and
 * the server-side scrub of the reporter's context. Pure: no database, no Node-only
 * imports, so apps/web can import it on the client as well as the server.
 *
 * Branches `support-tickets-report` and `support-tickets-desk` build against the
 * shapes here (internal notes, "API contract"):
 * change nothing in them without the hub's yes.
 */

// ---------------------------------------------------------------------------
// Enumerations (schema.ts builds its MySQL enums from these)
// ---------------------------------------------------------------------------

export const TICKET_STATES = ['new', 'open', 'waiting', 'resolved', 'closed', 'cancelled'] as const
export type TicketState = (typeof TICKET_STATES)[number]

export const WAITING_REASONS = ['reporter', 'internal', 'jira', 'release', 'rca_capa'] as const
export type WaitingReason = (typeof WAITING_REASONS)[number]

export const TICKET_KINDS = ['problem', 'question', 'request', 'feedback'] as const
export type TicketKind = (typeof TICKET_KINDS)[number]

export const URGENCIES = ['blocks', 'slows', 'minor'] as const
export type Urgency = (typeof URGENCIES)[number]

export const IMPACTS = ['org', 'team', 'one_user'] as const
export type Impact = (typeof IMPACTS)[number]

export const PRIORITIES = ['P1', 'P2', 'P3', 'P4', 'P5'] as const
export type Priority = (typeof PRIORITIES)[number]

export const SUPPORT_TIERS = ['sda', 'se'] as const
export type SupportTier = (typeof SUPPORT_TIERS)[number]

export const TICKET_EVENT_KINDS = [
  'created',
  'reply',
  'note',
  'state_changed',
  'field_changed',
  'assigned',
  'link_added',
  'link_removed',
  'rca_draft',
  'rca',
  'auto_closed',
  'reopened',
] as const
export type TicketEventKind = (typeof TICKET_EVENT_KINDS)[number]

export const TICKET_LINK_KINDS = ['testlane', 'jira', 'ticket'] as const
export type TicketLinkKind = (typeof TICKET_LINK_KINDS)[number]

export const TICKET_LINK_TARGET_TYPES = [
  'project',
  'test_run',
  'test_case',
  'test_plan',
  'defect',
  'requirement',
  'jira_issue',
  'ticket',
] as const
export type TicketLinkTargetType = (typeof TICKET_LINK_TARGET_TYPES)[number]

export const TICKET_LINK_RELATIONS = ['related', 'duplicate_of', 'follow_up_of'] as const
export type TicketLinkRelation = (typeof TICKET_LINK_RELATIONS)[number]

/** A `support_pauses.reason`: a pausing waiting reason, or the Resolved interval (a reopen ends it). */
export const SUPPORT_PAUSE_REASONS = ['reporter', 'jira', 'release', 'resolved'] as const
export type SupportPauseReason = (typeof SUPPORT_PAUSE_REASONS)[number]

/** Waiting reasons that pause the resolution clock. `internal` and `rca_capa` keep it running. */
export const PAUSING_REASONS = ['reporter', 'jira', 'release'] as const satisfies readonly WaitingReason[]

export function isPausingReason(reason: WaitingReason | null | undefined): boolean {
  return reason != null && (PAUSING_REASONS as readonly string[]).includes(reason)
}

// ---------------------------------------------------------------------------
// API shapes
// ---------------------------------------------------------------------------

export type SlaClock = {
  /** Null for a clock with no target (P5 resolution). */
  dueAt: string | null
  state: 'running' | 'paused' | 'met' | 'breached' | 'none'
  /** Floor of elapsed ÷ target business minutes × 100; null when state is 'none'. */
  percentUsed: number | null
  metAt: string | null
}

export type TicketListItem = {
  id: string
  /** `SUP-12` */
  ref: string
  summary: string
  kind: TicketKind
  urgency: Urgency
  impact: Impact
  priority: Priority
  state: TicketState
  waitingReason: WaitingReason | null
  tier: SupportTier
  category: SupportCategory | null
  subcategory: SupportSubcategory | null
  tags: string[]
  orgId: string | null
  orgName: string | null
  reporter: { userId: string | null; name: string; email: string }
  assignee: { userId: string; name: string } | null
  /** Who spoke last in public. */
  lastPublicBy: 'reporter' | 'staff' | null
  lastPublicAt: string | null
  /** Staff replied after the reporter last opened it. */
  unreadForReporter: boolean
  sla: { firstResponse: SlaClock; resolution: SlaClock }
  createdAt: string
  updatedAt: string
  resolvedAt: string | null
  closedAt: string | null
}

export type TicketEvent = {
  id: string
  kind: TicketEventKind
  visibility: 'public' | 'internal'
  actor: { kind: 'reporter' | 'staff' | 'system'; userId: string | null; name: string }
  body: string | null
  field: string | null
  oldValue: unknown
  newValue: unknown
  createdAt: string
}

export type TicketLink = {
  id: string
  kind: TicketLinkKind
  targetType: TicketLinkTargetType
  targetId: string | null
  /** `DP`, `TR-12`, `TESTLANE-123`, `SUP-4` */
  targetKey: string
  projectId: string | null
  relation: TicketLinkRelation
  createdAt: string
}

export type SupportContextV1 = {
  v: 1
  capturedAt: string
  /** `path` never has '?' or '#'. */
  route: { path: string; module: string | null }
  records: { projectKey?: string; projectId?: string; runKey?: string; caseKey?: string; planKey?: string }
  /** NEXT_PUBLIC_APP_BUILD_VERSION */
  build: string | null
  /** 'Chrome 131 on macOS' */
  browser: string | null
  /** '1440x900' */
  viewport: string | null
  /** Role name. */
  role: string | null
  /** At most 10; message at most 300 characters. */
  errors: { at: string; message: string }[]
  /** At most 10. */
  failedCalls: {
    at: string
    method: string
    path: string
    status: number | 'timeout' | 'network'
    code: string | null
    requestId: string | null
  }[]
}

export type Ticket = TicketListItem & {
  description: string
  /** Reporter, org viewer and support all see it. */
  context: SupportContextV1 | null
  /** Where it was reported from; grants no access. */
  projectId: string | null
  reopenedCount: number
  priorityOverridden: boolean
  /** Oldest first, filtered by the viewer's visibility. */
  events: TicketEvent[]
  links: TicketLink[]
  allowed: {
    reply: boolean
    note: boolean
    confirm: boolean
    reopen: boolean
    cancel: boolean
    triage: boolean
    approveRca: boolean
  }
}

// ---------------------------------------------------------------------------
// Request bodies, list parameters and answers (the routes' Zod schemas and the client module use these)
// ---------------------------------------------------------------------------

/** `GET /api/support/tickets?scope=`: mine (default, reported by me), org (org Administrators), all (support). */
export const SUPPORT_SCOPES = ['mine', 'org', 'all'] as const
export type SupportScope = (typeof SUPPORT_SCOPES)[number]

/** `?queue=` (support only; implies `scope=all`). */
export const SUPPORT_QUEUES = ['new', 'mine', 'my_tier', 'waiting', 'breaching_soon', 'resolved'] as const
export type SupportQueue = (typeof SUPPORT_QUEUES)[number]

/** `counts` on a support user's list: tickets per queue. */
export type SupportQueueCounts = Record<SupportQueue, number>

/** `POST /api/support/tickets` */
export type CreateTicketBody = {
  summary: string
  description: string
  kind: TicketKind
  urgency: Urgency
  /** SupportContextV1; the server re-sanitises it. At most 16 KB of JSON. */
  context?: unknown
  projectId?: string | null
  /** A ref (`SUP-12`) or id of a ticket the reporter can see: adds a `follow_up_of` link. */
  followUpOf?: string | null
}

/** `GET /api/support/tickets` query. `state` is sent as a comma list. */
export type ListTicketsQuery = {
  scope?: SupportScope
  queue?: SupportQueue
  state?: TicketState[]
  q?: string
  cursor?: string | null
  /** Default 50, at most 100. */
  limit?: number
}

/** `GET /api/support/tickets` answer. */
export type TicketList = {
  tickets: TicketListItem[]
  nextCursor: string | null
  /** Support only. */
  counts?: SupportQueueCounts
}

/** `POST …/replies`: `visibility` is required for support and must be `public` or left out for the reporter. */
export type ReplyBody = { body: string; visibility?: 'public' | 'internal' }

/** `POST …/transition` */
export type TransitionBody = { to: TicketState; waitingReason?: WaitingReason | null; note?: string | null }

/** `POST …/reopen` (the body itself is optional). */
export type ReopenBody = { body?: string | null }

/** `PATCH /api/support/tickets/[ticketId]` (support triage). */
export type UpdateTicketBody = {
  impact?: Impact
  /** P1-P5 overrides the matrix; null goes back to it. */
  priority?: Priority | null
  category?: SupportCategory | null
  subcategory?: SupportSubcategory | null
  tier?: SupportTier
  tags?: string[]
}

/** `POST …/assign`: your own id picks it up; null unassigns. */
export type AssignBody = { assigneeUserId: string | null }

/** `POST …/links` */
export type AddTicketLinkBody = {
  kind: TicketLinkKind
  targetType: TicketLinkTargetType
  targetId?: string | null
  targetKey: string
  projectId?: string | null
  relation?: TicketLinkRelation
}

/** `POST …/rca` */
export type RcaBody = { body: string }

/** `GET /api/support/staff` answer: `{ staff }`. */
export type SupportStaffMember = { id: string; name: string; email: string; tier: SupportTier; lead: boolean }
export type SupportStaffList = { staff: SupportStaffMember[] }

/** `PATCH /api/admin/users/[userId]/support` (Super Admin) and its answer. */
/** Either field may be left out: it keeps its stored value (send only what the user changed). */
export type SetUserSupportBody = { tier?: SupportTier | null; lead?: boolean }
export type SetUserSupportResult = { userId: string; tier: SupportTier | null; lead: boolean }

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

export const SUPPORT_LIMITS = {
  summaryMax: 200,
  descriptionMax: 10_000,
  replyMax: 20_000,
  tagsMax: 10,
  tagLengthMax: 40,
  /** Bytes of the context's JSON (UTF-8). Over it: 400 SUPPORT_CONTEXT_TOO_LARGE. */
  contextMaxBytes: 16 * 1024,
  listLimitDefault: 50,
  listLimitMax: 100,
  /** Calendar days after Resolved before the ticket closes on its own. */
  autoCloseDays: 7,
} as const

// ---------------------------------------------------------------------------
// Priority: urgency × impact
// ---------------------------------------------------------------------------

export const PRIORITY_MATRIX: Record<Urgency, Record<Impact, Priority>> = {
  blocks: { org: 'P1', team: 'P2', one_user: 'P3' },
  slows: { org: 'P2', team: 'P3', one_user: 'P4' },
  minor: { org: 'P3', team: 'P4', one_user: 'P5' },
}

export function priorityFor(urgency: Urgency, impact: Impact): Priority {
  return PRIORITY_MATRIX[urgency][impact]
}

// ---------------------------------------------------------------------------
// SLA targets (business time; src/support/business-time.ts does the arithmetic)
// ---------------------------------------------------------------------------

/**
 * `{ hours }` counts business minutes; `{ days }` falls due at 17:30 London on the Nth business day;
 * `{ calendarHours }` counts every hour, 24/7, weekends included (P1; Noel, 2026-11-25); null = none.
 */
export type SlaTarget = { hours: number } | { days: number } | { calendarHours: number } | null

export const FIRST_RESPONSE_TARGET: Record<Priority, SlaTarget> = {
  P1: { calendarHours: 4 },
  P2: { hours: 8 },
  P3: { days: 1 },
  P4: { days: 1 },
  P5: { days: 1 },
}

export const RESOLUTION_TARGET: Record<Priority, SlaTarget> = {
  P1: { calendarHours: 24 },
  P2: { days: 3 },
  P3: { days: 7 },
  P4: { days: 15 },
  /** "As available": no due time, no chip colour. */
  P5: null,
}

/** Amber from this percentage used; red once the due time has passed. */
export const SLA_AMBER_PERCENT = 75

export type SlaTone = 'none' | 'ok' | 'amber' | 'red'

/** The chip colour for a clock: none (no target), red (breached), amber (≥ 75 % used), else ok. */
export function slaTone(clock: SlaClock): SlaTone {
  if (clock.state === 'none') return 'none'
  if (clock.state === 'breached') return 'red'
  if (clock.state === 'met') return 'ok'
  return (clock.percentUsed ?? 0) >= SLA_AMBER_PERCENT ? 'amber' : 'ok'
}

// ---------------------------------------------------------------------------
// Who counts as support
// ---------------------------------------------------------------------------

/** What `/api/me` and `/api/users` show as `support`, and what the service treats as support staff. */
export type SupportStanding = { tier: SupportTier; lead: boolean }

/**
 * A user's support standing. An inactive user has none. An active Super Admin (role level 0) always counts as
 * support, tier SE and lead, with or without `support_tier` (Noel, 2026-11-25). Everyone else needs the flag; a lead
 * marker without a tier counts for nothing.
 */
export function effectiveSupport(user: {
  isActive: boolean
  roleLevel: number
  supportTier: SupportTier | null
  supportLead: boolean
}): SupportStanding | null {
  if (!user.isActive) return null
  if (user.roleLevel === 0) return { tier: 'se', lead: true }
  if (!user.supportTier) return null
  return { tier: user.supportTier, lead: user.supportLead }
}

// ---------------------------------------------------------------------------
// Categories and subcategories (fixed lists; the ticket stores the key)
// ---------------------------------------------------------------------------

/** Testlane areas (Noel, 2026-11-25). Unknown keys are 400 VALIDATION_ERROR. */
export const SUPPORT_CATEGORIES = {
  account: { label: 'Sign-in and account', covers: 'Sign-in, password, profile, notifications' },
  projects: { label: 'Projects and dashboard', covers: 'Project switcher, project settings, dashboard' },
  test_cases: { label: 'Test cases', covers: 'Cases, folders, steps, custom fields, history, attachments' },
  test_plans: { label: 'Test plans', covers: 'Plans and their cases' },
  test_runs: { label: 'Test runs', covers: 'Runs, executing, results, sealing' },
  milestones: { label: 'Milestones', covers: 'Milestones and their runs' },
  requirements_defects: { label: 'Requirements and defects', covers: 'Requirements, defects, traceability' },
  integrations: { label: 'Integrations', covers: 'Jira, CI and automation results' },
  import_export: { label: 'Import and export', covers: 'Testiny import, CSV import and export, PDF' },
  reports: { label: 'Reports', covers: 'Reports, saved reports' },
  admin: { label: 'Administration', covers: 'Users, roles, organisation, email settings' },
  help: { label: 'Help', covers: 'The Help page and its content' },
  api: { label: 'API', covers: 'Public API and tokens' },
  other: { label: 'Other', covers: 'Anything else' },
} as const satisfies Record<string, { label: string; covers: string }>

export type SupportCategory = keyof typeof SUPPORT_CATEGORIES
export const SUPPORT_CATEGORY_KEYS = Object.keys(SUPPORT_CATEGORIES) as SupportCategory[]

/** What kind of thing it is; the same set under every category. */
export const SUPPORT_SUBCATEGORIES = {
  not_working: { label: "Something isn't working or shows an error" },
  how_to: { label: 'How do I…' },
  access: { label: 'Access and permissions' },
  data: { label: 'Data looks wrong or is missing' },
  performance: { label: 'Slow or not loading' },
  setup: { label: 'Set up or configure' },
  migration: { label: 'Import or move data in' },
  change_request: { label: 'Request a change or feature' },
} as const satisfies Record<string, { label: string }>

export type SupportSubcategory = keyof typeof SUPPORT_SUBCATEGORIES
export const SUPPORT_SUBCATEGORY_KEYS = Object.keys(SUPPORT_SUBCATEGORIES) as SupportSubcategory[]

export function isSupportCategory(v: unknown): v is SupportCategory {
  return typeof v === 'string' && Object.prototype.hasOwnProperty.call(SUPPORT_CATEGORIES, v)
}

export function isSupportSubcategory(v: unknown): v is SupportSubcategory {
  return typeof v === 'string' && Object.prototype.hasOwnProperty.call(SUPPORT_SUBCATEGORIES, v)
}

/** A screen's module slug (apps/web `MODULE_SLUGS` and the legacy unprefixed paths) → its category. */
const MODULE_CATEGORY: Record<string, SupportCategory> = {
  dashboard: 'projects',
  mywork: 'projects',
  'my-work': 'projects',
  settings: 'projects',
  testcases: 'test_cases',
  cases: 'test_cases',
  'test-cases': 'test_cases',
  testruns: 'test_runs',
  runs: 'test_runs',
  plans: 'test_plans',
  'test-plans': 'test_plans',
  milestones: 'milestones',
  requirements: 'requirements_defects',
  defects: 'requirements_defects',
  integrations: 'integrations',
  reports: 'reports',
  help: 'help',
  aistudio: 'help',
  'ai-studio': 'help',
}

/** First path segments outside a project. */
const TOP_LEVEL_CATEGORY: Record<string, SupportCategory> = {
  admin: 'admin',
  account: 'account',
  login: 'account',
  'forgot-password': 'account',
  'reset-password': 'account',
  'confirm-email': 'account',
  help: 'help',
  share: 'reports',
}

/**
 * The category a ticket starts with, from the reporter's screen (`context.route.path`): `/DP/testruns/…` →
 * `test_runs`, `/admin/…` → `admin`, `/help` → `help`, a project's own root → `projects`; no match → null.
 */
export function categoryFromRoute(path: string | null | undefined): SupportCategory | null {
  if (typeof path !== 'string') return null
  const cut = path.search(/[?#]/)
  const parts = (cut === -1 ? path : path.slice(0, cut)).split('/').filter(Boolean)
  if (parts.length === 0) return null
  const first = parts[0]!
  if (Object.prototype.hasOwnProperty.call(TOP_LEVEL_CATEGORY, first)) return TOP_LEVEL_CATEGORY[first]!
  if (Object.prototype.hasOwnProperty.call(MODULE_CATEGORY, first)) return MODULE_CATEGORY[first]!
  // `/:projectKey/<module>/…`
  if (parts.length === 1) return 'projects'
  const second = parts[1]!
  return Object.prototype.hasOwnProperty.call(MODULE_CATEGORY, second) ? MODULE_CATEGORY[second]! : null
}

/** The subcategory a ticket starts with, from its kind; Feedback has none. */
export const KIND_SUBCATEGORY: Record<TicketKind, SupportSubcategory | null> = {
  problem: 'not_working',
  question: 'how_to',
  request: 'change_request',
  feedback: null,
}

// ---------------------------------------------------------------------------
// States and transitions
// ---------------------------------------------------------------------------

export const FINAL_STATES = ['closed', 'cancelled'] as const satisfies readonly TicketState[]

export function isFinalState(state: TicketState): boolean {
  return (FINAL_STATES as readonly string[]).includes(state)
}

/** Who moves a ticket: support staff, the reporter, or the system (auto moves). */
export type TransitionActor = 'support' | 'reporter' | 'system'
/**
 * The route or event that makes the move: `transition` (POST …/transition), `reopen` (POST …/reopen),
 * `confirm` (POST …/confirm), `auto` (a reporter reply to a ticket waiting on them; the 7-day auto-close).
 */
export type TransitionVia = 'transition' | 'reopen' | 'confirm' | 'auto'

export type TransitionRule = { actors: readonly TransitionActor[]; via: TransitionVia }

/**
 * The transition table (task-01, "States and transitions"). `waiting → waiting` is a change of reason and needs a
 * different reason. Closed and cancelled are final: any write is 409 SUPPORT_TICKET_FINAL.
 */
export const TRANSITIONS: Record<TicketState, Partial<Record<TicketState, readonly TransitionRule[]>>> = {
  new: {
    open: [{ actors: ['support'], via: 'transition' }],
    waiting: [{ actors: ['support'], via: 'transition' }],
    resolved: [{ actors: ['support'], via: 'transition' }],
    cancelled: [{ actors: ['support', 'reporter'], via: 'transition' }],
  },
  open: {
    waiting: [{ actors: ['support'], via: 'transition' }],
    resolved: [{ actors: ['support'], via: 'transition' }],
    cancelled: [{ actors: ['support', 'reporter'], via: 'transition' }],
  },
  waiting: {
    open: [
      { actors: ['support'], via: 'transition' },
      // A reporter reply while the reason is `reporter` (the service checks the reason).
      { actors: ['system'], via: 'auto' },
    ],
    waiting: [{ actors: ['support'], via: 'transition' }],
    resolved: [{ actors: ['support'], via: 'transition' }],
    cancelled: [{ actors: ['support', 'reporter'], via: 'transition' }],
  },
  resolved: {
    open: [{ actors: ['reporter', 'support'], via: 'reopen' }],
    closed: [
      { actors: ['reporter'], via: 'confirm' },
      { actors: ['system'], via: 'auto' },
    ],
  },
  closed: {},
  cancelled: {},
}

export function isTransitionAllowed(
  from: TicketState,
  to: TicketState,
  actor: TransitionActor,
  via: TransitionVia,
): boolean {
  const rules = TRANSITIONS[from][to]
  return !!rules?.some((r) => r.via === via && r.actors.includes(actor))
}

export type TransitionCheck =
  | { ok: true }
  | { ok: false; code: 'SUPPORT_TICKET_FINAL' }
  | { ok: false; code: 'SUPPORT_WAITING_REASON_REQUIRED' }
  | { ok: false; code: 'SUPPORT_INVALID_TRANSITION'; details: { from: TicketState; to: TicketState } }

/**
 * Checks one move, in the order the service reports errors: a final ticket first (409 SUPPORT_TICKET_FINAL), then
 * the waiting reason (400 SUPPORT_WAITING_REASON_REQUIRED: `to: 'waiting'` without one, or one with any other `to`),
 * then the table (409 SUPPORT_INVALID_TRANSITION, including `waiting → waiting` with the same reason).
 */
export function checkTransition(input: {
  from: TicketState
  to: TicketState
  actor: TransitionActor
  via: TransitionVia
  waitingReason?: WaitingReason | null
  currentWaitingReason?: WaitingReason | null
}): TransitionCheck {
  const { from, to, actor, via } = input
  if (isFinalState(from)) return { ok: false, code: 'SUPPORT_TICKET_FINAL' }
  const reason = input.waitingReason ?? null
  if ((to === 'waiting') !== (reason !== null)) return { ok: false, code: 'SUPPORT_WAITING_REASON_REQUIRED' }
  const sameWaiting = from === 'waiting' && to === 'waiting' && reason === (input.currentWaitingReason ?? null)
  if (sameWaiting || !isTransitionAllowed(from, to, actor, via)) {
    return { ok: false, code: 'SUPPORT_INVALID_TRANSITION', details: { from, to } }
  }
  return { ok: true }
}

// ---------------------------------------------------------------------------
// Error codes (mapped to HTTP statuses in apps/web/src/lib/api/errors.ts)
// ---------------------------------------------------------------------------

export const SUPPORT_ERROR_STATUS = {
  SUPPORT_TICKET_NOT_FOUND: 404,
  SUPPORT_STAFF_REQUIRED: 403,
  SUPPORT_LEAD_REQUIRED: 403,
  SUPPORT_SUPER_ADMIN_REQUIRED: 403,
  SUPPORT_INVALID_TRANSITION: 409,
  SUPPORT_TICKET_FINAL: 409,
  SUPPORT_WAITING_REASON_REQUIRED: 400,
  SUPPORT_VISIBILITY_REQUIRED: 400,
  SUPPORT_ASSIGNEE_NOT_STAFF: 400,
  SUPPORT_LINK_NOT_FOUND: 404,
  SUPPORT_RCA_NOT_PENDING: 409,
  SUPPORT_LEAD_NEEDS_TIER: 400,
  SUPPORT_CONTEXT_TOO_LARGE: 400,
} as const

export type SupportErrorCode = keyof typeof SUPPORT_ERROR_STATUS

export const SUPPORT_ERROR_CODES = Object.keys(SUPPORT_ERROR_STATUS) as SupportErrorCode[]

// ---------------------------------------------------------------------------
// References
// ---------------------------------------------------------------------------

export function ticketRef(n: number): string {
  return `SUP-${n}`
}

/** `SUP-12` (any case, surrounding spaces ignored) → 12; anything else → null. */
export function parseTicketRef(s: string): number | null {
  const m = /^sup-([1-9]\d{0,9})$/i.exec(s.trim())
  if (!m) return null
  const n = Number(m[1])
  return Number.isSafeInteger(n) && n <= 2_147_483_647 ? n : null
}

// ---------------------------------------------------------------------------
// The reporter's context: the server's scrub
// ---------------------------------------------------------------------------

/** True when the context's JSON is over SUPPORT_LIMITS.contextMaxBytes (UTF-8). */
export function isSupportContextTooLarge(input: unknown): boolean {
  if (input == null) return false
  let json: string
  try {
    json = JSON.stringify(input) ?? ''
  } catch {
    return true
  }
  return new TextEncoder().encode(json).length > SUPPORT_LIMITS.contextMaxBytes
}

const SECRET_PATTERNS: RegExp[] = [
  /Bearer\s+\S+/gi,
  /\b[\w-]*token=[^\s&"',;]*/gi,
  /\b(?:password|passwd|pwd)\b\s*[=:]\s*\S+/gi,
  /eyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+){0,2}/g,
  // Testlane's API-key prefix (API_TOKEN_PREFIX in src/auth/api-token.ts, not imported: that module needs the database).
  /\brly_[A-Za-z0-9_-]+/g,
]

/** Replaces each secret-looking part of a string with `[redacted]`. */
export function redactSecrets(s: string): string {
  let out = s
  for (const re of SECRET_PATTERNS) out = out.replace(re, '[redacted]')
  return out
}

const LIST_MAX = 10
const ERROR_MESSAGE_MAX = 300
const SHORT_MAX = 200
const PATH_MAX = 500

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function cleanString(v: unknown, max: number): string | null {
  if (typeof v !== 'string') return null
  return redactSecrets(v).slice(0, max)
}

/** A shared report's link carries its secret in the path (`/share/reports/<token>`, `/api/share/reports/<token>`). */
const SHARE_PATH = /^(\/(?:api\/)?share\/[^/]+\/)[^/]+/

/** True for a call to `/api/share/**`: a failed call there is dropped, like the client does. */
export function isSharePath(path: string): boolean {
  return path === '/api/share' || path.startsWith('/api/share/')
}

/** A path without its query or fragment (`?` or `#` and everything after), scrubbed; a share link's token redacted. */
function cleanPath(v: unknown): string {
  if (typeof v !== 'string') return ''
  const cut = v.search(/[?#]/)
  const path = (cut === -1 ? v : v.slice(0, cut)).replace(SHARE_PATH, '$1[redacted]')
  return redactSecrets(path).slice(0, PATH_MAX)
}

function cleanInstant(v: unknown, fallback: string): string {
  if (typeof v !== 'string') return fallback
  const t = Date.parse(v)
  return Number.isNaN(t) ? fallback : new Date(t).toISOString()
}

const RECORD_KEYS = ['projectKey', 'projectId', 'runKey', 'caseKey', 'planKey'] as const

/**
 * The server's last line of defence, whatever the client sent: unknown keys dropped, `?`/`#` and everything after
 * removed from every path, a failed call to `/api/share/**` dropped and a share link's token redacted, lists cut to 10, error messages to 300 characters, and secret-looking strings (`Bearer `,
 * `token=`, `password=`, a JWT, a `rly_` API key) replaced with `[redacted]`. Not an object, or `v` not 1 → null.
 * Size is checked separately (isSupportContextTooLarge), before this runs.
 */
export function sanitiseSupportContext(input: unknown, now: Date = new Date()): SupportContextV1 | null {
  if (!isRecord(input) || input.v !== 1) return null
  const nowIso = now.toISOString()

  const route = isRecord(input.route) ? input.route : {}
  const recordsIn = isRecord(input.records) ? input.records : {}
  const records: SupportContextV1['records'] = {}
  for (const key of RECORD_KEYS) {
    const value = cleanString(recordsIn[key], 100)
    if (value) records[key] = value
  }

  const errors = (Array.isArray(input.errors) ? input.errors : [])
    .filter(isRecord)
    .slice(0, LIST_MAX)
    .map((e) => ({ at: cleanInstant(e.at, nowIso), message: cleanString(e.message, ERROR_MESSAGE_MAX) ?? '' }))

  const failedCalls = (Array.isArray(input.failedCalls) ? input.failedCalls : [])
    .filter(isRecord)
    .filter((c) => !(typeof c.path === 'string' && isSharePath(c.path.trim())))
    .slice(0, LIST_MAX)
    .map((c) => {
      const status: SupportContextV1['failedCalls'][number]['status'] =
        typeof c.status === 'number' && Number.isInteger(c.status)
          ? c.status
          : c.status === 'timeout'
            ? 'timeout'
            : 'network'
      return {
        at: cleanInstant(c.at, nowIso),
        method: (cleanString(c.method, 10) ?? '').toUpperCase(),
        path: cleanPath(c.path),
        status,
        code: cleanString(c.code, 100),
        requestId: cleanString(c.requestId, 100),
      }
    })

  return {
    v: 1,
    capturedAt: cleanInstant(input.capturedAt, nowIso),
    route: { path: cleanPath(route.path), module: cleanString(route.module, 100) },
    records,
    build: cleanString(input.build, SHORT_MAX),
    browser: cleanString(input.browser, SHORT_MAX),
    viewport: cleanString(input.viewport, 50),
    role: cleanString(input.role, SHORT_MAX),
    errors,
    failedCalls,
  }
}
