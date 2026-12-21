-- ════════════════════════════════════════════════════════════════════
-- Echo: strict unique post views
--
-- One authenticated user counts at most one view per post, forever. The
-- table is the source of truth: echo-channel-service inserts pending views
-- with `ON CONFLICT (post_id, user_id) DO NOTHING RETURNING post_id` and
-- bumps `channel_posts.views_count` only by the number of inserted rows.
--
-- HASH partitioning by `post_id` (not RANGE by time) keeps the primary key
-- meaningful across the whole lifetime of a post. service_role only.
-- ════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.channel_post_views (
  post_id    UUID NOT NULL REFERENCES public.channel_posts(id) ON DELETE CASCADE,
  user_id    UUID NOT NULL REFERENCES auth.users(id)          ON DELETE CASCADE,
  channel_id UUID NOT NULL,
  viewed_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (post_id, user_id)          -- partition key is part of the PK
) PARTITION BY HASH (post_id);

DO $$
DECLARE
  i INTEGER;
BEGIN
  FOR i IN 0..15 LOOP
    EXECUTE format(
      'CREATE TABLE IF NOT EXISTS public.channel_post_views_p%s
         PARTITION OF public.channel_post_views
         FOR VALUES WITH (MODULUS 16, REMAINDER %s)',
      i, i
    );
    -- Partitions are reachable through the parent only. Direct access is
    -- closed even if Supabase default privileges granted ALL on new tables.
    EXECUTE format(
      'REVOKE ALL ON public.channel_post_views_p%s FROM anon, authenticated',
      i
    );
  END LOOP;
END $$;

-- "What the user has watched" (history, analytics).
CREATE INDEX IF NOT EXISTS channel_post_views_user_idx
  ON public.channel_post_views (user_id, viewed_at DESC);

-- Channel views over a period.
CREATE INDEX IF NOT EXISTS channel_post_views_channel_idx
  ON public.channel_post_views (channel_id, viewed_at DESC);

ALTER TABLE public.channel_post_views ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.channel_post_views FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.channel_post_views TO service_role;

COMMENT ON TABLE public.channel_post_views IS
  'Echo unique post views: PK (post_id, user_id) + HASH(post_id) x16. One authenticated user counts at most one view per post forever. service_role only.';
