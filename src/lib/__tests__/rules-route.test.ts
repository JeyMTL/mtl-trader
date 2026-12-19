import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The rules route is the only place a client can change the settings that create
 * the daily stop. These cases pin the two things that matter: a stopped day
 * cannot be loosened, and a save that ends the stop tells the phone.
 */

const state = vi.hoisted(() => ({
  trades: [] as Record<string, unknown>[],
  playbook: null as Record<string, unknown> | null,
  user: null as Record<string, unknown> | null,
  writes: [] as { table: string; payload: Record<string, unknown> }[],
  released: [] as string[],
}))

vi.mock('@/lib/rate-limit', () => ({
  rateLimit: async () => ({ ok: true, retryAfterMs: 0 }),
}))

vi.mock('@/lib/server-auth', () => {
  const single = (row: Record<string, unknown> | null) => {
    const chain: Record<string, unknown> = {}
    chain.select = () => chain
    chain.eq = () => chain
    chain.maybeSingle = async () => ({ data: row, error: null })
    chain.upsert = async (payload: Record<string, unknown>) => {
      state.writes.push({ table: 'playbooks', payload })
      return { error: null }
    }
    chain.update = (payload: Record<string, unknown>) => {
      state.writes.push({ table: 'users', payload })
      const next: Record<string, unknown> = {}
      next.eq = async () => ({ error: null })
      return next
    }
    return chain
  }

  // PostgREST projects the columns the select asked for.
  const trades = (rows: Record<string, unknown>[]) => {
    let columns = ''
    const chain: Record<string, unknown> = {}
    chain.select = (value: string) => {
      columns = value
      return chain
    }
    chain.eq = () => chain
    chain.gte = () => chain
    chain.lt = () => chain
    chain.is = () => chain
    chain.then = (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) => {
      const keys = columns.split(',').map((key) => key.trim())
      const data = rows.map((row) =>
        Object.fromEntries(keys.filter((key) => key in row).map((key) => [key, row[key]]))
      )
      return Promise.resolve({ data, error: null }).then(resolve, reject)
    }
    return chain
  }

  return {
    getAuthUser: async () => ({ id: 'u1', email: 'trader@example.com' }),
    getAdminClient: () => ({
      from: (table: string) => {
        if (table === 'trades') return trades(state.trades)
        if (table === 'playbooks') return single(state.playbook)
        if (table === 'trading_days') return single(null)
        return single(state.user)
      },
    }),
  }
})

vi.mock('@/lib/push-events', () => ({
  notifyFreezerRelease: async (userId: string, dayKey: string) => {
    state.released.push(dayKey)
    return true
  },
}))

async function save(body: Record<string, unknown>) {
  const { POST } = await import('@/app/api/rules/route')
  const response = await POST(
    new Request('http://localhost/api/rules', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
  )
  return { status: response.status, body: (await response.json()) as Record<string, unknown> }
}

beforeEach(() => {
  state.writes = []
  state.released = []
  state.user = {
    id: 'u1',
    timezone: 'UTC',
    subscription_tier: 'pro',
    subscription_status: 'active',
    trial_ends_at: null,
    // A paid period in the future, so `hard` really is in force: without it
    // `effectiveLockMode` downgrades the stored hard mode to soft.
    current_period_end: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
    max_trades: 100,
  }
})

describe('POST /api/rules', () => {
  it('refuses to raise the budget while a hard stop is holding', async () => {
    state.playbook = { daily_loss_limit: 200, max_trades_per_day: 0, lock_mode: 'hard' }
    state.trades = [
      {
        id: 't1',
        pnl: -250,
        close_time: new Date().toISOString(),
        open_time: new Date().toISOString(),
      },
    ]

    const result = await save({ daily_loss_limit: 2000 })

    expect(result.status).toBe(403)
    expect(result.body.code).toBe('daily_stop_active')
    expect(state.writes).toHaveLength(0)
    expect(state.released).toHaveLength(0)
  })

  it('saves a raised budget on a day that is not stopped, and releases the cover', async () => {
    state.playbook = { daily_loss_limit: 200, max_trades_per_day: 0, lock_mode: 'soft' }
    state.trades = []

    const result = await save({ daily_loss_limit: 2000, lock_mode: 'soft' })

    expect(result.status).toBe(200)
    expect(state.writes).toHaveLength(1)
    expect(state.writes[0].payload.daily_loss_limit).toBe(2000)
    // Nothing is locked, so any cover left on a phone is stale and must go.
    expect(state.released).toHaveLength(1)
  })

  it('accepts a time-zone-only change without touching the rule', async () => {
    state.playbook = { daily_loss_limit: 0, max_trades_per_day: 0, lock_mode: 'off' }
    state.trades = []

    const result = await save({ timezone: 'Europe/Berlin' })

    expect(result.status).toBe(200)
    expect(state.writes).toHaveLength(1)
    expect(state.writes[0].table).toBe('users')
    expect(state.writes[0].payload.timezone).toBe('Europe/Berlin')
  })

  it('rejects an unknown lock mode before it reaches the database', async () => {
    state.playbook = { daily_loss_limit: 0, max_trades_per_day: 0, lock_mode: 'off' }
    state.trades = []

    const result = await save({ lock_mode: 'none' })

    expect(result.status).toBe(400)
    expect(state.writes).toHaveLength(0)
  })

  it('turns a request to switch the lock off into the soft lock', async () => {
    state.playbook = { daily_loss_limit: 200, max_trades_per_day: 0, lock_mode: 'soft' }
    state.trades = []

    const result = await save({ lock_mode: 'off' })

    expect(result.status).toBe(200)
    expect(state.writes).toHaveLength(1)
    expect(state.writes[0].payload.lock_mode).toBe('soft')
    expect(result.body.mode).toBe('soft')
  })
})
