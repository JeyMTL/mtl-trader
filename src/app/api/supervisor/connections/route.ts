import { NextResponse } from 'next/server'
import { hasValidBearer } from '@/lib/auth-guards'
import { apiError } from '@/lib/log'

/**
 * The hosted-sync supervisor's view of `broker_connections`, and nothing else.
 *
 * The fleet host used to hold the Supabase service-role key and talk to PostgREST
 * directly, so a compromise of a machine running third-party terminal binaries
 * reached every customer's row in every table. This route is the scoped
 * replacement: the key stays in the server environment, the host authenticates
 * with `SYNC_SUPERVISOR_TOKEN`, and only this table is reachable.
 *
 * The query parameters are passed through unchanged, deliberately. `claim()` in
 * `mt5_supervisor.py` builds one nested `and(...)` of due-status and
 * password-guard expressions, and that expression is what stops one host claiming
 * another's rows. Re-implementing it here would be a second copy of the rule that
 * silently disagrees with the first, so the contract is the query string.
 *
 * The response body is the upstream JSON, status and all, because the supervisor
 * reads a PATCH's affected rows to decide whether its claim was still valid.
 */

export const dynamic = 'force-dynamic'

const TABLE = 'broker_connections'

/** Exactly the parameters the supervisor sends. Anything else is refused. */
const ALLOWED = new Set([
  'select',
  'status',
  'credential_cipher',
  'and',
  'order',
  'limit',
  'user_id',
  'last_attempt_at',
])

function upstream(): { url: string; key: string } | null {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  return url && key ? { url: url.replace(/\/+$/, ''), key } : null
}

function scopedQuery(req: Request): string {
  const source = new URL(req.url).searchParams
  const query = new URLSearchParams()
  for (const [key, value] of source) {
    if (ALLOWED.has(key)) query.set(key, value)
  }
  return query.toString()
}

async function relay(
  method: 'GET' | 'PATCH',
  query: string,
  body?: string
): Promise<Response> {
  const config = upstream()
  if (!config) {
    return NextResponse.json(
      { error: 'The server is missing its Supabase credentials.' },
      { status: 500 }
    )
  }

  const target = `${config.url}/rest/v1/${TABLE}${query ? `?${query}` : ''}`
  const headers: Record<string, string> = {
    apikey: config.key,
    Authorization: `Bearer ${config.key}`,
    'Content-Type': 'application/json',
  }
  // `mark()` reads the rows a PATCH matched, so the representation is required.
  if (method === 'PATCH') headers.Prefer = 'return=representation'

  try {
    const response = await fetch(target, {
      method,
      headers,
      body: method === 'PATCH' ? body : undefined,
      cache: 'no-store',
    })
    const text = await response.text()
    return new NextResponse(text, {
      status: response.status,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
      },
    })
  } catch (error: unknown) {
    return apiError('supervisor.connections', error, 502, 'Could not reach the database.')
  }
}

export async function GET(req: Request) {
  if (!hasValidBearer(req, process.env.SYNC_SUPERVISOR_TOKEN)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  const query = scopedQuery(req)
  if (!query.includes('select=')) {
    return NextResponse.json({ error: 'select is required.' }, { status: 400 })
  }
  return relay('GET', query)
}

export async function PATCH(req: Request) {
  if (!hasValidBearer(req, process.env.SYNC_SUPERVISOR_TOKEN)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  let body: string
  try {
    body = await req.text()
  } catch {
    return NextResponse.json({ error: 'Send the patch as JSON.' }, { status: 400 })
  }
  if (!body.trim().startsWith('{')) {
    return NextResponse.json({ error: 'Send the patch as a JSON object.' }, { status: 400 })
  }

  const query = scopedQuery(req)
  if (!query) {
    return NextResponse.json({ error: 'A filter is required.' }, { status: 400 })
  }
  return relay('PATCH', query, body)
}
