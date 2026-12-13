# Phase 5: public channels — stage 0/1 notes

This file records the schema introspection and the security decisions for
stages 0–1 of Phase 5. It is intentionally short; the executable source of
truth is in `supabase/migrations/0023_channels_baseline.sql` and
`0024_channels_scale.sql`.

## Stage 0 — baseline

The `public.channels` table existed in the linked Supabase project but had no
DDL in the repository. Introspection (2026-12-07) found:

- columns: `id`, `owner_id`, `name`, `username`, `avatar_url`,
  `subscribers_count`, `created_at`;
- indexes: `channels_pkey`, `channels_username_key`, `idx_channels_owner_id`;
- RLS enabled;
- policies: public SELECT (`USING true`), owner-scoped INSERT/UPDATE/DELETE
  for `authenticated`;
- `owner_id → public.profiles(id) ON DELETE CASCADE`.

`0023_channels_baseline.sql` records that shape with `IF NOT EXISTS` and then
adds the Phase 5 columns (`description`, `avatar_path`, `avatar_mime`,
`is_public`, `allow_in_feed`, `last_post_seq`, `posts_count`, `updated_at`)
without blocking the live table.

### Client access audit

`channels` is read in four places; none of them write:

- `hooks/echo/use-profile-details.ts` — owner lookup;
- `components/echo/app/profile-edit-panel.tsx` — owner channel picker;
- `app/p/PublicProfilePage.tsx` — public username resolution;
- `app/app/page.tsx` — deep-link username resolution.

Channel creation is still stubbed in the UI (`"Создание каналов скоро"`), so no
screen depends on a direct client INSERT/UPDATE. Stage 2 can route all writes
through the service.

The `channel_admins` backfill from `channels.owner_id` is part of
`0024_channels_scale.sql`. The live table was empty at migration time, so the
backfill was a no-op.

## Stage 1 — DDL / RPC / keyset / unread

Created:

- `channel_posts` — PK `(channel_id, seq_id)`, nullable `author_id` with
  `ON DELETE SET NULL`, denormalized `in_feed`, no E2E/nonce fields;
- `channel_subscriptions` — hash-partitioned by `user_id` into 16 partitions;
- `channel_admins`;
- `channel_outbox` — transactional realtime hints;
- `channel_post_events` — monthly range partitions for 12 months plus a
  default partition.

RPCs (service_role only):

- `channel_publish` — sequence + post + outbox hint in one transaction; never
  reads `channel_subscriptions`;
- `channel_mark_read` — `GREATEST` keeps `last_read_seq` monotonic;
- `channel_posts_before` / `channel_posts_after` — keyset history and gap-fill;
- `channel_unread` — `last_post_seq - last_read_seq`.

Security:

- clients get `SELECT` only on `channels`, `channel_posts`,
  `channel_subscriptions` (self) and `channel_admins` (self);
- `REVOKE ALL` is used first, so inherited `TRUNCATE`/`TRIGGER`/sequence
  privileges are removed too — RLS does not protect `TRUNCATE`;
- `channel_outbox` and `channel_post_events` are not exposed to clients;
- the existing public channel policy is narrowed from `USING (true)` to
  `USING (is_public)`; private channels and their posts are invisible to anon.

## Stage 4 — `channel-media` storage

`0025_channel_media_storage.sql` owns the storage side of channels. The bucket
was created manually in the dashboard and had no `storage.objects` policies,
so every client upload failed with `new row violates row-level security policy`.

- bucket `channel-media` is public (channel media is not E2E-encrypted and is
  read with `getPublicUrl()`);
- `avatars/<file>` — any authenticated user (avatar is uploaded before the
  channel row exists);
- `<channel_id>/<file>` — only members of `channel_admins` for that channel;
- update/delete — object uploader (`owner_id`) or a channel admin;
- public `SELECT` policy keeps signed URLs/listing working.

If `supabase db push` cannot reach the database (direct IPv6 connection), run
the migration body in the Supabase SQL Editor.

## Verification performed

- Both migrations ran in a `BEGIN … ROLLBACK` transaction against the linked
  database before being applied.
- Functional smoke test: 150 posts, unread = 150, monotonic mark-read, keyset
  page and gap-fill counts, outbox row count, private channel hidden from anon,
  direct anon INSERT/DELETE rejected.
- History query used `channel_posts_history_idx`.
- `channel_publish` contains no `channel_subscriptions` reference.
- Applied migrations are recorded as `0023` / `0024`; catalog checks confirm
  PKs, FK actions, indexes, RLS, grants and policies.

## Follow-ups for later stages

- Stage 2 must add the Rust service, JWT/JWKS verification, the outbox worker,
  counter flushing and rate limits.
- Partition maintenance beyond 2027-11 (cron or pg_partman) is still required.

## Related migration fix

`0022_profile_activity_audio.sql` was applied together with the channel
migrations. Its backfill originally referenced `user_tracks.audio_path`, which
does not exist in the linked project (`user_tracks` has `file_url`). The
migration now detects the available path column (`audio_path` → `storage_path`
→ `path` → `file_url`), copies only rows that also have `audio_nonce`, and is
idempotent.
