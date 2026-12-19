import { beforeEach, describe, expect, it, vi } from 'vitest'

type Row = Record<string, unknown>

const state = vi.hoisted(() => ({
  users: [] as Row[],
  usersError: null as { message: string } | null,
  configured: true,
  result: { ok: true } as { ok: true } | { ok: false; error: string },
  sent: [] as { to: string; subject: string; text: string; html: string }[],
  claims: new Map<string, string>(),
  released: [] as string[],
}))

interface Filter {
  op: 'eq' | 'gt' | 'lte'
  column: string
  value: unknown
}

function matches(row: Row, filter: Filter): boolean {
  const value = row[filter.column]
  if (filter.op === 'eq') return value === filter.value
  if (value === null || value === undefined) return false
  if (filter.op === 'gt') return String(value) > String(filter.value)
  return String(value) <= String(filter.value)
}

function chain(table: string) {
  const filters: Filter[] = []
  const build: Record<string, unknown> = {
    select: () => build,
    eq: (column: string, value: unknown) => {
      filters.push({ op: 'eq', column, value })
      return build
    },
    gt: (column: string, value: unknown) => {
      filters.push({ op: 'gt', column, value })
      return build
    },
    lte: (column: string, value: unknown) => {
      filters.push({ op: 'lte', column, value })
      return build
    },
    limit: async () => ({
      data:
        table === 'users' && !state.usersError
          ? state.users.filter((row) => filters.every((filter) => matches(row, filter)))
          : null,
      error: state.usersError,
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
    state.claims.set(id, new Date().toISOString())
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
  buildTrialEndingEmail,
  sendTrialEndingEmails,
} from '@/lib/trial-ending-email'

const NOW = new Date('2026-12-19T09:00:00Z')

function user(over: Row = {}): Row {
  return {
    id: 'u1',
    email: 'trader@example.com',
    full_name: 'Sam Trader',
    notifications_email: true,
    trial_ends_at: '2026-12-20T06:00:00Z',
    subscription_status: 'trial',
    ...over,
  }
}

async function run(now: Date = NOW) {
  state.sent = []
  return sendTrialEndingEmails(now)
}

beforeEach(() => {
  state.users = []
  state.usersError = null
  state.configured = true
  state.result = { ok: true }
  state.sent = []
  state.claims.clear()
  state.released = []
})

describe('buildTrialEndingEmail', () => {
  it('makes the paid-plan case with accurate Free limits and live links', () => {
    const message = buildTrialEndingEmail({
      fullName: 'Sam Trader',
      appUrl: 'https://mtlledger.com',
    })

    expect(message.subject).toContain('trial ends')
    expect(message.text).toContain('Hi Sam,')
    expect(message.text).toContain('30 trades a month')
    expect(message.text).toContain('40 AI reviews a month')
    expect(message.text).toContain('hard MT5 lock')
    expect(message.text).toContain('Basic')
    expect(message.text).toContain('Pro')
    expect(message.text).toContain('https://mtlledger.com/pricing')
    expect(message.text).toContain('https://mtlledger.com/dashboard/settings')
    expect(message.text).not.toContain('http://localhost')
    expect(message.html).toContain('https://mtlledger.com/pricing')
  })
})

describe('sendTrialEndingEmails', () => {
  it('sends once for a trial ending in the next 24 hours', async () => {
    state.users = [user()]

    const first = await run()
    expect(first).toEqual({ sent: 1, failed: 0, optedOut: 0, skipped: false })
    expect(state.sent).toHaveLength(1)
    expect(state.sent[0].to).toBe('trader@example.com')
    expect(state.sent[0].subject).toContain('trial ends')
    expect(state.claims.has('u1:trial_ending_email:2026-12-20')).toBe(true)

    const second = await run()
    expect(second.sent).toBe(0)
    expect(state.sent).toEqual([])
  })

  it('does not read trials outside the next-day window', async () => {
    state.users = [
      user({ id: 'soon', trial_ends_at: '2026-12-20T06:00:00Z' }),
      user({ id: 'later', trial_ends_at: '2026-12-25T06:00:00Z' }),
      user({ id: 'ended', trial_ends_at: '2026-12-19T08:00:00Z' }),
    ]

    const result = await run()

    expect(result.sent).toBe(1)
    expect(state.sent.map((message) => message.to)).toEqual(['trader@example.com'])
    expect(state.claims.has('soon:trial_ending_email:2026-12-20')).toBe(true)
  })

  it('stays quiet for an opted-out or emailless account', async () => {
    state.users = [
      user({ id: 'u1', email: 'off@example.com', notifications_email: false }),
      user({ id: 'u2', email: null }),
    ]

    const result = await run()

    expect(result.optedOut).toBe(2)
    expect(result.sent).toBe(0)
    expect(state.sent).toEqual([])
    expect(state.claims.size).toBe(0)
  })

  it('gives the claim back when the provider refuses, so a retry delivers', async () => {
    state.users = [user()]
    state.result = { ok: false, error: 'provider down' }

    const failed = await run()
    expect(failed.failed).toBe(1)
    expect(state.claims.size).toBe(0)
    expect(state.released).toEqual(['u1:trial_ending_email:2026-12-20'])

    state.result = { ok: true }
    const retry = await run()
    expect(retry.sent).toBe(1)
    expect(state.sent).toHaveLength(1)
  })

  it('skips when email is not configured', async () => {
    state.configured = false
    state.users = [user()]

    const result = await sendTrialEndingEmails(NOW)

    expect(result).toEqual({
      sent: 0,
      failed: 0,
      optedOut: 0,
      skipped: true,
      reason: 'email_not_configured',
    })
    expect(state.sent).toEqual([])
  })

  it('uses the live site when the local app URL points to localhost', async () => {
    const previous = process.env.NEXT_PUBLIC_APP_URL
    process.env.NEXT_PUBLIC_APP_URL = 'http://localhost:3002'
    state.users = [user()]
    try {
      await run()
      expect(state.sent[0].text).toContain('https://mtlledger.com/pricing')
      expect(state.sent[0].text).not.toContain('localhost')
    } finally {
      if (previous === undefined) delete process.env.NEXT_PUBLIC_APP_URL
      else process.env.NEXT_PUBLIC_APP_URL = previous
    }
  })
})
