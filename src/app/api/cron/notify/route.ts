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
import { sendDailyRecaps } from '@/lib/daily-recap'
import { sendOnboardingGuides } from '@/lib/onboarding-email'
import { sendNurtureEmails } from '@/lib/nurture-email'
import { sendTrialEndingEmails } from '@/lib/trial-ending-email'

/**
 * The scheduled half of the notification work.
 *
 * Three jobs, all of which are states rather than events, so they need a sweep
 * instead of a hook:
 *
 *  - **Trial ending.** The trial is inside its last day for a whole day; this
 *    tells each trader once, keyed on the trial's end date.
 *  - **Prop breaches.** The real check runs from `/api/sync` the moment a trade
 *    lands, because a trader with a terminal attached has no app open. This
 *    sweep exists for the trades entered by hand, and for accounts whose broker
 *    stopped syncing.
 *  - **Daily recap.** One email per trader for their local yesterday, when it
 *    had trades: the result, the trades still missing a note, and a link back
 *    into the journal. This is the reminder the web did not have.
 *  - **Welcome and 7-day guide.** The welcome email is sent by `/api/auth/signup`
 *    the moment an account is created; this sweep sends it to any account that
 *    missed it, then one guide email per local day for the first 7 days. Day 2
 *    reports the account's own trade numbers and points to the first AI review
 *    when it already has trades.
 *  - **Trial ending email.** One email per trial inside its last 24 hours,
 *    showing what the account loses on Free and what Basic or Pro keeps open.
 *  - **Nurture nudges.** Getting started for a zero-trade account, finishing
 *    an unjournaled import, and the first-week review. Runs after the other
 *    email jobs, sends at most one nudge per user per day and three per week,
 *    and stays quiet when another lifecycle email already went out that day.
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
    // The morning recap email for each trader's local yesterday. Runs inside
    // this daily sweep because a Hobby-plan cron cannot fire hourly, and the
    // morning UTC run reaches most inboxes at the start of the day.
    const recaps = await sendDailyRecaps()
    // The trial-ending email goes to each trial inside its last 24 hours,
    // once per trial, with the paid-plan case spelled out.
    const trialEmails = await sendTrialEndingEmails()
    // The welcome fallback and the 7-day journal guide, one email per account
    // per local day. Accounts older than the guide window are not read.
    const onboarding = await sendOnboardingGuides()
    // The three behaviour nudges run last so they can see today's guide, recap,
    // trial-ending or welcome claim and stay quiet when the inbox is busy.
    const nurture = await sendNurtureEmails()
    // And the two tables that only grow: ended rate-limit windows and push dedupe
    // rows older than any key that could still match.
    const purged = await purgeOldState()

    return NextResponse.json({
      ok: true,
      trials,
      breaches,
      sessions,
      stops,
      recaps,
      trialEmails,
      onboarding,
      nurture,
      purged,
    })
  } catch (error: unknown) {
    return apiError('cron.notify', error, 500, 'The notification sweep failed.')
  }
}
