"use client";

import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { toast } from "sonner";
import { motion, AnimatePresence } from "framer-motion";
import { useRouter } from "next/navigation";
import { cn } from "@/lib/utils";
import { useIsMobile } from "@/hooks/use-mobile";
import { useWorkspaceLayout } from "@/hooks/use-workspace-layout";
import {
  isRightPanelTargetValid,
  type RightPanelTarget,
} from "@/lib/workspace-layout";
import { supabase, ensureSupabaseSessionFresh, resolveLocalIdentity, restoreSupabaseSessionFromPersisted } from "@/lib/supabase";
import { STARTUP_BG } from "@/lib/startup-bg";
import { useTranslation } from "@/hooks/use-translation";
import { useNotifications } from "@/hooks/echo/use-notifications";
import { useNotificationSettings } from "@/hooks/echo/use-notification-settings";
import { useFcm } from "@/hooks/echo/use-fcm";
import { getFcmToken } from "@/lib/fcm";
import { useChatList, persistChatsSnapshot } from "@/hooks/echo/use-chat-list";
import { useChannels } from "@/hooks/echo/use-channels";
import { useChannelRealtime } from "@/hooks/echo/use-channel-realtime";
import { useE2EE } from "@/hooks/echo/use-e2ee";
import { useMessages } from "@/hooks/echo/use-messages";
import { useNetworkQueue } from "@/hooks/echo/use-network-queue";
import { useRealtime } from "@/hooks/echo/use-realtime";
import { makeDeletedReplyTarget } from "@/hooks/echo/reply-targets";
import { messageMemoryCache, clearDecryptedMessageCache } from "@/lib/message-memory-cache";
import { useConnection } from "@/hooks/echo/use-connection";
import { useProfiles } from "@/hooks/echo/use-profiles";
import { fetchProfileByUsername, getCachedProfile, primeProfileCache, rememberProfile } from "@/hooks/echo/profile-cache";
import { bindMediaCacheAccount, invalidateAvatarMediaCache } from "@/hooks/echo/use-secure-media";
import { avatarMetaFromProfileRow } from "@/lib/avatar-service";
import { saveDevice, generateHWID, getDevices, deleteDevice } from "@/lib/db";
import { detectDevice } from "@/lib/device-info";
import dynamic from "next/dynamic";
import type { UserProfile, Chat, Message, NetworkMode, AppTab, ConnectionStatus, PendingMessage, Channel } from "@/hooks/echo/types";
import { ChatSidebar } from "@/components/echo/app/chat-sidebar";
import { GroupCreateModal } from "@/components/echo/app/group-create-modal";
import { ChannelCreateModal } from "@/components/echo/app/channel-create-modal";
import { MobileTabBar } from "@/components/echo/app/mobile-tab-bar";
import { CallOverlay, type OutgoingCallRequest, type CallLogData, deriveRoomId } from "@/components/echo/app/CallOverlay";
import { serializeCallLog } from "@/hooks/echo/call-log";
import { ChatArea } from "@/components/echo/app/chat-area";
import { ChannelView, type ChannelHint } from "@/components/echo/app/channel-view";
import { FeedScreen } from "@/components/echo/app/feed-screen";
import { forwardChannelPostToChat } from "@/lib/forward";
import { forwardChatMessageToChat } from "@/lib/forward-message";
import type { ForwardMeta } from "@/lib/forward-meta";
import { getChannelClient } from "@/lib/channel-api";
import { AppNavRail } from "@/components/echo/app/app-nav-rail";
import { AudioPlayerProvider } from "@/components/echo/app/audio-player-provider";
import { RightPanelShell } from "@/components/echo/app/right-panel-shell";
import { ChannelProfilePanel } from "@/components/echo/app/channel-profile";

import { getCurrentWindow } from '@tauri-apps/api/window';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { registerNavLayer, canGoBack, closeTopLayer, isVoiceRecordingActive } from "@/lib/back-nav";
import { useEdgeBackGesture } from "@/hooks/echo/use-edge-back";
import { useMobileViewport } from "@/hooks/echo/use-mobile-viewport";
const SettingsModal = dynamic(
  () => import("@/components/echo/app/settings/settings-modal"),
  { ssr: false }
);


// --- Types & Constants ---

const QUARANTINE_HOURS = 32;

const OWN_AVATAR_FIELDS = [
  "avatar_url",
  "avatar_storage_path",
  "avatar_nonce",
  "avatar_mime",
  "avatar_version",
  "avatar_media_id",
  "avatar_key_id",
  "avatar_format",
  "avatar_media",
] as const;

const CHAT_SELECTED_SYNC_FIELDS = [
  "display_name",
  ...OWN_AVATAR_FIELDS,
] as const;

function avatarVersionOf(v: { avatar_version?: number | null } | null | undefined): number {
  const n = Number(v?.avatar_version ?? 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** Совпадают ли все avatar-поля (включая v2-метаданные) у двух объектов. */
function sameAvatarFields(
  a: object | null | undefined,
  b: object | null | undefined,
): boolean {
  const ar = a as Record<string, any> | null | undefined;
  const br = b as Record<string, any> | null | undefined;
  for (const k of OWN_AVATAR_FIELDS) {
    if (JSON.stringify(ar?.[k] ?? null) !== JSON.stringify(br?.[k] ?? null)) {
      return false;
    }
  }
  return true;
}

/**
 * Патч чата с защитой версии аватара: старая/legacy-версия не откатывает
 * v2-поля, а новая версия без производных полей не оставляет старые
 * avatar_media/path от предыдущей версии.
 */
function mergeChatPatch<T extends Chat>(
  prev: T,
  patch: Partial<Chat>,
): T {
  const prevVer = avatarVersionOf(prev);
  const patchVer = Number(patch.avatar_version ?? NaN);
  const hasVer = Number.isFinite(patchVer);
  const clean: Record<string, any> = { ...(patch as Record<string, any>) };
  const hasAvatarPatch = OWN_AVATAR_FIELDS.some((k) =>
    Object.prototype.hasOwnProperty.call(patch, k),
  );
  if (hasAvatarPatch && hasVer && patchVer < prevVer) {
    for (const k of OWN_AVATAR_FIELDS) delete clean[k];
  } else if (hasAvatarPatch && hasVer && patchVer > prevVer) {
    // Новая версия: поля, не пришедшие в патче, не должны унаследоваться
    // от прошлой версии (иначе release-media-key получит чужие метаданные).
    for (const k of OWN_AVATAR_FIELDS) {
      if (k === "avatar_version") continue;
      if (!Object.prototype.hasOwnProperty.call(patch, k)) clean[k] = null;
    }
  } else if (
    hasAvatarPatch &&
    !hasVer &&
    prevVer > 0 &&
    patch.avatar_format != null &&
    Number(patch.avatar_format) !== 2
  ) {
    for (const k of OWN_AVATAR_FIELDS) delete clean[k];
  }
  return { ...prev, ...clean } as T;
}

/**
 * Слить обновление своего профиля (из настроек или realtime) в `user`.
 * Аватар-поля держим и top-level, и в user_metadata (его читают настройки),
 * а версию аватара не откатываем назад.
 */
function mergeOwnUser(
  prev: UserProfile,
  patch: Record<string, any>,
): UserProfile {
  const prevMeta = (prev.user_metadata ?? {}) as Record<string, any>;
  const hasMetaPatch =
    !!patch.user_metadata && typeof patch.user_metadata === "object";
  const patchMeta = hasMetaPatch
    ? (patch.user_metadata as Record<string, any>)
    : null;
  const prevVer =
    Math.max(
      Number(prev.avatar_version ?? 0),
      Number(prevMeta.avatar_version ?? 0),
    ) || 0;

  const topPatch: Record<string, any> = {};
  for (const [k, v] of Object.entries(patch)) {
    if (k === "user_metadata" || v === undefined) continue;
    topPatch[k] = v;
  }

  const avatarCandidate: Record<string, any> = {};
  for (const k of OWN_AVATAR_FIELDS) {
    if (patchMeta && patchMeta[k] !== undefined) avatarCandidate[k] = patchMeta[k];
    if (topPatch[k] !== undefined) avatarCandidate[k] = topPatch[k];
  }
  const hasAvatarPatch = Object.keys(avatarCandidate).length > 0;
  const incomingVer = Number(avatarCandidate.avatar_version ?? NaN);
  const acceptAvatar =
    !hasAvatarPatch || !Number.isFinite(incomingVer) || incomingVer >= prevVer;

  const cleanTop = { ...topPatch };
  const cleanMeta: Record<string, any> = patchMeta ? { ...patchMeta } : {};
  if (!acceptAvatar) {
    for (const k of OWN_AVATAR_FIELDS) {
      delete cleanTop[k];
      delete cleanMeta[k];
    }
  } else if (hasAvatarPatch) {
    for (const k of OWN_AVATAR_FIELDS) {
      if (avatarCandidate[k] !== undefined) {
        cleanTop[k] = avatarCandidate[k];
        cleanMeta[k] = avatarCandidate[k];
      }
    }
  }

  // Полная строка profiles (без user_metadata) зеркалится в user_metadata —
  // так же, как при инициализации приложения.
  if (!hasMetaPatch) {
    for (const [k, v] of Object.entries(cleanTop)) {
      if (v !== undefined) cleanMeta[k] = v;
    }
  }

  const nextMeta = { ...prevMeta, ...cleanMeta };
  const next = {
    ...prev,
    ...cleanTop,
    user_metadata: nextMeta,
  } as UserProfile & Record<string, any>;
  for (const k of OWN_AVATAR_FIELDS) {
    if (next[k] === undefined && nextMeta[k] !== undefined) {
      next[k] = nextMeta[k];
    }
  }
  return next as UserProfile;
}

// --- Main Application Content ---

/**
 * Читает ?chat= из window.location.search после mount.
 * Заменяет useSearchParams(), из-за которого Next требовал <Suspense>
 * вокруг всего приложения и показывал полноэкранный фоллбэк при переходе
 * на /app. Начальное значение — null, чтобы разметка совпадала с SSR.
 */
function useInitialChatParam(): string | null {
  const [chat, setChat] = useState<string | null>(null);
  useEffect(() => {
    const value = new URLSearchParams(window.location.search).get('chat');
    if (value) setChat(value);
  }, []);
  return chat;
}

function EchoAppContent() {
  const router = useRouter();
  const deepLinkChat = useInitialChatParam();
  const isMobile = useIsMobile();
  const mobileViewport = useMobileViewport(isMobile);
  const { language } = useTranslation();

  // App State
  const [activeTab, setActiveTab] = useState<AppTab>('chats');
  const [activeMode, setActiveMode] = useState<NetworkMode>('direct');
  const [user, setUser] = useState<UserProfile | null>(null);
  // Локально-первый bootstrap: тёмная оболочка, пока резолвится личность;
  // uncertain — ошибка/таймаут локального резолвера (не редиректим на /auth).
  const [initState, setInitState] = useState<'booting' | 'ready' | 'uncertain'>('booting');
  const [initError, setInitError] = useState<string | null>(null);
  const [initAttempt, setInitAttempt] = useState(0);
  const [needsReauth, setNeedsReauth] = useState(false);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  // New Group UI (первый шаг — меню создания, логики групп пока нет).
  const [isGroupCreateOpen, setIsGroupCreateOpen] = useState(false);
  const [isChannelCreateOpen, setIsChannelCreateOpen] = useState(false);
  const [outgoingCall, setOutgoingCall] = useState<OutgoingCallRequest | null>(null);
  const [isQuarantined, setIsQuarantined] = useState(false);
  const [quarantineTime, setQuarantineTime] = useState("");
  const [currentHwid, setCurrentHwid] = useState("");
  const userRef = useRef<UserProfile | null>(null);
  userRef.current = user;
  // Восстановление Supabase-сессии из SQLCipher-снимка (SQLCipher-only)
  // для reconnect-колбэка; флаг — защита от параллельных попыток.
  const recoverSessionRef = useRef<(() => Promise<boolean>) | null>(null);
  const sessionRecoveryInFlightRef = useRef(false);
  const originalChatRef = useRef<Chat | null>(null);

  // Применить авторитетное обновление своего профиля (локальный commit,
  // realtime-событие, настройки): обновляем user + общий кэш и освобождаем
  // кэш старых версий аватара.
  const applyOwnUserUpdate = useCallback((patch: Record<string, any>) => {
    if (!patch) return;
    const prev = userRef.current;
    if (!prev) {
      if (patch.id) {
        const next = patch as UserProfile;
        userRef.current = next;
        setUser(next);
      }
      return;
    }
    const merged = mergeOwnUser(prev, patch);
    const avatarChanged =
      avatarVersionOf(prev) !== avatarVersionOf(merged) ||
      !sameAvatarFields(prev, merged);
    userRef.current = merged;
    setUser(merged);
    if (merged.id) {
      rememberProfile(merged);
      if (avatarChanged) {
        const avatarVer = avatarVersionOf(merged);
        void invalidateAvatarMediaCache(
          "profile",
          merged.id,
          avatarVer > 0 ? avatarVer : undefined,
        );
      }
    }
  }, []);

  // Привязка медиа-кэша к аккаунту (при смене пользователя — очистка).
  useEffect(() => {
    void bindMediaCacheAccount(user?.id ?? null);
  }, [user?.id]);

  // Единый target правой панели (профиль/группа/канал/медиапикер).
  const [rightPanel, setRightPanel] = useState<RightPanelTarget | null>(null);
  const isRightPanelOpen = rightPanel !== null;
  const rightPanelRef = useRef<RightPanelTarget | null>(null);
  rightPanelRef.current = rightPanel;
  // Профиль, из которого открыли медиапикер: восстанавливаем после закрытия.
  const mediaReturnPanelRef = useRef<RightPanelTarget | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  // Network queue + connection status идут ДО useChatList: список чатов
  // опирается на статус связи (офлайн → рендер из кэша без сетевых таймаутов).
  const { pendingQueue, ready: queueReady, addToQueue, removeFromQueue, processPendingQueue } = useNetworkQueue(user?.id ?? null);
  const reconnectRef = useRef<() => void>(() => {});
  const { connectionStatus, setConnectionStatus } = useConnection(() => reconnectRef.current());

  const { chats, setChats, chatsFetchError, fetchChats, selectedChat, setSelectedChat, selectedChatRef, drafts, saveDraft, onlineUsers } = useChatList(user, connectionStatus);
  const chatsRef = useRef<Chat[]>(chats);
  chatsRef.current = chats;

  // ─── Публичные каналы (Phase 5) ───
  // Каналы живут отдельно от E2E-списка: свой источник (echo-channel-service),
  // свой WS, свой кэш. В `chats` (E2E) они не попадают, чтобы useMessages /
  // useRealtime / useE2EE никогда их не трогали.
  const [selectedChannel, setSelectedChannel] = useState<Channel | null>(null);
  const {
    channelChats,
    subscribedIds: channelSubscribedIds,
    noteHint: noteChannelHint,
    noteRead: noteChannelRead,
    subscribe: subscribeChannel,
    unsubscribe: unsubscribeChannel,
    setMuted: setChannelMuted,
    upsertChannel,
    applyChannel,
    removeChannel,
    refresh: refreshChannels,
  } = useChannels(user?.id ?? null);
  const { encryptMessage } = useE2EE(chats);

  const [channelHint, setChannelHint] = useState<ChannelHint | null>(null);
  const [channelReconnectNonce, setChannelReconnectNonce] = useState(0);
  const selectedChannelRef = useRef<Channel | null>(null);
  selectedChannelRef.current = selectedChannel;

  // Открытый канал + каналы, видимые в списке.
  const channelIds = useMemo(() => {
    const ids = new Set<string>();
    if (selectedChannel?.id) ids.add(selectedChannel.id);
    for (const c of channelChats) {
      if (c.channel?.id) ids.add(c.channel.id);
    }
    return Array.from(ids);
  }, [selectedChannel?.id, channelChats]);

  useChannelRealtime({
    channelIds,
    onHint: (channelId, seqId) => {
      noteChannelHint(channelId, seqId);
      if (selectedChannelRef.current?.id === channelId) {
        setChannelHint({ channelId, seqId, nonce: Date.now() });
      }
    },
    onReconnect: () => setChannelReconnectNonce((n) => n + 1),
  });

  // Список для сайдбара = E2E-чаты + публичные каналы (по свежести).
  const sidebarChats = useMemo(() => {
    const merged = [...channelChats, ...chats];
    merged.sort(
      (a, b) =>
        new Date(b.lastMessageTime || b.created_at || 0).getTime() -
        new Date(a.lastMessageTime || a.created_at || 0).getTime(),
    );
    return merged;
  }, [channelChats, chats]);
  const sidebarSelectedChat = useMemo(() => {
    if (selectedChat) return selectedChat;
    if (!selectedChannel) return null;
    return channelChats.find((c) => c.id === selectedChannel.id) ?? null;
  }, [selectedChat, selectedChannel, channelChats]);

  const selectedChannelChat = useMemo(
    () => (selectedChannel ? channelChats.find((c) => c.id === selectedChannel.id) ?? null : null),
    [selectedChannel, channelChats],
  );
  const selectedChannelMuted = Boolean(selectedChannelChat?.channel_muted);

  const hasConversation = Boolean(
    selectedChat || selectedChannel || (activeTab === "feed" && !selectedChat),
  );
  const hasValidRightPanel =
    rightPanel !== null &&
    isRightPanelTargetValid(rightPanel, selectedChat, selectedChannel);
  const layout = useWorkspaceLayout(rootRef, {
    isMobile,
    hasConversation,
    hasRightPanel: hasValidRightPanel,
  });

  // Смена чата/канала инвалидирует открытую панель.
  useEffect(() => {
    setRightPanel((prev) => {
      if (!prev) return prev;
      if (isRightPanelTargetValid(prev, selectedChat, selectedChannel)) return prev;
      mediaReturnPanelRef.current = null;
      return null;
    });
  }, [selectedChat, selectedChannel]);

  const handleOpenRightPanel = useCallback((target: RightPanelTarget) => {
    if (target.kind === "media") {
      const current = rightPanelRef.current;
      if (current && current.kind !== "media" && current.kind !== "channel") {
        mediaReturnPanelRef.current = current;
      }
      setRightPanel(target);
      return;
    }
    mediaReturnPanelRef.current = null;
    setRightPanel(target);
  }, []);

  const handleCloseRightPanel = useCallback(() => {
    const current = rightPanelRef.current;
    if (current?.kind === "media") {
      const restore = mediaReturnPanelRef.current;
      mediaReturnPanelRef.current = null;
      if (
        restore &&
        isRightPanelTargetValid(restore, selectedChat, selectedChannel)
      ) {
        setRightPanel(restore);
        return;
      }
    }
    mediaReturnPanelRef.current = null;
    setRightPanel(null);
  }, [selectedChat, selectedChannel]);

  // Группа создана только что: fetchChats подтянет её в список, а эффект
  // ниже откроет чат, как только элемент появится (realtime/сеть).
  const pendingGroupOpenRef = useRef<string | null>(null);
  useEffect(() => {
    const id = pendingGroupOpenRef.current;
    if (!id) return;
    const created = chats.find((c) => c.id === id && c.type === "group");
    if (!created) return;
    pendingGroupOpenRef.current = null;
    setSelectedChat(created);
  }, [chats, setSelectedChat]);

  // Проход по очереди, который применяет swap temp-id → real-id к стейту
  // сообщений, объявляется ПОСЛЕ useMessages — здесь только стабильная ссылка,
  // чтобы reconnect-колбэк всегда дёргал актуальную версию.
  const flushQueueRef = useRef<() => Promise<void>>(async () => {});

  // Возврат сети: досылаем offline-очередь, при необходимости восстанавливаем
  // Supabase-сессию из SQLCipher и синхронизируем список с сервером
  // (кэш при этом уже отрендерен — список не «ждёт» сеть).
  useEffect(() => {
    reconnectRef.current = () => {
      void flushQueueRef.current();
      const uid = userRef.current?.id;
      if (!uid) return;
      const recover = recoverSessionRef.current;
      if (!recover) {
        if (userRef.current?.id === uid) void fetchChats(uid);
        return;
      }
      void recover()
        .then((hasSession) => {
          if (userRef.current?.id !== uid) return;
          void fetchChats(uid);
          if (hasSession) {
            ensureSupabaseSessionFresh().catch((e) =>
              console.warn('[SupabaseAuth] reconnect refresh rejected:', e),
            );
          }
        })
        .catch((e) => console.warn('[App] session recovery on reconnect failed:', e));
    };
  }, [fetchChats]);

  const handleMentionClick = useCallback(async (username: string) => {
    try {
      const profile = await fetchProfileByUsername(username);

      if (!profile) return;

      const chat: Chat = {
        id: profile.id,
        username: profile.username,
        display_name: profile.display_name,
        avatar_url: profile.avatar_url,
        avatar_color: profile.avatar_color,
        avatar_storage_path: profile.avatar_storage_path ?? null,
        avatar_nonce: profile.avatar_nonce ?? null,
        avatar_mime: profile.avatar_mime ?? null,
        avatar_version: profile.avatar_version ?? null,
        avatar_media_id: profile.avatar_media_id ?? null,
        avatar_key_id: profile.avatar_key_id ?? null,
        avatar_format: profile.avatar_format ?? null,
        avatar_media: profile.avatar_media ?? null,
        bio: profile.bio,
        public_key: profile.public_key,
        lastMessage: null,
        lastMessageType: null,
        lastMessageTime: null,
        unreadCount: 0,
        wallpaper_preset: "solid",
        wallpaper_photo_url: null,
      };

      originalChatRef.current = selectedChat;
      setSelectedChannel(null);
      setSelectedChat(chat);
      mediaReturnPanelRef.current = null;
      setRightPanel({ kind: "user", userId: profile.id, chatId: profile.id });
    } catch (err) {
      console.error("Failed to open profile from mention:", err);
    }
  }, [selectedChat, setSelectedChat]);

  const { messages, setMessages, replyingTo, setReplyingTo, editingMessage, setEditingMessage, newMessage, setNewMessage, fetchMessages, loadOlderMessages, hasMoreHistory, loadMessageWindow, handleSendMessage, handleSendVoice, historyLoading } = useMessages(chats, connectionStatus, pendingQueue, selectedChat?.id ?? null);
  const { searchOpen, setSearchOpen, searchQuery, searchResults, isSearching, isSearchFocused, setIsSearchFocused, recentSearches, searchRef, searchTimeoutRef, handleSearch, handleStartChat, clearSearch, setCurrentUserId } = useProfiles();

  // ─── ОФЛАЙН-ОЧЕРЕДЬ: досылка + swap temp-id → real-id ───
  // Один проход по очереди (последовательно, по одному сообщению).
  // Результат применяем к стейту: успех → меняем id (часики → галочка),
  // дроп сервером → убираем пузырь (тост уже показал хук).
  const runFlushQueue = useCallback(async () => {
    const results = await processPendingQueue();
    if (results.length === 0) return;
    const sent = results.filter((r) => r.ok && r.realId);
    const dropped = results.filter((r) => !r.ok && r.dropped);
    if (sent.length > 0) {
      setMessages((prev) =>
        prev.map((m) => {
          const hit = sent.find((s) => s.tempId === m.id);
          return hit
            ? { ...m, id: hit.realId as string, status: "sent" as const, _pending: false }
            : m;
        }),
      );
    }
    if (dropped.length > 0) {
      setMessages((prev) => prev.filter((m) => !dropped.some((d) => d.tempId === m.id)));
    }
    console.log(
      `[QUEUE] UI-синхронизация: swap=${sent.length}, drop=${dropped.length}, ` +
        `retry=${results.length - sent.length - dropped.length}`,
    );
  }, [processPendingQueue, setMessages]);

  // Проходы строго по одному: сообщение, добавленное во время досылки,
  // не «зависает» — следующий проход цепочки его подхватит.
  const flushChainRef = useRef<Promise<void>>(Promise.resolve());
  const flushQueue = useCallback((): Promise<void> => {
    const next = flushChainRef.current.then(
      () => runFlushQueue(),
      () => runFlushQueue(),
    );
    flushChainRef.current = next.catch((e) => console.error("[QUEUE] flush chain failed:", e));
    return flushChainRef.current;
  }, [runFlushQueue]);

  useEffect(() => {
    flushQueueRef.current = flushQueue;
  }, [flushQueue]);

  // Персистентная очередь готова (гидратация из SQLCipher) → досылаем.
  // Это же покрывает кейс «убили приложение с pending → рестарт → досылка».
  useEffect(() => {
    if (!queueReady || !user?.id) return;
    void flushQueue();
  }, [queueReady, user?.id, flushQueue]);

  // Оптимистичный путь: в очередь + сразу попытка отправки (быстрый путь).
  const enqueuePending = useCallback(
    (msg: PendingMessage) => {
      addToQueue(msg);
      void flushQueue();
    },
    [addToQueue, flushQueue],
  );

  // «Отменить отправку» из контекст-меню pending-сообщения (только temp-id).
  const cancelPending = useCallback(
    async (msg: Message) => {
      await removeFromQueue(msg.id);
      setMessages((prev) => prev.filter((m) => m.id !== msg.id));
      toast.success("Отправка отменена");
    },
    [removeFromQueue, setMessages],
  );

// Обёртки, чтобы ответ и редактирование взаимно исключали друг друга
const setReplyingToSafe = (msg: any) => {
  if (msg) {
    setEditingMessage(null); // Сбрасываем редактирование, если начинаем отвечать
  }
  setReplyingTo(msg);
};

const setEditingMessageSafe = (msg: any) => {
  if (msg) {
    setReplyingTo(null); // Сбрасываем ответ, если начинаем редактировать
  }
  setEditingMessage(msg);
};

  useEffect(() => {
    if (user?.id) setCurrentUserId(user.id);
  }, [user?.id, setCurrentUserId]);

  // ─── Приватность RAM-кэша расшифрованных сообщений ───
  // Кэш живёт только в памяти и нужен для мгновенного переключения чатов.
  // Стираем его при закрытии приложения и при блокировке экрана
  // (lock-экран шлёт событие echo-app-lock). Обычный alt-tab/фон кэш не
  // трогает — иначе мгновенное переключение терялось бы после каждого
  // перехода в другое окно.
  useEffect(() => {
    const clear = () => clearDecryptedMessageCache();
    const onLock = () => clear();
    window.addEventListener('pagehide', clear);
    window.addEventListener('echo-app-lock', onLock as EventListener);
    return () => {
      window.removeEventListener('pagehide', clear);
      window.removeEventListener('echo-app-lock', onLock as EventListener);
    };
  }, []);

  // ─── BACK-NAV: единый back-стек (см. lib/back-nav.ts) ───
  // Внутренние слои ChatArea (contextMenu/bgPicker/mediaPicker) регистрирует
  // сам ChatArea. Здесь — глобальные слои страницы.
  useEffect(() => {
    if (!isSettingsOpen) return;
    return registerNavLayer({
      id: "settings-modal",
      priority: 110,
      isOpen: () => true,
      close: () => setIsSettingsOpen(false),
    });
  }, [isSettingsOpen]);

  useEffect(() => {
    if (!isRightPanelOpen) return;
    return registerNavLayer({
      id: "chat-right-panel",
      priority: 80,
      isOpen: () => true,
      close: handleCloseRightPanel,
    });
  }, [isRightPanelOpen, handleCloseRightPanel]);

  useEffect(() => {
    if (!editingMessage) return;
    return registerNavLayer({
      id: "editing-message",
      priority: 70,
      isOpen: () => true,
      close: () => setEditingMessage(null),
    });
  }, [editingMessage, setEditingMessage]);

  useEffect(() => {
    if (!replyingTo) return;
    return registerNavLayer({
      id: "replying-to",
      priority: 70,
      isOpen: () => true,
      close: () => setReplyingTo(null),
    });
  }, [replyingTo, setReplyingTo]);

  useEffect(() => {
    if (!selectedChat) return;
    return registerNavLayer({
      id: "selected-chat",
      priority: 60,
      isOpen: () => true,
      close: () => {
        // Та же onBack-логика, что и у стрелки в ChatHeader — не переписываем.
        setSelectedChat(null);
        mediaReturnPanelRef.current = null;
        setRightPanel(null);
        if (isMobile) setSearchOpen(false);
      },
    });
  }, [selectedChat, isMobile, setSelectedChat, setSearchOpen]);

  // Открытый публичный канал: системный back / Esc / edge-swipe закрывают его
  // так же, как стрелка «Назад» в ChannelView.
  useEffect(() => {
    if (!selectedChannel) return;
    return registerNavLayer({
      id: "selected-channel",
      priority: 60,
      isOpen: () => true,
      close: () => {
        setSelectedChannel(null);
        mediaReturnPanelRef.current = null;
        setRightPanel(null);
        if (isMobile) setSearchOpen(false);
      },
    });
  }, [selectedChannel, isMobile, setSearchOpen]);

  // Esc (десктоп) → closeTopLayer(). Если идёт запись голоса (rec !== "idle"),
  // Esc отменяет запись в ChatInput — навигационный Esc не срабатывает.
  useEffect(() => {
    const onEsc = (e: KeyboardEvent) => {
      try {
        if (e.key !== "Escape" || e.repeat) return;
        if (isVoiceRecordingActive()) return;
        if (isMobile) return; // навигационный Esc — только десктоп
        if (canGoBack()) {
          e.preventDefault();
          closeTopLayer();
        }
      } catch (err) {
        console.error("[BACK-NAV] Escape handling failed:", err);
      }
    };
    window.addEventListener("keydown", onEsc);
    return () => window.removeEventListener("keydown", onEsc);
  }, [isMobile]);

  // Android системный back: MainActivity.onBackPressed эмитит в webview
  // CustomEvent 'echo-native-back'. Есть слои → закрываем верхний.
  // Слоёв нет → настоящий выход (finishAndRemoveTask, НЕ kill процесса).
  useEffect(() => {
    const onNativeBack = () => {
      try {
        if (canGoBack()) {
          closeTopLayer();
          return;
        }
        invoke("exit_app").catch((err: unknown) => {
          console.error("[BACK-NAV] exit_app failed:", err);
        });
      } catch (err) {
        console.error("[BACK-NAV] native back handling failed:", err);
      }
    };
    window.addEventListener("echo-native-back", onNativeBack as EventListener);
    return () => window.removeEventListener("echo-native-back", onNativeBack as EventListener);
  }, []);

  // Edge-swipe от левого края (iOS + Android): работает когда есть хоть один
  // слой для закрытия — чат, настройки (и их под-экраны), reply/edit, панель.
  // Нет слоёв → жеста нет. onCommit — общий closeTopLayer(): закрывает
  // именно ВЕРХНИЙ слой (settings-sub-view → settings → чат → ...).
  const edgeCommit = useCallback(() => {
    try {
      if (closeTopLayer()) return;
      // Fallback на случай, когда реестр пуст (не должен случаться):
      // закрываем чат/канал — та же onBack-логика.
      setSelectedChat(null);
      setSelectedChannel(null);
      setSearchOpen(false);
    } catch (err) {
      console.error("[BACK-NAV] edge-swipe commit failed:", err);
    }
  }, [setSelectedChat, setSearchOpen]);
  const edgeBackEnabled =
    isMobile &&
    (!!selectedChat ||
      !!selectedChannel ||
      isChannelCreateOpen ||
      isSettingsOpen ||
      !!editingMessage ||
      !!replyingTo ||
      isRightPanelOpen);
  const { dragX, sidebarX } = useEdgeBackGesture(
    edgeBackEnabled,
    edgeCommit,
    isMobile && (!!selectedChat || !!selectedChannel), // сайдбар за экраном, когда открыт чат/канал
  );


  // === Phase 0: восстановление E2EE-ключа при старте ===
  // Rust KeyStore пуст после перезапуска. Ключ персистится device-bound
  // (Argon2id(HWID+salt)+AES-GCM) и восстанавливается из локальной БД.
  useEffect(() => {
    let cancelled = false;
    if (!user?.id) return;
    (async () => {
      try {
        const { invoke } = await import("@tauri-apps/api/core");
        const pub = await invoke<{ public_key: string }>("crypto_restore_key", {
          userId: user.id,
        });
        if (!cancelled && pub?.public_key) {
          console.log("[E2EE] Restored device-bound key on startup");
        }
      } catch (err: any) {
        const msg = String(err?.message || err);
        if (!cancelled && msg.includes("HWID_CHANGED")) {
          // Сменилось железо → нужна мнемоника (можно логировать / редирект на auth-restore).
          console.warn("[E2EE] HWID changed, recovery via mnemonic required");
        } else if (!cancelled) {
          console.info("[E2EE] No stored key yet (first run) —", msg);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [user?.id]);
  const { settings: notificationSettings } = useNotificationSettings(user);

  // === Reusable function to open chat by username ===
  const openChatByUsername = useCallback(async (rawUsername: string) => {
    if (!user) return;
    const username = rawUsername.replace(/^@/, '');

    // Reset UI state to ensure the chat becomes visible
    setIsSettingsOpen(false);
    setActiveTab('chats');

    // 1. Try to find in current chat list
    let existing = chats.find(
      (c) => (c.username || '').toLowerCase() === username.toLowerCase(),
    );

    // 2. If not found, resolve profile from shared cache (no duplicate request)
    if (!existing) {
      try {
        const profile = await fetchProfileByUsername(username);

        if (profile) {
          existing = {
            id: profile.id,
            username: profile.username,
            display_name: profile.display_name,
            avatar_url: profile.avatar_url || undefined,
            avatar_color: profile.avatar_color || undefined,
            avatar_storage_path: profile.avatar_storage_path ?? null,
            avatar_nonce: profile.avatar_nonce ?? null,
            avatar_mime: profile.avatar_mime ?? null,
            avatar_version: profile.avatar_version ?? null,
            avatar_media_id: profile.avatar_media_id ?? null,
            avatar_key_id: profile.avatar_key_id ?? null,
            avatar_format: profile.avatar_format ?? null,
            avatar_media: profile.avatar_media ?? null,
            last_seen: (profile as any).last_seen || null,
            bio: profile.bio || undefined,
            public_key: profile.public_key || undefined,
            unreadCount: 0,
          } as Chat;
          setChats((prev) => prev.some((c) => c.id === existing!.id) ? prev : [existing!, ...prev]);
        } else {
          // Не пользователь — возможно, публичный канал. Открываем его как
          // канал (не подмешивая в E2E-список), чтобы работали подписка,
          // mute и отдельный канал-композер.
          const client = getChannelClient();
          if (client) {
            try {
              const channel = await client.getChannelByUsername(username);
              setSelectedChat(null);
              mediaReturnPanelRef.current = null;
              setRightPanel(null);
              setSelectedChannel(channel);
              return;
            } catch (e) {
              console.warn("[Deep-link] channel lookup failed:", e);
            }
          }
        }
      } catch (err) {
        console.error('[Deep-link] Error resolving user:', err);
      }
    }

    if (existing) {
      setSelectedChannel(null);
      mediaReturnPanelRef.current = null;
      setRightPanel(null);
      setSelectedChat(existing);
      // История загрузится эффектом ChatArea при смене selectedChat.id —
      // второй явный вызов давал дублирующий сетевой запрос.
    }
  }, [user, chats, setChats, setSelectedChat, setSelectedChannel]);

  // === Пересылки: имя канала/человека в пузыре — ссылка на источник ===
  // Каналы всегда имеют username, поэтому deep-link сам откроет ChannelView.
  const handleOpenForwardSource = useCallback(
    async (forward: ForwardMeta) => {
      const username =
        typeof forward.username === "string" ? forward.username.replace(/^@/, "") : "";
      if (!username) return;

      // Канал открываем именно как канал (ChannelView), не подменяя его
      // одноимённым пользователем в E2E-списке.
      if (forward.kind === "channel") {
        const client = getChannelClient();
        if (client) {
          try {
            const channel = await client.getChannelByUsername(username);
            setIsSettingsOpen(false);
            setActiveTab("chats");
            setSelectedChat(null);
            mediaReturnPanelRef.current = null;
            setRightPanel(null);
            setSelectedChannel(channel);
            return;
          } catch (e) {
            console.warn("[Forward] channel lookup failed:", e);
          }
        }
      }

      await openChatByUsername(username);
    },
    [openChatByUsername, setSelectedChat, setSelectedChannel],
  );

  const { notifyNewMessage } = useNotifications({ user, chats, settings: notificationSettings, onNotificationClick: (chatId) => setSelectedChat(chats.find(c => c.id === chatId) || null) });

  // === Пересылка сообщения в другой E2E-чат ===
  // Чат-источник берём открытый сейчас: событие приходит из его контекстного
  // меню. Целевой чат выбирает пользователь в пикере ChatArea.
  const handleForwardMessage = useCallback(
    async (
      message: Message,
      sourceChat: Chat,
      targetChat: Chat,
      source: ForwardMeta,
    ): Promise<Message[]> => {
      if (!user) throw new Error("Профиль недоступен");
      return forwardChatMessageToChat({
        message,
        sourceChat,
        targetChat,
        user,
        source,
        encryptMessage,
      });
    },
    [user, encryptMessage],
  );

  // === FCM: регистрация push-токена устройства ===
  // Получаем токен (нативный Android-мост или JS SDK фолбэк) и
  // сохраняем в Rust-бэкенд + Supabase (device_tokens), чтобы пуши
  // сообщений/звонков могли доставляться, когда приложение в фоне.
  const { registerFcmToken } = useFcm(user?.id ?? null);

  useEffect(() => {
    let cancelled = false;
    const syncToken = async () => {
      if (!user?.id) return;
      const token = await getFcmToken();
      if (cancelled) return;
      if (!token) {
        console.warn("[FCM] No push token available on this platform");
        return;
      }
      try {
        await registerFcmToken(token);
      } catch (err) {
        console.error("[FCM] Token registration failed:", err);
      }
    };
    syncToken();
    return () => {
      cancelled = true;
    };
  }, [user?.id, registerFcmToken]);



  // === Call initiation ===
  const startOutgoingCall = useCallback(
    (withVideo: boolean) => {
      if (!user?.id || !selectedChat) return;
      setOutgoingCall({
        peerId: selectedChat.id,
        peerName: selectedChat.display_name || selectedChat.username || "Пользователь",
        peerAvatar: selectedChat.avatar_url || null,
        peerAvatarPath: selectedChat.avatar_storage_path ?? null,
        peerAvatarNonce: selectedChat.avatar_nonce ?? null,
        peerAvatarMime: selectedChat.avatar_mime ?? null,
        peerAvatarMedia: selectedChat.avatar_media ?? null,
        peerAccent: selectedChat.avatar_color || null,
        withVideo,
      });

      // FCM-пуш "входящий звонок" получателю — фоном, не блокирует звонок.
      // Будит приложение получателя в фоне и показывает экран звонка.
      // Edge-функция сама находит токен получателя в device_tokens (RLS-обход).
      try {
        const roomId = deriveRoomId(user.id, selectedChat.id);
        const ownAvatarMedia =
          user.avatar_media ?? avatarMetaFromProfileRow(user);
        supabase.functions
          .invoke("send-call-push", {
            body: {
              receiver_id: selectedChat.id,
              room_id: roomId,
              caller_id: user.id,
              caller_name: user.display_name || user.username || "",
              caller_avatar: user.avatar_url || "",
              caller_avatar_path: user.avatar_storage_path || "",
              caller_avatar_nonce: user.avatar_nonce || "",
              caller_avatar_mime: user.avatar_mime || "",
              caller_avatar_media: ownAvatarMedia
                ? JSON.stringify(ownAvatarMedia)
                : "",
            },
          })
          .then((res) => {
            console.log("[Push] send-call-push result:", res?.data ?? res);
          })
          .catch((e) => {
            // Диагностика: 404 = функция не задеплоена, 500 = секреты FCM,
            // 200+skipped = у получателя не зарегистрирован FCM-токен.
            console.error("[Push] send-call-push failed:", e?.context ?? e?.message ?? e);
          });
      } catch (e) {
        console.warn("[Push] failed to invoke send-call-push:", e);
      }
    },
    [user?.id, selectedChat],
  );

  const handleCallLog = useCallback(
    (log: CallLogData) => {
      if (!user?.id) return;
      // Сериализуем метаданные лога в JSON (НЕ шифруется E2EE).
      const content = serializeCallLog({
        status: log.status,
        duration: log.duration,
        withVideo: log.withVideo,
      });
      const tempId = `call_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
      const logMsg: any = {
        id: tempId,
        sender_id: user.id,
        receiver_id: log.peerId,
        content,
        type: "call_log",
        call_status: log.status,
        call_duration: log.duration,
        created_at: new Date(log.timestamp).toISOString(),
        status: "sent",
      };
      // Оптимистично вставляем в локальный стейт.
      setMessages((prev) =>
        prev.some((m) => m.id === tempId) ? prev : [...prev, logMsg],
      );
      // Реальный INSERT в таблицу messages (call_log НЕ шифруется E2EE).
      supabase
        .from("messages")
        .insert({
          sender_id: user.id,
          receiver_id: log.peerId,
          content,
          type: "call_log",
          status: "sent",
        })
        .then(({ error }) => {
          if (error) console.error("[CallLog] insert failed:", error);
        });
    },
    [user?.id, setMessages],
  );

  // Drafts: load when switching chats
useEffect(() => {
  if (!selectedChat?.id) return;
  const draft = drafts[selectedChat.id] || "";
  setNewMessage(prev => prev === draft ? prev : draft);
}, [selectedChat?.id, drafts, setNewMessage]);

// Drafts: save on typing
useEffect(() => {
  if (!selectedChat?.id) return;
  const currentDraft = drafts[selectedChat.id] || "";
  if (newMessage === currentDraft) return;

  const timeout = setTimeout(() => {
    saveDraft(selectedChat.id, newMessage);
  }, 500);

  return () => clearTimeout(timeout);
}, [newMessage, selectedChat?.id, saveDraft, drafts]);

  // Deep link listener — warm start (echomes://...) when app is already open
  useEffect(() => {
    let unlisten: (() => void) | null = null;

    (async () => {
      try {
        const fn = await listen<string[]>('deep-link://new-url', async (event) => {
          console.log('[DeepLink] Warm start received:', event.payload);

          // В Tauri v2 payload — это уже массив строк, парсить его не нужно
          const urls = Array.isArray(event.payload) ? event.payload : [event.payload];
          const url = urls[0];
          if (!url) return;

          const match = url.match(/echomes:\/\/(?:@)?([^/?#\s]+)/);
          if (match && match[1]) {
            const username = match[1];
            console.log('[DeepLink] Opening chat with:', username);

            // Принудительно выводим окно на передний план
            try {
              const win = getCurrentWindow();
              await win.unminimize();
              await win.show();
              await win.setFocus();
            } catch (e) {
              console.warn('[DeepLink] Failed to focus window:', e);
            }

            // Вызываем функцию открытия чата
            openChatByUsername(username);
          }
        });
        unlisten = fn;
      } catch (err) {
        console.error('[DeepLink] Listener setup failed:', err);
      }
    })();

    return () => { if (unlisten) unlisten(); };
  }, [openChatByUsername]);
useEffect(() => {
  let isMounted = true;

  const init = async () => {
    try {
      // navigator.onLine — только подсказка для статуса и пропуска сетевых
      // probe; доступ к кэшу и локальному рендеру от неё не зависит.
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        setConnectionStatus('disconnected');
      }

      // 1. Единый локальный источник личности: без сети и БЕЗ
      //    supabase.auth.getSession() (он сам делает refresh истёкшего токена).
      const identity = await resolveLocalIdentity();
      if (!isMounted) return;

      if (identity.source === 'error') {
        // Неопределённость (SQLCipher timeout/IPC error) — не «нет личности».
        // Остаёмся в /app с тёмным экраном и повтором, не редиректим на /auth.
        console.warn('[App] local identity unresolved:', identity.error);
        setInitError(identity.error ?? null);
        setInitState('uncertain');
        return;
      }

      const userId = identity.userId;
      if (!userId) {
        // Единственный достоверный случай для /auth — резолвер вернул none.
        if (identity.source === 'none') {
          router.replace('/auth');
        } else {
          console.warn('[App] local identity has no userId:', identity.source);
          setInitError('local identity unavailable');
          setInitState('uncertain');
        }
        return;
      }

      // 2. Локальный рендер сразу: сессия Supabase (если есть) + кэш профиля.
      //    Если кэш профиля ещё не прогрет — минимальный объект с id.
      const sessionUser = identity.session?.session.user;
      const baseUser: UserProfile = sessionUser
        ? ({ ...(sessionUser as unknown as UserProfile), id: userId } as UserProfile)
        : ({ id: userId, user_metadata: {} } as unknown as UserProfile);
      const cachedOwn = getCachedProfile(userId);
      const localUser = cachedOwn
        ? mergeOwnUser(baseUser, cachedOwn as Record<string, any>)
        : baseUser;
      setUser(localUser);
      userRef.current = localUser;
      setInitError(null);
      setInitState('ready');
      setNeedsReauth(false);

      // 3. Список чатов — сразу, cache-first. Не ждём прогрев медиа/профиля,
      //    refresh токена и сетевые запросы.
      const kickChats = () => {
        if (!isMounted) return;
        void fetchChats(userId).catch((err) =>
          console.warn('[CHAT-CACHE] fetchChats rejected:', err),
        );
      };
      kickChats();

      // 4. Только после setUser/fetchChats — фоновый прогрев.
      //    bindMediaCacheAccount идемпотентен по одному userId (повторный
      //    вызов — no-op), поэтому не конфликтует с эффектом user?.id.
      void bindMediaCacheAccount(userId).catch((e) =>
        console.warn('[MEDIA-CACHE] init bind failed:', e),
      );
      void primeProfileCache()
        .then(() => {
          if (!isMounted || userRef.current?.id !== userId) return;
          const cached = getCachedProfile(userId);
          if (cached) applyOwnUserUpdate(cached as Record<string, any>);
        })
        .catch((e) => console.warn('[PROFILE-CACHE] init prime failed:', e));

      let hasSession = Boolean(identity.session);

      // SQLCipher-only / activeUserId без локальной Supabase-сессии:
      // при наличии сети пробуем восстановить сессию из сохранённых токенов.
      // Никогда не редиректим и не чистим локальные данные.
      const recovery = async (): Promise<boolean> => {
        if (hasSession) return true;
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
          return false;
        }
        if (sessionRecoveryInFlightRef.current) return false;
        sessionRecoveryInFlightRef.current = true;
        try {
          const restored = await restoreSupabaseSessionFromPersisted();
          if (!isMounted) return false;
          if (restored.status === 'restored' || restored.status === 'already-present') {
            hasSession = true;
            setNeedsReauth(false);
            return true;
          }
          if (restored.status === 'needs-reauth') {
            console.warn('[App] session restore needs re-login:', restored.error);
            setNeedsReauth(true);
            return false;
          }
          return false;
        } catch (e) {
          console.warn('[App] session restore failed:', e);
          return false;
        } finally {
          sessionRecoveryInFlightRef.current = false;
        }
      };
      recoverSessionRef.current = recovery;

      // 5. Фоновая сетевая ревалидация: ошибки только логируем/показываем
      //    статус связи, сессию и кэш не очищаем, на /auth не уводим.
      const backgroundSync = async () => {
        if (!hasSession) {
          const ok = await recovery();
          if (!isMounted || !ok) return;
          // Сессия восстановлена — догоняем сетевую ревалидацию списка.
          kickChats();
        }

        // Определённый офлайн: не запускаем сетевые задачи вообще, иначе
        // auth-js внутри profile/devices-запросов сам инициирует refresh
        // истёкшего токена без probe. Локальный UI уже отрендерен.
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
          return;
        }

        // Ручной refresh (внутри probe; autoRefreshToken отключён).
        ensureSupabaseSessionFresh().catch((e) =>
          console.warn('[SupabaseAuth] init refresh rejected:', e),
        );

        // Профиль из сети — уточняем локального user после рендера.
        let userData: UserProfile = userRef.current ?? baseUser;
        const profileAbort = new AbortController();
        const profileTimeout = setTimeout(() => profileAbort.abort(), 8000);
        try {
          const { data: profile } = await supabase
            .from('profiles')
            .select('*')
            .eq('id', userId)
            .abortSignal(profileAbort.signal)
            .maybeSingle();
          if (!isMounted) return;
          if (profile?.id) rememberProfile(profile as UserProfile);
          const normalizedProfile = profile?.id
            ? (getCachedProfile(profile.id) ?? profile)
            : null;
          if (normalizedProfile) {
            const current = userRef.current ?? userData;
            const merged = mergeOwnUser(current, normalizedProfile as Record<string, any>);
            userData = merged;
            setUser(merged);
            userRef.current = merged;
            if (
              avatarVersionOf(merged) !== avatarVersionOf(current) ||
              !sameAvatarFields(current, merged)
            ) {
              const nextVer = avatarVersionOf(merged);
              void invalidateAvatarMediaCache(
                'profile',
                merged.id,
                nextVer > 0 ? nextVer : undefined,
              );
            }
          } else {
            userData = userRef.current ?? userData;
          }
        } catch (e) {
          console.warn('[App] profile fetch failed, using local session:', e);
          userData = userRef.current ?? userData;
        } finally {
          clearTimeout(profileTimeout);
        }

        if (!isMounted) return;

        // Register this device + check quarantine (сеть/geo — уже после кэша)
        try {
          const hwid = await generateHWID();
          localStorage.setItem('echo_device_hwid', hwid); // sync for old code
          setCurrentHwid(hwid);

          // Определяем устройство и геолокацию (ОС/браузер + IP-локация + таймзона + VPN)
          let meta: any = null;
          let geo: any = null;
          try {
            const detected = await detectDevice(true);
            meta = detected.meta || null;
            geo = detected.geo || null;
          } catch (e) {
            console.warn('[App] detectDevice failed, using fallback:', e);
          }

          const device_name = meta?.os_name || navigator.userAgent || 'Echo Desktop';
          const platform = meta?.platform || navigator.platform || 'unknown';
          const device_type = meta?.device_type || 'desktop';
          const os_name = meta?.os_name || '';
          const browser_name = meta?.browser_name || '';
          const ip_address = geo?.ip || '';
          const location = geo?.locationLabel || '';
          const timezone = geo?.tz || '';
          const is_vpn = !!geo?.isVpn;

          // Register device in native SQLite
          const deviceId = `device_${userData.id}_${Date.now()}`;
          try {
            await saveDevice({
              id: deviceId,
              user_id: userData.id,
              hwid,
              device_name,
              platform,
              device_type,
              os_name,
              browser_name,
              ip_address,
              location,
              timezone,
              is_vpn,
              is_current: true,
            });
            console.log('[App] Device registered:', deviceId, { os_name, browser_name, location, is_vpn });
          } catch (e) {
            console.warn('[App] Device registration (native) failed:', e);
          }

          // Убираем фантомные/устаревшие ЛОКАЛЬНЫЕ записи этого устройства.
          // getDevices() возвращает только строки, записанные на ЭТОЙ машине,
          // поэтому удаляем все локальные записи с другим hwid (остатки от прежних
          // версий generateHWID) — это не трогает другие устройства в облаке.
          try {
            const localDevices = await getDevices(userData.id);
            for (const localD of localDevices) {
              if (localD.hwid && localD.hwid !== hwid) {
                try { await deleteDevice(localD.id); } catch (e) { console.warn('[App] Local cleanup skip:', e); }
              }
            }
          } catch (e) {
            console.warn('[App] Local device cleanup failed:', e);
          }

          // Also register/check in Supabase for cloud sync + quarantine
          let supabaseDevice: any = null;
          try {
            const result = await supabase.from('devices').select('*').eq('user_id', userData.id).eq('hwid', hwid).maybeSingle();
            supabaseDevice = result.data;
          } catch (e) {
            console.warn('[App] Supabase device check failed:', e);
          }

          const row = {
            id: deviceId,
            user_id: userData.id,
            hwid,
            device_name,
            platform,
            device_type,
            os_name,
            browser_name,
            ip_address,
            location,
            timezone,
            is_vpn,
            is_current: true,
            last_active: new Date().toISOString(),
          };

          if (!supabaseDevice) {
            // Register in Supabase — upsert на уникальный (user_id, hwid)
            try {
              const { data: upserted, error: upsertError } = await supabase
                .from('devices')
                .upsert(row, { onConflict: 'user_id,hwid', ignoreDuplicates: false })
                .select()
                .maybeSingle();
              if (upsertError) {
                console.warn('[App] Supabase device upsert error:', upsertError.message);
                // Fallback: если схема ещё не обновилась (нет новых колонок) —
                // синхронизируем только базовыми колонками, чтобы устройство
                // хотя бы зарегистрировалось и карантин работал.
                const baseRow = {
                  id: deviceId,
                  user_id: userData.id,
                  hwid,
                  platform,
                  last_active: new Date().toISOString(),
                };
                try {
                  const { data: fb } = await supabase
                    .from('devices')
                    .upsert(baseRow, { onConflict: 'user_id,hwid', ignoreDuplicates: false })
                    .select()
                    .maybeSingle();
                  supabaseDevice = fb || supabaseDevice;
                } catch (e2) {
                  console.warn('[App] Supabase device fallback sync failed:', e2);
                }
              } else {
                supabaseDevice = upserted;
                console.log('[App] Device registered in Supabase:', deviceId);
              }
            } catch (e) {
              console.warn('[App] Supabase device register error:', e);
            }
          } else {
            // Уже есть — обновляем метаданные, чтобы не потерять гео/VPN после перерегистрации
            try {
              await supabase.from('devices').update({
                device_name,
                platform,
                os_name,
                browser_name,
                ip_address,
                location,
                timezone,
                is_vpn,
                last_active: new Date().toISOString(),
              }).eq('id', supabaseDevice.id);
            } catch (e) {
              console.warn('[App] Supabase device update failed:', e);
            }
          }

          // Quarantine check (use supabaseDevice even for newly inserted)
          const device = supabaseDevice;
          if (device?.created_at && isMounted) {
            const created = new Date(device.created_at).getTime();
            const diff = (new Date().getTime() - created) / (1000 * 60 * 60);
            if (diff < QUARANTINE_HOURS) {
              setIsQuarantined(true);
              const target = created + (QUARANTINE_HOURS * 60 * 60 * 1000);
              const interval = setInterval(() => {
                if (!isMounted) { clearInterval(interval); return; }
                const rem = target - new Date().getTime();
                if (rem <= 0) { setIsQuarantined(false); clearInterval(interval); }
                else {
                  const h = Math.floor(rem / (1000 * 60 * 60));
                  const m = Math.floor((rem % (1000 * 60 * 60)) / (1000 * 60));
                  setQuarantineTime(`${h}h ${m}m`);
                }
              }, 60000);
            }
          }
        } catch (err) { console.error('Device init error:', err); }
      };

      void backgroundSync().catch((e) =>
        console.warn('[App] background sync failed:', e),
      );
    } catch (error) {
      console.error('App init error:', error);
      if (isMounted) {
        setInitError(error instanceof Error ? error.message : String(error));
        setInitState('uncertain');
      }
    }
  };

  init();

  return () => {
    isMounted = false;
    recoverSessionRef.current = null;
  };
}, [initAttempt, router, applyOwnUserUpdate]);

// === Open chat by ?chat=username parameter from initial load ===
const initialChatHandled = useRef(false);
useEffect(() => {
  if (user && deepLinkChat && !initialChatHandled.current) {
    initialChatHandled.current = true;
    openChatByUsername(deepLinkChat);
    router.replace('/app', { scroll: false });
  }
}, [user, deepLinkChat, openChatByUsername, router]);

// === Realtime subscriptions ===
useRealtime({
  user,
  chats,
  selectedChatRef,
  onNewMessage: (msg) => setMessages(prev => prev.some(m => m.id === msg.id) ? prev : [...prev, msg]),
  onUpdateMessage: (msg) => setMessages(prev => prev.map(m => m.id === msg.id ? msg : m)),
  onDeleteMessage: (messageId) => setMessages(prev => prev
    .filter(m => String(m.id) !== messageId)
    .map(m => String(m.reply_to_id) === messageId
      ? { ...m, reply_to: makeDeletedReplyTarget(messageId) }
      : m)),
  onFetchChats: () => { if (user) fetchChats(user.id); },
  onNotifyMessage: (senderId, content, currentChatId) => notifyNewMessage(senderId, content, currentChatId),
  onOwnProfileUpdated: (fresh) => {
    applyOwnUserUpdate(fresh as Record<string, any>);
  },
});

useEffect(() => {
  setSelectedChat((prev) => {
    if (!prev) return prev;
    const updated = chats.find((c) => c.id === prev.id && c.type === prev.type);
    if (!updated) return prev;
    const merged = mergeChatPatch(prev, updated);
    const same = CHAT_SELECTED_SYNC_FIELDS.every((k) => {
      const a = (prev as unknown as Record<string, unknown>)[k] ?? null;
      const b = (merged as unknown as Record<string, unknown>)[k] ?? null;
      return JSON.stringify(a) === JSON.stringify(b);
    });
    return same ? prev : merged;
  });
}, [chats, setSelectedChat]);

// === Fetch messages when switching chats ===
useEffect(() => {
  if (selectedChat) {
    selectedChatRef.current = selectedChat;
  }
}, [selectedChat]);

  // Локально-первый bootstrap: пока личность не разрешена локально —
  // только тёмная оболочка (без спиннера и без пустого UI). При
  // неопределённости (SQLCipher timeout/IPC error) — повтор, не /auth.
  if (initState !== 'ready') {
    return (
      <div
        className="relative flex h-dvh w-full flex-col items-center justify-center overflow-hidden bg-background text-foreground antialiased"
        style={{ backgroundColor: STARTUP_BG }}
      >
        {initState === 'uncertain' && (
          <div className="flex max-w-sm flex-col items-center gap-4 px-6 text-center">
            <p className="text-sm text-white/60">
              Не удалось проверить локальные данные. Попробуйте ещё раз.
            </p>
            {initError && (
              <p className="max-w-full truncate text-xs text-white/35">{initError}</p>
            )}
            <button
              type="button"
              onClick={() => {
                setInitState('booting');
                setInitError(null);
                setInitAttempt((n) => n + 1);
              }}
              className="rounded-full border border-white/15 bg-white/5 px-5 py-2 text-sm text-white/90 transition-colors hover:bg-white/10"
            >
              Повторить
            </button>
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      id="echo-app-root"
      ref={rootRef}
      style={
        isMobile && mobileViewport
          ? { height: `${mobileViewport.height}px`, top: `${mobileViewport.top}px` }
          : undefined
      }
      className={cn(
        "flex h-dvh bg-background text-foreground overflow-hidden selection:bg-primary/30 antialiased noise-overlay",
        // На мобиле корень вынут из потока: при панорамировании страницы
        // клавиатурой (iOS) он не создаёт лишней прокрутки, а top из
        // visualViewport удерживает шапку чата на месте.
        isMobile ? "fixed inset-x-0 top-0" : "relative",
      )}
    >

      {/* Immersive Background Orbs */}
      <div className="absolute inset-0 z-0 pointer-events-none overflow-hidden opacity-30">
        <div className="absolute top-[-10%] left-[-10%] w-[50vw] h-[50vw] bg-primary/10 rounded-full blur-[120px] animate-pulse" />
        <div className="absolute bottom-[-10%] right-[-10%] w-[40vw] h-[40vw] bg-blue-500/10 rounded-full blur-[100px] animate-pulse" style={{ animationDelay: '2s' }} />
      </div>

      {/* SQLCipher-only: сессия не восстановлена из сохранённых токенов.
          Локальный UI остаётся; для сетевых операций нужен явный повторный вход. */}
      {needsReauth && (
        <div className="pointer-events-none fixed inset-x-0 top-3 z-[150] flex justify-center px-4">
          <div className="pointer-events-auto flex items-center gap-3 rounded-full border border-amber-400/25 bg-black/85 px-4 py-2 text-xs text-amber-100/90 shadow-lg backdrop-blur">
            <span>Для сетевых операций требуется повторный вход.</span>
            <button
              type="button"
              onClick={() => router.push('/auth')}
              className="rounded-full bg-white/10 px-3 py-1 font-medium text-white transition-colors hover:bg-white/15"
            >
              Войти
            </button>
          </div>
        </div>
      )}

      {/* --- 1. Folder Nav Rail --- */}
      {layout.showNavRail && (
        <AppNavRail
        activeFolderId="all"
        />
      )}

      {/* --- 2. List Sidebar --- */}
      <motion.div
        style={
          isMobile
            ? { x: sidebarX }
            : layout.sidebar === "column"
              ? { width: layout.sidebarWidth }
              : undefined
        }
        inert={!isMobile && layout.sidebar === "hidden" ? true : undefined}
        aria-hidden={!isMobile && layout.sidebar === "hidden" ? true : undefined}
        className={cn(
          // BACK-NAV edge-swipe: при открытом чате на мобиле сайдбар НЕ
          // размонтируется (hidden) — он постоянно живёт за левым краем
          // (x = -W из use-edge-back) и подъезжает синхронно с жестом.
          // Это убирает «моргание» списка: mount в момент жеста его и давал.
          isMobile
            ? (selectedChat || selectedChannel)
              ? "absolute inset-y-0 left-0 w-full flex z-0"
              : "w-full flex h-full relative z-0"
            : cn(
                layout.sidebarClass,
                layout.sidebar === "column" && "shrink-0",
              )
        )}
      >
        <ChatSidebar
          activeTab={activeTab}
          setActiveTab={setActiveTab}
          connectionStatus={connectionStatus}
          activeMode={activeMode}
          chats={sidebarChats}
          chatsFetchError={chatsFetchError}
          selectedChat={sidebarSelectedChat}
          onlineUsers={onlineUsers}
          searchOpen={searchOpen}
          searchQuery={searchQuery}
          searchResults={searchResults}
          isSearching={isSearching}
          isSearchFocused={isSearchFocused}
          recentSearches={recentSearches}
          onSearchOpen={setSearchOpen}
          onSearch={handleSearch}
          onSearchFocus={setIsSearchFocused}
          onStartChat={(p) => handleStartChat(p, chats, (chat) => {
            mediaReturnPanelRef.current = null;
            setRightPanel(null);
            setSelectedChat(chat);
          }, (prof) => setChats(prev => prev.some(c => c.id === prof.id) ? prev : [...prev, {
            ...prof,
            type: 'direct',
            avatar_storage_path: prof.avatar_storage_path ?? null,
            avatar_nonce: prof.avatar_nonce ?? null,
            avatar_mime: prof.avatar_mime ?? null,
            avatar_version: prof.avatar_version ?? null,
            avatar_media_id: prof.avatar_media_id ?? null,
            avatar_key_id: prof.avatar_key_id ?? null,
            avatar_format: prof.avatar_format ?? null,
            avatar_media: prof.avatar_media ?? null,
          } as Chat]))}
          onSelectChat={(chat) => {
            mediaReturnPanelRef.current = null;
            setRightPanel(null);
            if (chat.type === "channel" && chat.channel) {
              setSelectedChat(null);
              setSelectedChannel(chat.channel);
            } else {
              setSelectedChannel(null);
              setSelectedChat(chat);
            }
          }}
          onOpenSettings={() => setIsSettingsOpen(true)}
          onCreateGroup={() => setIsGroupCreateOpen(true)}
          onCreateChannel={() => setIsChannelCreateOpen(true)}
        />
        <GroupCreateModal
          open={isGroupCreateOpen}
          chats={chats}
          onClose={() => setIsGroupCreateOpen(false)}
          // Успех: модалка уже закрыта изнутри; перечитываем список, чтобы
          // группа появилась сразу, и открываем её, когда данные приедут.
          onCreated={(groupId) => {
            pendingGroupOpenRef.current = groupId;
            if (user?.id) void fetchChats(user.id);
          }}
        />
        <ChannelCreateModal
          open={isChannelCreateOpen}
          onClose={() => setIsChannelCreateOpen(false)}
          onCreated={(channel) => {
            // Сразу добавляем канал в список (владелец не обязан быть
            // подписчиком), затем открываем его. Сеть обновит запись позже.
            upsertChannel({
              ...channel,
              last_read_seq: channel.last_post_seq,
              muted: false,
              subscribed_at: channel.created_at,
              unread: 0,
            });
            setSelectedChat(null);
            mediaReturnPanelRef.current = null;
            setRightPanel(null);
            setSelectedChannel(channel as unknown as Channel);
            void refreshChannels();
          }}
        />
      </motion.div>

      {/* --- 3. Main Communication Area --- */}
      <motion.div
        style={{ x: dragX }}
        inert={!isMobile && layout.main === "hidden" ? true : undefined}
        aria-hidden={!isMobile && layout.main === "hidden" ? true : undefined}
        className={cn(
          "min-w-0 min-h-0",
          // На мобиле с открытым чатом ChatArea — фуллскрин-оверлей над
          // сайдбаром: во время edge-жеста он уезжает вправо, открывая список.
          // Вкладка «Лента» на мобиле тоже открывается поверх списка.
          isMobile
            ? (selectedChat || selectedChannel || activeTab === "feed")
              ? "absolute inset-0 z-20 flex"
              : "flex-1 flex relative"
            : layout.main === "hidden"
              ? "hidden"
              : "flex-1 flex relative"
        )}
      >
        {selectedChannel ? (
          <>
            <div
              inert={!isMobile && !layout.chatVisible ? true : undefined}
              aria-hidden={!isMobile && !layout.chatVisible ? true : undefined}
              className={cn(
                "flex min-h-0 min-w-0 flex-1 flex-col",
                !isMobile && !layout.chatVisible && "hidden",
              )}
            >
              <ChannelView
                user={user}
                channel={selectedChannel}
                chats={chats}
                isMobile={isMobile}
                showBack={isMobile || layout.mode === "single-chat"}
                onOpenProfile={() => {
                  handleOpenRightPanel({ kind: "channel", channelId: selectedChannel.id });
                }}
                connectionStatus={connectionStatus}
                isSubscribed={channelSubscribedIds.has(selectedChannel.id)}
                isMuted={selectedChannelMuted}
                hint={channelHint}
                reconnectNonce={channelReconnectNonce}
                onBack={() => {
                  setSelectedChannel(null);
                  mediaReturnPanelRef.current = null;
                  setRightPanel(null);
                  if (isMobile) setSearchOpen(false);
                }}
                onSubscribe={subscribeChannel}
                onUnsubscribe={unsubscribeChannel}
                onToggleMute={setChannelMuted}
                onRead={noteChannelRead}
                onForward={async (post, targetChatId) => {
                  const targetChat = chats.find((c) => c.id === targetChatId);
                  if (!targetChat || !user) throw new Error("Чат недоступен");
                  await forwardChannelPostToChat({
                    post,
                    channel: selectedChannel,
                    targetChat,
                    user,
                    encryptMessage,
                  });
                }}
              />
            </div>
            <AnimatePresence mode="wait">
              {rightPanel?.kind === "channel" &&
                rightPanel.channelId === selectedChannel.id &&
                layout.panel !== "none" && (
                  <RightPanelShell
                    key="channel-profile-panel"
                    panelKey="channel-profile-panel"
                    mode={layout.panel}
                    onClose={handleCloseRightPanel}
                    panelClass={layout.panelClass}
                    fullscreen={isMobile || layout.mode === "single-profile"}
                    widthCss={layout.profileWidthCss}
                  >
                    <ChannelProfilePanel
                      channel={selectedChannel}
                      viewerId={user?.id ?? null}
                      isSubscribed={channelSubscribedIds.has(selectedChannel.id)}
                      isMuted={selectedChannelMuted}
                      onClose={handleCloseRightPanel}
                      onSubscribe={subscribeChannel}
                      onUnsubscribe={unsubscribeChannel}
                      onToggleMute={setChannelMuted}
                      onChannelUpdated={(next) => {
                        setSelectedChannel(next);
                        applyChannel(next);
                      }}
                      onChannelDeleted={() => {
                        const deletedId = selectedChannel.id;
                        mediaReturnPanelRef.current = null;
                        setSelectedChannel(null);
                        setRightPanel(null);
                        removeChannel(deletedId);
                        void refreshChannels();
                      }}
                    />
                  </RightPanelShell>
                )}
            </AnimatePresence>
          </>
        ) : activeTab === "feed" && !selectedChat ? (
          <FeedScreen
            user={user}
            isMobile={isMobile}
            showBack={!isMobile && layout.mode === "single-chat"}
            onBack={() => setActiveTab("chats")}
            onOpenChannel={(channel) => {
              setSelectedChat(null);
              mediaReturnPanelRef.current = null;
              setRightPanel(null);
              setSelectedChannel(channel);
            }}
            onOpenSettings={() => setIsSettingsOpen(true)}
          />
        ) : (
        <ChatArea
          user={user}
          selectedChat={selectedChat}
          isMobile={isMobile}
          activeMode={activeMode}
          activeTab={activeTab}
          rightPanel={rightPanel}
          layout={layout}
          onOpenRightPanel={handleOpenRightPanel}
          onCloseRightPanel={handleCloseRightPanel}
          onlineUsers={onlineUsers}
          chats={chats}
          onBack={() => {
            setSelectedChat(null);
            mediaReturnPanelRef.current = null;
            setRightPanel(null);
            if (isMobile) setSearchOpen(false);
          }}
          onCall={(withVideo) => startOutgoingCall(withVideo)}
          onMentionClick={handleMentionClick}
          onOpenForwardSource={handleOpenForwardSource}
          onForwardMessage={handleForwardMessage}
          messages={messages}
          setMessages={setMessages}
          historyLoading={historyLoading}
          replyingTo={replyingTo}
          setReplyingTo={setReplyingToSafe}
          editingMessage={editingMessage}
          setEditingMessage={setEditingMessageSafe}
          newMessage={newMessage}
          setNewMessage={setNewMessage}
          fetchMessages={fetchMessages}
          hasMoreHistory={hasMoreHistory}
          loadOlderMessages={loadOlderMessages}
          loadMessageWindow={loadMessageWindow}
          handleSendMessage={handleSendMessage}
          handleSendVoice={handleSendVoice}
          enqueuePending={enqueuePending}
          onCancelPending={cancelPending}
          onOpenChat={(id) => {
            const chat = chats.find((c) => c.id === id);
            if (chat) setSelectedChat(chat);
          }}
          onChatUpdated={(chatId, patch) => {
            if (!chatId || !patch) return;
            const prevChats = chatsRef.current;
            const prevChat =
              prevChats.find((c) => c.id === chatId) ??
              (selectedChatRef.current?.id === chatId
                ? selectedChatRef.current
                : null);
            if (!prevChat) return;
            const nextChat = mergeChatPatch(prevChat, patch);
            const avatarChanged =
              avatarVersionOf(prevChat) !== avatarVersionOf(nextChat) ||
              !sameAvatarFields(prevChat, nextChat);
            if (avatarChanged) {
              const nextVer = avatarVersionOf(nextChat);
              void invalidateAvatarMediaCache(
                nextChat.type === "group" ? "group" : "profile",
                chatId,
                nextVer > 0 ? nextVer : undefined,
              );
            }
            const inList = prevChats.some((c) => c.id === chatId);
            const nextChats = inList
              ? prevChats.map((c) => (c.id === chatId ? nextChat : c))
              : prevChats;
            if (inList) {
              chatsRef.current = nextChats;
              setChats(nextChats);
              if (userRef.current?.id) {
                void persistChatsSnapshot(userRef.current.id, nextChats).catch(
                  (e) => console.warn("[CHAT-CACHE] persist chat update failed:", e),
                );
              }
            }
            setSelectedChat((prev) =>
              prev && prev.id === chatId ? mergeChatPatch(prev, patch) : prev,
            );
          }}
          onChatRemoved={(chatId) => {
            messageMemoryCache.delete(chatId);
            setChats((prev) => prev.filter((c) => c.id !== chatId));
            setSelectedChat((prev) => (prev?.id === chatId ? null : prev));
            mediaReturnPanelRef.current = null;
            setRightPanel(null);
          }}
        />
        )}
      </motion.div>

      {/* --- Settings Modal --- */}
      {/* Отдельный слой поверх чата (z-[200]), БЕЗ dragX-трансформа:
          transform у предка ломает nested `position: fixed` (становится
          relative к трансформированному предку) — из-за этого модалка
          жила «на одном слое с чатом» и чат просвечивал как часть настроек. */}
      <div
        className={cn("fixed inset-0 z-[200]", !isSettingsOpen && "pointer-events-none")}
      >
      <AnimatePresence mode="wait">
        {isSettingsOpen && (
          <motion.div
            key="settings"
            initial={isMobile ? { x: "100%", opacity: 0 } : { opacity: 0, scale: 0.98 }}
            animate={{ x: 0, opacity: 1, scale: 1 }}
            exit={isMobile ? { x: "100%", opacity: 0 } : { opacity: 0, scale: 0.98 }}
            transition={{ type: "spring", damping: 30, stiffness: 300, mass: 0.8 }}
            className={cn(
              "absolute inset-0",
              !isMobile && "flex items-center justify-center p-4",
              isMobile && "safe-top safe-bottom"
            )}
          >
            <SettingsModal
              user={user}
              onClose={() => setIsSettingsOpen(false)}
              isQuarantined={isQuarantined}
              quarantineTime={quarantineTime}
              onUpdateUser={applyOwnUserUpdate}
            />
          </motion.div>
        )}
      </AnimatePresence>
      </div>

      {/* --- Mobile Hotbar --- */}
      {isMobile && !selectedChat && !selectedChannel && (
        <MobileTabBar
          activeTab={activeTab}
          setActiveTab={setActiveTab}
          onOpenSettings={() => setIsSettingsOpen(true)}
        />
      )}
      <style jsx global>{`
        .noise-overlay::before {
          content: "";
          position: fixed;
          top: 0;
          left: 0;
          width: 100%;
          height: 100%;
          /* Inline SVG noise — без внешнего /noise.png (его нет в public/, был 404) */
          background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='120' height='120'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.9' numOctaves='2'/%3E%3C/filter%3E%3Crect width='120' height='120' filter='url(%23n)' opacity='1'/%3E%3C/svg%3E");
          opacity: 0.015;
          pointer-events: none;
          z-index: 100;
        }
        html, body {
          overflow: hidden;
          height: 100%;
          overscroll-behavior: none;
        }
        /* Hide scrollbars globally */
        *::-webkit-scrollbar {
          display: none;
        }
        * {
          -ms-overflow-style: none;
          scrollbar-width: none;
        }
        html {
          touch-action: pan-y;
          -webkit-touch-callout: none;
          -webkit-user-select: none;
        }
        /* Safe-area handled via CSS variables (.safe-top, .safe-bottom, etc.) */
        @keyframes scanline {
          0% { transform: translateY(-100%); }
          100% { transform: translateY(100%); }
        }
        .scanline::after {
          content: "";
          position: absolute;
          inset: 0;
          background: linear-gradient(to bottom, transparent, rgba(88, 101, 242, 0.05), transparent);
          height: 10px;
          animation: scanline 8s linear infinite;
        }
        /* Overscroll containment utility */
        .overscroll-contain {
          overscroll-behavior: contain;
        }
      `}</style>

      {/* --- Call Overlay (fullscreen call UI + FCM wake) --- */}
      <CallOverlay
        currentUserId={user?.id ?? ""}
        outgoingCall={outgoingCall}
        onOutgoingConsumed={() => setOutgoingCall(null)}
        onCallLog={handleCallLog}
        selectedChatId={selectedChat?.id ?? null}
        selectedChatPeerName={selectedChat?.display_name || selectedChat?.username || null}
        selectedChatPeerAvatar={selectedChat?.avatar_url || null}
        selectedChatPeerAvatarPath={selectedChat?.avatar_storage_path ?? null}
        selectedChatPeerAvatarNonce={selectedChat?.avatar_nonce ?? null}
        selectedChatPeerAvatarMime={selectedChat?.avatar_mime ?? null}
        selectedChatPeerAvatarMedia={selectedChat?.avatar_media ?? null}
        currentUserName={user?.display_name || user?.username || null}
        currentUserAvatar={user?.avatar_url || null}
        currentUserAvatarPath={user?.avatar_storage_path ?? null}
        currentUserAvatarNonce={user?.avatar_nonce ?? null}
        currentUserAvatarMime={user?.avatar_mime ?? null}
        currentUserAvatarMedia={user?.avatar_media ?? null}
      />
    </div>
  );
}

export default function EchoApp() {
  return (
    <AudioPlayerProvider>
      <EchoAppContent />
    </AudioPlayerProvider>
  );
}