import { normaliseClientIp } from './rate-limit'

/**
 * WI-118: where a sign-in came from, stored on its `user.login` / `user.login_failed` audit row
 * (`metadata.ip`, `metadata.userAgent`) so My Account can list recent sign-ins. Either is null
 * when missing; a sign-in never fails over logging. BUG-254: the address is checked again here
 * (an IPv4 or IPv6 address of at most 64 characters, else null), so a caller passing a raw header
 * can't store arbitrary text.
 */
export type SignInContext = { ip: string | null; userAgent: string | null }

export const USER_AGENT_MAX = 512

/** From the request: `clientIpFromHeaders`' result ('unknown' when there was none) and the user-agent header. */
export function signInContext(ip: string | null | undefined, userAgent: string | string[] | null | undefined): SignInContext {
  const ua = Array.isArray(userAgent) ? userAgent.join(' ') : userAgent
  return {
    ip: normaliseClientIp(ip),
    userAgent: ua ? ua.slice(0, USER_AGENT_MAX) : null,
  }
}

/** The two metadata fields for an audit row; nulls when the caller had no request. */
export function signInMetadata(context: SignInContext | undefined): SignInContext {
  return { ip: context?.ip ?? null, userAgent: context?.userAgent ?? null }
}
