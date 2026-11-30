-- ════════════════════════════════════════════════════════════════════
-- Echo: синхронизация групп между устройствами одного аккаунта
--
-- Проблема: пакет ключей создателю в group_key_mailbox не клался
-- (контракт create-group запрещал пакет для creator). Сид жил только
-- в локальном кэше устройства, где группа создана, поэтому на втором
-- устройстве того же аккаунта buildGroupChats не мог открыть ключи и
-- группа не появлялась в списке чатов.
--
-- Что делает миграция:
--   1. create_group_atomic разрешает пакет для создателя (self-packet).
--      Все устройства аккаунта деривируют один и тот же X25519-ключ из
--      мнемоники, поэтому self-packet открывается на любом из них.
--   2. group_put_key_packet(p_group_id, payload, nonce, sender_pub) —
--      участник может положить/обновить СВОЙ пакет. Нужно для групп,
--      созданных до этого изменения: устройство, у которого ключи уже
--      есть локально, досылает self-packet, и остальные устройства
--      подхватывают группу.
--   3. group_key_mailbox добавлен в realtime-публикацию: второе
--      устройство перечитывает список чатов, как только пакет появился.
--
-- Безопасность: писать можно только свой пакет и только в группу, где
-- пользователь состоит; чужие пакеты не читаются (RLS 0010).
-- ════════════════════════════════════════════════════════════════════

-- 1. Создание группы: разрешаем пакет ключей для создателя.
--    Тело — как в 0018, убрана только проверка
--    «key packet for creator is not allowed».
CREATE OR REPLACE FUNCTION public.create_group_atomic(
  p_group_id           UUID,
  p_encrypted_metadata TEXT,
  p_metadata_nonce     TEXT,
  p_is_ultra_private   BOOLEAN,
  p_member_ids         UUID[],
  p_key_user_ids       UUID[],
  p_key_payloads       TEXT[],
  p_key_nonces         TEXT[]
) RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  _creator    UUID;
  _member_cnt INT;
  _key_cnt    INT;
  _limit      INT;
  _sender_pub TEXT;
BEGIN
  SELECT auth.uid() INTO _creator;
  IF _creator IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;

  IF p_is_ultra_private THEN
    RAISE EXCEPTION 'Ultra-private groups not yet supported';
  END IF;
  _limit := 5000;

  _member_cnt := COALESCE(array_length(p_member_ids, 1), 0);
  IF _member_cnt = 0 THEN
    RAISE EXCEPTION 'members must not be empty';
  END IF;
  IF EXISTS (SELECT 1 FROM unnest(p_member_ids) AS m(uid) WHERE m.uid IS NULL) THEN
    RAISE EXCEPTION 'members must not contain null';
  END IF;
  IF NOT (_creator = ANY (p_member_ids)) THEN
    RAISE EXCEPTION 'creator must be included in members';
  END IF;
  IF _member_cnt > _limit THEN
    RAISE EXCEPTION 'Group member limit exceeded: % > %', _member_cnt, _limit;
  END IF;

  -- Приватность: создатель не может добавить того, кто это запретил.
  IF EXISTS (
    SELECT 1 FROM unnest(p_member_ids) AS m(uid)
    WHERE m.uid <> _creator
      AND NOT public.can_invite_to_group(_creator, m.uid)
  ) THEN
    RAISE EXCEPTION 'Group invite blocked by recipient privacy';
  END IF;

  _key_cnt := COALESCE(array_length(p_key_user_ids, 1), 0);
  IF _key_cnt != COALESCE(array_length(p_key_payloads, 1), 0)
     OR _key_cnt != COALESCE(array_length(p_key_nonces, 1), 0) THEN
    RAISE EXCEPTION 'encrypted_keys arrays length mismatch';
  END IF;

  IF EXISTS (
    SELECT 1 FROM unnest(p_key_user_ids) AS k(uid)
    WHERE k.uid NOT IN (SELECT unnest(p_member_ids))
  ) THEN
    RAISE EXCEPTION 'key recipient is not a group member';
  END IF;

  IF p_encrypted_metadata IS NULL OR p_encrypted_metadata = ''
     OR p_metadata_nonce IS NULL OR p_metadata_nonce = '' THEN
    RAISE EXCEPTION 'encrypted_metadata and metadata_nonce must not be empty';
  END IF;
  IF EXISTS (
    SELECT 1 FROM unnest(p_key_payloads) AS p(payload)
    WHERE p.payload IS NULL OR p.payload = ''
  ) OR EXISTS (
    SELECT 1 FROM unnest(p_key_nonces) AS n(nonce)
    WHERE n.nonce IS NULL OR n.nonce = ''
  ) THEN
    RAISE EXCEPTION 'encrypted key packets must not be empty';
  END IF;

  -- Пакеты запечатал вызывающий (создатель): его публичный ключ нужен
  -- получателям для DH. Для self-packet отправитель и получатель — он же.
  SELECT p.public_key INTO _sender_pub
  FROM public.profiles p
  WHERE p.id = _creator;

  IF _sender_pub IS NULL OR _sender_pub = '' THEN
    RAISE EXCEPTION 'Creator public key not found';
  END IF;

  INSERT INTO public.groups (id, creator_id, encrypted_metadata, metadata_nonce, is_ultra_private)
  VALUES (p_group_id, _creator, p_encrypted_metadata, p_metadata_nonce, p_is_ultra_private);

  INSERT INTO public.group_members (group_id, user_id, role)
  SELECT p_group_id, m.uid,
         CASE WHEN m.uid = _creator THEN 'owner' ELSE 'member' END
  FROM unnest(p_member_ids) AS m(uid);

  IF _key_cnt > 0 THEN
    INSERT INTO public.group_key_mailbox (group_id, user_id, encrypted_payload, nonce, sender_pub)
    SELECT p_group_id, k.uid, k.payload, k.nonce, _sender_pub
    FROM unnest(p_key_user_ids, p_key_payloads, p_key_nonces) AS k(uid, payload, nonce);
  END IF;

  RETURN p_group_id;
END;
$$;

REVOKE ALL ON FUNCTION public.create_group_atomic(UUID, TEXT, TEXT, BOOLEAN, UUID[], UUID[], TEXT[], TEXT[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_group_atomic(UUID, TEXT, TEXT, BOOLEAN, UUID[], UUID[], TEXT[], TEXT[]) TO authenticated, service_role;

-- 2. Свой пакет ключей: устройство с локальными ключами досылает
--    self-packet, чтобы группа появилась на остальных устройствах.
CREATE OR REPLACE FUNCTION public.group_put_key_packet(
  p_group_id          UUID,
  p_encrypted_payload TEXT,
  p_nonce             TEXT,
  p_sender_pub        TEXT
) RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  _uid UUID;
BEGIN
  SELECT auth.uid() INTO _uid;
  IF _uid IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;

  IF p_group_id IS NULL
     OR p_encrypted_payload IS NULL OR p_encrypted_payload = ''
     OR p_nonce IS NULL OR p_nonce = '' THEN
    RAISE EXCEPTION 'encrypted key packet must not be empty';
  END IF;
  IF p_sender_pub IS NULL OR p_sender_pub = '' THEN
    RAISE EXCEPTION 'sender public key not found';
  END IF;

  -- Только участник группы может писать пакет — и только себе.
  IF NOT EXISTS (
    SELECT 1 FROM public.group_members gm
    WHERE gm.group_id = p_group_id AND gm.user_id = _uid
  ) THEN
    RAISE EXCEPTION 'Not a group member';
  END IF;

  INSERT INTO public.group_key_mailbox (group_id, user_id, encrypted_payload, nonce, sender_pub)
  VALUES (p_group_id, _uid, p_encrypted_payload, p_nonce, p_sender_pub)
  ON CONFLICT (group_id, user_id) DO UPDATE
    SET encrypted_payload = EXCLUDED.encrypted_payload,
        nonce             = EXCLUDED.nonce,
        sender_pub        = EXCLUDED.sender_pub;

  RETURN TRUE;
END;
$$;

REVOKE ALL ON FUNCTION public.group_put_key_packet(UUID, TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.group_put_key_packet(UUID, TEXT, TEXT, TEXT) TO authenticated, service_role;

-- 3. Размер группы. RLS group_members отдаёт только свою строку, поэтому
--    клиентский COUNT(*) по group_members всегда давал 1. Считаем на
--    сервере и только для групп, где вызывающий состоит (иначе по чужим
--    UUID можно было бы узнать размер любой группы).
CREATE OR REPLACE FUNCTION public.group_member_counts(p_group_ids UUID[])
RETURNS TABLE (group_id UUID, member_count INT)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public
AS $$
  SELECT gm.group_id, COUNT(*)::INT
  FROM public.group_members gm
  WHERE gm.group_id = ANY (p_group_ids)
    AND EXISTS (
      SELECT 1 FROM public.group_members me
      WHERE me.group_id = gm.group_id
        AND me.user_id = auth.uid()
    )
  GROUP BY gm.group_id;
$$;

REVOKE ALL ON FUNCTION public.group_member_counts(UUID[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.group_member_counts(UUID[]) TO authenticated, service_role;

-- 4. Realtime: пакет ключей появился/обновился → второе устройство
--    перечитывает список чатов. RLS отдаёт только свои строки.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime'
        AND schemaname = 'public' AND tablename = 'group_key_mailbox'
    ) THEN
      ALTER PUBLICATION supabase_realtime ADD TABLE public.group_key_mailbox;
    END IF;
  END IF;
END $$;
