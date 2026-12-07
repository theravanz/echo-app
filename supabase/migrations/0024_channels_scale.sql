-- ════════════════════════════════════════════════════════════════════
-- Echo Phase 5 / Stage 1: channel posts, subscriptions, outbox, unread
--
-- Design constraints (see RoadmapFix.md, Phase 5):
--   * `messages` and the E2E pipeline are untouched.
--   * Publication is fan-out on read: it never scans subscribers.
--   * History is strict keyset pagination; OFFSET is not used.
--   * Unread is the difference between two cursor columns.
--   * Writes go through service_role / SECURITY DEFINER RPC only.
-- ════════════════════════════════════════════════════════════════════

-- ── 1. Posts ────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.channel_posts (
  channel_id      UUID   NOT NULL REFERENCES public.channels(id) ON DELETE CASCADE,
  seq_id          BIGINT NOT NULL CHECK (seq_id > 0),
  id              UUID   NOT NULL DEFAULT gen_random_uuid(),
  author_id       UUID   REFERENCES auth.users(id) ON DELETE SET NULL,
  content         TEXT   NOT NULL DEFAULT '',
  content_format  TEXT   NOT NULL DEFAULT 'plain'
                    CHECK (content_format IN ('plain', 'markdown')),
  media           JSONB,           -- [{bucket,path,mime,width,height,duration}]
  link_preview    JSONB,
  in_feed         BOOLEAN NOT NULL DEFAULT false,
  is_edited       BOOLEAN NOT NULL DEFAULT false,
  edited_at       TIMESTAMPTZ,
  deleted_at      TIMESTAMPTZ,
  views_count     BIGINT NOT NULL DEFAULT 0,
  forwards_count  BIGINT NOT NULL DEFAULT 0,
  reactions_count BIGINT NOT NULL DEFAULT 0,
  comments_count  BIGINT NOT NULL DEFAULT 0,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (channel_id, seq_id),
  CONSTRAINT channel_posts_id_key UNIQUE (id)
);

-- History: the only index needed for keyset pagination.
CREATE INDEX IF NOT EXISTS channel_posts_history_idx
  ON public.channel_posts (channel_id, seq_id DESC)
  WHERE deleted_at IS NULL;

-- Feed: in_feed is denormalized so the partial index never references channels.
CREATE INDEX IF NOT EXISTS channel_posts_feed_idx
  ON public.channel_posts (created_at DESC, id)
  WHERE in_feed AND deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS channel_posts_author_idx
  ON public.channel_posts (author_id, created_at DESC);

-- ── 2. Subscriptions: hash-partitioned by user_id ───────────────────
CREATE TABLE IF NOT EXISTS public.channel_subscriptions (
  user_id       UUID   NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  channel_id    UUID   NOT NULL REFERENCES public.channels(id) ON DELETE CASCADE,
  last_read_seq BIGINT NOT NULL DEFAULT 0,
  muted         BOOLEAN NOT NULL DEFAULT false,
  subscribed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, channel_id)
) PARTITION BY HASH (user_id);

DO $$
DECLARE
  i INTEGER;
BEGIN
  FOR i IN 0..15 LOOP
    EXECUTE format(
      'CREATE TABLE IF NOT EXISTS public.channel_subscriptions_p%s
         PARTITION OF public.channel_subscriptions
         FOR VALUES WITH (MODULUS 16, REMAINDER %s)',
      i, i
    );
    -- Partitions are reachable through the parent only. Direct access is
    -- closed even if Supabase default privileges granted ALL on new tables.
    EXECUTE format(
      'REVOKE ALL ON public.channel_subscriptions_p%s FROM anon, authenticated',
      i
    );
  END LOOP;
END $$;

-- Admin/analytics lookup. Publication never touches this index.
CREATE INDEX IF NOT EXISTS channel_subscriptions_channel_idx
  ON public.channel_subscriptions (channel_id);

-- ── 3. Channel admins ───────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.channel_admins (
  channel_id UUID NOT NULL REFERENCES public.channels(id) ON DELETE CASCADE,
  user_id    UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  role       TEXT NOT NULL DEFAULT 'editor'
               CHECK (role IN ('owner', 'admin', 'editor')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (channel_id, user_id)
);

-- ── 4. Transactional outbox for realtime hints ──────────────────────
CREATE TABLE IF NOT EXISTS public.channel_outbox (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  channel_id   UUID   NOT NULL,
  seq_id       BIGINT NOT NULL,
  payload      JSONB  NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  published_at TIMESTAMPTZ,
  attempts     INTEGER NOT NULL DEFAULT 0,
  last_error   TEXT
);

CREATE INDEX IF NOT EXISTS channel_outbox_pending_idx
  ON public.channel_outbox (id)
  WHERE published_at IS NULL;

-- ── 5. Interaction log for recommendations ──────────────────────────
CREATE TABLE IF NOT EXISTS public.channel_post_events (
  id         BIGINT GENERATED ALWAYS AS IDENTITY,
  post_id    UUID   NOT NULL,
  channel_id UUID   NOT NULL,
  seq_id     BIGINT NOT NULL,
  user_id    UUID,
  event_type TEXT   NOT NULL
               CHECK (event_type IN ('view', 'reaction', 'forward', 'share', 'click')),
  metadata   JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (id, created_at)
) PARTITION BY RANGE (created_at);

-- Twelve monthly partitions starting with the current month, plus a
-- safety-net default. A later cron/pg_partman job replaces this bootstrap.
DO $$
DECLARE
  v_start DATE := DATE '2026-12-01';
  v_end   DATE;
  v_name  TEXT;
  i       INTEGER;
BEGIN
  FOR i IN 0..11 LOOP
    v_end  := (v_start + INTERVAL '1 month')::DATE;
    v_name := 'channel_post_events_' || to_char(v_start, 'YYYY_MM');

    EXECUTE format(
      'CREATE TABLE IF NOT EXISTS public.%I
         PARTITION OF public.channel_post_events
         FOR VALUES FROM (%L) TO (%L)',
      v_name, v_start, v_end
    );
    EXECUTE format('REVOKE ALL ON public.%I FROM anon, authenticated', v_name);

    v_start := v_end;
  END LOOP;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = 'channel_post_events_default'
  ) THEN
    EXECUTE 'CREATE TABLE public.channel_post_events_default
               PARTITION OF public.channel_post_events DEFAULT';
    EXECUTE 'REVOKE ALL ON public.channel_post_events_default FROM anon, authenticated';
  END IF;
END $$;

-- ── 6. Atomic publication ───────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.channel_publish(
  p_channel UUID,
  p_actor   UUID,
  p_content TEXT,
  p_media   JSONB DEFAULT NULL,
  p_format  TEXT  DEFAULT 'plain'
) RETURNS public.channel_posts
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_seq  BIGINT;
  v_feed BOOLEAN;
  v_post public.channel_posts;
BEGIN
  IF p_actor IS NULL THEN
    RAISE EXCEPTION 'unauthenticated';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.channel_admins
    WHERE channel_id = p_channel AND user_id = p_actor
  ) THEN
    RAISE EXCEPTION 'not_channel_admin';
  END IF;

  -- Single hot-row update: sequence, posts_count and updated_at.
  -- Deliberately no subscriber fan-out: publication never reads subscriptions.
  UPDATE public.channels
     SET last_post_seq = last_post_seq + 1,
         posts_count   = posts_count + 1,
         updated_at    = now()
   WHERE id = p_channel AND is_public
   RETURNING last_post_seq, allow_in_feed INTO v_seq, v_feed;

  IF v_seq IS NULL THEN
    RAISE EXCEPTION 'channel_not_found';
  END IF;

  INSERT INTO public.channel_posts (
    channel_id, seq_id, author_id, content, content_format, media, in_feed
  ) VALUES (
    p_channel, v_seq, p_actor, p_content, p_format, p_media, v_feed
  ) RETURNING * INTO v_post;

  -- Hint, not the post itself: clients fetch content over HTTP.
  INSERT INTO public.channel_outbox (channel_id, seq_id, payload)
  VALUES (
    p_channel,
    v_seq,
    jsonb_build_object('channel_id', p_channel, 'seq_id', v_seq)
  );

  RETURN v_post;
END;
$$;

REVOKE ALL ON FUNCTION public.channel_publish(UUID, UUID, TEXT, JSONB, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.channel_publish(UUID, UUID, TEXT, JSONB, TEXT)
  TO service_role;

-- ── 7. Monotonic read cursor ────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.channel_mark_read(
  p_channel UUID,
  p_user    UUID,
  p_seq     BIGINT
) RETURNS BIGINT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_last BIGINT;
BEGIN
  UPDATE public.channel_subscriptions
     SET last_read_seq = greatest(last_read_seq, p_seq)
   WHERE channel_id = p_channel AND user_id = p_user
   RETURNING last_read_seq INTO v_last;

  RETURN v_last;
END;
$$;

REVOKE ALL ON FUNCTION public.channel_mark_read(UUID, UUID, BIGINT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.channel_mark_read(UUID, UUID, BIGINT)
  TO service_role;

-- ── 8. Keyset history / gap-fill / unread primitives ────────────────
CREATE OR REPLACE FUNCTION public.channel_posts_before(
  p_channel    UUID,
  p_before_seq BIGINT,
  p_limit      INTEGER DEFAULT 50
) RETURNS SETOF public.channel_posts
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  SELECT *
  FROM public.channel_posts
  WHERE channel_id = p_channel
    AND seq_id < p_before_seq
    AND deleted_at IS NULL
  ORDER BY seq_id DESC
  LIMIT greatest(1, least(coalesce(p_limit, 50), 100));
$$;

CREATE OR REPLACE FUNCTION public.channel_posts_after(
  p_channel   UUID,
  p_after_seq BIGINT,
  p_limit     INTEGER DEFAULT 50
) RETURNS SETOF public.channel_posts
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  SELECT *
  FROM public.channel_posts
  WHERE channel_id = p_channel
    AND seq_id > p_after_seq
    AND deleted_at IS NULL
  ORDER BY seq_id ASC
  LIMIT greatest(1, least(coalesce(p_limit, 50), 100));
$$;

CREATE OR REPLACE FUNCTION public.channel_unread(
  p_channel UUID,
  p_user    UUID
) RETURNS BIGINT
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  SELECT greatest(c.last_post_seq - s.last_read_seq, 0)
  FROM public.channel_subscriptions s
  JOIN public.channels c ON c.id = s.channel_id
  WHERE s.user_id = p_user
    AND s.channel_id = p_channel;
$$;

REVOKE ALL ON FUNCTION public.channel_posts_before(UUID, BIGINT, INTEGER)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.channel_posts_after(UUID, BIGINT, INTEGER)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.channel_unread(UUID, UUID)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.channel_posts_before(UUID, BIGINT, INTEGER) TO service_role;
GRANT EXECUTE ON FUNCTION public.channel_posts_after(UUID, BIGINT, INTEGER) TO service_role;
GRANT EXECUTE ON FUNCTION public.channel_unread(UUID, UUID) TO service_role;

-- ── 9. RLS ──────────────────────────────────────────────────────────
ALTER TABLE public.channel_posts         ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.channel_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.channel_admins        ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.channel_outbox        ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.channel_post_events   ENABLE ROW LEVEL SECURITY;

-- Narrow the existing public SELECT policy to public channels only.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'channels'
      AND policyname = 'Allow public read channels'
  ) THEN
    EXECUTE 'ALTER POLICY "Allow public read channels" ON public.channels USING (is_public)';
  ELSIF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'channels'
      AND policyname = 'channels_public_read'
  ) THEN
    EXECUTE 'CREATE POLICY channels_public_read ON public.channels FOR SELECT TO public USING (is_public)';
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'channel_posts'
      AND policyname = 'channel_posts_public_read'
  ) THEN
    EXECUTE 'CREATE POLICY channel_posts_public_read ON public.channel_posts
               FOR SELECT USING (
                 deleted_at IS NULL
                 AND EXISTS (
                   SELECT 1 FROM public.channels c
                   WHERE c.id = channel_posts.channel_id AND c.is_public
                 )
               )';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'channel_subscriptions'
      AND policyname = 'channel_subscriptions_self_read'
  ) THEN
    EXECUTE 'CREATE POLICY channel_subscriptions_self_read ON public.channel_subscriptions
               FOR SELECT USING (user_id = (SELECT auth.uid()))';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'channel_admins'
      AND policyname = 'channel_admins_self_read'
  ) THEN
    EXECUTE 'CREATE POLICY channel_admins_self_read ON public.channel_admins
               FOR SELECT USING (user_id = (SELECT auth.uid()))';
  END IF;
END $$;

-- ── 10. Privileges: reads only for clients, writes for the service ──
-- `REVOKE ALL` also removes TRUNCATE/REFERENCES/TRIGGER inherited from the
-- project's default privileges; RLS does not protect TRUNCATE.
REVOKE ALL ON public.channels              FROM anon, authenticated;
REVOKE ALL ON public.channel_posts         FROM anon, authenticated;
REVOKE ALL ON public.channel_subscriptions FROM anon, authenticated;
REVOKE ALL ON public.channel_admins        FROM anon, authenticated;
REVOKE ALL ON public.channel_outbox        FROM anon, authenticated;
REVOKE ALL ON public.channel_post_events   FROM anon, authenticated;

GRANT SELECT ON public.channels              TO anon, authenticated;
GRANT SELECT ON public.channel_posts         TO anon, authenticated;
GRANT SELECT ON public.channel_subscriptions TO authenticated;
GRANT SELECT ON public.channel_admins        TO authenticated;

GRANT ALL ON public.channels              TO service_role;
GRANT ALL ON public.channel_posts         TO service_role;
GRANT ALL ON public.channel_subscriptions TO service_role;
GRANT ALL ON public.channel_admins        TO service_role;
GRANT ALL ON public.channel_outbox        TO service_role;
GRANT ALL ON public.channel_post_events   TO service_role;

-- Identity sequences inherit the project default grants too. Clients have no
-- reason to call nextval() on internal counters.
REVOKE ALL ON SEQUENCE public.channel_outbox_id_seq
  FROM anon, authenticated;
REVOKE ALL ON SEQUENCE public.channel_post_events_id_seq
  FROM anon, authenticated;

-- ── 11. Backfill: existing channel owner becomes owner-admin ────────
INSERT INTO public.channel_admins (channel_id, user_id, role)
SELECT c.id, c.owner_id, 'owner'
FROM public.channels c
JOIN auth.users u ON u.id = c.owner_id
WHERE c.owner_id IS NOT NULL
ON CONFLICT (channel_id, user_id) DO NOTHING;

COMMENT ON TABLE public.channel_posts IS
  'Public channel posts. No nonce, no E2E fields; messages table is untouched.';
COMMENT ON FUNCTION public.channel_publish(UUID, UUID, TEXT, JSONB, TEXT) IS
  'Atomic channel post: seq + post + outbox hint. service_role only.';
COMMENT ON FUNCTION public.channel_mark_read(UUID, UUID, BIGINT) IS
  'Monotonic last_read_seq update. service_role only.';
