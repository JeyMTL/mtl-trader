-- ============================================================
-- Affiliate / referral programme
--
-- Traders promote the app with a personal link (`mtlledger.com/r/CODE`) or code,
-- and earn a percentage of what the people they bring in actually pay.
--
-- Three pieces:
--
--   1. `affiliates` — the sponsor record: code, display name, commission rate
--      and how many months a referred user keeps earning for them.
--   2. `users.referred_by_code` — first-touch attribution, written once at
--      signup and never rewritten. NULL is the normal case for a direct signup.
--   3. `affiliate_credits` — an append-only ledger, one row per paid invoice
--      (commission) and one per refund (reversal). It is a ledger rather than a
--      running total on the affiliate row because a sponsor will eventually
--      dispute a balance, and the audit trail is the answer.
--
-- The commission is written by a trigger on `payment_events`, not by app code.
-- Every provider (Paddle, PayPal, Google Play, bank) and the reconciliation job
-- record payments through `apply_paid_order` / `revoke_paid_order`, which both
-- insert exactly one row here. Hooking the table therefore covers all of them,
-- including a payment recovered hours later by reconciliation, and the credit
-- commits or rolls back with the plan change — an affiliate is never paid for a
-- payment that did not apply.
--
-- Idempotent: CREATE TABLE IF NOT EXISTS / CREATE OR REPLACE / ADD COLUMN IF NOT
-- EXISTS, so it is safe to re-run.
-- ============================================================

-- ------------------------------------------------------------
-- 1. The sponsors
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.affiliates (
  code TEXT PRIMARY KEY,
  -- The sponsor's own account, when they have one. Used to refuse self-referral;
  -- SET NULL rather than CASCADE so deleting their account does not erase what
  -- they are owed.
  user_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
  display_name TEXT NOT NULL,
  contact_email TEXT,
  -- Percentage of the amount the customer actually paid, before tax (the
  -- catalogue price, which is what `payment_events.amount` already holds).
  commission_pct NUMERIC(5, 2) NOT NULL DEFAULT 25
    CHECK (commission_pct >= 0 AND commission_pct <= 100),
  -- How long a referred user keeps earning. 12 by default; NULL means forever.
  -- Written as a window from the first paid invoice, not from signup, so a
  -- sponsor is not punished for a lead who waits three months to subscribe.
  commission_months INTEGER
    CHECK (commission_months IS NULL OR commission_months > 0),
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'paused')),
  payout_method TEXT,
  payout_details TEXT,
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT affiliates_code_shape CHECK (code ~ '^[a-z0-9][a-z0-9_-]{1,31}$')
);

ALTER TABLE public.affiliates ENABLE ROW LEVEL SECURITY;
-- No policies: sponsors are managed by the admin API through the service role.
-- A client that could write here could hand itself a commission rate.
REVOKE ALL ON public.affiliates FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.affiliates TO service_role;

-- ------------------------------------------------------------
-- 2. Attribution on the account
-- ------------------------------------------------------------
-- The code is lowercase in the table and lowercase here, so one link can never
-- split into two sponsor totals over letter case.
ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS referred_by_code TEXT
    REFERENCES public.affiliates(code) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_users_referred_by_code
  ON public.users (referred_by_code);

-- `20261019_lock_down_user_profile_writes.sql` grants clients UPDATE on a
-- whitelist of columns. Attribution must never be one of them: a user who could
-- edit it could award themselves — or a friend — a commission. Re-stating the
-- grant list here is what keeps that true if the whitelist is ever rewritten.
GRANT UPDATE (
  full_name,
  timezone,
  currency,
  notifications_email,
  notifications_daily,
  notifications_weekly,
  notifications_marketing,
  notifications_journal_reminders,
  notifications_monthly_overview,
  notifications_monthly_email
) ON TABLE public.users TO authenticated;

-- ------------------------------------------------------------
-- 3. The commission ledger
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.affiliate_credits (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  affiliate_code TEXT NOT NULL REFERENCES public.affiliates(code) ON DELETE CASCADE,
  -- SET NULL, not CASCADE: a customer deleting their account must not erase what
  -- a sponsor already earned. The row keeps the money and loses the identifier,
  -- which is also the right shape for a deletion request.
  user_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
  -- The invoice this row was computed from. NULL only for a manual adjustment.
  payment_event_id UUID REFERENCES public.payment_events(id) ON DELETE SET NULL,
  -- commission: the sponsor earned money.  reversal: a refund took it back.
  -- adjustment: a human wrote a line, with a note.
  kind TEXT NOT NULL DEFAULT 'commission'
    CHECK (kind IN ('commission', 'reversal', 'adjustment')),
  plan_id TEXT,
  -- Signed base: the customer revenue this row is a percentage of.
  amount NUMERIC NOT NULL DEFAULT 0,
  -- Signed money owed to the sponsor. Negative on a reversal.
  commission NUMERIC NOT NULL DEFAULT 0,
  -- The rate that was in force when the invoice was paid, frozen onto the row so
  -- raising a sponsor's rate later cannot rewrite what they already earned.
  commission_pct NUMERIC(5, 2) NOT NULL DEFAULT 0,
  reverses_credit_id UUID REFERENCES public.affiliate_credits(id) ON DELETE SET NULL,
  note TEXT,
  payout_id UUID,
  paid_out_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One commission per invoice, one reversal per reversed row: the same guarantee
-- `payment_events` gives for payments, so a replayed webhook cannot double-pay.
CREATE UNIQUE INDEX IF NOT EXISTS idx_affiliate_credits_payment_event
  ON public.affiliate_credits (payment_event_id)
  WHERE kind = 'commission';

CREATE UNIQUE INDEX IF NOT EXISTS idx_affiliate_credits_reversal
  ON public.affiliate_credits (reverses_credit_id)
  WHERE reverses_credit_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_affiliate_credits_code_unpaid
  ON public.affiliate_credits (affiliate_code, paid_out_at);

CREATE INDEX IF NOT EXISTS idx_affiliate_credits_user
  ON public.affiliate_credits (user_id, created_at DESC);

ALTER TABLE public.affiliate_credits ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.affiliate_credits FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.affiliate_credits TO service_role;

CREATE TABLE IF NOT EXISTS public.affiliate_payouts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  affiliate_code TEXT NOT NULL REFERENCES public.affiliates(code) ON DELETE CASCADE,
  amount NUMERIC NOT NULL,
  method TEXT,
  reference TEXT,
  note TEXT,
  paid_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_affiliate_payouts_code
  ON public.affiliate_payouts (affiliate_code, paid_at DESC);

-- A credit points at the payout that settled it, so a statement can be rebuilt
-- from rows rather than from a remembered total. Re-added rather than declared
-- inline because the payouts table is created after the ledger.
ALTER TABLE public.affiliate_credits
  DROP CONSTRAINT IF EXISTS affiliate_credits_payout_fkey;
ALTER TABLE public.affiliate_credits
  ADD CONSTRAINT affiliate_credits_payout_fkey
  FOREIGN KEY (payout_id) REFERENCES public.affiliate_payouts(id) ON DELETE SET NULL;

ALTER TABLE public.affiliate_payouts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.affiliate_payouts FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.affiliate_payouts TO service_role;

-- ------------------------------------------------------------
-- 4. Commission on payment, reversal on refund
-- ------------------------------------------------------------
-- Runs after the payment row is written, inside the same transaction as the plan
-- change. Two rules that are easy to get wrong and are enforced here rather than
-- in five separate routes:
--
--   * Self-referral pays nothing. A sponsor who signs up with their own link is
--     their own first customer, which is otherwise free money.
--   * The commission window is `commission_months` from the first paid invoice.
--     After that the user keeps their plan and the ledger simply stops growing.
--     Rows already earned are untouched.
CREATE OR REPLACE FUNCTION public.record_affiliate_commission()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  commission_code TEXT;
  sponsor public.affiliates%ROWTYPE;
  first_credit_at TIMESTAMPTZ;
  earned NUMERIC;
  credit public.affiliate_credits%ROWTYPE;
BEGIN
  -- Attribution is read from the account, not from the payment: a sponsor is
  -- whoever the user signed up under, even if the link is long gone.
  SELECT referred_by_code INTO commission_code
  FROM public.users
  WHERE id = NEW.user_id;

  IF commission_code IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT * INTO sponsor
  FROM public.affiliates
  WHERE code = commission_code;

  IF NOT FOUND THEN
    RETURN NEW;
  END IF;

  IF NEW.status = 'applied' THEN
    -- A paused sponsor keeps what they earned and stops earning new commission.
    IF sponsor.status <> 'active' THEN
      RETURN NEW;
    END IF;
    IF sponsor.user_id IS NOT NULL AND sponsor.user_id = NEW.user_id THEN
      RETURN NEW;
    END IF;

    IF sponsor.commission_months IS NOT NULL THEN
      SELECT min(created_at) INTO first_credit_at
      FROM public.affiliate_credits
      WHERE affiliate_code = sponsor.code
        AND user_id = NEW.user_id
        AND kind = 'commission';

      IF first_credit_at IS NOT NULL
        AND now() > first_credit_at + make_interval(months => sponsor.commission_months)
      THEN
        RETURN NEW;
      END IF;
    END IF;

    earned := round(NEW.amount * sponsor.commission_pct / 100.0, 2);

    INSERT INTO public.affiliate_credits (
      affiliate_code, user_id, payment_event_id, kind, plan_id,
      amount, commission, commission_pct, note
    )
    VALUES (
      sponsor.code, NEW.user_id, NEW.id, 'commission', NEW.plan_id,
      NEW.amount, earned, sponsor.commission_pct,
      CASE WHEN NEW.plan_id IS NULL THEN NULL ELSE 'payment:' || NEW.provider END
    )
    -- The payment-event unique index already makes a replay a no-op; this is the
    -- second lock, for a database restored from a partial backup.
    ON CONFLICT DO NOTHING;

    RETURN NEW;
  END IF;

  IF NEW.status = 'revoked' THEN
    -- A refund names no original invoice, so the most recent un-reversed
    -- commission for that user is the one taken back. Partial refunds reverse the
    -- whole credit: under-paying a sponsor on a partial refund is recoverable
    -- with an `adjustment` row, over-paying them is not.
    -- Matched on the account, which is how a refund names its origin. If the
    -- customer deleted their account between paying and being refunded, the
    -- credit keeps a NULL user_id and this finds nothing — the sponsor keeps a
    -- commission on money that came back, which an admin can correct with an
    -- `adjustment` row.
    SELECT * INTO credit
    FROM public.affiliate_credits c
    WHERE c.user_id = NEW.user_id
      AND c.kind = 'commission'
      AND NOT EXISTS (
        SELECT 1 FROM public.affiliate_credits r WHERE r.reverses_credit_id = c.id
      )
    ORDER BY c.created_at DESC
    LIMIT 1;

    IF NOT FOUND THEN
      RETURN NEW;
    END IF;

    INSERT INTO public.affiliate_credits (
      affiliate_code, user_id, payment_event_id, kind, plan_id,
      amount, commission, commission_pct, reverses_credit_id, note
    )
    VALUES (
      credit.affiliate_code, credit.user_id, NEW.id, 'reversal', credit.plan_id,
      -credit.amount, -credit.commission, credit.commission_pct, credit.id,
      'refund:' || NEW.provider
    )
    ON CONFLICT DO NOTHING;
  END IF;

  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.record_affiliate_commission() IS
  'Writes the commission ledger row for a paid invoice, and the reversal for a refund. Driven from payment_events so every payment provider and the reconciliation job are covered by one rule.';

REVOKE ALL ON FUNCTION public.record_affiliate_commission() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS on_payment_event_affiliate_credit ON public.payment_events;
CREATE TRIGGER on_payment_event_affiliate_credit
  AFTER INSERT ON public.payment_events
  FOR EACH ROW EXECUTE FUNCTION public.record_affiliate_commission();

-- ------------------------------------------------------------
-- 5. Mobile signup attribution
-- ------------------------------------------------------------
-- The web sets a first-touch cookie (src/proxy.ts) and /api/auth/signup writes
-- it. The Flutter app signs up straight against Supabase and never calls that
-- route, so the same attribution is read from the sign-up metadata, where the app
-- can pass `{ ref: 'daniel' }`. Everything else is copied from the newest
-- definition, 20261129_three_day_trial.sql — including the 3-day trial and the
-- conflict tolerance that stops a profile problem from failing the auth insert —
-- because re-creating it from an older copy would quietly put the trial length
-- back to what it was before three migrations corrected it.
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  signup_code TEXT;
BEGIN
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

-- ------------------------------------------------------------
-- 6. What a sponsor brought in
-- ------------------------------------------------------------
-- One row per sponsor with the numbers the admin screen shows: how many accounts
-- signed up, how many are on trial, how many are paying and on which plan, what
-- that is worth per month, and what commission is still unpaid.
--
-- A "paying" account is one whose paid period has not ended yet, not one whose
-- stored status says `active` — the daily expiry job may not have rewritten a
-- period that lapsed overnight, and a sponsor should not be paid on it either.
CREATE OR REPLACE FUNCTION public.affiliate_stats()
RETURNS TABLE (
  code TEXT,
  display_name TEXT,
  status TEXT,
  commission_pct NUMERIC,
  commission_months INTEGER,
  signups BIGINT,
  trials BIGINT,
  paying BIGINT,
  basic BIGINT,
  pro BIGINT,
  lapsed BIGINT,
  mrr NUMERIC,
  revenue NUMERIC,
  commission_earned NUMERIC,
  unpaid NUMERIC,
  paid NUMERIC
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
WITH referred AS (
  SELECT
    u.id,
    u.referred_by_code AS sponsor_code,
    CASE
      WHEN u.subscription_status = 'active'
        AND u.current_period_end IS NOT NULL
        AND u.current_period_end > now() THEN 'paying'
      WHEN u.subscription_status = 'trial'
        AND u.trial_ends_at IS NOT NULL
        AND u.trial_ends_at > now() THEN 'trial'
      ELSE 'lapsed'
    END AS state,
    CASE
      WHEN u.subscription_status = 'active'
        AND u.current_period_end IS NOT NULL
        AND u.current_period_end > now() THEN u.subscription_tier
    END AS live_tier,
    CASE
      WHEN u.subscription_status = 'active'
        AND u.current_period_end IS NOT NULL
        AND u.current_period_end > now() THEN
        CASE
          -- An annual plan is sold at ten months' price, so its monthly
          -- contribution is a twelfth of the annual amount, not the monthly one.
          WHEN u.current_period_end - COALESCE(u.current_period_start, u.current_period_end) > INTERVAL '40 days'
            THEN CASE u.subscription_tier WHEN 'pro' THEN 290 / 12.0 ELSE 120 / 12.0 END
          ELSE CASE u.subscription_tier WHEN 'pro' THEN 29 ELSE 12 END
        END
    END AS mrr
  FROM public.users u
  WHERE u.referred_by_code IS NOT NULL
),
account_rollup AS (
  SELECT
    r.sponsor_code,
    count(*) AS signups,
    count(*) FILTER (WHERE r.state = 'trial') AS trials,
    count(*) FILTER (WHERE r.state = 'paying') AS paying,
    count(*) FILTER (WHERE r.state = 'paying' AND r.live_tier = 'basic') AS basic,
    count(*) FILTER (WHERE r.state = 'paying' AND r.live_tier = 'pro') AS pro,
    count(*) FILTER (WHERE r.state = 'lapsed') AS lapsed,
    COALESCE(sum(r.mrr), 0)::NUMERIC AS mrr
  FROM referred r
  GROUP BY r.sponsor_code
),
credit_rollup AS (
  SELECT
    c.affiliate_code AS sponsor_code,
    COALESCE(sum(c.amount), 0)::NUMERIC AS revenue,
    COALESCE(sum(c.commission), 0)::NUMERIC AS commission_earned,
    COALESCE(sum(c.commission) FILTER (WHERE c.paid_out_at IS NULL), 0)::NUMERIC AS unpaid,
    COALESCE(sum(c.commission) FILTER (WHERE c.paid_out_at IS NOT NULL), 0)::NUMERIC AS paid
  FROM public.affiliate_credits c
  GROUP BY c.affiliate_code
)
SELECT
  a.code,
  a.display_name,
  a.status,
  a.commission_pct,
  a.commission_months,
  COALESCE(ac.signups, 0),
  COALESCE(ac.trials, 0),
  COALESCE(ac.paying, 0),
  COALESCE(ac.basic, 0),
  COALESCE(ac.pro, 0),
  COALESCE(ac.lapsed, 0),
  COALESCE(ac.mrr, 0),
  COALESCE(cr.revenue, 0),
  COALESCE(cr.commission_earned, 0),
  COALESCE(cr.unpaid, 0),
  COALESCE(cr.paid, 0)
FROM public.affiliates a
LEFT JOIN account_rollup ac ON ac.sponsor_code = a.code
LEFT JOIN credit_rollup cr ON cr.sponsor_code = a.code
ORDER BY COALESCE(ac.paying, 0) DESC, COALESCE(ac.signups, 0) DESC, a.code;
$$;

REVOKE ALL ON FUNCTION public.affiliate_stats() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.affiliate_stats() TO service_role;

-- The accounts a single sponsor brought in, for the drill-down on that screen.
CREATE OR REPLACE FUNCTION public.affiliate_users(p_code TEXT)
RETURNS TABLE (
  user_id UUID,
  email TEXT,
  full_name TEXT,
  plan TEXT,
  state TEXT,
  trial_ends_at TIMESTAMPTZ,
  current_period_end TIMESTAMPTZ,
  last_payment_at TIMESTAMPTZ,
  revenue NUMERIC,
  commission NUMERIC,
  created_at TIMESTAMPTZ
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
SELECT
  u.id,
  u.email,
  u.full_name,
  CASE
    WHEN u.subscription_status = 'active'
      AND u.current_period_end IS NOT NULL
      AND u.current_period_end > now() THEN u.subscription_tier
    ELSE 'free'
  END,
  CASE
    WHEN u.subscription_status = 'active'
      AND u.current_period_end IS NOT NULL
      AND u.current_period_end > now() THEN 'paying'
    WHEN u.subscription_status = 'trial'
      AND u.trial_ends_at IS NOT NULL
      AND u.trial_ends_at > now() THEN 'trial'
    ELSE 'lapsed'
  END,
  u.trial_ends_at,
  u.current_period_end,
  u.last_payment_at,
  COALESCE(c.revenue, 0),
  COALESCE(c.commission, 0),
  u.created_at
FROM public.users u
LEFT JOIN (
  SELECT
    cr.user_id,
    sum(cr.amount)::NUMERIC AS revenue,
    sum(cr.commission)::NUMERIC AS commission
  FROM public.affiliate_credits cr
  WHERE cr.affiliate_code = lower(btrim(p_code))
  GROUP BY cr.user_id
) c ON c.user_id = u.id
WHERE u.referred_by_code = lower(btrim(p_code))
ORDER BY u.created_at DESC;
$$;

REVOKE ALL ON FUNCTION public.affiliate_users(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.affiliate_users(TEXT) TO service_role;

-- ------------------------------------------------------------
-- 7. Paying a sponsor
-- ------------------------------------------------------------
-- Closes every unpaid credit into one payout row. Doing it in one function keeps
-- "what was paid" and "what is marked paid" from disagreeing: the sum is taken
-- under a lock on the sponsor row, so a commission that lands mid-payout goes
-- into the next one rather than being marked paid without being included.
CREATE OR REPLACE FUNCTION public.mark_affiliate_payout(
  p_code TEXT,
  p_method TEXT DEFAULT NULL,
  p_reference TEXT DEFAULT NULL,
  p_note TEXT DEFAULT NULL
)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  sponsor public.affiliates%ROWTYPE;
  -- Not `payout_id`: the UPDATE below names that column, and a variable of the
  -- same name would make every reference ambiguous.
  new_payout_id UUID;
  total NUMERIC;
BEGIN
  SELECT * INTO sponsor
  FROM public.affiliates
  WHERE code = lower(btrim(p_code))
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN 'unknown_affiliate';
  END IF;

  SELECT COALESCE(sum(commission), 0) INTO total
  FROM public.affiliate_credits
  WHERE affiliate_code = sponsor.code
    AND paid_out_at IS NULL;

  IF total <= 0 THEN
    RETURN 'nothing_to_pay';
  END IF;

  INSERT INTO public.affiliate_payouts (affiliate_code, amount, method, reference, note)
  VALUES (sponsor.code, total, p_method, p_reference, p_note)
  RETURNING id INTO new_payout_id;

  UPDATE public.affiliate_credits
  SET paid_out_at = now(),
      payout_id = new_payout_id
  WHERE affiliate_code = sponsor.code
    AND paid_out_at IS NULL;

  RETURN 'paid';
END;
$$;

REVOKE ALL ON FUNCTION public.mark_affiliate_payout(TEXT, TEXT, TEXT, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.mark_affiliate_payout(TEXT, TEXT, TEXT, TEXT)
  TO service_role;
