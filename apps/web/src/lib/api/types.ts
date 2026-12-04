export interface ApiErrorBody {
  error: {
    code: string
    message: string
    details?: unknown
    /** 12 hex characters, also in the `X-Request-Id` header (N-WI-22). */
    requestId?: string
  }
}

export interface ApiSuccessBody<T> {
  data: T
}
