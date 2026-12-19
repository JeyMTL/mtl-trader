import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The welcome email is triggered by `/api/auth/signup`, the one profile call
 * every platform makes right after an account is created: the web email form,
 * Google sign-in and the Flutter app. It must go out for a genuinely new
 * account, stay quiet for every later profile call, and never turn a mail
 * failure into a failed signup.
 */

type Row = Record<string, unknown>

const state = vi.hoisted(() => ({
  authUsers: new Map<string, Row>(),
  profiles: new Map<string, Row>(),
  updates: [] as Row[],
  welcomeCalls: [] as Row[],
  welcomeThrows: false,
}))

function fakeClient() {
  const api: Record<string, unknown> = {}
  api.upsert = async (row: Row) => {
    state.profiles.set(String(row.id), row)
    return { data: null, error: null }
  }
  api.select = () => api
  api.eq = () => api
  api.neq = () => api
  api.maybeSingle = async () => ({ data: null, error: null })
  api.update = (row: Row) => {
    state.updates.push(row)
    return {
      eq: () => ({ eq: async () => ({ data: null, error: null }) }),
    }
  }
  return {
    auth: {
      admin: {
        getUserById: async (id: string) => ({
          data: { user: state.authUsers.get(id) ?? null },
          error: null,
        }),
      },
    },
    from: (table: string) => {
      expect(table).toBe('users')
      return api
    },
  }
}

vi.mock('@supabase/supabase-js', () => ({ createClient: () => fakeClient() }))

vi.mock('@/lib/rate-limit', () => ({
  rateLimit: async () => ({ ok: true, remaining: 9, retryAfterMs: 0 }),
  clientKey: () => 'test',
}))

vi.mock('@/lib/referral-server', () => ({
  attachReferral: async () => ({ attached: false, code: null, reason: 'no_code' }),
}))

vi.mock('next/headers', () => ({
  cookies: async () => ({ get: () => undefined }),
}))

vi.mock('@/lib/onboarding-email', () => ({
  sendWelcomeEmail: async (user: Row) => {
    state.welcomeCalls.push(user)
    if (state.welcomeThrows) throw new Error('mail provider down')
    return { sent: true }
  },
}))

async function signUp(
  id: string,
  email: string,
  fullName = 'Jerry Trader'
): Promise<Response> {
  const { POST } = await import('@/app/api/auth/signup/route')
  return POST(
    new Request('http://localhost/api/auth/signup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ userId: id, email, fullName }),
    })
  )
}

beforeEach(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://example.supabase.co'
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'service'
  state.authUsers.clear()
  state.profiles.clear()
  state.updates = []
  state.welcomeCalls = []
  state.welcomeThrows = false
})

describe('welcome email on the signup route', () => {
  it('sends the welcome for a fresh account and still reports success', async () => {
    state.authUsers.set('u1', {
      id: 'u1',
      email: 'trader@example.com',
      created_at: new Date().toISOString(),
    })

    const response = await signUp('u1', 'trader@example.com', 'Jerry Trader')

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ success: true })
    expect(state.welcomeCalls).toEqual([
      { id: 'u1', email: 'trader@example.com', full_name: 'Jerry Trader' },
    ])
  })

  it('stays quiet for a returning account signing in again', async () => {
    state.authUsers.set('u1', {
      id: 'u1',
      email: 'trader@example.com',
      created_at: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
    })

    const response = await signUp('u1', 'trader@example.com')

    expect(response.status).toBe(200)
    expect(state.welcomeCalls).toEqual([])
  })

  it('falls back to the auth metadata name when the form sent none', async () => {
    state.authUsers.set('u1', {
      id: 'u1',
      email: 'trader@example.com',
      created_at: new Date().toISOString(),
      user_metadata: { full_name: 'Sam Trader' },
    })

    await signUp('u1', 'trader@example.com', '')

    expect(state.welcomeCalls).toEqual([
      { id: 'u1', email: 'trader@example.com', full_name: 'Sam Trader' },
    ])
  })

  it('never fails the signup when the welcome email throws', async () => {
    state.authUsers.set('u1', {
      id: 'u1',
      email: 'trader@example.com',
      created_at: new Date().toISOString(),
    })
    state.welcomeThrows = true

    const response = await signUp('u1', 'trader@example.com')

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ success: true })
    expect(state.welcomeCalls).toHaveLength(1)
  })
})
