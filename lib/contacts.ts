"use client";

// ═══════════════════════════════════════════════════════════════════
// Сохранённые контакты (user_contacts).
//
// «Взаимный контакт» = обе стороны сохранили друг друга. Пока контакты
// добавляются вручную из профиля; в следующей итерации эту же таблицу
// будет заполнять синхронизация телефонной книги.
//
// Приватность групп проверяется ТОЛЬКО на сервере (is_mutual_contact /
// can_invite_to_group). Здесь — чтение своего списка и запись через RPC.
// ═══════════════════════════════════════════════════════════════════

import { supabase } from "@/lib/supabase";

function contactError(error: unknown, fallback: string): Error {
  const msg = (error as { message?: string })?.message ?? "";
  if (/not authenticated/i.test(msg)) return new Error("Нужно войти в аккаунт");
  if (/invalid contact/i.test(msg)) return new Error("Нельзя сохранить этот контакт");
  if (/profile not found/i.test(msg)) return new Error("Профиль не найден");
  return new Error(msg || fallback);
}

/** Сохранён ли пользователь в моих контактах. */
export async function isContactSaved(contactId: string): Promise<boolean> {
  if (!contactId) return false;
  const { data, error } = await supabase
    .from("user_contacts")
    .select("contact_id")
    .eq("contact_id", contactId)
    .maybeSingle();
  if (error) {
    // Миграция ещё не применена / RLS недоступен: не ломаем профиль.
    console.warn("[Contacts] isContactSaved failed:", error.message);
    return false;
  }
  return Boolean(data);
}

/** Сохранить пользователя в контакты (идемпотентно). */
export async function saveContact(contactId: string): Promise<void> {
  const { error } = await supabase.rpc("save_contact", { p_contact_id: contactId });
  if (error) throw contactError(error, "Не удалось сохранить контакт");
}

/** Удалить пользователя из контактов. */
export async function removeContact(contactId: string): Promise<void> {
  const { error } = await supabase.rpc("remove_contact", { p_contact_id: contactId });
  if (error) throw contactError(error, "Не удалось удалить контакт");
}
