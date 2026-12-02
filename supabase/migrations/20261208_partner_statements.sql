-- ============================================================
-- Partner statements: one row per sponsor per month
--
-- The monthly statement email is a cron job, so the two things that can go wrong
-- are sending it twice and sending it never. This table answers both:
--
--   * UNIQUE (affiliate_code, period) means a replayed or overlapping run cannot
--     send the same month twice.
--   * The row is claimed *before* the send, so a run that dies mid-way leaves a
--     `sending` row rather than silently doing the work again. A claim older than
--     two hours is treated as dead and may be retried.
--
-- The month's numbers are copied onto the row as a snapshot. When a sponsor asks
-- "what did you send me?", support can answer from the record instead of
-- recomputing a month that has since moved.
--
-- Idempotent: CREATE TABLE IF NOT EXISTS / CREATE OR REPLACE.
-- ============================================================

CREATE TABLE IF NOT EXISTS public.partner_statements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  affiliate_code TEXT NOT NULL REFERENCES public.affiliates(code) ON DELETE CASCADE,
  -- `YYYY-MM`, the month being reported (the one that just ended).
  period TEXT NOT NULL,
  recipient TEXT,
  status TEXT NOT NULL DEFAULT 'sending'
    CHECK (status IN ('sending', 'sent', 'failed')),
  month_clicks INTEGER,
  month_signups INTEGER,
  unpaid NUMERIC,
  error TEXT,
  sent_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT partner_statements_period_shape CHECK (period ~ '^[0-9]{4}-[0-9]{2}$'),
  UNIQUE (affiliate_code, period)
);

CREATE INDEX IF NOT EXISTS idx_partner_statements_code
  ON public.partner_statements (affiliate_code, period DESC);

ALTER TABLE public.partner_statements ENABLE ROW LEVEL SECURITY;
-- No policies: written and read only by the cron route through the service role.
REVOKE ALL ON public.partner_statements FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.partner_statements TO service_role;

-- ------------------------------------------------------------
-- Claim a month before sending it
-- ------------------------------------------------------------
-- Returns 'claimed' when this run may send, 'already_sent' when the month is
-- done or another run is holding it. A `failed` row, or a `sending` row old
-- enough to be a crash rather than a send in progress, is reclaimed so a failed
-- mail is retried on the next run instead of being lost.
CREATE OR REPLACE FUNCTION public.claim_partner_statement(p_code TEXT, p_period TEXT)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  statement_id UUID;
  normalized_code TEXT := lower(btrim(p_code));
BEGIN
  UPDATE public.partner_statements
  SET status = 'sending',
      error = NULL,
      updated_at = now()
  WHERE affiliate_code = normalized_code
    AND period = p_period
    AND (
      status = 'failed'
      OR (status = 'sending' AND updated_at < now() - INTERVAL '2 hours')
    )
  RETURNING id INTO statement_id;

  IF statement_id IS NOT NULL THEN
    RETURN 'claimed';
  END IF;

  INSERT INTO public.partner_statements (affiliate_code, period, status)
  VALUES (normalized_code, p_period, 'sending')
  ON CONFLICT (affiliate_code, period) DO NOTHING
  RETURNING id INTO statement_id;

  IF statement_id IS NULL THEN
    RETURN 'already_sent';
  END IF;

  RETURN 'claimed';
END;
$$;

REVOKE ALL ON FUNCTION public.claim_partner_statement(TEXT, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_partner_statement(TEXT, TEXT) TO service_role;

-- ------------------------------------------------------------
-- Record the outcome
-- ------------------------------------------------------------
-- `sent_at` is only written on success, so a failed attempt keeps an honest
-- timestamp of when (if ever) that month actually reached the sponsor.
CREATE OR REPLACE FUNCTION public.finish_partner_statement(
  p_code TEXT,
  p_period TEXT,
  p_status TEXT,
  p_recipient TEXT DEFAULT NULL,
  p_month_clicks INTEGER DEFAULT NULL,
  p_month_signups INTEGER DEFAULT NULL,
  p_unpaid NUMERIC DEFAULT NULL,
  p_error TEXT DEFAULT NULL
)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_status IS NULL OR p_status NOT IN ('sent', 'failed') THEN
    RETURN 'invalid_status';
  END IF;

  UPDATE public.partner_statements
  SET status = p_status,
      recipient = COALESCE(p_recipient, recipient),
      month_clicks = COALESCE(p_month_clicks, month_clicks),
      month_signups = COALESCE(p_month_signups, month_signups),
      unpaid = COALESCE(p_unpaid, unpaid),
      error = p_error,
      sent_at = CASE WHEN p_status = 'sent' THEN now() ELSE sent_at END,
      updated_at = now()
  WHERE affiliate_code = lower(btrim(p_code))
    AND period = p_period;

  RETURN p_status;
END;
$$;

REVOKE ALL ON FUNCTION public.finish_partner_statement(TEXT, TEXT, TEXT, TEXT, INTEGER, INTEGER, NUMERIC, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.finish_partner_statement(TEXT, TEXT, TEXT, TEXT, INTEGER, INTEGER, NUMERIC, TEXT)
  TO service_role;
