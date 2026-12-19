import { describe, it, expect, beforeEach, vi } from 'vitest'

type Row = Record<string, unknown>

const state = vi.hoisted(() => ({
  users: [] as Row[],
  trades: [] as Row[],
  usersError: null as { message: string } | null,
  tradesError: null as { message: string } | null,
  configured: true,
  result: { ok: true } as { ok: true } | { ok: false; error: string },
  sent: [] as { to: string; subject: string; text: string }[],
  claims: new Set<string>(),
  released: [] as string[],
}))

interface Filter {
  op: 'gte' | 'lt' | 'is'
  column: string
  value: unknown
}

function matches(row: Row, filter: Filter): boolean {
  const value = row[filter.column]
  if (filter.op === 'is') {
    return filter.value === null ? value === null || value === undefined : value === filter.value
  }
  if (typeof value !== 'string') return false
  const bound = String(filter.value)
  return filter.op === 'gte' ? value >= bound : value < bound
}

/** Just enough query builder for the two tables this module reads. */
function chain(table: string) {
  const filters: Filter[] = []
  const build: Record<string, unknown> = {
    select: () => build,
    limit: async () => ({
      data: table === 'users' ? state.users : [],
      error: state.usersError,
    }),
    gte: (column: string, value: unknown) => {
      filters.push({ op: 'gte', column, value })
      return build
    },
    lt: (column: string, value: unknown) => {
      filters.push({ op: 'lt', column, value })
      return build
    },
    is: (column: string, value: unknown) => {
      filters.push({ op: 'is', column, value })
      return build
    },
    then: (resolve: (value: unknown) => unknown) => {
      const rows = table === 'trades' && !state.tradesError
        ? state.trades.filter((row) => filters.every((filter) => matches(row, filter)))
        : []
      return Promise.resolve({
        data: rows,
        error: table === 'trades' ? state.tradesError : null,
      }).then(resolve)
    },
  }
  return build
}

vi.mock('@/lib/server-auth', () => ({
  getAdminClient: () => ({
    from: (table: string) => chain(table),
  }),
}))

vi.mock('@/lib/email', () => ({
  emailConfigured: () => state.configured,
  sendEmail: async (message: { to: string; subject: string; text: string }) => {
    state.sent.push(message)
    return state.result
  },
}))

vi.mock('@/lib/push-events', () => ({
  claimPushEvent: async (userId: string, kind: string, key: string) => {
    const id = `${userId}:${kind}:${key}`
    if (state.claims.has(id)) return 'duplicate'
    state.claims.add(id)
    return 'claimed'
  },
  releasePushEvent: async (userId: string, kind: string, key: string) => {
    const id = `${userId}:${kind}:${key}`
    state.claims.delete(id)
    state.released.push(id)
  },
}))

vi.mock('@/lib/log', () => ({ logEvent: () => {} }))

import { sendDailyRecaps } from '@/lib/daily-recap'

const now = new Date('2026-12-19T09:00:00Z')

function user(over: Row = {}): Row {
  return {
    id: 'u1',
    email: 'trader@example.com',
    full_name: 'Sam Trader',
    timezone: 'UTC',
    notifications_email: true,
    notifications_daily: true,
    ...over,
  }
}

function trade(over: Row = {}): Row {
  return {
    user_id: 'u1',
    id: 't1',
    pnl: 120.5,
    close_time: '2026-12-18T15:00:00Z',
    open_time: '2026-12-18T14:00:00Z',
    created_at: '2026-12-18T15:00:00Z',
    notes: null,
    ...over,
  }
}

beforeEach(() => {
  state.users = []
  state.trades = []
  state.usersError = null
  state.tradesError = null
  state.configured = true
  state.result = { ok: true }
  state.sent = []
  state.claims.clear()
  state.released = []
})

describe('sendDailyRecaps', () => {
  it('mails once for yesterday and does not repeat on a second run', async () => {
    state.users = [user()]
    state.trades = [
      trade({ id: 't1', pnl: 150, notes: 'Clean breakout' }),
      trade({ id: 't2', pnl: -29.5, notes: null }),
    ]

    const first = await sendDailyRecaps(now)

    expect(first.sent).toBe(1)
    expect(state.sent).toHaveLength(1)
    expect(state.sent[0].to).toBe('trader@example.com')
    expect(state.sent[0].subject).toBe('+$120.50 on 2 trades yesterday')
    expect(state.sent[0].text).toContain('Without a note: 1')
    expect([...state.claims]).toEqual(['u1:daily_recap:2026-12-18'])

    const second = await sendDailyRecaps(now)
    expect(second.sent).toBe(0)
    expect(state.sent).toHaveLength(1)
  })

  it('honours both notification switches', async () => {
    state.users = [
      user({ id: 'u1', email: 'daily-off@example.com', notifications_daily: false }),
      user({ id: 'u2', email: 'all-off@example.com', notifications_email: false }),
      user({ id: 'u3', email: null }),
    ]
    state.trades = [
      trade({ user_id: 'u1' }),
      trade({ user_id: 'u2' }),
      trade({ user_id: 'u3' }),
    ]

    const result = await sendDailyRecaps(now)

    expect(result.sent).toBe(0)
    expect(result.optedOut).toBe(3)
    expect(state.sent).toEqual([])
  })

  it('stays quiet on a day with no trades', async () => {
    state.users = [user()]
    state.trades = [
      trade({
        close_time: '2026-12-17T15:00:00Z',
        open_time: '2026-12-17T14:00:00Z',
        created_at: '2026-12-17T15:00:00Z',
      }),
    ]

    const result = await sendDailyRecaps(now)

    expect(result.sent).toBe(0)
    expect(result.quiet).toBe(1)
    expect(state.sent).toEqual([])
  })

  it('counts a trade by its close, else open, else write time, like the calendar', async () => {
    state.users = [user()]
    state.trades = [
      // Closed yesterday.
      trade({ id: 't1', pnl: 100 }),
      // No close time, opened yesterday.
      trade({
        id: 't2',
        pnl: 25,
        close_time: null,
        open_time: '2026-12-18T10:00:00Z',
        created_at: '2026-12-18T10:00:00Z',
        notes: 'noted',
      }),
      // Written yesterday with neither clock.
      trade({
        id: 't3',
        pnl: 5,
        close_time: null,
        open_time: null,
        created_at: '2026-12-18T11:00:00Z',
        notes: 'noted',
      }),
    ]

    const result = await sendDailyRecaps(now)

    expect(result.sent).toBe(1)
    expect(state.sent[0].subject).toBe('+$130.00 on 3 trades yesterday')
  })

  it('uses each account’s own local day', async () => {
    state.users = [
      user({ id: 'utc', email: 'utc@example.com', timezone: 'UTC' }),
      user({ id: 'ny', email: 'ny@example.com', timezone: 'America/New_York' }),
    ]
    // 03:00 UTC on the 19th is 22:00 on the 18th in New York, but already the
    // 19th in UTC. Only the New York account gets it.
    state.trades = [
      trade({
        user_id: 'ny',
        id: 't1',
        pnl: 50,
        close_time: '2026-12-19T03:00:00Z',
        open_time: '2026-12-19T02:00:00Z',
        created_at: '2026-12-19T03:00:00Z',
        notes: 'noted',
      }),
    ]

    const result = await sendDailyRecaps(now)

    expect(result.sent).toBe(1)
    expect(state.sent).toHaveLength(1)
    expect(state.sent[0].to).toBe('ny@example.com')
    expect([...state.claims]).toEqual(['ny:daily_recap:2026-12-18'])
  })

  it('gives the claim back when the provider refuses, so the retry delivers', async () => {
    state.users = [user()]
    state.trades = [trade()]
    state.result = { ok: false, error: 'provider down' }

    const failed = await sendDailyRecaps(now)

    expect(failed.failed).toBe(1)
    expect(failed.sent).toBe(0)
    expect(state.released).toEqual(['u1:daily_recap:2026-12-18'])

    state.result = { ok: true }
    const retried = await sendDailyRecaps(now)

    expect(retried.sent).toBe(1)
    expect(state.sent).toHaveLength(2)
  })

  it('turns itself off when email is not configured', async () => {
    state.users = [user()]
    state.trades = [trade()]
    state.configured = false

    const result = await sendDailyRecaps(now)

    expect(result).toMatchObject({ skipped: true, reason: 'email_not_configured', sent: 0 })
    expect(state.sent).toEqual([])
  })

  it('says nothing rather than failing the sweep when a table cannot be read', async () => {
    state.users = [user()]
    state.usersError = { message: 'boom' }

    expect(await sendDailyRecaps(now)).toMatchObject({
      skipped: true,
      reason: 'users_unreadable',
      sent: 0,
    })

    state.usersError = null
    state.tradesError = { message: 'boom' }

    expect(await sendDailyRecaps(now)).toMatchObject({
      skipped: true,
      reason: 'trades_unreadable',
      sent: 0,
    })
  })
})
