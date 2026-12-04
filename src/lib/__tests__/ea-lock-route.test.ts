import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  trades: [] as Record<string, unknown>[],
  playbook: null as Record<string, unknown> | null,
  user: null as Record<string, unknown> | null,
}))

vi.mock('@/lib/rate-limit', () => ({
  rateLimit: async () => ({ ok: true, retryAfterMs: 0 }),
  clientKey: () => 'test',
}))

vi.mock('@/lib/auth-guards', () => ({
  hasValidBearer: () => false,
}))

vi.mock('@/lib/server-auth', () => {
  const single = (row: Record<string, unknown> | null) => {
    const chain: Record<string, unknown> = {}
    chain.select = () => chain
    chain.eq = () => chain
    chain.maybeSingle = async () => ({ data: row, error: null })
    return chain
  }

  // PostgREST returns only the columns the select asked for, which is exactly
  // how a trimmed column list hides a trade from the day's total.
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
    chain.then = (
      resolve: (value: unknown) => unknown,
      reject?: (reason: unknown) => unknown
    ) => {
      const keys = columns.split(',').map((key) => key.trim())
      const data = rows.map((row) =>
        Object.fromEntries(keys.filter((key) => key in row).map((key) => [key, row[key]]))
      )
      return Promise.resolve({ data, error: null }).then(resolve, reject)
    }
    return chain
  }

  return {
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

async function lock(): Promise<{ status: number; body: Record<string, unknown> }> {
  const { GET } = await import('@/app/api/ea/lock/route')
  const response = await GET(
    new Request('http://localhost/api/ea/lock?userId=u1', {
      headers: { Authorization: 'Bearer tok' },
    })
  )
  return { status: response.status, body: (await response.json()) as Record<string, unknown> }
}

beforeEach(() => {
  state.user = {
    id: 'u1',
    agent_token: 'tok',
    timezone: 'UTC',
    subscription_tier: 'pro',
    subscription_status: 'active',
    trial_ends_at: null,
    current_period_end: '2099-01-01T00:00:00.000Z',
    max_trades: -1,
  }
  state.playbook = { daily_loss_limit: 100, max_trades_per_day: 0, lock_mode: 'hard' }
})

describe('GET /api/ea/lock', () => {
  it('locks on a day breached by a trade that has only an open time', async () => {
    const openedAt = new Date().toISOString()
    state.trades = [
      { id: 't1', pnl: -150, close_time: null, open_time: openedAt, created_at: openedAt },
    ]

    const { status, body } = await lock()

    expect(status).toBe(200)
    expect(body.locked).toBe(true)
    expect(body.mode).toBe('hard')
    expect(body.since).toBe(openedAt)
  })

  it('stays open while the day is inside its budget', async () => {
    const openedAt = new Date().toISOString()
    state.trades = [
      { id: 't1', pnl: -40, close_time: openedAt, open_time: openedAt, created_at: openedAt },
    ]

    const { body } = await lock()

    expect(body.locked).toBe(false)
  })
})
