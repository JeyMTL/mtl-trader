import { NextResponse } from 'next/server'
import { getAdminClient, requireAdmin } from '@/lib/server-auth'
import { apiError, apiWarn } from '@/lib/log'

/**
 * Support's read path for hosted-sync lifecycle events.
 *
 * Customers can read their own events from the app under the table's RLS policy;
 * this route lets an authenticated administrator read a customer's timeline
 * without giving support a service-role credential or exposing another user's
 * events through the customer-facing endpoint.
 */

const KINDS = new Set(['sync.disconnected', 'sync.forfeited'])
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MAX_LIMIT = 200

export async function GET(req: Request) {
  try {
    const { user, error } = await requireAdmin(req)
    if (!user) {
      return NextResponse.json({ error }, { status: error === 'Unauthorized' ? 401 : 403 })
    }

    const params = new URL(req.url).searchParams
    const userId = params.get('userId')
    const kind = params.get('kind')
    const requestedLimit = Number.parseInt(params.get('limit') ?? '', 10)
    const limit = Number.isFinite(requestedLimit) && requestedLimit > 0
      ? Math.min(requestedLimit, MAX_LIMIT)
      : 50

    if (userId && !UUID.test(userId)) {
      return apiWarn('admin.sync_events.user', 'A valid userId is required.', 400)
    }
    if (kind && !KINDS.has(kind)) {
      return apiWarn('admin.sync_events.kind', 'Unknown event kind.', 400, { kind })
    }

    let query = getAdminClient()
      .from('sync_events')
      .select('id, user_id, kind, detail, created_at')
    if (userId) query = query.eq('user_id', userId)
    if (kind) query = query.eq('kind', kind)
    const { data, error: queryError } = await query
      .order('created_at', { ascending: false })
      .limit(limit)
    if (queryError) {
      return apiError('admin.sync_events.read', queryError, 500, 'Could not load sync activity.')
    }

    return NextResponse.json(
      { events: data ?? [] },
      { headers: { 'Cache-Control': 'no-store' } }
    )
  } catch (error: unknown) {
    return apiError('admin.sync_events', error, 500, 'Could not load sync activity.')
  }
}
