import { getAdminClient } from './server-auth'
import { logEvent } from './log'
import { sendPushToUser } from './push'
import { propStatusLevel, type PropStatus } from './prop-rules'
import { loadDayTrades } from './day-trades'
import {
  computeDayLock,
  computeDayState,
  effectiveLockMode,
  normalizeDailyStop,
  normalizeLockMode,
} from './daily-stop'
import { zonedDayBounds } from './timezone'
import type { AccountState } from './subscription'
import {
  formatCountdown,
  normalizePlaybook,
  reminderState,
  type Playbook,
} from './playbook'

/**
 * The notifications nobody can see coming on their own.
 *
 * "Sync stopped" is already handled by the supervisor, which is the only party
 * that knows a terminal died. These two are different: both are states the
 * customer is *in*, computed from rows the journal already has, and both stay
 * true for a while. That makes "notify on every sweep" and "never notify" the
 * two easy wrong answers, which is why every send here goes through
 * `pushOnce` and a row in `push_events`.
 *
 * Prop breaches are checked from `/api/sync` after trades land, not from a cron:
 * a trader with the supervisor running has no app open, and a daily sweep would
 * tell them hours after the account was already gone. The cron still sweeps as a
 * safety net for trades entered by hand.
 */

export type PushKind =
  | 'trial_ending'
  | 'trial_ending_email'
  | 'prop_breach'
  | 'session_soon'
  | 'daily_stop'
  | 'daily_stop_release'
  | 'daily_recap'
  | 'onboarding'
  | 'nurture'

/** How far ahead a trial ending counts as news. */
const TRIAL_NOTICE_HOURS = 24

/** Bounded sweep: one cron run must not try to read a whole customer base. */
const SWEEP_LIMIT = 500

type Claim = 'claimed' | 'duplicate' | 'unavailable'

/**
 * Reserves the right to send this notification exactly once.
 *
 * `unavailable` means the migration has not been applied. Nothing is sent in
 * that case: without a record of what was already said, a sweep is a source of
 * duplicates, and a missing notification is the smaller failure.
 */
export async function claimPushEvent(
  userId: string,
  kind: PushKind,
  eventKey: string
): Promise<Claim> {
  const { error } = await getAdminClient()
    .from('push_events')
    .insert({ user_id: userId, kind, event_key: eventKey })

  if (!error) return 'claimed'
  // 23505: the primary key already holds this notification.
  if (error.code === '23505') return 'duplicate'
  if (error.code === '42P01') {
    logEvent('warn', 'push_events.missing_table', { hint: '20261131_push_events.sql' })
    return 'unavailable'
  }
  logEvent('error', 'push_events.claim', { userId, kind, error: error.message })
  return 'unavailable'
}

/** Gives the claim back, so a send that delivered nothing can be tried again. */
export async function releasePushEvent(
  userId: string,
  kind: PushKind,
  eventKey: string
): Promise<void> {
  const { error } = await getAdminClient()
    .from('push_events')
    .delete()
    .eq('user_id', userId)
    .eq('kind', kind)
    .eq('event_key', eventKey)
  if (error) logEvent('error', 'push_events.release', { userId, kind, error: error.message })
}

/**
 * Sends one notification, at most once per `eventKey`.
 *
 * Returns whether something was sent. A no-op from FCM (no service account, no
 * registered device) is treated as "not sent yet" rather than "done", because
 * the reason it did not go out is not going to be cured by the event expiring.
 */
async function pushOnce(
  userId: string,
  kind: PushKind,
  eventKey: string,
  notification: {
    title?: string
    body?: string
    data?: Record<string, string>
    silent?: boolean
  }
): Promise<boolean> {
  if ((await claimPushEvent(userId, kind, eventKey)) !== 'claimed') return false

  try {
    const result = await sendPushToUser(userId, notification)
    if (result.sent > 0) return true
    await releasePushEvent(userId, kind, eventKey)
    return false
  } catch (error: unknown) {
    await releasePushEvent(userId, kind, eventKey)
    logEvent('error', 'push_events.send', { userId, kind, error })
    return false
  }
}

/** Money as the notification says it: no currency, two decimals, sign kept. */
function amount(value: number): string {
  const rounded = Math.round(value * 100) / 100
  return rounded.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })
}

/**
 * The reminder for a session that is about to start.
 *
 * The maths is the web reminder's own (`reminderState`), so the push, the banner
 * and the phone's local alarms all open and close on the same clock. What
 * differs is who runs it: a schedule on this plan can only fire once a day,
 * which cannot land an arbitrary session time, so the supervisor calls this
 * every cycle. The cron calls it too, as the backstop for accounts whose
 * terminal is not attached.
 *
 * Deduped on the occurrence key (`session id + start instant`), so the same
 * session is one notification no matter how many times either caller asks.
 */
export async function notifySessionStarting(now: Date = new Date()): Promise<number> {
  const admin = getAdminClient()
  const { data, error } = await admin
    .from('playbooks')
    .select('user_id, rules, days, sessions, reminder_minutes, reminders_enabled')
    .eq('reminders_enabled', true)
    .limit(SWEEP_LIMIT)
  if (error) {
    logEvent('warn', 'push_events.session_sweep', { error: error.message })
    return 0
  }

  const rows = (data ?? []) as (Record<string, unknown> & { user_id: string })[]
  if (rows.length === 0) return 0

  const zones = await admin
    .from('users')
    .select('id, timezone')
    .in('id', rows.map((row) => row.user_id))
  const timeZoneOf = new Map<string, string | null>(
    ((zones.data ?? []) as { id: string; timezone: string | null }[]).map((row) => [
      row.id,
      row.timezone,
    ])
  )

  let sent = 0
  for (const row of rows) {
    try {
      const playbook: Playbook = normalizePlaybook({
        rules: row.rules,
        days: row.days,
        sessions: row.sessions,
        reminderMinutes: row.reminder_minutes,
        remindersEnabled: row.reminders_enabled,
      })
      const state = reminderState(playbook, now, timeZoneOf.get(row.user_id) ?? null)
      if (!state?.due) continue

      const done = await pushOnce(row.user_id, 'session_soon', state.key, {
        title: `${state.occurrence.session.label} starts ${formatCountdown(state.minutesUntil)}`,
        body: 'Read the rules before the first trade — not after it.',
        data: { kind: 'session_soon' },
      })
      if (done) sent += 1
    } catch (failure: unknown) {
      logEvent('error', 'push_events.session_one', { userId: row.user_id, error: failure })
    }
  }
  return sent
}

const BREACH_COPY: Record<string, { title: string; body: (status: PropStatus) => string }> = {
  breach_daily: {
    title: 'Daily loss limit breached',
    body: (status) =>
      `Today is ${amount(status.daily_pnl)} against a ${amount(status.daily_loss_limit)} daily loss cap. ` +
      'Open MTL Ledger to review the day before it gets worse.',
  },
  breach_drawdown: {
    title: 'Drawdown limit breached',
    body: (status) =>
      `Drawdown is ${amount(status.drawdown)} against a ${amount(status.drawdown_limit)} limit. ` +
      'Open MTL Ledger to review the account.',
  },
  breach_consistency: {
    title: 'Consistency rule breached',
    body: (status) =>
      `Your best day is ${status.consistency.toFixed(0)}% of total profit, over the ` +
      `${amount(status.consistency_pct)}% consistency limit. Open MTL Ledger to review it.`,
  },
}

/**
 * Tells a trader that their prop account has broken a rule.
 *
 * The status comes from the `prop_status` RPC, so the push and the compliance
 * card cannot disagree: the browser is not deciding either. One notification per
 * rule per day — the account stays breached all day, and repeating it would turn
 * the alert into noise the trader learns to ignore.
 */
export async function notifyPropBreach(userId: string, now: Date = new Date()): Promise<boolean> {
  const { data, error } = await getAdminClient().rpc('prop_status', { p_user_id: userId })
  if (error) {
    logEvent('warn', 'push_events.prop_status', { userId, error: error.message })
    return false
  }
  if (!data) return false

  const status = data as PropStatus
  if (propStatusLevel(status.status) !== 'breach') return false

  const copy = BREACH_COPY[status.status]
  if (!copy) return false

  const day = now.toISOString().slice(0, 10)
  return pushOnce(userId, 'prop_breach', `${status.status}:${day}`, {
    title: copy.title,
    body: copy.body(status),
    data: { kind: 'prop_breach', status: status.status },
  })
}

/**
 * Tells a phone that does not have the journal running to cover MetaTrader.
 *
 * The soft lock's phone-side enforcement is the accessibility service, and it
 * reads its answer from a value the app writes. With the journal killed nothing
 * writes it, so a day that ended while the trader sat in MetaTrader was covered
 * only once they opened the journal again — the exact moment the lock exists to
 * prevent. This sends that answer instead: a data-only push, because Android
 * shows a message that carries a notification itself and runs no app code for
 * it, so a banner would lose the message that matters.
 *
 * Both modes, because they differ in what the trader may do, not in what they
 * stop: hard refuses the override soft allows. Leaving the phone uncovered in
 * hard mode made the strictest mode the weaker one on the surface most traders
 * use, and the journal wall cannot cover an app that is not running anyway.
 *
 * Once per stop, because a stop that stays true needs one message, but a lift
 * followed by the grace run losing its fresh budget is a second stop on the same
 * day and has to be delivered as one.
 */
export async function notifyDailyStop(userId: string, now: Date = new Date()): Promise<boolean> {
  const admin = getAdminClient()
  const [playbookResult, profileResult] = await Promise.all([
    admin
      .from('playbooks')
      .select('daily_loss_limit, max_trades_per_day, lock_mode')
      .eq('user_id', userId)
      .maybeSingle(),
    admin
      .from('users')
      .select(
        'timezone, subscription_tier, subscription_status, trial_ends_at, current_period_end, max_trades'
      )
      .eq('id', userId)
      .maybeSingle(),
  ])

  if (playbookResult.error || profileResult.error) {
    logEvent('warn', 'push_events.daily_stop_rules', {
      userId,
      error: (playbookResult.error ?? profileResult.error)?.message,
    })
    return false
  }

  // The same answer `/api/day-state` gives the app, so the phone cannot be
  // covering MetaTrader for a stop the app would say had never been reached.
  const mode = effectiveLockMode(
    normalizeLockMode(playbookResult.data?.lock_mode),
    (profileResult.data ?? {}) as AccountState,
    now
  )
  if (mode === 'off') return false

  const rules = normalizeDailyStop({
    limit: playbookResult.data?.daily_loss_limit,
    maxTrades: playbookResult.data?.max_trades_per_day,
    timeZone: profileResult.data?.timezone,
  })
  if (!rules.limit && !rules.maxTrades) return false

  const bounds = zonedDayBounds(now, rules.timeZone)
  let trades
  let dayResult
  try {
    ;[trades, dayResult] = await Promise.all([
      loadDayTrades(userId, bounds),
      admin
        .from('trading_days')
        .select('override_at, reported_breach_at')
        .eq('user_id', userId)
        .eq('day_key', bounds.key)
        .maybeSingle(),
    ])
  } catch (error: unknown) {
    logEvent('warn', 'push_events.daily_stop_trades', { userId, error })
    return false
  }
  if (dayResult.error) {
    // A failed read looks exactly like "no override today", so a stop reached
    // while this table is unreachable would never reach the phone. Say so.
    logEvent('warn', 'push_events.daily_stop_override', {
      userId,
      error: dayResult.error.message,
    })
    return false
  }

  // A stored instant that does not parse is no lift, which is what
  // `computeDayLock` already does with a bad value; the key has to agree.
  const parsedOverride = dayResult.data?.override_at
    ? new Date(dayResult.data.override_at as string)
    : null
  const overrideAt =
    parsedOverride && !Number.isNaN(parsedOverride.getTime()) ? parsedOverride : null

  // A breach a terminal reported from floating profit is a stop with no closed
  // trade behind it; without it here, the phone would stay uncovered while the
  // EA and the journal were walled.
  const parsedBreach = dayResult.data?.reported_breach_at
    ? new Date(dayResult.data.reported_breach_at as string)
    : null
  const reportedBreachAt =
    parsedBreach && !Number.isNaN(parsedBreach.getTime()) ? parsedBreach : null

  const state = computeDayState({ rules, trades, now })
  const { active } = computeDayLock({
    rules,
    mode,
    state,
    trades,
    overrideAt,
    reportedBreachAt,
    now,
  })
  if (!active) return false

  // Keyed on the day *and* the stop it belongs to. The day alone made the
  // re-lock after a lift a duplicate: the journal wall and the EA both engaged
  // again while the phone, still uncovered by the lift, heard nothing until the
  // day rolled over. A lift starts a fresh budget, so the stop that comes from
  // losing it is a new event.
  const stopKey = `${state.dayKey}:${overrideAt ? overrideAt.toISOString() : 'open'}`

  return pushOnce(userId, 'daily_stop', stopKey, {
    silent: true,
    data: {
      kind: 'mt5_lock',
      active: '1',
      until: state.dayEnd,
      day: state.dayKey,
      // The account the cover belongs to. The phone records it so the cover is
      // not lifted by a different journal signing in on the same device after a
      // sign-out, which is otherwise a one-tap way around a stop.
      user: userId,
      // The phone covers either way; it is the gate that decides whether an
      // override is offered, and that needs the mode.
      mode,
    },
  })
}

/**
 * The daily stop, for accounts no terminal can reach.
 *
 * `/api/sync` sends the cover the moment a close lands, which covers every
 * account with an EA or a supervisor session. A trade typed into the journal by
 * hand reaches no hook, and a phone whose app is closed cannot poll — so a stop
 * reached that way used to arrive at nobody. This sweep is the backstop: bounded,
 * once-only through `push_events`, and safe to run as often as the schedule wants.
 */
export async function sweepDailyStops(maxUsers = 200): Promise<number> {
  const admin = getAdminClient()
  const { data, error } = await admin
    .from('playbooks')
    .select('user_id')
    .neq('lock_mode', 'off')
    // A mode with no rule behind it can never lock, so there is nothing to send.
    .or('daily_loss_limit.gt.0,max_trades_per_day.gt.0')
    .limit(maxUsers)

  if (error) {
    logEvent('warn', 'push_events.daily_stop_sweep', { error: error.message })
    return 0
  }

  let sent = 0
  for (const row of data ?? []) {
    if (typeof row.user_id === 'string' && (await notifyDailyStop(row.user_id))) sent += 1
  }
  return sent
}

/**
 * Lifts the cover on a phone whose journal is not running.
 *
 * The mirror of `notifyDailyStop`: a stop lifted in the app or on the web has to
 * uncover MetaTrader on a phone that was told to cover it, and `silent` for the
 * same reason — there is no banner to show, only an instruction to carry out.
 */
/**
 * Age out the two tables that only ever grow.
 *
 * `rate_limits` keeps a counter per key whose window has ended, and `push_events`
 * keeps a dedupe row per send. Neither is a security hole; both are index bloat on
 * the tables the lock path touches on every poll. A day is enough for a limit
 * window, and a week is more than a push key ever needs: a stop's key is the day
 * plus the lift it followed, so nothing older than today can be matched again.
 * Onboarding and nurture rows are the exceptions: their `welcome` and nudge
 * claims must outlive the schedule forever so a one-time message can never be
 * sent twice.
 */
export async function purgeOldState(
  now: Date = new Date()
): Promise<{ rateLimits: number; pushEvents: number }> {
  const admin = getAdminClient()
  const dayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString()
  const weekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString()

  const limits = await admin.from('rate_limits').delete({ count: 'exact' }).lt('reset_at', dayAgo)
  if (limits.error) {
    logEvent('warn', 'push_events.purge_rate_limits', { error: limits.error.message })
  }

  const events = await admin
    .from('push_events')
    .delete({ count: 'exact' })
    .lt('created_at', weekAgo)
    .neq('kind', 'onboarding')
    .neq('kind', 'nurture')
  if (events.error) {
    logEvent('warn', 'push_events.purge_push_events', { error: events.error.message })
  }

  return { rateLimits: limits.count ?? 0, pushEvents: events.count ?? 0 }
}

export async function notifyFreezerRelease(userId: string, dayKey: string): Promise<boolean> {
  return pushOnce(userId, 'daily_stop_release', dayKey, {
    silent: true,
    data: {
      kind: 'mt5_lock',
      active: '0',
      until: '',
      day: dayKey,
      // Scoped like the cover it lifts, so a release for one account cannot
      // uncover another account's day on the same phone.
      user: userId,
    },
  })
}

/**
 * Sweeps every account with prop rules saved, for the cron's safety net.
 *
 * Sequential on purpose: the RPC is a query per account and a burst of five
 * hundred parallel ones against the same tables would slow the site down for
 * everybody else. The limit is what keeps one run bounded.
 */
export async function sweepPropBreaches(now: Date = new Date()): Promise<number> {
  const { data, error } = await getAdminClient()
    .from('prop_rules')
    .select('user_id')
    .limit(SWEEP_LIMIT)
  if (error) {
    logEvent('warn', 'push_events.sweep', { error: error.message })
    return 0
  }

  let sent = 0
  for (const row of (data ?? []) as { user_id: string }[]) {
    try {
      if (await notifyPropBreach(row.user_id, now)) sent += 1
    } catch (failure: unknown) {
      // One account's bad data must not stop the sweep for everyone after it.
      logEvent('error', 'push_events.sweep_one', { userId: row.user_id, error: failure })
    }
  }
  return sent
}

/**
 * Reminds the people whose trial is inside its last day.
 *
 * Not "if it exists": a trial that ended an hour ago is already handled by the
 * gates in `subscription.ts`, and waking someone to tell them something they can
 * no longer act on is worse than silence. The key is the trial's end date, so a
 * rerun of the cron on the same day sends nothing.
 */
export async function notifyTrialEnding(now: Date = new Date()): Promise<number> {
  const until = new Date(now.getTime() + TRIAL_NOTICE_HOURS * 60 * 60 * 1000)

  const { data, error } = await getAdminClient()
    .from('users')
    .select('id, trial_ends_at')
    .eq('subscription_status', 'trial')
    .gt('trial_ends_at', now.toISOString())
    .lte('trial_ends_at', until.toISOString())
    .limit(SWEEP_LIMIT)
  if (error) {
    logEvent('warn', 'push_events.trial_sweep', { error: error.message })
    return 0
  }

  let sent = 0
  for (const row of (data ?? []) as { id: string; trial_ends_at: string }[]) {
    try {
      const day = row.trial_ends_at.slice(0, 10)
      const done = await pushOnce(row.id, 'trial_ending', day, {
        title: 'Your free trial ends tomorrow',
        body:
          'Less than a day of your trial is left. Charts, autosync and prop monitoring stop when it does — ' +
          'open MTL Ledger to keep them.',
        data: { kind: 'trial_ending' },
      })
      if (done) sent += 1
    } catch (failure: unknown) {
      logEvent('error', 'push_events.trial_one', { userId: row.id, error: failure })
    }
  }
  return sent
}
