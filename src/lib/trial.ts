/**
 * How long a trial runs, and how much of the expensive features it includes.
 *
 * These two numbers are deliberately independent. The allowance is a cost
 * decision: the AI review bills the provider on every call, so what a free
 * account may spend must be a fixed budget per signup, not a number that grows
 * with the calendar. Deriving the budget from the length — `TRIAL_DAYS × 1 a
 * day` — is what tied them together and made a short trial look like a short
 * budget. `TRIAL_TOTAL_LIMITS` is the budget; `TRIAL_DAILY_LIMITS` in
 * `@/lib/subscription` only paces it.
 *
 * The length is a conversion decision and has moved before: 30 days, 14, 7, 3,
 * 14, and back to 3. Whatever it is, changing it must not change the allowance.
 *
 * This file imports nothing so the plan catalogue (`@/lib/plans`) can read the
 * numbers without a cycle through `@/lib/subscription`, which imports the
 * catalogue.
 *
 * `TRIAL_DAYS` is duplicated in Postgres, by the latest trial migration in
 * `supabase/migrations/` (`20261213_three_day_trial.sql`), because the Flutter
 * app signs up straight against Supabase and never reaches the web signup route.
 * Change both together; `src/lib/__tests__/subscription.test.ts` pins the value
 * here so a silent change on one side fails the build.
 */

export const TRIAL_DAYS = 3

/**
 * The whole of what a trial may spend on the metered tools, for the entire
 * trial. Changing `TRIAL_DAYS` must not change these.
 */
export const TRIAL_TOTAL_LIMITS: Partial<Record<string, number>> = {
  ai_review: 3,
  backtest: 3,
}

/** One wording for the trial across the hero, pricing cards and checkout CTAs. */
export const TRIAL_CTA = `Start ${TRIAL_DAYS}-day free trial`
export const TRIAL_TRUST_LINE = `${TRIAL_DAYS}-day free trial · No credit card required · Web + Android`
