import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  computeDayLock,
  computeDayState,
  normalizeDailyStop,
  type TradeForDay,
} from '@/lib/daily-stop'

/**
 * A day can be over without a closed trade. These pin both halves: the lock
 * honours a reported floating breach, and the terminal's report is what records
 * it so the journal and the phone agree with the terminal that measured it.
 */

const NOW = new Date('2026-12-04T15:00:00Z')
const rules = normalizeDailyStop({ limit: 200, maxTrades: 0, timeZone: 'UTC' })
const quiet: TradeForDay[] = []
const state = computeDayState({ rules, trades: quiet, now: NOW })

describe('computeDayLock with a reported breach', () => {
  it('holds the day when a terminal reported floating at the budget', () => {
    const { active } = computeDayLock({
      rules,
      mode: 'hard',
      state,
      trades: quiet,
      reportedBreachAt: new Date('2026-12-04T11:00:00Z'),
      now: NOW,
    })
    expect(active).toBe(true)
  })

  it('stays shut when the reported breach is before the lift and the day is quiet after it', () => {
    const { active } = computeDayLock({
      rules,
      mode: 'soft',
      state,
      trades: quiet,
      reportedBreachAt: new Date('2026-12-04T11:00:00Z'),
      overrideAt: new Date('2026-12-04T12:00:00Z'),
      now: NOW,
    })
    expect(active).toBe(false)
  })

  it('re-arms when a breach is reported after the lift', () => {
    const { active } = computeDayLock({
      rules,
      mode: 'soft',
      state,
      trades: quiet,
      reportedBreachAt: new Date('2026-12-04T13:00:00Z'),
      overrideAt: new Date('2026-12-04T12:00:00Z'),
      now: NOW,
    })
    expect(active).toBe(true)
  })

  it('ignores an unparseable instant', () => {
    const { active } = computeDayLock({
      rules,
      mode: 'hard',
      state,
      trades: quiet,
      reportedBreachAt: new Date('not a date'),
      now: NOW,
    })
    expect(active).toBe(false)
  })
})

// --- the route that records the report -----------------------------------

const route = vi.hoisted(() => ({
  playbook: null as Record<string, unknown> | null,
  user: null as Record<string, unknown> | null,
  day: null as Record<string, unknown> | null,
  upserts: [] as Record<string, unknown>[],
  pushes: 0,
}))

vi.mock('@/lib/rate-limit', () => ({
  rateLimit: async () => ({ ok: true, retryAfterMs: 0 }),
  clientKey: () => 'test',
}))

vi.mock('@/lib/auth-guards', () => ({
  hasValidBearer: (req: Request, secret: string | undefined) =>
    Boolean(secret) && req.headers.get('authorization') === `Bearer ${secret}`,
}))

vi.mock('@/lib/push-events', () => ({
  notifyDailyStop: async () => {
    route.pushes += 1
    return true
  },
}))

vi.mock('@/lib/server-auth', () => {
  const chain = (row: Record<string, unknown> | null, table: string) => {
    const node: Record<string, unknown> = {}
    node.select = () => node
    node.eq = () => node
    node.gte = () => node
    node.lt = () => node
    node.is = () => node
    node.maybeSingle = async () => ({ data: row, error: null })
    node.upsert = async (payload: Record<string, unknown>) => {
      route.upserts.push({ table, ...payload })
      return { error: null }
    }
    node.then = (resolve: (value: unknown) => unknown) =>
      Promise.resolve({ data: [], error: null }).then(resolve)
    return node
  }

  return {
    getAdminClient: () => ({
      from: (table: string) => {
        if (table === 'playbooks') return chain(route.playbook, table)
        if (table === 'users') return chain(route.user, table)
        if (table === 'trading_days') return chain(route.day, table)
        return chain(null, table)
      },
    }),
  }
})

async function report(floating: number) {
  const { POST } = await import('@/app/api/ea/lock/route')
  const response = await POST(
    new Request('http://localhost/api/ea/lock', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok' },
      body: JSON.stringify({ userId: 'u1', floating }),
    })
  )
  return { status: response.status, body: (await response.json()) as Record<string, unknown> }
}

describe('POST /api/ea/lock', () => {
  beforeEach(() => {
    route.upserts = []
    route.pushes = 0
    route.day = null
    route.playbook = { daily_loss_limit: 200, max_trades_per_day: 0, lock_mode: 'hard' }
    route.user = {
      id: 'u1',
      agent_token: 'tok',
      timezone: 'UTC',
      subscription_tier: 'pro',
      subscription_status: 'active',
      trial_ends_at: null,
      current_period_end: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
      max_trades: 100,
    }
  })

  it('records a floating loss at the budget and locks the day', async () => {
    const result = await report(-300)

    expect(result.status).toBe(200)
    expect(result.body.locked).toBe(true)
    expect(result.body.combined).toBeLessThanOrEqual(-200)
    expect(route.upserts).toHaveLength(1)
    expect(route.upserts[0].reported_breach_pnl).toBeLessThanOrEqual(-200)
    expect(route.pushes).toBe(1)
  })

  it('says nothing when the loss is inside the budget', async () => {
    const result = await report(-20)

    expect(result.status).toBe(200)
    expect(result.body.locked).toBe(false)
    expect(route.upserts).toHaveLength(0)
    expect(route.pushes).toBe(0)
  })

  it('ignores a report when no budget is configured', async () => {
    route.playbook = { daily_loss_limit: 0, max_trades_per_day: 0, lock_mode: 'hard' }
    const result = await report(-5000)

    expect(result.body.locked).toBe(false)
    expect(route.upserts).toHaveLength(0)
  })
})
