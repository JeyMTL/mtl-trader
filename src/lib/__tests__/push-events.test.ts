import { describe, it, expect, beforeEach, vi } from 'vitest'

type Row = Record<string, unknown>

const state = vi.hoisted(() => ({
  /** Rows already claimed in `push_events`, as `${user}:${kind}:${key}`. */
  claimed: new Set<string>(),
  tableMissing: false,
  propStatus: null as Row | null,
  propError: null as { message: string } | null,
  trialUsers: [] as Row[],
  propRuleUsers: [] as Row[],
  playbookRows: [] as Row[],
  userZones: [] as Row[],
  /** Every window the users query asked for, so the trial cut-off is testable. */
  windows: [] as { gt?: string; lte?: string }[],
  sends: [] as {
    userId: string
    title?: string
    body?: string
    data?: Record<string, string>
    silent?: boolean
  }[],
  sendResult: { sent: 1, failed: 0, skipped: false },
  deleted: [] as Row[],
  purged: [] as { table: string; filters: Record<string, unknown> }[],
  /** The daily-stop reads: one playbook, one profile, one day row, one trade list. */
  playbookSingle: null as Row | null,
  profileSingle: null as Row | null,
  dayRow: null as Row | null,
  rowError: null as { message: string; code?: string } | null,
  dayTrades: [] as Row[],
}))

/** Just enough query builder for the three tables this module touches. */
function chain(table: string) {
  const filters: Record<string, unknown> = {}
  const build: Record<string, unknown> = {
    select: () => build,
    in: () => ({
      then: (resolve: (value: unknown) => unknown) =>
        Promise.resolve({ data: state.userZones, error: null }).then(resolve),
    }),
    limit: async () => {
      if (table === 'prop_rules') return { data: state.propRuleUsers, error: null }
      if (table === 'playbooks') return { data: state.playbookRows, error: null }
      return { data: state.trialUsers, error: null }
    },
    eq: (column: string, value: unknown) => {
      filters[column] = value
      return build
    },
    maybeSingle: async () => {
      if (table === 'playbooks') return { data: state.playbookSingle, error: state.rowError }
      if (table === 'users') return { data: state.profileSingle, error: state.rowError }
      if (table === 'trading_days') return { data: state.dayRow, error: null }
      return { data: null, error: null }
    },
    gte: () => build,
    lt: () => build,
    is: () => build,
    then: (resolve: (value: unknown) => unknown) =>
      Promise.resolve({ data: [], error: null }).then(resolve),
    gt: (column: string, value: unknown) => {
      filters[`gt:${column}`] = value
      return build
    },
    lte: (column: string, value: unknown) => {
      filters[`lte:${column}`] = value
      state.windows.push({ gt: filters['gt:trial_ends_at'] as string, lte: value as string })
      return build
    },
    insert: async (row: Row) => {
      if (state.tableMissing) return { error: { code: '42P01', message: 'missing table' } }
      const key = `${row.user_id}:${row.kind}:${row.event_key}`
      if (state.claimed.has(key)) {
        return { error: { code: '23505', message: 'duplicate key value' } }
      }
      state.claimed.add(key)
      return { error: null }
    },
    delete: () => {
      const pending: Row = {}
      const filters: Record<string, unknown> = {}
      const builder: Record<string, unknown> = {
        eq: (column: string, value: unknown) => {
          pending[column as string] = value
          return builder
        },
        lt: (column: string, value: unknown) => {
          filters[`lt:${column}`] = value
          return builder
        },
        neq: (column: string, value: unknown) => {
          const excluded = (filters.neq as [string, unknown][] | undefined) ?? []
          excluded.push([column, value])
          filters.neq = excluded
          return builder
        },
        then: (resolve: (value: unknown) => unknown) => {
          if (table === 'rate_limits') {
            return Promise.resolve({ error: null, count: 0 }).then(resolve)
          }
          if (filters.neq) {
            state.purged.push({ table, filters })
            return Promise.resolve({ error: null, count: 0 }).then(resolve)
          }
          const key = `${pending.user_id}:${pending.kind}:${pending.event_key}`
          state.claimed.delete(key)
          state.deleted.push(pending)
          return Promise.resolve({ error: null }).then(resolve)
        },
      }
      return builder
    },
  }
  return build
}

vi.mock('@/lib/server-auth', () => ({
  getAdminClient: () => ({
    from: (table: string) => chain(table),
    rpc: async () => ({ data: state.propStatus, error: state.propError }),
  }),
}))

vi.mock('@/lib/push', () => ({
  sendPushToUser: async (
    userId: string,
    notification: {
      title?: string
      body?: string
      data?: Record<string, string>
      silent?: boolean
    }
  ) => {
    state.sends.push({ userId, ...notification })
    return state.sendResult
  },
}))

// The daily-stop push only needs the trade list. Reading it from the real
// tables is covered where that code lives.
vi.mock('@/lib/day-trades', () => ({
  loadDayTrades: async () => state.dayTrades,
}))

vi.mock('@/lib/log', () => ({ logEvent: () => {} }))

import {
  notifyDailyStop,
  notifyFreezerRelease,
  notifyPropBreach,
  notifySessionStarting,
  notifyTrialEnding,
  purgeOldState,
  sweepPropBreaches,
} from '@/lib/push-events'

function breachStatus(over: Row = {}): Row {
  return {
    configured: true,
    status: 'breach_daily',
    daily_pnl: -520.4,
    daily_loss_limit: 500,
    drawdown: 0,
    drawdown_limit: 1000,
    consistency: 0,
    consistency_pct: 30,
    ...over,
  }
}

beforeEach(() => {
  state.claimed.clear()
  state.tableMissing = false
  state.propStatus = null
  state.propError = null
  state.trialUsers = []
  state.propRuleUsers = []
  state.playbookRows = []
  state.userZones = []
  state.windows = []
  state.sends = []
  state.sendResult = { sent: 1, failed: 0, skipped: false }
  state.deleted = []
  state.purged = []
  state.playbookSingle = null
  state.profileSingle = null
  state.dayRow = null
  state.rowError = null
  state.dayTrades = []
})

describe('purgeOldState', () => {
  it('keeps onboarding and nurture claims while older push events are purged', async () => {
    await purgeOldState(new Date('2026-12-25T00:00:00Z'))

    const events = state.purged.find((entry) => entry.table === 'push_events')
    expect(events?.filters.neq).toEqual([
      ['kind', 'onboarding'],
      ['kind', 'nurture'],
    ])
    expect(events?.filters['lt:created_at']).toBe('2026-12-18T00:00:00.000Z')
  })
})

describe('prop breach notifications', () => {
  it('wakes the trader once with the numbers that broke', async () => {
    state.propStatus = breachStatus()

    expect(await notifyPropBreach('u1', new Date('2026-11-24T10:00:00Z'))).toBe(true)

    expect(state.sends).toHaveLength(1)
    expect(state.sends[0].title).toBe('Daily loss limit breached')
    expect(state.sends[0].body).toContain('-520.40')
    expect(state.sends[0].body).toContain('500.00')
  })

  it('says nothing while the account is merely close to a limit', async () => {
    state.propStatus = breachStatus({ status: 'warn_daily' })
    expect(await notifyPropBreach('u1')).toBe(false)
    expect(state.sends).toEqual([])
  })

  it('says nothing for an account that keeps no prop rules', async () => {
    state.propStatus = { configured: false }
    expect(await notifyPropBreach('u1')).toBe(false)
    expect(state.sends).toEqual([])
  })

  it('does not repeat itself while the breach lasts, but does speak on a new day', async () => {
    state.propStatus = breachStatus()
    const monday = new Date('2026-11-24T10:00:00Z')
    const tuesday = new Date('2026-11-25T10:00:00Z')

    await notifyPropBreach('u1', monday)
    await notifyPropBreach('u1', monday)
    expect(state.sends).toHaveLength(1)

    await notifyPropBreach('u1', tuesday)
    expect(state.sends).toHaveLength(2)
  })

  it('uses the drawdown wording when drawdown is the rule that broke', async () => {
    state.propStatus = breachStatus({ status: 'breach_drawdown', drawdown: 1040, drawdown_limit: 1000 })
    await notifyPropBreach('u1')
    expect(state.sends[0].title).toBe('Drawdown limit breached')
    expect(state.sends[0].body).toContain('1,040.00')
  })

  it('gives the claim back when nothing was actually delivered', async () => {
    state.propStatus = breachStatus()
    state.sendResult = { sent: 0, failed: 0, skipped: true }

    expect(await notifyPropBreach('u1')).toBe(false)
    expect(state.deleted).toHaveLength(1)

    // The retry has to be able to deliver, which it could not if the claim had
    // survived the failed send.
    state.sendResult = { sent: 1, failed: 0, skipped: false }
    expect(await notifyPropBreach('u1')).toBe(true)
    expect(state.sends).toHaveLength(2)
  })

  it('stays quiet rather than spamming when the dedupe table is missing', async () => {
    state.propStatus = breachStatus()
    state.tableMissing = true

    expect(await notifyPropBreach('u1')).toBe(false)
    expect(state.sends).toEqual([])
  })

  it('sweeps every account with rules saved', async () => {
    state.propRuleUsers = [{ user_id: 'u1' }, { user_id: 'u2' }]
    state.propStatus = breachStatus()

    expect(await sweepPropBreaches()).toBe(2)
    expect(state.sends).toHaveLength(2)
  })
})

describe('covering MetaTrader from the server', () => {
  const at = new Date('2026-11-28T14:00:00Z')

  function softDay(over: Row = {}) {
    state.playbookSingle = {
      daily_loss_limit: 500,
      max_trades_per_day: 3,
      lock_mode: 'soft',
      ...over,
    }
    state.profileSingle = {
      timezone: 'UTC',
      subscription_tier: 'basic',
      subscription_status: 'active',
      trial_ends_at: null,
      current_period_end: null,
      max_trades: 0,
    }
    state.dayTrades = [
      { id: 't1', pnl: -520, close_time: '2026-11-28T13:00:00Z' },
    ]
  }

  it('sends the cover as data only, because a banner runs no app code', async () => {
    softDay()

    expect(await notifyDailyStop('u1', at)).toBe(true)

    expect(state.sends).toHaveLength(1)
    expect(state.sends[0].silent).toBe(true)
    expect(state.sends[0].title).toBeUndefined()
    expect(state.sends[0].data).toMatchObject({ kind: 'mt5_lock', active: '1' })
    expect(state.sends[0].data?.until).toBe('2026-11-29T00:00:00.000Z')
  })

  it('says nothing while the day is still inside its budget', async () => {
    softDay()
    state.dayTrades = [{ id: 't1', pnl: -10, close_time: '2026-11-28T13:00:00Z' }]

    expect(await notifyDailyStop('u1', at)).toBe(false)
    expect(state.sends).toEqual([])
  })

  it('covers the phone in hard mode too, and says which mode it is', async () => {
    // Hard refuses the override soft allows; it does not leave MT5 usable on the
    // phone. The wall cannot cover an app that is not running.
    softDay({ lock_mode: 'hard' })
    // A hard lock needs the Pro tools that enforce it, or it degrades to soft.
    state.profileSingle = {
      ...state.profileSingle,
      subscription_status: 'trial',
      trial_ends_at: '2026-12-10T00:00:00Z',
    }

    expect(await notifyDailyStop('u1', at)).toBe(true)
    expect(state.sends).toHaveLength(1)
    expect(state.sends[0].data).toMatchObject({ kind: 'mt5_lock', active: '1', mode: 'hard' })
  })

  it('covers once for the day, not once per synced trade', async () => {
    softDay()

    await notifyDailyStop('u1', at)
    await notifyDailyStop('u1', new Date('2026-11-28T14:05:00Z'))

    expect(state.sends).toHaveLength(1)
  })

  it('stays quiet when the stop was already lifted today', async () => {
    softDay()
    // An override is one grace run: nothing closed since it, so the day is open.
    state.dayRow = { override_at: '2026-11-28T13:30:00Z' }
    state.dayTrades = [
      { id: 't1', pnl: -520, close_time: '2026-11-28T13:00:00Z' },
    ]

    expect(await notifyDailyStop('u1', at)).toBe(false)
    expect(state.sends).toEqual([])
  })

  it('re-covers the day if the fresh budget goes too', async () => {
    softDay()
    state.dayRow = { override_at: '2026-11-28T13:30:00Z' }
    state.dayTrades = [
      { id: 't1', pnl: -520, close_time: '2026-11-28T13:00:00Z' },
      { id: 't2', pnl: -510, close_time: '2026-11-28T13:45:00Z' },
    ]

    expect(await notifyDailyStop('u1', at)).toBe(true)
    expect(state.sends).toHaveLength(1)
  })

  it('re-covers after a lift whose grace run went too, in the order the phone sees it', async () => {
    softDay()
    // The day ends while the phone sits in MetaTrader.
    expect(await notifyDailyStop('u1', at)).toBe(true)
    // The trader writes the lift in the journal, which uncovers the phone.
    expect(await notifyFreezerRelease('u1', '2026-11-28')).toBe(true)

    // The fresh budget goes too, so the stop is back on for the rest of the day.
    state.dayRow = { override_at: '2026-11-28T13:30:00Z' }
    state.dayTrades = [
      { id: 't1', pnl: -520, close_time: '2026-11-28T13:00:00Z' },
      { id: 't2', pnl: -510, close_time: '2026-11-28T13:45:00Z' },
    ]

    expect(await notifyDailyStop('u1', new Date('2026-11-28T14:00:00Z'))).toBe(true)
    expect(state.sends.at(-1)?.data).toMatchObject({ kind: 'mt5_lock', active: '1' })
  })

  it('does not fail the caller when the rules cannot be read', async () => {
    softDay()
    state.rowError = { message: 'boom' }

    expect(await notifyDailyStop('u1', at)).toBe(false)
  })

  it('lifts the cover with the same channel', async () => {
    expect(await notifyFreezerRelease('u1', '2026-11-28')).toBe(true)
    expect(state.sends[0].silent).toBe(true)
    expect(state.sends[0].data).toMatchObject({ kind: 'mt5_lock', active: '0' })

    // A second lift for the same day is not news.
    expect(await notifyFreezerRelease('u1', '2026-11-28')).toBe(false)
  })
})

describe('session reminders', () => {
  const playbook = {
    user_id: 'u1',
    rules: ['No trades before the London open.'],
    days: [1, 2, 3, 4, 5],
    sessions: [{ id: 's1', label: 'London', start: '13:09', end: '15:00' }],
    reminder_minutes: 60,
    reminders_enabled: true,
  }

  beforeEach(() => {
    state.playbookRows = [playbook]
    state.userZones = [{ id: 'u1', timezone: 'UTC' }]
  })

  it('pushes when the session is inside the lead window, with the countdown', async () => {
    expect(await notifySessionStarting(new Date('2026-11-24T12:30:00Z'))).toBe(1)
    expect(state.sends).toHaveLength(1)
    expect(state.sends[0].title).toBe('London starts in 39 min')
  })

  it('says nothing an hour earlier', async () => {
    expect(await notifySessionStarting(new Date('2026-11-24T10:00:00Z'))).toBe(0)
    expect(state.sends).toEqual([])
  })

  it('does not start over while the window is open', async () => {
    const at = new Date('2026-11-24T12:30:00Z')
    await notifySessionStarting(at)
    await notifySessionStarting(new Date('2026-11-24T12:35:00Z'))
    expect(state.sends).toHaveLength(1)
  })

  it('says nothing to a trader with no rules to review', async () => {
    state.playbookRows = [{ ...playbook, rules: [] }]
    expect(await notifySessionStarting(new Date('2026-11-24T12:30:00Z'))).toBe(0)
    expect(state.sends).toEqual([])
  })
})

describe('trial ending notifications', () => {
  it('asks only for trials ending inside the next day', async () => {
    const now = new Date('2026-11-24T10:00:00Z')
    state.trialUsers = [{ id: 'u1', trial_ends_at: '2026-11-25T06:00:00Z' }]

    expect(await notifyTrialEnding(now)).toBe(1)

    expect(state.windows).toHaveLength(1)
    expect(state.windows[0].gt).toBe(now.toISOString())
    expect(state.windows[0].lte).toBe(new Date('2026-11-25T10:00:00Z').toISOString())
    expect(state.sends[0].title).toContain('trial')
  })

  it('sends once per trial, not once per sweep', async () => {
    state.trialUsers = [{ id: 'u1', trial_ends_at: '2026-11-25T06:00:00Z' }]

    await notifyTrialEnding()
    await notifyTrialEnding()

    expect(state.sends).toHaveLength(1)
  })
})
