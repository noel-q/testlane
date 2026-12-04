/**
 * PasswordExpiryService — Mail Phase 3 expiry-warning scan (MAIL-3 Part D).
 *
 * External schedulers hit POST /api/mail/scan-password-expiry. This module
 * finds active users inside the existing 14-day warning window who have not
 * yet been emailed for the current password cycle, enqueues
 * auth.password_expiry_warning, and stamps password_expiry_warned_at.
 *
 * Does not replace Mail Phase 2's in-app banner or login-time hard block.
 */

import { and, eq, isNull, ne } from 'drizzle-orm'
import { users } from '../schema'
import {
  isPasswordExpired,
  passwordExpiresInDays,
  PASSWORD_EXPIRY_MS,
} from '../src/auth/verify-credentials'
import { db } from '../src/index'
import { ids } from '../src/seed/ids'
import { enqueueEmail } from './EmailService'
import { renderEmailTemplate } from './email-templates'

const DEMO_ADMIN_USER_ID = ids.users.demoAdmin

export interface PasswordExpiryScanResult {
  scanned: number
  enqueued: number
  skippedAlreadyWarned: number
  skippedNotInWindow: number
}

function passwordAgeAnchor(passwordChangedAt: Date | null, createdAt: Date): Date {
  return passwordChangedAt ?? createdAt
}

export async function scanPasswordExpiryWarnings(now = new Date()): Promise<PasswordExpiryScanResult> {
  const rows = await db
    .select({
      id: users.id,
      orgId: users.orgId,
      name: users.name,
      email: users.email,
      createdAt: users.createdAt,
      passwordChangedAt: users.passwordChangedAt,
      passwordExpiryWarnedAt: users.passwordExpiryWarnedAt,
    })
    .from(users)
    .where(and(eq(users.isActive, true), ne(users.id, DEMO_ADMIN_USER_ID)))

  let enqueued = 0
  let skippedAlreadyWarned = 0
  let skippedNotInWindow = 0

  for (const row of rows) {
    if (isPasswordExpired(row.passwordChangedAt, row.createdAt, row.id, now)) {
      skippedNotInWindow += 1
      continue
    }

    const daysRemaining = passwordExpiresInDays(
      row.passwordChangedAt,
      row.createdAt,
      row.id,
      now,
    )
    if (daysRemaining === null || daysRemaining <= 0) {
      skippedNotInWindow += 1
      continue
    }

    if (row.passwordExpiryWarnedAt) {
      skippedAlreadyWarned += 1
      continue
    }

    const anchor = passwordAgeAnchor(row.passwordChangedAt, row.createdAt)
    const expiresAt = new Date(anchor.getTime() + PASSWORD_EXPIRY_MS)

    const rendered = await renderEmailTemplate('auth.password_expiry_warning', {
      name: row.name,
      daysRemaining,
      expiresAt,
    }, row.orgId)

    await enqueueEmail({
      to: row.email,
      subject: rendered.subject,
      bodyText: rendered.bodyText,
      bodyHtml: rendered.bodyHtml,
      templateKey: 'auth.password_expiry_warning',
      orgId: row.orgId,
      relatedEntityType: 'user',
      relatedEntityId: row.id,
      actorId: null,
    })

    await db
      .update(users)
      .set({ passwordExpiryWarnedAt: now })
      .where(and(eq(users.id, row.id), isNull(users.passwordExpiryWarnedAt)))

    enqueued += 1
  }

  return {
    scanned: rows.length,
    enqueued,
    skippedAlreadyWarned,
    skippedNotInWindow,
  }
}
