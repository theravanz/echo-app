"use client";

import { useState, useRef, useCallback, useEffect } from "react";
import { toast } from "sonner";
import { supabase } from "@/lib/supabase";
import {
  cacheDeleteBounded,
  cacheGetBounded,
  cacheSetBounded,
  listCacheEntriesWithPrefix,
} from "./chat-cache";
import { deleteOutboxBlob, readOutboxBlob } from "@/lib/outbox-media";
import { uploadVoiceCipher } from "@/lib/voice";
import { isPermanentMediaError, uploadFileCipher } from "@/lib/files";
import type { PendingMessage } from "./types";
import {
  ensureClientMessageId,
  isMessagingV2SendEnabled,
} from "./messaging-keyset";
import {
  ensureDirectChatRpc,
  isMissingRpcError,
  isPeerNotFoundError,
  sendMessageRpc,
} from "./messaging-rpc";

/**
 * Офлайн-очередь отправки (модель Telegram): сообщение показывается мгновенно
 * с часиками, отправка в БД/Storage — фон. Здесь живёт ЕДИНАЯ очередь для
 * текста/voice/file (DM и групп).
 *
 * Инварианты:
 *  - Персистентность: КАЖДЫЙ элемент очереди — отдельная запись в SQLCipher
 *    через chat-cache (`echo_queue_${userId}:item:${itemId}`), НЕ один
 *    перезаписываемый JSON-блоб. Legacy-блоб `echo_queue_${userId}`
 *    мигрируется поштучно при первой гидратации и удаляется только после
 *    успешной записи всех элементов.
 *  - Медиа НЕ лежит в очереди: только путь в AppCache `outbox/<tempId>.enc`
 *    (см. lib/outbox-media.ts); для групп `remotePath` — групповой путь
 *    `<sender>/g_<group>/...`, бакет выбирается по `msg.type`.
 *  - Досылка строго ПОСЛЕДОВАТЕЛЬНО (в порядке created_at), один запрос за раз.
 *  - Дедупликация на сервере — строго по `client_message_id` (без поиска по
 *    content). Для старых элементов без cid он генерируется один раз и
 *    сохраняется ДО отправки.
 *  - Ретраибельная ошибка → экспоненциальный backoff с jitter
 *    (`attempts`/`next_attempt_at` в персисте), permanent → дроп с тостом.
 *  - Все ошибки логируются с префиксом [QUEUE] и не глотаются молча.
 */

interface UseNetworkQueueReturn {
  pendingQueue: PendingMessage[];
  /** Гидратация из SQLCipher завершена (можно досылать). */
  ready: boolean;
  addToQueue: (msg: PendingMessage) => void;
  removeFromQueue: (tempId: string) => Promise<void>;
  processPendingQueue: () => Promise<QueueProcessResult[]>;
  updateLocalMessageStatus: (tempId: string, updates: Partial<PendingMessage>) => void;
  getQueueLength: () => number;
  isQueued: (tempId: string) => boolean;
  isProcessing: boolean;
}

export interface QueueProcessResult {
  tempId: string;
  ok: boolean;
  /** id строки в БД после успешной досылки. */
  realId?: string;
  /** Сервер отклонил сообщение (4xx/validation) — удалено из очереди. */
  dropped?: boolean;
  reason?: string;
}

interface LegacyPersistedQueue {
  v: number;
  items: PendingMessage[];
}

const LEGACY_QUEUE_VERSION = 1;

/** Legacy-ключ JSON-блоба очереди (для миграции/совместимости). */
export function queueCacheKey(userId: string): string {
  return `echo_queue_${userId}`;
}

/** Префикс per-item записей очереди в SQLCipher. */
export function queueItemPrefix(userId: string): string {
  return `${queueCacheKey(userId)}:item:`;
}

/** Ключ отдельного элемента очереди (одна запись SQLCipher на сообщение). */
export function queueItemKey(userId: string, itemId: string): string {
  return `${queueItemPrefix(userId)}${encodeURIComponent(itemId)}`;
}

/** Базовый шаг экспоненциального backoff очереди (мс). */
export const QUEUE_BACKOFF_BASE_MS = 1_000;
/** Предельная степень экспоненты: 1s * 2^8 = 256s (с jitter ≤ 256s). */
export const QUEUE_BACKOFF_MAX_EXP = 8;

/**
 * Экспоненциальный backoff с equal jitter:
 *   ceiling = base * 2^(attempts - 1) (степень ограничена)
 *   delay   = ceiling/2 + random() * ceiling/2  ∈ [ceiling/2, ceiling]
 * `attempts` — номер НЕУДАВШЕЙСЯ попытки (1, 2, ...). `random` инъектируется
 * для детерминированных unit-тестов.
 */
export function queueBackoffDelayMs(
  attempts: number,
  random: () => number = Math.random,
): number {
  const n = Math.max(1, Math.floor(Number.isFinite(attempts) ? attempts : 1));
  const exponent = Math.min(n - 1, QUEUE_BACKOFF_MAX_EXP);
  const ceiling = QUEUE_BACKOFF_BASE_MS * 2 ** exponent;
  const r = Number(random());
  const bounded = Number.isFinite(r) ? Math.min(1, Math.max(0, r)) : 0;
  return Math.round(ceiling / 2 + (ceiling / 2) * bounded);
}

// Генерация временного ID для локальных сообщений (pending → real swap).
const generateTempId = () => `local_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;

/** Признак локального (не подтверждённого сервером) сообщения. */
export function isTempId(id: unknown): boolean {
  return typeof id === "string" && id.startsWith("local_");
}

const ts = (m: { created_at?: string }): number => {
  const v = Date.parse(m?.created_at ?? "");
  return Number.isFinite(v) ? v : 0;
};

const byCreatedAt = (a: PendingMessage, b: PendingMessage) => ts(a) - ts(b);

/** Ошибка, ретраить которую бессмысленно (payload битый/потерян). */
class PermanentSendError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PermanentSendError";
  }
}

/** Юзер отменил отправку, пока сообщение уже ушло в работу. */
class CancelledSendError extends Error {
  constructor() {
    super("cancelled by user");
    this.name = "CancelledSendError";
  }
}

/** Разобрать legacy JSON-блоб очереди `{ v, items }`. */
export function parseLegacyQueue(raw: string | null): PendingMessage[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as LegacyPersistedQueue | null;
    const items = parsed && Array.isArray(parsed.items) ? parsed.items : [];
    return items.filter(
      (it) => it && typeof it.id === "string" && typeof it.sender_id === "string",
    );
  } catch (e) {
    console.error("[QUEUE] failed to parse legacy queue, starting empty:", e);
    return [];
  }
}

/** Разобрать одну per-item запись очереди. */
export function parseQueueItem(raw: string | null): PendingMessage | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as PendingMessage | null;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      typeof parsed.id !== "string" ||
      typeof parsed.sender_id !== "string"
    ) {
      return null;
    }
    return parsed;
  } catch (e) {
    console.error("[QUEUE] failed to parse queue item:", e);
    return null;
  }
}

/**
 * Классификация ошибки: permanent = сервер/данные отклонили без шанса на ретрай.
 * Сетевые, 5xx, 408/429 и офлайн — НЕ permanent (остаются в очереди).
 */
function isPermanentQueueError(err: unknown): boolean {
  if (err instanceof PermanentSendError) return true;
  const e = err as any;
  if (e?.cancelled) return true;
  if (e?.offline || e?.paused) return false;
  if (isPermanentMediaError(e)) return true;
  // Postgres/PostgREST: class 22 (data), 23 (integrity), 42 (access) → ретрай не поможет.
  const code = typeof e?.code === "string" ? e.code : "";
  if (/^(22|23|42)/.test(code)) return true;
  const status =
    typeof e?.status === "number" ? e.status : typeof e?.statusCode === "number" ? e.statusCode : undefined;
  if (status && status >= 400 && status < 500 && status !== 408 && status !== 429) return true;
  return false;
}

function describeError(err: unknown): string {
  const e = err as any;
  const parts = [e?.code, e?.message, e?.details, e?.hint, e?.status ? `status=${e.status}` : ""].filter(
    (p) => typeof p === "string" && p.length > 0,
  );
  return parts.length > 0 ? parts.join(" | ") : String(err);
}

function isOfflineNow(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

/**
 * Идемпотентность после краша: приложение могло умереть между INSERT и
 * удалением из очереди. Единственный ключ дедупликации —
 * `client_message_id` (partial unique index `messages_client_id_uidx` из
 * 0032). Поиска по content нет: одинаковый шифротекст/мета не делает
 * сообщения одним и тем же, а разные ключи шифрования его и не совпадут.
 */
export async function findExistingRowId(
  msg: PendingMessage,
  clientMessageId?: string | null,
): Promise<string | null> {
  const cid = clientMessageId || msg.client_message_id || "";
  if (!cid) return null;
  const { data, error } = await supabase
    .from("messages")
    .select("id")
    .eq("sender_id", msg.sender_id)
    .eq("client_message_id", cid)
    .limit(1);
  if (error) {
    // Колонка/индекс отсутствуют (старый сервер) — считаем, что строки нет.
    if (isMissingColumnError(error)) return null;
    throw error;
  }
  return data?.[0]?.id ?? null;
}

export function isMissingColumnError(err: unknown): boolean {
  const e = err as any;
  const code = typeof e?.code === "string" ? e.code : "";
  if (code === "42703" || code === "42P01" || code === "PGRST204") return true;
  const text = `${e?.message ?? ""}`.toLowerCase();
  return text.includes("column") && text.includes("does not exist");
}

function isChatNotFoundError(err: unknown): boolean {
  const e = err as any;
  const text = `${e?.message ?? ""} ${e?.details ?? ""}`.toLowerCase();
  return text.includes("chat_not_found") || text.includes("dm_peer_missing");
}

/** Отправить одно сообщение: медиа → Storage, затем send_message RPC / INSERT. */
export async function sendQueuedMessage(
  msg: PendingMessage,
  isCancelled: () => boolean,
  clientMessageId: string,
): Promise<string> {
  if (isCancelled()) throw new CancelledSendError();

  // 1) Дедупликация после краша (ДО загрузки медиа и отправки — экономим
  //    Storage и БД). Единственный ключ — client_message_id; поиска по
  //    content нет.
  const existingId = await findExistingRowId(msg, clientMessageId);
  if (existingId) {
    console.log(`[QUEUE] уже в БД, дубль не создаём: ${msg.id} → ${existingId}`);
    return existingId;
  }

  // Юзер мог нажать «Отменить отправку», пока шёл дедуп.
  if (isCancelled()) throw new CancelledSendError();

  // 2) Медиа: шифротекст из outbox-файла → Storage (фоновая часть отправки).
  //    Работает одинаково для DM и групп: бакет выбирается по типу, а
  //    `remotePath` уже содержит корректный путь (в т.ч. g_<groupId>).
  if (msg.type === "voice" || msg.type === "file") {
    const media = msg.media;
    if (!media?.outboxPath || !media.remotePath) {
      throw new PermanentSendError(`медиа-пейлоад отсутствует в очереди (${msg.type})`);
    }
    const cipher = await readOutboxBlob(media.outboxPath);
    if (!cipher) {
      throw new PermanentSendError(`шифротекст outbox не найден: ${media.outboxPath}`);
    }
    if (msg.type === "voice") await uploadVoiceCipher(cipher, media.remotePath);
    else await uploadFileCipher(cipher, media.remotePath);
  }

  // Юзер мог нажать «Отменить отправку», пока шёл upload.
  if (isCancelled()) throw new CancelledSendError();

  // 3) Отправка. Phase 6 Stage 1: send_message RPC с client_message_id
  //    (атомарный seq_id + chat_summary + outbox). Если RPC ещё не задеплоен
  //    или диалог не забэкфиллен — legacy INSERT без потери сообщения.
  if (isMessagingV2SendEnabled()) {
    let conversationId: string | null = msg.chat_id ?? null;
    try {
      // Для групп chat_id == groups.id известен локально; ensure_direct_chat
      // нужен только DM-чату без маппинга conversations.id.
      if (!conversationId) {
        conversationId = await ensureDirectChatRpc(msg.receiver_id);
      }
      const result = await sendMessageRpc({
        chatId: conversationId,
        content: msg.content,
        nonce: msg.nonce ?? null,
        type: msg.type || "text",
        replyToId: msg.reply_to_id || null,
        clientMessageId,
      });
      if (isCancelled()) throw new CancelledSendError();
      return String(result.id);
    } catch (err) {
      if (err instanceof CancelledSendError) throw err;
      const recoverable =
        isMissingRpcError(err) ||
        isPeerNotFoundError(err) ||
        isMissingColumnError(err) ||
        isChatNotFoundError(err);
      if (!recoverable) throw err;
      console.warn("[MESSAGING-V2] queue send_message unavailable, fallback legacy:", err);
    }
  }

  // Legacy-строка: ровно то, что было в оптимистичном сообщении
  // (для текста content — E2EE-шифротекст, для медиа — plaintext-мета).
  const row: Record<string, any> = {
    sender_id: msg.sender_id,
    receiver_id: msg.receiver_id,
    content: msg.content,
    type: msg.type || "text",
    status: "sent",
    reply_to_id: msg.reply_to_id || null,
  };
  if (msg.nonce) row.nonce = msg.nonce;
  if (clientMessageId) row.client_message_id = clientMessageId;

  const { data, error } = await supabase.from("messages").insert(row).select("id").single();
  if (error) {
    // Старый сервер без колонки client_message_id: повторяем без неё.
    if (row.client_message_id && isMissingColumnError(error)) {
      delete row.client_message_id;
      const retry = await supabase.from("messages").insert(row).select("id").single();
      if (retry.error) throw retry.error;
      return retry.data.id as string;
    }
    throw error;
  }
  return data.id as string;
}

/** Снести outbox-файл сообщения (после успешной досылки или дропа). */
async function cleanupOutbox(msg: PendingMessage): Promise<void> {
  const outboxPath = msg.media?.outboxPath;
  if (!outboxPath) return;
  try {
    await deleteOutboxBlob(outboxPath);
  } catch (e) {
    console.error("[QUEUE] outbox cleanup failed:", e);
  }
}

export function useNetworkQueue(userId?: string | null): UseNetworkQueueReturn {
  const [pendingQueue, setPendingQueue] = useState<PendingMessage[]>([]);
  const [ready, setReady] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);

  const pendingQueueRef = useRef<PendingMessage[]>([]);
  const userIdRef = useRef<string | null>(userId ?? null);
  userIdRef.current = userId ?? null;
  /** Под какой аккаунт гидратирована текущая очередь (защита от утечки между аккаунтами). */
  const hydratedUserIdRef = useRef<string | null>(null);

  const processingRef = useRef(false);
  const inFlightRef = useRef<Set<string>>(new Set());
  /** id, успешно отправленные в этой сессии — чтобы гидратация не вернула их назад. */
  const settledIdsRef = useRef<Set<string>>(new Set());
  /** id, отменённые юзером — in-flight отправка обязана прерваться до INSERT. */
  const cancelledIdsRef = useRef<Set<string>>(new Set());
  /** Сериализация персистентных операций очереди (per-item write/delete). */
  const persistChainRef = useRef<Promise<void>>(Promise.resolve());

  const enqueuePersist = useCallback((task: () => Promise<void>): Promise<void> => {
    const run = persistChainRef.current.then(task, task);
    persistChainRef.current = run.catch((e) => console.error("[QUEUE] persist task failed:", e));
    return run;
  }, []);

  /**
   * Дифф очереди → поштучные записи SQLCipher: изменившиеся/новые элементы
   * пишутся только своим ключом, удалённые — удаляются своим ключом.
   * Никакого переписывания всей очереди одним JSON-блобом.
   */
  const persistDiff = useCallback(
    (prev: PendingMessage[], next: PendingMessage[], uidOverride?: string) => {
      const uid = uidOverride ?? userIdRef.current;
      if (!uid) {
        if (next.length > 0) console.warn("[QUEUE] нет userId — очередь не персистится");
        return;
      }
      const prevById = new Map(prev.map((m) => [m.id, m]));
      const nextById = new Map(next.map((m) => [m.id, m]));
      const writes: PendingMessage[] = [];
      const deletes: string[] = [];
      for (const item of next) {
        const old = prevById.get(item.id);
        if (!old || JSON.stringify(old) !== JSON.stringify(item)) writes.push(item);
      }
      for (const id of prevById.keys()) {
        if (!nextById.has(id)) deletes.push(id);
      }
      if (writes.length === 0 && deletes.length === 0) return;
      void enqueuePersist(async () => {
        for (const item of writes) {
          try {
            const ok = await cacheSetBounded(
              queueItemKey(uid, item.id),
              JSON.stringify(item),
            );
            if (!ok) console.error(`[QUEUE] persist item failed: ${item.id}`);
          } catch (e) {
            console.error(`[QUEUE] persist item failed: ${item.id}`, e);
          }
        }
        for (const id of deletes) {
          try {
            const ok = await cacheDeleteBounded(queueItemKey(uid, id));
            if (!ok) console.error(`[QUEUE] delete persisted item failed: ${id}`);
          } catch (e) {
            console.error(`[QUEUE] delete persisted item failed: ${id}`, e);
          }
        }
      });
    },
    [enqueuePersist],
  );

  /** Единая точка изменения очереди: ref (синхронно) → state → SQLCipher. */
  const applyQueue = useCallback(
    (items: PendingMessage[]) => {
      const prev = pendingQueueRef.current;
      const sorted = [...items].sort(byCreatedAt);
      pendingQueueRef.current = sorted;
      setPendingQueue(sorted);
      persistDiff(prev, sorted);
    },
    [persistDiff],
  );

  // Гидратация из SQLCipher. Сначала per-item записи, затем legacy-блоб
  // (одноразовая миграция). Локальные (добавленные, пока шло чтение) не
  // теряем: они перетирают одноимённые элементы из хранилища.
  useEffect(() => {
    if (!userId) {
      // Разлогин: чужую очередь в новой сессии не показываем и не персистим
      // под другим аккаунтом (при повторном входе она придёт из SQLCipher).
      if (hydratedUserIdRef.current !== null) {
        console.log("[QUEUE] logout → очередь очищена из памяти");
        pendingQueueRef.current = [];
        setPendingQueue([]);
        settledIdsRef.current.clear();
        cancelledIdsRef.current.clear();
        hydratedUserIdRef.current = null;
      }
      setReady(false);
      return;
    }
    let cancelled = false;
    // Смена аккаунта: очередь другого юзера не переносим.
    if (hydratedUserIdRef.current !== null && hydratedUserIdRef.current !== userId) {
      console.log(`[QUEUE] смена аккаунта ${hydratedUserIdRef.current} → ${userId}: очередь сброшена`);
      pendingQueueRef.current = [];
      setPendingQueue([]);
      settledIdsRef.current.clear();
      cancelledIdsRef.current.clear();
    }
    setReady(false);

    (async () => {
      let perItem: PendingMessage[] = [];
      try {
        const entries = await listCacheEntriesWithPrefix(queueItemPrefix(userId));
        if (entries.length > 0) {
          const raws = await Promise.all(entries.map((entry) => cacheGetBounded(entry.key)));
          for (let i = 0; i < entries.length; i++) {
            const raw = raws[i];
            if (raw == null) continue;
            const item = parseQueueItem(raw);
            if (item) perItem.push(item);
            else console.warn(`[QUEUE] пропущена битая запись очереди: ${entries[i].key}`);
          }
        }
      } catch (e) {
        console.error("[QUEUE] hydrate item records failed:", e);
      }

      let legacyRaw: string | null = null;
      let legacyItems: PendingMessage[] = [];
      try {
        legacyRaw = await cacheGetBounded(queueCacheKey(userId));
        legacyItems = parseLegacyQueue(legacyRaw);
      } catch (e) {
        console.error("[QUEUE] hydrate legacy blob failed:", e);
      }
      if (cancelled) return;

      const perItemMap = new Map<string, PendingMessage>();
      for (const it of perItem) perItemMap.set(it.id, it);
      const storedMap = new Map<string, PendingMessage>(perItemMap);
      for (const it of legacyItems) {
        // Per-item запись свежее legacy-блоба (миграция могла прерваться).
        if (!storedMap.has(it.id)) storedMap.set(it.id, it);
      }

      const merged = new Map<string, PendingMessage>();
      for (const it of storedMap.values()) {
        if (!settledIdsRef.current.has(it.id)) merged.set(it.id, it);
      }
      for (const it of pendingQueueRef.current) {
        if (!settledIdsRef.current.has(it.id)) merged.set(it.id, it);
      }
      const items = [...merged.values()].sort(byCreatedAt);
      pendingQueueRef.current = items;
      setPendingQueue(items);
      hydratedUserIdRef.current = userId;
      console.log(
        `[QUEUE] hydrated: ${items.length} (per-item: ${perItem.length}, legacy: ${legacyItems.length})`,
      );

      // Записываем только те элементы, которых нет в per-item или которые
      // изменились локально; legacy-блоб удаляем ТОЛЬКО после успешной
      // записи всех актуальных элементов поштучно.
      const toWrite = items.filter((it) => {
        const persisted = perItemMap.get(it.id);
        return !persisted || JSON.stringify(persisted) !== JSON.stringify(it);
      });
      await enqueuePersist(async () => {
        let allWritesOk = true;
        for (const it of toWrite) {
          try {
            const ok = await cacheSetBounded(queueItemKey(userId, it.id), JSON.stringify(it));
            if (!ok) {
              allWritesOk = false;
              console.error(`[QUEUE] persist item failed: ${it.id}`);
            }
          } catch (e) {
            allWritesOk = false;
            console.error(`[QUEUE] persist item failed: ${it.id}`, e);
          }
        }
        if (legacyRaw !== null) {
          if (allWritesOk) {
            try {
              const deleted = await cacheDeleteBounded(queueCacheKey(userId));
              if (deleted) console.log("[QUEUE] legacy JSON blob migrated to per-item records");
              else console.warn("[QUEUE] legacy blob delete failed — retry next hydrate");
            } catch (e) {
              console.warn("[QUEUE] legacy blob delete failed:", e);
            }
          } else {
            console.warn("[QUEUE] legacy blob kept: per-item migration incomplete");
          }
        }
      });
      if (cancelled) return;
      setReady(true);
    })();

    return () => {
      cancelled = true;
    };
  }, [userId, enqueuePersist]);

  /** Добавить в очередь. Идемпотентно по temp-id: повторный add не создаёт дубль. */
  const addToQueue = useCallback(
    (msg: PendingMessage) => {
      if (!msg?.id) {
        console.error("[QUEUE] addToQueue: сообщение без id, пропуск");
        return;
      }
      // Один client_message_id на логическое сообщение: персистим в SQLCipher,
      // чтобы рестарт приложения/повтор не создали дубль на сервере.
      const { clientMessageId, generated } = ensureClientMessageId(msg.client_message_id);
      const stamped: PendingMessage = {
        ...(generated ? { ...msg, client_message_id: clientMessageId } : msg),
        attempts: msg.attempts ?? 0,
        next_attempt_at: msg.next_attempt_at ?? 0,
      };
      const existing = pendingQueueRef.current.find((m) => m.id === msg.id);
      if (existing) {
        console.warn(`[QUEUE] дедупликация: ${msg.id} уже в очереди — обновляю мету`);
        const keepCid = existing.client_message_id || stamped.client_message_id;
        applyQueue(
          pendingQueueRef.current.map((m) =>
            m.id === msg.id
              ? {
                  ...m,
                  ...stamped,
                  client_message_id: keepCid,
                  attempts: existing.attempts ?? stamped.attempts ?? 0,
                  next_attempt_at: existing.next_attempt_at ?? stamped.next_attempt_at ?? 0,
                }
              : m,
          ),
        );
        return;
      }
      applyQueue([...pendingQueueRef.current, stamped]);
    },
    [applyQueue],
  );

  const updateLocalMessageStatus = useCallback(
    (tempId: string, updates: Partial<PendingMessage>) => {
      if (!pendingQueueRef.current.some((m) => m.id === tempId)) return;
      applyQueue(pendingQueueRef.current.map((m) => (m.id === tempId ? { ...m, ...updates } : m)));
    },
    [applyQueue],
  );

  /** Отмена отправки (юзер) или дроп: убрать из очереди и снести outbox-файл. */
  const removeFromQueue = useCallback(
    async (tempId: string) => {
      const item = pendingQueueRef.current.find((m) => m.id === tempId);
      if (!item) {
        console.warn(`[QUEUE] removeFromQueue: ${tempId} нет в очереди`);
        return;
      }
      settledIdsRef.current.add(tempId);
      cancelledIdsRef.current.add(tempId);
      applyQueue(pendingQueueRef.current.filter((m) => m.id !== tempId));
      const outboxPath = item.media?.outboxPath;
      if (outboxPath) {
        try {
          await deleteOutboxBlob(outboxPath);
        } catch (e) {
          console.error("[QUEUE] outbox cleanup failed:", e);
        }
      }
    },
    [applyQueue],
  );

  /**
   * Один проход по очереди: СТРОГО последовательно, в порядке created_at.
   * Элементы, чей next_attempt_at ещё не наступил (backoff), пропускаются.
   * Успех → удаляем из очереди (+ outbox) и возвращаем real-id для swap.
   * Ретраибельная ошибка → attempts+1, экспоненциальный backoff с jitter.
   * Permanent (4xx/validation) → дроп с тостом.
   */
  const processPendingQueue = useCallback(async (): Promise<QueueProcessResult[]> => {
    if (processingRef.current) {
      console.log("[QUEUE] уже идёт досылка — повторный вызов пропущен");
      return [];
    }
    if (!userIdRef.current) return [];
    if (isOfflineNow()) {
      console.log("[QUEUE] офлайн — досылка отложена");
      return [];
    }

    const snapshot = [...pendingQueueRef.current].sort(byCreatedAt);
    if (snapshot.length === 0) return [];
    const now = Date.now();
    const eligible = snapshot.filter((m) => !m.next_attempt_at || m.next_attempt_at <= now);
    if (eligible.length === 0) {
      const earliest = Math.min(...snapshot.map((m) => m.next_attempt_at ?? now));
      console.log(`[QUEUE] все элементы в backoff (ближайший через ${Math.max(0, earliest - now)}мс)`);
      return [];
    }

    processingRef.current = true;
    setIsProcessing(true);
    console.log(`[QUEUE] досылка ${eligible.length} из ${snapshot.length} сообщений...`);
    const results: QueueProcessResult[] = [];

    try {
      for (const item of eligible) {
        // Юзер мог отменить сообщение, пока шла очередь.
        if (!pendingQueueRef.current.some((m) => m.id === item.id)) {
          console.log(`[QUEUE] ${item.id} отменено до отправки — пропуск`);
          continue;
        }
        if (inFlightRef.current.has(item.id)) continue;
        inFlightRef.current.add(item.id);

        try {
          const latest = pendingQueueRef.current.find((m) => m.id === item.id) ?? item;
          // Старые элементы очереди (до Phase 6) не имели client_message_id:
          // генерируем один раз и сохраняем в SQLCipher ДО отправки.
          const { clientMessageId, generated } = ensureClientMessageId(latest.client_message_id);
          if (generated) {
            applyQueue(
              pendingQueueRef.current.map((m) =>
                m.id === item.id ? { ...m, client_message_id: clientMessageId } : m,
              ),
            );
          }
          const realId = await sendQueuedMessage(
            { ...latest, client_message_id: clientMessageId },
            () => cancelledIdsRef.current.has(item.id),
            clientMessageId,
          );
          settledIdsRef.current.add(item.id);
          applyQueue(pendingQueueRef.current.filter((m) => m.id !== item.id));
          await cleanupOutbox(latest);
          results.push({ tempId: item.id, ok: true, realId });
          console.log(`[QUEUE] отправлено ${item.id} → ${realId}`);
        } catch (err) {
          const reason = describeError(err);
          if (err instanceof CancelledSendError) {
            // Юзер отменил во время отправки: строка в БД не создана,
            // тост не нужен (отмена уже отражена в UI).
            console.log(`[QUEUE] ${item.id} отменено во время отправки — до БД не дошло`);
            results.push({ tempId: item.id, ok: false, dropped: true, reason });
          } else if (isPermanentQueueError(err)) {
            console.error(`[QUEUE] сервер отклонил ${item.id} — дроп:`, reason);
            settledIdsRef.current.add(item.id);
            applyQueue(pendingQueueRef.current.filter((m) => m.id !== item.id));
            await cleanupOutbox(item);
            toast.error("Сообщение отклонено сервером и удалено из очереди");
            results.push({ tempId: item.id, ok: false, dropped: true, reason });
          } else {
            const latest = pendingQueueRef.current.find((m) => m.id === item.id) ?? item;
            const attempts = (latest.attempts ?? 0) + 1;
            const delayMs = queueBackoffDelayMs(attempts);
            const nextAttemptAt = Date.now() + delayMs;
            applyQueue(
              pendingQueueRef.current.map((m) =>
                m.id === item.id
                  ? { ...m, attempts, next_attempt_at: nextAttemptAt }
                  : m,
              ),
            );
            console.warn(
              `[QUEUE] ${item.id} остаётся в очереди (attempt=${attempts}, ` +
                `retry через ${Math.round(delayMs)}мс):`,
              reason,
            );
            results.push({ tempId: item.id, ok: false, reason });
          }
        } finally {
          inFlightRef.current.delete(item.id);
        }
      }
    } finally {
      processingRef.current = false;
      setIsProcessing(false);
    }

    const ok = results.filter((r) => r.ok).length;
    const dropped = results.filter((r) => r.dropped).length;
    console.log(
      `[QUEUE] проход завершён: ok=${ok}, dropped=${dropped}, ` +
        `retry=${results.length - ok - dropped}, осталось=${pendingQueueRef.current.length}`,
    );
    return results;
  }, [applyQueue]);

  // Авто-ретрай по расписанию backoff: ближайший next_attempt_at взводит
  // таймер; после неудачи очередь обновляется и таймер перевзводится.
  useEffect(() => {
    if (!ready || !userId) return;
    if (pendingQueue.length === 0) return;
    if (isOfflineNow()) return;
    const now = Date.now();
    const earliest = Math.min(...pendingQueue.map((m) => m.next_attempt_at ?? 0));
    const delayMs = Math.max(50, earliest - now);
    const timer = setTimeout(() => {
      void processPendingQueue();
    }, delayMs);
    return () => clearTimeout(timer);
  }, [pendingQueue, ready, userId, processPendingQueue]);

  const getQueueLength = useCallback(() => pendingQueueRef.current.length, []);
  const isQueued = useCallback((tempId: string) => pendingQueueRef.current.some((m) => m.id === tempId), []);

  return {
    pendingQueue,
    ready,
    addToQueue,
    removeFromQueue,
    processPendingQueue,
    updateLocalMessageStatus,
    getQueueLength,
    isQueued,
    isProcessing,
  };
}

export { generateTempId };
