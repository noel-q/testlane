import { NextResponse } from 'next/server'
import { publicConfig } from '@/lib/auth/cas/cas-config'

export const dynamic = 'force-dynamic'

/**
 * Public CAS config for the login UI (Task 03).
 * Already under /api/** so middleware does not require a session.
 * Inert when CAS_ENABLED is unset/false — no loginUrl or domain leak.
 */
export async function GET() {
  return NextResponse.json(publicConfig())
}
