-- A readable history of what the hosted sync host did to a connection.
--
-- `broker_connections.status` is a single value: by the time support reads a
-- complaint, `disconnected` says what the row is now and nothing about how it
-- got there. The supervisor's own log lives on the fleet host, where support
-- has no access, so the two events support is actually asked about — the
-- customer disconnected, and the slot that account held was released — are
-- recorded next to the account they belong to.
--
-- Written only by the service role from /api/sync/events, which the supervisor
-- calls with its own token. RLS is on with a single select-own policy, so the
-- customer sees the history of their own connection and nobody else's.

CREATE TABLE IF NOT EXISTS public.sync_events (
  id BIGSERIAL PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),

  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,

  -- Dotted, stable names (`sync.disconnected`, `sync.forfeited`) rather than
  -- prose, so support can filter and a rename in one place does not invent a
  -- second kind of event.
  kind TEXT NOT NULL,
  -- Slot number, fleet size, how the account ended. Bounded so a broken caller
  -- cannot use this table as storage.
  detail JSONB NOT NULL DEFAULT '{}'::jsonb,

  CONSTRAINT sync_events_kind_shape CHECK (kind ~ '^[a-z][a-z0-9_.]{2,63}$'),
  CONSTRAINT sync_events_detail_small CHECK (pg_column_size(detail) <= 1024)
);

-- "What happened to this customer's connection" and "what did the fleet do in
-- the last hour" are the two questions this table exists to answer.
CREATE INDEX IF NOT EXISTS sync_events_user_created_idx
  ON public.sync_events (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS sync_events_created_idx
  ON public.sync_events (created_at DESC);

ALTER TABLE public.sync_events ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "sync_events_select_own" ON public.sync_events;
CREATE POLICY "sync_events_select_own" ON public.sync_events
  FOR SELECT USING (auth.uid() = user_id);

-- No insert/update/delete policy: every write arrives through the API with the
-- service role, so a signed-in client cannot manufacture a history.
REVOKE ALL ON public.sync_events FROM anon, authenticated;
GRANT SELECT (id, user_id, kind, detail, created_at)
  ON public.sync_events TO authenticated;
GRANT INSERT ON public.sync_events TO service_role;
GRANT USAGE, SELECT ON SEQUENCE public.sync_events_id_seq TO service_role;

COMMENT ON TABLE public.sync_events IS
  'Connection lifecycle events written by the sync host, readable by the customer they belong to.';
