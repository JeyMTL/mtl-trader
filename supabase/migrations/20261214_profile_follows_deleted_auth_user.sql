-- ============================================================
-- Deleting an account must delete its profile, wherever it is done
--
-- `public.users` has no foreign key to `auth.users`: the app removes its own
-- rows first (`delete_account_data()`, 20261026), then calls
-- `auth.admin.deleteUser()`. That order is what makes an account deletion from
-- `/api/account/delete` complete — but it is also the only path that cleans up.
--
-- A deletion performed anywhere else — the Supabase dashboard's "Delete user",
-- the admin API from a SQL console, a bulk cleanup — removes `auth.users` and
-- leaves the profile row behind. That row then holds an address that is UNIQUE,
-- so the person cannot sign in again: Google returns a new id, the signup
-- trigger's `ON CONFLICT DO NOTHING` lets Auth succeed, and the profile insert
-- fails on `users_email_key`. `/api/auth/signup` repairs that when it happens
-- (it reclaims an orphaned row), but the row should never have survived the
-- deletion in the first place.
--
-- So: a trigger on `auth.users` does the cleanup, whichever client deletes the
-- row. It cascades to everything else through the `ON DELETE CASCADE` keys that
-- 20261026 installed on every `user_id` column.
--
-- Idempotent: safe to re-run.
-- ============================================================

-- ------------------------------------------------------------
-- 1. The rows already stranded
-- ------------------------------------------------------------
-- Every orphan holds an email nobody can sign up with, so they are removed
-- before the trigger exists, exactly as 20261116 did for the same reason.
-- A profile whose auth user still exists is untouched.
DELETE FROM public.users u
WHERE NOT EXISTS (SELECT 1 FROM auth.users a WHERE a.id = u.id);

-- ------------------------------------------------------------
-- 2. Follow every future deletion of an auth user
-- ------------------------------------------------------------
-- SECURITY DEFINER with a pinned `search_path`: the delete runs as
-- `supabase_auth_admin` during an Auth deletion, which has no privileges on
-- `public.users` (20261019 revokes INSERT/UPDATE/DELETE from clients, and the
-- table has RLS). `public` is pinned so the function cannot be pointed at
-- another schema.
CREATE OR REPLACE FUNCTION public.handle_deleted_auth_user()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  -- Nothing to do when the app already deleted the profile itself (its own
  -- order is data first, identity second), and a missing row must never make
  -- the auth deletion fail.
  DELETE FROM public.users WHERE id = OLD.id;
  RETURN OLD;
END;
$$;

COMMENT ON FUNCTION public.handle_deleted_auth_user() IS
  'Deletes the public.users profile when its auth user is deleted, so a deletion made outside /api/account/delete cannot strand a row that holds the account''s email.';

DROP TRIGGER IF EXISTS on_auth_user_deleted ON auth.users;
CREATE TRIGGER on_auth_user_deleted
  AFTER DELETE ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.handle_deleted_auth_user();

-- Diagnose after applying (SQL editor). Both queries must return no rows.
--
--   -- profiles with no auth user
--   SELECT u.id, u.email FROM public.users u
--   WHERE NOT EXISTS (SELECT 1 FROM auth.users a WHERE a.id = u.id);
--
--   -- auth users with no profile
--   SELECT a.id, a.email FROM auth.users a
--   WHERE a.email IS NOT NULL
--     AND NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = a.id);
