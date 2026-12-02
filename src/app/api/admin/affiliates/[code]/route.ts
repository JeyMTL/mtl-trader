import { NextResponse } from 'next/server'
import { getAdminClient, requireAdmin } from '@/lib/server-auth'
import { apiError, apiWarn, logEvent } from '@/lib/log'
import { readJsonBody } from '@/lib/request'
import { normalizeReferralCode, referralPath } from '@/lib/referral'

/**
 * One sponsor: their settings, the accounts they brought in, and the ledger.
 *
 * The drill-down exists because the totals are not actionable on their own —
 * "40 signups, 3 paying" is a funnel problem, while "three Pro accounts, all
 * signed up in March" is a conversation with the sponsor.
 */

type RouteContext = { params: Promise<{ code: string }> }

export async function GET(req: Request, context: RouteContext) {
  try {
    const { user, error } = await requireAdmin(req)
    if (!user) {
      return NextResponse.json({ error }, { status: error === 'Unauthorized' ? 401 : 403 })
    }

    const code = normalizeReferralCode((await context.params).code)
    if (!code) return apiWarn('admin.affiliates.detail', 'Unknown sponsor.', 404)

    const admin = getAdminClient()
    const [{ data: affiliate, error: affiliateError }, { data: users, error: usersError }, { data: credits }, { data: payouts }] =
      await Promise.all([
        admin.from('affiliates').select('*').eq('code', code).maybeSingle(),
        admin.rpc('affiliate_users', { p_code: code }),
        admin
          .from('affiliate_credits')
          .select('id, kind, plan_id, amount, commission, commission_pct, note, paid_out_at, created_at, user_id')
          .eq('affiliate_code', code)
          .order('created_at', { ascending: false })
          .limit(200),
        admin
          .from('affiliate_payouts')
          .select('id, amount, method, reference, note, paid_at')
          .eq('affiliate_code', code)
          .order('paid_at', { ascending: false })
          .limit(50),
      ])

    if (affiliateError) {
      return apiError('admin.affiliates.detail', affiliateError, 500, 'Could not load this sponsor.')
    }
    if (!affiliate) return apiWarn('admin.affiliates.detail', 'Unknown sponsor.', 404)
    if (usersError) {
      return apiError('admin.affiliates.users', usersError, 500, 'Could not load the referred accounts.')
    }

    // The sponsor's own login, shown so the operator can confirm or correct the
    // link that drives their /partners page.
    let ownerEmail: string | null = null
    if (affiliate.user_id) {
      const { data: owner } = await admin
        .from('users')
        .select('email')
        .eq('id', affiliate.user_id)
        .maybeSingle()
      ownerEmail = owner?.email ? String(owner.email) : null
    }

    return NextResponse.json(
      {
        affiliate: { ...affiliate, path: referralPath(code), owner_email: ownerEmail },
        // Emails are shown to the admin only; a sponsor's own view must never
        // receive this list (see the payout terms).
        users: users || [],
        credits: credits || [],
        payouts: payouts || [],
      },
      { headers: { 'Cache-Control': 'no-store' } }
    )
  } catch (error: unknown) {
    return apiError('admin.affiliates.detail', error, 500, 'Could not load this sponsor.')
  }
}

export async function PATCH(req: Request, context: RouteContext) {
  try {
    const { user, error } = await requireAdmin(req)
    if (!user) {
      return NextResponse.json({ error }, { status: error === 'Unauthorized' ? 401 : 403 })
    }

    const code = normalizeReferralCode((await context.params).code)
    if (!code) return apiWarn('admin.affiliates.update', 'Unknown sponsor.', 404)

    const parsed = await readJsonBody<Record<string, unknown>>(req, { maxBytes: 8 * 1024 })
    if (!parsed.ok) return parsed.response

    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() }

    if (parsed.value.displayName !== undefined) {
      const name = typeof parsed.value.displayName === 'string' ? parsed.value.displayName.trim() : ''
      if (!name || name.length > 120) {
        return apiWarn('admin.affiliates.update', 'A sponsor needs a name.', 400)
      }
      patch.display_name = name
    }

    if (parsed.value.contactEmail !== undefined) {
      patch.contact_email = textOrNull(parsed.value.contactEmail)
    }

    if (parsed.value.status !== undefined) {
      if (parsed.value.status !== 'active' && parsed.value.status !== 'paused') {
        return apiWarn('admin.affiliates.update', 'Status must be active or paused.', 400)
      }
      patch.status = parsed.value.status
    }

    if (parsed.value.commissionPct !== undefined) {
      const pct = Number(parsed.value.commissionPct)
      if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
        return apiWarn('admin.affiliates.update', 'Commission must be between 0 and 100%.', 400)
      }
      // Applies to invoices paid from now on. Credits already written keep the
      // rate that was in force when they were earned.
      patch.commission_pct = pct
    }

    if (parsed.value.commissionMonths !== undefined) {
      if (parsed.value.commissionMonths === null) {
        patch.commission_months = null
      } else {
        const months = Number(parsed.value.commissionMonths)
        if (!Number.isInteger(months) || months < 1 || months > 120) {
          return apiWarn('admin.affiliates.update', 'Use 1–120 months, or null for lifetime.', 400)
        }
        patch.commission_months = months
      }
    }

    if (parsed.value.userEmail !== undefined) {
      const email = textOrNull(parsed.value.userEmail)
      if (!email) {
        // Empty means "unlink", which also stops the sponsor signing in to
        // someone else's numbers if the link was made by mistake.
        patch.user_id = null
      } else {
        const admin = getAdminClient()
        const { data: owner, error: ownerError } = await admin
          .from('users')
          .select('id')
          .ilike('email', email)
          .limit(1)
          .maybeSingle()
        if (ownerError) {
          return apiError('admin.affiliates.update', ownerError, 500, 'Could not look up that account.')
        }
        if (!owner?.id) {
          return apiWarn(
            'admin.affiliates.update',
            'No account uses that email. Have them create an account, then link it.',
            400
          )
        }
        patch.user_id = String(owner.id)
      }
    }

    if (parsed.value.statementsOptOut !== undefined) {
      if (typeof parsed.value.statementsOptOut !== 'boolean') {
        return apiWarn('admin.affiliates.update', 'statementsOptOut must be true or false.', 400)
      }
      // Mailing preference only. Independent of `status`: pausing a sponsor stops
      // their commission, this stops the monthly email.
      patch.statements_opt_out = parsed.value.statementsOptOut
    }

    if (parsed.value.payoutMethod !== undefined) patch.payout_method = textOrNull(parsed.value.payoutMethod)
    if (parsed.value.payoutDetails !== undefined) patch.payout_details = textOrNull(parsed.value.payoutDetails)
    if (parsed.value.notes !== undefined) patch.notes = textOrNull(parsed.value.notes)

    const { data, error: updateError } = await getAdminClient()
      .from('affiliates')
      .update(patch)
      .eq('code', code)
      .select('*')
      .maybeSingle()

    if (updateError) {
      return apiError('admin.affiliates.update', updateError, 500, 'Could not update this sponsor.')
    }
    if (!data) return apiWarn('admin.affiliates.update', 'Unknown sponsor.', 404)

    logEvent('info', 'admin.affiliates.updated', { adminId: user.id, code, fields: Object.keys(patch) })
    return NextResponse.json({ affiliate: { ...data, path: referralPath(code) } })
  } catch (error: unknown) {
    return apiError('admin.affiliates.update', error, 500, 'Could not update this sponsor.')
  }
}

function textOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed ? trimmed.slice(0, 500) : null
}
