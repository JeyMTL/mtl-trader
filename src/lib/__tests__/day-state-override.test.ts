import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/rate-limit', () => ({
  rateLimit: async () => ({ ok: true, retryAfterMs: 0 }),
}))

vi.mock('@/lib/server-auth', () => ({
  getAuthUser: async () => ({ id: 'u1', email: 'trader@example.com' }),
  getAdminClient: () => ({
    from: () => {
      throw new Error('the override must be refused before any read')
    },
  }),
}))

vi.mock('@/lib/request', () => ({
  readJsonBody: async (request: Request) => ({
    ok: true,
    value: (await request.json()) as Record<string, unknown>,
  }),
}))

vi.mock('@/lib/log', () => ({
  apiError: () => new Response(null, { status: 500 }),
  logEvent: () => {},
}))

import { POST } from '@/app/api/day-state/route'

describe('POST /api/day-state', () => {
  it('refuses to lift the daily stop', async () => {
    const response = await POST(
      new Request('http://localhost/api/day-state', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'override', reason: 'I want to keep trading today.' }),
      })
    )
    const body = (await response.json()) as { error?: string }

    expect(response.status).toBe(403)
    expect(body.error).toMatch(/next trading day/i)
  })

  it('rejects an action other than debrief', async () => {
    const response = await POST(
      new Request('http://localhost/api/day-state', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'reset' }),
      })
    )

    expect(response.status).toBe(400)
  })
})
