"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  fallbackGalleryProvider,
  getGalleryProvider,
  invalidateGalleryCache,
  listRecentMediaCached,
  normalizeGalleryError,
  type GalleryError,
  type GalleryPermission,
  type GalleryProvider,
  type MediaAsset,
  type MediaPage,
} from "@/lib/gallery";

export interface UseRecentMediaOptions {
  enabled?: boolean;
  limit?: number;
}

export interface UseRecentMediaResult {
  items: MediaAsset[];
  permission: GalleryPermission;
  loading: boolean;
  loadingMore: boolean;
  error: GalleryError | null;
  hasMore: boolean;
  providerKind: GalleryProvider["kind"];
  refresh: () => Promise<void>;
  loadMore: () => Promise<void>;
  requestPermission: () => Promise<void>;
}

/**
 * Infinite-пагинация галереи (list_recent_media): первая страница 30 шт.,
 * дедуп по id, состояния permission/error, fallback при unsupported.
 */
export function useRecentMedia(options: UseRecentMediaOptions = {}): UseRecentMediaResult {
  const { enabled = true, limit = 30 } = options;

  const providerRef = useRef<GalleryProvider>(getGalleryProvider());
  const [providerKind, setProviderKind] = useState<GalleryProvider["kind"]>(
    providerRef.current.kind,
  );
  const [items, setItems] = useState<MediaAsset[]>([]);
  const [permission, setPermission] = useState<GalleryPermission>("prompt");
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<GalleryError | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const hasMoreRef = useRef(false);
  const nextOffsetRef = useRef<number | null>(0);
  const busyRef = useRef(false);
  const reqIdRef = useRef(0);

  const updateHasMore = useCallback((value: boolean) => {
    hasMoreRef.current = value;
    setHasMore(value);
  }, []);

  const fetchPage = useCallback(
    async (offset: number, replace: boolean, bypassCache = false) => {
      const id = ++reqIdRef.current;
      busyRef.current = true;
      setError(null);
      if (replace) setLoading(true);
      else setLoadingMore(true);
      try {
        let provider = providerRef.current;
        let page: MediaPage;
        try {
          page = await listRecentMediaCached(provider, limit, offset, bypassCache);
        } catch (err) {
          const ge = normalizeGalleryError(err);
          if (ge.code === "unsupported" && provider.kind !== "fallback") {
            provider = fallbackGalleryProvider;
            providerRef.current = provider;
            setProviderKind("fallback");
            page = await listRecentMediaCached(provider, limit, offset, true);
          } else {
            throw ge;
          }
        }
        if (id !== reqIdRef.current) return;
        setItems((prev) => {
          if (replace) return page.items;
          const seen = new Set(prev.map((a) => a.id));
          const next = [...prev];
          for (const asset of page.items) {
            if (seen.has(asset.id)) continue;
            seen.add(asset.id);
            next.push(asset);
          }
          return next;
        });
        setPermission(page.permission);
        const more = Boolean(page.hasMore && page.nextOffset !== null);
        nextOffsetRef.current = page.nextOffset;
        updateHasMore(more);
      } catch (err) {
        if (id !== reqIdRef.current) return;
        const ge = normalizeGalleryError(err);
        if (ge.code === "permission_denied") setPermission("denied");
        else if (ge.code === "permission_restricted") setPermission("restricted");
        setError(ge);
      } finally {
        if (id === reqIdRef.current) {
          busyRef.current = false;
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [limit, updateHasMore],
  );

  const refresh = useCallback(async () => {
    invalidateGalleryCache();
    await fetchPage(0, true, true);
  }, [fetchPage]);

  const loadMore = useCallback(async () => {
    if (busyRef.current) return;
    if (!hasMoreRef.current) return;
    const offset = nextOffsetRef.current;
    if (offset === null) return;
    await fetchPage(offset, false);
  }, [fetchPage]);

  const requestPermission = useCallback(async () => {
    try {
      const provider = providerRef.current;
      if (provider.requestMediaPermission) {
        const next = await provider.requestMediaPermission();
        if (next) setPermission(next);
      }
    } catch (err) {
      setError(normalizeGalleryError(err));
      return;
    }
    await refresh();
  }, [refresh]);

  useEffect(() => {
    if (!enabled) return;
    void fetchPage(0, true);
    return () => {
      // Инвалидируем незавершённый запрос, чтобы не писать state после unmount.
      reqIdRef.current += 1;
      busyRef.current = false;
    };
  }, [enabled, fetchPage]);

  return {
    items,
    permission,
    loading,
    loadingMore,
    error,
    hasMore,
    providerKind,
    refresh,
    loadMore,
    requestPermission,
  };
}
