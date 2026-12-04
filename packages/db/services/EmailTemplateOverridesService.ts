/**
 * EmailTemplateOverridesService.ts
 * Testlane — org-scoped email template customization (Mail Phase 5 task-02 / BUG-122)
 *
 * DB values override the {{variable}} defaults when present. Save validates
 * required/unknown variables and stores null when the submitted text matches
 * the default (so "save without edits" does not create an override row).
 */
import { eq, and } from 'drizzle-orm'
import {
  emailTemplateOverrides,
  type EmailTemplateOverrides,
  type NewEmailTemplateOverrides,
} from '../schema'
import { db } from '../src/index'
import { createId } from '../src/utils/id'
import { recordAudit } from './AuditService'
import { getActorOrgAccess, isOrgAdminLevel } from '../src/rbac/assert-min-role'
import {
  EMAIL_TEMPLATE_KEYS,
  allowedVariablesFor,
  extractTemplateVariables,
  getEmailTemplateDefault,
  linkOnlyOnOwnLines,
  listEmailTemplateDefaults,
  requiredVariablesFor,
  templateHasVariable,
  type EmailTemplateDefaultSpec,
  type EmailTemplateKey,
} from './email-templates'

export type EmailTemplateOverridesErrorCode =
  | 'INSUFFICIENT_PERMISSIONS'
  | 'INVALID_TEMPLATE_KEY'
  | 'VALIDATION_ERROR'

export class EmailTemplateOverridesServiceError extends Error {
  constructor(
    message: string,
    public readonly code: EmailTemplateOverridesErrorCode,
  ) {
    super(message)
    this.name = 'EmailTemplateOverridesServiceError'
  }
}

export interface EmailTemplateOverrideSummary {
  id: string | null
  templateKey: EmailTemplateKey
  customSubject: string | null
  customBody: string | null
  updatedAt: Date | null
}

export interface UpdateEmailTemplateOverrideInput {
  actorId: string
  templateKey: EmailTemplateKey
  customSubject: string | null
  customBody: string | null
}

const REQUIRED_BODY_MESSAGES: Partial<Record<EmailTemplateKey, string>> = {
  'auth.invite':
    'Body must include {{link}} — without it recipients can\'t set their password',
  'auth.invite-sso':
    'Body must include {{loginUrl}} — without it recipients can\'t sign in',
  'auth.password_reset':
    'Body must include {{link}} — without it recipients can\'t reset their password',
  'report.share':
    'Body must include {{link}} — without it recipients can\'t open the shared report',
}

async function assertGlobalAdmin(actorId: string): Promise<{ orgId: string }> {
  const actor = await getActorOrgAccess(actorId)

  if (!actor?.isActive || !isOrgAdminLevel(actor.level)) {
    throw new EmailTemplateOverridesServiceError(
      'Insufficient permissions for this action.',
      'INSUFFICIENT_PERMISSIONS',
    )
  }
  return { orgId: actor.orgId }
}

function assertValidTemplateKey(key: string): asserts key is EmailTemplateKey {
  if (!(EMAIL_TEMPLATE_KEYS as string[]).includes(key)) {
    throw new EmailTemplateOverridesServiceError(
      `Invalid template key: ${key}`,
      'INVALID_TEMPLATE_KEY',
    )
  }
}

function toSummary(
  row: EmailTemplateOverrides | undefined,
  templateKey: EmailTemplateKey,
): EmailTemplateOverrideSummary {
  return {
    id: row?.id ?? null,
    templateKey: row?.templateKey ?? templateKey,
    customSubject: row?.customSubject ?? null,
    customBody: row?.customBody ?? null,
    updatedAt: row?.updatedAt ?? null,
  }
}

async function getRowForOrgAndTemplate(
  orgId: string,
  templateKey: EmailTemplateKey,
): Promise<EmailTemplateOverrides | undefined> {
  const [row] = await db
    .select()
    .from(emailTemplateOverrides)
    .where(
      and(
        eq(emailTemplateOverrides.orgId, orgId),
        eq(emailTemplateOverrides.templateKey, templateKey),
      ),
    )
    .limit(1)
  return row
}

function validateTemplateFields(
  templateKey: EmailTemplateKey,
  customSubject: string | null,
  customBody: string | null,
): { customSubject: string | null; customBody: string | null } {
  const spec = getEmailTemplateDefault(templateKey)
  const allowed = new Set(allowedVariablesFor(templateKey))

  let subject = customSubject?.trim() || null
  let body = customBody?.trim() || null

  for (const field of [
    { label: 'Subject', value: subject },
    { label: 'Body', value: body },
  ]) {
    if (!field.value) continue
    const used = extractTemplateVariables(field.value)
    const unknown = used.filter((n) => !allowed.has(n))
    if (unknown.length > 0) {
      const unk = unknown.map((n) => `{{${n}}}`).join(', ')
      const allow = [...allowed].map((n) => `{{${n}}}`).join(', ')
      throw new EmailTemplateOverridesServiceError(
        `${field.label} has unknown variable${unknown.length > 1 ? 's' : ''} ${unk}. Allowed: ${allow}`,
        'VALIDATION_ERROR',
      )
    }
  }

  // BUG-286: the one-time link only ever appears as Testlane's button, never inside other text or the subject.
  if (allowed.has('link')) {
    if (subject && templateHasVariable(subject, 'link')) {
      throw new EmailTemplateOverridesServiceError("The subject can't include {{link}}.", 'VALIDATION_ERROR')
    }
    if (body && !linkOnlyOnOwnLines(body)) {
      throw new EmailTemplateOverridesServiceError(
        "{{link}} must be on a line of its own: it becomes the button, and can't be part of other text.",
        'VALIDATION_ERROR',
      )
    }
  }

  if (body) {
    for (const req of requiredVariablesFor(templateKey)) {
      if (!templateHasVariable(body, req)) {
        throw new EmailTemplateOverridesServiceError(
          REQUIRED_BODY_MESSAGES[templateKey] ??
            `Body must include {{${req}}}`,
          'VALIDATION_ERROR',
        )
      }
    }
  }

  // Saving an untouched default → store null (no override row noise)
  if (subject !== null && subject === spec.defaultSubject.trim()) {
    subject = null
  }
  if (body !== null && body === spec.defaultBody.trim()) {
    body = null
  }

  return { customSubject: subject, customBody: body }
}

export async function getEmailTemplateOverride(
  actorId: string,
  templateKey: EmailTemplateKey,
): Promise<EmailTemplateOverrideSummary> {
  assertValidTemplateKey(templateKey)
  const { orgId } = await assertGlobalAdmin(actorId)
  const row = await getRowForOrgAndTemplate(orgId, templateKey)
  return toSummary(row, templateKey)
}

export async function getAllEmailTemplateOverrides(
  actorId: string,
): Promise<EmailTemplateOverrideSummary[]> {
  const { orgId } = await assertGlobalAdmin(actorId)
  const rows = await db
    .select()
    .from(emailTemplateOverrides)
    .where(eq(emailTemplateOverrides.orgId, orgId))
  return rows.map((row) => toSummary(row, row.templateKey as EmailTemplateKey))
}

export async function getEmailTemplateDefaultsCatalog(
  actorId: string,
): Promise<EmailTemplateDefaultSpec[]> {
  await assertGlobalAdmin(actorId)
  return listEmailTemplateDefaults()
}

export async function updateEmailTemplateOverride(
  input: UpdateEmailTemplateOverrideInput,
): Promise<EmailTemplateOverrideSummary> {
  assertValidTemplateKey(input.templateKey)
  const { orgId } = await assertGlobalAdmin(input.actorId)
  const existing = await getRowForOrgAndTemplate(orgId, input.templateKey)

  const { customSubject, customBody } = validateTemplateFields(
    input.templateKey,
    input.customSubject,
    input.customBody,
  )

  // Both null and no existing row → nothing to store
  if (!customSubject && !customBody && !existing) {
    return toSummary(undefined, input.templateKey)
  }

  // Both null and existing row → delete (equivalent to reset)
  if (!customSubject && !customBody && existing) {
    await db
      .delete(emailTemplateOverrides)
      .where(eq(emailTemplateOverrides.id, existing.id))
    await recordAudit({
      orgId,
      projectId: null,
      entityType: 'email_template_override',
      entityId: existing.id,
      action: 'email_template_override.reset',
      actorId: input.actorId,
      oldValue: {
        templateKey: existing.templateKey,
        customSubject: existing.customSubject,
        customBody: existing.customBody,
      },
      newValue: null,
    })
    return toSummary(undefined, input.templateKey)
  }

  const values: Partial<NewEmailTemplateOverrides> = {
    customSubject,
    customBody,
    updatedBy: input.actorId,
    updatedAt: new Date(),
  }

  let id: string
  if (existing) {
    id = existing.id
    await db
      .update(emailTemplateOverrides)
      .set(values)
      .where(eq(emailTemplateOverrides.id, existing.id))
  } else {
    id = createId()
    await db.insert(emailTemplateOverrides).values({
      id,
      orgId,
      templateKey: input.templateKey,
      customSubject,
      customBody,
      updatedBy: input.actorId,
    })
  }

  await recordAudit({
    orgId,
    projectId: null,
    entityType: 'email_template_override',
    entityId: id,
    action: 'email_template_override.updated',
    actorId: input.actorId,
    oldValue: existing
      ? {
          templateKey: existing.templateKey,
          customSubject: existing.customSubject,
          customBody: existing.customBody,
        }
      : null,
    newValue: {
      templateKey: input.templateKey,
      customSubject,
      customBody,
    },
  })

  return toSummary(await getRowForOrgAndTemplate(orgId, input.templateKey), input.templateKey)
}

/**
 * Delete the org override for a key (reset to Testlane default). No-op if none.
 */
export async function resetEmailTemplateOverride(
  actorId: string,
  templateKey: EmailTemplateKey,
): Promise<EmailTemplateOverrideSummary> {
  assertValidTemplateKey(templateKey)
  const { orgId } = await assertGlobalAdmin(actorId)
  const existing = await getRowForOrgAndTemplate(orgId, templateKey)
  if (!existing) {
    return toSummary(undefined, templateKey)
  }

  await db
    .delete(emailTemplateOverrides)
    .where(eq(emailTemplateOverrides.id, existing.id))

  await recordAudit({
    orgId,
    projectId: null,
    entityType: 'email_template_override',
    entityId: existing.id,
    action: 'email_template_override.reset',
    actorId,
    oldValue: {
      templateKey: existing.templateKey,
      customSubject: existing.customSubject,
      customBody: existing.customBody,
    },
    newValue: null,
  })

  return toSummary(undefined, templateKey)
}

/**
 * System resolver for email rendering. Returns the override row for a given
 * template key in the current organisation, or undefined if no override exists.
 */
export async function loadEmailTemplateOverride(
  orgId: string,
  templateKey: EmailTemplateKey,
): Promise<EmailTemplateOverrides | undefined> {
  return getRowForOrgAndTemplate(orgId, templateKey)
}
