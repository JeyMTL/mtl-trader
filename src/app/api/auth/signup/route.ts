import { NextResponse } from 'next/server'
import { cookies } from 'next/headers'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { trialFields } from '@/lib/subscription'
import { apiError, logEvent } from '@/lib/log'
import { rateLimit, clientKey } from '@/lib/rate-limit'
import { readJsonBody } from '@/lib/request'
import { REFERRAL_COOKIE } from '@/lib/referral'
import { attachReferral } from '@/lib/referral-server'
import { sendWelcomeEmail } from '@/lib/onboarding-email'

/**
 * `users.email` is UNIQUE, and a profile row can outlive its auth user: deleting
 * an account in the Supabase dashboard removes `auth.users` and leaves
 * `public.users` behind (nothing cascades — the app's own `delete_account_data()`
 * does that job). The next sign-in with the same address arrives as a new id and
 * the insert below dies on `users_email_key`. The signup trigger deliberately
 * swallows that clash (`ON CONFLICT DO NOTHING`) so Auth itself still succeeds and
 * leaves the repair to this route, which holds the service role.
 */
function isEmailTaken(error: { code?: string | null; message?: string | null }): boolean {
  return error.code === '23505' && /email/i.test(error.message ?? '')
}

/**
 * Deletes a profile row that holds `email` but is no longer owned by an auth
 * user, so the signing-in account can take the address. Returns false when there
 * is nothing to reclaim (no such row, or it still has a live owner — impossible
 * for two auth users to share an address, so it is logged rather than guessed at).
 */
async function reclaimOrphanProfile(
  supabase: SupabaseClient,
  email: string,
  userId: string
): Promise<boolean> {
  const { data: stale, error: readError } = await supabase
    .from('users')
    .select('id')
    .eq('email', email)
    .neq('id', userId)
    .maybeSingle()

  if (readError || !stale) {
    logEvent('warn', 'auth.signup.orphan_profile', {
      userId,
      result: readError ? 'read_failed' : 'not_found',
      ...(readError ? { error: readError } : {}),
    })
    return false
  }

  const staleId = String((stale as { id: string }).id)
  const { data: owner } = await supabase.auth.admin.getUserById(staleId)
  if (owner?.user) {
    logEvent('warn', 'auth.signup.orphan_profile', { userId, staleId, result: 'still_owned' })
    return false
  }

  // Cascades to the deleted account's data, which is what deleting that account
  // was meant to do in the first place.
  const { error: deleteError } = await supabase.from('users').delete().eq('id', staleId)
  if (deleteError) {
    logEvent('warn', 'auth.signup.orphan_profile', { userId, staleId, result: 'delete_failed', error: deleteError })
    return false
  }

  logEvent('info', 'auth.signup.orphan_profile', { userId, staleId, result: 'reclaimed' })
  return true
}

export async function POST(req: Request) {
  try {
    // Unauthenticated by necessity (email confirmation can complete before a
    // session exists), so the per-IP budget is the only thing limiting a script
    // that probes UUID/email pairs.
    const limit = await rateLimit(clientKey(req, 'signup'), 10, 60 * 60 * 1000)
    if (!limit.ok) {
      return NextResponse.json(
        { error: 'Too many signup attempts. Please try again later.' },
        {
          status: 429,
          headers: { 'Retry-After': String(Math.ceil(limit.retryAfterMs / 1000)) },
        }
      )
    }

    const parsed = await readJsonBody<{
      userId?: unknown
      email?: unknown
      fullName?: unknown
      /** Mobile signups pass the sponsor code in the body; the web uses a cookie. */
      ref?: unknown
    }>(req, { maxBytes: 8 * 1024 })
    if (!parsed.ok) return parsed.response

    const { userId, email, fullName, ref } = parsed.value
    if (
      typeof userId !== 'string' ||
      userId.length < 1 ||
      userId.length > 64 ||
      typeof email !== 'string' ||
      !email.trim() ||
      email.length > 320
    ) {
      return NextResponse.json({ error: 'Missing or invalid signup details' }, { status: 400 })
    }
    const safeFullName = typeof fullName === 'string' ? fullName.trim().slice(0, 100) : ''

    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
    const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY
    if (!supabaseUrl || !serviceRoleKey) {
      return NextResponse.json({
        error: 'Supabase is not configured on the server. Set NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.',
      }, { status: 500 })
    }

    const supabase = createClient(
      supabaseUrl,
      serviceRoleKey
    )

    const { data: authData, error: authError } = await supabase.auth.admin.getUserById(userId)
    // One response for both failures: distinguishing "no such user" from
    // "wrong email" turns this route into an account-existence oracle.
    if (
      authError ||
      !authData.user ||
      (authData.user.email || '').toLowerCase() !== email.trim().toLowerCase()
    ) {
      return NextResponse.json({ error: 'Could not verify this account' }, { status: 403 })
    }

    const profileRow = {
      id: userId,
      email: authData.user.email,
      full_name: safeFullName,
      ...trialFields(),
    }
    const writeProfile = () =>
      supabase.from('users').upsert(profileRow, { onConflict: 'id', ignoreDuplicates: true })

    let { error } = await writeProfile()

    // The address is held by a row whose auth user was deleted (see
    // `reclaimOrphanProfile`). Taking it over is the only way this account can
    // ever have a profile, and it is safe: the owner is gone.
    if (error && isEmailTaken(error)) {
      if (await reclaimOrphanProfile(supabase, authData.user.email ?? '', userId)) {
        ;({ error } = await writeProfile())
      }
    }

    if (error) {
      return apiError('auth.signup.profile', error, 500, 'Could not create your profile. Please try again.')
    }

    // The database trigger creates the profile with its own trial length, which
    // is a copy of `TRIAL_DAYS` kept by the latest trial migration
    // (`20261213_three_day_trial.sql`). An account created by this request is
    // aligned with the constant here so the web and the app cannot disagree if
    // the migration is applied late. A trial that already started keeps the days
    // it was given; only a row created in the last few minutes is touched.
    const createdAt = Date.parse(authData.user.created_at)
    const isNewAccount = Number.isFinite(createdAt) && Date.now() - createdAt < 15 * 60 * 1000

    // Attribution is best-effort: a sponsor's code turning out to be stale must
    // never cost someone their account. The cookie is set by `src/proxy.ts` on
    // the visit; the body covers the Flutter app, which signs up without one.
    //
    // Guarded by `isNewAccount` because this route is also the profile call for
    // every Google sign-in: without it, a returning customer who happened to
    // arrive through a sponsor's link would credit that sponsor for a renewal
    // they were going to make anyway.
    if (isNewAccount) {
      try {
        const cookieCode = (await cookies()).get(REFERRAL_COOKIE)?.value ?? null
        const attribution = await attachReferral({
          userId,
          code: cookieCode ?? (typeof ref === 'string' ? ref : null),
        })
        // A direct signup with no code is the common case and is already covered
        // by the profile log above; only an actual attempt is worth a line.
        if (attribution.code) {
          logEvent('info', 'auth.signup.referral', {
            userId,
            code: attribution.code,
            result: attribution.reason,
          })
        }
      } catch (referralError: unknown) {
        logEvent('warn', 'auth.signup.referral', { userId, error: referralError })
      }
    }

    if (isNewAccount) {
      const trial = trialFields()
      const { error: trialError } = await supabase
        .from('users')
        .update({
          subscription_status: trial.subscription_status,
          trial_ends_at: trial.trial_ends_at,
          max_trades: trial.max_trades,
          trades_remaining: trial.trades_remaining,
        })
        .eq('id', userId)
        .eq('subscription_status', 'trial')
      if (trialError) {
        logEvent('warn', 'auth.signup.trial', { userId, error: trialError })
      }
    }

    // The welcome email goes out as soon as the account exists, so it arrives
    // while the signup is still on the trader's mind. Best-effort: a mail
    // problem must never turn a created account into a failed signup. The
    // claim in `push_events` means the later profile calls (confirmation
    // callback, Google sign-in, app install) cannot mail the same account twice.
    if (isNewAccount) {
      try {
        const metadataName = authData.user.user_metadata?.full_name
        await sendWelcomeEmail({
          id: userId,
          email: authData.user.email ?? null,
          full_name: safeFullName || (typeof metadataName === 'string' ? metadataName.trim() : ''),
        })
      } catch (welcomeError: unknown) {
        logEvent('warn', 'auth.signup.welcome', { userId, error: welcomeError })
      }
    }

    logEvent('info', 'auth.signup.profile', { userId })
    return NextResponse.json({ success: true })
  } catch (error: unknown) {
    return apiError('auth.signup', error, 500, 'Could not create your profile. Please try again.')
  }
}
