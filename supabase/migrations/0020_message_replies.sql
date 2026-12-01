-- ════════════════════════════════════════════════════════════════════
-- Echo: публичная связь ответа (Reply) с исходным сообщением
--
-- reply_to_id — id родительского сообщения. Колонка доступна всем
-- участникам чата (через существующие RLS-политики messages), поэтому
-- плашка ответа переживает перезаход и видна на других устройствах.
--
-- FK намеренно НЕ оставляем: при удалении родителя связь должна остаться,
-- чтобы клиент показал заглушку «Сообщение удалено», а не потерял ответ.
-- Если FK уже был создан в Dashboard (CASCADE / SET NULL / NO ACTION),
-- удаляем его: иначе ответ либо удалится вместе с родителем, либо станет
-- обычным сообщением, либо родителя вообще нельзя будет удалить.
-- ════════════════════════════════════════════════════════════════════

ALTER TABLE public.messages
  ADD COLUMN IF NOT EXISTS reply_to_id UUID;

-- Снимаем возможный старый FK именно по колонке reply_to_id.
DO $mig$
DECLARE
  con RECORD;
BEGIN
  FOR con IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public'
      AND t.relname = 'messages'
      AND c.contype = 'f'
      AND pg_get_constraintdef(c.oid) ILIKE '%reply_to_id%'
  LOOP
    EXECUTE format('ALTER TABLE public.messages DROP CONSTRAINT %I', con.conname);
    RAISE NOTICE 'messages: dropped FK % on reply_to_id (keep dangling refs for deleted-message placeholder)', con.conname;
  END LOOP;
END
$mig$;

CREATE INDEX IF NOT EXISTS idx_messages_reply_to_id
  ON public.messages (reply_to_id);

COMMENT ON COLUMN public.messages.reply_to_id IS
  'ID исходного сообщения для reply. Без FK: удаление родителя сохраняет связь для заглушки «Сообщение удалено».';
