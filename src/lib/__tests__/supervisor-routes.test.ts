import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The supervisor endpoints replaced a service-role key on a Public VPS with two
 * table-scoped routes. These pin the two properties that make that an improvement
 * rather than a rename: the token is required, and the query is not a general
 * database client — only the parameters the fleet sends get through.
 */

const TOKEN = 'supervisor-test-token'
const calls: { url: string; init: RequestInit }[] = []

beforeEach(() => {
  process.env.SYNC_SUPERVISOR_TOKEN = TOKEN
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://db.example.test'
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-key'
  calls.length = 0

  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init })
      return new Response(JSON.stringify([{ user_id: 'u1' }]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    })
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
  delete process.env.SYNC_SUPERVISOR_TOKEN
})

async function connections(query: string, headers: Record<string, string> = {}) {
  const { GET } = await import('@/app/api/supervisor/connections/route')
  const response = await GET(
    new Request(`http://localhost/api/supervisor/connections?${query}`, { headers })
  )
  return { status: response.status, body: await response.json() }
}

describe('GET /api/supervisor/connections', () => {
  it('refuses a caller without the supervisor token', async () => {
    const result = await connections('select=user_id')
    expect(result.status).toBe(401)
    expect(calls).toHaveLength(0)
  })

  it('passes the fleet query through, and only the fleet query', async () => {
    const result = await connections(
      'select=user_id,status&status=eq.connected&limit=50&order=last_sync_at.asc&drop=table',
      { Authorization: `Bearer ${TOKEN}` }
    )

    expect(result.status).toBe(200)
    expect(result.body).toEqual([{ user_id: 'u1' }])
    const target = new URL(calls[0].url)
    expect(target.pathname).toBe('/rest/v1/broker_connections')
    expect(target.searchParams.get('select')).toBe('user_id,status')
    expect(target.searchParams.get('limit')).toBe('50')
    // An unlisted parameter is the difference between "this table, these rows"
    // and "anything PostgREST can be asked for".
    expect(target.searchParams.get('drop')).toBeNull()
  })

  it('requires a select, so a caller cannot pull whole rows by accident', async () => {
    const result = await connections('limit=10', { Authorization: `Bearer ${TOKEN}` })
    expect(result.status).toBe(400)
    expect(calls).toHaveLength(0)
  })
})

describe('GET /api/supervisor/trades', () => {
  async function trades(query: string, headers: Record<string, string> = {}) {
    const { GET } = await import('@/app/api/supervisor/trades/route')
    const response = await GET(new Request(`http://localhost/api/supervisor/trades?${query}`, { headers }))
    return { status: response.status, body: await response.json() }
  }

  it('reads only the P&L columns for the ids asked about', async () => {
    const result = await trades('userId=u1&ids=11,12', { Authorization: `Bearer ${TOKEN}` })

    expect(result.status).toBe(200)
    const target = new URL(calls[0].url)
    expect(target.pathname).toBe('/rest/v1/trades')
    expect(target.searchParams.get('select')).toBe('position_id,pnl')
    expect(target.searchParams.get('user_id')).toBe('eq.u1')
    expect(target.searchParams.get('position_id')).toBe('in.(11,12)')
  })

  it('refuses anything that is not a list of position ids', async () => {
    const result = await trades('userId=u1&ids=1);drop', { Authorization: `Bearer ${TOKEN}` })
    expect(result.status).toBe(400)
    expect(calls).toHaveLength(0)
  })
})
