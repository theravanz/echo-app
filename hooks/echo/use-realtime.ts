"use client";

import { useEffect, useRef, useCallback } from "react";
import { supabase } from "@/lib/supabase";
import { useE2EE } from "./use-e2ee";
import { parseCallLogJson } from "./call-log";
import { parseVoiceMeta } from "@/lib/voice";
import { fetchReplyTargets, makeDeletedReplyTarget } from "./reply-targets";
import { splitForwardedContent } from "@/lib/forward-meta";
import { fetchProfiles, getCachedProfile, getKnownProfileIds } from "./profile-cache";
import { invalidateAvatarMediaCache, AVATAR_META_STALE_EVENT } from "./use-secure-media";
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
}

interface UseRealtimeReturn {
  isSubscribed: boolean;
}

function verOf(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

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

  const debouncedFetchChats = useCallback(() => {
    if (fetchChatsTimeoutRef.current) {
      clearTimeout(fetchChatsTimeoutRef.current);
    }
    fetchChatsTimeoutRef.current = setTimeout(() => {
      onFetchChatsRef.current();
    }, 1000);
  }, []);

  useEffect(() => {
    isMountedRef.current = true;
    if (!user?.id) return;

    let msgChannel: any = null;
    let pollInterval: ReturnType<typeof setInterval> | null = null;
    let reconnectAttempts = 0;
    const MAX_RECONNECT_DELAY = 30000;

    // --- ОБНОВЛЕНИЕ LAST_SEEN ---
    const updateLastSeen = async () => {
      if (!userRef.current?.id) return;
      try {
        await supabase
          .from("profiles")
          .update({ last_seen: new Date().toISOString() })
          .eq("id", userRef.current.id);
        console.log("[Realtime] Last seen updated on disconnect/hidden");
      } catch (err) {
        console.error("[Realtime] Failed to update last_seen:", err);
      }
    };

    const notifyViewedProfileStale = (id: string, version?: number) => {
      if (typeof window === "undefined") return;
      // notifiedOnly: общий кэш профилей уже обновлён через fetchProfiles;
      // панель профиля должна перечитать его, но realtime-обработчик не
      // должен запускать ещё один сетевой запрос по этому же событию.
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

    /** Версии аватара профиля на всех известных поверхностях (own/cached/chat). */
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

    /** Есть ли отстающая поверхность профиля относительно `version`. */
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
      if (document.visibilityState === "hidden") {
        updateLastSeen();
      } else if (document.visibilityState === "visible") {
        void syncAvatarVersions();
      }
    };
    const handleOnlineSync = () => {
      void syncAvatarVersions();
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("online", handleOnlineSync);
    // ----------------------------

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

    const subscribeMsgChannel = () => {
      if (!isMountedRef.current) return;

      if (msgChannel) {
        supabase.removeChannel(msgChannel);
      }

      msgChannel = supabase.channel("global-msgs");

      msgChannel.on(
        "postgres_changes",
        { event: "INSERT", schema: "public", table: "messages" },
        async (payload: any) => {
          if (!isMountedRef.current) return;
          const uid = userRef.current?.id;
          if (!uid) return;
          const nm = payload.new as any;
          // Публичные каналы идут через отдельный WS-канал echo-channel-service,
          // а не через `messages`. Никогда не расшифровываем их здесь.
          if (nm.kind === "channel_post") return;
          if (nm.sender_id === uid) return;

          // ГРУППА: receiver_id = groupId, отправитель — любой участник.
          // useE2EE ищет группу по 4-му аргументу (groupId → msg_key_0).
          const groupChat = chatsRef.current.find(
            (c) => c.type === 'group' && c.id === nm.receiver_id,
          );
          const isGroupMsg = !!groupChat;

          if (isGroupMsg || nm.receiver_id === uid) {
            debouncedFetchChats();

            // Голосовые: content — plaintext JSON-метаданные (аудио зашифровано
            // отдельно в bucket `voice`). Дешифратор текста не вызываем.
            // Групповые голосовые/файлы шифруются msg_key_0 — см. lib/group-media.
            if (nm.type === "voice") {
              if (isGroupMsg) {
                const openId = selectedChatRef.current?.id;
                if (openId && openId === nm.receiver_id) {
                  markSeen(nm.id);
                  onNewMessage({
                    ...nm,
                    voice: parseVoiceMeta(nm.content),
                    ...(await attachReplyTarget(nm)),
                  } as Message);
                }
              } else {
                onNewMessage({
                  ...nm,
                  voice: parseVoiceMeta(nm.content),
                  ...(await attachReplyTarget(nm)),
                } as Message);
              }
              return;
            }

            // Логи звонков не шифруются — байпас E2EE, парсим JSON.
            if (nm.type === "call_log") {
              const meta = parseCallLogJson(nm.content || "");
              const logMsg = {
                ...nm,
                call_status: meta.status,
                call_duration: meta.duration,
              };
              const visible = isGroupMsg
                ? selectedChatRef.current?.id === nm.receiver_id
                : selectedChatRef.current && nm.sender_id === selectedChatRef.current.id;
              if (visible) {
                markSeen(nm.id);
                onNewMessage({
                  ...logMsg,
                  ...(await attachReplyTarget(nm)),
                } as Message);
              }
              // Для уведомления отдаём пустую строку — лог не показываем в шторке
              onNotifyMessage(nm.sender_id, "", selectedChatRef.current?.id);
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

            const visible = isGroupMsg
              ? selectedChatRef.current?.id === nm.receiver_id
              : selectedChatRef.current && nm.sender_id === selectedChatRef.current.id;
            if (visible) {
              markSeen(nm.id);
              onNewMessage({
                ...nm,
                content: decryptedContent,
                forward,
                ...(await attachReplyTarget(nm)),
              } as Message);
            }

            onNotifyMessage(nm.sender_id, decryptedContent, selectedChatRef.current?.id);
          }
        },
      );

      // Удаление родителя: ответы не ломаются, плашка становится
      // заглушкой «Сообщение удалено» без перезахода в чат.
      msgChannel.on(
        "postgres_changes",
        { event: "DELETE", schema: "public", table: "messages" },
        (payload: any) => {
          if (!isMountedRef.current) return;
          const deletedId = payload?.old?.id;
          if (deletedId) onDeleteMessage(String(deletedId));
        },
      );

      msgChannel.on(
        "postgres_changes",
        { event: "UPDATE", schema: "public", table: "messages" },
        async (payload: any) => {
          if (!isMountedRef.current) return;
          const uid = userRef.current?.id;
          if (!uid) return;
          const nm = payload.new as any;
          if (nm.kind === "channel_post") return;
          const updGroup = chatsRef.current.find(
            (c) => c.type === 'group' && c.id === nm.receiver_id,
          );
          const isUpdGroup = !!updGroup;
          if (nm.receiver_id === uid || nm.sender_id === uid || isUpdGroup) {
            debouncedFetchChats();
            if (
              selectedChatRef.current &&
              (nm.sender_id === selectedChatRef.current.id ||
                nm.receiver_id === selectedChatRef.current.id)
            ) {
              if (nm.type === "call_log") {
                const meta = parseCallLogJson(nm.content || "");
                onUpdateMessage({
                  ...nm,
                  call_status: meta.status,
                  call_duration: meta.duration,
                } as Message);
              } else {
                try {
                  const otherId = nm.sender_id === uid ? nm.receiver_id : nm.sender_id;
                  const dec = await decryptRef.current(
                    nm.content, nm.nonce || "", otherId,
                    isUpdGroup ? nm.receiver_id : undefined,
                  );
                  const { content, forward } = splitForwardedContent(dec);
                  onUpdateMessage({ ...nm, content, forward } as Message);
                } catch (err) {
                  console.error("[Realtime] E2EE Update decryption failed:", err);
                }
              }
            }
          }
        },
      );

      // Имя/описание/аватар группы и состав участников меняются в отдельных
      // таблицах. Перечитываем список чатов (debounce), чтобы переименование
      // и смена фото приезжали другим участникам без перезапуска приложения,
      // и инвалидируем устаревший медиа-кэш группы.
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
          // Состав изменился: у удалённого участника не должно оставаться
          // расшифрованного кэша, у остальных — устаревшие метаданные.
          if (gid) await invalidateAvatarMediaCache("group", String(gid));
          debouncedFetchChats();
        },
      );
      // Второе устройство того же аккаунта дослало self-packet ключей —
      // сразу перечитываем список, чтобы группа появилась без перезапуска.
      // RLS отдаёт подписчику только его собственные пакеты.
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
            // После переподключения broadcast-канала сверяем версии.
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
      // Событие-уведомление от realtime-слоя: общий кэш уже обновлён,
      // повторный сетевой запрос не нужен (защита от петли).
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

    const startPolling = () => {
      // 20с вместо 5с: это fallback на случай пропущенного realtime-события,
      // а не основной транспорт. Плюс не опрашиваем сервер, когда окно
      // скрыто (свёрнуто) — иначе за час набегали сотни лишних запросов.
      pollInterval = setInterval(async () => {
        const uid = userRef.current?.id;
        if (!isMountedRef.current || !uid) return;
        if (typeof document !== "undefined" && document.visibilityState === "hidden") return;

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
              console.log("[Realtime] New message detected via polling, refetching chats");
              debouncedFetchChats();
            }
          }
        } catch { /* silent */ }
      }, 20000);
    };

    startPolling();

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
      void syncAvatarVersions();
      // Возврат в приложение/сеть: не ждём, пока изменится последнее
      // сообщение. Группу могли создать или добавить нас на другом
      // устройстве — там новых сообщений нет, а список обновить нужно.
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
              debouncedFetchChats();
            }
          });
        })
        .then((fn) => {
          bgUnlisten = fn;
        })
        .catch(() => {});
    }

    // --- ЕДИНЫЙ RETURN ДЛЯ ОЧИСТКИ ---
    return () => {
      isMountedRef.current = false;
      forceReconnectRef.current = null;

      // Записываем время выхода
      updateLastSeen();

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