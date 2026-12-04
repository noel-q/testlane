import type { DefaultSession } from 'next-auth'
import type { DefaultJWT } from 'next-auth/jwt'

/** How the current JWT was minted — UI-only (CAS SLO vs local sign-out). */
export type AuthProviderId = 'cas' | 'credentials'

declare module 'next-auth' {
  interface Session {
    user?: DefaultSession['user'] & {
      id: string
      orgId: string
      roleDefinitionId: string
      roleName: string
      /** Present when within the 14-day warning window before expiry. */
      passwordExpiresInDays?: number | null
      /** Set at sign-in; used for CAS single-logout vs local-only sign-out. */
      authProvider?: AuthProviderId
    }
  }

  interface User {
    id: string
    orgId: string
    roleDefinitionId: string
    roleName: string
    passwordEpoch: number
    passwordExpiresInDays: number | null
  }
}

declare module 'next-auth/jwt' {
  interface JWT extends DefaultJWT {
    id: string
    orgId: string
    roleDefinitionId: string
    roleName: string
    passwordEpoch: number
    passwordExpiresInDays?: number | null
    authProvider?: AuthProviderId
  }
}
