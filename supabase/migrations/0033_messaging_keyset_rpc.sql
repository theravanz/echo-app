-- ════════════════════════════════════════════════════════════════════
-- Echo Phase 6 / Stage 1: keyset RPCs, atomic send, server chat summary
--
-- Builds on 0032_conversations_scale.sql (tables/columns/indexes/RLS) and
-- keeps the legacy direct-write path alive for dual-write rollout:
--   * every RPC is SECURITY DEFINER, SET search_path = public and checks
--     auth.uid() + membership in public.chat_members;
--   * history/list/read never use OFFSET or mass UPDATE messages ... IN;
--   * send_message allocates seq_id atomically under a per-chat row lock,
--     upserts chat_summary and writes message_outbox in the same tx;
--   * message_outbox payload contains ids/metadata only (no content/nonce);
--   * client_message_id gives idempotent retries (existing row is returned).
--
-- Read path:
--   fetch_messages_before(p_chat_id, p_before_seq, p_limit) -- DESC page
--   fetch_messages_after (p_chat_id, p_after_seq, p_limit)  -- ASC gap-fill
--   fetch_message_window (p_chat_id, p_message_id, p_before, p_after)
--   list_chats(p_before_ts, p_limit, p_before_chat_id)
--   mark_chat_read(p_chat_id, p_last_read_seq) -- monotonic cursor
-- ════════════════════════════════════════════════════════════════════

-- ── 1. Resolve/create a DM conversation (idempotent) ─────────────────
CREATE OR REPLACE FUNCTION public.ensure_direct_chat(p_peer_id UUID)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid     UUID := auth.uid();
  v_key     TEXT;
  v_chat_id UUID;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'unauthenticated' USING ERRCODE = '28000';
  END IF;
  IF p_peer_id IS NULL OR p_peer_id = v_uid THEN
    RAISE EXCEPTION 'invalid_peer' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM auth.users u WHERE u.id = p_peer_id) THEN
    RAISE EXCEPTION 'peer_not_found' USING ERRCODE = 'P0002';
  END IF;

  v_key := least(v_uid::text, p_peer_id::text) || ':' || greatest(v_uid::text, p_peer_id::text);

  INSERT INTO public.conversations (id, type, group_id, dm_key, created_at)
  VALUES (gen_random_uuid(), 'dm', NULL, v_key, now())
  ON CONFLICT (dm_key) DO UPDATE SET dm_key = EXCLUDED.dm_key
  RETURNING id INTO v_chat_id;

  INSERT INTO public.chat_members (chat_id, user_id, joined_at, role)
  VALUES
    (v_chat_id, v_uid, now(), 'member'),
    (v_chat_id, p_peer_id, now(), 'member')
  ON CONFLICT (chat_id, user_id) DO NOTHING;

  RETURN v_chat_id;
END;
$$;

REVOKE ALL ON FUNCTION public.ensure_direct_chat(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ensure_direct_chat(UUID) TO authenticated, service_role;

-- ── 2. Atomic send: seq allocation + message + summary + outbox ──────
CREATE OR REPLACE FUNCTION public.send_message(
  p_chat_id           UUID,
  p_content           TEXT,
  p_nonce             TEXT DEFAULT NULL,
  p_type              TEXT DEFAULT 'text',
  p_reply_to_id       UUID DEFAULT NULL,
  p_client_message_id UUID DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid      UUID := auth.uid();
  v_chat     public.conversations%ROWTYPE;
  v_existing public.messages%ROWTYPE;
  v_receiver UUID;
  v_type     TEXT := COALESCE(NULLIF(p_type, ''), 'text');
  v_seq      BIGINT;
  v_id       UUID;
  v_created  TIMESTAMPTZ;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'unauthenticated' USING ERRCODE = '28000';
  END IF;
  IF p_chat_id IS NULL THEN
    RAISE EXCEPTION 'chat_not_found' USING ERRCODE = 'P0002';
  END IF;

  -- Fast idempotency path before taking the hot per-chat lock.
  IF p_client_message_id IS NOT NULL THEN
    SELECT * INTO v_existing
    FROM public.messages m
    WHERE m.sender_id = v_uid
      AND m.client_message_id = p_client_message_id
    LIMIT 1;
    IF FOUND THEN
      RETURN jsonb_build_object(
        'id', v_existing.id,
        'chat_id', COALESCE(v_existing.chat_id, p_chat_id),
        'seq_id', v_existing.seq_id,
        'created_at', v_existing.created_at,
        'sender_id', v_existing.sender_id,
        'receiver_id', v_existing.receiver_id,
        'type', v_existing.type,
        'client_message_id', v_existing.client_message_id,
        'deduplicated', true
      );
    END IF;
  END IF;

  -- Lock only the chat sequence row: different chats do not contend.
  SELECT * INTO v_chat
  FROM public.conversations c
  WHERE c.id = p_chat_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'chat_not_found' USING ERRCODE = 'P0002';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.chat_members cm
    WHERE cm.chat_id = p_chat_id
      AND cm.user_id = v_uid
  ) THEN
    RAISE EXCEPTION 'not_chat_member' USING ERRCODE = '42501';
  END IF;

  -- Re-check under the chat lock so concurrent retries serialize.
  IF p_client_message_id IS NOT NULL THEN
    SELECT * INTO v_existing
    FROM public.messages m
    WHERE m.sender_id = v_uid
      AND m.client_message_id = p_client_message_id
    LIMIT 1;
    IF FOUND THEN
      RETURN jsonb_build_object(
        'id', v_existing.id,
        'chat_id', COALESCE(v_existing.chat_id, p_chat_id),
        'seq_id', v_existing.seq_id,
        'created_at', v_existing.created_at,
        'sender_id', v_existing.sender_id,
        'receiver_id', v_existing.receiver_id,
        'type', v_existing.type,
        'client_message_id', v_existing.client_message_id,
        'deduplicated', true
      );
    END IF;
  END IF;

  IF v_type NOT IN ('text', 'sticker', 'gif', 'call_log', 'voice', 'file') THEN
    RAISE EXCEPTION 'invalid_type' USING ERRCODE = '22023';
  END IF;

  -- Legacy receiver_id stays populated for old clients/read paths.
  IF v_chat.type = 'group' THEN
    v_receiver := COALESCE(v_chat.group_id, v_chat.id);
  ELSE
    SELECT cm.user_id INTO v_receiver
    FROM public.chat_members cm
    WHERE cm.chat_id = p_chat_id
      AND cm.user_id <> v_uid
    LIMIT 1;
    IF v_receiver IS NULL THEN
      RAISE EXCEPTION 'dm_peer_missing' USING ERRCODE = 'P0002';
    END IF;
  END IF;

  UPDATE public.conversations c
     SET last_seq = c.last_seq + 1,
         last_message_at = now()
   WHERE c.id = p_chat_id
  RETURNING c.last_seq INTO v_seq;

  -- Skip the legacy-INSERT sync trigger below: this transaction already
  -- upserts chat_summary and writes message_outbox explicitly.
  PERFORM set_config('echo.messages_skip_sync', 'on', true);
  BEGIN
    INSERT INTO public.messages (
      sender_id, receiver_id, chat_id, seq_id, client_message_id,
      content, nonce, type, status, reply_to_id, created_at
    ) VALUES (
      v_uid, v_receiver, p_chat_id, v_seq, p_client_message_id,
      COALESCE(p_content, ''), p_nonce, v_type, 'sent', p_reply_to_id, now()
    )
    RETURNING id, created_at INTO v_id, v_created;
    PERFORM set_config('echo.messages_skip_sync', 'off', true);
  EXCEPTION WHEN unique_violation THEN
    PERFORM set_config('echo.messages_skip_sync', 'off', true);
    -- Same sender reused client_message_id in another chat concurrently.
    IF p_client_message_id IS NOT NULL THEN
      SELECT * INTO v_existing
      FROM public.messages m
      WHERE m.sender_id = v_uid
        AND m.client_message_id = p_client_message_id
      LIMIT 1;
      IF FOUND THEN
        RETURN jsonb_build_object(
          'id', v_existing.id,
          'chat_id', COALESCE(v_existing.chat_id, p_chat_id),
          'seq_id', v_existing.seq_id,
          'created_at', v_existing.created_at,
          'sender_id', v_existing.sender_id,
          'receiver_id', v_existing.receiver_id,
          'type', v_existing.type,
          'client_message_id', v_existing.client_message_id,
          'deduplicated', true
        );
      END IF;
    END IF;
    RAISE;
  END;

  INSERT INTO public.chat_summary AS cs (
    chat_id, last_message_id, last_seq, last_message_at,
    last_sender_id, last_type, updated_at
  ) VALUES (
    p_chat_id, v_id, v_seq, v_created, v_uid, v_type, now()
  )
  ON CONFLICT (chat_id) DO UPDATE
    SET last_message_id = EXCLUDED.last_message_id,
        last_seq         = GREATEST(cs.last_seq, EXCLUDED.last_seq),
        last_message_at  = EXCLUDED.last_message_at,
        last_sender_id   = EXCLUDED.last_sender_id,
        last_type        = EXCLUDED.last_type,
        updated_at       = now()
  WHERE EXCLUDED.last_seq >= cs.last_seq;

  INSERT INTO public.message_outbox (chat_id, seq_id, message_id, event, payload)
  VALUES (
    p_chat_id,
    v_seq,
    v_id,
    'insert',
    jsonb_build_object(
      'chat_id', p_chat_id,
      'seq_id', v_seq,
      'message_id', v_id,
      'event', 'insert',
      'sender_id', v_uid,
      'type', v_type,
      'client_message_id', p_client_message_id
    )
  );

  RETURN jsonb_build_object(
    'id', v_id,
    'chat_id', p_chat_id,
    'seq_id', v_seq,
    'created_at', v_created,
    'sender_id', v_uid,
    'receiver_id', v_receiver,
    'type', v_type,
    'client_message_id', p_client_message_id,
    'deduplicated', false
  );
END;
$$;

REVOKE ALL ON FUNCTION public.send_message(UUID, TEXT, TEXT, TEXT, UUID, UUID)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.send_message(UUID, TEXT, TEXT, TEXT, UUID, UUID)
  TO authenticated, service_role;

-- ── 3. Keyset history (no OFFSET, index (chat_id, seq_id DESC)) ──────
CREATE OR REPLACE FUNCTION public.fetch_messages_before(
  p_chat_id    UUID,
  p_before_seq BIGINT DEFAULT NULL,
  p_limit      INTEGER DEFAULT 50
) RETURNS SETOF public.messages
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid    UUID := auth.uid();
  v_before BIGINT := COALESCE(p_before_seq, 9223372036854775807::BIGINT);
  v_limit  INTEGER := greatest(1, least(coalesce(p_limit, 50), 200));
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'unauthenticated' USING ERRCODE = '28000';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.chat_members cm
    WHERE cm.chat_id = p_chat_id AND cm.user_id = v_uid
  ) THEN
    RAISE EXCEPTION 'not_chat_member' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT m.*
  FROM public.messages m
  WHERE m.chat_id = p_chat_id
    AND m.seq_id IS NOT NULL
    AND m.seq_id < v_before
  ORDER BY m.seq_id DESC
  LIMIT v_limit;
END;
$$;

REVOKE ALL ON FUNCTION public.fetch_messages_before(UUID, BIGINT, INTEGER)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fetch_messages_before(UUID, BIGINT, INTEGER)
  TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.fetch_messages_after(
  p_chat_id   UUID,
  p_after_seq BIGINT DEFAULT 0,
  p_limit     INTEGER DEFAULT 50
) RETURNS SETOF public.messages
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid   UUID := auth.uid();
  v_after BIGINT := greatest(coalesce(p_after_seq, 0), 0);
  v_limit INTEGER := greatest(1, least(coalesce(p_limit, 50), 200));
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'unauthenticated' USING ERRCODE = '28000';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.chat_members cm
    WHERE cm.chat_id = p_chat_id AND cm.user_id = v_uid
  ) THEN
    RAISE EXCEPTION 'not_chat_member' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT m.*
  FROM public.messages m
  WHERE m.chat_id = p_chat_id
    AND m.seq_id IS NOT NULL
    AND m.seq_id > v_after
  ORDER BY m.seq_id ASC
  LIMIT v_limit;
END;
$$;

REVOKE ALL ON FUNCTION public.fetch_messages_after(UUID, BIGINT, INTEGER)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fetch_messages_after(UUID, BIGINT, INTEGER)
  TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.fetch_message_window(
  p_chat_id    UUID,
  p_message_id UUID,
  p_before     INTEGER DEFAULT 15,
  p_after      INTEGER DEFAULT 15
) RETURNS SETOF public.messages
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid    UUID := auth.uid();
  v_target BIGINT;
  v_before INTEGER := greatest(0, least(coalesce(p_before, 15), 100));
  v_after  INTEGER := greatest(0, least(coalesce(p_after, 15), 100));
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'unauthenticated' USING ERRCODE = '28000';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.chat_members cm
    WHERE cm.chat_id = p_chat_id AND cm.user_id = v_uid
  ) THEN
    RAISE EXCEPTION 'not_chat_member' USING ERRCODE = '42501';
  END IF;

  SELECT m.seq_id INTO v_target
  FROM public.messages m
  WHERE m.id = p_message_id
    AND m.chat_id = p_chat_id
    AND m.seq_id IS NOT NULL;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  RETURN QUERY
  WITH window_rows AS (
    (SELECT m.*
     FROM public.messages m
     WHERE m.chat_id = p_chat_id
       AND m.seq_id < v_target
     ORDER BY m.seq_id DESC
     LIMIT v_before)
    UNION ALL
    (SELECT m.*
     FROM public.messages m
     WHERE m.chat_id = p_chat_id
       AND m.seq_id = v_target
     LIMIT 1)
    UNION ALL
    (SELECT m.*
     FROM public.messages m
     WHERE m.chat_id = p_chat_id
       AND m.seq_id > v_target
     ORDER BY m.seq_id ASC
     LIMIT v_after)
  )
  SELECT * FROM window_rows ORDER BY seq_id ASC;
END;
$$;

REVOKE ALL ON FUNCTION public.fetch_message_window(UUID, UUID, INTEGER, INTEGER)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fetch_message_window(UUID, UUID, INTEGER, INTEGER)
  TO authenticated, service_role;

-- ── 4. Chat list from chat_summary with exact cursor unread ──────────
CREATE OR REPLACE FUNCTION public.list_chats(
  p_before_ts      TIMESTAMPTZ DEFAULT NULL,
  p_limit          INTEGER DEFAULT 100,
  p_before_chat_id UUID DEFAULT NULL
) RETURNS TABLE (
  chat_id                   UUID,
  type                      TEXT,
  group_id                  UUID,
  peer_user_id              UUID,
  last_message_id           UUID,
  last_seq                  BIGINT,
  last_read_seq             BIGINT,
  unread_count              BIGINT,
  last_message_at           TIMESTAMPTZ,
  last_sender_id            UUID,
  last_type                 TEXT,
  muted                     BOOLEAN,
  role                      TEXT,
  created_at                TIMESTAMPTZ,
  last_message_content      TEXT,
  last_message_nonce        TEXT,
  last_message_receiver_id  UUID,
  last_message_kind         TEXT,
  last_message_status       TEXT
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid   UUID := auth.uid();
  v_limit INTEGER := greatest(1, least(coalesce(p_limit, 100), 200));
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'unauthenticated' USING ERRCODE = '28000';
  END IF;

  RETURN QUERY
  SELECT
    c.id,
    c.type,
    c.group_id,
    CASE
      WHEN c.type = 'dm' THEN (
        SELECT cm2.user_id
        FROM public.chat_members cm2
        WHERE cm2.chat_id = c.id
          AND cm2.user_id <> v_uid
        LIMIT 1
      )
      ELSE NULL
    END,
    COALESCE(cs.last_message_id, lm.id),
    GREATEST(COALESCE(cs.last_seq, 0), COALESCE(c.last_seq, 0)),
    cm.last_read_seq,
    GREATEST(
      GREATEST(COALESCE(cs.last_seq, 0), COALESCE(c.last_seq, 0)) - cm.last_read_seq,
      0
    )::BIGINT,
    COALESCE(cs.last_message_at, c.created_at),
    COALESCE(cs.last_sender_id, lm.sender_id),
    COALESCE(cs.last_type, lm.type),
    cm.muted,
    cm.role,
    c.created_at,
    lm.content,
    lm.nonce,
    lm.receiver_id,
    lm.kind,
    lm.status
  FROM public.chat_members cm
  JOIN public.conversations c ON c.id = cm.chat_id
  LEFT JOIN public.chat_summary cs ON cs.chat_id = c.id
  LEFT JOIN LATERAL (
    SELECT m.id, m.sender_id, m.receiver_id, m.type, m.content,
           m.nonce, m.kind, m.status
    FROM public.messages m
    WHERE m.chat_id = cm.chat_id
      AND m.seq_id IS NOT NULL
    ORDER BY m.seq_id DESC
    LIMIT 1
  ) lm ON true
  WHERE cm.user_id = v_uid
    AND (
      p_before_ts IS NULL
      OR COALESCE(cs.last_message_at, c.created_at) < p_before_ts
      OR (
        COALESCE(cs.last_message_at, c.created_at) = p_before_ts
        AND (p_before_chat_id IS NULL OR c.id < p_before_chat_id)
      )
    )
  ORDER BY COALESCE(cs.last_message_at, c.created_at) DESC, c.id DESC
  LIMIT v_limit;
END;
$$;

REVOKE ALL ON FUNCTION public.list_chats(TIMESTAMPTZ, INTEGER, UUID)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.list_chats(TIMESTAMPTZ, INTEGER, UUID)
  TO authenticated, service_role;

-- ── 5. Monotonic per-user read cursor (no mass UPDATE messages) ──────
CREATE OR REPLACE FUNCTION public.mark_chat_read(
  p_chat_id       UUID,
  p_last_read_seq BIGINT
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid       UUID := auth.uid();
  v_last_seq  BIGINT := 0;
  v_candidate BIGINT;
  v_result    BIGINT;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'unauthenticated' USING ERRCODE = '28000';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.chat_members cm
    WHERE cm.chat_id = p_chat_id AND cm.user_id = v_uid
  ) THEN
    RAISE EXCEPTION 'not_chat_member' USING ERRCODE = '42501';
  END IF;

  SELECT GREATEST(COALESCE(c.last_seq, 0), COALESCE(cs.last_seq, 0))
    INTO v_last_seq
  FROM public.conversations c
  LEFT JOIN public.chat_summary cs ON cs.chat_id = c.id
  WHERE c.id = p_chat_id;
  v_last_seq := COALESCE(v_last_seq, 0);

  v_candidate := GREATEST(COALESCE(p_last_read_seq, 0), 0);
  IF v_last_seq > 0 THEN
    v_candidate := LEAST(v_candidate, v_last_seq);
  ELSE
    v_candidate := 0;
  END IF;

  UPDATE public.chat_members cm
     SET last_read_seq = GREATEST(cm.last_read_seq, v_candidate)
   WHERE cm.chat_id = p_chat_id
     AND cm.user_id = v_uid
  RETURNING cm.last_read_seq INTO v_result;

  RETURN jsonb_build_object(
    'chat_id', p_chat_id,
    'last_read_seq', v_result,
    'unread_count', GREATEST(v_last_seq - COALESCE(v_result, 0), 0)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.mark_chat_read(UUID, BIGINT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.mark_chat_read(UUID, BIGINT)
  TO authenticated, service_role;

-- ── 6. Scoped by chat_id: reply targets / edit / delete / pin ────────
CREATE OR REPLACE FUNCTION public.fetch_reply_targets(
  p_chat_id UUID,
  p_ids     UUID[]
) RETURNS SETOF public.messages
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid UUID := auth.uid();
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'unauthenticated' USING ERRCODE = '28000';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.chat_members cm
    WHERE cm.chat_id = p_chat_id AND cm.user_id = v_uid
  ) THEN
    RAISE EXCEPTION 'not_chat_member' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT m.*
  FROM public.messages m
  WHERE m.chat_id = p_chat_id
    AND m.id = ANY(COALESCE(p_ids, ARRAY[]::UUID[]))
  LIMIT 200;
END;
$$;

REVOKE ALL ON FUNCTION public.fetch_reply_targets(UUID, UUID[])
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fetch_reply_targets(UUID, UUID[])
  TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.edit_message(
  p_chat_id    UUID,
  p_message_id UUID,
  p_content    TEXT,
  p_nonce      TEXT DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_seq BIGINT;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'unauthenticated' USING ERRCODE = '28000';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.chat_members cm
    WHERE cm.chat_id = p_chat_id AND cm.user_id = v_uid
  ) THEN
    RAISE EXCEPTION 'not_chat_member' USING ERRCODE = '42501';
  END IF;

  SELECT m.seq_id INTO v_seq
  FROM public.messages m
  WHERE m.id = p_message_id
    AND m.chat_id = p_chat_id
    AND m.sender_id = v_uid
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'message_not_found' USING ERRCODE = 'P0002';
  END IF;

  UPDATE public.messages m
     SET content = COALESCE(p_content, ''),
         nonce = p_nonce,
         is_edited = true,
         edited_at = now()
   WHERE m.id = p_message_id
     AND m.chat_id = p_chat_id;

  IF v_seq IS NOT NULL AND v_seq > 0 THEN
    INSERT INTO public.message_outbox (chat_id, seq_id, message_id, event, payload)
    VALUES (
      p_chat_id, v_seq, p_message_id, 'update',
      jsonb_build_object(
        'chat_id', p_chat_id,
        'seq_id', v_seq,
        'message_id', p_message_id,
        'event', 'update'
      )
    );
  END IF;

  RETURN jsonb_build_object(
    'id', p_message_id,
    'chat_id', p_chat_id,
    'seq_id', v_seq,
    'is_edited', true
  );
END;
$$;

REVOKE ALL ON FUNCTION public.edit_message(UUID, UUID, TEXT, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.edit_message(UUID, UUID, TEXT, TEXT)
  TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.delete_message(
  p_chat_id    UUID,
  p_message_id UUID
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_seq BIGINT;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'unauthenticated' USING ERRCODE = '28000';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.chat_members cm
    WHERE cm.chat_id = p_chat_id AND cm.user_id = v_uid
  ) THEN
    RAISE EXCEPTION 'not_chat_member' USING ERRCODE = '42501';
  END IF;

  SELECT m.seq_id INTO v_seq
  FROM public.messages m
  WHERE m.id = p_message_id
    AND m.chat_id = p_chat_id
    AND m.sender_id = v_uid
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'message_not_found' USING ERRCODE = 'P0002';
  END IF;

  DELETE FROM public.messages m
  WHERE m.id = p_message_id
    AND m.chat_id = p_chat_id;

  IF v_seq IS NOT NULL AND v_seq > 0 THEN
    INSERT INTO public.message_outbox (chat_id, seq_id, message_id, event, payload)
    VALUES (
      p_chat_id, v_seq, p_message_id, 'delete',
      jsonb_build_object(
        'chat_id', p_chat_id,
        'seq_id', v_seq,
        'message_id', p_message_id,
        'event', 'delete'
      )
    );
  END IF;

  RETURN jsonb_build_object('id', p_message_id, 'chat_id', p_chat_id, 'deleted', true);
END;
$$;

REVOKE ALL ON FUNCTION public.delete_message(UUID, UUID)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.delete_message(UUID, UUID)
  TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.pin_message(
  p_chat_id    UUID,
  p_message_id UUID,
  p_pin        BOOLEAN DEFAULT true
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_seq BIGINT;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'unauthenticated' USING ERRCODE = '28000';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.chat_members cm
    WHERE cm.chat_id = p_chat_id AND cm.user_id = v_uid
  ) THEN
    RAISE EXCEPTION 'not_chat_member' USING ERRCODE = '42501';
  END IF;

  SELECT m.seq_id INTO v_seq
  FROM public.messages m
  WHERE m.id = p_message_id
    AND m.chat_id = p_chat_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'message_not_found' USING ERRCODE = 'P0002';
  END IF;

  IF COALESCE(p_pin, true) THEN
    UPDATE public.messages m
       SET pinned_at = now(), pinned_by = v_uid
     WHERE m.id = p_message_id
       AND m.chat_id = p_chat_id;
  ELSE
    UPDATE public.messages m
       SET pinned_at = NULL, pinned_by = NULL
     WHERE m.id = p_message_id
       AND m.chat_id = p_chat_id;
  END IF;

  IF v_seq IS NOT NULL AND v_seq > 0 THEN
    INSERT INTO public.message_outbox (chat_id, seq_id, message_id, event, payload)
    VALUES (
      p_chat_id, v_seq, p_message_id, 'update',
      jsonb_build_object(
        'chat_id', p_chat_id,
        'seq_id', v_seq,
        'message_id', p_message_id,
        'event', 'update',
        'pinned', COALESCE(p_pin, true)
      )
    );
  END IF;

  RETURN jsonb_build_object(
    'id', p_message_id,
    'chat_id', p_chat_id,
    'pinned', COALESCE(p_pin, true)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.pin_message(UUID, UUID, BOOLEAN)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pin_message(UUID, UUID, BOOLEAN)
  TO authenticated, service_role;

-- ── 7. Legacy INSERT guard (dual-write window) ───────────────────────
-- Direct INSERT into messages from old clients / Stage-1 legacy fallback:
--   * resolves (or creates) the conversation for the DM pair/group;
--   * allocates seq_id under the same per-chat row lock as send_message;
--   * AFTER INSERT syncs chat_summary and appends an outbox hint.
-- send_message sets echo.messages_skip_sync=on to avoid double outbox rows.
CREATE OR REPLACE FUNCTION public.messages_legacy_assign_seq()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_chat_id UUID;
  v_key     TEXT;
  v_seq     BIGINT;
BEGIN
  -- Only legacy rows (neither chat_id nor seq_id supplied) and not channels.
  IF NEW.chat_id IS NOT NULL OR NEW.seq_id IS NOT NULL THEN
    RETURN NEW;
  END IF;
  IF NEW.kind = 'channel_post' THEN
    RETURN NEW;
  END IF;
  IF NEW.sender_id IS NULL OR NEW.receiver_id IS NULL THEN
    RETURN NEW;
  END IF;

  -- Group conversation (id == group_id); create from groups if backfill
  -- has not reached a freshly created group yet.
  SELECT c.id INTO v_chat_id
  FROM public.conversations c
  WHERE c.type = 'group'
    AND (c.group_id = NEW.receiver_id OR c.id = NEW.receiver_id)
  LIMIT 1;

  IF v_chat_id IS NULL
     AND EXISTS (SELECT 1 FROM public.groups g WHERE g.id = NEW.receiver_id) THEN
    INSERT INTO public.conversations (id, type, group_id, dm_key, created_at)
    VALUES (NEW.receiver_id, 'group', NEW.receiver_id, NULL, now())
    ON CONFLICT DO NOTHING;
    SELECT c.id INTO v_chat_id
    FROM public.conversations c
    WHERE c.group_id = NEW.receiver_id
    LIMIT 1;
    IF v_chat_id IS NOT NULL THEN
      INSERT INTO public.chat_members (chat_id, user_id, joined_at, role)
      SELECT v_chat_id, gm.user_id, COALESCE(gm.joined_at, now()), gm.role
      FROM public.group_members gm
      WHERE gm.group_id = NEW.receiver_id
      ON CONFLICT (chat_id, user_id) DO NOTHING;
    END IF;
  END IF;

  -- DM pair: both sides must be real auth users (not group/channel ids).
  IF v_chat_id IS NULL
     AND NEW.sender_id <> NEW.receiver_id
     AND (SELECT count(*) FROM auth.users u
          WHERE u.id IN (NEW.sender_id, NEW.receiver_id)) = 2 THEN
    v_key := least(NEW.sender_id::text, NEW.receiver_id::text)
             || ':' ||
             greatest(NEW.sender_id::text, NEW.receiver_id::text);
    INSERT INTO public.conversations (id, type, group_id, dm_key, created_at)
    VALUES (gen_random_uuid(), 'dm', NULL, v_key, now())
    ON CONFLICT (dm_key) DO UPDATE SET dm_key = EXCLUDED.dm_key
    RETURNING id INTO v_chat_id;
    IF v_chat_id IS NOT NULL THEN
      INSERT INTO public.chat_members (chat_id, user_id, joined_at, role)
      VALUES
        (v_chat_id, NEW.sender_id, now(), 'member'),
        (v_chat_id, NEW.receiver_id, now(), 'member')
      ON CONFLICT (chat_id, user_id) DO NOTHING;
    END IF;
  END IF;

  -- Unknown receiver (legacy orphan/deleted group): keep old row untouched.
  IF v_chat_id IS NULL THEN
    RETURN NEW;
  END IF;

  UPDATE public.conversations c
     SET last_seq = c.last_seq + 1,
         last_message_at = COALESCE(NEW.created_at, now())
   WHERE c.id = v_chat_id
  RETURNING c.last_seq INTO v_seq;

  NEW.chat_id := v_chat_id;
  NEW.seq_id  := v_seq;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.messages_after_insert_sync()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_type TEXT := COALESCE(NULLIF(NEW.type, ''), 'text');
BEGIN
  IF current_setting('echo.messages_skip_sync', true) = 'on' THEN
    RETURN NEW;
  END IF;
  IF NEW.chat_id IS NULL OR NEW.seq_id IS NULL THEN
    RETURN NEW;
  END IF;
  IF NEW.kind = 'channel_post' THEN
    RETURN NEW;
  END IF;

  INSERT INTO public.chat_summary AS cs (
    chat_id, last_message_id, last_seq, last_message_at,
    last_sender_id, last_type, updated_at
  ) VALUES (
    NEW.chat_id, NEW.id, NEW.seq_id, COALESCE(NEW.created_at, now()),
    NEW.sender_id, v_type, now()
  )
  ON CONFLICT (chat_id) DO UPDATE
    SET last_message_id = EXCLUDED.last_message_id,
        last_seq         = GREATEST(cs.last_seq, EXCLUDED.last_seq),
        last_message_at  = EXCLUDED.last_message_at,
        last_sender_id   = EXCLUDED.last_sender_id,
        last_type        = EXCLUDED.last_type,
        updated_at       = now()
  WHERE EXCLUDED.last_seq >= cs.last_seq;

  -- Outbox hint: ids/metadata only (no content/nonce, E2EE-safe).
  IF NOT EXISTS (
    SELECT 1 FROM public.message_outbox o
    WHERE o.message_id = NEW.id AND o.event = 'insert'
  ) THEN
    INSERT INTO public.message_outbox (chat_id, seq_id, message_id, event, payload)
    VALUES (
      NEW.chat_id,
      NEW.seq_id,
      NEW.id,
      'insert',
      jsonb_build_object(
        'chat_id', NEW.chat_id,
        'seq_id', NEW.seq_id,
        'message_id', NEW.id,
        'event', 'insert',
        'sender_id', NEW.sender_id,
        'type', v_type,
        'client_message_id', NEW.client_message_id
      )
    );
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.messages_legacy_assign_seq() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.messages_after_insert_sync() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.messages_legacy_assign_seq() TO service_role;
GRANT EXECUTE ON FUNCTION public.messages_after_insert_sync() TO service_role;

DROP TRIGGER IF EXISTS messages_legacy_assign_seq_trg ON public.messages;
CREATE TRIGGER messages_legacy_assign_seq_trg
  BEFORE INSERT ON public.messages
  FOR EACH ROW EXECUTE FUNCTION public.messages_legacy_assign_seq();

DROP TRIGGER IF EXISTS messages_after_insert_sync_trg ON public.messages;
CREATE TRIGGER messages_after_insert_sync_trg
  AFTER INSERT ON public.messages
  FOR EACH ROW EXECUTE FUNCTION public.messages_after_insert_sync();
