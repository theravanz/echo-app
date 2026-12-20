"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { cacheGetBounded, cacheSetBounded } from "./chat-cache";
import {
  getChannelClient,
  channelAvatarUrl,
  channelsV2Enabled,
  type Channel,
  type MeChannel,
} from "@/lib/channel-api";
import type { Chat } from "./types";

export type UpdateChannelPatch = Partial<
  Pick<
    Channel,
    "name" | "description" | "avatar_url" | "avatar_path" | "avatar_mime" | "is_public" | "allow_in_feed"
  >
>;

interface UseChannelsReturn {
  channels: MeChannel[];
  /** Каналы, приведённые к общему типу Chat для сайдбара. */
  channelChats: Chat[];
  subscribedIds: Set<string>;
  loading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
  /** Локально применить WS-хинт (unread растёт без сети). */
  noteHint: (channelId: string, seqId: number) => void;
  /** Локально применить прочтение (после POST /read). */
  noteRead: (channelId: string, seqId?: number) => void;
  upsertChannel: (channel: MeChannel) => void;
  /** Обновить существующую подписку по id, не добавляя новые записи. */
  applyChannel: (channel: Channel) => void;
  removeChannel: (channelId: string) => void;
  updateChannel: (channelId: string, patch: UpdateChannelPatch) => Promise<Channel>;
  deleteChannel: (channelId: string) => Promise<void>;
  subscribe: (channelId: string) => Promise<void>;
  unsubscribe: (channelId: string) => Promise<void>;
  /** Toggle notifications for an existing subscription. */
  setMuted: (channelId: string, muted: boolean) => Promise<void>;
}

const CACHE_VERSION = 1;

function cacheKey(userId: string): string {
  return `echo_channel_list_${userId}`;
}

function mapChannelToChat(channel: MeChannel): Chat {
  return {
    id: channel.id,
    type: "channel",
    username: channel.username,
    display_name: channel.name,
    avatar_url: channelAvatarUrl(channel) || undefined,
    bio: channel.description || undefined,
    lastMessage: channel.description || (channel.posts_count > 0 ? "Канал" : "Публичный канал"),
    lastMessageType: null,
    lastMessageTime: channel.updated_at || channel.subscribed_at || channel.created_at,
    unreadCount: Math.max(0, Number(channel.unread) || 0),
    created_at: channel.created_at,
    wallpaper_preset: "solid",
    wallpaper_photo_url: null,
    channel,
    channel_subscribed: true,
    channel_muted: channel.muted,
  };
}

function sortChannels(list: MeChannel[]): MeChannel[] {
  return [...list].sort((a, b) => {
    const at = Date.parse(b.updated_at || b.subscribed_at || b.created_at || "");
    const bt = Date.parse(a.updated_at || a.subscribed_at || a.created_at || "");
    return (Number.isFinite(at) ? at : 0) - (Number.isFinite(bt) ? bt : 0);
  });
}

/**
 * Список подписок + unread с сервера (`GET /v1/me/channels`).
 *
 * Источник непрочитанного — два курсора (`last_post_seq - last_read_seq`),
 * клиент никогда не считает его сканированием постов. Список кэшируется в
 * SQLCipher (chat-cache) и открывается офлайн.
 */
export function useChannels(userId: string | null, enabled = channelsV2Enabled()): UseChannelsReturn {
  const [channels, setChannels] = useState<MeChannel[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlightRef = useRef<Promise<void> | null>(null);
  const hydratedRef = useRef<string | null>(null);

  const persist = useCallback(
    (list: MeChannel[]) => {
      if (!userId) return;
      void cacheSetBounded(
        cacheKey(userId),
        JSON.stringify({ v: CACHE_VERSION, channels: list, savedAt: new Date().toISOString() }),
      ).catch((e) => console.warn("[CHANNEL-CACHE] list write failed:", e));
    },
    [userId],
  );

  const apply = useCallback(
    (updater: (prev: MeChannel[]) => MeChannel[]) => {
      setChannels((prev) => {
        const next = updater(prev);
        persist(next);
        return next;
      });
    },
    [persist],
  );

  const refresh = useCallback(async (): Promise<void> => {
    if (!enabled || !userId) return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    if (inFlightRef.current) return inFlightRef.current;

    const client = getChannelClient();
    if (!client) return;

    const run = (async () => {
      setLoading(true);
      try {
        const all: MeChannel[] = [];
        let cursor: string | null | undefined = undefined;
        for (let page = 0; page < 10; page += 1) {
          const response = await client.myChannels(cursor, 100);
          all.push(...(response.channels ?? []));
          cursor = response.next_cursor;
          if (!cursor) break;
        }
        const next = sortChannels(all);
        setChannels(next);
        persist(next);
        setError(null);
      } catch (e: any) {
        console.warn("[CHANNEL] my channels fetch failed:", e?.message || e);
        setError(e?.message || "channel list unavailable");
      } finally {
        setLoading(false);
      }
    })();

    inFlightRef.current = run;
    return run.finally(() => {
      if (inFlightRef.current === run) inFlightRef.current = null;
    });
  }, [enabled, userId, persist]);

  // Cache-first: SQLCipher → сеть.
  useEffect(() => {
    if (!enabled || !userId) return;
    let cancelled = false;
    if (hydratedRef.current === userId) return;
    hydratedRef.current = userId;

    (async () => {
      try {
        const raw = await cacheGetBounded(cacheKey(userId));
        if (cancelled || !raw) return;
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed?.channels)) {
          setChannels(sortChannels(parsed.channels as MeChannel[]));
        }
      } catch (e) {
        console.warn("[CHANNEL-CACHE] list read failed:", e);
      }
      if (!cancelled) void refresh();
    })();

    return () => {
      cancelled = true;
    };
  }, [enabled, userId, refresh]);

  const noteHint = useCallback(
    (channelId: string, seqId: number) => {
      apply((prev) =>
        prev.map((channel) => {
          if (channel.id !== channelId) return channel;
          const lastPostSeq = Math.max(channel.last_post_seq || 0, seqId);
          const unread = Math.max(0, lastPostSeq - (channel.last_read_seq || 0));
          return { ...channel, last_post_seq: lastPostSeq, unread };
        }),
      );
    },
    [apply],
  );

  const noteRead = useCallback(
    (channelId: string, seqId?: number) => {
      apply((prev) =>
        prev.map((channel) => {
          if (channel.id !== channelId) return channel;
          const lastRead = Math.max(channel.last_read_seq || 0, seqId ?? channel.last_post_seq ?? 0);
          return {
            ...channel,
            last_read_seq: lastRead,
            unread: Math.max(0, (channel.last_post_seq || 0) - lastRead),
          };
        }),
      );
    },
    [apply],
  );

  const upsertChannel = useCallback(
    (channel: MeChannel) => {
      apply((prev) => {
        const index = prev.findIndex((entry) => entry.id === channel.id);
        if (index === -1) return sortChannels([...prev, channel]);
        const next = prev.slice();
        next[index] = { ...prev[index], ...channel };
        return sortChannels(next);
      });
    },
    [apply],
  );

  const applyChannel = useCallback(
    (channel: Channel) => {
      apply((prev) =>
        prev.map((entry) => (entry.id === channel.id ? { ...entry, ...channel } : entry)),
      );
    },
    [apply],
  );

  const removeChannel = useCallback(
    (channelId: string) => {
      apply((prev) => prev.filter((entry) => entry.id !== channelId));
    },
    [apply],
  );

  const updateChannel = useCallback(
    async (channelId: string, patch: UpdateChannelPatch) => {
      const client = getChannelClient();
      if (!client) throw new Error("Сервис каналов не подключён");
      const result = await client.updateChannel(channelId, patch);
      applyChannel(result);
      return result;
    },
    [applyChannel],
  );

  const deleteChannel = useCallback(
    async (channelId: string) => {
      const client = getChannelClient();
      if (!client) throw new Error("Сервис каналов не подключён");
      await client.deleteChannel(channelId);
      removeChannel(channelId);
    },
    [removeChannel],
  );

  const subscribe = useCallback(
    async (channelId: string) => {
      const client = getChannelClient();
      if (!client) return;
      await client.subscribe(channelId);
      await refresh();
    },
    [refresh],
  );

  const unsubscribe = useCallback(
    async (channelId: string) => {
      const client = getChannelClient();
      if (!client) return;
      await client.unsubscribe(channelId);
      apply((prev) => prev.filter((entry) => entry.id !== channelId));
    },
    [apply],
  );

  const setMuted = useCallback(
    async (channelId: string, muted: boolean) => {
      const client = getChannelClient();
      if (!client) return;
      const response = await client.setMuted(channelId, muted);
      apply((prev) =>
        prev.map((entry) =>
          entry.id === channelId
            ? { ...entry, muted: response.muted, last_read_seq: response.last_read_seq }
            : entry,
        ),
      );
    },
    [apply],
  );

  const channelChats = useMemo(() => channels.map(mapChannelToChat), [channels]);
  const subscribedIds = useMemo(() => new Set(channels.map((c) => c.id)), [channels]);

  return {
    channels,
    channelChats,
    subscribedIds,
    loading,
    error,
    refresh,
    noteHint,
    noteRead,
    upsertChannel,
    applyChannel,
    removeChannel,
    updateChannel,
    deleteChannel,
    subscribe,
    unsubscribe,
    setMuted,
  };
}
