-- ════════════════════════════════════════════════════════════════════
-- Echo Phase 5: channel moderation (bans)
--
-- Channel-level bans are managed exclusively by echo-channel-service
-- (service_role). Clients never read or write this table directly; the
-- service checks it on subscribe and exposes moderation endpoints only to
-- channel owner/admin.
-- ════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.channel_bans (
  channel_id UUID NOT NULL REFERENCES public.channels(id) ON DELETE CASCADE,
  user_id    UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  banned_by  UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  reason     TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (channel_id, user_id)
);

CREATE INDEX IF NOT EXISTS channel_bans_channel_created_idx
  ON public.channel_bans (channel_id, created_at DESC);

ALTER TABLE public.channel_bans ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.channel_bans FROM anon, authenticated;
GRANT ALL ON public.channel_bans TO service_role;

COMMENT ON TABLE public.channel_bans IS
  'Channel-level bans. Clients never read/write directly; echo-channel-service checks this table on subscribe.';
