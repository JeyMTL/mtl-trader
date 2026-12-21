import { beforeEach, describe, expect, it, vi } from 'vitest'

type Row = Record<string, unknown>

type TestTrade = {
  id: string
  user_id: string
  import_id?: string | null
  notes?: unknown
  pnl?: unknown
  open_time?: unknown
  close_time?: unknown
  created_at?: unknown
}

interface ClaimRow {
  user_id: string
  kind: string
  event_key: string
  created_at: string
}

const state = vi.hoisted(() => ({
  users: [] as Row[],
  trades: [] as Row[],
  attachments: [] as Row[],
  claims: new Map<string, ClaimRow>(),
  claimAt: '2026-12-19T09:00:00.000Z',
  configured: true,
  result: { ok: true } as { ok: true } | { ok: false; error: string },
  sent: [] as { to: string; subject: string; text: string; html: string }[],
  released: [] as string[],
}))

interface Filter {
  op: 'eq' | 'gte' | 'lt' | 'in' | 'not_null'
  column: string
  value?: unknown
}

function matches(row: Row, filter: Filter): boolean {
  const value = row[filter.column]
  if (filter.op === 'eq') return value === filter.value
  if (filter.op === 'in') {
    return Array.isArray(filter.value) && (filter.value as unknown[]).includes(value)
  }
  if (filter.op === 'not_null') return value !== null && value !== undefined
  if (value === null || value === undefined) return false
  const left = String(value)
  const right = String(filter.value)
  if (filter.op === 'gte') return left >= right
  return left < right
}

function tableRows(table: string): Row[] {
  if (table === 'users') return state.users
  if (table === 'trades') return state.trades
  if (table === 'trade_attachments') return state.attachments
  if (table === 'push_events') return [...state.claims.values()] as unknown as Row[]
  return []
}

/** Just enough of the Supabase query builder for this module's reads. */
function chain(table: string) {
  const filters: Filter[] = []
  const build: Record<string, unknown> = {
    select: () => build,
    eq: (column: string, value: unknown) => {
      filters.push({ op: 'eq', column, value })
      return build
    },
    gte: (column: string, value: unknown) => {
      filters.push({ op: 'gte', column, value })
      return build
    },
    lt: (column: string, value: unknown) => {
      filters.push({ op: 'lt', column, value })
      return build
    },
    in: (column: string, values: unknown[]) => {
      filters.push({ op: 'in', column, value: [...values] })
      return build
    },
    not: (column: string, operator: string, value: unknown) => {
      if (operator === 'is' && value === null) {
        filters.push({ op: 'not_null', column })
      }
      return build
    },
    limit: async (count: number) => ({
      data: tableRows(table)
        .filter((row) => filters.every((filter) => matches(row, filter)))
        .slice(0, count),
      error: null,
    }),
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
  sendEmail: async (message: { to: string; subject: string; text: string; html: string }) => {
    state.sent.push(message)
    return state.result
  },
}))

vi.mock('@/lib/push-events', () => ({
  claimPushEvent: async (userId: string, kind: string, key: string) => {
    const id = `${userId}:${kind}:${key}`
    if (state.claims.has(id)) return 'duplicate'
    state.claims.set(id, {
      user_id: userId,
      kind,
      event_key: key,
      created_at: state.claimAt,
    })
    return 'claimed'
  },
  releasePushEvent: async (userId: string, kind: string, key: string) => {
    const id = `${userId}:${kind}:${key}`
    state.claims.delete(id)
    state.released.push(id)
  },
}))

vi.mock('@/lib/log', () => ({ logEvent: () => {} }))

import {
  buildFirstWeekReviewEmail,
  buildGettingStartedEmail,
  buildImportedTradesEmail,
  computeFirstWeekStats,
  sendNurtureEmails,
  type FirstWeekReviewStats,
} from '@/lib/nurture-email'

const NOW = new Date('2026-12-19T09:00:00.000Z')

function user(over: Row = {}): Row {
  return {
    id: 'u1',
    email: 'trader@example.com',
    full_name: 'Sam Trader',
    timezone: 'UTC',
    notifications_email: true,
    // Eight days before NOW: past the first week, inside the two-week window.
    created_at: '2026-12-11T10:00:00.000Z',
    ...over,
  }
}

function trade(over: Row = {}): TestTrade {
  return {
    id: 't1',
    user_id: 'u1',
    import_id: null,
    notes: null,
    pnl: 0,
    open_time: null,
    close_time: null,
    created_at: '2026-12-12T10:00:00.000Z',
    ...over,
  } as TestTrade
}

function reviewStats(over: Partial<FirstWeekReviewStats> = {}): FirstWeekReviewStats {
  return {
    journaledTrades: 5,
    tradingDays: 5,
    netPnl: 90,
    wins: 3,
    losses: 2,
    ...over,
  }
}

async function send(now: Date = NOW) {
  state.claimAt = now.toISOString()
  return sendNurtureEmails(now)
}

function claim(userId: string, kind: string, key: string, at: string) {
  state.claims.set(`${userId}:${kind}:${key}`, {
    user_id: userId,
    kind,
    event_key: key,
    created_at: at,
  })
}

beforeEach(() => {
  state.users = []
  state.trades = []
  state.attachments = []
  state.claims.clear()
  state.claimAt = NOW.toISOString()
  state.configured = true
  state.result = { ok: true }
  state.sent = []
  state.released = []
})

describe('nurture email copy', () => {
  it('makes the getting-started benefit and next step clear', () => {
    const message = buildGettingStartedEmail({
      fullName: 'Sam Trader',
      appUrl: 'https://mtlledger.com',
    })
    expect(message.subject).toBe('Your journal is ready. Start with one trade.')
    expect(message.text).toContain('What this unlocks for you:')
    expect(message.text).toContain('Log your first trade: https://mtlledger.com/dashboard/trades/new')
    expect(message.text).toContain('Import MT5 history: https://mtlledger.com/dashboard/import')
    expect(message.text).not.toContain('undefined')
  })

  it('explains the value of completing imported trades', () => {
    const message = buildImportedTradesEmail({
      fullName: 'Sam Trader',
      appUrl: 'https://mtlledger.com',
      importedCount: 12,
    })
    expect(message.subject).toBe('Your imported trades need their notes')
    expect(message.text).toContain('We imported 12 trades into your journal.')
    expect(message.text).toContain('Imported trades: 12')
    expect(message.text).toContain('Open your trade history and complete one imported trade')
    expect(message.text).toContain('Open imported trades: https://mtlledger.com/dashboard/trades')
  })

  it('turns a qualifying first week into a clear review with real numbers', () => {
    const message = buildFirstWeekReviewEmail({
      fullName: 'Sam Trader',
      appUrl: 'https://mtlledger.com',
      stats: reviewStats(),
    })
    expect(message.subject).toBe('Your first week is on record. See what it shows.')
    expect(message.text).toContain('Journaled trades: 5')
    expect(message.text).toContain('Trading days: 5')
    expect(message.text).toContain('Net P&L: +$90.00')
    expect(message.text).toContain('Win rate: 60%')
    expect(message.text).toContain('Open your review: https://mtlledger.com/dashboard/analytics')
  })
})

describe('computeFirstWeekStats', () => {
  it('counts only complete entries and uses distinct local trading days', () => {
    const stats = computeFirstWeekStats(
      [
        trade({ id: 't1', notes: 'Good setup', pnl: 100, close_time: '2026-12-12T10:00:00.000Z' }),
        trade({ id: 't2', notes: 'Late entry', pnl: -40, close_time: '2026-12-13T10:00:00.000Z' }),
        trade({ id: 't3', notes: 'Clean breakout', pnl: 25, close_time: '2026-12-14T10:00:00.000Z' }),
        trade({ id: 't4', notes: '', pnl: 500, close_time: '2026-12-15T10:00:00.000Z' }),
      ],
      new Set(['t4']),
      'UTC'
    )

    expect(stats).toEqual({
      journaledTrades: 4,
      tradingDays: 4,
      netPnl: 585,
      wins: 3,
      losses: 1,
    })
  })
})

describe('sendNurtureEmails', () => {
  it('sends one getting-started nudge to a zero-trade account and claims it once', async () => {
    state.users = [user()]

    const result = await send()
    expect(result.sent).toBe(1)
    expect(state.sent).toHaveLength(1)
    expect(state.sent[0].to).toBe('trader@example.com')
    expect(state.sent[0].subject).toBe('Your journal is ready. Start with one trade.')
    expect(state.claims.has('u1:nurture:day-2026-12-19')).toBe(true)
    expect(state.claims.has('u1:nurture:getting_started')).toBe(true)

    const again = await send()
    expect(again.sent).toBe(0)
    expect(state.sent).toHaveLength(1)
  })

  it('stays quiet when a lifecycle email already went out today', async () => {
    state.users = [user()]
    claim('u1', 'onboarding', 'guide-2026-12-19', '2026-12-19T08:30:00.000Z')

    const result = await send()
    expect(result.sent).toBe(0)
    expect(result.suppressed).toBe(1)
    expect(state.sent).toEqual([])
    expect(state.claims.has('u1:nurture:getting_started')).toBe(false)
  })

  it('does not send on the welcome or guide day for a brand-new account', async () => {
    state.users = [user({ created_at: '2026-12-19T08:00:00.000Z' })]

    const result = await send()
    expect(result.sent).toBe(0)
    expect(state.sent).toEqual([])
  })

  it('nudges an account whose latest import is older than a day and unjournaled', async () => {
    state.users = [user({ created_at: '2026-11-01T00:00:00.000Z' })]
    state.trades = [
      trade({
        id: 't1',
        import_id: 'imp1',
        notes: null,
        created_at: '2026-12-18T07:00:00.000Z',
      }),
      trade({
        id: 't2',
        import_id: 'imp1',
        notes: null,
        created_at: '2026-12-18T07:00:00.000Z',
      }),
    ]

    const result = await send()
    expect(result.sent).toBe(1)
    expect(state.sent[0].subject).toBe('Your imported trades need their notes')
    expect(state.sent[0].text).toContain('We imported 2 trades into your journal.')
    expect(state.claims.has('u1:nurture:imported_incomplete')).toBe(true)
  })

  it('does not nudge an import that already has a completed journal entry', async () => {
    state.users = [user({ created_at: '2026-11-01T00:00:00.000Z' })]
    state.trades = [
      trade({
        id: 't1',
        import_id: 'imp1',
        notes: 'Revenge trade after a loss',
        created_at: '2026-12-18T07:00:00.000Z',
      }),
      trade({
        id: 't2',
        import_id: 'imp1',
        notes: null,
        created_at: '2026-12-18T07:00:00.000Z',
      }),
    ]

    const result = await send()
    expect(result.sent).toBe(0)
    expect(state.sent).toEqual([])
  })

  it('waits a full day after the newest import', async () => {
    state.users = [user({ created_at: '2026-11-01T00:00:00.000Z' })]
    state.trades = [
      trade({
        id: 't1',
        import_id: 'imp1',
        notes: null,
        created_at: '2026-12-18T20:00:00.000Z',
      }),
    ]

    const result = await send()
    expect(result.sent).toBe(0)
    expect(state.sent).toEqual([])
  })

  it('sends a first-week review when there are enough journaled trades', async () => {
    state.users = [user()]
    state.trades = [
      trade({
        id: 't1',
        notes: 'Breakout',
        pnl: 100,
        close_time: '2026-12-12T10:00:00.000Z',
        created_at: '2026-12-12T11:00:00.000Z',
      }),
      trade({
        id: 't2',
        notes: 'Failed retest',
        pnl: -50,
        close_time: '2026-12-13T10:00:00.000Z',
        created_at: '2026-12-13T11:00:00.000Z',
      }),
      trade({
        id: 't3',
        notes: 'London open',
        pnl: 20,
        close_time: '2026-12-14T10:00:00.000Z',
        created_at: '2026-12-14T11:00:00.000Z',
      }),
      trade({
        id: 't4',
        notes: 'News fade',
        pnl: 30,
        close_time: '2026-12-15T10:00:00.000Z',
        created_at: '2026-12-15T11:00:00.000Z',
      }),
      trade({
        id: 't5',
        notes: 'Early exit',
        pnl: -10,
        close_time: '2026-12-16T10:00:00.000Z',
        created_at: '2026-12-16T11:00:00.000Z',
      }),
    ]

    const result = await send()
    expect(result.sent).toBe(1)
    expect(state.sent[0].subject).toBe('Your first week is on record. See what it shows.')
    expect(state.sent[0].text).toContain('Journaled trades: 5')
    expect(state.sent[0].text).toContain('Net P&L: +$90.00')
    expect(state.claims.has('u1:nurture:first_week_review')).toBe(true)
  })

  it('also qualifies a first week with three journaled trading days', async () => {
    state.users = [user()]
    state.trades = ['12', '13', '14'].map((day, index) =>
      trade({
        id: `t${index + 1}`,
        notes: 'Journaled',
        pnl: 10,
        close_time: `2026-12-${day}T10:00:00.000Z`,
        created_at: `2026-12-${day}T11:00:00.000Z`,
      })
    )

    const result = await send()
    expect(result.sent).toBe(1)
    expect(state.claims.has('u1:nurture:first_week_review')).toBe(true)
  })

  it('does not send a review when the first week has too little data', async () => {
    state.users = [user()]
    state.trades = [
      trade({ id: 't1', notes: 'One', pnl: 10 }),
      trade({ id: 't2', notes: 'Two', pnl: -5 }),
    ]

    const result = await send()
    expect(result.sent).toBe(0)
    expect(state.sent).toEqual([])
  })

  it('caps nudges at three in a rolling seven days', async () => {
    state.users = [user()]
    claim('u1', 'nurture', 'getting_started', '2026-12-14T09:00:00.000Z')
    claim('u1', 'nurture', 'imported_incomplete', '2026-12-16T09:00:00.000Z')
    claim('u1', 'nurture', 'first_week_review', '2026-12-18T09:00:00.000Z')

    const result = await send()
    expect(result.sent).toBe(0)
    expect(result.capped).toBe(1)
    expect(state.sent).toEqual([])
  })

  it('stays quiet for opted-out and emailless accounts', async () => {
    state.users = [
      user({ id: 'u1', email: 'off@example.com', notifications_email: false }),
      user({ id: 'u2', email: null }),
    ]

    const result = await send()
    expect(result.sent).toBe(0)
    expect(result.optedOut).toBe(2)
    expect(state.sent).toEqual([])
  })

  it('gives claims back when the provider refuses, so the next run can retry', async () => {
    state.users = [user()]
    state.result = { ok: false, error: 'provider down' }

    const failed = await send()
    expect(failed.failed).toBe(1)
    expect(failed.sent).toBe(0)
    expect(state.claims.size).toBe(0)
    expect(state.released).toContain('u1:nurture:day-2026-12-19')
    expect(state.released).toContain('u1:nurture:getting_started')

    state.result = { ok: true }
    const retry = await send()
    expect(retry.sent).toBe(1)
    expect(state.sent).toHaveLength(2)
    expect(state.sent[1].subject).toBe('Your journal is ready. Start with one trade.')
  })

  it('skips when email is not configured', async () => {
    state.configured = false
    state.users = [user()]

    const result = await sendNurtureEmails(NOW)
    expect(result.skipped).toBe(true)
    expect(result.reason).toBe('email_not_configured')
    expect(state.sent).toEqual([])
  })
})
