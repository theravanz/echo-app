"use client";

import { useState, useEffect, useRef, useCallback, useMemo, Suspense } from "react";
import { toast } from "sonner";
import { motion, AnimatePresence } from "framer-motion";
import { useRouter, useSearchParams } from "next/navigation";
import { cn } from "@/lib/utils";
import { useIsMobile } from "@/hooks/use-mobile";
import { supabase, ensureSupabaseSessionFresh } from "@/lib/supabase";
import { useTranslation } from "@/hooks/use-translation";
import { useNotifications } from "@/hooks/echo/use-notifications";
import { useNotificationSettings } from "@/hooks/echo/use-notification-settings";
import { useFcm } from "@/hooks/echo/use-fcm";
import { getFcmToken } from "@/lib/fcm";
import { useChatList } from "@/hooks/echo/use-chat-list";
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
import { fetchProfileByUsername, primeProfileCache, rememberProfile } from "@/hooks/echo/profile-cache";
import { primeMediaCache } from "@/hooks/echo/use-secure-media";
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

// --- Main Application Content ---

function EchoAppContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const isMobile = useIsMobile();
  const mobileViewport = useMobileViewport(isMobile);
  const { language } = useTranslation();

  // App State
  const [activeTab, setActiveTab] = useState<AppTab>('chats');
  const [activeMode, setActiveMode] = useState<NetworkMode>('direct');
  const [user, setUser] = useState<UserProfile | null>(null);
  const [accounts, setAccounts] = useState<any[]>([]);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  // New Group UI (первый шаг — меню создания, логики групп пока нет).
  const [isGroupCreateOpen, setIsGroupCreateOpen] = useState(false);
  const [isChannelCreateOpen, setIsChannelCreateOpen] = useState(false);
  const [outgoingCall, setOutgoingCall] = useState<OutgoingCallRequest | null>(null);
  const [isQuarantined, setIsQuarantined] = useState(false);
  const [quarantineTime, setQuarantineTime] = useState("");
  const [currentHwid, setCurrentHwid] = useState("");
  const userRef = useRef<UserProfile | null>(null);
  const originalChatRef = useRef<Chat | null>(null);

  const [isRightPanelOpen, setIsRightPanelOpen] = useState(false); 

  // Network queue + connection status идут ДО useChatList: список чатов
  // опирается на статус связи (офлайн → рендер из кэша без сетевых таймаутов).
  const { pendingQueue, ready: queueReady, addToQueue, removeFromQueue, processPendingQueue } = useNetworkQueue(user?.id ?? null);
  const reconnectRef = useRef<() => void>(() => {});
  const { connectionStatus, setConnectionStatus } = useConnection(() => reconnectRef.current());

  const { chats, setChats, chatsFetchError, fetchChats, selectedChat, setSelectedChat, selectedChatRef, drafts, saveDraft, onlineUsers } = useChatList(user, connectionStatus);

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

  // Возврат сети: досылаем offline-очередь и синхронизируем список с сервером
  // (кэш при этом уже отрендерен — список не «ждёт» сеть).
  useEffect(() => {
    reconnectRef.current = () => {
      void flushQueueRef.current();
      if (userRef.current?.id) fetchChats(userRef.current.id);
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
      setIsRightPanelOpen(true);
    } catch (err) {
      console.error("Failed to open profile from mention:", err);
    }
  }, [selectedChat, setSelectedChat]);

  const { messages, setMessages, replyingTo, setReplyingTo, editingMessage, setEditingMessage, newMessage, setNewMessage, fetchMessages, loadMessageWindow, handleSendMessage, handleSendVoice, historyLoading } = useMessages(chats, connectionStatus, pendingQueue, selectedChat?.id ?? null);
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
      close: () => setIsRightPanelOpen(false),
    });
  }, [isRightPanelOpen]);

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
              setIsRightPanelOpen(false);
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
            setIsRightPanelOpen(false);
            setSelectedChannel(channel);
            return;
          } catch (e) {
            console.warn("[Forward] channel lookup failed:", e);
          }
        }
      }

      await openChatByUsername(username);
    },
    [openChatByUsername, setSelectedChat, setSelectedChannel, setIsRightPanelOpen],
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
        peerAccent: selectedChat.avatar_color || null,
        withVideo,
      });

      // FCM-пуш "входящий звонок" получателю — фоном, не блокирует звонок.
      // Будит приложение получателя в фоне и показывает экран звонка.
      // Edge-функция сама находит токен получателя в device_tokens (RLS-обход).
      try {
        const roomId = deriveRoomId(user.id, selectedChat.id);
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
// ═══════════════════════════════════════════════════════════════════
// Offline userId — БЕЗ getSession(). При офлайне supabase-js может
// зависнуть в refreshSession (fetch без таймаута) — до кэша тогда не
// дойдём. userId достаём синхронно из локального storage supabase-js
// (ключ `sb-<ref>-auth-token`) и фолбэка echo_accounts.
// ═══════════════════════════════════════════════════════════════════
function getOfflineUserId(): string | null {
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith('sb-') && k.endsWith('-auth-token')) {
        const rec = JSON.parse(localStorage.getItem(k) || '{}');
        if (rec?.user?.id) return rec.user.id as string;
      }
    }
  } catch { /* ignore */ }
  try {
    const accounts = JSON.parse(localStorage.getItem('echo_accounts') || '[]');
    if (Array.isArray(accounts) && accounts[0]?.id) return accounts[0].id as string;
  } catch { /* ignore */ }
  return null;
}



useEffect(() => {
  let isMounted = true;

  const init = async () => {
    try {
      // Кэш профилей и медиа (SQLCipher) — прогреваем параллельно с сессией,
      // чтобы панели/упоминания/аватарки были готовы к первому рендеру.
      void primeProfileCache();
      const mediaPrime = primeMediaCache();

      // 1. Мгновенно читаем localStorage до проверки сессии
      let isOffline = false;
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        setConnectionStatus('disconnected');
        isOffline = true;
      }

      // 2. Загружаем кэш аккаунтов из localStorage (синхронно)
      try {
        const saved = JSON.parse(localStorage.getItem('echo_accounts') || '[]');
        if (isMounted) setAccounts(saved);
      } catch (e) { if (isMounted) setAccounts([]); }

      // 3. Показываем окно Tauri после того, как первый кадр отрисован
      //    и данные из localStorage уже вставлены в стейт
      requestAnimationFrame(async () => {
        try {
          const window = getCurrentWindow();
          await window.show();
        } catch {
          // Не в Tauri-окружении (браузерный dev-режим)
        }
      });

      // 4. Асинхронная инициализация (сессия, профиль, чаты)
      // ОФФЛАЙН (cache-first): userId берём синхронно из локального storage
      // (sb-*-auth-token / echo_accounts) и сразу рендерим список из
      // SQLCipher — сеть не трогаем вообще (статус disconnected + onLine=false),
      // поэтому никаких ожиданий таймаутов.
      if (isOffline) {
        const offlineUserId = getOfflineUserId();
        if (offlineUserId && isMounted) {
          // Прогрев L0-кэша аватарок из SQLCipher до рендера списка чатов:
          // офлайн-аватарки появляются сразу, без сети и мигания заглушкой.
          await mediaPrime;
          if (!isMounted) return;
          const offlineUser: UserProfile = {
            id: offlineUserId,
            user_metadata: {},
          } as unknown as UserProfile;
          setUser(offlineUser);
          userRef.current = offlineUser;
          await fetchChats(offlineUserId);
        } else {
          console.warn('[App] offline init: no local session available');
        }
        return;
      }

      // Таймаут 5с: если getSession() зависнет на autoRefreshToken,
      // не оставляем пользователя на чёрном экране.
      let session: any = null;
      try {
        const result = await Promise.race([
          supabase.auth.getSession(),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('auth timeout')), 5000),
          ),
        ]);
        session = result.data.session;
      } catch (e) {
        console.error('App init: auth check failed/timeout:', e);
        if (isMounted) {
          router.push('/auth');
        }
        return;
      }

      if (!session) {
        router.push('/auth');
        return;
      }

      // Свежесть access-токена: если истёк/истекает — ручной refresh
      // (autoRefreshToken отключён в lib/db.ts, чтобы офлайн retry-цикл
      // gotrue не удалял сессию). Fire-and-forget: init не блокируем.
      ensureSupabaseSessionFresh().catch(e => console.warn('[SupabaseAuth] init refresh rejected:', e));

      // ═══ CACHE-FIRST: сначала БД, потом сеть ═══
      // 0) Дожидаемся прогрева L0-кэша аватарок из SQLCipher до первого
      //    рендера списка/профиля — аватарки появляются синхронно без мигания.
      await mediaPrime;
      if (!isMounted) return;

      // 1) Юзер — из локальной сессии, мгновенно (без сетевого запроса профиля).
      const sessionUser = session.user as UserProfile;
      if (isMounted) {
        setUser(sessionUser);
        userRef.current = sessionUser;
      }

      // 2) Список чатов — из SQLCipher-кэша сразу же. Внутри fetchChats
      //    сначала рендерится кэш, затем идёт сеть за свежаком (и
      //    обновляет unread/new при возврате). Раньше список ждал
      //    сетевые профиль/geo/регистрацию устройства ниже.
      void fetchChats(session.user.id)
        .catch(err => console.warn('[CHAT-CACHE] fetchChats rejected:', err));

      // 3) Далее сеть — уточняем профиль и, если пришло, обновляем юзера.
      //    abort-таймаут: не даём сети повесить инициализацию.
      let userData: UserProfile = sessionUser;
      const profileAbort = new AbortController();
      const profileTimeout = setTimeout(() => profileAbort.abort(), 8000);
      try {
        const { data: profile } = await supabase
          .from('profiles')
          .select('*')
          .eq('id', session.user.id)
          .abortSignal(profileAbort.signal)
          .maybeSingle();
        userData = { ...session.user, user_metadata: { ...session.user.user_metadata, ...(profile || {}) } } as UserProfile;
        // Свой профиль — в общий кэш (аватар/имя доступны офлайн).
        if (profile?.id) rememberProfile(profile as UserProfile);
        if (isMounted) {
          setUser(userData);
          userRef.current = userData;
        }
      } catch (e) {
        console.warn('[App] profile fetch failed, using local session:', e);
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

      // fetchChats уже вызван выше (cache-first) — здесь сеть за свежаком
      // дополнительно дёрнет realtime/reconnect.

    } catch (error) {
      console.error('App init error:', error);
    }
  };

  init();

  return () => {
    isMounted = false;
  };
}, []);

// === Open chat by ?chat=username parameter from initial load ===
const deepLinkChat = searchParams.get('chat');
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
});

// === Fetch messages when switching chats ===
useEffect(() => {
  if (selectedChat) {
    selectedChatRef.current = selectedChat;
  }
}, [selectedChat]);

  return (
    <div
      id="echo-app-root"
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

      {/* --- 1. Folder Nav Rail --- */}
      {!isMobile && (
        <AppNavRail
        activeFolderId="all"
        />
      )}

      {/* --- 2. List Sidebar --- */}
      <motion.div
        style={{ x: sidebarX }}
        className={cn(
          // BACK-NAV edge-swipe: при открытом чате на мобиле сайдбар НЕ
          // размонтируется (hidden) — он постоянно живёт за левым краем
          // (x = -W из use-edge-back) и подъезжает синхронно с жестом.
          // Это убирает «моргание» списка: mount в момент жеста его и давал.
          isMobile && (selectedChat || selectedChannel)
            ? "absolute inset-y-0 left-0 w-full flex z-0"
            : "w-full md:w-auto flex shrink-0 h-full relative z-0"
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
            setSelectedChat(chat);
          }, (prof) => setChats(prev => prev.some(c => c.id === prof.id) ? prev : [...prev, {
            ...prof,
            type: 'direct',
            avatar_storage_path: prof.avatar_storage_path ?? null,
            avatar_nonce: prof.avatar_nonce ?? null,
            avatar_mime: prof.avatar_mime ?? null,
          } as Chat]))}
          onSelectChat={(chat) => {
            if (chat.type === "channel" && chat.channel) {
              setSelectedChat(null);
              setIsRightPanelOpen(false);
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
            setSelectedChannel(channel as unknown as Channel);
            void refreshChannels();
          }}
        />
      </motion.div>

      {/* --- 3. Main Communication Area --- */}
      <motion.div
        style={{ x: dragX }}
        className={cn(
          "min-w-0 min-h-0",
          // На мобиле с открытым чатом ChatArea — фуллскрин-оверлей над
          // сайдбаром: во время edge-жеста он уезжает вправо, открывая список.
          // Вкладка «Лента» на мобиле тоже открывается поверх списка.
          isMobile && (selectedChat || selectedChannel || activeTab === "feed")
            ? "absolute inset-0 z-20 flex"
            : "flex-1 flex relative"
        )}
      >
        {selectedChannel ? (
          <ChannelView
            user={user}
            channel={selectedChannel}
            chats={chats}
            isMobile={isMobile}
            connectionStatus={connectionStatus}
            isSubscribed={channelSubscribedIds.has(selectedChannel.id)}
            isMuted={selectedChannelMuted}
            hint={channelHint}
            reconnectNonce={channelReconnectNonce}
            onBack={() => {
              setSelectedChannel(null);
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
        ) : activeTab === "feed" && !selectedChat ? (
          <FeedScreen
            user={user}
            isMobile={isMobile}
            onOpenChannel={(channel) => {
              setSelectedChat(null);
              setIsRightPanelOpen(false);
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
          isRightPanelOpen={isRightPanelOpen}
          setIsRightPanelOpen={setIsRightPanelOpen}
          onlineUsers={onlineUsers}
          chats={chats}
          onBack={() => {
            setSelectedChat(null);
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
            setChats((prev) => prev.map((c) => (c.id === chatId ? { ...c, ...patch } : c)));
            setSelectedChat((prev) => (prev && prev.id === chatId ? { ...prev, ...patch } : prev));
          }}
          onChatRemoved={(chatId) => {
            messageMemoryCache.delete(chatId);
            setChats((prev) => prev.filter((c) => c.id !== chatId));
            setSelectedChat((prev) => (prev?.id === chatId ? null : prev));
            setIsRightPanelOpen(false);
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
              accounts={accounts}
              onClose={() => setIsSettingsOpen(false)}
              isQuarantined={isQuarantined}
              quarantineTime={quarantineTime}
              onUpdateUser={(patch) => setUser(prev => prev ? { ...prev, ...patch } : prev)}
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
        currentUserName={user?.display_name || user?.username || null}
        currentUserAvatar={user?.avatar_url || null}
        currentUserAvatarPath={user?.avatar_storage_path ?? null}
        currentUserAvatarNonce={user?.avatar_nonce ?? null}
        currentUserAvatarMime={user?.avatar_mime ?? null}
      />
    </div>
  );
}

export default function EchoApp() {
  return (
    <Suspense fallback={
      <div className="h-dvh bg-background flex items-center justify-center noise-overlay">
        <div className="w-12 h-12 border-4 border-primary/20 border-t-primary rounded-full animate-spin" />
      </div>
    }>
      <AudioPlayerProvider>
        <EchoAppContent />
      </AudioPlayerProvider>
    </Suspense>
  );
}