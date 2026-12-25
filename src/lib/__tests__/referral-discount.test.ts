import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  REFERRAL_DISCOUNT_PERCENT,
  hasReferralFirstMonthDiscount,
  referralDiscountCents,
  referralDiscountedAmount,
  referralFirstMonthPrice,
} from '@/lib/referral-discount'

/**
 * The referred friend's first-month discount: 20% off, once, on a monthly
 * purchase. These tests pin the arithmetic the checkout, the webhook and the
 * payment application all share, and the eligibility questions the checkout
 * asks before attaching the discount to a Paddle transaction.
 */

const state = vi.hoisted(() => ({
  account: null as Record<string, unknown> | null,
  accountError: null as { message: string } | null,
  sponsor: null as Record<string, unknown> | null,
  paidCount: 0,
}))

vi.mock('@/lib/server-auth', () => ({
  getAdminClient: () => ({
    from: (table: string) => {
      if (table === 'users') {
        const chain = {
          select: () => chain,
          eq: () => chain,
          maybeSingle: async () => ({ data: state.account, error: state.accountError }),
        }
        return chain
      }
      if (table === 'affiliates') {
        const chain = {
          select: () => chain,
          eq: () => chain,
          maybeSingle: async () => ({ data: state.sponsor, error: null }),
        }
        return chain
      }
      if (table === 'payment_events') {
        const chain = {
          select: () => chain,
          eq: () => chain,
          then: (resolve: (value: { count: number; error: null }) => unknown) =>
            resolve({ count: state.paidCount, error: null }),
        }
        return chain
      }
      throw new Error(`Unexpected table: ${table}`)
    },
  }),
}))

beforeEach(() => {
  state.account = null
  state.accountError = null
  state.sponsor = null
  state.paidCount = 0
})

describe('referral first-month arithmetic', () => {
  it('takes 20% off the monthly list price', () => {
    expect(REFERRAL_DISCOUNT_PERCENT).toBe(20)
    expect(referralDiscountCents('12.00')).toBe(240)
    expect(referralDiscountCents('29.00')).toBe(580)
    expect(referralFirstMonthPrice('12.00')).toBe('9.60')
    expect(referralFirstMonthPrice('29.00')).toBe('23.20')
  })

  it('reads the reduced amount only from a monthly purchase with exactly the 20% discount', () => {
    expect(referralDiscountedAmount('29.00', 'month', 580)).toBe('23.20')
    expect(referralDiscountedAmount('12.00', 'month', 240)).toBe('9.60')
  })

  it('keeps the list price for a yearly purchase, no discount, or a different promotion', () => {
    // A year is not a month: the annual price is never reduced by this offer.
    expect(referralDiscountedAmount('290.00', 'year', 5800)).toBeNull()
    // No discount, or a payload that does not carry the discount field.
    expect(referralDiscountedAmount('29.00', 'month', 0)).toBeNull()
    expect(referralDiscountedAmount('29.00', 'month', null)).toBeNull()
    // Some other discount (e.g. $5 off) must never be mistaken for the 20%.
    expect(referralDiscountedAmount('29.00', 'month', 500)).toBeNull()
    // Paddle rounds the 20% to whole cents; 20% of 29.00 is 5.80, so 579 is not it.
    expect(referralDiscountedAmount('29.00', 'month', 579)).toBeNull()
    // No catalogue price to discount.
    expect(referralDiscountedAmount(undefined, 'month', 240)).toBeNull()
    expect(referralDiscountedAmount('0', 'month', 0)).toBeNull()
  })
})

describe('hasReferralFirstMonthDiscount', () => {
  it('is false for an account with no profile or no referral code', async () => {
    expect(await hasReferralFirstMonthDiscount('u1')).toBe(false)

    state.account = { referred_by_code: null }
    expect(await hasReferralFirstMonthDiscount('u1')).toBe(false)
  })

  it('is true for a first-time payer who signed up through an active partner code', async () => {
    state.account = { referred_by_code: 'saka' }
    state.sponsor = { status: 'active', commission_pct: 30 }
    expect(await hasReferralFirstMonthDiscount('u1')).toBe(true)
  })

  it('is false once the account has an applied payment', async () => {
    state.account = { referred_by_code: 'saka' }
    state.sponsor = { status: 'active', commission_pct: 30 }
    state.paidCount = 1
    expect(await hasReferralFirstMonthDiscount('u1')).toBe(false)
  })

  it('is false for a paused sponsor or a personal invite code with no commission', async () => {
    state.account = { referred_by_code: 'saka' }
    state.sponsor = { status: 'paused', commission_pct: 30 }
    expect(await hasReferralFirstMonthDiscount('u1')).toBe(false)

    state.sponsor = { status: 'active', commission_pct: 0 }
    expect(await hasReferralFirstMonthDiscount('u1')).toBe(false)

    state.sponsor = null
    expect(await hasReferralFirstMonthDiscount('u1')).toBe(false)
  })

  it('throws on a lookup error instead of charging the friend full price', async () => {
    state.accountError = { message: 'database unavailable' }
    await expect(hasReferralFirstMonthDiscount('u1')).rejects.toThrow(/could not check the referral/i)
  })
})
