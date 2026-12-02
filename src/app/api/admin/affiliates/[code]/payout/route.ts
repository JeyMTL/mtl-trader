import { NextResponse } from 'next/server'
import { getAdminClient, requireAdmin } from '@/lib/server-auth'
import { apiError, apiWarn, logEvent } from '@/lib/log'
import { readJsonBody } from '@/lib/request'
import { normalizeReferralCode } from '@/lib/referral'

/**
 * Closes a sponsor's unpaid commission into one payout.
 *
 * The sum and the "paid" flag are written by `mark_affiliate_payout` in one
 * transaction, under a lock on the sponsor row. Splitting that across two
 * requests would leave a window where a commission landing mid-payout is marked
 * paid without being included in the amount.
 *
 * Nothing is transferred here: the admin pays by PayPal/Wise and records the
 * reference, which is the self-billing arrangement the partner terms describe.
 */

type RouteContext = { params: Promise<{ code: string }> }

export async function POST(req: Request, context: RouteContext) {
  try {
    const { user, error } = await requireAdmin(req)
    if (!user) {
      return NextResponse.json({ error }, { status: error === 'Unauthorized' ? 401 : 403 })
    }

    const code = normalizeReferralCode((await context.params).code)
    if (!code) return apiWarn('admin.affiliates.payout', 'Unknown sponsor.', 404)

    const parsed = await readJsonBody<Record<string, unknown>>(req, {
      maxBytes: 4 * 1024,
      allowEmpty: true,
    })
    if (!parsed.ok) return parsed.response

    const method = optionalText(parsed.value.method)
    const reference = optionalText(parsed.value.reference)
    const note = optionalText(parsed.value.note)

    const { data, error: rpcError } = await getAdminClient().rpc('mark_affiliate_payout', {
      p_code: code,
      p_method: method,
      p_reference: reference,
      p_note: note,
    })

    if (rpcError) {
      return apiError('admin.affiliates.payout', rpcError, 500, 'Could not record the payout.')
    }
    if (data === 'unknown_affiliate') {
      return apiWarn('admin.affiliates.payout', 'Unknown sponsor.', 404)
    }
    if (data === 'nothing_to_pay') {
      // Not an error: a sponsor with a zero or negative balance (a refund can put
      // them there) simply has nothing to settle this month.
      return NextResponse.json({ result: 'nothing_to_pay' })
    }

    logEvent('info', 'admin.affiliates.payout', { adminId: user.id, code, method })
    return NextResponse.json({ result: data })
  } catch (error: unknown) {
    return apiError('admin.affiliates.payout', error, 500, 'Could not record the payout.')
  }
}

function optionalText(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed ? trimmed.slice(0, 500) : null
}
