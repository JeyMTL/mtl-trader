import { describe, expect, it } from 'vitest'
import { buildPartnerSummary, dailySeries, dayKey } from '@/lib/partner'

const TODAY = new Date('2026-12-02T12:00:00.000Z')

describe('dayKey', () => {
  it('uses the UTC calendar day, matching the database date column', () => {
    expect(dayKey(new Date('2026-12-02T23:30:00.000Z'))).toBe('2026-12-02')
    expect(dayKey('2026-01-05T00:00:00.000Z')).toBe('2026-01-05')
    expect(dayKey('not a date')).toBe('')
  })
})

describe('dailySeries', () => {
  it('returns one point per day, oldest first, zeros included', () => {
    const series = dailySeries({
      clicks: [{ day: '2026-12-01', clicks: 4 }],
      signupDates: ['2026-12-01T09:00:00.000Z', '2026-11-29T09:00:00.000Z'],
      days: 3,
      today: TODAY,
    })

    expect(series).toEqual([
      { day: '2026-11-30', clicks: 0, signups: 0 },
      { day: '2026-12-01', clicks: 4, signups: 1 },
      // A signup from outside the window is not folded into the first point.
      { day: '2026-12-02', clicks: 0, signups: 0 },
    ])
  })
})

describe('buildPartnerSummary', () => {
  const affiliate = {
    code: 'daniel',
    display_name: 'Daniel FX',
    status: 'active',
    commission_pct: '25.00',
    commission_months: 12,
  }

  const stats = {
    code: 'daniel',
    signups: '14',
    trials: '6',
    paying: '5',
    basic: '3',
    pro: '2',
    lapsed: '3',
    mrr: '63.00',
    revenue: '252.00',
    commission_earned: '63.00',
    unpaid: '15.75',
    paid: '47.25',
    // Present in the database row, and must not survive into the payload.
    email: 'someone@example.com',
    user_id: 'user-1',
  }

  it('coerces PostgREST numerics and derives the share path', () => {
    const summary = buildPartnerSummary({
      affiliate,
      stats,
      clicks: [{ day: '2026-12-02', clicks: '7' }],
      signupDates: ['2026-12-02T08:00:00.000Z'],
      payouts: [],
      today: TODAY,
    })

    expect(summary.affiliate).toMatchObject({
      code: 'daniel',
      displayName: 'Daniel FX',
      commissionPct: 25,
      commissionMonths: 12,
      path: '/r/daniel',
    })
    expect(summary.performance).toMatchObject({
      clicks: 7,
      clicksLast30: 7,
      signups: 14,
      signupsLast30: 1,
      paying: 5,
      basic: 3,
      pro: 2,
      mrr: 63,
      unpaid: 15.75,
      paid: 47.25,
    })
  })

  it('carries no customer identity, even when the stats row has one', () => {
    const summary = buildPartnerSummary({
      affiliate,
      stats,
      clicks: [],
      signupDates: [],
      payouts: [{ amount: '15.75', method: 'PayPal', paid_at: '2026-12-01T10:00:00.000Z' }],
      today: TODAY,
    })

    const serialized = JSON.stringify(summary)
    expect(serialized).not.toContain('example.com')
    expect(serialized).not.toContain('user-1')
    expect(summary.payouts).toEqual([
      { amount: 15.75, method: 'PayPal', paidAt: '2026-12-01T10:00:00.000Z' },
    ])
  })

  it('treats a missing commission window as lifetime and a missing sponsor as zeroes', () => {
    const summary = buildPartnerSummary({
      affiliate: { ...affiliate, commission_months: null },
      stats: undefined,
      clicks: [],
      signupDates: [],
      payouts: [],
      today: TODAY,
    })

    expect(summary.affiliate.commissionMonths).toBeNull()
    expect(summary.performance.paying).toBe(0)
    expect(summary.performance.clicks).toBe(0)
    expect(summary.daily).toHaveLength(30)
  })
})
