import { NextResponse, type NextRequest } from 'next/server'
import { getAdminClient } from '@/lib/server-auth'
import { logEvent } from '@/lib/log'
import { REFERRAL_COOKIE, normalizeReferralCode } from '@/lib/referral'
import { setReferralCookie } from '@/lib/referral-cookie'

/**
 * A sponsor's share link: `mtlledger.com/r/CODE`.
 *
 * Counts the visit, remembers the code and lands the visitor on the site.
 *
 * The counting is deliberately best-effort and never blocks the redirect: a
 * database hiccup must not turn a paid promotion into a dead link. It also does
 * not wait on the visitor's patience — the RPC is one statement on a row that
 * already exists.
 *
 * First touch wins: if the visitor already carries a different sponsor's cookie,
 * the click is still counted for the link they followed, but the attribution is
 * not replaced. That is what the partner terms promise, and it stops one
 * sponsor's audience from being poached by a later link.
 */

export const runtime = 'nodejs'

export async function GET(request: NextRequest, context: { params: Promise<{ code: string }> }) {
  const code = normalizeReferralCode((await context.params).code)

  // A malformed or unknown code still lands on the site. A visitor who
  // mistyped a URL should see the product, not a 404 that blames them.
  const response = NextResponse.redirect(new URL('/', request.url))
  if (!code) {
    logEvent('warn', 'referral.click.invalid_code', { path: request.nextUrl.pathname })
    return response
  }

  try {
    const { data, error } = await getAdminClient().rpc('record_affiliate_click', { p_code: code })
    if (error) throw new Error(error.message)
    if (data === 'unknown_affiliate') {
      logEvent('warn', 'referral.click.unknown_code', { code })
    }
  } catch (error: unknown) {
    logEvent('warn', 'referral.click', { code, error })
  }

  if (!request.cookies.get(REFERRAL_COOKIE)) {
    setReferralCookie(response, code)
  }

  return response
}
