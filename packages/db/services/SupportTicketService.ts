/**
 * N-WI-22 (support tickets in Testlane, without the AI), task-02: the support ticket service.
 *
 * The contract is src/support/contract.ts (states, transitions, priorities, codes, shapes) and the clock is
 * src/support/business-time.ts. Scoping lives here, not in the routes:
 * - the reporter sees and acts on their own tickets (public events only);
 * - an org viewer (org role level ≤ 1) reads their effective org's tickets, public events only, read-only;
 * - support (the flag, or an active Super Admin as SE lead) works every ticket in every org and sees internal events;
 * - a support lead also approves an RCA;
 * - a Super Admin sets the flag (setUserSupport).
 * A ticket outside the actor's view is 404 SUPPORT_TICKET_NOT_FOUND, never 403, so nothing tells another org that a
 * ticket exists. Internal events never leave this service for a non-support actor.
 *
 * Every write runs in one transaction with its timeline event, pause change, due-time recompute and audit row.
 * Audit rows never hold a reply's body (it is in the timeline). `now` is injectable for tests.
 */

import { and, asc, desc, eq, inArray, isNull, lt, lte, gt, or, sql, type SQL } from 'drizzle-orm'
import { alias } from 'drizzle-orm/mysql-core'
import {
  organisations,
  roleDefinitions,
  supportEvents,
  supportLinks,
  supportPauses,
  supportTickets,
  users,
  type SupportEventRow,
  type SupportLinkRow,
  type SupportPauseRow,
  type SupportTicketRow,
} from '../schema'
import { db } from '../src/index'
import { getActorOrgAccess, getEffectiveProjectRole, InsufficientPermissionsError, isOrgAdminLevel } from '../src/rbac/assert-min-role'
import { slaClock, slaTargetMinutes, targetDueAt, type SlaPause } from '../src/support/business-time'
import {
  categoryFromRoute,
  checkTransition,
  effectiveSupport,
  FIRST_RESPONSE_TARGET,
  isFinalState,
  isPausingReason,
  isSupportContextTooLarge,
  KIND_SUBCATEGORY,
  parseTicketRef,
  priorityFor,
  RESOLUTION_TARGET,
  sanitiseSupportContext,
  SUPPORT_LIMITS,
  SUPPORT_QUEUES,
  ticketRef,
  type Impact,
  type SlaClock,
  type SupportCategory,
  type SupportErrorCode,
  type SupportStanding,
  type SupportSubcategory,
  type SupportTier,
  type Ticket,
  type TicketEvent,
  type TicketEventKind,
  type TicketKind,
  type TicketLink,
  type TicketLinkKind,
  type TicketLinkRelation,
  type TicketLinkTargetType,
  type TicketListItem,
  type SupportQueue,
  type SupportQueueCounts,
  type SupportScope,
  type SupportStaffMember,
  type TicketState,
  type TransitionActor,
  type UpdateTicketBody,
  type Urgency,
  type WaitingReason,
} from '../src/support/contract'
import { notifySupportEvent, type SupportNotifyEvent } from '../src/support/notify'
import { createId } from '../src/utils/id'
import { recordAudit } from './AuditService'
import { UserServiceError } from './UserService'

export type * from '../src/support/contract'

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type SupportServiceErrorCode = SupportErrorCode

export class SupportServiceError extends Error {
  readonly code: SupportServiceErrorCode
  readonly details?: unknown
  constructor(message: string, code: SupportServiceErrorCode, details?: unknown) {
    super(message)
    this.name = 'SupportServiceError'
    this.code = code
    if (details !== undefined) this.details = details
  }
}

const notFound = () => new SupportServiceError('Ticket not found.', 'SUPPORT_TICKET_NOT_FOUND')
const staffRequired = () => new SupportServiceError('Only support staff can do this.', 'SUPPORT_STAFF_REQUIRED')
const finalTicket = () =>
  new SupportServiceError('This ticket is closed. Open a new ticket to follow up.', 'SUPPORT_TICKET_FINAL')

// ---------------------------------------------------------------------------
// The actor
// ---------------------------------------------------------------------------

export interface SupportActor {
  id: string
  name: string
  email: string
  /** The effective org (WI-109). */
  orgId: string
  level: number
  isSuperAdmin: boolean
  /** Org role level ≤ 1: reads the effective org's tickets. */
  isOrgViewer: boolean
  /** The flag, or an active Super Admin as SE lead (Noel, 2026-11-25); null = not support. */
  support: SupportStanding | null
}

/** The actor as the support service sees them; null for an unknown or inactive user. */
export async function getSupportActor(actorId: string): Promise<SupportActor | null> {
  const access = await getActorOrgAccess(actorId)
  if (!access?.isActive) return null
  const [row] = await db
    .select({ name: users.name, email: users.email, supportTier: users.supportTier, supportLead: users.supportLead })
    .from(users)
    .where(eq(users.id, actorId))
    .limit(1)
  if (!row) return null
  return {
    id: actorId,
    name: row.name,
    email: row.email,
    orgId: access.orgId,
    level: access.level,
    isSuperAdmin: access.isSuperAdmin,
    isOrgViewer: isOrgAdminLevel(access.level),
    support: effectiveSupport({
      isActive: true,
      roleLevel: access.level,
      supportTier: row.supportTier,
      supportLead: row.supportLead,
    }),
  }
}

async function requireActor(actorId: string): Promise<SupportActor> {
  const actor = await getSupportActor(actorId)
  if (!actor) throw new Error('UNAUTHORIZED')
  return actor
}

type Standing = { canView: boolean; isSupport: boolean; isReporter: boolean }

function standing(actor: SupportActor, t: Pick<SupportTicketRow, 'reporterUserId' | 'orgId'>): Standing {
  const isSupport = actor.support !== null
  const isReporter = t.reporterUserId === actor.id
  const isOrgViewer = actor.isOrgViewer && t.orgId !== null && t.orgId === actor.orgId
  return { canView: isSupport || isReporter || isOrgViewer, isSupport, isReporter }
}

// ---------------------------------------------------------------------------
// Reading helpers
// ---------------------------------------------------------------------------

/** A ticket by ULID or `SUP-<n>` (any case). */
async function findTicketRow(client: Tx | typeof db, idOrRef: string, forUpdate = false): Promise<SupportTicketRow | null> {
  const n = parseTicketRef(idOrRef)
  const where = n !== null ? eq(supportTickets.number, n) : eq(supportTickets.id, idOrRef)
  const q = client.select().from(supportTickets).where(where).limit(1)
  const [row] = forUpdate ? await q.for('update') : await q
  return row ?? null
}

/** Loads the ticket the actor may see, or 404. */
async function visibleTicket(
  client: Tx | typeof db,
  actor: SupportActor,
  idOrRef: string,
  forUpdate = false,
): Promise<{ row: SupportTicketRow; st: Standing }> {
  const row = await findTicketRow(client, idOrRef, forUpdate)
  if (!row) throw notFound()
  const st = standing(actor, row)
  if (!st.canView) throw notFound()
  return { row, st }
}

async function pausesFor(client: Tx | typeof db, ticketIds: string[]): Promise<Map<string, SupportPauseRow[]>> {
  const out = new Map<string, SupportPauseRow[]>()
  if (ticketIds.length === 0) return out
  const rows = await client
    .select()
    .from(supportPauses)
    .where(inArray(supportPauses.ticketId, ticketIds))
    .orderBy(asc(supportPauses.startedAt))
  for (const r of rows) {
    const list = out.get(r.ticketId)
    if (list) list.push(r)
    else out.set(r.ticketId, [r])
  }
  return out
}

const toSlaPauses = (rows: SupportPauseRow[] | undefined): SlaPause[] =>
  (rows ?? []).map((p) => ({ startedAt: p.startedAt, endedAt: p.endedAt }))

/** The two clocks for a ticket at `now` (a final ticket's clocks stop when it closed or was cancelled). */
export function ticketClocks(
  t: Pick<SupportTicketRow, 'createdAt' | 'priority' | 'state' | 'firstRespondedAt' | 'resolvedAt' | 'closedAt' | 'cancelledAt'>,
  pauses: SupportPauseRow[] | undefined,
  now: Date,
): { firstResponse: SlaClock; resolution: SlaClock } {
  const stoppedAt = t.state === 'closed' ? t.closedAt : t.state === 'cancelled' ? t.cancelledAt : null
  const at = stoppedAt && stoppedAt.getTime() < now.getTime() ? stoppedAt : now
  const resolvedMet = t.state === 'resolved' || t.state === 'closed' ? t.resolvedAt : null
  return {
    firstResponse: slaClock({
      start: t.createdAt,
      target: FIRST_RESPONSE_TARGET[t.priority],
      metAt: t.firstRespondedAt,
      now: at,
    }),
    resolution: slaClock({
      start: t.createdAt,
      target: RESOLUTION_TARGET[t.priority],
      pauses: toSlaPauses(pauses),
      metAt: resolvedMet,
      now: at,
    }),
  }
}

const iso = (d: Date | null | undefined): string | null => (d ? d.toISOString() : null)

const assigneeUser = alias(users, 'support_assignee')

const LIST_COLUMNS = {
  t: supportTickets,
  orgName: organisations.name,
  assigneeName: assigneeUser.name,
}

type ListRow = { t: SupportTicketRow; orgName: string | null; assigneeName: string | null }

function baseListQuery(client: Tx | typeof db) {
  return client
    .select(LIST_COLUMNS)
    .from(supportTickets)
    .leftJoin(organisations, eq(organisations.id, supportTickets.orgId))
    .leftJoin(assigneeUser, eq(assigneeUser.id, supportTickets.assigneeUserId))
}

function toListItem(r: ListRow, pauses: SupportPauseRow[] | undefined, now: Date): TicketListItem {
  const t = r.t
  return {
    id: t.id,
    ref: ticketRef(t.number),
    summary: t.summary,
    kind: t.kind,
    urgency: t.urgency,
    impact: t.impact,
    priority: t.priority,
    state: t.state,
    waitingReason: t.waitingReason ?? null,
    tier: t.tier,
    category: (t.category as SupportCategory | null) ?? null,
    subcategory: (t.subcategory as SupportSubcategory | null) ?? null,
    tags: t.tags ?? [],
    orgId: t.orgId ?? null,
    orgName: r.orgName ?? null,
    reporter: { userId: t.reporterUserId ?? null, name: t.reporterName, email: t.reporterEmail },
    assignee: t.assigneeUserId ? { userId: t.assigneeUserId, name: r.assigneeName ?? '' } : null,
    lastPublicBy: t.lastPublicBy ?? null,
    lastPublicAt: iso(t.lastPublicAt),
    unreadForReporter:
      t.lastPublicBy === 'staff' &&
      !!t.lastPublicAt &&
      (!t.reporterSeenAt || t.lastPublicAt.getTime() > t.reporterSeenAt.getTime()),
    sla: ticketClocks(t, pauses, now),
    createdAt: t.createdAt.toISOString(),
    updatedAt: t.updatedAt.toISOString(),
    resolvedAt: iso(t.resolvedAt),
    closedAt: iso(t.closedAt),
  }
}

function toEvent(e: SupportEventRow): TicketEvent {
  return {
    id: e.id,
    kind: e.kind,
    visibility: e.visibility,
    actor: { kind: e.actorKind, userId: e.actorUserId ?? null, name: e.actorName },
    body: e.body ?? null,
    field: e.field ?? null,
    oldValue: e.oldValue ?? null,
    newValue: e.newValue ?? null,
    createdAt: e.createdAt.toISOString(),
  }
}

function toLink(l: SupportLinkRow): TicketLink {
  return {
    id: l.id,
    kind: l.kind,
    targetType: l.targetType,
    targetId: l.targetId ?? null,
    targetKey: l.targetKey,
    projectId: l.projectId ?? null,
    relation: l.relation,
    createdAt: l.createdAt.toISOString(),
  }
}

// ---------------------------------------------------------------------------
// Get
// ---------------------------------------------------------------------------

async function buildTicket(actor: SupportActor, ticketId: string, now: Date): Promise<Ticket> {
  const [r] = await baseListQuery(db).where(eq(supportTickets.id, ticketId)).limit(1)
  if (!r) throw notFound()
  const st = standing(actor, r.t)
  if (!st.canView) throw notFound()
  const t = r.t
  const pauses = (await pausesFor(db, [t.id])).get(t.id)
  const eventWhere = st.isSupport
    ? eq(supportEvents.ticketId, t.id)
    : and(eq(supportEvents.ticketId, t.id), eq(supportEvents.visibility, 'public'))
  const events = await db.select().from(supportEvents).where(eventWhere).orderBy(asc(supportEvents.createdAt), asc(supportEvents.id))
  // Links are staff-added (Jira keys; a `ticket` link can carry another org's ref and id) and their `link_added`
  // events are internal: only support reads them (hub review, 2026-11-25). Reporters and org viewers get none.
  const links = st.isSupport
    ? await db.select().from(supportLinks).where(eq(supportLinks.ticketId, t.id)).orderBy(asc(supportLinks.createdAt))
    : []
  const final = isFinalState(t.state)
  return {
    ...toListItem(r, pauses, now),
    description: t.description,
    context: t.context ?? null,
    projectId: t.projectId ?? null,
    reopenedCount: t.reopenedCount,
    priorityOverridden: t.priorityOverridden,
    events: events.map(toEvent),
    links: links.map(toLink),
    allowed: {
      reply: (st.isReporter || st.isSupport) && !final,
      note: st.isSupport && !final,
      confirm: st.isReporter && t.state === 'resolved',
      reopen: (st.isReporter || st.isSupport) && t.state === 'resolved',
      cancel: (st.isReporter || st.isSupport) && (t.state === 'new' || t.state === 'open' || t.state === 'waiting'),
      triage: st.isSupport && !final,
      approveRca: st.isSupport && !!actor.support?.lead && !final,
    },
  }
}

/** One ticket the actor may see (404 otherwise). The reporter opening it marks staff replies as seen. */
export async function getTicket(input: { actorId: string; ticketId: string; now?: Date }): Promise<Ticket> {
  const now = input.now ?? new Date()
  const actor = await requireActor(input.actorId)
  let { row, st } = await visibleTicket(db, actor, input.ticketId)
  if (row.state === 'resolved' && (await closeDueResolvedTickets({ ticketIds: [row.id], now })).closed > 0) {
    ;({ row, st } = await visibleTicket(db, actor, row.id))
  }
  if (st.isReporter) {
    // Not a change to the ticket: keep updated_at as it was.
    await db
      .update(supportTickets)
      .set({ reporterSeenAt: now, updatedAt: row.updatedAt })
      .where(eq(supportTickets.id, row.id))
  }
  return buildTicket(actor, row.id, now)
}

// ---------------------------------------------------------------------------
// Writing helpers
// ---------------------------------------------------------------------------

async function addEvent(
  tx: Tx,
  input: {
    ticketId: string
    kind: TicketEventKind
    visibility: 'public' | 'internal'
    actorKind: 'reporter' | 'staff' | 'system'
    actor: SupportActor | null
    body?: string | null
    field?: string | null
    oldValue?: unknown
    newValue?: unknown
    approvedEventId?: string | null
    now: Date
  },
): Promise<SupportEventRow> {
  const row = {
    id: createId(),
    ticketId: input.ticketId,
    kind: input.kind,
    visibility: input.visibility,
    actorKind: input.actorKind,
    actorUserId: input.actor?.id ?? null,
    actorName: input.actor?.name ?? 'Testlane',
    body: input.body ?? null,
    field: input.field ?? null,
    oldValue: input.oldValue ?? null,
    newValue: input.newValue ?? null,
    approvedEventId: input.approvedEventId ?? null,
    createdAt: input.now,
  }
  await tx.insert(supportEvents).values(row)
  return row as SupportEventRow
}

async function audit(
  tx: Tx,
  t: Pick<SupportTicketRow, 'id' | 'orgId' | 'number'>,
  actorId: string | null,
  action: string,
  metadata: Record<string, unknown> = {},
): Promise<void> {
  await recordAudit(
    {
      orgId: t.orgId ?? null,
      projectId: null,
      entityType: 'support_ticket',
      entityId: t.id,
      action,
      actorId,
      metadata: { ref: ticketRef(t.number), ...metadata },
    },
    tx,
  )
}

/** The resolution due time with every closed pause, and the target's length in minutes, at `now`. */
async function resolutionDue(
  tx: Tx,
  t: Pick<SupportTicketRow, 'id' | 'createdAt' | 'priority'>,
  now: Date,
): Promise<{ resolutionDueAt: Date | null; resolutionTargetMinutes: number | null }> {
  const pauses = (await pausesFor(tx, [t.id])).get(t.id)
  const target = RESOLUTION_TARGET[t.priority]
  const clock = slaClock({ start: t.createdAt, target, pauses: toSlaPauses(pauses), now })
  return {
    resolutionDueAt: clock.dueAt ? new Date(clock.dueAt) : null,
    resolutionTargetMinutes: slaTargetMinutes(t.createdAt, target),
  }
}

/** Opens a pause. At most one is open per ticket (the hub, 2026-11-25): any open one ends first, so none overlap. */
async function openPause(tx: Tx, ticketId: string, reason: SupportPauseRow['reason'], actorId: string | null, now: Date) {
  await closeOpenPauses(tx, ticketId, actorId, now)
  await tx.insert(supportPauses).values({ id: createId(), ticketId, reason, startedAt: now, startedBy: actorId })
}

/** Ends every open pause on the ticket; true when one was open. */
async function closeOpenPauses(tx: Tx, ticketId: string, actorId: string | null, now: Date): Promise<boolean> {
  const open = await tx
    .select({ id: supportPauses.id })
    .from(supportPauses)
    .where(and(eq(supportPauses.ticketId, ticketId), isNull(supportPauses.endedAt)))
  if (open.length === 0) return false
  await tx
    .update(supportPauses)
    .set({ endedAt: now, endedBy: actorId })
    .where(and(eq(supportPauses.ticketId, ticketId), isNull(supportPauses.endedAt)))
  return true
}

/**
 * Applies a checked state change: pauses (a pausing waiting reason or Resolved opens one, leaving closes it), the
 * state's timestamps, the resolution due time after a pause ends, and one public `state_changed` event.
 */
async function applyState(
  tx: Tx,
  t: SupportTicketRow,
  to: TicketState,
  waitingReason: WaitingReason | null,
  actor: SupportActor | null,
  actorKind: 'reporter' | 'staff' | 'system',
  now: Date,
  body: string | null = null,
  eventKind?: TicketEventKind,
): Promise<Partial<SupportTicketRow>> {
  const patch: Partial<SupportTicketRow> = { state: to, waitingReason: to === 'waiting' ? waitingReason : null, updatedAt: now }
  const actorId = actor?.id ?? null
  const willPause = to === 'waiting' && isPausingReason(waitingReason)
  let pauseEnded = false
  // Any move that keeps the clock alive ends the open pause (a pausing waiting reason, or Resolved); at Closed or
  // Cancelled the clock stops at that moment instead (ticketClocks reads it there).
  if (to !== 'closed' && to !== 'cancelled') pauseEnded = await closeOpenPauses(tx, t.id, actorId, now)
  if (willPause) await openPause(tx, t.id, waitingReason as SupportPauseRow['reason'], actorId, now)
  if (to === 'resolved') {
    await openPause(tx, t.id, 'resolved', actorId, now)
    patch.resolvedAt = now
  }
  if (t.state === 'resolved' && to === 'open') {
    patch.resolvedAt = null
    patch.reopenedCount = t.reopenedCount + 1
  }
  if (to === 'closed') patch.closedAt = now
  if (to === 'cancelled') patch.cancelledAt = now
  if (pauseEnded) Object.assign(patch, await resolutionDue(tx, t, now))
  await tx.update(supportTickets).set(patch).where(eq(supportTickets.id, t.id))
  await addEvent(tx, {
    ticketId: t.id,
    kind: eventKind ?? (t.state === 'resolved' && to === 'open' ? 'reopened' : 'state_changed'),
    visibility: 'public',
    actorKind,
    actor,
    body,
    field: 'state',
    oldValue: { state: t.state, waitingReason: t.waitingReason ?? null },
    newValue: { state: to, waitingReason: patch.waitingReason ?? null },
    now,
  })
  return patch
}

function transitionActor(st: Standing): TransitionActor | null {
  if (st.isSupport) return 'support'
  if (st.isReporter) return 'reporter'
  return null
}

/** A public reply's effect on the ticket (who spoke last; staff: first response and new → open). */
async function applyPublicReply(tx: Tx, t: SupportTicketRow, actor: SupportActor, asStaff: boolean, now: Date) {
  const patch: Partial<SupportTicketRow> = { lastPublicBy: asStaff ? 'staff' : 'reporter', lastPublicAt: now, updatedAt: now }
  if (asStaff && !t.firstRespondedAt) patch.firstRespondedAt = now
  if (!asStaff) patch.reporterSeenAt = now
  await tx.update(supportTickets).set(patch).where(eq(supportTickets.id, t.id))
  const after = { ...t, ...patch } as SupportTicketRow
  if (asStaff && t.state === 'new') {
    await applyState(tx, after, 'open', null, actor, 'staff', now)
  } else if (!asStaff && t.state === 'waiting' && t.waitingReason === 'reporter') {
    // The reporter answered: the ticket stops waiting on them (actor: system).
    await applyState(tx, after, 'open', null, null, 'system', now)
  }
}

// ---------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------

export interface CreateTicketInput {
  actorId: string
  summary: string
  description: string
  kind: TicketKind
  urgency: Urgency
  context?: unknown
  projectId?: string | null
  /** A ref or id of a ticket the reporter can see: adds a `follow_up_of` link. */
  followUpOf?: string | null
  now?: Date
}

export async function createTicket(input: CreateTicketInput): Promise<Ticket> {
  const now = input.now ?? new Date()
  const actor = await requireActor(input.actorId)
  if (isSupportContextTooLarge(input.context)) {
    throw new SupportServiceError(
      `The context is over ${SUPPORT_LIMITS.contextMaxBytes / 1024} KB.`,
      'SUPPORT_CONTEXT_TOO_LARGE',
    )
  }
  const context = input.context == null ? null : sanitiseSupportContext(input.context, now)
  // Where it was reported from, kept only when the reporter can see that project; grants no access.
  const projectId = input.projectId && (await getEffectiveProjectRole(actor.id, input.projectId)) ? input.projectId : null
  let followUp: SupportTicketRow | null = null
  if (input.followUpOf) followUp = (await visibleTicket(db, actor, input.followUpOf)).row

  const impact: Impact = 'one_user'
  const priority = priorityFor(input.urgency, impact)
  const id = createId()
  await db.transaction(async (tx) => {
    await tx.insert(supportTickets).values({
      id,
      orgId: actor.orgId,
      projectId,
      reporterUserId: actor.id,
      reporterName: actor.name,
      reporterEmail: actor.email,
      source: 'testlane',
      summary: input.summary,
      description: input.description,
      kind: input.kind,
      urgency: input.urgency,
      impact,
      priority,
      priorityOverridden: false,
      state: 'new',
      tier: 'sda',
      category: categoryFromRoute(context?.route.path),
      subcategory: KIND_SUBCATEGORY[input.kind],
      tags: [],
      context,
      firstResponseDueAt: targetDueAt(now, FIRST_RESPONSE_TARGET[priority]),
      resolutionDueAt: targetDueAt(now, RESOLUTION_TARGET[priority]),
      resolutionTargetMinutes: slaTargetMinutes(now, RESOLUTION_TARGET[priority]),
      lastPublicBy: 'reporter',
      lastPublicAt: now,
      reporterSeenAt: now,
      createdAt: now,
      updatedAt: now,
    })
    const [row] = await tx.select({ number: supportTickets.number }).from(supportTickets).where(eq(supportTickets.id, id))
    const t = { id, orgId: actor.orgId, number: row!.number }
    await addEvent(tx, { ticketId: id, kind: 'created', visibility: 'public', actorKind: 'reporter', actor, now })
    if (followUp) {
      await tx.insert(supportLinks).values({
        id: createId(),
        ticketId: id,
        kind: 'ticket',
        targetType: 'ticket',
        targetId: followUp.id,
        targetKey: ticketRef(followUp.number),
        projectId: null,
        relation: 'follow_up_of',
        createdBy: actor.id,
        createdAt: now,
      })
    }
    await audit(tx, t, actor.id, 'support.created', {
      kind: input.kind,
      urgency: input.urgency,
      priority,
      ...(followUp ? { followUpOf: ticketRef(followUp.number) } : {}),
    })
  })
  // Emails after the commit: a failed send never undoes the ticket.
  await notifySupportEvent({ kind: 'created' }, id, actor.id)
  return buildTicket(actor, id, now)
}

// ---------------------------------------------------------------------------
// Replies and notes
// ---------------------------------------------------------------------------

export async function addReply(input: {
  actorId: string
  ticketId: string
  body: string
  visibility?: 'public' | 'internal'
  now?: Date
}): Promise<TicketEvent> {
  const now = input.now ?? new Date()
  const actor = await requireActor(input.actorId)
  let notify: SupportNotifyEvent | null = null
  let ticketId = ''
  const result = await db.transaction(async (tx) => {
    const { row: t, st } = await visibleTicket(tx, actor, input.ticketId, true)
    if (!st.isSupport && !st.isReporter) throw staffRequired()
    if (st.isSupport) {
      if (input.visibility !== 'public' && input.visibility !== 'internal') {
        throw new SupportServiceError('Say whether this is a public reply or an internal note.', 'SUPPORT_VISIBILITY_REQUIRED')
      }
    } else if (input.visibility === 'internal') {
      throw new SupportServiceError('Only support staff can add internal notes.', 'SUPPORT_VISIBILITY_REQUIRED')
    }
    if (isFinalState(t.state)) throw finalTicket()
    const visibility = st.isSupport ? input.visibility! : 'public'
    const event = await addEvent(tx, {
      ticketId: t.id,
      kind: visibility === 'internal' ? 'note' : 'reply',
      visibility,
      actorKind: st.isSupport ? 'staff' : 'reporter',
      actor,
      body: input.body,
      now,
    })
    if (visibility === 'public') await applyPublicReply(tx, t, actor, st.isSupport, now)
    else await tx.update(supportTickets).set({ updatedAt: now }).where(eq(supportTickets.id, t.id))
    await audit(tx, t, actor.id, visibility === 'internal' ? 'support.noted' : 'support.replied', { visibility })
    ticketId = t.id
    if (visibility === 'public') {
      notify = st.isSupport ? { kind: 'staff_reply', body: input.body } : { kind: 'reporter_activity', action: 'reply', body: input.body }
    }
    return toEvent(event)
  })
  if (notify) await notifySupportEvent(notify, ticketId, actor.id)
  return result
}

// ---------------------------------------------------------------------------
// State changes
// ---------------------------------------------------------------------------

export async function transition(input: {
  actorId: string
  ticketId: string
  to: TicketState
  waitingReason?: WaitingReason | null
  note?: string | null
  now?: Date
}): Promise<Ticket> {
  const now = input.now ?? new Date()
  const actor = await requireActor(input.actorId)
  let notify: SupportNotifyEvent | null = null
  const id = await db.transaction(async (tx) => {
    const { row: t, st } = await visibleTicket(tx, actor, input.ticketId, true)
    const who = transitionActor(st)
    if (!who) throw staffRequired()
    const check = checkTransition({
      from: t.state,
      to: input.to,
      actor: who,
      via: 'transition',
      waitingReason: input.waitingReason ?? null,
      currentWaitingReason: t.waitingReason ?? null,
    })
    if (!check.ok) throw transitionError(check)
    const note = input.note?.trim() ? input.note.trim() : null
    // A support user's note stays internal (its own note event); a reporter's rides on the public state change.
    await applyState(tx, t, input.to, input.waitingReason ?? null, actor, who === 'support' ? 'staff' : 'reporter', now, who === 'reporter' ? note : null)
    if (note && who === 'support') {
      await addEvent(tx, { ticketId: t.id, kind: 'note', visibility: 'internal', actorKind: 'staff', actor, body: note, now })
    }
    await audit(tx, t, actor.id, 'support.state_changed', {
      from: t.state,
      to: input.to,
      waitingReason: input.waitingReason ?? null,
    })
    if (input.to === 'waiting' && input.waitingReason === 'reporter') notify = { kind: 'waiting_reporter' }
    else if (input.to === 'resolved') notify = { kind: 'resolved' }
    else if (input.to === 'cancelled' && who === 'reporter') notify = { kind: 'reporter_activity', action: 'cancelled', body: note }
    return t.id
  })
  if (notify) await notifySupportEvent(notify, id, actor.id)
  return buildTicket(actor, id, now)
}

function transitionError(check: Exclude<ReturnType<typeof checkTransition>, { ok: true }>): SupportServiceError {
  if (check.code === 'SUPPORT_TICKET_FINAL') return finalTicket()
  if (check.code === 'SUPPORT_WAITING_REASON_REQUIRED') {
    return new SupportServiceError('Waiting needs a reason, and only Waiting takes one.', 'SUPPORT_WAITING_REASON_REQUIRED')
  }
  return new SupportServiceError(
    `A ticket can't move from ${check.details.from} to ${check.details.to}.`,
    'SUPPORT_INVALID_TRANSITION',
    check.details,
  )
}

/**
 * Before a reopen or confirm: a ticket resolved 7 days ago or more that nobody has read since closes first, so the
 * move then meets a closed ticket (409 SUPPORT_TICKET_FINAL) rather than reopening it (hub review, 2026-11-25).
 * Out of view stays 404.
 */
async function closeIfDueBeforeMove(actor: SupportActor, ticketId: string, now: Date): Promise<void> {
  const { row } = await visibleTicket(db, actor, ticketId)
  if (row.state === 'resolved') await closeDueResolvedTickets({ ticketIds: [row.id], now })
}

/** The reporter confirms a resolved ticket: resolved → closed. */
export async function confirmTicket(input: { actorId: string; ticketId: string; now?: Date }): Promise<Ticket> {
  const now = input.now ?? new Date()
  const actor = await requireActor(input.actorId)
  await closeIfDueBeforeMove(actor, input.ticketId, now)
  const id = await db.transaction(async (tx) => {
    const { row: t, st } = await visibleTicket(tx, actor, input.ticketId, true)
    // Confirming is the reporter's: anyone else is refused by the table (support) or as not staff (org viewer).
    const who: TransitionActor | null = st.isReporter ? 'reporter' : st.isSupport ? 'support' : null
    if (!who) throw staffRequired()
    const check = checkTransition({ from: t.state, to: 'closed', actor: who, via: 'confirm' })
    if (!check.ok) throw transitionError(check)
    await applyState(tx, t, 'closed', null, actor, 'reporter', now)
    await audit(tx, t, actor.id, 'support.state_changed', { from: t.state, to: 'closed', via: 'confirm' })
    return t.id
  })
  await notifySupportEvent({ kind: 'reporter_activity', action: 'confirmed' }, id, actor.id)
  return buildTicket(actor, id, now)
}

/** The reporter or support reopens a resolved ticket (resolved → open), optionally with a public reply. */
export async function reopenTicket(input: { actorId: string; ticketId: string; body?: string | null; now?: Date }): Promise<Ticket> {
  const now = input.now ?? new Date()
  const actor = await requireActor(input.actorId)
  await closeIfDueBeforeMove(actor, input.ticketId, now)
  let notify: SupportNotifyEvent | null = null
  const id = await db.transaction(async (tx) => {
    const { row: t, st } = await visibleTicket(tx, actor, input.ticketId, true)
    const who = transitionActor(st)
    if (!who) throw staffRequired()
    const check = checkTransition({ from: t.state, to: 'open', actor: who, via: 'reopen' })
    if (!check.ok) throw transitionError(check)
    const patch = await applyState(tx, t, 'open', null, actor, who === 'support' ? 'staff' : 'reporter', now)
    const body = input.body?.trim()
    if (body) {
      await addEvent(tx, {
        ticketId: t.id,
        kind: 'reply',
        visibility: 'public',
        actorKind: who === 'support' ? 'staff' : 'reporter',
        actor,
        body,
        now,
      })
      await applyPublicReply(tx, { ...t, ...patch } as SupportTicketRow, actor, who === 'support', now)
    }
    await audit(tx, t, actor.id, 'support.state_changed', { from: t.state, to: 'open', via: 'reopen', withReply: !!body })
    // The reporter reopening tells support; support reopening with a public reply tells the reporter.
    if (who === 'reporter') notify = { kind: 'reporter_activity', action: 'reopened', body: body ?? null }
    else if (body) notify = { kind: 'staff_reply', body }
    return t.id
  })
  if (notify) await notifySupportEvent(notify, id, actor.id)
  return buildTicket(actor, id, now)
}

// ---------------------------------------------------------------------------
// Auto-close: 7 calendar days after Resolved
// ---------------------------------------------------------------------------

const AUTO_CLOSE_MS = SUPPORT_LIMITS.autoCloseDays * 24 * 60 * 60 * 1000

/**
 * Closes resolved tickets whose `resolved_at` is 7 calendar days old or more, oldest first, up to `limit` (task-03).
 * Run by the `support.auto-close` scheduler job and, as a backstop, by getTicket and listTickets before they answer
 * (whether the scheduler tick runs on Dev is unconfirmed). Each close: one public `auto_closed` event (actor system),
 * one audit row `support.auto_closed` (actor null), one `support.update` email after the commit. Edits to a resolved
 * ticket don't restart the 7 days; only a reopen clears `resolved_at`. `ticketIds` narrows it to those tickets.
 */
export async function closeDueResolvedTickets(input: { limit?: number; now?: Date; ticketIds?: string[] } = {}): Promise<{ closed: number }> {
  const now = input.now ?? new Date()
  const cutoff = new Date(now.getTime() - AUTO_CLOSE_MS)
  if (input.ticketIds && input.ticketIds.length === 0) return { closed: 0 }
  const due = await db
    .select({ id: supportTickets.id })
    .from(supportTickets)
    .where(
      and(
        eq(supportTickets.state, 'resolved'),
        lte(supportTickets.resolvedAt, cutoff),
        input.ticketIds ? inArray(supportTickets.id, input.ticketIds) : undefined,
      ),
    )
    .orderBy(asc(supportTickets.resolvedAt), asc(supportTickets.id))
    .limit(Math.max(1, input.limit ?? 500))
  let closed = 0
  for (const { id } of due) {
    const done = await db.transaction(async (tx) => {
      const t = await findTicketRow(tx, id, true)
      // Re-checked under the lock: a reopen or another closer may have got there first.
      if (!t || t.state !== 'resolved' || !t.resolvedAt || t.resolvedAt.getTime() > cutoff.getTime()) return false
      const check = checkTransition({ from: t.state, to: 'closed', actor: 'system', via: 'auto' })
      if (!check.ok) return false
      await applyState(tx, t, 'closed', null, null, 'system', now, null, 'auto_closed')
      await audit(tx, t, null, 'support.auto_closed', { resolvedAt: t.resolvedAt.toISOString() })
      return true
    })
    if (done) {
      closed++
      await notifySupportEvent({ kind: 'auto_closed' }, id, null)
    }
  }
  return { closed }
}

// ---------------------------------------------------------------------------
// Triage
// ---------------------------------------------------------------------------

/** The triage fields (the contract's UpdateTicketBody). */
export type TriagePatch = UpdateTicketBody

/** Support-only write on a ticket: load in view (404), require support (403), refuse a final ticket (409). */
async function supportWrite(tx: Tx, actor: SupportActor, ticketId: string): Promise<SupportTicketRow> {
  const { row, st } = await visibleTicket(tx, actor, ticketId, true)
  if (!st.isSupport) throw staffRequired()
  if (isFinalState(row.state)) throw finalTicket()
  return row
}

function normaliseTags(tags: string[]): string[] {
  const out: string[] = []
  for (const raw of tags) {
    const tag = raw.trim()
    if (tag && !out.includes(tag)) out.push(tag)
  }
  return out.slice(0, SUPPORT_LIMITS.tagsMax)
}

export async function updateTriage(input: { actorId: string; ticketId: string; patch: TriagePatch; now?: Date }): Promise<Ticket> {
  const now = input.now ?? new Date()
  const actor = await requireActor(input.actorId)
  const id = await db.transaction(async (tx) => {
    const t = await supportWrite(tx, actor, input.ticketId)
    const p = input.patch
    const next = {
      impact: p.impact ?? t.impact,
      category: p.category !== undefined ? p.category : (t.category as SupportCategory | null),
      subcategory: p.subcategory !== undefined ? p.subcategory : (t.subcategory as SupportSubcategory | null),
      tier: p.tier ?? t.tier,
      tags: p.tags !== undefined ? normaliseTags(p.tags) : t.tags,
      priority: t.priority,
      priorityOverridden: t.priorityOverridden,
    }
    if (p.priority !== undefined) {
      if (p.priority === null) {
        next.priorityOverridden = false
        next.priority = priorityFor(t.urgency, next.impact)
      } else {
        next.priorityOverridden = true
        next.priority = p.priority
      }
    } else if (!t.priorityOverridden) {
      next.priority = priorityFor(t.urgency, next.impact)
    }

    const changed: string[] = []
    const fields = ['impact', 'priority', 'priorityOverridden', 'category', 'subcategory', 'tier', 'tags'] as const
    for (const f of fields) {
      const before = (t as Record<string, unknown>)[f] ?? null
      const after = (next as Record<string, unknown>)[f] ?? null
      if (JSON.stringify(before) === JSON.stringify(after)) continue
      changed.push(f)
      await addEvent(tx, {
        ticketId: t.id,
        kind: 'field_changed',
        visibility: 'internal',
        actorKind: 'staff',
        actor,
        field: f,
        oldValue: before,
        newValue: after,
        now,
      })
    }
    if (changed.length === 0) return t.id

    const patch: Partial<SupportTicketRow> = { ...next, updatedAt: now }
    if (next.priority !== t.priority) {
      // Both due times from the creation time; the first-response one only while it is not yet met. Pauses stay.
      if (!t.firstRespondedAt) patch.firstResponseDueAt = targetDueAt(t.createdAt, FIRST_RESPONSE_TARGET[next.priority])
      Object.assign(patch, await resolutionDue(tx, { ...t, priority: next.priority }, now))
    }
    await tx.update(supportTickets).set(patch).where(eq(supportTickets.id, t.id))
    await audit(tx, t, actor.id, 'support.updated', { fields: changed })
    return t.id
  })
  return buildTicket(actor, id, now)
}

// ---------------------------------------------------------------------------
// Assign
// ---------------------------------------------------------------------------

/** An active user who counts as support, with their name; null otherwise. */
async function staffUser(client: Tx | typeof db, userId: string): Promise<{ id: string; name: string } | null> {
  const [u] = await client
    .select({
      id: users.id,
      name: users.name,
      isActive: users.isActive,
      level: roleDefinitions.level,
      supportTier: users.supportTier,
      supportLead: users.supportLead,
    })
    .from(users)
    .innerJoin(roleDefinitions, eq(roleDefinitions.id, users.roleDefinitionId))
    .where(eq(users.id, userId))
    .limit(1)
  if (!u) return null
  const s = effectiveSupport({ isActive: u.isActive, roleLevel: u.level, supportTier: u.supportTier, supportLead: u.supportLead })
  return s ? { id: u.id, name: u.name } : null
}

export async function assignTicket(input: {
  actorId: string
  ticketId: string
  assigneeUserId: string | null
  now?: Date
}): Promise<Ticket> {
  const now = input.now ?? new Date()
  const actor = await requireActor(input.actorId)
  const id = await db.transaction(async (tx) => {
    const t = await supportWrite(tx, actor, input.ticketId)
    let assignee: { id: string; name: string } | null = null
    if (input.assigneeUserId) {
      assignee = await staffUser(tx, input.assigneeUserId)
      if (!assignee) {
        throw new SupportServiceError('The assignee must be an active support user.', 'SUPPORT_ASSIGNEE_NOT_STAFF')
      }
    }
    if ((t.assigneeUserId ?? null) === (assignee?.id ?? null)) return t.id
    await tx.update(supportTickets).set({ assigneeUserId: assignee?.id ?? null, updatedAt: now }).where(eq(supportTickets.id, t.id))
    await addEvent(tx, {
      ticketId: t.id,
      kind: 'assigned',
      visibility: 'internal',
      actorKind: 'staff',
      actor,
      field: 'assignee',
      oldValue: t.assigneeUserId ?? null,
      newValue: assignee ? { userId: assignee.id, name: assignee.name } : null,
      now,
    })
    if (assignee && t.state === 'new') {
      await applyState(tx, { ...t, assigneeUserId: assignee.id }, 'open', null, actor, 'staff', now)
    }
    await audit(tx, t, actor.id, 'support.assigned', { assigneeUserId: assignee?.id ?? null })
    return t.id
  })
  return buildTicket(actor, id, now)
}

// ---------------------------------------------------------------------------
// Links
// ---------------------------------------------------------------------------

export interface AddLinkInput {
  actorId: string
  ticketId: string
  kind: TicketLinkKind
  targetType: TicketLinkTargetType
  targetId?: string | null
  targetKey: string
  projectId?: string | null
  relation?: TicketLinkRelation
  now?: Date
}

/**
 * Support links a ticket to a Testlane record (the key as typed; no project check, no access implied), a Jira issue
 * (the key only; no Jira call) or another ticket (must exist). The same link twice returns the first one.
 */
export async function addLink(input: AddLinkInput): Promise<TicketLink> {
  const now = input.now ?? new Date()
  const actor = await requireActor(input.actorId)
  return db.transaction(async (tx) => {
    const t = await supportWrite(tx, actor, input.ticketId)
    let targetKey = input.targetKey.trim()
    let targetId = input.targetId ?? null
    if (input.kind === 'ticket') {
      const other = await findTicketRow(tx, targetKey)
      if (!other) throw new SupportServiceError(`No ticket ${targetKey}.`, 'SUPPORT_TICKET_NOT_FOUND')
      targetKey = ticketRef(other.number)
      targetId = other.id
    }
    const targetType: TicketLinkTargetType = input.kind === 'ticket' ? 'ticket' : input.kind === 'jira' ? 'jira_issue' : input.targetType
    const [existing] = await tx
      .select()
      .from(supportLinks)
      .where(
        and(
          eq(supportLinks.ticketId, t.id),
          eq(supportLinks.kind, input.kind),
          eq(supportLinks.targetType, targetType),
          eq(supportLinks.targetKey, targetKey),
        ),
      )
      .limit(1)
    if (existing) return toLink(existing)
    const row = {
      id: createId(),
      ticketId: t.id,
      kind: input.kind,
      targetType,
      targetId,
      targetKey,
      projectId: input.kind === 'testlane' ? (input.projectId ?? null) : null,
      relation: input.relation ?? 'related',
      createdBy: actor.id,
      createdAt: now,
    }
    await tx.insert(supportLinks).values(row)
    await addEvent(tx, {
      ticketId: t.id,
      kind: 'link_added',
      visibility: 'internal',
      actorKind: 'staff',
      actor,
      field: 'link',
      newValue: { kind: row.kind, targetType, targetKey, relation: row.relation },
      now,
    })
    await tx.update(supportTickets).set({ updatedAt: now }).where(eq(supportTickets.id, t.id))
    await audit(tx, t, actor.id, 'support.link_added', { kind: row.kind, targetType, targetKey })
    return toLink(row as SupportLinkRow)
  })
}

export async function removeLink(input: { actorId: string; ticketId: string; linkId: string; now?: Date }): Promise<void> {
  const now = input.now ?? new Date()
  const actor = await requireActor(input.actorId)
  await db.transaction(async (tx) => {
    const t = await supportWrite(tx, actor, input.ticketId)
    const [link] = await tx
      .select()
      .from(supportLinks)
      .where(and(eq(supportLinks.id, input.linkId), eq(supportLinks.ticketId, t.id)))
      .limit(1)
    if (!link) throw new SupportServiceError('Link not found.', 'SUPPORT_LINK_NOT_FOUND')
    await tx.delete(supportLinks).where(eq(supportLinks.id, link.id))
    await addEvent(tx, {
      ticketId: t.id,
      kind: 'link_removed',
      visibility: 'internal',
      actorKind: 'staff',
      actor,
      field: 'link',
      oldValue: { kind: link.kind, targetType: link.targetType, targetKey: link.targetKey, relation: link.relation },
      now,
    })
    await tx.update(supportTickets).set({ updatedAt: now }).where(eq(supportTickets.id, t.id))
    await audit(tx, t, actor.id, 'support.link_removed', { kind: link.kind, targetType: link.targetType, targetKey: link.targetKey })
  })
}

// ---------------------------------------------------------------------------
// RCA
// ---------------------------------------------------------------------------

/** Support drafts an RCA: an internal `rca_draft` event, never shown to the reporter until a lead approves it. */
export async function draftRca(input: { actorId: string; ticketId: string; body: string; now?: Date }): Promise<TicketEvent> {
  const now = input.now ?? new Date()
  const actor = await requireActor(input.actorId)
  return db.transaction(async (tx) => {
    const t = await supportWrite(tx, actor, input.ticketId)
    const e = await addEvent(tx, {
      ticketId: t.id,
      kind: 'rca_draft',
      visibility: 'internal',
      actorKind: 'staff',
      actor,
      body: input.body,
      now,
    })
    await tx.update(supportTickets).set({ updatedAt: now }).where(eq(supportTickets.id, t.id))
    await audit(tx, t, actor.id, 'support.rca_drafted', { eventId: e.id })
    return toEvent(e)
  })
}

/** A lead approves a pending RCA draft: one public `rca` event with the draft's body. */
export async function approveRca(input: { actorId: string; ticketId: string; eventId: string; now?: Date }): Promise<TicketEvent> {
  const now = input.now ?? new Date()
  const actor = await requireActor(input.actorId)
  let ticketId = ''
  const result = await db.transaction(async (tx) => {
    const t = await supportWrite(tx, actor, input.ticketId)
    ticketId = t.id
    if (!actor.support?.lead) throw new SupportServiceError('Only a support lead can approve an RCA.', 'SUPPORT_LEAD_REQUIRED')
    const [draft] = await tx
      .select()
      .from(supportEvents)
      .where(and(eq(supportEvents.id, input.eventId), eq(supportEvents.ticketId, t.id)))
      .limit(1)
    const [published] = draft
      ? await tx
          .select({ id: supportEvents.id })
          .from(supportEvents)
          .where(and(eq(supportEvents.ticketId, t.id), eq(supportEvents.approvedEventId, draft.id)))
          .limit(1)
      : []
    if (!draft || draft.kind !== 'rca_draft' || published) {
      throw new SupportServiceError('That RCA draft is not waiting for approval.', 'SUPPORT_RCA_NOT_PENDING')
    }
    const e = await addEvent(tx, {
      ticketId: t.id,
      kind: 'rca',
      visibility: 'public',
      actorKind: 'staff',
      actor,
      body: draft.body,
      approvedEventId: draft.id,
      now,
    })
    await tx.update(supportTickets).set({ updatedAt: now }).where(eq(supportTickets.id, t.id))
    await audit(tx, t, actor.id, 'support.rca_approved', { draftEventId: draft.id, eventId: e.id })
    return toEvent(e)
  })
  await notifySupportEvent({ kind: 'rca_approved', body: result.body }, ticketId, actor.id)
  return result
}

// ---------------------------------------------------------------------------
// Lists and queues
// ---------------------------------------------------------------------------

export { SUPPORT_QUEUES }

export interface ListTicketsInput {
  actorId: string
  scope?: SupportScope
  queue?: SupportQueue
  state?: TicketState[]
  q?: string
  cursor?: string | null
  limit?: number
  now?: Date
}

type Cursor = { u?: string; r?: string; i?: string; o?: number }

function encodeCursor(c: Cursor): string {
  return Buffer.from(JSON.stringify(c)).toString('base64url')
}

function decodeCursor(s: string | null | undefined): Cursor | null {
  if (!s) return null
  try {
    const v = JSON.parse(Buffer.from(s, 'base64url').toString('utf8')) as Cursor
    return v && typeof v === 'object' ? v : null
  } catch {
    return null
  }
}

const OPEN_STATES: TicketState[] = ['new', 'open', 'waiting']

function queueWhere(queue: SupportQueue, actor: SupportActor): SQL | undefined {
  switch (queue) {
    case 'new':
      return eq(supportTickets.state, 'new')
    case 'mine':
      return and(eq(supportTickets.assigneeUserId, actor.id), inArray(supportTickets.state, ['new', 'open', 'waiting', 'resolved']))
    case 'my_tier':
      return and(eq(supportTickets.tier, actor.support!.tier), inArray(supportTickets.state, OPEN_STATES))
    case 'waiting':
      return eq(supportTickets.state, 'waiting')
    case 'resolved':
      return eq(supportTickets.state, 'resolved')
    case 'breaching_soon':
      return inArray(supportTickets.state, OPEN_STATES)
  }
}

function isBreachingSoon(item: TicketListItem): boolean {
  const near = (c: SlaClock) => c.state !== 'met' && c.state !== 'none' && (c.state === 'breached' || (c.percentUsed ?? 0) >= 75)
  return near(item.sla.firstResponse) || near(item.sla.resolution)
}

function earliestDue(item: TicketListItem): number {
  const dues = [item.sla.firstResponse, item.sla.resolution]
    .filter((c) => c.state !== 'met' && c.state !== 'none' && c.dueAt)
    .map((c) => Date.parse(c.dueAt!))
  return dues.length ? Math.min(...dues) : Number.MAX_SAFE_INTEGER
}

/**
 * Tickets in the actor's view. `scope` `mine` (default) = reported by the actor; `org` = the effective org's
 * (org viewers); `all` = every ticket (support). A `queue` (support only) implies `all`. Lists order by
 * `updated_at` desc; `resolved` oldest resolved first; `breaching_soon` by the earlier due time. `counts` (per
 * queue) only for support.
 */
export async function listTickets(input: ListTicketsInput): Promise<{
  tickets: TicketListItem[]
  nextCursor: string | null
  counts?: SupportQueueCounts
}> {
  const now = input.now ?? new Date()
  const actor = await requireActor(input.actorId)
  const isSupport = actor.support !== null
  const limit = Math.min(Math.max(1, input.limit ?? SUPPORT_LIMITS.listLimitDefault), SUPPORT_LIMITS.listLimitMax)
  const scope: SupportScope = input.queue ? 'all' : (input.scope ?? 'mine')
  if ((scope === 'all' || input.queue) && !isSupport) throw staffRequired()
  if (scope === 'org' && !actor.isOrgViewer && !isSupport) {
    throw new InsufficientPermissionsError("Only an organisation's Administrators can list its tickets.")
  }

  // Backstop for the scheduler: close what is due before listing it.
  await closeDueResolvedTickets({ now })

  const conds: (SQL | undefined)[] = []
  if (scope === 'mine') conds.push(eq(supportTickets.reporterUserId, actor.id))
  if (scope === 'org') conds.push(eq(supportTickets.orgId, actor.orgId))
  if (input.queue) conds.push(queueWhere(input.queue, actor))
  if (input.state?.length) conds.push(inArray(supportTickets.state, input.state))
  const q = input.q?.trim()
  if (q) {
    const n = parseTicketRef(q)
    const like = sql`${supportTickets.summary} LIKE ${`%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`}`
    conds.push(n !== null ? or(eq(supportTickets.number, n), like) : like)
  }

  const cursor = decodeCursor(input.cursor)
  let tickets: TicketListItem[]
  let nextCursor: string | null = null

  if (input.queue === 'breaching_soon') {
    // Worked out here over the non-final tickets (hundreds, not thousands): one query, one for their pauses.
    const rows = await baseListQuery(db).where(and(...conds))
    const pauses = await pausesFor(db, rows.map((r) => r.t.id))
    const all = rows
      .map((r) => toListItem(r, pauses.get(r.t.id), now))
      .filter(isBreachingSoon)
      .sort((a, b) => earliestDue(a) - earliestDue(b) || a.id.localeCompare(b.id))
    const offset = Math.max(0, Number(cursor?.o ?? 0) || 0)
    tickets = all.slice(offset, offset + limit)
    if (offset + limit < all.length) nextCursor = encodeCursor({ o: offset + limit })
  } else {
    const resolvedOrder = input.queue === 'resolved'
    if (cursor?.i) {
      if (resolvedOrder && cursor.r) {
        const r = new Date(cursor.r)
        conds.push(or(gt(supportTickets.resolvedAt, r), and(eq(supportTickets.resolvedAt, r), gt(supportTickets.id, cursor.i))))
      } else if (cursor.u) {
        const u = new Date(cursor.u)
        conds.push(or(lt(supportTickets.updatedAt, u), and(eq(supportTickets.updatedAt, u), lt(supportTickets.id, cursor.i))))
      }
    }
    const rows = await baseListQuery(db)
      .where(and(...conds))
      .orderBy(
        ...(resolvedOrder
          ? [asc(supportTickets.resolvedAt), asc(supportTickets.id)]
          : [desc(supportTickets.updatedAt), desc(supportTickets.id)]),
      )
      .limit(limit + 1)
    const page = rows.slice(0, limit)
    const pauses = await pausesFor(db, page.map((r) => r.t.id))
    tickets = page.map((r) => toListItem(r, pauses.get(r.t.id), now))
    if (rows.length > limit) {
      const last = page[page.length - 1]!.t
      nextCursor = encodeCursor(
        resolvedOrder ? { r: last.resolvedAt?.toISOString(), i: last.id } : { u: last.updatedAt.toISOString(), i: last.id },
      )
    }
  }

  if (!isSupport) return { tickets, nextCursor }
  return { tickets, nextCursor, counts: await queueCounts(actor, now) }
}

async function queueCounts(actor: SupportActor, now: Date): Promise<SupportQueueCounts> {
  const tier = actor.support!.tier
  const [c] = await db
    .select({
      new: sql<number>`SUM(${supportTickets.state} = 'new')`.mapWith(Number),
      mine: sql<number>`SUM(${supportTickets.assigneeUserId} = ${actor.id} AND ${supportTickets.state} IN ('new','open','waiting','resolved'))`.mapWith(Number),
      myTier: sql<number>`SUM(${supportTickets.tier} = ${tier} AND ${supportTickets.state} IN ('new','open','waiting'))`.mapWith(Number),
      waiting: sql<number>`SUM(${supportTickets.state} = 'waiting')`.mapWith(Number),
      resolved: sql<number>`SUM(${supportTickets.state} = 'resolved')`.mapWith(Number),
    })
    .from(supportTickets)
  const open = await baseListQuery(db).where(inArray(supportTickets.state, OPEN_STATES))
  const pauses = await pausesFor(db, open.map((r) => r.t.id))
  const breaching = open.filter((r) => isBreachingSoon(toListItem(r, pauses.get(r.t.id), now))).length
  return {
    new: c?.new ?? 0,
    mine: c?.mine ?? 0,
    my_tier: c?.myTier ?? 0,
    waiting: c?.waiting ?? 0,
    breaching_soon: breaching,
    resolved: c?.resolved ?? 0,
  }
}

// ---------------------------------------------------------------------------
// Staff and the support flag
// ---------------------------------------------------------------------------

/** Every active user who counts as support, in every org (support only). Super Admins count (SE, lead). */
export async function listStaff(input: { actorId: string }): Promise<SupportStaffMember[]> {
  const actor = await requireActor(input.actorId)
  if (!actor.support) throw staffRequired()
  const rows = await db
    .select({
      id: users.id,
      name: users.name,
      email: users.email,
      isActive: users.isActive,
      level: roleDefinitions.level,
      supportTier: users.supportTier,
      supportLead: users.supportLead,
    })
    .from(users)
    .innerJoin(roleDefinitions, eq(roleDefinitions.id, users.roleDefinitionId))
    .where(and(eq(users.isActive, true), or(sql`${users.supportTier} IS NOT NULL`, eq(roleDefinitions.level, 0))))
    .orderBy(asc(users.name))
  const out: SupportStaffMember[] = []
  for (const r of rows) {
    const s = effectiveSupport({ isActive: r.isActive, roleLevel: r.level, supportTier: r.supportTier, supportLead: r.supportLead })
    if (s) out.push({ id: r.id, name: r.name, email: r.email, tier: s.tier, lead: s.lead })
  }
  return out
}

/** A Super Admin sets or clears a user's support flag (any org's user). Audited as `user.support_changed`. */
export async function setUserSupport(input: {
  actorId: string
  userId: string
  /** Left out: keeps the stored tier. */
  tier?: SupportTier | null
  /** Left out: keeps the stored lead marker. */
  lead?: boolean
}): Promise<{ userId: string; tier: SupportTier | null; lead: boolean }> {
  const access = await getActorOrgAccess(input.actorId)
  if (!access?.isActive || !access.isSuperAdmin) {
    throw new SupportServiceError('Only a Super Admin can set the support flag.', 'SUPPORT_SUPER_ADMIN_REQUIRED')
  }
  if (input.lead && input.tier === null) {
    throw new SupportServiceError('A support lead needs a tier (SDA or SE).', 'SUPPORT_LEAD_NEEDS_TIER')
  }
  return db.transaction(async (tx) => {
    const [target] = await tx
      .select({ id: users.id, orgId: users.orgId, supportTier: users.supportTier, supportLead: users.supportLead })
      .from(users)
      .where(eq(users.id, input.userId))
      .limit(1)
      .for('update')
    if (!target) throw new UserServiceError('User not found.', 'USER_NOT_FOUND')
    // N-WI-22 (!302 review): a field the caller left out keeps its stored value. Clearing the tier clears the lead.
    const tier = input.tier !== undefined ? input.tier : (target.supportTier ?? null)
    const lead = tier === null ? false : input.lead !== undefined ? input.lead : target.supportLead
    if (input.lead && tier === null) {
      throw new SupportServiceError('A support lead needs a tier (SDA or SE).', 'SUPPORT_LEAD_NEEDS_TIER')
    }
    const next = { tier, lead }
    const before = { tier: target.supportTier ?? null, lead: target.supportLead }
    if (before.tier !== next.tier || before.lead !== next.lead) {
      await tx.update(users).set({ supportTier: next.tier, supportLead: next.lead }).where(eq(users.id, target.id))
      await recordAudit(
        {
          orgId: target.orgId,
          projectId: null,
          entityType: 'user',
          entityId: target.id,
          action: 'user.support_changed',
          actorId: input.actorId,
          oldValue: before,
          newValue: next,
        },
        tx,
      )
    }
    return { userId: target.id, tier: next.tier, lead: next.lead }
  })
}
