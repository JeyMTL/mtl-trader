-- The daily-stop settings belong to the server.
--
-- `daily_loss_limit`, `max_trades_per_day` and `lock_mode` are the rule the stop
-- is computed from, and `users.timezone` is the clock the day is measured on. A
-- client that can write them can end a stop it is inside: raise the limit, weaken
-- the mode to `off`, or move the zone until the day rolls over. RLS only ever
-- said "your own row", never "which columns".
--
-- These writes now go through `POST /api/rules`, which loads today's trades,
-- answers no while the day is actually stopped, and releases the phone's cover
-- when a change ends the stop. Nothing else needs the columns, because nothing
-- else can see the trades that decide the answer.
--
-- Rollout note: a client build that still sends these columns in its upsert loses
-- the whole save (Postgres refuses the statement, it does not silently drop the
-- column). Ship client and migration together.

-- Row-level policies stay; the column grants are what change.
REVOKE INSERT, UPDATE, DELETE ON TABLE public.playbooks FROM anon, authenticated;

-- Everything a client legitimately edits, minus the three lock columns.
GRANT INSERT (
  user_id,
  rules,
  days,
  sessions,
  reminder_minutes,
  reminders_enabled,
  notes,
  backtest_brief,
  updated_at
) ON TABLE public.playbooks TO authenticated;

GRANT UPDATE (
  rules,
  days,
  sessions,
  reminder_minutes,
  reminders_enabled,
  notes,
  backtest_brief,
  updated_at
) ON TABLE public.playbooks TO authenticated;

-- No DELETE: with INSERT available, deleting the row and inserting a fresh one
-- would write `lock_mode = 'off'` through the defaults. A playbook goes away with
-- the account, by cascade.
DROP POLICY IF EXISTS "playbooks_delete_own" ON public.playbooks;

-- The time zone is one column of a column-level grant that already exists, so it
-- is removed the same way rather than by a trigger.
REVOKE UPDATE (timezone) ON TABLE public.users FROM authenticated;

COMMENT ON COLUMN public.playbooks.lock_mode IS
  'Server-only: written by POST /api/rules, which refuses a looser rule while the day is stopped.';
