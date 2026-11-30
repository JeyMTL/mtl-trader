import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  admin: true,
  insertError: null as { message: string } | null,
  inserted: [] as Array<Record<string, unknown>>,
  events: [] as Array<Record<string, unknown>>,
  filters: [] as Array<[string, unknown]>,
}))

vi.mock('@/lib/server-auth', () => ({
  getAdminClient: () => ({
    from: (table: string) => {
      if (table !== 'sync_events') throw new Error(`Unexpected table: ${table}`)
      return {
        insert: async (rows: Array<Record<string, unknown>>) => {
          state.inserted.push(...rows)
          return { error: state.insertError }
        },
        select: () => query,
      }
    },
  }),
  requireAdmin: async () => state.admin
    ? { user: { id: 'admin-1' }, error: null }
    : { user: null, error: 'Forbidden' },
}))

const query = {
  order: () => query,
  limit: () => Promise.resolve({ data: state.events, error: null }),
  eq: (column: string, value: unknown) => {
    state.filters.push([column, value])
    return query
  },
}

const USER = '11111111-1111-1111-1111-111111111111'
const SUPERVISOR = 'sync-events-test-secret'

function supervisorRequest(body: unknown, token = SUPERVISOR): Request {
  return new Request('https://app.test/api/sync/events', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  })
}

beforeEach(() => {
  state.admin = true
  state.insertError = null
  state.inserted = []
  state.events = []
  state.filters = []
  process.env.SYNC_SUPERVISOR_TOKEN = SUPERVISOR
})

describe('POST /api/sync/events', () => {
  it('stores supported disconnect and forfeit events under the supplied user', async () => {
    const { POST } = await import('@/app/api/sync/events/route')
    const response = await POST(supervisorRequest({
      userId: USER,
      events: [
        {
          kind: 'sync.disconnected',
          detail: { broker: 'Exness', server: 'Exness-MT5Trial10', account_suffix: '6720' },
        },
        { kind: 'sync.forfeited', detail: { slot: 1, fleet_size: 2, quarantined: false } },
      ],
    }))

    expect(response.status).toBe(202)
    await expect(response.json()).resolves.toEqual({ stored: 2 })
    expect(state.inserted).toEqual([
      {
        user_id: USER,
        kind: 'sync.disconnected',
        detail: { broker: 'Exness', server: 'Exness-MT5Trial10', account_suffix: '6720' },
      },
      {
        user_id: USER,
        kind: 'sync.forfeited',
        detail: { slot: 1, fleet_size: 2, quarantined: false },
      },
    ])
  })

  it('requires the supervisor bearer token', async () => {
    const { POST } = await import('@/app/api/sync/events/route')
    const response = await POST(supervisorRequest({ userId: USER, events: [{ kind: 'sync.disconnected' }] }, 'wrong'))
    expect(response.status).toBe(401)
    expect(state.inserted).toHaveLength(0)
  })

  it('refuses unknown kinds, user ids, and detail keys that could contain a credential', async () => {
    const { POST } = await import('@/app/api/sync/events/route')
    for (const body of [
      { userId: 'not-a-uuid', events: [{ kind: 'sync.disconnected' }] },
      { userId: USER, events: [{ kind: 'sync.unknown' }] },
      { userId: USER, events: [{ kind: 'sync.disconnected', detail: { account: '486046720' } }] },
      { userId: USER, events: [{ kind: 'sync.disconnected', detail: { account_suffix: '486046720' } }] },
      { userId: USER, events: [{ kind: 'sync.forfeited', detail: { slot: 'one' } }] },
    ]) {
      expect((await POST(supervisorRequest(body))).status).toBe(400)
    }
    expect(state.inserted).toHaveLength(0)
  })
})

describe('GET /api/admin/sync-events', () => {
  it('requires an admin and filters the support timeline by user and event kind', async () => {
    state.events = [{ id: 1, user_id: USER, kind: 'sync.disconnected' }]
    const { GET } = await import('@/app/api/admin/sync-events/route')
    const request = new Request(
      `https://app.test/api/admin/sync-events?userId=${USER}&kind=sync.disconnected&limit=25`
    )

    const response = await GET(request)
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ events: state.events })
    expect(state.filters).toEqual([
      ['user_id', USER],
      ['kind', 'sync.disconnected'],
    ])

    state.admin = false
    const denied = await GET(request)
    expect(denied.status).toBe(403)
  })

  it('rejects malformed user ids and unknown kinds before querying', async () => {
    const { GET } = await import('@/app/api/admin/sync-events/route')
    expect((await GET(new Request('https://app.test/api/admin/sync-events?userId=bad'))).status).toBe(400)
    expect((await GET(new Request('https://app.test/api/admin/sync-events?kind=admin.secret'))).status).toBe(400)
    expect(state.filters).toHaveLength(0)
  })
})
