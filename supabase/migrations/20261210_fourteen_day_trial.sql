-- ============================================================
-- Trial length: 3 days -> 14 days, for new signups only
--
-- A journal needs a weekend and a few live sessions before it can show anyone
-- anything. Three days regularly expired before a trader had logged a single
-- real trade, which made the trial useless as a demonstration and cost nothing
-- to lengthen: what a trial may *spend* is a fixed budget in
-- `TRIAL_TOTAL_LIMITS` (`src/lib/trial.ts`), not a number derived from the days.
-- The AI review and the backtester still cap at three each for the whole trial.
--
-- This function is the real writer for app signups: `/api/auth/signup` upserts
-- with `ignoreDuplicates`, so a profile created by Auth keeps whatever this
-- trigger wrote. The web route then aligns `trial_ends_at` with `TRIAL_DAYS` for
-- accounts created in the last few minutes, but the Flutter app signs up
-- straight against Supabase and never calls that route — which is why the length
-- has to change here as well, not only in TypeScript.
--
-- Existing trials are deliberately not rewritten: someone given 3 days keeps
-- them until their own `trial_ends_at` runs out. This changes what a new signup
-- receives, nothing that has already been promised.
--
-- Everything else in the function is reproduced whole from
-- 20261206_affiliate_referrals.sql — Postgres has no "replace one literal" — so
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
    now() + INTERVAL '14 days',
    -1,
    -1,
    signup_code
  )
  ON CONFLICT DO NOTHING;

  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.handle_new_user() IS
  'Creates the public.users profile on signup with a 14-day unlimited trial, attributing the account to a sponsor when the sign-up metadata carries a valid ref code. Security definer with a pinned search_path so Auth can write past RLS, and conflict-tolerant so a profile problem can never block account creation.';
