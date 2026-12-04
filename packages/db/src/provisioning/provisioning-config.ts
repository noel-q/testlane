/**
 * Enterprise IAM outbound provisioning — dark by default.
 * Same kill-switch shape as CAS config; lives in packages/db so UserService
 * can call it without inverting the web → db dependency.
 */

export type ProvisioningConfig = {
  enabled: boolean
  queueUrl: string
  region: string
  source: string
  eventVersion: string
  /** Scoped to the provisioning SQS client only — never the generic AWS_* env chain. */
  accessKeyId: string
  secretAccessKey: string
}

function envBool(name: string, fallback = false): boolean {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return fallback
  return raw === '1' || raw.toLowerCase() === 'true' || raw.toLowerCase() === 'yes'
}

/** Typed accessor — reads env on each call (no module-level cache). */
export function cfg(): ProvisioningConfig {
  const queueUrl = (process.env.PROVISIONING_SQS_QUEUE_URL ?? '').trim()
  const source = (process.env.PROVISIONING_SOURCE ?? '').trim()
  const versionRaw = (process.env.PROVISIONING_EVENT_VERSION ?? '1').trim()
  return {
    enabled: envBool('PROVISIONING_SYNC_ENABLED', false),
    queueUrl,
    region: (process.env.PROVISIONING_AWS_REGION ?? 'us-east-1').trim() || 'us-east-1',
    source,
    eventVersion: versionRaw || '1',
    accessKeyId: (process.env.PROVISIONING_AWS_ACCESS_KEY_ID ?? '').trim(),
    secretAccessKey: (process.env.PROVISIONING_AWS_SECRET_ACCESS_KEY ?? '').trim(),
  }
}

export function isFifoQueueUrl(queueUrl: string): boolean {
  return queueUrl.split('?')[0]?.toLowerCase().endsWith('.fifo') === true
}

/** True only when both static key fields are non-empty. */
export function hasStaticCredentials(c: ProvisioningConfig = cfg()): boolean {
  return Boolean(c.accessKeyId && c.secretAccessKey)
}

export function isMisconfigured(c: ProvisioningConfig = cfg()): boolean {
  if (!c.enabled) return false
  if (!c.queueUrl || !c.source) return true
  // Half-configured key pair (exactly one set) is a misconfiguration.
  const hasId = Boolean(c.accessKeyId)
  const hasSecret = Boolean(c.secretAccessKey)
  if (hasId !== hasSecret) return true
  return false
}
