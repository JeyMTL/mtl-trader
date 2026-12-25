-- A row-level save is an upsert, and PostgREST's upsert updates every column in
-- the payload — the conflict key included (`ON CONFLICT (user_id) DO UPDATE SET
-- user_id = EXCLUDED.user_id, ...`). The 20261211 migration revoked table-level
-- writes and granted UPDATE on every editable column but not on `user_id`. With
-- column-level grants in place every client upsert was refused with 42501
-- "permission denied for table playbooks":
--
--   - the Rules tab on Android (`rules_screen.dart`),
--   - the Playbook page on web (`playbook/page.tsx`),
--   - the backtest acceptance criteria (`backtest-custom.tsx`).
--
-- A plain INSERT and a plain UPDATE without `user_id` both succeed; only the
-- upsert form failed. Reproduced 2026-12-25 against the live API as an
-- authenticated user: `POST /rest/v1/playbooks?on_conflict=user_id` with the
-- app's payload answered 403 / 42501 "permission denied for table playbooks".
--
-- `user_id` is not a lock column: the UPDATE policy's WITH CHECK still pins it
-- to auth.uid(), so a row cannot be moved to another account, and the three
-- daily-stop columns (`daily_loss_limit`, `max_trades_per_day`, `lock_mode`)
-- stay ungranted and server-only through `POST /api/rules`.
GRANT UPDATE (user_id) ON TABLE public.playbooks TO authenticated;

-- Same sweep: 20261215's column grant on `users` listed every profile column
-- from 20261206, including `timezone`, which 20261211 had taken away because the
-- zone decides when the trading day ends. Nothing on a client writes it
-- directly (web Settings and the phone both call `POST /api/rules`), so taking
-- it back restores the rule without breaking a save.
REVOKE UPDATE (timezone) ON TABLE public.users FROM authenticated;
