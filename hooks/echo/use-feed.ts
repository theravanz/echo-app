"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  ChannelApiError,
  feedRankingEnabled,
  getChannelClient,
  type Channel,
  type ChannelPostEvent,
  type FeedItem,
  type FeedResponse,
} from "@/lib/channel-api";

export type FeedTab = "for_you" | "following";

export type FeedFallbackReason =
  | "ranking_disabled"
  | "feed_disabled"
  | "unavailable";

export interface UseFeedOptions {
  userId?: string | null;
  enabled?: boolean;
}

export interface UseFeedReturn {
  items: FeedItem[];
  activeTab: FeedTab;
  setActiveTab: (tab: FeedTab) => void;
  cursor: string | null;
  loading: boolean;
  refreshing: boolean;
  loadingMore: boolean;
  error: string | null;
  hasMore: boolean;
  fallback: boolean;
  fallbackReason: FeedFallbackReason | null;
  rankingEnabled: boolean;
  refresh: () => Promise<void>;
  loadMore: () => Promise<void>;
  /** Optimistically hides the post and its channel, then sends `hide`. */
  hidePost: (postId: string) => Promise<void>;
}

const TAB_STORAGE_KEY = "echo_feed_tab_v1";
const FOR_YOU_LIMIT = 20;
const FOLLOWING_LIMIT = 30;
const FALLBACK_LIMIT = 20;

interface FeedPageResult {
  response: FeedResponse;
  reason: FeedFallbackReason | null;
}

function isFeedTab(value: string | null): value is FeedTab {
  return value === "for_you" || value === "following";
}

function normalizeFeedItem(raw: FeedItem | null | undefined): FeedItem | null {
  if (!raw || !raw.post?.id || !raw.channel?.id) return null;
  const rawChannel = raw.channel as Partial<Channel>;
  return {
    ...raw,
    post: {
      ...raw.post,
      media: raw.post.media ?? null,
      link_preview: raw.post.link_preview ?? null,
    },
    channel: {
      id: raw.channel.id,
      owner_id: rawChannel.owner_id ?? null,
      name: rawChannel.name ?? rawChannel.username ?? "Канал",
      username: rawChannel.username ?? "",
      avatar_url: rawChannel.avatar_url ?? null,
      subscribers_count: rawChannel.subscribers_count ?? 0,
      description: rawChannel.description ?? null,
      avatar_path: rawChannel.avatar_path ?? null,
      avatar_mime: rawChannel.avatar_mime ?? null,
      is_public: rawChannel.is_public ?? true,
      allow_in_feed: rawChannel.allow_in_feed ?? true,
      last_post_seq: rawChannel.last_post_seq ?? raw.post.seq_id ?? 0,
      posts_count: rawChannel.posts_count ?? 0,
      created_at: rawChannel.created_at ?? raw.post.created_at,
      updated_at: rawChannel.updated_at ?? raw.post.created_at,
    },
  };
}

function filterAndDedupe(
  rawItems: FeedItem[],
  hiddenPosts: Set<string>,
  hiddenChannels: Set<string>,
): FeedItem[] {
  const out: FeedItem[] = [];
  const seen = new Set<string>();
  for (const raw of rawItems) {
    const item = normalizeFeedItem(raw);
    if (!item) continue;
    const postId = item.post.id;
    const channelId = item.channel.id || item.post.channel_id;
    if (seen.has(postId)) continue;
    if (hiddenPosts.has(postId) || hiddenChannels.has(channelId)) continue;
    seen.add(postId);
    out.push(item);
  }
  return out;
}

function classifyFallbackError(error: unknown): FeedFallbackReason | null {
  if (!(error instanceof ChannelApiError)) return null;
  if (error.status === 401 || error.status === 403) return null;
  if (error.code === "feed_disabled" || error.status === 503) return "feed_disabled";
  if (
    error.code === "network_error" ||
    error.code === "timeout" ||
    error.status === 404 ||
    error.status >= 500
  ) {
    return "unavailable";
  }
  return null;
}

function feedErrorMessage(error: unknown): string {
  if (error instanceof ChannelApiError) {
    if (error.status === 401 || error.code === "unauthorized") {
      return "Войдите, чтобы смотреть ленту подписок";
    }
    if (error.code === "rate_limited" || error.status === 429) {
      return "Слишком много запросов. Попробуйте чуть позже.";
    }
    if (error.code === "channels_not_configured") {
      return "Сервис публичных каналов не настроен";
    }
    if (error.code === "network_error" || error.code === "timeout") {
      return "Не удалось связаться с сервисом ленты";
    }
    return error.message || "Не удалось загрузить ленту";
  }
  return "Не удалось загрузить ленту";
}

/**
 * Feed state for the two Echo tabs: ranked "Для вас" and chronological
 * "Подписки". Works only with public channel posts and never imports E2E
 * cryptography.
 */
export function useFeed(options: UseFeedOptions = {}): UseFeedReturn {
  const { userId = null, enabled = true } = options;
  const rankingEnabled = feedRankingEnabled();

  const [activeTab, setActiveTabState] = useState<FeedTab>("for_you");
  const [tabHydrated, setTabHydrated] = useState(false);
  const [items, setItems] = useState<FeedItem[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [fallback, setFallback] = useState(false);
  const [fallbackReason, setFallbackReason] = useState<FeedFallbackReason | null>(null);

  const activeTabRef = useRef<FeedTab>("for_you");
  const itemsRef = useRef<FeedItem[]>([]);
  const cursorRef = useRef<string | null>(null);
  const hasMoreRef = useRef(false);
  const requestSeqRef = useRef(0);
  const loadingMoreRef = useRef(false);
  const hiddenPostsRef = useRef<Set<string>>(new Set());
  const hiddenChannelsRef = useRef<Set<string>>(new Set());
  const fallbackTabsRef = useRef<Record<FeedTab, FeedFallbackReason | null>>({
    for_you: null,
    following: null,
  });

  // Restore the selected tab after mount to avoid SSR/client mismatch.
  useEffect(() => {
    if (typeof window === "undefined") {
      setTabHydrated(true);
      return;
    }
    try {
      const stored = window.localStorage.getItem(TAB_STORAGE_KEY);
      if (isFeedTab(stored)) {
        activeTabRef.current = stored;
        setActiveTabState(stored);
      }
    } catch {
      /* localStorage may be unavailable */
    }
    setTabHydrated(true);
  }, []);

  const setActiveTab = useCallback((tab: FeedTab) => {
    if (activeTabRef.current === tab) return;
    activeTabRef.current = tab;
    setActiveTabState(tab);
    try {
      window.localStorage.setItem(TAB_STORAGE_KEY, tab);
    } catch {
      /* localStorage may be unavailable */
    }
  }, []);

  const fetchFeedPage = useCallback(
    async (
      tab: FeedTab,
      nextCursor: string | null,
      refresh: boolean,
    ): Promise<FeedPageResult> => {
      const client = getChannelClient();
      if (!client) {
        throw new ChannelApiError(
          "channels_not_configured",
          "Сервис публичных каналов не настроен",
        );
      }

      const chronological = (
        limit: number,
        reason: FeedFallbackReason,
        cursorOverride?: string | null,
      ): Promise<FeedPageResult> => {
        const cursorForFallback = cursorOverride === undefined ? nextCursor : cursorOverride;
        return client.feed(cursorForFallback, limit).then((response) => ({
          response:
            cursorOverride === null && nextCursor
              ? { ...response, cursor_reset: true }
              : response,
          reason,
        }));
      };

      // The client flag only gates the ranked tab. "Подписки" always tries the
      // chronological following endpoint first.
      if (tab === "for_you" && !rankingEnabled) {
        return chronological(FALLBACK_LIMIT, "ranking_disabled");
      }

      const stickyFallback = tab === "for_you" ? fallbackTabsRef.current.for_you : null;
      if (stickyFallback) {
        return chronological(
          tab === "for_you" ? FALLBACK_LIMIT : FOLLOWING_LIMIT,
          stickyFallback,
        );
      }

      try {
        if (tab === "for_you") {
          const response = await client.getForYouFeed(nextCursor, FOR_YOU_LIMIT, refresh);
          const rawItems = response.items ?? [];
          const items = rawItems.map(normalizeFeedItem).filter(Boolean) as FeedItem[];
          // `feed-service` marks chronological degrade with source "fallback";
          // the channel-service proxy fallback omits `source` entirely.
          const degraded =
            items.length > 0 &&
            items.every((item) => !item.source || item.source === "fallback");
          return { response, reason: degraded ? "unavailable" : null };
        }
        const response = await client.getFollowingFeed(nextCursor, FOLLOWING_LIMIT);
        return { response, reason: null };
      } catch (caught) {
        if (
          caught instanceof ChannelApiError &&
          (caught.status === 401 || caught.status === 403)
        ) {
          throw caught;
        }
        const reason = classifyFallbackError(caught);
        if (!reason) throw caught;
        // A disabled ranked engine stays on the chronological endpoint for
        // the rest of the session so the client does not spam 503 requests.
        if (tab === "for_you" && (reason === "feed_disabled" || reason === "ranking_disabled")) {
          fallbackTabsRef.current.for_you = reason;
        }
        return chronological(
          tab === "for_you" ? FALLBACK_LIMIT : FOLLOWING_LIMIT,
          reason,
          nextCursor ? null : undefined,
        );
      }
    },
    [rankingEnabled],
  );

  const loadFirstPage = useCallback(
    async (tab: FeedTab, mode: "initial" | "refresh"): Promise<void> => {
      loadingMoreRef.current = false;
      setLoadingMore(false);
      const seq = ++requestSeqRef.current;
      if (mode === "initial") {
        setLoading(true);
        setRefreshing(false);
      } else {
        setRefreshing(true);
      }
      setError(null);

      try {
        const result = await fetchFeedPage(tab, null, mode === "refresh");
        if (requestSeqRef.current !== seq || activeTabRef.current !== tab) return;

        const nextItems = filterAndDedupe(
          result.response.items ?? [],
          hiddenPostsRef.current,
          hiddenChannelsRef.current,
        );
        const nextCursor = result.response.next_cursor ?? null;

        itemsRef.current = nextItems;
        setItems(nextItems);
        cursorRef.current = nextCursor;
        setCursor(nextCursor);
        hasMoreRef.current = Boolean(nextCursor);
        setHasMore(Boolean(nextCursor));
        setFallback(Boolean(result.reason));
        setFallbackReason(result.reason);
      } catch (caught) {
        if (requestSeqRef.current !== seq || activeTabRef.current !== tab) return;
        setError(feedErrorMessage(caught));
        if (mode === "initial") {
          itemsRef.current = [];
          setItems([]);
          cursorRef.current = null;
          setCursor(null);
          hasMoreRef.current = false;
          setHasMore(false);
        }
      } finally {
        if (requestSeqRef.current === seq) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [fetchFeedPage],
  );

  // Load the first page whenever the tab, account or hydration state changes.
  useEffect(() => {
    if (!tabHydrated || !enabled) return;
    activeTabRef.current = activeTab;
    itemsRef.current = [];
    setItems([]);
    cursorRef.current = null;
    setCursor(null);
    hasMoreRef.current = false;
    setHasMore(false);
    setFallback(false);
    setFallbackReason(null);
    setError(null);
    void loadFirstPage(activeTab, "initial");
  }, [activeTab, tabHydrated, enabled, userId, loadFirstPage]);

  const refresh = useCallback(async (): Promise<void> => {
    const tab = activeTabRef.current;
    // Let the refresh retry a transient fallback; a disabled engine stays off.
    if (fallbackTabsRef.current[tab] === "unavailable") {
      fallbackTabsRef.current[tab] = null;
    }
    await loadFirstPage(tab, "refresh");
  }, [loadFirstPage]);

  const loadMore = useCallback(async (): Promise<void> => {
    const nextCursor = cursorRef.current;
    const tab = activeTabRef.current;
    if (!nextCursor || loadingMoreRef.current) return;

    loadingMoreRef.current = true;
    setLoadingMore(true);
    const seq = requestSeqRef.current;
    const requestTab = tab;
    let resetAfterExpired = false;

    try {
      const result = await fetchFeedPage(requestTab, nextCursor, false);
      if (requestSeqRef.current !== seq || activeTabRef.current !== requestTab) return;

      const incoming = filterAndDedupe(
        result.response.items ?? [],
        hiddenPostsRef.current,
        hiddenChannelsRef.current,
      );
      const merged = result.response.cursor_reset
        ? incoming
        : filterAndDedupe(
            [...itemsRef.current, ...incoming],
            hiddenPostsRef.current,
            hiddenChannelsRef.current,
          );
      const next = result.response.next_cursor ?? null;

      itemsRef.current = merged;
      setItems(merged);
      cursorRef.current = next;
      setCursor(next);
      hasMoreRef.current = Boolean(next);
      setHasMore(Boolean(next));
      if (result.reason) {
        setFallback(true);
        setFallbackReason(result.reason);
      }
      setError(null);
    } catch (caught) {
      if (requestSeqRef.current !== seq || activeTabRef.current !== requestTab) return;
      if (
        caught instanceof ChannelApiError &&
        (caught.status === 410 ||
          caught.code === "feed_cursor_expired" ||
          caught.code === "feed_cursor_invalid")
      ) {
        // Expired/invalid snapshot cursor: drop it and replay the first page.
        resetAfterExpired = true;
        loadingMoreRef.current = false;
        setLoadingMore(false);
        cursorRef.current = null;
        setCursor(null);
        await loadFirstPage(requestTab, "refresh");
        return;
      }
      setError(feedErrorMessage(caught));
    } finally {
      if (requestSeqRef.current === seq && !resetAfterExpired) {
        loadingMoreRef.current = false;
        setLoadingMore(false);
      }
    }
  }, [fetchFeedPage, loadFirstPage]);

  const hidePost = useCallback(async (postId: string): Promise<void> => {
    if (!postId) return;
    const target = itemsRef.current.find((item) => item.post.id === postId);
    const channelId = target?.channel.id || target?.post.channel_id;
    hiddenPostsRef.current.add(postId);
    if (channelId) hiddenChannelsRef.current.add(channelId);

    const nextItems = itemsRef.current.filter((item) => {
      if (hiddenPostsRef.current.has(item.post.id)) return false;
      const id = item.channel.id || item.post.channel_id;
      return !hiddenChannelsRef.current.has(id);
    });
    itemsRef.current = nextItems;
    setItems(nextItems);

    const client = getChannelClient();
    if (client) {
      const event: ChannelPostEvent = {
        type: "hide",
        metadata: { reason: "not_interested" },
      };
      // Sent immediately (outside the dwell/view queue) with keepalive.
      void client.postEvent(postId, event, { keepalive: true });
    }
  }, []);

  return {
    items,
    activeTab,
    setActiveTab,
    cursor,
    loading,
    refreshing,
    loadingMore,
    error,
    hasMore,
    fallback,
    fallbackReason,
    rankingEnabled,
    refresh,
    loadMore,
    hidePost,
  };
}
