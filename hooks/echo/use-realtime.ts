"use client";

import { useEffect, useMemo, useRef, useCallback } from "react";
import { supabase } from "@/lib/supabase";
import { useE2EE } from "./use-e2ee";
import { parseCallLogJson } from "./call-log";
import { parseVoiceMeta } from "@/lib/voice";
import { fetchReplyTargets, makeDeletedReplyTarget } from "./reply-targets";
import { splitForwardedContent } from "@/lib/forward-meta";
import { fetchProfiles, getCachedProfile, getKnownProfileIds } from "./profile-cache";
import { invalidateAvatarMediaCache, AVATAR_META_STALE_EVENT } from "./use-secure-media";
import {
  fetchGatewayMessages,
  gatewayChatId,
  getMessagingGatewaySocket,
  messagingGatewayBaseUrl,
  messagingGatewayEnabled,
  type GatewayMessageRow,
  type MessagingGatewayEvent,
} from "@/lib/messaging-gateway";
import type { UserProfile, Chat, Message } from "./types";

interface UseRealtimeProps {
  user: UserProfile | null;
  chats: Chat[];
  selectedChatRef: React.MutableRefObject<Chat | null>;
  onNewMessage: (msg: Message) => void;
  onUpdateMessage: (msg: Message) => void;
  onDeleteMessage: (messageId: string) => void;
  onFetchChats: () => void;
  onNotifyMessage: (senderId: string, content: string, currentChatId?: string) => void;
  onOwnProfileUpdated?: (profile: UserProfile) => void;
  /** Gap-fill fallback: reload selected/requested chat history from the RPC. */
  onRefetchMessages?: (chatId: string) => void;
}

interface UseRealtimeReturn {
  isSubscribed: boolean;
}

function verOf(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** Fallback polling period for the offline/degraded path (45–60 s window). */
const OFFLINE_FALLBACK_POLL_MS = 50_000;

export function useRealtime({
  user,
  chats,
  selectedChatRef,
  onNewMessage,
  onUpdateMessage,
  onDeleteMessage,
  onFetchChats,
  onNotifyMessage,
  onOwnProfileUpdated,
  onRefetchMessages,
}: UseRealtimeProps): UseRealtimeReturn {
  const isMountedRef = useRef(true);
  const { decryptMessage } = useE2EE(chats);
  const decryptRef = useRef(decryptMessage);
  decryptRef.current = decryptMessage;
  // Актуальный список чатов внутри колбэков подписки (замыкания effect'а
  // иначе видят старые chats; нужен для распознавания групповых receiver).
  const chatsRef = useRef(chats);
  chatsRef.current = chats;
  // Актуальный пользователь: effect подписки живёт до смены user.id,
  // поэтому avatar_version/колбэки читаем через ref (без устаревших замыканий).
  const userRef = useRef(user);
  userRef.current = user;
  const onFetchChatsRef = useRef(onFetchChats);
  onFetchChatsRef.current = onFetchChats;
  const onOwnProfileUpdatedRef = useRef(onOwnProfileUpdated);
  onOwnProfileUpdatedRef.current = onOwnProfileUpdated;
  const onNewMessageRef = useRef(onNewMessage);
  onNewMessageRef.current = onNewMessage;
  const onUpdateMessageRef = useRef(onUpdateMessage);
  onUpdateMessageRef.current = onUpdateMessage;
  const onDeleteMessageRef = useRef(onDeleteMessage);
  onDeleteMessageRef.current = onDeleteMessage;
  const onNotifyMessageRef = useRef(onNotifyMessage);
  onNotifyMessageRef.current = onNotifyMessage;
  const onRefetchMessagesRef = useRef(onRefetchMessages);
  onRefetchMessagesRef.current = onRefetchMessages;
  // id уже показанных сообщений: защита от дублей при эхе своих INSERT.
  const seenIdsRef = useRef<Set<string>>(new Set());
  const markSeen = useCallback((id: string) => {
    seenIdsRef.current.add(id);
    if (seenIdsRef.current.size > 500) {
      const arr = Array.from(seenIdsRef.current).slice(-400);
      seenIdsRef.current = new Set(arr);
    }
  }, []);

  const lastKnownMessageIdRef = useRef<string | null>(null);
  const fetchChatsTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
  const forceReconnectRef = useRef<(() => void) | null>(null);
  const gatewayHandlerRef = useRef<((event: MessagingGatewayEvent) => void) | null>(null);
  const gatewayConnectedRef = useRef(false);
  const gatewayHadConnectedRef = useRef(false);

  const debouncedFetchChats = useCallback(() => {
    if (fetchChatsTimeoutRef.current) {
      clearTimeout(fetchChatsTimeoutRef.current);
    }
    fetchChatsTimeoutRef.current = setTimeout(() => {
      onFetchChatsRef.current();
    }, 1000);
  }, []);

  // Chats the gateway socket should watch (`chat_id` conversations; groups use id).
  const gatewayChatIds = useMemo(() => {
    const ids = new Set<string>();
    for (const chat of chats) {
      const id = gatewayChatId(chat);
      if (id) ids.add(id);
    }
    return Array.from(ids).sort();
  }, [chats]);
  const gatewayChatIdsKey = gatewayChatIds.join(",");
  const gatewayChatIdsRef = useRef<string[]>([]);
  gatewayChatIdsRef.current = gatewayChatIds;

  // ── Legacy Supabase Realtime (groups/profiles/avatars only) + helpers ──
  useEffect(() => {
    isMountedRef.current = true;
    if (!user?.id) return;

    let msgChannel: any = null;
    let pollInterval: ReturnType<typeof setInterval> | null = null;
    let reconnectAttempts = 0;
    const MAX_RECONNECT_DELAY = 30000;
    // Per-chat max seq observed from gateway hints (gap-fill cursor).
    const lastSeqRef = new Map<string, number>();

    const notifyViewedProfileStale = (id: string, version?: number) => {
      if (typeof window === "undefined") return;
      window.dispatchEvent(
        new CustomEvent(AVATAR_META_STALE_EVENT, {
          detail: {
            scope: "profile",
            targetId: id,
            version,
            notifiedOnly: true,
          },
        }),
      );
    };

    const knownProfileVersion = (id: string): number => {
      const own = userRef.current;
      const cached = getCachedProfile(id)?.avatar_version;
      const chat = chatsRef.current.find(
        (c) => c.id === id && c.type !== "group",
      )?.avatar_version;
      return Math.max(
        verOf(id === own?.id ? own?.avatar_version ?? 0 : 0),
        verOf(cached),
        verOf(chat),
      );
    };

    const profileVersionSurfaces = (id: string): number[] => {
      const versions: number[] = [];
      const own = userRef.current;
      if (own && id === own.id) versions.push(verOf(own.avatar_version));
      const cached = getCachedProfile(id);
      if (cached) versions.push(verOf(cached.avatar_version));
      const chat = chatsRef.current.find(
        (c) => c.id === id && c.type !== "group",
      );
      if (chat) versions.push(verOf(chat.avatar_version));
      return versions;
    };

    const profileNeedsSync = (id: string, version: number): boolean =>
      Number.isFinite(version) &&
      version > 0 &&
      profileVersionSurfaces(id).some((v) => v < version);

    const applyFreshProfile = (
      id: string,
      fresh: UserProfile,
      minVersion: number,
    ): void => {
      if (Number(fresh.avatar_version ?? 0) < minVersion) return;
      if (id === userRef.current?.id) {
        onOwnProfileUpdatedRef.current?.(fresh);
      } else {
        notifyViewedProfileStale(id, Number(fresh.avatar_version ?? 0));
      }
    };

    let syncPromise: Promise<void> | null = null;
    const syncAvatarVersions = async (): Promise<void> => {
      if (!isMountedRef.current || !userRef.current?.id) return;
      if (syncPromise) return syncPromise;
      syncPromise = (async () => {
        const ownId = userRef.current?.id;
        if (!ownId) return;
        const dmIds = Array.from(
          new Set([
            ownId,
            ...getKnownProfileIds(),
            ...chatsRef.current.filter((c) => c.type !== "group").map((c) => c.id),
          ]),
        );
        const groupIds = chatsRef.current
          .filter((c) => c.type === "group")
          .map((c) => c.id);

        if (dmIds.length > 0) {
          const { data: profs } = await supabase
            .from("profiles")
            .select("id, avatar_version")
            .in("id", dmIds);
          if (profs) {
            const stale = new Map<string, number>();
            for (const row of profs) {
              const seen = verOf(row.avatar_version);
              if (profileNeedsSync(row.id, seen)) {
                await invalidateAvatarMediaCache("profile", row.id, seen);
                stale.set(row.id, seen);
              }
            }
            if (stale.size > 0) {
              const updated = await fetchProfiles(Array.from(stale.keys()), {
                force: true,
              });
              for (const [id, seen] of stale) {
                const fresh = updated.get(id);
                if (fresh) applyFreshProfile(id, fresh, seen);
              }
              debouncedFetchChats();
            }
          }
        }

        if (groupIds.length > 0) {
          const { data: grps } = await supabase
            .from("groups")
            .select("id, avatar_version")
            .in("id", groupIds);
          if (grps) {
            let hasStaleGroup = false;
            for (const row of grps) {
              const chat = chatsRef.current.find(
                (c) => c.id === row.id && c.type === "group",
              );
              if (!chat) continue;
              const seen = verOf(row.avatar_version);
              if (seen > verOf(chat.avatar_version)) {
                await invalidateAvatarMediaCache("group", row.id, seen);
                hasStaleGroup = true;
              }
            }
            if (hasStaleGroup) debouncedFetchChats();
          }
        }
      })().finally(() => {
        syncPromise = null;
      });
      return syncPromise;
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        void syncAvatarVersions();
      }
      // hidden: presence TTL in Redis expires naturally; no Postgres last_seen write.
    };
    const handleOnlineSync = () => {
      void syncAvatarVersions();
      getMessagingGatewaySocket().ensureConnected();
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("online", handleOnlineSync);

    /**
     * Публичная привязка reply: realtime-событие содержит только
     * reply_to_id. Догружаем родителя и расшифровываем его тем же ключом,
     * что и историю, чтобы плашка сразу появилась у всех участников.
     */
    const attachReplyTarget = async (nm: any): Promise<{ reply_to?: any }> => {
      if (!nm?.reply_to_id) return {};
      const uid = userRef.current?.id;
      if (!uid) return {};
      try {
        const replyMap = await fetchReplyTargets(
          [nm.reply_to_id],
          uid,
          decryptRef.current,
          chatsRef.current,
        );
        return {
          reply_to:
            replyMap.get(nm.reply_to_id) ??
            makeDeletedReplyTarget(nm.reply_to_id),
        };
      } catch (e) {
        console.warn("[REPLY] realtime reply-join failed:", e);
        return {};
      }
    };

    const isCurrentUsersGroup = (nm: any): Chat | undefined =>
      chatsRef.current.find(
        (c) =>
          c.type === "group" &&
          (c.id === nm.receiver_id ||
            (nm.chat_id && gatewayChatId(c) === nm.chat_id)),
      );

    const isRowVisible = (nm: any, isGroupMsg: boolean): boolean => {
      const selected = selectedChatRef.current;
      if (!selected) return false;
      if (isGroupMsg) {
        return selected.id === nm.receiver_id || gatewayChatId(selected) === nm.chat_id;
      }
      return selected.id === nm.sender_id || selected.id === nm.receiver_id;
    };

    /**
     * Applies one decrypted row coming from a gateway hint (HTTP fetch) or
     * direct row fallback. Mirrors the old postgres_changes INSERT/UPDATE
     * handlers, including E2EE decryption, voice/call_log bypasses and
     * reply-target hydration.
     */
    const handleIncomingRow = async (nm: any, mode: "insert" | "update") => {
      if (!isMountedRef.current || !nm?.id) return;
      const uid = userRef.current?.id;
      if (!uid) return;
      // Public channel posts go through echo-channel-service, never messages.
      if (nm.kind === "channel_post") return;
      if (nm.sender_id === uid) return;

      const groupChat = isCurrentUsersGroup(nm);
      const isGroupMsg = !!groupChat;
      const isDmForMe = nm.receiver_id === uid || nm.chat_id != null;
      if (!isGroupMsg && !isDmForMe) return;

      debouncedFetchChats();
      const visible = isRowVisible(nm, isGroupMsg);

      if (nm.type === "voice") {
        if (isGroupMsg && !visible) return;
        const msg = {
          ...nm,
          voice: parseVoiceMeta(nm.content),
          ...(await attachReplyTarget(nm)),
        } as Message;
        if (mode === "update") {
          if (visible) onUpdateMessageRef.current(msg);
        } else {
          markSeen(nm.id);
          onNewMessageRef.current(msg);
        }
        return;
      }

      if (nm.type === "file") {
        if (!visible) return;
        const msg = {
          ...nm,
          ...(await attachReplyTarget(nm)),
        } as Message;
        if (mode === "update") onUpdateMessageRef.current(msg);
        else {
          markSeen(nm.id);
          onNewMessageRef.current(msg);
        }
        return;
      }

      if (nm.type === "call_log") {
        const meta = parseCallLogJson(nm.content || "");
        const logMsg = {
          ...nm,
          call_status: meta.status,
          call_duration: meta.duration,
        };
        if (visible) {
          const msg = { ...logMsg, ...(await attachReplyTarget(nm)) } as Message;
          if (mode === "update") onUpdateMessageRef.current(msg);
          else {
            markSeen(nm.id);
            onNewMessageRef.current(msg);
          }
        }
        onNotifyMessageRef.current(nm.sender_id, "", selectedChatRef.current?.id);
        return;
      }

      if (mode === "update") {
        if (!visible) return;
        if (nm.type === "call_log") {
          const meta = parseCallLogJson(nm.content || "");
          onUpdateMessageRef.current({
            ...nm,
            call_status: meta.status,
            call_duration: meta.duration,
          } as Message);
          return;
        }
        try {
          const otherId = nm.sender_id === uid ? nm.receiver_id : nm.sender_id;
          const dec = await decryptRef.current(
            nm.content,
            nm.nonce || "",
            otherId,
            isGroupMsg ? nm.receiver_id : undefined,
          );
          const { content, forward } = splitForwardedContent(dec);
          onUpdateMessageRef.current({ ...nm, content, forward } as Message);
        } catch (err) {
          console.error("[Realtime] E2EE Update decryption failed:", err);
        }
        return;
      }

      let decryptedContent = nm.content;
      let forward: Message["forward"];
      try {
        const plaintext = await decryptRef.current(
          nm.content,
          nm.nonce || "",
          nm.sender_id,
          isGroupMsg ? nm.receiver_id : undefined,
        );
        const split = splitForwardedContent(plaintext);
        decryptedContent = split.content;
        forward = split.forward;
      } catch (err) {
        console.error("[Realtime] E2EE Decryption failed for msg:", nm.id, err);
        decryptedContent = "🔒 Ошибка расшифровки";
      }

      if (visible) {
        markSeen(nm.id);
        onNewMessageRef.current({
          ...nm,
          content: decryptedContent,
          forward,
          ...(await attachReplyTarget(nm)),
        } as Message);
      }
      onNotifyMessageRef.current(nm.sender_id, decryptedContent, selectedChatRef.current?.id);
    };

    const refetchVisibleChat = () => {
      const selected = selectedChatRef.current;
      if (!selected) return;
      onRefetchMessagesRef.current?.(selected.id);
    };

    const resyncAfterDisconnect = (reason: string) => {
      lastSeqRef.clear();
      debouncedFetchChats();
      refetchVisibleChat();
      void syncAvatarVersions();
      console.log(`[Realtime] gateway resync (${reason})`);
    };

    /**
     * Processes one `hint {chat_id, seq_id, message_id, event}` frame.
     * Hints carry ids only — content is fetched over HTTP (gateway keyset,
     * with direct row / history-refetch fallback) and decrypted client-side.
     */
    const processHint = async (event: Extract<MessagingGatewayEvent, { type: "hint" }>) => {
      if (!isMountedRef.current) return;
      const uid = userRef.current?.id;
      if (!uid) return;
      const chatId = event.chat_id;
      const seq = Number(event.seq_id);
      if (!chatId || !Number.isFinite(seq) || seq <= 0) return;
      const kind = String(event.event || "insert").toLowerCase();
      if (kind === "delete") {
        if (event.message_id) onDeleteMessageRef.current(event.message_id);
        debouncedFetchChats();
        return;
      }

      debouncedFetchChats();
      const prev = lastSeqRef.get(chatId);
      let cursor: number;
      let fetchLimit: number;
      if (prev === undefined) {
        cursor = seq - 1;
        fetchLimit = 1;
      } else if (seq > prev + 1) {
        // Missed hints: gap-fill from the last observed seq in pages.
        cursor = prev;
        fetchLimit = 100;
      } else if (seq === prev + 1) {
        cursor = prev;
        fetchLimit = 50;
      } else if (kind === "update") {
        cursor = seq - 1;
        fetchLimit = 1;
      } else {
        return; // duplicate / already applied insert
      }

      let rows: GatewayMessageRow[] = [];
      let fetchedViaGateway = false;
      try {
        if (!messagingGatewayEnabled() || !messagingGatewayBaseUrl()) {
          throw new Error("gateway_http_disabled");
        }
        fetchedViaGateway = true;
        let pages = 0;
        while (pages < 5) {
          const page = await fetchGatewayMessages(chatId, {
            afterSeq: cursor,
            limit: fetchLimit,
          });
          const got = Array.isArray(page.messages) ? page.messages : [];
          if (got.length === 0) break;
          rows.push(...got);
          const lastGot = Number(got[got.length - 1]?.seq_id);
          if (!Number.isFinite(lastGot)) break;
          cursor = lastGot;
          const targetReached = prev === undefined || lastGot >= seq;
          if (got.length < fetchLimit || targetReached) break;
          pages += 1;
        }
      } catch {
        fetchedViaGateway = false;
      }

      if (rows.length === 0) {
        // Legacy/direct fallback: read the hinted row by id (RLS-protected).
        if (event.message_id) {
          try {
            const { data } = await supabase
              .from("messages")
              .select("*")
              .eq("id", event.message_id)
              .maybeSingle();
            if (data) rows = [data as GatewayMessageRow];
          } catch {
            /* fall through to refetch */
          }
        }
      }

      if (!isMountedRef.current) return;
      if (rows.length === 0) {
        // Cannot reach content: for the open chat reload history via RPC.
        const selected = selectedChatRef.current;
        if (selected && gatewayChatId(selected) === chatId) {
          onRefetchMessagesRef.current?.(selected.id);
        }
        return;
      }

      let maxSeq = prev ?? 0;
      for (const row of rows) {
        const rowSeq = Number(row.seq_id);
        if (Number.isFinite(rowSeq)) maxSeq = Math.max(maxSeq, rowSeq);
        const mode: "insert" | "update" =
          kind === "update" && rows.length === 1 ? "update" : "insert";
        await handleIncomingRow(row, mode);
      }
      if (!fetchedViaGateway && rows.length === 1 && event.message_id) {
        // Direct fallback only got the hinted row; still advance cursor.
        maxSeq = Math.max(maxSeq, seq);
      }
      lastSeqRef.set(chatId, Math.max(maxSeq, seq));
    };

    gatewayHandlerRef.current = (event: MessagingGatewayEvent) => {
      if (event.type === "hint") {
        void processHint(event);
        return;
      }
      if (event.type === "lagged") {
        resyncAfterDisconnect(`lagged:${event.skipped}`);
        return;
      }
      if (event.type === "authenticated") {
        gatewayConnectedRef.current = true;
        if (gatewayHadConnectedRef.current) {
          resyncAfterDisconnect("reconnect");
        } else {
          gatewayHadConnectedRef.current = true;
        }
      }
    };

    const subscribeMsgChannel = () => {
      if (!isMountedRef.current) return;

      if (msgChannel) {
        supabase.removeChannel(msgChannel);
      }

      // Stage 2: `messages` postgres_changes and 20s polling are removed;
      // message hints come through echo-messaging-service /v1/ws. Groups,
      // membership and profile/avatar metadata remain on Supabase realtime
      // until their own migration stages.
      msgChannel = supabase.channel("global-msgs");

      msgChannel.on(
        "postgres_changes",
        { event: "UPDATE", schema: "public", table: "groups" },
        async (payload: any) => {
          if (!isMountedRef.current) return;
          const np = payload?.new as any;
          const op = payload?.old as any;
          const gid = np?.id ?? op?.id;
          if (!gid) {
            debouncedFetchChats();
            return;
          }
          const ver = Number(np?.avatar_version);
          const oldVer = Number(op?.avatar_version);
          if (!np || !Number.isFinite(ver) || ver !== oldVer) {
            await invalidateAvatarMediaCache(
              "group",
              String(gid),
              Number.isFinite(ver) ? ver : undefined,
            );
          }
          debouncedFetchChats();
        },
      );
      msgChannel.on(
        "postgres_changes",
        { event: "DELETE", schema: "public", table: "groups" },
        async (payload: any) => {
          if (!isMountedRef.current) return;
          const gid = payload?.old?.id;
          if (gid) await invalidateAvatarMediaCache("group", String(gid));
          debouncedFetchChats();
        },
      );
      msgChannel.on(
        "postgres_changes",
        { event: "*", schema: "public", table: "group_members" },
        async (payload: any) => {
          if (!isMountedRef.current) return;
          const gid = payload?.new?.group_id ?? payload?.old?.group_id;
          if (gid) await invalidateAvatarMediaCache("group", String(gid));
          debouncedFetchChats();
        },
      );
      msgChannel.on(
        "postgres_changes",
        { event: "*", schema: "public", table: "group_key_mailbox" },
        async (payload: any) => {
          if (!isMountedRef.current) return;
          const gid = payload?.new?.group_id ?? payload?.old?.group_id;
          if (gid) await invalidateAvatarMediaCache("group", String(gid));
          debouncedFetchChats();
        },
      );
      msgChannel.on(
        "postgres_changes",
        { event: "UPDATE", schema: "public", table: "profiles" },
        async (payload: any) => {
          if (!isMountedRef.current) return;
          const np = payload.new as any;
          if (!np?.id) return;
          const incoming = verOf(np.avatar_version);
          if (incoming <= 0 || !profileNeedsSync(np.id, incoming)) return;
          await invalidateAvatarMediaCache("profile", np.id, incoming);
          const freshMap = await fetchProfiles([np.id], { force: true });
          const fresh = freshMap.get(np.id);
          if (fresh) applyFreshProfile(np.id, fresh, incoming);
          debouncedFetchChats();
        },
      );

      const currentChannel = msgChannel;
      currentChannel.subscribe((status: string) => {
        if (!isMountedRef.current || msgChannel !== currentChannel) return;
        if (status === "SUBSCRIBED") {
          reconnectAttempts = 0;
          void syncAvatarVersions();
        } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
          const delay = Math.min(2000 * Math.pow(2, reconnectAttempts), MAX_RECONNECT_DELAY);
          reconnectAttempts++;
          setTimeout(() => {
            if (isMountedRef.current && msgChannel === currentChannel) {
              subscribeMsgChannel();
            }
          }, delay);
        }
      });
    };

    let avatarChannel: any = null;
    const subscribeAvatarChannel = () => {
      if (!isMountedRef.current) return;
      if (avatarChannel) {
        supabase.removeChannel(avatarChannel);
        avatarChannel = null;
      }
      avatarChannel = supabase
        .channel("media:avatars")
        .on("broadcast", { event: "version" }, async ({ payload }: any) => {
          if (!isMountedRef.current || !payload?.scope || !payload?.id) return;
          const { scope, id, version } = payload as {
            scope: "profile" | "group";
            id: string;
            version?: number;
          };
          if (scope === "profile") {
            const incoming = typeof version === "number" ? verOf(version) : 0;
            if (incoming > 0 && !profileNeedsSync(id, incoming)) return;
            await invalidateAvatarMediaCache(
              "profile",
              id,
              incoming > 0 ? incoming : undefined,
            );
            const freshMap = await fetchProfiles([id], { force: true });
            const fresh = freshMap.get(id);
            if (fresh) applyFreshProfile(id, fresh, incoming);
            debouncedFetchChats();
          } else if (scope === "group") {
            const grp = chatsRef.current.find((c) => c.type === "group" && c.id === id);
            if (!grp) return;
            const incoming = typeof version === "number" ? verOf(version) : 0;
            if (incoming > 0 && incoming <= verOf(grp.avatar_version)) {
              return;
            }
            await invalidateAvatarMediaCache(
              "group",
              id,
              incoming > 0 ? incoming : undefined,
            );
            debouncedFetchChats();
          }
        })
        .subscribe((status: string) => {
          if (!isMountedRef.current) return;
          if (status === "SUBSCRIBED") {
            void syncAvatarVersions();
          }
        });
    };

    subscribeMsgChannel();
    subscribeAvatarChannel();

    const handleStaleMeta = async (e: Event) => {
      const detail = (
        e as CustomEvent<{
          scope?: "profile" | "group";
          targetId?: string;
          version?: number;
          notifiedOnly?: boolean;
        }>
      ).detail;
      if (!detail?.scope || !detail?.targetId) return;
      if (detail.notifiedOnly) return;
      await invalidateAvatarMediaCache(detail.scope, detail.targetId);
      if (detail.scope === "profile") {
        const freshMap = await fetchProfiles([detail.targetId], { force: true });
        const fresh = freshMap.get(detail.targetId);
        if (fresh) {
          applyFreshProfile(detail.targetId, fresh, Number(detail.version ?? 0));
        }
      }
      debouncedFetchChats();
    };
    window.addEventListener(AVATAR_META_STALE_EVENT, handleStaleMeta);

    // ── Offline fallback only: single lightweight probe every 50 s. ──
    // Never runs while the gateway WebSocket is connected and healthy;
    // hidden windows are skipped. Primary delivery is gateway `hint`.
    const startFallbackPolling = () => {
      pollInterval = setInterval(async () => {
        const uid = userRef.current?.id;
        if (!isMountedRef.current || !uid) return;
        if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
        if (messagingGatewayEnabled() && gatewayConnectedRef.current) return;
        try {
          const { data } = await supabase
            .from("messages")
            .select("id, created_at")
            .or(`receiver_id.eq.${uid},sender_id.eq.${uid}`)
            .order("created_at", { ascending: false })
            .limit(1);
          if (data && data.length > 0) {
            const latestMessageId = data[0].id;
            if (latestMessageId !== lastKnownMessageIdRef.current) {
              if (lastKnownMessageIdRef.current === null) {
                lastKnownMessageIdRef.current = latestMessageId;
                return;
              }
              lastKnownMessageIdRef.current = latestMessageId;
              console.log("[Realtime] New message detected via offline fallback poll");
              lastSeqRef.clear();
              debouncedFetchChats();
              refetchVisibleChat();
            }
          }
        } catch {
          /* silent */
        }
      }, OFFLINE_FALLBACK_POLL_MS);
    };
    startFallbackPolling();

    forceReconnectRef.current = () => {
      if (!isMountedRef.current || !userRef.current?.id) return;
      console.log("[Realtime] Force reconnect triggered");
      if (msgChannel) {
        supabase.removeChannel(msgChannel);
        msgChannel = null;
      }
      if (avatarChannel) {
        supabase.removeChannel(avatarChannel);
        avatarChannel = null;
      }
      reconnectAttempts = 0;
      subscribeMsgChannel();
      subscribeAvatarChannel();
      getMessagingGatewaySocket().ensureConnected();
      void syncAvatarVersions();
      debouncedFetchChats();
    };

    let bgUnlisten: (() => void) | undefined;
    if (isTauri) {
      import("@tauri-apps/api/event")
        .then(({ listen }) => {
          return listen<{ messages: any[] }>("background-messages", (event) => {
            if (!isMountedRef.current) return;
            const { messages } = event.payload;
            if (messages && messages.length > 0) {
              console.log(`[Realtime] ${messages.length} messages from background polling`);
              lastSeqRef.clear();
              debouncedFetchChats();
              refetchVisibleChat();
            }
          });
        })
        .then((fn) => {
          bgUnlisten = fn;
        })
        .catch(() => {});
    }

    return () => {
      isMountedRef.current = false;
      forceReconnectRef.current = null;
      gatewayHandlerRef.current = null;
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("online", handleOnlineSync);
      window.removeEventListener(AVATAR_META_STALE_EVENT, handleStaleMeta);
      if (avatarChannel) supabase.removeChannel(avatarChannel);
      if (msgChannel) supabase.removeChannel(msgChannel);
      if (pollInterval) clearInterval(pollInterval);
      if (fetchChatsTimeoutRef.current) clearTimeout(fetchChatsTimeoutRef.current);
      bgUnlisten?.();
    };
  }, [user?.id]);

  // ── Gateway WS listener (single shared socket) ──
  useEffect(() => {
    if (!user?.id || !messagingGatewayEnabled()) {
      gatewayConnectedRef.current = false;
      return;
    }
    const socket = getMessagingGatewaySocket();
    socket.ensureConnected();
    const unsubscribe = socket.addListener((event) => {
      if (event.type === "status") {
        if (event.status === "closed" || event.status === "reconnecting") {
          gatewayConnectedRef.current = false;
        }
        return;
      }
      if (event.type === "authenticated") {
        gatewayConnectedRef.current = true;
      }
      gatewayHandlerRef.current?.(event);
    });
    return () => {
      unsubscribe();
      gatewayConnectedRef.current = false;
    };
  }, [user?.id]);

  // ── Ref-counted chat subscriptions for hints/presence/typing ──
  useEffect(() => {
    if (!user?.id || !messagingGatewayEnabled()) return;
    const ids = gatewayChatIdsRef.current.slice(0, 500);
    if (ids.length === 0) return;
    const socket = getMessagingGatewaySocket();
    socket.ensureConnected();
    const releases = ids.map((chatId) => socket.subscribe(chatId));
    return () => {
      for (const release of releases) release();
    };
  }, [user?.id, gatewayChatIdsKey]);

  // Force reconnect when app becomes visible or network comes back online
  useEffect(() => {
    let lastForceReconnect = 0;
    const handleVisibility = () => {
      if (document.visibilityState === "visible") {
        const now = Date.now();
        if (now - lastForceReconnect > 3000) {
          lastForceReconnect = now;
          forceReconnectRef.current?.();
        }
      }
    };
    const handleOnline = () => {
      const now = Date.now();
      if (now - lastForceReconnect > 3000) {
        lastForceReconnect = now;
        forceReconnectRef.current?.();
      }
    };
    document.addEventListener("visibilitychange", handleVisibility);
    window.addEventListener("online", handleOnline);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibility);
      window.removeEventListener("online", handleOnline);
    };
  }, [user?.id]);

  return { isSubscribed: true };
}
