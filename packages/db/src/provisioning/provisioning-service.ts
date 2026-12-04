/**
 * Fire-and-forget SQS publish for IAM provisioning events.
 * Dark: no-ops before the SDK import when PROVISIONING_SYNC_ENABLED is off.
 */

import { randomUUID } from 'node:crypto'
import { cfg, hasStaticCredentials, isFifoQueueUrl, isMisconfigured } from './provisioning-config'
import type { ProvisioningEvent, ProvisioningPublishInput } from './provisioning-types'

export type SqsSendInput = {
  QueueUrl: string
  MessageBody: string
  MessageGroupId?: string
  MessageDeduplicationId?: string
}

export type SqsSendResult = { MessageId?: string }

export type SqsLike = {
  send: (input: SqsSendInput) => Promise<SqsSendResult>
}

export type PublishDeps = {
  /** Test seam — default lazy-loads @aws-sdk/client-sqs. */
  loadSqs?: () => Promise<SqsLike>
  now?: () => Date
}

export type PublishOutcome =
  | { status: 'disabled' }
  | { status: 'misconfigured' }
  | { status: 'published'; messageId?: string }
  | { status: 'error'; detail: string }

function defaultNow(): Date {
  return new Date()
}

async function defaultLoadSqs(): Promise<SqsLike> {
  const c = cfg()
  const { SQSClient, SendMessageCommand } = await import('@aws-sdk/client-sqs')
  const client = hasStaticCredentials(c)
    ? new SQSClient({
        region: c.region,
        credentials: {
          accessKeyId: c.accessKeyId,
          secretAccessKey: c.secretAccessKey,
        },
      })
    : new SQSClient({ region: c.region })
  return {
    async send(input) {
      const out = await client.send(new SendMessageCommand(input))
      return { MessageId: out.MessageId }
    },
  }
}

export function buildSqsSendInput(
  queueUrl: string,
  body: string,
  userId: string,
  dedupeId: string = randomUUID(),
): SqsSendInput {
  const input: SqsSendInput = { QueueUrl: queueUrl, MessageBody: body }
  if (isFifoQueueUrl(queueUrl)) {
    input.MessageGroupId = userId
    input.MessageDeduplicationId = dedupeId
  }
  return input
}

/**
 * Never throws. Short-circuits before the SDK import when disabled.
 */
export async function publish(
  event: ProvisioningPublishInput,
  deps: PublishDeps = {},
): Promise<PublishOutcome> {
  const c = cfg()
  if (!c.enabled) return { status: 'disabled' }
  if (isMisconfigured(c)) return { status: 'misconfigured' }

  const now = deps.now ?? defaultNow
  const payload: ProvisioningEvent = {
    ...event,
    version: c.eventVersion,
    source: c.source,
    occurredAt: now().toISOString(),
  }

  try {
    const load = deps.loadSqs ?? defaultLoadSqs
    const sqs = await load()
    const sendInput = buildSqsSendInput(
      c.queueUrl,
      JSON.stringify(payload),
      event.user.id,
    )
    const result = await sqs.send(sendInput)
    return { status: 'published', messageId: result.MessageId }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    console.error('[provisioning] publish failed; swallowed', detail)
    return { status: 'error', detail }
  }
}
