/**
 * The invite reward: one free month for the person whose friend paid.
 *
 * The rule lives in Postgres (`20261215_referral_free_month.sql`), because a
 * payment can arrive through four providers and one reconciliation job, and a
 * reward that starts in only three of those places is worse than no reward. What
 * lives here is the part the UI needs to explain it: the hold length, how many
 * days are left, and a typed shape for the counts.
 *
 * `REFERRAL_HOLD_DAYS` is duplicated by the trigger that starts the hold, which
 * uses `INTERVAL '7 days'`. Change one and change the other; the SQL comment
 * says so. The duplication is deliberate: a reward that waits for an environment
 * variable would be different in every deployment.
 */
export const REFERRAL_HOLD_DAYS = 7

export type ReferralRewardStatus = 'none' | 'pending' | 'granted' | 'voided'

export interface ReferralSummary {
  /** The caller's own code, e.g. `u1a2b3c4d`. Null only if the account has no profile row. */
  code: string | null
  /** Accounts that signed up with the code. */
  invited: number
  /** Friends who paid, still inside the refund hold. */
  pending: number
  /** Free months granted. */
  earned: number
  /** Rewards cancelled by a refund before the hold ended. */
  voided: number
  /** When the next pending reward unlocks, if one is waiting. */
  nextUnlockAt: string | null
}

/** The empty state, for a signed-out or failed call. */
export const EMPTY_REFERRAL_SUMMARY: ReferralSummary = {
  code: null,
  invited: 0,
  pending: 0,
  earned: 0,
  voided: 0,
  nextUnlockAt: null,
}

function count(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value ?? 0)
  return Number.isFinite(parsed) ? Math.max(0, Math.trunc(parsed)) : 0
}

function iso(value: unknown): string | null {
  if (typeof value !== 'string' || !value) return null
  return Number.isFinite(new Date(value).getTime()) ? value : null
}

/**
 * Turns one `my_referral_summary()` row into the shape the page renders.
 *
 * PostgREST returns an RPC row as an array and `bigint`/`numeric` as strings, so
 * nothing here is trusted. An empty array is a valid answer — it is what the
 * function returns for a caller with no profile row — and reads as the empty
 * state rather than as an error.
 */
export function referralSummaryFromRow(row: unknown): ReferralSummary {
  const record = Array.isArray(row) ? row[0] : row
  if (!record || typeof record !== 'object') return EMPTY_REFERRAL_SUMMARY
  const data = record as Record<string, unknown>

  return {
    code: typeof data.code === 'string' && data.code ? data.code : null,
    invited: count(data.invited),
    pending: count(data.pending),
    earned: count(data.earned),
    voided: count(data.voided),
    nextUnlockAt: iso(data.next_unlock_at),
  }
}

/** When a payment made at `paidAt` is safe to reward. */
export function rewardUnlocksAt(paidAt: Date, holdDays: number = REFERRAL_HOLD_DAYS): string {
  return new Date(paidAt.getTime() + holdDays * 24 * 60 * 60 * 1000).toISOString()
}

/**
 * Whole days until a pending reward unlocks: 0 once it is due, null when there is
 * nothing waiting. Rounded up, so "unlocks in 1 day" is never shown as 0 while
 * the cron still has hours to run.
 */
export function daysUntilUnlock(
  dueAt: string | null | undefined,
  now: Date = new Date()
): number | null {
  if (!dueAt) return null
  const due = new Date(dueAt).getTime()
  if (!Number.isFinite(due)) return null
  const ms = due - now.getTime()
  if (ms <= 0) return 0
  return Math.ceil(ms / (24 * 60 * 60 * 1000))
}
