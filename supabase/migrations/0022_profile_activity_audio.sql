-- ════════════════════════════════════════════════════════════════════
-- Echo: profile "now playing" audio
--
-- The profile activity card shows track metadata (title, artist, cover) but
-- previously kept only the legacy public `activity_file_url`. New tracks are
-- encrypted and live in the private `tracks` bucket, so the encrypted
-- `audio_path` + `audio_nonce` must travel with the activity as well.
-- ════════════════════════════════════════════════════════════════════

ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS activity_audio_path  TEXT,
  ADD COLUMN IF NOT EXISTS activity_audio_nonce TEXT;

-- Backfill existing activities from the owner's track library. Profiles that
-- already have an explicit audio_path are left untouched.
UPDATE public.profiles p
SET
  activity_audio_path = t.audio_path,
  activity_audio_nonce = t.audio_nonce
FROM (
  SELECT DISTINCT ON (owner_id, title, artist)
    owner_id,
    title,
    artist,
    audio_path,
    audio_nonce
  FROM public.user_tracks
  WHERE audio_path IS NOT NULL
  ORDER BY owner_id, title, artist, created_at DESC
) t
WHERE p.share_listening_activity
  AND p.activity_type = 'music'
  AND p.activity_audio_path IS NULL
  AND t.owner_id = p.id
  AND t.title = p.activity_title
  AND (p.activity_subtitle IS NULL OR t.artist = p.activity_subtitle);
