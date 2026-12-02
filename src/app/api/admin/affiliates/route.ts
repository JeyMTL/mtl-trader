import { NextResponse } from 'next/server'
import { getAdminClient, requireAdmin } from '@/lib/server-auth'
import { apiError, apiWarn, logEvent } from '@/lib/log'
import { readJsonBody } from '@/lib/request'
import { normalizeReferralCode, referralPath } from '@/lib/referral'
import { linkCandidate } from '@/lib/affiliate-link'

/**
 * The sponsor list, and creating a sponsor.
 *
 * Admin-only: `requireAdmin` reads `users.is_admin` for the calling account, so
 * being signed in is not enough. Every number comes from `affiliate_stats()`,
 * which is the same definition the ledger trigger uses, so the screen and the
 * money can never disagree about who counts as paying.
 */

const MAX_NAME = 120
const MAX_EMAIL = 320
const MAX_TEXT = 500

export async function GET(req: Request) {
  try {
    const { user, error } = await requireAdmin(req)
    if (!user) {
      return NextResponse.json({ error }, { status: error === 'Unauthorized' ? 401 : 403 })
    }

    const { data, error: statsError } = await getAdminClient().rpc('affiliate_stats')
    if (statsError) {
      return apiError('admin.affiliates.stats', statsError, 500, 'Could not load the sponsors.')
    }

    // The share path is built here rather than stored so a code can be reused if
    // the domain ever moves (`www` already redirects to the apex).
    const affiliates = (data || []).map((row: Record<string, unknown>) => ({
      ...row,
      path: referralPath(String(row.code)),
    }))

    return NextResponse.json({ affiliates }, { headers: { 'Cache-Control': 'no-store' } })
  } catch (error: unknown) {
    return apiError('admin.affiliates', error, 500, 'Could not load the sponsors.')
  }
}

export async function POST(req: Request) {
  try {
    const { user, error } = await requireAdmin(req)
    if (!user) {
      return NextResponse.json({ error }, { status: error === 'Unauthorized' ? 401 : 403 })
    }

    const parsed = await readJsonBody<Record<string, unknown>>(req, { maxBytes: 8 * 1024 })
    if (!parsed.ok) return parsed.response

    const code = normalizeReferralCode(parsed.value.code)
    if (!code) {
      return apiWarn(
        'admin.affiliates.create',
        'Use 2–32 characters: lowercase letters, numbers, dashes or underscores.',
        400
      )
    }

    const displayName =
      typeof parsed.value.displayName === 'string' ? parsed.value.displayName.trim() : ''
    if (!displayName || displayName.length > MAX_NAME) {
      return apiWarn('admin.affiliates.create', 'A sponsor needs a name.', 400)
    }

    const contactEmail =
      typeof parsed.value.contactEmail === 'string' ? parsed.value.contactEmail.trim() : null
    if (contactEmail && (contactEmail.length > MAX_EMAIL || !contactEmail.includes('@'))) {
      return apiWarn('admin.affiliates.create', 'That contact email does not look right.', 400)
    }

    // The sponsor's own app account. It is what the /partners page uses to know
    // whose numbers to show, and what stops a sponsor signing up through their
    // own link. Left blank, the contact email is tried instead so the common
    // case — the sponsor's address is also their login — links itself; a contact
    // address with no account behind it is not an error, only a sponsor who has
    // yet to sign up.
    const admin = getAdminClient()
    let sponsorUserId: string | null = null
    let linkedEmail: string | null = null
    const candidate = linkCandidate(parsed.value.userEmail, contactEmail)
    const looksLikeEmail = (value: string) => value.includes('@')
    if (candidate && !looksLikeEmail(candidate.email) && candidate.explicit) {
      return apiWarn('admin.affiliates.create', 'That sponsor email does not look right.', 400)
    }
    if (candidate && looksLikeEmail(candidate.email)) {
      const { data: owner, error: ownerError } = await admin
        .from('users')
        .select('id,email')
        .ilike('email', candidate.email)
        .limit(1)
        .maybeSingle()
      if (ownerError) {
        return apiError('admin.affiliates.create', ownerError, 500, 'Could not look up that account.')
      }
      if (!owner?.id) {
        // A typed login that matches nothing is a typo worth stopping for; an
        // inferred one just means this sponsor has not signed up yet.
        if (candidate.explicit) {
          return apiWarn(
            'admin.affiliates.create',
            'No account uses that email. Have them create an account, then link it.',
            400
          )
        }
      } else {
        sponsorUserId = String(owner.id)
        linkedEmail = typeof owner.email === 'string' && owner.email ? owner.email : candidate.email
      }
    }

    const commissionPct = numberOrNull(parsed.value.commissionPct) ?? 25
    if (commissionPct < 0 || commissionPct > 100) {
      return apiWarn('admin.affiliates.create', 'Commission must be between 0 and 100%.', 400)
    }

    // null means "for as long as they stay subscribed"; 0 would silently pay
    // nothing, which is never what someone typing it means.
    const commissionMonths =
      parsed.value.commissionMonths === null
        ? null
        : numberOrNull(parsed.value.commissionMonths) ?? 12
    if (commissionMonths !== null && (commissionMonths < 1 || commissionMonths > 120)) {
      return apiWarn('admin.affiliates.create', 'Use 1–120 months, or leave it blank for lifetime.', 400)
    }

    const { data, error: insertError } = await admin
      .from('affiliates')
      .insert({
        code,
        display_name: displayName,
        contact_email: contactEmail,
        user_id: sponsorUserId,
        commission_pct: commissionPct,
        commission_months: commissionMonths,
        payout_method: textOrNull(parsed.value.payoutMethod),
        payout_details: textOrNull(parsed.value.payoutDetails),
        notes: textOrNull(parsed.value.notes),
      })
      .select('*')
      .single()

    if (insertError) {
      // 23505 is the primary-key clash: a code that already exists.
      if (insertError.code === '23505') {
        return apiWarn('admin.affiliates.create', 'That code is already taken.', 409, { code })
      }
      return apiError('admin.affiliates.create', insertError, 500, 'Could not create the sponsor.')
    }

    logEvent('info', 'admin.affiliates.created', {
      adminId: user.id,
      code,
      commissionPct,
      commissionMonths,
    })

    // The screen tells the operator whether a login got linked, so a sponsor
    // whose /partners page would be empty says so at the moment it is created.
    return NextResponse.json(
      { affiliate: { ...data, path: referralPath(code) }, linkedAccount: linkedEmail },
      { status: 201 }
    )
  } catch (error: unknown) {
    return apiError('admin.affiliates.create', error, 500, 'Could not create the sponsor.')
  }
}

function numberOrNull(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

function textOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed ? trimmed.slice(0, MAX_TEXT) : null
}
