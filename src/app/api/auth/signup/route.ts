import { NextResponse } from 'next/server'
import { cookies } from 'next/headers'
import { createClient } from '@supabase/supabase-js'
import { trialFields } from '@/lib/subscription'
import { apiError, logEvent } from '@/lib/log'
import { rateLimit, clientKey } from '@/lib/rate-limit'
import { readJsonBody } from '@/lib/request'
import { REFERRAL_COOKIE } from '@/lib/referral'
import { attachReferral } from '@/lib/referral-server'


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

    const { error } = await supabase.from('users').upsert({
      id: userId,
      email: authData.user.email,
      full_name: safeFullName,
      ...trialFields(),
    }, { onConflict: 'id', ignoreDuplicates: true })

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

    logEvent('info', 'auth.signup.profile', { userId })
    return NextResponse.json({ success: true })
  } catch (error: unknown) {
    return apiError('auth.signup', error, 500, 'Could not create your profile. Please try again.')
  }
}
