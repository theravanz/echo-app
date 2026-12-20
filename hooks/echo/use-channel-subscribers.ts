"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  getChannelClient,
  type BansPage,
  type ChannelBan,
  type ChannelSubscriber,
  type SubscribersPage,
} from "@/lib/channel-api";
import { channelErrorMessage } from "@/components/echo/app/channel-profile/lib/channel-profile-utils";

export type SubscriberListMode = "subscribers" | "bans";

export interface UseChannelSubscribersOptions {
  mode?: SubscriberListMode;
  query?: string;
  limit?: number;
  /** Вызывается после успешных kick/ban: delta = -1. */
  onCountChange?: (delta: number) => void;
}

export interface UseChannelSubscribersReturn {
  subscribers: ChannelSubscriber[];
  bans: ChannelBan[];
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
  hasMore: boolean;
  busyId: string | null;
  kick: (userId: string) => Promise<void>;
  ban: (userId: string, reason?: string | null) => Promise<void>;
  unban: (userId: string) => Promise<void>;
  loadMore: () => Promise<void>;
  refetch: () => Promise<void>;
}

function isOffline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

/**
 * Подписчики и баны канала — только для owner/admin.
 * Для обычного зрителя `enabled=false`: хук не делает запросов.
 */
export function useChannelSubscribers(
  channelId: string | null,
  enabled: boolean,
  options: UseChannelSubscribersOptions = {},
): UseChannelSubscribersReturn {
  const mode: SubscriberListMode = options.mode ?? "subscribers";
  const query = String(options.query ?? "").trim();
  const limit = options.limit ?? 50;

  const [subscribers, setSubscribers] = useState<ChannelSubscriber[]>([]);
  const [bans, setBans] = useState<ChannelBan[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const channelIdRef = useRef<string | null>(channelId);
  channelIdRef.current = channelId;
  const onCountChangeRef = useRef(options.onCountChange);
  onCountChangeRef.current = options.onCountChange;

  const cursorRef = useRef<string | null>(null);
  const hasMoreRef = useRef(false);
  hasMoreRef.current = hasMore;
  const loadingMoreRef = useRef(false);
  const requestGenRef = useRef(0);
  const busyIdRef = useRef<string | null>(null);

  const fetchFirstPage = useCallback(async (): Promise<void> => {
    const id = channelIdRef.current;
    const gen = ++requestGenRef.current;
    loadingMoreRef.current = false;
    setLoadingMore(false);

    if (!enabled || !id) {
      cursorRef.current = null;
      hasMoreRef.current = false;
      setSubscribers([]);
      setBans([]);
      setLoading(false);
      setHasMore(false);
      setError(null);
      return;
    }

    const client = getChannelClient();
    if (!client) {
      cursorRef.current = null;
      hasMoreRef.current = false;
      setSubscribers([]);
      setBans([]);
      setLoading(false);
      setHasMore(false);
      setError("Сервис каналов не подключён");
      return;
    }

    if (isOffline()) {
      cursorRef.current = null;
      hasMoreRef.current = false;
      setLoading(false);
      setHasMore(false);
      setError(null);
      return;
    }

    cursorRef.current = null;
    hasMoreRef.current = false;
    setHasMore(false);
    setLoading(true);
    setError(null);
    if (mode === "bans") setBans([]);
    else setSubscribers([]);

    try {
      const page = mode === "bans"
        ? await client.listBans(id, { limit, q: query || undefined })
        : await client.listSubscribers(id, { limit, q: query || undefined });
      if (gen !== requestGenRef.current || channelIdRef.current !== id) return;

      if (mode === "bans") {
        setBans((page as BansPage).bans ?? []);
      } else {
        setSubscribers((page as SubscribersPage).subscribers ?? []);
      }
      const nextCursor = page.next_cursor ?? null;
      cursorRef.current = nextCursor;
      const more = Boolean(nextCursor);
      hasMoreRef.current = more;
      setHasMore(more);
      setError(null);
    } catch (e) {
      if (gen === requestGenRef.current && channelIdRef.current === id) {
        setError(channelErrorMessage(e, "Не удалось загрузить подписчиков"));
      }
    } finally {
      if (gen === requestGenRef.current) setLoading(false);
    }
  }, [enabled, mode, query, limit]);

  useEffect(() => {
    void fetchFirstPage();
  }, [fetchFirstPage]);

  // Отмена in-flight при размонтировании.
  useEffect(() => () => {
    requestGenRef.current += 1;
  }, []);

  const loadMore = useCallback(async () => {
    const id = channelIdRef.current;
    if (!enabled || !id || loadingMoreRef.current || !hasMoreRef.current) return;

    const cursor = cursorRef.current;
    if (!cursor) return;
    const client = getChannelClient();
    if (!client) {
      setError("Сервис каналов не подключён");
      return;
    }
    if (isOffline()) return;

    const gen = requestGenRef.current;
    const currentMode = mode;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    try {
      const page = currentMode === "bans"
        ? await client.listBans(id, { cursor, limit, q: query || undefined })
        : await client.listSubscribers(id, { cursor, limit, q: query || undefined });
      if (gen !== requestGenRef.current || channelIdRef.current !== id) return;

      if (currentMode === "bans") {
        const list = (page as BansPage).bans ?? [];
        setBans((prev) => {
          const seen = new Set(prev.map((item) => item.user_id));
          return [...prev, ...list.filter((item) => !seen.has(item.user_id))];
        });
      } else {
        const list = (page as SubscribersPage).subscribers ?? [];
        setSubscribers((prev) => {
          const seen = new Set(prev.map((item) => item.user_id));
          return [...prev, ...list.filter((item) => !seen.has(item.user_id))];
        });
      }
      const nextCursor = page.next_cursor ?? null;
      cursorRef.current = nextCursor;
      const more = Boolean(nextCursor);
      hasMoreRef.current = more;
      setHasMore(more);
      setError(null);
    } catch (e) {
      if (gen === requestGenRef.current) {
        setError(channelErrorMessage(e, "Не удалось загрузить подписчиков"));
      }
    } finally {
      loadingMoreRef.current = false;
      setLoadingMore(false);
    }
  }, [enabled, mode, query, limit]);

  const refetch = useCallback(async () => {
    await fetchFirstPage();
  }, [fetchFirstPage]);

  const kick = useCallback(async (userId: string) => {
    const id = channelIdRef.current;
    if (!id) throw new Error("Канал не выбран");
    if (busyIdRef.current) return;
    const client = getChannelClient();
    if (!client) throw new Error("Сервис каналов не подключён");
    if (isOffline()) throw new Error("Нет подключения к интернету");

    busyIdRef.current = userId;
    setBusyId(userId);
    try {
      await client.kickSubscriber(id, userId);
      setSubscribers((prev) => prev.filter((item) => item.user_id !== userId));
      onCountChangeRef.current?.(-1);
    } finally {
      busyIdRef.current = null;
      setBusyId(null);
    }
  }, []);

  const ban = useCallback(async (userId: string, reason?: string | null) => {
    const id = channelIdRef.current;
    if (!id) throw new Error("Канал не выбран");
    if (busyIdRef.current) return;
    const client = getChannelClient();
    if (!client) throw new Error("Сервис каналов не подключён");
    if (isOffline()) throw new Error("Нет подключения к интернету");

    busyIdRef.current = userId;
    setBusyId(userId);
    try {
      await client.banSubscriber(id, userId, reason ?? null);
      setSubscribers((prev) => prev.filter((item) => item.user_id !== userId));
      onCountChangeRef.current?.(-1);
    } finally {
      busyIdRef.current = null;
      setBusyId(null);
    }
  }, []);

  const unban = useCallback(async (userId: string) => {
    const id = channelIdRef.current;
    if (!id) throw new Error("Канал не выбран");
    if (busyIdRef.current) return;
    const client = getChannelClient();
    if (!client) throw new Error("Сервис каналов не подключён");
    if (isOffline()) throw new Error("Нет подключения к интернету");

    busyIdRef.current = userId;
    setBusyId(userId);
    try {
      await client.unbanSubscriber(id, userId);
      setBans((prev) => prev.filter((item) => item.user_id !== userId));
    } finally {
      busyIdRef.current = null;
      setBusyId(null);
    }
  }, []);

  return {
    subscribers,
    bans,
    loading,
    loadingMore,
    error,
    hasMore,
    busyId,
    kick,
    ban,
    unban,
    loadMore,
    refetch,
  };
}
