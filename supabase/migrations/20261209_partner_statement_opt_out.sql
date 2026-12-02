-- ============================================================
-- Statement opt-out
--
-- A sponsor can stop the monthly email without pausing their partnership. The
-- two are deliberately separate: `status = 'paused'` stops new commission and is
-- an operator decision, while `statements_opt_out` is the sponsor's own mailbox
-- preference and changes nothing about what they earn.
--
-- The column is written through an RPC rather than a column grant: `authenticated`
-- has an update whitelist on `affiliates` (see 20261206_affiliate_referrals.sql),
-- and adding a preference to it would also let a sponsor edit their rate. The
-- function touches exactly one row — the one owned by `auth.uid()`.
--
-- Idempotent: ADD COLUMN IF NOT EXISTS / CREATE OR REPLACE.
-- ============================================================

ALTER TABLE public.affiliates
  ADD COLUMN IF NOT EXISTS statements_opt_out BOOLEAN NOT NULL DEFAULT false;

COMMENT ON COLUMN public.affiliates.statements_opt_out IS
  'When true, the monthly statement email is not sent. Does not affect commission or attribution.';

CREATE OR REPLACE FUNCTION public.set_my_statement_preference(p_opt_out BOOLEAN)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  saved_code TEXT;
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN 'not_signed_in';
  END IF;

  UPDATE public.affiliates
  SET statements_opt_out = COALESCE(p_opt_out, false),
      updated_at = now()
  WHERE user_id = auth.uid()
  RETURNING code INTO saved_code;

  -- A login that is not linked to a sponsor row has no preference to save. The
  -- partner page shows that state already; this keeps the RPC from claiming
  -- success for something it did not do.
  IF saved_code IS NULL THEN
    RETURN 'not_linked';
  END IF;

  RETURN 'saved';
END;
$$;

COMMENT ON FUNCTION public.set_my_statement_preference(BOOLEAN) IS
  'Sets the monthly statement opt-out for the sponsor row owned by the signed-in account. Returns saved, not_signed_in or not_linked.';

REVOKE ALL ON FUNCTION public.set_my_statement_preference(BOOLEAN)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_my_statement_preference(BOOLEAN)
  TO authenticated, service_role;
