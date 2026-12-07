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
--
-- `user_tracks` was created outside this repository and in the linked project
-- it has `file_url`, not `audio_path`/`storage_path`. Older and newer
-- environments may differ, so resolve the available path column first and
-- skip the backfill if none exists. Only rows with a nonce are copied: a path
-- without a nonce cannot be decrypted by the activity player.
DO $$
DECLARE
  v_path_column TEXT;
BEGIN
  SELECT column_name
    INTO v_path_column
  FROM information_schema.columns
  WHERE table_schema = 'public'
    AND table_name = 'user_tracks'
    AND column_name IN ('audio_path', 'storage_path', 'path', 'file_url')
  ORDER BY CASE column_name
             WHEN 'audio_path'    THEN 1
             WHEN 'storage_path'  THEN 2
             WHEN 'path'          THEN 3
             WHEN 'file_url'      THEN 4
           END
  LIMIT 1;

  IF v_path_column IS NULL THEN
    RAISE NOTICE 'user_tracks has no audio path column; skipping activity audio backfill';
    RETURN;
  END IF;

  EXECUTE format($sql$
    UPDATE public.profiles p
    SET
      activity_audio_path = t.audio_path,
      activity_audio_nonce = t.audio_nonce
    FROM (
      SELECT DISTINCT ON (owner_id, title, artist)
        owner_id,
        title,
        artist,
        %1$I AS audio_path,
        audio_nonce
      FROM public.user_tracks
      WHERE %1$I IS NOT NULL
        AND audio_nonce IS NOT NULL
      ORDER BY owner_id, title, artist, created_at DESC
    ) t
    WHERE p.share_listening_activity
      AND p.activity_type = 'music'
      AND p.activity_audio_path IS NULL
      AND t.owner_id = p.id
      AND t.title = p.activity_title
      AND (p.activity_subtitle IS NULL OR t.artist = p.activity_subtitle)
  $sql$, v_path_column);
END $$;
