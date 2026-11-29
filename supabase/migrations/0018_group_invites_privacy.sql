-- ════════════════════════════════════════════════════════════════════
-- Echo: приглашения в группы + приватность «кто может меня добавить»
--
-- Что появляется:
--   1. profiles.group_invite_policy — 'everyone' | 'contacts' | 'nobody'
--      (по умолчанию 'contacts' — защита от фрода).
--   2. RPC set_group_invite_policy(p_policy) — меняет политику только себе.
--   3. user_contacts + save_contact/remove_contact — сохранённые контакты
--      (пока вручную; в следующей итерации — синхронизация телефонной книги).
--   4. is_mutual_contact(a, b) — «взаимный контакт» = оба сохранили друг друга.
--   5. can_invite_to_group(inviter, invitee) — серверная проверка политики.
--   6. group_invite_check(p_user_ids) — пакетная проверка для UI (кого можно
--      выбрать в список приглашённых).
--   7. create_group_atomic(...) — теперь проверяет политику каждого
--      приглашённого и сохраняет sender_pub пакета ключей.
--   8. group_add_members(...) — добавление участников в уже существующую
--      группу (ключи пакуются тем, кто добавляет; получатель узнаёт его
--      публичный ключ из group_key_mailbox.sender_pub).
--   9. group_key_mailbox.sender_pub — чей ключ использован для DH. Раньше
--      пакеты всегда паковал создатель, поэтому клиент брал profiles
--      создателя. Теперь добавлять может любой участник, и без sender_pub
--      получатель не смог бы открыть пакет.
--
-- Безопасность:
--   * Политику проверяет ТОЛЬКО сервер (SECURITY DEFINER), клиентская
--     фильтрация — лишь UX. Прямой INSERT в group_members по-прежнему
--     закрыт RLS.
--   * Никаких прав на запись в группы/контакты не выдаём: запись идёт
--     через RPC, клиент читает только свой список контактов (RLS).
-- ════════════════════════════════════════════════════════════════════

-- 1. Политика приглашений в профиле.
ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS group_invite_policy TEXT NOT NULL DEFAULT 'contacts';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'profiles_group_invite_policy_check'
      AND conrelid = 'public.profiles'::regclass
  ) THEN
    ALTER TABLE public.profiles
      ADD CONSTRAINT profiles_group_invite_policy_check
      CHECK (group_invite_policy IN ('everyone', 'contacts', 'nobody'));
  END IF;
END $$;

-- 2. Смена своей политики. Отдельный RPC: не зависим от UPDATE-политики
--    profiles и всегда проверяем допустимые значения.
CREATE OR REPLACE FUNCTION public.set_group_invite_policy(p_policy TEXT)
RETURNS TEXT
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

  IF p_policy IS NULL OR p_policy NOT IN ('everyone', 'contacts', 'nobody') THEN
    RAISE EXCEPTION 'Invalid group invite policy';
  END IF;

  UPDATE public.profiles
  SET group_invite_policy = p_policy
  WHERE id = _uid;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Profile not found';
  END IF;

  RETURN p_policy;
END;
$$;

REVOKE ALL ON FUNCTION public.set_group_invite_policy(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_group_invite_policy(TEXT) TO authenticated, service_role;

-- 3. Сохранённые контакты. «Взаимный контакт» = ОБА пользователя сохранили
--    друг друга. Пока таблица заполняется вручную из профиля; в следующей
--    итерации сюда же будет писать синхронизация телефонной книги.
CREATE TABLE IF NOT EXISTS public.user_contacts (
  owner_id   UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  contact_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_id, contact_id),
  CONSTRAINT user_contacts_no_self CHECK (owner_id <> contact_id)
);

CREATE INDEX IF NOT EXISTS idx_user_contacts_contact
  ON public.user_contacts (contact_id);

ALTER TABLE public.user_contacts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "users can read own contacts" ON public.user_contacts;
CREATE POLICY "users can read own contacts"
  ON public.user_contacts FOR SELECT TO authenticated
  USING (owner_id = auth.uid());

DROP POLICY IF EXISTS "users can add own contacts" ON public.user_contacts;
CREATE POLICY "users can add own contacts"
  ON public.user_contacts FOR INSERT TO authenticated
  WITH CHECK (owner_id = auth.uid());

DROP POLICY IF EXISTS "users can remove own contacts" ON public.user_contacts;
CREATE POLICY "users can remove own contacts"
  ON public.user_contacts FOR DELETE TO authenticated
  USING (owner_id = auth.uid());

-- Клиент читает только свой список (RLS выше); запись — через RPC.
GRANT SELECT ON public.user_contacts TO authenticated;

-- 4. Сохранить/удалить контакт. RPC проверяет авторизацию и существование
--    профиля; операция идемпотентна.
CREATE OR REPLACE FUNCTION public.save_contact(p_contact_id UUID)
RETURNS BOOLEAN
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

  IF p_contact_id IS NULL OR p_contact_id = _uid THEN
    RAISE EXCEPTION 'Invalid contact';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = p_contact_id) THEN
    RAISE EXCEPTION 'Profile not found';
  END IF;

  INSERT INTO public.user_contacts (owner_id, contact_id)
  VALUES (_uid, p_contact_id)
  ON CONFLICT (owner_id, contact_id) DO NOTHING;

  RETURN TRUE;
END;
$$;

REVOKE ALL ON FUNCTION public.save_contact(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.save_contact(UUID) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.remove_contact(p_contact_id UUID)
RETURNS BOOLEAN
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

  DELETE FROM public.user_contacts
  WHERE owner_id = _uid AND contact_id = p_contact_id;

  RETURN TRUE;
END;
$$;

REVOKE ALL ON FUNCTION public.remove_contact(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.remove_contact(UUID) TO authenticated, service_role;

-- 5. «Взаимный контакт» = обе стороны сохранили друг друга.
CREATE OR REPLACE FUNCTION public.is_mutual_contact(p_a UUID, p_b UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT
    p_a IS NOT NULL
    AND p_b IS NOT NULL
    AND p_a <> p_b
    AND EXISTS (
      SELECT 1 FROM public.user_contacts c
      WHERE c.owner_id = p_a AND c.contact_id = p_b
    )
    AND EXISTS (
      SELECT 1 FROM public.user_contacts c
      WHERE c.owner_id = p_b AND c.contact_id = p_a
    );
$$;

REVOKE ALL ON FUNCTION public.is_mutual_contact(UUID, UUID) FROM PUBLIC, anon, authenticated;

-- 6. Серверная проверка: может ли inviter добавить invitee в группу.
CREATE OR REPLACE FUNCTION public.can_invite_to_group(p_inviter UUID, p_invitee UUID)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  _policy TEXT;
BEGIN
  IF p_inviter IS NULL OR p_invitee IS NULL THEN
    RETURN false;
  END IF;
  IF p_inviter = p_invitee THEN
    RETURN true;
  END IF;

  SELECT COALESCE(p.group_invite_policy, 'contacts')
  INTO _policy
  FROM public.profiles p
  WHERE p.id = p_invitee;

  IF _policy IS NULL THEN
    _policy := 'contacts'; -- профиля нет — самый безопасный дефолт
  END IF;

  IF _policy = 'nobody' THEN
    RETURN false;
  END IF;
  IF _policy = 'everyone' THEN
    RETURN true;
  END IF;

  RETURN public.is_mutual_contact(p_inviter, p_invitee);
END;
$$;

REVOKE ALL ON FUNCTION public.can_invite_to_group(UUID, UUID) FROM PUBLIC, anon, authenticated;

-- 7. Пакетная проверка для UI: какие из кандидатов можно пригласить.
CREATE OR REPLACE FUNCTION public.group_invite_check(p_user_ids UUID[])
RETURNS TABLE (user_id UUID, allowed BOOLEAN, policy TEXT)
LANGUAGE plpgsql
STABLE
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

  RETURN QUERY
  SELECT
    x.uid AS user_id,
    public.can_invite_to_group(_uid, x.uid) AS allowed,
    COALESCE(
      (SELECT p.group_invite_policy FROM public.profiles p WHERE p.id = x.uid),
      'contacts'
    ) AS policy
  FROM unnest(p_user_ids) AS x(uid);
END;
$$;

REVOKE ALL ON FUNCTION public.group_invite_check(UUID[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.group_invite_check(UUID[]) TO authenticated, service_role;

-- 8. sender_pub пакета ключей. NULL у старых строк → клиент берёт
--    profiles.public_key создателя (прежнее поведение).
ALTER TABLE public.group_key_mailbox
  ADD COLUMN IF NOT EXISTS sender_pub TEXT;

-- 9. Создание группы: добавляем проверку приватности приглашённых.
--    Сигнатура та же, что в 0013 (Edge Function create-group не меняется).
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
  IF _creator = ANY (p_key_user_ids) THEN
    RAISE EXCEPTION 'key packet for creator is not allowed';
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
  -- получателям для DH.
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

-- 10. Добавление участников в существующую группу.
--    Добавлять может любой участник (как в Telegram), но только тех, кто
--    разрешил это своей политикой. Ключи пакует вызывающий — его публичный
--    ключ сохраняется в sender_pub каждого нового пакета.
CREATE OR REPLACE FUNCTION public.group_add_members(
  p_group_id     UUID,
  p_member_ids   UUID[],
  p_key_user_ids UUID[],
  p_key_payloads TEXT[],
  p_key_nonces   TEXT[]
) RETURNS INT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  _uid         UUID;
  _role        TEXT;
  _is_ultra    BOOLEAN;
  _existing    INT;
  _new_cnt     INT;
  _key_cnt     INT;
  _limit       INT;
  _sender_pub  TEXT;
BEGIN
  SELECT auth.uid() INTO _uid;
  IF _uid IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;

  PERFORM 1 FROM public.groups WHERE id = p_group_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Group not found';
  END IF;

  SELECT gm.role INTO _role
  FROM public.group_members gm
  WHERE gm.group_id = p_group_id AND gm.user_id = _uid;

  IF _role IS NULL THEN
    RAISE EXCEPTION 'Not a group member';
  END IF;

  SELECT g.is_ultra_private INTO _is_ultra
  FROM public.groups g
  WHERE g.id = p_group_id;
  IF _is_ultra THEN
    RAISE EXCEPTION 'Ultra-private groups not yet supported';
  END IF;
  _limit := 5000;

  _new_cnt := COALESCE(array_length(p_member_ids, 1), 0);
  IF _new_cnt = 0 THEN
    RAISE EXCEPTION 'members must not be empty';
  END IF;
  IF EXISTS (SELECT 1 FROM unnest(p_member_ids) AS m(uid) WHERE m.uid IS NULL) THEN
    RAISE EXCEPTION 'members must not contain null';
  END IF;

  IF (SELECT COUNT(*) FROM unnest(p_member_ids)) <> (
    SELECT COUNT(DISTINCT uid) FROM unnest(p_member_ids) AS x(uid)
  ) THEN
    RAISE EXCEPTION 'members contains duplicates';
  END IF;

  IF _uid = ANY (p_member_ids) THEN
    RAISE EXCEPTION 'inviter is already a group member';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.group_members gm
    WHERE gm.group_id = p_group_id
      AND gm.user_id = ANY (p_member_ids)
  ) THEN
    RAISE EXCEPTION 'already a group member';
  END IF;

  SELECT COUNT(*) INTO _existing
  FROM public.group_members gm
  WHERE gm.group_id = p_group_id;

  IF _existing + _new_cnt > _limit THEN
    RAISE EXCEPTION 'Group member limit exceeded: % > %', _existing + _new_cnt, _limit;
  END IF;

  -- Приватность каждого приглашённого.
  IF EXISTS (
    SELECT 1 FROM unnest(p_member_ids) AS m(uid)
    WHERE NOT public.can_invite_to_group(_uid, m.uid)
  ) THEN
    RAISE EXCEPTION 'Group invite blocked by recipient privacy';
  END IF;

  _key_cnt := COALESCE(array_length(p_key_user_ids, 1), 0);
  IF _key_cnt != COALESCE(array_length(p_key_payloads, 1), 0)
     OR _key_cnt != COALESCE(array_length(p_key_nonces, 1), 0) THEN
    RAISE EXCEPTION 'encrypted_keys arrays length mismatch';
  END IF;

  -- Каждому новому участнику обязателен пакет ключей.
  IF EXISTS (
    SELECT 1 FROM unnest(p_member_ids) AS m(uid)
    WHERE m.uid NOT IN (SELECT unnest(p_key_user_ids))
  ) THEN
    RAISE EXCEPTION 'missing key packet for new member';
  END IF;

  IF EXISTS (
    SELECT 1 FROM unnest(p_key_user_ids) AS k(uid)
    WHERE k.uid NOT IN (SELECT unnest(p_member_ids))
  ) THEN
    RAISE EXCEPTION 'key recipient is not a new group member';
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

  SELECT p.public_key INTO _sender_pub
  FROM public.profiles p
  WHERE p.id = _uid;

  IF _sender_pub IS NULL OR _sender_pub = '' THEN
    RAISE EXCEPTION 'Inviter public key not found';
  END IF;

  INSERT INTO public.group_members (group_id, user_id, role)
  SELECT p_group_id, m.uid, 'member'
  FROM unnest(p_member_ids) AS m(uid);

  INSERT INTO public.group_key_mailbox (group_id, user_id, encrypted_payload, nonce, sender_pub)
  SELECT p_group_id, k.uid, k.payload, k.nonce, _sender_pub
  FROM unnest(p_key_user_ids, p_key_payloads, p_key_nonces) AS k(uid, payload, nonce);

  RETURN _new_cnt;
END;
$$;

REVOKE ALL ON FUNCTION public.group_add_members(UUID, UUID[], UUID[], TEXT[], TEXT[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.group_add_members(UUID, UUID[], UUID[], TEXT[], TEXT[]) TO authenticated, service_role;
