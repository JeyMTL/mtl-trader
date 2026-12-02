import { referralPath } from '@/lib/referral'

/**
 * The partner dashboard payload.
 *
 * Kept as a pure builder for one reason: this is the only place that decides
 * what a sponsor is allowed to see, and it must never grow a field that
 * identifies a customer. The admin screen shows emails because the operator
 * needs them; a sponsor gets counts. Building the payload here — rather than
 * spreading rows from the database into the response — makes that a property
 * of a small tested function instead of a review habit.
 *
 * Numbers arrive from PostgREST as strings for `numeric`, and as strings for
 * `bigint` above 2^53, so every value is coerced rather than trusted.
 */

export interface PartnerAffiliate {
  code: string
  display_name: string
  status: string
  commission_pct: unknown
  commission_months: unknown
}

export interface PartnerClickRow {
  day: string
  clicks: unknown
}

export interface PartnerPayoutRow {
  amount: unknown
  method: unknown
  paid_at: unknown
}

export interface PartnerDailyPoint {
  day: string
  clicks: number
  signups: number
}

export interface PartnerSummary {
  affiliate: {
    code: string
    displayName: string
    status: string
    commissionPct: number
    commissionMonths: number | null
    path: string
  }
  performance: {
    clicks: number
    clicksLast30: number
    signups: number
    signupsLast30: number
    trials: number
    paying: number
    basic: number
    pro: number
    lapsed: number
    mrr: number
    revenue: number
    commissionEarned: number
    unpaid: number
    paid: number
  }
  daily: PartnerDailyPoint[]
  payouts: { amount: number; method: string | null; paidAt: string }[]
}

const DAY_MS = 24 * 60 * 60 * 1000

function num(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value ?? 0)
  return Number.isFinite(parsed) ? parsed : 0
}

/** `YYYY-MM-DD` in UTC, matching the `date` column the counters are written to. */
export function dayKey(value: Date | string): string {
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return date.toISOString().slice(0, 10)
}

/**
 * The last `days` days, oldest first, with clicks and signups merged onto one
 * axis. Days with nothing still produce a point: a chart that silently drops
 * empty days makes a quiet week look like a spike.
 */
export function dailySeries(params: {
  clicks: PartnerClickRow[]
  signupDates: string[]
  days: number
  today: Date
}): PartnerDailyPoint[] {
  const days = Math.max(1, Math.floor(params.days))
  const byDay = new Map<string, PartnerDailyPoint>()

  const end = Date.UTC(
    params.today.getUTCFullYear(),
    params.today.getUTCMonth(),
    params.today.getUTCDate()
  )

  for (let index = days - 1; index >= 0; index -= 1) {
    const key = dayKey(new Date(end - index * DAY_MS))
    byDay.set(key, { day: key, clicks: 0, signups: 0 })
  }

  for (const row of params.clicks) {
    const point = byDay.get(dayKey(row.day))
    if (point) point.clicks += num(row.clicks)
  }

  for (const createdAt of params.signupDates) {
    const point = byDay.get(dayKey(createdAt))
    if (point) point.signups += 1
  }

  return [...byDay.values()]
}

export function buildPartnerSummary(params: {
  affiliate: PartnerAffiliate
  stats: Record<string, unknown> | undefined
  clicks: PartnerClickRow[]
  signupDates: string[]
  payouts: PartnerPayoutRow[]
  days?: number
  today?: Date
}): PartnerSummary {
  const days = params.days ?? 30
  const today = params.today ?? new Date()
  const stats = params.stats ?? {}
  const daily = dailySeries({
    clicks: params.clicks,
    signupDates: params.signupDates,
    days,
    today,
  })

  return {
    affiliate: {
      code: String(params.affiliate.code),
      displayName: String(params.affiliate.display_name),
      status: String(params.affiliate.status),
      commissionPct: num(params.affiliate.commission_pct),
      commissionMonths:
        params.affiliate.commission_months === null ||
        params.affiliate.commission_months === undefined
          ? null
          : num(params.affiliate.commission_months),
      path: referralPath(String(params.affiliate.code)),
    },
    performance: {
      // All-time clicks come from the same rows as the window, because the
      // table only ever holds one row per day and a year of those is small.
      clicks: params.clicks.reduce((sum, row) => sum + num(row.clicks), 0),
      clicksLast30: daily.reduce((sum, point) => sum + point.clicks, 0),
      signups: num(stats.signups),
      signupsLast30: daily.reduce((sum, point) => sum + point.signups, 0),
      trials: num(stats.trials),
      paying: num(stats.paying),
      basic: num(stats.basic),
      pro: num(stats.pro),
      lapsed: num(stats.lapsed),
      mrr: num(stats.mrr),
      revenue: num(stats.revenue),
      commissionEarned: num(stats.commission_earned),
      unpaid: num(stats.unpaid),
      paid: num(stats.paid),
    },
    // Only these three fields, spelled out: adding a join here must not be able
    // to leak a customer identity into a sponsor's response.
    payouts: params.payouts.map((payout) => ({
      amount: num(payout.amount),
      method: typeof payout.method === 'string' ? payout.method : null,
      paidAt: typeof payout.paid_at === 'string' ? payout.paid_at : '',
    })),
    daily,
  }
}
