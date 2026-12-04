import { NextResponse } from 'next/server'
import { hasValidBearer } from '@/lib/auth-guards'
import { apiError } from '@/lib/log'
import {
  notifySessionStarting,
  notifyTrialEnding,
  purgeOldState,
  sweepDailyStops,
  sweepPropBreaches,
} from '@/lib/push-events'

/**
 * The scheduled half of the notification work.
 *
 * Two jobs, both of which are states rather than events, so they need a sweep
 * instead of a hook:
 *
 *  - **Trial ending.** The trial is inside its last day for a whole day; this
 *    tells each trader once, keyed on the trial's end date.
 *  - **Prop breaches.** The real check runs from `/api/sync` the moment a trade
 *    lands, because a trader with a terminal attached has no app open. This
 *    sweep exists for the trades entered by hand, and for accounts whose broker
 *    stopped syncing.
 *
 * Safe to run repeatedly: `push_events` makes every send once-only. Authenticated
 * with `CRON_SECRET`, the same scheme `/api/admin/reconcile` accepts.
 */

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function GET(req: Request) {
  try {
    if (!hasValidBearer(req, process.env.CRON_SECRET)) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const trials = await notifyTrialEnding()
    const breaches = await sweepPropBreaches()
    // Included, but on this plan the schedule only runs once a day, so a session
    // at 14:00 gets no push from here. The supervisor calls the same function
    // every cycle; this is the backstop for accounts with no terminal attached.
    const sessions = await notifySessionStarting()
    // The daily stop for accounts no terminal can reach: a trade typed in by hand
    // sends no push, and a phone whose app is closed cannot poll. Once-only via
    // `push_events`, so a daily run costs one pass per configured account.
    const stops = await sweepDailyStops()
    // And the two tables that only grow: ended rate-limit windows and push dedupe
    // rows older than any key that could still match.
    const purged = await purgeOldState()

    return NextResponse.json({
      ok: true,
      trials,
      breaches,
      sessions,
      stops,
      purged,
    })
  } catch (error: unknown) {
    return apiError('cron.notify', error, 500, 'The notification sweep failed.')
  }
}
