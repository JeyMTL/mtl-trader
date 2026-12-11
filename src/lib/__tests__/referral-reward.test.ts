import { describe, expect, it } from 'vitest'
import {
  EMPTY_REFERRAL_SUMMARY,
  REFERRAL_HOLD_DAYS,
  daysUntilUnlock,
  referralSummaryFromRow,
  rewardUnlocksAt,
} from '@/lib/referral-reward'

describe('referralSummaryFromRow', () => {
  it('reads the row PostgREST returns, which is an array of one record', () => {
    const summary = referralSummaryFromRow([
      {
        code: 'u1a2b3c4d',
        invited: '3',
        pending: 1,
        earned: '2',
        voided: 0,
        next_unlock_at: '2026-12-15T09:00:00+00:00',
      },
    ])

    expect(summary).toEqual({
      code: 'u1a2b3c4d',
      invited: 3,
      pending: 1,
      earned: 2,
      voided: 0,
      nextUnlockAt: '2026-12-15T09:00:00+00:00',
    })
  })

  it('treats the empty result as no code, not as an error', () => {
    // `my_referral_summary()` returns no row when the caller has no profile.
    expect(referralSummaryFromRow([])).toEqual(EMPTY_REFERRAL_SUMMARY)
    expect(referralSummaryFromRow(null)).toEqual(EMPTY_REFERRAL_SUMMARY)
    expect(referralSummaryFromRow('nope')).toEqual(EMPTY_REFERRAL_SUMMARY)
  })

  it('never shows a negative or non-numeric count', () => {
    const summary = referralSummaryFromRow({
      code: 7,
      invited: -4,
      pending: 'many',
      earned: 1.9,
      voided: null,
      next_unlock_at: 'not a date',
    })

    expect(summary.code).toBeNull()
    expect(summary.invited).toBe(0)
    expect(summary.pending).toBe(0)
    // A fractional count cannot come from count(), but truncating is the only
    // answer that cannot render as a NaN.
    expect(summary.earned).toBe(1)
    expect(summary.voided).toBe(0)
    expect(summary.nextUnlockAt).toBeNull()
  })
})

describe('the refund hold', () => {
  it('is one week, and the trigger that starts it uses the same number', () => {
    expect(REFERRAL_HOLD_DAYS).toBe(7)
  })

  it('unlocks the reward a hold after the payment', () => {
    const paid = new Date('2026-12-08T10:00:00Z')
    expect(rewardUnlocksAt(paid)).toBe('2026-12-15T10:00:00.000Z')
  })

  it('accepts a different hold without changing the rule for existing callers', () => {
    const paid = new Date('2026-12-08T10:00:00Z')
    expect(rewardUnlocksAt(paid, 14)).toBe('2026-12-22T10:00:00.000Z')
  })
})

describe('daysUntilUnlock', () => {
  const now = new Date('2026-12-08T12:00:00Z')

  it('is null when nothing is waiting', () => {
    expect(daysUntilUnlock(null, now)).toBeNull()
    expect(daysUntilUnlock(undefined, now)).toBeNull()
    expect(daysUntilUnlock('not a date', now)).toBeNull()
  })

  it('is 0 once the hold has ended', () => {
    expect(daysUntilUnlock('2026-12-08T12:00:00Z', now)).toBe(0)
    expect(daysUntilUnlock('2026-12-01T12:00:00Z', now)).toBe(0)
  })

  it('rounds up, so it never promises a day that has not been waited', () => {
    // One second over a day is still 2 on the screen: showing "1 day" would be a
    // promise the daily cron cannot keep.
    expect(daysUntilUnlock('2026-12-09T12:00:00.001Z', now)).toBe(2)
    expect(daysUntilUnlock('2026-12-11T12:00:00Z', now)).toBe(3)
    // 3 days and 2 hours is "4 days" on the screen, never "3".
    expect(daysUntilUnlock('2026-12-11T14:00:00Z', now)).toBe(4)
  })
})
