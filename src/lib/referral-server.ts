import { getAdminClient } from '@/lib/server-auth'
import { normalizeReferralCode } from '@/lib/referral'

/**
 * Writes first-touch attribution onto an account.
 *
 * Called from `/api/auth/signup`, which is the profile write for both the email
 * form and Google sign-in. The update is deliberately conditional on
 * `referred_by_code IS NULL`: the first sponsor a user arrived through keeps the
 * credit, so a later campaign link — or a code typed into the signup form twice —
 * cannot steal it. Nothing here decides money; the trigger in
 * `20261206_affiliate_referrals.sql` does, and it re-reads this column.
 */
export type AttributionReason =
  | 'attached'
  | 'already_attributed'
  | 'no_code'
  | 'unknown_affiliate'
  | 'self_referral'
  | 'no_profile'

export interface AttributionResult {
  attached: boolean
  code: string | null
  reason: AttributionReason
}

export async function attachReferral(params: {
  userId: string
  code: unknown
}): Promise<AttributionResult> {
  const code = normalizeReferralCode(params.code)
  if (!code) return { attached: false, code: null, reason: 'no_code' }

  const admin = getAdminClient()

  // `status` is checked here as well as on the code's own row so a paused sponsor
  // gets no new signups while keeping the ones already attributed.
  const { data: affiliate, error: lookupError } = await admin
    .from('affiliates')
    .select('code, user_id')
    .eq('code', code)
    .eq('status', 'active')
    .maybeSingle()

  if (lookupError) throw new Error(`Could not look up the referral code: ${lookupError.message}`)
  if (!affiliate) return { attached: false, code: null, reason: 'unknown_affiliate' }

  // A sponsor signing up through their own link would be their own first
  // customer. The trigger refuses it too; this keeps the account honest as well.
  if (affiliate.user_id && String(affiliate.user_id) === params.userId) {
    return { attached: false, code, reason: 'self_referral' }
  }

  const { data: updated, error: updateError } = await admin
    .from('users')
    .update({ referred_by_code: code })
    .eq('id', params.userId)
    .is('referred_by_code', null)
    .select('id')

  if (updateError) throw new Error(`Could not record the referral: ${updateError.message}`)
  if (!updated || updated.length === 0) {
    // Either the account already had a sponsor or its profile row is missing.
    // Both mean "nothing to do"; the caller logs which, and signup continues.
    return { attached: false, code, reason: 'already_attributed' }
  }

  return { attached: true, code, reason: 'attached' }
}
