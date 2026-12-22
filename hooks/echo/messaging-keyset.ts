// Чистая keyset/курсорная логика Phase 6 Stage 1.
// Без React/Supabase-зависимостей — покрывается unit-тестами напрямую.

export const MESSAGES_PAGE_SIZE = 50;
export const CHAT_LIST_PAGE_SIZE = 100;
export const MAX_MESSAGE_PAGE_SIZE = 200;

export interface KeysetRow {
  id: string;
  seq_id?: number | string | null;
  created_at?: string | null;
  client_message_id?: string | null;
  status?: string | null;
  _pending?: boolean;
}

export interface SendResultRow {
  id: string;
  chat_id?: string | null;
  seq_id?: number | string | null;
  created_at?: string | null;
  sender_id?: string | null;
  receiver_id?: string | null;
  type?: string | null;
  client_message_id?: string | null;
  deduplicated?: boolean;
}

export interface NormalizedMessagePage<T extends KeysetRow> {
  messages: T[];
  nextBeforeSeq: number | null;
  nextAfterSeq: number | null;
  hasMore: boolean;
}

/**
 * Флаги rollout: по умолчанию включены (Stage 1 уже содержит fallback на
 * legacy), явные false/0/off возвращают старый путь без пересборки кода.
 */
export function parseMessagingFlag(value: string | undefined | null): boolean {
  if (value === undefined || value === null || value === "") return true;
  const norm = String(value).trim().toLowerCase();
  return !(norm === "0" || norm === "false" || norm === "off" || norm === "no");
}

export function isMessagingV2ReadEnabled(): boolean {
  const raw =
    typeof process !== "undefined"
      ? process.env.NEXT_PUBLIC_MESSAGING_V2_READ
      : undefined;
  return parseMessagingFlag(raw);
}

export function isMessagingV2SendEnabled(): boolean {
  const raw =
    typeof process !== "undefined"
      ? process.env.NEXT_PUBLIC_MESSAGING_V2_SEND
      : undefined;
  return parseMessagingFlag(raw);
}

/** Dual-read сравнение v2/legacy — по умолчанию выключено (только rollout). */
export function parseOptInFlag(value: string | undefined | null): boolean {
  if (value === undefined || value === null || value === "") return false;
  const norm = String(value).trim().toLowerCase();
  return norm === "1" || norm === "true" || norm === "on" || norm === "yes";
}

export function isMessagingV2DualReadEnabled(): boolean {
  const raw =
    typeof process !== "undefined"
      ? process.env.NEXT_PUBLIC_MESSAGING_V2_DUAL_READ
      : undefined;
  return parseOptInFlag(raw);
}

export function toSeqId(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const int = Math.trunc(n);
  return int > 0 ? int : null;
}

export function toNonNegativeInt(value: unknown): number {
  if (value === null || value === undefined || value === "") return 0;
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.trunc(n));
}

export function clampPageLimit(limit: unknown, fallback = MESSAGES_PAGE_SIZE): number {
  const n = Math.floor(Number(limit));
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(MAX_MESSAGE_PAGE_SIZE, Math.max(1, n));
}

function createdAtMs(row: { created_at?: string | null }): number {
  const v = Date.parse(row?.created_at ?? "");
  return Number.isFinite(v) ? v : 0;
}

/** Хронологический порядок: seq_id, затем created_at, затем id. */
export function compareMessagesChronological(a: KeysetRow, b: KeysetRow): number {
  const sa = toSeqId(a?.seq_id);
  const sb = toSeqId(b?.seq_id);
  if (sa !== null && sb !== null && sa !== sb) return sa - sb;
  const dt = createdAtMs(a) - createdAtMs(b);
  if (dt !== 0) return dt;
  return String(a?.id ?? "").localeCompare(String(b?.id ?? ""));
}

function preferRow<T extends KeysetRow>(a: T, b: T): T {
  // Подтверждённая серверная строка важнее локальной pending-копии.
  const pa = Boolean(a?._pending);
  const pb = Boolean(b?._pending);
  if (pa !== pb) return pa ? b : a;
  const sa = toSeqId(a?.seq_id);
  const sb = toSeqId(b?.seq_id);
  if (sa !== null && sb === null) return a;
  if (sb !== null && sa === null) return b;
  return b;
}

/**
 * Дедупликация по id и по client_message_id.
 * Нужна при склейке страниц keyset, кэша и оптимистичных сообщений очереди.
 */
export function dedupeMessages<T extends KeysetRow>(rows: T[]): T[] {
  const byId = new Map<string, T>();
  for (const row of rows || []) {
    if (!row || row.id === undefined || row.id === null) continue;
    const id = String(row.id);
    if (!id) continue;
    const prev = byId.get(id);
    byId.set(id, prev ? preferRow(prev, row) : row);
  }

  const out: T[] = [];
  const byClientId = new Map<string, number>();
  for (const row of byId.values()) {
    const cid = row.client_message_id ? String(row.client_message_id) : "";
    if (!cid) {
      out.push(row);
      continue;
    }
    const existingIndex = byClientId.get(cid);
    if (existingIndex === undefined) {
      byClientId.set(cid, out.length);
      out.push(row);
      continue;
    }
    const preferred = preferRow(out[existingIndex], row);
    out[existingIndex] = preferred;
  }
  return out;
}

/**
 * Сервер отдаёт страницу `before` в DESC-порядке (новые → старые).
 * Разворачиваем в хронологию, считаем keyset-курсоры и has_more.
 */
export function normalizeBeforePage<T extends KeysetRow>(
  rows: T[],
  limit = MESSAGES_PAGE_SIZE,
): NormalizedMessagePage<T> {
  const safeLimit = clampPageLimit(limit);
  const unique = dedupeMessages(rows || []).sort(compareMessagesChronological);
  const seqs = unique
    .map((r) => toSeqId(r.seq_id))
    .filter((n): n is number => n !== null);
  return {
    messages: unique,
    nextBeforeSeq: seqs.length > 0 ? Math.min(...seqs) : null,
    nextAfterSeq: seqs.length > 0 ? Math.max(...seqs) : null,
    hasMore: (rows?.length ?? 0) >= safeLimit && seqs.length > 0,
  };
}

/** Gap-fill страница `after` приходит в ASC-порядке. */
export function normalizeAfterPage<T extends KeysetRow>(
  rows: T[],
  limit = MESSAGES_PAGE_SIZE,
  fallbackAfterSeq = 0,
): NormalizedMessagePage<T> {
  const safeLimit = clampPageLimit(limit);
  const unique = dedupeMessages(rows || []).sort(compareMessagesChronological);
  const seqs = unique
    .map((r) => toSeqId(r.seq_id))
    .filter((n): n is number => n !== null);
  const fallback = toNonNegativeInt(fallbackAfterSeq);
  return {
    messages: unique,
    nextBeforeSeq: seqs.length > 0 ? Math.min(...seqs) : null,
    nextAfterSeq: seqs.length > 0 ? Math.max(...seqs) : fallback,
    hasMore: (rows?.length ?? 0) >= safeLimit && seqs.length > 0,
  };
}

/** Окно вокруг закреплённого сообщения уже приходит в ASC-порядке. */
export function normalizeMessageWindow<T extends KeysetRow>(rows: T[]): T[] {
  return dedupeMessages(rows || []).sort(compareMessagesChronological);
}

export function mergeMessagePages<T extends KeysetRow>(existing: T[], incoming: T[]): T[] {
  return dedupeMessages([...(existing || []), ...(incoming || [])]).sort(
    compareMessagesChronological,
  );
}

export function oldestSeqId(rows: KeysetRow[]): number | null {
  let min: number | null = null;
  for (const row of rows || []) {
    const seq = toSeqId(row?.seq_id);
    if (seq === null) continue;
    if (min === null || seq < min) min = seq;
  }
  return min;
}

export function newestSeqId(rows: KeysetRow[]): number {
  let max = 0;
  for (const row of rows || []) {
    const seq = toSeqId(row?.seq_id);
    if (seq !== null && seq > max) max = seq;
  }
  return max;
}

/**
 * Клиентский курсор прочтения: монотонный, не превышает last_seq чата
 * (аналог `last_read_seq = GREATEST(last_read_seq, LEAST(candidate, last_seq))`).
 */
export function advanceReadCursor(
  current: unknown,
  candidate: unknown,
  maxSeq?: unknown,
): number {
  const cur = toNonNegativeInt(current);
  let next = toNonNegativeInt(candidate);
  // maxSeq === undefined — «голова чата неизвестна, не ограничиваем».
  // maxSeq === null / невалидный — у чата нет сообщений, курсор не растёт.
  if (maxSeq !== undefined) {
    const cap = toSeqId(maxSeq);
    next = cap === null ? 0 : Math.min(next, cap);
  }
  return Math.max(cur, next);
}

export function readCursorForRows(rows: KeysetRow[]): number {
  return newestSeqId(rows);
}

/** Точный unread из курсоров сервера: GREATEST(last_seq - last_read_seq, 0). */
export function computeUnreadCount(lastSeq: unknown, lastReadSeq: unknown): number {
  return Math.max(toNonNegativeInt(lastSeq) - toNonNegativeInt(lastReadSeq), 0);
}

export function normalizeUnreadCount(value: unknown): number {
  return toNonNegativeInt(value);
}

export interface ChatListCursorRow {
  chat_id: string;
  last_message_at?: string | null;
}

/**
 * Keyset-курсор списка чатов: (last_message_at, chat_id) последней строки
 * страницы. null — курсор построить нельзя (остановиться, не зациклиться).
 */
export function nextChatListCursor<T extends ChatListCursorRow>(
  rows: T[],
): { beforeTs: string; beforeChatId: string } | null {
  const last = rows?.[rows.length - 1];
  if (!last?.chat_id) return null;
  const ts = last.last_message_at;
  if (!ts) return null;
  return { beforeTs: ts, beforeChatId: String(last.chat_id) };
}

export function chatListHasMore(rows: unknown[], limit: number): boolean {
  return (rows?.length ?? 0) >= clampPageLimit(limit, CHAT_LIST_PAGE_SIZE);
}

export interface ChatListLike {
  id: string;
  unreadCount?: number | null;
  lastMessageTime?: string | null;
  lastMessage?: string | null;
}

export interface ChatListDiff {
  hasDiff: boolean;
  missingInV2: string[];
  missingInLegacy: string[];
  unreadMismatch: Array<{ id: string; v2: number; legacy: number }>;
  lastMessageTimeMismatch: Array<{ id: string; v2: string | null; legacy: string | null }>;
  previewMismatch: string[];
}

/**
 * Dual-read сверка списков DM: наличие чатов, unread, время и превью
 * последнего сообщения. Чистая функция — логируется в rollout, не влияет на UI.
 */
export function compareChatLists(v2: ChatListLike[], legacy: ChatListLike[]): ChatListDiff {
  const v2ById = new Map((v2 || []).map((c) => [String(c.id), c]));
  const legacyById = new Map((legacy || []).map((c) => [String(c.id), c]));
  const missingInV2: string[] = [];
  const missingInLegacy: string[] = [];
  const unreadMismatch: ChatListDiff["unreadMismatch"] = [];
  const lastMessageTimeMismatch: ChatListDiff["lastMessageTimeMismatch"] = [];
  const previewMismatch: string[] = [];

  for (const id of legacyById.keys()) {
    if (!v2ById.has(id)) missingInV2.push(id);
  }
  for (const [id, a] of v2ById) {
    const b = legacyById.get(id);
    if (!b) {
      missingInLegacy.push(id);
      continue;
    }
    const ua = toNonNegativeInt(a.unreadCount);
    const ub = toNonNegativeInt(b.unreadCount);
    if (ua !== ub) unreadMismatch.push({ id, v2: ua, legacy: ub });
    const ta = a.lastMessageTime ?? null;
    const tb = b.lastMessageTime ?? null;
    if (ta !== tb) lastMessageTimeMismatch.push({ id, v2: ta, legacy: tb });
    if ((a.lastMessage ?? "") !== (b.lastMessage ?? "")) previewMismatch.push(id);
  }

  const hasDiff =
    missingInV2.length > 0 ||
    missingInLegacy.length > 0 ||
    unreadMismatch.length > 0 ||
    lastMessageTimeMismatch.length > 0 ||
    previewMismatch.length > 0;
  return {
    hasDiff,
    missingInV2,
    missingInLegacy,
    unreadMismatch,
    lastMessageTimeMismatch,
    previewMismatch,
  };
}

export function generateClientMessageId(randomUuid?: () => string): string {
  if (randomUuid) return randomUuid();
  const c = (globalThis as any).crypto as Crypto | undefined;
  if (c && typeof c.randomUUID === "function") {
    try {
      return c.randomUUID();
    } catch {
      /* fallback below */
    }
  }
  const bytes = new Uint8Array(16);
  if (c && typeof c.getRandomValues === "function") {
    c.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Один client_message_id на логическое сообщение: повтор/рестарт очереди
 * переиспользует существующий id, а не генерирует новый.
 */
export function ensureClientMessageId(
  existing: unknown,
  generate: () => string = generateClientMessageId,
): { clientMessageId: string; generated: boolean } {
  const value = typeof existing === "string" ? existing.trim() : "";
  if (value) return { clientMessageId: value, generated: false };
  return { clientMessageId: generate(), generated: true };
}

/**
 * Замена optimistic temp-id на серверный результат send_message
 * (включая идемпотентный дубль: возвращённый существующий id не создаёт
 * вторую строку в UI, а temp-сообщение убирается).
 */
export function applySendMessageResult<T extends KeysetRow>(
  messages: T[],
  tempId: string,
  result: SendResultRow,
): T[] {
  const serverId = result?.id ? String(result.id) : "";
  if (!serverId) return messages || [];
  const list = messages || [];
  const temp = list.find((m) => String(m.id) === String(tempId));
  const existing = list.find((m) => String(m.id) === serverId);
  const merged: any = {
    ...(existing || {}),
    ...(temp || {}),
    id: serverId,
    status: "sent",
    _pending: false,
    chat_id: result.chat_id ?? (temp as any)?.chat_id ?? (existing as any)?.chat_id ?? null,
    seq_id:
      result.seq_id ?? (temp as any)?.seq_id ?? (existing as any)?.seq_id ?? null,
    created_at:
      result.created_at ?? (temp as any)?.created_at ?? (existing as any)?.created_at ?? null,
    client_message_id:
      result.client_message_id ??
      (temp as any)?.client_message_id ??
      (existing as any)?.client_message_id ??
      null,
  };
  if (result.sender_id) merged.sender_id = result.sender_id;
  if (result.receiver_id) merged.receiver_id = result.receiver_id;
  if (result.type) merged.type = result.type;

  const out = list.filter(
    (m) => String(m.id) !== String(tempId) && String(m.id) !== serverId,
  );
  out.push(merged as T);
  return out.sort(compareMessagesChronological);
}
