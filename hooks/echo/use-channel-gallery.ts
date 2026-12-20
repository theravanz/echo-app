"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { cacheGetBounded } from "./chat-cache";
import { getChannelClient, type ChannelPost } from "@/lib/channel-api";
import {
  channelErrorMessage,
  extractGallery,
  type GalleryFileEntry,
  type GalleryLinkEntry,
  type GalleryMediaEntry,
} from "@/components/echo/app/channel-profile/lib/channel-profile-utils";

export type { GalleryFileEntry, GalleryLinkEntry, GalleryMediaEntry };

export interface UseChannelGalleryReturn {
  posts: ChannelPost[];
  media: GalleryMediaEntry[];
  files: GalleryFileEntry[];
  links: GalleryLinkEntry[];
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
  hasMore: boolean;
  loadMore: () => Promise<void>;
  refresh: () => Promise<void>;
}

const GALLERY_PAGE_LIMIT = 100;
const GALLERY_MAX_PAGES = 5;

function postsCacheKey(channelId: string): string {
  return `echo_channel_posts_${channelId}`;
}

function isOffline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

function bySeq(a: ChannelPost, b: ChannelPost): number {
  return Number(a.seq_id) - Number(b.seq_id);
}

function mergePosts(a: ChannelPost[], b: ChannelPost[]): ChannelPost[] {
  const map = new Map<number, ChannelPost>();
  for (const post of [...a, ...b]) {
    if (!post || !Number.isFinite(post.seq_id)) continue;
    const prev = map.get(post.seq_id);
    // Серверная запись всегда сильнее локальной optimistic.
    if (!prev || !post._pending) map.set(post.seq_id, post);
  }
  return Array.from(map.values()).sort(bySeq);
}

function parseCachedPosts(raw: string | null): ChannelPost[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed?.posts)) return [];
    return mergePosts([], parsed.posts as ChannelPost[]);
  } catch {
    return [];
  }
}

function galleryErrorMessage(error: unknown): string {
  return channelErrorMessage(error, "Не удалось загрузить публикации канала");
}

/**
 * Галерея канала (медиа / файлы / ссылки) поверх кэша постов и `listPosts`.
 * Быстрый старт — из SQLCipher-кэша `echo_channel_posts_<id>`, затем сеть.
 */
export function useChannelGallery(
  channelId: string | null,
  enabled: boolean,
): UseChannelGalleryReturn {
  const [posts, setPosts] = useState<ChannelPost[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);

  const channelIdRef = useRef<string | null>(channelId);
  channelIdRef.current = channelId;
  const postsRef = useRef<ChannelPost[]>([]);
  postsRef.current = posts;
  const hasMoreRef = useRef(false);
  hasMoreRef.current = hasMore;
  const loadingMoreRef = useRef(false);
  const pagesRef = useRef(0);
  const hydratedRef = useRef<string | null>(null);
  const generationRef = useRef(0);

  useEffect(() => {
    const id = channelId;
    if (!id) {
      generationRef.current += 1;
      hydratedRef.current = null;
      loadingMoreRef.current = false;
      postsRef.current = [];
      setPosts([]);
      hasMoreRef.current = false;
      setHasMore(false);
      setLoading(false);
      setLoadingMore(false);
      setError(null);
      return;
    }
    if (!enabled) {
      // Другой канал, но вкладка/панель ещё не активна — не держим чужие посты.
      if (hydratedRef.current !== id) {
        generationRef.current += 1;
        loadingMoreRef.current = false;
        postsRef.current = [];
        setPosts([]);
        hasMoreRef.current = false;
        setHasMore(false);
        setLoading(false);
        setLoadingMore(false);
        setError(null);
      }
      return;
    }
    if (hydratedRef.current === id) return;

    const gen = ++generationRef.current;
    hydratedRef.current = id;
    let cancelled = false;
    let settled = false;
    pagesRef.current = 1;

    const commit = (next: ChannelPost[]) => {
      postsRef.current = next;
      setPosts(next);
    };
    const setHasMoreRef = (value: boolean) => {
      hasMoreRef.current = value;
      setHasMore(value);
    };

    const run = async () => {
      setLoading(true);
      setError(null);
      loadingMoreRef.current = false;
      setLoadingMore(false);
      let hadCache = false;

      try {
        const raw = await cacheGetBounded(postsCacheKey(id));
        if (cancelled || generationRef.current !== gen || channelIdRef.current !== id) return;
        const cached = parseCachedPosts(raw);
        if (cached.length > 0) {
          hadCache = true;
          commit(cached);
          setLoading(false);
        }
      } catch (e) {
        console.warn("[CHANNEL-GALLERY] cache read failed:", e);
      }
      if (cancelled || generationRef.current !== gen || channelIdRef.current !== id) return;

      const client = getChannelClient();
      if (!client) {
        setError("Каналы не подключены");
        setLoading(false);
        settled = true;
        return;
      }

      if (isOffline()) {
        setLoading(false);
        settled = true;
        return;
      }

      try {
        const page = await client.listPosts(id, { limit: GALLERY_PAGE_LIMIT });
        if (cancelled || generationRef.current !== gen || channelIdRef.current !== id) return;
        const next = mergePosts(hadCache ? postsRef.current : [], page.posts ?? []);
        commit(next);
        const more = Boolean(page.has_more) && pagesRef.current < GALLERY_MAX_PAGES;
        setHasMoreRef(more);
        setError(null);
      } catch (e) {
        if (!cancelled && generationRef.current === gen) {
          setError(galleryErrorMessage(e));
        }
      } finally {
        if (!cancelled && generationRef.current === gen) setLoading(false);
        settled = true;
      }
    };

    void run();

    return () => {
      cancelled = true;
      if (!settled && hydratedRef.current === id) hydratedRef.current = null;
    };
  }, [channelId, enabled]);

  const refresh = useCallback(async () => {
    const id = channelIdRef.current;
    if (!id) return;
    const client = getChannelClient();
    if (!client) {
      setError("Каналы не подключены");
      setLoading(false);
      return;
    }
    if (isOffline()) {
      setLoading(false);
      return;
    }

    const gen = ++generationRef.current;
    setLoading(true);
    setError(null);
    try {
      const page = await client.listPosts(id, { limit: GALLERY_PAGE_LIMIT });
      if (channelIdRef.current !== id || generationRef.current !== gen) return;
      const next = mergePosts([], page.posts ?? []);
      postsRef.current = next;
      setPosts(next);
      pagesRef.current = 1;
      const more = Boolean(page.has_more) && pagesRef.current < GALLERY_MAX_PAGES;
      hasMoreRef.current = more;
      setHasMore(more);
      setError(null);
    } catch (e) {
      if (channelIdRef.current === id && generationRef.current === gen) {
        setError(galleryErrorMessage(e));
      }
    } finally {
      if (channelIdRef.current === id && generationRef.current === gen) setLoading(false);
    }
  }, []);

  const loadMore = useCallback(async () => {
    const id = channelIdRef.current;
    if (!id || loadingMoreRef.current || !hasMoreRef.current) return;

    const client = getChannelClient();
    if (!client) {
      setError("Каналы не подключены");
      return;
    }
    if (isOffline()) return;

    if (pagesRef.current >= GALLERY_MAX_PAGES) {
      hasMoreRef.current = false;
      setHasMore(false);
      return;
    }

    const current = postsRef.current;
    const oldest = current.length > 0 ? current[0].seq_id : null;
    if (oldest == null || oldest <= 1) {
      hasMoreRef.current = false;
      setHasMore(false);
      return;
    }

    const gen = generationRef.current;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    try {
      const page = await client.listPosts(id, { before_seq: oldest, limit: GALLERY_PAGE_LIMIT });
      if (channelIdRef.current !== id || generationRef.current !== gen) return;
      const next = mergePosts(current, page.posts ?? []);
      postsRef.current = next;
      setPosts(next);
      pagesRef.current += 1;
      const more = Boolean(page.has_more) && pagesRef.current < GALLERY_MAX_PAGES;
      hasMoreRef.current = more;
      setHasMore(more);
      setError(null);
    } catch (e) {
      if (channelIdRef.current === id && generationRef.current === gen) {
        setError(galleryErrorMessage(e));
      }
    } finally {
      loadingMoreRef.current = false;
      setLoadingMore(false);
    }
  }, []);

  // Сброс, если канал пропал.
  useEffect(() => {
    if (channelId) return;
    generationRef.current += 1;
    hydratedRef.current = null;
    loadingMoreRef.current = false;
    postsRef.current = [];
    setPosts([]);
    hasMoreRef.current = false;
    setHasMore(false);
    setLoading(false);
    setLoadingMore(false);
    setError(null);
  }, [channelId]);

  const gallery = useMemo(() => extractGallery(posts), [posts]);

  return {
    posts,
    media: gallery.media,
    files: gallery.files,
    links: gallery.links,
    loading,
    loadingMore,
    error,
    hasMore,
    loadMore,
    refresh,
  };
}
