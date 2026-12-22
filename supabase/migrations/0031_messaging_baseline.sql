-- ════════════════════════════════════════════════════════════════════
-- Echo Phase 6 / Stage 0: messaging baseline + safe indexes
--
-- `public.messages` and `public.profiles` were created outside this
-- repository (Dashboard / legacy project), so their DDL was missing from
-- the migration history. This migration records the baseline shape derived
-- from the codebase and migrations 0004–0030, and adds only additive safe
-- indexes. It must be safe to run on the live database:
--   * CREATE TABLE IF NOT EXISTS never touches an existing table;
--   * ADD COLUMN IF NOT EXISTS fills only missing baseline columns;
--   * CREATE INDEX IF NOT EXISTS never replaces/removes existing indexes;
--   * existing RLS policies are NOT dropped or rewritten;
--   * `messages` at-rest data and legacy direct writes stay intact.
--
-- Client access audit (Stage 0):
--   READ:
--     hooks/echo/use-messages.ts          — history by receiver_id / OR(sender,receiver),
--                                           reply targets, window around pinned message
--     hooks/echo/use-pinned-messages.ts   — pinned_at IS NOT NULL + realtime UPDATE
--     hooks/echo/use-chat-list.ts         — last 100 messages by sender/receiver; groups list
--     hooks/echo/use-network-queue.ts     — dedup SELECT by sender/receiver/content
--     hooks/echo/use-realtime.ts          — polling SELECT id, created_at; profiles last_seen
--     hooks/echo/use-group-members.ts     — group_members
--     hooks/echo/reply-targets.ts         — reply JOIN by id
--     hooks/echo/use-profiles.ts / profile-cache.ts / use-profile-details.ts
--     hooks/echo/use-e2ee.ts / use-group-senders.ts / use-contact-status.ts
--     lib/groups.ts                       — groups/group_members/group_key_mailbox/profiles
--     lib/files.ts / lib/voice.ts         — profiles.public_key
--     lib/forward.ts / forward-message.ts — reply/forward source lookup
--   WRITE (`messages` — legacy path, kept for now):
--     hooks/echo/use-messages.ts          — INSERT text/voice, UPDATE content/is_edited,
--                                           UPDATE status/read_at IN (unread ids), group voice INSERT
--     hooks/echo/use-network-queue.ts     — INSERT queued text/voice/file
--     hooks/echo/use-pinned-messages.ts   — fallback direct UPDATE pinned_at/pinned_by
--     components/echo/app/chat-area.tsx   — INSERT file upload, DELETE clear chat / message
--     app/app/page.tsx                    — INSERT call_log (plaintext JSON metadata)
--     lib/forward.ts                      — INSERT forwarded channel text/file
--     lib/forward-message.ts              — INSERT forwarded text/file/voice
--     supabase/functions/send-message-push — read-only: auth + device_tokens, no messages write
--   WRITE (`profiles`):
--     hooks/echo/use-realtime.ts          — UPDATE last_seen on hide/unload
--     components/echo/app/profile-edit-panel.tsx — UPDATE own profile
--     app/auth/page.tsx                   — UPSERT own profile (onboarding/E2EE init)
--     (avatar/activity/group-invite writes go through RPCs/Storage, not direct SQL)
--   WRITE (`groups` / `group_members` / `group_key_mailbox`):
--     none directly from the client — only SECURITY DEFINER RPCs from 0010–0019.
--     Every mutation below is covered by a fallback RLS policy only when the
--     table has no policies at all; production policy sets are never rewritten.
--     Direct `messages` DELETE remains granted because Clear Chat / Delete
--     Message use it (existing DELETE policies are inferred; see audit note).
--
-- Storage compatibility check (Stage 0):
--   migrations 0007/0009 enforce `<auth.uid()>/...` as the first path segment
--   for avatars/tracks/publications/stories/voice/files. Future presigned
--   multipart uploads MUST keep the same first segment; otherwise signed URL
--   and RLS access rules will break. No storage policy is changed here.
-- ════════════════════════════════════════════════════════════════════

-- ── 1. Profiles baseline (reference table; RLS policies live outside repo) ─
-- Core shape used by messaging + columns added by migrations 0008/0018/0022/
-- 0028. Live `profiles` also carries out-of-band UI fields (background,
-- status_emoji, birth_date, activity_*, etc.) which are left untouched.
CREATE TABLE IF NOT EXISTS public.profiles (
  id                    UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  username              TEXT,
  display_name          TEXT,
  avatar_url            TEXT,
  avatar_color          TEXT,
  avatar_storage_path   TEXT,
  avatar_nonce          TEXT,
  avatar_mime           TEXT DEFAULT 'image/webp',
  avatar_version        BIGINT NOT NULL DEFAULT 0,
  avatar_media_id       UUID,
  avatar_key_id         UUID,
  avatar_format         SMALLINT NOT NULL DEFAULT 1,
  bio                   TEXT,
  public_key            TEXT,
  last_seen             TIMESTAMPTZ,
  group_invite_policy   TEXT NOT NULL DEFAULT 'contacts',
  activity_cover_path   TEXT,
  activity_cover_nonce  TEXT,
  activity_audio_path   TEXT,
  activity_audio_nonce  TEXT,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS username             TEXT,
  ADD COLUMN IF NOT EXISTS display_name         TEXT,
  ADD COLUMN IF NOT EXISTS avatar_url           TEXT,
  ADD COLUMN IF NOT EXISTS avatar_color         TEXT,
  ADD COLUMN IF NOT EXISTS avatar_storage_path  TEXT,
  ADD COLUMN IF NOT EXISTS avatar_nonce         TEXT,
  ADD COLUMN IF NOT EXISTS avatar_mime          TEXT DEFAULT 'image/webp',
  ADD COLUMN IF NOT EXISTS avatar_version       BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS avatar_media_id      UUID,
  ADD COLUMN IF NOT EXISTS avatar_key_id        UUID,
  ADD COLUMN IF NOT EXISTS avatar_format        SMALLINT NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS bio                  TEXT,
  ADD COLUMN IF NOT EXISTS public_key           TEXT,
  ADD COLUMN IF NOT EXISTS last_seen            TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS group_invite_policy  TEXT NOT NULL DEFAULT 'contacts',
  ADD COLUMN IF NOT EXISTS activity_cover_path  TEXT,
  ADD COLUMN IF NOT EXISTS activity_cover_nonce TEXT,
  ADD COLUMN IF NOT EXISTS activity_audio_path  TEXT,
  ADD COLUMN IF NOT EXISTS activity_audio_nonce TEXT,
  ADD COLUMN IF NOT EXISTS created_at           TIMESTAMPTZ NOT NULL DEFAULT now();

-- ── 2. Groups / group_members / group_key_mailbox baseline ───────────
-- These were created in 0010–0019; IF NOT EXISTS keeps the baseline
-- idempotent and documents the complete current shape in one place.
CREATE TABLE IF NOT EXISTS public.groups (
  id                  UUID PRIMARY KEY,
  creator_id          UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  encrypted_metadata  TEXT NOT NULL,
  metadata_nonce      TEXT NOT NULL,
  is_ultra_private    BOOLEAN NOT NULL DEFAULT false,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  metadata_sender_pub TEXT,
  avatar_version      BIGINT NOT NULL DEFAULT 0,
  avatar_media_id     UUID,
  avatar_key_id       UUID,
  avatar_format       SMALLINT NOT NULL DEFAULT 1
);

ALTER TABLE public.groups
  ADD COLUMN IF NOT EXISTS metadata_sender_pub TEXT,
  ADD COLUMN IF NOT EXISTS avatar_version      BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS avatar_media_id     UUID,
  ADD COLUMN IF NOT EXISTS avatar_key_id       UUID,
  ADD COLUMN IF NOT EXISTS avatar_format       SMALLINT NOT NULL DEFAULT 1;

CREATE INDEX IF NOT EXISTS idx_groups_creator
  ON public.groups (creator_id);
CREATE INDEX IF NOT EXISTS idx_groups_avatar_version
  ON public.groups (avatar_version);

CREATE TABLE IF NOT EXISTS public.group_members (
  group_id  UUID NOT NULL REFERENCES public.groups(id) ON DELETE CASCADE,
  user_id   UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  joined_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  role      TEXT NOT NULL DEFAULT 'member',
  PRIMARY KEY (group_id, user_id),
  CONSTRAINT group_members_role_check CHECK (role IN ('owner', 'admin', 'member'))
);

ALTER TABLE public.group_members
  ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'member';

CREATE INDEX IF NOT EXISTS idx_group_members_user
  ON public.group_members (user_id);
CREATE INDEX IF NOT EXISTS idx_group_members_group
  ON public.group_members (group_id);
CREATE INDEX IF NOT EXISTS idx_group_members_role
  ON public.group_members (group_id, role);
CREATE UNIQUE INDEX IF NOT EXISTS uniq_group_members_owner
  ON public.group_members (group_id)
  WHERE role = 'owner';

CREATE TABLE IF NOT EXISTS public.group_key_mailbox (
  group_id          UUID NOT NULL REFERENCES public.groups(id) ON DELETE CASCADE,
  user_id           UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  encrypted_payload TEXT NOT NULL,
  nonce             TEXT NOT NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  sender_pub        TEXT,
  PRIMARY KEY (group_id, user_id)
);

ALTER TABLE public.group_key_mailbox
  ADD COLUMN IF NOT EXISTS sender_pub TEXT;

CREATE INDEX IF NOT EXISTS idx_group_key_mailbox_user
  ON public.group_key_mailbox (user_id);

-- ── 3. Messages baseline (existing live table is left untouched) ─────
-- Known historical columns and additions from 0004/0020/0021:
--   id, sender_id, receiver_id, content, nonce, type, status, read_at,
--   created_at, reply_to_id, pinned_at, pinned_by, kind, is_edited.
-- Group messages use receiver_id = group_id; DM messages use the peer id.
CREATE TABLE IF NOT EXISTS public.messages (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  sender_id   UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  receiver_id UUID NOT NULL,
  content     TEXT NOT NULL DEFAULT '',
  nonce       TEXT,
  type        TEXT NOT NULL DEFAULT 'text',
  status      TEXT NOT NULL DEFAULT 'sent',
  read_at     TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  reply_to_id UUID,
  pinned_at   TIMESTAMPTZ,
  pinned_by   UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  kind        TEXT,
  is_edited   BOOLEAN NOT NULL DEFAULT false,
  CONSTRAINT messages_type_check
    CHECK (type IN ('text', 'sticker', 'gif', 'call_log', 'voice', 'file', 'channel_post')),
  CONSTRAINT messages_status_check
    CHECK (status IN ('sent', 'read'))
);

-- Schema-drift guard for an already-existing table: only optional/defaulted
-- columns are added; no existing column/constraint is dropped or rewritten.
ALTER TABLE public.messages
  ADD COLUMN IF NOT EXISTS content     TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS nonce       TEXT,
  ADD COLUMN IF NOT EXISTS type        TEXT NOT NULL DEFAULT 'text',
  ADD COLUMN IF NOT EXISTS status      TEXT NOT NULL DEFAULT 'sent',
  ADD COLUMN IF NOT EXISTS read_at     TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS reply_to_id UUID,
  ADD COLUMN IF NOT EXISTS pinned_at   TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS pinned_by   UUID,
  ADD COLUMN IF NOT EXISTS kind        TEXT,
  ADD COLUMN IF NOT EXISTS is_edited   BOOLEAN NOT NULL DEFAULT false;

-- Baseline indexes (same definitions as 0004/0020/0021, idempotent copies).
CREATE INDEX IF NOT EXISTS idx_messages_call_log
  ON public.messages (sender_id, receiver_id)
  WHERE type = 'call_log';

CREATE INDEX IF NOT EXISTS idx_messages_reply_to_id
  ON public.messages (reply_to_id);

CREATE INDEX IF NOT EXISTS idx_messages_pinned_at
  ON public.messages (receiver_id, pinned_at DESC)
  WHERE pinned_at IS NOT NULL;

-- Stage 0 safe additive indexes for current OR / chat-list / polling queries.
-- They do not change semantics; run during a quiet window on large tables
-- (outside a transaction `CREATE INDEX CONCURRENTLY` is preferred in prod).
CREATE INDEX IF NOT EXISTS idx_messages_receiver_created_at
  ON public.messages (receiver_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_messages_sender_created_at
  ON public.messages (sender_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_messages_created_at_desc
  ON public.messages (created_at DESC);

-- ── 4. RLS baseline (do not rewrite existing production policies) ─────
ALTER TABLE public.profiles          ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.groups            ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.group_members     ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.group_key_mailbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.messages          ENABLE ROW LEVEL SECURITY;

-- 0015 assumed the original dashboard policies existed; on a fresh database
-- they would be absent. Create canonical fallbacks only when the table has
-- no policies at all, so live policy sets (merged/hardened in 0014/0015)
-- remain completely untouched.
DO $baseline$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'messages'
  ) THEN
    EXECUTE $p$
      CREATE POLICY "Echo select messages policy"
        ON public.messages FOR SELECT TO authenticated
        USING (
          sender_id = (SELECT auth.uid())
          OR receiver_id = (SELECT auth.uid())
          OR EXISTS (
            SELECT 1
            FROM public.group_members gm
            WHERE gm.group_id = messages.receiver_id
              AND gm.user_id = (SELECT auth.uid())
          )
        )
    $p$;

    EXECUTE $p$
      CREATE POLICY "Echo insert messages policy"
        ON public.messages FOR INSERT TO authenticated
        WITH CHECK (sender_id = (SELECT auth.uid()))
    $p$;

    EXECUTE $p$
      CREATE POLICY "Echo update messages policy"
        ON public.messages FOR UPDATE TO authenticated
        USING (
          sender_id = (SELECT auth.uid())
          OR receiver_id = (SELECT auth.uid())
          OR EXISTS (
            SELECT 1
            FROM public.group_members gm
            WHERE gm.group_id = messages.receiver_id
              AND gm.user_id = (SELECT auth.uid())
          )
        )
        WITH CHECK (
          sender_id = (SELECT auth.uid())
          OR receiver_id = (SELECT auth.uid())
          OR EXISTS (
            SELECT 1
            FROM public.group_members gm
            WHERE gm.group_id = messages.receiver_id
              AND gm.user_id = (SELECT auth.uid())
          )
        )
    $p$;

    EXECUTE $p$
      CREATE POLICY "Echo delete messages policy"
        ON public.messages FOR DELETE TO authenticated
        USING (sender_id = (SELECT auth.uid()))
    $p$;
  END IF;
END
$baseline$;

-- Legacy Stage 0 grants: authenticated keeps direct messages access until
-- the dual-write/RPC rollout in Stage 1/4. anon/PUBLIC have no chat access;
-- TRUNCATE/REFERENCES/TRIGGER defaults are stripped before re-granting DML.
REVOKE ALL ON public.messages FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.messages TO authenticated;
GRANT ALL ON public.messages TO service_role;

-- Groups are read by authenticated through RLS; all mutations go through
-- SECURITY DEFINER RPCs (0010–0019), so direct write privileges are closed.
REVOKE ALL ON public.groups, public.group_members, public.group_key_mailbox FROM anon, authenticated;
GRANT SELECT ON public.groups, public.group_members, public.group_key_mailbox TO authenticated;
GRANT ALL ON public.groups, public.group_members, public.group_key_mailbox TO service_role;

-- Profiles remain readable/updatable by their existing RLS policies: direct
-- writes exist in use-realtime.ts (last_seen), profile-edit-panel.tsx and
-- app/auth/page.tsx (onboarding upsert), so existing auth grants are kept.
GRANT ALL ON public.profiles TO service_role;
