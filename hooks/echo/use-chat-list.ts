"use client";

import { useState, useEffect, useCallback, useRef, useMemo } from "react";
import { supabase } from "@/lib/supabase";
import { useE2EE } from "./use-e2ee";
import { cacheGetBounded, cacheSetBounded } from "./chat-cache";
import { fetchProfiles, rememberProfiles } from "./profile-cache";
import { avatarMetaFromGroupRow } from "@/lib/avatar-service";
import {
  openGroupKeyPacket,
  openGroupMetadata,
  loadGroupKeys,
  saveGroupKey,
  syncOwnGroupKeyPacket,
  type GroupSeedBundle,
} from "@/lib/groups";
import { forwardPreviewLabel, splitForwardedContent } from "@/lib/forward-meta";
import type { Chat, UserProfile, Message, ConnectionStatus } from "./types";
import {
  CHAT_LIST_PAGE_SIZE,
  chatListHasMore,
  compareChatLists,
  isMessagingV2DualReadEnabled,
  isMessagingV2ReadEnabled,
  nextChatListCursor,
  normalizeUnreadCount,
} from "./messaging-keyset";
import { listChatsRpc, type ChatSummaryRpcRow } from "./messaging-rpc";
import {
  applyTypingEvent,
  fetchGatewayPresence,
  gatewayChatId,
  getMessagingGatewaySocket,
  messagingGatewayEnabled,
  type MessagingGatewayEvent,
} from "@/lib/messaging-gateway";

interface UseChatListReturn {
  chats: Chat[];
  setChats: React.Dispatch<React.SetStateAction<Chat[]>>;
  fetchChats: (currentUserId: string) => Promise<void>;
  selectedChat: Chat | null;
  setSelectedChat: React.Dispatch<React.SetStateAction<Chat | null>>;
  selectedChatRef: React.MutableRefObject<Chat | null>;
  chatsFetchError: boolean;
  drafts: Record<string, string>;
  saveDraft: (chatId: string, text: string) => void;
  loadDraft: (chatId: string) => string;
  onlineUsers: Set<string>;
  lastSeenMap: Record<string, string>;
  /** Per-chat ephemeral typing state received via messaging gateway. */
  typingByChat: Record<string, Record<string, number>>;
}

/**
 * Сетевой запрос списка не должен висеть минутами: жёсткий abort-таймаут.
 * Офлайн-детект по статусу (см. ниже) обычно вообще не пускает в сеть —
 * это защита от «статус connected, а сеть мертва».
 */
const CHATS_NET_TIMEOUT_MS = 8000;

/**
 * Результат сборки групп.
 * `memberGroupIds === null` — состав групп узнать не удалось (сеть), поэтому
 * кэш групп не чистим: лучше показать прошлые группы, чем потерять их.
 */
interface GroupChatsResult {
  chats: Chat[];
  memberGroupIds: Set<string> | null;
}

// Self-packet досылаем один раз на группу за сеанс: успешные больше не
// трогаем, неуспешные повторяем при следующем fetchChats.
const groupPacketSynced = new Set<string>();
const groupPacketInFlight = new Set<string>();

/** Дослать self-packet, чтобы группа открылась на остальных устройствах. */
function repairOwnGroupKeyPacket(groupId: string, keys: GroupSeedBundle): void {
  if (groupPacketSynced.has(groupId) || groupPacketInFlight.has(groupId)) return;
  groupPacketInFlight.add(groupId);
  void syncOwnGroupKeyPacket(groupId, keys)
    .then(() => {
      groupPacketSynced.add(groupId);
      console.info("[CHAT-CACHE] self key packet uploaded for group", groupId);
    })
    .catch((e) => {
      console.warn("[CHAT-CACHE] self key packet upload failed:", groupId, e);
    })
    .finally(() => {
      groupPacketInFlight.delete(groupId);
    });
}

type ChatDecryptFn = (cipher: string, nonce: string, otherId: string) => Promise<string>;

/**
 * Превью последнего сообщения для сайдбара. content остаётся E2EE-шифротекстом
 * (кроме voice/file/call_log/каналов) — расшифровка только на клиенте.
 */
async function buildChatPreview(
  lastMsgRaw: any,
  peerId: string,
  decrypt: ChatDecryptFn,
): Promise<{ preview: string; msgType: string }> {
  const msgType = lastMsgRaw?.type || "text";
  let preview: string;
  if (msgType === "voice") {
    preview = "🎙 Голосовое сообщение";
  } else if (msgType === "file") {
    let meta: any = null;
    try {
      meta = JSON.parse(lastMsgRaw?.content || "{}");
    } catch {
      /* ignore */
    }
    preview = meta?.name ? `📎 ${meta.name}` : "📎 Файл";
  } else if (msgType === "call_log") {
    const cs = lastMsgRaw?.call_status || "missed";
    preview =
      cs === "missed"
        ? "📞 Пропущенный звонок"
        : cs === "incoming"
          ? "📞 Входящий звонок"
          : "📞 Исходящий звонок";
  } else if (msgType === "sticker") {
    preview = "📸 Sticker";
  } else if (msgType === "gif") {
    preview = "🎥 GIF";
  } else if (lastMsgRaw?.kind === "channel_post") {
    preview = lastMsgRaw?.content || "Канал";
  } else {
    const decrypted = await decrypt(
      lastMsgRaw?.content || "",
      lastMsgRaw?.nonce || "",
      peerId,
    );
    const split = splitForwardedContent(decrypted);
    preview = split.content || forwardPreviewLabel(split.forward);
  }
  return { preview, msgType };
}

/**
 * Phase 6 Stage 1: список чатов через keyset RPC `list_chats` (страницами,
 * без LIMIT 100 по сообщениям и без клиентского подсчёта unread). Сервер
 * отдаёт точный unread из курсоров chat_members/chat_summary и превью
 * последнего сообщения (шифротекст).
 */
async function fetchChatListV2(
  currentUserId: string,
  signal: AbortSignal,
  decrypt: ChatDecryptFn,
): Promise<{
  dmChats: Chat[];
  groupSummaries: Map<string, ChatSummaryRpcRow>;
}> {
  const rows: ChatSummaryRpcRow[] = [];
  let beforeTs: string | null = null;
  let beforeChatId: string | null = null;
  // Keyset-пагинация: пока страница полная, курсор = (last_message_at, chat_id).
  for (let page = 0; page < 50; page++) {
    const batch = await listChatsRpc({
      beforeTs,
      limit: CHAT_LIST_PAGE_SIZE,
      beforeChatId,
      signal,
    });
    rows.push(...batch);
    if (!chatListHasMore(batch, CHAT_LIST_PAGE_SIZE)) break;
    const cursor = nextChatListCursor(batch);
    if (!cursor) break;
    if (cursor.beforeTs === beforeTs && cursor.beforeChatId === beforeChatId) break;
    beforeTs = cursor.beforeTs;
    beforeChatId = cursor.beforeChatId;
  }

  const groupSummaries = new Map<string, ChatSummaryRpcRow>();
  const dmRows: ChatSummaryRpcRow[] = [];
  for (const row of rows) {
    if (!row?.chat_id) continue;
    if (row.type === "group") {
      groupSummaries.set(row.group_id || row.chat_id, row);
    } else if (row.type === "dm") {
      dmRows.push(row);
    }
  }

  const participantIds = Array.from(
    new Set(
      dmRows
        .map((r) => r.peer_user_id)
        .filter((id): id is string => Boolean(id) && id !== currentUserId),
    ),
  );

  let dmChats: Chat[] = [];
  if (participantIds.length > 0) {
    const profileMap = await fetchProfiles(participantIds, { signal });
    const profiles = Array.from(profileMap.values());
    rememberProfiles(profiles);
    const profileById = new Map<string, any>(profiles.map((p: any) => [p.id, p]));

    const finalChats = await Promise.all(
      dmRows.map(async (row) => {
        if (!row.peer_user_id || row.peer_user_id === currentUserId) return null;
        const p = profileById.get(row.peer_user_id);
        if (!p) return null;
        const lastMsgRaw = row.last_message_id
          ? {
              id: row.last_message_id,
              sender_id: row.last_sender_id,
              receiver_id: row.last_message_receiver_id,
              content: row.last_message_content,
              nonce: row.last_message_nonce,
              type: row.last_type,
              kind: row.last_message_kind,
              status: row.last_message_status,
              created_at: row.last_message_at,
            }
          : null;
        let preview = "";
        let msgType = row.last_type || "text";
        if (lastMsgRaw) {
          const built = await buildChatPreview(lastMsgRaw, row.peer_user_id, decrypt);
          preview = built.preview;
          msgType = built.msgType;
        }
        return {
          ...p,
          id: p.id,
          type: "direct",
          chat_id: row.chat_id,
          lastMessage: preview,
          lastMessageType: msgType,
          lastMessageTime: row.last_message_at ?? row.created_at ?? null,
          // Точный unread из курсоров: работает и при >100 непрочитанных.
          unreadCount: normalizeUnreadCount(row.unread_count),
        } as Chat;
      }),
    );
    dmChats = finalChats.filter((c): c is Chat => c !== null);
  }

  return { dmChats, groupSummaries };
}

/**
 * Legacy-пайплайн DM (флаг выключен / RPC не задеплоен): последние 100
 * сообщений, unread считается на клиенте. Возвращает готовые Chat[].
 */
async function fetchLegacyDmChats(
  currentUserId: string,
  signal: AbortSignal,
  decrypt: ChatDecryptFn,
): Promise<Chat[]> {
  const { data: recentMessages, error: msgError } = await supabase
    .from("messages")
    .select("*")
    .or(`sender_id.eq.${currentUserId},receiver_id.eq.${currentUserId}`)
    .order("created_at", { ascending: false })
    .limit(100)
    .abortSignal(signal);

  if (msgError) throw msgError;

  const chatMap: Record<string, any> = {};
  const participantIds: string[] = [];

  for (const m of recentMessages || []) {
    if (!m || !m.sender_id || !m.receiver_id) continue;
    const otherId = m.sender_id === currentUserId ? m.receiver_id : m.sender_id;
    if (!chatMap[otherId]) {
      participantIds.push(otherId);
      chatMap[otherId] = {
        lastMsgRaw: m,
        lastMessageTime: m.created_at,
        chatId: m.chat_id ?? null,
        unreadCount: m.receiver_id === currentUserId && m.status !== "read" ? 1 : 0,
      };
    } else if (m.receiver_id === currentUserId && m.status !== "read") {
      chatMap[otherId].unreadCount++;
    }
  }

  if (participantIds.length === 0) return [];

  // Кэш профилей: уже известные люди не перезапрашиваются, новые грузятся
  // ОДНИМ батчем.
  const profileMap = await fetchProfiles(participantIds, { signal });
  const profiles = Array.from(profileMap.values());
  rememberProfiles(profiles);
  if (profiles.length === 0) return [];

  const finalChats = await Promise.all(
    profiles.map(async (p: any) => {
      const chatData = chatMap[p.id];
      if (!chatData?.lastMsgRaw) return null;
      const { preview, msgType } = await buildChatPreview(
        chatData.lastMsgRaw,
        p.id,
        decrypt,
      );
      return {
        ...p,
        id: p.id,
        type: "direct",
        chat_id: chatData.chatId ?? null,
        lastMessage: preview,
        lastMessageType: msgType,
        lastMessageTime: chatData.lastMessageTime,
        unreadCount: chatData.unreadCount,
      } as Chat;
    }),
  );
  return finalChats.filter((c): c is Chat => c !== null);
}

/**
 * Построить список групповых чатов текущего пользователя (Zero-Knowledge).
 *
 * Поток на каждую группу:
 *  1. group_members (user_id = me) → список group_id.
 *  2. groups (in group_id) → encrypted_metadata + metadata_nonce + creator_id.
 *  3. profiles (in creator_id) → public_key создателя (нужен для DH).
 *  4. group_key_mailbox (user_id = me) → пакет ключей (только первый вход).
 *  5. Локальный кэш ключей (SQLCipher): если info_key уже раскрыт — не лезем
 *     в mailbox. Иначе openGroupKeyPacket → info_key → openGroupMetadata →
 *     { name, bio, avatar_url } → сохраняем ключ локально.
 *  6. Если ключи есть локально, а пакета в mailbox нет (группа создана до
 *     0019) — досылаем self-packet, чтобы остальные устройства аккаунта
 *     тоже увидели группу.
 *
 * Ошибки одной группы не роняют остальные.
 */
async function buildGroupChats(userId: string, signal: AbortSignal): Promise<GroupChatsResult> {
  const { data: memberships, error: memErr } = await supabase
    .from("group_members")
    .select("group_id")
    .eq("user_id", userId)
    .abortSignal(signal);
  if (memErr) return { chats: [], memberGroupIds: null };
  if (!memberships?.length) return { chats: [], memberGroupIds: new Set() };
  const groupIds = memberships.map((m: any) => m.group_id);
  const memberGroupIds = new Set<string>(groupIds);

  // Размер группы считает сервер: RLS group_members отдаёт только свою
  // строку, поэтому клиентский COUNT по ней всегда давал 1. Если RPC ещё
  // не задеплоен (старый сервер), молча остаёмся на 1.
  const memberCountMap = new Map<string, number>();
  try {
    const { data: counts, error: countsErr } = await supabase
      .rpc("group_member_counts", { p_group_ids: groupIds })
      .abortSignal(signal);
    if (!countsErr) {
      for (const row of (counts ?? []) as { group_id: string; member_count: number }[]) {
        if (row?.group_id) memberCountMap.set(row.group_id, row.member_count);
      }
    }
  } catch {
    /* нет RPC/сети — member_count остаётся 1 */
  }

  const { data: groups, error: gErr } = await supabase
    .from("groups")
    .select("*")
    .in("id", groupIds)
    .abortSignal(signal);
  if (gErr || !groups?.length) return { chats: [], memberGroupIds };

  const creatorIds = Array.from(new Set(groups.map((g: any) => g.creator_id).filter(Boolean)));
  // Публичные ключи создателей — из общего кэша профилей (без лишнего
  // запроса, если эти люди уже есть в списке чатов).
  const [packetsResult, creatorProfiles] = await Promise.all([
    supabase.from("group_key_mailbox").select("group_id, encrypted_payload, nonce, sender_pub").eq("user_id", userId).abortSignal(signal),
    fetchProfiles(creatorIds as string[], { signal }),
  ]);
  const packets = packetsResult.data;
  // Если запрос пакетов упал, «пакета нет» ≠ «его правда нет»: self-packet
  // не досылаем, иначе затрём существующий пакет без необходимости.
  const packetsKnown = !packetsResult.error;
  const creatorPub = new Map<string, string>(
    Array.from(creatorProfiles.values()).map((p: any) => [p.id, p.public_key]),
  );
  const packetByGroup = new Map<string, any>((packets ?? []).map((p: any) => [p.group_id, p]));

  const cachedKeys = await loadGroupKeys(userId);

  const chats = await Promise.all(
    groups.map(async (g: any): Promise<Chat | null> => {
      const creatorPublicKey = creatorPub.get(g.creator_id) ?? "";
      let keys = cachedKeys[g.id];

      if (!keys) {
        const pkt = packetByGroup.get(g.id);
        if (!pkt) return null;
        // Пакет мог запечатать не создатель, а любой участник, добавивший
        // нас позже. sender_pub хранит его публичный ключ; у старых строк
        // колонки нет — тогда это создатель.
        const packetSenderPub = (pkt.sender_pub as string | null) || creatorPublicKey;
        if (!packetSenderPub) return null;
        try {
          keys = await openGroupKeyPacket(packetSenderPub, pkt.encrypted_payload, pkt.nonce);
          await saveGroupKey(userId, g.id, keys);
        } catch (e) {
          console.warn("[CHAT-CACHE] group key open failed:", g.id, e);
          return null;
        }
      } else if (packetsKnown && !packetByGroup.has(g.id)) {
        // Ключи есть только на этом устройстве (группа создана до 0019).
        // Публикуем self-packet — остальные устройства аккаунта подхватят.
        repairOwnGroupKeyPacket(g.id, keys);
      }
      // Метаданные мог запечатать не только создатель (owner/admin меняет
      // название/аватар): для новых строк есть metadata_sender_pub.
      // Старые строки — NULL, их писал создатель.
      const metadataSenderPub = (g.metadata_sender_pub as string | null) || creatorPublicKey;
      if (!metadataSenderPub) return null;

      let meta: {
        name?: string;
        bio?: string;
        avatar_url?: string;
        avatar_nonce?: string;
        avatar_mime?: string | null;
        avatar_format?: number;
        avatar_version?: number;
      };
      try {
        meta = await openGroupMetadata(keys.info_key, metadataSenderPub, g.encrypted_metadata, g.metadata_nonce);
      } catch (e) {
        console.warn("[CHAT-CACHE] group metadata open failed:", g.id, e);
        return null;
      }

      return {
        id: g.id,
        type: "group",
        chat_id: g.id,
        creator_id: g.creator_id,
        display_name: meta.name || "Группа",
        bio: meta.bio || "",
        avatar_storage_path: meta.avatar_url || null,
        avatar_nonce: meta.avatar_nonce || null,
        avatar_mime: meta.avatar_url ? (meta.avatar_mime || "image/webp") : null,
        avatar_version: g.avatar_version ?? null,
        avatar_media_id: g.avatar_media_id ?? null,
        avatar_key_id: g.avatar_key_id ?? null,
        avatar_format: g.avatar_format ?? null,
        avatar_media: avatarMetaFromGroupRow(g, meta),
        group_seed: keys.seed,
        msg_key_0: keys.msg_key_0, // ← Сохраняем msg_key_0
        member_count: memberCountMap.get(g.id) || 1,
        lastMessage: "Группа создана",
        lastMessageTime: g.created_at,
        created_at: g.created_at,
        unreadCount: 0,
        wallpaper_preset: "solid",
        wallpaper_photo_url: null,
      } as Chat;
    }),
  );

  return { chats: chats.filter((c): c is Chat => c !== null), memberGroupIds };
}

/** Записать снимок списка чатов/групп в SQLCipher (локальный commit-патч). */
export async function persistChatsSnapshot(
  userId: string,
  allChats: Chat[],
): Promise<void> {
  if (!userId) return;
  const groups = allChats.filter((c) => c.type === "group");
  await Promise.all([
    cacheSetBounded(`echo_chats_cache_${userId}`, JSON.stringify({ chats: allChats })),
    cacheSetBounded(`echo_groups_cache_${userId}`, JSON.stringify({ v: 1, groups })),
  ]);
}

export function useChatList(
  user: UserProfile | null,
  connectionStatus: ConnectionStatus = "connected",
): UseChatListReturn {
  const [chats, setChats] = useState<Chat[]>([]);
  const [chatsFetchError, setChatsFetchError] = useState(false);
  const [selectedChat, setSelectedChat] = useState<Chat | null>(null);
  const selectedChatRef = useRef<Chat | null>(null);
  const { decryptMessage } = useE2EE(chats);
  const decryptMessageRef = useRef(decryptMessage);
  decryptMessageRef.current = decryptMessage;
  const userRef = useRef(user);
  userRef.current = user;
  // Статус связи из useConnection: если disconnected — сеть не трогаем,
  // рендерим из кэша сразу (иначе список ждал сетевые таймауты).
  const connectionStatusRef = useRef<ConnectionStatus>(connectionStatus);
  connectionStatusRef.current = connectionStatus;
  // Single-flight списка чатов: init + realtime + возврат сети могут
  // дёрнуть fetchChats почти одновременно — делим один проход.
  const fetchChatsInFlightRef = useRef<Promise<void> | null>(null);
  const fetchChatsInFlightUserRef = useRef<string | null>(null);

  // === Online Presence / Typing (messaging gateway, Redis only) ===
  const [onlineUsers, setOnlineUsers] = useState<Set<string>>(new Set());
  const [lastSeenMap, setLastSeenMap] = useState<Record<string, string>>({});
  const [typingByChat, setTypingByChat] = useState<
    Record<string, Record<string, number>>
  >({});

  // === Drafts ===
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [draftsLoaded, setDraftsLoaded] = useState(false);

  useEffect(() => {
    if (!user || draftsLoaded) return;
    try {
      const localDrafts = JSON.parse(localStorage.getItem(`echo_drafts_${user.id}`) || "{}");
      const metaDrafts = (user as any).user_metadata?.drafts || {};
      setDrafts({ ...localDrafts, ...metaDrafts });
    } catch {
      setDrafts({});
    }
    setDraftsLoaded(true);
  }, [user?.id, draftsLoaded]);

  const saveDraft = useCallback(
    (chatId: string, text: string) => {
      if (!user) return;
      setDrafts((prev) => {
        if (prev[chatId] === text) return prev;
        const newDrafts = { ...prev, [chatId]: text };
        localStorage.setItem(`echo_drafts_${user.id}`, JSON.stringify(newDrafts));
        return newDrafts;
      });
    },
    [user?.id],
  );

  const loadDraft = useCallback(
    (chatId: string) => {
      return drafts[chatId] || "";
    },
    [drafts],
  );

  // === Chat Fetching ===
  const fetchChats = useCallback((currentUserId: string): Promise<void> => {
    const inFlight = fetchChatsInFlightRef.current;
    if (inFlight && fetchChatsInFlightUserRef.current === currentUserId) return inFlight;

    const run = (async () => {
    const cacheKey = `echo_chats_cache_${currentUserId}`;
    // Отдельный кэш групп: даже если общий кэш чатов перезаписан или
    // повреждён, список групп в SQLCipher остаётся и показывается офлайн.
    const groupsCacheKey = `echo_groups_cache_${currentUserId}`;
    let cachedChatsAvailable = false;
    let cachedChats: Chat[] = [];

    // 1. Load from cache immediately (SQLCipher через Rust-слой, см. chat-cache.ts)
    try {
      const [cached, cachedGroupsRaw] = await Promise.all([
        cacheGetBounded(cacheKey),
        cacheGetBounded(groupsCacheKey),
      ]);

      if (cached) {
        const parsed = JSON.parse(cached);
        if (parsed.chats && Array.isArray(parsed.chats)) {
          cachedChats = parsed.chats as Chat[];
        }
      }

      if (cachedGroupsRaw) {
        const parsedGroups = JSON.parse(cachedGroupsRaw);
        if (Array.isArray(parsedGroups?.groups)) {
          const known = new Set(cachedChats.map((c) => c?.id));
          for (const g of parsedGroups.groups as Chat[]) {
            if (g?.type !== "group" || !g.id || known.has(g.id)) continue;
            cachedChats.push(g);
            known.add(g.id);
          }
        }
      }

      if (cachedChats.length > 0) {
        // Профили из кэша списка — в общий кэш профилей: офлайн-панель,
        // упоминания и групповые отправители работают без сети.
        rememberProfiles(
          cachedChats
            .filter((c) => c?.type !== "group" && c?.id)
            .map((c) => ({
              id: c.id,
              username: c.username,
              display_name: c.display_name,
              avatar_url: c.avatar_url,
              avatar_color: c.avatar_color,
              avatar_storage_path: c.avatar_storage_path,
              avatar_nonce: c.avatar_nonce,
              avatar_mime: c.avatar_mime,
              avatar_version: c.avatar_version,
              avatar_media_id: c.avatar_media_id,
              avatar_key_id: c.avatar_key_id,
              avatar_format: c.avatar_format,
              avatar_media: c.avatar_media,
              bio: c.bio,
              public_key: c.public_key,
            })),
          // Из кэша, а не из сети: не делаем профили «свежими», иначе
          // fetchProfiles ниже никогда не ревалидирует имя/аватар.
          { touch: false },
        );
        setChats((prev) => {
          if (JSON.stringify(prev) === JSON.stringify(cachedChats)) return prev;
          return cachedChats;
        });
        cachedChatsAvailable = true;
      }
    } catch (e) {
      console.warn("[CHAT-CACHE] failed to read chats cache:", e);
    }

    // 2. Офлайн-детект ДО сети: статус из useConnection + navigator.onLine.
    // Иначе список ждал сетевые таймауты (десятки секунд), хотя сайдбар
    // уже показывал Offline. Нет сети — рендерим кэш и выходим сразу.
    const offlineNow =
      (typeof navigator !== "undefined" && !navigator.onLine) ||
      connectionStatusRef.current === "disconnected";

    if (offlineNow) {
      if (cachedChatsAvailable) {
        console.warn("[CHAT-CACHE] offline (status), using cached chats — network skipped");
        setChatsFetchError(false);
      } else {
        console.warn("[CHAT-CACHE] offline (status) and no cache available");
        setChatsFetchError(true);
      }
      return;
    }

    // 3. Fetch fresh data — с жёстким abort-таймаутом
    const netAbort = new AbortController();
    const netTimeout = setTimeout(() => netAbort.abort(), CHATS_NET_TIMEOUT_MS);
    try {
      const signal = netAbort.signal;
      // Группы тянем ПАРАЛЛЕЛЬНО с пайплайном DM (Promise.all внутри buildGroupChats).
      const groupChatsPromise = buildGroupChats(currentUserId, signal);

      let dmChats: Chat[] = [];
      let groupSummaries = new Map<string, ChatSummaryRpcRow>();
      let usedV2List = false;

      // Phase 6 Stage 1: список чатов из chat_summary/chat_members (keyset-
      // страницы, точный unread из курсоров, превью — шифротекст).
      if (isMessagingV2ReadEnabled()) {
        try {
          const v2 = await fetchChatListV2(currentUserId, signal, decryptMessageRef.current);
          groupSummaries = v2.groupSummaries;
          if (v2.dmChats.length > 0) {
            dmChats = v2.dmChats;
            usedV2List = true;
          } else {
            usedV2List = true;
          }
        } catch (v2Err) {
          console.warn("[MESSAGING-V2] list_chats failed:", v2Err);
          usedV2List = true;
        }
      }

      if (!usedV2List) {
        dmChats = await fetchLegacyDmChats(currentUserId, signal, decryptMessageRef.current);
      } else if (isMessagingV2DualReadEnabled() && !isMessagingV2ReadEnabled()) {
        // Dual-read (rollout): сравниваем счётчики/последнее сообщение старого
        // пайплайна с list_chats; расхождения — только warning, UI на v2.
        try {
          const legacy = await fetchLegacyDmChats(currentUserId, signal, decryptMessageRef.current);
          const diff = compareChatLists(dmChats, legacy);
          if (diff.hasDiff) {
            console.warn("[MESSAGING-V2] dual-read mismatch (v2 vs legacy):", diff);
          } else {
            console.info(`[MESSAGING-V2] dual-read ok (${dmChats.length} dm chats)`);
          }
        } catch (e) {
          console.warn("[MESSAGING-V2] dual-read legacy fetch failed:", e);
        }
      }

      // Объединяем DM + группы в один плоский список, сортируем по
      // последнему обновлению (lastMessageTime, fallback — created_at группы).
      const groupResult = await groupChatsPromise;
      const freshGroupIds = new Set(groupResult.chats.map((g) => g.id));
      // Группа может «не открыться» на этом устройстве: нет пакета ключей,
      // сетевой сбой, ключ ещё не дослан. Если пользователь всё ещё состоит
      // в ней, оставляем прошлую кэшированную копию — иначе группа исчезала
      // бы из списка и из кэша на одном неудачном fetchChats.
      const preservedGroups = cachedChats.filter((c) => {
        if (c?.type !== "group" || !c.id || freshGroupIds.has(c.id)) return false;
        if (groupResult.memberGroupIds === null) return true; // состав неизвестен
        return groupResult.memberGroupIds.has(c.id);
      });
      const baseGroupChats = [...groupResult.chats, ...preservedGroups];
      // Per-user unread групп из курсоров list_chats (раньше всегда был 0).
      const groupChats = baseGroupChats.map((g) => {
        const summary = groupSummaries.get(g.id);
        if (!summary) return g;
        return {
          ...g,
          chat_id: g.chat_id || summary.chat_id || g.id,
          unreadCount: normalizeUnreadCount(summary.unread_count),
          lastMessageTime: summary.last_message_at || g.lastMessageTime,
          lastMessageType: (summary.last_type as Chat["lastMessageType"]) || g.lastMessageType,
        };
      });
      const allChats = [...dmChats, ...groupChats];
      allChats.sort(
        (a, b) =>
          new Date(b.lastMessageTime || b.created_at || 0).getTime() -
          new Date(a.lastMessageTime || a.created_at || 0).getTime(),
      );

      setChats((prev) => {
        // Не меняем ссылку, если данные те же: иначе каждый realtime-тик
        // перерисовывал весь чат и заново дёргал профили/аватары.
        if (JSON.stringify(prev) === JSON.stringify(allChats)) return prev;
        return allChats;
      });
      // Запись — fire-and-forget: UI не ждёт Rust-слой (сериализованные
      // записи в chat-cache; при таймауте запись всё равно доедет).
      void cacheSetBounded(cacheKey, JSON.stringify({ chats: allChats }))
        .catch((e) => console.warn("[CHAT-CACHE] chats cache write failed:", e));
      // Группы — отдельной записью: офлайн-список групп переживёт сброс
      // общего кэша чатов и не зависит от DM-пайплайна.
      void cacheSetBounded(groupsCacheKey, JSON.stringify({ v: 1, groups: groupChats }))
        .catch((e) => console.warn("[CHAT-CACHE] groups cache write failed:", e));
      setChatsFetchError(false);
    } catch (err) {
      // [CHAT-CACHE] Оффлайн: если кэш уже отрендерен (шаг 1 выше) — тихо
      // продолжаем на нём, realtime/fresh обновятся при возврате сети.
      // Если кэша нет — выставляем флаг, чтобы UI показал «нет сети»
      // вместо вечного спиннера / пустого списка.
      if (cachedChatsAvailable) {
        console.warn("[CHAT-CACHE] network fetch failed, using cached chats:", err);
      } else {
        console.warn("[CHAT-CACHE] network fetch failed and no cache available:", err);
        setChatsFetchError(true);
      }
    } finally {
      clearTimeout(netTimeout);
    }
    })();

    fetchChatsInFlightRef.current = run;
    fetchChatsInFlightUserRef.current = currentUserId;
    return run.finally(() => {
      if (fetchChatsInFlightRef.current === run) {
        fetchChatsInFlightRef.current = null;
        fetchChatsInFlightUserRef.current = null;
      }
    });
  }, []);

  // === Online Presence + Typing via echo-messaging-service ===
  // Глобальный Supabase presence-канал `online-users` удалён (Phase 6 Stage 2):
  // presence/typing живут только в Redis gateway с TTL. Начальный снимок —
  // батчевый MGET по участникам чата через `GET /v1/chats/{id}/presence`,
  // дальше — события `presence` / `typing` по WS-подписке `chat:{chat_id}`.
  const gatewayChatIds = useMemo(() => {
    const ids = new Set<string>();
    for (const chat of chats) {
      const id = gatewayChatId(chat);
      if (id) ids.add(id);
    }
    return Array.from(ids).sort();
  }, [chats]);
  const gatewayChatIdsKey = gatewayChatIds.join(",");
  const gatewayChatIdsRef = useRef<string[]>([]);
  gatewayChatIdsRef.current = gatewayChatIds;

  useEffect(() => {
    if (!user?.id || !messagingGatewayEnabled()) return;
    const ids = gatewayChatIdsRef.current;
    if (ids.length === 0) return;

    const socket = getMessagingGatewaySocket();
    socket.ensureConnected();
    const releases = ids.slice(0, 500).map((chatId) => socket.subscribe(chatId));

    const applySnapshot = (members: { user_id: string; online: boolean; last_seen: string | null }[]) => {
      if (!members.length) return;
      setOnlineUsers((prev) => {
        let changed = false;
        const next = new Set(prev);
        for (const member of members) {
          if (member.online) {
            if (!next.has(member.user_id)) {
              next.add(member.user_id);
              changed = true;
            }
          } else if (next.delete(member.user_id)) {
            changed = true;
          }
        }
        return changed ? next : prev;
      });
      setLastSeenMap((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const member of members) {
          if (member.last_seen && next[member.user_id] !== member.last_seen) {
            next[member.user_id] = member.last_seen;
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    };

    const refreshPresence = async () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      const targets = gatewayChatIdsRef.current.slice(0, 100);
      await Promise.allSettled(
        targets.map(async (chatId) => {
          const members = await fetchGatewayPresence(chatId);
          applySnapshot(members);
        }),
      );
    };

    const listener = (event: MessagingGatewayEvent) => {
      if (event.type === "presence") {
        setOnlineUsers((prev) => {
          const has = prev.has(event.user_id);
          if (event.online === has) return prev;
          const next = new Set(prev);
          if (event.online) next.add(event.user_id);
          else next.delete(event.user_id);
          return next;
        });
        if (event.last_seen) {
          setLastSeenMap((prev) =>
            prev[event.user_id] === event.last_seen
              ? prev
              : { ...prev, [event.user_id]: event.last_seen as string },
          );
        }
        return;
      }
      if (event.type === "typing") {
        setTypingByChat((prev) =>
          applyTypingEvent(prev, event.chat_id, event.user_id, event.ttl_ms),
        );
        return;
      }
      if (event.type === "authenticated") {
        void refreshPresence();
      }
    };
    const unsubscribe = socket.addListener(listener);
    void refreshPresence();
    const refreshTimer = setInterval(() => {
      void refreshPresence();
      const now = Date.now();
      setTypingByChat((prev) => {
        let changed = false;
        const next: Record<string, Record<string, number>> = {};
        for (const [chatId, users] of Object.entries(prev)) {
          const alive: Record<string, number> = {};
          for (const [uid, expiresAt] of Object.entries(users)) {
            if (expiresAt > now) alive[uid] = expiresAt;
            else changed = true;
          }
          if (Object.keys(alive).length > 0) next[chatId] = alive;
        }
        return changed ? next : prev;
      });
    }, 45_000);

    return () => {
      clearInterval(refreshTimer);
      unsubscribe();
      for (const release of releases) release();
    };
  }, [user?.id, gatewayChatIdsKey]);

  // Sync selectedChat ref
  useEffect(() => {
    selectedChatRef.current = selectedChat;
  }, [selectedChat]);

  const stableOnlineUsers = useMemo(() => onlineUsers, [onlineUsers]);
  const stableDrafts = useMemo(() => drafts, [drafts]);
  const stableLastSeenMap = useMemo(() => lastSeenMap, [lastSeenMap]);

  return {
    chats,
    setChats,
    chatsFetchError,
    fetchChats,
    selectedChat,
    setSelectedChat,
    selectedChatRef,
    drafts: stableDrafts,
    saveDraft,
    loadDraft,
    onlineUsers: stableOnlineUsers,
    lastSeenMap: stableLastSeenMap,
    typingByChat,
  };
}
