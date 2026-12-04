/**
 * Admin-only diagnostics for outbound provisioning.
 * Same global-admin gate shape as UserService / AdminMailSettingsService.
 */

import { UserServiceError } from '../../services/UserService'
import { getActorOrgAccess, isOrgAdminLevel } from '../rbac/assert-min-role'
import { cfg, hasStaticCredentials, isFifoQueueUrl, isMisconfigured } from './provisioning-config'
import { publish } from './provisioning-service'

async function assertGlobalAdmin(actorId: string): Promise<void> {
  const actor = await getActorOrgAccess(actorId)

  if (!actor?.isActive || !isOrgAdminLevel(actor.level)) {
    throw new UserServiceError(
      'Insufficient permissions for this action.',
      'INSUFFICIENT_PERMISSIONS',
    )
  }
}

export type ProvisioningStatus = {
  enabled: boolean
  queueConfigured: boolean
  queueIsFifo: boolean
  region: string
  /** Label only — never expose key values. */
  credentials: 'static' | 'default-chain'
}

export async function getProvisioningStatus(actorId: string): Promise<ProvisioningStatus> {
  await assertGlobalAdmin(actorId)
  const c = cfg()
  return {
    enabled: c.enabled,
    queueConfigured: Boolean(c.queueUrl && c.source),
    queueIsFifo: c.queueUrl ? isFifoQueueUrl(c.queueUrl) : false,
    region: c.region,
    credentials: hasStaticCredentials(c) ? 'static' : 'default-chain',
  }
}

export type ProvisioningTestResult = {
  outcome: 'published' | 'disabled' | 'misconfigured' | 'error'
  detail?: string
  messageId?: string
}

export async function testProvisioningPublish(
  actorId: string,
): Promise<ProvisioningTestResult> {
  await assertGlobalAdmin(actorId)
  const c = cfg()
  if (!c.enabled) return { outcome: 'disabled' }
  if (isMisconfigured(c)) return { outcome: 'misconfigured' }

  const result = await publish({
    action: 'access.updated',
    user: {
      id: 'provisioning-selftest',
      email: 'provisioning-selftest@testlane.invalid',
      name: 'Provisioning self-test',
    },
    role: 'viewer',
  })

  if (result.status === 'published') {
    return { outcome: 'published', messageId: result.messageId }
  }
  if (result.status === 'disabled') return { outcome: 'disabled' }
  if (result.status === 'misconfigured') return { outcome: 'misconfigured' }
  return { outcome: 'error', detail: result.detail }
}
