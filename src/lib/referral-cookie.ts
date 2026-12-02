import type { NextResponse } from 'next/server'
import { REFERRAL_COOKIE, REFERRAL_COOKIE_MAX_AGE } from '@/lib/referral'

/**
 * The first-touch attribution cookie.
 *
 * Lives on its own, away from `referral.ts` and `referral-server.ts`, because
 * both the edge proxy and the node redirect route set it: importing the server
 * module into the proxy would drag the Supabase admin client onto the edge, and
 * importing `next/server` into `referral.ts` would drag it into the pure tests.
 *
 * HTTP-only: nothing in the browser needs it. `/api/auth/signup` reads it
 * server-side, and a readable cookie invites a scripted "set my sponsor" write
 * on a shared computer.
 */
export function setReferralCookie(response: NextResponse, code: string): void {
  response.cookies.set(REFERRAL_COOKIE, code, {
    path: '/',
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    httpOnly: true,
    maxAge: REFERRAL_COOKIE_MAX_AGE,
  })
}
