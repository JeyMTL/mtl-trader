import { NextResponse } from 'next/server'
import { hasValidBearer } from '@/lib/auth-guards'
import { apiError } from '@/lib/log'

/**
 * The supervisor's read of `trades`, for naming the rows that did not land.
 *
 * `journal_pnl()` asks the journal for the P&L it holds against a batch of
 * position ids, which is how the supervisor can say *which* row disagreed instead
 * of reporting a batch-level count. It needs no more than that: a user id, a list
 * of ids, and the `position_id, pnl` pair back.
 *
 * Before this route the fleet host held the service-role key and read the table
 * directly. Now the key stays in the server environment and the host presents
 * `SYNC_SUPERVISOR_TOKEN`; the SELECT list is not passed through but fixed here,
 * so this endpoint cannot be turned into a general read of every customer's
 * history.
 */

export const dynamic = 'force-dynamic'

const COLUMNS = 'position_id,pnl'

function upstream(): { url: string; key: string } | null {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  return url && key ? { url: url.replace(/\/+$/, ''), key } : null
}

export async function GET(req: Request) {
  if (!hasValidBearer(req, process.env.SYNC_SUPERVISOR_TOKEN)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const params = new URL(req.url).searchParams
  const userId = params.get('userId') ?? ''
  const ids = params.get('ids') ?? ''
  const limit = Math.min(200, Math.max(1, Number(params.get('limit')) || 100))

  if (!userId) return NextResponse.json({ error: 'userId is required.' }, { status: 400 })
  if (!/^\d+(,\d+)*$/.test(ids)) {
    return NextResponse.json(
      { error: 'ids must be a comma-separated list of position ids.' },
      { status: 400 }
    )
  }

  const config = upstream()
  if (!config) {
    return NextResponse.json(
      { error: 'The server is missing its Supabase credentials.' },
      { status: 500 }
    )
  }

  const query = new URLSearchParams({
    select: COLUMNS,
    user_id: `eq.${userId}`,
    position_id: `in.(${ids})`,
    limit: String(limit),
  })

  try {
    const response = await fetch(`${config.url}/rest/v1/trades?${query}`, {
      headers: {
        apikey: config.key,
        Authorization: `Bearer ${config.key}`,
        Accept: 'application/json',
      },
      cache: 'no-store',
    })
    const text = await response.text()
    return new NextResponse(text, {
      status: response.status,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    })
  } catch (error: unknown) {
    return apiError('supervisor.trades', error, 502, 'Could not reach the database.')
  }
}
