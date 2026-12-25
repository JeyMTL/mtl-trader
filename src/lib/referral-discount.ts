import { getAdminClient } from '@/lib/server-auth'
import type { BillingInterval } from '@/types'

/**
 * The referred friend's first-month discount: 20% off.
 *
 * A partner's share link already gives the sponsor a commission. This is the
 * other half of the pitch for the friend: their first monthly payment costs 20%
 * less (Basic $12 → $9.60, Pro $29 → $23.20). Only the first monthly payment is
 * discounted — renewals and yearly purchases pay the catalogue price.
 *
 * One definition of the arithmetic is shared by everything that decides money:
 *
 *   - `createCheckoutTransaction` attaches a one-off 20% Paddle discount to the
 *     transaction (recur: false), so the customer is actually charged less.
 *   - `handleTransactionCompleted` reads the discount Paddle reports on the
 *     completed transaction and passes the reduced amount to `applyPaidOrder`.
 *   - `apply_paid_order` re-checks that the account was referred and has never
 *     paid before, so a short payment cannot buy a month for anyone else.
 *
 * Paddle collects tax on top of the catalogue price, which is why the amount
 * recorded is the pre-tax price minus the discount rather than the transaction
 * total.
 */

export const REFERRAL_DISCOUNT_PERCENT = 20

/** The discount in cents for a list price, rounded to whole cents. */
export function referralDiscountCents(listPrice: string | number): number {
  const cents = Math.round(Number(listPrice) * 100)
  return Math.round((cents * REFERRAL_DISCOUNT_PERCENT) / 100)
}

/** What a referred friend pays for their first month: $12 → $9.60, $29 → $23.20. */
export function referralFirstMonthPrice(listPrice: string | number): string {
  const cents = Math.round(Number(listPrice) * 100)
  return ((cents - referralDiscountCents(listPrice)) / 100).toFixed(2)
}

/**
 * The amount to apply for a completed Paddle transaction that carried the
 * referral discount.
 *
 * Returns the list price minus exactly the 20% first-month discount only when
 * the purchase is monthly and Paddle's reported discount (in cents) equals that
 * 20%. Anything else — no discount, a different promotion, a yearly purchase —
 * returns null so the caller keeps the catalogue price. That is deliberate: the
 * webhook must never turn some other discount into the referral amount.
 */
export function referralDiscountedAmount(
  listPrice: string | number | undefined,
  interval: BillingInterval,
  discountCents: number | null
): string | null {
  if (listPrice === undefined) return null
  if (interval !== 'month' || discountCents === null) return null
  const cents = Math.round(Number(listPrice) * 100)
  if (!Number.isFinite(cents) || cents <= 0) return null
  if (discountCents !== referralDiscountCents(cents / 100)) return null
  return ((cents - discountCents) / 100).toFixed(2)
}

/**
 * Whether this account gets the 20% first-month discount when it starts a
 * monthly card checkout:
 *
 *   - the account was attributed to a partner code at signup
 *     (`users.referred_by_code`),
 *   - the code is an active partner code with a commission rate, and
 *   - the account has no applied paid order yet, so this is its first month.
 *
 * Personal "invite a friend" codes (no commission, they earn the sponsor a free
 * month) do not give the friend a discount.
 *
 * A paused or removed partner also stops new discounts, but the database check
 * in `apply_paid_order` only looks at `referred_by_code` and past payments: a
 * checkout that already had the discount attached is honoured even if the
 * partner is paused before the payment completes.
 *
 * Throws when the lookup fails, so a database error is not mistaken for "not
 * eligible" and a referred friend is not charged full price by accident.
 */
export async function hasReferralFirstMonthDiscount(userId: string): Promise<boolean> {
  const admin = getAdminClient()

  const { data: account, error: accountError } = await admin
    .from('users')
    .select('referred_by_code')
    .eq('id', userId)
    .maybeSingle()
  if (accountError) throw new Error(`Could not check the referral: ${accountError.message}`)

  const code = typeof account?.referred_by_code === 'string' ? account.referred_by_code : null
  if (!code) return false

  const [{ data: sponsor, error: sponsorError }, { count, error: countError }] = await Promise.all([
    admin.from('affiliates').select('status, commission_pct').eq('code', code).maybeSingle(),
    admin
      .from('payment_events')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', userId)
      .eq('status', 'applied'),
  ])
  if (sponsorError) throw new Error(`Could not check the referral sponsor: ${sponsorError.message}`)
  if (countError) throw new Error(`Could not check previous payments: ${countError.message}`)
  if (!sponsor || sponsor.status !== 'active') return false
  if (!(Number(sponsor.commission_pct) > 0)) return false
  return (count ?? 0) === 0
}
