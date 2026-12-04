/**
 * Outbound provisioning unit tests (IAM-04).
 * Run from packages/db:
 *   node --import tsx --test src/provisioning/provisioning.spec.ts
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { cfg, hasStaticCredentials, isFifoQueueUrl, isMisconfigured } from './provisioning-config'
import { actionForUserUpdate } from './provisioning-types'
import { buildSqsSendInput, publish, type SqsLike } from './provisioning-service'

function withEnv(vars: Record<string, string | undefined>, fn: () => Promise<void> | void) {
  const prev: Record<string, string | undefined> = {}
  for (const key of Object.keys(vars)) {
    prev[key] = process.env[key]
    const next = vars[key]
    if (next === undefined) delete process.env[key]
    else process.env[key] = next
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const key of Object.keys(vars)) {
        if (prev[key] === undefined) delete process.env[key]
        else process.env[key] = prev[key]
      }
    })
}

describe('provisioning kill-switch', () => {
  it('cfg().enabled is false when unset', async () => {
    await withEnv({ PROVISIONING_SYNC_ENABLED: undefined }, () => {
      assert.equal(cfg().enabled, false)
    })
  })

  it('publish short-circuits before loadSqs when disabled', async () => {
    let loaded = false
    await withEnv({ PROVISIONING_SYNC_ENABLED: undefined }, async () => {
      const result = await publish(
        {
          action: 'access.granted',
          user: { id: 'u1', email: 'a@b.com', name: 'A' },
        },
        {
          loadSqs: async () => {
            loaded = true
            return { send: async () => ({}) }
          },
        },
      )
      assert.deepEqual(result, { status: 'disabled' })
      assert.equal(loaded, false)
    })
  })

  it('publish reports misconfigured when enabled without queue/source', async () => {
    let loaded = false
    await withEnv(
      {
        PROVISIONING_SYNC_ENABLED: 'true',
        PROVISIONING_SQS_QUEUE_URL: '',
        PROVISIONING_SOURCE: '',
      },
      async () => {
        assert.equal(isMisconfigured(), true)
        const result = await publish(
          {
            action: 'access.granted',
            user: { id: 'u1', email: 'a@b.com', name: 'A' },
          },
          {
            loadSqs: async () => {
              loaded = true
              return { send: async () => ({}) }
            },
          },
        )
        assert.deepEqual(result, { status: 'misconfigured' })
        assert.equal(loaded, false)
      },
    )
  })
})

describe('FIFO detection', () => {
  it('treats .fifo suffix as FIFO', () => {
    assert.equal(
      isFifoQueueUrl('https://sqs.us-east-1.amazonaws.com/123/testlane-iam.fifo'),
      true,
    )
    assert.equal(
      isFifoQueueUrl('https://sqs.us-east-1.amazonaws.com/123/testlane-iam'),
      false,
    )
  })

  it('sets MessageGroupId and MessageDeduplicationId only for FIFO', () => {
    const fifo = buildSqsSendInput(
      'https://sqs.us-east-1.amazonaws.com/123/testlane-iam.fifo',
      '{}',
      'user-1',
      'dedupe-1',
    )
    assert.equal(fifo.MessageGroupId, 'user-1')
    assert.equal(fifo.MessageDeduplicationId, 'dedupe-1')

    const standard = buildSqsSendInput(
      'https://sqs.us-east-1.amazonaws.com/123/testlane-iam',
      '{}',
      'user-1',
      'dedupe-1',
    )
    assert.equal(standard.MessageGroupId, undefined)
    assert.equal(standard.MessageDeduplicationId, undefined)
  })
})

describe('becomingDisabled → action', () => {
  it('maps deactivate to access.revoked and other updates to access.updated', () => {
    assert.equal(actionForUserUpdate(true), 'access.revoked')
    assert.equal(actionForUserUpdate(false), 'access.updated')
  })
})

describe('static SQS credentials', () => {
  it('cfg() picks up both key env vars', async () => {
    await withEnv(
      {
        PROVISIONING_AWS_ACCESS_KEY_ID: ' AKIA_TEST ',
        PROVISIONING_AWS_SECRET_ACCESS_KEY: ' secret_test ',
      },
      () => {
        const c = cfg()
        assert.equal(c.accessKeyId, 'AKIA_TEST')
        assert.equal(c.secretAccessKey, 'secret_test')
      },
    )
  })

  it('hasStaticCredentials truth table', async () => {
    await withEnv(
      {
        PROVISIONING_AWS_ACCESS_KEY_ID: undefined,
        PROVISIONING_AWS_SECRET_ACCESS_KEY: undefined,
      },
      () => {
        assert.equal(hasStaticCredentials(), false)
      },
    )
    await withEnv(
      {
        PROVISIONING_AWS_ACCESS_KEY_ID: 'AKIA',
        PROVISIONING_AWS_SECRET_ACCESS_KEY: undefined,
      },
      () => {
        assert.equal(hasStaticCredentials(), false)
      },
    )
    await withEnv(
      {
        PROVISIONING_AWS_ACCESS_KEY_ID: undefined,
        PROVISIONING_AWS_SECRET_ACCESS_KEY: 'secret',
      },
      () => {
        assert.equal(hasStaticCredentials(), false)
      },
    )
    await withEnv(
      {
        PROVISIONING_AWS_ACCESS_KEY_ID: 'AKIA',
        PROVISIONING_AWS_SECRET_ACCESS_KEY: 'secret',
      },
      () => {
        assert.equal(hasStaticCredentials(), true)
      },
    )
  })

  it('isMisconfigured is true with only one key set when enabled', async () => {
    await withEnv(
      {
        PROVISIONING_SYNC_ENABLED: 'true',
        PROVISIONING_SQS_QUEUE_URL: 'https://sqs.us-east-1.amazonaws.com/123/testlane-iam.fifo',
        PROVISIONING_SOURCE: 'testlane-prod',
        PROVISIONING_AWS_ACCESS_KEY_ID: 'AKIA_ONLY',
        PROVISIONING_AWS_SECRET_ACCESS_KEY: undefined,
      },
      () => {
        assert.equal(isMisconfigured(), true)
      },
    )
    await withEnv(
      {
        PROVISIONING_SYNC_ENABLED: 'true',
        PROVISIONING_SQS_QUEUE_URL: 'https://sqs.us-east-1.amazonaws.com/123/testlane-iam.fifo',
        PROVISIONING_SOURCE: 'testlane-prod',
        PROVISIONING_AWS_ACCESS_KEY_ID: undefined,
        PROVISIONING_AWS_SECRET_ACCESS_KEY: 'secret_only',
      },
      () => {
        assert.equal(isMisconfigured(), true)
      },
    )
    await withEnv(
      {
        PROVISIONING_SYNC_ENABLED: 'true',
        PROVISIONING_SQS_QUEUE_URL: 'https://sqs.us-east-1.amazonaws.com/123/testlane-iam.fifo',
        PROVISIONING_SOURCE: 'testlane-prod',
        PROVISIONING_AWS_ACCESS_KEY_ID: 'AKIA',
        PROVISIONING_AWS_SECRET_ACCESS_KEY: 'secret',
      },
      () => {
        assert.equal(isMisconfigured(), false)
        assert.equal(hasStaticCredentials() ? 'static' : 'default-chain', 'static')
      },
    )
    await withEnv(
      {
        PROVISIONING_SYNC_ENABLED: 'true',
        PROVISIONING_SQS_QUEUE_URL: 'https://sqs.us-east-1.amazonaws.com/123/testlane-iam.fifo',
        PROVISIONING_SOURCE: 'testlane-prod',
        PROVISIONING_AWS_ACCESS_KEY_ID: undefined,
        PROVISIONING_AWS_SECRET_ACCESS_KEY: undefined,
      },
      () => {
        assert.equal(isMisconfigured(), false)
        assert.equal(hasStaticCredentials() ? 'static' : 'default-chain', 'default-chain')
      },
    )
  })
})


describe('publish error swallowing', () => {
  it('swallows SQS send failures and returns error', async () => {
    const failing: SqsLike = {
      send: async () => {
        throw new Error('queue unreachable')
      },
    }
    await withEnv(
      {
        PROVISIONING_SYNC_ENABLED: 'true',
        PROVISIONING_SQS_QUEUE_URL: 'https://sqs.us-east-1.amazonaws.com/123/testlane-iam',
        PROVISIONING_SOURCE: 'testlane-test',
      },
      async () => {
        const result = await publish(
          {
            action: 'access.granted',
            user: { id: 'u1', email: 'a@b.com', name: 'A' },
          },
          { loadSqs: async () => failing },
        )
        assert.equal(result.status, 'error')
        if (result.status === 'error') {
          assert.match(result.detail, /queue unreachable/)
        }
      },
    )
  })

  it('publishes via mocked client when enabled and configured', async () => {
    const sent: unknown[] = []
    const ok: SqsLike = {
      send: async (input) => {
        sent.push(input)
        return { MessageId: 'mid-1' }
      },
    }
    await withEnv(
      {
        PROVISIONING_SYNC_ENABLED: 'true',
        PROVISIONING_SQS_QUEUE_URL: 'https://sqs.us-east-1.amazonaws.com/123/testlane-iam.fifo',
        PROVISIONING_SOURCE: 'testlane-test',
        PROVISIONING_EVENT_VERSION: '1',
      },
      async () => {
        const result = await publish(
          {
            action: 'access.granted',
            user: { id: 'u1', email: 'a@b.com', name: 'Ada' },
            role: 'viewer',
          },
          { loadSqs: async () => ok, now: () => new Date('2026-09-09T12:00:00.000Z') },
        )
        assert.deepEqual(result, { status: 'published', messageId: 'mid-1' })
        assert.equal(sent.length, 1)
        const body = JSON.parse((sent[0] as { MessageBody: string }).MessageBody)
        assert.equal(body.user.name, 'Ada')
        assert.equal(body.source, 'testlane-test')
        assert.equal(body.version, '1')
        assert.equal((sent[0] as { MessageGroupId?: string }).MessageGroupId, 'u1')
      },
    )
  })
})
