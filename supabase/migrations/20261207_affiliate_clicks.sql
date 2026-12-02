-- ============================================================
-- Sponsor clicks, and the partner dashboard behind them
--
-- Two additions to 20261206_affiliate_referrals.sql:
--
--   1. `affiliate_clicks` — one counter per sponsor per day. A row per click
--      would be the honest ledger, but a share link is opened far more often
--      than it converts and nobody ever reads an individual click. A daily
--      rollup answers the only question asked of it ("does this sponsor's
--      audience actually arrive?") in one small table.
--
--   2. An index on `affiliates.user_id`, because the partner dashboard resolves
--      the signed-in account to its sponsor row on every page load.
--
-- The counters are written from the `/r/CODE` redirect (`src/app/r/[code]/route.ts`).
-- Incrementing in SQL keeps two simultaneous clicks from one sponsor from
-- overwriting each other, which a read-modify-write from the route would do.
--
-- Idempotent: CREATE TABLE IF NOT EXISTS / CREATE OR REPLACE / CREATE INDEX IF
-- NOT EXISTS.
-- ============================================================

CREATE TABLE IF NOT EXISTS public.affiliate_clicks (
  affiliate_code TEXT NOT NULL REFERENCES public.affiliates(code) ON DELETE CASCADE,
  -- Server date, not the visitor's: the dashboard's "last 30 days" is read
  -- against the same clock that wrote the rows.
  day DATE NOT NULL DEFAULT current_date,
  clicks INTEGER NOT NULL DEFAULT 0 CHECK (clicks >= 0),
  last_click_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (affiliate_code, day)
);

CREATE INDEX IF NOT EXISTS idx_affiliate_clicks_day
  ON public.affiliate_clicks (affiliate_code, day DESC);

ALTER TABLE public.affiliate_clicks ENABLE ROW LEVEL SECURITY;
-- No policies: the redirect writes with the service role, and a sponsor reads
-- their own totals through `/api/partner/summary`. A client that could write
-- here could inflate its own funnel.
REVOKE ALL ON public.affiliate_clicks FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.affiliate_clicks TO service_role;

CREATE INDEX IF NOT EXISTS idx_affiliates_user
  ON public.affiliates (user_id);

-- ------------------------------------------------------------
-- Count one visit to a share link
-- ------------------------------------------------------------
-- Returns 'recorded' only for a code that exists, so the redirect route can log
-- a typo'd link instead of silently counting nothing. A paused sponsor still
-- counts: the click happened, and the number explains why nothing followed it.
CREATE OR REPLACE FUNCTION public.record_affiliate_click(p_code TEXT)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  known_code TEXT;
BEGIN
  SELECT a.code INTO known_code
  FROM public.affiliates a
  WHERE a.code = lower(btrim(p_code));

  IF NOT FOUND THEN
    RETURN 'unknown_affiliate';
  END IF;

  INSERT INTO public.affiliate_clicks (affiliate_code, day, clicks)
  VALUES (known_code, current_date, 1)
  ON CONFLICT (affiliate_code, day)
  DO UPDATE SET
    -- The existing row is the unqualified table name here, not the parameter or
    -- the new value: two concurrent clicks both add one instead of one winning.
    clicks = affiliate_clicks.clicks + 1,
    last_click_at = now();

  RETURN 'recorded';
END;
$$;

COMMENT ON FUNCTION public.record_affiliate_click(TEXT) IS
  'Increments the daily click counter for a sponsor code. Called from the /r/CODE redirect; returns unknown_affiliate for a code that does not exist.';

REVOKE ALL ON FUNCTION public.record_affiliate_click(TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_affiliate_click(TEXT) TO service_role;
