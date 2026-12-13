-- ════════════════════════════════════════════════════════════════════
-- Echo Phase 5: `channel-media` bucket + storage RLS
--
-- The bucket was created outside the migration history (dashboard), so it
-- had no policies at all and every client upload failed with:
--
--   StorageApiError: new row violates row-level security policy
--
-- Path contract used by the client:
--   avatars/<file>       channel avatar, uploaded before the channel exists
--                        (`channel-create-modal.tsx`)
--   <channel_id>/<file>  post media, uploader must be a channel admin
--                        (`channel-composer.tsx`)
--
-- The bucket is public by design (RoadmapFix.md, phase 5): channel media is
-- not E2E-encrypted and is resolved with `getPublicUrl()`.
-- ════════════════════════════════════════════════════════════════════

-- 1. Bucket. `ON CONFLICT` keeps this safe on projects where the dashboard
--    already created it (it is currently private there, which also breaks
--    `getPublicUrl()` reads).
INSERT INTO storage.buckets (id, name, public)
VALUES ('channel-media', 'channel-media', true)
ON CONFLICT (id) DO UPDATE
  SET public     = true,
      updated_at = now();

-- 2. Policies. Created only if absent so re-running never duplicates them.
DO $$
BEGIN
  -- Public read: Postgres skips RLS for downloads from a public bucket, but
  -- listing/signed URLs still go through `storage.objects`.
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'storage'
      AND tablename  = 'objects'
      AND policyname = 'channel_media_public_read'
  ) THEN
    EXECUTE $p$CREATE POLICY channel_media_public_read
      ON storage.objects FOR SELECT
      TO public
      USING (bucket_id = 'channel-media')$p$;
  END IF;

  -- Avatars may be uploaded before the channel row exists, so they only
  -- require an authenticated user. Post media is scoped to a channel the
  -- caller administers.
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'storage'
      AND tablename  = 'objects'
      AND policyname = 'channel_media_authenticated_insert'
  ) THEN
    EXECUTE $p$CREATE POLICY channel_media_authenticated_insert
      ON storage.objects FOR INSERT
      TO authenticated
      WITH CHECK (
        bucket_id = 'channel-media'
        AND (
          name LIKE 'avatars/%'
          OR EXISTS (
            SELECT 1
            FROM public.channel_admins a
            WHERE a.channel_id::text = split_part(name, '/', 1)
              AND a.user_id = (SELECT auth.uid())
          )
        )
      )$p$;
  END IF;

  -- Object metadata edits: uploader, or an admin of the owning channel.
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'storage'
      AND tablename  = 'objects'
      AND policyname = 'channel_media_authenticated_update'
  ) THEN
    EXECUTE $p$CREATE POLICY channel_media_authenticated_update
      ON storage.objects FOR UPDATE
      TO authenticated
      USING (
        bucket_id = 'channel-media'
        AND (
          owner_id = (SELECT auth.uid()::text)
          OR EXISTS (
            SELECT 1
            FROM public.channel_admins a
            WHERE a.channel_id::text = split_part(name, '/', 1)
              AND a.user_id = (SELECT auth.uid())
          )
        )
      )
      WITH CHECK (
        bucket_id = 'channel-media'
        AND (
          owner_id = (SELECT auth.uid()::text)
          OR EXISTS (
            SELECT 1
            FROM public.channel_admins a
            WHERE a.channel_id::text = split_part(name, '/', 1)
              AND a.user_id = (SELECT auth.uid())
          )
        )
      )$p$;
  END IF;

  -- Deletes: uploader, or an admin of the owning channel.
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'storage'
      AND tablename  = 'objects'
      AND policyname = 'channel_media_authenticated_delete'
  ) THEN
    EXECUTE $p$CREATE POLICY channel_media_authenticated_delete
      ON storage.objects FOR DELETE
      TO authenticated
      USING (
        bucket_id = 'channel-media'
        AND (
          owner_id = (SELECT auth.uid()::text)
          OR EXISTS (
            SELECT 1
            FROM public.channel_admins a
            WHERE a.channel_id::text = split_part(name, '/', 1)
              AND a.user_id = (SELECT auth.uid())
          )
        )
      )$p$;
  END IF;
END $$;
