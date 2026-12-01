//!
//! In-memory кэш РАСШИФРОВАННЫХ сообщений (plaintext) — только RAM,
//! никогда не диск/localStorage.
//!
//! Зачем: SQLCipher-чтение + JSON.parse + подготовка reply-плашек занимают
//! десятки–сотни миллисекунд. При повторном открытии чата в рамках одной
//! сессии показываем уже готовый массив в первом же кадре, без скелетона
//! и без ожидания rAF/диска. В фоне useMessages всё равно сверяется с БД.
//!
//! Ограничения памяти: LRU на 12 последних чатов, по 40 последних
//! сообщений в каждом. Этого достаточно для мгновенного переключения,
//! но кэш не растёт бесконечно.
//!

import type { Message } from "@/hooks/echo/types";

const MAX_CHATS = 12;
const MAX_MESSAGES_PER_CHAT = 40;

const cache = new Map<string, Message[]>();

export const messageMemoryCache = {
  has(chatId: string | null | undefined): boolean {
    return Boolean(chatId && cache.has(chatId));
  },

  /** Вернуть снимок и обновить LRU-порядок (последний — самый свежий). */
  get(chatId: string | null | undefined): Message[] | undefined {
    if (!chatId) return undefined;
    const hit = cache.get(chatId);
    if (!hit) return undefined;
    cache.delete(chatId);
    cache.set(chatId, hit);
    return hit;
  },

  /** Сохранить последние N сообщений чата. Пустой список вытесняет чат. */
  set(chatId: string | null | undefined, messages: Message[]): void {
    if (!chatId) return;
    if (messages.length === 0) {
      cache.delete(chatId);
      return;
    }
    cache.delete(chatId);
    cache.set(chatId, messages.slice(-MAX_MESSAGES_PER_CHAT));
    while (cache.size > MAX_CHATS) {
      const oldest = cache.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  },

  delete(chatId: string | null | undefined): void {
    if (chatId) cache.delete(chatId);
  },

  /** Полная очистка: logout, смена ключа, lock экрана, purge. */
  clear(): void {
    cache.clear();
  },

  get size(): number {
    return cache.size;
  },
};

/** Удобный алиас для мест, где нужен только сброс (logout / clearCryptoKeys). */
export function clearDecryptedMessageCache(): void {
  messageMemoryCache.clear();
}
