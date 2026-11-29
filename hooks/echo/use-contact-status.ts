"use client";

import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { isContactSaved, removeContact, saveContact } from "@/lib/contacts";

/**
 * Статус «сохранён ли пользователь в моих контактах» + переключение.
 * Нужен для кнопки в профиле; взаимность проверяет сервер.
 */
export function useContactStatus(contactId: string | null) {
  const [isContact, setIsContact] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let cancelled = false;
    if (!contactId) {
      setIsContact(false);
      setLoading(false);
      return;
    }

    setLoading(true);
    void isContactSaved(contactId).then((saved) => {
      if (cancelled) return;
      setIsContact(saved);
      setLoading(false);
    });

    return () => {
      cancelled = true;
    };
  }, [contactId]);

  const toggleContact = useCallback(async () => {
    if (!contactId || saving) return;
    const next = !isContact;
    setSaving(true);
    try {
      if (next) await saveContact(contactId);
      else await removeContact(contactId);
      setIsContact(next);
      toast.success(next ? "Контакт сохранён" : "Контакт удалён", {
        description: next
          ? "Когда он(а) тоже сохранит тебя, вы сможете добавлять друг друга в группы"
          : undefined,
      });
    } catch (e) {
      toast.error("Не удалось обновить контакт", {
        description: (e as Error)?.message ?? "Попробуйте ещё раз",
      });
    } finally {
      setSaving(false);
    }
  }, [contactId, isContact, saving]);

  return { isContact, loading, saving, toggleContact };
}
