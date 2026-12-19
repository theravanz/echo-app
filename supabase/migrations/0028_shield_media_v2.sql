-- ════════════════════════════════════════════════════════════════════
-- Echo: Shield Media v2 — версионируемые аватарки (профиль + группа)
--
-- Контракт:
--   • profiles/groups получают серверные указатели avatar_version,
--     avatar_media_id, avatar_key_id (и avatar_format у profiles).
--   • media_keys — приватная таблица ключей/метаданных медиа. Клиентские
--     роли (anon/authenticated) НЕ имеют SELECT/INSERT/UPDATE/DELETE:
--     доступ только через SECURITY DEFINER RPC / Edge Function.
--   • draft → upload → commit:
--       begin_avatar_update   резервирует монотонную версию/mediaId/path
--                             и возвращает immutable-путь + ключ обёртки;
--       register-media-key    (Edge Function → register_media_key RPC)
--                             сохраняет wrapped DEK для draft;
--       commit_avatar_update  одной транзакцией проверяет права/draft/
--                             объект/ключ, переключает указатели и версию,
--                             старую версию переводит в 'revoking', а для
--                             группы атомарно обновляет запечатанный blob
--                             метаданных.
--   • release-media-key (Edge Function → release_media_key RPC) выдаёт
--     wrapped DEK только для АКТУАЛЬНОЙ активной версии и только члену
--     группы (или для профиля — авторизованному пользователю).
--   • Realtime-событие после commit: только { scope, id, version }.
--   • Защита от прямой записи v1-аватара после cutover: триггеры на
--     profiles/groups + p_v2 флаг у group_update_metadata.
--   • Порядок выката: применить миграцию → настроить media_wrap_keys и
--     Edge Functions → выкатить клиент, читающий оба формата → включить
--     v2-запись → ленивая миграция v1 → выставить v1_write_blocked = true
--     (media_set_rollout). Колонки v1 НЕ удаляются.
-- ════════════════════════════════════════════════════════════════════

-- ─── 1. Колонки-указатели ────────────────────────────────────────────
ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS avatar_version   BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS avatar_media_id  UUID,
  ADD COLUMN IF NOT EXISTS avatar_key_id    UUID,
  ADD COLUMN IF NOT EXISTS avatar_format    SMALLINT NOT NULL DEFAULT 1;

ALTER TABLE public.groups
  ADD COLUMN IF NOT EXISTS avatar_version   BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS avatar_media_id  UUID,
  ADD COLUMN IF NOT EXISTS avatar_key_id    UUID,
  ADD COLUMN IF NOT EXISTS avatar_format    SMALLINT NOT NULL DEFAULT 1;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'profiles_avatar_format_check') THEN
    ALTER TABLE public.profiles
      ADD CONSTRAINT profiles_avatar_format_check CHECK (avatar_format IN (1, 2));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'groups_avatar_format_check') THEN
    ALTER TABLE public.groups
      ADD CONSTRAINT groups_avatar_format_check CHECK (avatar_format IN (1, 2));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_profiles_avatar_version ON public.profiles (avatar_version);
CREATE INDEX IF NOT EXISTS idx_groups_avatar_version ON public.groups (avatar_version);

-- ─── 2. Счётчик версий (монотонные reservation под блокировкой) ──────
CREATE TABLE IF NOT EXISTS public.media_version_counters (
  scope        TEXT NOT NULL CHECK (scope IN ('profile', 'group')),
  subject_id   UUID NOT NULL,
  last_version BIGINT NOT NULL DEFAULT 0,
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (scope, subject_id)
);

-- ─── 3. Ключи обёртки DEK (публичная часть + id версии ключа) ────────
-- Приватная часть хранится только в Edge Function env (MEDIA_WRAP_KEYS).
CREATE TABLE IF NOT EXISTS public.media_wrap_keys (
  key_id     UUID PRIMARY KEY,
  public_key TEXT NOT NULL,
  active     BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ─── 4. media_keys: журнал ключей/метаданных Shield Media v2 ─────────
CREATE TABLE IF NOT EXISTS public.media_keys (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  scope          TEXT NOT NULL CHECK (scope IN ('profile', 'group')),
  subject_id     UUID NOT NULL,           -- profile.id либо group.id
  owner_id       UUID NOT NULL,           -- кто начал загрузку (auth.uid)
  media_id       UUID NOT NULL,
  version        BIGINT NOT NULL CHECK (version > 0),
  bucket         TEXT NOT NULL DEFAULT 'avatars',
  path           TEXT NOT NULL,
  algorithm      TEXT NOT NULL DEFAULT 'AES-256-GCM',
  wrapped_dek    TEXT,                    -- JSON WrappedDekV2 (заполняет register)
  wrap_key_id    UUID,
  wrap_algorithm TEXT NOT NULL DEFAULT 'X25519-XSalsa20-Poly1305',
  wrap_format    SMALLINT NOT NULL DEFAULT 1,
  nonce          TEXT,
  mime           TEXT,
  status         TEXT NOT NULL DEFAULT 'draft'
                 CHECK (status IN ('draft', 'active', 'revoking', 'revoked')),
  revoke_after   TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  committed_at   TIMESTAMPTZ,
  CONSTRAINT media_keys_scope_subject_version_key UNIQUE (scope, subject_id, version),
  CONSTRAINT media_keys_scope_subject_media_key   UNIQUE (scope, subject_id, media_id),
  CONSTRAINT media_keys_bucket_path_key           UNIQUE (bucket, path)
);

CREATE INDEX IF NOT EXISTS idx_media_keys_active
  ON public.media_keys (scope, subject_id, status, version DESC);

-- RLS: ни одной policy для anon/authenticated → прямой доступ запрещён.
ALTER TABLE public.media_keys ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.media_keys FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.media_keys TO service_role;

ALTER TABLE public.media_version_counters ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.media_version_counters FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.media_version_counters TO service_role;

ALTER TABLE public.media_wrap_keys ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.media_wrap_keys FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.media_wrap_keys TO service_role;

-- ─── 5. Rollout-флаги ────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.media_rollout (
  id                BOOLEAN PRIMARY KEY DEFAULT true CHECK (id),
  v2_write_enabled  BOOLEAN NOT NULL DEFAULT true,
  v1_write_blocked  BOOLEAN NOT NULL DEFAULT false,
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO public.media_rollout (id) VALUES (true) ON CONFLICT (id) DO NOTHING;

ALTER TABLE public.media_rollout ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.media_rollout FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.media_rollout TO service_role;

-- ─── 6. Внутренние helper-функции ────────────────────────────────────
CREATE OR REPLACE FUNCTION public._media_can_manage(
  p_scope    TEXT,
  p_target_id UUID,
  p_actor    UUID
) RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
STABLE
SET search_path = public
AS $$
BEGIN
  IF p_actor IS NULL OR p_target_id IS NULL THEN
    RETURN false;
  END IF;
  IF p_scope = 'profile' THEN
    RETURN p_target_id = p_actor;
  ELSIF p_scope = 'group' THEN
    RETURN EXISTS (
      SELECT 1 FROM public.group_members gm
      WHERE gm.group_id = p_target_id
        AND gm.user_id = p_actor
        AND gm.role IN ('owner', 'admin')
    );
  END IF;
  RETURN false;
END;
$$;
REVOKE ALL ON FUNCTION public._media_can_manage(TEXT, UUID, UUID) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public._media_is_group_member(
  p_group_id UUID,
  p_actor    UUID
) RETURNS BOOLEAN
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public
AS $$
  SELECT p_actor IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.group_members gm
    WHERE gm.group_id = p_group_id AND gm.user_id = p_actor
  );
$$;
REVOKE ALL ON FUNCTION public._media_is_group_member(UUID, UUID) FROM PUBLIC, anon, authenticated;

-- ─── 7. begin_avatar_update: резерв версии/mediaId/path ──────────────
CREATE OR REPLACE FUNCTION public.begin_avatar_update(
  p_scope     TEXT,
  p_target_id UUID
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  _uid        UUID;
  _published  BIGINT := 0;
  _prev       BIGINT := 0;
  _version    BIGINT;
  _media_id   UUID;
  _key_id     UUID;
  _path       TEXT;
  _wrap       RECORD;
  _roll       RECORD;
BEGIN
  SELECT auth.uid() INTO _uid;
  IF _uid IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;

  IF p_scope IS NULL OR p_scope NOT IN ('profile', 'group') THEN
    RAISE EXCEPTION 'Invalid media scope';
  END IF;
  IF p_target_id IS NULL THEN
    RAISE EXCEPTION 'Target id is required';
  END IF;

  SELECT * INTO _roll FROM public.media_rollout WHERE id = true;
  IF NOT FOUND THEN
    _roll.v2_write_enabled := true;
  END IF;
  IF NOT COALESCE(_roll.v2_write_enabled, true) THEN
    RAISE EXCEPTION 'Shield Media v2 writes are disabled';
  END IF;

  IF p_scope = 'profile' THEN
    IF p_target_id <> _uid THEN
      RAISE EXCEPTION 'Only profile owner can update avatar';
    END IF;
    SELECT p.avatar_version INTO _published
    FROM public.profiles p WHERE p.id = p_target_id FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Profile not found';
    END IF;
  ELSE
    IF NOT public._media_can_manage('group', p_target_id, _uid) THEN
      RAISE EXCEPTION 'Only group owner or admin can update avatar';
    END IF;
    SELECT g.avatar_version INTO _published
    FROM public.groups g WHERE g.id = p_target_id FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Group not found';
    END IF;
  END IF;

  -- Монотонный резерв версии: строку счётчика держим под FOR UPDATE.
  INSERT INTO public.media_version_counters (scope, subject_id, last_version)
  VALUES (p_scope, p_target_id, 0)
  ON CONFLICT (scope, subject_id) DO NOTHING;

  SELECT c.last_version INTO _prev
  FROM public.media_version_counters c
  WHERE c.scope = p_scope AND c.subject_id = p_target_id
  FOR UPDATE;

  _version := GREATEST(COALESCE(_prev, 0), COALESCE(_published, 0)) + 1;

  UPDATE public.media_version_counters
  SET last_version = _version, updated_at = now()
  WHERE scope = p_scope AND subject_id = p_target_id;

  SELECT w.key_id, w.public_key INTO _wrap
  FROM public.media_wrap_keys w
  WHERE w.active
  ORDER BY w.created_at DESC
  LIMIT 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'No active media wrap key configured';
  END IF;

  _media_id := gen_random_uuid();
  _key_id   := gen_random_uuid();

  IF p_scope = 'profile' THEN
    _path := _uid::text || '/avatar-v' || _version::text || '-' || _media_id::text || '.enc';
  ELSE
    _path := _uid::text || '/g_' || p_target_id::text || '/avatar-v' || _version::text || '-' || _media_id::text || '.enc';
  END IF;

  -- Освобождаем старые незавершённые draft'ы этой же цели (не обязаны жить вечно).
  -- Ставим revoking + revoke_after=now(), чтобы фоновая зачистка удалила
  -- объекты, которые могли успеть загрузиться, и перевела записи в revoked.
  UPDATE public.media_keys
  SET status = 'revoking',
      revoke_after = now(),
      updated_at = now()
  WHERE scope = p_scope AND subject_id = p_target_id
    AND status = 'draft'
    AND created_at < now() - interval '1 hour';

  INSERT INTO public.media_keys (
    id, scope, subject_id, owner_id, media_id, version, bucket, path, status
  ) VALUES (
    _key_id, p_scope, p_target_id, _uid, _media_id, _version, 'avatars', _path, 'draft'
  );

  RETURN jsonb_build_object(
    'scope', p_scope,
    'target_id', p_target_id,
    'media_id', _media_id,
    'key_id', _key_id,
    'version', _version,
    'path', _path,
    'bucket', 'avatars',
    'wrap_key_id', _wrap.key_id,
    'wrap_public_key', _wrap.public_key,
    'algorithm', 'AES-256-GCM'
  );
END;
$$;
REVOKE ALL ON FUNCTION public.begin_avatar_update(TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.begin_avatar_update(TEXT, UUID) TO authenticated, service_role;

-- ─── 8. register_media_key: только Edge Function (service_role) ──────
CREATE OR REPLACE FUNCTION public.register_media_key(
  p_actor_id    UUID,
  p_key_id      UUID,
  p_media_id    UUID,
  p_wrapped_dek TEXT,
  p_wrap_key_id UUID,
  p_nonce       TEXT DEFAULT NULL,
  p_mime        TEXT DEFAULT NULL,
  p_wrap_format SMALLINT DEFAULT 1
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  _rec RECORD;
BEGIN
  IF p_actor_id IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;
  IF p_key_id IS NULL OR p_media_id IS NULL THEN
    RAISE EXCEPTION 'key_id and media_id are required';
  END IF;
  IF p_wrapped_dek IS NULL OR p_wrapped_dek = '' OR p_wrapped_dek NOT LIKE '{%' THEN
    RAISE EXCEPTION 'wrapped_dek must be a non-empty JSON object';
  END IF;
  IF p_wrap_key_id IS NULL THEN
    RAISE EXCEPTION 'wrap_key_id is required';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.media_wrap_keys w
    WHERE w.key_id = p_wrap_key_id AND w.active
  ) THEN
    RAISE EXCEPTION 'wrap_key_id is not an active media wrap key';
  END IF;
  -- Защита от рассинхрона: обёрнутый DEK должен ссылаться на тот же ключ.
  IF COALESCE((p_wrapped_dek::jsonb) ->> 'wrap_key_id', '') <> p_wrap_key_id::text THEN
    RAISE EXCEPTION 'wrapped_dek.wrap_key_id mismatch';
  END IF;

  SELECT mk.* INTO _rec
  FROM public.media_keys mk
  WHERE mk.id = p_key_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Media key draft not found';
  END IF;
  IF _rec.media_id <> p_media_id THEN
    RAISE EXCEPTION 'media_id mismatch for draft';
  END IF;
  IF _rec.status <> 'draft' THEN
    RAISE EXCEPTION 'Media key is not a draft';
  END IF;
  IF _rec.owner_id <> p_actor_id THEN
    RAISE EXCEPTION 'Only draft owner can register media key';
  END IF;
  IF NOT public._media_can_manage(_rec.scope, _rec.subject_id, p_actor_id) THEN
    RAISE EXCEPTION 'Not allowed to manage avatar for this target';
  END IF;

  UPDATE public.media_keys
  SET wrapped_dek    = p_wrapped_dek,
      wrap_key_id    = p_wrap_key_id,
      wrap_format    = COALESCE(p_wrap_format, 1),
      nonce          = COALESCE(p_nonce, nonce),
      mime           = COALESCE(p_mime, mime),
      updated_at     = now()
  WHERE id = p_key_id;

  RETURN jsonb_build_object(
    'key_id', p_key_id,
    'media_id', p_media_id,
    'scope', _rec.scope,
    'target_id', _rec.subject_id,
    'version', _rec.version,
    'path', _rec.path
  );
END;
$$;
REVOKE ALL ON FUNCTION public.register_media_key(UUID, UUID, UUID, TEXT, UUID, TEXT, TEXT, SMALLINT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.register_media_key(UUID, UUID, UUID, TEXT, UUID, TEXT, TEXT, SMALLINT) TO service_role;

-- ─── 9. commit_avatar_update: атомарная публикация версии ────────────
CREATE OR REPLACE FUNCTION public.commit_avatar_update(
  p_scope              TEXT,
  p_target_id          UUID,
  p_media_id           UUID,
  p_encrypted_metadata TEXT DEFAULT NULL,
  p_metadata_nonce     TEXT DEFAULT NULL,
  p_sender_pub         TEXT DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  _uid        UUID;
  _published  BIGINT := 0;
  _published_media UUID;
  _rec        RECORD;
  _old        RECORD;
  _roll       RECORD;
  _meta_nonce TEXT;
  _result     JSONB;
BEGIN
  SELECT auth.uid() INTO _uid;
  IF _uid IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;

  IF p_scope IS NULL OR p_scope NOT IN ('profile', 'group') THEN
    RAISE EXCEPTION 'Invalid media scope';
  END IF;

  SELECT * INTO _roll FROM public.media_rollout WHERE id = true;
  IF FOUND AND NOT COALESCE(_roll.v2_write_enabled, true) THEN
    RAISE EXCEPTION 'Shield Media v2 writes are disabled';
  END IF;

  IF p_scope = 'profile' THEN
    IF p_target_id <> _uid THEN
      RAISE EXCEPTION 'Only profile owner can commit avatar';
    END IF;
    SELECT p.avatar_version, p.avatar_media_id INTO _published, _published_media
    FROM public.profiles p WHERE p.id = p_target_id FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Profile not found';
    END IF;
  ELSE
    IF NOT public._media_can_manage('group', p_target_id, _uid) THEN
      RAISE EXCEPTION 'Only group owner or admin can update avatar';
    END IF;
    SELECT g.avatar_version, g.avatar_media_id INTO _published, _published_media
    FROM public.groups g WHERE g.id = p_target_id FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Group not found';
    END IF;
    IF p_encrypted_metadata IS NULL OR p_encrypted_metadata = ''
       OR p_metadata_nonce IS NULL OR p_metadata_nonce = '' THEN
      RAISE EXCEPTION 'encrypted_metadata and metadata_nonce are required for group avatar commit';
    END IF;
  END IF;

  SELECT mk.* INTO _rec
  FROM public.media_keys mk
  WHERE mk.scope = p_scope
    AND mk.subject_id = p_target_id
    AND mk.media_id = p_media_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Avatar draft not found';
  END IF;

  IF _rec.status = 'active' AND _rec.version = _published AND _published_media = _rec.media_id THEN
    -- Идемпотентный повтор уже успешного commit (ответ мог потеряться в сети).
    RETURN jsonb_build_object(
      'scope', _rec.scope,
      'target_id', _rec.subject_id,
      'version', _rec.version,
      'avatar_version', _rec.version,
      'media_id', _rec.media_id,
      'avatar_media_id', _rec.media_id,
      'key_id', _rec.id,
      'avatar_key_id', _rec.id,
      'path', _rec.path,
      'avatar_storage_path', _rec.path,
      'bucket', _rec.bucket,
      'nonce', _rec.nonce,
      'avatar_nonce', _rec.nonce,
      'mime', _rec.mime,
      'avatar_mime', _rec.mime,
      'algorithm', _rec.algorithm,
      'format', 2
    );
  END IF;

  IF _rec.status <> 'draft' THEN
    RAISE EXCEPTION 'Media key is not an active draft (status=%)', _rec.status;
  END IF;
  IF _rec.owner_id <> _uid AND NOT public._media_can_manage(_rec.scope, _rec.subject_id, _uid) THEN
    RAISE EXCEPTION 'Not allowed to commit this media key';
  END IF;
  IF _rec.wrapped_dek IS NULL OR _rec.wrapped_dek = '' OR _rec.wrap_key_id IS NULL THEN
    RAISE EXCEPTION 'Draft media key is not registered';
  END IF;
  IF _rec.nonce IS NULL OR _rec.nonce = '' OR _rec.mime IS NULL OR _rec.mime = '' THEN
    RAISE EXCEPTION 'Draft media key metadata is incomplete';
  END IF;

  -- Stale/проигравший гонку draft отклоняется: версия не может быть ниже
  -- уже опубликованной или равной ей с другим media_id.
  IF _rec.version <= _published THEN
    RAISE EXCEPTION 'Stale avatar draft: version % <= published %', _rec.version, _published;
  END IF;

  -- Объект обязан существовать в приватном bucket по immutable-пути.
  IF NOT EXISTS (
    SELECT 1 FROM storage.objects so
    WHERE so.bucket_id = _rec.bucket AND so.name = _rec.path
  ) THEN
    RAISE EXCEPTION 'Uploaded media object not found in storage';
  END IF;

  -- Разрешаем запись защищённых avatar-колонок только этому RPC.
  PERFORM set_config('echo.media_v2_rpc', 'on', true);

  -- Старая активная версия уходит в grace-period (не выдаётся клиентам,
  -- объект удалит фоновая задача после revoke_after).
  UPDATE public.media_keys
  SET status = 'revoking',
      revoke_after = now() + interval '15 minutes',
      updated_at = now()
  WHERE scope = p_scope AND subject_id = p_target_id
    AND status = 'active' AND id <> _rec.id;

  -- Более старые проигравшие draft'ы больше нельзя будет опубликовать.
  UPDATE public.media_keys
  SET status = 'revoked', updated_at = now()
  WHERE scope = p_scope AND subject_id = p_target_id
    AND status = 'draft' AND id <> _rec.id AND version < _rec.version;

  UPDATE public.media_keys
  SET status = 'active', committed_at = now(), updated_at = now()
  WHERE id = _rec.id;

  IF p_scope = 'profile' THEN
    UPDATE public.profiles
    SET avatar_version      = _rec.version,
        avatar_media_id     = _rec.media_id,
        avatar_key_id       = _rec.id,
        avatar_format       = 2,
        avatar_storage_path = _rec.path,
        avatar_nonce        = _rec.nonce,
        avatar_mime         = _rec.mime,
        avatar_url          = NULL
    WHERE id = p_target_id;
  ELSE
    UPDATE public.groups
    SET avatar_version      = _rec.version,
        avatar_media_id     = _rec.media_id,
        avatar_key_id       = _rec.id,
        avatar_format       = 2,
        encrypted_metadata  = p_encrypted_metadata,
        metadata_nonce      = p_metadata_nonce,
        metadata_sender_pub = NULLIF(p_sender_pub, '')
    WHERE id = p_target_id;
  END IF;

  PERFORM set_config('echo.media_v2_rpc', '', true);

  _result := jsonb_build_object(
    'scope', _rec.scope,
    'target_id', _rec.subject_id,
    'version', _rec.version,
    'avatar_version', _rec.version,
    'media_id', _rec.media_id,
    'avatar_media_id', _rec.media_id,
    'key_id', _rec.id,
    'avatar_key_id', _rec.id,
    'path', _rec.path,
    'avatar_storage_path', _rec.path,
    'bucket', _rec.bucket,
    'nonce', _rec.nonce,
    'avatar_nonce', _rec.nonce,
    'mime', _rec.mime,
    'avatar_mime', _rec.mime,
    'algorithm', _rec.algorithm,
    'format', 2
  );

  -- Realtime: публикуем ТОЛЬКО { scope, id, version } (без метаданных/ключей).
  BEGIN
    IF EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'send' AND pronamespace = 'realtime'::regnamespace) THEN
      PERFORM realtime.send(
        jsonb_build_object('scope', _rec.scope, 'id', _rec.subject_id, 'version', _rec.version),
        'version',
        'media:avatars',
        false
      );
    END IF;
  EXCEPTION WHEN OTHERS THEN
    -- Realtime не должен откатывать успешный commit.
    NULL;
  END;

  RETURN _result;
END;
$$;
REVOKE ALL ON FUNCTION public.commit_avatar_update(TEXT, UUID, UUID, TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.commit_avatar_update(TEXT, UUID, UUID, TEXT, TEXT, TEXT) TO authenticated, service_role;

-- ─── 10. release_media_key: только актуальная активная версия ────────
CREATE OR REPLACE FUNCTION public.release_media_key(
  p_actor_id  UUID,
  p_scope     TEXT,
  p_target_id UUID,
  p_key_id    UUID
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  _rec      RECORD;
  _cur_ver  BIGINT;
  _cur_key  UUID;
  _cur_media UUID;
BEGIN
  IF p_actor_id IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;
  IF p_scope IS NULL OR p_scope NOT IN ('profile', 'group') THEN
    RAISE EXCEPTION 'Invalid media scope';
  END IF;

  IF p_scope = 'profile' THEN
    SELECT p.avatar_version, p.avatar_key_id, p.avatar_media_id
      INTO _cur_ver, _cur_key, _cur_media
    FROM public.profiles p WHERE p.id = p_target_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Profile not found';
    END IF;
  ELSE
    -- Удалённый участник ключ не получает.
    IF NOT public._media_is_group_member(p_target_id, p_actor_id) THEN
      RAISE EXCEPTION 'Not a group member';
    END IF;
    SELECT g.avatar_version, g.avatar_key_id, g.avatar_media_id
      INTO _cur_ver, _cur_key, _cur_media
    FROM public.groups g WHERE g.id = p_target_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Group not found';
    END IF;
  END IF;

  SELECT mk.* INTO _rec
  FROM public.media_keys mk
  WHERE mk.id = p_key_id
    AND mk.scope = p_scope
    AND mk.subject_id = p_target_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Media key not found';
  END IF;

  IF _rec.status <> 'active' THEN
    RAISE EXCEPTION 'Media key is not active';
  END IF;
  IF _rec.version <> _cur_ver OR _rec.id <> _cur_key OR _rec.media_id <> _cur_media THEN
    RAISE EXCEPTION 'Media key is not the current version';
  END IF;
  IF _rec.wrapped_dek IS NULL OR _rec.wrap_key_id IS NULL THEN
    RAISE EXCEPTION 'Media key has no wrapped DEK';
  END IF;

  RETURN jsonb_build_object(
    'key_id', _rec.id,
    'media_id', _rec.media_id,
    'scope', _rec.scope,
    'target_id', _rec.subject_id,
    'version', _rec.version,
    'bucket', _rec.bucket,
    'path', _rec.path,
    'nonce', _rec.nonce,
    'mime', _rec.mime,
    'algorithm', _rec.algorithm,
    'wrapped_dek', _rec.wrapped_dek,
    'wrap_key_id', _rec.wrap_key_id
  );
END;
$$;
REVOKE ALL ON FUNCTION public.release_media_key(UUID, TEXT, UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.release_media_key(UUID, TEXT, UUID, UUID) TO service_role;

-- ─── 11. Фоновая зачистка отозванных объектов (после grace period) ───
-- Удаление объекта из Storage должно идти через Storage API (он удаляет и
-- метаданные storage.objects, и реальный файл в S3). Поэтому cleanup разделён
-- на два RPC, которые вызывает Edge Function `media-cleanup` с service_role:
--   1) media_cleanup_claim_keys — выдаёт пачку просроченных ключей и ставит
--      им lease (revoke_after = now() + 10 минут), чтобы параллельные запуски
--      не обрабатывали одни и те же пути;
--   2) media_cleanup_finish_keys — помечает ключи revoked ПОСЛЕ успешного
--      storage.remove. Если удаление не удалось, ключ остаётся revoking и
--      будет повторён после истечения lease.
DROP FUNCTION IF EXISTS public.media_cleanup_revoked_keys(INT);

CREATE OR REPLACE FUNCTION public.media_cleanup_claim_keys(
  p_limit INT DEFAULT 100
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  _rec RECORD;
  _out JSONB := '[]'::jsonb;
BEGIN
  FOR _rec IN
    SELECT mk.id, mk.bucket, mk.path
    FROM public.media_keys mk
    WHERE (
        mk.status = 'revoking'
        AND mk.revoke_after IS NOT NULL
        AND mk.revoke_after <= now()
      )
      OR (
        -- Черновик, который так и не был опубликован (объект мог успеть
        -- загрузиться, а register/commit — нет).
        mk.status = 'draft'
        AND mk.created_at < now() - interval '1 hour'
      )
    ORDER BY COALESCE(mk.revoke_after, mk.created_at) ASC
    LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 100), 500))
    FOR UPDATE SKIP LOCKED
  LOOP
    UPDATE public.media_keys
    SET status = 'revoking',
        revoke_after = now() + interval '10 minutes',
        updated_at = now()
    WHERE id = _rec.id;

    _out := _out || jsonb_build_array(
      jsonb_build_object(
        'id', _rec.id,
        'bucket', _rec.bucket,
        'path', _rec.path
      )
    );
  END LOOP;
  RETURN _out;
END;
$$;
REVOKE ALL ON FUNCTION public.media_cleanup_claim_keys(INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.media_cleanup_claim_keys(INT) TO service_role;

CREATE OR REPLACE FUNCTION public.media_cleanup_finish_keys(
  p_ids UUID[]
) RETURNS INT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  _count INT := 0;
BEGIN
  IF p_ids IS NULL OR cardinality(p_ids) = 0 THEN
    RETURN 0;
  END IF;

  UPDATE public.media_keys
  SET status = 'revoked', updated_at = now()
  WHERE id = ANY(p_ids) AND status = 'revoking';
  GET DIAGNOSTICS _count = ROW_COUNT;
  RETURN _count;
END;
$$;
REVOKE ALL ON FUNCTION public.media_cleanup_finish_keys(UUID[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.media_cleanup_finish_keys(UUID[]) TO service_role;

-- ─── 12. Rollout management (service_role / SQL editor) ──────────────
CREATE OR REPLACE FUNCTION public.media_set_rollout(
  p_v2_write_enabled BOOLEAN DEFAULT true,
  p_v1_write_blocked BOOLEAN DEFAULT false
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  INSERT INTO public.media_rollout (id, v2_write_enabled, v1_write_blocked, updated_at)
  VALUES (true, COALESCE(p_v2_write_enabled, true), COALESCE(p_v1_write_blocked, false), now())
  ON CONFLICT (id) DO UPDATE
  SET v2_write_enabled = EXCLUDED.v2_write_enabled,
      v1_write_blocked = EXCLUDED.v1_write_blocked,
      updated_at = now();
  RETURN (SELECT to_jsonb(r) FROM public.media_rollout r WHERE r.id = true);
END;
$$;
REVOKE ALL ON FUNCTION public.media_set_rollout(BOOLEAN, BOOLEAN) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.media_set_rollout(BOOLEAN, BOOLEAN) TO service_role;

-- ─── 13. Запрет прямой записи avatar-колонок / v1 после cutover ──────
CREATE OR REPLACE FUNCTION public.guard_avatar_write_v2()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  _v2_rpc    BOOLEAN := current_setting('echo.media_v2_rpc', true) = 'on';
  _block_v1  BOOLEAN := false;
  _roll      RECORD;
BEGIN
  IF _v2_rpc THEN
    RETURN NEW;
  END IF;

  SELECT * INTO _roll FROM public.media_rollout WHERE id = true;
  IF FOUND THEN
    _block_v1 := COALESCE(_roll.v1_write_blocked, false);
  END IF;

  IF TG_TABLE_NAME = 'profiles' THEN
    IF NEW.avatar_version IS DISTINCT FROM OLD.avatar_version
       OR NEW.avatar_media_id IS DISTINCT FROM OLD.avatar_media_id
       OR NEW.avatar_key_id IS DISTINCT FROM OLD.avatar_key_id
       OR NEW.avatar_format IS DISTINCT FROM OLD.avatar_format THEN
      RAISE EXCEPTION 'Shield Media v2: avatar pointer columns are managed by commit_avatar_update';
    END IF;
    IF NEW.avatar_url IS DISTINCT FROM OLD.avatar_url
       OR NEW.avatar_storage_path IS DISTINCT FROM OLD.avatar_storage_path
       OR NEW.avatar_nonce IS DISTINCT FROM OLD.avatar_nonce
       OR NEW.avatar_mime IS DISTINCT FROM OLD.avatar_mime THEN
      IF _block_v1 THEN
        RAISE EXCEPTION 'Требуется обновление приложения (Shield Media v2): запись v1-аватара отключена';
      END IF;
    END IF;
  ELSIF TG_TABLE_NAME = 'groups' THEN
    IF NEW.avatar_version IS DISTINCT FROM OLD.avatar_version
       OR NEW.avatar_media_id IS DISTINCT FROM OLD.avatar_media_id
       OR NEW.avatar_key_id IS DISTINCT FROM OLD.avatar_key_id
       OR NEW.avatar_format IS DISTINCT FROM OLD.avatar_format THEN
      RAISE EXCEPTION 'Shield Media v2: avatar pointer columns are managed by commit_avatar_update';
    END IF;
    IF _block_v1 AND (
         NEW.encrypted_metadata IS DISTINCT FROM OLD.encrypted_metadata
         OR NEW.metadata_nonce IS DISTINCT FROM OLD.metadata_nonce
         OR NEW.metadata_sender_pub IS DISTINCT FROM OLD.metadata_sender_pub
       ) THEN
      -- После cutover метаданные группы меняются только новым клиентом
      -- через group_update_metadata(..., p_v2 => true). Старый клиент
      -- (и прямой UPDATE) получает явную ошибку.
      RAISE EXCEPTION 'Требуется обновление приложения (Shield Media v2)';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_profiles_avatar_guard_v2 ON public.profiles;
CREATE TRIGGER trg_profiles_avatar_guard_v2
  BEFORE UPDATE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.guard_avatar_write_v2();

DROP TRIGGER IF EXISTS trg_groups_avatar_guard_v2 ON public.groups;
CREATE TRIGGER trg_groups_avatar_guard_v2
  BEFORE UPDATE ON public.groups
  FOR EACH ROW EXECUTE FUNCTION public.guard_avatar_write_v2();

-- group_update_metadata: добавляем p_v2 (новый клиент передаёт true).
-- Старый 4-аргументный вызов после cutover получает явную ошибку
-- «Требуется обновление».
DROP FUNCTION IF EXISTS public.group_update_metadata(UUID, TEXT, TEXT, TEXT);
DROP FUNCTION IF EXISTS public.group_update_metadata(UUID, TEXT, TEXT, TEXT, BOOLEAN);
CREATE OR REPLACE FUNCTION public.group_update_metadata(
  p_group_id                 UUID,
  p_encrypted_metadata       TEXT,
  p_metadata_nonce           TEXT,
  p_sender_pub               TEXT,
  p_v2                       BOOLEAN DEFAULT false,
  p_expected_avatar_version  BIGINT  DEFAULT NULL
) RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  _uid     UUID;
  _role    TEXT;
  _roll    RECORD;
  _cur_ver BIGINT;
BEGIN
  SELECT auth.uid() INTO _uid;
  IF _uid IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;

  SELECT * INTO _roll FROM public.media_rollout WHERE id = true;
  IF FOUND AND COALESCE(_roll.v1_write_blocked, false) AND NOT COALESCE(p_v2, false) THEN
    RAISE EXCEPTION 'Требуется обновление приложения (Shield Media v2)';
  END IF;

  IF p_encrypted_metadata IS NULL OR p_encrypted_metadata = ''
     OR p_metadata_nonce IS NULL OR p_metadata_nonce = '' THEN
    RAISE EXCEPTION 'encrypted_metadata and metadata_nonce must not be empty';
  END IF;

  SELECT g.avatar_version INTO _cur_ver
  FROM public.groups g WHERE g.id = p_group_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Group not found';
  END IF;

  -- Текстовая правка не должна перезаписывать запечатанный blob аватара,
  -- если параллельно на другом устройстве уже опубликована новая версия.
  IF COALESCE(p_v2, false)
     AND p_expected_avatar_version IS NOT NULL
     AND _cur_ver IS DISTINCT FROM p_expected_avatar_version THEN
    RAISE EXCEPTION 'Group avatar changed on another device (expected %, current %)',
      p_expected_avatar_version, _cur_ver;
  END IF;

  IF COALESCE(p_v2, false) THEN
    PERFORM set_config('echo.media_v2_rpc', 'on', true);
  END IF;

  SELECT gm.role INTO _role
  FROM public.group_members gm
  WHERE gm.group_id = p_group_id AND gm.user_id = _uid;

  IF _role IS NULL THEN
    RAISE EXCEPTION 'Not a group member';
  END IF;
  IF _role NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'Only owner or admin can update group metadata';
  END IF;

  UPDATE public.groups
  SET encrypted_metadata  = p_encrypted_metadata,
      metadata_nonce      = p_metadata_nonce,
      metadata_sender_pub = NULLIF(p_sender_pub, '')
  WHERE id = p_group_id;

  IF COALESCE(p_v2, false) THEN
    PERFORM set_config('echo.media_v2_rpc', '', true);
  END IF;

  RETURN p_group_id;
END;
$$;
REVOKE ALL ON FUNCTION public.group_update_metadata(UUID, TEXT, TEXT, TEXT, BOOLEAN, BIGINT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.group_update_metadata(UUID, TEXT, TEXT, TEXT, BOOLEAN, BIGINT) TO authenticated, service_role;

-- ─── 14. RPC чтения актуальных серверных метаданных аватара ──────────
-- Нужен клиентам для сверки/ленивого чтения актуального path/nonce/mime
-- (в т.ч. для групп, где метаданные запечатаны). Возвращает только
-- публичные метаданные, без wrapped_dek.
CREATE OR REPLACE FUNCTION public.get_avatar_media_meta(
  p_scope     TEXT,
  p_target_id UUID
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  _uid UUID;
  _ver BIGINT;
  _key UUID;
  _media UUID;
  _rec RECORD;
BEGIN
  SELECT auth.uid() INTO _uid;
  IF _uid IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;
  IF p_scope IS NULL OR p_scope NOT IN ('profile', 'group') THEN
    RAISE EXCEPTION 'Invalid media scope';
  END IF;

  IF p_scope = 'profile' THEN
    SELECT p.avatar_version, p.avatar_key_id, p.avatar_media_id
      INTO _ver, _key, _media
    FROM public.profiles p WHERE p.id = p_target_id;
  ELSE
    IF NOT public._media_is_group_member(p_target_id, _uid) THEN
      RAISE EXCEPTION 'Not a group member';
    END IF;
    SELECT g.avatar_version, g.avatar_key_id, g.avatar_media_id
      INTO _ver, _key, _media
    FROM public.groups g WHERE g.id = p_target_id;
  END IF;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Target not found';
  END IF;
  IF _ver IS NULL OR _ver <= 0 OR _key IS NULL THEN
    RETURN jsonb_build_object('scope', p_scope, 'target_id', p_target_id, 'version', 0, 'format', 1);
  END IF;

  SELECT mk.* INTO _rec FROM public.media_keys mk WHERE mk.id = _key;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('scope', p_scope, 'target_id', p_target_id, 'version', 0, 'format', 1);
  END IF;

  RETURN jsonb_build_object(
    'scope', p_scope,
    'target_id', p_target_id,
    'version', _rec.version,
    'avatar_version', _rec.version,
    'media_id', _rec.media_id,
    'avatar_media_id', _rec.media_id,
    'key_id', _rec.id,
    'avatar_key_id', _rec.id,
    'path', _rec.path,
    'bucket', _rec.bucket,
    'nonce', _rec.nonce,
    'mime', _rec.mime,
    'algorithm', _rec.algorithm,
    'format', 2
  );
END;
$$;
REVOKE ALL ON FUNCTION public.get_avatar_media_meta(TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_avatar_media_meta(TEXT, UUID) TO authenticated, service_role;

-- ─── 15. Realtime broadcast topic «media:avatars» ────────────────────
-- События шлёт commit_avatar_update через realtime.send(...,
-- 'media:avatars', false). Клиент подписывается на broadcast-событие
-- 'version' и получает только { scope, id, version }.

-- Комментарий по выкату:
--   1) Применить эту миграцию (v1_write_blocked = false по умолчанию).
--   2) Вставить публичный ключ обёртки:
--        INSERT INTO public.media_wrap_keys(key_id, public_key) VALUES (...);
--      и прописать приватные ключи в Edge Function env MEDIA_WRAP_KEYS
--      как JSON {"<key_id>": "<base64 X25519 secret>"}.
--   3) Задеплоить Edge Functions register-media-key / release-media-key.
--   4) Выкатить клиент, читающий v2 + v1(legacy).
--   5) Лениво переопубликовать v1-аватары (клиент владельца делает это сам).
--   6) После миграции: SELECT public.media_set_rollout(true, true);
--      (старые клиенты получают «Требуется обновление приложения»).
--   7) Периодически (cron / ручной запуск с service_role JWT):
--        POST /functions/v1/media-cleanup
--      Edge Function сама удалит объекты через Storage API после grace-period.
