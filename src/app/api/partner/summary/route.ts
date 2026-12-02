import { NextResponse } from 'next/server'
import { getAdminClient, getAuthUser } from '@/lib/server-auth'
import { apiError } from '@/lib/log'
import { buildPartnerSummary } from '@/lib/partner'

/**
 * A sponsor's own numbers.
 *
 * Identity, not a code in the URL: the sponsor is resolved from the signed-in
 * account through `affiliates.user_id`, so knowing someone else's code buys
 * nothing. The response is assembled by `buildPartnerSummary`, which returns
 * counts only — no emails, no account ids, no per-customer rows.
 *
 * `affiliate_stats()` is the same function the admin screen reads, so a sponsor
 * and the operator can never disagree about what a signup or a paying account is.
 */

export const runtime = 'nodejs'

export async function GET(req: Request) {
  try {
    const user = await getAuthUser(req)
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

    const admin = getAdminClient()

    const { data: affiliate, error: affiliateError } = await admin
      .from('affiliates')
      .select('code, display_name, status, commission_pct, commission_months, statements_opt_out')
      .eq('user_id', user.id)
      .order('created_at', { ascending: true })
      .limit(1)
      .maybeSingle()

    if (affiliateError) {
      return apiError('partner.summary.affiliate', affiliateError, 500, 'Could not load your partner account.')
    }
    if (!affiliate) {
      return NextResponse.json(
        { error: 'This login is not linked to a partner account yet. Ask us to connect it.' },
        { status: 404 }
      )
    }

    const code = String(affiliate.code)
    const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString()

    const [{ data: statsRows, error: statsError }, { data: clickRows }, { data: signupRows }, { data: payouts }] =
      await Promise.all([
        admin.rpc('affiliate_stats'),
        // One row per day per sponsor, so the whole history is small; the limit
        // is a ceiling on a decade of days, not a truncation anyone will hit.
        admin
          .from('affiliate_clicks')
          .select('day, clicks')
          .eq('affiliate_code', code)
          .order('day', { ascending: true })
          .limit(4000),
        admin
          .from('users')
          .select('created_at')
          .eq('referred_by_code', code)
          .gte('created_at', since),
        admin
          .from('affiliate_payouts')
          .select('amount, method, paid_at')
          .eq('affiliate_code', code)
          .order('paid_at', { ascending: false })
          .limit(24),
      ])

    if (statsError) {
      return apiError('partner.summary.stats', statsError, 500, 'Could not load your numbers.')
    }

    const stats = (statsRows || []).find(
      (row: Record<string, unknown>) => String(row.code) === code
    )

    const summary = buildPartnerSummary({
      affiliate,
      stats,
      clicks: clickRows || [],
      signupDates: (signupRows || []).map((row: { created_at?: string | null }) => row.created_at || ''),
      payouts: payouts || [],
    })

    return NextResponse.json(
      {
        partner: summary,
        // The only preference the partner page can change. Sent beside the
        // summary rather than inside it, because `buildPartnerSummary` is the
        // no-PII surface and this is account state, not performance.
        statementsOptOut: Boolean(affiliate.statements_opt_out),
      },
      { headers: { 'Cache-Control': 'no-store' } }
    )
  } catch (error: unknown) {
    return apiError('partner.summary', error, 500, 'Could not load your numbers.')
  }
}
