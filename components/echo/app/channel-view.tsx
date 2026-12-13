"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { toast } from "sonner";
import {
  TbArrowLeft as ArrowLeft,
  TbSpeakerphone as ChannelIcon,
  TbUsers as Users,
  TbLoader2 as Loader,
  TbRefresh as Refresh,
  TbBell as Bell,
  TbBellOff as BellOff,
  TbX as X,
} from "react-icons/tb";
import { cn, safeChar } from "@/lib/utils";
import { registerNavLayer } from "@/lib/back-nav";
import { supabase } from "@/lib/supabase";
import {
  channelAvatarUrl,
  getChannelClient,
  type Channel,
  type ChannelPost,
} from "@/lib/channel-api";
import { useChannelPosts } from "@/hooks/echo/use-channel-posts";
import { ChannelPostCard } from "./channel-post";
import { ChannelComposer } from "./channel-composer";
import type { Chat, ConnectionStatus, UserProfile } from "@/hooks/echo/types";

export interface ChannelHint {
  channelId: string;
  seqId: number;
  nonce: number;
}

export interface ChannelViewProps {
  user: UserProfile | null;
  channel: Channel;
  chats: Chat[];
  isMobile: boolean;
  connectionStatus: ConnectionStatus;
  isSubscribed: boolean;
  hint: ChannelHint | null;
  reconnectNonce: number;
  onBack: () => void;
  onSubscribe: (channelId: string) => Promise<void>;
  onUnsubscribe: (channelId: string) => Promise<void>;
  onRead?: (channelId: string, seq: number) => void;
  onForward: (post: ChannelPost, targetChatId: string) => Promise<void>;
}

type ChannelRole = "owner" | "admin" | "editor" | null;

/**
 * Экран публичного канала.
 *
 * Полностью изолирован от E2E: ни один путь здесь не вызывает
 * `crypto_encrypt`/`crypto_decrypt` и не читает `nonce`.
 */
export function ChannelView({
  user,
  channel,
  chats,
  isMobile,
  connectionStatus,
  isSubscribed,
  hint,
  reconnectNonce,
  onBack,
  onSubscribe,
  onUnsubscribe,
  onRead,
  onForward,
}: ChannelViewProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const topSentinelRef = useRef<HTMLDivElement>(null);
  const [role, setRole] = useState<ChannelRole>(channel.owner_id && channel.owner_id === user?.id ? "owner" : null);
  const [subscribeBusy, setSubscribeBusy] = useState(false);
  const [forwardPost, setForwardPost] = useState<ChannelPost | null>(null);
  const [forwardBusyId, setForwardBusyId] = useState<string | null>(null);
  // Порталы в body (вне transform-контекста чата): только после монтирования.
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  // BACK-NAV: системный back сначала закрывает выбор чата для пересылки.
  useEffect(() => {
    if (!forwardPost) return;
    return registerNavLayer({
      id: "channel-forward-picker",
      priority: 100,
      isOpen: () => true,
      close: () => {
        if (!forwardBusyId) setForwardPost(null);
      },
    });
  }, [forwardBusyId, forwardPost]);

  const scrollToBottom = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, []);

  const {
    posts,
    loading,
    loadingOlder,
    hasMore,
    publishing,
    error,
    loadOlder,
    applyHint,
    syncAfterReconnect,
    publish,
    refresh,
  } = useChannelPosts(channel, { onPublished: () => requestAnimationFrame(scrollToBottom) });

  // ── WS hint / reconnect → добор через after_seq ──
  useEffect(() => {
    if (!hint || hint.channelId !== channel.id) return;
    applyHint(hint.seqId);
  }, [hint, channel.id, applyHint]);

  useEffect(() => {
    if (reconnectNonce === 0) return;
    syncAfterReconnect();
  }, [reconnectNonce, syncAfterReconnect]);

  // ── Роль в канале (composer только для админов) ──
  useEffect(() => {
    let cancelled = false;
    if (channel.owner_id && channel.owner_id === user?.id) {
      setRole("owner");
      return;
    }
    setRole(null);
    if (!user?.id) return;
    (async () => {
      try {
        const { data } = await supabase
          .from("channel_admins")
          .select("role")
          .eq("channel_id", channel.id)
          .eq("user_id", user.id)
          .maybeSingle();
        if (!cancelled) setRole((data?.role as ChannelRole) ?? null);
      } catch {
        if (!cancelled) setRole(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [channel.id, channel.owner_id, user?.id]);

  const canPost = role === "owner" || role === "admin" || role === "editor";

  // ── mark_read по IntersectionObserver: только реально видимые посты ──
  const lastReadRef = useRef(0);
  const pendingReadRef = useRef(0);
  const readTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const readInFlightRef = useRef(false);

  const flushRead = useCallback(async () => {
    if (!isSubscribed || !user?.id) return;
    if (readInFlightRef.current) return;
    const seq = pendingReadRef.current;
    if (seq <= lastReadRef.current) return;
    const client = getChannelClient();
    if (!client) return;

    readInFlightRef.current = true;
    try {
      // Сервер монотонен: GREATEST(last_read_seq, seq), повтор не уменьшает.
      const response = await client.markRead(channel.id, seq);
      lastReadRef.current = Math.max(lastReadRef.current, response.last_read_seq);
      onRead?.(channel.id, response.last_read_seq);
    } catch (e: any) {
      console.warn("[CHANNEL] mark_read failed:", e?.message || e);
    } finally {
      readInFlightRef.current = false;
      if (pendingReadRef.current > lastReadRef.current) {
        if (readTimerRef.current) clearTimeout(readTimerRef.current);
        readTimerRef.current = setTimeout(() => void flushRead(), 700);
      }
    }
  }, [channel.id, isSubscribed, onRead, user?.id]);

  const scheduleRead = useCallback(
    (seq: number) => {
      if (!isSubscribed || seq <= 0 || seq <= lastReadRef.current) return;
      pendingReadRef.current = Math.max(pendingReadRef.current, seq);
      if (readTimerRef.current) clearTimeout(readTimerRef.current);
      readTimerRef.current = setTimeout(() => void flushRead(), 450);
    },
    [flushRead, isSubscribed],
  );

  useEffect(() => {
    const root = scrollRef.current;
    if (!root || !isSubscribed) return;
    if (typeof IntersectionObserver === "undefined") return;

    const observer = new IntersectionObserver(
      (entries) => {
        let maxSeq = 0;
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const seq = Number((entry.target as HTMLElement).dataset.channelSeq);
          if (Number.isFinite(seq) && seq > maxSeq) maxSeq = seq;
        }
        if (maxSeq > 0) scheduleRead(maxSeq);
      },
      { root, threshold: 0.6 },
    );

    root.querySelectorAll<HTMLElement>("[data-channel-seq]").forEach((el) => observer.observe(el));
    return () => observer.disconnect();
  }, [posts, isSubscribed, scheduleRead]);

  useEffect(() => () => {
    if (readTimerRef.current) clearTimeout(readTimerRef.current);
  }, []);

  // ── Ленивая подгрузка старых постов (before_seq) ──
  useEffect(() => {
    const root = scrollRef.current;
    const sentinel = topSentinelRef.current;
    if (!root || !sentinel || !hasMore || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) void loadOlder();
      },
      { root, rootMargin: "200px" },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasMore, loadOlder]);

  // ── Автоскролл, если пользователь у нижнего края ──
  const stickToBottomRef = useRef(true);
  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 160;
  }, []);

  useEffect(() => {
    if (!stickToBottomRef.current) return;
    const raf = requestAnimationFrame(scrollToBottom);
    return () => cancelAnimationFrame(raf);
  }, [posts.length, scrollToBottom]);

  const handleSubscribeToggle = useCallback(async () => {
    setSubscribeBusy(true);
    try {
      if (isSubscribed) await onUnsubscribe(channel.id);
      else await onSubscribe(channel.id);
    } catch (e: any) {
      toast.error(e?.message || "Не удалось изменить подписку");
    } finally {
      setSubscribeBusy(false);
    }
  }, [channel.id, isSubscribed, onSubscribe, onUnsubscribe]);

  const handleForwardSelect = useCallback(
    async (target: Chat) => {
      if (!forwardPost || forwardBusyId) return;
      const post = forwardPost;
      setForwardBusyId(target.id);
      try {
        await onForward(post, target.id);
        setForwardPost(null);
        toast.success(`Переслано в «${target.display_name || target.username || "чат"}»`);
      } catch (e: any) {
        toast.error(e?.message || "Не удалось переслать пост");
      } finally {
        setForwardBusyId(null);
      }
    },
    [forwardBusyId, forwardPost, onForward],
  );

  const e2eChats = useMemo(
    () => chats.filter((chat) => chat.type !== "channel"),
    [chats],
  );
  const avatar = channelAvatarUrl(channel);
  const online = connectionStatus === "connected";

  return (
    <div className="flex h-full min-h-0 w-full flex-1 flex-col bg-background/60">
      {/* Header */}
      <header
        className={cn(
          "flex shrink-0 items-center gap-3 border-b border-white/5 backdrop-blur-xl",
          isMobile ? "h-auto px-3 pb-2 safe-pt-header" : "h-16 px-3",
        )}
      >
        {isMobile && (
          <button
            type="button"
            onClick={onBack}
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl text-muted-foreground hover:bg-white/5 hover:text-foreground"
            aria-label="Назад"
          >
            <ArrowLeft className="h-5 w-5" />
          </button>
        )}
        <div className="flex h-10 w-10 shrink-0 items-center justify-center overflow-hidden rounded-full bg-primary/15 text-primary">
          {avatar ? (
            <img src={avatar} alt="" className="h-full w-full object-cover" />
          ) : (
            <ChannelIcon className="h-5 w-5" />
          )}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <h2 className="truncate text-sm font-bold text-foreground">{channel.name}</h2>
            <ChannelIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground/60" />
          </div>
          <div className="flex items-center gap-2 truncate text-[11px] text-muted-foreground">
            <span>@{channel.username}</span>
            <span className="inline-flex items-center gap-1">
              <Users className="h-3 w-3" />
              {channel.subscribers_count.toLocaleString("ru-RU")}
            </span>
            {!online && <span className="text-amber-400">offline</span>}
          </div>
        </div>
        <button
          type="button"
          onClick={() => void handleSubscribeToggle()}
          disabled={subscribeBusy}
          className={cn(
            "inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl px-3 py-1.5 text-xs font-semibold transition-all disabled:opacity-50",
            isSubscribed
              ? "bg-white/5 text-muted-foreground hover:bg-white/10 hover:text-foreground"
              : "bg-primary text-primary-foreground hover:opacity-90",
          )}
        >
          {subscribeBusy ? (
            <Loader className="h-3.5 w-3.5 animate-spin" />
          ) : isSubscribed ? (
            <BellOff className="h-3.5 w-3.5" />
          ) : (
            <Bell className="h-3.5 w-3.5" />
          )}
          {isSubscribed ? "Отписаться" : "Подписаться"}
        </button>
      </header>

      {/* Description */}
      {channel.description && (
        <div className="border-b border-white/5 px-4 py-2 text-xs text-muted-foreground">
          {channel.description}
        </div>
      )}

      {/* Posts */}
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 py-3 scrollbar-hide"
      >
        <div ref={topSentinelRef} className="h-1" />
        {hasMore && (
          <div className="flex justify-center py-2">
            {loadingOlder ? (
              <Loader className="h-4 w-4 animate-spin text-muted-foreground" />
            ) : (
              <button
                type="button"
                onClick={() => void loadOlder()}
                className="rounded-lg px-3 py-1 text-[11px] text-muted-foreground hover:bg-white/5 hover:text-foreground"
              >
                Загрузить старые посты
              </button>
            )}
          </div>
        )}

        {loading && posts.length === 0 && (
          <div className="flex h-full items-center justify-center py-16 text-muted-foreground">
            <Loader className="h-6 w-6 animate-spin" />
          </div>
        )}

        {!loading && error && posts.length === 0 && (
          <div className="flex flex-col items-center gap-3 py-16 text-center text-sm text-muted-foreground">
            <span>{error}</span>
            <button
              type="button"
              onClick={() => void refresh()}
              className="inline-flex items-center gap-1.5 rounded-xl bg-white/5 px-3 py-1.5 text-xs hover:bg-white/10"
            >
              <Refresh className="h-3.5 w-3.5" /> Повторить
            </button>
          </div>
        )}

        {!loading && !error && posts.length === 0 && (
          <div className="flex flex-col items-center gap-2 py-16 text-center text-sm text-muted-foreground/60">
            <ChannelIcon className="h-10 w-10 opacity-30" />
            <span>В канале пока нет постов</span>
          </div>
        )}

        <div className="space-y-2">
          {posts.map((post) => (
            <ChannelPostCard
              key={post.id || `seq-${post.seq_id}`}
              post={post}
              channel={channel}
              onForward={(value) => setForwardPost(value)}
            />
          ))}
        </div>
      </div>

      {/* Composer (admins only) */}
      {canPost ? (
        <ChannelComposer
          channelId={channel.id}
          publish={publish}
          disabled={publishing}
          isMobile={isMobile}
          onPublished={() => requestAnimationFrame(scrollToBottom)}
        />
      ) : !isSubscribed ? (
        <div
          className="border-t border-white/5 bg-background/80 px-3 pt-3 text-center text-xs text-muted-foreground"
          style={{ paddingBottom: "calc(env(safe-area-inset-bottom, 0px) + 0.75rem)" }}
        >
          Подпишитесь, чтобы читать новые посты канала.
        </div>
      ) : (
        <div
          className="border-t border-white/5 bg-background/80 px-3 pt-3 text-center text-[11px] text-muted-foreground/60"
          style={{ paddingBottom: "calc(env(safe-area-inset-bottom, 0px) + 0.75rem)" }}
        >
          Публичный канал · контент без E2EE
        </div>
      )}

      {/* Forward picker — portal в body: fixed не зависит от transform-предка */}
      {mounted &&
        forwardPost &&
        createPortal(
          <div
            className="fixed inset-0 z-[120] flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
            onClick={() => {
              if (!forwardBusyId) setForwardPost(null);
            }}
            role="presentation"
          >
            <div
              className="flex max-h-[85dvh] w-full max-w-md flex-col overflow-hidden rounded-2xl border border-white/10 bg-background shadow-2xl"
              onClick={(event) => event.stopPropagation()}
              role="dialog"
              aria-modal="true"
              aria-label="Переслать в E2E-чат"
            >
              <div className="flex shrink-0 items-center justify-between border-b border-white/5 px-4 py-3">
                <h3 className="text-sm font-bold">Переслать в E2E-чат</h3>
                <button
                  type="button"
                  onClick={() => setForwardPost(null)}
                  disabled={Boolean(forwardBusyId)}
                  className="rounded-lg p-1 text-muted-foreground hover:bg-white/5 hover:text-foreground disabled:opacity-40"
                  aria-label="Закрыть"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto p-2">
                {e2eChats.length === 0 ? (
                  <div className="px-3 py-8 text-center text-sm text-muted-foreground">
                    Нет доступных E2E-чатов
                  </div>
                ) : (
                  e2eChats.map((chat) => (
                    <button
                      key={chat.id}
                      type="button"
                      onClick={() => void handleForwardSelect(chat)}
                      disabled={Boolean(forwardBusyId)}
                      className="flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left transition-colors hover:bg-white/5 disabled:opacity-60"
                    >
                      <span className="flex h-9 w-9 shrink-0 items-center justify-center overflow-hidden rounded-full bg-primary/15 text-xs font-bold text-primary">
                        {chat.avatar_url ? (
                          <img src={chat.avatar_url} alt="" className="h-full w-full object-cover" />
                        ) : (
                          safeChar(chat.display_name || chat.username || "?")
                        )}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-semibold">
                          {chat.display_name || chat.username || "Чат"}
                        </span>
                        <span className="block truncate text-[11px] text-muted-foreground">
                          {chat.type === "group" ? "Группа" : "Личный чат"}
                        </span>
                      </span>
                      {forwardBusyId === chat.id && (
                        <Loader className="h-4 w-4 shrink-0 animate-spin text-primary" />
                      )}
                    </button>
                  ))
                )}
              </div>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
