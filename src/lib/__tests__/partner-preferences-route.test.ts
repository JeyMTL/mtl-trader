import { describe, it, expect, beforeEach, vi } from 'vitest'

const state = vi.hoisted(() => ({
  authUser: { id: 'sponsor-1' } as Record<string, unknown> | null,
  rpcResult: 'saved' as string | null,
  rpcError: null as { message: string } | null,
  calls: [] as { name: string; args: Record<string, unknown> }[],
}))

vi.mock('@/lib/server-auth', () => ({
  getAuthUser: async () => state.authUser,
  getAdminClient: () => ({
    rpc: async (name: string, args: Record<string, unknown>) => {
      state.calls.push({ name, args })
      return { data: state.rpcResult, error: state.rpcError }
    },
  }),
}))

import { POST } from '@/app/api/partner/preferences/route'

function post(body: unknown) {
  return POST(
    new Request('http://localhost/api/partner/preferences', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    })
  )
}

describe('partner preferences route', () => {
  beforeEach(() => {
    state.authUser = { id: 'sponsor-1' }
    state.rpcResult = 'saved'
    state.rpcError = null
    state.calls = []
  })

  it('requires a signed-in account', async () => {
    state.authUser = null
    const response = await post({ statementsOptOut: true })

    expect(response.status).toBe(401)
    expect(state.calls).toHaveLength(0)
  })

  it('rejects a missing or non-boolean preference', async () => {
    expect((await post({})).status).toBe(400)
    expect((await post({ statementsOptOut: 'yes' })).status).toBe(400)
    expect(state.calls).toHaveLength(0)
  })

  it('writes the opt-out through the self-scoped RPC', async () => {
    const response = await post({ statementsOptOut: true })
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body).toEqual({ ok: true, statementsOptOut: true })
    // The account id is never passed: the RPC resolves it from auth.uid(), so a
    // caller cannot aim the update at somebody else's sponsor row.
    expect(state.calls).toEqual([
      { name: 'set_my_statement_preference', args: { p_opt_out: true } },
    ])
  })

  it('turns statements back on', async () => {
    const response = await post({ statementsOptOut: false })

    expect(response.status).toBe(200)
    expect(state.calls[0].args).toEqual({ p_opt_out: false })
  })

  it('reports an unlinked login as 404, matching the rest of the partner surface', async () => {
    state.rpcResult = 'not_linked'
    const response = await post({ statementsOptOut: true })

    expect(response.status).toBe(404)
  })

  it('does not claim success when the database refused', async () => {
    state.rpcError = { message: 'permission denied' }
    const response = await post({ statementsOptOut: true })

    expect(response.status).toBe(500)
  })
})
