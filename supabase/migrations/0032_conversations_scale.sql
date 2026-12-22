-- ════════════════════════════════════════════════════════════════════
-- Echo Phase 6 / Stage 0–1 target schema: conversations, cursors, seq_id
--
-- Additive and safe for the live legacy path:
--   * new tables are created IF NOT EXISTS;
--   * messages columns `chat_id`, `seq_id`, `client_message_id`,
--     `edited_at` are nullable during the backfill/dual-write window;
--   * legacy `messages` rows, RLS policies and direct client writes remain
--     working until Stage 1/4 rollout (triggers/RPC switch);
--   * message_outbox never stores `content`/`nonce` (ids/metadata only);
--   * existing Storage path rule `<auth.uid()>/...` is unchanged.
--
-- Backfill helpers (SECURITY DEFINER, service_role only, idempotent):
--   SELECT public.messaging_backfill_conversations();  -- groups + DM pairs,
--                                                      -- chat_members
--   SELECT public.messaging_backfill_messages(5000, 10); -- resumable batches
-- Both can be re-run safely; ON CONFLICT / IS NULL guards prevent duplicates.
-- ════════════════════════════════════════════════════════════════════

-- ── 1. Conversations (DM or group; group id == groups.id) ───────────
CREATE TABLE IF NOT EXISTS public.conversations (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  type            TEXT NOT NULL,
  group_id        UUID UNIQUE REFERENCES public.groups(id) ON DELETE CASCADE,
  dm_key          TEXT UNIQUE,
  last_seq        BIGINT NOT NULL DEFAULT 0,
  last_message_at TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT conversations_type_check
    CHECK (type IN ('dm', 'group')),
  CONSTRAINT conversations_shape_check
    CHECK (
      (type = 'dm' AND group_id IS NULL AND dm_key IS NOT NULL)
      OR
      (type = 'group' AND group_id IS NOT NULL AND dm_key IS NULL)
    ),
  CONSTRAINT conversations_last_seq_check CHECK (last_seq >= 0)
);

-- ── 2. Per-user membership + read cursor (DM: 2 rows, group: members) ─
CREATE TABLE IF NOT EXISTS public.chat_members (
  chat_id       UUID NOT NULL REFERENCES public.conversations(id) ON DELETE CASCADE,
  user_id       UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  last_read_seq BIGINT NOT NULL DEFAULT 0,
  joined_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  muted         BOOLEAN NOT NULL DEFAULT false,
  role          TEXT NOT NULL DEFAULT 'member',
  PRIMARY KEY (chat_id, user_id),
  CONSTRAINT chat_members_last_read_seq_check CHECK (last_read_seq >= 0),
  CONSTRAINT chat_members_role_check CHECK (role IN ('owner', 'admin', 'member'))
);

CREATE INDEX IF NOT EXISTS chat_members_user_chat_idx
  ON public.chat_members (user_id, chat_id);

-- ── 3. Denormalized chat list summary (updated in send transaction) ──
CREATE TABLE IF NOT EXISTS public.chat_summary (
  chat_id         UUID PRIMARY KEY REFERENCES public.conversations(id) ON DELETE CASCADE,
  last_message_id UUID,
  last_seq        BIGINT NOT NULL DEFAULT 0,
  last_message_at TIMESTAMPTZ,
  last_sender_id  UUID,
  last_type       TEXT,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chat_summary_last_seq_check CHECK (last_seq >= 0)
);

CREATE INDEX IF NOT EXISTS chat_summary_recent_idx
  ON public.chat_summary (last_message_at DESC NULLS LAST, chat_id);

-- ── 4. Transactional outbox for WS hints (no content/nonce!) ─────────
CREATE TABLE IF NOT EXISTS public.message_outbox (
  id            BIGSERIAL PRIMARY KEY,
  chat_id       UUID NOT NULL,
  seq_id        BIGINT NOT NULL,
  message_id    UUID NOT NULL,
  event         TEXT NOT NULL,
  payload       JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  published_at  TIMESTAMPTZ,
  attempts      INTEGER NOT NULL DEFAULT 0,
  next_retry_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT message_outbox_event_check
    CHECK (event IN ('insert', 'update', 'delete')),
  CONSTRAINT message_outbox_attempts_check CHECK (attempts >= 0),
  CONSTRAINT message_outbox_seq_check CHECK (seq_id > 0),
  CONSTRAINT message_outbox_no_e2ee_payload_check
    CHECK (NOT (payload ? 'content' OR payload ? 'nonce'))
);

CREATE INDEX IF NOT EXISTS message_outbox_pending_idx
  ON public.message_outbox (next_retry_at, id)
  WHERE published_at IS NULL;

-- ── 5. Additive messages columns (nullable during backfill) ──────────
ALTER TABLE public.messages
  ADD COLUMN IF NOT EXISTS chat_id           UUID,
  ADD COLUMN IF NOT EXISTS seq_id            BIGINT,
  ADD COLUMN IF NOT EXISTS client_message_id UUID,
  ADD COLUMN IF NOT EXISTS edited_at         TIMESTAMPTZ;

-- Idempotency for retried sends: one client_message_id per sender. Legacy
-- rows have NULL here, so the partial unique index stays empty during Stage 0.
CREATE UNIQUE INDEX IF NOT EXISTS messages_client_id_uidx
  ON public.messages (sender_id, client_message_id)
  WHERE client_message_id IS NOT NULL;

-- One index for both per-chat ordering and keyset history:
-- UNIQUE (chat_id, seq_id DESC) enforces monotonic order and serves
-- `WHERE chat_id = ? AND seq_id < ? ORDER BY seq_id DESC LIMIT ?`.
CREATE UNIQUE INDEX IF NOT EXISTS messages_chat_seq_uidx
  ON public.messages (chat_id, seq_id DESC)
  WHERE chat_id IS NOT NULL AND seq_id IS NOT NULL;

-- ── 6. Strict RLS for new messaging tables ───────────────────────────
ALTER TABLE public.conversations  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.chat_members   ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.chat_summary   ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.message_outbox ENABLE ROW LEVEL SECURITY;

-- SECURITY DEFINER helper avoids recursive chat_members RLS when used from
-- conversations/chat_summary policies. Uses InitPlan `(SELECT auth.uid())`.
CREATE OR REPLACE FUNCTION public.is_chat_member(p_chat_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.chat_members cm
    WHERE cm.chat_id = p_chat_id
      AND cm.user_id = (SELECT auth.uid())
  );
$$;

REVOKE ALL ON FUNCTION public.is_chat_member(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.is_chat_member(UUID) TO authenticated, service_role;

-- conversations: members read only; all writes via RPC/service_role.
DROP POLICY IF EXISTS "conversations members select" ON public.conversations;
CREATE POLICY "conversations members select"
  ON public.conversations FOR SELECT TO authenticated
  USING (public.is_chat_member(id));

DROP POLICY IF EXISTS "conversations service_role all" ON public.conversations;
CREATE POLICY "conversations service_role all"
  ON public.conversations FOR ALL TO service_role
  USING (true) WITH CHECK (true);

-- chat_members: user reads only own rows; cursor changes via mark_chat_read RPC.
DROP POLICY IF EXISTS "chat_members self select" ON public.chat_members;
CREATE POLICY "chat_members self select"
  ON public.chat_members FOR SELECT TO authenticated
  USING (user_id = (SELECT auth.uid()));

DROP POLICY IF EXISTS "chat_members service_role all" ON public.chat_members;
CREATE POLICY "chat_members service_role all"
  ON public.chat_members FOR ALL TO service_role
  USING (true) WITH CHECK (true);

-- chat_summary: members read; writes only in send_message transaction.
DROP POLICY IF EXISTS "chat_summary members select" ON public.chat_summary;
CREATE POLICY "chat_summary members select"
  ON public.chat_summary FOR SELECT TO authenticated
  USING (public.is_chat_member(chat_id));

DROP POLICY IF EXISTS "chat_summary service_role all" ON public.chat_summary;
CREATE POLICY "chat_summary service_role all"
  ON public.chat_summary FOR ALL TO service_role
  USING (true) WITH CHECK (true);

-- message_outbox: service_role/gateway only; never exposed to clients.
DROP POLICY IF EXISTS "message_outbox service_role all" ON public.message_outbox;
CREATE POLICY "message_outbox service_role all"
  ON public.message_outbox FOR ALL TO service_role
  USING (true) WITH CHECK (true);

-- Privileges: strict grants after REVOKE (also strips inherited TRUNCATE etc).
REVOKE ALL ON TABLE public.conversations, public.chat_members,
  public.chat_summary, public.message_outbox
  FROM PUBLIC, anon, authenticated;

GRANT SELECT ON TABLE public.conversations, public.chat_members,
  public.chat_summary TO authenticated;

GRANT ALL ON TABLE public.conversations, public.chat_members,
  public.chat_summary, public.message_outbox TO service_role;

GRANT USAGE, SELECT ON SEQUENCE public.message_outbox_id_seq TO service_role;

-- ── 7. Idempotent backfill: conversations + chat_members ─────────────
CREATE OR REPLACE FUNCTION public.messaging_backfill_conversations(
  p_batch_size  INTEGER DEFAULT 5000,
  p_max_batches INTEGER DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_batch         INTEGER := GREATEST(COALESCE(p_batch_size, 5000), 1);
  v_round         INTEGER := 0;
  v_count         INTEGER;
  v_groups        INTEGER := 0;
  v_dms           INTEGER := 0;
  v_group_members INTEGER := 0;
  v_dm_members    INTEGER := 0;
BEGIN
  -- 1) Group conversations: id = groups.id (keeps receiver_id mapping).
  INSERT INTO public.conversations (id, type, group_id, dm_key, created_at)
  SELECT g.id, 'group', g.id, NULL, g.created_at
  FROM public.groups g
  WHERE NOT EXISTS (
    SELECT 1
    FROM public.conversations c
    WHERE c.group_id = g.id OR c.id = g.id
  )
  ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS v_groups = ROW_COUNT;

  -- 2) DM pairs from existing messages (excluding groups/channel posts).
  --    dm_key = least(sender,receiver) || ':' || greatest(...).
  LOOP
    IF p_max_batches IS NOT NULL AND v_round >= p_max_batches THEN
      EXIT;
    END IF;
    v_round := v_round + 1;

    WITH candidates AS (
      SELECT DISTINCT
        least(m.sender_id, m.receiver_id) AS a,
        greatest(m.sender_id, m.receiver_id) AS b
      FROM public.messages m
      WHERE m.sender_id IS NOT NULL
        AND m.receiver_id IS NOT NULL
        AND m.sender_id <> m.receiver_id
        AND m.kind IS DISTINCT FROM 'channel_post'
        AND NOT EXISTS (
          SELECT 1 FROM public.groups g WHERE g.id = m.receiver_id
        )
        -- A real DM peer exists in auth.users; this excludes deleted groups
        -- and non-user receiver ids from being misclassified as DMs.
        AND EXISTS (
          SELECT 1 FROM auth.users u WHERE u.id = m.receiver_id
        )
        AND NOT EXISTS (
          SELECT 1
          FROM public.conversations c
          WHERE c.dm_key = least(m.sender_id, m.receiver_id)::text
                         || ':' ||
                           greatest(m.sender_id, m.receiver_id)::text
        )
      ORDER BY a, b
      LIMIT v_batch
    )
    INSERT INTO public.conversations (id, type, group_id, dm_key, created_at)
    SELECT gen_random_uuid(), 'dm', NULL,
           c.a::text || ':' || c.b::text,
           now()
    FROM candidates c
    ON CONFLICT (dm_key) DO NOTHING;

    GET DIAGNOSTICS v_count = ROW_COUNT;
    v_dms := v_dms + v_count;
    EXIT WHEN v_count = 0;
  END LOOP;

  -- 3) Group members -> chat_members (preserve role/joined_at).
  INSERT INTO public.chat_members AS cm (chat_id, user_id, joined_at, role)
  SELECT c.id, gm.user_id, COALESCE(gm.joined_at, now()), gm.role
  FROM public.group_members gm
  JOIN public.conversations c ON c.group_id = gm.group_id
  ON CONFLICT (chat_id, user_id) DO UPDATE
    SET role = EXCLUDED.role
    WHERE cm.role IS DISTINCT FROM EXCLUDED.role;
  GET DIAGNOSTICS v_group_members = ROW_COUNT;

  -- 4) DM participants -> two chat_members rows per conversation.
  INSERT INTO public.chat_members (chat_id, user_id, joined_at, role)
  SELECT c.id, u.uid, c.created_at, 'member'
  FROM public.conversations c
  CROSS JOIN LATERAL (
    VALUES
      (split_part(c.dm_key, ':', 1)::UUID),
      (split_part(c.dm_key, ':', 2)::UUID)
  ) AS u(uid)
  WHERE c.type = 'dm'
    AND c.dm_key ~* '^[0-9a-f-]{36}:[0-9a-f-]{36}$'
  ON CONFLICT (chat_id, user_id) DO NOTHING;
  GET DIAGNOSTICS v_dm_members = ROW_COUNT;

  RETURN jsonb_build_object(
    'group_conversations', v_groups,
    'dm_conversations', v_dms,
    'group_members', v_group_members,
    'dm_members', v_dm_members,
    'batches', v_round
  );
END;
$$;

REVOKE ALL ON FUNCTION public.messaging_backfill_conversations(INTEGER, INTEGER)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.messaging_backfill_conversations(INTEGER, INTEGER)
  TO service_role;

-- ── 8. Idempotent backfill: messages.chat_id/seq_id, summary, cursors ─
CREATE OR REPLACE FUNCTION public.messaging_backfill_messages(
  p_batch_size  INTEGER DEFAULT 5000,
  p_max_batches INTEGER DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_batch      INTEGER := GREATEST(COALESCE(p_batch_size, 5000), 1);
  v_round      INTEGER := 0;
  v_chat_ids   BIGINT := 0;
  v_seq_rows   BIGINT := 0;
  v_work       BIGINT;
  v_last_seq   BIGINT;
  v_assigned   BIGINT;
  v_new_last   BIGINT;
  r            RECORD;
BEGIN
  LOOP
    IF p_max_batches IS NOT NULL AND v_round >= p_max_batches THEN
      EXIT;
    END IF;
    v_round := v_round + 1;
    v_work := 0;

    -- 1) Resolve chat_id for legacy rows (groups: receiver_id = group id;
    --    DM: canonical dm_key pair).
    WITH batch AS (
      SELECT m.id,
             COALESCE(g.id, c.id) AS resolved_chat_id
      FROM public.messages m
      LEFT JOIN public.groups g
        ON g.id = m.receiver_id
      LEFT JOIN public.conversations c
        ON c.type = 'dm'
       AND c.dm_key = least(m.sender_id, m.receiver_id)::text
                    || ':' ||
                      greatest(m.sender_id, m.receiver_id)::text
      WHERE m.chat_id IS NULL
        AND m.kind IS DISTINCT FROM 'channel_post'
        AND m.sender_id IS NOT NULL
        AND m.receiver_id IS NOT NULL
        AND m.sender_id <> m.receiver_id
        AND (
          g.id IS NOT NULL
          OR (
            c.id IS NOT NULL
            AND EXISTS (SELECT 1 FROM auth.users u WHERE u.id = m.receiver_id)
          )
        )
      ORDER BY m.created_at, m.id
      LIMIT v_batch
    )
    UPDATE public.messages m
       SET chat_id = b.resolved_chat_id
      FROM batch b
     WHERE m.id = b.id
       AND m.chat_id IS NULL;

    GET DIAGNOSTICS v_assigned = ROW_COUNT;
    v_chat_ids := v_chat_ids + v_assigned;
    v_work := v_work + v_assigned;

    -- 2) Allocate seq_id per chat in deterministic (created_at, id) order.
    FOR r IN
      SELECT DISTINCT m.chat_id
      FROM public.messages m
      WHERE m.chat_id IS NOT NULL
        AND m.seq_id IS NULL
        AND m.kind IS DISTINCT FROM 'channel_post'
      ORDER BY m.chat_id
      LIMIT 64
    LOOP
      SELECT c.last_seq
        INTO v_last_seq
      FROM public.conversations c
      WHERE c.id = r.chat_id
      FOR UPDATE;

      IF NOT FOUND THEN
        CONTINUE;
      END IF;

      v_last_seq := COALESCE(v_last_seq, 0);

      WITH ordered AS (
        SELECT m.id,
               row_number() OVER (ORDER BY m.created_at, m.id) AS rn
        FROM public.messages m
        WHERE m.chat_id = r.chat_id
          AND m.seq_id IS NULL
        ORDER BY m.created_at, m.id
        LIMIT v_batch
      )
      UPDATE public.messages m
         SET seq_id = v_last_seq + o.rn
        FROM ordered o
       WHERE m.id = o.id
         AND m.seq_id IS NULL;

      GET DIAGNOSTICS v_assigned = ROW_COUNT;
      v_seq_rows := v_seq_rows + v_assigned;
      v_work := v_work + v_assigned;

      IF v_assigned > 0 THEN
        v_new_last := v_last_seq + v_assigned;

        UPDATE public.conversations c
           SET last_seq = GREATEST(c.last_seq, v_new_last),
               last_message_at = GREATEST(
                 c.last_message_at,
                 (SELECT max(m.created_at)
                  FROM public.messages m
                  WHERE m.chat_id = r.chat_id
                    AND m.seq_id IS NOT NULL)
               )
         WHERE c.id = r.chat_id;
      END IF;

      INSERT INTO public.chat_summary AS cs (
        chat_id, last_message_id, last_seq, last_message_at,
        last_sender_id, last_type, updated_at
      )
      SELECT m.chat_id, m.id, m.seq_id, m.created_at,
             m.sender_id, m.type, now()
      FROM public.messages m
      WHERE m.chat_id = r.chat_id
        AND m.seq_id IS NOT NULL
      ORDER BY m.seq_id DESC
      LIMIT 1
      ON CONFLICT (chat_id) DO UPDATE
        SET last_message_id = EXCLUDED.last_message_id,
            last_seq         = GREATEST(cs.last_seq, EXCLUDED.last_seq),
            last_message_at  = EXCLUDED.last_message_at,
            last_sender_id   = EXCLUDED.last_sender_id,
            last_type        = EXCLUDED.last_type,
            updated_at       = now();
    END LOOP;

    EXIT WHEN v_work = 0;
  END LOOP;

  -- 3) DM read cursors from legacy per-message `status`:
  --    read up to max(seq) of own sent messages and read incoming ones.
  UPDATE public.chat_members cm
     SET last_read_seq = GREATEST(
           cm.last_read_seq,
           COALESCE((
             SELECT max(m.seq_id)
             FROM public.messages m
             WHERE m.chat_id = cm.chat_id
               AND m.seq_id IS NOT NULL
               AND (
                 m.sender_id = cm.user_id
                 OR (m.receiver_id = cm.user_id AND m.status = 'read')
               )
           ), 0)
         )
    FROM public.conversations c
   WHERE c.id = cm.chat_id
     AND c.type = 'dm';

  RETURN jsonb_build_object(
    'batches', v_round,
    'chat_id_assigned', v_chat_ids,
    'seq_id_assigned', v_seq_rows
  );
END;
$$;

REVOKE ALL ON FUNCTION public.messaging_backfill_messages(INTEGER, INTEGER)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.messaging_backfill_messages(INTEGER, INTEGER)
  TO service_role;
