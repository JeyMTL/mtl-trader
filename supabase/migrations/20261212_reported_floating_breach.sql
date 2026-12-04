-- The day can be over before a trade is closed.
--
-- The daily stop is computed from closed trades, which is right for the number it
-- reports — but it means a position running past the loss budget is invisible
-- until the trader closes it, and by then the loss is real. Only the terminal can
-- see floating profit, so the terminal reports it: the EA and the supervisor
-- measure `realized + floating` on each lock poll, and when the combined number
-- reaches the budget they enforce locally and POST the breach here.
--
-- This is a record of something observed, not a second opinion about the lock.
-- The lock is still computed from the rule, the trades and this row on every
-- request; nothing here says "locked", only "this instant was reported", and a
-- written override after it lifts the day exactly as it does for a realized stop.
--
-- Additive and nullable: a project without this migration computes the day from
-- closed trades alone, which is the behaviour before it.

ALTER TABLE public.trading_days
  ADD COLUMN IF NOT EXISTS reported_breach_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS reported_breach_pnl NUMERIC;

COMMENT ON COLUMN public.trading_days.reported_breach_at IS
  'When a terminal measured realized + floating at the loss budget. Written only by POST /api/ea/lock.';
COMMENT ON COLUMN public.trading_days.reported_breach_pnl IS
  'The combined number the terminal reported, so the breach can be explained later.';
