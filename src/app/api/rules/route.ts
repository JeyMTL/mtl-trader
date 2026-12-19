import { NextResponse } from 'next/server'
import { getAdminClient, getAuthUser } from '@/lib/server-auth'
import { apiError, logEvent } from '@/lib/log'
import { readJsonBody } from '@/lib/request'
import { rateLimit } from '@/lib/rate-limit'
import {
  computeDayLock,
  computeDayState,
  DEFAULT_DAILY_STOP,
  effectiveLockMode,
  evaluateSettingsChange,
  normalizeDailyStop,
  normalizeLockMode,
  type LockMode,
  type TradeForDay,
} from '@/lib/daily-stop'
import { normalizeTimeZone, zonedDayBounds } from '@/lib/timezone'
import { loadDayTrades } from '@/lib/day-trades'
import { notifyFreezerRelease } from '@/lib/push-events'
import type { AccountState } from '@/lib/subscription'

/**
 * The settings that create the daily stop, saved through the server.
 *
 * These three columns — the loss budget, the trade cap and the lock mode — are
 * the rule the stop is computed from, so a client that can write them can end a
 * stop it is inside. The clients used to save them straight to Postgres; the
 * migration now refuses those writes and this route makes them, which is the
 * only place that can also see today's trades and say no.
 *
 * Only loosening is refused while the day is stopped: tightening always goes
 * through, because a trader who has just breached should be able to make the
 * rule stricter immediately.
 *
 * The time zone is here for the same reason. The day is measured on the trader's
 * clock, so moving the clock moves when the day ends and everyone else's idea of
 * "today".
 *
 * Every field is optional: a client that only changed the time zone sends only
 * that, and the rest is read from the stored row.
 */

export const dynamic = 'force-dynamic'

const PLAYBOOK_COLUMNS = 'daily_loss_limit, max_trades_per_day, lock_mode'
const PROFILE_COLUMNS =
  'timezone, subscription_tier, subscription_status, trial_ends_at, current_period_end, max_trades'

/** A column or table the migration has not created yet is not a server error. */
function isMissingSchema(error: { code?: string } | null | undefined): boolean {
  return error?.code === '42P01' || error?.code === '42703'
}

function asNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

interface Stored {
  rules: { limit: number; maxTrades: number; timeZone: string }
  mode: LockMode
  account: AccountState
}

async function loadStored(userId: string): Promise<{ stored: Stored; error: unknown }> {
  const admin = getAdminClient()
  const [playbookResult, profileResult] = await Promise.all([
    admin.from('playbooks').select(PLAYBOOK_COLUMNS).eq('user_id', userId).maybeSingle(),
    admin.from('users').select(PROFILE_COLUMNS).eq('id', userId).maybeSingle(),
  ])

  if (profileResult.error) return { stored: null as unknown as Stored, error: profileResult.error }
  if (playbookResult.error && !isMissingSchema(playbookResult.error)) {
    return { stored: null as unknown as Stored, error: playbookResult.error }
  }

  return {
    stored: {
      rules: normalizeDailyStop({
        limit: playbookResult.data?.daily_loss_limit ?? DEFAULT_DAILY_STOP.limit,
        maxTrades: playbookResult.data?.max_trades_per_day ?? DEFAULT_DAILY_STOP.maxTrades,
        timeZone: profileResult.data?.timezone ?? DEFAULT_DAILY_STOP.timeZone,
      }),
      mode: normalizeLockMode(playbookResult.data?.lock_mode),
      account: (profileResult.data ?? {}) as AccountState,
    },
    error: null,
  }
}

export async function POST(req: Request) {
  try {
    const user = await getAuthUser(req)
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

    const limit = await rateLimit(`rules:${user.id}`, 60, 60 * 60 * 1000)
    if (!limit.ok) {
      return NextResponse.json(
        { error: 'Too many changes. Please try again in a few minutes.' },
        {
          status: 429,
          headers: { 'Retry-After': String(Math.ceil(limit.retryAfterMs / 1000)) },
        }
      )
    }

    const parsed = await readJsonBody<{
      daily_loss_limit?: unknown
      max_trades_per_day?: unknown
      lock_mode?: unknown
      timezone?: unknown
    }>(req, { maxBytes: 4 * 1024 })
    if (!parsed.ok) return parsed.response
    const body = parsed.value

    const { stored, error: readError } = await loadStored(user.id)
    if (readError) {
      return apiError('rules.read', readError, 500, 'Could not read your rules.')
    }

    const patch: Record<string, unknown> = {}

    let nextLimit = stored.rules.limit
    if (body.daily_loss_limit !== undefined && body.daily_loss_limit !== null) {
      const value = asNumber(body.daily_loss_limit)
      if (value === null || value < 0) {
        return NextResponse.json(
          { error: 'The loss budget must be a number of zero or more.' },
          { status: 400 }
        )
      }
      nextLimit = value
      patch.daily_loss_limit = value
    }

    let nextMaxTrades = stored.rules.maxTrades
    if (body.max_trades_per_day !== undefined && body.max_trades_per_day !== null) {
      const value = asNumber(body.max_trades_per_day)
      if (value === null || value < 0) {
        return NextResponse.json(
          { error: 'The trade cap must be a whole number of zero or more.' },
          { status: 400 }
        )
      }
      nextMaxTrades = Math.round(value)
      patch.max_trades_per_day = nextMaxTrades
    }

    let storedMode = stored.mode
    if (body.lock_mode !== undefined && body.lock_mode !== null) {
      if (!['off', 'soft', 'hard'].includes(String(body.lock_mode))) {
        return NextResponse.json(
          { error: 'lock_mode must be "soft" or "hard".' },
          { status: 400 }
        )
      }
      // The journal-only mode is retired. An older client still sending `off`
      // gets the soft lock, so a save cannot turn the MT5 lock off.
      const requested = String(body.lock_mode)
      storedMode = (requested === 'off' ? 'soft' : requested) as LockMode
      patch.lock_mode = storedMode
    }

    let nextTimeZone = stored.rules.timeZone
    if (typeof body.timezone === 'string' && body.timezone.trim() !== '') {
      const zone = normalizeTimeZone(body.timezone.trim())
      try {
        zonedDayBounds(new Date(), zone)
      } catch {
        return NextResponse.json({ error: 'That time zone is not one we know.' }, { status: 400 })
      }
      nextTimeZone = zone
    }

    if (Object.keys(patch).length === 0 && nextTimeZone === stored.rules.timeZone) {
      return NextResponse.json({ error: 'Nothing to change.' }, { status: 400 })
    }

    // What is in force, not what is stored: a Pro-only hard mode on a lapsed
    // account is soft, and the refusal has to be about what is really holding.
    const currentMode = effectiveLockMode(stored.mode, stored.account)
    const nextInForce = effectiveLockMode(storedMode, stored.account)

    const now = new Date()
    const bounds = zonedDayBounds(now, stored.rules.timeZone)
    const [trades, dayResult] = await Promise.all([
      loadDayTrades(user.id, bounds),
      getAdminClient()
        .from('trading_days')
        .select('override_at')
        .eq('user_id', user.id)
        .eq('day_key', bounds.key)
        .maybeSingle(),
    ])

    const state = computeDayState({ rules: stored.rules, trades, now })
    const storedOverride = dayResult.data?.override_at
      ? new Date(dayResult.data.override_at as string)
      : null
    const overrideAt =
      storedOverride && !Number.isNaN(storedOverride.getTime()) ? storedOverride : null

    const verdict = evaluateSettingsChange({
      current: { rules: stored.rules, mode: currentMode },
      proposed: {
        limit: nextLimit,
        maxTrades: nextMaxTrades,
        mode: nextInForce,
        timeZone: nextTimeZone,
      },
      state,
      trades: trades as TradeForDay[],
      overrideAt,
      now,
    })

    if (!verdict.allowed) {
      logEvent('info', 'rules.refused', { userId: user.id, mode: currentMode })
      return NextResponse.json(
        { error: verdict.message, code: 'daily_stop_active' },
        { status: 403 }
      )
    }

    if (Object.keys(patch).length > 0) {
      const { error: saveError } = await getAdminClient().from('playbooks').upsert(
        { user_id: user.id, ...patch, updated_at: now.toISOString() },
        { onConflict: 'user_id' }
      )
      if (saveError) {
        return apiError('rules.save', saveError, 500, 'Could not save your rules.')
      }
    }

    if (nextTimeZone !== stored.rules.timeZone) {
      const { error: zoneError } = await getAdminClient()
        .from('users')
        .update({ timezone: nextTimeZone })
        .eq('id', user.id)
      if (zoneError) {
        return apiError('rules.timezone', zoneError, 500, 'Could not save your time zone.')
      }
    }

    const nextRules = normalizeDailyStop({
      limit: nextLimit,
      maxTrades: nextMaxTrades,
      timeZone: nextTimeZone,
    })
    const nextBounds = zonedDayBounds(now, nextRules.timeZone)
    const nextState = computeDayState({ rules: nextRules, trades, now })
    const nextLock = computeDayLock({
      rules: nextRules,
      mode: nextInForce,
      state: nextState,
      trades,
      // An override belongs to the day it was written on, so a change that moves
      // the day key has none to honour.
      overrideAt: nextBounds.key === bounds.key ? overrideAt : null,
      now,
    })

    // A cover can outlive the rule that created it: a phone whose app is closed
    // holds the freezer until the day ends. Once the rule no longer locks, the
    // phone has to hear it, or it stays covered for a stop that is gone.
    let released = false
    if (!nextLock.active) {
      released = await notifyFreezerRelease(user.id, nextBounds.key)
    }

    return NextResponse.json(
      {
        rules: { limit: nextRules.limit, maxTrades: nextRules.maxTrades },
        mode: storedMode,
        // Differs from `mode` when hard is a Pro feature this account lacks.
        effectiveMode: nextInForce,
        timeZone: nextRules.timeZone,
        day: { key: nextBounds.key, start: nextBounds.start, end: nextBounds.end },
        lock: { mode: nextInForce, active: nextLock.active },
        released,
      },
      { headers: { 'Cache-Control': 'no-store' } }
    )
  } catch (error: unknown) {
    return apiError('rules.post', error, 500, 'Could not save your rules.')
  }
}

/** The current settings, so a client can render the form without a direct read. */
export async function GET(req: Request) {
  try {
    const user = await getAuthUser(req)
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

    const { stored, error } = await loadStored(user.id)
    if (error) {
      return apiError('rules.get', error, 500, 'Could not read your rules.')
    }

    return NextResponse.json(
      {
        rules: { limit: stored.rules.limit, maxTrades: stored.rules.maxTrades },
        mode: stored.mode,
        effectiveMode: effectiveLockMode(stored.mode, stored.account),
        timeZone: stored.rules.timeZone,
      },
      { headers: { 'Cache-Control': 'no-store' } }
    )
  } catch (error: unknown) {
    return apiError('rules.get', error, 500, 'Could not read your rules.')
  }
}
