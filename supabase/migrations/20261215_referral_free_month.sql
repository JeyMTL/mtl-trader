-- ============================================================
-- Referral reward: one free month for the person who invited a paying friend
--
-- The affiliate programme (20261206) pays a cash commission to a sponsor. This
-- adds the other half of the guide: every account can invite a friend and earn a
-- free month once that friend's first payment has cleared a refund hold.
--
-- Nothing here is a second referral system. It reuses the three pieces that
-- already exist:
--
--   1. `affiliates` — one code per person. `ensure_referral_code()` mints a
--      personal code for any account the first time it opens the invite screen.
--      A personal code has `commission_pct = 0`, so it pays no cash; it earns
--      the month instead. An account that is already a sponsor keeps its rate
--      and earns both — one code per person, never two.
--   2. `users.referred_by_code` — the first-touch attribution written at signup,
--      unchanged.
--   3. `affiliate_credits` — the append-only ledger. The grant is a
--      `reward_month` row with zero money, so the audit trail for "why does this
--      account have a free month" lives next to the money trail.
--
-- The reward state hangs on the referred account (`referral_reward_*`), because
-- one invited account can earn exactly one month. A seed table would only repeat
-- the attribution that is already on that row.
--
-- Rule: pending when the first applied payment lands, granted when the 7-day
-- hold ends with the payment still in place, voided if the payment is refunded
-- before then. The hold exists so a charge that is refunded four days later
-- cannot buy a free month.
--
-- Idempotent: ADD COLUMN IF NOT EXISTS / CREATE OR REPLACE / DROP CONSTRAINT IF
-- EXISTS, so it is safe to re-run.
-- ============================================================

-- ------------------------------------------------------------
-- 1. Columns
-- ------------------------------------------------------------
-- `free_month_reward` marks a code that earns the month instead of cash. The
-- default is false, so every sponsor created before today keeps exactly the deal
-- it was given.
ALTER TABLE public.affiliates
  ADD COLUMN IF NOT EXISTS free_month_reward BOOLEAN NOT NULL DEFAULT false;

-- The reward state of the account that was invited. `none` is the normal case:
-- a direct signup, or an invite whose friend never paid.
ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS referral_reward_status TEXT NOT NULL DEFAULT 'none',
  ADD COLUMN IF NOT EXISTS referral_reward_due_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS referral_rewarded_at TIMESTAMPTZ,
  -- The invoice the reward hangs on. SET NULL keeps the reward row readable if
  -- an old payment is ever pruned.
  ADD COLUMN IF NOT EXISTS referral_reward_payment_event_id UUID
    REFERENCES public.payment_events(id) ON DELETE SET NULL;

ALTER TABLE public.users DROP CONSTRAINT IF EXISTS users_referral_reward_status_check;
ALTER TABLE public.users ADD CONSTRAINT users_referral_reward_status_check
  CHECK (referral_reward_status IN ('none', 'pending', 'granted', 'voided'));

-- The settlement sweep reads only the due rows.
CREATE INDEX IF NOT EXISTS idx_users_referral_reward_due
  ON public.users (referral_reward_due_at)
  WHERE referral_reward_status = 'pending';

-- Clients may still write only the profile columns listed in 20261206. The
-- reward columns are deliberately absent from that grant list: an account that
-- could write `referral_reward_status` could hand itself a free month.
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
-- 2. The ledger learns one more kind
-- ------------------------------------------------------------
-- The unique index on `payment_event_id` covers `commission` rows only, so the
-- reward needs its own: one grant per invoice, even if a webhook is replayed and
-- the settlement job runs twice.
ALTER TABLE public.affiliate_credits DROP CONSTRAINT IF EXISTS affiliate_credits_kind_check;
ALTER TABLE public.affiliate_credits ADD CONSTRAINT affiliate_credits_kind_check
  CHECK (kind IN ('commission', 'reversal', 'adjustment', 'reward_month'));

CREATE UNIQUE INDEX IF NOT EXISTS idx_affiliate_credits_reward_payment_event
  ON public.affiliate_credits (payment_event_id)
  WHERE kind = 'reward_month';

-- ------------------------------------------------------------
-- 3. A personal code for any account
-- ------------------------------------------------------------
-- Called with the service role from `/api/referrals`, never by a client. The
-- code is derived from the account id so it needs no randomness table and cannot
-- be guessed from an email: `u` plus the first 8 hex digits of the UUID.
--
-- A collision can only happen between two ids that share a prefix, so the length
-- grows on each attempt. Six attempts of a 128-bit id is not a real risk, but a
-- silent failure to create a code would look like a broken invite button.
CREATE OR REPLACE FUNCTION public.ensure_referral_code(p_user_id UUID)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  existing_code TEXT;
  new_code TEXT;
  display TEXT;
  attempt INTEGER := 0;
BEGIN
  SELECT a.code INTO existing_code
  FROM public.affiliates a
  WHERE a.user_id = p_user_id
  ORDER BY a.created_at
  LIMIT 1;

  IF existing_code IS NOT NULL THEN
    -- A sponsor opening the invite screen keeps the cash deal and also earns the
    -- month. One code per person: a second code would split the attribution.
    UPDATE public.affiliates
    SET free_month_reward = true,
        updated_at = now()
    WHERE code = existing_code
      AND free_month_reward = false;
    RETURN existing_code;
  END IF;

  SELECT COALESCE(NULLIF(btrim(full_name), ''), 'MTL trader') INTO display
  FROM public.users
  WHERE id = p_user_id;

  -- No profile row: return NULL rather than create an orphan code.
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  LOOP
    attempt := attempt + 1;
    new_code := 'u' || substr(replace(p_user_id::text, '-', ''), 1, LEAST(7 + attempt, 16));

    BEGIN
      INSERT INTO public.affiliates (
        code, user_id, display_name, commission_pct, commission_months, free_month_reward
      )
      VALUES (new_code, p_user_id, display, 0, NULL, true);
      RETURN new_code;
    EXCEPTION WHEN unique_violation THEN
      IF attempt >= 6 THEN
        RETURN NULL;
      END IF;
    END;
  END LOOP;
END;
$$;

COMMENT ON FUNCTION public.ensure_referral_code(UUID) IS
  'Returns the account''s referral code, creating a personal free-month code on first use. Called with the service role only.';

REVOKE ALL ON FUNCTION public.ensure_referral_code(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ensure_referral_code(UUID) TO service_role;

-- ------------------------------------------------------------
-- 4. First payment starts the hold; a refund cancels it
-- ------------------------------------------------------------
-- This replaces the body from 20261206 and adds two branches. The commission
-- rules are unchanged, with one addition: a code that pays no cash
-- (`commission_pct = 0`) writes no commission row, so a personal code does not
-- fill the money ledger with zeros.
--
-- The free month starts on the *first* applied payment: `none` is the only state
-- that moves to `pending`, so a second invoice for the same friend cannot queue a
-- second month.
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
  reward_status TEXT;
BEGIN
  -- Attribution is read from the account, not from the payment: a sponsor is
  -- whoever the user signed up under, even if the link is long gone.
  SELECT referred_by_code, referral_reward_status
  INTO commission_code, reward_status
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
    -- The invite reward. Seven days is `REFERRAL_HOLD_DAYS` in
    -- `src/lib/referral-reward.ts`; keeping the number here as well means the
    -- hold is applied where the payment is, not by whichever caller remembers.
    IF sponsor.free_month_reward
      AND sponsor.user_id IS NOT NULL
      AND sponsor.user_id <> NEW.user_id
      AND reward_status = 'none' THEN
      UPDATE public.users
      SET referral_reward_status = 'pending',
          referral_reward_due_at = now() + INTERVAL '7 days',
          referral_reward_payment_event_id = NEW.id
      WHERE id = NEW.user_id
        AND referral_reward_status = 'none';
    END IF;

    -- A paused sponsor keeps what they earned and stops earning new commission.
    IF sponsor.status <> 'active' THEN
      RETURN NEW;
    END IF;
    -- A personal code earns the month, not money. Writing a zero-commission row
    -- would put every free referral into the sponsor statement.
    IF sponsor.commission_pct <= 0 THEN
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
    -- A refund before the hold ended: no month. A reward already granted stays
    -- granted — the friend's month was consumed, and taking it back would punish
    -- the referrer for a payment that did clear at the time.
    UPDATE public.users
    SET referral_reward_status = 'voided',
        referral_reward_due_at = NULL
    WHERE id = NEW.user_id
      AND referral_reward_status = 'pending';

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
  'Writes the commission ledger row for a paid invoice, the reversal for a refund, and starts or cancels the invite free month. Driven from payment_events so every payment provider and the reconciliation job are covered by one rule.';

REVOKE ALL ON FUNCTION public.record_affiliate_commission() FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------
-- 5. Settling the hold
-- ------------------------------------------------------------
-- Runs from the daily reconcile cron. For every referral whose hold has ended:
--
--   * the payment must still be `applied` (a refund voids it instead);
--   * an active paid referrer gets one month added to the period they already
--     have — Basic or Pro, never a downgrade;
--   * anyone else gets a Basic month starting now, and keeps the rest of a
--     running trial rather than losing it;
--   * the grant is written to the ledger first, so a re-run can see it and a
--     crash between the two writes cannot pay twice.
--
-- Returns how many rewards were granted in this run.
CREATE OR REPLACE FUNCTION public.settle_referral_rewards(p_limit INTEGER DEFAULT 50)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  due RECORD;
  referrer public.users%ROWTYPE;
  period_end TIMESTAMPTZ;
  ledger_id UUID;
  granted INTEGER := 0;
BEGIN
  FOR due IN
    SELECT
      u.id AS referred_id,
      u.referred_by_code,
      u.referral_reward_payment_event_id,
      a.user_id AS referrer_id
    FROM public.users u
    JOIN public.affiliates a ON a.code = u.referred_by_code
    WHERE u.referral_reward_status = 'pending'
      AND u.referral_reward_due_at IS NOT NULL
      AND u.referral_reward_due_at <= now()
      AND a.free_month_reward = true
      AND a.status = 'active'
      AND a.user_id IS NOT NULL
      AND a.user_id <> u.id
    ORDER BY u.referral_reward_due_at
    LIMIT GREATEST(COALESCE(p_limit, 50), 1)
    FOR UPDATE OF u SKIP LOCKED
  LOOP
    -- Refunded while the hold ran: the reward dies here rather than in a second
    -- place that has to remember the same rule.
    IF due.referral_reward_payment_event_id IS NOT NULL
      AND EXISTS (
        SELECT 1
        FROM public.payment_events pe
        WHERE pe.id = due.referral_reward_payment_event_id
          AND pe.status <> 'applied'
      ) THEN
      UPDATE public.users
      SET referral_reward_status = 'voided',
          referral_reward_due_at = NULL
      WHERE id = due.referred_id;

      CONTINUE;
    END IF;

    SELECT * INTO referrer
    FROM public.users
    WHERE id = due.referrer_id
    FOR UPDATE;

    -- The referrer deleted their account: there is nobody to grant to.
    IF NOT FOUND THEN
      UPDATE public.users
      SET referral_reward_status = 'voided',
          referral_reward_due_at = NULL
      WHERE id = due.referred_id;

      CONTINUE;
    END IF;

    INSERT INTO public.affiliate_credits (
      affiliate_code, user_id, payment_event_id, kind, plan_id,
      amount, commission, commission_pct, note
    )
    VALUES (
      due.referred_by_code, due.referred_id, due.referral_reward_payment_event_id,
      'reward_month', 'basic', 0, 0, 0, 'referral:free_month'
    )
    ON CONFLICT DO NOTHING
    RETURNING id INTO ledger_id;

    IF ledger_id IS NULL THEN
      -- An earlier run wrote the ledger row but stopped before the account was
      -- updated. Finish that one without extending the month twice.
      UPDATE public.users
      SET referral_reward_status = 'granted',
          referral_reward_due_at = NULL,
          referral_rewarded_at = COALESCE(referral_rewarded_at, now())
      WHERE id = due.referred_id;

      CONTINUE;
    END IF;

    IF referrer.subscription_status = 'active'
      AND referrer.subscription_tier IN ('basic', 'pro')
      AND referrer.current_period_end IS NOT NULL
      AND referrer.current_period_end > now() THEN
      UPDATE public.users
      SET current_period_end = referrer.current_period_end + INTERVAL '1 month'
      WHERE id = referrer.id;
    ELSE
      -- A running trial is not thrown away: the free month starts when it would
      -- have ended, either way from now.
      period_end := GREATEST(now(), COALESCE(referrer.trial_ends_at, now())) + INTERVAL '1 month';

      UPDATE public.users
      SET subscription_tier = 'basic',
          subscription_status = 'active',
          current_period_start = now(),
          current_period_end = period_end,
          max_trades = -1,
          trades_remaining = -1,
          cancel_at_period_end = false
      WHERE id = referrer.id;
    END IF;

    UPDATE public.users
    SET referral_reward_status = 'granted',
        referral_reward_due_at = NULL,
        referral_rewarded_at = now()
    WHERE id = due.referred_id;

    granted := granted + 1;
  END LOOP;

  RETURN granted;
END;
$$;

COMMENT ON FUNCTION public.settle_referral_rewards(INTEGER) IS
  'Grants one free month to each referrer whose invited friend has cleared the 7-day refund hold, once per invite. Idempotent; called by the daily reconcile cron.';

REVOKE ALL ON FUNCTION public.settle_referral_rewards(INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.settle_referral_rewards(INTEGER) TO service_role;

-- ------------------------------------------------------------
-- 6. What the invite screen shows
-- ------------------------------------------------------------
-- Counts only, and only for the caller''s own code. No emails, no names of the
-- people invited: the partner dashboard already made that promise, and an invite
-- screen that listed your friends' payment status would be worse.
CREATE OR REPLACE FUNCTION public.my_referral_summary()
RETURNS TABLE (
  code TEXT,
  invited INTEGER,
  pending INTEGER,
  earned INTEGER,
  voided INTEGER,
  next_unlock_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  caller UUID := auth.uid();
  my_code TEXT;
BEGIN
  IF caller IS NULL THEN
    RETURN;
  END IF;

  my_code := public.ensure_referral_code(caller);
  IF my_code IS NULL THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT
    my_code,
    count(u.id)::INTEGER,
    count(u.id) FILTER (WHERE u.referral_reward_status = 'pending')::INTEGER,
    count(u.id) FILTER (WHERE u.referral_reward_status = 'granted')::INTEGER,
    count(u.id) FILTER (WHERE u.referral_reward_status = 'voided')::INTEGER,
    min(u.referral_reward_due_at) FILTER (WHERE u.referral_reward_status = 'pending')
  FROM public.users u
  WHERE u.referred_by_code = my_code
    AND u.id <> caller;
END;
$$;

COMMENT ON FUNCTION public.my_referral_summary() IS
  'The caller''s referral code and invite counts. Security definer over auth.uid(), so a client can read its own row without a service-role call.';

REVOKE ALL ON FUNCTION public.my_referral_summary() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.my_referral_summary() TO authenticated, service_role;
