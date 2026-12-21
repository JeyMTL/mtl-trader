-- ============================================================
-- First-login setup answers
--
-- Four optional questions shown once after an account is created. The row
-- exists after the user saves or skips, so the sheet is not shown again on
-- any device. A cleared row stays in place with null answers.
--
-- `loss_recovery` is sensitive behaviour data. It stays private to the
-- account: RLS lets a signed-in user read and write only their own row, and
-- the service role is the only other reader (account export/deletion).
-- ============================================================

CREATE TABLE IF NOT EXISTS public.onboarding_answers (
  user_id       UUID PRIMARY KEY REFERENCES public.users (id) ON DELETE CASCADE,
  market        TEXT CHECK (market IN ('forex', 'metals', 'indices', 'crypto', 'other')),
  entry_method  TEXT CHECK (entry_method IN ('manual', 'import', 'sync', 'unsure')),
  focus         TEXT CHECK (focus IN ('discipline', 'consistency', 'review', 'records')),
  loss_recovery TEXT CHECK (loss_recovery IN ('none', 'sometimes', 'often', 'unsure')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.onboarding_answers ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view own onboarding answers" ON public.onboarding_answers;
CREATE POLICY "Users can view own onboarding answers" ON public.onboarding_answers
  FOR SELECT USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can insert own onboarding answers" ON public.onboarding_answers;
CREATE POLICY "Users can insert own onboarding answers" ON public.onboarding_answers
  FOR INSERT WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can update own onboarding answers" ON public.onboarding_answers;
CREATE POLICY "Users can update own onboarding answers" ON public.onboarding_answers
  FOR UPDATE USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can delete own onboarding answers" ON public.onboarding_answers;
CREATE POLICY "Users can delete own onboarding answers" ON public.onboarding_answers
  FOR DELETE USING (auth.uid() = user_id);

GRANT SELECT, INSERT, UPDATE, DELETE ON public.onboarding_answers TO authenticated;
