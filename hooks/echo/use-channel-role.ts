"use client";

import { useEffect, useMemo, useState } from "react";
import { supabase } from "@/lib/supabase";
import type { Channel } from "@/lib/channel-api";

export type ChannelRole = "owner" | "admin" | "editor" | null;

function asChannelRole(value: unknown): ChannelRole {
  return value === "owner" || value === "admin" || value === "editor" ? value : null;
}

function isOffline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

/**
 * Роль зрителя в канале.
 *
 * - owner определяется сразу по `channel.owner_id === userId`;
 * - иначе читаем `channel_admins` (RLS `channel_admins_self_read` разрешает self-read);
 * - при ошибке/офлайне роль = null, без падения.
 */
export function useChannelRole(
  channel: Pick<Channel, "id" | "owner_id"> | null,
  userId: string | null,
) {
  const channelId = channel?.id ?? null;
  const ownerId = channel?.owner_id ?? null;
  const isOwnerById = Boolean(channelId && ownerId && userId && ownerId === userId);
  const key = channelId && userId ? `${channelId}:${userId}:${ownerId ?? ""}` : "";
  const [state, setState] = useState<{ key: string; role: ChannelRole }>({
    key: "",
    role: null,
  });
  const [loadingKey, setLoadingKey] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;

    if (!channelId || !userId) {
      setState({ key: "", role: null });
      setLoadingKey(null);
      return;
    }

    if (ownerId && ownerId === userId) {
      setState({ key, role: "owner" });
      setLoadingKey(null);
      return;
    }

    setState({ key, role: null });
    if (isOffline()) {
      setLoadingKey(null);
      return;
    }
    setLoadingKey(key);

    (async () => {
      try {
        const { data, error } = await supabase
          .from("channel_admins")
          .select("role")
          .eq("channel_id", channelId)
          .eq("user_id", userId)
          .maybeSingle();
        if (cancelled) return;
        if (error) {
          setState({ key, role: null });
          return;
        }
        setState({ key, role: asChannelRole(data?.role) });
      } catch (e) {
        console.warn("[CHANNEL-ROLE] fetch failed:", e);
        if (!cancelled) setState({ key, role: null });
      } finally {
        if (!cancelled) setLoadingKey((prev) => (prev === key ? null : prev));
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [channelId, ownerId, userId, key]);

  return useMemo(() => {
    const effective: ChannelRole = isOwnerById
      ? "owner"
      : state.key === key
        ? state.role
        : null;
    return {
      role: effective,
      isOwner: effective === "owner",
      isAdmin: effective === "admin",
      canManage: effective === "owner" || effective === "admin",
      loading: Boolean(key) && loadingKey === key,
    };
  }, [isOwnerById, state, key, loadingKey]);
}
