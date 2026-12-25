-- ============================================================
-- Referred friend's first month: 20% off
--
-- A partner's referral code now gives the signing-up friend 20% off their
-- first monthly payment (Basic $12 → $9.60, Pro $29 → $23.20). Paddle charges
-- the reduced amount and the webhook passes that amount here, so the ledger and
-- the sponsor's 30% commission follow what the customer actually paid.
--
-- `apply_paid_order` compared the incoming amount against the catalogue price
-- with no exceptions, so a discounted first payment would be refused with
-- `amount_mismatch` while the webhook still answered 200. This adds one
-- exception, checked here rather than trusted from the caller:
--
--   * the amount must be exactly the catalogue price minus 20%
--     (ROUND(expected * 0.80, 2)), and
--   * the account must have been attributed to a referral code at signup
--     (`users.referred_by_code IS NOT NULL`), and
--   * the account must have no applied paid order yet — it is their first
--     paid month.
--
-- Yearly purchases are unchanged: `apply_annual_order` still accepts only the
-- annual catalogue price. The 20% off is a first-month offer, not 20% off a
-- year.
--
-- The rest of the body is copied verbatim from 20261115_google_play_billing.sql;
-- only the amount check moves below the account read and gains the referral
-- branch. Idempotent: CREATE OR REPLACE.
-- ============================================================

CREATE OR REPLACE FUNCTION public.apply_paid_order(
  p_user_id UUID,
  p_provider TEXT,
  p_provider_event_id TEXT,
  p_plan_id TEXT,
  p_amount NUMERIC
)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  account public.users%ROWTYPE;
  expected_amount NUMERIC;
  new_max_trades INTEGER;
  event_row_id UUID;
  current_rank INTEGER;
  requested_rank INTEGER;
  event_status TEXT;
  period_still_active BOOLEAN;
  period_start TIMESTAMPTZ;
BEGIN
  IF p_provider IS NULL OR p_provider NOT IN ('paypal', 'bank', 'flutterwave', 'paddle', 'google')
    OR p_provider_event_id IS NULL OR btrim(p_provider_event_id) = '' THEN
    RETURN 'invalid_plan';
  END IF;

  expected_amount := CASE p_plan_id
    WHEN 'basic' THEN 12.00
    WHEN 'pro' THEN 29.00
    ELSE NULL
  END;

  IF expected_amount IS NULL THEN
    RETURN 'invalid_plan';
  END IF;

  SELECT * INTO account
  FROM public.users
  WHERE id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN 'unknown_user';
  END IF;

  -- Referred friends get 20% off their first monthly payment. The reduced
  -- amount is accepted only for an account attributed to a referral code with
  -- no applied paid order yet; every other payment must match the catalogue
  -- price exactly, so a short payment cannot buy a month for anyone else.
  IF p_amount IS DISTINCT FROM expected_amount THEN
    IF p_amount IS DISTINCT FROM ROUND(expected_amount * 0.80, 2)
      OR account.referred_by_code IS NULL
      OR EXISTS (
        SELECT 1
        FROM public.payment_events pe
        WHERE pe.user_id = p_user_id
          AND pe.status = 'applied'
      ) THEN
      RETURN 'amount_mismatch';
    END IF;
  END IF;

  period_still_active := account.subscription_status = 'active'
    AND account.current_period_end IS NOT NULL
    AND account.current_period_end > now();

  current_rank := CASE account.subscription_tier
    WHEN 'pro' THEN 2
    WHEN 'basic' THEN 1
    ELSE 0
  END;
  requested_rank := CASE p_plan_id WHEN 'pro' THEN 2 ELSE 1 END;
  new_max_trades := CASE p_plan_id WHEN 'pro' THEN -1 ELSE -1 END;
  event_status := CASE
    WHEN period_still_active AND current_rank > requested_rank
      THEN 'skipped_downgrade'
    ELSE 'applied'
  END;

  INSERT INTO public.payment_events (
    user_id, provider, provider_event_id, plan_id, amount, status
  )
  VALUES (
    p_user_id, p_provider, p_provider_event_id, p_plan_id, p_amount, event_status
  )
  ON CONFLICT (provider, provider_event_id) DO NOTHING
  RETURNING id INTO event_row_id;

  IF event_row_id IS NULL THEN
    RETURN 'duplicate';
  END IF;

  IF event_status = 'skipped_downgrade' THEN
    RETURN 'would_downgrade';
  END IF;

  -- Renewals stack onto unexpired time, so paying early never loses days.
  period_start := CASE WHEN period_still_active THEN account.current_period_start ELSE now() END;

  UPDATE public.users
  SET subscription_tier = p_plan_id,
      subscription_status = 'active',
      max_trades = new_max_trades,
      trades_remaining = new_max_trades,
      current_period_start = period_start,
      current_period_end = GREATEST(now(), COALESCE(account.current_period_end, now())) + INTERVAL '30 days',
      cancel_at_period_end = false,
      last_payment_at = now()
  WHERE id = p_user_id;

  RETURN 'applied';
END;
$$;

REVOKE ALL ON FUNCTION public.apply_paid_order(UUID, TEXT, TEXT, TEXT, NUMERIC)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_paid_order(UUID, TEXT, TEXT, TEXT, NUMERIC)
  TO service_role;
