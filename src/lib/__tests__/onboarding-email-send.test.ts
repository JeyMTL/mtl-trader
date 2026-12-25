import { beforeEach, describe, expect, it, vi } from 'vitest'

type Row = Record<string, unknown>

const state = vi.hoisted(() => ({
  users: [] as Row[],
  usersError: null as { message: string } | null,
  trades: [] as Row[],
  reviews: [] as Row[],
  tradesError: null as { message: string } | null,
  aiAllowed: false,
  configured: true,
  result: { ok: true } as { ok: true } | { ok: false; error: string },
  sent: [] as { to: string; subject: string; text: string }[],
  /** claim id (`user:kind:event_key`) -> created_at ISO. */
  claims: new Map<string, string>(),
  claimAt: '2026-12-19T09:00:00.000Z',
  released: [] as string[],
}))

interface Filter {
  op: 'eq' | 'gte' | 'lt' | 'lte'
  column: string
  value: unknown
}

function matches(row: Row, filter: Filter): boolean {
  const value = row[filter.column]
  if (filter.op === 'eq') return value === filter.value
  if (value === null || value === undefined) return false
  if (filter.op === 'gte') return String(value) >= String(filter.value)
  if (filter.op === 'lt') return String(value) < String(filter.value)
  return String(value) <= String(filter.value)
}

/** Just enough query builder for the two tables this module touches. */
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
    lte: (column: string, value: unknown) => {
      filters.push({ op: 'lte', column, value })
      return build
    },
    limit: async () => {
      if (table === 'users') {
        return {
          data: state.usersError
            ? null
            : state.users.filter((row) => filters.every((filter) => matches(row, filter))),
          error: state.usersError,
        }
      }
      if (table === 'trades') {
        return {
          data: state.tradesError
            ? null
            : state.trades.filter((row) => filters.every((filter) => matches(row, filter))),
          error: state.tradesError,
        }
      }
      if (table === 'ai_reviews') {
        return {
          data: state.reviews.filter((row) => filters.every((filter) => matches(row, filter))),
          error: null,
        }
      }
      return { data: [], error: null }
    },
    maybeSingle: async () => {
      if (table === 'push_events') {
        const value = (column: string) =>
          filters.find((filter) => filter.column === column)?.value
        const id = `${String(value('user_id'))}:${String(value('kind'))}:${String(value('event_key'))}`
        const at = state.claims.get(id)
        return { data: at ? { created_at: at } : null, error: null }
      }
      return { data: null, error: null }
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
    state.claims.set(id, state.claimAt)
    return 'claimed'
  },
  releasePushEvent: async (userId: string, kind: string, key: string) => {
    const id = `${userId}:${kind}:${key}`
    state.claims.delete(id)
    state.released.push(id)
  },
}))

vi.mock('@/lib/log', () => ({ logEvent: () => {} }))

vi.mock('@/lib/plan-guard', () => ({
  checkFeature: async () => ({ allowed: state.aiAllowed }),
}))

import {
  sendOnboardingGuides,
  sendWelcomeEmail,
  type WelcomeRecipient,
} from '@/lib/onboarding-email'

const NOW = new Date('2026-12-19T09:00:00Z')

function user(over: Row = {}): Row {
  return {
    id: 'u1',
    email: 'trader@example.com',
    full_name: 'Sam Trader',
    timezone: 'UTC',
    notifications_email: true,
    // Created the day before NOW.
    created_at: '2026-12-18T10:00:00Z',
    ...over,
  }
}

function recipient(over: Row = {}): WelcomeRecipient {
  return user(over) as unknown as WelcomeRecipient
}

/** Records that the welcome went out at `at` (normally the signup itself). */
function welcomed(id: string, at: string) {
  state.claims.set(`${id}:onboarding:welcome`, at)
}

async function runGuides(now: Date) {
  state.sent = []
  state.claimAt = now.toISOString()
  return sendOnboardingGuides(now)
}

beforeEach(() => {
  state.users = []
  state.usersError = null
  state.trades = []
  state.reviews = []
  state.tradesError = null
  state.aiAllowed = false
  state.configured = true
  state.result = { ok: true }
  state.sent = []
  state.claims.clear()
  state.claimAt = NOW.toISOString()
  state.released = []
})

describe('sendWelcomeEmail', () => {
  it('sends once and remembers the claim', async () => {
    const first = await sendWelcomeEmail(recipient())
    expect(first).toEqual({ sent: true })
    expect(state.sent).toHaveLength(1)
    expect(state.sent[0].to).toBe('trader@example.com')
    expect(state.sent[0].subject).toBe('Welcome to MTL Ledger, Sam')
    expect([...state.claims.keys()]).toEqual(['u1:onboarding:welcome'])

    const second = await sendWelcomeEmail(recipient())
    expect(second).toEqual({ sent: false, reason: 'already_sent' })
    expect(state.sent).toHaveLength(1)
  })

  it('uses the live site for links even when the local app URL is localhost', async () => {
    const previous = process.env.NEXT_PUBLIC_APP_URL
    process.env.NEXT_PUBLIC_APP_URL = 'http://localhost:3002'
    try {
      await sendWelcomeEmail(recipient())
      expect(state.sent[0].text).toContain('https://mtlledger.com/dashboard/trades/new')
      expect(state.sent[0].text).not.toContain('localhost')
    } finally {
      if (previous === undefined) delete process.env.NEXT_PUBLIC_APP_URL
      else process.env.NEXT_PUBLIC_APP_URL = previous
    }
  })

  it('gives the claim back when the provider refuses, so a retry delivers', async () => {
    state.result = { ok: false, error: 'provider down' }

    const failed = await sendWelcomeEmail(recipient())
    expect(failed).toEqual({ sent: false, reason: 'failed' })
    expect(state.claims.size).toBe(0)
    expect(state.released).toEqual(['u1:onboarding:welcome'])

    state.result = { ok: true }
    const retry = await sendWelcomeEmail(recipient())
    expect(retry).toEqual({ sent: true })
    expect(state.sent).toHaveLength(2)
  })

  it('stays quiet for an opted-out or emailless account', async () => {
    expect(await sendWelcomeEmail(recipient({ notifications_email: false }))).toEqual({
      sent: false,
      reason: 'opted_out',
    })
    expect(await sendWelcomeEmail(recipient({ email: null }))).toEqual({
      sent: false,
      reason: 'opted_out',
    })
    expect(state.sent).toEqual([])
    expect(state.claims.size).toBe(0)
  })

  it('does nothing when email is not configured', async () => {
    state.configured = false
    expect(await sendWelcomeEmail(recipient())).toEqual({
      sent: false,
      reason: 'not_configured',
    })
    expect(state.sent).toEqual([])
    expect(state.claims.size).toBe(0)
  })
})

describe('sendOnboardingGuides', () => {
  it('sends one guide a day for seven days, then stops', async () => {
    state.users = [user()]
    welcomed('u1', '2026-12-18T10:00:00Z')

    const subjects: string[] = []
    for (let offset = 1; offset <= 7; offset++) {
      const now = new Date(NOW.getTime() + (offset - 1) * 24 * 60 * 60 * 1000)
      const result = await runGuides(now)
      expect(result.skipped).toBe(false)
      expect(result.guides).toBe(1)
      expect(result.welcome).toBe(0)
      expect(state.sent).toHaveLength(1)
      subjects.push(state.sent[0].subject)
    }

    expect(subjects).toEqual([
      'Day 1 of 7: turn one trade into a lesson',
      'Day 2 of 7: see your trading at a glance',
      'Day 3 of 7: find the edge hidden in your trades',
      'Day 4 of 7: the lock that keeps your rules',
      'Day 5 of 7: prove your edge before you risk money',
      'Day 6 of 7: let MT5 do the logging',
      'Day 7 of 7: the 15-minute habit that compounds',
    ])

    // The day after the last lesson is silent.
    const after = await runGuides(new Date(NOW.getTime() + 7 * 24 * 60 * 60 * 1000))
    expect(after.guides).toBe(0)
    expect(state.sent).toEqual([])
  })

  it('sends nothing on the welcome day and nothing on the day of signup', async () => {
    state.users = [user({ created_at: '2026-12-19T08:00:00Z' })]
    welcomed('u1', '2026-12-19T08:00:00Z')

    const result = await runGuides(NOW)

    expect(result.guides).toBe(0)
    expect(result.welcome).toBe(0)
    expect(state.sent).toEqual([])
  })

  it('does not repeat a guide when the cron runs twice on the same day', async () => {
    state.users = [user()]
    welcomed('u1', '2026-12-18T10:00:00Z')

    const first = await runGuides(NOW)
    expect(first.guides).toBe(1)
    expect(state.sent).toHaveLength(1)
    expect(state.claims.has('u1:onboarding:guide-2026-12-19')).toBe(true)

    const second = await runGuides(new Date('2026-12-19T11:00:00Z'))
    expect(second.guides).toBe(0)
    expect(state.sent).toEqual([])
  })

  it('welcomes an account that missed the signup route, then sends all seven lessons', async () => {
    state.users = [user({ created_at: '2026-12-18T19:00:00Z' })]

    // Next morning: the welcome goes out and claims itself.
    const first = await runGuides(NOW)
    expect(first.welcome).toBe(1)
    expect(first.guides).toBe(0)
    expect(state.sent).toHaveLength(1)
    expect(state.sent[0].subject).toBe('Welcome to MTL Ledger, Sam')
    expect(state.claims.has('u1:onboarding:welcome')).toBe(true)

    // The lessons run from the day after the welcome, all seven of them.
    const subjects: string[] = []
    for (let offset = 1; offset <= 7; offset++) {
      const now = new Date(NOW.getTime() + offset * 24 * 60 * 60 * 1000)
      const result = await runGuides(now)
      expect(result.guides).toBe(1)
      subjects.push(state.sent[0].subject)
    }
    expect(subjects[0]).toBe('Day 1 of 7: turn one trade into a lesson')
    expect(subjects[6]).toBe('Day 7 of 7: the 15-minute habit that compounds')
  })

  it('gives a legacy account one welcome, then all seven lessons', async () => {
    // Created before the onboarding emails existed: the one-time exception
    // welcomes it once, then the guide follows from the welcome's UTC day.
    state.users = [user({ created_at: '2026-12-11T08:00:00Z' })]

    const result = await runGuides(NOW)

    expect(result.welcome).toBe(1)
    expect(result.guides).toBe(0)
    expect(state.sent).toHaveLength(1)
    expect(state.sent[0].subject).toBe('Welcome to MTL Ledger, Sam')
    expect(state.claims.has('u1:onboarding:welcome')).toBe(true)

    const subjects: string[] = []
    for (let offset = 1; offset <= 7; offset++) {
      const now = new Date(NOW.getTime() + offset * 24 * 60 * 60 * 1000)
      const next = await runGuides(now)
      expect(next.welcome).toBe(0)
      expect(next.guides).toBe(1)
      subjects.push(state.sent[0].subject)
    }
    expect(subjects[0]).toBe('Day 1 of 7: turn one trade into a lesson')
    expect(subjects[6]).toBe('Day 7 of 7: the 15-minute habit that compounds')

    const after = await runGuides(new Date(NOW.getTime() + 8 * 24 * 60 * 60 * 1000))
    expect(after.guides).toBe(0)
    expect(state.sent).toEqual([])
  })

  it('stops the legacy exception after its one-week deadline', async () => {
    state.users = [user({ created_at: '2026-12-11T08:00:00Z' })]
    const afterDeadline = new Date('2026-12-26T09:00:00Z')

    const result = await runGuides(afterDeadline)

    expect(result.welcome).toBe(0)
    expect(result.guides).toBe(0)
    expect(state.sent).toEqual([])
    expect(state.claims.size).toBe(0)
  })

  it('does not send the legacy exception to accounts created after the cutoff', async () => {
    // After the cutoff and past the guide window without a welcome: normal
    // rules apply, so the old backfill does not mail a new account late.
    state.users = [user({ created_at: '2026-12-21T08:00:00Z' })]
    const later = new Date('2027-01-10T09:00:00Z')

    const result = await runGuides(later)

    expect(result.welcome).toBe(0)
    expect(result.guides).toBe(0)
    expect(state.sent).toEqual([])
    expect(state.claims.size).toBe(0)
  })

  it('stops after lesson 7 even when the welcome row still exists', async () => {
    // Signed up and welcomed on the 11th: on the 19th this would be lesson 8.
    state.users = [user({ created_at: '2026-12-11T08:00:00Z' })]
    welcomed('u1', '2026-12-11T08:00:00Z')

    const result = await runGuides(NOW)

    expect(result.welcome).toBe(0)
    expect(result.guides).toBe(0)
    expect(state.sent).toEqual([])
    expect([...state.claims.keys()]).toEqual(['u1:onboarding:welcome'])
  })

  it('honours the email switch, and the daily recap switch does not stop the guide', async () => {
    state.users = [
      user({ id: 'u1', email: 'off@example.com', notifications_email: false }),
      user({ id: 'u2', email: 'nocap@example.com', notifications_email: null }),
      user({ id: 'u3', email: null }),
      user({ id: 'u4', email: 'norecap@example.com', notifications_daily: false }),
    ]
    welcomed('u1', '2026-12-18T10:00:00Z')
    welcomed('u2', '2026-12-18T10:00:00Z')
    welcomed('u3', '2026-12-18T10:00:00Z')
    welcomed('u4', '2026-12-18T10:00:00Z')

    const result = await runGuides(NOW)

    expect(result.optedOut).toBe(2)
    expect(result.guides).toBe(2)
    expect(state.sent.map((message) => message.to)).toEqual([
      'nocap@example.com',
      'norecap@example.com',
    ])
  })

  it('gives the claim back when the provider refuses, so a retry the same day delivers', async () => {
    state.users = [user()]
    welcomed('u1', '2026-12-18T10:00:00Z')
    state.result = { ok: false, error: 'provider down' }

    const failed = await runGuides(NOW)
    expect(failed.guides).toBe(0)
    expect(failed.failed).toBe(1)
    expect(state.claims.has('u1:onboarding:guide-2026-12-19')).toBe(false)
    expect(state.released).toEqual(['u1:onboarding:guide-2026-12-19'])

    state.result = { ok: true }
    const retry = await runGuides(new Date('2026-12-19T10:00:00Z'))
    expect(retry.guides).toBe(1)
    expect(state.sent[0].subject).toBe('Day 1 of 7: turn one trade into a lesson')
  })

  it('turns lesson 2 into the account numbers email when trades exist', async () => {
    state.users = [user({ created_at: '2026-12-17T10:00:00Z' })]
    welcomed('u1', '2026-12-17T10:00:00Z')
    state.trades = [
      { user_id: 'u1', pnl: 60, close_time: '2026-12-18T12:00:00Z' },
      { user_id: 'u1', pnl: -15, close_time: '2026-12-19T08:00:00Z' },
    ]
    state.aiAllowed = true

    const result = await runGuides(NOW)

    expect(result.guides).toBe(1)
    expect(state.sent).toHaveLength(1)
    expect(state.sent[0].subject).toBe('Day 2 of 7: your first AI review is ready')
    expect(state.sent[0].text).toContain('Net P&L: +$45.00 across 2 closed trades')
    expect(state.sent[0].text).toContain('Win rate: 50% (1W / 1L)')
    expect(state.sent[0].text).toContain('Trading days on record: 2')
    expect(state.sent[0].text).toContain('https://mtlledger.com/dashboard/analytics')
    expect(state.claims.has('u1:onboarding:guide-2026-12-19')).toBe(true)

    // The shared guide claim keeps it once-only when the cron runs again.
    const again = await runGuides(new Date('2026-12-19T11:00:00Z'))
    expect(again.guides).toBe(0)
    expect(state.sent).toEqual([])
  })

  it('keeps the ordinary lesson 2 for a zero-trade account and skips the AI prompt when it is locked', async () => {
    state.users = [user({ created_at: '2026-12-17T10:00:00Z' })]
    welcomed('u1', '2026-12-17T10:00:00Z')

    const noTrades = await runGuides(NOW)
    expect(noTrades.guides).toBe(1)
    expect(state.sent[0].subject).toBe('Day 2 of 7: see your trading at a glance')

    // With trades but no AI access the numbers still go out, without the AI call to action.
    state.claims.delete('u1:onboarding:guide-2026-12-19')
    state.trades = [{ user_id: 'u1', pnl: 10, close_time: '2026-12-18T12:00:00Z' }]
    const locked = await runGuides(NOW)
    expect(locked.guides).toBe(1)
    expect(state.sent[0].subject).toBe('Day 2 of 7: your trading at a glance')
    expect(state.sent[0].text).toContain('Net P&L: +$10.00 across 1 closed trade')
    expect(state.sent[0].text).not.toContain('https://mtlledger.com/dashboard/analytics')
    expect(state.sent[0].text).toContain('https://mtlledger.com/dashboard/calendar')
  })

  it('falls back to the ordinary lesson 2 when trades cannot be read', async () => {
    state.users = [user({ created_at: '2026-12-17T10:00:00Z' })]
    welcomed('u1', '2026-12-17T10:00:00Z')
    state.tradesError = { message: 'database unavailable' }

    const result = await runGuides(NOW)

    expect(result.guides).toBe(1)
    expect(state.sent[0].subject).toBe('Day 2 of 7: see your trading at a glance')
  })

  it('skips when email is not configured', async () => {
    state.configured = false
    state.users = [user()]

    const result = await sendOnboardingGuides(NOW)

    expect(result).toEqual({
      welcome: 0,
      guides: 0,
      failed: 0,
      optedOut: 0,
      skipped: true,
      reason: 'email_not_configured',
    })
    expect(state.sent).toEqual([])
  })

  it('reports unreadable users without sending', async () => {
    state.usersError = { message: 'database unavailable' }

    const result = await sendOnboardingGuides(NOW)

    expect(result.skipped).toBe(true)
    expect(result.reason).toBe('users_unreadable')
    expect(state.sent).toEqual([])
  })
})
