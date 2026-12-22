"use client";

import { useState, useCallback, useRef, useEffect } from "react";
import { supabase } from "@/lib/supabase";
import { toast } from "sonner";
import { useE2EE } from "./use-e2ee";
import { cacheGetBounded, cacheSetBounded } from "./chat-cache";
import { messageMemoryCache } from "@/lib/message-memory-cache";
import { generateTempId } from "./use-network-queue";
import { parseCallLogJson } from "./call-log";
import {
  buildVoiceMeta,
  encryptVoicePayload,
  parseVoiceMeta,
  type VoiceMeta,
  type VoicePayload,
} from "@/lib/voice";
import { MEDIA_VERSION_RAW } from "@/lib/crypto";
import { putOutboxBlob } from "@/lib/outbox-media";
import type { Message, PendingMessage, Chat, UserProfile, ConnectionStatus } from "./types";
import { parseFileMeta } from "@/lib/files";
import {
  fetchReplyTargets,
  makeDeletedReplyTarget,
  replyTargetFromMessage,
  type ReplyTarget,
} from "./reply-targets";
import { decodeMessageRows } from "./message-decode";
import { encodeForwardedContent, splitForwardedContent } from "@/lib/forward-meta";
import {
  MESSAGES_PAGE_SIZE,
  applySendMessageResult,
  ensureClientMessageId,
  isMessagingV2ReadEnabled,
  isMessagingV2SendEnabled,
  mergeMessagePages,
  normalizeBeforePage,
  normalizeMessageWindow,
  readCursorForRows,
  type SendResultRow,
} from "./messaging-keyset";
import {
  ensureDirectChatRpc,
  fetchMessageWindowRpc,
  fetchMessagesBeforeRpc,
  isMissingRpcError,
  markChatReadRpc,
  sendMessageRpc,
} from "./messaging-rpc";

/** Сетевой запрос истории чата не должен висеть: жёсткий abort-таймаут. */
const MESSAGES_NET_TIMEOUT_MS = 8000;

// ─── Порядок сообщений ───
// Оптимистичная вставка/мердж очереди не должна ломать хронологию:
// после рестарта недосланные сообщения встают на своё место по created_at,
// а не в конец списка.
const msgTs = (m: { created_at?: string }): number => {
  const v = Date.parse(m?.created_at ?? "");
  return Number.isFinite(v) ? v : 0;
};

export function insertByCreatedAt(prev: Message[], msg: Message): Message[] {
  const next = prev.slice();
  next.push(msg);
  next.sort((a, b) => msgTs(a) - msgTs(b)); // sort стабилен (ES2019)
  return next;
}

function sortByCreatedAt(list: Message[]): Message[] {
  return [...list].sort((a, b) => msgTs(a) - msgTs(b));
}

/**
 * Старые кэши (до появления reply-join) содержат reply_to_id, но не
 * reply_to. Если родитель есть в том же кэше — восстанавливаем плашку
 * без сети (важно для офлайн-старта).
 */
function hydrateReplyTargetsFromList(list: Message[]): Message[] {
  const byId = new Map(list.map((m) => [String(m.id), m]));
  let changed = false;
  const next = list.map((m) => {
    if (!m.reply_to_id || m.reply_to) return m;
    const parent = byId.get(String(m.reply_to_id));
    if (!parent) return m;
    changed = true;
    return { ...m, reply_to: replyTargetFromMessage(parent) };
  });
  return changed ? next : list;
}

/** Снимок выбранного сообщения для мгновенной плашки до ответа сервера. */
function replySnapshot(msg: Message | null): Message["reply_to"] {
  if (!msg) return null;
  return replyTargetFromMessage(msg);
}

interface UseMessagesReturn {
  messages: Message[];
  setMessages: React.Dispatch<React.SetStateAction<Message[]>>;
  replyingTo: Message | null;
  setReplyingTo: React.Dispatch<React.SetStateAction<Message | null>>;
  editingMessage: Message | null;
  setEditingMessage: React.Dispatch<React.SetStateAction<Message | null>>;
  newMessage: string;
  setNewMessage: React.Dispatch<React.SetStateAction<string>>;
  fetchMessages: (chatId: string, currentUserId: string) => Promise<void>;
  /**
   * Точечная загрузка/расшифровка окна вокруг сообщения (по умолчанию
   * 15 до + 15 после). Нужна для перехода к закрепу, которого ещё нет
   * в текущем окне ленты: всю промежуточную историю не тягаем.
   */
  loadMessageWindow: (
    chatId: string,
    currentUserId: string,
    targetMessageId: string,
    before?: number,
    after?: number,
  ) => Promise<Message[]>;
  handleSendMessage: (
    selectedChat: Chat,
    user: UserProfile,
    text: string,
    type?: "text" | "sticker" | "gif",
    customContent?: string,
    onAddToQueue?: (msg: PendingMessage) => void,
  ) => Promise<void>;
  handleSendVoice: (
    selectedChat: Chat,
    user: UserProfile,
    blob: Blob,
    durationSec: number,
    onAddToQueue?: (msg: PendingMessage) => void,
  ) => Promise<void>;
  handleEditMessage: (
    selectedChat: Chat,
    text: string,
  ) => Promise<void>;
  messagesCacheKey: string;
  /** true, пока для активного чата ещё нет готового списка (память/диск). */
  historyLoading: boolean;
  /** Есть ли ещё более старые страницы (keyset before_seq). */
  hasMoreHistory: boolean;
  /** Догрузить предыдущую страницу истории (keyset, без OFFSET). */
  loadOlderMessages: (chatId: string, currentUserId: string) => Promise<number>;
}

export function useMessages(
  chats: Chat[] = [],
  connectionStatus: ConnectionStatus = "connected",
  pendingQueue: PendingMessage[] = [],
  activeChatId: string | null = null,
): UseMessagesReturn {
  const { encryptMessage, decryptMessage } = useE2EE(chats); // ← Передаем chats!
  // Память — источник истины для первого кадра: если чат уже открывали,
  // отдаём расшифрованный снимок синхронно, без чтения SQLCipher.
  const [messages, setMessages] = useState<Message[]>(() =>
    activeChatId ? messageMemoryCache.get(activeChatId) ?? [] : [],
  );
  const [historyLoading, setHistoryLoading] = useState<boolean>(() =>
    Boolean(activeChatId) && !messageMemoryCache.has(activeChatId),
  );
  const [replyingTo, setReplyingTo] = useState<Message | null>(null);
  const [editingMessage, setEditingMessage] = useState<Message | null>(null);
  const [newMessage, setNewMessage] = useState("");
  const [hasMoreHistory, setHasMoreHistory] = useState(false);
  const messagesRef = useRef<Message[]>([]);
  messagesRef.current = messages;
  // Keyset-состояние на чат: conversations.id, самый старый seq и has_more.
  const historyPagingRef = useRef<
    Map<string, { conversationId: string; oldestSeq: number | null; hasMore: boolean }>
  >(new Map());
  // Активный чат нужен внутри fetchMessages (колбэк стабилен), чтобы
  // поздний ответ старого чата не перезаписал список нового.
  const activeChatIdRef = useRef<string | null>(activeChatId);
  // Смена чата: синхронно подставляем in-memory снимок (или пусто) ещё
  // до коммита — первый кадр уже содержит готовые сообщения.
  if (activeChatIdRef.current !== activeChatId) {
    activeChatIdRef.current = activeChatId;
    const cached = activeChatId ? messageMemoryCache.get(activeChatId) : undefined;
    setMessages(cached ?? []);
    setHistoryLoading(Boolean(activeChatId) && !cached);
  }
  // Любое обновление списка активного чата — в RAM-кэш (последние N).
  useEffect(() => {
    if (!activeChatId) return;
    messageMemoryCache.set(activeChatId, messages);
  }, [activeChatId, messages]);
  // Офлайн-детект по статусу: открытие чата без сети не ждёт таймауты.
  const connectionStatusRef = useRef<ConnectionStatus>(connectionStatus);
  connectionStatusRef.current = connectionStatus;
  // Очередь недосланных — источник для мерджа после рестарта приложения.
  const pendingQueueRef = useRef<PendingMessage[]>(pendingQueue);
  pendingQueueRef.current = pendingQueue;
  // Single-flight истории: клик по чату + эффект ChatArea дергают
  // fetchMessages в один тик — второй вызов не должен слать второй запрос.
  const fetchMessagesInFlightRef = useRef<Map<string, Promise<void>>>(new Map());

  /**
   * Домешать к списку сообщения из офлайн-очереди этого чата: после рестарта
   * пузырь с часиками восстанавливается из SQLCipher, а не только из БД
   * (в БД его ещё нет). Дедуп по temp-id + сортировка по created_at.
   */
  const withPendingForChat = useCallback(
    (list: Message[], chatId: string, myId: string): Message[] => {
      const pending = pendingQueueRef.current.filter(
        (p) => p.receiver_id === chatId && p.sender_id === myId,
      );
      if (pending.length === 0) return list;
      const known = new Set(list.map((m) => String(m.id)));
      const merged = list.slice();
      for (const p of pending) {
        if (known.has(String(p.id))) continue;
        known.add(String(p.id));
        // Текст в очереди лежит шифротекстом → для рендера берём plaintext-копию.
        const isText = !p.type || p.type === "text" || p.type === "sticker" || p.type === "gif";
        merged.push(isText ? { ...p, content: p._pendingContent || p.content } : { ...p });
      }
      return sortByCreatedAt(merged);
    },
    [],
  );

  /**
   * Найти conversations.id для RPC: у групп id == groups.id, у DM — UUID
   * диалога из list_chats (chat.chat_id) либо ensure_direct_chat для нового
   * / старого кэшированного чата без маппинга. null → fallback на legacy.
   */
  const resolveConversationId = useCallback(
    async (chatId: string, _currentUserId: string): Promise<string | null> => {
      const chat = chats.find((c) => c.id === chatId);
      if (chat?.type === "group") return chat.chat_id || chatId;
      if (chat?.chat_id) return chat.chat_id;
      try {
        return await ensureDirectChatRpc(chatId);
      } catch (e) {
        console.warn("[MESSAGING-V2] ensure_direct_chat failed, fallback legacy:", e);
        return null;
      }
    },
    [chats],
  );

  /** Legacy-путь прочтения (до 0033 / при выключенном флаге): только DM. */
  const markLegacyUnread = useCallback(
    async (rows: any[], currentUserId: string, isGroupChat: boolean): Promise<void> => {
      const unreadIds = (rows || [])
        .filter(
          (m: any) =>
            !isGroupChat && m.receiver_id === currentUserId && m.status !== "read",
        )
        .map((m: any) => m.id)
        .filter(Boolean);
      if (unreadIds.length === 0) return;
      try {
        await supabase
          .from("messages")
          .update({ status: "read", read_at: new Date().toISOString() })
          .in("id", unreadIds);
      } catch (e) {
        console.warn("[MESSAGING-V2] legacy read update failed:", e);
      }
    },
    [],
  );

  const fetchMessages = useCallback((chatId: string, currentUserId: string): Promise<void> => {
    const inFlightKey = `${currentUserId}_${chatId}`;
    const existing = fetchMessagesInFlightRef.current.get(inFlightKey);
    if (existing) return existing;

    const run = (async () => {
    const cacheKey = `echo_msgs_cache_${currentUserId}_${chatId}`;
    // Поздний ответ старого чата не должен перезаписывать открытый сейчас.
    // Если чат уже не активен — прогреваем его RAM-кэш, но UI не трогаем.
    const publish = (next: Message[]) => {
      if (activeChatIdRef.current === chatId) setMessages(next);
      else messageMemoryCache.set(chatId, next);
    };

    // 1. Load from cache immediately (SQLCipher через Rust-слой, см. chat-cache.ts;
    //    plaintext сообщений в localStorage запрещён — миграция legacy-ключей
    //    прозрачна внутри cacheGet: перенос в secure_store + удаление следа)
    let hadCachedBatch = false;
    try {
      const cached = await cacheGetBounded(cacheKey);
      if (cached) {
        const parsed = JSON.parse(cached);
        if (parsed.messages && Array.isArray(parsed.messages)) {
          hadCachedBatch = true;
          publish(
            withPendingForChat(
              hydrateReplyTargetsFromList(parsed.messages),
              chatId,
              currentUserId,
            ),
          );
        }
      }
    } catch (e) {
      console.warn("[CHAT-CACHE] failed to read messages cache:", e);
    }
    // Диск отдал готовую расшифрованную пачку — снимаем ожидание/скелетон.
    if (hadCachedBatch && activeChatIdRef.current === chatId) {
      setHistoryLoading(false);
    }

    // 2. Офлайн-детект ДО сети: нет связи — сообщения уже отрендерены
    //    из кэша выше, сеть не трогаем (иначе ждали бы таймауты).
    //    Недосланные из очереди домиксовываем здесь же: они обязаны быть
    //    видны с часиками сразу после рестарта приложения.
    const offlineNow =
      (typeof navigator !== "undefined" && !navigator.onLine) ||
      connectionStatusRef.current === "disconnected";
    if (offlineNow) {
      if (activeChatIdRef.current === chatId) {
        setMessages((prev) => withPendingForChat(prev, chatId, currentUserId));
        setHistoryLoading(false);
      }
      console.warn("[CHAT-CACHE] offline (status), using cached messages — network skipped");
      return;
    }

    // 3. Fetch fresh from server — с жёстким abort-таймаутом
    const netAbort = new AbortController();
    const netTimeout = setTimeout(() => netAbort.abort(), MESSAGES_NET_TIMEOUT_MS);
    try {
      // chats в deps ниже: нужен, чтобы узнать type + передать groupId
      // в decryptMessage (групповой ключ msg_key_0).
      const isGroupChat = chats.some((c) => c.id === chatId && c.type === 'group');
      let data: any[] | null = null;
      let usedV2 = false;
      let conversationId: string | null = null;

      // Phase 6 Stage 1: последняя страница keyset (limit 50) через RPC.
      // При отсутствии RPC/флага — прежний путь без изменений.
      if (isMessagingV2ReadEnabled()) {
        try {
          conversationId = await resolveConversationId(chatId, currentUserId);
          if (conversationId) {
            const rawPage = await fetchMessagesBeforeRpc(
              conversationId,
              null,
              MESSAGES_PAGE_SIZE,
              netAbort.signal,
            );
            const page = normalizeBeforePage(rawPage || [], MESSAGES_PAGE_SIZE);
            data = page.messages as any[];
            usedV2 = true;
            historyPagingRef.current.set(chatId, {
              conversationId,
              oldestSeq: page.nextBeforeSeq,
              hasMore: page.hasMore,
            });
            if (activeChatIdRef.current === chatId) setHasMoreHistory(page.hasMore);
          }
        } catch (v2Err) {
          console.warn(
            "[MESSAGING-V2] keyset history failed, fallback legacy:",
            v2Err,
          );
          usedV2 = false;
          data = null;
        }
      }

      if (!usedV2) {
        const baseSelect = supabase.from("messages").select("*");
        const filtered = isGroupChat
          ? baseSelect.eq("receiver_id", chatId)
          : baseSelect.or(
            `and(sender_id.eq.${currentUserId},receiver_id.eq.${chatId}),and(sender_id.eq.${chatId},receiver_id.eq.${currentUserId})`,
          );
        const { data: legacyData, error } = await filtered
          .order("created_at", { ascending: true })
          .abortSignal(netAbort.signal);

        if (error) throw error;
        data = legacyData || [];
        historyPagingRef.current.delete(chatId);
        if (activeChatIdRef.current === chatId) setHasMoreHistory(false);
      }
      const rows = data || [];

      const processed = await Promise.all(
        rows.map(async (m: any) => {
          // Публичный канал: открытый контент без `nonce`. Выходим ДО
          // любого E2EE-дешифрования (каналы не должны касаться crypto.rs).
          if (m.kind === "channel_post") {
            return { ...m, content: m.content ?? "" } as Message;
          }
          // Логи звонков НЕ шифруются E2EE — пропускаем дешифратор,
          // парсим незашифрованный JSON-метаданные из content.
          if (m.type === "call_log") {
            const meta = parseCallLogJson(m.content || "");
            return {
              ...m,
              call_status: meta.status,
              call_duration: meta.duration,
            } as Message;
          }
          // Голосовые: content — plaintext JSON-метаданные (аудио зашифровано
          // отдельно в bucket `voice`). Дешифратор текста не вызываем.
          if (m.type === "voice") {
            return { ...m, voice: parseVoiceMeta(m.content) } as Message;
          }
          // Файлы: content — plaintext JSON-мета (шифротекст лежит отдельно
          // в bucket `files`). Дешифратор текста не вызываем.
          if (m.type === "file") {
            return { ...m, file: parseFileMeta(m.content) } as Message;
          }
          // Текст/прочее: группы — симметрично через msg_key_0 (chatId как
          // 4-й аргумент!), DM — классический DH по собеседнику.
          const otherId =
            m.sender_id === currentUserId ? m.receiver_id : m.sender_id;
          // Остальные сообщения — стандартный E2EE-пайплайн,
          // защищённый try/catch от bad-padding при гонке ключей.
          try {
            const plaintext = await decryptMessage(
              m.content || "",
              m.nonce || "",
              otherId,
              isGroupChat ? chatId : undefined,
            );
            const { content, forward } = splitForwardedContent(plaintext);
            return { ...m, content, forward } as Message;
          } catch (err) {
            console.error("Decrypt message failed:", err);
            return { ...m, content: "[E2EE Error]" } as Message;
          }
        }),
      );
      const decryptedMessages = processed.filter(Boolean) as Message[];

      // ─── Reply-таргеты: собираем id, дозапрашиваем, декриптим по типу ───
      // Родитель может быть уже в этой же истории (частый случай) — тогда
      // берём его без повторного decrypt. Если строки на сервере нет —
      // значит сообщение удалено, показываем заглушку, а не теряем плашку.
      const replyIds = [...new Set(
        rows.map((m: any) => m.reply_to_id).filter(Boolean)
      )] as string[];

      if (replyIds.length > 0) {
        const localById = new Map(
          decryptedMessages.map((m) => [String(m.id), m]),
        );
        // Родителей, которые уже есть в этой истории, повторно не грузим.
        const missingReplyIds = replyIds.filter(
          (id) => !localById.has(String(id)),
        );

        let replyMap = new Map<string, ReplyTarget>();
        let loadedFromServer = missingReplyIds.length === 0;
        if (missingReplyIds.length > 0) {
          try {
            replyMap = await fetchReplyTargets(
              missingReplyIds,
              currentUserId,
              decryptMessage,
              chats,
            );
            loadedFromServer = true;
          } catch (e) {
            console.warn("[REPLY] reply-join failed:", e);
          }
        }

        for (const m of decryptedMessages as any[]) {
          if (!m.reply_to_id) continue;
          // 1) Родитель в этой истории — берём уже расшифрованный снимок.
          const localParent = localById.get(String(m.reply_to_id));
          if (localParent) {
            m.reply_to = replyTargetFromMessage(localParent);
            continue;
          }
          // 2) Родитель вне текущей истории — из отдельного batch-запроса.
          const fetched = replyMap.get(m.reply_to_id);
          if (fetched) {
            m.reply_to = fetched;
            continue;
          }
          // 3) Строки на сервере нет — сообщение удалено. Заглушку ставим
          // только при УСПЕШНОМ запросе: сетевой сбой не должен выдавать
          // существующее сообщение за удалённое.
          if (loadedFromServer) {
            m.reply_to = makeDeletedReplyTarget(m.reply_to_id);
          }
        }
      }

      // Недосланные из очереди — поверх серверного списка (они ещё не в БД).
      const withPending = withPendingForChat(decryptedMessages, chatId, currentUserId);
      publish(withPending);
      if (activeChatIdRef.current === chatId) setHistoryLoading(false);

      // 3. Save to cache (SQLCipher — plaintext в localStorage запрещён).
      // Fire-and-forget: UI не ждёт Rust-слой.
      void cacheSetBounded(
        cacheKey,
        JSON.stringify({ messages: withPending, timestamp: new Date().toISOString() }),
      ).catch((e) => console.warn("[CHAT-CACHE] messages cache write failed:", e));

      // 4. Read cursor: mark_chat_read RPC (per-user last_read_seq, без
      //    массового UPDATE messages ... WHERE id IN). Для групп курсор
      //    тоже серверный; при ошибке RPC — legacy fallback для DM.
      const maxSeq = readCursorForRows(rows);
      if (usedV2 && conversationId) {
        if (maxSeq > 0) {
          try {
            await markChatReadRpc(conversationId, maxSeq);
          } catch (readErr) {
            console.warn("[MESSAGING-V2] mark_chat_read failed:", readErr);
            await markLegacyUnread(rows, currentUserId, isGroupChat);
          }
        }
      } else {
        await markLegacyUnread(rows, currentUserId, isGroupChat);
      }
    } catch (err) {
      console.warn("[CHAT-CACHE] messages fetch failed, using cached:", err);
    } finally {
      clearTimeout(netTimeout);
      // Ошибка/таймаут сети не должны оставлять чат в вечной загрузке:
      // показываем то, что успели взять из памяти/диска (или пусто).
      if (activeChatIdRef.current === chatId) setHistoryLoading(false);
    }
    })();

    fetchMessagesInFlightRef.current.set(inFlightKey, run);
    return run.finally(() => {
      if (fetchMessagesInFlightRef.current.get(inFlightKey) === run) {
        fetchMessagesInFlightRef.current.delete(inFlightKey);
      }
    });
  }, [decryptMessage, withPendingForChat, chats, resolveConversationId, markLegacyUnread]);

  /**
   * Догрузка предыдущей страницы keyset `before_seq` (без OFFSET).
   * Возвращает число добавленных сообщений (0 — страниц больше нет/ошибка).
   */
  const loadOlderMessages = useCallback(
    async (chatId: string, currentUserId: string): Promise<number> => {
      const info = historyPagingRef.current.get(chatId);
      if (!info?.conversationId || info.oldestSeq === null || !info.hasMore) return 0;
      const netAbort = new AbortController();
      const netTimeout = setTimeout(() => netAbort.abort(), MESSAGES_NET_TIMEOUT_MS);
      try {
        const rawPage = await fetchMessagesBeforeRpc(
          info.conversationId,
          info.oldestSeq,
          MESSAGES_PAGE_SIZE,
          netAbort.signal,
        );
        const page = normalizeBeforePage(rawPage || [], MESSAGES_PAGE_SIZE);
        if (page.messages.length === 0) {
          historyPagingRef.current.set(chatId, {
            conversationId: info.conversationId,
            oldestSeq: info.oldestSeq,
            hasMore: false,
          });
          if (activeChatIdRef.current === chatId) setHasMoreHistory(false);
          return 0;
        }
        const isGroupChat = chats.some((c) => c.id === chatId && c.type === "group");
        const decoded = await decodeMessageRows(page.messages, {
          currentUserId,
          chatId,
          isGroupChat,
          decryptMessage,
        });
        const existing =
          activeChatIdRef.current === chatId
            ? messagesRef.current
            : messageMemoryCache.get(chatId) ?? [];
        const merged = mergeMessagePages(existing, decoded as Message[]);
        if (activeChatIdRef.current === chatId) {
          setMessages(merged);
          setHasMoreHistory(page.hasMore);
        } else {
          messageMemoryCache.set(chatId, merged);
        }
        historyPagingRef.current.set(chatId, {
          conversationId: info.conversationId,
          oldestSeq: page.nextBeforeSeq,
          hasMore: page.hasMore,
        });
        const cacheKey = `echo_msgs_cache_${currentUserId}_${chatId}`;
        void cacheSetBounded(
          cacheKey,
          JSON.stringify({ messages: merged, timestamp: new Date().toISOString() }),
        ).catch((e) => console.warn("[CHAT-CACHE] messages cache write failed:", e));
        return decoded.length;
      } catch (e) {
        console.warn("[MESSAGING-V2] load older messages failed:", e);
        return 0;
      } finally {
        clearTimeout(netTimeout);
      }
    },
    [chats, decryptMessage],
  );

  /**
   * Загружает и расшифровывает компактное окно вокруг целевого сообщения.
   * Используется навигацией к закрепу, который находится далеко в истории:
   * не тянем всю промежуточную ленту, а получаем ±N сообщений из БД.
   */
  const loadMessageWindow = useCallback(async (
    chatId: string,
    currentUserId: string,
    targetMessageId: string,
    before = 15,
    after = 15,
  ): Promise<Message[]> => {
    const isGroupChat = chats.some((c) => c.id === chatId && c.type === 'group');
    const beforeLimit = Math.max(0, Math.floor(before));
    const afterLimit = Math.max(0, Math.floor(after));
    let uniqueRows: any[] = [];
    let usedV2Window = false;

    if (isMessagingV2ReadEnabled()) {
      const conversationId = await resolveConversationId(chatId, currentUserId);
      if (conversationId) {
        try {
          const windowRows = await fetchMessageWindowRpc(
            conversationId,
            targetMessageId,
            beforeLimit,
            afterLimit,
          );
          if (!windowRows || windowRows.length === 0) return [];
          uniqueRows = normalizeMessageWindow(windowRows) as any[];
          usedV2Window = true;
        } catch (v2Err) {
          console.warn(
            "[MESSAGING-V2] fetch_message_window failed, fallback legacy:",
            v2Err,
          );
          usedV2Window = false;
        }
      }
    }

    if (!usedV2Window) {
      const applyChatFilter = (query: any) => (
        isGroupChat
          ? query.eq("receiver_id", chatId)
          : query.or(
            `and(sender_id.eq.${currentUserId},receiver_id.eq.${chatId}),and(sender_id.eq.${chatId},receiver_id.eq.${currentUserId})`,
          )
      );

      const { data: targetRows, error: targetError } = await applyChatFilter(
        supabase.from("messages").select("*"),
      ).eq("id", targetMessageId).limit(1);
      if (targetError) throw targetError;
      const target = targetRows?.[0];
      if (!target) return [];

      const [beforeResult, afterResult] = await Promise.all([
        beforeLimit > 0
          ? applyChatFilter(supabase.from("messages").select("*"))
            .lt("created_at", target.created_at)
            .order("created_at", { ascending: false })
            .limit(beforeLimit)
          : Promise.resolve({ data: [], error: null } as any),
        afterLimit > 0
          ? applyChatFilter(supabase.from("messages").select("*"))
            .gt("created_at", target.created_at)
            .order("created_at", { ascending: true })
            .limit(afterLimit)
          : Promise.resolve({ data: [], error: null } as any),
      ]);
      if (beforeResult?.error) throw beforeResult.error;
      if (afterResult?.error) throw afterResult.error;

      // before пришёл в обратном порядке (DESC) — разворачиваем к хронологии.
      const rows = [
        ...((beforeResult?.data || []).slice().reverse()),
        target,
        ...(afterResult?.data || []),
      ];
      const seen = new Set<string>();
      for (const row of rows) {
        const id = String((row as any)?.id ?? "");
        if (!id || seen.has(id)) continue;
        seen.add(id);
        uniqueRows.push(row);
      }
    }

    const decoded = await decodeMessageRows(uniqueRows, {
      currentUserId,
      chatId,
      isGroupChat,
      decryptMessage,
    });

    // Плашки ответов внутри окна: родитель может быть вне выборки —
    // дозапрашиваем только недостающие id, как в fetchMessages.
    const replyIds = [...new Set(
      decoded.map((m) => m.reply_to_id).filter(Boolean),
    )] as string[];
    if (replyIds.length > 0) {
      const localById = new Map(decoded.map((m) => [String(m.id), m]));
      const missingReplyIds = replyIds.filter((id) => !localById.has(String(id)));
      let replyMap = new Map<string, ReplyTarget>();
      let loadedFromServer = missingReplyIds.length === 0;
      if (missingReplyIds.length > 0) {
        try {
          replyMap = await fetchReplyTargets(
            missingReplyIds,
            currentUserId,
            decryptMessage,
            chats,
          );
          loadedFromServer = true;
        } catch (e) {
          console.warn("[PIN-JUMP] reply-join failed:", e);
        }
      }
      for (const m of decoded as any[]) {
        if (!m.reply_to_id) continue;
        const localParent = localById.get(String(m.reply_to_id));
        if (localParent) {
          m.reply_to = replyTargetFromMessage(localParent);
          continue;
        }
        const fetched = replyMap.get(m.reply_to_id);
        if (fetched) {
          m.reply_to = fetched;
        } else if (loadedFromServer) {
          m.reply_to = makeDeletedReplyTarget(m.reply_to_id);
        }
      }
    }

    return sortByCreatedAt(decoded);
  }, [chats, decryptMessage, resolveConversationId]);

  const handleEditMessage = useCallback(
    async (selectedChat: Chat, text: string) => {
      if (!editingMessage) return;

      // Правка пересланного поста не должна стирать подпись источника:
      // шифруем конверт с прежними метаданными, а в UI оставляем тело.
      const plaintext = editingMessage.forward
        ? encodeForwardedContent(editingMessage.forward, text)
        : text;
      const encrypted = await encryptMessage(plaintext, selectedChat.id);
      if (!encrypted) {
        toast.error("E2EE Key Error");
        return;
      }

      try {
        await supabase
          .from("messages")
          .update({ content: encrypted.content, nonce: encrypted.nonce, is_edited: true })
          .eq("id", editingMessage.id);

        setMessages((prev) =>
          prev.map((m) => (m.id === editingMessage.id ? { ...m, content: text, is_edited: true } : m)),
        );
        setEditingMessage(null);
        setNewMessage("");
      } catch {
        toast.error("Failed to edit message");
      }
    },
    [editingMessage, encryptMessage],
  );

  const handleSendMessage = useCallback(
    async (
      selectedChat: Chat,
      user: UserProfile,
      text: string,
      type: "text" | "sticker" | "gif" = "text",
      customContent?: string,
      onAddToQueue?: (msg: PendingMessage) => void,
    ) => {
      const content = customContent || text.trim();
      if (!content || !selectedChat || !user) return;

      // Handle edit mode
      if (editingMessage && type === "text") {
        await handleEditMessage(selectedChat, content);
        return;
      }

      setNewMessage("");

      const encrypted = await encryptMessage(content, selectedChat.id);
      if (!encrypted) {
        toast.error("E2EE Key Error");
        return;
      }

      // === Оптимистичное обновление ===
      const tempId = generateTempId();
      const { clientMessageId } = ensureClientMessageId(undefined);
      const optimisticChatId =
        selectedChat.type === "group"
          ? selectedChat.chat_id || selectedChat.id
          : selectedChat.chat_id ?? null;
      const optimisticMsg: Message = {
        id: tempId,
        sender_id: user.id,
        receiver_id: selectedChat.id,
        chat_id: optimisticChatId,
        client_message_id: clientMessageId,
        content: content,
        nonce: encrypted.nonce,
        type: type,
        status: "pending",
        created_at: new Date().toISOString(),
        reply_to_id: replyingTo?.id || null,
        reply_to: replySnapshot(replyingTo),
        _pendingContent: content,
        _pending: true,
      };
      setMessages((prev) => insertByCreatedAt(prev, optimisticMsg));
      setReplyingTo(null);

      try {
        let sendResult: SendResultRow | null = null;
        let usedV2Send = false;

        if (isMessagingV2SendEnabled()) {
          const conversationId = await resolveConversationId(selectedChat.id, user.id);
          if (conversationId) {
            try {
              sendResult = await sendMessageRpc({
                chatId: conversationId,
                content: encrypted.content,
                nonce: encrypted.nonce,
                type,
                replyToId: replyingTo?.id ?? null,
                clientMessageId,
              });
              usedV2Send = true;
            } catch (v2Err) {
              if (!isMissingRpcError(v2Err)) throw v2Err;
              console.warn("[MESSAGING-V2] send_message RPC missing, fallback legacy:", v2Err);
            }
          }
        }

        if (!usedV2Send) {
          const { data, error } = await supabase
            .from("messages")
            .insert({
              sender_id: user.id,
              receiver_id: selectedChat.id,
              content: encrypted.content,
              nonce: encrypted.nonce,
              type: type,
              status: "sent",
              reply_to_id: replyingTo?.id || null,
            })
            .select("id")
            .single();

          if (error) throw error;
          sendResult = {
            id: data.id,
            chat_id: optimisticChatId,
            client_message_id: clientMessageId,
          };
        }
        if (!sendResult) throw new Error("send_message: empty result");

        // FCM-пуш получателю — фоном, не блокирует отправку.
        // Убирает задержку доставки в фоне (Android Doze): если вебсокет
        // у получателя подвешен, push будит приложение и показывает
        // уведомление мгновенно. Edge-функция прочитает его токен из
        // device_tokens, чтобы контент (E2EE) в push не попадал.
        try {
          supabase.functions
            .invoke("send-message-push", {
              body: {
                receiver_id: selectedChat.id,
                sender_id: user.id,
                sender_name: user.display_name || user.username || "",
                sender_avatar: user.avatar_url || "",
              },
            })
            .then((res) => {
              console.log("[Push] send-message-push result:", res?.data ?? res);
            })
            .catch((e) => {
              // Не глотаем — даём видимый, полный диагноз (404 = не задеплоена,
              // 500 = секреты FCM, 200+skipped = у получателя нет токена).
              console.error("[Push] send-message-push failed:", e?.context ?? e?.message ?? e);
            });
        } catch (e) {
          console.error("[Push] failed to invoke send-message-push:", e);
        }

        setMessages((prev) => applySendMessageResult(prev, tempId, sendResult!));
      } catch (err) {
        console.error("[QUEUE] text send failed, adding to offline queue:", err);

        setMessages((prev) =>
          prev.map((m) => (m.id === tempId ? { ...m, status: "pending" as const } : m)),
        );
        // ВАЖНО: в очередь (и в БД при досылке) уходит ТОЛЬКО шифротекст —
        // plaintext живёт исключительно в памяти/_pendingContent (SQLCipher).
        const pendingMsg: PendingMessage = {
          ...optimisticMsg,
          content: encrypted.content,
          nonce: encrypted.nonce,
          status: "pending",
          _pending: true,
          _pendingContent: content,
        } as PendingMessage;
        if (onAddToQueue) {
          onAddToQueue(pendingMsg);
        } else {
          console.error("[QUEUE] onAddToQueue не проброшен — текст не будет дослан");
          toast.error("Сообщение не отправлено");
        }
      }
    },
    [editingMessage, replyingTo, encryptMessage, handleEditMessage, resolveConversationId],
  );

  /**
   * ГОЛОСОВЫЕ — оптимистично, как текст:
   *  1) пузырь с часиками появляется СРАЗУ (placeholder-мета: duration уже
   *     известна, path/nonce пустые — шифра ещё нет);
   *  2) шифрование локально (IPC, офлайн-ok) → реальная мета в пузырь;
   *  3) шифротекст → outbox-файл (переживёт рестарт) → очередь;
   *  4) отправку (Storage upload + INSERT) делает очередь, сендинг в фоне.
   * При сетевом сбое ничего не теряется: сообщение остаётся pending и
   * досылается при возврате сети.
   */
  const handleSendVoice = useCallback(
    async (
      selectedChat: Chat,
      user: UserProfile,
      blob: Blob,
      durationSec: number,
      onAddToQueue?: (msg: PendingMessage) => void,
    ) => {
      if (!selectedChat || !user || !blob) return;

      const receiverId = selectedChat.id;
      const tempId = generateTempId();
      const createdAt = new Date().toISOString();
      const replyToId = replyingTo?.id || null;
      const { clientMessageId } = ensureClientMessageId(undefined);
      const optimisticChatId =
        selectedChat.type === "group"
          ? selectedChat.chat_id || selectedChat.id
          : selectedChat.chat_id ?? null;

      // 1) Мгновенный пузырь. duration берём из рекордера → волна и время
      //    рендерятся сразу, без ожидания шифрования/сети.
      const placeholder: VoiceMeta = {
        path: "",
        nonce: "",
        mime: blob.type || "audio/webm",
        duration: Math.max(0, Math.round(durationSec)),
        to: receiverId,
        v: MEDIA_VERSION_RAW,
      };
      const optimistic: Message = {
        id: tempId,
        sender_id: user.id,
        receiver_id: receiverId,
        chat_id: optimisticChatId,
        client_message_id: clientMessageId,
        content: JSON.stringify(placeholder),
        voice: placeholder,
        type: "voice",
        status: "sending",
        created_at: createdAt,
        reply_to_id: replyToId,
        reply_to: replySnapshot(replyingTo),
        _pending: true,
        _pendingContent: "",
      };
      setMessages((prev) => insertByCreatedAt(prev, optimistic));
      setReplyingTo(null);

      // 2) Фон: шифруем локально → outbox → очередь (она же делает отправку).
      void (async () => {
        // ГРУППА: голос шифруем msg_key_0 (один шифротекст для всех),
        // мета v=3/enc='group'. DM — прежний NaCl box (encryptVoicePayload).
        if (selectedChat.type === 'group' && selectedChat.msg_key_0) {
          try {
            const { encryptAndUploadGroupVoice } = await import("@/lib/group-upload");
            const gMeta = await encryptAndUploadGroupVoice(
              user.id, receiverId, selectedChat.msg_key_0, blob, durationSec,
            );
            setMessages((prev) =>
              prev.map((m) =>
                m.id === tempId ? { ...m, content: JSON.stringify(gMeta), voice: gMeta as any } : m,
              ),
            );
            // Групповой шифротекст уже залит — строку создаём сразу здесь
            // через send_message (или legacy INSERT, если RPC не задеплоен;
            // очередь для групп пока не умеет v=3 outbox; TODO: унификация).
            try {
              let sendResult: SendResultRow | null = null;
              let usedV2Send = false;
              if (isMessagingV2SendEnabled()) {
                const conversationId = selectedChat.chat_id || receiverId;
                try {
                  sendResult = await sendMessageRpc({
                    chatId: conversationId,
                    content: JSON.stringify(gMeta),
                    nonce: null,
                    type: "voice",
                    replyToId,
                    clientMessageId,
                  });
                  usedV2Send = true;
                } catch (v2Err) {
                  if (!isMissingRpcError(v2Err)) throw v2Err;
                  console.warn(
                    "[MESSAGING-V2] group voice send_message missing, fallback legacy:",
                    v2Err,
                  );
                }
              }
              if (!usedV2Send) {
                const { data: inserted, error } = await supabase.from("messages").insert({
                  sender_id: user.id,
                  receiver_id: receiverId,
                  type: "voice",
                  content: JSON.stringify(gMeta),
                  status: "sent",
                  reply_to_id: replyToId,
                }).select().single();
                if (error) throw error;
                sendResult = {
                  id: inserted.id,
                  chat_id: selectedChat.chat_id || receiverId,
                  client_message_id: clientMessageId,
                };
              }
              if (!sendResult) throw new Error("send_message: empty result");
              setMessages((prev) => applySendMessageResult(prev, tempId, sendResult!));
            } catch (e) {
              console.warn("[GROUP-VOICE] insert failed → pending:", e);
              if (onAddToQueue) {
                onAddToQueue({
                  ...optimistic,
                  content: JSON.stringify(gMeta),
                  voice: gMeta as any,
                  chat_id: selectedChat.chat_id || receiverId,
                  status: "pending",
                  _pending: true,
                  _pendingContent: "",
                } as PendingMessage);
              }
            }
          } catch (e) {
            console.error("[QUEUE] group voice encrypt failed:", e);
            setMessages((prev) => prev.filter((m) => m.id !== tempId));
            toast.error("Не удалось зашифровать голосовое сообщение");
          }
          return;
        }
        let payload: VoicePayload;
        try {
          // Публичный ключ берём из локального кэша чата (chats.public_key) —
          // иначе офлайн-старт упёрся бы в сетевой запрос профиля.
          payload = await encryptVoicePayload(
            user.id,
            receiverId,
            blob,
            durationSec,
            selectedChat.public_key ?? null,
          );
        } catch (e) {
          console.error("[QUEUE] voice encrypt failed:", e);
          setMessages((prev) => prev.filter((m) => m.id !== tempId));
          toast.error("Не удалось зашифровать голосовое сообщение");
          return;
        }

        try {
          const realMeta = buildVoiceMeta(payload, receiverId);
          // Реальная мета в пузыре: нужна и для досылки, и для восстановления
          // пузыря из очереди после рестарта.
          setMessages((prev) =>
            prev.map((m) =>
              m.id === tempId ? { ...m, content: JSON.stringify(realMeta), voice: realMeta } : m,
            ),
          );

          // Шифротекст — ФАЙЛОМ в AppCache (в очередь кладём только путь:
          // очередь персистится в SQLCipher и перезаписывается целиком).
          const outboxPath = await putOutboxBlob(tempId, payload.cipher);

          const pending: PendingMessage = {
            ...optimistic,
            content: JSON.stringify(realMeta),
            voice: realMeta,
            status: "pending",
            _pending: true,
            _pendingContent: "",
            media: {
              kind: "voice",
              outboxPath,
              remotePath: payload.remotePath,
              nonce: payload.nonce,
              mime: payload.mime,
              duration: realMeta.duration,
            },
          } as PendingMessage;

          if (!onAddToQueue) {
            console.error("[QUEUE] onAddToQueue не проброшен — голосовое не будет дослано");
            toast.error("Очередь отправки недоступна");
            return;
          }
          // Очередь = источник правды: она сразу же попробует отправить
          // (быстрый путь) и оставит сообщение при сетевом сбое.
          onAddToQueue(pending);
        } catch (e) {
          console.error("[QUEUE] voice queueing failed:", e);
          setMessages((prev) => prev.filter((m) => m.id !== tempId));
          toast.error("Не удалось отправить голосовое сообщение");
        }
      })();
    },
    [replyingTo],
  );

  return {
    messages,
    setMessages,
    replyingTo,
    setReplyingTo,
    editingMessage,
    setEditingMessage,
    newMessage,
    setNewMessage,
    fetchMessages,
    loadOlderMessages,
    hasMoreHistory,
    loadMessageWindow,
    handleSendMessage,
    handleEditMessage,
    handleSendVoice,
    messagesCacheKey: "",
    historyLoading,
  };
}