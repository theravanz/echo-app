"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { cacheGetBounded, cacheSetBounded } from "./chat-cache";
import {
  ChannelApiError,
  getChannelClient,
  type Channel,
  type ChannelMedia,
  type ChannelPost,
} from "@/lib/channel-api";

export interface UseChannelPostsReturn {
  posts: ChannelPost[];
  /** Первый кадр: true только пока нет ни кэша, ни сети. */
  loading: boolean;
  loadingOlder: boolean;
  publishing: boolean;
  hasMore: boolean;
  error: string | null;
  lastSeq: number;
  loadOlder: () => Promise<void>;
  /** Применить WS-хинт: если seq впереди — добрать пропуск через after_seq. */
  applyHint: (seqId: number) => void;
  /** После реконнекта добрать всё, что пришло, пока сокет был закрыт. */
  syncAfterReconnect: () => void;
  publish: (input: { content: string; media?: ChannelMedia[] | null }) => Promise<ChannelPost | null>;
  refresh: () => Promise<void>;
}

const CACHE_VERSION = 1;
const PAGE_LIMIT = 50;
const GAP_LIMIT = 100;
const MAX_GAP_LOOPS = 25;

function postsCacheKey(channelId: string): string {
  return `echo_channel_posts_${channelId}`;
}

function bySeq(a: ChannelPost, b: ChannelPost): number {
  return a.seq_id - b.seq_id;
}

function dedupe(posts: ChannelPost[]): ChannelPost[] {
  const map = new Map<number, ChannelPost>();
  for (const post of posts) {
    if (!post || !Number.isFinite(post.seq_id)) continue;
    const prev = map.get(post.seq_id);
    // Оптимистичная запись проигрывает серверной.
    if (!prev || prev._pending) map.set(post.seq_id, post);
  }
  return Array.from(map.values()).sort(bySeq);
}

/**
 * Keyset-лента канала (`before_seq`), gap-fill (`after_seq`) и optimistic
 * публикация. Никакого OFFSET и никакой криптографии: контент публичный.
 */
export function useChannelPosts(
  channel: Channel | null,
  options: { enabled?: boolean; onPublished?: (post: ChannelPost) => void } = {},
): UseChannelPostsReturn {
  const channelId = channel?.id ?? null;
  const enabled = options.enabled !== false;
  const [posts, setPosts] = useState<ChannelPost[]>([]);
  const [loading, setLoading] = useState(Boolean(channelId));
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastSeq, setLastSeq] = useState(0);

  const postsRef = useRef<ChannelPost[]>([]);
  postsRef.current = posts;
  const lastSeqRef = useRef(0);
  lastSeqRef.current = lastSeq;
  const hasMoreRef = useRef(false);
  hasMoreRef.current = hasMore;
  const channelIdRef = useRef<string | null>(channelId);
  channelIdRef.current = channelId;
  const loadingOlderRef = useRef(false);
  const gapFillInFlightRef = useRef<Promise<void> | null>(null);
  const firstPageInFlightRef = useRef<Promise<void> | null>(null);
  const hydratedRef = useRef<string | null>(null);
  const onPublishedRef = useRef(options.onPublished);
  onPublishedRef.current = options.onPublished;

  const persist = useCallback((channelIdToSave: string, next: ChannelPost[], seq: number, more: boolean) => {
    if (!channelIdToSave) return;
    const oldest = next.length > 0 ? next[0].seq_id : null;
    void cacheSetBounded(
      postsCacheKey(channelIdToSave),
      JSON.stringify({
        v: CACHE_VERSION,
        posts: next,
        lastSeq: seq,
        oldestSeq: oldest,
        hasMore: more,
        savedAt: new Date().toISOString(),
      }),
    ).catch((e) => console.warn("[CHANNEL-CACHE] posts write failed:", e));
  }, []);

  const commit = useCallback(
    (next: ChannelPost[], seq?: number, more?: boolean) => {
      const clean = dedupe(next);
      const effectiveSeq = Math.max(seq ?? 0, clean.length ? clean[clean.length - 1].seq_id : 0);
      const effectiveMore = more ?? hasMoreRef.current;
      setPosts(clean);
      setLastSeq(effectiveSeq);
      setHasMore(effectiveMore);
      if (channelIdRef.current) persist(channelIdRef.current, clean, effectiveSeq, effectiveMore);
      return clean;
    },
    [persist],
  );

  const fetchFirstPage = useCallback(async (): Promise<void> => {
    const id = channelIdRef.current;
    if (!id) return;
    if (firstPageInFlightRef.current) return firstPageInFlightRef.current;
    const client = getChannelClient();
    if (!client) {
      setLoading(false);
      return;
    }

    const run = (async () => {
      setLoading(true);
      try {
        const page = await client.listPosts(id, { limit: PAGE_LIMIT });
        if (channelIdRef.current !== id) return;
        const ordered = [...(page.posts ?? [])].sort(bySeq);
        const next = commit(ordered, undefined, page.has_more);
        if (next.length === 0) setLoading(false);
        setError(null);
      } catch (e: any) {
        if (e instanceof ChannelApiError && e.code === "channels_v2_disabled") {
          setError("Каналы временно отключены");
        } else {
          setError(e?.message || "Не удалось загрузить канал");
        }
      } finally {
        if (channelIdRef.current === id) setLoading(false);
      }
    })();

    firstPageInFlightRef.current = run;
    return run.finally(() => {
      if (firstPageInFlightRef.current === run) firstPageInFlightRef.current = null;
    });
  }, [commit]);

  const gapFill = useCallback(
    async (afterSeq: number): Promise<void> => {
      const id = channelIdRef.current;
      if (!id) return;
      if (gapFillInFlightRef.current) return gapFillInFlightRef.current;
      const client = getChannelClient();
      if (!client) return;

      const run = (async () => {
        try {
          let cursor = afterSeq;
          const collected: ChannelPost[] = [];
          for (let loop = 0; loop < MAX_GAP_LOOPS; loop += 1) {
            const page = await client.postsAfter(id, cursor, GAP_LIMIT);
            if (channelIdRef.current !== id) return;
            const batch = page.posts ?? [];
            collected.push(...batch);
            const nextCursor = page.next_after_seq ?? (batch.length ? batch[batch.length - 1].seq_id : cursor);
            if (!page.has_more || nextCursor <= cursor) break;
            cursor = nextCursor;
          }
          if (collected.length === 0) return;
          const merged = dedupe([...postsRef.current, ...collected]);
          commit(merged);
          setError(null);
        } catch (e: any) {
          console.warn("[CHANNEL] gap-fill failed:", e?.message || e);
        }
      })();

      gapFillInFlightRef.current = run;
      return run.finally(() => {
        if (gapFillInFlightRef.current === run) gapFillInFlightRef.current = null;
      });
    },
    [commit],
  );

  const loadOlder = useCallback(async (): Promise<void> => {
    const id = channelIdRef.current;
    if (!id || loadingOlderRef.current || !hasMoreRef.current) return;
    const oldest = postsRef.current[0]?.seq_id;
    if (!oldest || oldest <= 1) {
      setHasMore(false);
      return;
    }
    const client = getChannelClient();
    if (!client) return;

    loadingOlderRef.current = true;
    setLoadingOlder(true);
    try {
      const page = await client.listPosts(id, { before_seq: oldest, limit: PAGE_LIMIT });
      if (channelIdRef.current !== id) return;
      const older = [...(page.posts ?? [])].sort(bySeq);
      commit([...older, ...postsRef.current], undefined, page.has_more);
    } catch (e: any) {
      console.warn("[CHANNEL] older page failed:", e?.message || e);
    } finally {
      loadingOlderRef.current = false;
      setLoadingOlder(false);
    }
  }, [commit]);

  const refresh = useCallback(async (): Promise<void> => {
    const id = channelIdRef.current;
    if (!id) return;
    if (postsRef.current.length === 0) {
      await fetchFirstPage();
      return;
    }
    // Уже есть история: точечно добираем новое, не перезаписывая ленту.
    await gapFill(lastSeqRef.current);
  }, [fetchFirstPage, gapFill]);

  const applyHint = useCallback(
    (seqId: number) => {
      if (!channelIdRef.current || !Number.isFinite(seqId)) return;
      if (seqId > lastSeqRef.current) {
        void gapFill(lastSeqRef.current);
      }
    },
    [gapFill],
  );

  const syncAfterReconnect = useCallback(() => {
    if (!channelIdRef.current) return;
    if (lastSeqRef.current <= 0 && postsRef.current.length === 0) {
      void fetchFirstPage();
    } else {
      void gapFill(lastSeqRef.current);
    }
  }, [fetchFirstPage, gapFill]);

  const publish = useCallback(
    async (input: { content: string; media?: ChannelMedia[] | null }): Promise<ChannelPost | null> => {
      const id = channelIdRef.current;
      if (!id) return null;
      const client = getChannelClient();
      if (!client) return null;

      const tempId = `local_channel_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const optimisticSeq = (lastSeqRef.current || 0) + 1;
      const optimistic: ChannelPost = {
        channel_id: id,
        seq_id: optimisticSeq,
        id: tempId,
        author_id: null,
        content: input.content,
        content_format: "plain",
        media: input.media ?? null,
        link_preview: null,
        in_feed: Boolean(channel?.allow_in_feed),
        is_edited: false,
        edited_at: null,
        deleted_at: null,
        views_count: 0,
        forwards_count: 0,
        reactions_count: 0,
        comments_count: 0,
        created_at: new Date().toISOString(),
        _pending: true,
      };
      setPosts((prev) => dedupe([...prev, optimistic]));
      setPublishing(true);
      try {
        const post = await client.publishPost(id, {
          content: input.content,
          content_format: "plain",
          media: input.media ?? null,
        });
        if (channelIdRef.current === id) {
          const rest = postsRef.current.filter((entry) => entry.id !== tempId && entry.seq_id !== post.seq_id);
          commit([...rest, post]);
          onPublishedRef.current?.(post);
        }
        return post;
      } catch (e) {
        // Убираем optimistic-пузырь: сервер не принял публикацию.
        setPosts((prev) => prev.filter((entry) => entry.id !== tempId));
        throw e;
      } finally {
        setPublishing(false);
      }
    },
    [channel?.allow_in_feed, commit],
  );

  // Смена канала: кэш → сеть.
  useEffect(() => {
    if (!enabled || !channelId) {
      hydratedRef.current = null;
      setPosts([]);
      setLastSeq(0);
      setHasMore(false);
      setLoading(false);
      return;
    }
    if (hydratedRef.current === channelId) return;
    hydratedRef.current = channelId;

    let cancelled = false;
    setPosts([]);
    setLastSeq(0);
    setHasMore(false);
    setError(null);
    setLoading(true);

    (async () => {
      let hadCache = false;
      let cachedLast = 0;
      try {
        const raw = await cacheGetBounded(postsCacheKey(channelId));
        if (cancelled) return;
        if (raw) {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed?.posts)) {
            const cached = dedupe(parsed.posts as ChannelPost[]);
            hadCache = cached.length > 0;
            cachedLast = Number(parsed?.lastSeq) || (cached.length ? cached[cached.length - 1].seq_id : 0);
            const cachedMore = Boolean(parsed?.hasMore);
            setPosts(cached);
            setLastSeq(cachedLast);
            setHasMore(cachedMore);
            // Кэш отдан мгновенно — скелетон больше не нужен.
            setLoading(false);
          }
        }
      } catch (e) {
        console.warn("[CHANNEL-CACHE] posts read failed:", e);
      }

      if (cancelled) return;
      const offline =
        (typeof navigator !== "undefined" && navigator.onLine === false) ||
        !getChannelClient();
      if (offline) {
        if (!hadCache) setLoading(false);
        return;
      }

      if (hadCache && cachedLast > 0) {
        await gapFill(cachedLast);
      } else {
        await fetchFirstPage();
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [channelId, enabled, fetchFirstPage, gapFill]);

  // Канал null → не держим чужие посты.
  useEffect(() => {
    if (channelId) return;
    hydratedRef.current = null;
    setPosts([]);
    setLastSeq(0);
    setHasMore(false);
    setLoading(false);
    setError(null);
  }, [channelId]);

  const value = useMemo<UseChannelPostsReturn>(
    () => ({
      posts,
      loading,
      loadingOlder,
      publishing,
      hasMore,
      error,
      lastSeq,
      loadOlder,
      applyHint,
      syncAfterReconnect,
      publish,
      refresh,
    }),
    [
      posts,
      loading,
      loadingOlder,
      publishing,
      hasMore,
      error,
      lastSeq,
      loadOlder,
      applyHint,
      syncAfterReconnect,
      publish,
      refresh,
    ],
  );

  return value;
}
