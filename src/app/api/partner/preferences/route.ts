import { NextResponse } from 'next/server'
import { getAdminClient, getAuthUser } from '@/lib/server-auth'
import { apiError, apiWarn, logEvent } from '@/lib/log'
import { readJsonBody } from '@/lib/request'

/**
 * A sponsor's own mailbox preference.
 *
 * Only `statements_opt_out` is reachable here. The RPC resolves the sponsor from
 * `auth.uid()`, so a signed-in account can change its own preference and nothing
 * else — not its rate, not its status, not another sponsor's row. Turning
 * statements off is not a pause: commission keeps accruing either way.
 */

export const runtime = 'nodejs'

export async function POST(req: Request) {
  try {
    const user = await getAuthUser(req)
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

    const parsed = await readJsonBody<Record<string, unknown>>(req, { maxBytes: 2 * 1024 })
    if (!parsed.ok) return parsed.response

    const optOut = parsed.value.statementsOptOut
    if (typeof optOut !== 'boolean') {
      return apiWarn('partner.preferences', 'statementsOptOut must be true or false.', 400)
    }

    const { data, error } = await getAdminClient().rpc('set_my_statement_preference', {
      p_opt_out: optOut,
    })

    if (error) {
      return apiError('partner.preferences', error, 500, 'Could not save your preference.')
    }
    if (data === 'not_linked') {
      return NextResponse.json(
        { error: 'This login is not linked to a partner account yet. Ask us to connect it.' },
        { status: 404 }
      )
    }

    logEvent('info', 'partner.preferences.updated', { userId: user.id, statementsOptOut: optOut })
    return NextResponse.json({ ok: true, statementsOptOut: optOut })
  } catch (error: unknown) {
    return apiError('partner.preferences', error, 500, 'Could not save your preference.')
  }
}
