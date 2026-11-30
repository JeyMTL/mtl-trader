import { NextResponse } from 'next/server'
import { getAdminClient } from '@/lib/server-auth'
import { hasValidBearer } from '@/lib/auth-guards'
import { apiError, apiWarn, logEvent } from '@/lib/log'
import { readJsonBody } from '@/lib/request'

/**
 * Connection activity reported by the hosted sync supervisor.
 *
 * The supervisor knows things the app cannot observe: that a customer's
 * Disconnect reached the fleet, that the terminal holding their account was
 * closed and that the slot went back to the pool. Its own stdout lives on the
 * fleet host, which support cannot read, and `broker_connections.status`
 * keeps only the latest value. This route is how those events land in
 * `sync_events`, next to the account they belong to.
 *
 * The supervisor authenticates with `SYNC_SUPERVISOR_TOKEN`, the same secret it
 * uses for ingest, and names the customer it acted for. There is deliberately no
 * customer-authenticated write: a browser must not be able to write its own
 * history.
 */

const MAX_EVENTS = 25
const MAX_DETAIL_BYTES = 1024

/**
 * The events support is asked about. A closed list, so a caller cannot turn
 * this table into a general-purpose log, and so a typo in the supervisor
 * surfaces as a 400 instead of an event nobody queries.
 */
const KINDS = new Set(['sync.disconnected', 'sync.forfeited'])

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

interface IncomingEvent {
  kind?: unknown
  detail?: unknown
}

interface StoredEvent {
  user_id: string
  kind: string
  detail: Record<string, unknown>
}

function detailFields(kind: string, value: unknown): Record<string, unknown> | null {
  if (value === undefined || value === null) return {}
  if (typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  // A closed key list keeps future callers from accidentally storing a full
  // password, login or other sensitive value in this activity table.
  const allowed = kind === 'sync.disconnected'
    ? new Set(['broker', 'server', 'account_suffix'])
    : new Set(['slot', 'fleet_size', 'quarantined'])
  if (Object.keys(record).some((key) => !allowed.has(key))) return null

  if ('broker' in record && (typeof record.broker !== 'string' || record.broker.length > 80)) return null
  if ('server' in record && (typeof record.server !== 'string' || record.server.length > 80)) return null
  if ('account_suffix' in record && (
    typeof record.account_suffix !== 'string' || record.account_suffix.length > 4 ||
    !Array.from(record.account_suffix).every((digit) => digit >= '0' && digit <= '9')
  )) return null
  for (const key of ['slot', 'fleet_size']) {
    if (key in record && (
      typeof record[key] !== 'number' || !Number.isInteger(record[key]) ||
      (record[key] as number) < 0 || (record[key] as number) > 1000
    )) return null
  }
  if ('quarantined' in record && typeof record.quarantined !== 'boolean') return null
  return Buffer.byteLength(JSON.stringify(record)) <= MAX_DETAIL_BYTES ? record : null
}

export async function POST(req: Request) {
  if (!hasValidBearer(req, process.env.SYNC_SUPERVISOR_TOKEN)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const body = await readJsonBody<{ userId?: unknown; events?: unknown }>(req)
  if (!body.ok) return body.response

  const userId = typeof body.value.userId === 'string' ? body.value.userId : ''
  if (!UUID.test(userId)) {
    return apiWarn('sync.events.user', 'A valid userId is required.', 400)
  }

  const incoming = Array.isArray(body.value.events) ? (body.value.events as IncomingEvent[]) : []
  if (incoming.length === 0) {
    return apiWarn('sync.events.empty', 'At least one event is required.', 400)
  }
  if (incoming.length > MAX_EVENTS) {
    return apiWarn('sync.events.count', `At most ${MAX_EVENTS} events per request.`, 400)
  }

  const rows: StoredEvent[] = []
  for (const event of incoming) {
    const kind = typeof event?.kind === 'string' ? event.kind : ''
    if (!KINDS.has(kind)) {
      return apiWarn('sync.events.kind', 'Unknown event kind.', 400, { kind })
    }
    const detail = detailFields(kind, event.detail)
    if (detail === null) {
      return apiWarn('sync.events.detail', 'Event detail must be a small flat object.', 400, { kind })
    }
    rows.push({ user_id: userId, kind, detail })
  }

  try {
    const { error } = await getAdminClient().from('sync_events').insert(rows)
    if (error) {
      return apiError('sync.events.store', error, 500, 'Could not record the event.')
    }
  } catch (error: unknown) {
    return apiError('sync.events.store', error, 500, 'Could not record the event.')
  }

  // Also in the structured log, so a single Vercel query answers "did this
  // customer's disconnect arrive" without a database round trip.
  for (const row of rows) {
    logEvent('info', row.kind, { userId: row.user_id, ...row.detail })
  }

  return NextResponse.json({ stored: rows.length }, { status: 202 })
}
