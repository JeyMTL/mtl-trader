import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Signing in after an account was deleted in the Supabase dashboard.
 *
 * Deleting an account there removes `auth.users` only; `public.users` has no FK
 * to it, so the profile row survives holding an address that is UNIQUE. The next
 * sign-in with the same Google account arrives as a *new* id, the trigger's
 * `ON CONFLICT DO NOTHING` lets Auth succeed without a profile, and the insert in
 * `/api/auth/signup` hits `users_email_key` — which used to surface as "Could not
 * create your profile. Please try again." on the login page.
 */

type Row = Record<string, unknown>

const state = vi.hoisted(() => ({
  /** auth.users, by id. */
  authUsers: new Map<string, Row>(),
  /** public.users, by id. */
  profiles: new Map<string, Row>(),
  deleted: [] as string[],
}))

interface FakeBuilder {
  select: () => FakeBuilder
  eq: (column: string, value: unknown) => FakeBuilder
  neq: (column: string, value: unknown) => FakeBuilder
  maybeSingle: () => Promise<{ data: Row | null; error: null }>
  then: (resolve: (value: unknown) => unknown) => Promise<unknown>
}

function fakeClient() {
  const filters: { email?: unknown; id?: unknown; notId?: unknown } = {}

  const builder = () => {
    const api = {} as FakeBuilder
    api.select = () => api
    api.eq = (column, value) => {
      if (column === 'email') filters.email = value
      if (column === 'id') filters.id = value
      return api
    }
    api.neq = (column, value) => {
      if (column === 'id') filters.notId = value
      return api
    }
    api.maybeSingle = async () => {
      const found = [...state.profiles.values()].find(
        (profile) =>
          (filters.email === undefined || profile.email === filters.email) &&
          profile.id !== filters.notId
      )
      return { data: found ? { id: found.id } : null, error: null }
    }
    api.then = async (resolve) => resolve({ data: null, error: null })
    return api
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
      const api = builder() as FakeBuilder & {
        upsert: (row: Row) => Promise<{ data: null; error: Row | null }>
        delete: () => FakeBuilder
        update: (row: Row) => FakeBuilder
      }
      expect(table).toBe('users')
      api.upsert = async (row: Row) => {
        const clash = [...state.profiles.values()].find(
          (profile) => profile.email === row.email && profile.id !== row.id
        )
        if (clash) {
          return {
            data: null,
            error: {
              code: '23505',
              message: 'duplicate key value violates unique constraint "users_email_key"',
              details: `Key (email)=(${String(row.email)}) already exists.`,
            },
          }
        }
        state.profiles.set(String(row.id), row)
        return { data: null, error: null }
      }
      api.delete = () => {
        const deleting = builder()
        deleting.eq = (column, value) => {
          if (column === 'id') {
            state.deleted.push(String(value))
            state.profiles.delete(String(value))
          }
          return deleting
        }
        return deleting
      }
      api.update = () => builder()
      return api
    },
  }
}

vi.mock('@supabase/supabase-js', () => ({ createClient: () => fakeClient() }))

async function signInAs(id: string, email: string): Promise<Response> {
  const { POST } = await import('@/app/api/auth/signup/route')
  return POST(
    new Request('http://localhost/api/auth/signup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ userId: id, email, fullName: 'Jeremiah' }),
    })
  )
}

beforeEach(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://example.supabase.co'
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'service'
  state.authUsers.clear()
  state.profiles.clear()
  state.deleted = []
})

describe('profile write after an account was deleted in the dashboard', () => {
  it('takes over the address from the profile row the deleted account left behind', async () => {
    // Deleted account: profile row remains, auth user is gone.
    state.profiles.set('old-account-id', { id: 'old-account-id', email: 'trader@example.com' })
    // The same person signs in again with Google: new auth id, same address.
    state.authUsers.set('new-account-id', { id: 'new-account-id', email: 'trader@example.com' })

    const response = await signInAs('new-account-id', 'trader@example.com')

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ success: true })
    expect(state.deleted).toEqual(['old-account-id'])
    expect(state.profiles.has('new-account-id')).toBe(true)
    expect(state.profiles.get('new-account-id')?.subscription_status).toBe('trial')
  })

  it('leaves a profile row alone when its auth user still exists', async () => {
    state.profiles.set('live-account-id', { id: 'live-account-id', email: 'trader@example.com' })
    state.authUsers.set('live-account-id', { id: 'live-account-id', email: 'trader@example.com' })
    state.authUsers.set('new-account-id', { id: 'new-account-id', email: 'trader@example.com' })

    const response = await signInAs('new-account-id', 'trader@example.com')

    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({
      error: 'Could not create your profile. Please try again.',
    })
    expect(state.deleted).toEqual([])
    expect(state.profiles.has('live-account-id')).toBe(true)
  })

  it('creates the profile normally when nothing holds the address', async () => {
    state.authUsers.set('fresh-account-id', { id: 'fresh-account-id', email: 'fresh@example.com' })

    const response = await signInAs('fresh-account-id', 'fresh@example.com')

    expect(response.status).toBe(200)
    expect(state.deleted).toEqual([])
    expect(state.profiles.get('fresh-account-id')?.max_trades).toBe(-1)
  })
})
