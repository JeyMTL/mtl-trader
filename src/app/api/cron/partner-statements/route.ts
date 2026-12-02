import { NextResponse } from 'next/server'
import { hasValidBearer } from '@/lib/auth-guards'
import { getAdminClient } from '@/lib/server-auth'
import { apiError, logEvent } from '@/lib/log'
import { emailConfigured, sendEmail } from '@/lib/email'
import {
  buildPartnerStatement,
  previousMonth,
  statementSkipReason,
  type StatementNumbers,
} from '@/lib/partner-statement'
import { referralPath } from '@/lib/referral'

/**
 * The monthly partner statement.
 *
 * Reports the month that just ended. Scheduled daily rather than monthly on
 * purpose: the claim below makes every day after the 1st a no-op for a month
 * that already went out, so a daily run costs one cheap pass and buys automatic
 * retries for a send that failed.
 *
 * Three guards keep it from becoming spam or a double payment notice:
 *
 *   - `partner_statements` is claimed per sponsor per month before anything is
 *     sent, so an overlapping or replayed run cannot mail the same month twice.
 *   - A month with no clicks, no signups and nothing owed is not sent at all.
 *   - No email provider configured means "turned off", reported as such, not a
 *     failed run for every partner.
 *
 * Nothing identifying a customer is in the message, by construction: the builder
 * only receives counts and money.
 */

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const APP_URL = (process.env.NEXT_PUBLIC_APP_URL || 'https://mtlledger.com').replace(/\/+$/, '')

export async function GET(req: Request) {
  try {
    if (!hasValidBearer(req, process.env.CRON_SECRET)) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    if (!emailConfigured()) {
      return NextResponse.json(
        {
          ok: false,
          reason: 'email_not_configured',
          detail: 'Set RESEND_API_KEY and EMAIL_FROM to turn partner statements on.',
        },
        { status: 503 }
      )
    }

    const period = previousMonth(new Date())
    const startDay = period.start.toISOString().slice(0, 10)
    const endDay = period.end.toISOString().slice(0, 10)

    const admin = getAdminClient()

    const { data: affiliates, error: affiliateError } = await admin
      .from('affiliates')
      .select('code, display_name, status, contact_email, user_id, commission_pct, statements_opt_out')
      .eq('status', 'active')

    if (affiliateError) {
      return apiError('cron.partner_statements.affiliates', affiliateError, 500, 'Could not load the sponsors.')
    }

    const { data: statsRows, error: statsError } = await admin.rpc('affiliate_stats')
    if (statsError) {
      return apiError('cron.partner_statements.stats', statsError, 500, 'Could not load the partner totals.')
    }

    const statsByCode = new Map<string, Record<string, unknown>>(
      (statsRows || []).map((row: Record<string, unknown>) => [String(row.code), row])
    )

    // The sponsor's own login is the fallback address: the contact email is a
    // note the operator typed, and it may be missing or stale.
    const ownerIds = (affiliates || [])
      .map((affiliate: Record<string, unknown>) => affiliate.user_id)
      .filter((id: unknown): id is string => typeof id === 'string')

    const ownerEmails = new Map<string, string>()
    if (ownerIds.length > 0) {
      const { data: owners } = await admin.from('users').select('id, email').in('id', ownerIds)
      for (const owner of owners || []) {
        if (owner?.id && owner?.email) ownerEmails.set(String(owner.id), String(owner.email))
      }
    }

    let sent = 0
    let skipped = 0
    let optedOut = 0
    let alreadySent = 0
    let failed = 0

    for (const affiliate of affiliates || []) {
            const code = String(affiliate.code)

      const recipient =
        validEmail(affiliate.contact_email) ??
        (affiliate.user_id ? validEmail(ownerEmails.get(String(affiliate.user_id)) ?? '') : null)

      // A sponsor who turned statements off still earns; only the email stops.
      // Checked before the claim, so opting out never leaves a month marked sent.
      const optedOutForMonth = affiliate.statements_opt_out === true

      const stats = statsByCode.get(code) ?? {}

      const { data: clickRows } = await admin
        .from('affiliate_clicks')
        .select('clicks')
        .eq('affiliate_code', code)
        .gte('day', startDay)
        .lt('day', endDay)

      const monthClicks = (clickRows || []).reduce(
        (sum: number, row: { clicks?: unknown }) => sum + Number(row.clicks ?? 0),
        0
      )

      const { count: monthSignups } = await admin
        .from('users')
        .select('id', { count: 'exact', head: true })
        .eq('referred_by_code', code)
        .gte('created_at', period.start.toISOString())
        .lt('created_at', period.end.toISOString())

      const numbers: StatementNumbers = {
        monthClicks,
        monthSignups: Number(monthSignups ?? 0),
        signups: Number(stats.signups ?? 0),
        paying: Number(stats.paying ?? 0),
        basic: Number(stats.basic ?? 0),
        pro: Number(stats.pro ?? 0),
        unpaid: Number(stats.unpaid ?? 0),
        paid: Number(stats.paid ?? 0),
        revenue: Number(stats.revenue ?? 0),
        commissionEarned: Number(stats.commission_earned ?? 0),
      }

      const skip = statementSkipReason(
        { optedOut: optedOutForMonth, hasRecipient: Boolean(recipient) },
        numbers
      )
      if (skip === 'opted_out') {
        optedOut += 1
        continue
      }
      if (skip) {
        skipped += 1
        continue
      }

      // `recipient` is known non-null here: a missing address is a skip above.
      if (!recipient) continue

      const { data: claim, error: claimError } = await admin.rpc('claim_partner_statement', {
        p_code: code,
        p_period: period.key,
      })
      if (claimError) {
        failed += 1
        logEvent('error', 'cron.partner_statements.claim', { code, error: claimError })
        continue
      }
      if (claim !== 'claimed') {
        alreadySent += 1
        continue
      }

      const message = buildPartnerStatement({
        displayName: String(affiliate.display_name ?? code),
        code,
        link: `${APP_URL}${referralPath(code)}`,
        dashboardUrl: `${APP_URL}/partners`,
        period,
        commissionPct: Number(affiliate.commission_pct ?? 0),
        numbers,
      })

      const result = await sendEmail({ to: recipient, ...message })

      await admin.rpc('finish_partner_statement', {
        p_code: code,
        p_period: period.key,
        p_status: result.ok ? 'sent' : 'failed',
        p_recipient: recipient,
        p_month_clicks: numbers.monthClicks,
        p_month_signups: numbers.monthSignups,
        p_unpaid: numbers.unpaid,
        p_error: result.ok ? null : result.error.slice(0, 500),
      })

      if (result.ok) {
        sent += 1
        logEvent('info', 'cron.partner_statements.sent', { code, period: period.key })
      } else {
        failed += 1
        // The row is marked failed, so tomorrow's run reclaims it and tries
        // again; the reason is what makes that row worth reading.
        logEvent('error', 'cron.partner_statements.failed', { code, period: period.key, error: result.error })
      }
    }

    return NextResponse.json({
      ok: true,
      period: period.key,
      sent,
      skipped,
      optedOut,
      alreadySent,
      failed,
    })
  } catch (error: unknown) {
    return apiError('cron.partner_statements', error, 500, 'The partner statement run failed.')
  }
}

/** Enough of a check to keep a malformed contact note out of the provider call. */
function validEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const email = value.trim()
  if (!email || email.length > 320 || email.includes(' ') || email.includes('\n')) return null
  const at = email.indexOf('@')
  if (at < 1 || at === email.length - 1) return null
  return email
}
