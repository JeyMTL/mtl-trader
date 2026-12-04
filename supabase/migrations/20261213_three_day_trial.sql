-- ============================================================
-- Trial length: 14 days -> 3 days, for new signups only
--
-- The 14-day trial (20261210_fourteen_day_trial.sql) is withdrawn: the launch
-- offer is three days again. This is the same change in reverse and follows the
-- same rule as every earlier trial migration — it decides what a *new* signup
-- receives and touches nothing that has already been promised. Someone who
-- signed up with 14 days keeps them until their own `trial_ends_at` runs out;
-- shortening the offer must not take days back from an account mid-trial.
--
-- What a trial may *spend* does not move: `TRIAL_TOTAL_LIMITS` in
-- `src/lib/trial.ts` stays at three AI reviews and three backtests for the whole
-- trial, and `TRIAL_DAILY_LIMITS` still paces them one a day. A shorter trial is
-- therefore cheaper, not more generous.
--
-- This function is the real writer for app signups: `/api/auth/signup` upserts
-- with `ignoreDuplicates`, so a profile created by Auth keeps whatever this
-- trigger wrote. The web route then aligns `trial_ends_at` with `TRIAL_DAYS` for
-- accounts created in the last few minutes, but the Flutter app signs up
-- straight against Supabase and never calls that route — which is why the length
-- has to change here as well, not only in TypeScript.
--
-- Everything else in the function is reproduced whole from
-- 20261210_fourteen_day_trial.sql — Postgres has no "replace one literal" — so
-- the sponsor attribution from the sign-up metadata stays intact.
--
-- Idempotent: CREATE OR REPLACE.
-- ============================================================

CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  signup_code TEXT;
BEGIN
  -- A provider that verifies no address (phone, some SSO) has nothing to key a
  -- profile on; Auth must still succeed, so the trigger simply steps aside.
  IF NEW.email IS NULL OR btrim(NEW.email) = '' THEN
    RETURN NEW;
  END IF;

  -- Only an existing, active sponsor is written; an unknown code leaves the
  -- column NULL rather than failing the signup.
  SELECT a.code INTO signup_code
  FROM public.affiliates a
  WHERE a.code = lower(btrim(COALESCE(NEW.raw_user_meta_data->>'ref', '')))
    AND a.status = 'active'
    AND (a.user_id IS NULL OR a.user_id <> NEW.id);

  INSERT INTO public.users (
    id,
    email,
    full_name,
    subscription_tier,
    subscription_status,
    trial_ends_at,
    max_trades,
    trades_remaining,
    referred_by_code
  )
  VALUES (
    NEW.id,
    NEW.email,
    COALESCE(NEW.raw_user_meta_data->>'full_name', ''),
    'free',
    'trial',
    now() + INTERVAL '3 days',
    -1,
    -1,
    signup_code
  )
  ON CONFLICT DO NOTHING;

  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.handle_new_user() IS
  'Creates the public.users profile on signup with a 3-day unlimited trial, attributing the account to a sponsor when the sign-up metadata carries a valid ref code. Security definer with a pinned search_path so Auth can write past RLS, and conflict-tolerant so a profile problem can never block account creation.';
