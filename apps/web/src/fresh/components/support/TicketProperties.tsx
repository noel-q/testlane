'use client'

import { useState, type ReactNode } from 'react'
import {
  PRIORITIES,
  SUPPORT_CATEGORIES,
  SUPPORT_CATEGORY_KEYS,
  SUPPORT_SUBCATEGORIES,
  SUPPORT_SUBCATEGORY_KEYS,
  type AddTicketLinkBody,
  type Impact,
  type Priority,
  type SupportCategory,
  type SupportContextV1,
  type SupportStaffMember,
  type SupportSubcategory,
  type SupportTier,
  type Ticket,
  type UpdateTicketBody,
} from './desk-api'
import {
  categoryLabel,
  IMPACT_LABELS,
  KIND_LABELS,
  priorityFor,
  testlaneTargetType,
  subcategoryLabel,
  TAG_MAX,
  TAG_MAX_LENGTH,
  TIER_LABELS,
  URGENCY_LABELS,
} from './desk-rules'

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="tp-row">
      <div className="tp-label">{label}</div>
      <div className="tp-value">{children}</div>
    </div>
  )
}

function when(iso: string | null): string {
  return iso ? new Date(iso).toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—'
}

/**
 * The context the reporter's browser recorded, as text only: never HTML and never a link, so a
 * recorded path can't carry anything (N-WI-22 pitfall: secrets in the context recorder).
 */
function ContextView({ context }: { context: SupportContextV1 | null }) {
  if (!context) return <div className="tp-muted">None recorded</div>
  const records = Object.entries(context.records)
    .filter(([, v]) => v)
    .map(([k, v]) => `${k}: ${v}`)
    .join(' · ')
  const lines: [string, string][] = [
    ['Page', `${context.route.path}${context.route.module ? ` (${context.route.module})` : ''}`],
    ['Records', records || '—'],
    ['Role', context.role ?? '—'],
    ['Build', context.build ?? '—'],
    ['Browser', context.browser ?? '—'],
    ['Viewport', context.viewport ?? '—'],
    ['Captured', when(context.capturedAt)],
  ]
  return (
    <div className="tp-context" data-testid="ticket-context">
      <dl>
        {lines.map(([k, v]) => (
          <div key={k} className="tp-ctx-row">
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
      {context.errors.length ? (
        <>
          <div className="tp-ctx-hd">Errors</div>
          <ul className="tp-ctx-list">
            {context.errors.map((e, i) => (
              <li key={i}>{e.message}</li>
            ))}
          </ul>
        </>
      ) : null}
      {context.failedCalls.length ? (
        <>
          <div className="tp-ctx-hd">Failed calls</div>
          <ul className="tp-ctx-list">
            {context.failedCalls.map((c, i) => (
              <li key={i}>
                {c.method} {c.path} → {String(c.status)}
                {c.code ? ` ${c.code}` : ''}
                {c.requestId ? ` (request ${c.requestId})` : ''}
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </div>
  )
}

/** N-WI-22: the ticket's properties panel (triage fields, tier, assignee, tags, links, reporter, context). */
export function TicketProperties({
  ticket,
  staff,
  meId,
  busy,
  onUpdate,
  onAssign,
  onAddLink,
  onRemoveLink,
}: {
  ticket: Ticket
  staff: SupportStaffMember[]
  meId: string | null
  busy: boolean
  onUpdate: (body: UpdateTicketBody) => void
  onAssign: (userId: string | null) => void
  onAddLink: (body: AddTicketLinkBody) => Promise<boolean>
  onRemoveLink: (linkId: string) => void
}) {
  const editable = ticket.allowed.triage && !busy
  const [tag, setTag] = useState('')
  const [linkKind, setLinkKind] = useState<AddTicketLinkBody['kind']>('testlane')
  const [linkKey, setLinkKey] = useState('')
  const mine = ticket.assignee?.userId === meId
  const matrix = priorityFor(ticket.urgency, ticket.impact)
  const staffOptions = ticket.assignee && !staff.some((s) => s.id === ticket.assignee?.userId)
    ? [...staff, { id: ticket.assignee.userId, name: ticket.assignee.name, email: '', tier: ticket.tier, lead: false }]
    : staff

  function addTag() {
    const t = tag.trim().slice(0, TAG_MAX_LENGTH)
    if (!t || ticket.tags.includes(t) || ticket.tags.length >= TAG_MAX) return
    onUpdate({ tags: [...ticket.tags, t] })
    setTag('')
  }

  async function addLink() {
    const key = linkKey.trim()
    if (!key) return
    const body: AddTicketLinkBody =
      linkKind === 'jira'
        ? { kind: 'jira', targetType: 'jira_issue', targetKey: key.toUpperCase() }
        : linkKind === 'ticket'
          ? { kind: 'ticket', targetType: 'ticket', targetKey: key.toUpperCase() }
          : { kind: 'testlane', targetType: testlaneTargetType(key), targetKey: key.toUpperCase() }
    if (await onAddLink(body)) setLinkKey('')
  }

  return (
    <aside className="tp" aria-label="Ticket properties">
      <Row label="Kind">{KIND_LABELS[ticket.kind]}</Row>
      <Row label="How bad">{URGENCY_LABELS[ticket.urgency]}</Row>
      <Row label="Impact">
        <select
          aria-label="Impact"
          className="admin-select tp-select"
          value={ticket.impact}
          disabled={!editable}
          onChange={(e) => onUpdate({ impact: e.target.value as Impact })}
        >
          {(Object.keys(IMPACT_LABELS) as Impact[]).map((i) => (
            <option key={i} value={i}>{IMPACT_LABELS[i]}</option>
          ))}
        </select>
      </Row>
      <Row label="Priority">
        <div className="tp-inline">
          <select
            aria-label="Priority"
            className="admin-select tp-select"
            value={ticket.priorityOverridden ? ticket.priority : 'matrix'}
            disabled={!editable}
            onChange={(e) => onUpdate({ priority: e.target.value === 'matrix' ? null : (e.target.value as Priority) })}
          >
            <option value="matrix">From urgency × impact ({matrix})</option>
            {PRIORITIES.map((p) => (
              <option key={p} value={p}>{p}</option>
            ))}
          </select>
          <span className="tp-priority" data-testid="ticket-priority">{ticket.priority}</span>
          {ticket.priorityOverridden ? <span className="tp-flag">overridden</span> : null}
        </div>
      </Row>
      <Row label="Category">
        {/* A fixed list (Noel, 2026-11-25): the label shows, the key is sent. */}
        <select
          aria-label="Category"
          className="admin-select tp-select"
          value={ticket.category ?? ''}
          disabled={!editable}
          title={ticket.category ? SUPPORT_CATEGORIES[ticket.category]?.covers : undefined}
          onChange={(e) => onUpdate({ category: (e.target.value || null) as SupportCategory | null })}
        >
          <option value="">None</option>
          {SUPPORT_CATEGORY_KEYS.map((k) => (
            <option key={k} value={k}>{SUPPORT_CATEGORIES[k].label}</option>
          ))}
          {ticket.category && !(ticket.category in SUPPORT_CATEGORIES) ? <option value={ticket.category}>{categoryLabel(ticket.category)}</option> : null}
        </select>
      </Row>
      <Row label="Subcategory">
        <select
          aria-label="Subcategory"
          className="admin-select tp-select"
          value={ticket.subcategory ?? ''}
          disabled={!editable}
          onChange={(e) => onUpdate({ subcategory: (e.target.value || null) as SupportSubcategory | null })}
        >
          <option value="">None</option>
          {SUPPORT_SUBCATEGORY_KEYS.map((k) => (
            <option key={k} value={k}>{SUPPORT_SUBCATEGORIES[k].label}</option>
          ))}
          {ticket.subcategory && !(ticket.subcategory in SUPPORT_SUBCATEGORIES) ? <option value={ticket.subcategory}>{subcategoryLabel(ticket.subcategory)}</option> : null}
        </select>
      </Row>
      <Row label="Tier">
        <select
          aria-label="Tier"
          className="admin-select tp-select"
          value={ticket.tier}
          disabled={!editable}
          onChange={(e) => onUpdate({ tier: e.target.value as SupportTier })}
        >
          <option value="sda">{TIER_LABELS.sda}</option>
          <option value="se">{TIER_LABELS.se}</option>
        </select>
      </Row>
      <Row label="Assignee">
        <div className="tp-inline">
          <select
            aria-label="Assignee"
            className="admin-select tp-select"
            value={ticket.assignee?.userId ?? ''}
            disabled={!editable}
            onChange={(e) => onAssign(e.target.value || null)}
          >
            <option value="">Unassigned</option>
            {staffOptions.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name} ({TIER_LABELS[s.tier]}{s.lead ? ', lead' : ''})
              </option>
            ))}
          </select>
          {!mine && meId && editable ? (
            <button type="button" className="btn btn-p" onClick={() => onAssign(meId)}>
              Pick up
            </button>
          ) : null}
        </div>
      </Row>
      <Row label="Tags">
        <div className="tp-tags">
          {ticket.tags.map((t) => (
            <span key={t} className="tp-tag">
              {t}
              {editable ? (
                <button type="button" aria-label={`Remove tag ${t}`} onClick={() => onUpdate({ tags: ticket.tags.filter((x) => x !== t) })}>
                  ×
                </button>
              ) : null}
            </span>
          ))}
          {editable && ticket.tags.length < TAG_MAX ? (
            <input
              aria-label="Add a tag"
              className="admin-inp tp-inp tp-tag-inp"
              placeholder="Add tag"
              maxLength={TAG_MAX_LENGTH}
              value={tag}
              onChange={(e) => setTag(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  addTag()
                }
              }}
            />
          ) : null}
        </div>
      </Row>
      <Row label="Links">
        <ul className="tp-links">
          {ticket.links.map((l) => (
            <li key={l.id}>
              {/* A key, not a link into a project: a ticket grants no access to the record. */}
              <span className="tp-link-key">{l.targetKey}</span>
              <span className="tp-muted">
                {l.kind === 'jira' ? 'Jira' : l.kind === 'ticket' ? 'Ticket' : l.targetType.replace('_', ' ')}
                {l.relation !== 'related' ? ` · ${l.relation.replace(/_/g, ' ')}` : ''}
              </span>
              {editable ? (
                <button type="button" className="tp-x" aria-label={`Remove link ${l.targetKey}`} onClick={() => onRemoveLink(l.id)}>
                  ×
                </button>
              ) : null}
            </li>
          ))}
          {ticket.links.length === 0 ? <li className="tp-muted">None</li> : null}
        </ul>
        {editable ? (
          <div className="tp-inline tp-link-add">
            <select aria-label="Link type" className="admin-select tp-select-sm" value={linkKind} onChange={(e) => setLinkKind(e.target.value as AddTicketLinkBody['kind'])}>
              <option value="testlane">Testlane record</option>
              <option value="jira">Jira issue</option>
              <option value="ticket">Ticket</option>
            </select>
            <input
              aria-label="Key to link"
              className="admin-inp tp-inp"
              placeholder={linkKind === 'jira' ? 'TESTLANE-123' : linkKind === 'ticket' ? 'SUP-4' : 'TR-12'}
              value={linkKey}
              onChange={(e) => setLinkKey(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void addLink()
              }}
            />
            <button type="button" className="btn" onClick={() => void addLink()} disabled={!linkKey.trim()}>
              Add
            </button>
          </div>
        ) : null}
      </Row>
      <div className="tp-sep" />
      <Row label="Reporter">
        <div>{ticket.reporter.name}</div>
        <div className="tp-muted">{ticket.reporter.email}</div>
        <div className="tp-muted">{ticket.orgName ?? 'No organisation'}</div>
      </Row>
      <Row label="Created">{when(ticket.createdAt)}</Row>
      <Row label="Updated">{when(ticket.updatedAt)}</Row>
      <div className="tp-sep" />
      <div className="tp-label">Context</div>
      <ContextView context={ticket.context} />
    </aside>
  )
}
