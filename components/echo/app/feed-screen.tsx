"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  TbAlertCircle as AlertCircle,
  TbArrowLeft as ArrowLeft,
  TbArrowUp as ArrowUp,
  TbCompass as Compass,
  TbLoader2 as Loader,
  TbRefresh as Refresh,
  TbSettings as Settings,
} from "react-icons/tb";
import { cn } from "@/lib/utils";
import type { UserProfile } from "@/hooks/echo/types";
import type { Channel, ChannelPost } from "@/lib/channel-api";
import { useFeed, type FeedFallbackReason, type FeedTab } from "@/hooks/echo/use-feed";
import { useFeedSignals } from "@/hooks/echo/use-feed-signals";
import { ChannelPostCard } from "./channel-post";

export interface FeedScreenProps {
  user: UserProfile | null;
  isMobile?: boolean;
  /** single-chat: вернуться к списку чатов. */
  showBack?: boolean;
  onBack?: () => void;
  onOpenChannel: (channel: Channel) => void;
  onOpenSettings?: () => void;
}

const PULL_THRESHOLD = 64;
const SKELETON_COUNT = 4;

const TABS: { id: FeedTab; label: string }[] = [
  { id: "for_you", label: "Для вас" },
  { id: "following", label: "Подписки" },
];

function fallbackLabel(reason: FeedFallbackReason | null): string | null {
  switch (reason) {
    case "ranking_disabled":
      return "Ранжирование выключено — показана хронологическая лента";
    case "feed_disabled":
      return "Рекомендации временно недоступны — показана хронологическая лента";
    case "unavailable":
      return "Показана резервная хронологическая лента";
    default:
      return null;
  }
}

function FeedSkeleton() {
  return (
    <div className="space-y-3" aria-hidden="true">
      {Array.from({ length: SKELETON_COUNT }).map((_, index) => (
        <div
          key={index}
          className="rounded-2xl border border-white/5 bg-card/50 p-4 shadow-sm"
        >
          <div className="mb-3 flex items-center gap-2.5">
            <div className="h-9 w-9 animate-pulse rounded-full bg-white/[0.06]" />
            <div className="min-w-0 flex-1 space-y-1.5">
              <div className="h-3.5 w-32 animate-pulse rounded-md bg-white/[0.06]" />
              <div className="h-2.5 w-20 animate-pulse rounded-md bg-white/[0.04]" />
            </div>
            <div className="h-8 w-8 animate-pulse rounded-xl bg-white/[0.04]" />
          </div>
          <div className="space-y-2">
            <div className="h-3 w-full animate-pulse rounded-md bg-white/[0.05]" />
            <div className="h-3 w-[88%] animate-pulse rounded-md bg-white/[0.05]" />
            <div className="h-3 w-[62%] animate-pulse rounded-md bg-white/[0.04]" />
          </div>
          {index % 2 === 0 && (
            <div className="mt-3 h-36 w-full animate-pulse rounded-xl bg-white/[0.04]" />
          )}
        </div>
      ))}
    </div>
  );
}

/**
 * Echo feed screen: ranked "Для вас" and chronological "Подписки" tabs.
 *
 * Only public channel posts are rendered; no HTML injection and no E2E
 * cryptography imports. Works on desktop and mobile with safe-area insets.
 */
export function FeedScreen({
  user,
  isMobile = false,
  showBack = false,
  onBack,
  onOpenChannel,
  onOpenSettings,
}: FeedScreenProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const pullStartRef = useRef<number | null>(null);
  const pullDistanceRef = useRef(0);
  const [pullDistance, setPullDistance] = useState(0);

  const {
    items,
    activeTab,
    setActiveTab,
    loading,
    refreshing,
    loadingMore,
    error,
    hasMore,
    fallback,
    fallbackReason,
    refresh,
    loadMore,
    hidePost,
  } = useFeed({ userId: user?.id ?? null, enabled: true });

  const { flush: flushSignals, sendSignal } = useFeedSignals<HTMLDivElement>({
    rootRef: scrollRef,
    items,
    activeTab,
    enabled: true,
    userId: user?.id ?? null,
  });

  const handleRefresh = useCallback(() => {
    flushSignals();
    return refresh();
  }, [flushSignals, refresh]);

  const handleTabChange = useCallback(
    (tab: FeedTab) => {
      if (tab === activeTab) return;
      flushSignals();
      setActiveTab(tab);
      scrollRef.current?.scrollTo({ top: 0, behavior: "smooth" });
    },
    [activeTab, flushSignals, setActiveTab],
  );

  const handleHide = useCallback(
    (post: ChannelPost) => {
      void hidePost(post.id);
    },
    [hidePost],
  );

  // Infinite cursor scroll.
  useEffect(() => {
    const root = scrollRef.current;
    const sentinel = sentinelRef.current;
    if (!root || !sentinel || !hasMore || loading || loadingMore) return;
    if (typeof IntersectionObserver === "undefined") return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          void loadMore();
        }
      },
      { root, rootMargin: "360px 0px" },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasMore, loading, loadingMore, loadMore, items.length]);

  // Pull-to-refresh for touch devices.
  const handleTouchStart = useCallback(
    (event: React.TouchEvent<HTMLDivElement>) => {
      if (!isMobile || refreshing) return;
      const el = scrollRef.current;
      if (!el || el.scrollTop > 4) return;
      pullStartRef.current = event.touches[0]?.clientY ?? null;
    },
    [isMobile, refreshing],
  );

  const handleTouchMove = useCallback(
    (event: React.TouchEvent<HTMLDivElement>) => {
      if (pullStartRef.current === null) return;
      const el = scrollRef.current;
      if (!el || el.scrollTop > 4) {
        pullStartRef.current = null;
        pullDistanceRef.current = 0;
        setPullDistance(0);
        return;
      }
      const delta = (event.touches[0]?.clientY ?? 0) - pullStartRef.current;
      if (delta <= 0) {
        pullDistanceRef.current = 0;
        setPullDistance(0);
        return;
      }
      const next = Math.min(96, delta * 0.5);
      pullDistanceRef.current = next;
      setPullDistance(next);
    },
    [],
  );

  const handleTouchEnd = useCallback(() => {
    if (pullStartRef.current === null) return;
    pullStartRef.current = null;
    const distance = pullDistanceRef.current;
    pullDistanceRef.current = 0;
    setPullDistance(0);
    if (distance >= PULL_THRESHOLD && !refreshing) {
      void handleRefresh();
    }
  }, [handleRefresh, refreshing]);

  const note = fallbackLabel(fallback ? fallbackReason : null);

  return (
    <div className="relative flex h-full min-h-0 w-full flex-1 flex-col overflow-hidden bg-background">
      <header
        className={cn(
          "relative z-10 shrink-0 border-b border-white/5 bg-background/80 backdrop-blur-2xl",
          isMobile ? "pb-3" : "px-6 py-4 md:px-10",
        )}
        style={
          isMobile
            ? {
                paddingTop: "max(0.75rem, var(--safe-area-top))",
                paddingLeft: "max(1rem, var(--safe-area-left))",
                paddingRight: "max(1rem, var(--safe-area-right))",
              }
            : undefined
        }
      >
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-3">
          <div className="flex items-center justify-between gap-3">
            <div className="flex min-w-0 flex-1 items-center gap-2">
              {showBack && (
                <button
                  type="button"
                  onClick={onBack}
                  aria-label="Назад к списку чатов"
                  className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-white/5 bg-white/[0.03] text-muted-foreground transition-colors hover:bg-white/[0.07] hover:text-foreground"
                >
                  <ArrowLeft className="h-4 w-4" />
                </button>
              )}
              <div className="min-w-0 flex-1">
                <h1 className="truncate font-display text-xl font-bold tracking-tight md:text-2xl">
                  Лента
                </h1>
                <p className="truncate text-xs text-muted-foreground">
                  Публичные каналы Echo
                </p>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                onClick={() => void handleRefresh()}
                disabled={refreshing || loading}
                aria-label="Обновить ленту"
                title="Обновить"
                className="inline-flex h-9 w-9 items-center justify-center rounded-xl border border-white/5 bg-white/[0.03] text-muted-foreground transition-colors hover:bg-white/[0.07] hover:text-foreground disabled:opacity-50"
              >
                <Refresh className={cn("h-4 w-4", refreshing && "animate-spin")} />
              </button>
              {onOpenSettings && (
                <button
                  type="button"
                  onClick={onOpenSettings}
                  aria-label="Настройки"
                  title="Настройки"
                  className="inline-flex h-9 w-9 items-center justify-center rounded-xl border border-white/5 bg-white/[0.03] text-muted-foreground transition-colors hover:bg-white/[0.07] hover:text-foreground md:hidden"
                >
                  <Settings className="h-4 w-4" />
                </button>
              )}
            </div>
          </div>

          <div
            role="tablist"
            aria-label="Ленты"
            className="grid grid-cols-2 gap-1 rounded-2xl border border-white/5 bg-white/[0.03] p-1"
          >
            {TABS.map((tab) => {
              const selected = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  onClick={() => handleTabChange(tab.id)}
                  className={cn(
                    "relative rounded-xl px-3 py-2 text-sm font-semibold transition-all duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40",
                    selected
                      ? "bg-primary text-primary-foreground shadow-md shadow-primary/20"
                      : "text-muted-foreground hover:bg-white/[0.04] hover:text-foreground",
                  )}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>

          {note && (
            <div className="flex items-start gap-2 rounded-xl border border-amber-400/15 bg-amber-400/[0.06] px-3 py-2 text-[11px] leading-relaxed text-amber-200/80">
              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>{note}</span>
            </div>
          )}
        </div>
      </header>

      <div
        ref={scrollRef}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        onTouchCancel={handleTouchEnd}
        className={cn(
          "min-h-0 flex-1 overflow-y-auto overscroll-contain scrollbar-hide",
          isMobile ? "pt-3" : "px-6 pt-4 md:px-10",
        )}
        style={
          isMobile
            ? {
                paddingLeft: "max(0.75rem, var(--safe-area-left))",
                paddingRight: "max(0.75rem, var(--safe-area-right))",
                paddingBottom: "calc(5.5rem + var(--safe-area-bottom))",
              }
            : undefined
        }
      >
        <div className="mx-auto w-full max-w-3xl pb-6">
          {/* Pull-to-refresh indicator */}
          <div
            className="flex items-center justify-center overflow-hidden text-muted-foreground transition-[height,opacity] duration-200"
            style={{
              height: pullDistance,
              opacity: Math.min(1, pullDistance / PULL_THRESHOLD),
            }}
            aria-hidden="true"
          >
            <span className="inline-flex items-center gap-1.5 text-[11px]">
              {pullDistance >= PULL_THRESHOLD ? (
                <>
                  <Refresh className="h-3.5 w-3.5" />
                  Отпустите, чтобы обновить
                </>
              ) : (
                <>
                  <ArrowUp className="h-3.5 w-3.5 rotate-180" />
                  Потяните вниз
                </>
              )}
            </span>
          </div>

          {error && items.length > 0 && (
            <div className="mb-3 flex items-center gap-2 rounded-xl border border-destructive/20 bg-destructive/10 px-3 py-2 text-xs text-destructive">
              <AlertCircle className="h-4 w-4 shrink-0" />
              <span className="min-w-0 flex-1">{error}</span>
              <button
                type="button"
                onClick={() => void handleRefresh()}
                className="shrink-0 rounded-lg px-2 py-1 font-semibold transition-colors hover:bg-white/5"
              >
                Повторить
              </button>
            </div>
          )}

          {loading && items.length === 0 && <FeedSkeleton />}

          {!loading && error && items.length === 0 && (
            <div className="flex flex-col items-center justify-center gap-3 rounded-2xl border border-white/5 bg-card/40 px-4 py-14 text-center">
              <AlertCircle className="h-9 w-9 text-destructive/60" />
              <div className="space-y-1">
                <div className="text-sm font-semibold">Не удалось загрузить ленту</div>
                <div className="max-w-sm text-xs text-muted-foreground">{error}</div>
              </div>
              <button
                type="button"
                onClick={() => void handleRefresh()}
                className="inline-flex items-center gap-1.5 rounded-xl border border-white/5 bg-white/[0.04] px-3 py-2 text-xs font-semibold transition-colors hover:bg-white/[0.08]"
              >
                <Refresh className="h-3.5 w-3.5" />
                Повторить
              </button>
            </div>
          )}

          {!loading && !error && items.length === 0 && (
            <div className="flex flex-col items-center justify-center gap-2 rounded-2xl border border-white/5 bg-card/40 px-4 py-14 text-center">
              <Compass className="h-10 w-10 text-muted-foreground/30" />
              <div className="text-sm font-semibold">В ленте пока пусто</div>
              <div className="max-w-xs text-xs text-muted-foreground">
                {activeTab === "following"
                  ? "Подпишитесь на публичные каналы, чтобы видеть их посты здесь."
                  : "Загляните позже — новые публичные посты появятся здесь."}
              </div>
            </div>
          )}

          {items.length > 0 && (
            <div
              key={activeTab}
              className="animate-in fade-in space-y-3 duration-300"
            >
              {items.map((item) => (
                <div key={item.post.id} data-feed-card-id={item.post.id}>
                  <ChannelPostCard
                    post={item.post}
                    channel={item.channel}
                    onOpenChannel={(channel) => {
                      sendSignal(item.post.id, { type: "click" });
                      onOpenChannel(channel);
                    }}
                    onHide={handleHide}
                  />
                </div>
              ))}
            </div>
          )}

          {/* Infinite scroll sentinel / end of feed */}
          <div ref={sentinelRef} className="h-1 w-full" aria-hidden="true" />

          {hasMore && items.length > 0 && (
            <div className="flex justify-center py-4">
              {loadingMore ? (
                <span className="inline-flex items-center gap-2 text-xs text-muted-foreground">
                  <Loader className="h-4 w-4 animate-spin" />
                  Загрузка…
                </span>
              ) : (
                <button
                  type="button"
                  onClick={() => void loadMore()}
                  className="rounded-xl border border-white/5 bg-white/[0.03] px-3 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-white/[0.07] hover:text-foreground"
                >
                  Загрузить ещё
                </button>
              )}
            </div>
          )}

          {!hasMore && items.length > 0 && !loadingMore && (
            <div className="py-5 text-center text-[11px] text-muted-foreground/60">
              Вы посмотрели все посты
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
