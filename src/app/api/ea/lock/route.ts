import { NextResponse } from 'next/server'
import { timingSafeEqual } from 'node:crypto'
import { getAdminClient } from '@/lib/server-auth'
import { hasValidBearer } from '@/lib/auth-guards'
import { apiError, logEvent } from '@/lib/log'
import { readJsonBody } from '@/lib/request'
import { clientKey, rateLimit } from '@/lib/rate-limit'
import {
  computeDayLock,
  computeDayState,
  effectiveLockMode,
  normalizeDailyStop,
  normalizeLockMode,
  type DayState,
} from '@/lib/daily-stop'
import { zonedDayBounds } from '@/lib/timezone'
import { loadDayTrades } from '@/lib/day-trades'
import { notifyDailyStop } from '@/lib/push-events'
import type { AccountState } from '@/lib/subscription'

/**
 * The daily stop, as the MT5 guard EA sees it.
 *
 * The EA cannot call the Supabase-authenticated `/api/day-state`: it has no
 * browser session. It authenticates with the same `agent_token` the sync EA
 * already uses, and this route reads the same rules through the same pure
 * `computeDayState` — so the wall the trader sees and the wall the EA enforces
 * cannot disagree about the number.
 *
 * Both `soft` and `hard` lock here. Soft is the MT5 freeze with the journal
 * left open; hard adds the journal wall. `off` never reaches the EA.
 *
 * If the migration is missing or the answer cannot be computed, the route says
 * `locked: false`. A server bug must never leave a trader unable to close a
 * position.
 */

export const dynamic = 'force-dynamic'

const PLAYBOOK_COLUMNS = 'daily_loss_limit, max_trades_per_day, lock_mode'

function isMissingSchema(error: { code?: string } | null | undefined): boolean {
  return error?.code === '42P01' || error?.code === '42703'
}

function parseInstant(value: unknown): Date | null {
  if (typeof value !== 'string' || value === '') return null
  const at = new Date(value)
  return Number.isNaN(at.getTime()) ? null : at
}

function reasonFor(state: DayState): string {
  if (state.capReached && !(state.lossLimit > 0 && state.lossUsed >= state.lossLimit)) {
    return `Daily entry cap reached (${state.tradesCount}/${state.maxTrades}).`
  }
  return `Daily loss budget reached (${state.lossUsed.toFixed(2)} of ${state.lossLimit.toFixed(2)}).`
}

async function authorised(req: Request, userId: string, supervisor: boolean): Promise<boolean> {
  // The sync host already holds every customer's credential and posts their
  // trades; reading the same day's lock is strictly less than that. It also
  // covers phone-only accounts, which never connected an EA and so have no
  // `agent_token` to authenticate with.
  if (supervisor) return true
  const header = req.headers.get('authorization') ?? ''
  if (!header.startsWith('Bearer ')) return false
  const supplied = Buffer.from(header.slice('Bearer '.length))

  const { data: user, error } = await getAdminClient()
    .from('users')
    .select('id, agent_token')
    .eq('id', userId)
    .maybeSingle()

  // One answer for "no such account" and "wrong token", so the route cannot be
  // used to discover which user ids exist.
  const stored = Buffer.from(user?.agent_token || '')
  return (
    !error && Boolean(user) && stored.length === supplied.length && timingSafeEqual(stored, supplied)
  )
}

export async function GET(req: Request) {
  try {
    const userId = new URL(req.url).searchParams.get('userId') ?? ''
    if (!userId) {
      return NextResponse.json({ error: 'userId is required.' }, { status: 400 })
    }

    // A 30-second poll is 120 requests an hour; 600 leaves room for retries and
    // for a second terminal without letting an unauthenticated caller hammer
    // the token comparison.
    //
    // The supervisor is the exception. One host serves a whole fleet from a
    // single IP, so an IP bucket sized for one terminal ran out after about ten
    // minutes and every slot's lock check answered 429 for the rest of the
    // hour — which read as "unlocked". Its checks are keyed per account
    // instead, which is what the request is actually for.
    const supervisor = hasValidBearer(req, process.env.SYNC_SUPERVISOR_TOKEN)
    const limit = supervisor
      ? await rateLimit(`ea-lock:supervisor:${userId}`, 2400, 60 * 60 * 1000)
      : await rateLimit(clientKey(req, 'ea-lock'), 600, 60 * 60 * 1000)
    if (!limit.ok) {
      return NextResponse.json(
        { error: 'Too many lock checks. The EA will retry shortly.' },
        {
          status: 429,
          headers: { 'Retry-After': String(Math.ceil(limit.retryAfterMs / 1000)) },
        }
      )
    }

    if (!(await authorised(req, userId, supervisor))) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const admin = getAdminClient()
    const [playbookResult, profileResult] = await Promise.all([
      admin.from('playbooks').select(PLAYBOOK_COLUMNS).eq('user_id', userId).maybeSingle(),
      admin
        .from('users')
        .select('timezone, subscription_tier, subscription_status, trial_ends_at, current_period_end, max_trades')
        .eq('id', userId)
        .maybeSingle(),
    ])

    if (isMissingSchema(playbookResult.error)) {
      return NextResponse.json(
        { locked: false, mode: 'off', missing: true },
        { headers: { 'Cache-Control': 'no-store' } }
      )
    }

    // The same answer `/api/day-state` gives the browser: hard is Pro, Basic
    // enforces the soft freeze even when the stored row still says hard.
    const mode = effectiveLockMode(
      normalizeLockMode(playbookResult.data?.lock_mode),
      (profileResult.data ?? {}) as AccountState
    )
    if (mode === 'off') {
      return NextResponse.json(
        { locked: false, mode, missing: false },
        { headers: { 'Cache-Control': 'no-store' } }
      )
    }

    const rules = normalizeDailyStop({
      limit: playbookResult.data?.daily_loss_limit,
      maxTrades: playbookResult.data?.max_trades_per_day,
      timeZone: profileResult.data?.timezone,
    })
    if (!rules.limit && !rules.maxTrades) {
      return NextResponse.json(
        { locked: false, mode, missing: false },
        { headers: { 'Cache-Control': 'no-store' } }
      )
    }

    const now = new Date()
    const bounds = zonedDayBounds(now, rules.timeZone)
    let trades
    let dayResult
    try {
      ;[trades, dayResult] = await Promise.all([
        // No column list: the day is dated by close, open or created time, and
        // a shorter read would hide a trade the journal already locked on.
        loadDayTrades(userId, bounds),
        admin
          .from('trading_days')
          .select('override_at, reported_breach_at')
          .eq('user_id', userId)
          .eq('day_key', bounds.key)
          .maybeSingle(),
      ])
    } catch {
      // Fail open, loudly in the log. A lock that survives a server outage is
      // worse than a day that ends a minute late.
      return NextResponse.json(
        {
          locked: false,
          mode,
          missing: isMissingSchema(dayResult?.error),
          error: 'Could not read the day; the lock is released for this poll.',
        },
        { headers: { 'Cache-Control': 'no-store' } }
      )
    }

    if (dayResult.error) {
      return NextResponse.json(
        {
          locked: false,
          mode,
          missing: isMissingSchema(dayResult.error),
          error: 'Could not read the day; the lock is released for this poll.',
        },
        { headers: { 'Cache-Control': 'no-store' } }
      )
    }

    const state = computeDayState({ rules, trades, now })
    const overrideAt = dayResult.data?.override_at
      ? new Date(dayResult.data.override_at as string)
      : null
    const reportedBreachAt = parseInstant(dayResult.data?.reported_breach_at)
    // Same rule as the app: a lift is one grace run, and the stop re-arms on the
    // trades taken after it. The desk the trader sees and the wall the EA
    // enforces must not disagree about whether today is still open.
    const { active: locked } = computeDayLock({
      rules,
      mode,
      state,
      trades,
      overrideAt,
      reportedBreachAt,
      now,
    })

    return NextResponse.json(
      {
        locked,
        mode,
        missing: false,
        dayKey: state.dayKey,
        // The instant the limit was reached. The EA uses it to distinguish a
        // fill opened after the stop from a position that was already open.
        since: state.stopAt ?? (reportedBreachAt ? reportedBreachAt.toISOString() : null),
        until: state.dayEnd,
        serverTime: now.toISOString(),
        // What the terminal needs to measure floating profit itself, so the stop
        // engages on the tick that crosses the budget rather than on a poll.
        budget: rules.limit,
        realizedPnl: state.realizedPnl,
        reportedBreach: Boolean(reportedBreachAt),
        // The terminal defers its own floating measurement once the day has been
        // lifted, because the post-override budget is one only the server holds.
        overridden: Boolean(overrideAt),
        reason: locked
          ? reportedBreachAt && !state.breached
            ? 'Daily loss budget reached on open positions.'
            : reasonFor(state)
          : overrideAt
            ? 'Stop lifted today.'
            : 'Inside the limits.',
        state: {
          realizedPnl: state.realizedPnl,
          lossLimit: state.lossLimit,
          tradesCount: state.tradesCount,
          maxTrades: state.maxTrades,
        },
      },
      { headers: { 'Cache-Control': 'no-store' } }
    )
  } catch (error: unknown) {
    return apiError('ea_lock.get', error, 500, 'Could not read the lock state.')
  }
}

/**
 * A terminal reporting what only it can see: the floating profit on open
 * positions.
 *
 * The stop is computed from closed trades, so a position running past the budget
 * does not register until it is closed — which is after the loss happened. The
 * EA and the supervisor measure `realized + floating` themselves, enforce on the
 * spot, and tell the server here so the journal and the phone stop too.
 *
 * The terminal is trusted for one number, not for the decision: the server adds
 * it to its own realized total and applies the same rule as everywhere else. A
 * report that does not reach the budget is ignored, and a report after a written
 * override is a new stop, exactly like a resumed day losing its fresh budget.
 */
export async function POST(req: Request) {
  try {
    const parsed = await readJsonBody<{ userId?: unknown; floating?: unknown }>(req, {
      maxBytes: 2 * 1024,
    })
    if (!parsed.ok) return parsed.response

    const userId = typeof parsed.value.userId === 'string' ? parsed.value.userId : ''
    if (!userId) return NextResponse.json({ error: 'userId is required.' }, { status: 400 })

    const floating = Number(parsed.value.floating)
    if (!Number.isFinite(floating)) {
      return NextResponse.json(
        { error: 'floating must be the position P&L in account currency.' },
        { status: 400 }
      )
    }

    const supervisor = hasValidBearer(req, process.env.SYNC_SUPERVISOR_TOKEN)
    const limit = supervisor
      ? await rateLimit(`ea-breach:supervisor:${userId}`, 2400, 60 * 60 * 1000)
      : await rateLimit(`ea-breach:${userId}`, 600, 60 * 60 * 1000)
    if (!limit.ok) {
      return NextResponse.json(
        { error: 'Too many breach reports.' },
        {
          status: 429,
          headers: { 'Retry-After': String(Math.ceil(limit.retryAfterMs / 1000)) },
        }
      )
    }

    if (!(await authorised(req, userId, supervisor))) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const admin = getAdminClient()
    const [playbookResult, profileResult] = await Promise.all([
      admin.from('playbooks').select(PLAYBOOK_COLUMNS).eq('user_id', userId).maybeSingle(),
      admin
        .from('users')
        .select(
          'timezone, subscription_tier, subscription_status, trial_ends_at, current_period_end, max_trades'
        )
        .eq('id', userId)
        .maybeSingle(),
    ])

    if (isMissingSchema(playbookResult.error)) {
      return NextResponse.json(
        { locked: false, mode: 'off', missing: true },
        { headers: { 'Cache-Control': 'no-store' } }
      )
    }

    const mode = effectiveLockMode(
      normalizeLockMode(playbookResult.data?.lock_mode),
      (profileResult.data ?? {}) as AccountState
    )
    const rules = normalizeDailyStop({
      limit: playbookResult.data?.daily_loss_limit,
      maxTrades: playbookResult.data?.max_trades_per_day,
      timeZone: profileResult.data?.timezone,
    })
    if (mode === 'off' || !rules.limit) {
      // Nothing is being measured, so there is nothing to report: a stop with no
      // budget would make every losing account report a breach.
      return NextResponse.json(
        { locked: false, mode, missing: false },
        { headers: { 'Cache-Control': 'no-store' } }
      )
    }

    const now = new Date()
    const bounds = zonedDayBounds(now, rules.timeZone)
    const [trades, dayResult] = await Promise.all([
      loadDayTrades(userId, bounds),
      admin
        .from('trading_days')
        .select('override_at, reported_breach_at')
        .eq('user_id', userId)
        .eq('day_key', bounds.key)
        .maybeSingle(),
    ])

    const state = computeDayState({ rules, trades, now })
    const overrideAt = parseInstant(dayResult.data?.override_at)
    const existingBreach = parseInstant(dayResult.data?.reported_breach_at)
    const combined = state.realizedPnl + floating
    const overBudget = combined <= -rules.limit

    let reportedBreachAt = existingBreach
    // A lift resets the reported breach: the trader took the day back, so a later
    // report is a new stop rather than the old one still standing.
    const breachCounts = overBudget && (!existingBreach || (overrideAt && overrideAt >= existingBreach))

    if (breachCounts) {
      reportedBreachAt = now
      const { error: recordError } = await admin.from('trading_days').upsert(
        {
          user_id: userId,
          day_key: bounds.key,
          timezone: rules.timeZone,
          reported_breach_at: now.toISOString(),
          reported_breach_pnl: combined,
        },
        { onConflict: 'user_id,day_key' }
      )
      if (recordError) {
        // The terminal already enforced; this only costs the other surfaces. Most
        // likely the migration is not applied yet.
        logEvent('warn', 'ea_lock.breach_record', { userId, error: recordError.message })
      }
      const pushed = await notifyDailyStop(userId, now)
      logEvent('info', 'ea_lock.breach', {
        userId,
        floating: Math.round(floating * 100) / 100,
        combined: Math.round(combined * 100) / 100,
        pushed,
      })
    }

    const { active: locked } = computeDayLock({
      rules,
      mode,
      state,
      trades,
      overrideAt,
      reportedBreachAt: breachCounts ? now : reportedBreachAt,
      now,
    })

    return NextResponse.json(
      {
        locked,
        mode,
        missing: false,
        dayKey: state.dayKey,
        since: state.stopAt ?? (locked && reportedBreachAt ? reportedBreachAt.toISOString() : null),
        until: state.dayEnd,
        serverTime: now.toISOString(),
        budget: rules.limit,
        realizedPnl: state.realizedPnl,
        combined,
        reportedBreach: locked && Boolean(reportedBreachAt),
        reason: locked
          ? 'Daily loss budget reached, including open positions.'
          : 'Inside the limits.',
      },
      { headers: { 'Cache-Control': 'no-store' } }
    )
  } catch (error: unknown) {
    return apiError('ea_lock.post', error, 500, 'Could not record the breach report.')
  }
}
