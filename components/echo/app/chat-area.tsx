"use client";

import { useState, useRef, useEffect, useLayoutEffect, useCallback, useMemo } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { cn, formatRelativeTime } from "@/lib/utils";
import { supabase } from "@/lib/supabase";
import { toast } from "sonner";
import { useContactAccentColor } from "@/hooks/echo/use-contact-accent";
import { useContactStatus } from "@/hooks/echo/use-contact-status";
import { useProfileDetails } from "@/hooks/echo/use-profile-details";
import { useGroupSenders } from "@/hooks/echo/use-group-senders";
import { useGroupMembers } from "@/hooks/echo/use-group-members";
import { ChatWallpaper, type WallpaperPreset } from "@/components/echo/app/chat-wallpaper";
import { ChatBackgroundPicker } from "@/components/echo/app/chat-background-picker";
import { ProfileViewPanel } from "@/components/echo/app/profile-view-panel";
import { GroupProfilePanel } from "@/components/echo/app/group-profile";
import { MessageBubble, type UploadUiState } from "@/components/echo/app/message-bubble";
import {
  encryptAndUploadFile,
  isPermanentMediaError,
  makeFileMeta,
  parseFileMeta,
  openFileMessage,
  keyUserFor,
  MAX_FILE_BYTES,
  type FileUploadHandle,
} from "@/lib/files";
import { encryptAndUploadGroupFile } from "@/lib/group-upload";
import { MessageContextMenu, type ContextMenuTarget } from "@/components/echo/app/message-context-menu";
import { ChatInput } from "@/components/echo/app/chat-input";
import { ChatHeader } from "@/components/echo/app/chat-header";
import { MediaPicker } from "@/components/echo/app/media-picker";
import {
  TbX as X,
  TbFingerprint as Fingerprint,
  TbLock as Lock,
  TbLoader2 as Loader,
} from "react-icons/tb";
import type { UserProfile, Chat, Message, NetworkMode, AppTab, PendingMessage } from "@/hooks/echo/types";
import { groupSenderColor } from "@/hooks/echo/types";
import { deleteMessageMedia } from "@/lib/files";
import { TbFileUpload } from "react-icons/tb";
import { useFileDragDrop } from "@/hooks/echo/use-file-dragdrop";
import { registerNavLayer } from "@/lib/back-nav";
import { generateTempId } from "@/hooks/echo/use-network-queue";
import { putOutboxBlob } from "@/lib/outbox-media";
import { insertByCreatedAt } from "@/hooks/echo/use-messages";
import { makeDeletedReplyTarget } from "@/hooks/echo/reply-targets";
import { messageMemoryCache } from "@/lib/message-memory-cache";

// ─── История сообщений: окно рендера ───
// Открываем чат с последними 30 сообщениями. Остальное подгружается
// чанками при скролле вверх (IntersectionObserver на верхний якорь),
// поэтому первый кадр не зависит от размера истории.
const INITIAL_VISIBLE_MESSAGES = 30;
const HISTORY_CHUNK = 30;
/** Насколько близко к низу считаем, что пользователь «прилип» к последнему сообщению. */
const BOTTOM_STICK_THRESHOLD = 120;
/** Скелетон показываем только если расшифровка реально затянулась. */
const SKELETON_DELAY_MS = 220;

interface ChatAreaProps {
  user: UserProfile | null;
  selectedChat: Chat | null;
  isMobile: boolean;
  activeMode: NetworkMode;
  activeTab: AppTab;
  onlineUsers: Set<string>;
  chats: Chat[];
  onBack: () => void;
  onCall: (withVideo: boolean) => void;
  onMentionClick: (username: string) => void;

  messages: Message[];
  setMessages: React.Dispatch<React.SetStateAction<Message[]>>;
  /** true, пока для активного чата нет готового списка (память/диск/сеть). */
  historyLoading: boolean;
  replyingTo: Message | null;
  setReplyingTo: (msg: any) => void;
  editingMessage: Message | null;
  setEditingMessage: (msg: any) => void;
  newMessage: string;
  setNewMessage: React.Dispatch<React.SetStateAction<string>>;
  fetchMessages: (chatId: string, userId: string) => void;
  handleSendMessage: (
    chat: Chat,
    user: UserProfile,
    content: string,
    type?: "text" | "sticker" | "gif",
    customContent?: string,
    onAddToQueue?: (msg: PendingMessage) => void,
  ) => void;
  handleSendVoice: (chat: Chat, user: UserProfile, blob: Blob, durationSec: number, onAddToQueue?: (msg: PendingMessage) => void) => void;
  /** Оптимистичная очередь: persist + немедленная попытка отправки. */
  enqueuePending: (msg: PendingMessage) => void;
  /** Отмена отправки pending-сообщения (только temp-id). */
  onCancelPending?: (msg: Message) => void;
  isRightPanelOpen: boolean;
  setIsRightPanelOpen: (open: boolean) => void;
  onOpenChat?: (chatId: string) => void;
  /** Обновить чат в списке/выбранном (например, имя или аватар группы). */
  onChatUpdated?: (chatId: string, patch: Partial<Chat>) => void;
  /** Чат больше недоступен (вышел из группы / группа удалена). */
  onChatRemoved?: (chatId: string) => void;
}

export function ChatArea({
  user, selectedChat, isMobile, activeMode, activeTab, onlineUsers, chats, onBack, onCall, onMentionClick,
  messages, setMessages, historyLoading, replyingTo, setReplyingTo, editingMessage, setEditingMessage, newMessage, setNewMessage, fetchMessages, handleSendMessage, handleSendVoice, isRightPanelOpen, setIsRightPanelOpen, onOpenChat,
  onChatUpdated, onChatRemoved,
  enqueuePending, onCancelPending,
}: ChatAreaProps) {
  const [bgPickerOpen, setBgPickerOpen] = useState(false);
  const [isMediaPickerOpen, setIsMediaPickerOpen] = useState(false);
  const [contextMenu, setContextMenu] = useState<ContextMenuTarget | null>(null);

  const scrollRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [highlightedMessageId, setHighlightedMessageId] = useState<string | null>(null);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // ─── Окно истории: последние N сообщений + ленивая подгрузка старых ───
  const [visibleCount, setVisibleCount] = useState(INITIAL_VISIBLE_MESSAGES);
  // Anti-flicker: НЕ показываем фейковые пузыри сразу. Если расшифровка
  // из памяти/диска быстрая, пользователь вообще не увидит скелетон.
  const [showSkeleton, setShowSkeleton] = useState(false);
  /** Crossfade готовой пачки: только после реальной загрузки, не для RAM-хита. */
  const [revealHistory, setRevealHistory] = useState(false);
  const historyWasReadyRef = useRef(false);
  const topAnchorRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);
  /** scrollHeight - scrollTop до вставки старых сообщений (для якоря). */
  const pendingPrependRef = useRef<number | null>(null);
  const loadingOlderRef = useRef(false);
  /** Кэш стабильных объектов аватарок отправителей (memo-дружелюбность). */
  const groupSenderAvatarCacheRef = useRef(new Map<string, any>());

  // Готовый снимок из RAM = рендерим сразу, без задержек и скелетона.
  const hasMemorySnapshot = Boolean(
    selectedChat && messageMemoryCache.has(selectedChat.id),
  );
  const historyReady = Boolean(selectedChat) && !historyLoading;

  const visibleMessages = useMemo(
    () =>
      messages.length > visibleCount
        ? messages.slice(messages.length - visibleCount)
        : messages,
    [messages, visibleCount],
  );
  const hasOlderMessages = visibleMessages.length < messages.length;

  const handleChatScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    stickToBottomRef.current =
      el.scrollHeight - el.scrollTop - el.clientHeight < BOTTOM_STICK_THRESHOLD;
  }, []);

  /** Переход к исходному сообщению по клику на плашку reply. */
  const jumpToMessage = useCallback((messageId: string) => {
    const container = scrollRef.current;
    if (!container || !messageId) return;

    const target = Array.from(
      container.querySelectorAll<HTMLElement>("[data-message-id]"),
    ).find((el) => el.dataset.messageId === messageId);

    if (!target) {
      toast.info("Сообщение не найдено в загруженной истории");
      return;
    }

    target.scrollIntoView({ behavior: "smooth", block: "center" });
    setHighlightedMessageId(messageId);

    if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = setTimeout(() => {
      setHighlightedMessageId((current) => (current === messageId ? null : current));
    }, 1800);
  }, []);

  useEffect(() => () => {
    if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
  }, []);

  const accentColor = useContactAccentColor(selectedChat?.avatar_url || null, selectedChat?.avatar_color || null);
  const isGroupChat = selectedChat?.type === 'group';
  // Групповые отправители (ник+ава слева) и участники с ролями.
  // useGroupSenders — батч profiles по sender_id сообщений этого чата.
  // useGroupMembers — состав + myRole для будущего профиля группы.
  const { senders: groupSenders, displayName: groupSenderName } = useGroupSenders(
    selectedChat?.id ?? null,
    !!isGroupChat,
    visibleMessages,
    user?.id,
  );
  const groupMembersState = useGroupMembers(
    isGroupChat ? selectedChat?.id ?? null : null,
    !!isGroupChat,
    user?.id,
  );
  const groupKeyB64 = isGroupChat ? (selectedChat?.msg_key_0 ?? null) : null;

  // Профиль, открытый ПО КЛИКУ на аватарку/ник отправителя в чате
  // (любой участник группы, не только собеседник DM). null = дефолт
  // панели: группа → GroupProfilePanel, DM → профиль selectedChat.id.
  const [profileViewUserId, setProfileViewUserId] = useState<string | null>(null);
  // Смена чата — сбрасываем открытый профиль участника (иначе панель
  // показывала бы профиль человека из предыдущего чата).
  useEffect(() => { setProfileViewUserId(null); }, [selectedChat?.id]);

  // ─── Стабильные callbacks для memo(MessageBubble) ───
  // Без useCallback каждая карточка получает новые ссылки на props и
  // ререндерится при вводе текста/скролле/любом обновлении ChatArea.
  const openSenderProfile = useCallback((senderId: string) => {
    setProfileViewUserId(senderId);
    setIsRightPanelOpen(true);
  }, [setIsRightPanelOpen]);

  const handleMessageEdit = useCallback((m: any) => {
    setReplyingTo(null);
    setEditingMessage(m);
    setNewMessage(m.content);
    textareaRef.current?.focus();
  }, [setReplyingTo, setEditingMessage, setNewMessage]);

  const openMessageContextMenu = useCallback((
    e: React.MouseEvent,
    msg: any,
    isMine: boolean,
    rect: DOMRect,
  ) => {
    e.preventDefault();
    setContextMenu({ message: msg, isMine, anchorRect: rect });
  }, []);

  // Стабильные callbacks шапки: ChatHeader — memo, иначе он ререндерится
  // на каждый ввод текста в поле сообщения.
  const openChatProfile = useCallback(() => {
    setProfileViewUserId(null);
    setIsRightPanelOpen(true);
  }, [setIsRightPanelOpen]);

  const openBgPicker = useCallback(() => setBgPickerOpen(true), []);

  const clearChat = useCallback(async () => {
    if (!selectedChat || !user) return;
    // Группа: удаляем только СВОИ сообщения (RLS и так не даст чужие) —
    // фильтр receiver_id = groupId + sender_id = me.
    // DM — прежний двунаправленный фильтр.
    const q = selectedChat.type === 'group'
      ? supabase.from("messages").delete()
        .eq("receiver_id", selectedChat.id).eq("sender_id", user.id)
      : supabase.from("messages").delete().or(
        `and(sender_id.eq.${user.id},receiver_id.eq.${selectedChat.id}),and(sender_id.eq.${selectedChat.id},receiver_id.eq.${user.id})`
      );
    await q;
    setMessages([]);
    toast.success(selectedChat.type === 'group' ? "Ваши сообщения удалены" : "Чат очищен");
  }, [selectedChat, user, setMessages]);

  /** Аватар отправителя: один стабильный объект на sender_id, а не новый
   *  литерал в каждом рендере (иначе memo у пузырей бесполезен).
   *  Объект переиспользуется, пока не изменились поля профиля. */
  const groupSenderAvatars = useMemo(() => {
    const cache = groupSenderAvatarCacheRef.current;
    const map = new Map<string, any>();
    if (!isGroupChat) return map;
    groupSenders.forEach((p, id) => {
      const prev = cache.get(id);
      if (
        prev &&
        prev.src === p.avatar_url &&
        prev.path === p.avatar_storage_path &&
        prev.nonce === p.avatar_nonce &&
        prev.mime === p.avatar_mime &&
        prev.color === p.avatar_color &&
        prev.fallback === (p.display_name || p.username || "?").slice(0, 1).toUpperCase()
      ) {
        map.set(id, prev);
        return;
      }
      const next = {
        src: p.avatar_url,
        path: p.avatar_storage_path,
        nonce: p.avatar_nonce,
        mime: p.avatar_mime,
        color: p.avatar_color,
        fallback: (p.display_name || p.username || "?").slice(0, 1).toUpperCase(),
      };
      cache.set(id, next);
      map.set(id, next);
    });
    return map;
  }, [groupSenders, isGroupChat]);

  // Профиль справа: у групп — БУДУЩИЙ GroupProfilePanel (см. ниже),
  // у DM — прежний ProfileViewPanel по userId собеседника.
  const { profile: viewedProfile } = useProfileDetails(
    isRightPanelOpen
      ? (profileViewUserId ?? (!isGroupChat ? selectedChat?.id ?? null : null))
      : null,
  );
  // «Сохранить контакт» в профиле: у участника группы — его id, у DM —
  // id собеседника. Взаимность для групп проверяет сервер.
  const contactTargetId = isRightPanelOpen
    ? (profileViewUserId ?? (!isGroupChat ? selectedChat?.id ?? null : null))
    : null;
  const {
    isContact,
    saving: contactSaving,
    toggleContact,
  } = useContactStatus(contactTargetId);

  const [chatWallpaper, setChatWallpaper] = useState<{ preset: WallpaperPreset; photoUrl: string | null }>({
    preset: (selectedChat as any)?.wallpaper_preset || 'solid',
    photoUrl: (selectedChat as any)?.wallpaper_photo_url || null,
  });

  const setReplyingToSafe = useCallback((msg: any) => {
    if (msg) setEditingMessage(null);
    setReplyingTo(msg);
  }, [setEditingMessage, setReplyingTo]);
  const setEditingMessageSafe = useCallback((msg: any) => {
    if (msg) setReplyingTo(null);
    setEditingMessage(msg);
  }, [setEditingMessage, setReplyingTo]);

  // ─── BACK-NAV: внутренние слои ChatArea в едином back-стеке ───
  // Приоритеты: contextMenu (100) → bgPicker (90) → mediaPicker (80).
  // rightPanel/editing/replying/чат регистрируются в app/page.tsx.
  useEffect(() => {
    if (!contextMenu) return;
    return registerNavLayer({
      id: "chat-context-menu",
      priority: 100,
      isOpen: () => true,
      close: () => setContextMenu(null),
    });
  }, [contextMenu]);

  useEffect(() => {
    if (!bgPickerOpen) return;
    return registerNavLayer({
      id: "chat-bg-picker",
      priority: 90,
      isOpen: () => true,
      close: () => setBgPickerOpen(false),
    });
  }, [bgPickerOpen]);

  useEffect(() => {
    if (!isMediaPickerOpen) return;
    return registerNavLayer({
      id: "chat-media-picker",
      priority: 80,
      isOpen: () => true,
      close: () => setIsMediaPickerOpen(false),
    });
  }, [isMediaPickerOpen]);


  const drag = useFileDragDrop({
    enabled: !isMobile && !!user,
    selectedChatId: selectedChat?.id ?? null,
    onSendFiles: (files, chatId) => { for (const f of files) onSendFile(f, chatId); },
    onOpenChat: (id) => onOpenChat?.(id),
  });

  // ─── ФАЙЛЫ: upload-стейты + обработчики ───
  const [uploadStates, setUploadStates] = useState<Map<string, UploadUiState>>(new Map());
  const fileHandlesRef = useRef<Map<string, FileUploadHandle>>(new Map());

  const otherPartyId = (selectedChat as any)?.other_user_id
    ?? (selectedChat as any)?.peer_id
    ?? (selectedChat as any)?.user_id
    ?? (selectedChat as any)?.participant_id
    ?? selectedChat?.id;

    const onSendFile = (file: File, targetChatId?: string) => {
      if (!user) return;
      const receiverId = targetChatId ?? otherPartyId ?? selectedChat?.id;
      if (!receiverId) return;
      if (file.size > MAX_FILE_BYTES) {
        toast.error(`Файл больше 10 МБ (${(file.size / 1048576).toFixed(1)} МБ)`);
        return;
      }

      // Оптимистичный UI только если файл летит в ОТКРЫТЫЙ чат.
      // Дроп на чат из списка → тихо грузим; пузырь появится при открытии
      // чата (pending-сообщение подмешивается из очереди в fetchMessages).
      const inView = receiverId === selectedChat?.id;
      const localId = generateTempId();
      const createdAt = new Date().toISOString();
      const mime = file.type || "application/octet-stream";
      // Ответ на сообщение + файл: связь должна уйти в БД так же, как у
      // текста/голоса. Для дропа в другой чат reply текущего чата не тащим.
      const replyToId = inView ? (replyingTo?.id ?? null) : null;
      const replyTo = replyToId && replyingTo ? {
        id: replyingTo.id,
        sender_id: replyingTo.sender_id,
        type: replyingTo.type,
        content: replyingTo.content,
        call_status: replyingTo.call_status,
        call_duration: replyingTo.call_duration,
      } : null;

      if (inView) {
        // Placeholder-мета: name/size/mime известны → баббл с часиками сразу,
        // path/nonce пустые (шифротекста ещё нет).
        const optimistic: Message = {
          id: localId,
          sender_id: user.id,
          receiver_id: receiverId,
          type: "file",
          content: JSON.stringify({
            path: "", nonce: "",
            mime, name: file.name, size: file.size,
            to: receiverId, kind: "file",
          }),
          created_at: createdAt,
          status: "sending",
          reply_to_id: replyToId,
          reply_to: replyTo,
          _pending: true,
          _pendingContent: "",
        } as Message;
        setMessages(prev => insertByCreatedAt(prev, optimistic));
        if (replyToId) setReplyingTo(null);
      }

      // ГРУППА: файлы шифруем симметрично через msg_key_0 (AES-GCM, Web Crypto) —
      // NaCl box под один публичный ключ здесь не подходит (получателей N).
      // Мета v=3/enc='group', путь "<groupId>/group-<ts>.enc".
      const groupChat = chats.find(c => c.id === receiverId && c.type === 'group');
      const groupKey = groupChat?.msg_key_0 ?? null;
      if (groupChat && !groupKey) {
        toast.error("Нет группового ключа — откройте группу заново");
        return;
      }

      const handle = groupChat && groupKey
        ? encryptAndUploadGroupFile(user.id, receiverId, groupKey, file, {
          onProgress: (loaded, total) => {
            if (inView) setUploadStates(prev => new Map(prev).set(localId, { status: "uploading", loaded, total }));
          },
          onStatus: (s) => {
            if (!inView) return;
            setUploadStates(prev => {
              const n = new Map(prev);
              const cur = n.get(localId) ?? { status: "uploading" as const, loaded: 0, total: 0 };
              n.set(localId, { ...cur, status: s });
              return n;
            });
          },
        })
        : encryptAndUploadFile(user.id, receiverId, file, {
        onProgress: (loaded, total) => {
          if (inView) setUploadStates(prev => new Map(prev).set(localId, { status: "uploading", loaded, total }));
        },
        onStatus: (s) => {
          if (!inView) return;
          setUploadStates(prev => {
            const n = new Map(prev);
            const cur = n.get(localId) ?? { status: "uploading" as const, loaded: 0, total: 0 };
            n.set(localId, { ...cur, status: s });
            return n;
          });
        },
      }, chats.find(c => c.id === receiverId)?.public_key ?? null);
      fileHandlesRef.current.set(localId, handle);

      // Убираем кольцо прогресса: дальше сообщение показывает часики.
      const clearUploadState = () => {
        if (!inView) return;
        setUploadStates(prev => { const n = new Map(prev); n.delete(localId); return n; });
      };

      handle.metaPromise.then(async (meta) => {
        const { data: inserted, error } = await supabase.from("messages").insert({
          sender_id: user.id,
          receiver_id: receiverId,
          type: "file",
          content: JSON.stringify(meta),
          status: "sent",
          reply_to_id: replyToId,
        }).select().single();
        if (error) throw error;

        if (inView) {
          // temp-id → real-id (swap, а не второй пузырь).
          setMessages(prev => prev.map(m => m.id === localId
            ? { ...m, id: inserted.id, status: "sent" as const, _pending: false, content: JSON.stringify(meta) }
            : m));
          clearUploadState();
        }
        fileHandlesRef.current.delete(localId);
      }).catch(async (err) => {
        fileHandlesRef.current.delete(localId);

        // Отмена юзером — просто убираем пузырь.
        if (err?.cancelled) {
          if (inView) setMessages(prev => prev.filter(m => m.id !== localId));
          return;
        }

        // Явный отказ сервера (4xx/validation) — ретраить бессмысленно.
        if (isPermanentMediaError(err)) {
          console.error("[FILE] upload rejected by server (permanent):", err);
          if (inView) setUploadStates(prev => new Map(prev).set(localId, { status: "error", loaded: 0, total: 0 }));
          toast.error("Файл отклонён сервером");
          return;
        }

        // Сеть/офлайн/5xx → сообщение НЕ удаляем: pending + очередь.
        console.warn("[QUEUE] file send failed → pending + очередь:", err);
        clearUploadState();
        try {
          const cp = await handle.cipherPromise; // шифротекст готов локально
          const realMeta = makeFileMeta(
            { remotePath: cp.remotePath, nonce: cp.nonce, mime, name: file.name, size: file.size },
            receiverId,
          );
          if (inView) {
            // Пузырь остаётся с часиками (pending) — статус ошибки не ставим:
            // сообщение уйдёт в очередь и будет дослано при reconnect.
            setMessages(prev => prev.map(m => m.id === localId
              ? { ...m, content: JSON.stringify(realMeta), status: "pending" as const, _pending: true }
              : m));
          }
          const outboxPath = await putOutboxBlob(localId, cp.cipher);
          enqueuePending({
            id: localId,
            sender_id: user.id,
            receiver_id: receiverId,
            type: "file",
            content: JSON.stringify(realMeta),
            status: "pending",
            created_at: createdAt,
            reply_to_id: replyToId,
            reply_to: replyTo,
            _pending: true,
            _pendingContent: "",
            media: {
              kind: "file",
              outboxPath,
              remotePath: cp.remotePath,
              nonce: cp.nonce,
              mime,
              name: file.name,
              size: file.size,
            },
          } as PendingMessage);
        } catch (e2) {
          console.error("[QUEUE] file queueing failed:", e2);
          if (inView) setUploadStates(prev => new Map(prev).set(localId, { status: "error", loaded: 0, total: 0 }));
          toast.error("Не удалось отправить файл");
        }
      });
    };

  const handleFileCancel = useCallback((msg: any) => {
    fileHandlesRef.current.get(msg?.id)?.cancel();
  }, []);

  const handleFileResume = useCallback((msg: any) => {
    fileHandlesRef.current.get(msg?.id)?.resume();
  }, []);

  const handleFileOpen = useCallback(async (msg: any) => {
    if (!user) return;
    const meta = parseFileMeta(msg?.content);
    if (!meta || !meta.path) return; // ещё льётся — открывать нечего
    const keyUserId = keyUserFor(msg, meta.to, user.id);
    // Групповое медиа (v=3/enc=group): ключ — msg_key_0 открытого чата,
    // а не DH второй стороны.
    const gKey = ((meta as any)?.v === 3 || (meta as any)?.enc === 'group')
      ? (selectedChat?.type === 'group' ? selectedChat.msg_key_0 ?? null : null)
      : null;
    try {
      await openFileMessage(meta, keyUserId, gKey);
    } catch (e) {
      console.error("[FILE] open failed:", e);
      toast.error("Не удалось открыть файл");
    }
  }, [user, selectedChat]);

  // ─── Смена чата: сбрасываем окно истории ───
  useLayoutEffect(() => {
    setVisibleCount(INITIAL_VISIBLE_MESSAGES);
    setShowSkeleton(false);
    setRevealHistory(false);
    historyWasReadyRef.current = false;
    stickToBottomRef.current = true;
    loadingOlderRef.current = false;
    pendingPrependRef.current = null;
  }, [selectedChat?.id]);

  // Скелетон — только если чтение/расшифровка реально затянулись.
  // При быстром открытии (память/диск) таймер отменяется раньше, и
  // пользователь не видит подмены блобов на реальные сообщения.
  useEffect(() => {
    if (!selectedChat || historyReady || hasMemorySnapshot) {
      setShowSkeleton(false);
      return;
    }
    const timer = setTimeout(() => setShowSkeleton(true), SKELETON_DELAY_MS);
    return () => clearTimeout(timer);
  }, [selectedChat?.id, historyReady, hasMemorySnapshot]);

  // Crossfade (140–180мс) только когда список реально ждали.
  // RAM-хит и повторное переключение показываются мгновенно.
  // useLayoutEffect: класс навешивается в том же коммите, что и сообщения,
  // поэтому промежуточный «видимый без анимации» кадр не успевает вспыхнуть.
  useLayoutEffect(() => {
    if (!selectedChat) {
      setRevealHistory(false);
      historyWasReadyRef.current = false;
      return;
    }
    if (!historyReady) {
      setRevealHistory(false);
      historyWasReadyRef.current = false;
      return;
    }
    if (!historyWasReadyRef.current && !hasMemorySnapshot) {
      setRevealHistory(true);
    }
    historyWasReadyRef.current = true;
  }, [selectedChat?.id, historyReady, hasMemorySnapshot]);

  // ─── Автоскролл к низу + сохранение позиции при вставке старых ───
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || !selectedChat) return;

    // Старые сообщения вставлены сверху: держим тот же визуальный якорь,
    // компенсируя прирост scrollHeight (лента не прыгает).
    if (pendingPrependRef.current != null) {
      const distanceFromBottom = pendingPrependRef.current;
      pendingPrependRef.current = null;
      loadingOlderRef.current = false;
      el.scrollTop = el.scrollHeight - distanceFromBottom;
      return;
    }

    // Своё только что отправленное (pending) сообщение всегда показываем:
    // даже если пользователь был выше, пузырь с часиками должен быть виден.
    const lastMsg = messages[messages.length - 1] as Message | undefined;
    if (stickToBottomRef.current || Boolean((lastMsg as any)?._pending)) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messages, visibleCount, selectedChat?.id, historyReady]);

  // Медиа/шрифты меняют высоту уже после монтирования: пока пользователь
  // у нижнего края — удерживаем ленту приклеенной к последнему сообщению.
  useEffect(() => {
    const el = scrollRef.current;
    const content = contentRef.current;
    if (!el || !content || !selectedChat || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (pendingPrependRef.current != null) return;
      if (stickToBottomRef.current) el.scrollTop = el.scrollHeight;
    });
    ro.observe(content);
    return () => ro.disconnect();
  }, [selectedChat?.id, historyReady]);

  // ─── Ленивая подгрузка истории при скролле вверх ───
  useEffect(() => {
    if (!selectedChat || !historyReady || !hasOlderMessages) return;
    const anchor = topAnchorRef.current;
    const root = scrollRef.current;
    if (!anchor || !root || typeof IntersectionObserver === "undefined") return;

    const io = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        const el = scrollRef.current;
        if (!el || loadingOlderRef.current) return;
        loadingOlderRef.current = true;
        pendingPrependRef.current = el.scrollHeight - el.scrollTop;
        setVisibleCount((count) =>
          Math.min(messages.length, count + HISTORY_CHUNK),
        );
      },
      { root, rootMargin: "300px 0px 0px 0px", threshold: 0 },
    );
    io.observe(anchor);
    return () => io.disconnect();
    // visibleCount: пересоздаём observer после каждого чанка, чтобы
    // догрузить ещё, если якорь всё ещё в зоне видимости.
  }, [selectedChat?.id, historyReady, hasOlderMessages, messages.length, visibleCount]);

  useEffect(() => {
    if (!selectedChat) return;
    if ((selectedChat as any).wallpaper_preset) {
      setChatWallpaper({
        preset: (selectedChat as any).wallpaper_preset || 'solid',
        photoUrl: (selectedChat as any).wallpaper_photo_url || null,
      });
    } else {
      supabase.from('chats').select('wallpaper_preset, wallpaper_photo_url').eq('id', selectedChat.id).maybeSingle().then(({ data }) => {
        if (data) {
          setChatWallpaper({
            preset: (data as any).wallpaper_preset || 'solid',
            photoUrl: (data as any).wallpaper_photo_url || null,
          });
        }
      });
    }
  }, [selectedChat?.id]);

  // Загрузка сообщений при смене чата.
  // Стартуем на следующем кадре: анимация выезда/появления успевает
  // отрисоваться до парсинга/дешифровки истории и сети.
  useEffect(() => {
    if (!selectedChat || !user) return;
    stickToBottomRef.current = true;
    let cancelled = false;
    const raf = requestAnimationFrame(() => {
      if (!cancelled) fetchMessages(selectedChat.id, user.id);
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
    };
  }, [selectedChat?.id, user?.id]);

  return (
    <>
      <main className={cn(
        // Только compositor-свойства: transform + opacity. Никаких height/
        // top/left/margin и фильтров в transition — переход не дёргает layout.
        "flex-1 flex flex-col relative z-10 transform-gpu will-change-transform transition-[transform,opacity] duration-300 ease-out bg-black/[0.02] min-h-0 min-w-0 overflow-hidden",
        isMobile && !selectedChat && (activeTab === 'chats' || activeTab === 'community' || activeTab === 'feed') ? "translate-x-full absolute inset-y-0 opacity-0 pointer-events-none" : "translate-x-0 opacity-100 relative"
      )}>
        <ChatHeader
          selectedChat={selectedChat}
          isMobile={isMobile}
          activeMode={activeMode}
          user={user}
          isOnline={selectedChat ? onlineUsers.has(selectedChat.id) : false}
          lastSeenLabel={selectedChat?.last_seen ? formatRelativeTime(selectedChat.last_seen) : null}
          onBack={onBack}
          onOpenProfile={openChatProfile}
          onOpenBgPicker={openBgPicker}
          onClearChat={clearChat}
        />

        <div
          key={selectedChat?.id ?? "empty"}
          data-chatarea
          className="flex-1 min-h-0 relative overflow-hidden chat-view-enter"
        >
          <ChatWallpaper preset={chatWallpaper.preset} accentColor={accentColor} photoUrl={chatWallpaper.photoUrl} />
          <div
            className={cn("relative z-[1] h-full px-3 md:px-12 py-3 md:py-8 overflow-y-auto overscroll-contain scrollbar-hide", contextMenu ? "chat-dimmed" : "")}
            ref={scrollRef}
            onScroll={handleChatScroll}
          >
            <div
              ref={contentRef}
              className={cn(
                "max-w-4xl mx-auto space-y-4 md:space-y-12",
                selectedChat && revealHistory && "chat-history-reveal",
              )}
            >
              {!selectedChat && (
                <div className="h-[60dvh] flex flex-col items-center justify-center text-center space-y-8 animate-in fade-in zoom-in duration-1000">
                  <div className="relative group">
                    <div className="absolute inset-0 bg-primary/20 blur-3xl rounded-full animate-pulse group-hover:bg-primary/30 transition-all duration-1000" />
                    <div className="relative w-32 h-32 rounded-[48px] bg-card border border-primary/20 flex items-center justify-center shadow-2xl shadow-primary/10 transform -rotate-6 group-hover:rotate-0 transition-transform duration-700">
                      <Fingerprint className="w-16 h-16 text-primary" />
                    </div>
                  </div>
                  <div className="space-y-4">
                    <h3 className="text-3xl font-display font-bold tracking-tight">Access Secure Vault</h3>
                    <p className="text-muted-foreground text-sm max-w-xs mx-auto leading-relaxed">Select a communication node from the sidebar to establish a decentralized P2P tunnel.</p>
                  </div>
                  <div className="inline-flex items-center gap-3 px-6 py-3 rounded-full bg-white/5 border border-white/5 text-[10px] font-mono uppercase tracking-[0.3em] text-white/40">
                    <Lock className="w-3 h-3" />
                    Encrypted_Storage_Active
                  </div>
                </div>
              )}

              {/* Первый кадр: лёгкий скелетон вместо истории. Список
                  монтируется на следующем кадре (historyReady), когда
                  GPU-анимация появления уже запущена. */}
              {selectedChat && !historyReady && showSkeleton && (
                <div className="py-4 space-y-4 md:space-y-8" aria-hidden="true">
                  {Array.from({ length: 6 }).map((_, i) => (
                    <div
                      key={i}
                      className={cn("flex", i % 2 === 0 ? "justify-start" : "justify-end")}
                    >
                      <div
                        className={cn(
                          "h-11 rounded-2xl bg-white/[0.04] animate-pulse",
                          i % 2 === 0 ? "w-[62%] max-w-[420px]" : "w-[48%] max-w-[320px]",
                        )}
                      />
                    </div>
                  ))}
                </div>
              )}

              {selectedChat && historyReady && (
                <>
                  {/* Верхний якорь: IntersectionObserver догружает старые
                      сообщения, когда пользователь докрутил до него. */}
                  <div ref={topAnchorRef} className="h-px w-full" aria-hidden="true" />
                  {hasOlderMessages && (
                    <div className="flex items-center justify-center gap-2 py-2 text-[11px] text-muted-foreground" aria-hidden="true">
                      <Loader className="w-3.5 h-3.5 animate-spin" />
                      Загрузка истории…
                    </div>
                  )}
                  {visibleMessages.map((msg, i) => {
                    const isMe = msg.sender_id === user?.id;
                    const showAvatar = i === 0 || visibleMessages[i - 1]?.sender_id !== msg.sender_id;
                    const rawId = msg?.id || (msg as any)?.temp_id;
                    const safeKey = (!rawId || String(rawId).trim() === "")
                      ? `msg-fallback-${msg.created_at || i}-${msg.sender_id || ""}`
                      : String(rawId);
                    const targetId = contextMenu?.message?.id || (contextMenu?.message as any)?.temp_id;
                    const currentId = msg?.id || (msg as any)?.temp_id;
                    const isTarget = Boolean(targetId) && String(currentId) === String(targetId);
                    const isDimmed = Boolean(contextMenu) && !isTarget;
                    // Группа: ник/ава отправителя слева (свои — справа без авы, isMe).
                    const gProfile = isGroupChat && !isMe ? groupSenders.get(msg.sender_id) : null;

                    return (
                      <div key={safeKey} className="chat-message-row">
                        <MessageBubble
                          msg={msg}
                          isMe={isMe}
                          showAvatar={showAvatar}
                          activeChat={selectedChat}
                          user={user}
                          onReply={setReplyingToSafe}
                          onEdit={handleMessageEdit}
                          onMentionClick={onMentionClick}
                          isDimmed={isDimmed}
                          groupSenderName={gProfile ? groupSenderName(msg.sender_id) : null}
                          groupSenderColor={gProfile?.avatar_color ?? (gProfile ? groupSenderColor(msg.sender_id) : null)}
                          groupSenderAvatar={gProfile ? groupSenderAvatars.get(msg.sender_id) ?? null : null}
                          groupKeyB64={groupKeyB64}
                          onOpenSenderProfile={openSenderProfile}
                          onJumpToMessage={jumpToMessage}
                          resolveSenderName={isGroupChat ? groupSenderName : undefined}
                          isHighlighted={highlightedMessageId === String(currentId)}
                          animateIn={Boolean((msg as any)._pending)}
                          onContextMenu={openMessageContextMenu}
                          uploadState={uploadStates.get(currentId)}
                          onFileOpen={handleFileOpen}
                          onFileCancel={handleFileCancel}
                          onFileResume={handleFileResume}
                        />
                      </div>
                    );
                  })}
                </>
              )}
            </div>
          </div>
        </div>

        {selectedChat && (
          <ChatInput
            newMessage={newMessage}
            setNewMessage={setNewMessage}
            replyingTo={replyingTo}
            setReplyingTo={setReplyingToSafe}
            editingMessage={editingMessage}
            setEditingMessage={setEditingMessageSafe}
            onSend={() => handleSendMessage(selectedChat, user!, newMessage, "text", undefined, enqueuePending)}
            onSendVoice={(blob, sec) => handleSendVoice(selectedChat, user!, blob, sec, enqueuePending)}
            onSendFile={onSendFile}
            resolveReplySenderName={isGroupChat ? groupSenderName : undefined}
            selectedChat={selectedChat}
            user={user}
            isMobile={isMobile}
            textareaRef={textareaRef}
            isFullPickerOpen={isMediaPickerOpen}
            onToggleFullPicker={() => setIsMediaPickerOpen(prev => !prev)}
          />
        )}

          <AnimatePresence>
            {drag.active && drag.overChatArea && (
              <motion.div
                key="dropzone"
                initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
                transition={{ duration: 0.18 }}
                className="absolute inset-0 z-30 flex items-center justify-center pointer-events-none"
              >
                <div className="absolute inset-0 backdrop-blur-xl bg-black/40" />
                <motion.div
                  initial={{ scale: 0.92, y: 12 }} animate={{ scale: 1, y: 0 }} exit={{ scale: 0.95 }}
                  transition={{ type: "spring", stiffness: 380, damping: 26 }}
                  className="relative z-10 flex flex-col items-center gap-5"
                >
                  <motion.div
                    animate={{ scale: [1, 1.06, 1] }}
                    transition={{ repeat: Infinity, duration: 2, ease: "easeInOut" }}
                    className="w-24 h-24 rounded-[28px] border-2 border-dashed border-primary/70 bg-primary/10 flex items-center justify-center shadow-2xl shadow-primary/20"
                  >
                    <TbFileUpload className="w-10 h-10 text-primary" />
                  </motion.div>
                  <div className="px-6 py-3 rounded-2xl bg-zinc-900/80 backdrop-blur-xl border border-white/10 text-sm font-medium text-zinc-200">
                    Перетащите файлы, чтобы отправить их здесь
                  </div>
                  <div className="text-[11px] uppercase tracking-[0.2em] text-zinc-500">до 10 МБ · E2EE</div>
                </motion.div>
              </motion.div>
            )}
          </AnimatePresence>
      </main>

      {/* Profile View Panel & MediaPicker Panel (Right) */}
      <AnimatePresence mode="wait">
        {selectedChat && isMediaPickerOpen && !isMobile ? (
          <motion.aside
            key="media-picker-panel"
            initial={{ x: 100, opacity: 0, filter: "blur(10px)" }}
            animate={{ x: 0, opacity: 1, filter: "blur(0px)" }}
            exit={{ x: 100, opacity: 0, filter: "blur(10px)" }}
            transition={{ type: "spring", damping: 30, stiffness: 300, mass: 0.8 }}
            className="flex flex-col z-40 shrink-0 border-l border-white/5 relative w-96 bg-[#0a0a0d]"
          >
            <button onClick={() => setIsMediaPickerOpen(false)} className="absolute top-4 right-4 w-8 h-8 rounded-full bg-white/10 flex items-center justify-center text-white hover:bg-white/20 transition-colors z-10">
              <X className="w-4 h-4" />
            </button>
            <div className="flex-1 overflow-hidden p-2">
              <MediaPicker
                onEmojiSelect={(e) => setNewMessage(prev => prev + e)}
                onStickerSelect={() => {}}
                onGifSelect={() => {}}
              />
            </div>
          </motion.aside>
        ) : selectedChat && isRightPanelOpen && profileViewUserId ? (
          <motion.aside
            key="sender-profile-panel"
            initial={isMobile ? { x: "100%", opacity: 0 } : { x: 100, opacity: 0, filter: "blur(10px)" }}
            animate={{ x: 0, opacity: 1, filter: "blur(0px)" }}
            exit={isMobile ? { x: "100%", opacity: 0 } : { x: 100, opacity: 0, filter: "blur(10px)" }}
            transition={{ type: "spring", damping: 30, stiffness: 300, mass: 0.8 }}
            className={cn(
              "flex flex-col z-40 shrink-0",
              isMobile ? "fixed inset-0 w-full h-full safe-top safe-bottom bg-[#0a0a0d]" : "border-l border-white/5 relative w-96"
            )}
          >
            {/* Профиль участника, открытый кликом по аватарке/нику в чате.
                Пока данные грузятся — спиннер (иначе на мобильном мелькал бы
                профиль группы под профилем участника). */}
            {viewedProfile ? (
              <ProfileViewPanel
                profile={{
                  ...viewedProfile,
                  is_online: onlineUsers.has(profileViewUserId),
                  last_seen_label: formatRelativeTime(selectedChat.lastMessageTime || new Date().toISOString()),
                }}
                onClose={() => { setProfileViewUserId(null); }}
                onMuteToggle={() => {}}
                isContact={isContact}
                contactBusy={contactSaving}
                onToggleContact={toggleContact}
                onCall={() => onCall(false)}
                onVideoCall={() => onCall(true)}
                onBlock={async () => {
                  await supabase.from("blocks").insert({ blocker_id: user?.id, blocked_id: profileViewUserId });
                }}
                onReport={() => {}}
                onClearHistory={() => {}}
              />
            ) : (
              <div className="flex-1 flex items-center justify-center">
                <Loader className="w-6 h-6 text-zinc-500 animate-spin" />
              </div>
            )}
          </motion.aside>
        ) : selectedChat && isRightPanelOpen && isGroupChat ? (
          <motion.aside
            key="group-profile-panel"
            initial={isMobile ? { x: "100%", opacity: 0 } : { x: 100, opacity: 0, filter: "blur(10px)" }}
            animate={{ x: 0, opacity: 1, filter: "blur(0px)" }}
            exit={isMobile ? { x: "100%", opacity: 0 } : { x: 100, opacity: 0, filter: "blur(10px)" }}
            transition={{ type: "spring", damping: 30, stiffness: 300, mass: 0.8 }}
            className={cn(
              "flex flex-col z-40 shrink-0",
              isMobile ? "fixed inset-0 w-full h-full safe-top safe-bottom bg-[#0a0a0d]" : "border-l border-white/5 relative w-96"
            )}
          >
            {/* ПРОФИЛЬ ГРУППЫ: шапка/состав/роли + ТОЧКИ ДЛЯ настроек
                (настройки = твоя часть: имя/ава, участники, админы, кик). */}
            <GroupProfilePanel
              chat={selectedChat}
              chats={chats}
              myId={user?.id ?? null}
              members={groupMembersState.members}
              myRole={groupMembersState.myRole}
              isOwner={groupMembersState.isOwner}
              isAdmin={groupMembersState.isAdmin}
              leaveGroup={groupMembersState.leaveGroup}
              onRefreshMembers={groupMembersState.refetch}
              onGroupUpdated={(patch) => onChatUpdated?.(selectedChat.id, patch)}
              onExited={() => onChatRemoved?.(selectedChat.id)}
              onClose={() => { setProfileViewUserId(null); setIsRightPanelOpen(false); }}
            />
          </motion.aside>
        ) : selectedChat && isRightPanelOpen && viewedProfile && (
          <motion.aside
            key="profile-panel"
            initial={isMobile ? { x: "100%", opacity: 0 } : { x: 100, opacity: 0, filter: "blur(10px)" }}
            animate={{ x: 0, opacity: 1, filter: "blur(0px)" }}
            exit={isMobile ? { x: "100%", opacity: 0 } : { x: 100, opacity: 0, filter: "blur(10px)" }}
            transition={{ type: "spring", damping: 30, stiffness: 300, mass: 0.8 }}
            className={cn(
              "flex flex-col z-40 shrink-0",
              isMobile ? "fixed inset-0 w-full h-full safe-top safe-bottom bg-[#0a0a0d]" : "border-l border-white/5 relative w-96"
            )}
          >
            <ProfileViewPanel
              profile={{
                ...viewedProfile,
                is_online: onlineUsers.has(selectedChat.id),
                last_seen_label: formatRelativeTime(selectedChat.lastMessageTime || new Date().toISOString()),
              }}
              onClose={() => setIsRightPanelOpen(false)}
              onMuteToggle={() => {}}
              isContact={isContact}
              contactBusy={contactSaving}
              onToggleContact={toggleContact}
              onCall={() => onCall(false)}
              onVideoCall={() => onCall(true)}
              onBlock={async () => {
                await supabase.from("blocks").insert({ blocker_id: user?.id, blocked_id: selectedChat.id });
              }}
              onReport={() => {}}
              onClearHistory={async () => {
                if (user) {
                  await supabase.from("messages").delete().or(
                    `and(sender_id.eq.${user.id},receiver_id.eq.${selectedChat.id}),and(sender_id.eq.${selectedChat.id},receiver_id.eq.${user.id})`
                  );
                  setMessages([]);
                }
              }}
            />
          </motion.aside>
        )}
      </AnimatePresence>

      {selectedChat && (
        <ChatBackgroundPicker
          open={bgPickerOpen}
          onClose={() => setBgPickerOpen(false)}
          chatId={selectedChat.id}
          accentColor={accentColor}
          current={chatWallpaper}
          onChange={(next) => setChatWallpaper(next)}
        />
      )}

      <MessageContextMenu
        target={contextMenu}
        onClose={() => setContextMenu(null)}
        onReply={(msg) => setReplyingToSafe(msg)}
        onCopy={(msg) => {
          navigator.clipboard.writeText(msg.content || "");
          toast.success("Скопировано");
        }}
        onPin={(msg) => toast.info("Закрепление сообщений скоро")}
        onEdit={(msg) => {
          setEditingMessageSafe(msg);
          setNewMessage(msg.content);
          textareaRef.current?.focus();
        }}
        onDelete={async (msg, scope) => {
          const removeAndMarkReplies = () => {
            setMessages(prev => prev
              .filter(m => String(m.id) !== String(msg.id))
              .map(m => String(m.reply_to_id) === String(msg.id)
                ? { ...m, reply_to: makeDeletedReplyTarget(msg.id) }
                : m));
          };
          try {
            if (scope === "me") {
              removeAndMarkReplies();
              toast.success("Удалено у вас");
            } else {
            // Сначала снести медиа из Storage, потом строку
              await deleteMessageMedia(msg);
              await supabase.from("messages").delete().eq("id", msg.id);
              removeAndMarkReplies();
              toast.success("Удалено у всех");
            }
          } catch (err) {
          console.error("Delete error:", err);
          toast.error("Ошибка удаления сообщения");
          }
        }}
        onReact={(msg, emoji) => toast.success(`Реакция ${emoji} добавлена`)}
        onCancelSend={onCancelPending ? (msg) => onCancelPending(msg as Message) : undefined}
      />
    </>
  );
}