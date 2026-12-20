"use client";

/**
 * ChannelProfilePanel — профиль публичного канала (главная панель).
 *
 * Всегда живёт внутри RightPanelShell: корень `h-full w-full` без `fixed
 * inset-0`, ширину и safe-area задаёт слот раскладки.
 *
 * СТРУКТУРА ПАПКИ:
 *   channel-profile-panel.tsx  ← главная панель (этот файл)
 *   channel-avatar.tsx         ChannelAvatar + SubscriberAvatar
 *   screen-shell.tsx           ScreenShell / SectionTitle / ScreenRow
 *   lib/channel-profile-utils  типы, плюрализация, фон, галерея
 *   screens/                   редактор, фото, текст, поиск
 *   tabs/                      Медиа / Файлы / Ссылки / Подписчики
 *   dialogs/                   подтверждение вводом названия
 *
 * НАВИГАЦИЯ — стек: openScreen() кладёт экран, back() снимает верхний.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { toast } from "sonner";
import {
  TbArrowLeft,
  TbBell,
  TbBellOff,
  TbPencil,
  TbSearch,
  TbShare2,
  TbUserMinus,
  TbUserPlus,
} from "react-icons/tb";
import { cn } from "@/lib/utils";
import { registerNavLayer } from "@/lib/back-nav";
import { supabase } from "@/lib/supabase";
import {
  CHANNEL_MEDIA_BUCKET,
  getChannelClient,
  uploadChannelAvatar,
  type Channel,
  type ChannelBan,
  type ChannelSubscriber,
} from "@/lib/channel-api";
import { useChannelRole } from "@/hooks/echo/use-channel-role";
import { useChannelGallery } from "@/hooks/echo/use-channel-gallery";
import {
  useChannelSubscribers,
  type SubscriberListMode,
} from "@/hooks/echo/use-channel-subscribers";
import { ChannelAvatar } from "./channel-avatar";
import { ScreenDirectionContext } from "./screen-shell";
import { ChannelEditorScreen } from "./screens/channel-editor-screen";
import { AvatarEditorScreen } from "./screens/avatar-editor-screen";
import { TextEditorScreen } from "./screens/text-editor-screen";
import { SearchScreen } from "./screens/search-screen";
import { MediaTab } from "./tabs/media-tab";
import { FilesTab } from "./tabs/files-tab";
import { LinksTab } from "./tabs/links-tab";
import { SubscribersTab } from "./tabs/subscribers-tab";
import { ConfirmNameDialog } from "./dialogs/confirm-name-dialog";
import {
  channelBgPreset,
  channelErrorMessage,
  channelShareUrl,
  formatPosts,
  formatSubscribers,
  type ChannelDraftState,
  type ChannelPanelScreen,
  type ChannelTab,
} from "./lib/channel-profile-utils";

export interface ChannelProfilePanelProps {
  channel: Channel;
  /** id зрителя для определения роли (owner/admin/editor). */
  viewerId?: string | null;
  isSubscribed: boolean;
  isMuted: boolean;
  onClose: () => void;
  onSubscribe: (channelId: string) => Promise<void>;
  onUnsubscribe: (channelId: string) => Promise<void>;
  onToggleMute: (channelId: string, muted: boolean) => Promise<void>;
  /** После PATCH: обновить selectedChannel и запись в списке. */
  onChannelUpdated?: (channel: Channel) => void;
  /** После DELETE: закрыть панель/канал и убрать из списка. */
  onChannelDeleted?: () => void;
}

type ChannelDialog = "unsubscribe" | "delete" | "kick" | "ban";

function requireChannelClient() {
  const client = getChannelClient();
  if (!client) throw new Error("Сервис каналов не подключён");
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    throw new Error("Нет подключения к интернету");
  }
  return client;
}

export function ChannelProfilePanel({
  channel,
  viewerId = null,
  isSubscribed,
  isMuted,
  onClose,
  onSubscribe,
  onUnsubscribe,
  onToggleMute,
  onChannelUpdated,
  onChannelDeleted,
}: ChannelProfilePanelProps) {
  const { isOwner, canManage } = useChannelRole(channel, viewerId ?? null);

  const [tab, setTab] = useState<ChannelTab>("media");
  const [stack, setStack] = useState<ChannelPanelScreen[]>([]);
  const [dir, setDir] = useState(1);
  const [dialog, setDialog] = useState<ChannelDialog | null>(null);
  const [dialogTarget, setDialogTarget] = useState<ChannelSubscriber | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [countDelta, setCountDelta] = useState(0);
  const [subMode, setSubMode] = useState<SubscriberListMode>("subscribers");
  const [subQuery, setSubQuery] = useState("");
  const [avatarOverride, setAvatarOverride] = useState<
    Pick<Channel, "avatar_url" | "avatar_path" | "avatar_mime"> | null
  >(null);
  const [draft, setDraft] = useState<ChannelDraftState>({
    name: channel.name,
    description: channel.description ?? "",
    avatarPreview: null,
  });

  const channelRef = useRef(channel);
  channelRef.current = channel;
  const prevCountRef = useRef(channel.subscribers_count);

  const current = stack.length ? stack[stack.length - 1] : null;
  const activeTab: ChannelTab = tab === "subscribers" && !canManage ? "media" : tab;

  const patchDraft = useCallback((patch: Partial<ChannelDraftState>) => {
    setDraft((prev) => ({ ...prev, ...patch }));
  }, []);

  // Смена канала: сбрасываем локальное состояние панели.
  useEffect(() => {
    const next = channelRef.current;
    setDraft({ name: next.name, description: next.description ?? "", avatarPreview: null });
    setAvatarOverride(null);
    setStack([]);
    setDir(1);
    setDialog(null);
    setDialogTarget(null);
    setTab("media");
    setCollapsed(false);
    setCountDelta(0);
    setSubMode("subscribers");
    setSubQuery("");
    prevCountRef.current = next.subscribers_count;
  }, [channel.id]);

  // Внешнее обновление названия/описания (после PATCH или из родителя).
  // avatarPreview не трогаем, чтобы не затереть превью во время загрузки.
  useEffect(() => {
    setDraft((prev) => ({
      ...prev,
      name: channel.name,
      description: channel.description ?? "",
    }));
  }, [channel.name, channel.description]);

  // Родитель обновил счётчик (refreshChannels/getChannel) — сбрасываем
  // оптимистичную дельту, чтобы не уменьшить количество дважды.
  useEffect(() => {
    if (prevCountRef.current !== channel.subscribers_count) {
      prevCountRef.current = channel.subscribers_count;
      setCountDelta(0);
    }
  }, [channel.subscribers_count]);

  const back = useCallback(() => {
    setDir(-1);
    setStack((prev) => prev.slice(0, -1));
  }, []);

  const openScreen = useCallback((screen: ChannelPanelScreen) => {
    setDir(1);
    setStack((prev) => [...prev, screen]);
  }, []);

  const closeDialog = useCallback(() => {
    setDialog(null);
    setDialogTarget(null);
  }, []);

  // ─── BACK-NAV: внутренний стек панели ───
  useEffect(() => {
    if (!current) return;
    return registerNavLayer({
      id: "channel-profile-screen",
      priority: 85,
      isOpen: () => true,
      close: back,
    });
  }, [current, back]);

  useEffect(() => {
    if (!dialog) return;
    return registerNavLayer({
      id: "channel-profile-dialog",
      priority: 105,
      isOpen: () => true,
      close: closeDialog,
    });
  }, [dialog, closeDialog]);

  const viewChannel = useMemo<Channel>(
    () => (avatarOverride ? { ...channel, ...avatarOverride } : channel),
    [channel, avatarOverride],
  );

  const displaySubscribers = Math.max(
    0,
    (Number(channel.subscribers_count) || 0) + countDelta,
  );

  const handleCountChange = useCallback((delta: number) => {
    setCountDelta((prev) => prev + delta);
  }, []);

  // ─── Данные вкладок ───
  const galleryEnabled = current === "search" || activeTab !== "subscribers";
  const gallery = useChannelGallery(channel.id, galleryEnabled);
  const subscribersApi = useChannelSubscribers(
    channel.id,
    canManage && activeTab === "subscribers",
    { mode: subMode, query: subQuery, onCountChange: handleCountChange },
  );

  // ─── Ссылка на канал ───
  const handleShareLink = async (mode: "copy" | "share" = "copy") => {
    const url = channelShareUrl(channel.username);
    if (
      mode === "share" &&
      typeof navigator !== "undefined" &&
      typeof navigator.share === "function"
    ) {
      try {
        await navigator.share({ title: channel.name, text: channel.name, url });
        return;
      } catch (e: any) {
        if (e?.name === "AbortError") return;
      }
    }
    try {
      if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
        throw new Error("clipboard unavailable");
      }
      await navigator.clipboard.writeText(url);
      toast.success("Ссылка скопирована");
    } catch {
      toast.error("Не удалось скопировать ссылку");
    }
  };

  // ─── Быстрые действия ───
  const handleSubscribeToggle = async () => {
    if (busy) return;
    try {
      requireChannelClient();
    } catch (e) {
      toast.error(channelErrorMessage(e));
      return;
    }
    setBusy(true);
    try {
      if (isSubscribed) {
        await onUnsubscribe(channel.id);
        toast.success("Вы отписались от канала");
      } else {
        await onSubscribe(channel.id);
        toast.success("Вы подписались на канал");
      }
    } catch (e) {
      toast.error(channelErrorMessage(e, "Не удалось изменить подписку"));
    } finally {
      setBusy(false);
    }
  };

  const handleUnsubscribeConfirm = async () => {
    if (busy) return;
    try {
      requireChannelClient();
    } catch (e) {
      toast.error(channelErrorMessage(e));
      return;
    }
    setBusy(true);
    try {
      await onUnsubscribe(channel.id);
      closeDialog();
      toast.success("Вы отписались от канала");
    } catch (e) {
      toast.error(channelErrorMessage(e, "Не удалось отписаться от канала"));
    } finally {
      setBusy(false);
    }
  };

  const handleMuteToggle = async () => {
    if (busy || !isSubscribed) return;
    try {
      requireChannelClient();
    } catch (e) {
      toast.error(channelErrorMessage(e));
      return;
    }
    setBusy(true);
    try {
      await onToggleMute(channel.id, !isMuted);
    } catch (e) {
      toast.error(channelErrorMessage(e, "Не удалось изменить уведомления"));
    } finally {
      setBusy(false);
    }
  };

  // ─── Редактор канала ───
  const handleSaveName = async (value: string) => {
    if (busy) throw new Error("Дождитесь завершения операции");
    const clean = value.trim().slice(0, 64);
    if (!clean) {
      toast.error("Название не может быть пустым");
      throw new Error("Название не может быть пустым");
    }
    let client;
    try {
      client = requireChannelClient();
    } catch (e) {
      toast.error(channelErrorMessage(e));
      throw e;
    }
    setBusy(true);
    try {
      const result = await client.updateChannel(channel.id, { name: clean });
      patchDraft({ name: result.name || clean });
      onChannelUpdated?.(result);
      toast.success("Название обновлено");
      back();
    } catch (e) {
      toast.error(channelErrorMessage(e, "Не удалось обновить название"));
      throw e;
    } finally {
      setBusy(false);
    }
  };

  const handleSaveDescription = async (value: string) => {
    if (busy) throw new Error("Дождитесь завершения операции");
    const clean = value.trim();
    let client;
    try {
      client = requireChannelClient();
    } catch (e) {
      toast.error(channelErrorMessage(e));
      throw e;
    }
    setBusy(true);
    try {
      const result = await client.updateChannel(channel.id, {
        description: clean || null,
      });
      patchDraft({ description: result.description ?? clean });
      onChannelUpdated?.(result);
      toast.success("Описание обновлено");
      back();
    } catch (e) {
      toast.error(channelErrorMessage(e, "Не удалось обновить описание"));
      throw e;
    } finally {
      setBusy(false);
    }
  };

  const handleSaveAvatar = async (file: File) => {
    if (busy) throw new Error("Дождитесь завершения операции");
    let client;
    try {
      client = requireChannelClient();
    } catch (e) {
      toast.error(channelErrorMessage(e));
      throw e;
    }
    setBusy(true);
    try {
      const oldPath = viewChannel.avatar_path;
      const uploaded = await uploadChannelAvatar(file);
      const result = await client.updateChannel(channel.id, {
        avatar_path: uploaded.avatar_path,
        avatar_mime: uploaded.avatar_mime,
        avatar_url: null,
      });
      if (oldPath && oldPath !== uploaded.avatar_path) {
        try {
          await supabase.storage.from(CHANNEL_MEDIA_BUCKET).remove([oldPath]);
        } catch (e) {
          console.warn("[CHANNEL-PROFILE] old avatar cleanup failed:", e);
        }
      }
      setAvatarOverride({
        avatar_url: result.avatar_url ?? null,
        avatar_path: result.avatar_path ?? uploaded.avatar_path,
        avatar_mime: result.avatar_mime ?? uploaded.avatar_mime,
      });
      patchDraft({ avatarPreview: null });
      onChannelUpdated?.(result);
      toast.success("Фото канала обновлено");
    } catch (e) {
      toast.error(channelErrorMessage(e, "Не удалось обновить фото канала"));
      throw e;
    } finally {
      setBusy(false);
    }
  };

  const handleRemoveAvatar = async () => {
    if (busy) throw new Error("Дождитесь завершения операции");
    let client;
    try {
      client = requireChannelClient();
    } catch (e) {
      toast.error(channelErrorMessage(e));
      throw e;
    }
    setBusy(true);
    try {
      const oldPath = viewChannel.avatar_path;
      const result = await client.updateChannel(channel.id, {
        avatar_path: null,
        avatar_mime: null,
        avatar_url: null,
      });
      if (oldPath) {
        try {
          await supabase.storage.from(CHANNEL_MEDIA_BUCKET).remove([oldPath]);
        } catch (e) {
          console.warn("[CHANNEL-PROFILE] avatar cleanup failed:", e);
        }
      }
      setAvatarOverride({ avatar_url: null, avatar_path: null, avatar_mime: null });
      patchDraft({ avatarPreview: null });
      onChannelUpdated?.(result);
      toast.success("Фото канала удалено");
    } catch (e) {
      toast.error(channelErrorMessage(e, "Не удалось удалить фото канала"));
      throw e;
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async () => {
    if (!isOwner || busy) return;
    let client;
    try {
      client = requireChannelClient();
    } catch (e) {
      toast.error(channelErrorMessage(e));
      return;
    }
    setBusy(true);
    try {
      await client.deleteChannel(channel.id);
      closeDialog();
      toast.success("Канал удалён");
      if (onChannelDeleted) onChannelDeleted();
      else onClose();
    } catch (e) {
      toast.error(channelErrorMessage(e, "Не удалось удалить канал"));
    } finally {
      setBusy(false);
    }
  };

  const handleOpenSubscribers = () => {
    setDir(-1);
    setStack([]);
    setSubMode("subscribers");
    setSubQuery("");
    setTab("subscribers");
  };

  // ─── Модерация подписчиков ───
  const handleKick = async () => {
    const target = dialogTarget;
    if (!target || busy || subscribersApi.busyId) return;
    try {
      await subscribersApi.kick(target.user_id);
      closeDialog();
      toast.success("Подписчик исключён");
    } catch (e) {
      toast.error(channelErrorMessage(e, "Не удалось исключить подписчика"));
    }
  };

  const handleBan = async () => {
    const target = dialogTarget;
    if (!target || busy || subscribersApi.busyId) return;
    try {
      await subscribersApi.ban(target.user_id);
      closeDialog();
      toast.success("Подписчик забанен");
    } catch (e) {
      toast.error(channelErrorMessage(e, "Не удалось забанить подписчика"));
    }
  };

  const handleUnban = async (ban: ChannelBan) => {
    if (subscribersApi.busyId) return;
    try {
      await subscribersApi.unban(ban.user_id);
      toast.success("Пользователь разбанен");
    } catch (e) {
      toast.error(channelErrorMessage(e, "Не удалось разбанить пользователя"));
    }
  };

  const tabs: { id: ChannelTab; label: string }[] = [
    { id: "media", label: "Медиа" },
    { id: "files", label: "Файлы" },
    { id: "links", label: "Ссылки" },
    ...(canManage ? [{ id: "subscribers" as ChannelTab, label: "Подписчики" }] : []),
  ];

  const targetHandle = dialogTarget
    ? dialogTarget.username
      ? `@${dialogTarget.username}`
      : dialogTarget.display_name || "пользователя"
    : "";
  const dialogBusy = busy || Boolean(subscribersApi.busyId);

  return (
    <ScreenDirectionContext.Provider value={dir}>
      <div className="relative flex h-full w-full min-h-0 flex-col overflow-hidden bg-background text-foreground">
        <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
          {/* плавающие кнопки поверх баннера */}
          <div className="pointer-events-none absolute inset-x-0 top-0 z-20 flex items-start justify-between p-4">
            <motion.button
              type="button"
              whileTap={{ scale: 0.9 }}
              onClick={onClose}
              aria-label="Закрыть профиль канала"
              className="pointer-events-auto grid h-9 w-9 place-items-center rounded-full bg-black/40 backdrop-blur-md transition hover:bg-black/55"
            >
              <TbArrowLeft size={18} />
            </motion.button>
            {canManage && (
              <motion.button
                type="button"
                whileTap={{ scale: 0.9 }}
                onClick={() => openScreen("editor")}
                title="Редактировать"
                aria-label="Редактировать канал"
                className="pointer-events-auto grid h-9 w-9 place-items-center rounded-full bg-black/40 backdrop-blur-md transition hover:bg-black/55"
              >
                <TbPencil size={16} />
              </motion.button>
            )}
          </div>

          {/* контент панели */}
          <div
            className="scrollbar-hide min-h-0 flex-1 overflow-y-auto overscroll-contain"
            onScroll={(e) => setCollapsed(e.currentTarget.scrollTop > 48)}
          >
            <motion.div
              animate={{ height: collapsed ? 190 : 280 }}
              transition={{ type: "spring", stiffness: 260, damping: 30 }}
              className={cn("relative w-full shrink-0", channelBgPreset(channel.id))}
            >
              <div className="absolute inset-x-0 bottom-0 h-16 bg-gradient-to-t from-black/45 to-transparent" />
            </motion.div>

            <div className="relative -mt-12 mx-auto w-full max-w-[560px] px-5 pb-8">
              <ChannelAvatar
                channel={viewChannel}
                preview={draft.avatarPreview}
                size={84}
                className="rounded-[24px] shadow-xl ring-4 ring-background"
              />
              <h1 className="mt-3 truncate text-[20px] font-bold">{draft.name}</h1>
              <p className="mt-1 text-[12px] text-muted-foreground">
                {formatSubscribers(displaySubscribers)} · {formatPosts(channel.posts_count)}
              </p>
              {channel.username && (
                <motion.button
                  type="button"
                  whileTap={{ scale: 0.97 }}
                  onClick={() => void handleShareLink("copy")}
                  title="Скопировать ссылку на канал"
                  className="mt-2.5 inline-flex items-center gap-1.5 rounded-full bg-white/5 px-3 py-1 text-[12px] font-medium text-muted-foreground transition hover:bg-white/10"
                >
                  @{channel.username}
                  <TbShare2 size={12} />
                </motion.button>
              )}
              {draft.description && (
                <p className="mt-3 whitespace-pre-wrap break-words text-[13px] leading-relaxed text-muted-foreground">
                  {draft.description}
                </p>
              )}

              {/* быстрые действия */}
              <div className="mt-4 flex gap-1 rounded-[20px] bg-muted p-1.5">
                <QuickAction
                  icon={isMuted ? <TbBell size={20} /> : <TbBellOff size={20} />}
                  label={isMuted ? "Включить звук" : "Без звука"}
                  disabled={!isSubscribed || busy}
                  onClick={() => void handleMuteToggle()}
                />
                <QuickAction
                  icon={<TbShare2 size={20} />}
                  label="Поделиться"
                  onClick={() => void handleShareLink("share")}
                />
                <QuickAction
                  icon={<TbSearch size={20} />}
                  label="Поиск"
                  onClick={() => openScreen("search")}
                />
                {isSubscribed ? (
                  <QuickAction
                    danger
                    icon={<TbUserMinus size={20} />}
                    label="Отписаться"
                    disabled={busy}
                    onClick={() => {
                      setDialogTarget(null);
                      setDialog("unsubscribe");
                    }}
                  />
                ) : (
                  <QuickAction
                    primary
                    icon={<TbUserPlus size={20} />}
                    label="Подписаться"
                    disabled={busy}
                    onClick={() => void handleSubscribeToggle()}
                  />
                )}
              </div>

              {/* вкладки */}
              <div
                role="tablist"
                className="mt-4 flex gap-1 rounded-[20px] bg-muted p-1"
              >
                {tabs.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    role="tab"
                    aria-selected={activeTab === item.id}
                    onClick={() => setTab(item.id)}
                    className={cn(
                      "flex-1 rounded-2xl px-1 py-2 text-[12px] font-semibold transition",
                      activeTab === item.id
                        ? "bg-white/10 text-foreground"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {item.label}
                  </button>
                ))}
              </div>

              {/* содержимое вкладки */}
              <div className="mt-3">
                {activeTab === "media" && (
                  <MediaTab
                    media={gallery.media}
                    loading={gallery.loading}
                    loadingMore={gallery.loadingMore}
                    error={gallery.error}
                    hasMore={gallery.hasMore}
                    onLoadMore={gallery.loadMore}
                    onRetry={gallery.refresh}
                  />
                )}
                {activeTab === "files" && (
                  <FilesTab
                    files={gallery.files}
                    loading={gallery.loading}
                    loadingMore={gallery.loadingMore}
                    error={gallery.error}
                    hasMore={gallery.hasMore}
                    onLoadMore={gallery.loadMore}
                    onRetry={gallery.refresh}
                  />
                )}
                {activeTab === "links" && (
                  <LinksTab
                    links={gallery.links}
                    loading={gallery.loading}
                    loadingMore={gallery.loadingMore}
                    error={gallery.error}
                    hasMore={gallery.hasMore}
                    onLoadMore={gallery.loadMore}
                    onRetry={gallery.refresh}
                  />
                )}
                {activeTab === "subscribers" && canManage && (
                  <SubscribersTab
                    mode={subMode}
                    onModeChange={setSubMode}
                    query={subQuery}
                    onQueryChange={setSubQuery}
                    subscribers={subscribersApi.subscribers}
                    bans={subscribersApi.bans}
                    subscribersTotal={displaySubscribers}
                    loading={subscribersApi.loading}
                    loadingMore={subscribersApi.loadingMore}
                    error={subscribersApi.error}
                    hasMore={subscribersApi.hasMore}
                    busyId={subscribersApi.busyId}
                    viewerId={viewerId}
                    onLoadMore={subscribersApi.loadMore}
                    onRetry={subscribersApi.refetch}
                    onKick={(subscriber) => {
                      setDialogTarget(subscriber);
                      setDialog("kick");
                    }}
                    onBan={(subscriber) => {
                      setDialogTarget(subscriber);
                      setDialog("ban");
                    }}
                    onUnban={(ban) => void handleUnban(ban)}
                  />
                )}
              </div>
            </div>
          </div>

          {/* ─── экраны (стек) ─── */}
          <AnimatePresence custom={dir}>
            {current === "editor" && (
              <ChannelEditorScreen
                channel={viewChannel}
                draft={draft}
                isOwner={isOwner}
                subscriberCount={displaySubscribers}
                onBack={back}
                onNavigate={openScreen}
                onOpenSubscribers={handleOpenSubscribers}
                onRequestDelete={() => {
                  setDialogTarget(null);
                  setDialog("delete");
                }}
              />
            )}
            {current === "avatar" && (
              <AvatarEditorScreen
                channel={viewChannel}
                draft={draft}
                onBack={back}
                onPatch={patchDraft}
                onSaveAvatar={handleSaveAvatar}
                onRemoveAvatar={handleRemoveAvatar}
              />
            )}
            {current === "name" && (
              <TextEditorScreen
                title="Название канала"
                value={draft.name}
                placeholder="Название канала"
                maxLength={64}
                onBack={back}
                onSubmit={handleSaveName}
              />
            )}
            {current === "description" && (
              <TextEditorScreen
                title="Описание"
                value={draft.description}
                placeholder="Расскажи, о чём канал"
                multiline
                maxLength={512}
                allowEmpty
                submitLabel="Готово"
                onBack={back}
                onSubmit={handleSaveDescription}
              />
            )}
            {current === "search" && (
              <SearchScreen
                posts={gallery.posts}
                loading={gallery.loading}
                loadingMore={gallery.loadingMore}
                error={gallery.error}
                hasMore={gallery.hasMore}
                onLoadMore={gallery.loadMore}
                onRefresh={gallery.refresh}
                onBack={back}
              />
            )}
          </AnimatePresence>

          {/* ─── диалоги ─── */}
          <AnimatePresence>
            {dialog === "unsubscribe" && (
              <ConfirmNameDialog
                title="Отписаться от канала?"
                description="Ты сможешь подписаться снова в любой момент."
                expectedName={null}
                confirmLabel="Отписаться"
                danger
                busy={busy}
                onConfirm={() => void handleUnsubscribeConfirm()}
                onCancel={closeDialog}
              />
            )}
            {dialog === "delete" && (
              <ConfirmNameDialog
                title="Удалить канал?"
                description={`Посты, подписчики и история исчезнут для всех. Для подтверждения введи название канала «${draft.name}».`}
                expectedName={draft.name}
                confirmLabel="Удалить"
                danger
                busy={busy}
                onConfirm={() => void handleDelete()}
                onCancel={closeDialog}
              />
            )}
            {dialog === "kick" && dialogTarget && (
              <ConfirmNameDialog
                title={`Исключить ${targetHandle}?`}
                description="Он сможет подписаться снова."
                expectedName={null}
                confirmLabel="Исключить"
                danger
                busy={dialogBusy}
                onConfirm={() => void handleKick()}
                onCancel={closeDialog}
              />
            )}
            {dialog === "ban" && dialogTarget && (
              <ConfirmNameDialog
                title={`Забанить ${targetHandle}?`}
                description="Он не сможет подписаться снова."
                expectedName={null}
                confirmLabel="Забанить"
                danger
                busy={dialogBusy}
                onConfirm={() => void handleBan()}
                onCancel={closeDialog}
              />
            )}
          </AnimatePresence>
        </div>
      </div>
    </ScreenDirectionContext.Provider>
  );
}

function QuickAction({
  icon,
  label,
  onClick,
  danger,
  primary,
  disabled,
}: {
  icon: ReactNode;
  label: string;
  onClick: () => void;
  danger?: boolean;
  primary?: boolean;
  disabled?: boolean;
}) {
  return (
    <motion.button
      type="button"
      whileTap={disabled ? undefined : { scale: 0.96 }}
      onClick={onClick}
      disabled={disabled}
      className={cn(
        "flex min-w-0 flex-1 flex-col items-center gap-1.5 rounded-2xl px-1 py-2.5 transition disabled:pointer-events-none disabled:opacity-40",
        danger
          ? "text-red-400 hover:bg-red-500/10"
          : primary
            ? "text-primary hover:bg-primary/10"
            : "hover:bg-white/5",
      )}
    >
      {icon}
      <span className="max-w-full truncate whitespace-nowrap text-[10px] font-medium leading-none">
        {label}
      </span>
    </motion.button>
  );
}
