-- ════════════════════════════════════════════════════════════════════
-- Echo Phase 5 / Stage 0: public.channels baseline
--
-- The original `public.channels` table was created outside this repository,
-- so it was missing from the migration history. This migration records the
-- introspected DDL (2026-12-07, project aoxzpqwiwuzypydexfrn) and then adds
-- the Phase 5 columns additively.
--
-- Introspected baseline:
--   columns: id, owner_id, name, username, avatar_url, subscribers_count,
--            created_at
--   indexes: channels_pkey, channels_username_key, idx_channels_owner_id
--   RLS:     enabled
--   policies:
--     - "Allow public read channels" (SELECT, public, USING true)
--     - "Allow authenticated insert channels" (INSERT, authenticated)
--     - "Allow users update own channels" (UPDATE, authenticated)
--     - "Allow users delete own channels" (DELETE, authenticated)
--   owner_id -> public.profiles(id) ON DELETE CASCADE
--
-- Existing policies are created only if absent; nothing is dropped blindly.
-- `messages` and the E2E pipeline are not touched.
-- ════════════════════════════════════════════════════════════════════

-- 1. Baseline table. Existing production table is left untouched.
CREATE TABLE IF NOT EXISTS public.channels (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id            UUID REFERENCES public.profiles(id) ON DELETE CASCADE,
  name                TEXT NOT NULL,
  username            TEXT NOT NULL,
  avatar_url          TEXT,
  subscribers_count   INTEGER NOT NULL DEFAULT 0,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT channels_username_key UNIQUE (username)
);

CREATE INDEX IF NOT EXISTS idx_channels_owner_id
  ON public.channels (owner_id);

ALTER TABLE public.channels ENABLE ROW LEVEL SECURITY;

-- Baseline RLS policies (idempotent, names match production).
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'channels'
      AND policyname = 'Allow public read channels'
  ) THEN
    EXECUTE 'CREATE POLICY "Allow public read channels" ON public.channels FOR SELECT TO public USING (true)';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'channels'
      AND policyname = 'Allow authenticated insert channels'
  ) THEN
    EXECUTE 'CREATE POLICY "Allow authenticated insert channels" ON public.channels FOR INSERT TO authenticated WITH CHECK ((SELECT auth.uid()) = owner_id)';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'channels'
      AND policyname = 'Allow users update own channels'
  ) THEN
    EXECUTE 'CREATE POLICY "Allow users update own channels" ON public.channels FOR UPDATE TO authenticated USING ((SELECT auth.uid()) = owner_id)';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'channels'
      AND policyname = 'Allow users delete own channels'
  ) THEN
    EXECUTE 'CREATE POLICY "Allow users delete own channels" ON public.channels FOR DELETE TO authenticated USING ((SELECT auth.uid()) = owner_id)';
  END IF;
END $$;

-- Public metadata reads stay available; writes are closed in stage 1.
GRANT SELECT ON public.channels TO anon, authenticated;
GRANT ALL ON public.channels TO service_role;

-- 2. Additive Phase 5 columns. IF NOT EXISTS keeps this safe on the live DB.
ALTER TABLE public.channels
  ADD COLUMN IF NOT EXISTS description   TEXT,
  ADD COLUMN IF NOT EXISTS avatar_path   TEXT,
  ADD COLUMN IF NOT EXISTS avatar_mime   TEXT,
  ADD COLUMN IF NOT EXISTS is_public     BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS allow_in_feed BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS last_post_seq BIGINT  NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS posts_count   BIGINT  NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS updated_at    TIMESTAMPTZ NOT NULL DEFAULT now();

-- Case-insensitive username lookup. The legacy unique constraint on
-- `username` remains for compatibility; this index closes the
-- `@Foo` / `@foo` duplicate hole.
CREATE UNIQUE INDEX IF NOT EXISTS channels_username_lower_key
  ON public.channels (lower(username));

COMMENT ON TABLE public.channels IS
  'Public broadcast channels (Phase 5). E2E messages never live here.';
COMMENT ON COLUMN public.channels.last_post_seq IS
  'Monotonic sequence of the latest channel post; unread = last_post_seq - last_read_seq.';
COMMENT ON COLUMN public.channels.allow_in_feed IS
  'Denormalized into channel_posts.in_feed at publish time.';
