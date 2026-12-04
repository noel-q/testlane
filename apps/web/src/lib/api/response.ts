import { NextResponse } from 'next/server'
import type { ApiErrorBody, ApiSuccessBody } from './types'

export function jsonSuccess<T>(data: T, status = 200): NextResponse<ApiSuccessBody<T>> {
  return NextResponse.json({ data }, { status })
}

/**
 * A create's response (WI-90): 201 for a new record, 200 when a re-sent create found the existing one by its
 * external ID. The `existing` flag never reaches the body.
 */
export function jsonCreated<T extends { existing?: true }>(result: T): NextResponse<ApiSuccessBody<Omit<T, 'existing'>>> {
  const { existing, ...body } = result
  return jsonSuccess(body, existing ? 200 : 201)
}

/** The response header that carries an error's request ID (N-WI-22). */
export const REQUEST_ID_HEADER = 'X-Request-Id'

/** A request ID: 12 lowercase hex characters (N-WI-22). */
export function newRequestId(): string {
  return globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 12)
}

/**
 * The error envelope. Every error carries a request ID in `error.requestId` and the `X-Request-Id` header
 * (N-WI-22), so a support ticket's failed call leads to its log line. Pass `requestId` to reuse one already
 * logged (the unmapped 500); otherwise a new one is made.
 */
export function jsonError(
  code: string,
  message: string,
  status: number,
  details?: unknown,
  requestId: string = newRequestId(),
): NextResponse<ApiErrorBody> {
  return NextResponse.json(
    {
      error: {
        code,
        message,
        ...(details !== undefined ? { details } : {}),
        requestId,
      },
    },
    { status, headers: { [REQUEST_ID_HEADER]: requestId } },
  )
}
