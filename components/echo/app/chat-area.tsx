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
import { RightPanelShell } from "@/components/echo/app/right-panel-shell";
import type { RightPanelTarget, WorkspaceLayout } from "@/lib/workspace-layout";
import { MessageBubble, type UploadUiState } from "@/components/echo/app/message-bubble";
import { ChatDatePill } from "@/components/echo/app/chat-date-pill";
import { getChatDateInfo } from "@/lib/chat-date";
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
import { ForwardChatPicker } from "@/components/echo/app/forward-chat-picker";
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
import type { ForwardMeta } from "@/lib/forward-meta";
import { groupSenderColor } from "@/hooks/echo/types";
import { deleteMessageMedia } from "@/lib/files";
import { TbFileUpload } from "react-icons/tb";
import { useFileDragDrop } from "@/hooks/echo/use-file-dragdrop";
import { registerNavLayer } from "@/lib/back-nav";
import { generateTempId } from "@/hooks/echo/use-network-queue";
import { putOutboxBlob } from "@/lib/outbox-media";
import { MediaPreviewModal } from "@/components/echo/app/media-preview-modal";
import { AttachmentSheet } from "@/components/echo/app/attachment-sheet";
import { useMediaDrafts } from "@/hooks/echo/use-media-drafts";
import { useImagePaste } from "@/hooks/echo/use-image-paste";
import { partitionMediaFiles, type DraftSource } from "@/lib/media-drafts";
import type { EditedMediaItem } from "@/lib/image-edit";
import { insertByCreatedAt } from "@/hooks/echo/use-messages";
import { makeDeletedReplyTarget } from "@/hooks/echo/reply-targets";
import { messageMemoryCache } from "@/lib/message-memory-cache";
import { usePinnedMessages } from "@/hooks/echo/use-pinned-messages";
import { PinnedMessagesBar } from "@/components/echo/app/pinned-messages-bar";
import { PinnedMessagesModal } from "@/components/echo/app/pinned-messages-modal";
import { AudioMiniPlayer } from "@/components/echo/app/audio-mini-player";
import {
  AUDIO_JUMP_EVENT,
  AUDIO_PROFILE_JUMP_EVENT,
  buildAudioTrack,
  requestProfileTrackHighlight,
  type AudioJumpDetail,
  type AudioProfileJumpDetail,
  type AudioTrack,
} from "@/lib/audio-tracks";

// ─── История сообщений: окно рендера ───
// Открываем чат с последними 30 сообщениями. Остальное подгружается
// чанками при скролле вверх (IntersectionObserver на верхний якорь),
// поэтому первый кадр не зависит от размера истории.
const INITIAL_VISIBLE_MESSAGES = 30;
const HISTORY_CHUNK = 30;
/** Насколько близко к низу считаем, что пользователь «прилип» к последнему сообщению. */
const BOTTOM_STICK_THRESHOLD = 120;
/** Плавающая дата гаснет через это время после остановки прокрутки. */
const STICKY_DATE_IDLE_MS = 1300;
/** При входе в чат дата видна дольше, чтобы пользователь успел сориентироваться. */
const STICKY_DATE_ENTER_MS = 1500;
/** Скелетон показываем только если расшифровка реально затянулась. */
const SKELETON_DELAY_MS = 220;
/** Окно вокруг закрепа при «далёком» переходе: 15 до + 15 после. */
const JUMP_WINDOW_BEFORE = 15;
const JUMP_WINDOW_AFTER = 15;
/** Имитация короткого перелёта: стартуем за ~3 пузыря от цели. */
const JUMP_ANCHOR_OFFSET = 3;
/** Пока идёт прыжок, scroll-трекинг закрепа не переключает активный сегмент. */
const PIN_TRACK_SUPPRESS_MS = 1200;
/** Длительность smooth-докрутки к цели (в пределах 220–280мс). */
const JUMP_SMOOTH_MS = 260;
/** Если точечное окно из БД не пришло быстро — используем RAM-историю. */
const JUMP_WINDOW_TIMEOUT_MS = 2000;
/** Полная длительность подсветки строки (см. chat-message-highlight). */
const HIGHLIGHT_MS = 1550;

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
  /** Клик по источнику пересылки → открыть канал/профиль. */
  onOpenForwardSource?: (forward: ForwardMeta) => void;
  /**
   * Переслать сообщение в другой E2E-чат. Возвращает вставленные строки:
   * если целевой чат открыт, они сразу домиксуются в ленту.
   */
  onForwardMessage?: (
    message: Message,
    sourceChat: Chat,
    targetChat: Chat,
    source: ForwardMeta,
  ) => Promise<Message[]>;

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
  /** Phase 6 Stage 1: есть ли ещё страницы keyset-истории (before_seq). */
  hasMoreHistory?: boolean;
  /** Догрузить предыдущую страницу keyset-истории при скролле вверх. */
  loadOlderMessages?: (chatId: string, userId: string) => Promise<number>;
  loadMessageWindow: (
    chatId: string,
    userId: string,
    targetMessageId: string,
    before?: number,
    after?: number,
  ) => Promise<Message[]>;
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
  /** Общий target правой панели (профиль/группа/медиапикер). */
  rightPanel: RightPanelTarget | null;
  layout: WorkspaceLayout;
  onOpenRightPanel: (target: RightPanelTarget) => void;
  onCloseRightPanel: () => void;
  onOpenChat?: (chatId: string) => void;
  /** Обновить чат в списке/выбранном (например, имя или аватар группы). */
  onChatUpdated?: (chatId: string, patch: Partial<Chat>) => void;
  /** Чат больше недоступен (вышел из группы / группа удалена). */
  onChatRemoved?: (chatId: string) => void;
}

export function ChatArea({
  user, selectedChat, isMobile, activeMode, activeTab, onlineUsers, chats, onBack, onCall, onMentionClick,
  onOpenForwardSource,
  onForwardMessage,
  messages, setMessages, historyLoading, replyingTo, setReplyingTo, editingMessage, setEditingMessage, newMessage, setNewMessage, fetchMessages, hasMoreHistory = false, loadOlderMessages, loadMessageWindow, handleSendMessage, handleSendVoice, onOpenChat,
  rightPanel, layout, onOpenRightPanel, onCloseRightPanel,
  onChatUpdated, onChatRemoved,
  enqueuePending, onCancelPending,
}: ChatAreaProps) {
  const [bgPickerOpen, setBgPickerOpen] = useState(false);
  const [contextMenu, setContextMenu] = useState<ContextMenuTarget | null>(null);

  const selectedChatId = selectedChat?.id ?? null;
  const activeProfileUserId =
    selectedChat && rightPanel?.kind === "user" && rightPanel.chatId === selectedChat.id
      ? rightPanel.userId
      : null;
  const mediaPickerOpen = Boolean(
    selectedChat && rightPanel?.kind === "media" && rightPanel.chatId === selectedChat.id,
  );
  const desktopChatHidden = !isMobile && !layout.chatVisible;
  /** Сообщение, которое сейчас выбирают для пересылки (null — пикер закрыт). */
  const [forwardTarget, setForwardTarget] = useState<Message | null>(null);
  const [forwardBusyChatId, setForwardBusyChatId] = useState<string | null>(null);
  /** Синхронный guard: state обновляется асинхронно, двойной клик не должен дублировать отправку. */
  const forwardBusyRef = useRef(false);

  const mainRef = useRef<HTMLElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const chatHadFocusRef = useRef(false);
  const restoreChatFocusRef = useRef(false);
  const wasChatVisibleRef = useRef(layout.chatVisible);
  const [highlightedMessageId, setHighlightedMessageId] = useState<string | null>(null);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Актуальные значения для стабильного jumpToMessage (без ререндера пузырей). */
  const messagesLiveRef = useRef<Message[]>(messages);
  messagesLiveRef.current = messages;
  const windowStartLiveRef = useRef(0);
  const chatIdLiveRef = useRef<string | null>(null);
  const userIdLiveRef = useRef<string | null>(null);
  const loadMessageWindowRef = useRef(loadMessageWindow);
  loadMessageWindowRef.current = loadMessageWindow;

  // ─── Окно истории: последние N сообщений + ленивая подгрузка старых ───
  const [visibleCount, setVisibleCount] = useState(INITIAL_VISIBLE_MESSAGES);
  /**
   * После прыжка к далёкому закрепу рендерим не «хвост», а окно
   * [start..end] массива messages. Дальше границы независимо
   * расширяются: вверх — старые, вниз — более новые к концу чата.
   */
  const [renderWindow, setRenderWindow] = useState<{
    chatId: string;
    start: number;
    end: number;
  } | null>(null);
  const renderWindowRef = useRef<{
    chatId: string;
    start: number;
    end: number;
  } | null>(null);
  renderWindowRef.current = renderWindow;
  const [jumpNonce, setJumpNonce] = useState(0);
  const pendingJumpRef = useRef<{
    targetId: string;
    direction: "older" | "newer";
  } | null>(null);
  const bottomAnchorRef = useRef<HTMLDivElement>(null);
  const loadingNewerRef = useRef(false);
  /** Пока идёт «перелёт» к закрепу, автоскролл к низу не должен вмешиваться. */
  const suppressAutoScrollRef = useRef(false);
  const [pinnedListOpen, setPinnedListOpen] = useState(false);
  const [activePinIndex, setActivePinIndex] = useState(0);
  /** Переход из глобального мини-плеера: ждём открытия чата/истории. */
  const pendingAudioJumpRef = useRef<AudioJumpDetail | null>(null);
  /** Возврат в профиль автора трека из мини-плеера (после смены чата). */
  const pendingProfileJumpRef = useRef<AudioProfileJumpDetail | null>(null);
  /** Закрепы в порядке «снизу вверх» — для трекинга по скроллу. */
  const pinsLiveRef = useRef<Message[]>([]);
  /** rAF-троттлинг пересчёта активного закрепа при скролле. */
  const pinTrackingRafRef = useRef<number | null>(null);
  /** Пока идёт прыжок к закрепу, скролл-трекинг не должен сбивать индекс. */
  const pinTrackingSuppressedUntilRef = useRef(0);
  // ─── Плавающий разделитель даты при скролле ───
  const [isDateIndicatorActive, setIsDateIndicatorActive] = useState(false);
  const [stickyDate, setStickyDate] = useState<{ key: string; label: string } | null>(null);
  const scrollIdleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stickyDateRafRef = useRef<number | null>(null);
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

  const windowRange = useMemo(() => {
    if (messages.length === 0) return { start: 0, end: -1 };
    if (renderWindow && renderWindow.chatId === selectedChat?.id) {
      const start = Math.max(0, Math.min(renderWindow.start, messages.length - 1));
      const end = Math.max(start, Math.min(renderWindow.end, messages.length - 1));
      return { start, end };
    }
    const start = Math.max(0, messages.length - visibleCount);
    return { start, end: messages.length - 1 };
  }, [messages.length, selectedChat?.id, visibleCount, renderWindow]);

  const visibleMessages = useMemo(
    () => messages.slice(windowRange.start, windowRange.end + 1),
    [messages, windowRange.start, windowRange.end],
  );
  /**
   * Дата каждого видимого сообщения по id. Плавающая плашка берёт дату
   * самого верхнего сообщения, реально пересекающего верх экрана.
   */
  const dateInfoByIdRef = useRef(new Map<string, { key: string; label: string }>());
  const dateInfoById = useMemo(() => {
    const now = new Date();
    const map = new Map<string, { key: string; label: string }>();
    for (const msg of visibleMessages) {
      const id = String(msg.id ?? (msg as any).temp_id ?? "");
      if (!id) continue;
      map.set(id, getChatDateInfo(msg.created_at, now));
    }
    return map;
  }, [visibleMessages]);
  dateInfoByIdRef.current = dateInfoById;
  windowStartLiveRef.current = windowRange.start;
  chatIdLiveRef.current = selectedChat?.id ?? null;
  userIdLiveRef.current = user?.id ?? null;
  const hasOlderMessages = windowRange.start > 0;
  const hasNewerMessages =
    Boolean(renderWindow && renderWindow.chatId === selectedChat?.id) &&
    windowRange.end < messages.length - 1;

  /**
   * Нативный трекинг закрепов: активным становится закреп, ближайший
   * к центру видимой области ленты. Позиции сравниваем по индексам
   * сообщений в массиве (индекс видимой строки берём из DOM).
   */
  const syncActivePinToScroll = useCallback(() => {
    const container = scrollRef.current;
    const list = messagesLiveRef.current;
    const pinList = pinsLiveRef.current;
    if (!container || pinList.length === 0 || list.length === 0) return;

    const indexById = new Map<string, number>();
    for (let i = 0; i < list.length; i += 1) {
      indexById.set(String(list[i].id), i);
    }

    const rect = container.getBoundingClientRect();
    const centerY = rect.top + container.clientHeight / 2;

    // Индекс сообщения, находящегося в центре видимой области.
    let centerIndex: number | null = null;
    let bestCenterDistance = Infinity;
    const rows = container.querySelectorAll<HTMLElement>("[data-message-id]");
    rows.forEach((el) => {
      const rowRect = el.getBoundingClientRect();
      const distance = Math.abs(rowRect.top + rowRect.height / 2 - centerY);
      if (distance >= bestCenterDistance) return;
      const id = el.dataset.messageId;
      const index = id != null ? indexById.get(id) : undefined;
      if (index == null) return;
      bestCenterDistance = distance;
      centerIndex = index;
    });
    if (centerIndex == null) return;

    const center = centerIndex as number;
    let nextIndex = 0;
    let bestDistance = Infinity;
    pinList.forEach((pin, i) => {
      const index = indexById.get(String(pin.id));
      if (index == null) return;
      const distance = Math.abs(index - center);
      // При равенстве предпочитаем закреп ниже по ленте (меньший индекс
      // в списке «снизу вверх»).
      if (distance < bestDistance || (distance === bestDistance && i < nextIndex)) {
        bestDistance = distance;
        nextIndex = i;
      }
    });

    setActivePinIndex((current) => (current === nextIndex ? current : nextIndex));
  }, []);

  // Чат скрыт display:none в single-profile / sidebar-profile. При возврате
  // ResizeObserver не срабатывает, поэтому синхронизируем скролл вручную.
  useEffect(() => {
    if (!layout.chatVisible) {
      restoreChatFocusRef.current = chatHadFocusRef.current;
      wasChatVisibleRef.current = false;
      return;
    }

    const becameVisible = !wasChatVisibleRef.current;
    wasChatVisibleRef.current = true;
    if (!becameVisible || isMobile) return;

    const restoreScroll = () => {
      const el = scrollRef.current;
      if (!el) return;
      if (stickToBottomRef.current) {
        el.scrollTop = el.scrollHeight;
      } else {
        syncActivePinToScroll();
      }
    };

    restoreScroll();
    const raf = requestAnimationFrame(() => {
      restoreScroll();
      syncActivePinToScroll();
      if (restoreChatFocusRef.current) {
        restoreChatFocusRef.current = false;
        textareaRef.current?.focus({ preventScroll: true });
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [layout.chatVisible, isMobile, syncActivePinToScroll]);

  const scheduleDateHide = useCallback((delay: number) => {
    if (scrollIdleTimerRef.current) clearTimeout(scrollIdleTimerRef.current);
    scrollIdleTimerRef.current = setTimeout(() => {
      scrollIdleTimerRef.current = null;
      setIsDateIndicatorActive(false);
    }, delay);
  }, []);

  /**
   * Динамическая плашка показывает дату самого верхнего сообщения,
   * которое реально пересекает верхнюю границу области ленты.
   */
  const updateDateIndicator = useCallback(() => {
    const container = scrollRef.current;
    if (!container) return;

    const containerTop = container.getBoundingClientRect().top;
    const rows = container.querySelectorAll<HTMLElement>("[data-message-id]");
    let topRow: HTMLElement | null = null;

    for (const row of Array.from(rows)) {
      if (row.getBoundingClientRect().bottom > containerTop + 1) {
        topRow = row;
        break;
      }
    }

    const id = topRow?.dataset.messageId ?? "";
    let info = id ? dateInfoByIdRef.current.get(id) : undefined;

    // Страховка для редких строк без id в карте (например, pending).
    if (!info?.label && id) {
      const fallback = messagesLiveRef.current.find(
        (msg) => String(msg.id) === id || String((msg as any).temp_id ?? "") === id,
      );
      if (fallback) info = getChatDateInfo(fallback.created_at);
    }

    setStickyDate((current) => {
      if (!info?.label) return current === null ? current : null;
      if (current?.key === info.key && current.label === info.label) return current;
      return { key: info.key, label: info.label };
    });
  }, []);

  const handleChatScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    stickToBottomRef.current =
      el.scrollHeight - el.scrollTop - el.clientHeight < BOTTOM_STICK_THRESHOLD;

    // Плавающая дата видна во время прокрутки и гаснет после остановки,
    // чтобы не заслонять переписку в покое.
    setIsDateIndicatorActive(true);
    scheduleDateHide(STICKY_DATE_IDLE_MS);
    if (stickyDateRafRef.current == null) {
      stickyDateRafRef.current = requestAnimationFrame(() => {
        stickyDateRafRef.current = null;
        updateDateIndicator();
      });
    }

    if (Date.now() < pinTrackingSuppressedUntilRef.current) return;
    if (pinTrackingRafRef.current != null) return;
    pinTrackingRafRef.current = requestAnimationFrame(() => {
      pinTrackingRafRef.current = null;
      if (Date.now() < pinTrackingSuppressedUntilRef.current) return;
      syncActivePinToScroll();
    });
  }, [scheduleDateHide, syncActivePinToScroll, updateDateIndicator]);

  // При входе в чат показываем дату верхнего видимого сообщения на 1.5с.
  useEffect(() => {
    if (!selectedChat || !historyReady) return;
    const raf = requestAnimationFrame(() => {
      updateDateIndicator();
      setIsDateIndicatorActive(true);
      scheduleDateHide(STICKY_DATE_ENTER_MS);
    });
    return () => cancelAnimationFrame(raf);
  }, [
    selectedChat?.id,
    historyReady,
    scheduleDateHide,
    updateDateIndicator,
  ]);

  useEffect(() => () => {
    if (pinTrackingRafRef.current != null) {
      cancelAnimationFrame(pinTrackingRafRef.current);
      pinTrackingRafRef.current = null;
    }
    if (stickyDateRafRef.current != null) {
      cancelAnimationFrame(stickyDateRafRef.current);
      stickyDateRafRef.current = null;
    }
    if (scrollIdleTimerRef.current) {
      clearTimeout(scrollIdleTimerRef.current);
      scrollIdleTimerRef.current = null;
    }
  }, []);

  // Ручной скролл (колесо/тач/клавиши) снимает «паузу» трекинга сразу,
  // не дожидаясь таймера прыжка: активный закреп снова следует за лентой.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const release = () => {
      pinTrackingSuppressedUntilRef.current = 0;
    };
    el.addEventListener("wheel", release, { passive: true });
    el.addEventListener("touchmove", release, { passive: true });
    el.addEventListener("keydown", release);
    return () => {
      el.removeEventListener("wheel", release);
      el.removeEventListener("touchmove", release);
      el.removeEventListener("keydown", release);
    };
  }, [selectedChat?.id, historyReady]);

  /** Мягкая подсветка строки; повторный клик перезапускает анимацию. */
  const flashMessageHighlight = useCallback((messageId: string) => {
    setHighlightedMessageId(null);
    if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    requestAnimationFrame(() => {
      setHighlightedMessageId(messageId);
      highlightTimerRef.current = setTimeout(() => {
        setHighlightedMessageId((current) => (current === messageId ? null : current));
      }, HIGHLIGHT_MS);
    });
  }, []);

  /**
   * Умный переход к сообщению:
   *  A) сообщение уже в DOM — smooth-scroll + full-width подсветка;
   *  B) далеко в истории — подгружаем окно ±15 из БД, подменяем окно
   *     рендера, ставим старт за ~3 пузыря и докручиваем к цели.
   */
  const jumpToMessage = useCallback(async (messageId: string) => {
    const container = scrollRef.current;
    if (!container || !messageId) return;

    // Пока летим к закрепу, scroll-трекинг не должен сбивать индекс,
    // который выставил клик по плашке (иначе повторные клики зациклятся).
    pinTrackingSuppressedUntilRef.current = Date.now() + PIN_TRACK_SUPPRESS_MS;

    const findByDomId = (id: string) => Array.from(
      container.querySelectorAll<HTMLElement>("[data-message-id]"),
    ).find((el) => el.dataset.messageId === id);

    const targetInDom = findByDomId(messageId);
    if (targetInDom) {
      stickToBottomRef.current = false;
      suppressAutoScrollRef.current = true;
      window.setTimeout(() => {
        suppressAutoScrollRef.current = false;
      }, JUMP_SMOOTH_MS + 120);
      targetInDom.scrollIntoView({ behavior: "smooth", block: "center" });
      window.setTimeout(() => flashMessageHighlight(messageId), JUMP_SMOOTH_MS);
      return;
    }

    const chatId = chatIdLiveRef.current;
    const uid = userIdLiveRef.current;
    if (!chatId || !uid) {
      toast.info("Сообщение не найдено в загруженной истории");
      return;
    }

    let pool = messagesLiveRef.current;
    let targetIndex = pool.findIndex((m) => String(m.id) === String(messageId));

    // Сценарий Б: целевого сообщения нет в DOM. Тянем из БД и расшифровываем
    // компактное окно ±15 — промежуточную историю целиком не грузим.
    // Если сеть не ответила быстро, используем уже расшифрованную RAM-историю.
    const canUseNetwork =
      typeof navigator === "undefined" || navigator.onLine !== false;
    if (canUseNetwork) {
      try {
        const chunk = await Promise.race([
          loadMessageWindowRef.current(
            chatId,
            uid,
            messageId,
            JUMP_WINDOW_BEFORE,
            JUMP_WINDOW_AFTER,
          ),
          new Promise<Message[] | null>((resolve) => {
            window.setTimeout(() => resolve(null), JUMP_WINDOW_TIMEOUT_MS);
          }),
        ]);
        if (chunk && chunk.length > 0) {
          const merged = new Map<string, Message>();
          for (const m of pool) merged.set(String(m.id), m);
          for (const m of chunk) merged.set(String(m.id), m);
          pool = Array.from(merged.values()).sort(
            (a, b) => Date.parse(a.created_at || "") - Date.parse(b.created_at || ""),
          );
          setMessages((prev) => {
            const next = new Map<string, Message>();
            for (const m of prev) next.set(String(m.id), m);
            for (const m of chunk) next.set(String(m.id), m);
            return Array.from(next.values()).sort(
              (a, b) => Date.parse(a.created_at || "") - Date.parse(b.created_at || ""),
            );
          });
          targetIndex = pool.findIndex((m) => String(m.id) === String(messageId));
        }
      } catch (err) {
        console.warn("[PIN-JUMP] window load failed:", err);
      }
    }

    if (targetIndex < 0) {
      toast.info("Сообщение не найдено в истории");
      return;
    }

    // Направление определяем по текущему DOM до подмены окна.
    const firstDomEl = container.querySelector<HTMLElement>("[data-message-id]");
    const firstDomId = firstDomEl?.dataset.messageId ?? null;
    const firstDomIndex = firstDomId
      ? pool.findIndex((m) => String(m.id) === String(firstDomId))
      : windowStartLiveRef.current;
    const direction: "older" | "newer" =
      targetIndex < (firstDomIndex >= 0 ? firstDomIndex : windowStartLiveRef.current)
        ? "older"
        : "newer";

    const start = Math.max(0, targetIndex - JUMP_WINDOW_BEFORE);
    const end = Math.min(pool.length - 1, targetIndex + JUMP_WINDOW_AFTER);

    stickToBottomRef.current = false;
    suppressAutoScrollRef.current = true;
    window.setTimeout(() => {
      suppressAutoScrollRef.current = false;
    }, JUMP_SMOOTH_MS + 120);
    pendingJumpRef.current = { targetId: messageId, direction };
    setRenderWindow({ chatId, start, end });
    setJumpNonce((n) => n + 1);
  }, [flashMessageHighlight, setMessages]);

  // ─── Переход из мини-плеера к сообщению ───
  // Мини-плеер глобальный: событие может прийти из списка чатов, когда
  // ChatArea ещё показывает другой диалог. Сначала открываем чат, затем
  // после готовности истории выполняем обычный jumpToMessage с подсветкой.
  useEffect(() => {
    const onAudioJump = (event: Event) => {
      const detail = (event as CustomEvent<AudioJumpDetail>).detail;
      if (!detail?.chatId || !detail?.messageId) return;

      if (selectedChat?.id === detail.chatId) {
        if (historyReady) void jumpToMessage(detail.messageId);
        else pendingAudioJumpRef.current = detail;
        return;
      }

      pendingAudioJumpRef.current = detail;
      onOpenChat?.(detail.chatId);
    };

    window.addEventListener(AUDIO_JUMP_EVENT, onAudioJump as EventListener);
    return () => window.removeEventListener(AUDIO_JUMP_EVENT, onAudioJump as EventListener);
  }, [selectedChat?.id, historyReady, jumpToMessage, onOpenChat]);

  useEffect(() => {
    const pending = pendingAudioJumpRef.current;
    if (!pending || pending.chatId !== selectedChat?.id || !historyReady) return;
    pendingAudioJumpRef.current = null;
    // Дать ленте смонтировать первую пачку после смены чата.
    const timer = window.setTimeout(() => {
      void jumpToMessage(pending.messageId);
    }, 120);
    return () => window.clearTimeout(timer);
  }, [selectedChat?.id, historyReady, jumpToMessage]);

  /** Докрутка после подмены окна: старт за 3 пузыря → smooth к цели. */
  useLayoutEffect(() => {
    if (jumpNonce === 0) return;
    const pending = pendingJumpRef.current;
    const container = scrollRef.current;
    if (!pending || !container) return;
    pendingJumpRef.current = null;

    const rows = Array.from(
      container.querySelectorAll<HTMLElement>("[data-message-id]"),
    );
    const target = rows.find((el) => el.dataset.messageId === pending.targetId);
    if (!target) return;

    const targetIndex = rows.indexOf(target);
    const anchorOffset = pending.direction === "older"
      ? JUMP_ANCHOR_OFFSET
      : -JUMP_ANCHOR_OFFSET;
    const anchor = rows[Math.max(0, Math.min(rows.length - 1, targetIndex + anchorOffset))];

    // Мгновенно встаём рядом с целью (имитация короткого перелёта)...
    (anchor ?? target).scrollIntoView({ behavior: "auto", block: "center" });

    // ...и сразу плавно докручиваем ровно к целевому сообщению.
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        target.scrollIntoView({ behavior: "smooth", block: "center" });
        window.setTimeout(
          () => flashMessageHighlight(pending.targetId),
          JUMP_SMOOTH_MS,
        );
      });
    });
  }, [jumpNonce, flashMessageHighlight]);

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

  // ─── Пересылка сообщений ───
  /** Подпись источника для «Переслано от …». */
  const buildForwardSource = useCallback((msg: Message): ForwardMeta => {
    if (msg.forward) return msg.forward;
    const isMine = msg.sender_id === user?.id;
    if (isGroupChat) {
      const sender = groupSenders.get(msg.sender_id);
      return {
        kind: "user",
        id: msg.sender_id,
        name: isMine
          ? (user?.display_name || user?.username || "Вы")
          : (sender?.display_name || sender?.username || "Участник"),
        username: sender?.username ?? (isMine ? user?.username ?? null : null),
      };
    }
    return {
      kind: "user",
      id: msg.sender_id,
      name: isMine
        ? (user?.display_name || user?.username || "Вы")
        : (selectedChat?.display_name || selectedChat?.username || "Пользователь"),
      username: isMine ? user?.username ?? null : selectedChat?.username ?? null,
    };
  }, [selectedChat, user?.id, user?.display_name, user?.username, isGroupChat, groupSenders]);

  const handleForwardSelect = useCallback(async (chat: Chat) => {
    const message = forwardTarget;
    if (!message || !selectedChat || !user || !onForwardMessage || forwardBusyRef.current) return;
    forwardBusyRef.current = true;
    setForwardBusyChatId(chat.id);
    try {
      const inserted = await onForwardMessage(
        message,
        selectedChat,
        chat,
        buildForwardSource(message),
      );
      // Пересылка в открытый чат: realtime может прийти позже — показываем сразу.
      if (chat.id === selectedChat.id && inserted?.length) {
        setMessages((prev) => inserted.reduce((acc, m) => insertByCreatedAt(acc, m), prev));
      }
      setForwardTarget(null);
      toast.success(chat.type === "group" ? "Переслано в группу" : "Переслано");
    } catch (err) {
      console.error("[FORWARD] message forward failed:", err);
      toast.error(err instanceof Error ? err.message : "Не удалось переслать сообщение");
    } finally {
      forwardBusyRef.current = false;
      setForwardBusyChatId(null);
    }
  }, [
    forwardTarget,
    selectedChat,
    user,
    onForwardMessage,
    buildForwardSource,
    setMessages,
  ]);

  // ─── Глобальный аудиоплеер: очередь consecutive-аудио ───
  // Строим трек только по запросу пузыря (ленивая загрузка), а не для всей
  // истории: иначе при скролле создавались бы десятки blob-клонов.
  const buildTrackForMessage = useCallback((msg: Message): AudioTrack | null => {
    if (!selectedChat) return null;
    const senderId = (msg as any).sender_id;
    const senderName = senderId === user?.id
      ? "Вы"
      : (isGroupChat ? groupSenderName(senderId) : (selectedChat.display_name || selectedChat.username));
    return buildAudioTrack(msg, selectedChat.id, {
      currentUserId: user?.id,
      groupKeyB64,
      senderName,
    });
  }, [selectedChat, user?.id, isGroupChat, groupSenderName, groupKeyB64]);

  const getAudioQueue = useCallback((messageId: string): AudioTrack[] => {
    const index = messages.findIndex((m) => String(m.id) === String(messageId));
    if (index < 0) return [];
    const queue: AudioTrack[] = [];
    // Автопереход — только по реально идущим подряд аудиосообщениям.
    // Текст/стикер/обычный файл разрывают очередь, как в мессенджерах.
    for (let i = index + 1; i < messages.length; i += 1) {
      const next = messages[i];
      if (next.type !== "voice" && next.type !== "file") break;
      const track = buildTrackForMessage(next);
      if (!track) break;
      queue.push(track);
    }
    return queue;
  }, [messages, buildTrackForMessage]);


  // ─── Закреплённые сообщения ───
  const {
    pins,
    pinMessage,
    unpinMessage,
    refresh: refreshPins,
  } = usePinnedMessages({
    chatId: selectedChat?.id ?? null,
    chats,
    currentUserId: user?.id ?? null,
    messages,
  });

  // Закрепы отсортированы «снизу вверх»: index 0 — самый нижний в ленте.
  // Держим актуальный список для scroll-трекинга без ререндеров.
  pinsLiveRef.current = pins;

  // Индекс активного сегмента не должен вылетать за пределы списка.
  useEffect(() => {
    setActivePinIndex((index) => (pins.length === 0 ? 0 : index % pins.length));
  }, [pins.length]);

  // Набор закрепов загрузился/изменился (в т.ч. из realtime) — активный
  // сегмент выставляем по текущей области ленты. При открытии чата
  // пользователь внизу → показывается самый нижний закреп.
  useEffect(() => {
    if (pins.length === 0) return;
    const raf = requestAnimationFrame(() => syncActivePinToScroll());
    return () => cancelAnimationFrame(raf);
  }, [pins, syncActivePinToScroll]);

  // Realtime/локальные UPDATE сообщений приносят pinned_at в messages.
  // Перечитываем список только когда реально изменился набор закрепов.
  const pinnedSignature = useMemo(
    () => messages
      .filter((m) => Boolean(m.pinned_at))
      .map((m) => `${m.id}:${m.pinned_at}`)
      .sort()
      .join("|"),
    [messages],
  );
  const pinnedSignatureRef = useRef(pinnedSignature);
  useEffect(() => {
    if (pinnedSignatureRef.current === pinnedSignature) return;
    pinnedSignatureRef.current = pinnedSignature;
    void refreshPins();
  }, [pinnedSignature, refreshPins]);

  const handlePinToggle = useCallback(async (msg: Message) => {
    if (!msg?.id || String(msg.id).startsWith("local_")) {
      toast.info("Дождитесь отправки сообщения");
      return;
    }

    const alreadyPinned = pins.find((p) => String(p.id) === String(msg.id));
    if (alreadyPinned) {
      const ok = await unpinMessage(alreadyPinned);
      if (!ok) {
        toast.error("Не удалось открепить сообщение");
        return;
      }
      setMessages((prev) => prev.map((m) => (
        String(m.id) === String(msg.id)
          ? { ...m, pinned_at: null, pinned_by: null }
          : m
      )));
      toast.success("Сообщение откреплено");
      requestAnimationFrame(() => {
        pinTrackingSuppressedUntilRef.current = 0;
        syncActivePinToScroll();
      });
      return;
    }

    const ok = await pinMessage(msg);
    if (!ok) {
      toast.error("Не удалось закрепить сообщение");
      return;
    }
    const pinnedAt = new Date().toISOString();
    setMessages((prev) => prev.map((m) => (
      String(m.id) === String(msg.id)
        ? { ...m, pinned_at: pinnedAt, pinned_by: user?.id ?? null }
        : m
    )));
    toast.success("Сообщение закреплено");
    // Новый закреп уже в списке: пересчитываем активный после рендера.
    requestAnimationFrame(() => {
      pinTrackingSuppressedUntilRef.current = 0;
      syncActivePinToScroll();
    });
  }, [pins, pinMessage, unpinMessage, setMessages, syncActivePinToScroll, user?.id]);

  /** Клик по плашке: переход к текущему + циклический переход к следующему. */
  const handlePinnedBarActivate = useCallback(() => {
    if (pins.length === 0) return;
    const index = ((activePinIndex % pins.length) + pins.length) % pins.length;
    const pin = pins[index];
    if (pin) void jumpToMessage(String(pin.id));
    setActivePinIndex((current) => (current + 1) % pins.length);
  }, [activePinIndex, jumpToMessage, pins]);

  const handlePinnedSelect = useCallback((msg: Message) => {
    setPinnedListOpen(false);
    const index = pins.findIndex((p) => String(p.id) === String(msg.id));
    if (index >= 0) setActivePinIndex(index);
    void jumpToMessage(String(msg.id));
  }, [jumpToMessage, pins]);

  // ─── Возврат в профиль из мини-плеера ───
  // Трек из профиля не привязан к сообщению: клик по центру капсулы
  // открывает чат, где живёт правая панель, и снова показывает профиль.
  // Если панель уже открыта — просто подсвечиваем плашку трека.
  useEffect(() => {
    const onProfileJump = (event: Event) => {
      const detail = (event as CustomEvent<AudioProfileJumpDetail>).detail;
      if (!detail?.profileUserId) return;

      if (
        activeProfileUserId === detail.profileUserId &&
        (!detail.chatId || detail.chatId === selectedChatId)
      ) {
        requestProfileTrackHighlight(detail.profileUserId);
        return;
      }

      if (detail.chatId && selectedChatId !== detail.chatId) {
        pendingProfileJumpRef.current = detail;
        onOpenChat?.(detail.chatId);
        return;
      }

      if (!selectedChatId) return;
      onOpenRightPanel({
        kind: "user",
        userId: detail.profileUserId,
        chatId: selectedChatId,
      });
    };

    window.addEventListener(AUDIO_PROFILE_JUMP_EVENT, onProfileJump as EventListener);
    return () => window.removeEventListener(AUDIO_PROFILE_JUMP_EVENT, onProfileJump as EventListener);
  }, [
    activeProfileUserId,
    selectedChatId,
    onOpenChat,
    onOpenRightPanel,
  ]);

  useEffect(() => {
    const pending = pendingProfileJumpRef.current;
    if (!pending || !selectedChatId) return;
    if (pending.chatId && pending.chatId !== selectedChatId) return;
    pendingProfileJumpRef.current = null;
    onOpenRightPanel({
      kind: "user",
      userId: pending.profileUserId,
      chatId: selectedChatId,
    });
  }, [selectedChatId, onOpenRightPanel]);

  // ─── Стабильные callbacks для memo(MessageBubble) ───
  // Без useCallback каждая карточка получает новые ссылки на props и
  // ререндерится при вводе текста/скролле/любом обновлении ChatArea.
  const openSenderProfile = useCallback((senderId: string) => {
    if (!selectedChatId) return;
    onOpenRightPanel({
      kind: "user",
      userId: senderId,
      chatId: selectedChatId,
    });
  }, [selectedChatId, onOpenRightPanel]);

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
    if (!selectedChat || !selectedChatId) return;
    onOpenRightPanel(
      selectedChat.type === "group"
        ? { kind: "group", chatId: selectedChatId }
        : { kind: "user", userId: selectedChatId, chatId: selectedChatId },
    );
  }, [selectedChat, selectedChatId, onOpenRightPanel]);

  const handleToggleFullPicker = useCallback(() => {
    if (!selectedChatId) return;
    if (rightPanel?.kind === "media" && rightPanel.chatId === selectedChatId) {
      onCloseRightPanel();
      return;
    }
    onOpenRightPanel({ kind: "media", chatId: selectedChatId });
  }, [selectedChatId, rightPanel, onCloseRightPanel, onOpenRightPanel]);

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
        JSON.stringify(prev.media ?? null) === JSON.stringify(p.avatar_media ?? null) &&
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
        media: p.avatar_media ?? null,
        color: p.avatar_color,
        fallback: (p.display_name || p.username || "?").slice(0, 1).toUpperCase(),
      };
      cache.set(id, next);
      map.set(id, next);
    });
    return map;
  }, [groupSenders, isGroupChat]);

  // Профиль справа: target `{kind:"user"}` покрывает и участника группы,
  // и собеседника DM; `{kind:"group"}` рендерит GroupProfilePanel.
  const { profile: viewedProfile } = useProfileDetails(activeProfileUserId);
  // «Сохранить контакт» в профиле: у участника группы — его id, у DM —
  // id собеседника. Взаимность для групп проверяет сервер.
  const contactTargetId = activeProfileUserId;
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
  // Приоритеты: contextMenu (100) → bgPicker (90) → pinnedList (95).
  // rightPanel (включая медиапикер)/editing/replying/чат регистрируются в app/page.tsx.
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
    if (!pinnedListOpen) return;
    return registerNavLayer({
      id: "chat-pinned-list",
      priority: 95,
      isOpen: () => true,
      close: () => setPinnedListOpen(false),
    });
  }, [pinnedListOpen]);

  useEffect(() => {
    if (!forwardTarget) return;
    return registerNavLayer({
      id: "chat-forward-picker",
      priority: 99,
      isOpen: () => true,
      close: () => {
        // Пока идёт пересылка, системный back не должен терять прогресс.
        if (!forwardBusyRef.current) setForwardTarget(null);
      },
    });
  }, [forwardTarget]);


  // ─── ФАЙЛЫ: upload-стейты + обработчики ───
  const [uploadStates, setUploadStates] = useState<Map<string, UploadUiState>>(new Map());
  const fileHandlesRef = useRef<Map<string, FileUploadHandle>>(new Map());
  // Единый стор черновиков (drag&drop / Cmd+V / меню скрепки / шторка / редактор).
  const {
    drafts: mediaDrafts,
    addFromFiles,
    addFromAssetIds,
    removeDraft: removeMediaDraft,
    clear: clearMediaDrafts,
  } = useMediaDrafts();
  const [mediaPreviewOpen, setMediaPreviewOpen] = useState(false);
  const [attachmentSheetOpen, setAttachmentSheetOpen] = useState(false);
  const mediaTargetChatIdRef = useRef<string | null>(null);
  // Эпохи асинхронных пайплайнов: если шторку/редактор закрыли, пока читались
  // файлы (read_media_asset / декодирование), результат не должен их открывать.
  const mediaEpochRef = useRef(0);
  const attachmentSheetSessionRef = useRef(0);

  const openAttachmentSheet = useCallback(() => {
    attachmentSheetSessionRef.current += 1;
    setAttachmentSheetOpen(true);
  }, []);

  const closeAttachmentSheet = useCallback(() => {
    attachmentSheetSessionRef.current += 1;
    setAttachmentSheetOpen(false);
  }, []);

  // Ресайз через порог 768px: не переносим открытую шторку в desktop-UI.
  useEffect(() => {
    if (!isMobile) closeAttachmentSheet();
  }, [isMobile, closeAttachmentSheet]);

  const otherPartyId = (selectedChat as any)?.other_user_id
    ?? (selectedChat as any)?.peer_id
    ?? (selectedChat as any)?.user_id
    ?? (selectedChat as any)?.participant_id
    ?? selectedChat?.id;

  const onSendFile = (
    file: File,
    targetChatId?: string,
    extra?: {
      width?: number;
      height?: number;
      caption?: string;
      durationMs?: number;
      edited?: boolean;
      quality?: "sd" | "hd" | "original";
      mediaKind?: "image" | "video";
      asDocument?: boolean;
      localPreviewUrl?: string;
      localWidth?: number;
      localHeight?: number;
    },
  ) => {
    if (!user) {
      if (extra?.localPreviewUrl) {
        try { URL.revokeObjectURL(extra.localPreviewUrl); } catch { /* ignore */ }
      }
      return;
    }
    const receiverId = targetChatId ?? otherPartyId ?? selectedChat?.id;
    if (!receiverId) {
      if (extra?.localPreviewUrl) {
        try { URL.revokeObjectURL(extra.localPreviewUrl); } catch { /* ignore */ }
      }
      return;
    }
    if (file.size > MAX_FILE_BYTES) {
      if (extra?.localPreviewUrl) {
        try { URL.revokeObjectURL(extra.localPreviewUrl); } catch { /* ignore */ }
      }
      toast.error(`Файл больше 10 МБ (${(file.size / 1048576).toFixed(1)} МБ)`);
      return;
    }
    // Доп. поля меты (width/height/caption/...) — пробрасываем в JSON content
    // ДО шифрования, в оптимистичный пузырь и в офлайн-очередь.
    const metaExtra: Partial<typeof extra> = {};
    if (Number.isFinite(extra?.width) && (extra!.width as number) > 0) metaExtra.width = Math.round(extra!.width as number);
    if (Number.isFinite(extra?.height) && (extra!.height as number) > 0) metaExtra.height = Math.round(extra!.height as number);
    if (typeof extra?.caption === "string" && extra.caption.length > 0) metaExtra.caption = extra.caption.slice(0, 1024);
    if (Number.isFinite(extra?.durationMs) && (extra!.durationMs as number) > 0) metaExtra.durationMs = Math.round(extra!.durationMs as number);
    if (typeof extra?.edited === "boolean") metaExtra.edited = extra.edited;
    if (extra?.quality === "sd" || extra?.quality === "hd" || extra?.quality === "original") metaExtra.quality = extra.quality;
    if (extra?.mediaKind === "image" || extra?.mediaKind === "video") metaExtra.mediaKind = extra.mediaKind;
    if (typeof extra?.asDocument === "boolean") metaExtra.asDocument = extra.asDocument;
    const previewUrl = extra?.localPreviewUrl;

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
            ...metaExtra,
          }),
          created_at: createdAt,
          status: "sending",
          reply_to_id: replyToId,
          reply_to: replyTo,
          _pending: true,
          _pendingContent: "",
          ...(previewUrl
            ? {
                _localPreviewUrl: previewUrl,
                _localWidth: extra?.localWidth ?? metaExtra.width,
                _localHeight: extra?.localHeight ?? metaExtra.height,
              }
            : {}),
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

      handle.metaPromise.then(async (baseMeta) => {
        const meta = { ...baseMeta, ...metaExtra };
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
            ? {
                ...m,
                id: inserted.id,
                status: "sent" as const,
                _pending: false,
                content: JSON.stringify(meta),
                _localPreviewUrl: undefined,
                _localWidth: undefined,
                _localHeight: undefined,
              }
            : m));
          clearUploadState();
        }
        if (previewUrl) {
          try { URL.revokeObjectURL(previewUrl); } catch { /* ignore */ }
        }
        fileHandlesRef.current.delete(localId);
      }).catch(async (err) => {
        fileHandlesRef.current.delete(localId);

        // Отмена юзером — просто убираем пузырь.
        if (err?.cancelled) {
          if (inView) setMessages(prev => prev.filter(m => m.id !== localId));
          if (previewUrl) {
            try { URL.revokeObjectURL(previewUrl); } catch { /* ignore */ }
          }
          return;
        }

        // Явный отказ сервера (4xx/validation) — ретраить бессмысленно.
        if (isPermanentMediaError(err)) {
          console.error("[FILE] upload rejected by server (permanent):", err);
          if (inView) setUploadStates(prev => new Map(prev).set(localId, { status: "error", loaded: 0, total: 0 }));
          if (previewUrl) {
            try { URL.revokeObjectURL(previewUrl); } catch { /* ignore */ }
          }
          toast.error("Файл отклонён сервером");
          return;
        }

        // Сеть/офлайн/5xx → сообщение НЕ удаляем: pending + очередь.
        console.warn("[QUEUE] file send failed → pending + очередь:", err);
        clearUploadState();
        try {
          const cp = await handle.cipherPromise; // шифротекст готов локально
          const realMeta = makeFileMeta(
            { remotePath: cp.remotePath, nonce: cp.nonce, mime, name: file.name, size: file.size, ...metaExtra },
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
              ...metaExtra,
            },
          } as PendingMessage);
        } catch (e2) {
          console.error("[QUEUE] file queueing failed:", e2);
          if (inView) setUploadStates(prev => new Map(prev).set(localId, { status: "error", loaded: 0, total: 0 }));
          if (previewUrl) {
            try { URL.revokeObjectURL(previewUrl); } catch { /* ignore */ }
          }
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

  // ─── ВЛОЖЕНИЯ (Этап 2): единый пайплайн черновиков ───
  // Все точки входа (меню скрепки, drag&drop, Cmd+V, шторка, камера)
  // сходятся в черновики → MediaPreviewModal; не-медиа уходят файлом как раньше.
  const closeMediaPreview = useCallback((_reason?: string) => {
    mediaEpochRef.current += 1;
    setMediaPreviewOpen(false);
    mediaTargetChatIdRef.current = null;
    clearMediaDrafts();
  }, [clearMediaDrafts]);

  const routeIncomingFiles = async (
    files: File[],
    source: DraftSource,
    targetChatId?: string,
  ) => {
    if (!files.length) return;
    const epoch = mediaEpochRef.current;
    const { media, other } = partitionMediaFiles(files);
    for (const file of other) onSendFile(file, targetChatId);
    if (!media.length) return;
    const res = await addFromFiles(media, source);
    if (epoch !== mediaEpochRef.current) {
      // Редактор закрыли, пока готовились черновики — не воскрешаем его.
      for (const d of res.added) removeMediaDraft(d.draftId);
      return;
    }
    if (res.added.length > 0) {
      mediaTargetChatIdRef.current = targetChatId ?? selectedChat?.id ?? null;
      setMediaPreviewOpen(true);
    }
  };

  const handleSendMediaResults = useCallback((results: EditedMediaItem[], caption: string) => {
    const targetChatId = mediaTargetChatIdRef.current ?? selectedChat?.id;
    results.forEach((item, index) => {
      const file = new File([item.blob], item.file_name, { type: item.mime });
      if (file.size > MAX_FILE_BYTES) {
        toast.error(`${item.file_name}: файл больше 10 МБ`);
        return;
      }
      let localPreviewUrl: string | undefined;
      if (item.kind === "image" || item.kind === "video") {
        try { localPreviewUrl = URL.createObjectURL(item.blob); } catch { localPreviewUrl = undefined; }
      }
      onSendFile(file, targetChatId, {
        width: item.width,
        height: item.height,
        caption: index === 0 ? caption : undefined,
        durationMs: item.durationMs,
        edited: item.edited,
        quality: item.quality,
        mediaKind: item.kind,
        asDocument: item.asDocument,
        localPreviewUrl,
        localWidth: item.width,
        localHeight: item.height,
      });
    });
    closeMediaPreview("sent");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedChat?.id, closeMediaPreview]);

  // Mobile-шторка: «Далее (N)» → читаем выбранные assetId → редактор.
  const handleSheetNext = async (ids: string[]) => {
    if (!ids.length) return;
    const session = attachmentSheetSessionRef.current;
    const res = await addFromAssetIds(ids, "gallery");
    if (session !== attachmentSheetSessionRef.current) {
      for (const d of res.added) removeMediaDraft(d.draftId);
      return;
    }
    if (res.added.length > 0) {
      mediaTargetChatIdRef.current = selectedChat?.id ?? null;
      setMediaPreviewOpen(true);
      closeAttachmentSheet();
    }
  };

  // Mobile-шторка, вкладка File: медиа → черновики → редактор.
  const handleSheetMediaFiles = async (files: File[]) => {
    if (!files.length) return;
    const session = attachmentSheetSessionRef.current;
    const res = await addFromFiles(files, "file");
    if (session !== attachmentSheetSessionRef.current) {
      for (const d of res.added) removeMediaDraft(d.draftId);
      return;
    }
    if (res.added.length > 0) {
      mediaTargetChatIdRef.current = selectedChat?.id ?? null;
      setMediaPreviewOpen(true);
      closeAttachmentSheet();
    }
  };

  // Mobile-шторка: снимок камеры сразу открывает редактор.
  const handleSheetCamera = async (file: File) => {
    const session = attachmentSheetSessionRef.current;
    const res = await addFromFiles([file], "camera");
    if (session !== attachmentSheetSessionRef.current) {
      for (const d of res.added) removeMediaDraft(d.draftId);
      return;
    }
    if (res.added.length > 0) {
      mediaTargetChatIdRef.current = selectedChat?.id ?? null;
      closeAttachmentSheet();
      setMediaPreviewOpen(true);
    }
  };

  // Дополнительные фото в уже открытую модалку (drag&drop / paste).
  const handleModalAddFiles = async (files: File[]) => {
    if (!files.length) return;
    const target = mediaTargetChatIdRef.current ?? selectedChat?.id;
    if (!target) return;
    await routeIncomingFiles(files, "drop", target);
  };

  // Desktop: существующий нативный drag&drop + глобальный Cmd/Ctrl+V.
  const drag = useFileDragDrop({
    enabled: !isMobile && !!user,
    selectedChatId: selectedChat?.id ?? null,
    onSendFiles: (files, chatId) => {
      void routeIncomingFiles(files, "drop", chatId);
    },
    onOpenChat: (id) => onOpenChat?.(id),
  });

  useImagePaste({
    enabled: !isMobile && !!user && !!selectedChat,
    onFiles: (files) => {
      if (!selectedChat) return;
      void routeIncomingFiles(files, "paste", selectedChat.id);
    },
  });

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
    loadingNewerRef.current = false;
    pendingPrependRef.current = null;
    pendingJumpRef.current = null;
    suppressAutoScrollRef.current = false;
    setRenderWindow(null);
    setPinnedListOpen(false);
    setActivePinIndex(0);
    setIsDateIndicatorActive(false);
    setStickyDate(null);
    if (scrollIdleTimerRef.current) {
      clearTimeout(scrollIdleTimerRef.current);
      scrollIdleTimerRef.current = null;
    }
    if (stickyDateRafRef.current != null) {
      cancelAnimationFrame(stickyDateRafRef.current);
      stickyDateRafRef.current = null;
    }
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

    if (suppressAutoScrollRef.current) return;

    // Своё только что отправленное (pending) сообщение всегда показываем:
    // даже если пользователь был выше, пузырь с часиками должен быть виден.
    const lastMsg = messages[messages.length - 1] as Message | undefined;
    if (stickToBottomRef.current || Boolean((lastMsg as any)?._pending)) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messages, visibleCount, renderWindow, selectedChat?.id, historyReady]);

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
    if (!selectedChat || !historyReady || !user?.id) return;
    if (!hasOlderMessages && !hasMoreHistory) return;
    const anchor = topAnchorRef.current;
    const root = scrollRef.current;
    if (!anchor || !root || typeof IntersectionObserver === "undefined") return;

    const io = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        const el = scrollRef.current;
        if (!el || loadingOlderRef.current) return;

        // Локальное окно уже показано полностью — догружаем страницу с сервера
        // по keyset before_seq (limit 50), удерживая позицию скролла.
        if (!hasOlderMessages) {
          if (!hasMoreHistory || !loadOlderMessages) return;
          loadingOlderRef.current = true;
          pendingPrependRef.current = el.scrollHeight - el.scrollTop;
          void loadOlderMessages(selectedChat.id, user.id)
            .then((added) => {
              if (added === 0) {
                pendingPrependRef.current = null;
                loadingOlderRef.current = false;
              }
            })
            .catch(() => {
              pendingPrependRef.current = null;
              loadingOlderRef.current = false;
            });
          return;
        }

        const windowState = renderWindowRef.current;
        if (windowState && windowState.chatId === selectedChat.id) {
          // Окно уже упирается в начало истории — новых строк не будет,
          // иначе observer зациклился бы на пересоздании окна.
          const nextStart = Math.max(0, windowState.start - HISTORY_CHUNK);
          if (nextStart === windowState.start) {
            loadingOlderRef.current = false;
            return;
          }
          loadingOlderRef.current = true;
          pendingPrependRef.current = el.scrollHeight - el.scrollTop;
          setRenderWindow({ ...windowState, start: nextStart });
          return;
        }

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
    // visibleCount/renderWindow: пересоздаём observer после каждого чанка,
    // чтобы догрузить ещё, если якорь всё ещё в зоне видимости.
  }, [
    selectedChat?.id,
    historyReady,
    hasOlderMessages,
    hasMoreHistory,
    loadOlderMessages,
    user?.id,
    messages.length,
    visibleCount,
    renderWindow,
  ]);

  // ─── Подгрузка ВНИЗ после прыжка в середину истории ───
  // Окно остаётся ограниченным, поэтому к концу чата идём короткими
  // чанками из уже загруженного массива. Новые сообщения внизу видны.
  useEffect(() => {
    if (!selectedChat || !historyReady || !hasNewerMessages || !renderWindow) return;
    const anchor = bottomAnchorRef.current;
    const root = scrollRef.current;
    if (!anchor || !root || typeof IntersectionObserver === "undefined") return;

    const io = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        if (loadingNewerRef.current) return;

        const windowState = renderWindowRef.current;
        if (!windowState || windowState.chatId !== selectedChat.id) return;

        const nextEnd = Math.min(messages.length - 1, windowState.end + HISTORY_CHUNK);
        if (nextEnd === windowState.end) {
          loadingNewerRef.current = false;
          return;
        }

        loadingNewerRef.current = true;
        // Догрузка вниз не должна «прыгать» в конец нового чанка:
        // пользователь продолжает скроллить сам, шаг за шагом.
        suppressAutoScrollRef.current = true;
        window.setTimeout(() => {
          suppressAutoScrollRef.current = false;
        }, 120);
        setRenderWindow({ ...windowState, end: nextEnd });
      },
      { root, rootMargin: "0px 0px 300px 0px", threshold: 0 },
    );
    io.observe(anchor);
    return () => io.disconnect();
  }, [
    selectedChat?.id,
    historyReady,
    hasNewerMessages,
    messages.length,
    renderWindow,
  ]);

  useEffect(() => {
    loadingNewerRef.current = false;
  }, [renderWindow?.end, selectedChat?.id]);

  // Если пользователь у нижнего края и пришло новое сообщение — продлеваем
  // окно до конца, чтобы лента не «замирала» в середине истории.
  useEffect(() => {
    if (!renderWindowRef.current || !stickToBottomRef.current) return;
    setRenderWindow((prev) => {
      if (!prev) return prev;
      const end = messages.length - 1;
      return prev.end < end ? { ...prev, end } : prev;
    });
  }, [messages.length]);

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

  const rightPanelMode = layout.panel === "none" ? null : layout.panel;
  const activeRightPanel =
    selectedChat && rightPanel && rightPanel.kind !== "channel" && rightPanel.chatId === selectedChat.id
      ? rightPanel
      : null;
  const activeUserPanel = activeRightPanel?.kind === "user" ? activeRightPanel : null;
  const activeGroupPanel = activeRightPanel?.kind === "group" ? activeRightPanel : null;
  const activeMediaPanel = activeRightPanel?.kind === "media" ? activeRightPanel : null;
  const panelFullscreen = isMobile || layout.mode === "single-profile";

  return (
    <>
      <main
        ref={mainRef}
        inert={desktopChatHidden ? true : undefined}
        aria-hidden={desktopChatHidden ? true : undefined}
        onFocusCapture={() => { chatHadFocusRef.current = true; }}
        onBlurCapture={(event) => {
          const next = event.relatedTarget as Node | null;
          if (next && !mainRef.current?.contains(next)) {
            chatHadFocusRef.current = false;
          }
        }}
        className={cn(
          // Только compositor-свойства: transform + opacity. Никаких height/
          // top/left/margin и фильтров в transition — переход не дёргает layout.
          "flex-col relative z-10 transform-gpu will-change-transform transition-[transform,opacity] duration-300 ease-out bg-black/[0.02] min-h-0 min-w-0 overflow-hidden",
          desktopChatHidden ? "hidden" : "flex flex-1",
          !isMobile && layout.mode === "three-columns" && "min-w-[440px]",
          isMobile && !selectedChat && (activeTab === 'chats' || activeTab === 'community' || activeTab === 'feed') ? "translate-x-full absolute inset-y-0 opacity-0 pointer-events-none" : "translate-x-0 opacity-100 relative"
        )}>
        <ChatHeader
          selectedChat={selectedChat}
          isMobile={isMobile}
          showBack={isMobile || layout.mode === "single-chat"}
          activeMode={activeMode}
          user={user}
          isOnline={selectedChat ? onlineUsers.has(selectedChat.id) : false}
          lastSeenLabel={selectedChat?.last_seen ? formatRelativeTime(selectedChat.last_seen) : null}
          onBack={onBack}
          onOpenProfile={openChatProfile}
          onOpenBgPicker={openBgPicker}
          onClearChat={clearChat}
        />

        <AnimatePresence initial={false}>
          {selectedChat && pins.length > 0 && (
            <PinnedMessagesBar
              key="pinned-bar"
              pins={pins}
              activeIndex={activePinIndex}
              accentColor={accentColor}
              onActivate={handlePinnedBarActivate}
              onOpenList={() => setPinnedListOpen(true)}
              resolveSenderName={isGroupChat ? groupSenderName : undefined}
            />
          )}
        </AnimatePresence>

        {selectedChat && <AudioMiniPlayer />}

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

                    const isHighlighted = highlightedMessageId === String(currentId);

                    return (
                      <div
                        key={safeKey}
                        data-row-kind={
                          !msg.type || msg.type === "text" || msg.type === "call_log" ? "text" : "media"
                        }
                        className={cn(
                          "chat-message-row transition-colors",
                          // Подсветка тянется до краёв контейнера ленты,
                          // а padding сохраняет позицию пузырей.
                          isHighlighted && "chat-message-highlight -mx-3 px-3 md:-mx-12 md:px-12",
                        )}
                        style={{ "--chat-highlight": accentColor } as React.CSSProperties}
                      >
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
                          onOpenForwardSource={onOpenForwardSource}
                          onJumpToMessage={jumpToMessage}
                          resolveSenderName={isGroupChat ? groupSenderName : undefined}
                          isHighlighted={highlightedMessageId === String(currentId)}
                          animateIn={Boolean((msg as any)._pending)}
                          onContextMenu={openMessageContextMenu}
                          uploadState={uploadStates.get(currentId)}
                          onFileOpen={handleFileOpen}
                          onFileCancel={handleFileCancel}
                          onFileResume={handleFileResume}
                          getAudioQueue={getAudioQueue}
                        />
                      </div>
                    );
                  })}
                  {hasNewerMessages && (
                    <div
                      ref={bottomAnchorRef}
                      className="flex items-center justify-center gap-2 py-2 text-[11px] text-muted-foreground/70"
                      aria-hidden="true"
                    >
                      <Loader className="w-3 h-3 animate-spin opacity-60" />
                      Ниже — более новые сообщения
                    </div>
                  )}
                </>
              )}
            </div>
          </div>

          {/* Единая динамическая плашка даты поверх ленты. Лежит вне
              скролл-контейнера, поэтому top-2 — это 8px от низа Header
              (или от плашки закреплённых сообщений, если она открыта).
              pointer-events-none: не мешает кликам по сообщениям и закрепам. */}
          {selectedChat && stickyDate && (
            <div
              aria-hidden="true"
              className={cn(
                "pointer-events-none absolute inset-x-0 top-2 z-20 flex justify-center",
                "transition-opacity duration-300 ease-out",
                isDateIndicatorActive ? "opacity-100" : "opacity-0",
              )}
            >
              <ChatDatePill label={stickyDate.label} />
            </div>
          )}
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
            onSendFile={(file, options) => onSendFile(file, selectedChat?.id, options)}
            onMediaFilesSelected={(files) => {
              void routeIncomingFiles(files, "dialog", selectedChat?.id);
            }}
            onOpenAttachmentSheet={openAttachmentSheet}
            resolveReplySenderName={isGroupChat ? groupSenderName : undefined}
            selectedChat={selectedChat}
            user={user}
            isMobile={isMobile}
            textareaRef={textareaRef}
            isFullPickerOpen={mediaPickerOpen}
            onToggleFullPicker={handleToggleFullPicker}
          />
        )}

        <MediaPreviewModal
          open={mediaPreviewOpen && mediaDrafts.length > 0}
          drafts={mediaDrafts}
          initialIndex={0}
          chatName={selectedChat?.display_name || selectedChat?.username || ""}
          isMobile={isMobile}
          onClose={closeMediaPreview}
          onSend={handleSendMediaResults}
          onAddFiles={handleModalAddFiles}
          externalDragOver={drag.active && drag.overModal}
          onRemoveDraft={removeMediaDraft}
        />

        <AttachmentSheet
          open={attachmentSheetOpen && isMobile}
          isMobile={isMobile}
          onClose={closeAttachmentSheet}
          onSendFile={(file, options) => onSendFile(file, selectedChat?.id, options)}
          onNextAssetIds={handleSheetNext}
          onMediaFilesFromFileTab={handleSheetMediaFiles}
          onCameraCapture={handleSheetCamera}
        />

          <AnimatePresence>
            {drag.active && drag.overChatArea && !drag.overModal && (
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

      {/* Right panel slot: media picker / user profile / group profile */}
      <AnimatePresence mode="wait">
        {selectedChat && rightPanelMode && activeMediaPanel ? (
          <RightPanelShell
            key="media-picker-panel"
            panelKey="media-picker-panel"
            mode={rightPanelMode}
            onClose={onCloseRightPanel}
            panelClass={layout.panelClass}
            fullscreen={panelFullscreen}
            widthCss={layout.profileWidthCss}
          >
            <div className="relative flex h-full min-h-0 w-full flex-col bg-[#0a0a0d]">
              <button onClick={onCloseRightPanel} className="absolute top-4 right-4 w-8 h-8 rounded-full bg-white/10 flex items-center justify-center text-white hover:bg-white/20 transition-colors z-10">
                <X className="w-4 h-4" />
              </button>
              <div className="flex-1 overflow-hidden p-2">
                <MediaPicker
                  onEmojiSelect={(e) => setNewMessage(prev => prev + e)}
                  onStickerSelect={() => {}}
                  onGifSelect={() => {}}
                />
              </div>
            </div>
          </RightPanelShell>
        ) : selectedChat && rightPanelMode && activeUserPanel ? (
          <RightPanelShell
            key="profile-panel"
            panelKey="profile-panel"
            mode={rightPanelMode}
            onClose={onCloseRightPanel}
            panelClass={layout.panelClass}
            fullscreen={panelFullscreen}
            widthCss={layout.profileWidthCss}
          >
            {/* Профиль участника/собеседника. Пока данные грузятся — спиннер. */}
            {viewedProfile && viewedProfile.id === activeUserPanel.userId ? (
              <ProfileViewPanel
                profile={{
                  ...viewedProfile,
                  is_online: onlineUsers.has(activeUserPanel.userId),
                  last_seen_label: formatRelativeTime(selectedChat.lastMessageTime || new Date().toISOString()),
                }}
                isOwn={activeUserPanel.userId === user?.id}
                onClose={onCloseRightPanel}
                chatId={selectedChat.id}
                variant={layout.panel === "fill" ? "wide" : "column"}
                onMuteToggle={() => {}}
                isContact={isContact}
                contactBusy={contactSaving}
                onToggleContact={toggleContact}
                onCall={() => onCall(false)}
                onVideoCall={() => onCall(true)}
                onBlock={async () => {
                  await supabase.from("blocks").insert({ blocker_id: user?.id, blocked_id: activeUserPanel.userId });
                }}
                onReport={() => {}}
                onClearHistory={
                  !isGroupChat && activeUserPanel.userId === selectedChat.id
                    ? async () => {
                        if (user) {
                          await supabase.from("messages").delete().or(
                            `and(sender_id.eq.${user.id},receiver_id.eq.${selectedChat.id}),and(sender_id.eq.${selectedChat.id},receiver_id.eq.${user.id})`
                          );
                          setMessages([]);
                        }
                      }
                    : () => {}
                }
              />
            ) : (
              <div className="flex-1 flex items-center justify-center">
                <Loader className="w-6 h-6 text-zinc-500 animate-spin" />
              </div>
            )}
          </RightPanelShell>
        ) : selectedChat && rightPanelMode && activeGroupPanel && isGroupChat ? (
          <RightPanelShell
            key="group-profile-panel"
            panelKey="group-profile-panel"
            mode={rightPanelMode}
            onClose={onCloseRightPanel}
            panelClass={layout.panelClass}
            fullscreen={panelFullscreen}
            widthCss={layout.profileWidthCss}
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
              onClose={onCloseRightPanel}
            />
          </RightPanelShell>
        ) : null}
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

      {selectedChat && (
        <PinnedMessagesModal
          open={pinnedListOpen}
          pins={pins}
          accentColor={accentColor}
          onClose={() => setPinnedListOpen(false)}
          onSelect={handlePinnedSelect}
          onUnpin={(msg) => { void handlePinToggle(msg); }}
          resolveSenderName={isGroupChat ? groupSenderName : undefined}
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
        onForward={onForwardMessage ? (msg) => setForwardTarget(msg as Message) : undefined}
        onPin={(msg) => { void handlePinToggle(msg as Message); }}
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

      <ForwardChatPicker
        open={Boolean(forwardTarget) && Boolean(onForwardMessage)}
        chats={chats}
        busyChatId={forwardBusyChatId}
        onSelect={(chat) => { void handleForwardSelect(chat); }}
        onClose={() => {
          if (!forwardBusyRef.current) setForwardTarget(null);
        }}
      />
    </>
  );
}