"use client";

import { useEffect, useRef } from "react";
import {
  channelsV2Enabled,
  getChannelSocket,
  type ChannelSocketEvent,
} from "@/lib/channel-api";

interface UseChannelRealtimeOptions {
  enabled?: boolean;
  /** Открытый канал + каналы, видимые в списке. */
  channelIds: string[];
  onHint: (channelId: string, seqId: number) => void;
  /** Любой (ре)коннект: вызывающий добирает пропуски через after_seq. */
  onReconnect?: () => void;
}

/**
 * Одно общее WS-соединение на приложение.
 *
 * Хук только управляет `sub`/`unsub` и дедуплицирует хинты. Контент всегда
 * добирается HTTP-запросом `GET /v1/channels/{id}/posts/after`.
 */
export function useChannelRealtime({
  enabled = channelsV2Enabled(),
  channelIds,
  onHint,
  onReconnect,
}: UseChannelRealtimeOptions): void {
  const seenRef = useRef<Set<string>>(new Set());
  const onHintRef = useRef(onHint);
  const onReconnectRef = useRef(onReconnect);
  onHintRef.current = onHint;
  onReconnectRef.current = onReconnect;

  const hintKey = (channelId: string, seq: number) => `${channelId}:${seq}`;
  const markSeen = (key: string): boolean => {
    const seen = seenRef.current;
    if (seen.has(key)) return false;
    seen.add(key);
    if (seen.size > 2000) {
      const keep = Array.from(seen).slice(-1500);
      seenRef.current = new Set(keep);
    }
    return true;
  };

  // ── Динамические подписки ──
  useEffect(() => {
    if (!enabled) return;
    const unique = Array.from(new Set(channelIds.filter(Boolean))).slice(0, 500);
    if (unique.length === 0) return;
    const socket = getChannelSocket();
    socket.ensureConnected();
    const releases = unique.map((channelId) => socket.subscribe(channelId));
    return () => {
      for (const release of releases) release();
    };
  }, [enabled, channelIds]);

  // ── Один listener на приложение ──
  useEffect(() => {
    if (!enabled) return;
    const socket = getChannelSocket();
    socket.ensureConnected();
    const listener = (event: ChannelSocketEvent) => {
      if (event.type === "authenticated") {
        onReconnectRef.current?.();
        return;
      }
      if (event.type === "lagged") {
        onReconnectRef.current?.();
        return;
      }
      if (event.type === "hint") {
        const key = hintKey(event.channel_id, event.seq_id);
        if (!markSeen(key)) return;
        onHintRef.current(event.channel_id, event.seq_id);
      }
    };
    return socket.addListener(listener);
  }, [enabled]);
}
