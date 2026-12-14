-- ════════════════════════════════════════════════════════════════════
-- Echo Phase 5 / Stage 6: channel interaction analytics maintenance
--
-- Adds analytics indexes and two `service_role`-only helpers:
--   * channel_post_events_ensure_partitions(n) — creates monthly partitions
--     ahead of time, including when the default partition already holds rows;
--   * channel_post_events_archive_before(date) — detaches old monthly
--     partitions and renames them to `<name>_archived` instead of dropping
--     data.
--
-- `messages` and the E2E pipeline are untouched.
-- ════════════════════════════════════════════════════════════════════

-- Analytics: "events for a channel" and "events for a post" over time.
CREATE INDEX IF NOT EXISTS channel_post_events_channel_idx
  ON public.channel_post_events (channel_id, created_at DESC);

CREATE INDEX IF NOT EXISTS channel_post_events_post_idx
  ON public.channel_post_events (post_id, created_at DESC);

-- ── Monthly partitions ahead of the current month ───────────────────
CREATE OR REPLACE FUNCTION public.channel_post_events_ensure_partitions(
  p_months_ahead INTEGER DEFAULT 3
) RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_month   DATE := date_trunc('month', now())::DATE;
  v_start   DATE;
  v_end     DATE;
  v_name    TEXT;
  v_created INTEGER := 0;
  i         INTEGER;
BEGIN
  FOR i IN 0..greatest(coalesce(p_months_ahead, 3), 0) LOOP
    v_start := (v_month + make_interval(months => i))::DATE;
    v_end   := (v_start + INTERVAL '1 month')::DATE;
    v_name  := 'channel_post_events_' || to_char(v_start, 'YYYY_MM');

    IF to_regclass(format('public.%I', v_name)) IS NOT NULL THEN
      CONTINUE;
    END IF;

    BEGIN
      EXECUTE format(
        'CREATE TABLE public.%I
           PARTITION OF public.channel_post_events
           FOR VALUES FROM (%L) TO (%L)',
        v_name, v_start, v_end
      );
    EXCEPTION WHEN others THEN
      -- The default partition already contains rows for this range.
      -- Move them into a standalone table, then attach it atomically.
      EXECUTE format(
        'CREATE TABLE IF NOT EXISTS public.%I (LIKE public.channel_post_events)',
        v_name
      );
      -- `LIKE` does not copy the primary key, so an `ON CONFLICT` target is
      -- unavailable. The anti-join keeps a retried run idempotent instead.
      EXECUTE format(
        'INSERT INTO public.%I
         SELECT e.* FROM public.channel_post_events_default e
          WHERE e.created_at >= %L AND e.created_at < %L
            AND NOT EXISTS (SELECT 1 FROM public.%I t WHERE t.id = e.id)',
        v_name, v_start, v_end, v_name
      );
      EXECUTE format(
        'DELETE FROM public.channel_post_events_default
          WHERE created_at >= %L AND created_at < %L',
        v_start, v_end
      );
      EXECUTE format(
        'ALTER TABLE public.channel_post_events
           ATTACH PARTITION public.%I
           FOR VALUES FROM (%L) TO (%L)',
        v_name, v_start, v_end
      );
    END;

    EXECUTE format('REVOKE ALL ON public.%I FROM anon, authenticated', v_name);
    v_created := v_created + 1;
  END LOOP;

  RETURN v_created;
END;
$$;

REVOKE ALL ON FUNCTION public.channel_post_events_ensure_partitions(INTEGER)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.channel_post_events_ensure_partitions(INTEGER)
  TO service_role;

-- ── Archive old monthly partitions (data is kept, not dropped) ──────
CREATE OR REPLACE FUNCTION public.channel_post_events_archive_before(
  p_before DATE
) RETURNS SETOF TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  r         RECORD;
  v_archive TEXT;
BEGIN
  IF p_before IS NULL THEN
    RETURN;
  END IF;

  FOR r IN
    SELECT c.relname AS name,
           to_date(substring(c.relname FROM 21 FOR 7), 'YYYY_MM') AS month_start
    FROM pg_inherits i
    JOIN pg_class c ON c.oid = i.inhrelid
    JOIN pg_class p ON p.oid = i.inhparent
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND p.relname = 'channel_post_events'
      AND c.relname ~ '^channel_post_events_[0-9]{4}_[0-9]{2}$'
  LOOP
    CONTINUE WHEN r.month_start >= p_before;

    EXECUTE format(
      'ALTER TABLE public.channel_post_events DETACH PARTITION public.%I',
      r.name
    );

    v_archive := r.name || '_archived';
    IF to_regclass(format('public.%I', v_archive)) IS NOT NULL THEN
      v_archive := r.name || '_archived_' || to_char(now(), 'YYYYMMDDHH24MISS');
    END IF;

    EXECUTE format('ALTER TABLE public.%I RENAME TO %I', r.name, v_archive);
    EXECUTE format('REVOKE ALL ON public.%I FROM anon, authenticated', v_archive);

    RETURN NEXT v_archive;
  END LOOP;
END;
$$;

REVOKE ALL ON FUNCTION public.channel_post_events_archive_before(DATE)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.channel_post_events_archive_before(DATE)
  TO service_role;

COMMENT ON FUNCTION public.channel_post_events_ensure_partitions(INTEGER) IS
  'Creates monthly channel_post_events partitions for the current month and ahead. service_role only.';
COMMENT ON FUNCTION public.channel_post_events_archive_before(DATE) IS
  'Detaches old channel_post_events monthly partitions and renames them to *_archived. service_role only.';
