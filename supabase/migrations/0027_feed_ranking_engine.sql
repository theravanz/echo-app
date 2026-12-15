-- ════════════════════════════════════════════════════════════════════
-- 0027_feed_ranking_engine.sql
-- Echo Feed & Ranking Engine: private ranking features for public channels.
--
-- Additive and idempotent: existing tables, policies and data are kept.
-- `messages` and the E2E pipeline are not touched.
-- New tables and the signal view are available to `service_role` only.
-- ════════════════════════════════════════════════════════════════════

-- ── 1. Post-level private features ──────────────────────────────────
CREATE TABLE IF NOT EXISTS public.channel_post_ranking_stats (
  post_id       UUID PRIMARY KEY
                  REFERENCES public.channel_posts(id) ON DELETE CASCADE,
  hides_count   BIGINT NOT NULL DEFAULT 0,
  dwell_ms_sum  BIGINT NOT NULL DEFAULT 0,
  dwell_count   BIGINT NOT NULL DEFAULT 0,
  shares_count  BIGINT NOT NULL DEFAULT 0,
  clicks_count  BIGINT NOT NULL DEFAULT 0,
  quality_score DOUBLE PRECISION NOT NULL DEFAULT 0,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.channel_post_ranking_stats IS
  'Echo Feed & Ranking Engine: private post-level counters and smoothed quality. service_role only.';

-- ── 2. Channel quality aggregates ───────────────────────────────────
CREATE TABLE IF NOT EXISTS public.channel_ranking_stats (
  channel_id          UUID PRIMARY KEY
                        REFERENCES public.channels(id) ON DELETE CASCADE,
  quality_score       DOUBLE PRECISION NOT NULL DEFAULT 0,
  engagement_rate     DOUBLE PRECISION NOT NULL DEFAULT 0,
  avg_dwell_ms        DOUBLE PRECISION NOT NULL DEFAULT 0,
  views_30d           BIGINT NOT NULL DEFAULT 0,
  positive_weight_30d DOUBLE PRECISION NOT NULL DEFAULT 0,
  hides_30d           BIGINT NOT NULL DEFAULT 0,
  unsubscribes_30d    BIGINT NOT NULL DEFAULT 0,
  cold_start          BOOLEAN NOT NULL DEFAULT true,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.channel_ranking_stats IS
  'Echo Feed & Ranking Engine: 30-day channel quality aggregates. service_role only.';

CREATE INDEX IF NOT EXISTS channel_ranking_stats_quality_idx
  ON public.channel_ranking_stats (quality_score DESC);

-- ── 3. Subscription / unsubscribe / mute journal ────────────────────
CREATE TABLE IF NOT EXISTS public.channel_subscription_events (
  id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id    UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  channel_id UUID NOT NULL REFERENCES public.channels(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL
               CHECK (event_type IN ('subscribe', 'unsubscribe', 'mute', 'unmute')),
  metadata   JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.channel_subscription_events IS
  'Echo Feed & Ranking Engine: channel-level signals without post_id. service_role only.';

CREATE INDEX IF NOT EXISTS channel_subscription_events_channel_idx
  ON public.channel_subscription_events (channel_id, created_at DESC);

CREATE INDEX IF NOT EXISTS channel_subscription_events_user_idx
  ON public.channel_subscription_events (user_id, created_at DESC);

-- ── 4. Channel similarity graph ─────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.channel_similarity (
  channel_id         UUID NOT NULL
                       REFERENCES public.channels(id) ON DELETE CASCADE,
  related_channel_id UUID NOT NULL
                       REFERENCES public.channels(id) ON DELETE CASCADE,
  score              DOUBLE PRECISION NOT NULL
                       CHECK (score > 0 AND score <= 1),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (channel_id, related_channel_id),
  CHECK (channel_id <> related_channel_id)
);

COMMENT ON TABLE public.channel_similarity IS
  'Echo Feed & Ranking Engine: directed similarity edges between public channels. service_role only.';

CREATE INDEX IF NOT EXISTS channel_similarity_score_idx
  ON public.channel_similarity (channel_id, score DESC, related_channel_id);

-- ── 5. Signals: dwell_time, hide and private fields ─────────────────
ALTER TABLE public.channel_post_events
  ADD COLUMN IF NOT EXISTS dwell_ms INTEGER
    CHECK (dwell_ms IS NULL OR (dwell_ms >= 0 AND dwell_ms <= 180000));

-- The original CHECK was created inline in 0024 with the default name.
-- PostgreSQL 11+ propagates DROP/ADD CONSTRAINT on a partitioned parent to
-- its partitions. Recommended verification: run in BEGIN ... ROLLBACK on a
-- staging copy before applying to production.
ALTER TABLE public.channel_post_events
  DROP CONSTRAINT IF EXISTS channel_post_events_event_type_check;

ALTER TABLE public.channel_post_events
  ADD CONSTRAINT channel_post_events_event_type_check
  CHECK (event_type IN (
    'view', 'dwell_time', 'reaction', 'forward', 'share', 'click', 'hide'
  ));

CREATE INDEX IF NOT EXISTS channel_post_events_user_idx
  ON public.channel_post_events (user_id, created_at DESC)
  WHERE user_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS channel_post_events_time_type_idx
  ON public.channel_post_events (created_at DESC, event_type);

-- Supports idempotent stats backfill by post_id and post-level analytics.
CREATE INDEX IF NOT EXISTS channel_post_events_post_idx
  ON public.channel_post_events (post_id, created_at DESC);

-- ── 6. Candidate index: recent posts of a channel ───────────────────
CREATE INDEX IF NOT EXISTS channel_posts_channel_recent_idx
  ON public.channel_posts (channel_id, created_at DESC, id DESC)
  WHERE in_feed AND deleted_at IS NULL;

-- Discovery / cold-start channel lookup.
CREATE INDEX IF NOT EXISTS channels_discovery_idx
  ON public.channels (created_at DESC, id)
  WHERE is_public AND allow_in_feed;

-- ── 7. Logical signal stream for the aggregator ─────────────────────
CREATE OR REPLACE VIEW public.channel_feed_signals
WITH (security_invoker = true) AS
SELECT
  'post'::TEXT      AS scope,
  event_type,
  user_id,
  channel_id,
  post_id,
  seq_id,
  dwell_ms,
  metadata,
  created_at
FROM public.channel_post_events
UNION ALL
SELECT
  'channel'::TEXT   AS scope,
  event_type,
  user_id,
  channel_id,
  NULL::UUID        AS post_id,
  NULL::BIGINT      AS seq_id,
  NULL::INTEGER     AS dwell_ms,
  metadata,
  created_at
FROM public.channel_subscription_events;

COMMENT ON VIEW public.channel_feed_signals IS
  'Echo Feed & Ranking Engine: unified internal signal stream for aggregators and offline reports. Not for clients.';

-- ── 8. RLS, grants and service_role policies ────────────────────────
ALTER TABLE public.channel_post_ranking_stats  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.channel_ranking_stats       ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.channel_subscription_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.channel_similarity          ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.channel_post_ranking_stats  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.channel_ranking_stats       FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.channel_subscription_events FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.channel_similarity          FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.channel_feed_signals        FROM PUBLIC, anon, authenticated;

GRANT ALL ON public.channel_post_ranking_stats  TO service_role;
GRANT ALL ON public.channel_ranking_stats       TO service_role;
GRANT ALL ON public.channel_subscription_events TO service_role;
GRANT ALL ON public.channel_similarity          TO service_role;
GRANT SELECT ON public.channel_feed_signals     TO service_role;

REVOKE ALL ON SEQUENCE public.channel_subscription_events_id_seq
  FROM PUBLIC, anon, authenticated;
GRANT USAGE, SELECT ON SEQUENCE public.channel_subscription_events_id_seq
  TO service_role;

-- service_role bypasses RLS in Supabase, but explicit permissive policies
-- keep the schema portable to plain PostgreSQL and make the intent clear.
DO $$
DECLARE
  tbl TEXT;
  policy_name TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'channel_post_ranking_stats',
    'channel_ranking_stats',
    'channel_subscription_events',
    'channel_similarity'
  ] LOOP
    policy_name := tbl || '_service_role_all';
    IF NOT EXISTS (
      SELECT 1 FROM pg_policies
      WHERE schemaname = 'public'
        AND tablename = tbl
        AND policyname = policy_name
    ) THEN
      EXECUTE format(
        'CREATE POLICY %I ON public.%I FOR ALL TO service_role USING (true) WITH CHECK (true)',
        policy_name, tbl
      );
    END IF;
  END LOOP;
END $$;
