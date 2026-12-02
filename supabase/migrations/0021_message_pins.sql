-- ════════════════════════════════════════════════════════════════════
-- Echo: закреплённые сообщения (Pinned messages)
--
-- Пин — это две колонки на самой строке messages, поэтому список чата,
-- история и закрепы всегда согласованы (нет отдельной join-таблицы).
-- Запись идёт только через SECURITY DEFINER RPC: обычный UPDATE messages
-- может быть закрыт/ограничен RLS, а функция проверяет, что вызывающий
-- действительно участник этого диалога/группы.
-- ════════════════════════════════════════════════════════════════════

ALTER TABLE public.messages
  ADD COLUMN IF NOT EXISTS pinned_at TIMESTAMPTZ;

ALTER TABLE public.messages
  ADD COLUMN IF NOT EXISTS pinned_by UUID REFERENCES auth.users(id) ON DELETE SET NULL;

-- Быстрый список закрепов конкретного чата.
CREATE INDEX IF NOT EXISTS idx_messages_pinned_at
  ON public.messages (receiver_id, pinned_at DESC)
  WHERE pinned_at IS NOT NULL;

CREATE OR REPLACE FUNCTION public.pin_message(
  p_message_id UUID,
  p_pin BOOLEAN DEFAULT true
) RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  _uid UUID := auth.uid();
  _msg public.messages%ROWTYPE;
BEGIN
  IF _uid IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;

  SELECT * INTO _msg
  FROM public.messages
  WHERE id = p_message_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Message not found';
  END IF;

  -- Доступ: участник DM (отправитель/получатель) или член группы,
  -- в которую отправлено сообщение.
  IF NOT (
    _msg.sender_id = _uid
    OR _msg.receiver_id = _uid
    OR EXISTS (
      SELECT 1
      FROM public.group_members gm
      WHERE gm.group_id = _msg.receiver_id
        AND gm.user_id = _uid
    )
  ) THEN
    RAISE EXCEPTION 'Not allowed to pin this message';
  END IF;

  IF p_pin THEN
    UPDATE public.messages
    SET pinned_at = now(), pinned_by = _uid
    WHERE id = p_message_id;
  ELSE
    UPDATE public.messages
    SET pinned_at = NULL, pinned_by = NULL
    WHERE id = p_message_id;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.pin_message(UUID, BOOLEAN) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.pin_message(UUID, BOOLEAN) TO authenticated;
