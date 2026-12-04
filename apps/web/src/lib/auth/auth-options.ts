import type { NextAuthOptions } from 'next-auth'
import CredentialsProvider from 'next-auth/providers/credentials'
import { verifyCredentials } from '@testlane/db/auth/verify-credentials'
import {
  assertSigninAllowed,
  clearSigninFailures,
  clientIpFromHeaders,
  RateLimitError,
  recordSigninFailure,
} from '@testlane/db/auth/rate-limit'
import { recordAudit } from '@testlane/db/services/audit'
import { signInContext } from '@testlane/db/auth/sign-in-context'
import { getUserProfile, recordUserSignIn } from '@testlane/db/services/user'
import { authenticateCasTicket } from '@/lib/auth/cas/cas-service'

/** Thrown from authorize so LoginScreen can route into the reset flow. */
export class PasswordExpiredError extends Error {
  constructor() {
    super('PASSWORD_EXPIRED')
    this.name = 'PASSWORD_EXPIRED'
  }
}

export const authOptions: NextAuthOptions = {
  session: { strategy: 'jwt' },
  pages: { signIn: '/login' },
  providers: [
    CredentialsProvider({
      name: 'Credentials',
      credentials: {
        email: { label: 'Email', type: 'email' },
        password: { label: 'Password', type: 'password' },
      },
      async authorize(credentials, req) {
        if (!credentials?.email || !credentials?.password) return null
        // BUG-184: the real sign-in path, limited on the same keys as /api/auth/login-probe.
        // A limited attempt returns null (NextAuth's generic CredentialsSignin, no session):
        // the UI calls signIn only after the probe passes, so only direct calls land here.
        const ip = clientIpFromHeaders(req?.headers)
        try {
          assertSigninAllowed(credentials.email, ip)
        } catch (err) {
          if (err instanceof RateLimitError) return null
          throw err
        }
        // WI-118: the sign-in's IP address and browser go on its audit row (My Account, Recent sign-ins).
        const result = await verifyCredentials(credentials.email, credentials.password, {
          requestContext: signInContext(ip, req?.headers?.['user-agent']),
        })
        if (!result.ok) {
          if (result.reason === 'password_expired') {
            throw new PasswordExpiredError()
          }
          if (result.reason === 'invalid') recordSigninFailure(credentials.email, ip)
          return null
        }
        clearSigninFailures(credentials.email)
        return {
          id: result.id,
          orgId: result.orgId,
          name: result.name,
          email: result.email,
          roleDefinitionId: result.roleDefinitionId,
          roleName: result.roleName,
          passwordEpoch: result.passwordEpoch,
          passwordExpiresInDays: result.passwordExpiresInDays,
        }
      },
    }),
    /**
     * Enterprise IAM / CAS (dark-by-default). Task 03 calls
     * signIn('cas', { ticket, redirect: false }). Same jwt/session callbacks
     * as password login — no parallel session type.
     */
    CredentialsProvider({
      id: 'cas',
      name: 'CAS',
      credentials: {
        ticket: { label: 'Ticket', type: 'text' },
      },
      async authorize(credentials, req) {
        if (!credentials?.ticket) return null
        const result = await authenticateCasTicket(
          credentials.ticket,
          signInContext(clientIpFromHeaders(req?.headers), req?.headers?.['user-agent']),
        )
        if (!result.ok) return null
        return {
          id: result.id,
          orgId: result.orgId,
          name: result.name,
          email: result.email,
          roleDefinitionId: result.roleDefinitionId,
          roleName: result.roleName,
          passwordEpoch: result.passwordEpoch,
          passwordExpiresInDays: result.passwordExpiresInDays,
        }
      },
    }),
  ],
  callbacks: {
    async jwt({ token, user, account, trigger }) {
      if (user) {
        const u = user as {
          id: string
          orgId: string
          roleDefinitionId: string
          roleName: string
          passwordEpoch: number
          passwordExpiresInDays: number | null
        }
        token.id = u.id
        token.orgId = u.orgId
        token.roleDefinitionId = u.roleDefinitionId
        token.roleName = u.roleName
        token.passwordEpoch = u.passwordEpoch
        token.passwordExpiresInDays = u.passwordExpiresInDays
        // UI-only: CAS SLO vs local sign-out. Not an authorization claim.
        if (account?.provider === 'cas' || account?.provider === 'credentials') {
          token.authProvider = account.provider
        }
      }
      // WI-117: after a display-name change the page calls useSession().update(). The name is
      // read again from the database by the token's own id, never taken from the client.
      if (trigger === 'update' && typeof token.id === 'string') {
        const profile = await getUserProfile(token.id)
        if (profile) token.name = profile.name
      }
      return token
    },
    async session({ session, token }) {
      if (session.user) {
        const u = session.user as {
          id?: string
          orgId?: string
          roleDefinitionId?: string
          roleName?: string
          passwordExpiresInDays?: number | null
          authProvider?: 'cas' | 'credentials'
        }
        u.id = token.id as string
        u.orgId = token.orgId as string
        u.roleDefinitionId = token.roleDefinitionId as string
        u.roleName = token.roleName as string
        u.passwordExpiresInDays =
          typeof token.passwordExpiresInDays === 'number' ? token.passwordExpiresInDays : null
        if (token.authProvider === 'cas' || token.authProvider === 'credentials') {
          u.authProvider = token.authProvider
        }
      }
      return session
    },
  },
  events: {
    // N-BUG-2: NextAuth fires this only after a successful sign-in (password or
    // CAS). recordUserSignIn logs and swallows its own errors.
    async signIn({ user }) {
      if (!user?.id) return
      await recordUserSignIn(user.id)
    },
    async signOut({ token }) {
      if (!token?.id) return
      await recordAudit({
        entityType: 'user',
        entityId: token.id as string,
        action: 'user.logout',
        actorId: token.id as string,
      })
    },
  },
}
